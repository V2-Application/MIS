'use strict';
/* ============================================================================
   akash/salePlan.js — AKASH SIR MODULE : Sale Plan module (phase P2)
   ----------------------------------------------------------------------------
   Mirrors the Sale Plan half of planning-service/src/routes/saleplan.js,
   reading and writing Snowflake instead of SQL Server. The live saleplan.js is
   untouched.

   SCOPE (plan sheet 05): the 113 router registrations in saleplan.js that are
   not OPT PR / Planogram / D-Weekly / gandola / store-hierarchy. Eight of those
   113 turned out to be DEAD — they sit inside `/* BEGIN_REMOVED_*_v1 ... *\/`
   blocks, the pre-ml-engine originals kept for reference. 105 are live, and 105
   are ported here. See the ENDPOINT LEDGER at the foot of this file, which is
   asserted at module load: if a route is added or dropped, require() throws
   rather than the count quietly drifting from the plan.

   WHAT CHANGED AND WHAT DID NOT
   Response JSON is byte-comparable with the original for every endpoint. What
   changed is underneath:

     T-SQL                              Snowflake
     ---------------------------------  --------------------------------------
     OFFSET n ROWS FETCH NEXT m ROWS    LIMIT m OFFSET n
     ISNULL(x, y)                       COALESCE(x, y)
     WITH (NOLOCK)                      dropped — MVCC, readers never block
     GETDATE() / GETUTCDATE()           CURRENT_TIMESTAMP() / SYSDATE()
     SELECT TOP n                       LIMIT n
     LIKE (CI collation)                ILIKE                     <- lesson 9
     (SELECT MAX(v) FROM (VALUES ...))  GREATEST(...)
     OPENJSON(@json) WITH (...)         LATERAL FLATTEN(PARSE_JSON(@json))
     #temp table + CREATE INDEX         CTE (no indexes to create)
     TRY_CONVERT(INT, x)                TRY_TO_NUMBER(x)
     CONVERT(varchar(10), d, 23)        TO_CHAR(d, 'YYYY-MM-DD')
     CONVERT(VARCHAR(10), d, 105)       TO_CHAR(d, 'DD-MM-YYYY')
     DATENAME(MONTH, d) first 3         MONTHNAME(d)
     @@ROWCOUNT                         the driver's DML result row
     sql.Transaction                    sf.transaction

   THREE THINGS TO KNOW BEFORE EDITING THIS FILE

   1. THE COLUMN IS `FY`, NOT `FY_YEAR`.
      Every Sale Plan table names the fiscal year FY. Every Master Data
      reference table names it FY_YEAR. Both are real, both are preserved, and a
      query that joins across the two families needs both spellings — see
      refExploreSql(), which reads FY_YEAR from SLV_FCT_WK_REF and writes FY on
      the plan side. Reading INFORMATION_SCHEMA rather than the plan document is
      what caught this (lesson 1).

   2. UNIQUENESS IS AN ASSERTION, NOT A CONSTRAINT.
      MONTH_PLAN_RESULT and WEEK_PLAN_RESULT carry filtered UNIQUE indexes
      (UQ_MPR_SESSION_KEY / UQ_WPR_SESSION_KEY) that exist because duplicate
      plan rows were a real shipped bug. Snowflake accepts UNIQUE and does not
      enforce it, so every write path here ends in assertKey(), which runs the
      SHARED aksPromote.assertQuality() with the keys from
      aksRegistry.saleplan.js. One implementation of "is this key unique",
      used by both the P1 promote path and this one. A failed assertion is a
      FAILED save (409), not a warning.

   3. THE COMPUTE ENGINE HAS NOT BEEN PORTED YET.
      The plan mathematics live in ml-engine (Python): month_plan.py,
      month_plan_rows.py, week_plan_rows.py and friends, all writing SQL Server.
      Nine endpoints here are proxies to it. The five that only COMPUTE and
      stream a result back are forwarded as-is. The ones that WRITE are the
      dangerous case: forwarding blind would let ml-engine write SQL Server
      while this module reports success, which is exactly the "green log, stale
      target" failure the plan forbids (sheet 07 §8 rule 6). So every write
      proxy passes `aks_target: 'snowflake'` and then VERIFIES the rows landed
      in AKS_GOLD / AKS_SILVER before returning 200. Until ml-engine honours the
      flag those endpoints answer 502 with the exact reason. They start working
      the moment the Python side lands — no change needed here.

   Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx sheets
   05 (endpoint inventory), 06 (table placement), 07-08 (conversion rules).
   ============================================================================ */

const express = require('express');
const router  = express.Router();
const { Readable } = require('stream');
const { AsyncLocalStorage } = require('async_hooks');

/* DAY WISE PLAN LIVE READS ITS OWN TABLE (db-scripts/486). Every day-wise READ
   route serves both pages; ?src=live on a GET /month-plan-day-wise* request
   switches the table those routes read (mpdwTable()) to the approved copy for the
   rest of that request, so no route needs a second variant. Registered before any
   route so it runs first; a middleware layer has no .route, so countRegistered()
   ignores it. */
const mpdwSrcStore = new AsyncLocalStorage();
router.use((req, res, next) => {
  if (req.method === 'GET' && req.path.startsWith('/month-plan-day-wise') && req.query.src === 'live') {
    return mpdwSrcStore.run('live', next);
  }
  return next();
});

const multer  = require('multer');
const sf      = require('../../db/snowflake');
const vetFlow = require('../../utils/vetContFlow');
const { vetQ } = vetFlow;
const { getSeasonGroups } = require('../../db/seasonGroups');
const { fetchCompat } = require('../../utils/mlHttp');
const promote = require('../../db/aksPromote');
const { requireAuth }                = require('../../middleware/auth');
const { requirePermission, requireAny } = require('../../middleware/rbac');

router.use(requireAuth);

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ── Saved-plan Excel export concurrency limit ───────────────────────────────
   Copied from the original, unchanged. The constraint it protects is Node's
   heap on this host, not the database, so Snowflake does not change the number.
   ------------------------------------------------------------------------- */
let _exportActive = 0;
const MAX_EXPORTS = 2;

/* ── Table resolution ────────────────────────────────────────────────────────
   Physical names come from ONE place: aksRegistry.saleplan.js. A rename is an
   edit there, not a find-and-replace across 105 handlers. The registry also
   owns each table's key, which assertKey() reads — so the DDL, the promotion
   contract and the assertion cannot drift apart.
   ------------------------------------------------------------------------- */
const LAYER_SCHEMA = { GOLD: sf.SCHEMA.GOLD, SILVER: sf.SCHEMA.SILVER, OPS: sf.SCHEMA.OPS };

function specOf(logical) {
  const s = promote.spec(logical);
  if (!s.layer || !s.table) {
    throw new Error(
      `aks-saleplan: registry entry ${logical} has no layer/table. Sale Plan entries must ` +
      `declare both — see planning-service/src/db/aksRegistry.saleplan.js.`);
  }
  return s;
}
/** Fully-qualified Snowflake name for a registered Sale Plan table. */
function T(logical) {
  const s = specOf(logical);
  return `${LAYER_SCHEMA[s.layer]}.${s.table}`;
}

// Master Data tables (P1) this module READS. Named here rather than inline so a
// P1 rename shows up as one broken constant instead of thirty broken queries.
// The PLANNING store universe, not the raw table: SLV_DIM_STORE also holds the 39
// non-store plants (RDCs, hubs, offices) as of db-script 337, and every one of them
// would otherwise arrive here as a store. The view is that table minus the plants.
const DIM_STORE   = `${sf.SCHEMA.SILVER}.VW_DIM_STORE_PLANNING`;
const DIM_PRODUCT = `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`;
const DIM_CAL     = `${sf.SCHEMA.SILVER}.SLV_DIM_CALENDAR`;
const FCT_WK_REF  = `${sf.SCHEMA.SILVER}.SLV_FCT_WK_REF`;
const FCT_MTH_REF = `${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF`;
const FCT_DAY_REF = `${sf.SCHEMA.SILVER}.SLV_FCT_DAY_REF`;

/* A week's Month-Year: the calendar month that holds MORE of its days. 30-Aug ->
   05-Sep is 2 Aug days + 5 Sep days, so it is Sep-2026 - not the start date's
   month, which labelled it Aug. A week spans at most two months, so the majority
   month is the month of the middle day (start + floor(span / 2)); for a 7-day
   week that is day 4, which can never tie. No end date -> assume a 7-day week.
   MONTHNAME() already returns the 3-letter form. */
function weekMonthYearSql(stExpr, endExpr) {
  const span = endExpr ? `FLOOR(DATEDIFF(day, ${stExpr}, ${endExpr}) / 2)` : '3';
  const mid  = `DATEADD(day, ${span}, ${stExpr})`;
  return `CASE WHEN ${stExpr} IS NOT NULL
              THEN MONTHNAME(${mid}) || '-' || TO_CHAR(YEAR(${mid}))
         END`;
}

/* ── What the Month Ref grid reads ────────────────────────────────────────
   SLV_FCT_MTH_REF stores only ST_CD and MAJ_CAT; the category hierarchy above
   MAJ_CAT (SEG / DIV / SUB_DIV) lives in the product master, which is a 474-row
   MAJ_CAT-grain dimension — not article grain — so this join is small and
   cannot fan out.

   IT WAS AN INNER JOIN, AND THAT WAS A SECOND COPY OF A FILTER THAT HAD ALREADY
   BEEN REMOVED FROM THE LOADER. db-scripts/378 took the same SLV_DIM_PRODUCT
   gate off V_AKS_ART_MAJCAT, because it was dropping Rs 8.85 Cr of Oct-2025
   sale (2.98% of value) before it ever reached the fact. Reloading then wrote
   the correct numbers — and this join quietly filtered them straight back out
   on the way to the grid, so the page still read the pre-fix figure.

   Measured 2026-09-16, HB05 / FY 2026-27 / Oct, after the LYSM_SALE reload:

     stored in SLV_FCT_MTH_REF      646 cats   118,147 qty   467.48 L
     what this join let through     395 cats   109,896 qty   452.93 L

   and the 251 categories it removed are the same ones 378 was written to
   recover — IBW_SHRN_B_SUIT 6.01 L, IBW_WLN_B_SUIT 3.04 L, M_TIGHTS_FS 1.28 L,
   the MKT_GI_* block, LS_HAIR_ACCESSORIES. Winterwear and marketing lines that
   SAP bills and the 2026-09-10 product-master re-master does not carry. Those
   are merchandise, not packing material, so scoping them out was not the
   deliberate CO_* exclusion this comment used to claim — it was the same
   master-drift defect, in the read path.

   IT IS NOW A LEFT JOIN. SEG / DIV / SUB_DIV come back NULL for a category the
   master does not define, which is the honest answer: the fact has the sale,
   the master has no hierarchy for it yet. Consumables and packing material
   (CO_CARTONS, CO_CASH ROLL, CO_FUEL FILTER…) do return to the grid as a
   consequence; they carry their own real sale and are visible rather than
   silently netted out of a total that is supposed to tie to SAP. Filter them
   in the grid if a view needs only APP/GM. To narrow it again, make this an
   INNER JOIN — but read db-scripts/378 first, because that re-breaks the
   tie-out the loader fix exists to provide.

   GROUP BY rather than SELECT DISTINCT: one row per MAJ_CAT is then guaranteed
   by construction, so a future master row that disagreed with itself would pick
   one value instead of duplicating every plan row behind it. */
/* FALLBACK TO THE MIS PRODUCT MASTER (user request 2026-09-24). Measured that
   day: of 1,207 categories in the fact only 440 are in SLV_DIM_PRODUCT; 696 more
   (CO_A.C GAS -> NT / CO / CO_R&M, ...) resolve in V2RETAIL.SILVER.VW_PRODUCT_MASTER,
   leaving 71 blank. The AKS master still wins where it has the category; the
   MIS master only fills a NULL. It is article grain, so it is folded to one row
   per category here: 22 categories span more than one SEG/DIV/SUB_DIV there
   (see ref_mis_majcat_master_owned), and the ladder with the most articles wins
   — ties broken alphabetically so the pick is stable. */
const { SSN_MAP_SQL: MREF_SSN_MAP } = require('../../db/mthRefFinalLysp');
const MREF_FROM = `(
  SELECT f.*,
         COALESCE(p.SEG,     m.SEG)     AS SEG,
         COALESCE(p.DIV,     m.DIV)     AS DIV,
         COALESCE(p.SUB_DIV, m.SUB_DIV) AS SUB_DIV,
         -- Season: AKS product master, else the ZMC major-category master — the
         -- SAME map (SSN_MAP_SQL) the Season Condition fills FINAL_LYSP_* with.
         sm.SSN                         AS SSN,
         d.ST_NM
  FROM ${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF f
  LEFT JOIN (SELECT MAJ_CAT,
               MAX(SEG)     AS SEG,
               MAX(DIV)     AS DIV,
               MAX(SUB_DIV) AS SUB_DIV
          FROM ${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT
         WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
         GROUP BY MAJ_CAT) p
    ON p.MAJ_CAT = f.MAJ_CAT
  LEFT JOIN (SELECT MAJOR_CATEGORY_DESCRIPTION AS MAJ_CAT,
                    SEGMENT AS SEG, DIVISION AS "DIV", SUB_DIVISION AS SUB_DIV
               FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
              WHERE MAJOR_CATEGORY_DESCRIPTION IS NOT NULL AND MAJOR_CATEGORY_DESCRIPTION <> ''
              GROUP BY MAJOR_CATEGORY_DESCRIPTION, SEGMENT, DIVISION, SUB_DIVISION
             QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJOR_CATEGORY_DESCRIPTION
                                        ORDER BY COUNT(*) DESC, SEGMENT, DIVISION, SUB_DIVISION) = 1) m
    ON m.MAJ_CAT = f.MAJ_CAT
  -- Season label (one row per category by construction — cannot fan out).
  LEFT JOIN ${MREF_SSN_MAP} sm
    ON sm.MAJ_CAT = UPPER(f.MAJ_CAT)
  /* Store name. LEFT, unlike the product join above, and the difference is
     deliberate: that join is the APP/GM filter, this one is a LABEL. All 420
     stores in the grid resolve today (checked 2026-09-10), but a store that
     starts trading before it reaches the planning master must lose its NAME
     here, never its ROWS. GROUP BY for the same reason as the product join —
     one row per store guaranteed, so a label can never fan out a measure. */
  LEFT JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM
               FROM ${sf.SCHEMA.SILVER}.VW_DIM_STORE_PLANNING
              GROUP BY ST_CD) d
    ON d.ST_CD = f.ST_CD
)`;
/* ── THE TWO MASTERS ARE THE PICKER, FULL STOP ───────────────────────────────
   Standing rule for this module: the Category list IS the Product Master and
   the Store list IS the Store Master. Not the fact, and not the fact
   intersected with a master either — that intersection was the first attempt
   here and it fails in both directions:

     * it empties with the table. Truncate SLV_FCT_DAY_REF before a reload and
       every dropdown goes blank, so the panel is dead exactly when someone is
       trying to load;
     * it hides real master rows. The 8 CLN_* categories the product master
       defines have no article tagged CLN_ in SAP, so they can NEVER appear in
       the fact — searching "cln" here returned "No results" against a master
       that plainly lists eight of them.

   The trade is options that select nothing until SAP catches up. That is the
   honest shape: the master says the category exists, the grid says it has no
   rows yet. See ref_dayref_majcat_vocabulary_gap. */
const DREF_CAT_FROM   = `(SELECT MAJ_CAT FROM ${DIM_PRODUCT}
                           WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
                           GROUP BY MAJ_CAT)`;
const DREF_STORE_FROM = `(SELECT ST_CD FROM ${DIM_STORE} GROUP BY ST_CD)`;
/* The header filters on the ref grids obey the same rule as the side panel:
   Category IS the Product Master and Store IS the Store Master. A Category
   filter listing only what the fact holds is what sent "cln" to "No values
   match" on a month grid whose master defines eight CLN_* categories — the fact
   cannot hold them, because no article in SAP is tagged CLN_ yet.
   The list is therefore NOT narrowed by the grid's other filters: a master is
   not a function of the rows on screen. Ticking a value the fact has no rows
   for empties the grid, which is the honest answer. */
const MASTER_VALUE_SRC = { MAJ_CAT: () => DREF_CAT_FROM, ST_CD: () => DREF_STORE_FROM };
async function masterValues(col, search, cap) {
  const binds = {};
  let where = `WHERE ${sf.q(col)} IS NOT NULL AND ${sf.q(col)} <> ''`;
  if (search) { binds.like = `%${search}%`; where += ` AND ${sf.q(col)} ILIKE @like`; }
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(col)} AS V FROM ${MASTER_VALUE_SRC[col]()} ${where}
     ORDER BY 1 LIMIT ${cap + 1}`, Object.keys(binds).length ? binds : undefined);
  const values = rows.map(r => (r.V == null ? '' : String(r.V)));
  return { values: values.slice(0, cap), capped: values.length > cap };
}

const ST_MTH_DISP = `${sf.SCHEMA.SILVER}.SLV_STORE_MONTH_DISP`;
const ST_WK_DISP  = `${sf.SCHEMA.SILVER}.SLV_STORE_WEEK_DISP`;
const ST_WK_RXL   = `${sf.SCHEMA.SILVER}.SLV_STORE_WEEK_RXL`;
// Day-of-week contribution %: Silver-only, created by P1 (db-scripts/202).
const DWC = `${sf.SCHEMA.SILVER}.SLV_DAY_WISE_CONTRIBUTION`;

/* ── Small shared helpers ─────────────────────────────────────────────────── */

// Comma-separated filter values, sanitised. Identical to the original's parseMulti.
const parseMulti = v => String(v || '').split(',').map(x => x.trim().replace(/'/g, '')).filter(Boolean);

// Literal escaping for the interpolated IN-lists the original builds. Kept
// rather than converted to binds so the emitted SQL stays diffable against the
// T-SQL original; every value still goes through this.
// Cut to `len` BEFORE the quotes are doubled: cutting after could split a
// doubled quote and leave one lone `'` at the end, which closes the literal
// early. A value whose escaped form fits in `len` comes out exactly as before.
const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");

/* The ONLY multipart route in this module: the bulk vetting uploader. 20 MB is
   generous for what this file is — 50,000 filled cells of a hand-vetted plan is
   under 3 MB — and small enough that a mis-drag of a plan dump is refused by
   multer before it reaches the parser. */
const vetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const inList = (arr, len = 150) => arr.map(v => `'${esc(v, len)}'`).join(',');
const toInts = arr => (Array.isArray(arr) ? arr : [arr]).map(v => parseInt(v, 10)).filter(n => !isNaN(n));

/**
 * Rows affected by a DML statement.
 * Snowflake's driver returns one row whose key names the operation
 * ('number of rows inserted' / 'deleted' / 'updated' / 'multi-joined rows
 * updated'), not a scalar. Reading the first numeric value is version-proof.
 */
function nRows(result) {
  const row = Array.isArray(result) ? result[0] : result;
  if (!row) return 0;
  for (const v of Object.values(row)) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

/**
 * Next value for an APP-ASSIGNED id (not a Snowflake sequence).
 * MAX+1 read inside the same request, the technique AKS_OPS.MIGRATION_LOG
 * .ATTEMPT already uses (db-scripts/207). These ids are HANDLES the UI deletes
 * and polls by, so they have to exist; they are never reconciled on.
 */
async function nextId(fqTable, col) {
  const n = await sf.scalar(`SELECT COALESCE(MAX(${sf.q(col)}), 0) + 1 FROM ${fqTable}`);
  return Number(n) || 1;
}

/**
 * Run the SHARED data-quality assertion over a Sale Plan table.
 *
 * This is the replacement for the two filtered UNIQUE indexes and for the
 * primary keys the identity columns used to carry. It is deliberately the same
 * function the P1 promote calls, so "unique" means the same thing on both paths.
 *
 * @param {string} logical  registry key, e.g. 'MONTH_PLAN_RESULT'
 * @returns {Promise<Array>} assertion list; throws on the first failure
 */
async function assertKey(logical, { rowsAfter = null, scope = null } = {}) {
  const s   = specOf(logical);
  const fq  = T(logical);
  const cols = await sf.columnsOf(LAYER_SCHEMA[s.layer], s.table);
  const TEXT = new Set(['TEXT', 'VARCHAR', 'CHAR', 'STRING']);
  const textCols = new Set(cols
    .filter(c => TEXT.has(String(c.DATA_TYPE).toUpperCase()))
    .map(c => c.COLUMN_NAME.toUpperCase()));

  const report = { table: logical, silverRowsAfter: rowsAfter };
  const assertions = await promote.assertQuality(s, fq, report, textCols, scope);
  const failed = assertions.filter(a => !a.ok);
  if (failed.length) {
    const err = new Error(
      `${logical}: the write completed but FAILED its data-quality assertions — ` +
      failed.map(f => `${f.name}: ${f.detail}`).join('; ') +
      `. Snowflake does not enforce UNIQUE, so this assertion IS the constraint ` +
      `(it replaces ${logical === 'MONTH_PLAN_RESULT' ? 'UQ_MPR_SESSION_KEY'
        : logical === 'WEEK_PLAN_RESULT' ? 'UQ_WPR_SESSION_KEY' : 'the source primary key'}). ` +
      `Treat this as a FAILED save, not a warning.`);
    err.status = 409;
    err.assertions = assertions;
    throw err;
  }
  return assertions;
}

/* ── ml-engine bridge ─────────────────────────────────────────────────────────
   The compute engine is Python and still writes SQL Server. Two shapes:

     mlPassThrough  compute-only endpoints (agg / export). Safe to forward: they
                    read reference data and stream a result back. Nothing is
                    written, so a wrong target is impossible.

     mlWriteThrough endpoints whose whole purpose is to WRITE plan rows. These
                    forward with aks_target:'snowflake' and then COUNT what
                    landed in the Snowflake target. Zero rows means ml-engine
                    ignored the flag and wrote SQL Server, which must surface as
                    a loud 502 — a 200 here would be the "green log, stale
                    target" state plan sheet 07 §8 rule 6 exists to prevent.
   ------------------------------------------------------------------------- */
// CRITICAL: the /aks prefix is not cosmetic. ml-engine serves the ORIGINAL
// SQL Server engines at /compute/* (month_plan.py -> db.get_connection, pyodbc)
// and the Snowflake ports at /aks/compute/*. Posting to /compute from here
// returned HTTP 200 with SQL SERVER DATA under an AKASH heading — measured at
// 185,217,169 bytes for month-plan-agg and 384,259,738 for the week twin.
// That is precisely the failure this whole migration exists to prevent, and it
// is why nothing here may use a bare ML_ENGINE_URL.
//
// AKS_ML_ENGINE_URL is deliberately NOT read as-is either: setting it to the
// obvious http://localhost:8188 would silently re-point AKASH compute at the
// MSSQL engine. The /aks suffix is appended here, once, so no call site can
// get it wrong.
const ML_ENGINE = () => {
  const base = (process.env.AKS_ML_ENGINE_URL || process.env.ML_ENGINE_URL
                || 'http://localhost:8188').replace(/\/+$/, '');
  return base.endsWith('/aks') ? base : `${base}/aks`;
};

// The RAW base, WITHOUT the /aks suffix. Only the nine Group R proxies at the
// foot of this file may use it: they target ml-engine's shared /datav2/* and
// /sf-gandola/* routers, which have no /aks twin. Nothing that touches an
// AKS_* table may use this — see mlCompute() below.
const ML_ENGINE_RAW = () => (process.env.AKS_ML_ENGINE_URL || process.env.ML_ENGINE_URL
                             || 'http://localhost:8188').replace(/\/+$/, '').replace(/\/aks$/, '');

/* ── THE WRITE GUARD ─────────────────────────────────────────────────────────
   Three independent locks, all of which must open BEFORE a byte leaves this
   process. Each one alone would have caught a real, measured defect:

   LOCK 1 — ALLOW-LIST + URL SHAPE.
     `path` must be one of the fourteen names below and the assembled URL's
     pathname must literally begin '/aks/compute/'. A typo, a stray
     AKS_ML_ENGINE_URL, a future call site passing '/compute/...' against the
     raw base — none of them can produce a request.

   LOCK 2 — THE ENGINE'S OWN DECLARATION.
     ml-engine is FastAPI, so /openapi.json is a machine-readable statement of
     which router serves which path. We read it and require the target to carry
     tag `aks-compute` — the tag main.py stamps on the twelve Snowflake routers
     and on nothing else. This is not our belief about the topology, it is
     ml-engine's. If /openapi.json is unreachable or the path is absent or
     differently tagged, the request is NOT SENT (fail closed).

   LOCK 3 — aks_target ON EVERY REQUEST, READS INCLUDED.
     This is the lock that was missing, and it is the live one. The MONTH
     engines (aks_month_plan.py:133/348/557, aks_month_plan_rows.py:277/321/382,
     aks_month_plan_export_rows.py:314) open with

         if not A.is_snowflake(req):  return MP.month_plan_save(req)   # pyodbc

     so an unflagged request that reaches /aks/compute/month-plan-save is
     FORWARDED BY THE SHIM INTO THE SQL SERVER ENGINE. mlPassThrough never
     stamped the flag, which means /aks/compute/month-plan-agg was still
     answering out of DEMANFORCASTING — defect §9 surviving its own fix behind
     the correct-looking prefix. Every request this module makes now carries
     aks_target:'snowflake', so no shim can fall through.
     (The WEEK engines instead hard-reject a wrong value — aks_week_plan_rows
     ._require_sf_target — and accept 'snowflake'. Both families are satisfied.)

   The old ordering — forward first, count afterwards — could not prevent a
   write, only report one. Prevention has to happen before the fetch, which is
   what mlCompute() does.
   ------------------------------------------------------------------------- */
const AKS_TARGET = 'snowflake';
const AKS_COMPUTE_TAG = 'aks-compute';

// Every compute path this module is permitted to reach. 14 paths, 16 call sites.
const ML_COMPUTE_PATHS = new Set([
  '/compute/month-plan-agg', '/compute/month-plan-export', '/compute/month-plan-export-rows',
  '/compute/month-plan-save', '/compute/month-plan-save-rows',
  '/compute/month-plan-stage', '/compute/month-plan-stage-from-db',
  '/compute/week-plan-agg', '/compute/week-plan-export', '/compute/week-plan-export-rows',
  '/compute/week-plan-save', '/compute/week-plan-save-rows',
  '/compute/week-plan-stage', '/compute/week-plan-stage-from-db',
]);

// /openapi.json is ~1 MB, so it is cached — but only for a short window and
// only on SUCCESS, so a redeployed ml-engine is re-verified rather than trusted
// from a stale read, and an outage never yields a cached "yes".
const OAPI_TTL_MS = 60_000;
let _oapi = { at: 0, paths: null, inflight: null };

async function mlOpenApiPaths() {
  if (_oapi.paths && Date.now() - _oapi.at < OAPI_TTL_MS) return _oapi.paths;
  if (_oapi.inflight) return _oapi.inflight;
  _oapi.inflight = (async () => {
    const url = `${ML_ENGINE_RAW()}/openapi.json`;
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}`);
    const doc = await r.json();
    if (!doc || typeof doc.paths !== 'object') throw new Error(`${url} returned no "paths" object`);
    _oapi = { at: Date.now(), paths: doc.paths, inflight: null };
    return doc.paths;
  })().catch(err => { _oapi.inflight = null; throw err; });
  return _oapi.inflight;
}

/** A refusal that reached no network. 502, never 200, and it names the lock. */
function guardError(lock, detail) {
  const err = new Error(
    `aks-saleplan REFUSED to forward to ml-engine (${lock}): ${detail}. ` +
    `Nothing was sent. A mirrored module must never be able to write DEMANFORCASTING, ` +
    `so this path fails closed rather than forwarding and checking afterwards.`);
  err.status = 502;
  err.aksGuard = lock;
  return err;
}

/**
 * Open all three locks and return the proven absolute URL + the exact body to
 * send. NOTHING is sent here. Throws a 502 if any lock is shut.
 *
 * Separated from the send so a caller can take its "rows before" reading with
 * the locks already known to be open but not one byte transmitted — the
 * ordering the previous build got wrong (it forwarded, THEN counted, so the
 * SQL Server rows were already written by the time it decided to return 502).
 */
async function mlComputeGuard(path, body, { rawBody } = {}) {
  // LOCK 1
  if (!ML_COMPUTE_PATHS.has(path)) {
    throw guardError('lock 1 / allow-list', `'${path}' is not one of the 14 permitted compute paths`);
  }
  let url;
  try { url = new URL(`${ML_ENGINE()}${path}`); }
  catch (e) { throw guardError('lock 1 / url', `${ML_ENGINE()}${path} is not a URL (${e.message})`); }
  if (!url.pathname.startsWith('/aks/compute/')) {
    throw guardError('lock 1 / prefix',
      `resolved ${url.pathname}, which is NOT under /aks/compute/. ml-engine serves the pyodbc ` +
      `SQL Server engines at /compute/* — check AKS_ML_ENGINE_URL`);
  }

  // LOCK 2 — ask ml-engine which router owns this path.
  let paths;
  try { paths = await mlOpenApiPaths(); }
  catch (e) {
    throw guardError('lock 2 / openapi',
      `could not read ml-engine's route table (${e.message}), so the target router is UNPROVEN`);
  }
  const op = paths[url.pathname] && paths[url.pathname].post;
  if (!op) {
    throw guardError('lock 2 / route',
      `ml-engine does not serve POST ${url.pathname}. The Snowflake compute engines are not mounted`);
  }
  const tags = Array.isArray(op.tags) ? op.tags : [];
  if (!tags.includes(AKS_COMPUTE_TAG)) {
    throw guardError('lock 2 / tag',
      `POST ${url.pathname} is served by a router tagged ${JSON.stringify(tags)}, not ` +
      `'${AKS_COMPUTE_TAG}'. Only the aks_* routers write V2RETAIL.AKS_*`);
  }

  // LOCK 3 — stamp the target. rawBody is the hand-spliced NDJSON body the
  // background job builds; it stamps aks_target itself and is checked here.
  let payload;
  if (rawBody != null) {
    if (!/"aks_target"\s*:\s*"snowflake"/.test(rawBody)) {
      throw guardError('lock 3 / aks_target',
        `a pre-serialised body was passed without aks_target:"snowflake". Unflagged requests fall ` +
        `through the month shims into the pyodbc engine`);
    }
    payload = rawBody;
  } else {
    payload = JSON.stringify({ ...body, aks_target: AKS_TARGET });
  }
  return { url: url.toString(), payload };
}

/** Guard, then POST. Returns the raw Response. */
async function mlCompute(path, body, { timeoutMs = 600_000, signal, rawBody } = {}) {
  const { url, payload } = await mlComputeGuard(path, body, { rawBody });
  // fetchCompat, not fetch: fetch gives up at 300 s without headers whatever timeoutMs says.
  return fetchCompat(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal: signal || AbortSignal.timeout(timeoutMs),
  });
}

async function mlPassThrough(res, path, body, { timeoutMs = 600_000, contentType, disposition } = {}) {
  const pyRes = await mlCompute(path, body, { timeoutMs });
  if (!pyRes.ok) return res.status(pyRes.status).send(await pyRes.text());
  res.setHeader('Content-Type',
    pyRes.headers.get('content-type') || contentType || 'application/json');
  if (disposition) {
    res.setHeader('Content-Disposition', pyRes.headers.get('content-disposition') || disposition);
  }
  Readable.fromWeb(pyRes.body).pipe(res);
}

/**
 * Write proxy. The three locks in mlCompute() make a SQL Server write
 * impossible; the checks below establish that the Snowflake write SUCCEEDED
 * before the user is told so.
 *
 *   - the engine must declare target:'snowflake' in its own response body
 *     (every aks_* write handler emits it; the pyodbc originals do not);
 *   - AKS_GOLD / AKS_SILVER must hold MORE rows for this session/stage than
 *     before the call.
 *
 * @param {function(): Promise<number>} countLanded  rows now present in the Snowflake target
 */
async function mlWriteThrough(res, path, body, countLanded, { timeoutMs = 600_000, ndjson = false, afterLanded = null } = {}) {
  // 1. Locks first. Throws 502 with NOTHING sent if the target is unproven.
  const { url, payload } = await mlComputeGuard(path, body);
  // 2. Baseline, taken while the request is still unsent.
  const before = await countLanded();
  // 3. Only now does anything leave this process.
  // fetchCompat, not fetch: fetch gives up at 300 s without headers whatever timeoutMs says.
  const pyRes = await fetchCompat(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!pyRes.ok) return res.status(pyRes.status).send(await pyRes.text());

  let data;
  if (ndjson) {
    // week-plan-save-rows / week-plan-stage stream NDJSON and the RESULT is the
    // last line. Same as the original's _readNdjsonResult.
    const text = await pyRes.text();
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return res.status(500).json({ error: 'Empty response from ml-engine' });
    data = JSON.parse(lines[lines.length - 1]);
    if (data.error) return res.status(500).json({ error: data.error });
  } else {
    data = await pyRes.json();
  }

  // The engine's own account of where it wrote.
  if (data && data.target && String(data.target).toLowerCase() !== AKS_TARGET) {
    return res.status(502).json({
      error: `ml-engine answered target=${JSON.stringify(data.target)} for ${path}. ` +
             `The AKASH mirror only accepts target="snowflake".`,
      ml_response: data,
    });
  }

  // Did the rows actually land?
  //
  // "after > before" is WRONG on its own, and the probe caught it: every one of
  // these writes is a REPLACE of its own session/stage (the engines DELETE the
  // scope then insert), so re-staging the same scope leaves the count identical
  // and the naive rule reported a perfectly good write as a 502 — measured on
  // /week-plan-stage-from-db, 1 row before, the same 1 row after.
  //
  // The engine states how many rows it wrote, so the check is: Snowflake must
  // now hold AT LEAST that many for this session/stage. That is true for a
  // replace, true for the per-month accumulation the background job does, and
  // still false — loudly — when nothing landed.
  const after = await countLanded();
  const claimed = [data && data.rows_saved, data && data.rows_staged,
                   data && data.saved_rows, data && data.rows]
    .map(Number).find(n => Number.isFinite(n) && n >= 0);

  const landed = (claimed === undefined) ? (after > before) : (after >= claimed && (claimed === 0 || after > 0));
  if (!landed) {
    return res.status(502).json({
      error:
        'ml-engine reported success but the rows are not visible in Snowflake for this ' +
        'session/stage. The write did NOT reach SQL Server — mlComputeGuard() proved the ' +
        'target router was tagged aks-compute and stamped aks_target BEFORE anything was ' +
        'sent — so this is a genuine Snowflake write failure, or a session_id/stage_id ' +
        'mismatch between the request and the count probe. Reported as a failure ON ' +
        'PURPOSE: a 200 here would mean the user is told "saved" while AKS_GOLD still ' +
        'holds the previous run.',
      ml_response: data,
      rows_claimed_by_engine: claimed ?? null,
      rows_in_snowflake_before: before,
      rows_in_snowflake_after: after,
    });
  }
  // Optional post-write step (e.g. month-plan growth columns); its result rides
  // along on the response and never turns a landed write into a failure.
  if (afterLanded) Object.assign(data, await afterLanded(data));
  res.json(data);
}

/* ── Honest failures for the read-only selectors ─────────────────────────────
   Several pickers were written `try { ... } catch (_) { res.json([]) }`, which
   makes a broken query indistinguishable from an empty table — and in this
   module MOST TABLES ARE LEGITIMATELY EMPTY (data arrives by portal upload), so
   nobody would ever look twice at a blank dropdown.

   Exactly one failure may answer []: the target object not existing yet, which
   is the state the original comments describe ("table may not exist yet") and
   is expected before db-scripts/210-212 are applied. Everything else is a
   defect and now says so, with the real Snowflake message.
   ------------------------------------------------------------------------- */
const SF_OBJECT_MISSING = /does not exist or not authoriz|Object .* does not exist|SQL compilation error:\s*\n?.*does not exist/i;

async function selector(res, label, run) {
  try {
    return res.json(await run());
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (SF_OBJECT_MISSING.test(msg)) {
      console.warn(`[aks-saleplan] ${label}: target object not created yet, answering [] — ${msg.split('\n').join(' ').slice(0, 200)}`);
      res.setHeader('X-Aks-Empty-Reason', 'object-not-created');
      return res.json([]);
    }
    console.error(`[aks-saleplan] ${label} FAILED:`, err);
    return res.status(500).json({
      error: `${label} failed: ${msg.split('\n').join(' ').slice(0, 400)}`,
      hint: 'This is a query failure, not an empty table. The previous build answered [] here, ' +
            'which made a broken selector look like "no data".',
    });
  }
}

/* ============================================================================
   GROUP A — master lists and reference-data browsing            (10 endpoints)
   ============================================================================
   Read-only pickers and grids over the P1 Silver reference tables. Reachable
   from every Sale Plan page, so they accept any of the section permissions
   rather than one page's.
   ------------------------------------------------------------------------- */
// NOTE the ':view' suffix. The JWT carries `module + ':' + action`
// (middleware/auth.js) and db-scripts/204 inserts these with action='view', so
// the bare module names silently matched nothing and every endpoint guarded by
// ANY_PLAN — including /master-lists, which this file's own comment calls
// "reachable from every Sale Plan page" — returned 403 to EVERY user, ADMIN
// included. The requirePermission() calls elsewhere in this file always had the
// suffix; only this list was missing it.
const ANY_PLAN_PERMS = [
  'aks_pm_explore:view', 'aks_pw_explore:view', 'aks_pm_saved:view', 'aks_pw_saved:view',
  'aks_dw_plan:view', 'aks_dw_contri:view', 'aks_dsp_plan:view', 'aks_plan_info:view',
];
const ANY_PLAN = requireAny(ANY_PLAN_PERMS);
// Space Plan > Fixture Core reads three Sale Plan lookups — /master-lists,
// /product-seasons and /month-plan-ref-periods — to fill its store, season and
// reference pickers. A SPACE-PLANNER holds aks_sp_fixture:view but no Sale Plan
// permission, so under ANY_PLAN those pickers came back 403 and rendered empty.
// READS ONLY: writing a reference still needs the Sale Plan permission.
const SP_FIXTURE_READ = 'aks_sp_fixture:view';
const ANY_PLAN_OR_FIXTURE = requireAny([...ANY_PLAN_PERMS, SP_FIXTURE_READ]);

// GET /master-lists — distinct stores, categories, segments, divisions, sub-divisions
router.get('/master-lists', ANY_PLAN_OR_FIXTURE, asyncHandler(async (req, res) => {
  const [stores, cats, segs, divs, subDivs, states] = await Promise.all([
    sf.query(`SELECT ST_CD, COALESCE(ST_NM,'') AS ST_NM, COALESCE(STATE,'') AS STATE
              FROM ${DIM_STORE} ORDER BY ST_CD`),
    sf.query(`SELECT DISTINCT MAJ_CAT FROM ${DIM_PRODUCT} WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' ORDER BY MAJ_CAT`),
    sf.query(`SELECT DISTINCT SEG     FROM ${DIM_PRODUCT} WHERE SEG     IS NOT NULL AND SEG     <> '' ORDER BY SEG`),
    sf.query(`SELECT DISTINCT DIV     FROM ${DIM_PRODUCT} WHERE DIV     IS NOT NULL AND DIV     <> '' ORDER BY DIV`),
    sf.query(`SELECT DISTINCT SUB_DIV FROM ${DIM_PRODUCT} WHERE SUB_DIV IS NOT NULL AND SUB_DIV <> '' ORDER BY SUB_DIV`),
    sf.query(`SELECT DISTINCT COALESCE(STATE,'') AS STATE FROM ${DIM_STORE}
              WHERE STATE IS NOT NULL AND STATE <> '' ORDER BY STATE`),
  ]);
  res.json({
    stores:       stores.map(r => r.ST_CD),
    storeDetails: stores.map(r => ({ ST_CD: r.ST_CD, ST_NM: r.ST_NM, STATE: r.STATE })),
    categories:   cats.map(r => r.MAJ_CAT),
    segments:     segs.map(r => r.SEG),
    divisions:    divs.map(r => r.DIV),
    subDivisions: subDivs.map(r => r.SUB_DIV),
    states:       states.map(r => r.STATE),
  });
}));

// GET /weeks — distinct FY and weeks from the weekly reference data
router.get('/weeks', ANY_PLAN, asyncHandler(async (req, res) => {
  const rows = await sf.query(`
    SELECT FY_YEAR AS FY, FY_WEEK AS FY_WEEK_INT,
           'WK-' || CAST(FY_WEEK AS VARCHAR(10)) AS FY_WEEK,
           MIN(WK_START_DT) AS WK_START_DT,
           MAX(WK_END_DT)   AS WK_END_DT
    FROM ${FCT_WK_REF}
    GROUP BY FY_YEAR, FY_WEEK
    ORDER BY FY_YEAR, FY_WEEK`);
  res.json(rows.map(r => ({
    FY: r.FY, FY_WEEK: r.FY_WEEK,
    WK_START_DT: r.WK_START_DT, WK_END_DT: r.WK_END_DT,
  })));
}));

/* Distinct-value pickers over the month / day reference tables.
   The original swallows EVERY error and answers [], which on this mirror is
   actively harmful: the reference tables are legitimately empty until the
   portal upload runs, so an empty dropdown is the expected state and a broken
   query hides inside it perfectly. selector() keeps [] for the one benign
   cause (object not created yet) and surfaces everything else. */
function distinctPicker(path, table, col, alias) {
  router.get(path, ANY_PLAN, asyncHandler((req, res) =>
    selector(res, `GET ${path}`, async () => {
      const rows = await sf.query(
        `SELECT DISTINCT ${col}${alias ? ` AS ${alias}` : ''} FROM ${table}
         WHERE ${col} IS NOT NULL ORDER BY ${alias || col}${col === 'FY_YEAR' ? ' DESC' : ''}`);
      return rows.map(r => r[alias || col]);
    })));
}
distinctPicker('/month-ref-fys',    FCT_MTH_REF, 'FY_YEAR', 'FY');
distinctPicker('/month-ref-stores', DREF_STORE_FROM, 'ST_CD');
/* The masters, for the reason spelled out at DREF_CAT_FROM — Month Ref and Day
   Ref must offer the same lists, and neither may go blank when its fact is
   truncated for a reload. */
distinctPicker('/month-ref-cats',   DREF_CAT_FROM,   'MAJ_CAT');
distinctPicker('/day-ref-fys',      FCT_DAY_REF, 'FY_YEAR', 'FY');
distinctPicker('/day-ref-stores',   DREF_STORE_FROM, 'ST_CD');
/* DREF_CAT_FROM, not FCT_DAY_REF, for the same reason the month picker reads
   MREF_FROM: the day fact holds 1,219 distinct MAJ_CAT, of which only the 474
   the product master defines are merchandise — the rest are consumables and
   packing material (CO_A.C GAS, CO_CARTONS …) that no one plans. Measured
   2026-09-15: 433 of the master's 474 categories actually occur in the fact,
   and those 433 are what the picker now offers, so every option it lists
   selects rows. The grid itself is NOT joined to the master, so clearing the
   filter still browses the full fact — this narrows the CHOICES, not the data. */
distinctPicker('/day-ref-cats',     DREF_CAT_FROM, 'MAJ_CAT');

/* FY_MONTH is the CALENDAR month (1..12) even inside a fiscal year that runs
   Apr..Mar, so ordering by it puts January — which for FY 2026-27 is January
   2027, a month that has not happened — on page 1, ahead of April 2026. Every
   measure column is then legitimately 0 and the grid reads as broken. Sorting
   fiscally (Apr=1 .. Mar=12) opens the page on the months that hold data. */
const FISCAL_MONTH_ORD = 'IFF(FY_MONTH >= 4, FY_MONTH - 3, FY_MONTH + 9)';

// Shared filter builder for the two ref-data browse grids.
function refDataWhere(q) {
  const fys     = parseMulti(q.fys);
  const months  = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const stCds   = parseMulti(q.st_cds);
  const majCats = parseMulti(q.maj_cats);
  const f = [];
  if (fys.length)     f.push(`FY_YEAR IN (${inList(fys)})`);
  if (months.length)  f.push(`FY_MONTH IN (${months.join(',')})`);
  if (stCds.length)   f.push(`ST_CD IN (${inList(stCds)})`);
  if (majCats.length) f.push(`MAJ_CAT IN (${inList(majCats)})`);
  return f.length ? `WHERE ${f.join(' AND ')}` : '';
}

/* ── Excel-style column filters, shared by the ref-data grids ──────────────
   One builder, two tables: SLV_FCT_DAY_REF and SLV_FCT_MTH_REF have different
   column lists and different date columns but the same filter semantics, and
   the month grid was left in CLIENT mode without it — its header filter listed
   only the values on the loaded page (one store's categories out of 14.7 lakh
   rows) and ticking one filtered inside those 100 rows.

   Values are compared as TEXT — CAST(col AS VARCHAR), dates via TO_CHAR — so
   the comparison matches exactly the string /distinct handed the dropdown, for
   dates and numbers alike. (The Day Wise Contribution twin further down
   compares numerics NUMERICALLY; the two conventions are deliberately not
   merged, because merging them would change what that working page matches.)

   Column names are whitelisted against `allowed`; every VALUE is a named bind,
   so nothing user-supplied is interpolated. `skip` leaves one column out, which
   is what lets a dropdown show its column's full value list even when that
   column already has a filter applied. */
function makeGridFilters(allowed, dateCols) {
  const valExpr = col => dateCols.has(col)
    ? `TO_CHAR(${col}, 'YYYY-MM-DD')`
    : `CAST(${col} AS VARCHAR)`;

  const build = (filters, skip = null) => {
    const clauses = [];
    const binds   = {};
    let i = 0;
    for (const [col, vals] of Object.entries(filters || {})) {
      if (!allowed.has(col) || col === skip) continue;
      if (!Array.isArray(vals) || vals.length === 0) continue;
      const expr  = valExpr(col);
      const names = [];
      let hasBlank = false;
      for (const v of vals) {
        if (v === '' || v == null) { hasBlank = true; continue; }
        const pn = `g_${i++}`;
        names.push('@' + pn);
        binds[pn] = String(v);
      }
      const parts = [];
      if (names.length) parts.push(`${expr} IN (${names.join(', ')})`);
      /* A ticked BLANK is the empty string the grid shows for an empty cell, and
         /distinct produces it via COALESCE(expr,'') — which collapses BOTH a NULL
         and an empty text value. Matching only IS NULL would offer a value that
         then matches nothing. `expr` is always VARCHAR, so the '' test is safe on
         numbers and dates too (neither ever casts to an empty string). */
      if (hasBlank)     parts.push(`(${col} IS NULL OR ${expr} = '')`);
      if (parts.length) clauses.push('(' + parts.join(' OR ') + ')');
    }
    return { clauses, where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', binds };
  };

  return { valExpr, build };
}

/* ── Month Ref Data: the grid's own columns, sort and in-grid filters ──────
   MONTH_DATE is the only date column, so it is the only one the shared builder
   renders as 'YYYY-MM-DD'. UPDATE_DT is selected but deliberately NOT filterable
   or sortable: it is a load stamp the page does not show as a column, and
   offering a filter over 14.7 lakh distinct timestamps is not a feature. */
const MREF_COLS = [
  'FY_YEAR', 'FY_MONTH', 'MONTH_DATE', 'MONTH_NAME', 'ST_CD', 'ST_NM',
  // SEG / DIV / SUB_DIV are the product master's hierarchy above MAJ_CAT, not
  // columns of the fact table — see MREF_FROM (declared with the table
  // constants) for where they come from and what joining them excludes.
  'SEG', 'DIV', 'SUB_DIV',
  'MAJ_CAT', 'SSN',
  'ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL', 'ACT_AVG_STK_Q', 'ACT_AVG_STK_V',
  'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL', 'LYSP_AVG_STK_Q', 'LYSP_AVG_STK_V',
  /* Season Condition (db-scripts/444): LYSM for the saved seasons, LYSP for the
     rest — filled by Save on the page and re-applied after every load. */
  'FINAL_LYSP_SALE_Q', 'FINAL_LYSP_SALE_V', 'FINAL_LYSP_GM_VAL',
  /* THE LYSM FAMILY WAS NEVER SELECTED HERE. SLV_FCT_MTH_REF has carried
     LYSM_SALE_Q/V, LYSM_GM_VAL and LYSM_AVG_STK_Q/V since it was created, and
     SP_AKS_MTH_REF_LOAD has a LYSM_SALE and a LYSM_STK block that write them —
     933,159 and 1,469,309 rows on FY 2026-27 — but the grid asked for the ACT
     and LYSP families only, so a third of the loaded measures were invisible
     and the LYSM blocks looked like they did nothing. Added 2026-09-10. */
  'LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL', 'LYSM_AVG_STK_Q', 'LYSM_AVG_STK_V',
];

// The hierarchy join is declared with the table constants (MREF_FROM, above) —
// the Category picker registered before this point needs it too.
const MREF_ALLOWED      = new Set(MREF_COLS);
const MREF_DATE_COLS    = new Set(['MONTH_DATE']);
/* 2000, not the Day grid's 1000: MEASURED, SLV_FCT_MTH_REF holds 1,128 distinct
   MAJ_CAT (and 426 ST_CD) on 2026-09-09, so a 1,000 cap would have quietly left
   128 categories off the tick list. The dropdown's own search box still narrows
   server-side when a column really does exceed this. */
const MREF_DISTINCT_CAP = 2000;
const MREF_GF           = makeGridFilters(MREF_ALLOWED, MREF_DATE_COLS);
const MREF_SELECT       = `${MREF_COLS.join(', ')}, UPDATE_DT`;

/* Default order stays fiscal (Apr..Mar) — see FISCAL_MONTH_ORD above. A header
   sort REPLACES it entirely rather than being appended, so "sort by Store"
   means store order, not store-within-month. */
function mrefOrderBy(sort, dir) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (sort && MREF_ALLOWED.has(sort)) return `ORDER BY ${sort} ${d}`;
  return `ORDER BY FY_YEAR, ${FISCAL_MONTH_ORD}, ST_CD, MAJ_CAT`;
}

// GET /month-ref-data — paginated browse of monthly ref data
router.get('/month-ref-data', ANY_PLAN, asyncHandler(async (req, res) => {
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;
  const scope  = refDataWhere(req.query);
  /* The filter panel's scope and the header filters are ANDed into ONE where.
     Every measure here is a stored column, so — unlike the Day Ref grid, whose
     LYSP_DAY_CONTRI is a window function that has to be computed in a CTE
     first — there is nothing that must be filtered late. */
  const { clauses, binds } = MREF_GF.build(parseDwcFilters(req.query.filters));
  const where   = mergeWhere(scope, clauses);
  const orderBy = mrefOrderBy(req.query.sort, req.query.dir);
  const [countRow, data, meta] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${MREF_FROM} ${where}`, binds),
    sf.query(`
      SELECT ${MREF_SELECT}
      FROM ${MREF_FROM} ${where}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset}`, binds),
    /* Base table, not MREF_FROM (perf, 24-Nov-2026): every join in MREF_FROM is
       a LEFT join to one row per key, so the row count is the same, and on the
       bare table it is answered from metadata instead of re-running the joins
       (that read cost ~7 s per page on AKS_WH_XS). */
    sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF`),
  ]);
  res.json({
    data, total: Number(countRow.TOTAL), page, limit,
    last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
  });
}));

/* ── Month Ref Data: dynamic GROUP BY ──────────────────────────────────────
   The caller picks the dimensions (`group_cols`), the same way the Day Wise and
   D-Weekly custom views do; there is no fixed set of "levels" here because the
   useful combination is never the same twice — Segment x Month, Store x
   Division, Category alone.

   ONLY the eight dimension columns can be grouped. Every one is checked against
   this map, so `group_cols` reaches the SQL as a key of an object literal
   declared here and never as caller text — the same rule the rest of this file
   follows for identifiers.

   THE FILTERS APPLY BEFORE THE AGGREGATE, which is what makes the grouped view
   and the detail grid two views of one number: the panel scope and the header
   filters build exactly the same WHERE, and only the SELECT changes. */
const MREF_GROUP_DIMS = {
  FY_YEAR:    { expr: 'FY_YEAR',    label: 'FY'           },
  FY_MONTH:   { expr: 'FY_MONTH',   label: 'Month'        },
  MONTH_NAME: { expr: 'MONTH_NAME', label: 'Month Name'   },
  // The month-start date. 1:1 with FY_MONTH inside a fiscal year, so grouping
  // by both is harmless duplication rather than a finer split — it is here
  // because a report often wants the date itself in the row, not M04.
  MONTH_DATE: { expr: 'MONTH_DATE', label: 'Month Date'   },
  ST_CD:      { expr: 'ST_CD',      label: 'Store'        },
  // Groupable too, so "Store" in a roll-up can carry its name. Grouping by the
  // name ALONE would merge two stores that share one, which is why the code
  // stays the dimension people reach for first.
  ST_NM:      { expr: 'ST_NM',      label: 'Store Name'   },
  SEG:        { expr: 'SEG',        label: 'Segment'      },
  DIV:        { expr: 'DIV',        label: 'Division'     },
  SUB_DIV:    { expr: 'SUB_DIV',    label: 'Sub Division' },
  MAJ_CAT:    { expr: 'MAJ_CAT',    label: 'Category'     },
  SSN:        { expr: 'SSN',        label: 'Season'       },
};

/* Sale measures are sums. STOCK IS NOT.

   ACT_AVG_STK_Q/V is a MONTHLY AVERAGE for one store x category — the average
   daily stock in that month. Adding those up across stores and categories is
   right (a store's average stock IS the sum of its categories'), but adding
   them up across MONTHS is not: twelve months of "average 100 units" is 100
   on average, not 1,200. So the stock measures are divided by the number of
   distinct months in the group. When FY_MONTH is one of the grouping columns
   that divisor is 1 and the expression collapses to the plain sum, which is
   why it is written once and used in both cases rather than branching.

   FY_YEAR is in the divisor key because two fiscal years both contain a month
   4; counting DISTINCT FY_MONTH alone would divide a two-year scope by 12
   instead of 24.

   And the divisor counts only the months where THAT measure is non-zero, per
   measure — which is the same rule SP_AKS_MTH_REF_LOAD itself uses one level
   down (it divides daily stock by the COUNT of days whose qty <> 0, db-script
   250). It matters: on FY 2026-27 only Apr..Sep carry stock, so a flat divisor
   of 12 would report barely half the real average and call the six unloaded
   future months "zero stock". A group with no stock at all divides by NULL and
   renders as an em dash — "not measured", which is not the same as zero. */
const monthsWith = (col) =>
  `NULLIF(COUNT(DISTINCT IFF(COALESCE(${col}, 0) <> 0, FY_YEAR || '-' || FY_MONTH, NULL)), 0)`;
const avgOverMonths = (col) => `SUM(COALESCE(${col}, 0)) / ${monthsWith(col)}`;

/* No ROW_COUNT. A "Rows" column counting the detail lines behind each group
   was here and was not wanted (2026-09-10) — the grouped view is read for the
   measures, not for how many rows produced them. */
const MREF_GROUP_MEASURES = {
  ACT_SALE_Q:     'SUM(COALESCE(ACT_SALE_Q, 0))',
  ACT_SALE_V:     'SUM(COALESCE(ACT_SALE_V, 0))',
  ACT_GM_VAL:     'SUM(COALESCE(ACT_GM_VAL, 0))',
  ACT_AVG_STK_Q:  avgOverMonths('ACT_AVG_STK_Q'),
  ACT_AVG_STK_V:  avgOverMonths('ACT_AVG_STK_V'),
  LYSP_SALE_Q:    'SUM(COALESCE(LYSP_SALE_Q, 0))',
  LYSP_SALE_V:    'SUM(COALESCE(LYSP_SALE_V, 0))',
  LYSP_GM_VAL:    'SUM(COALESCE(LYSP_GM_VAL, 0))',
  FINAL_LYSP_SALE_Q: 'SUM(COALESCE(FINAL_LYSP_SALE_Q, 0))',
  FINAL_LYSP_SALE_V: 'SUM(COALESCE(FINAL_LYSP_SALE_V, 0))',
  FINAL_LYSP_GM_VAL: 'SUM(COALESCE(FINAL_LYSP_GM_VAL, 0))',
  LYSP_AVG_STK_Q: avgOverMonths('LYSP_AVG_STK_Q'),
  LYSP_AVG_STK_V: avgOverMonths('LYSP_AVG_STK_V'),
  LYSM_SALE_Q:    'SUM(COALESCE(LYSM_SALE_Q, 0))',
  LYSM_SALE_V:    'SUM(COALESCE(LYSM_SALE_V, 0))',
  LYSM_GM_VAL:    'SUM(COALESCE(LYSM_GM_VAL, 0))',
  LYSM_AVG_STK_Q: avgOverMonths('LYSM_AVG_STK_Q'),
  LYSM_AVG_STK_V: avgOverMonths('LYSM_AVG_STK_V'),
};

const parseGroupCols = (raw) => [...new Set(
  String(raw || '').split(',').map(s => s.trim().toUpperCase()).filter(k => MREF_GROUP_DIMS[k]),
)];

// GET /month-ref-data/grouped — the same rows, aggregated to the picked dims.
/* ── Month Ref Data: Season Condition (db-scripts/444) ─────────────────────
   GET  -> every season of the product master + the saved condition.
   POST { seasons: [...] } -> save it and fill FINAL_LYSP_* on EVERY row:
   those seasons take LYSM, every other season takes LYSP. Same permission as
   the page's Load-from-proc, since it rewrites the table. */
const mthRefFinal = require('../../db/mthRefFinalLysp');
router.get('/month-ref-data/final-lysp', ANY_PLAN, asyncHandler(async (_req, res) => {
  const [seasons, cfg] = await Promise.all([mthRefFinal.listSeasons(), mthRefFinal.getConfig()]);
  res.json({ seasons, saved: cfg });
}));
router.post('/month-ref-data/final-lysp', requirePermission('aks_md_mref:view'), asyncHandler(async (req, res) => {
  const seasons = mthRefFinal.cleanSeasons(req.body?.seasons);
  const t0 = Date.now();
  const out = await mthRefFinal.saveAndApply(seasons, req.user?.username);
  console.log(`[aks month-ref final-lysp] ${req.user?.username || '?'} seasons=[${seasons}] `
            + `-> ${out.rows} rows, ${out.lysmRows} LYSM, ${Date.now() - t0}ms`);
  res.json({ ok: true, ...out, ms: Date.now() - t0 });
}));

router.get('/month-ref-data/grouped', ANY_PLAN, asyncHandler(async (req, res) => {
  const dims = parseGroupCols(req.query.group_cols);
  if (!dims.length) {
    return res.status(400).json({ error: 'group_cols must name at least one of: ' + Object.keys(MREF_GROUP_DIMS).join(', ') });
  }
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;

  const scope = refDataWhere(req.query);
  const { clauses, binds } = MREF_GF.build(parseDwcFilters(req.query.filters));
  const where = mergeWhere(scope, clauses);

  const groupSql  = dims.map(k => MREF_GROUP_DIMS[k].expr).join(', ');
  const selectSql = [
    ...dims.map(k => `${MREF_GROUP_DIMS[k].expr} AS ${k}`),
    ...Object.entries(MREF_GROUP_MEASURES).map(([k, e]) => `${e} AS ${k}`),
  ].join(',\n           ');

  /* A sort may name a grouping column or a measure — both are aliases of this
     SELECT, so both are checked against the two maps and never taken raw. */
  const sortKey = String(req.query.sort || '').toUpperCase();
  const dir     = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderBy = (dims.includes(sortKey) || MREF_GROUP_MEASURES[sortKey])
    ? `ORDER BY ${sortKey} ${dir}`
    : `ORDER BY ${dims.map(k => k).join(', ')}`;

  /* ONE query (perf, 24-Nov-2026): the number of groups rides on every row as
     COUNT(*) OVER () - evaluated after GROUP BY, before LIMIT - so the scan and
     the joins run once instead of twice. */
  const rows = await sf.query(
    `SELECT ${selectSql},
            COUNT(*) OVER () AS "__TOTAL"
       FROM ${MREF_FROM} ${where}
      GROUP BY ${groupSql}
      ${orderBy}
      LIMIT ${limit} OFFSET ${offset}`, binds);
  let total = rows.length ? Number(rows[0].__TOTAL) : 0;
  if (!rows.length && offset > 0) {   // a page past the end: still report the real count
    const c = await sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM (
         SELECT ${groupSql} FROM ${MREF_FROM} ${where} GROUP BY ${groupSql})`, binds);
    total = Number(c.TOTAL);
  }
  const data = rows.map(({ __TOTAL, ...r }) => r);
  res.json({ data, total, page, limit, group_cols: dims });
}));

/* GET /month-ref-data/totals - one line over the whole filtered scope (panel
   scope + header filters), the grid's totals row in both views. Same measure
   rules as the grouped view: sales summed, stock averaged over the months that
   carry it. */
router.get('/month-ref-data/totals', ANY_PLAN, asyncHandler(async (req, res) => {
  const scope = refDataWhere(req.query);
  const { clauses, binds } = MREF_GF.build(parseDwcFilters(req.query.filters));
  const sel = Object.entries(MREF_GROUP_MEASURES).map(([k, e]) => `${e} AS ${k}`).join(', ');
  const row = await sf.queryOne(`SELECT ${sel} FROM ${MREF_FROM} ${mergeWhere(scope, clauses)}`, binds);
  res.json({ totals: row || {} });
}));

// GET /month-ref-data/distinct — value list for ONE column's in-grid filter,
// answered from the whole scope rather than the page the browser is holding.
// The other columns' filters ARE applied, so the list reflects what is on
// screen; this column's own filter is not, so a filter can be widened again.
router.get('/month-ref-data/distinct', ANY_PLAN, asyncHandler(async (req, res) => {
  const col = String(req.query.col || '');
  if (!MREF_ALLOWED.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const search = String(req.query.search || '').trim();
  if (MASTER_VALUE_SRC[col]) return res.json(await masterValues(col, search, MREF_DISTINCT_CAP));
  const scope  = refDataWhere(req.query);
  const { clauses, binds } = MREF_GF.build(parseDwcFilters(req.query.filters), col);
  const val = `COALESCE(${MREF_GF.valExpr(col)}, '')`;

  const extra = [...clauses];
  // ILIKE, not LIKE: a search for "jeans" must match "JEANS" (lesson 9).
  if (search) { binds.like = `%${search}%`; extra.push(`${val} ILIKE @like`); }

  const rows = await sf.query(
    `SELECT DISTINCT ${val} AS V FROM ${MREF_FROM} ${mergeWhere(scope, extra)}
     ORDER BY 1 LIMIT ${MREF_DISTINCT_CAP + 1}`, binds);
  const values = rows.map(r => (r.V == null ? '' : String(r.V)));
  res.json({
    values: values.slice(0, MREF_DISTINCT_CAP),
    capped: values.length > MREF_DISTINCT_CAP,
  });
}));

/* ── Month Ref Data: PIVOT — months across the top ──────────────────────────
   Rows are the picked dimensions (any of MREF_GROUP_DIMS except the four month
   ones, which ARE the columns); columns are one block per FY x month in scope,
   each holding the picked measures, then a TOTAL block.

   Same WHERE as the grid and /grouped — panel scope + header filters — so the
   pivot, the grouped view and the detail rows are three views of one number.
   A month cell is that month's value: stock needs no averaging inside a single
   month. TOTAL uses MREF_GROUP_MEASURES, so stock there is the average over
   the months that carry it, exactly as the grouped view shows it.

   Pivoted in Snowflake (conditional aggregation), paged like /grouped; the
   export streams the same SQL without the LIMIT through streamPivotExport. */
const MREF_PIVOT_MONTH_DIMS = new Set(['FY_YEAR', 'FY_MONTH', 'MONTH_NAME', 'MONTH_DATE']);
const MREF_PIVOT_MAX_MONTHS = 36;
const MREF_MON = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MREF_MEASURE_LABEL = {
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Val', LYSP_GM_VAL: 'LYSP GM',
  LYSP_AVG_STK_Q: 'LYSP Stk Q', LYSP_AVG_STK_V: 'LYSP Stk V',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Val', LYSM_GM_VAL: 'LYSM GM',
  LYSM_AVG_STK_Q: 'LYSM Stk Q', LYSM_AVG_STK_V: 'LYSM Stk V',
  ACT_SALE_Q: 'Act Qty', ACT_SALE_V: 'Act Val', ACT_GM_VAL: 'Act GM',
  ACT_AVG_STK_Q: 'Act Stk Q', ACT_AVG_STK_V: 'Act Stk V',
};
const mrefPivotLabelOf = k => MREF_GROUP_DIMS[k]?.label || MREF_MEASURE_LABEL[k] || k;

/* "Apr-25" for FY 2025-26 month 4, "Jan-26" for its month 1. */
function mrefMonthLabel(fy, m) {
  const start = parseInt(String(fy), 10);
  if (!Number.isFinite(start)) return `${MREF_MON[m] || m} ${fy}`;
  return `${MREF_MON[m] || m}-${String(m >= 4 ? start : start + 1).slice(-2)}`;
}

/* fy_months=2026-27:4,2026-27:5 - the exact months the pivot setup ticked (02-Nov-2026: the
   Sale Plan Live pivot on Month / Variant Ref Data). FY and month are validated, never raw. */
function refFyMonthsClause(raw) {
  const pairs = String(raw || '').split(',').map(s => s.trim()).map(s => {
    const [fy, m] = s.split(':');
    const mi = parseInt(m, 10);
    return /^\d{4}-\d{2}$/.test(fy || '') && mi >= 1 && mi <= 12 ? `('${fy}', ${mi})` : null;
  }).filter(Boolean);
  return pairs.length ? [`(FY_YEAR, FY_MONTH) IN (${pairs.join(', ')})`] : [];
}

/* The pivot's grand total row: the same cells over the whole filtered scope, one row. */
function pivotTotalsSql(cellSelect, from, where) {
  return `SELECT ${cellSelect} FROM ${from} ${where}`;
}

/* Builds the pivot for one request. Everything that reaches the SQL as an
   identifier is a key of MREF_GROUP_DIMS / MREF_GROUP_MEASURES or a month key
   built here from database values; FY values go in through esc(). */
async function mrefPivotSql(q) {
  const dims = parseGroupCols(q.group_cols).filter(k => !MREF_PIVOT_MONTH_DIMS.has(k));
  if (!dims.length) {
    return { error: 'Pick at least one row column (Store, Segment, Division, Sub Division, Category ...).' };
  }
  const measures = [...new Set(String(q.measures || '').split(',')
    .map(s => s.trim().toUpperCase()).filter(k => MREF_GROUP_MEASURES[k]))];
  if (!measures.length) return { error: 'Pick at least one value column.' };

  const scope = refDataWhere(q);
  const { clauses, binds } = MREF_GF.build(parseDwcFilters(q.filters));
  const where = mergeWhere(scope, [...clauses, ...refFyMonthsClause(q.fy_months)]);

  const monthRows = await sf.query(
    `SELECT FY_YEAR AS FY, FY_MONTH AS M FROM ${MREF_FROM} ${where}
      GROUP BY FY_YEAR, FY_MONTH ORDER BY FY_YEAR, ${FISCAL_MONTH_ORD}`, binds);
  if (monthRows.length > MREF_PIVOT_MAX_MONTHS) {
    return { error: `${monthRows.length} months are in scope — narrow Fiscal Year / Month to ${MREF_PIVOT_MAX_MONTHS} or fewer.` };
  }
  const months = monthRows.map(r => {
    const fy = String(r.FY), m = Number(r.M);
    return { key: `M${fy.replace(/[^0-9A-Za-z]/g, '_')}_${String(m).padStart(2, '0')}`, fy, month: m, label: mrefMonthLabel(fy, m) };
  });
  const periods = [...months.map(x => x.key), 'TOTAL'];

  const groupSql = dims.map(k => MREF_GROUP_DIMS[k].expr).join(', ');
  const cellCols = [
    ...months.flatMap(x => measures.map(meas =>
      `SUM(IFF(FY_YEAR = '${esc(x.fy)}' AND FY_MONTH = ${x.month}, COALESCE(${meas}, 0), 0)) AS ${x.key}__${meas}`)),
    ...measures.map(meas => `${MREF_GROUP_MEASURES[meas]} AS TOTAL__${meas}`),
  ];
  const selectSql = [...dims.map(k => `${MREF_GROUP_DIMS[k].expr} AS ${k}`), ...cellCols].join(',\n           ');
  const cellKeys = new Set(periods.flatMap(p => measures.map(meas => `${p}__${meas}`)));

  // A sort names a row column or a cell — both checked, never taken raw.
  const sortKey = String(q.sort || '').toUpperCase();
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderBy = (dims.includes(sortKey) || cellKeys.has(sortKey))
    ? `ORDER BY ${sortKey} ${dir} NULLS LAST, ${dims.join(', ')}`
    : `ORDER BY ${dims.join(', ')}`;

  const base = `SELECT ${selectSql}
      FROM ${MREF_FROM} ${where}
     GROUP BY ${groupSql}
     ${orderBy}`;
  return {
    dims, measures, months, periods, binds, allSql: base,
    countSql: `SELECT COUNT(*) AS TOTAL FROM (SELECT ${groupSql} FROM ${MREF_FROM} ${where} GROUP BY ${groupSql})`,
    totalsSql: pivotTotalsSql(cellCols.join(',\n           '), MREF_FROM, where),
  };
}

// GET /month-ref-data/pivot — one page of the pivot, plus its month columns.
router.get('/month-ref-data/pivot', ANY_PLAN, asyncHandler(async (req, res) => {
  const page  = parseInt(req.query.page, 10) || 1;
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 5000);
  const built = await mrefPivotSql(req.query);
  if (built.error) return res.status(400).json({ error: built.error });
  const withTotals = req.query.with_totals === '1';
  const [countRow, data, totals] = await Promise.all([
    sf.queryOne(built.countSql, built.binds),
    sf.query(`${built.allSql} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, built.binds),
    withTotals ? sf.queryOne(built.totalsSql, built.binds) : null,
  ]);
  res.json({
    data, total: Number(countRow.TOTAL), page, limit,
    dims: built.dims, measures: built.measures,
    months: built.months.map(({ key, label }) => ({ key, label })),
    ...(withTotals ? { totals: totals || {} } : {}),
  });
}));

// GET /month-ref-data/pivot-export — the whole pivot as .xlsx, streamed.
// GET /month-ref-data/pivot-export-csv — the same pivot as CSV (02-Nov-2026).
const mrefPivotExport = csv => asyncHandler(async (req, res) => {
  if (busy(res)) return;
  const releaseExportSlot = holdExportSlot(res);
  try {
    const built = await mrefPivotSql(req.query);
    if (built.error) return res.status(400).json({ error: built.error });
    const labels = new Map([...built.months.map(x => [x.key, x.label]), ['TOTAL', 'Total']]);
    await (csv ? streamPivotCsv : streamPivotExport)(res, {
      sql: built.allSql, binds: built.binds,
      dimKeys: built.dims, metricKeys: built.measures,
      periods: built.periods, periodLabel: p => labels.get(p) || p,
      labelOf: mrefPivotLabelOf, sheetName: 'Month Ref Pivot',
      filename: `MonthRef_Pivot_${new Date().toISOString().slice(0, 10)}.${csv ? 'csv' : 'xlsx'}`,
    });
  } finally { releaseExportSlot(); }
});
router.get('/month-ref-data/pivot-export', ANY_PLAN, mrefPivotExport(false));
router.get('/month-ref-data/pivot-export-csv', ANY_PLAN, mrefPivotExport(true));

/* ── Day Ref Data: in-grid (Excel-style) column filters ────────────────────
   The grid ran DataTable in CLIENT mode, so its header filter listed only the
   values on the loaded page — one store's consumable categories out of 1.68
   crore rows — and ticking one filtered inside those 100 rows. This is the same
   server-side treatment /day-wise-contribution already has, and the same one
   masterData.js's generic grid got.

   Values are compared as TEXT — CAST(col AS VARCHAR) — because that is exactly
   what /day-ref-data/distinct hands the dropdown, so what the user ticked is
   what the WHERE matches, for dates and numbers alike. (The DWC twin above
   compares numerics numerically instead; the two conventions are not merged
   because merging them would change what the working DWC page matches.)
   ------------------------------------------------------------------------- */
const DREF_BASE_COLS = [
  'FY_YEAR', 'FY_MONTH', 'CAL_DATE', 'LYSP_DATE', 'ST_CD', 'MAJ_CAT',
  'ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL', 'ACT_AVG_STK_Q', 'ACT_AVG_STK_V',
  'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL', 'LYSP_AVG_STK_Q', 'LYSP_AVG_STK_V',
  'LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL', 'LYSM_AVG_STK_Q', 'LYSM_AVG_STK_V',
];
// Each day's LYSP_SALE_V as a share of its full calendar-month total for the
// same store + category. NOT a stored column — SLV_FCT_DAY_REF has no such
// field, which is why it can never appear in a WHERE and why the filtered paths
// below wrap it in a CTE first.
/* Same GREATEST(...,0) floor on numerator AND denominator as the Generate step —
   see the long note there. These two MUST agree: this expression is what Day Ref Data
   shows live, Generate is what lands in SLV_DAY_WISE_CONTRIBUTION, and if only one is
   floored the browse and the saved table disagree for every store with a returns-heavy
   day, which reads as a data bug rather than two formulas. */
const DREF_CONTRI_EXPR = `GREATEST(LYSP_SALE_V, 0) * 1.0
               / NULLIF(SUM(GREATEST(LYSP_SALE_V, 0)) OVER (
                     PARTITION BY YEAR(CAL_DATE), MONTH(CAL_DATE), ST_CD, MAJ_CAT
                 ), 0)`;

/* Store attributes shown next to every day row. They are NOT on SLV_FCT_DAY_REF
   (a pure fact table: dates, store, category, three metric families) — they come
   from the planning store master. Named as the Monthly Plan already names them
   (STORE_STATUS / ST_OP_DATE / STATE) so one column means one thing across the
   module; STATUS there is the vintage code OLD / NEW / UPC, not open-vs-closed. */
/* SSN (user 03-Nov-2026) rides the same joined set: it is not on the fact either —
   it is Month Ref Data's season map (SSN_MAP_SQL: AKS product master, else the ZMC
   master), one row per category, so the join cannot fan out a measure. */
const DREF_STORE_COLS = ['STORE_STATUS', 'ST_OP_DATE', 'STATE', 'SSN'];
const DREF_STORE_SET  = new Set(DREF_STORE_COLS);

/* The master folded in as a derived table rather than a join written into each
   statement: `f.*` exposes exactly ONE ST_CD, so refDataWhere, the grid filters
   and ORDER BY keep referring to bare column names and nothing turns ambiguous.
   LEFT, so a day row whose store is missing from the 666-row planning master
   still appears (with blank attributes) instead of silently vanishing — that
   master is small enough for this to be a broadcast join. */
const DREF_JOINED = `(SELECT f.*,
                             sm.STATUS  AS STORE_STATUS,
                             sm.OP_DATE AS ST_OP_DATE,
                             sm.STATE   AS STATE,
                             ssn.SSN    AS SSN
                        FROM ${FCT_DAY_REF} f
                        LEFT JOIN ${DIM_STORE} sm ON sm.ST_CD = f.ST_CD
                        LEFT JOIN ${MREF_SSN_MAP} ssn ON ssn.MAJ_CAT = UPPER(f.MAJ_CAT))`;

const DREF_DISTINCT_CAP = 1000;
const DREF_DATE_COLS = new Set(['CAL_DATE', 'LYSP_DATE', 'ST_OP_DATE']);
const DREF_ALLOWED   = new Set([...DREF_BASE_COLS, ...DREF_STORE_COLS, 'LYSP_DAY_CONTRI']);
// Dates are normalised to 'YYYY-MM-DD' so the list is clean AND round-trips
// through an IN clause without timezone surprises; everything else is cast so
// the comparison is the same string the dropdown was given.
const DREF_GF = makeGridFilters(DREF_ALLOWED, DREF_DATE_COLS);
const drefValExpr = DREF_GF.valExpr;

// One WHERE from a `WHERE ...` string plus extra clauses, so neither an empty
// scope nor an empty clause list can emit a stray keyword or a second WHERE.
function mergeWhere(scope, extra = []) {
  const parts = [];
  const s = String(scope || '').trim();
  if (s) parts.push(s.replace(/^WHERE\s+/i, ''));
  for (const c of extra) if (c) parts.push(c);
  return parts.length ? `WHERE ${parts.join(' AND ')}` : '';
}

// The Day Ref grid's clause builder IS the shared one above; only the column
// whitelist and the date-column set differ per table.
const buildDrefGridFilters = DREF_GF.build;

function drefOrderBy(sort, dir) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (sort && DREF_ALLOWED.has(sort)) return `ORDER BY ${sort} ${d}`;
  return `ORDER BY FY_YEAR, ${FISCAL_MONTH_ORD}, ST_CD, MAJ_CAT, CAL_DATE`;
}

/* The contribution is a window function over the whole month, so a grid filter
   must be applied AFTER it is computed, never inside its scope — filtering to
   one CAL_DATE first would shrink the partition and every percentage would come
   back as 100%. Hence: compute in a CTE, filter outside it. With no grid filter
   there is nothing to apply late, so the flat query is kept and the plan (and
   cost) of this page is exactly what it was. */
const drefCte = (scope, extraCol = 'UPDATE_DT') => `WITH base AS (
      SELECT ${DREF_BASE_COLS.join(', ')}, ${DREF_STORE_COLS.join(', ')},
             ${DREF_CONTRI_EXPR} AS LYSP_DAY_CONTRI${extraCol ? `,\n             ${extraCol}` : ''}
      FROM ${DREF_JOINED} ${scope}
    )`;

/* The caller's own column selection, honoured as a PROJECTION rather than
   trimmed in the browser. Export ships up to 10 lakh rows, and a user who has
   unticked half the Columns menu was still paying to transfer all 25 of them.
   Every name is whitelisted against DREF_ALLOWED — anything else is dropped,
   and an empty result falls back to the full list, so a stale or hostile `cols`
   can only ever return the normal grid, never arbitrary SQL. The order asked
   for is the order returned, which is what makes the CSV's column order the
   one on screen. */
function drefPickCols(raw) {
  const asked = String(raw || '').split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
  const seen  = new Set();
  const cols  = asked.filter(c => DREF_ALLOWED.has(c) && !seen.has(c) && seen.add(c));
  return cols.length ? cols : null;
}

// The SELECT list for a chosen column set: LYSP_DAY_CONTRI is not stored, so it
// is emitted as the window expression wherever it is asked for (the CTE path
// has already computed it by name and passes expr=false).
const drefSelectList = (cols, expr = true) => cols
  .map(c => (expr && c === 'LYSP_DAY_CONTRI') ? `${DREF_CONTRI_EXPR} AS LYSP_DAY_CONTRI` : c)
  .join(', ');

// GET /day-ref-data — paginated browse of daily ref data.
// LYSP_DAY_CONTRI is computed live: each day's LYSP_SALE_V as a share of its
// full calendar-month total for the same store + category.
/* The detail read as SQL, shared by the grid and the .xlsx export so the file is
   always the grid's rows. `dataSql(tail)` takes the LIMIT/OFFSET (or nothing). */
function drefDetailQuery(q) {
  const scope  = refDataWhere(q);
  const { where: gridWhere, binds } = buildDrefGridFilters(parseDwcFilters(q.filters));
  const orderBy = drefOrderBy(q.sort, q.dir);
  const pick    = drefPickCols(q.cols);

  const countSql = gridWhere
    ? `${drefCte(scope, null)} SELECT COUNT(*) AS TOTAL FROM base ${gridWhere}`
    : `SELECT COUNT(*) AS TOTAL FROM ${FCT_DAY_REF} ${scope}`;
  const dataSql = (tail = '') => (gridWhere
    ? `${drefCte(scope)} SELECT ${pick ? drefSelectList(pick, false) : '*'}
       FROM base ${gridWhere} ${orderBy}
       ${tail}`
    : `SELECT ${pick
          ? drefSelectList(pick)
          : `${DREF_BASE_COLS.join(', ')}, ${DREF_STORE_COLS.join(', ')},
              ${DREF_CONTRI_EXPR} AS LYSP_DAY_CONTRI,
              UPDATE_DT`}
       FROM ${/* the master join is only worth making when a store column was
                 actually asked for — an export of pure fact columns skips it */
              (pick && !pick.some(c => DREF_STORE_SET.has(c)))
                ? FCT_DAY_REF : DREF_JOINED} ${scope} ${orderBy}
       ${tail}`);
  return { scope, binds, countSql, dataSql, pick };
}

router.get('/day-ref-data', ANY_PLAN, asyncHandler(async (req, res) => {
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;
  const { scope, binds, countSql, dataSql: dataSqlOf } = drefDetailQuery(req.query);
  const dataSql = dataSqlOf(`LIMIT ${limit} OFFSET ${offset}`);

  // When the rows in scope were loaded (SP_AKS_DAY_REF_LOAD), for the "Last loaded" line above
  // the grid. UPDATE_DT is NTZ in the session zone (America/Los_Angeles on this account), so
  // NTZ -> LTZ -> UTC; the browser shows it in local time. Same as /day-wise-contribution.
  const utc = c => `TO_VARCHAR(CONVERT_TIMEZONE('UTC', ${c}::TIMESTAMP_LTZ), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
  const [countRow, data, meta, loaded] = await Promise.all([
    sf.queryOne(countSql, binds),
    sf.query(dataSql, binds),
    sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${FCT_DAY_REF}`),
    sf.queryOne(`SELECT ${utc('MAX(UPDATE_DT)')} AS LAST_UTC, ${utc('MIN(UPDATE_DT)')} AS FIRST_UTC
                   FROM ${FCT_DAY_REF} ${scope}`),
  ]);
  res.json({
    data, total: Number(countRow.TOTAL), page, limit,
    last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
    last_loaded_utc: loaded?.LAST_UTC || null, first_loaded_utc: loaded?.FIRST_UTC || null,
  });
}));

// GET /day-ref-data/distinct — value list for ONE column's in-grid filter,
// answered from the whole scope rather than the page the browser is holding.
// The other columns' filters ARE applied, so the list reflects what is on
// screen; this column's own filter is not, so a filter can be widened again.
router.get('/day-ref-data/distinct', ANY_PLAN, asyncHandler(async (req, res) => {
  const col = String(req.query.col || '');
  if (!DREF_ALLOWED.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const search  = String(req.query.search || '').trim();
  if (MASTER_VALUE_SRC[col]) return res.json(await masterValues(col, search, DREF_DISTINCT_CAP));
  const scope   = refDataWhere(req.query);
  const filters = parseDwcFilters(req.query.filters);
  const { clauses: gridClauses, binds } = buildDrefGridFilters(filters, col);
  const expr = drefValExpr(col);
  const val  = `COALESCE(${expr}, '')`;

  const extra = [...gridClauses];
  // ILIKE, not LIKE: a search for "jeans" must match "JEANS" (lesson 9).
  if (search) { binds.like = `%${search}%`; extra.push(`${val} ILIKE @like`); }

  // Only the computed column forces the CTE — a grid filter on a plain column
  // can be ANDed onto the scope, so opening a Store or Category filter does not
  // pay for a 1.68-crore-row window pass. LYSP_DAY_CONTRI has no such option:
  // it does not exist until the window has run.
  const needsCte = col === 'LYSP_DAY_CONTRI'
    || Object.prototype.hasOwnProperty.call(filters, 'LYSP_DAY_CONTRI');

  // The store attributes live on the master, so the fact table alone cannot
  // answer for them — but only pay for that join when this dropdown, or an
  // active filter, actually names one.
  const usesStore = DREF_STORE_SET.has(col)
    || Object.keys(filters).some(c => DREF_STORE_SET.has(c));

  // One WHERE built from parts, so an empty scope or an empty filter set cannot
  // produce two WHERE keywords in the same statement.
  const where = mergeWhere(needsCte ? '' : scope, extra);
  const sql = needsCte
    ? `${drefCte(scope, null)} SELECT DISTINCT ${val} AS V FROM base ${where}
       ORDER BY 1 LIMIT ${DREF_DISTINCT_CAP + 1}`
    : `SELECT DISTINCT ${val} AS V FROM ${usesStore ? DREF_JOINED : FCT_DAY_REF} ${where}
       ORDER BY 1 LIMIT ${DREF_DISTINCT_CAP + 1}`;

  const rows   = await sf.query(sql, binds);
  const values = rows.map(r => (r.V == null ? '' : String(r.V)));
  res.json({
    values: values.slice(0, DREF_DISTINCT_CAP),
    capped: values.length > DREF_DISTINCT_CAP,
  });
}));

/* ── Day Ref Data: dynamic GROUP BY ────────────────────────────────────────
   The Month Ref grid's /grouped, one grain down. The caller picks the
   dimensions (`group_cols`); each is checked against DREF_GROUP_DIMS, so only a
   key declared here ever reaches the SQL.

   Dates are grouped AND returned as 'YYYY-MM-DD' — the same text the header
   filters compare (DREF_GF.valExpr) — so "show the detail behind this line"
   can hand the value straight back as a filter and land on exactly the rows the
   total was built from.

   Same WHERE as the detail grid (panel scope + header filters); only the SELECT
   changes. LYSP_DAY_CONTRI is a share of one store x category x month and has no
   meaning once rows are added up, so it is not a measure here — but a header
   filter on it still applies, through the same CTE the detail grid uses. */
const DREF_GROUP_DIMS = {
  FY_YEAR:      'FY',
  FY_MONTH:     'Month',
  CAL_DATE:     'Date',
  LYSP_DATE:    'LYSP Date',
  ST_CD:        'Store',
  STORE_STATUS: 'Status',
  STATE:        'State',
  MAJ_CAT:      'Category',
  SSN:          'SSN',
};
const drefGroupExpr = k => (DREF_DATE_COLS.has(k) ? drefValExpr(k) : k);

/* Sale measures are sums. Stock is a DAILY figure, so across days it is an
   average — over the days where that measure is non-zero, the rule the month
   grid and SP_AKS_MTH_REF_LOAD use, so a day the stock was not loaded does not
   drag the average down. Within one day it is a plain sum (a store's stock is
   the sum of its categories'), which the divisor of 1 gives for free. */
const daysWith = (col) =>
  `NULLIF(COUNT(DISTINCT IFF(COALESCE(${col}, 0) <> 0, CAL_DATE, NULL)), 0)`;
const avgOverDays = (col) => `SUM(COALESCE(${col}, 0)) / ${daysWith(col)}`;
const DREF_GROUP_MEASURES = {
  LYSP_SALE_Q:    'SUM(COALESCE(LYSP_SALE_Q, 0))',
  LYSP_SALE_V:    'SUM(COALESCE(LYSP_SALE_V, 0))',
  LYSP_GM_VAL:    'SUM(COALESCE(LYSP_GM_VAL, 0))',
  LYSP_AVG_STK_Q: avgOverDays('LYSP_AVG_STK_Q'),
  LYSP_AVG_STK_V: avgOverDays('LYSP_AVG_STK_V'),
  LYSM_SALE_Q:    'SUM(COALESCE(LYSM_SALE_Q, 0))',
  LYSM_SALE_V:    'SUM(COALESCE(LYSM_SALE_V, 0))',
  LYSM_GM_VAL:    'SUM(COALESCE(LYSM_GM_VAL, 0))',
  LYSM_AVG_STK_Q: avgOverDays('LYSM_AVG_STK_Q'),
  LYSM_AVG_STK_V: avgOverDays('LYSM_AVG_STK_V'),
  ACT_SALE_Q:     'SUM(COALESCE(ACT_SALE_Q, 0))',
  ACT_SALE_V:     'SUM(COALESCE(ACT_SALE_V, 0))',
  ACT_GM_VAL:     'SUM(COALESCE(ACT_GM_VAL, 0))',
  ACT_AVG_STK_Q:  avgOverDays('ACT_AVG_STK_Q'),
  ACT_AVG_STK_V:  avgOverDays('ACT_AVG_STK_V'),
};

/* The grouped read as SQL — shared by /grouped and the .xlsx export, so a
   grouped download is exactly the grouped grid. Null when no valid dimension. */
function drefGroupedQuery(q) {
  const dims = [...new Set(String(q.group_cols || '').split(',')
    .map(s => s.trim().toUpperCase()).filter(k => DREF_GROUP_DIMS[k]))];
  if (!dims.length) return null;

  const scope   = refDataWhere(q);
  const filters = parseDwcFilters(q.filters);
  const { clauses, binds } = buildDrefGridFilters(filters);

  /* The FROM, cheapest first: the CTE only when the computed contribution is
     filtered on; the store-master join only when a store column is grouped or
     filtered on; otherwise the fact table alone. */
  const needsCte  = Object.prototype.hasOwnProperty.call(filters, 'LYSP_DAY_CONTRI');
  const usesStore = dims.some(k => DREF_STORE_SET.has(k))
    || Object.keys(filters).some(c => DREF_STORE_SET.has(c));
  const prefix = needsCte ? drefCte(scope, null) : '';
  const from   = needsCte ? 'base' : (usesStore ? DREF_JOINED : FCT_DAY_REF);
  const where  = mergeWhere(needsCte ? '' : scope, clauses);

  const groupSql  = dims.map(drefGroupExpr).join(', ');
  const selectSql = [
    ...dims.map(k => `${drefGroupExpr(k)} AS ${k}`),
    ...Object.entries(DREF_GROUP_MEASURES).map(([k, e]) => `${e} AS ${k}`),
  ].join(',\n           ');

  // A sort may name a grouping column or a measure — both are aliases of this
  // SELECT and both are checked against the two maps, never taken raw.
  const sortKey = String(q.sort || '').toUpperCase();
  const dir     = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderBy = (dims.includes(sortKey) || DREF_GROUP_MEASURES[sortKey])
    ? `ORDER BY ${sortKey} ${dir}`
    : `ORDER BY ${dims.join(', ')}`;

  return {
    dims, binds,
    countSql: `${prefix} SELECT COUNT(*) AS TOTAL FROM (
         SELECT ${groupSql} FROM ${from} ${where} GROUP BY ${groupSql})`,
    dataSql: (tail = '') => `${prefix} SELECT ${selectSql}
         FROM ${from} ${where}
        GROUP BY ${groupSql}
        ${orderBy}
        ${tail}`,
  };
}

// GET /day-ref-data/grouped — the same rows, aggregated to the picked dims.
router.get('/day-ref-data/grouped', ANY_PLAN, asyncHandler(async (req, res) => {
  const g = drefGroupedQuery(req.query);
  if (!g) {
    return res.status(400).json({ error: 'group_cols must name at least one of: ' + Object.keys(DREF_GROUP_DIMS).join(', ') });
  }
  const page   = parseInt(req.query.page, 10) || 1;
  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
  const offset = (page - 1) * limit;

  const [countRow, data] = await Promise.all([
    sf.queryOne(g.countSql, g.binds),
    sf.query(g.dataSql(`LIMIT ${limit} OFFSET ${offset}`), g.binds),
  ]);
  res.json({ data, total: Number(countRow.TOTAL), page, limit, group_cols: g.dims });
}));

/* ── Day Ref Data: PIVOT — months across the top (03-Nov-2026) ─────────────
   The same pivot as Sale Plan Live / Trf-In Saved, over SLV_FCT_DAY_REF: rows
   are the picked dimensions, columns one block per calendar month (YYYYMM of
   CAL_DATE) holding the picked measures, then a TOTAL block. Same scope (FY /
   month / store / category panel) and header filters as the grid; pivot header
   filters arrive merged into `filters`. Each measure keeps the grouped view's
   roll-up: sale = sum, stock = average over the days that carry stock — per
   month cell and over all months for TOTAL. LYSP Date / Month are not row
   options: the months ARE the columns. Date IS one (27-Nov-2026, users asked
   for it): a Date row fills only its own month's block, the rest read 0. */
const DREF_PIVOT_DIMS = ['FY_YEAR', 'CAL_DATE', 'ST_CD', 'STORE_STATUS', 'STATE', 'MAJ_CAT', 'SSN'];
// A row column as SQL: Date goes out as 'YYYY-MM-DD' text (not a timestamp), which
// also sorts in date order.
const drefPivotDimExpr = k => (k === 'CAL_DATE' ? `TO_VARCHAR(CAL_DATE, 'YYYY-MM-DD')` : k);
const DREF_PIVOT_LABELS = {
  FY_YEAR: 'FY', CAL_DATE: 'Date', ST_CD: 'Store', STORE_STATUS: 'Status', STATE: 'State', MAJ_CAT: 'Category', SSN: 'SSN',
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Val', LYSP_GM_VAL: 'LYSP GM',
  LYSP_AVG_STK_Q: 'LYSP Stk Q', LYSP_AVG_STK_V: 'LYSP Stk V',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Val', LYSM_GM_VAL: 'LYSM GM',
  LYSM_AVG_STK_Q: 'LYSM Stk Q', LYSM_AVG_STK_V: 'LYSM Stk V',
  ACT_SALE_Q: 'Act Qty', ACT_SALE_V: 'Act Val', ACT_GM_VAL: 'Act GM',
  ACT_AVG_STK_Q: 'Act Stk Q', ACT_AVG_STK_V: 'Act Stk V',
};
const DREF_PIVOT_MID = 'YEAR(CAL_DATE) * 100 + MONTH(CAL_DATE)';
const DREF_PIVOT_MON = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const drefPivotMonthLabel = mid => `${DREF_PIVOT_MON[mid % 100]}-${String(Math.floor(mid / 100)).slice(2)}`;
const drefIsStock = k => /_AVG_STK_[QV]$/.test(k);
// One measure, restricted to `cond` (a month) or over everything (cond = null).
function drefPivotCell(k, cond) {
  const v = cond ? `IFF(${cond}, COALESCE(${k}, 0), 0)` : `COALESCE(${k}, 0)`;
  if (!drefIsStock(k)) return `SUM(${v})`;
  const day = cond ? `IFF(${cond} AND COALESCE(${k}, 0) <> 0, CAL_DATE, NULL)`
                   : `IFF(COALESCE(${k}, 0) <> 0, CAL_DATE, NULL)`;
  return `SUM(${v}) / NULLIF(COUNT(DISTINCT ${day}), 0)`;
}

function drefPivotQuery(q) {
  const rowDims = [...new Set(String(q.groupCols || '').split(',').map(s => s.trim().toUpperCase()))]
    .filter(k => DREF_PIVOT_DIMS.includes(k));
  if (!rowDims.length) return { error: 'Pick at least one row column.' };
  const mets = [...new Set(String(q.measures || '').split(',').map(s => s.trim().toUpperCase()))]
    .filter(k => DREF_GROUP_MEASURES[k]);
  if (!mets.length) return { error: 'Pick at least one value.' };
  const months = [...new Set(String(q.monthIds || '').split(',').map(s => parseInt(s, 10))
    .filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))].sort((a, b) => a - b);
  if (!months.length) return { error: 'Pick at least one month.' };
  if (months.length > 24) return { error: `${months.length} months picked — pick 24 or fewer.` };

  const scope   = drefPivotScope(q);
  const filters = parseDwcFilters(q.filters);
  /* The embedded page carries its FY as a header filter (FY_YEAR = '2027-28');
     left in, every month of another FY came back 0. The picked months rule. */
  delete filters.FY_YEAR; delete filters.FY_MONTH;
  const { clauses, binds } = buildDrefGridFilters(filters);
  const needsCte = Object.prototype.hasOwnProperty.call(filters, 'LYSP_DAY_CONTRI');
  const prefix = needsCte ? drefCte(scope, null) : '';
  const from   = needsCte ? 'base' : DREF_JOINED;
  const where  = mergeWhere(needsCte ? '' : scope, [...clauses, `${DREF_PIVOT_MID} IN (${months.join(', ')})`]);

  const cells = [
    ...months.flatMap(mid => mets.map(k => `${drefPivotCell(k, `${DREF_PIVOT_MID} = ${mid}`)} AS "M${mid}__${k}"`)),
    ...mets.map(k => `${drefPivotCell(k, null)} AS "TOTAL__${k}"`),
  ];
  const periods = [...months.map(mid => `M${mid}`), 'TOTAL'];
  const cellKeys = new Set(periods.flatMap(p => mets.map(k => `${p}__${k}`)));
  const sortAsked = String(q.sortBy || '');
  const dir = String(q.sortDir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  // ORDER BY names resolve to the SELECT aliases (Date = its 'YYYY-MM-DD' text, which
  // sorts as a date); GROUP BY names resolve to the table's columns.
  const tie = rowDims.map(c => `${c} ASC`);
  const orderBy = (rowDims.includes(sortAsked) || cellKeys.has(sortAsked))
    ? [`"${sortAsked}" ${dir} NULLS LAST`, ...tie].join(', ')
    : tie.join(', ');
  const dimSel = rowDims.map(c => (c === drefPivotDimExpr(c) ? c : `${drefPivotDimExpr(c)} AS ${c}`));
  const body = `${prefix} SELECT ${[...dimSel, ...cells].join(', ')}
      FROM ${from} ${where}
      GROUP BY ${rowDims.join(', ')}
      ORDER BY ${orderBy}`;
  return {
    rowDims, mets, months, periods, binds,
    forPage: (page, pageSize) => `${body.replace(/ SELECT /, ' SELECT COUNT(*) OVER () AS "_TOTAL_ROWS", ')}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    forExport: () => body,
    forTotals: () => `${prefix} SELECT ${cells.join(', ')} FROM ${from} ${where}`,
  };
}

/* The pivot's month picker IS its month filter (24-Nov-2026, user: "show me all
   month in pivot"): the page's FY / month scope is ignored here, so every month in
   Day Ref is offered (Jan-26 .. Nov-27 sat in three FYs and only one was listed).
   Store / category scope still applies. */
const drefPivotScope = q => refDataWhere({ ...q, fys: '', months: '' });

// Every month in Day Ref (for the pivot's month picker) + the row / value options.
router.get('/day-ref-data/pivot-meta', ANY_PLAN, asyncHandler(async (req, res) => {
  const scope = drefPivotScope(req.query);
  const rows = await sf.query(
    `SELECT DISTINCT ${DREF_PIVOT_MID} AS MID FROM ${FCT_DAY_REF} ${scope} ORDER BY MID`);
  res.json({
    dims: DREF_PIVOT_DIMS.map(key => ({ key, label: DREF_PIVOT_LABELS[key] })),
    measures: Object.keys(DREF_GROUP_MEASURES).map(key => ({
      key, label: DREF_PIVOT_LABELS[key] || key,
      group: key.startsWith('LYSP') ? 'LYSP' : key.startsWith('LYSM') ? 'LYSM' : 'Actual' })),
    months: rows.map(r => Number(r.MID)).map(mid => ({ monthId: mid, label: drefPivotMonthLabel(mid) })),
  });
}));

router.get('/day-ref-data/pivot', ANY_PLAN, asyncHandler(async (req, res) => {
  const p = drefPivotQuery(req.query);
  if (p.error) return res.status(400).json({ error: p.error });
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
  const [rows, tot] = await Promise.all([
    sf.query(p.forPage(page, pageSize), p.binds),
    sf.query(p.forTotals(), p.binds),
  ]);
  res.json({
    rows: rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }),
    total: rows.length ? Number(rows[0]._TOTAL_ROWS) : 0, page, pageSize,
    totals: tot[0] || null, dims: p.rowDims, measures: p.mets,
    months: p.months.map(mid => ({ key: `M${mid}`, monthId: mid, label: drefPivotMonthLabel(mid) })),
  });
}));

router.get('/day-ref-data/pivot-export', ANY_PLAN, asyncHandler(async (req, res) => {
  const p = drefPivotQuery(req.query);
  if (p.error) return res.status(400).json({ error: p.error });
  const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');
  await streamPivotXlsx(res, {
    sql: p.forExport(), binds: p.binds,
    dimKeys: p.rowDims, metricKeys: p.mets, periods: p.periods,
    periodLabel: per => (per === 'TOTAL' ? 'Total' : drefPivotMonthLabel(Number(per.slice(1)))),
    labelOf: k => DREF_PIVOT_LABELS[k] || k,
    sheetName: 'Pivot',
    filename: `DAY_REF_PIVOT_${p.rowDims.join('-')}.xlsx`,
    // A stock average has no meaningful sum down the rows: leave it blank.
    totalOf: (m, _i, sum) => (drefIsStock(m) ? null : sum),
  });
}));

/* GET /day-ref-data-export — the DISPLAYED VIEW as .xlsx (operator, 15-Oct-2026).
   Detail or grouped (group_cols set), with the grid's scope, header filters,
   sort and VISIBLE columns in grid order. `cols` names the keys, `labels` (JSON
   {key: header}) the headings the grid shows, so the file reads like the screen.
   A grouped file's columns are picked out of its dimensions + measures.

   Streamed like /month-plan-day-wise-export (ExcelJS WorkbookWriter + sf.stream
   + xlsxBackpressure): counted first, refused past Excel's sheet limit rather
   than started and abandoned. */
const DREF_XLSX_ROW_CAP = 1_048_575;
router.get('/day-ref-data-export', ANY_PLAN, asyncHandler(async (req, res) => {
  const grouped = String(req.query.group_cols || '').trim() ? drefGroupedQuery(req.query) : null;
  if (String(req.query.group_cols || '').trim() && !grouped) {
    return res.status(400).json({ error: 'group_cols must name at least one of: ' + Object.keys(DREF_GROUP_DIMS).join(', ') });
  }
  const detail = grouped ? null : drefDetailQuery(req.query);
  const binds  = grouped ? grouped.binds : detail.binds;

  // Columns: the grid's visible keys, in order, restricted to what this read returns.
  const available = grouped
    ? [...grouped.dims, ...Object.keys(DREF_GROUP_MEASURES)]
    : (detail.pick || [...DREF_BASE_COLS, ...DREF_STORE_COLS, 'LYSP_DAY_CONTRI']);
  const asked = parseMulti(req.query.cols).map(k => String(k).toUpperCase());
  const keys  = (asked.length ? asked.filter(k => available.includes(k)) : []);
  const outKeys = keys.length ? keys : available;
  let labels = {};
  try { labels = JSON.parse(String(req.query.labels || '{}')) || {}; } catch (_) { labels = {}; }
  const labelOf = k => String(labels[k] ?? (grouped && DREF_GROUP_DIMS[k]) ?? k).slice(0, 120);

  const cnt = Number((await sf.queryOne(grouped ? grouped.countSql : detail.countSql, binds))?.TOTAL) || 0;
  if (cnt > DREF_XLSX_ROW_CAP) {
    return res.status(413).json({
      error: `That view is ${cnt.toLocaleString('en-IN')} rows — past Excel's `
           + `${DREF_XLSX_ROW_CAP.toLocaleString('en-IN')}-row sheet limit.`,
      hint: 'Narrow it with the filters or Group by, or use Export CSV.',
      rows: cnt, cap: DREF_XLSX_ROW_CAP,
    });
  }

  if (busy(res)) return;
  const releaseExportSlot = holdExportSlot(res);
  try {
    const ExcelJS = require('exceljs');
    const fname = grouped ? `DayRefData_by_${grouped.dims.join('-')}.xlsx` : 'DayRefData.xlsx';
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: res, useStyles: false, useSharedStrings: false, zip: { zlib: { level: 1 } },
    });
    const ws = wb.addWorksheet('Day Ref Data', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = outKeys.map(k => ({ header: labelOf(k), key: k, width: 16 }));
    ws.getRow(1).commit();

    // Dates as YYYY-MM-DD text (the grid's own format); everything else as is.
    const cell = v => (v instanceof Date ? v.toISOString().slice(0, 10) : (v ?? ''));
    const { gate } = xlsxBackpressure(res);
    let n = 0;
    try {
      await sf.stream(grouped ? grouped.dataSql() : detail.dataSql(), binds, async row => {
        ws.addRow(outKeys.map(k => cell(row[k]))).commit();
        n++;
        return gate();
      });
    } catch (err) {
      if (err && err.code === 'EXPORT_ABANDONED') {
        console.log(`[aks day-ref-export] abandoned by the client after ${n} rows`);
        return;
      }
      throw err;
    }
    await ws.commit();
    await wb.commit();
    console.log(`[aks day-ref-export] ${n} rows${grouped ? ` grouped by ${grouped.dims.join(',')}` : ''}`);
  } catch (err) {
    console.error('[aks day-ref-export] error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
  } finally { releaseExportSlot(); }
}));

/* ============================================================================
   GROUP B — Day Wise Contribution                                (5 endpoints)
   ============================================================================
   Day-of-week contribution %, computed on demand into SLV_DAY_WISE_CONTRIBUTION
   (the Silver-only table P1 created) and browsed/exported from there.

   The row grid is Calendar x Store x Category LEFT JOINed to the day reference
   data, so a store/category/day combination with no sales history still appears
   with 0 sales and 0%. The CALENDAR drives the rows — without it synced there is
   nothing to generate, which is why calReady is a hard 400 rather than an empty
   result.
   ------------------------------------------------------------------------- */
const DWC_COLS = ['FY_YEAR', 'FY_MONTH', 'CAL_DATE', 'LYSP_DATE', 'ST_CD', 'MAJ_CAT', 'SSN',
                  'LYSP_SALE_V', 'LYSM_SALE_V', 'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI',
                  'FINAL_DAY_CONTRI', 'FY_WEEK', 'FY_WK_ST_DT', 'FY_WK_END_DT', 'MONTH_YEAR',
                  'STORE_REV_STATUS', 'REV_LYSP_VAL', 'REV_LYSM_VAL',
                  // the planners' workbook (16-Nov-2026, db-scripts/551) - see DWC_WORKBOOK
                  'LYSM_DATE', 'SSN_SALE_V', 'ALGO_SALE_V', 'SSN_DAY_CONTRI'];

/* STORE_REV_STATUS — the day-grain twin of the Monthly Sale Plan's STAT column.
   Was this store already fully trading before last year's same month?
     OLD = open at least one full month before the LYSP month
     NEW = opened in, or after, the LYSP month
   The expression is copied from the monthly engine
   (ml-engine/app/routes/aks_month_plan_algo.py:511-513) rather than reinvented, so the
   two columns cannot drift. The monthly one anchors on MONTH_DATE and this one on
   CAL_DATE, which is the SAME comparison: LAST_DAY(DATEADD(month,-12,x)) depends only
   on the month x falls in, and FY_MONTH here is MONTH(CAL_DATE) — so every day of a
   month resolves to the one value the month plan gives that month.
   `sm` is already joined in the generate below (SLV_DIM_STORE), so this costs no
   extra join. Column added by db-scripts/279_dwc_store_rev_status.sql. */
const dwcStoreRevStatus = calDateCol => `
          CASE WHEN sm.OP_DATE IS NULL THEN 'OLD'
               WHEN LAST_DAY(DATEADD(month,   1, sm.OP_DATE))
                  < LAST_DAY(DATEADD(month, -12, ${calDateCol})) THEN 'OLD'
               ELSE 'NEW' END`;

/* REV_LYSP_VAL / REV_LYSM_VAL — borrowed history for a store that has none.
   A store with STORE_REV_STATUS <> 'OLD' did not trade a full LYSP month, so its own
   LYSP/LYSM day sale is a partial month and the shape built from it is wrong. These two
   columns replace it with the average of the stores it is CLUBBED with.

   "Clubbed" is the REF_GRP pairing the monthly plan already uses for exactly this — see
   AVG_MIX_VAL in frontend/src/pages/SalePlanInfo.jsx:330:

       AVERAGEIFS(value, REF_GRP_OLD = this.REF_GRP_NEW, MAJ_CAT = this.MAJ_CAT,
                         REF_STATE = this.REF_STATE, value > 0)

   i.e. a NEW store's REF_GRP_NEW names the group whose OLD stores carry the matching
   REF_GRP_OLD. Kept identical here, plus the one addition day grain forces: the donors
   are matched on the SAME CAL_DATE, because a day shape is what is being built.

   `value > 0` is the AVERAGEIFS condition, not a nicety: AVG(CASE WHEN v > 0 THEN v END)
   excludes non-selling donor-days from the mean instead of letting them dilute it. Same
   semantics as the Excel original.

   State is REF_STATE, the column the monthly plan's AVERAGEIFS uses — not STATE. Both are
   populated for all 666 stores; REF_STATE is the planning grouping.

   NO LONGER TRUE, AND THE GUARDS ARE WHY IT ONLY SHOWS UP AS BLANKS. The original note here
   read: "Measured 21 Aug 2026 ... every one of the 453 has at least one SAME-STATE donor — so
   the pool never comes up empty and no cross-state fallback is needed."

   Re-measured 15 Sep 2026: of 444 NEW stores, 77 have NO donor at all. Every one of the 77
   carries REF_STATE = 'MAHARASTRA' while sitting in a different state — the store master now
   has 275 stores whose REF_STATE is 'MAHARASTRA' and whose STATE is not, and NONE of them are
   actually in Maharashtra. Their donors exist and are correctly grouped (REF_GRP_OLD = 1 has
   15 donors, all REF_STATE = 'ASSAM'), so it is only this join key that misses.

   The consequence is silent: donor NULL -> REV_LYSP/LYSM_VAL NULL -> REV_*_DAY_CONTRI NULL ->
   FINAL_DAY_CONTRI NULL -> the Day Wise Plan multiplies the month by NULL and the store's whole
   plan disappears. Measured on session ed2aca2f / Sept: HN40 GOALPARA is Rs 87.85 L in
   MONTH_PLAN_RESULT and Rs 0 in the day table; across the 77 it is Rs 50.58 Cr of Rs 389.25 Cr,
   13% of the month. A further 32 NEW stores DO match, but to a donor in a different real state,
   which is a wrong shape rather than a missing one.

   THIS IS A MASTER-DATA DEFECT, NOT AN ALGORITHM ONE — fix REF_STATE in the store master, do
   not widen the join here: REF_STATE is the planning grouping the monthly AVERAGEIFS uses too,
   and a cross-state fallback would quietly paper over the same bad data everywhere else.

   NOT scoped to the requested stores. The donor pool is deliberately built from the whole
   FY/month scope with NO ST_CD filter: filtering the page to one store must not empty that
   store's own donor set. Column added by db-scripts/280_dwc_rev_lysp_lysm_val.sql. */
const dwcDonorAvg = (fctTable, whereSql) => `
          SELECT sm2.REF_GRP_OLD                     AS GRP,
                 sm2.REF_STATE                       AS REF_STATE,
                 f.MAJ_CAT                           AS MAJ_CAT,
                 CAST(f.CAL_DATE AS DATE)            AS CAL_DATE,
                 AVG(CASE WHEN f.LYSP_SALE_V > 0 THEN f.LYSP_SALE_V END) AS REV_LYSP_VAL,
                 AVG(CASE WHEN f.LYSM_SALE_V > 0 THEN f.LYSM_SALE_V END) AS REV_LYSM_VAL
          FROM ${fctTable} f
          INNER JOIN ${DIM_STORE} sm2 ON sm2.ST_CD = f.ST_CD
          WHERE ${whereSql}
            AND sm2.REF_GRP_OLD IS NOT NULL AND sm2.REF_GRP_OLD <> 0
          GROUP BY 1, 2, 3, 4`;

/* DIV / SUB_DIV (user request 12-Oct-2026) — shown after Store, read-only labels.
   Not columns of SLV_DAY_WISE_CONTRIBUTION: joined at READ time by MAJ_CAT, so no
   Generate is needed and Generate's INSERT (DWC_COLS) is unchanged. Same masters,
   same precedence as Month Ref Data (MREF_FROM): AKS product master first, the MIS
   product master fills a category it lacks. Each side is one row per MAJ_CAT, so
   the LEFT JOINs cannot fan out a day row; a category in neither master keeps its
   rows with blank DIV / SUB_DIV. Every browse, distinct list, group-by and export
   reads DWC_READ, so the grid and the files always agree. */
/* SUBDIV_SSN_VAL / SUBDIV_SSN_CONTRI / INITIAL_DAY_CONTRI / FINAL_DAY_CONTRI (user
   request 12-Oct-2026). STORED columns (db-scripts/452, 455), filled by Generate with
   dwcSubdivUpdateSql right after its INSERT — the Day Wise Plan reads the table, so a
   read-time value would be one it never sees. The INSERT writes the season / store-status
   algo (the Generate below) into the HIDDEN ALGO_DAY_CONTRI, not FINAL; this step then:
     base   = SSN HW / MW / W -> LYSM, else LYSP (PW included; DWC_WINTER); an OLD store its own
              LYSP/LYSM_SALE_V, any other status the clubbed REV_LYSP/LYSM_VAL;
              negatives floored at 0
     VAL    = SUM(base) over store x DIV x SUB_DIV x SSN x day (every category row of
              that group carries the same day value)
     CONTRI = VAL / the group's month total; NULL when the month has no sale
     INITIAL= MAX(0.75 x CONTRI, ALGO_DAY_CONTRI), raw: the 75% sub-div floor fills
              a day the category itself did not sell, so a month can add up to > 100%.
              No ALGO -> 0.75 x the sub-div shape; neither -> NULL.
     FINAL  = INITIAL re-scaled so the store x category month sums to exactly 1
              (operator choices A + b: FINAL CONT% IS this; the algo stays hidden). */
// The ONE winter list (user 12-Oct-2026): SSN HW / MW read LYSM, every other SSN — W and
// PW included — reads LYSP. Shared by ALGO_DAY_CONTRI (the Generate below) and the Sub-Div
// SSN step, so the two can never drift apart. Was W / HW / MW / PW until 12-Oct-2026.
// 15-Nov-2026 (user): W follows the same algo as HW / MW — the product master moved to a
// plain W (no HW / MW left), so with ('HW', 'MW') no category was winter any more. PW stays LYSP.
const DWC_WINTER = `('HW', 'MW', 'W')`;
const DWC_SUBDIV_FLOOR = 0.75;
// The season pick, one place: IF(OR(SSN = "W", "HW", "MW"), <lysm>, <lysp>)
const dwcSsnPick = (ssn, lysm, lysp) => `IFF(UPPER(TRIM(${ssn})) IN ${DWC_WINTER}, ${lysm}, ${lysp})`;
/* DWC_WORKBOOK (user, 16-Nov-2026: DayWiseContribution_2026-27.xlsx, row 3). The page shows
   the workbook's column names; the stored names are kept:
     REV LYSP VAL     SSN_SALE_V      = IF(SSN W/HW/MW, LYSM Val, LYSP Val)
     FINAL LYSP VAL   ALGO_SALE_V     = IF(OLD, REV LYSP VAL, AVERAGEIFS(REV LYSP VAL, Date, Category, >0))
     SUB-DIV SSN VAL  SUBDIV_SSN_VAL  = SUMIFS(FINAL LYSP VAL, Date, Store, Sub Div, SSN)
     LYSP / LYSM CONT%, REV LYSP CONT%, FINAL LYSP CONT% (ALGO_DAY_CONTRI), SUB-DIV SSN CONT%
                                      = each value / SUMIFS(it, Store, Category, Month)
     INT CONT% = MAX(SUB-DIV SSN CONT% x 75%, FINAL LYSP CONT%)
     FINAL CONT%   = Initial / SUMIFS(Initial, Store, Category, Month)
   The month is the folded FY month (cal_map), so the 1-day FY stub is not a month of its own.
   REV_LYSP_VAL / REV_LYSM_VAL (the REF_GRP donor average) are still stored for the Day Wise
   Plan's reference block but no longer drive the shape. */
const DWC_READ_COLS = (() => {
  const c = [...DWC_COLS.slice(0, DWC_COLS.indexOf('ST_CD') + 1),
             'ST_NM', 'OP_DATE', 'STATE', 'REF_STATE', 'SEG', 'DIV', 'SUB_DIV',
             ...DWC_COLS.slice(DWC_COLS.indexOf('ST_CD') + 1)];
  c.splice(c.indexOf('FINAL_DAY_CONTRI') + 1, 0, 'SUBDIV_SSN_VAL', 'SUBDIV_SSN_CONTRI', 'INITIAL_DAY_CONTRI',
           'ALGO_DAY_CONTRI');
  return c;
})();
// The day table + DIV / SUB_DIV. As a FROM item it is DWC_READ (alias dwc);
// dwcSubdivUpdateSql reuses the bare SELECT.
const DWC_JOIN_SQL = `
  SELECT w.*,
         COALESCE(p.DIV,     m.DIV)     AS DIV,
         COALESCE(p.SUB_DIV, m.SUB_DIV) AS SUB_DIV,
         p.SEG                          AS SEG,
         st.ST_NM, st.OP_DATE, st.STATE, st.REF_STATE
  FROM ${DWC} w
  -- store labels (the workbook's ST NM / OP DATE / STATE / REF STATE), one row per store
  LEFT JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM, MAX(OP_DATE) AS OP_DATE,
                    MAX(STATE) AS STATE, MAX(REF_STATE) AS REF_STATE
               FROM ${DIM_STORE} GROUP BY ST_CD) st
    ON st.ST_CD = w.ST_CD
  LEFT JOIN (SELECT MAJ_CAT, MAX(DIV) AS DIV, MAX(SUB_DIV) AS SUB_DIV, MAX(SEG) AS SEG
               FROM ${DIM_PRODUCT}
              WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
              GROUP BY MAJ_CAT) p
    ON p.MAJ_CAT = w.MAJ_CAT
  LEFT JOIN (SELECT MAJOR_CATEGORY_DESCRIPTION AS MAJ_CAT,
                    DIVISION AS "DIV", SUB_DIVISION AS SUB_DIV
               FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
              WHERE MAJOR_CATEGORY_DESCRIPTION IS NOT NULL AND MAJOR_CATEGORY_DESCRIPTION <> ''
              GROUP BY MAJOR_CATEGORY_DESCRIPTION, DIVISION, SUB_DIVISION
             QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJOR_CATEGORY_DESCRIPTION
                                        ORDER BY COUNT(*) DESC, DIVISION, SUB_DIVISION) = 1) m
    ON m.MAJ_CAT = w.MAJ_CAT`;
const DWC_READ = `(${DWC_JOIN_SQL}) dwc`;

/* The Generate step that fills the four columns (Final included). `scope` is FY / month / store only
   (buildDwcWhere's whole-group keys), NEVER MAJ_CAT: a Generate for some categories
   still recomputes each store-month over ALL its stored categories, so a sub-div total
   is never short of the categories this run did not touch. FY_MONTH is the stored
   (folded) month, the same month FINAL_DAY_CONTRI is a share of. It reads ALGO_DAY_CONTRI,
   never FINAL, so running it twice gives the same answer. EQUAL_NULL keeps a
   category with no master hierarchy in one NULL group instead of dropping it. */
function dwcSubdivUpdateSql(scope) {
  const w = scope.length ? `WHERE ${scope.map(c => `w.${c}`).join(' AND ')}` : '';
  // FINAL LYSP VAL (ALGO_SALE_V); a row generated before db-scripts/551 has none and
  // falls back to the old base, so a category-scoped Generate still sums every category.
  const base = `GREATEST(COALESCE(ALGO_SALE_V, IFF(COALESCE(STORE_REV_STATUS, 'OLD') = 'OLD',
                   IFF(UPPER(TRIM(SSN)) IN ${DWC_WINTER}, LYSM_SALE_V,  LYSP_SALE_V),
                   IFF(UPPER(TRIM(SSN)) IN ${DWC_WINTER}, REV_LYSM_VAL, REV_LYSP_VAL))), 0)`;
  // The workbook's key: Date x Store x Sub Div x SSN (no Div)
  const grp = 'FY_YEAR, FY_MONTH, ST_CD, SUB_DIV, SSN';
  return `
    UPDATE ${DWC} t
       SET SUBDIV_SSN_VAL = s.DV, SUBDIV_SSN_CONTRI = s.SC, INITIAL_DAY_CONTRI = s.RAW,
           FINAL_DAY_CONTRI = s.IC
      FROM (
        WITH j AS (${DWC_JOIN_SQL} ${w}),
        b AS (SELECT FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT, CAL_DATE, DIV, SUB_DIV, SSN,
                     ALGO_DAY_CONTRI, ${base} AS BV FROM j),
        d AS (SELECT ${grp}, CAL_DATE, SUM(BV) AS DV FROM b GROUP BY ${grp}, CAL_DATE),
        d2 AS (SELECT d.*, DV / NULLIF(SUM(DV) OVER (PARTITION BY ${grp}), 0) AS SC FROM d),
        r AS (SELECT b.FY_YEAR, b.FY_MONTH, b.ST_CD, b.MAJ_CAT, b.CAL_DATE, d2.DV, d2.SC,
                     CASE WHEN b.ALGO_DAY_CONTRI IS NULL THEN ${DWC_SUBDIV_FLOOR} * d2.SC
                          WHEN d2.SC IS NULL         THEN b.ALGO_DAY_CONTRI
                          ELSE GREATEST(${DWC_SUBDIV_FLOOR} * d2.SC, b.ALGO_DAY_CONTRI) END AS RAW
                FROM b
                JOIN d2 ON d2.FY_YEAR = b.FY_YEAR AND d2.FY_MONTH = b.FY_MONTH AND d2.ST_CD = b.ST_CD
                       AND d2.CAL_DATE = b.CAL_DATE AND EQUAL_NULL(d2.SSN, b.SSN)
                       AND EQUAL_NULL(d2.SUB_DIV, b.SUB_DIV))
        SELECT r.*, RAW / NULLIF(SUM(RAW) OVER (PARTITION BY FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT), 0) AS IC
          FROM r
      ) s
     WHERE t.FY_YEAR = s.FY_YEAR AND t.FY_MONTH = s.FY_MONTH AND t.ST_CD = s.ST_CD
       AND t.MAJ_CAT = s.MAJ_CAT AND t.CAL_DATE = s.CAL_DATE`;
}

const DWC_DISTINCT_CAP = 1000;
// columns DWC_READ looks up from the masters rather than storing (see DWC_JOIN_SQL)
const DWC_LOOKUP_COLS = new Set(['DIV', 'SUB_DIV', 'SEG', 'ST_NM', 'OP_DATE', 'STATE', 'REF_STATE']);
const DWC_STORE_LOOKUP = new Set(['ST_NM', 'OP_DATE', 'STATE', 'REF_STATE']);
// filter value lists, 10 minutes; Generate clears it (the values change only then)
const DWC_DISTINCT_TTL = 10 * 60 * 1000;
const dwcDistinctCache = new Map();
const DWC_ALLOWED   = new Set(DWC_READ_COLS);
const DWC_NUM_COLS  = new Set(['FY_MONTH', 'LYSP_SALE_V', 'LYSM_SALE_V',
                               'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI', 'FINAL_DAY_CONTRI',
                               'REV_LYSP_VAL', 'REV_LYSM_VAL', 'SUBDIV_SSN_VAL', 'SUBDIV_SSN_CONTRI',
                               'INITIAL_DAY_CONTRI', 'ALGO_DAY_CONTRI', 'SSN_DAY_CONTRI',
                               'SSN_SALE_V', 'ALGO_SALE_V']);
const DWC_DATE_COLS = new Set(['CAL_DATE', 'LYSP_DATE', 'LYSM_DATE', 'OP_DATE', 'FY_WK_ST_DT', 'FY_WK_END_DT']);
// Dates are normalised to 'YYYY-MM-DD' so the filter list is clean AND round-trips
// through an IN clause without timezone surprises. T-SQL style 23 -> TO_CHAR.
const dwcValExpr = col => DWC_DATE_COLS.has(col) ? `TO_CHAR(${col}, 'YYYY-MM-DD')` : col;

/**
 * Resolve the calendar's column names from the live Silver schema.
 * The original does this against dbo.STG_ST_CALENDAR because the synced column
 * set has changed over time; the same dynamic resolution is kept here rather
 * than hard-coding names the P1 sync might not have produced yet.
 */
async function resolveCalendarCols() {
  try {
    const cols = (await sf.columnsOf(sf.SCHEMA.SILVER, 'SLV_DIM_CALENDAR'))
      .map(c => c.COLUMN_NAME);
    if (!cols.length) return null;
    const pick = (...names) => names.find(n => cols.some(c => c.toUpperCase() === n.toUpperCase())) || null;
    return {
      stCol:      pick('ST_CD'),
      calDateCol: pick('CAL_DATE', 'CAL_DT', 'DATE'),
      fyCol:      pick('FY', 'FY_YEAR'),
      fyWkCol:    pick('FY_FY_WK', 'FY_WEEK'),
      wkStartCol: pick('FY_WK_ST_DT', 'WK_START_DT'),
      wkEndCol:   pick('FY_WK_END_DT', 'WK_END_DT'),
      lysDateCol: pick('LYS_DATE', 'LYSP_DATE', 'LY_DATE', 'LYS_DT', 'LYSDATE'),
      lysmDateCol: pick('LYSM DATE', 'LYSM_DATE'),
    };
  } catch (err) {
    // Swallowing here turned any Snowflake failure into "Store Calendar must be
    // synced", which sends the user off to run a sync that was never the
    // problem. Only a genuinely absent object may answer null.
    if (SF_OBJECT_MISSING.test(String((err && err.message) || err))) return null;
    console.error('[aks-saleplan] resolveCalendarCols FAILED:', err);
    throw err;
  }
}

// Left-panel filters (fys/months/st_cds/maj_cats) against the saved DWC table.
function buildDwcWhere(q) {
  const fys     = parseMulti(q.fys);
  const months  = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const stCds   = parseMulti(q.st_cds);
  const majCats = parseMulti(q.maj_cats);
  const f = [];
  if (fys.length)     f.push(`FY_YEAR IN (${inList(fys)})`);
  if (months.length)  f.push(`FY_MONTH IN (${months.join(',')})`);
  if (stCds.length)   f.push(`ST_CD IN (${inList(stCds)})`);
  // FY / month / store only: the whole-group keys (dwcSubdivUpdateSql's scope).
  const scope = [...f];
  if (majCats.length) f.push(`MAJ_CAT IN (${inList(majCats)})`);
  return { fys, months, stCds, majCats, scope, where: f.length ? `WHERE ${f.join(' AND ')}` : '' };
}

function parseDwcFilters(raw) {
  let f = {};
  try { if (raw) f = JSON.parse(raw) || {}; } catch { f = {}; }
  return (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
}

// In-grid (Excel-style) per-column value filters. Column names are whitelisted
// against DWC_COLS; every VALUE is a named bind, so nothing user-supplied is
// interpolated.
function buildDwcGridFilters(filters) {
  const clauses = [];
  const binds   = {};
  let i = 0;
  for (const [col, vals] of Object.entries(filters || {})) {
    if (!DWC_ALLOWED.has(col) || !Array.isArray(vals) || vals.length === 0) continue;
    const isNum  = DWC_NUM_COLS.has(col);
    const isDate = DWC_DATE_COLS.has(col);
    const expr   = dwcValExpr(col);
    const names  = [];
    let hasBlank = false;
    for (const v of vals) {
      if (v === '' || v == null) { hasBlank = true; continue; }
      const pn = `g_${i++}`;
      names.push('@' + pn);
      binds[pn] = isNum ? Number(v) : String(v);
    }
    const parts = [];
    if (names.length) parts.push(`${expr} IN (${names.join(', ')})`);
    if (hasBlank)     parts.push((isNum || isDate) ? `${col} IS NULL` : `(${col} IS NULL OR ${col} = '')`);
    if (parts.length) clauses.push('(' + parts.join(' OR ') + ')');
  }
  return { clauses, binds };
}

function dwcOrderBy(sort, dir) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (sort && DWC_ALLOWED.has(sort)) return `ORDER BY ${sort} ${d}`;
  return 'ORDER BY FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT, CAL_DATE';
}

/* GROUP BY — the page rolls the day rows up to any of these (added 29-Sep-2026).
   Values SUM. A Contri % is a day's share OF ITS store × category × month, so summing it
   across stores would read 600% for a date; it is SUM ÷ the store·category·month lines in the
   group that carry it. That is 100% for one line's month, a week's share for a week, and the
   average day share across stores for a date — the same rule Week Wise Plan Live's Week % uses.
   The Excel filters still narrow the day rows BEFORE grouping. */
const DWC_GROUP_DIMS  = ['FY_YEAR', 'FY_MONTH', 'MONTH_YEAR', 'FY_WK_ST_DT', 'FY_WK_END_DT', 'FY_WEEK', 'CAL_DATE',
                         'LYSP_DATE', 'LYSM_DATE', 'ST_CD', 'ST_NM', 'OP_DATE', 'STORE_REV_STATUS', 'STATE',
                         'REF_STATE', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'];
const DWC_GROUP_SUMS  = ['ALGO_SALE_V', 'SSN_SALE_V', 'LYSP_SALE_V', 'LYSM_SALE_V'];
const DWC_GROUP_SHARE = ['FINAL_DAY_CONTRI', 'INITIAL_DAY_CONTRI', 'ALGO_DAY_CONTRI', 'SSN_DAY_CONTRI',
                         'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI'];
const DWC_GROUP_COUNTS = ['DAY_ROWS', 'PLAN_LINES'];
const DWC_LINE_KEY = 'HASH(FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT)';

function dwcGroupCols(raw) {
  const want = parseMulti(raw).map(c => String(c).toUpperCase());
  return [...new Set(want)].filter(c => DWC_GROUP_DIMS.includes(c));
}
// Output keys of a grouped read, in display order.
const dwcGroupedKeys = g => [...g, ...DWC_GROUP_COUNTS, ...DWC_GROUP_SUMS, ...DWC_GROUP_SHARE];

function dwcGroupedSql(groupCols, where) {
  const g = groupCols.join(', ');
  const sel = [
    g,
    'COUNT(*) AS DAY_ROWS',
    `COUNT(DISTINCT ${DWC_LINE_KEY}) AS PLAN_LINES`,
    ...DWC_GROUP_SUMS.map(c => `SUM(${c}) AS ${c}`),
    ...DWC_GROUP_SHARE.map(c =>
      `SUM(${c}) / NULLIF(COUNT(DISTINCT IFF(${c} IS NULL, NULL, ${DWC_LINE_KEY})), 0) AS ${c}`),
  ].join(', ');
  return `SELECT ${sel} FROM ${DWC_READ} ${where} GROUP BY ${g}`;
}

function dwcGroupedOrderBy(groupCols, sort, dir) {
  const d = String(dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const keys = dwcGroupedKeys(groupCols);
  const s = String(sort || '').toUpperCase();
  const rest = groupCols.filter(c => c !== s).join(', ');
  if (s && keys.includes(s)) return `ORDER BY ${s} ${d} NULLS LAST${rest ? `, ${rest}` : ''}`;
  return `ORDER BY ${groupCols.join(', ')}`;
}

/* Which shape a request asks for: the day rows or the grouped roll-up. One resolver for the
   browse and both exports, so the file is always what the grid showed. */
function dwcShape(q, where) {
  const groupCols = dwcGroupCols(q.group_by);
  return {
    groupCols,
    src: groupCols.length ? `(${dwcGroupedSql(groupCols, where)})` : `${DWC_READ} ${where}`,
    sel: groupCols.length ? '*' : DWC_READ_COLS.join(', '),
    orderBy: groupCols.length ? dwcGroupedOrderBy(groupCols, q.sort, q.dir) : dwcOrderBy(q.sort, q.dir),
  };
}

function combineDwcWhere(baseWhere, gridClauses) {
  if (!gridClauses.length) return baseWhere;
  const joined = gridClauses.join(' AND ');
  return baseWhere ? `${baseWhere} AND ${joined}` : `WHERE ${joined}`;
}

// Shared export column definitions, so the .xlsx and the streamed .csv are
// guaranteed to hold the same content.
const DWC_EXPORT_MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dwcFmtDate = v => (v instanceof Date) ? v.toLocaleDateString('en-IN') : (v ?? '');
/* Full precision, not toFixed(2): each day rounded to 2 dp on its own made a
   month's FINAL CONT% sum to 99.99% in Excel. Excel still shows 0.00%. */
const dwcFmtPct  = v => (v === null || v === undefined || v === '') ? '' : `${Number((Number(v) * 100).toFixed(10))}%`;
const DWC_EXPORT_COLS = [   // the workbook's order and names (16-Nov-2026)
  { key: 'FY_YEAR',            label: 'FY' },
  { key: 'FY_MONTH',           label: 'Month',          fmt: v => v ? `M${String(v).padStart(2, '0')} (${DWC_EXPORT_MONTHS[v] || v})` : '' },
  { key: 'MONTH_YEAR',         label: 'Month-Year' },
  { key: 'FY_WK_ST_DT',        label: 'FY WK ST DT',    fmt: dwcFmtDate },
  { key: 'FY_WK_END_DT',       label: 'FY WK END DT',   fmt: dwcFmtDate },
  { key: 'FY_WEEK',            label: 'FY Week' },
  { key: 'CAL_DATE',           label: 'Date',           fmt: dwcFmtDate },
  { key: 'LYSP_DATE',          label: 'LYSP Date',      fmt: dwcFmtDate },
  { key: 'LYSM_DATE',          label: 'LYSM DATE',      fmt: dwcFmtDate },
  { key: 'ST_CD',              label: 'ST CD' },
  { key: 'ST_NM',              label: 'ST NM' },
  { key: 'OP_DATE',            label: 'OP DATE',        fmt: dwcFmtDate },
  { key: 'STORE_REV_STATUS',   label: 'REV STATUS' },
  { key: 'STATE',              label: 'STATE' },
  { key: 'REF_STATE',          label: 'REF STATE' },
  { key: 'SEG',                label: 'SEG' },
  { key: 'DIV',                label: 'Div' },
  { key: 'SUB_DIV',            label: 'Sub Div' },
  { key: 'MAJ_CAT',            label: 'Category' },
  { key: 'SSN',                label: 'SSN' },
  { key: 'FINAL_DAY_CONTRI',   label: 'FINAL CONT%',       fmt: dwcFmtPct },
  { key: 'INITIAL_DAY_CONTRI', label: 'INT CONT%',     fmt: dwcFmtPct },
  { key: 'ALGO_DAY_CONTRI',    label: 'FINAL LYSP CONT%',     fmt: dwcFmtPct },
  { key: 'SUBDIV_SSN_CONTRI',  label: 'SUB-DIV SSN CONT%', fmt: dwcFmtPct },
  { key: 'SSN_DAY_CONTRI',     label: 'REV LYSP CONT%',       fmt: dwcFmtPct },
  { key: 'LYSP_DAY_CONTRI',    label: 'LYSP CONT%',           fmt: dwcFmtPct },
  { key: 'LYSM_DAY_CONTRI',    label: 'LYSM CONT%',           fmt: dwcFmtPct },
  { key: 'ALGO_SALE_V',        label: 'FINAL LYSP VAL' },
  { key: 'SUBDIV_SSN_VAL',     label: 'SUB-DIV SSN VAL' },
  { key: 'SSN_SALE_V',         label: 'REV LYSP VAL' },
  { key: 'LYSP_SALE_V',        label: 'LYSP Val' },
  { key: 'LYSM_SALE_V',        label: 'LYSM Val' },
].map(c => ({ ...c, label: c.label.toUpperCase() }));   // file headers in capitals, as the grid
function dwcExportCols(colsParam, groupCols = []) {
  const reqKeys   = parseMulti(colsParam);
  const all = [...DWC_EXPORT_COLS,
               { key: 'DAY_ROWS', label: 'DAY ROWS' }, { key: 'PLAN_LINES', label: 'PLAN LINES' }];
  const colsByKey = Object.fromEntries(all.map(c => [c.key, c]));
  if (groupCols.length) {
    // A grouped file holds only what a grouped read produces, in the grid's order when it sent one.
    const keys = dwcGroupedKeys(groupCols);
    const pick = reqKeys.filter(k => keys.includes(k));
    return (pick.length ? pick : keys).map(k => colsByKey[k]).filter(Boolean);
  }
  return reqKeys.length ? reqKeys.map(k => colsByKey[k]).filter(Boolean) : DWC_EXPORT_COLS;
}

// POST /day-wise-contribution-generate — compute + persist for FY (+ optional month)
/* BACKGROUND MODE (20-Nov-2026). A whole FY is ~110M rows and runs well past
   100 s, so on the live site Cloudflare cut the request with a 524 while the
   insert carried on. Same contract as /month-plan-day-wise-generate: with
   `async: true` the POST answers 202 { job_id } at once and the page polls
   GET /day-wise-contribution-generate-job/:id. In-memory: a restart mid-run is
   reported as "job not found". Without `async` the route is unchanged. */
const dwcGenJobs = new Map();   // id -> { status, startedAt, finishedAt, result?, error?, httpStatus? }
const DWC_GEN_JOB_TTL_MS = 6 * 60 * 60 * 1000;

router.get('/day-wise-contribution-generate-job/:id', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const j = dwcGenJobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Generate job not found — the planning service may have restarted. Reload the grid to see whether the FY was saved.' });
    res.json({ job_id: req.params.id, status: j.status, started_at: j.startedAt, finished_at: j.finishedAt || null,
      ...(j.status === 'done' ? { result: j.result } : {}),
      ...(j.status === 'error' ? { error: j.error, http_status: j.httpStatus } : {}) });
  }));

router.post('/day-wise-contribution-generate', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    if (req.body?.async) {
      const cutoff = Date.now() - DWC_GEN_JOB_TTL_MS;
      for (const [k, j] of dwcGenJobs) if ((j.finishedAt || j.startedAt) < cutoff) dwcGenJobs.delete(k);
      const id = require('crypto').randomUUID();
      const job = { status: 'running', startedAt: Date.now() };
      dwcGenJobs.set(id, job);
      runDwcGenerate(req.body)
        .then(result => { job.status = 'done'; job.result = result; })
        .catch(e => {
          job.status = 'error'; job.httpStatus = e.httpStatus || 500;
          job.error = e.body?.error || e.message || 'Generate failed';
          if (!e.httpStatus) console.error('[day-wise-contribution-generate job]', id, e);
        })
        .finally(() => { job.finishedAt = Date.now(); });
      return res.status(202).json({ job_id: id, status: 'running' });
    }
    try {
      res.json(await runDwcGenerate(req.body));
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json(e.body);
      throw e;
    }
  }));

async function runDwcGenerate(body) {
    const parsed = buildDwcWhere(body || {});
    const { fys, months, stCds, majCats, where } = parsed;
    if (!fys.length) throw dwGenHttpError(400, { error: 'At least one Fiscal Year is required' });

    const cal = await resolveCalendarCols();
    if (!(cal && cal.stCol && cal.calDateCol && cal.fyCol)) {
      throw dwGenHttpError(400, { error: 'Store Calendar must be synced before generating Day Wise Contribution' });
    }

    const catFilter = majCats.length ? `AND MAJ_CAT IN (${inList(majCats)})` : '';
    const scaffold  = [`c.${cal.fyCol} IN (${inList(fys)})`];
    /* THE EFFECTIVE MONTH, not MONTH(CAL_DATE) - see the fold CTE below. Asking
       for month 4 has to bring the folded leading day with it, or a single-month
       run silently drops it; db-scripts/250 filters on the effective month for
       exactly this reason. */
    if (months.length) scaffold.push(`MONTH(mm.EFF_MTH) IN (${months.join(',')})`);
    if (stCds.length)  scaffold.push(`c.${cal.stCol} IN (${inList(stCds)})`);

    /* The fact prefilters below key on SLV_FCT_DAY_REF.FY_MONTH, which is the RAW
       calendar month and knows nothing about the fold. A day folded into April
       still carries FY_MONTH 3 there, so a run for month 4 that filtered the fact
       to month 4 would leave that day with no history and a NULL share. The
       neighbouring month numbers are therefore let through: the join is on the
       exact CAL_DATE, so the extra rows match nothing and only the pruning is
       slightly wider. */
    const monthsWide = months.length
      ? [...new Set(months.flatMap(m => [m, m === 1 ? 12 : m - 1, m === 12 ? 1 : m + 1]))]
      : [];

    // Pre-filter the day reference data to the SAME scope as the scaffold before
    // the join, so the join probes a slice rather than the whole (tens of
    // millions of rows) fact table.
    const dref = [`FY_YEAR IN (${inList(fys)})`];
    if (monthsWide.length) dref.push(`FY_MONTH IN (${monthsWide.join(',')})`);
    if (stCds.length)   dref.push(`ST_CD IN (${inList(stCds)})`);
    if (majCats.length) dref.push(`MAJ_CAT IN (${inList(majCats)})`);

    // Donor scope for REV_LYSP_VAL / REV_LYSM_VAL: the SAME fiscal-year, month and
    // category window as `dref`, but WITHOUT the ST_CD filter. The clubbed stores a
    // NEW store borrows from are other stores, so narrowing the page to one store
    // must not remove that store's donors.
    const donorScope = [`FY_YEAR IN (${inList(fys)})`];
    if (monthsWide.length) donorScope.push(`FY_MONTH IN (${monthsWide.join(',')})`);
    if (majCats.length) donorScope.push(`MAJ_CAT IN (${inList(majCats)})`);

    const fyWk  = cal.fyWkCol    ? `c.${cal.fyWkCol}`    : `CAST(NULL AS VARCHAR(20))`;
    const wkSt  = cal.wkStartCol ? `c.${cal.wkStartCol}` : `CAST(NULL AS DATE)`;
    const wkEnd = cal.wkEndCol   ? `c.${cal.wkEndCol}`   : `CAST(NULL AS DATE)`;
    /* A DAY's Month-Year is the month of its own DATE (CAL_DATE): 01-Sep-2026 is
       Sep-2026 even though its week (W23, 30-Aug..05-Sep) started in August, and
       01-Oct-2026 is Oct-2026 though W27 is mostly September. The week's label is
       a different question, answered by weekMonthYearSql in the week roll-up. */
    const monthYear = `MONTHNAME(c.${cal.calDateCol}) || '-' || TO_CHAR(YEAR(c.${cal.calDateCol}))`;
    const lysDate = cal.lysDateCol ? `CAST(c.${cal.lysDateCol} AS DATE)` : `CAST(NULL AS DATE)`;
    // "LYSM DATE" has a space in the calendar, so it is always quoted
    const lysmDate = cal.lysmDateCol ? `CAST(c."${cal.lysmDateCol}" AS DATE)` : `CAST(NULL AS DATE)`;
    /* THE MONTH A DAY'S SHARE IS A SHARE OF. The effective month, never
       YEAR(CAL_DATE) + MONTH(CAL_DATE) - that pair made the one-day Mar-2026 stub
       a month of its own, so it took 100% of a month all by itself. EFF_MTH is a
       month START DATE, so it carries its year and needs no YEAR() beside it. */
    const part = `PARTITION BY mm.EFF_MTH, c.${cal.stCol}, cats.MAJ_CAT`;
    // The same partition one CTE later, where the columns are already named.
    const partOut = `PARTITION BY EFF_MTH, ST_CD, MAJ_CAT`;

    // Replace this exact scope, then insert fresh. Same semantics as the
    // original's DELETE + INSERT, in one connection so a failed insert cannot
    // leave the scope empty (sf.transaction is DML-only, which this is).
    const inserted = await sf.transaction(async (q) => {
      await q(`DELETE FROM ${DWC} ${where}`);
      const ins = await q(`
        INSERT INTO ${DWC} (${DWC_COLS.map(c => c === 'FINAL_DAY_CONTRI' ? 'ALGO_DAY_CONTRI' : c).join(', ')}, UPDATE_DT)
        /* -- THE REPEATED MONTH NUMBER, FOLDED --------------------------------
           SLV_LYSP_MASTER_PLANNING (SLV_DIM_CALENDAR is a view over it) is
           WEEK-aligned, not month-aligned: FY 2026-27 runs 31-Mar-2026 ..
           30-Mar-2027. That is 13 calendar months for a 12-month fiscal year, so
           ONE month number appears twice - a one-day Mar-2026 stub at the front
           and the real Mar-2027 at the end.

           Taking FY_MONTH as MONTH(CAL_DATE), as this generate did until
           2026-09-22, gives the two the same key. Two things then went wrong, and
           the second is the expensive one:

             * the stub day partitioned alone, so its FINAL_DAY_CONTRI came out
               1.0 - one day claiming a whole month;
             * Day Wise Plan's Generate joins the month plan on (FY, FY_MONTH), so
               that day joined MARCH 2027 and took a second full copy of it.
               Measured on session 124be971: 108,673 of 315,684 store x category
               lines summed to 1.98 day-shares instead of 1.00, and the stub day
               alone carried Rs 477 crore of WITH_STR_FINAL_V dated a year early.

           The fold is db-scripts/250's, not a second opinion: of two occurrences
           of one month number the one with fewer days moves into its neighbour -
           forward if it is the FY's first month, backward if it is the last - so
           31-Mar-2026 counts as April, which is right anyway because it is FY
           week 1. Every other month maps to itself, so this is a no-op on a
           calendar that does not repeat a number. */
        WITH cal_mth AS (
          SELECT c.${cal.fyCol}                                 AS FY_YEAR,
                 DATE_TRUNC('month', c.${cal.calDateCol})::DATE  AS RAW_MTH,
                 COUNT(DISTINCT c.${cal.calDateCol})             AS N_DAYS
          FROM ${DIM_CAL} c
          WHERE c.${cal.fyCol} IN (${inList(fys)}) AND c.${cal.calDateCol} IS NOT NULL
          GROUP BY 1, 2
        ),
        cal_rank AS (
          SELECT FY_YEAR, RAW_MTH, N_DAYS,
                 ROW_NUMBER()  OVER (PARTITION BY FY_YEAR ORDER BY RAW_MTH)  AS RN,
                 COUNT(*)      OVER (PARTITION BY FY_YEAR)                   AS N_MTH,
                 LEAD(RAW_MTH) OVER (PARTITION BY FY_YEAR ORDER BY RAW_MTH)  AS NEXT_MTH,
                 LAG(RAW_MTH)  OVER (PARTITION BY FY_YEAR ORDER BY RAW_MTH)  AS PREV_MTH,
                 /* 1 = the occurrence that KEEPS the number. Most days wins, and
                    RAW_MTH breaks a tie, so the winner is deterministic. */
                 ROW_NUMBER()  OVER (PARTITION BY FY_YEAR, MONTH(RAW_MTH)
                                     ORDER BY N_DAYS DESC, RAW_MTH)          AS RN_IN_NUM
          FROM cal_mth
        ),
        cal_map AS (
          SELECT FY_YEAR, RAW_MTH,
                 CASE WHEN RN_IN_NUM = 1 THEN RAW_MTH      /* unique, or the real month */
                      WHEN RN = 1        THEN NEXT_MTH     /* leading stub  -> next month */
                      WHEN RN = N_MTH    THEN PREV_MTH     /* trailing stub -> prev month */
                      ELSE RAW_MTH END AS EFF_MTH
          FROM cal_rank
        ),
        cats AS (
          SELECT MAJ_CAT, MAX(SSN) AS SSN FROM ${DIM_PRODUCT}
          WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' ${catFilter}
          GROUP BY MAJ_CAT
        ),
        dref AS (
          SELECT ST_CD, MAJ_CAT, CAST(CAL_DATE AS DATE) AS CAL_DATE, LYSP_SALE_V, LYSM_SALE_V
          FROM ${FCT_DAY_REF}
          WHERE ${dref.join(' AND ')}
        ),
        donors AS (
${dwcDonorAvg(FCT_DAY_REF, donorScope.join(' AND '))}
        ),
        /* THE WORKBOOK'S DONOR (16-Nov-2026): a non-OLD store's FINAL LYSP VAL is
             AVERAGEIFS(REV LYSP VAL, Date = this Date, Category = this Category, ">0")
           i.e. the average season value of EVERY planning store selling that category
           that day - no REF_GRP / REF_STATE pairing. Built over the whole FY / month /
           category scope with no store filter, like the donors above. */
        pool AS (
          SELECT f.MAJ_CAT, CAST(f.CAL_DATE AS DATE) AS CAL_DATE,
                 AVG(CASE WHEN ${dwcSsnPick('cats.SSN', 'f.LYSM_SALE_V', 'f.LYSP_SALE_V')} > 0
                          THEN ${dwcSsnPick('cats.SSN', 'f.LYSM_SALE_V', 'f.LYSP_SALE_V')} END) AS POOL_SSN_VAL
          FROM ${FCT_DAY_REF} f
          JOIN cats ON cats.MAJ_CAT = f.MAJ_CAT
          WHERE ${donorScope.map(x => `f.${x}`).join(' AND ')}
            AND f.ST_CD IN (SELECT ST_CD FROM ${DIM_STORE})
          GROUP BY 1, 2
        ),
        dr AS (
          SELECT c.${cal.fyCol}                    AS FY_YEAR,
                 /* The FOLDED month - see cal_map. CAL_DATE below is untouched:
                    the day keeps its own date and only the month it is a share
                    OF is corrected. */
                 MONTH(mm.EFF_MTH)                 AS FY_MONTH,
                 mm.EFF_MTH                        AS EFF_MTH,
                 CAST(c.${cal.calDateCol} AS DATE) AS CAL_DATE,
                 ${lysDate}                        AS LYSP_DATE,
                 c.${cal.stCol}                    AS ST_CD,
                 cats.MAJ_CAT,
                 cats.SSN,
                 COALESCE(d.LYSP_SALE_V, 0)        AS LYSP_SALE_V,
                 COALESCE(d.LYSM_SALE_V, 0)        AS LYSM_SALE_V,
                 /* GREATEST(...,0) on BOTH the numerator and the summed denominator.
                    A day whose returns exceed its sales carries a NEGATIVE day value,
                    and dividing it by the month total produced a NEGATIVE day share —
                    126,933 rows of FINAL_DAY_CONTRI, which would have distributed
                    negative quantity into the Day Wise Plan. Worse, when negative days
                    cancelled positive ones the month total collapsed toward zero and the
                    share exploded: 867 rows exceeded 1, the largest at 28,571, i.e. one
                    day claiming 28,571x the whole month.

                    Flooring only the OUTPUT would have hidden both while breaking the
                    one property this column must have — the shares in a month sum to 1.
                    Flooring the input keeps that: every term is >= 0 and <= the sum, so
                    the result is always a genuine share in [0,1] and the month still
                    totals 1. Negative days are treated as contributing nothing, which is
                    the same stance the seasonal cap takes in V_AKS_TRF_REV_DISP_QTY. */
                 GREATEST(COALESCE(d.LYSP_SALE_V, 0), 0) * 1.0
                   / NULLIF(SUM(GREATEST(COALESCE(d.LYSP_SALE_V, 0), 0)) OVER (${part}), 0) AS LYSP_DAY_CONTRI,
                 GREATEST(COALESCE(d.LYSM_SALE_V, 0), 0) * 1.0
                   / NULLIF(SUM(GREATEST(COALESCE(d.LYSM_SALE_V, 0), 0)) OVER (${part}), 0) AS LYSM_DAY_CONTRI,
                 ${fyWk}      AS FY_WEEK,
                 ${wkSt}      AS FY_WK_ST_DT,
                 ${wkEnd}     AS FY_WK_END_DT,
                 ${monthYear} AS MONTH_YEAR,
                 ${dwcStoreRevStatus(`c.${cal.calDateCol}`)} AS STORE_REV_STATUS,
                 g.REV_LYSP_VAL                    AS DONOR_LYSP_VAL,
                 g.REV_LYSM_VAL                    AS DONOR_LYSM_VAL,
                 ${lysmDate}                       AS LYSM_DATE,
                 ${dwcSsnPick('cats.SSN', 'COALESCE(d.LYSM_SALE_V, 0)', 'COALESCE(d.LYSP_SALE_V, 0)')} AS SSN_SALE_V,
                 pl.POOL_SSN_VAL
          FROM ${DIM_CAL} c
          INNER JOIN ${DIM_STORE} sm ON sm.ST_CD = c.${cal.stCol}
          JOIN cal_map mm
                 ON mm.FY_YEAR = c.${cal.fyCol}
                AND mm.RAW_MTH = DATE_TRUNC('month', c.${cal.calDateCol})::DATE
          CROSS JOIN cats
          LEFT JOIN dref d
                 ON d.ST_CD   = c.${cal.stCol}
                AND d.MAJ_CAT = cats.MAJ_CAT
                AND d.CAL_DATE = CAST(c.${cal.calDateCol} AS DATE)
          -- Clubbed-store average: my REF_GRP_NEW = their REF_GRP_OLD, same
          -- REF_STATE, same category, same day.
          LEFT JOIN donors g
                 ON g.GRP       = sm.REF_GRP_NEW
                AND g.REF_STATE = sm.REF_STATE
                AND g.MAJ_CAT   = cats.MAJ_CAT
                AND g.CAL_DATE  = CAST(c.${cal.calDateCol} AS DATE)
          LEFT JOIN pool pl
                 ON pl.MAJ_CAT  = cats.MAJ_CAT
                AND pl.CAL_DATE = CAST(c.${cal.calDateCol} AS DATE)
          WHERE ${scaffold.join(' AND ')}
        ),
        /* Gate the borrowed values on STORE_REV_STATUS. An OLD store keeps its own
           history even where it happens to carry a REF_GRP_NEW (20 stores do), so the
           columns read NULL there — which is what "only in the case where
           STORE_REV_STATUS is not OLD" means. */
        drv AS (
          SELECT dr.*,
                 CASE WHEN dr.STORE_REV_STATUS <> 'OLD' THEN dr.DONOR_LYSP_VAL END AS REV_LYSP_VAL,
                 CASE WHEN dr.STORE_REV_STATUS <> 'OLD' THEN dr.DONOR_LYSM_VAL END AS REV_LYSM_VAL,
                 -- FINAL LYSP VAL = IF(REV STATUS = "OLD", REV LYSP VAL, AVERAGEIFS(...), else 0)
                 IFF(dr.STORE_REV_STATUS = 'OLD', dr.SSN_SALE_V, COALESCE(dr.POOL_SSN_VAL, 0)) AS ALGO_SALE_V
          FROM dr
        ),
        /* The borrowed values get their own day shape, on the same month partition as
           the store's own. STORE_REV_STATUS is constant within a partition, so gating
           before the window (above) and after it are equivalent. */
        drc AS (
          SELECT drv.*,
                 /* Same floor as the store's own shape above. GREATEST(NULL, 0) is
                    NULL in Snowflake, so an OLD store's REV_* columns stay NULL and the
                    gating in the drv CTE is untouched — only real negative donor days move. */
                 -- REV LYSP CONT% and FINAL LYSP CONT% of the workbook: value / its
                 -- store x category x month total (negative days count as 0)
                 GREATEST(SSN_SALE_V, 0) * 1.0
                   / NULLIF(SUM(GREATEST(SSN_SALE_V, 0)) OVER (${partOut}), 0) AS SSN_DAY_CONTRI,
                 GREATEST(ALGO_SALE_V, 0) * 1.0
                   / NULLIF(SUM(GREATEST(ALGO_SALE_V, 0)) OVER (${partOut}), 0) AS ALGO_DAY_CONTRI
          FROM drv
        )
        SELECT drc.FY_YEAR, drc.FY_MONTH, drc.CAL_DATE, drc.LYSP_DATE, drc.ST_CD, drc.MAJ_CAT, drc.SSN,
               drc.LYSP_SALE_V, drc.LYSM_SALE_V, drc.LYSP_DAY_CONTRI, drc.LYSM_DAY_CONTRI,
               /* FINAL takes the REVISED shape only where the store has no full LYSP
                  month; an OLD store is untouched. Within each branch the season rule
                  is unchanged: Winter follows LYSM, everything else LYSP.
                  Winter = DWC_WINTER = HW, MW (user, 12-Oct-2026; was W, HW, MW, PW from
                  2026-09-29). W and PW categories now follow LYSP. Strict by request: a
                  winter line with no LYSM history stays NULL [15-Nov-2026: W is winter again,
                  DWC_WINTER = HW, MW, W; PW still LYSP], no fallback to LYSP
                  (~21.8k store x category x month lines measured that day). */
               /* Explicit floor on the column the page actually shows.
                  With the four ratios above already floored on numerator AND
                  denominator, this cannot fire — FINAL only ever picks one of them,
                  and each is now a share in [0,1]. It is kept anyway because this is
                  the column operators filter on and read as "FINAL CONT%", and a
                  guarantee is worth stating where it is looked at, not two CTEs away.
                  GREATEST(NULL, 0) is NULL in Snowflake, so the 43.5 M rows with no
                  LYSP/LYSM history stay NULL rather than becoming a real zero — the
                  difference between "no history" and "history, sold nothing" survives. */
               drc.ALGO_DAY_CONTRI,      -- FINAL LYSP CONT%; FINAL is set by dwcSubdivUpdateSql below
               drc.FY_WEEK, drc.FY_WK_ST_DT, drc.FY_WK_END_DT, drc.MONTH_YEAR,
               drc.STORE_REV_STATUS, drc.REV_LYSP_VAL, drc.REV_LYSM_VAL,
               drc.LYSM_DATE, drc.SSN_SALE_V, drc.ALGO_SALE_V, drc.SSN_DAY_CONTRI,
               CURRENT_TIMESTAMP()
        FROM drc`);
      // Sub-Div SSN + INT CONT% + FINAL CONT% for every category of the scope's
      // store-months. Same transaction, so no reader ever sees a row with Final still NULL.
      await q(dwcSubdivUpdateSql(parsed.scope));
      return nRows(ins);
    }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
    dwcDistinctCache.clear();

    return { ok: true, inserted, fys, months };
}

// GET /day-wise-contribution — paginated browse of the saved table
router.get('/day-wise-contribution', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const page   = parseInt(req.query.page, 10) || 1;
    const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
    const offset = (page - 1) * limit;
    const { where: baseWhere } = buildDwcWhere(req.query);
    const { clauses, binds }   = buildDwcGridFilters(parseDwcFilters(req.query.filters));
    const where   = combineDwcWhere(baseWhere, clauses);
    const { groupCols, src, sel, orderBy } = dwcShape(req.query, where);

    // When the rows in view were generated, for the "Last generated" line above the grid.
    // Scoped to FY / month / store / category, since each FY is generated on its own.
    // UPDATE_DT is NTZ written by CURRENT_TIMESTAMP() in the SESSION zone, America/Los_Angeles
    // on this account (the driver's timezone option is not applied), so a 1 PM IST run reads
    // 00:30. NTZ -> LTZ -> UTC, like aksOpsLog.lastLoads; the browser shows it in local time.
    const utc = c => `TO_VARCHAR(CONVERT_TIMEZONE('UTC', ${c}::TIMESTAMP_LTZ), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
    const [countRow, data, meta, gen] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${src}`, binds),
      sf.query(`SELECT ${sel} FROM ${src} ${orderBy}
                LIMIT ${limit} OFFSET ${offset}`, binds),
      sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${DWC}`),
      sf.queryOne(`SELECT ${utc('MAX(UPDATE_DT)')} AS LAST_UTC, ${utc('MIN(UPDATE_DT)')} AS FIRST_UTC
                     FROM ${DWC} ${baseWhere}`),
    ]);
    res.json({
      data, total: Number(countRow.TOTAL), page, limit, group_by: groupCols,
      last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
      last_generated_utc: gen?.LAST_UTC || null, first_generated_utc: gen?.FIRST_UTC || null,
    });
  }));

// GET /day-wise-contribution/distinct — value list for one column's in-grid filter
router.get('/day-wise-contribution/distinct', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const col = req.query.col;
    if (!DWC_ALLOWED.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
    const search = String(req.query.search || '').trim();
    const expr   = dwcValExpr(col);
    const { where: baseWhere } = buildDwcWhere(req.query);
    let where = baseWhere ? `${baseWhere} AND ${col} IS NOT NULL` : `WHERE ${col} IS NOT NULL`;
    const binds = {};
    // ILIKE, not LIKE: MSSQL's default collation is case-insensitive, so a
    // search for "jeans" matches "JEANS" today (lesson 9).
    if (search) { where += ` AND ${expr} ILIKE @like`; binds.like = `%${search}%`; }
    /* FAST PATH (16-Nov-2026: a filter list took 6-8 s to open, and again on every search
       keystroke). DWC_READ joins the store and product masters onto all ~100M day rows; a
       stored column needs none of that, so it reads the table itself. A looked-up column
       (DIV, ST NM, ...) joins the masters onto the DISTINCT store x category pairs in scope
       only - a few hundred thousand rows instead of the whole table. And the answer is
       cached for 10 minutes; Generate clears it. */
    // a store label needs only the stores in scope and the store master; SEG only the
    // categories and the AKS product master; DIV / SUB_DIV also the MIS fallback (~2 s, so
    // only for those two)
    const keys = k => `(SELECT DISTINCT ${k} FROM ${DWC} ${baseWhere})`;
    const src = DWC_STORE_LOOKUP.has(col)
      ? `(SELECT st.* FROM ${keys('ST_CD')} w
           JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM, MAX(OP_DATE) AS OP_DATE,
                        MAX(STATE) AS STATE, MAX(REF_STATE) AS REF_STATE
                   FROM ${DIM_STORE} GROUP BY ST_CD) st ON st.ST_CD = w.ST_CD)`
      : col === 'SEG'
        ? `(SELECT p.SEG FROM ${keys('MAJ_CAT')} w
             JOIN (SELECT MAJ_CAT, MAX(SEG) AS SEG FROM ${DIM_PRODUCT} GROUP BY MAJ_CAT) p ON p.MAJ_CAT = w.MAJ_CAT)`
        : DWC_LOOKUP_COLS.has(col)
          ? `(${DWC_JOIN_SQL.replace(`FROM ${DWC} w`, `FROM (SELECT DISTINCT NULL AS ST_CD, MAJ_CAT FROM ${DWC} ${baseWhere}) w`)})`
          : DWC;
    const keyWhere = DWC_LOOKUP_COLS.has(col) ? `WHERE ${col} IS NOT NULL` : where;
    const sql = `SELECT DISTINCT ${expr} AS V FROM ${src} ${DWC_LOOKUP_COLS.has(col) && search ? `${keyWhere} AND ${expr} ILIKE @like` : keyWhere} ORDER BY V LIMIT ${DWC_DISTINCT_CAP}`;
    const ck = `${sql}|${search}`;
    const hit = dwcDistinctCache.get(ck);
    if (hit && hit.at > Date.now() - DWC_DISTINCT_TTL) return res.json(hit.body);
    const rows = await sf.query(sql, binds);
    const body = {
      values: rows.map(x => x.V == null ? '' : String(x.V)),
      capped: rows.length === DWC_DISTINCT_CAP,
    };
    if (dwcDistinctCache.size > 500) dwcDistinctCache.clear();
    dwcDistinctCache.set(ck, { at: Date.now(), body });
    res.json(body);
  }));

/* ── Day Wise Contribution: PIVOT — months across the top (03-Nov-2026) ──────
   The same pivot as Day Ref Data / Sale Plan Live over the saved contribution:
   rows = the picked dimensions, one block per month, then TOTAL. The month is
   the row's OWN plan month (FY_YEAR + FY_MONTH — the month its Contri % is a
   share of), not CAL_DATE's. Same left-panel scope and header filters as the
   grid; the pivot's own header filters arrive merged into `filters`. Roll-ups
   are the Group by's: values SUM, a Contri % is SUM ÷ the store·category·month
   lines carrying it — per month cell, and over all months for TOTAL. */
const DWC_PIVOT_DIMS = ['FY_YEAR', 'ST_CD', 'ST_NM', 'STATE', 'REF_STATE', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
                        'STORE_REV_STATUS'];
const DWC_PIVOT_LABELS = {
  FY_YEAR: 'FY', ST_CD: 'ST CD', ST_NM: 'ST NM', STATE: 'STATE', REF_STATE: 'REF STATE', SEG: 'SEG',
  DIV: 'DIV', SUB_DIV: 'SUB DIV', MAJ_CAT: 'CATEGORY', SSN: 'SSN', STORE_REV_STATUS: 'REV STATUS',
  ALGO_SALE_V: 'FINAL LYSP VAL', SSN_SALE_V: 'REV LYSP VAL', LYSP_SALE_V: 'LYSP VAL', LYSM_SALE_V: 'LYSM VAL',
  FINAL_DAY_CONTRI: 'FINAL CONT%', INITIAL_DAY_CONTRI: 'INT CONT%',
  ALGO_DAY_CONTRI: 'FINAL LYSP CONT%', SSN_DAY_CONTRI: 'REV LYSP CONT%',
  LYSP_DAY_CONTRI: 'LYSP CONT%', LYSM_DAY_CONTRI: 'LYSM CONT%',
};
const DWC_PIVOT_MID = `((TRY_TO_NUMBER(LEFT(FY_YEAR, 4)) + IFF(FY_MONTH < 4, 1, 0)) * 100 + FY_MONTH)`;
const dwcPivotMonthLabel = mid => `${DWC_EXPORT_MONTHS[mid % 100]}-${String(Math.floor(mid / 100)).slice(2)}`;
const dwcIsShare = k => DWC_GROUP_SHARE.includes(k);
function dwcPivotCell(k, cond) {
  if (!dwcIsShare(k)) return `SUM(${cond ? `IFF(${cond}, ${k}, 0)` : k})`;
  const v = cond ? `IFF(${cond}, ${k}, NULL)` : k;
  return `SUM(${v}) / NULLIF(COUNT(DISTINCT IFF(${v} IS NULL, NULL, ${DWC_LINE_KEY})), 0)`;
}

function dwcPivotQuery(q) {
  const rowDims = [...new Set(parseMulti(q.groupCols).map(s => String(s).toUpperCase()))]
    .filter(k => DWC_PIVOT_DIMS.includes(k));
  if (!rowDims.length) return { error: 'Pick at least one row column.' };
  const mets = [...new Set(parseMulti(q.measures).map(s => String(s).toUpperCase()))]
    .filter(k => DWC_GROUP_SUMS.includes(k) || DWC_GROUP_SHARE.includes(k));
  if (!mets.length) return { error: 'Pick at least one value.' };
  const months = [...new Set(parseMulti(q.monthIds).map(s => parseInt(s, 10))
    .filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))].sort((a, b) => a - b);
  if (!months.length) return { error: 'Pick at least one month.' };
  if (months.length > 24) return { error: `${months.length} months picked — pick 24 or fewer.` };

  const { where: baseWhere } = buildDwcWhere(q);
  const { clauses, binds }   = buildDwcGridFilters(parseDwcFilters(q.filters));
  const where = combineDwcWhere(baseWhere, [...clauses, `${DWC_PIVOT_MID} IN (${months.join(', ')})`]);

  const cells = [
    ...months.flatMap(mid => mets.map(k => `${dwcPivotCell(k, `${DWC_PIVOT_MID} = ${mid}`)} AS "M${mid}__${k}"`)),
    ...mets.map(k => `${dwcPivotCell(k, null)} AS "TOTAL__${k}"`),
  ];
  const periods = [...months.map(mid => `M${mid}`), 'TOTAL'];
  const cellKeys = new Set(periods.flatMap(p => mets.map(k => `${p}__${k}`)));
  const sortAsked = String(q.sortBy || '');
  const dir = String(q.sortDir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const tie = rowDims.map(c => `${c} ASC`);
  const orderBy = (rowDims.includes(sortAsked) || cellKeys.has(sortAsked))
    ? [`"${sortAsked}" ${dir} NULLS LAST`, ...tie].join(', ')
    : tie.join(', ');
  const body = `SELECT ${[...rowDims, ...cells].join(', ')}
      FROM ${DWC_READ} ${where}
      GROUP BY ${rowDims.join(', ')}
      ORDER BY ${orderBy}`;
  return {
    rowDims, mets, months, periods, binds,
    forPage: (page, pageSize) => `${body.replace(/^SELECT /, 'SELECT COUNT(*) OVER () AS "_TOTAL_ROWS", ')}
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    forExport: () => body,
    forTotals: () => `SELECT ${cells.join(', ')} FROM ${DWC_READ} ${where}`,
  };
}

// The months in scope (for the month picker) + the row / value options.
router.get('/day-wise-contribution/pivot-meta', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const { where } = buildDwcWhere(req.query);
    const rows = await sf.query(`SELECT DISTINCT ${DWC_PIVOT_MID} AS MID FROM ${DWC} ${where} ORDER BY MID`);
    res.json({
      dims: DWC_PIVOT_DIMS.map(key => ({ key, label: DWC_PIVOT_LABELS[key] })),
      measures: [...DWC_GROUP_SUMS.map(key => ({ key, label: DWC_PIVOT_LABELS[key], group: 'Values (total)' })),
                 ...DWC_GROUP_SHARE.map(key => ({ key, label: DWC_PIVOT_LABELS[key], group: 'Contri % (avg per line)' }))],
      months: rows.map(r => Number(r.MID)).filter(Boolean)
        .map(mid => ({ monthId: mid, label: dwcPivotMonthLabel(mid) })),
    });
  }));

router.get('/day-wise-contribution/pivot', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const p = dwcPivotQuery(req.query);
    if (p.error) return res.status(400).json({ error: p.error });
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(500, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
    const [rows, tot] = await Promise.all([
      sf.query(p.forPage(page, pageSize), p.binds),
      sf.query(p.forTotals(), p.binds),
    ]);
    res.json({
      rows: rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }),
      total: rows.length ? Number(rows[0]._TOTAL_ROWS) : 0, page, pageSize,
      totals: tot[0] || null, dims: p.rowDims, measures: p.mets,
      months: p.months.map(mid => ({ key: `M${mid}`, monthId: mid, label: dwcPivotMonthLabel(mid) })),
    });
  }));

router.get('/day-wise-contribution/pivot-export', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const p = dwcPivotQuery(req.query);
    if (p.error) return res.status(400).json({ error: p.error });
    const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');
    await streamPivotXlsx(res, {
      sql: p.forExport(), binds: p.binds,
      dimKeys: p.rowDims, metricKeys: p.mets, periods: p.periods,
      periodLabel: per => (per === 'TOTAL' ? 'Total' : dwcPivotMonthLabel(Number(per.slice(1)))),
      labelOf: k => DWC_PIVOT_LABELS[k] || k,
      sheetName: 'Pivot',
      filename: `DAY_WISE_CONTRIBUTION_PIVOT_${p.rowDims.join('-')}.xlsx`,
      // a share averaged per line has no meaningful sum down the rows
      totalOf: (m, _i, sum) => (dwcIsShare(m) ? null : sum),
    });
  }));

// GET /day-wise-contribution-export — full .xlsx download of the saved table
router.get('/day-wise-contribution-export', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const XLSX = require('xlsx');
    const { fys, where: baseWhere } = buildDwcWhere(req.query);
    const { clauses, binds } = buildDwcGridFilters(parseDwcFilters(req.query.filters));
    const where   = combineDwcWhere(baseWhere, clauses);
    const { groupCols, src, sel, orderBy } = dwcShape(req.query, where);
    const outCols = dwcExportCols(req.query.cols, groupCols);

    const recordset = await sf.query(
      `SELECT ${sel} FROM ${src} ${orderBy}`, binds);
    const rows = recordset.map(r => {
      const out = {};
      outCols.forEach(c => {
        // Percent columns go in as numbers (a 0.00% format), so Excel sums the unrounded share.
        if (c.fmt === dwcFmtPct) {
          const v = r[c.key];
          out[c.label] = (v === null || v === undefined || v === '') ? '' : Number(v);
        } else out[c.label] = c.fmt ? c.fmt(r[c.key]) : (r[c.key] ?? '');
      });
      return out;
    });
    const headers = outCols.map(c => c.label);
    const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
    outCols.forEach((c, ci) => {
      if (c.fmt !== dwcFmtPct) return;
      for (let ri = 1; ri <= rows.length; ri++) {
        const cell = ws[XLSX.utils.encode_cell({ r: ri, c: ci })];
        if (cell && cell.t === 'n') cell.z = '0.00%';
      }
    });
    ws['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Day Wise Contribution');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const fyLabel = fys.length === 1 ? `_${fys[0].replace('-', '')}` : '';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="DayWiseContribution${groupCols.length ? '_Grouped' : ''}${fyLabel}.xlsx"`);
    res.send(buf);
  }));

// GET /day-wise-contribution-export-csv — streamed .csv.
// Rows go straight from Snowflake to the response through sf.stream (bounded
// memory), so this handles the full 17-lakh-row dataset a single .xlsx sheet
// cannot. This service has been OOM-killed by holding a wide result in memory
// before, which is why the array version is not an option here.
router.get('/day-wise-contribution-export-csv', requirePermission('aks_dw_contri:view'),
  asyncHandler(async (req, res) => {
    const { fys, where: baseWhere } = buildDwcWhere(req.query);
    const { clauses, binds } = buildDwcGridFilters(parseDwcFilters(req.query.filters));
    const where   = combineDwcWhere(baseWhere, clauses);
    const { groupCols, src, sel, orderBy } = dwcShape(req.query, where);
    const outCols = dwcExportCols(req.query.cols, groupCols);

    const csvEsc = v => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const fyLabel = fys.length === 1 ? `_${fys[0].replace('-', '')}` : '';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="DayWiseContribution${groupCols.length ? '_Grouped' : ''}${fyLabel}.csv"`);
    res.write('﻿');   // UTF-8 BOM so Excel reads non-ASCII correctly
    res.write(outCols.map(c => csvEsc(c.label)).join(',') + '\r\n');

    try {
      await sf.stream(
        `SELECT ${sel} FROM ${src} ${orderBy}`, binds,
        row => {
          const line = outCols.map(c => csvEsc(c.fmt ? c.fmt(row[c.key]) : row[c.key])).join(',') + '\r\n';
          if (!res.write(line)) {
            return new Promise(resolve => res.once('drain', resolve));   // backpressure
          }
        });
    } catch (err) {
      // Headers are already sent, so a 500 is impossible — log and end with
      // whatever was written, exactly as the original does.
      console.error('day-wise-contribution CSV stream error:', err.message);
    }
    if (!res.writableEnded) res.end();
  }));

/* ============================================================================
   SHARED — custom-view and pivot exports
   ============================================================================
   The original hand-writes six near-identical ExcelJS blocks: custom + pivot for
   the day-wise plan, the month plan and the week plan. They have already drifted
   (different sheet names, one has a Grand Total row, one does not). These two
   builders take the differences as parameters, so the three pages get the same
   code and the same fixes. Output — sheet name, header fills, number formats,
   Grand Total behaviour, filename — is preserved per caller.
   ------------------------------------------------------------------------- */
const HDR_FILL_LIGHT = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE3EAF5' } };
const HDR_FILL_DARK  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B579A' } };
const HDR_FILL_MID   = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6E4F7' } };
const TOTAL_FILL     = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
const NUM_FMT        = '#,##0.00';

function busy(res) {
  if (_exportActive >= MAX_EXPORTS) {
    res.status(503).json({
      error: 'Server busy with other exports. Please retry in a moment.',
      retry_after_ms: 10000,
    });
    return true;
  }
  return false;
}

/**
 * Take one of the MAX_EXPORTS slots, and give back a release that CANNOT leak.
 *
 * THE BUG THIS FIXES. Every export did `_exportActive++` and released in a
 * `finally`. That finally only runs when the handler's promise settles - and an
 * export streams into `res`, so when the browser goes away mid-download (cancel,
 * navigate, reload, a tab closed during a four-minute pivot) the write stalls on
 * a socket nobody is reading and the promise never settles. The slot is then held
 * by nothing at all. Two of those and every export in BOTH routers answers
 * 503 "Server busy with other exports" until planning-service is restarted -
 * with, diagnostically, no query running in Snowflake to explain it.
 *
 * Observed 2026-09-12: two abandoned Day Wise pivot exports wedged the endpoint
 * while ACCOUNT_USAGE showed zero running queries.
 *
 * So the release is bound to the RESPONSE lifecycle as well as the handler's:
 * 'close' fires on an aborted request too, which is exactly the case the finally
 * misses. Idempotent, because now both paths call it on a normal finish.
 *
 * AND A STALL ENDS IT (user, 23-Oct-2026). 'close' only fires if the far end
 * closes. Behind the API gateway it may not: on 23-Oct two Day Wise pivot exports
 * sat with their gateway sockets open, 0 s of CPU and nothing flowing, from 10:34
 * and 10:45 — holding both slots, so every export answered 503 until a restart.
 * Now a socket with no bytes either way for EXPORT_STALL_MS is destroyed: 'close'
 * fires, the slot comes back, and the writer's gate stops the Snowflake read. The
 * window is longer than the 300 s statement timeout, so a slow query before the
 * first byte is never mistaken for a stall.
 */
const EXPORT_STALL_MS = 6 * 60 * 1000;
function holdExportSlot(res) {
  _exportActive++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    _exportActive--;
  };
  res.on('close', release);        // fires on abort AND on a completed response
  res.setTimeout(EXPORT_STALL_MS, () => {
    console.warn(`[export] no progress for ${EXPORT_STALL_MS / 60000} min — closing ${res.req?.path || 'an export'}, slot released`);
    res.destroy();
  });
  // the socket may be kept alive for the next request: do not leave the export's timer on it
  res.on('finish', () => { if (res.socket) res.socket.setTimeout(0); });
  return release;
}

/** Flat GROUP BY export: dims, then Count, then the chosen metrics. */
async function writeCustomExport(res, { rows, dimKeys, metricKeys, labelOf, sheetName, filename }) {
  const ExcelJS = require('exceljs');
  const colOrder = [...dimKeys, 'ROW_COUNT', ...metricKeys];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.columns = colOrder.map(ck => ({
    header: ck === 'ROW_COUNT' ? 'Count' : labelOf(ck),
    key: ck,
    width: dimKeys.includes(ck) ? 18 : 14,
  }));
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true };
  headerRow.fill = HDR_FILL_LIGHT;
  headerRow.alignment = { horizontal: 'center' };

  for (const row of rows) {
    const r = {}; for (const k of Object.keys(row)) r[k.toUpperCase()] = row[k];
    const rowData = {}; for (const ck of colOrder) rowData[ck] = r[ck] ?? null;
    const exRow = ws.addRow(rowData);
    colOrder.forEach((ck, ci) => {
      if (!dimKeys.includes(ck)) {
        const cell = exRow.getCell(ci + 1);
        cell.numFmt = NUM_FMT;
        cell.alignment = { horizontal: 'right' };
      }
    });
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

/**
 * The .xlsx of an already-pivoted grid, STREAMED.
 *
 * Its sibling writePivotExport() below takes `flatRows` — every row of the
 * result, in memory, folded in JS. That is what OOM-killed this service on
 * 2026-09-12: Store Code x Category x 30 days is 9,470,520 rows to produce
 * 315,684, and the process aborted with "Reached heap limit" mid-download.
 *
 * This one is handed SQL that is ALREADY pivoted (one row per dimension
 * combination, one column per period x metric): `sf.stream` pushes rows as they
 * arrive, ExcelJS's WorkbookWriter commits each one to the response, and the
 * grand total is accumulated on the way past rather than re-queried.
 *
 * STREAMING IS NOT THE SAME AS BOUNDED, and this route spent a while assuming
 * it was. Rows go to the wire as they arrive, but ExcelJS offers no way to say
 * "not so fast" — its StreamBuf returns `true` from every write and drops the
 * promise its pipe to the zip returns — so rows arriving faster than zlib can
 * compress them simply pile up. Measured on Oct-26 at 280,140 rows x 186 cells:
 * 244 -> 818 MB of RSS and still climbing, and an earlier run parked at 1.9 GB
 * burning 0.0 s of CPU with the output file frozen. The gate below is the
 * missing signal; utils/xlsxBackpressure.js says what it watches.
 *
 * THE NUMBER FORMAT IS SET ON THE COLUMN, NOT THE CELL. Assigning `numFmt` and
 * `alignment` per cell builds a style object for every one of them — at
 * 315,684 rows x 180 cells that is ~57 million objects for a format that is
 * identical in every case. Column-level styling produces the same spreadsheet
 * from one declaration per column.
 */
async function streamPivotExport(res, {
  sql, dimKeys, metricKeys, periods, period, labelOf, sheetName, filename,
  periodLabel = p => periodLabelOf(period, p), binds = {}, onRow, warehouse,
}) {
  const ExcelJS = require('exceljs');

  // `res` may also be a file stream (the background export job): no headers then.
  if (res.setHeader) {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: res, useStyles: true, useSharedStrings: false,
    // Forwarded to archiver: zlib level 1 keeps the zip cheap on a file this
    // size. (JSZip's `compression`/`compressionOptions` keys are NOT read here
    // — they were silently ignored, which is why two runs produced byte-identical
    // 268 MB files.)
    zip: { zlib: { level: 1 } },
  });
  const ws = wb.addWorksheet(sheetName);

  const nDims = dimKeys.length, nMetrics = metricKeys.length, nPeriods = periods.length;
  const CELL_STYLE = { numFmt: NUM_FMT, alignment: { horizontal: 'right' } };
  ws.columns = [
    ...dimKeys.map(() => ({ width: 18 })),
    // One style for the whole column instead of one per cell.
    ...Array.from({ length: nPeriods * nMetrics }, () => ({ width: 14, style: CELL_STYLE })),
  ];

  // Row 1: dim labels, then one merged cell per period spanning its metrics.
  const hr1 = ws.addRow([
    ...dimKeys.map(k => labelOf(k)),
    ...periods.flatMap(p => [periodLabel(p), ...Array(nMetrics - 1).fill('')]),
  ]);
  dimKeys.forEach((_, i) => {
    const cell = hr1.getCell(i + 1);
    cell.font = { bold: true }; cell.fill = HDR_FILL_LIGHT;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  for (let i = 0; i < nPeriods; i++) {
    const c = nDims + 1 + i * nMetrics;
    if (nMetrics > 1) ws.mergeCells(1, c, 1, c + nMetrics - 1);
    const cell = hr1.getCell(c);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = HDR_FILL_DARK;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  }
  hr1.commit();

  // Row 2: the metric label repeated under each period.
  const hr2 = ws.addRow([
    ...dimKeys.map(() => ''),
    ...periods.flatMap(() => metricKeys.map(m => labelOf(m))),
  ]);
  hr2.height = 18;
  for (let c = nDims + 1; c <= nDims + nPeriods * nMetrics; c++) {
    const cell = hr2.getCell(c);
    cell.font = { bold: true }; cell.fill = HDR_FILL_MID;
    cell.alignment = { horizontal: 'right' };
  }
  hr2.commit();

  // The cell keys, in the order the columns sit in — built once, not per row.
  const cellKeys = periods.flatMap(p => metricKeys.map(m => `${p}__${m}`));
  const totals = new Array(cellKeys.length).fill(0);

  // THE PRODUCER HAS TO THROTTLE ITSELF. ExcelJS's StreamBuf returns `true`
  // from every write and, in batch mode, discards the promise its pipe to the
  // zip returns — so nothing downstream of commit() can say "slow down", and a
  // wide pivot pours rows in far faster than zlib compresses them. Measured on
  // Oct-26 (280,140 rows x 186 cells) before this: RSS 244 -> 818 MB and still
  // climbing, `res.writableNeedDrain` never once true, and an earlier run sat
  // at 1.9 GB with 0.0 s of CPU — buffered to a standstill. See
  // utils/xlsxBackpressure.js for what the four gates watch and why.
  const { gate, stats } = xlsxBackpressure(res);
  let n = 0;
  try {
    await sf.stream(sql, binds, row => {
      const vals = dimKeys.map(k => row[k] ?? '');
      for (let i = 0; i < cellKeys.length; i++) {
        const v = Number(row[cellKeys[i]]) || 0;
        totals[i] += v;
        vals.push(v);
      }
      ws.addRow(vals).commit();   // format comes from the column style
      n++; onRow?.(n);
      // Returning a promise is the whole mechanism: sf.stream pauses the
      // Snowflake row stream for exactly as long as this takes to settle.
      return gate();
    }, warehouse ? { warehouse } : {});
  } catch (err) {
    // A browser that navigated away mid-download is not a fault to report - and
    // there is nobody left to report it to. The gate rejects on purpose so the
    // Snowflake read STOPS instead of filling a dead socket; swallowing it here
    // keeps that out of the error log, and holdExportSlot's 'close' handler has
    // already given the slot back.
    if (err && err.code === 'EXPORT_ABANDONED') {
      console.log(`[pivot-export] abandoned by the client after ${n} rows`);
      return n;
    }
    throw err;
  }

  // Grand Total over every row, accumulated above rather than re-queried.
  const totalRow = ws.addRow(['Grand Total', ...dimKeys.slice(1).map(() => ''), ...totals]);
  totalRow.font = { bold: true };
  totalRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
  totalRow.commit();

  ws.commit();
  await wb.commit();
  if (stats.drainWaits || stats.memWaits) {
    console.log(`[pivot-export] ${n} rows · paused ${stats.drainWaits}x on the client, `
      + `${stats.memWaits}x on memory · ${(stats.waitMs / 1000).toFixed(1)}s waiting · `
      + `peak ${stats.peakMb} MB`);
  }
  return n;
}

/**
 * streamPivotExport's twin as CSV (user, 23-Oct-2026): the same SQL and columns, one header
 * line ("<period> | <metric>" per cell column), the rows, then the Grand Total. No zip and
 * no styles; backpressure is the socket's own (write() false -> wait for 'drain').
 */
async function streamPivotCsv(res, {
  sql, dimKeys, metricKeys, periods, period, labelOf, filename,
  periodLabel = p => periodLabelOf(period, p), binds = {}, onRow, warehouse,
}) {
  const esc = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  if (res.setHeader) {   // absent on a file stream (the background export job)
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
  res.write('﻿');   // Excel reads the file as UTF-8
  res.write([...dimKeys.map(k => labelOf(k)),
    ...periods.flatMap(p => metricKeys.map(m => `${periodLabel(p)} | ${labelOf(m)}`))].map(esc).join(',') + '\r\n');

  const cellKeys = periods.flatMap(p => metricKeys.map(m => `${p}__${m}`));
  const totals = new Array(cellKeys.length).fill(0);
  let n = 0;
  await sf.stream(sql, binds, row => {
    // A rejected promise (not a throw: this runs in the driver's 'data' event) stops the read.
    if (res.destroyed) { const e = new Error('abandoned'); e.code = 'EXPORT_ABANDONED'; return Promise.reject(e); }
    const vals = dimKeys.map(k => esc(row[k]));
    for (let i = 0; i < cellKeys.length; i++) {
      const v = Number(row[cellKeys[i]]) || 0;
      totals[i] += v;
      vals.push(v);
    }
    n++; onRow?.(n);
    // 'close' too: a client gone mid-wait never drains, and the next row then sees it destroyed
    if (!res.write(vals.join(',') + '\r\n')) {
      return new Promise(r => {
        const done = () => { res.off('drain', done); res.off('close', done); r(); };   // drop the other, or they pile up
        res.once('drain', done); res.once('close', done);
      });
    }
    return undefined;
  }, warehouse ? { warehouse } : {}).catch(err => {
    if (err && err.code === 'EXPORT_ABANDONED') { console.log(`[pivot-export-csv] abandoned by the client after ${n} rows`); return; }
    throw err;
  });
  if (res.destroyed) return n;
  res.write(['Grand Total', ...dimKeys.slice(1).map(() => ''), ...totals.map(t => Math.round(t * 1e6) / 1e6)].join(',') + '\r\n');
  res.end();
  return n;
}

/**
 * Period-across-the-top pivot: dims down the left, one metric block per period.
 * `periodKey` is FY_MONTH, FY_WEEK or CAL_DATE; `labelKey` the column holding
 * its label.
 *
 * `periodCmp` orders the columns and defaults to the numeric sort this was
 * written with. Day Wise Plan's day axis passes its own: CAL_DATE is a
 * yyyy-mm-dd STRING, and Number('2026-09-01') is NaN — every comparison would
 * come back false and the days would land in whatever order the GROUP BY
 * happened to emit. A month axis needs one too, because FY_MONTH is a CALENDAR
 * number and sorting it numerically lays a full fiscal year out Jan, Feb, Mar,
 * Apr … (see lib/fiscalMonths.js on the frontend, same trap).
 */
const byNumericPeriod = (a, b) => Number(a.num) - Number(b.num);
async function writePivotExport(res, {
  flatRows, dimKeys, metricKeys, periodKey, labelKey, labelOf, sheetName, filename,
  grandTotal = true, periodCmp = byNumericPeriod,
}) {
  const ExcelJS = require('exceljs');

  const periodMap = new Map();
  for (const row of flatRows) {
    const num = row[periodKey];
    if (num != null && !periodMap.has(num)) periodMap.set(num, row[labelKey] || String(num));
  }
  const sortedPeriods = [...periodMap.entries()]
    .map(([num, label]) => ({ num, label }))
    .sort(periodCmp);

  const pivotMap = new Map();
  for (const row of flatRows) {
    const key = dimKeys.map(c => String(row[c] ?? '')).join('\x00');
    if (!pivotMap.has(key)) {
      const obj = {}; for (const c of dimKeys) obj[c] = row[c] ?? ''; pivotMap.set(key, obj);
    }
    const entry = pivotMap.get(key);
    const pNum  = row[periodKey];
    for (const m of metricKeys) {
      const ck = `${pNum}__${m}`;
      entry[ck] = (entry[ck] || 0) + (Number(row[m]) || 0);
    }
  }
  const pivotRows = [...pivotMap.values()];
  const totals = {};
  for (const row of pivotRows) for (const p of sortedPeriods) for (const m of metricKeys) {
    const ck = `${p.num}__${m}`; totals[ck] = (totals[ck] || 0) + (row[ck] || 0);
  }

  const nDims = dimKeys.length, nMetrics = metricKeys.length, nPeriods = sortedPeriods.length;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.columns = [
    ...dimKeys.map(k => ({ header: '', key: k, width: 18 })),
    ...sortedPeriods.flatMap(p => metricKeys.map(m => ({ header: '', key: `${p.num}__${m}`, width: 14 }))),
  ];

  // Row 1: dim labels, then one merged cell per period spanning its metrics.
  const hr1 = ws.getRow(1);
  dimKeys.forEach((k, i) => {
    const cell = hr1.getCell(i + 1);
    cell.value = labelOf(k);
    cell.font  = { bold: true };
    cell.fill  = HDR_FILL_LIGHT;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  });
  let colCursor = nDims + 1;
  for (const p of sortedPeriods) {
    if (nMetrics > 1) ws.mergeCells(1, colCursor, 1, colCursor + nMetrics - 1);
    const cell = hr1.getCell(colCursor);
    cell.value = p.label;
    cell.font  = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill  = HDR_FILL_DARK;
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    colCursor += nMetrics;
  }
  hr1.commit && hr1.commit();

  // Row 2: the metric label repeated under each period.
  const hr2Vals = [...dimKeys.map(() => '')];
  for (let i = 0; i < nPeriods; i++) for (const m of metricKeys) hr2Vals.push(labelOf(m));
  const hr2 = ws.addRow(hr2Vals); hr2.height = 18;
  for (let c = nDims + 1; c <= nDims + nPeriods * nMetrics; c++) {
    const cell = hr2.getCell(c);
    cell.font = { bold: true };
    cell.fill = HDR_FILL_MID;
    cell.alignment = { horizontal: 'right' };
  }

  for (const row of pivotRows) {
    const vals = dimKeys.map(k => row[k] ?? '');
    for (const p of sortedPeriods) for (const m of metricKeys) vals.push(row[`${p.num}__${m}`] ?? 0);
    const exRow = ws.addRow(vals);
    for (let c = nDims + 1; c <= nDims + nPeriods * nMetrics; c++) {
      exRow.getCell(c).numFmt = NUM_FMT;
      exRow.getCell(c).alignment = { horizontal: 'right' };
    }
  }
  if (grandTotal) {
    const totalVals = ['Grand Total', ...dimKeys.slice(1).map(() => '')];
    for (const p of sortedPeriods) for (const m of metricKeys) totalVals.push(totals[`${p.num}__${m}`] ?? 0);
    const totalRow = ws.addRow(totalVals);
    totalRow.font = { bold: true };
    totalRow.fill = TOTAL_FILL;
    for (let c = nDims + 1; c <= nDims + nPeriods * nMetrics; c++) {
      totalRow.getCell(c).numFmt = NUM_FMT;
      totalRow.getCell(c).alignment = { horizontal: 'right' };
    }
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await wb.xlsx.write(res);
  res.end();
}

// Uppercase every key, matching the original's normalisation of mssql's
// case-variant column names. Snowflake already returns UPPERCASE, so this is a
// no-op today and stays because the frontend contract is uppercase keys.
const upperKeys = rows => rows.map(row => {
  const n = {}; for (const k of Object.keys(row)) n[k.toUpperCase()] = row[k]; return n;
});

// Runs both preflight counts and, if either ceiling is breached, answers 413 with
// the numbers the user can act on. Returns true when it has answered.
async function customTooWide(req, res, { fetchCountSql, displayCountSql }, periodWord) {
  if (req.query.allow_large === '1') return false;
  const fetchRows   = Number(await sf.scalar(fetchCountSql));
  const displayRows = displayCountSql === fetchCountSql
    ? fetchRows
    : Number(await sf.scalar(displayCountSql));
  if (displayRows <= CUSTOM_ROW_CAP && fetchRows <= CUSTOM_FETCH_CAP) return false;
  const n = v => v.toLocaleString('en-IN');

  // SAY WHICH CEILING, AND SAY BOTH NUMBERS WHEN THEY DIFFER. On a pivot read
  // they differ by the number of periods, and a refusal quoting only one of
  // them sends the user after the wrong lever: "draws 94,70,520 rows" for a
  // 3,15,684-row grid reads as "drop a dimension" when the grouping is in fact
  // fine to draw and only the day-by-day transfer is not.
  const drawTooBig  = displayRows > CUSTOM_ROW_CAP;
  const wide        = fetchRows !== displayRows;
  const error = drawTooBig
    ? `This grouping draws ${n(displayRows)} rows — too many to show here (limit ${n(CUSTOM_ROW_CAP)}).`
    : `This grouping draws ${n(displayRows)} rows, but reading them one ${periodWord.replace(/s$/, '')} `
      + `at a time transfers ${n(fetchRows)} — too many to fetch (limit ${n(CUSTOM_FETCH_CAP)}).`;
  res.status(413).json({
    error,
    display_rows: displayRows, rows: fetchRows,
    cap: CUSTOM_ROW_CAP, fetch_cap: CUSTOM_FETCH_CAP,
    hint: drawTooBig
      ? `Remove a row dimension, pick fewer ${periodWord}, or use Export to Excel.`
      : `Pick fewer ${periodWord}${wide ? ' or switch the columns to Month' : ''}, or use Export to Excel.`,
  });
  return true;
}

// Two independent ceilings on a -custom read, because two different things break.
//
//   CUSTOM_ROW_CAP  rows the grid DRAWS. The killer is cells, not rows: a pivot
//                   row carries its dimensions plus one cell per month per metric
//                   (24 at 7 months x 3 metrics), so 100k rows is ~2.4M DOM cells
//                   and already sluggish. 328,338 rows is ~7.9M and unresponsive.
//   CUSTOM_FETCH_CAP rows that cross the wire. A pivot fetches the period as rows
//                   and folds it into columns client-side, so the fetch is rows x
//                   months. Measured ~172 JSON bytes/row, so 300k is ~52 MB; the
//                   ungated 2,298,366-row fetch was 378 MB and 45-100 s in Node.
//
// Past either one the caller must narrow the request or take the streamed .xlsx
// export, which never buffers a row. ?allow_large=1 overrides both for a caller
// that has been shown the cost.
const CUSTOM_ROW_CAP   = 100_000;
const CUSTOM_FETCH_CAP = 300_000;

/* ============================================================================
   GROUP C — Day Wise Plan                                        (8 endpoints)
   ============================================================================
   A saved monthly plan session distributed into days:
     day value = monthly value x FINAL_DAY_CONTRI
   where FINAL_DAY_CONTRI (SLV_DAY_WISE_CONTRIBUTION) is INT CONT% =
   MAX(75% x SUB-DIV SSN CONT%, the season-aware algo) re-scaled to 100% per
   store x category x month (dwcSubdivUpdateSql, 12-Oct-2026).

   The table keeps the MONTHLY source column names (WITH_STR_FINAL_V etc.), not
   DAY_*. That is deliberate and documented — renaming them would break the Day
   Wise Plan page and the Dynamic Sale Plan that reads the same rows.

   THE ONE EXCEPTION TO THE MULTIPLY: BUDGET_WITH_STR_FINAL_V / _Q carry the
   MONTHLY WITH_STR_FINAL_V / _Q unchanged on every day of the month, as a
   checking column beside the distributed one (db-scripts/385). They are NOT
   Custom / Pivot metrics, because those views SUM and a repeated value sums to
   ~30x its month.
   ------------------------------------------------------------------------- */
const MPDW_COLS = ['SESSION_ID', 'FY', 'FY_MONTH', 'CAL_DATE', 'ST_CD', 'ST_NM', 'SEG',
                   'DIV_CAT', 'SUB_DIV', 'MAJ_CAT', 'STORE_STATUS', 'FINAL_DAY_CONTRI',
                   'WITH_STR_FINAL_V', 'WITH_STR_FINAL_Q',
                   'BUDGET_WITH_STR_FINAL_V', 'BUDGET_WITH_STR_FINAL_Q',
                   'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
                   'LYSP_SALE_V', 'DISP_VALUE', 'PLAN_QTY',
                   'MONTH_YEAR', 'FY_WEEK',
                   // The contribution reference block (db-scripts/386) — the
                   // inputs FINAL_DAY_CONTRI was picked from, copied off the same
                   // SLV_DAY_WISE_CONTRIBUTION row generate already reads.
                   // REF_ on the two sale values because LYSP_SALE_V above is a
                   // DIFFERENT number: the month plan's, times the contribution.
                   'SSN', 'REF_LYSP_SALE_V', 'REF_LYSM_SALE_V',
                   'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI',
                   'REV_LYSP_VAL', 'REV_LYSM_VAL'];

/* ── The four columns the page shows but the table does not store ───────────
   LYSP DATE / STORE REV STATUS / STATE are the Day Wise CONTRIBUTION columns the
   plan grid was asked to carry as well, and ST_OP_DATE is the store's opening
   date. They are DERIVED AT READ TIME, not added to GLD_MONTH_PLAN_DAY_WISE, and
   that is deliberate:

     * the table is 324M rows across 9 saved sessions, so four stored columns
       would cost a full rewrite to backfill and every historic session would
       read blank until someone re-ran Generate;
     * all four are pure lookups on tiny dimensions — SLV_DIM_CALENDAR is
       303,030 rows (unique on ST_CD + CAL_DATE, measured) and
       VW_DIM_STORE_PLANNING is 666 — so the join is a broadcast, not a shuffle.

   The first three are the SAME expressions Day Wise Contribution persists, not a
   second opinion: LYSP_DATE is the calendar's LYS_DATE (the column
   resolveCalendarCols() picks first), and STORE_REV_STATUS reuses
   dwcStoreRevStatus() verbatim. Checked against SLV_DAY_WISE_CONTRIBUTION over
   28,440 rows (Sept, HA10 + HB05): 28,440/28,440 identical on both columns.
   STATE is the store master's, the same value MONTH_PLAN_RESULT carries.

   ST_OP_DATE (the store's opening date) joined the list later and rides the SAME
   store-master join STATE already pays for — one more column off a row already
   being read, so it is free in a way a fourth join would not have been. It is a
   store attribute, not a plan measure: it repeats on all ~30 days of a month and
   on every category of a store, which is what makes it an identity column here
   rather than a Day Plan one. */
/* + FY WK ST DT / FY WK END DT / LYSM DATE (calendar) and REF STATE (store master),
   16-Nov-2026: Day Wise Sale Plan's grid follows the planners' workbook, the same
   columns Day Wise Contribution shows. Same two joins, so no extra cost. */
const MPDW_EXT_COLS  = ['LYSP_DATE', 'STORE_REV_STATUS', 'STATE', 'ST_OP_DATE',
                        'FY_WK_ST_DT', 'FY_WK_END_DT', 'LYSM_DATE', 'REF_STATE'];
const MPDW_READ_COLS = [...MPDW_COLS, ...MPDW_EXT_COLS];
/** The Day Wise Contribution columns Generate reads, for the own-or-reference-
 *  store source (see the JOIN in /month-plan-day-wise-generate). */
const MPDW_DWC_COLS = p => ['FY_YEAR', 'FY_MONTH', 'MAJ_CAT', 'CAL_DATE', 'FINAL_DAY_CONTRI',
  'MONTH_YEAR', 'FY_WEEK', 'SSN', 'LYSP_SALE_V', 'LYSM_SALE_V', 'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI',
  'REV_LYSP_VAL', 'REV_LYSM_VAL'].map(c => `${p}${c}`).join(', ');

/* ── Generate's day source, aliased `d` (binds @fy) ─────────────────────────
   One row per PLAN store x FY x month x category x day, with the
   FINAL_DAY_CONTRI the month plan is multiplied by. Three layers (user,
   16-Oct-2026):

   1. OWN contribution rows (SLV_DAY_WISE_CONTRIBUTION).
   2. NO ROWS AT ALL for the store in that FY x month (missing from the store
      calendar — 8 new UPC stores, Rs 54.7 Cr) -> its REF_ST_CD's rows. Per
      month, and never both, so no day is doubled.
   3. A CATEGORY WHOSE DAYS ARE ALL 0% (no own and no sub-division history;
      641,128 lines / Rs 18.6 Cr across the approved plan) -> the STORE'S OWN
      DAY CURVE for that month: per day, the AVG of FINAL_DAY_CONTRI over the
      store's categories that do have a split. An average of 100%-curves is a
      100% curve, so the whole month plan reaches the days. A store with no
      split category at all keeps 0%.

   Scoped to @fy (+ months) before the window/aggregate, so it reads one FY of
   contribution rather than all of it. */
function mpdwDaySourceSql(months = []) {
  const mF = p => (months.length ? `AND ${p}FY_MONTH IN (${months.map(Number).join(',')})` : '');
  const raw = `(
      SELECT c.ST_CD AS PLAN_ST_CD, ${MPDW_DWC_COLS('c.')}
        FROM ${DWC} c
       WHERE c.FY_YEAR = @fy ${mF('c.')}
      UNION ALL
      SELECT s.ST_CD AS PLAN_ST_CD, ${MPDW_DWC_COLS('c.')}
        FROM ${DIM_STORE} s
        JOIN ${DWC} c ON c.ST_CD = s.REF_ST_CD
       WHERE c.FY_YEAR = @fy ${mF('c.')}
         AND s.REF_ST_CD IS NOT NULL AND s.REF_ST_CD <> s.ST_CD
         AND NOT EXISTS (SELECT 1 FROM ${DWC} o
                          WHERE o.ST_CD = s.ST_CD AND o.FY_YEAR = c.FY_YEAR AND o.FY_MONTH = c.FY_MONTH)
    )`;
  // + the line's month total, so a 0% line can be told apart row by row
  const withLine = `(
      SELECT u.*, SUM(COALESCE(u.FINAL_DAY_CONTRI, 0))
               OVER (PARTITION BY u.PLAN_ST_CD, u.FY_YEAR, u.FY_MONTH, u.MAJ_CAT) AS LINE_SUM
        FROM ${raw} u
    )`;
  const keep = MPDW_DWC_COLS('x.').split(', ').filter(c => c !== 'x.FINAL_DAY_CONTRI').join(', ');
  return `(
      SELECT x.PLAN_ST_CD, ${keep},
             IFF(x.LINE_SUM > 0, x.FINAL_DAY_CONTRI, cv.STORE_CURVE) AS FINAL_DAY_CONTRI
        FROM ${withLine} x
        LEFT JOIN (
          SELECT PLAN_ST_CD, FY_YEAR, FY_MONTH, CAL_DATE, AVG(COALESCE(FINAL_DAY_CONTRI, 0)) AS STORE_CURVE
            FROM ${withLine} y
           WHERE y.LINE_SUM > 0
           GROUP BY PLAN_ST_CD, FY_YEAR, FY_MONTH, CAL_DATE
        ) cv
          ON cv.PLAN_ST_CD = x.PLAN_ST_CD AND cv.FY_YEAR = x.FY_YEAR
         AND cv.FY_MONTH = x.FY_MONTH AND cv.CAL_DATE = x.CAL_DATE
    ) d`;
}

/* ── AVERAGE_ columns: Day Wise Plan Live only (db-scripts/487) ──────────────
   Per FY x month x store x category, the average of that month's day rows,
   repeated on every day — written by computeDayWiseLiveAverages(), not by
   Generate. They exist on GLD_MONTH_PLAN_DAY_WISE_LIVE only, so a read adds them
   only under ?src=live AND only once the columns are actually there (a server
   that predates 487 still reads). The column check is cached like the session
   list; it only changes when 487 is applied. */
// The two GROWTH_DEGROWTH_ % columns (db-scripts/488, 489) ride the same MERGE and the same gate.
const MPDW_GROWTH = { GROWTH_DEGROWTH_SALE_V: ['WITH_STR_FINAL_V', 'AVERAGE_BGT_STR_SALE_V'],
                      GROWTH_DEGROWTH_LYSP:   ['LYSP_SALE_V',      'AVERAGE_LYSP_SALE_V'],
                      // October only (db-scripts/492) — NULL on other months, so the
                      // ratio-of-sums total covers exactly the October days in scope.
                      GROWTH_DEGROWTH_PRE_POST_POOJA: ['WITH_STR_FINAL_V', 'PRE_POST_POOJA_AVERAGE_BGT_STR_SALE_V'] };
/* '&' is not a legal unquoted column name, so the PRE_POST_ columns are stored
   with '_' and shown / exported as PRE&POST_. */
const mpdwAvgLabel = k => k.replace('PRE_POST_POOJA', 'PRE&POST_POOJA');
const MPDW_AVG_COLS = ['AVERAGE_BGT_STR_SALE_V', 'AVERAGE_BGT_STR_SALE_Q',
                       'AVERAGE_LYSP_SALE_V', 'AVERAGE_LYSP_SALE_Q', ...Object.keys(MPDW_GROWTH),
                       // October only, day-wise (db-scripts/492): 01..20 / 21..end in one column
                       'PRE_POST_POOJA_AVERAGE_BGT_STR_SALE_V'];
let mpdwAvgColsCache = { at: 0, cols: null };
async function mpdwLiveAvgCols() {
  if (mpdwAvgColsCache.cols && Date.now() - mpdwAvgColsCache.at < 5 * 60 * 1000) return mpdwAvgColsCache.cols;
  const have = new Set((await sf.columnsOf(LAYER_SCHEMA.GOLD, specOf('MONTH_PLAN_DAY_WISE_LIVE').table))
    .map(c => c.COLUMN_NAME.toUpperCase()));
  const cols = MPDW_AVG_COLS.filter(c => have.has(c));
  mpdwAvgColsCache = { at: Date.now(), cols };
  return cols;
}
/** The AVERAGE_ columns this request's read can select: none off the session table. */
const mpdwAvgReadCols = async () => (mpdwSrcStore.getStore() === 'live' ? mpdwLiveAvgCols() : []);
/** The derived select-list, for a row source aliased `p`. Needs mpdwExtJoins(). */
const mpdwExtSelect = (p = 'd') => `c.LYS_DATE AS LYSP_DATE,
           ${dwcStoreRevStatus(`${p}.CAL_DATE`)} AS STORE_REV_STATUS,
           sm.STATE AS STATE,
           sm.OP_DATE AS ST_OP_DATE,
           c.FY_WK_ST_DT AS FY_WK_ST_DT,
           c.FY_WK_END_DT AS FY_WK_END_DT,
           c."LYSM DATE" AS LYSM_DATE,
           sm.REF_STATE AS REF_STATE`;
/* FINAL LYSP VAL - Day Wise Contribution's ALGO_SALE_V for the same store x
   category x day (unique on those three, measured). Not stored on the day-wise
   table and not in mpdwExtTable(): SLV_DAY_WISE_CONTRIBUTION is ~250M rows, so it
   is joined only where it is shown - onto the page after LIMIT, and onto an
   export that asks for it. The renamed keys keep the join from making ST_CD /
   CAL_DATE ambiguous in an outer ORDER BY. A store that took its REF_ST_CD's
   days at Generate has no own contribution row, so it reads blank here. */
const MPDW_DWC_VAL_COLS = ['FINAL_LYSP_VAL', 'DWC_LYSP_SALE_V', 'DWC_LYSM_SALE_V'];
const mpdwDwcValJoin = p => `
    LEFT JOIN (SELECT FY_YEAR AS W_FY, ST_CD AS W_ST, CAL_DATE AS W_DT, MAJ_CAT AS W_MC,
                      ALGO_SALE_V AS FINAL_LYSP_VAL,
                      -- the day's own last-year sales, live off Day Wise Contribution (user,
                      -- 16-Nov-2026) - not the plan row's LYSP_SALE_V (month LYSP x share)
                      LYSP_SALE_V AS DWC_LYSP_SALE_V, LYSM_SALE_V AS DWC_LYSM_SALE_V
                 FROM ${DWC}) w
      ON w.W_FY = ${p}.FY AND w.W_ST = ${p}.ST_CD AND w.W_DT = ${p}.CAL_DATE AND w.W_MC = ${p}.MAJ_CAT`;
/** `c` is the calendar and `sm` the store master — the aliases the two
 *  expressions above (and dwcStoreRevStatus) are written against. */
const mpdwExtJoins = (p = 'd') => `
    LEFT JOIN ${DIM_CAL}   c  ON c.ST_CD  = ${p}.ST_CD AND c.CAL_DATE = ${p}.CAL_DATE
    LEFT JOIN ${DIM_STORE} sm ON sm.ST_CD = ${p}.ST_CD`;
/** The day-wise table with the three derived columns attached. Deliberately
 *  UNALIASED: it stands in for a table name, and the pivot builder writes
 *  `FROM ${table} r` — a second alias there is a compile error. */
/* MONTH-YEAR IS READ FROM THE DATE, NOT FROM THE STORED COLUMN. Plans generated
   before 2026-09-23 stored the WEEK's start-date month on every day, so 01..05-Sep
   (W23 starts 30-Aug) read "Aug-2026" - 12.3M of 114.9M rows. Generate now writes
   the date's own month, and every read replaces the stored value with the same
   expression, so old sessions read right without a 12M-row rewrite. */
const mpdwMonthYear = p => `MONTHNAME(${p}CAL_DATE) || '-' || TO_CHAR(YEAR(${p}CAL_DATE))`;
/** The day-wise table this request reads: the approved copy under ?src=live
 *  (see mpdwSrcStore at the top of the file), the session table otherwise. */
const mpdwTable = () => (mpdwSrcStore.getStore() === 'live'
  ? T('MONTH_PLAN_DAY_WISE_LIVE') : T('MONTH_PLAN_DAY_WISE'));
const mpdwExtTable = () => `(
    SELECT d.* REPLACE (${mpdwMonthYear('d.')} AS MONTH_YEAR), ${mpdwExtSelect('d')}
    FROM ${mpdwTable()} d ${mpdwExtJoins('d')}
  )`;
/** The bare day-wise table with MONTH_YEAR taken from CAL_DATE (see above). */
const mpdwBareTable = () => `(
    SELECT * REPLACE (${mpdwMonthYear('')} AS MONTH_YEAR)
    FROM ${mpdwTable()}
  )`;
const MPDW_EXT_RE = new RegExp(`\\b(${MPDW_EXT_COLS.join('|')})\\b`);
/** The row source for a read: the bare table unless one of the SQL fragments
 *  handed in (a WHERE, an ORDER BY, a group list) names a derived column. A
 *  COUNT(*) that filters on nothing derived therefore costs exactly what it
 *  costs today. */
const mpdwFrom = (...bits) => MPDW_EXT_RE.test(bits.filter(Boolean).join(' '))
  ? mpdwExtTable()
  : mpdwBareTable();

const MPDW_FILTERABLE = {
  ST_CD: 'ST_CD', ST_NM: 'ST_NM', MAJ_CAT: 'MAJ_CAT', SEG: 'SEG', DIV_CAT: 'DIV_CAT',
  SUB_DIV: 'SUB_DIV', STORE_STATUS: 'STORE_STATUS', FY_WEEK: 'FY_WEEK', MONTH_YEAR: 'MONTH_YEAR',
  STORE_REV_STATUS: 'STORE_REV_STATUS', STATE: 'STATE', SSN: 'SSN',
  /* ADDED 2026-09-22 with Day Wise Plan Live's header funnels. Every column the
     grid shows now either filters or sorts, instead of opening a funnel that can
     only offer the hundred rows the browser is holding.

     THE THREE DATE COLUMNS FILTER AS TEXT, and that is not tidiness. A DATE comes
     off the driver as an epoch DAY COUNT — measured on this very table, CAL_DATE
     reaches JSON as "20697" — so a raw DISTINCT would offer a value list of
     five-digit integers and the grid's Year > Month > Day tree, which parses
     'YYYY-MM-DD', would have nothing to parse. Formatting here makes the list and
     the predicate the same shape, and both routes read this one map, so they
     cannot disagree. The sort still uses the bare column (MPDW_SORTABLE below
     re-declares all four), because a date must sort as a date. */
  FY: 'FY', FY_MONTH: 'FY_MONTH',
  CAL_DATE:   `TO_CHAR(CAL_DATE,'YYYY-MM-DD')`,
  LYSP_DATE:  `TO_CHAR(LYSP_DATE,'YYYY-MM-DD')`,
  ST_OP_DATE: `TO_CHAR(ST_OP_DATE,'YYYY-MM-DD')`,
  // Derived, 16-Nov-2026 (see MPDW_EXT_COLS) - dates as text for the same reason.
  FY_WK_ST_DT:  `TO_CHAR(FY_WK_ST_DT,'YYYY-MM-DD')`,
  FY_WK_END_DT: `TO_CHAR(FY_WK_END_DT,'YYYY-MM-DD')`,
  LYSM_DATE:    `TO_CHAR(LYSM_DATE,'YYYY-MM-DD')`,
  REF_STATE: 'REF_STATE',
};
const MPDW_SORTABLE = {
  ...MPDW_FILTERABLE,
  FY_MONTH: 'FY_MONTH', CAL_DATE: 'CAL_DATE', FINAL_DAY_CONTRI: 'FINAL_DAY_CONTRI',
  WITH_STR_FINAL_V: 'WITH_STR_FINAL_V', WITH_STR_FINAL_Q: 'WITH_STR_FINAL_Q',
  BUDGET_WITH_STR_FINAL_V: 'BUDGET_WITH_STR_FINAL_V',
  BUDGET_WITH_STR_FINAL_Q: 'BUDGET_WITH_STR_FINAL_Q',
  SALE_WITH_STR_Q: 'SALE_WITH_STR_Q', SALE_WITH_STR_V: 'SALE_WITH_STR_V',
  LYSP_SALE_V: 'LYSP_SALE_V', DISP_VALUE: 'DISP_VALUE', PLAN_QTY: 'PLAN_QTY',
  LYSP_DATE: 'LYSP_DATE', ST_OP_DATE: 'ST_OP_DATE',
  FY_WK_ST_DT: 'FY_WK_ST_DT', FY_WK_END_DT: 'FY_WK_END_DT', LYSM_DATE: 'LYSM_DATE',
  REF_LYSP_SALE_V: 'REF_LYSP_SALE_V', REF_LYSM_SALE_V: 'REF_LYSM_SALE_V',
  LYSP_DAY_CONTRI: 'LYSP_DAY_CONTRI', LYSM_DAY_CONTRI: 'LYSM_DAY_CONTRI',
  REV_LYSP_VAL: 'REV_LYSP_VAL', REV_LYSM_VAL: 'REV_LYSM_VAL',
};
// The Pivot's column axis (?period=date|month) — shared with the live SQL
// Server route so one .xlsx cannot be folded on a different axis than the
// other. See utils/dayWisePivotPeriod.js.
const {
  resolvePivotPeriod: mpdwPivotPeriod, PERIODS: DW_PERIODS,
  SF_DIALECT, pivotPeriodsSql, buildPivotPageSql, periodLabelOf, PIVOT_EXPORT_CELL_CAP,
  buildPivotLongSql, foldPivotRows, foldPivotTotals, pivotDayLyspSql, dayLabelOf: dwDayLabelOf,
} = require('../../utils/dayWisePivotPeriod');
/** On a DATE axis, the column header carries the day AND its LYSP date —
 *  '01 Oct (Thu) · LYSP 11 Sep (Thu)' — so dates and LYSP dates both run across
 *  the top. Any other axis: the usual label. One small GROUP BY per pivot. */
async function mpdwPeriodLabeller(ctx, period) {
  const plain = p => periodLabelOf(period, p);
  if (period.periodKey !== 'CAL_DATE') return plain;
  const rows = await sf.query(pivotDayLyspSql({ ...ctx, table: mpdwFrom('LYSP_DATE', ctx.scopeWhere) }));
  const ly = new Map(rows.map(r => [String(r.P), r.L]));
  return p => (ly.get(String(p)) ? `${plain(p)} · LYSP ${dwDayLabelOf(ly.get(String(p)))}` : plain(p));
}
const { xlsxBackpressure } = require('../../utils/xlsxBackpressure');

const MPDW_DIM_CFG = {
  SEG:          { expr: `COALESCE(SEG,'')`,          maxOnly: false },
  DIV_CAT:      { expr: `COALESCE(DIV_CAT,'')`,      maxOnly: false },
  SUB_DIV:      { expr: `COALESCE(SUB_DIV,'')`,      maxOnly: false },
  MAJ_CAT:      { expr: `MAJ_CAT`,                   maxOnly: false },
  ST_CD:        { expr: `ST_CD`,                     maxOnly: false },
  ST_NM:        { expr: `ST_NM`,                     maxOnly: true  },
  STORE_STATUS: { expr: `COALESCE(STORE_STATUS,'')`, maxOnly: false },
  FY:           { expr: `FY`,                        maxOnly: false },
  FY_MONTH:     { expr: `FY_MONTH`,                  maxOnly: false },
  MONTH_YEAR:   { expr: `COALESCE(MONTH_YEAR,'')`,   maxOnly: false },
  CAL_DATE:     { expr: `CAL_DATE`,                  maxOnly: false },
  FY_WEEK:      { expr: `COALESCE(FY_WEEK,'')`,      maxOnly: false },
  // Derived (see MPDW_EXT_COLS). Naming one of these in group_cols is what
  // switches the FROM to mpdwExtTable().
  LYSP_DATE:        { expr: `LYSP_DATE`,                  maxOnly: false },
  STORE_REV_STATUS: { expr: `COALESCE(STORE_REV_STATUS,'')`, maxOnly: false },
  STATE:            { expr: `COALESCE(STATE,'')`,         maxOnly: false },
  // One value per store, so it never splits a store's row the way a real
  // dimension would — MAX() keeps it alongside ST_NM as a label, not a key.
  ST_OP_DATE:       { expr: `ST_OP_DATE`,                 maxOnly: true  },
  // The category's season — the axis the W / non-W branch of FINAL_DAY_CONTRI
  // turns on, so it is groupable like any other dimension.
  SSN:              { expr: `COALESCE(SSN,'')`,           maxOnly: false },
};
/* The Pivot's ROW dims. Same as MPDW_DIM_CFG except Date: as a row it is read as
   'YYYY-MM-DD' text — a raw DATE reaches JSON as an epoch day count (see
   buildMpdwCustomSql) — which also sorts as a date and matches the date axis.
   QUALIFIED WITH `r.` ON PURPOSE: every pivot query reads `FROM <table> r`, and
   Snowflake resolves a bare name in GROUP BY to the SELECT alias first — so
   `GROUP BY TO_VARCHAR(CAL_DATE, ...)` would see the text alias CAL_DATE and fail
   with "too many arguments for function TO_VARCHAR". */
const MPDW_PIVOT_DIM_CFG = {
  ...MPDW_DIM_CFG,
  CAL_DATE:  { expr: `TO_VARCHAR(r.CAL_DATE, 'YYYY-MM-DD')`,  maxOnly: false },
  LYSP_DATE: { expr: `TO_VARCHAR(r.LYSP_DATE, 'YYYY-MM-DD')`, maxOnly: false },   // derived -> widens the FROM
};
const MPDW_METRIC_CFG = {
  FINAL_DAY_CONTRI: 'FINAL_DAY_CONTRI',
  WITH_STR_FINAL_V: 'WITH_STR_FINAL_V', WITH_STR_FINAL_Q: 'WITH_STR_FINAL_Q',
  SALE_WITH_STR_Q: 'SALE_WITH_STR_Q', SALE_WITH_STR_V: 'SALE_WITH_STR_V',
  LYSP_SALE_V: 'LYSP_SALE_V', DISP_VALUE: 'DISP_VALUE', PLAN_QTY: 'PLAN_QTY',
  // The contribution reference measures. REV_LYSP_VAL / REV_LYSM_VAL are
  // deliberately absent: they are donor INPUTS read per row, not things to fold.
  REF_LYSP_SALE_V: 'REF_LYSP_SALE_V', REF_LYSM_SALE_V: 'REF_LYSM_SALE_V',
  LYSP_DAY_CONTRI: 'LYSP_DAY_CONTRI', LYSM_DAY_CONTRI: 'LYSM_DAY_CONTRI',
};
/* The Pivot's measures. Same as MPDW_METRIC_CFG except the three day shares:
   a share of a store x category x month cannot be ADDED across stores and
   categories (666 stores x 3% = 2,000%), so the pivot averages it over the plan
   lines in each cell — dayWisePivotPeriod.metricCellSql — the rule the grouped
   view already uses (mpdwPerLine). Columns qualified with r., the alias every
   pivot query reads its table under. */
const MPDW_PIVOT_LINE_KEY = `COALESCE(r.ST_CD,'') || '|' || COALESCE(r.MAJ_CAT,'') || '|' `
  + `|| COALESCE(r.FY,'') || '|' || COALESCE(TO_VARCHAR(r.FY_MONTH),'')`;
const MPDW_PIVOT_METRIC_CFG = {
  ...MPDW_METRIC_CFG,
  FINAL_DAY_CONTRI: { col: 'r.FINAL_DAY_CONTRI', perLine: MPDW_PIVOT_LINE_KEY },
  LYSP_DAY_CONTRI:  { col: 'r.LYSP_DAY_CONTRI',  perLine: MPDW_PIVOT_LINE_KEY },
  LYSM_DAY_CONTRI:  { col: 'r.LYSM_DAY_CONTRI',  perLine: MPDW_PIVOT_LINE_KEY },
};
const MPDW_DIM_LABEL = {
  SEG: 'Segment', DIV_CAT: 'Division', SUB_DIV: 'Sub Division', MAJ_CAT: 'Category',
  ST_CD: 'Store Code', ST_NM: 'Store Name', STORE_STATUS: 'Status', FY: 'FY',
  FY_MONTH: 'Month No', MONTH_YEAR: 'Month-Year', CAL_DATE: 'Date', FY_WEEK: 'FY Week',
  LYSP_DATE: 'LYSP Date', STORE_REV_STATUS: 'Store Rev Status', STATE: 'State',
  ST_OP_DATE: 'Opening Date', SSN: 'Season',
};
const MPDW_METRIC_LABEL = {
  FINAL_DAY_CONTRI: 'Final Day %',
  WITH_STR_FINAL_V: 'WITH_STR_FINAL_V', WITH_STR_FINAL_Q: 'WITH_STR_FINAL_Q',
  SALE_WITH_STR_Q: 'SALE_WITH_STR_Q', SALE_WITH_STR_V: 'SALE_WITH_STR_V',
  LYSP_SALE_V: 'LYSP_SALE_V', DISP_VALUE: 'DISP_VALUE', PLAN_QTY: 'PLAN_QTY',
  REF_LYSP_SALE_V: 'REF_LYSP_SALE_V', REF_LYSM_SALE_V: 'REF_LYSM_SALE_V',
  LYSP_DAY_CONTRI: 'LYSP_DAY_CONTRI', LYSM_DAY_CONTRI: 'LYSM_DAY_CONTRI',
};
const mpdwLabelOf = k => MPDW_DIM_LABEL[k] || MPDW_METRIC_LABEL[k] || k;

function mpdwColFilterSql(rawColFilters, skipCol = null) {
  let out = '';
  try {
    const cf = JSON.parse(rawColFilters || '{}');
    for (const [c, vals] of Object.entries(cf)) {
      const cKey = String(c).toUpperCase();
      if (cKey === skipCol) continue;
      if (MPDW_FILTERABLE[cKey] && Array.isArray(vals) && vals.length > 0) {
        out += ` AND ${MPDW_FILTERABLE[cKey]} IN (${inList(vals, 200)})`;
      }
    }
  } catch { /* malformed col_filters -> no extra filter, same as the original */ }
  return out;
}

/* ST_CD and MAJ_CAT are compared with `=`, which on Snowflake is case- AND
   whitespace-sensitive, and both columns are stored uppercase without exception
   (346,682 distinct ST_CD x MAJ_CAT pairs in GLD_MONTH_PLAN_DAY_WISE, zero that
   differ from their own UPPER()). So the VALUE is normalised here rather than
   wrapping the column in UPPER() — same matches, and the predicate stays
   sargable instead of turning every read into a full scan.

   This is not theoretical tidying: the Day Wise Plan grid uppercased its Store /
   Category boxes and its two Detail exports did not, so a user who typed "hb05"
   saw 14,220 rows on screen and downloaded a file containing only the header
   row. Both callers are fixed; normalising here means the next one cannot
   reintroduce it. */
const mpdwKey = v => String(v || '').trim().toUpperCase();

/* ── Multi-session scope ─────────────────────────────────────────────────────
   `scopes` is a JSON array of {s: sessionId, fy, m: [months]}, and it exists
   because the day-wise plan a planner means is not always ONE session.

   Measured 2026-09-21: the latest FY 2026-27 session covers Sep-26..Mar-27 and
   the latest FY 2027-28 session covers Apr-27..Aug-27. Those are not two plans
   in any sense the business recognises — laid end to end they are twelve
   CONTIGUOUS months, Sep 2026 through Aug 2027, and that run is what Day Wise
   Plan Live has to be able to hand over in one file. No session holds it, and
   there is no session that ever will, because a save covers whatever months its
   run was asked for.

   So a scope is resolved PER MONTH — each month taken from the most recently
   updated session that has it — and lands here as one OR-group per session:

     (SESSION_ID='a' AND FY='2026-27' AND FY_MONTH IN (9,10,11,12,1,2,3))
     OR
     (SESSION_ID='b' AND FY='2027-28' AND FY_MONTH IN (4,5,6,7,8))

   FY is pinned inside each group, not left to the outer filter, because the two
   fiscal years share month numbers: FY_MONTH 4 means Apr-2026 in one group and
   Apr-2027 in the other, and a group without its FY would pull both.

   When `scopes` is absent every caller behaves exactly as before — this is the
   only route into the multi-session path, and session_id/months remain the
   single-session one. */
function mpdwScopeSql(rawScopes) {
  let parsed;
  try { parsed = JSON.parse(rawScopes || '[]'); } catch { return ''; }
  if (!Array.isArray(parsed) || !parsed.length) return '';
  const groups = [];
  for (const g of parsed) {
    const sid = String(g?.s || '').trim();
    const fy  = String(g?.fy || '').trim();
    const ms  = Array.isArray(g?.m)
      ? g.m.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 12)
      : [];
    if (!sid || !ms.length) continue;
    groups.push(`(SESSION_ID = '${esc(sid)}'`
      + (fy ? ` AND FY = '${esc(fy)}'` : '')
      + ` AND FY_MONTH IN (${ms.join(',')}))`);
  }
  return groups.length ? `(${groups.join(' OR ')})` : '';
}

/* The pivot's row scope when the caller sends `scopes` (Day Wise Plan Live:
   one group per session+FY, months stitched across FYs) — the resolved sessions
   plus every col_filter, as one predicate for utils/dayWisePivotPeriod's
   scopeClause. Empty string = no scopes, so the single fy/session_id/months
   form applies exactly as before (Day Wise Plan's own Pivot tab). */
function mpdwPivotScopeWhere(q) {
  const scope = mpdwScopeSql(q.scopes);
  return scope ? `${scope}${mpdwColFilterSql(q.col_filters)}` : '';
}

function buildMpdwWhere(q) {
  const scopeSql  = mpdwScopeSql(q.scopes);
  const sessionId = scopeSql ? 'multi' : String(q.session_id || '').trim();
  const months    = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const stCds     = parseMulti(q.st_cds).map(mpdwKey).filter(Boolean);
  const majCats   = parseMulti(q.maj_cats).map(mpdwKey).filter(Boolean);
  const stCd      = mpdwKey(q.st_cd);
  const majCat    = mpdwKey(q.maj_cat);
  const f = [];
  /* The two are mutually exclusive: a resolved multi-session scope already names
     its sessions AND its months per session, so re-applying the flat session_id
     / months filters on top of it could only narrow it wrongly. */
  if (scopeSql) f.push(scopeSql);
  else {
    if (sessionId)     f.push(`SESSION_ID = '${esc(sessionId)}'`);
    if (months.length) f.push(`FY_MONTH IN (${months.join(',')})`);
  }
  if (stCds.length)   f.push(`ST_CD IN (${inList(stCds)})`);
  if (majCats.length) f.push(`MAJ_CAT IN (${inList(majCats)})`);
  if (stCd)           f.push(`ST_CD   = '${esc(stCd)}'`);
  if (majCat)         f.push(`MAJ_CAT = '${esc(majCat)}'`);
  const cf = mpdwColFilterSql(q.col_filters).replace(/^ AND /, '');
  if (cf) f.push(cf);
  return { sessionId, months, where: f.length ? `WHERE ${f.join(' AND ')}` : '' };
}

// For a filter dropdown: apply every OTHER column's filter but not the column
// being opened, so the user always sees that column's full value list.
function buildMpdwWhereForCol(q) {
  // Same multi-session support as buildMpdwWhere, so the Store and Category
  // pickers list what the WHOLE span covers rather than one session's slice.
  const scopeSql  = mpdwScopeSql(q.scopes);
  const sessionId = scopeSql ? 'multi' : String(q.session_id || '').trim();
  const months    = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const skipCol   = String(q.col || '').toUpperCase();
  const stCd      = mpdwKey(q.st_cd);
  const majCat    = mpdwKey(q.maj_cat);
  const f = [];
  if (scopeSql) f.push(scopeSql);
  else {
    if (sessionId)     f.push(`SESSION_ID = '${esc(sessionId)}'`);
    if (months.length) f.push(`FY_MONTH IN (${months.join(',')})`);
  }
  if (stCd   && skipCol !== 'ST_CD')   f.push(`ST_CD   = '${esc(stCd)}'`);
  if (majCat && skipCol !== 'MAJ_CAT') f.push(`MAJ_CAT = '${esc(majCat)}'`);
  const cf = mpdwColFilterSql(q.col_filters, skipCol).replace(/^ AND /, '');
  if (cf) f.push(cf);
  return { sessionId, where: f.length ? `WHERE ${f.join(' AND ')}` : 'WHERE 1=1' };
}

function buildMpdwCustomSql(q) {
  const sessionId = String(q.session_id || '').trim();
  const monthArr  = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const monthFilt = monthArr.length ? `AND FY_MONTH IN (${monthArr.join(',')})` : '';
  const sessF     = sessionId ? `AND SESSION_ID = '${esc(sessionId, 200)}'` : '';

  const dimKeys    = String(q.group_cols  || '').split(',').map(s => s.trim().toUpperCase()).filter(s => MPDW_DIM_CFG[s]);
  const metricKeys = String(q.metric_cols || '').split(',').map(s => s.trim().toUpperCase()).filter(s => MPDW_METRIC_CFG[s]);
  if (!sessionId)      return { sql: null, dimKeys, metricKeys };
  if (!dimKeys.length) return { error: 'At least one valid group_col required', dimKeys, metricKeys };

  // A PIVOT read folds the period into COLUMNS on the client, so its key has to
  // be one stable string per day. CAL_DATE is a DATE and what a driver hands
  // back for it is not a contract - measured on this very table, the raw value
  // reaches JSON as "20697", an epoch day count, which neither parses as a date
  // nor sorts as one. So the day axis is formatted here, in SQL.
  const dayExpr = q.pivot === '1' ? DW_PERIODS.date.sfExpr : null;
  // On a pivot read the client appends the column axis's own dims to group_cols
  // and sends ?period=, so this side can tell the two kinds of dim apart.
  const axisDims = q.pivot === '1' ? mpdwPivotPeriod(q.period).dims : [];
  const selectParts = [], groupByParts = [], rowGroupByParts = [];
  for (const k of dimKeys) {
    const { maxOnly } = MPDW_DIM_CFG[k];
    const expr = (dayExpr && k === 'CAL_DATE') ? dayExpr : MPDW_DIM_CFG[k].expr;
    if (maxOnly) selectParts.push(`MAX(${expr}) AS ${k}`);
    else {
      selectParts.push(`${expr} AS ${k}`);
      groupByParts.push(expr);
      if (!axisDims.includes(k)) rowGroupByParts.push(expr);
    }
  }
  selectParts.push(`COUNT(*) AS ROW_COUNT`);
  for (const k of metricKeys) selectParts.push(`SUM(COALESCE(${MPDW_METRIC_CFG[k]},0)) AS ${k}`);
  if (!groupByParts.length) return { error: 'No groupable dim columns found', dimKeys, metricKeys };

  // Only a group_by on a derived column pays for the dimension joins.
  const src = mpdwFrom(dimKeys.join(' '));
  const from = `
    FROM ${src}
    WHERE 1=1 ${monthFilt} ${sessF}
    GROUP BY ${groupByParts.join(', ')}`;
  // The same query without the column axis: the rows the GRID actually draws.
  const fromRowDims = `
    FROM ${src}
    WHERE 1=1 ${monthFilt} ${sessF}
    GROUP BY ${rowGroupByParts.join(', ')}`;

  const sql = `
    SELECT ${selectParts.join(',\n           ')}${from}
    ORDER BY ${groupByParts[0]}`;
  // Day-wise is the monthly grain multiplied by ~30 days, so an ungrouped
  // dimension hurts here even more than on the month page. Same preflight.
  //
  // TWO DIFFERENT COUNTS ON A PIVOT READ, ~30x apart. A pivot fetches the period
  // as ROWS and folds it into columns on the client, so it transfers
  // dims x periods but DRAWS only the dims. Reporting one number for both is how
  // a Store x Category day pivot came to be refused with "draws 94,70,520 rows"
  // for a grid that would have drawn 3,15,684 — a true verdict (both are over
  // their cap) with a false figure, and a hint pointing at the wrong lever.
  //
  // The comment that used to sit here claimed this page's Pivot never reached
  // this route. It does: DayWisePlan.jsx aliases the day-wise custom endpoint to
  // the month-plan name, so it is the alias that differs, not the route.
  const fetchCountSql = `SELECT COUNT(*) AS N FROM (SELECT 1${from})`;
  const displayCountSql = rowGroupByParts.length && rowGroupByParts.length !== groupByParts.length
    ? `SELECT COUNT(*) AS N FROM (SELECT 1${fromRowDims})`
    : fetchCountSql;
  return { sql, fetchCountSql, displayCountSql, dimKeys, metricKeys };
}

/* BACKGROUND MODE (12-Nov-2026). One month takes ~2 min on the load warehouse and
   the page sends a whole FY's months in one call, so a synchronous request ran
   10+ minutes — far past what Cloudflare / nginx in front will hold open, and the
   user got "Request failed with status code 502" while the insert carried on.
   With `async: true` the POST answers at once with a job_id, and the page polls
   GET /month-plan-day-wise-generate-job/:id. In-memory on purpose: a job lives
   only as long as this process, and a restart mid-run is reported as "job not
   found" (the page then says to check Day Wise Saved Plan). Without `async`
   the route behaves exactly as before for every other caller. */
const dwGenJobs = new Map();   // id -> { status, startedAt, finishedAt, result?, error?, httpStatus? }
const DW_GEN_JOB_TTL_MS = 6 * 60 * 60 * 1000;
function pruneDwGenJobs() {
  const cutoff = Date.now() - DW_GEN_JOB_TTL_MS;
  for (const [id, j] of dwGenJobs) if ((j.finishedAt || j.startedAt) < cutoff) dwGenJobs.delete(id);
}
function dwGenHttpError(status, body) {
  const e = new Error(body?.error || `HTTP ${status}`);
  e.httpStatus = status; e.body = body;
  return e;
}

router.get('/month-plan-day-wise-generate-job/:id', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const j = dwGenJobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Generate job not found — the planning service may have restarted. Check Day Wise Saved Plan for the run.' });
    res.json({ job_id: req.params.id, status: j.status, started_at: j.startedAt, finished_at: j.finishedAt || null,
      ...(j.status === 'done' ? { result: j.result } : {}),
      ...(j.status === 'error' ? { error: j.error, http_status: j.httpStatus } : {}) });
  }));

// POST /month-plan-day-wise-generate — distribute a saved month plan into days
router.post('/month-plan-day-wise-generate', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (req.body?.async) {
      pruneDwGenJobs();
      const id = require('crypto').randomUUID();
      const job = { status: 'running', startedAt: Date.now() };
      dwGenJobs.set(id, job);
      runDayWiseGenerate(req.body, req.user)
        .then(result => { job.status = 'done'; job.result = result; })
        .catch(e => {
          job.status = 'error'; job.httpStatus = e.httpStatus || 500;
          job.error = e.body?.error || e.message || 'Generate failed';
          if (!e.httpStatus) console.error('[day-wise-generate job]', id, e);
        })
        .finally(() => { job.finishedAt = Date.now(); });
      return res.status(202).json({ job_id: id, status: 'running' });
    }
    try {
      res.json(await runDayWiseGenerate(req.body, req.user));
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json(e.body);
      throw e;
    }
  }));

async function runDayWiseGenerate(body, user) {
    const req = { body, user };
    const sessionId = String(req.body?.session_id || '').trim();
    const months    = parseMulti(req.body?.months).map(Number).filter(n => n >= 1 && n <= 12);
    // OPTIONAL SCOPE, the same pair Day Wise Contribution's Generate already
    // takes. A filtered run recomputes and replaces ONLY the matching rows —
    // which is only true because the DELETE below carries the identical
    // predicate. Widen one side and a filtered run either wipes rows it never
    // rewrites, or doubles the ones it does.
    const stCds     = parseMulti(req.body?.st_cds).map(s => String(s).trim().toUpperCase()).filter(Boolean);
    const majCats   = parseMulti(req.body?.maj_cats).map(s => String(s).trim()).filter(Boolean);
    const genBy     = String(req.body?.generated_by || req.user?.username || '').slice(0, 100);
    if (!sessionId) throw dwGenHttpError(400, { error: 'session_id is required' });
    /* ONE DAY-WISE SESSION FOR A WHOLE RUN (db-scripts/515). Day Wise Plan Live
       sends the same target_session_id on every per-FY call of one Generate, so
       Oct-26 -> Sep-27 lands as ONE day-wise session instead of one per FY. The
       month-plan session each row came from is kept in SOURCE_SESSION_ID. Absent
       = the old behaviour: rows are stored under the month-plan session itself. */
    const rawTarget = String(req.body?.target_session_id || '').trim();
    if (rawTarget && !/^[A-Za-z0-9-]{8,60}$/.test(rawTarget)) {
      throw dwGenHttpError(400, { error: 'invalid target_session_id' });
    }
    const target = rawTarget && rawTarget !== sessionId ? rawTarget : null;
    const outSid = target || sessionId;
    // A target session holds several month-plan sessions side by side, so its
    // DELETE must be bounded by the months being rewritten.
    if (target && !months.length) {
      throw dwGenHttpError(400, { error: 'months are required with target_session_id' });
    }

    const log = await sf.queryOne(
      `SELECT FY FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE SESSION_ID = @sid LIMIT 1`, { sid: sessionId });
    if (!log) throw dwGenHttpError(404, { error: 'Saved session not found' });
    const fy = log.FY;

    // One predicate, written twice with the alias the statement needs.
    const scope = (pfx) => [
      months.length  ? `AND ${pfx}FY_MONTH IN (${months.join(',')})` : '',
      stCds.length   ? `AND ${pfx}ST_CD   IN (${inList(stCds, 200)})` : '',
      majCats.length ? `AND ${pfx}MAJ_CAT IN (${inList(majCats, 200)})` : '',
    ].join(' ');
    const monthFilter = scope('m.');
    const scopeFilter = scope('');
    const MPDW = T('MONTH_PLAN_DAY_WISE');

    const inserted = await sf.transaction(async (q) => {
      /* With a target, this run SUPERSEDES any earlier multi-FY copy of the same
         month-plan months (SOURCE_SESSION_ID = this session), so combined
         sessions do not pile up one ~55M-row copy per click. The per-session rows
         (SESSION_ID = the month-plan session) are left alone: Day Wise Plan, the
         MIS report and the week roll-up still read them. FY is pinned because a
         target session holds both fiscal years and they share month numbers. */
      if (target) {
        await q(`DELETE FROM ${MPDW}
                  WHERE TRIM(FY) = TRIM(@fy) AND (SESSION_ID = @tsid OR SOURCE_SESSION_ID = @sid)
                  ${scopeFilter}`, { sid: sessionId, tsid: target, fy });
      } else {
        await q(`DELETE FROM ${MPDW} WHERE SESSION_ID = @sid ${scopeFilter}`, { sid: sessionId });
      }
      const ins = await q(`
        INSERT INTO ${MPDW} (${MPDW_COLS.join(', ')}, GENERATED_BY, UPDATE_DT${target ? ', SOURCE_SESSION_ID' : ''})
        SELECT
          ${target ? '@tsid' : 'm.SESSION_ID'}, m.FY, m.FY_MONTH, d.CAL_DATE,
          m.ST_CD, m.ST_NM, m.SEG, m.DIV_CAT, m.SUB_DIV, m.MAJ_CAT, m.STORE_STATUS,
          -- NULL Final (no own AND no sub-division history) -> 0, not blank (user,
          -- 12-Oct-2026): every day measure below then reads 0 in the grid and the
          -- export. The month value is still not spread for that line — the
          -- BUDGET_ pair below shows it, against a day total of 0.
          COALESCE(d.FINAL_DAY_CONTRI, 0) AS FINAL_DAY_CONTRI,
          m.WITH_STR_FINAL_V * COALESCE(d.FINAL_DAY_CONTRI, 0) AS WITH_STR_FINAL_V,
          m.WITH_STR_FINAL_Q * COALESCE(d.FINAL_DAY_CONTRI, 0) AS WITH_STR_FINAL_Q,
          -- THE CHECKING PAIR — DELIBERATELY NOT MULTIPLIED. The monthly number
          -- itself, repeated unchanged on all ~30 day rows of this store x
          -- category x month, so the day value and the month it came out of sit
          -- on the same line. The 30 day values sum back to it only when this
          -- store/category/month's FINAL_DAY_CONTRI sums to 1 — which is what
          -- the pair is here to expose (missing contribution days, NULL history,
          -- an empty donor lookup). Do not "fix" this by adding the multiply.
          m.WITH_STR_FINAL_V AS BUDGET_WITH_STR_FINAL_V,
          m.WITH_STR_FINAL_Q AS BUDGET_WITH_STR_FINAL_Q,
          -- The month plan's shelf-turn projection, spread on the SAME curve as
          -- every other flow measure here. It is gated to 0 on the monthly row
          -- (BGT_SALE_AVG_QTY > 0, or BGT_RXL <= 0 — see the algorithm notes), so
          -- a whole column of zeros for a budgeted store-month is the plan
          -- talking, not a broken join.
          m.SALE_WITH_STR_Q  * COALESCE(d.FINAL_DAY_CONTRI, 0) AS SALE_WITH_STR_Q,
          m.SALE_WITH_STR_V  * COALESCE(d.FINAL_DAY_CONTRI, 0) AS SALE_WITH_STR_V,
          m.LYSP_SALE_V      * COALESCE(d.FINAL_DAY_CONTRI, 0) AS LYSP_SALE_V,
          m.DISP_VALUE       * COALESCE(d.FINAL_DAY_CONTRI, 0) AS DISP_VALUE,
          m.PLAN_QTY         * COALESCE(d.FINAL_DAY_CONTRI, 0) AS PLAN_QTY,
          d.MONTH_YEAR, d.FY_WEEK,
          -- THE CONTRIBUTION REFERENCE BLOCK, COPIED NOT COMPUTED. Straight off
          -- the same d row whose FINAL_DAY_CONTRI every line above multiplies
          -- by, so the plan row can be read against its own inputs (winter = HW / MW / W):
          --   OLD + other  -> Algo = LYSP_DAY_CONTRI
          --   OLD + winter -> Algo = LYSM_DAY_CONTRI
          --   NEW          -> Algo = all-store average season value (category, day, > 0)
          --                   / its month total (16-Nov-2026, DWC_WORKBOOK; REV_* are reference only)
          -- FINAL = MAX(75% x SUB-DIV SSN CONT%, Algo) re-scaled to 100% (12-Oct-2026).
          -- (STORE_REV_STATUS is derived at read time, see MPDW_EXT_COLS.)
          d.SSN,
          d.LYSP_SALE_V AS REF_LYSP_SALE_V,
          d.LYSM_SALE_V AS REF_LYSM_SALE_V,
          d.LYSP_DAY_CONTRI, d.LYSM_DAY_CONTRI,
          d.REV_LYSP_VAL, d.REV_LYSM_VAL,
          @genby, CURRENT_TIMESTAMP()${target ? ', m.SESSION_ID' : ''}
        FROM ${T('MONTH_PLAN_RESULT')} m
        -- The day source: own contribution, else the reference store's, and a
        -- category whose days are all 0% falls back to the store's own day
        -- curve. See mpdwDaySourceSql().
        JOIN ${mpdwDaySourceSql(months)}

          ON d.FY_YEAR    = m.FY
         AND d.FY_MONTH   = m.FY_MONTH
         AND d.PLAN_ST_CD = m.ST_CD
         AND d.MAJ_CAT    = m.MAJ_CAT
        WHERE m.SESSION_ID = @sid
        ${monthFilter}`, { sid: sessionId, ...(target ? { tsid: target } : {}), genby: genBy, fy });
      return nRows(ins);
    }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

    // Snowflake will not reject a duplicate (SESSION_ID, FY_MONTH, ST_CD,
    // MAJ_CAT, CAL_DATE) — a duplicated contribution row would silently double a
    // day's plan. The assertion is what catches it.
    // Scoped to this session: SESSION_ID leads the key, so a duplicate can only sit
    // inside it. Checking the whole 112M-row table cost ~13 s on every Generate.
    if (inserted > 0) {
      await assertKey('MONTH_PLAN_DAY_WISE',
        { scope: { where: 'SESSION_ID = @sid', params: { sid: outSid } } });
    }

    /* AN APPROVED SESSION'S NEW DAYS GO STRAIGHT TO LIVE (db-scripts/486). Only
       the months this session is the approved plan for; any other session's
       Generate leaves Day Wise Plan Live untouched. The whole month is re-copied
       even after a store/category-scoped run, because the session holds it whole. */
    let live = { copied: 0, months: [] };
    if (inserted > 0) {
      const apprMs = (await sf.query(
        `SELECT FY_MONTH FROM ${APPROVAL()} WHERE SESSION_ID = @sid AND TRIM(FY) = TRIM(@fy)`,
        { sid: sessionId, fy }))
        .map(r => Number(r.FY_MONTH))
        .filter(m => !months.length || months.includes(m));
      // With a target the copy reads that day-wise session directly; without one
      // it resolves the month-plan session to its newest day-wise copy per month.
      live = await refreshDayWiseLive({ fy, sessionId, months: apprMs, dwSessionId: target });
    }

    /* The session list is cached for 5 minutes, and a Generate is exactly when it
       goes stale. Found 2026-09-23: the first run for two NEW sessions (the old
       ones had been cascade-deleted) left the table with no live session until it
       committed; Day Wise Plan Live asked during that window, cached [] and then
       answered "No day-wise plan has been generated yet" for five minutes after
       the plan landed - the page's own re-fetch included. */
    mpdwSessCache = {};

    return {
      ok: true, inserted, session_id: outSid, source_session_id: sessionId, fy, months,
      st_cds: stCds, maj_cats: majCats,
      live_months: live.months, live_rows: live.copied,
      ...(inserted === 0
        ? {
            // With a filter on, "nothing came back" usually means the filter
            // matched nothing in this session — a different problem from the
            // contribution table being empty, and worth saying so.
            hint: (stCds.length || majCats.length)
              ? `No day-wise rows produced. Either the store/category filter matches nothing in this saved plan, or Day Wise Contribution has not been generated for FY ${fy}.`
              : `No day-wise rows produced. Generate Day Wise Contribution for FY ${fy} first.`,
          }
        : {}),
    };
}

/* ── GET /month-plan-approved-groups ─────────────────────────────────────────
   THE APPROVED MONTH PLAN, shaped as generate scopes: [{s, fy, m:[months]}].

   Day Wise Plan Live distributes the plan, and "the plan" is what somebody
   approved — the same set Month Plan Live draws and Day Wise Plan's panel now
   lists. Resolving it in the browser would mean a third copy of the rule (the
   approval table, joined to the save log, grouped per session), so it is
   answered once, here.

   JOIN, not LEFT JOIN, to the save log on purpose: an approval whose session has
   been deleted names a plan that no longer exists, and offering it as something
   to generate would produce a run against nothing. `dropped` reports how many
   were skipped rather than letting them vanish silently.
   ------------------------------------------------------------------------- */
router.get('/month-plan-approved-groups', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const rows = await sf.query(`
      SELECT a.SESSION_ID, TRIM(a.FY) AS FY, a.FY_MONTH,
             l.MONTHS AS SESSION_MONTHS, a.APPROVED_BY, a.APPROVED_AT
      FROM ${APPROVAL()} a
      JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = a.SESSION_ID
      ORDER BY TRIM(a.FY), a.FY_MONTH`);

    const all = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${APPROVAL()}`);

    const by = new Map();
    for (const r of rows) {
      const key = `${r.SESSION_ID}|${r.FY}`;
      if (!by.has(key)) {
        by.set(key, {
          s: r.SESSION_ID, fy: r.FY, m: [],
          /* The session's OWN month order, so the caller can show them the way
             the plan reads (9,10,11,12,1,2,3) rather than sorted as numbers. */
          order: String(r.SESSION_MONTHS || '').split(',').map(Number).filter(n => !isNaN(n)),
          by: r.APPROVED_BY, at: r.APPROVED_AT,
        });
      }
      const e = by.get(key);
      e.m.push(Number(r.FY_MONTH));
      if (String(r.APPROVED_AT) > String(e.at)) { e.at = r.APPROVED_AT; e.by = r.APPROVED_BY; }
    }
    const groups = [...by.values()].map(g => ({
      ...g,
      m: (g.order.length ? g.order.filter(m => g.m.includes(m)) : g.m.sort((a, b) => a - b)),
    }));
    res.json({
      groups,
      sessions: groups.length,
      months: groups.reduce((n, g) => n + g.m.length, 0),
      dropped: Math.max(0, Number(all?.N || 0) - rows.length),
    });
  }));

/* ── GET /month-plan-day-wise-sessions ───────────────────────────────────────
   The sessions the DAY-WISE table actually holds, read from that table.

   WHY NOT THE SAVE LOG. Day Wise Plan lists MONTH_PLAN_SAVE_LOG, because a
   day-wise session is keyed on the month plan's SESSION_ID. That is fine for a
   page you browse and wrong for a page that exports, because the two are not the
   same set. Measured 2026-09-21 — 21 log rows against 12 day-wise sessions:

     * 14 of the 21 logged sessions have NO day-wise rows at all. They were saved
       as month plans and never distributed. Offering them is offering an empty
       file.
     * 5 day-wise sessions are NOT in the log — their log row was deleted while
       their rows stayed. One of them, 1787559290161-w9j4u0evki, is 107,638,368
       rows across ALL TWELVE MONTHS, the only twelve-month day-wise session
       there is, and the save log cannot see it. On a page whose whole purpose is
       "all months", that is the single most important session in the database
       and it was unreachable.
     * The best month coverage reachable through the log is 8 (session
       1787563468202-xsrs886ct1).

   So the list is grouped out of GLD_MONTH_PLAN_DAY_WISE and LEFT JOINed to the
   log for the human labels. Every row it returns has rows behind it, and no
   session with rows is hidden.

   ONE ROW PER (SESSION, FY, MONTH) — the grain matters, and session grain was
   not enough. WITH_VALUES exists because Generate writes the scaffold and then
   multiplies each day by its FINAL_DAY_CONTRI: with no contribution, every row
   is still written and every measure lands NULL, and a row count cannot tell
   that apart from a real plan.

   But emptiness is per MONTH, not per session. Measured 2026-09-21: the latest
   FY 2026-27 session (124be971…) carries values for Sep, Oct and Mar and NOTHING
   for Nov, Dec, Jan or Feb — while dec7b648…, the save behind it, carries all
   four (6,093,528 rows for Nov alone). Resolved at session grain, "latest with
   values" picks 124be971… for all seven of its months and exports four blank
   ones. At month grain each month finds the latest session that actually has it,
   and the span comes out whole.

   COST. One GROUP BY over the table, cached — SESSION_ID and FY_MONTH are
   low-cardinality and COUNT(col) leans on per-micro-partition null counts, so it
   does not pay for the 324M rows it describes. The cache exists because the
   answer only changes when a Generate or a delete runs.
   ------------------------------------------------------------------------- */
const MPDW_SESS_TTL_MS = 5 * 60 * 1000;
// One entry per source table — the session table and the approved copy (?src=live).
let mpdwSessCache = {};
router.get('/month-plan-day-wise-sessions', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const isLive = mpdwSrcStore.getStore() === 'live';
    const ck = isLive ? 'live' : 'sess';
    const hit = mpdwSessCache[ck];
    if (hit && Date.now() - hit.at < MPDW_SESS_TTL_MS) {
      return res.json(hit.data);
    }
    let rows;
    try {
      rows = await sf.query(`
        SELECT d.SESSION_ID, d.SRC_SID, d.FY, d.FY_MONTH, d.ROWS_N, d.WITH_VALUES, d.LAST_UPD,
               d.FIRST_DT, d.LAST_DT,
               /* UPDATE_DT is NTZ written by CURRENT_TIMESTAMP() in the session zone,
                  America/Los_Angeles on this account, so a 7:48 AM IST Generate reads
                  19:18 the evening before. IST for the Day Wise Saved hover. */
               TO_VARCHAR(CONVERT_TIMEZONE('America/Los_Angeles', 'Asia/Kolkata', d.LAST_UPD),
                          'YYYY-MM-DD HH24:MI') AS LAST_UPD_IST,
               l.SAVED_BY, l.SAVED_AT, l.GEN_START, l.GEN_END,
               /* ORPHANED — day-wise rows whose MONTH PLAN NO LONGER EXISTS.
                  Deleting a saved month plan removes its save-log row and its
                  MONTH_PLAN_RESULT rows and, until 2026-09-22, left this table
                  untouched: 5 of the 12 day-wise sessions here are distributions
                  of plans that were deleted, 107,638,368 rows in the largest.

                  That is not a curiosity. Day Wise Plan Live resolves each month
                  independently and takes whichever session has it, so those
                  orphans were the ONLY source of Apr-26 … Jul-26 — four months
                  no current month plan contains, offered as the live plan.
                  (They are not the B1 "Base 1" reference months either: base
                  months never reach MONTH_PLAN_RESULT, so Generate cannot
                  distribute them — verified on session 124be971, whose result
                  rows are months 9,10,11,12,1,2,3 only.)

                  Flagged rather than filtered here, so a caller can still reach
                  them deliberately; the page skips them. The DELETE now cascades
                  (see saveLogRoutes), so this counts history, not new arrivals. */
               IFF(l.SESSION_ID IS NULL, 1, 0) AS ORPHAN
        FROM (
          SELECT SESSION_ID, FY, FY_MONTH,
                 -- the month-plan session a multi-FY day-wise session's month
                 -- was cut from (db-scripts/515); NULL = SESSION_ID is that session
                 MAX(SOURCE_SESSION_ID) AS SRC_SID,
                 COUNT(*) AS ROWS_N,
                 COUNT(FINAL_DAY_CONTRI) AS WITH_VALUES,
                 MAX(UPDATE_DT) AS LAST_UPD,
                 TO_CHAR(MIN(CAL_DATE), 'YYYY-MM-DD') AS FIRST_DT,
                 TO_CHAR(MAX(CAL_DATE), 'YYYY-MM-DD') AS LAST_DT
          FROM ${mpdwTable()}
          GROUP BY SESSION_ID, FY, FY_MONTH
        ) d
        LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = COALESCE(d.SRC_SID, d.SESSION_ID)
        ORDER BY d.LAST_UPD DESC`);
    } catch (e) {
      // Nothing generated yet is a legitimate empty answer; anything else is not
      // swallowed — same rule as distinctPicker()'s selector().
      if (/does not exist|not authorized/i.test(e.message || '')) rows = [];
      else throw e;
    }
    const data = rows.map(r => ({
      SESSION_ID:  r.SESSION_ID,
      // The month-plan session this month came from — SESSION_ID itself unless
      // it is a multi-FY day-wise session (db-scripts/515).
      SOURCE_SESSION_ID: r.SRC_SID || r.SESSION_ID,
      FY:          r.FY,
      FY_MONTH:    Number(r.FY_MONTH),
      ROWS:        Number(r.ROWS_N || 0),
      WITH_VALUES: Number(r.WITH_VALUES || 0),
      LAST_UPD:    r.LAST_UPD,
      LAST_UPD_IST: r.LAST_UPD_IST || null,
      FIRST_DT:    r.FIRST_DT || null,
      LAST_DT:     r.LAST_DT || null,
      SAVED_BY:    r.SAVED_BY || null,
      SAVED_AT:    r.SAVED_AT || null,
      GEN_START:   r.GEN_START || null,
      GEN_END:     r.GEN_END || null,
      // The approved copy outlives its source session by design (a deleted
      // save does not take the approved plan with it), so it is never an orphan.
      ORPHAN:      !isLive && Number(r.ORPHAN) === 1,
    }));
    mpdwSessCache[ck] = { at: Date.now(), data };
    res.json(data);
  }));

/* ── GET /month-plan-day-wise-dims ───────────────────────────────────────────
   Every value the six scope filters can offer, for a whole span, in TWO
   queries — the store side and the product side.

   WHY NOT SIX CALLS TO /month-plan-day-wise-col-values. That route answers one
   column at a time, and Day Wise Plan Live now filters on six (State, Store,
   Segment, Division, Sub Division, Category). Six DISTINCTs over a 324M-row
   table, re-fired every time one of them changes so the others can narrow, is
   36 scans to render a toolbar — on a SMALL warehouse where queueing is the
   real cost, that is the page's whole bill.

   These two answer the question once and completely:

     stores    ST_CD, ST_NM, STATE   — ~666 rows
     products  SEG, DIV_CAT, SUB_DIV, MAJ_CAT — the distinct hierarchy, ~200 rows

   so the CASCADE happens in the browser. Picking a state narrows the store list
   with no round trip at all, and every option offered still selects rows,
   because both lists are read from the plan rather than from a master — the
   rule the page's Store picker has always followed.

   STATE IS ATTACHED AFTER THE DISTINCT, not during it. STATE lives in
   VW_DIM_STORE_PLANNING, not in the day-wise table (see MPDW_EXT_COLS), so
   reading it the obvious way — mpdwExtTable() — joins 666 dimension rows onto
   324M fact rows and then throws all but 666 of them away. Distinct first, join
   second: the join sees the 666 rows it is about.

   CACHED PER SCOPE, 5 minutes, for the same reason the session list is: the
   answer only changes when a Generate or a delete runs, and the page asks for
   it on every mount. */
const MPDW_DIMS_TTL_MS = 5 * 60 * 1000;
const mpdwDimsCache = new Map();      // WHERE clause -> { at, data }
router.get('/month-plan-day-wise-dims', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    /* Only the SPAN is honoured, deliberately — not st_cd / maj_cat /
       col_filters. These lists are what the user filters WITH, so narrowing
       them by the current selection would remove the option they just picked
       from the box they picked it in. The cascade is the frontend's job. */
    const { sessionId, where } = buildMpdwWhere({
      scopes: req.query.scopes, session_id: req.query.session_id, months: req.query.months,
    });
    if (!sessionId) return res.json({ stores: [], products: [] });

    const MPDW = mpdwTable();
    const ck = `${MPDW}|${where}`;
    const hit = mpdwDimsCache.get(ck);
    if (hit && Date.now() - hit.at < MPDW_DIMS_TTL_MS) return res.json(hit.data);

    const [stores, products] = await Promise.all([
      sf.query(`
        SELECT s.ST_CD, MAX(s.ST_NM) AS ST_NM, MAX(sm.STATE) AS STATE
        FROM (SELECT DISTINCT ST_CD, ST_NM FROM ${MPDW} ${where}) s
        LEFT JOIN ${DIM_STORE} sm ON sm.ST_CD = s.ST_CD
        GROUP BY s.ST_CD
        ORDER BY s.ST_CD`),
      sf.query(`
        SELECT DISTINCT COALESCE(SEG,'')     AS SEG,
                        COALESCE(DIV_CAT,'') AS DIV_CAT,
                        COALESCE(SUB_DIV,'') AS SUB_DIV,
                        MAJ_CAT
        FROM ${MPDW} ${where}
        ${where ? "AND" : "WHERE"} MAJ_CAT IS NOT NULL
        ORDER BY 1, 2, 3, 4`),
    ]);
    const data = {
      stores: stores.map(r => ({
        ST_CD: r.ST_CD, ST_NM: r.ST_NM || null, STATE: r.STATE || null,
      })),
      products: products.map(r => ({
        SEG: r.SEG || '', DIV_CAT: r.DIV_CAT || '', SUB_DIV: r.SUB_DIV || '', MAJ_CAT: r.MAJ_CAT,
      })),
    };
    // One entry per span, and a span is one shape per day — a plain cap rather
    // than an LRU is enough to keep this from being a leak.
    if (mpdwDimsCache.size > 20) mpdwDimsCache.clear();
    mpdwDimsCache.set(ck, { at: Date.now(), data });
    res.json(data);
  }));

// GET /month-plan-day-wise — paginated browse of the saved day-wise plan
router.get('/month-plan-day-wise', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const page   = parseInt(req.query.page, 10) || 1;
    const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
    const offset = (page - 1) * limit;
    const { sessionId, where } = buildMpdwWhere(req.query);
    if (!sessionId) return res.json({ data: [], total: 0, page, limit, total_rows: 0, last_updated: null });

    const sortKey = req.query.sort_col ? String(req.query.sort_col).toUpperCase() : null;
    const sortDir = req.query.sort_dir === 'desc' ? 'DESC' : 'ASC';
    const orderBy = (sortKey && MPDW_SORTABLE[sortKey])
      ? `${MPDW_SORTABLE[sortKey]} ${sortDir}, ST_CD, MAJ_CAT, CAL_DATE`
      : 'ST_CD, MAJ_CAT, CAL_DATE';

    // THE PAGE IS CUT BEFORE THE LOOKUPS, NOT AFTER. The inner query is the
    // one that touches millions of rows; LYSP_DATE / STORE_REV_STATUS / STATE
    // are then attached to the ~100 rows that survived LIMIT, so the two
    // dimension joins cost nothing at browse scale. The inner FROM only widens
    // to mpdwExtTable() when a filter or a sort names a derived column, because
    // then the predicate has to be evaluated before the page is cut.
    const MPDW = mpdwFrom(where);
    const readCols = [...MPDW_COLS, ...(await mpdwAvgReadCols())];
    const pageSql = `SELECT ${readCols.join(', ')} FROM ${mpdwFrom(where, orderBy)} ${where}
                     ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`;
    const [countRow, data, meta] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${MPDW} ${where}`),
      // A join does not preserve the inner ORDER BY, so it is restated outside —
      // where a derived column resolves to the select-list alias below.
      sf.query(`SELECT p.*, ${mpdwExtSelect('p')}, ${MPDW_DWC_VAL_COLS.map(c => `w.${c}`).join(', ')}
                FROM (${pageSql}) p ${mpdwExtJoins('p')} ${mpdwDwcValJoin('p')}
                ORDER BY ${orderBy}`),
      sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${MPDW} ${where}`),
    ]);
    res.json({
      data, total: Number(countRow.TOTAL), page, limit,
      last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
    });
  }));

/* GET /month-plan-day-wise-totals — the totals under the column names on Day
   Wise Plan Live. Same buildMpdwWhere() as the grid, so the page filters, month
   pills and column funnels narrow the totals exactly as they narrow the rows.
   Percent columns and the BUDGET_ pair (the month repeated on every day — a sum
   is ~30x the month) are left out on purpose. */
const MPDW_TOTAL_COLS = ['WITH_STR_FINAL_V', 'WITH_STR_FINAL_Q', 'LYSP_SALE_V',
                         'REF_LYSP_SALE_V', 'REF_LYSM_SALE_V', 'REV_LYSP_VAL', 'REV_LYSM_VAL'];
router.get('/month-plan-day-wise-totals', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const { sessionId, where } = buildMpdwWhere(req.query);
    if (!sessionId) return res.json({ totals: {} });
    const live = await mpdwAvgReadCols();
    const cols = [...MPDW_TOTAL_COLS, ...live.filter(c => !MPDW_GROWTH[c])];
    /* A GROWTH_DEGROWTH_ column is a %, so its total is the % ON the totals — the
       filtered days' value over their month average, minus 1 — counting only days
       whose average has been computed. Never a sum of percentages. */
    const gKeys  = live.filter(c => MPDW_GROWTH[c]);
    const growth = gKeys.map(g => {
      const [val, avg] = MPDW_GROWTH[g];
      return `SUM(IFF(${avg} IS NULL, NULL, ${val})) / NULLIF(SUM(${avg}), 0) - 1 AS ${g}`;
    });
    /* ?dwc_totals=1 (Day Wise Sale Plan): also total the three Day Wise Contribution
       columns, through the same lookup the grid uses. Opt-in - it is the ~250M-row
       join - and in parallel, so a slow one never holds the stored totals back. */
    const wantDwc = String(req.query.dwc_totals || '') === '1';
    const [row, dwcRow] = await Promise.all([
      sf.queryOne(
        `SELECT ${[...cols.map(c => `SUM(${c}) AS ${c}`), ...growth].join(', ')} FROM ${mpdwFrom(where)} ${where}`),
      wantDwc
        ? sf.queryOne(`SELECT ${MPDW_DWC_VAL_COLS.map(c => `SUM(w.${c}) AS ${c}`).join(', ')}
                       FROM (SELECT FY, ST_CD, CAL_DATE, MAJ_CAT FROM ${mpdwFrom(where)} ${where}) x
                       ${mpdwDwcValJoin('x')}`).catch(() => null)
        : null,
    ]);
    cols.push(...gKeys);
    const totals = {};
    for (const c of cols) totals[c] = row?.[c] == null ? null : Number(row[c]);
    if (dwcRow) for (const c of MPDW_DWC_VAL_COLS) totals[c] = dwcRow[c] == null ? null : Number(dwcRow[c]);
    res.json({ totals });
  }));

/* ── Day-wise detail export: the columns and the ORDER BY, shared by .xlsx and .csv ──
   The two routes have to agree on both or the CSV a user falls back to is a
   different report from the .xlsx they were refused. */
const MPDW_EXPORT_MONTHS = DWC_EXPORT_MONTHS;
/** DD-MMM-YYYY (09-Aug-2026), in IST: the format the day- and week-wise
 *  grids show, so the file and the screen read the same date. */
const MON3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const fmtDdMmmmYyyy = d => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    day: '2-digit', month: 'numeric', year: 'numeric', timeZone: 'Asia/Kolkata',
  }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.day}-${MON3[Number(p.month) - 1]}-${p.year}`;
};
const mpdwExportFmtDate = v => (v instanceof Date) ? fmtDdMmmmYyyy(v) : (v ?? '');
const mpdwExportFmtPct  = v => (v === null || v === undefined) ? '' : `${(Number(v) * 100).toFixed(2)}%`;
const MPDW_EXPORT_ALL_COLS = [
  { key: 'ST_CD',            label: 'Store' },
  { key: 'ST_NM',            label: 'Store Name' },
  { key: 'ST_OP_DATE',       label: 'Opening Date', fmt: mpdwExportFmtDate },
  { key: 'STORE_REV_STATUS', label: 'Store Rev Status' },
  { key: 'STATE',            label: 'State' },
  { key: 'SEG',              label: 'Seg' },
  { key: 'DIV_CAT',          label: 'Div' },
  { key: 'SUB_DIV',          label: 'Sub Div' },
  { key: 'MAJ_CAT',          label: 'Category' },
  { key: 'FY_MONTH',         label: 'Month',       fmt: v => v ? `M${String(v).padStart(2, '0')} (${MPDW_EXPORT_MONTHS[v] || v})` : '' },
  { key: 'CAL_DATE',         label: 'Date',        fmt: mpdwExportFmtDate },
  { key: 'LYSP_DATE',        label: 'LYSP Date',   fmt: mpdwExportFmtDate },
  { key: 'FY_WEEK',          label: 'FY Week' },
  { key: 'FINAL_DAY_CONTRI', label: 'Final Day %', fmt: mpdwExportFmtPct },
  { key: 'WITH_STR_FINAL_V', label: 'BGT_STR_SALE_V' },
  { key: 'WITH_STR_FINAL_Q', label: 'BGT_STR_SALE_Q' },
  // The month's own number, repeated on every day of that store x category x
  // month. One row = one day here, so the value is right as printed; it is the
  // SUM of it that would be ~30x the month, which is why the pair is not offered
  // as a Custom / Pivot metric.
  { key: 'BUDGET_WITH_STR_FINAL_V', label: 'BUDGET_WITH_STR_FINAL_V' },
  { key: 'BUDGET_WITH_STR_FINAL_Q', label: 'BUDGET_WITH_STR_FINAL_Q' },
  { key: 'LYSP_SALE_V',      label: 'LYSP_SALE_V' },
  // The contribution reference block — what FINAL_DAY_CONTRI was built from.
  { key: 'SSN',              label: 'Season' },
  { key: 'REF_LYSP_SALE_V',  label: 'REF_LYSP_SALE_V' },
  { key: 'REF_LYSM_SALE_V',  label: 'REF_LYSM_SALE_V' },
  { key: 'LYSP_DAY_CONTRI',  label: 'LYSP_DAY_CONTRI', fmt: mpdwExportFmtPct },
  { key: 'LYSM_DAY_CONTRI',  label: 'LYSM_DAY_CONTRI', fmt: mpdwExportFmtPct },
  { key: 'REV_LYSP_VAL',     label: 'REV_LYSP_VAL' },
  { key: 'REV_LYSM_VAL',     label: 'REV_LYSM_VAL' },
  /* DISP_VALUE and PLAN_QTY are NOT here. The mirror's grid dropped them when it
     took on LYSP DATE / STORE REV STATUS / STATE, and the export used to keep
     them anyway — so the download was a different report from the screen it came
     off, with two columns nobody had asked to see. The download now matches the
     grid.

     STILL STORED, STILL SUMMABLE. Both columns are written by Generate, are
     columns of GLD_MONTH_PLAN_DAY_WISE, and are still offered as metrics in
     Custom and Pivot (MPDW_METRIC_CFG) — and their exports, which export the
     metrics the user picked, are untouched. This list governs the DETAIL .xlsx
     and .csv only. The SQL Server route keeps both, because that page's grid
     still shows them. */

  /* APPENDED 2026-09-21, not inserted. The Detail grid has always shown FY,
     Month No, Month-Year and Status, and the export carried only Month No — so
     three columns you could see were missing from the file, which is the same
     grid-vs-download mismatch the DISP_VALUE / PLAN_QTY note above was written
     to end. They go on the END rather than in grid order because
     mpdwExportCols() falls back to THIS list when a caller sends no `cols`, and
     re-ordering it would silently rearrange every existing Day Wise Plan
     download. A caller that wants grid order asks for it: `cols` is honoured in
     the order it is given, which is how Day Wise Plan Live lays these out. */
  { key: 'FY',           label: 'FY' },
  { key: 'MONTH_YEAR',   label: 'Month-Year' },
  { key: 'STORE_STATUS', label: 'Status' },
];
/* Live-only (db-scripts/487): exported only when a caller names them in `cols`,
   so the default list — and Day Wise Plan's session download — is unchanged. */
const MPDW_EXPORT_AVG_COLS = MPDW_AVG_COLS.map(k => (MPDW_GROWTH[k]
  ? { key: k, label: `${mpdwAvgLabel(k)} %`, fmt: mpdwExportFmtPct } : { key: k, label: mpdwAvgLabel(k) }));
/* Day Wise Sale Plan's workbook columns (16-Nov-2026). Exported only when a caller
   names them in `cols`, so the default list is unchanged. FINAL_LYSP_VAL is the
   Day Wise Contribution lookup (mpdwDwcValJoin). */
const MPDW_EXPORT_WB_COLS = [
  { key: 'FY_WK_ST_DT',    label: 'FY WK ST DT',    fmt: mpdwExportFmtDate },
  { key: 'FY_WK_END_DT',   label: 'FY WK END DT',   fmt: mpdwExportFmtDate },
  { key: 'LYSM_DATE',      label: 'LYSM DATE',      fmt: mpdwExportFmtDate },
  { key: 'REF_STATE',      label: 'REF STATE' },
  { key: 'FINAL_LYSP_VAL', label: 'FINAL LYSP VAL' },
  { key: 'DWC_LYSP_SALE_V', label: 'LYSP_SALE_V' },
  { key: 'DWC_LYSM_SALE_V', label: 'LYSM_SALE_V' },
];
/* `col_labels` (JSON {key: label}) lets a page print the headers its grid shows -
   Day Wise Sale Plan names columns its own way while Day Wise Plan Live keeps the
   old names on the same keys. Labels only; the keys still pick the columns. */
function mpdwExportLabels(q) {
  try {
    const m = JSON.parse(q.col_labels || '{}');
    return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
  } catch { return {}; }
}
function mpdwExportCols(q) {
  const reqKeys   = parseMulti(q.cols);
  const colsByKey = Object.fromEntries([...MPDW_EXPORT_ALL_COLS, ...MPDW_EXPORT_AVG_COLS, ...MPDW_EXPORT_WB_COLS]
    .map(c => [c.key, c]));
  const labels = mpdwExportLabels(q);
  const named  = c => (typeof labels[c.key] === 'string' && labels[c.key].trim()
    ? { ...c, label: labels[c.key].trim().slice(0, 80) } : c);
  return (reqKeys.length ? reqKeys.map(k => colsByKey[k]).filter(Boolean) : MPDW_EXPORT_ALL_COLS).map(named);
}
/** Same sort the grid is showing, so a download is the view the user exported. */
function mpdwExportOrderBy(q) {
  const sortKey = q.sort_col ? String(q.sort_col).toUpperCase() : null;
  const sortDir = q.sort_dir === 'desc' ? 'DESC' : 'ASC';
  return (sortKey && MPDW_SORTABLE[sortKey])
    ? `${MPDW_SORTABLE[sortKey]} ${sortDir}, ST_CD, MAJ_CAT, CAL_DATE`
    : 'ST_CD, MAJ_CAT, CAL_DATE';
}

/* ── GROUP BY, for Day Wise Plan Live ────────────────────────────────────────
   The same rows the grid serves, rolled up to the dimensions the page picks —
   one line per State, per Store x Category, per Month, in whatever combination
   and whatever ORDER was ticked. Modelled on /month-ref-data/grouped and
   deliberately the same shape, because the two pages sit in one menu and a
   grouping control that behaves differently on each is two features, not one.

   IT IS A VIEW MODE, NOT A FILTER. The scope is built by the very same
   buildMpdwWhere() the detail grid uses — the `scopes` span, the six filter
   boxes, everything — and only the SELECT changes. So a grouped line and the
   detail rows behind it are two readings of one number and cannot drift.

   WHAT AGGREGATES, AND WHAT DELIBERATELY DOES NOT:

     * The value and quantity measures are plain SUMs. Each day-wise row carries
       that day's own share, so adding days, stores and categories up is exactly
       what a roll-up means here.

     * The three CONTRIBUTION columns are NOT sums. FINAL_DAY_CONTRI is a day's
       share OF ITS MONTH for one store x category, so the days of one such line
       add to 1. Summing them over a group spanning 600 stores x 400 categories
       reports 240,000 — a true total of a thing nobody asked for, printed in a
       column labelled "%". They are therefore divided by the number of PLAN
       LINES in the group (store x category x FY x month): the average share of
       a month the group's days account for. It collapses to the plain sum
       inside one line, reads ~100% for a whole month, and can never print a
       five-digit percentage.

     * BUDGET_WITH_STR_FINAL_V / _Q are absent, and so are DISP_VALUE / PLAN_QTY
       and REV_LYSP_VAL / REV_LYSM_VAL. The budget pair is the MONTH's own number
       repeated unchanged on every day of that store x category x month, so a SUM
       of it is ~30x the month — the same reason MPDW_METRIC_CFG leaves it out of
       Custom and Pivot. Getting it right needs a per-line pre-aggregate, which
       is a different query shape; getting it wrong needs only a careless SUM.
       The two REV_ columns are donor inputs read per row, not things to fold.

   ST_NM and ST_OP_DATE ride as MAX() labels rather than grouping keys, exactly
   as they do in Custom (MPDW_DIM_CFG.maxOnly): one value per store, so they
   travel WITH a store rather than splitting it. Grouping by a label alone has
   nothing left to group on, which is the one 400 this builder raises. */
const MPDW_LINE_KEY = `COALESCE(ST_CD,'') || '|' || COALESCE(MAJ_CAT,'') || '|' `
  + `|| COALESCE(FY,'') || '|' || COALESCE(TO_VARCHAR(FY_MONTH),'')`;
/** A share-of-month measure, averaged over the plan lines in the group. */
const mpdwPerLine = col =>
  `SUM(COALESCE(${col},0)) / NULLIF(COUNT(DISTINCT ${MPDW_LINE_KEY}),0)`;

const MPDW_GROUP_MEASURES = {
  FINAL_DAY_CONTRI: mpdwPerLine('FINAL_DAY_CONTRI'),
  WITH_STR_FINAL_V: 'SUM(COALESCE(WITH_STR_FINAL_V,0))',
  WITH_STR_FINAL_Q: 'SUM(COALESCE(WITH_STR_FINAL_Q,0))',
  LYSP_SALE_V:      'SUM(COALESCE(LYSP_SALE_V,0))',
  REF_LYSP_SALE_V:  'SUM(COALESCE(REF_LYSP_SALE_V,0))',
  REF_LYSM_SALE_V:  'SUM(COALESCE(REF_LYSM_SALE_V,0))',
  LYSP_DAY_CONTRI:  mpdwPerLine('LYSP_DAY_CONTRI'),
  LYSM_DAY_CONTRI:  mpdwPerLine('LYSM_DAY_CONTRI'),
};
/** The % columns of the grouped view — the grid renders them as percentages and
 *  both exports format them, so the list is declared once. */
const MPDW_GROUP_PCT = new Set(['FINAL_DAY_CONTRI', 'LYSP_DAY_CONTRI', 'LYSM_DAY_CONTRI']);

/** The picked dimensions, IN THE ORDER PICKED — the order is the hierarchy, so
 *  Segment > Store reads differently from Store > Segment and neither is
 *  re-sorted here. Anything MPDW_DIM_CFG does not know is dropped rather than
 *  reaching the SQL. */
const parseMpdwGroupCols = raw => [...new Set(
  String(raw || '').split(',').map(s => s.trim().toUpperCase()).filter(k => MPDW_DIM_CFG[k]),
)];

/** The whole grouped read, built once and shared by the grid route and both
 *  exports, so a download can never be a different roll-up from the screen. */
function buildMpdwGroupedSql(q) {
  const dims = parseMpdwGroupCols(q.group_cols);
  if (!dims.length) {
    return { error: 'group_cols must name at least one of: ' + Object.keys(MPDW_DIM_CFG).join(', '), dims: [] };
  }
  const { sessionId, where } = buildMpdwWhere(q);
  const selectParts = [], groupParts = [];
  for (const k of dims) {
    const { expr, maxOnly } = MPDW_DIM_CFG[k];
    if (maxOnly) selectParts.push(`MAX(${expr}) AS ${k}`);
    else { selectParts.push(`${expr} AS ${k}`); groupParts.push(expr); }
  }
  if (!groupParts.length) {
    return { error: 'Store Name and Opening Date are labels, not grouping keys — add a real dimension.', dims };
  }
  /* THE TWO COUNTS THAT MAKE EVERY NUMBER ON THE LINE CHECKABLE. DAY_ROWS is how
     many day rows the line stands for — on a page whose buttons are governed by a
     row count, it is what explains a file going from 16 lakh rows to 400.
     PLAN_LINES is the divisor the three share-of-month columns are divided by, so
     the grid can show the arithmetic rather than assert the answer. */
  selectParts.push('COUNT(*) AS DAY_ROWS');
  selectParts.push(`COUNT(DISTINCT ${MPDW_LINE_KEY}) AS PLAN_LINES`);
  for (const [k, e] of Object.entries(MPDW_GROUP_MEASURES)) selectParts.push(`${e} AS ${k}`);
  /* And the raw numerator of each averaged column, so "10.39% = 7.2727 ÷ 70
     lines" can be shown with its own numbers instead of being taken on trust.
     Screen only — mpdwGroupedExportCols() leaves these out of the file. */
  for (const k of MPDW_GROUP_PCT) selectParts.push(`SUM(COALESCE(${k},0)) AS ${k}_SUM`);

  // Only a grouping (or a filter) that names a derived column pays for the two
  // dimension joins — see mpdwFrom.
  const from      = mpdwFrom(where, dims.join(' '));
  const groupSql  = groupParts.join(', ');
  const selectSql = selectParts.join(',\n           ');

  /* A SORT ON A GROUPED VIEW RANKS THE WHOLE ROLL-UP, not the page on screen —
     which is the point of doing it here: "top stores by WITH_STR_FINAL_V" over
     15,000 grouped lines cannot be answered by sorting the hundred the browser
     is holding.

     BY ORDINAL, not by name. Every sortable thing here is an alias of this
     SELECT — a dimension, a count or an aggregate — and on Snowflake a select
     alias shadows a base column of the same name in ORDER BY, so `ORDER BY
     WITH_STR_FINAL_V` is a coin toss between the SUM and the raw column (which
     is not even grouped, and would be a compile error). The position is
     unambiguous, and it is derived from the very list that was built above, so
     it cannot drift from it. */
  // Caller text, so it is matched against a shape before it is put in a RegExp —
  // an alias can only ever be a bare identifier.
  const rawSort  = String(q.sort_col || '').toUpperCase();
  const sortKey  = /^[A-Z0-9_]{1,64}$/.test(rawSort) ? rawSort : '';
  const sortDir  = String(q.sort_dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sortIx   = sortKey
    ? selectParts.findIndex(p => new RegExp(`\\bAS ${sortKey}$`).test(p)) + 1
    : 0;
  // NULLS LAST on a descending sort: Snowflake puts NULLs FIRST there (the
  // opposite of MSSQL), so "top by value" would open on a screen of dashes.
  const orderBy = sortIx > 0
    ? `${sortIx} ${sortDir}${sortDir === 'DESC' ? ' NULLS LAST' : ''}`
    : groupSql;
  /* ORDER BY the EXPRESSIONS, not the aliases. On Snowflake a select alias
     shadows a column of the same name in ORDER BY, and `COALESCE(SEG,'') AS SEG`
     makes that shadowing silent — ordering by the expression says what it means
     whichever way the resolver leans. */
  return {
    dims, sessionId, where, from, groupSql, selectSql,
    sql: `SELECT ${selectSql}
            FROM ${from} ${where}
           GROUP BY ${groupSql}
           ORDER BY ${orderBy}`,
    countSql: `SELECT COUNT(*) AS TOTAL FROM (
                 SELECT ${groupSql} FROM ${from} ${where} GROUP BY ${groupSql})`,
  };
}

/** The grouped file's columns: the dimensions, the day count, then the measures
 *  — the same list the grid draws, formatted the way the detail export formats
 *  those same keys. `colsParam` (optional) is the grid's VISIBLE columns in
 *  grid order, so a column hidden or moved in the Columns menu is hidden or
 *  moved in the file too — the same contract mpdwExportCols has for detail.
 *  Unknown keys are dropped; an empty / all-unknown list means every column. */
function mpdwGroupedExportCols(dims, colsParam) {
  const all = mpdwGroupedExportColsAll(dims);
  const want = parseMulti(colsParam).map(k => String(k).toUpperCase());
  if (!want.length) return all;
  const byKey = Object.fromEntries(all.map(c => [c.key, c]));
  const pick = want.map(k => byKey[k]).filter(Boolean);
  return pick.length ? pick : all;
}
function mpdwGroupedExportColsAll(dims) {
  const dimFmt = {
    CAL_DATE: mpdwExportFmtDate, LYSP_DATE: mpdwExportFmtDate, ST_OP_DATE: mpdwExportFmtDate,
    FY_MONTH: v => (v ? `M${String(v).padStart(2, '0')} (${MPDW_EXPORT_MONTHS[v] || v})` : ''),
  };
  return [
    ...dims.map(k => ({ key: k, label: mpdwLabelOf(k), fmt: dimFmt[k] })),
    { key: 'DAY_ROWS',   label: 'Day Rows' },
    // The divisor of the three % columns. In the file as well as on screen: a
    // share-of-month average is unreadable without the number it was over.
    { key: 'PLAN_LINES', label: 'Plan Lines' },
    ...Object.keys(MPDW_GROUP_MEASURES).map(k => ({
      key: k, label: mpdwLabelOf(k), fmt: MPDW_GROUP_PCT.has(k) ? mpdwExportFmtPct : undefined,
    })),
  ];
}

/** Both export routes ask this ONE question — "is this a grouped download?" —
 *  so neither can answer it differently from the other or from the grid. */
const mpdwGroupedReq = q => (parseMpdwGroupCols(q.group_cols).length ? buildMpdwGroupedSql(q) : null);

/* GET /month-plan-day-wise-level-export — a LEVEL view as .xlsx (03-Nov-2026).
   ?levels=ST_CD,SEG,DIV_CAT,SUB_DIV,MAJ_CAT (By Store), SEG,…,ST_CD (By Seg), or
   the Custom grouping. Same scope as the grid (scopes / col_filters / src=live,
   buildMpdwWhere) and the same measures as /month-plan-day-wise-grouped, but
   GROUP BY ROLLUP: every level's subtotal sits above its children and the grand
   total on top — the tree on screen, expanded all the way down. Store Name rides
   beside Store Code as a label. */
router.get('/month-plan-day-wise-level-export', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const levels = parseMpdwGroupCols(req.query.levels).filter(k => !MPDW_DIM_CFG[k].maxOnly);
    if (!levels.length) return res.status(400).json({ error: 'levels must name at least one grouping column.' });
    const { sessionId, where } = buildMpdwWhere(req.query);
    if (!sessionId) return res.status(400).json({ error: 'Nothing in scope — pick a month first.' });
    if (busy(res)) return;
    const release = holdExportSlot(res);
    try {
      const withName = levels.includes('ST_CD');
      const { streamLevelXlsx, levelUnionSql } = require('../../utils/streamLevelXlsx');
      await streamLevelXlsx(res, {
        sql: levelUnionSql({
          src: `SELECT * FROM ${mpdwFrom(where, levels.join(' '))} ${where}`,
          levels: levels.map(k => ({ key: k, expr: MPDW_DIM_CFG[k].expr })),
          extras: withName ? [{ key: 'ST_NM', expr: MPDW_DIM_CFG.ST_NM.expr, of: 'ST_CD' }] : [],
          measures: [
            ['DAY_ROWS', 'COUNT(*)'], ['PLAN_LINES', `COUNT(DISTINCT ${MPDW_LINE_KEY})`],
            ...Object.entries(MPDW_GROUP_MEASURES),
          ],
        }),
        levels: levels.map(k => ({ key: k, label: mpdwLabelOf(k) })),
        extras: withName ? [{ key: 'ST_NM', label: mpdwLabelOf('ST_NM'), of: 'ST_CD' }] : [],
        measures: [
          { key: 'DAY_ROWS', label: 'Day Rows' }, { key: 'PLAN_LINES', label: 'Plan Lines' },
          ...Object.keys(MPDW_GROUP_MEASURES).map(k => ({ key: k, label: mpdwLabelOf(k), pct: MPDW_GROUP_PCT.has(k) })),
        ],
        filename: `DayWise_${req.query.src === 'live' ? 'Live' : 'Saved'}_by_${levels.join('-')}.xlsx`,
      });
    } finally { release(); }
  }));

// GET /month-plan-day-wise-grouped — the detail grid, rolled up to ?group_cols.
router.get('/month-plan-day-wise-grouped', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const page   = parseInt(req.query.page, 10) || 1;
    const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
    const offset = (page - 1) * limit;

    const built = buildMpdwGroupedSql(req.query);
    if (built.error) return res.status(400).json({ error: built.error });
    // No scope at all is not an error — it is a page nobody has narrowed yet,
    // and the detail route answers that the same way.
    if (!built.sessionId) {
      return res.json({ data: [], total: 0, page, limit, group_cols: built.dims });
    }

    const [countRow, data] = await Promise.all([
      sf.queryOne(built.countSql),
      sf.query(`${built.sql} LIMIT ${limit} OFFSET ${offset}`),
    ]);
    res.json({ data, total: Number(countRow.TOTAL), page, limit, group_cols: built.dims });
  }));

/** Excel's hard per-sheet ceiling. Also, measured, about where the .xlsx writer
 *  stops being usable at all: 500k rows is ~50 s and 35 MB, but a 1.35M-row
 *  month ran for 15 minutes, reached 120 MB and 2 GB of RSS and then stopped
 *  making progress with the process idle — and the browser's own 10-minute
 *  timeout had already given up on it. Past this the answer is the CSV route,
 *  which has no such ceiling because it never builds a workbook. */
const MPDW_XLSX_ROW_CAP = 1_048_576;

/* ── THE DAY-WISE DETAIL / GROUPED EXPORT, ONCE ──────────────────────────────
   Shared by the two direct download routes below AND the background export job
   (12-Nov-2026). It writes to any Writable — the HTTP response, or a temp file
   for the job — so the file a job hands back is the one the direct route
   streams: same filters (scope, Store/Category, header funnels), same grouping,
   same columns and sort.

   Why it is shaped this way (history of the old route):
     - it used to sf.query the whole selection into memory and XLSX.write it;
       9.4M rows hit "Reached heap limit" and took planning-service down.
     - it COUNTS FIRST: over Excel's sheet limit it refuses (413) in a second
       instead of failing fifteen minutes in.
     - it STREAMS: Snowflake -> zip -> out, gated by xlsxBackpressure because
       ExcelJS never says "slow down".
     - useStyles FALSE: measured 5.5x the throughput (14.3 s vs 78.5 s on
       1,86,269 rows) — styles were paid per cell for one bold header row.
     - it SPILLS onto more sheets at SHEET_MAX (a per-sheet cap).
   Options:
     beforeWrite()  once validation and the count pass, before byte one
     onTotal(n)     the row count (always for .xlsx; for .csv only with countCsv)
     onRow(n)       rows written so far
     isCancelled()  true -> the read stops with EXPORT_ABANDONED
   Throws dwGenHttpError(400/413) for a bad / too-big request. */
async function mpdwExportCore(query, kind, out, opts = {}) {
  const isCsv = kind === 'csv';
  const { sessionId, where } = buildMpdwWhere(query);
  // GROUPED ON SCREEN MEANS GROUPED IN THE FILE.
  const grouped = mpdwGroupedReq(query);
  if (grouped?.error) throw dwGenHttpError(400, { error: grouped.error });
  const outCols = grouped ? mpdwGroupedExportCols(grouped.dims, query.cols) : mpdwExportCols(query);
  const orderBy = mpdwExportOrderBy(query);

  if (sessionId && (!isCsv || opts.countCsv)) {
    const cnt = Number((await (grouped
      ? sf.queryOne(grouped.countSql).then(r => ({ N: r?.TOTAL }))
      : sf.queryOne(`SELECT COUNT(*) AS N FROM ${mpdwFrom(where)} ${where}`)))?.N || 0);
    if (!isCsv && cnt > MPDW_XLSX_ROW_CAP) {
      throw dwGenHttpError(413, {
        error: `That scope is ${cnt.toLocaleString('en-IN')} rows — past Excel's `
             + `${MPDW_XLSX_ROW_CAP.toLocaleString('en-IN')}-row sheet limit.`,
        hint: 'Narrow it with the month tabs, the Store/Category boxes or the column filters, or use Export CSV which has no row limit.',
        rows: cnt, cap: MPDW_XLSX_ROW_CAP,
      });
    }
    opts.onTotal?.(cnt);
  }
  opts.beforeWrite?.();

  const abandoned = () => Object.assign(new Error('export cancelled'), { code: 'EXPORT_ABANDONED' });
  const detailSql = `SELECT ${[...MPDW_READ_COLS, ...(await mpdwAvgReadCols())].join(', ')} FROM ${mpdwExtTable()} ${where}`;
  // FINAL LYSP VAL only when the file asks for it - it is the one ~250M-row join.
  const sql = grouped ? grouped.sql : (outCols.some(c => MPDW_DWC_VAL_COLS.includes(c.key))
    ? `SELECT x.*, ${MPDW_DWC_VAL_COLS.map(c => `w.${c}`).join(', ')} FROM (${detailSql}) x ${mpdwDwcValJoin('x')} ORDER BY ${orderBy}`
    : `${detailSql} ORDER BY ${orderBy}`);
  let n = 0;

  if (isCsv) {
    const csvEsc = v => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    out.write('﻿');   // UTF-8 BOM so Excel reads non-ASCII correctly
    out.write(outCols.map(c => csvEsc(c.label)).join(',') + '\r\n');
    if (sessionId) {
      await sf.stream(sql, {}, row => {
        // A rejected promise (not a throw: this runs in the driver's 'data' event) stops the read.
        if (opts.isCancelled?.() || out.destroyed) return Promise.reject(abandoned());
        n++; opts.onRow?.(n);
        // write()'s own false IS the backpressure signal — no gate needed.
        if (!out.write(outCols.map(c => csvEsc(c.fmt ? c.fmt(row[c.key]) : row[c.key])).join(',') + '\r\n')) {
          return new Promise(resolve => {
            const done = () => { out.off('drain', done); out.off('close', done); resolve(); };
            out.once('drain', done); out.once('close', done);
          });
        }
        return undefined;
      }, opts.warehouse ? { warehouse: opts.warehouse } : {});
    }
    return { rows: n, sheets: 1 };
  }

  const ExcelJS = require('exceljs');
  const SHEET_MAX = 1_000_000;        // Excel's per-sheet ceiling, with room for the header
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: out, useStyles: false, useSharedStrings: false,
    zip: { zlib: { level: 1 } },
  });
  let ws = null, sheetNo = 0, inSheet = 0;
  // Awaited: starting the next sheet before the previous one is flushed into the
  // zip corrupts the workbook. Frozen via addWorksheet OPTIONS — `views` is
  // getter-only on the streaming writer.
  const startSheet = async () => {
    if (ws) await ws.commit();
    sheetNo++;
    ws = wb.addWorksheet(sheetNo === 1 ? 'Day Wise Plan' : `Day Wise Plan (${sheetNo})`,
      { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = outCols.map(c => ({ header: c.label, key: c.key, width: 16 }));
    ws.getRow(1).commit();
    inSheet = 0;
  };
  await startSheet();
  if (sessionId) {
    const { gate } = xlsxBackpressure(out);
    await sf.stream(sql, {}, async row => {
      if (opts.isCancelled?.()) throw abandoned();
      if (inSheet >= SHEET_MAX) await startSheet();
      ws.addRow(outCols.map(c => c.fmt ? c.fmt(row[c.key]) : (row[c.key] ?? ''))).commit();
      inSheet++; n++; opts.onRow?.(n);
      return gate();
    }, opts.warehouse ? { warehouse: opts.warehouse } : {});
  }
  await ws.commit();
  await wb.commit();                 // finalises the ZIP and flushes to `out`
  return { rows: n, sheets: sheetNo };
}

// GET /month-plan-day-wise-export — direct .xlsx download (see mpdwExportCore).
// Day Wise Plan Live now uses the background job further down instead.
router.get('/month-plan-day-wise-export', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    const t0 = Date.now();
    try {
      const r = await mpdwExportCore(req.query, 'xlsx', res, {
        beforeWrite: () => {
          res.setHeader('Content-Type', XLSX_MIME);
          res.setHeader('Content-Disposition', 'attachment; filename="DayWisePlan.xlsx"');
        },
      });
      console.log(`[aks day-wise-export] ${r.rows} rows / ${r.sheets} sheet(s) in ${Date.now() - t0}ms`);
    } catch (err) {
      if (err?.code === 'EXPORT_ABANDONED') { console.log('[aks day-wise-export] abandoned by the client'); return; }
      if (err?.httpStatus) { if (!res.headersSent) res.status(err.httpStatus).json(err.body); return; }
      console.error('[aks day-wise-export] error:', err.message);
      // Once streaming has begun the status line is gone; the cause is logged.
      if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    } finally { releaseExportSlot(); }
  }));

// GET /month-plan-day-wise-export-csv — the same report as .csv, NO row ceiling.
// Never builds a workbook, so a whole 9.4M-row session comes out in one file
// with flat memory.
router.get('/month-plan-day-wise-export-csv', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    const t0 = Date.now();
    try {
      const r = await mpdwExportCore(req.query, 'csv', res, {
        beforeWrite: () => {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="DayWisePlan.csv"');
        },
      });
      console.log(`[aks day-wise-export-csv] ${r.rows} rows in ${Date.now() - t0}ms`);
    } catch (err) {
      if (err?.httpStatus && !res.headersSent) return res.status(err.httpStatus).json(err.body);
      // Headers are long gone, so a 500 is impossible: log and end with what was written.
      console.error('[aks day-wise-export-csv] stream error:', err.message);
    } finally {
      if (!res.writableEnded) res.end();
      releaseExportSlot();
    }
  }));

/* ── BACKGROUND DAY-WISE EXPORT (12-Nov-2026) ─────────────────────────────────
   A whole Day Wise Plan Live export runs for many minutes. As one request it
   was cut by the proxies in front (Cloudflare / nginx), and holding one of the
   2 export slots the whole time it sent everyone else 503 "Server busy".

   Now:  POST   /month-plan-day-wise-export-job?type=detail|pivot&kind=csv|xlsx&<the
                same query string the direct route takes>   -> answers at once
         GET    /month-plan-day-wise-export-job/:id           -> phase, rows of total, MB
         GET    /month-plan-day-wise-export-job/:id/download  -> the finished file
         DELETE /month-plan-day-wise-export-job/:id           -> cancel
   The query string is passed through untouched, so the file carries exactly
   the page's filters, grouping, columns and sort (detail) or pivot layout.
   A job that finds both slots taken WAITS in line (phase 'queued') instead of
   failing. In-memory + a temp file: a restart loses running jobs (the page
   says so), and finished files are deleted after MPDW_EXPORT_JOB_TTL_MS. */
const MPDW_EXPORT_DIR = require('path').join(require('os').tmpdir(), 'aks-mpdw-export');
const MPDW_EXPORT_JOB_TTL_MS = 2 * 60 * 60 * 1000;
/* NOBODY WAITING = CANCEL. A direct download died with its tab, which stopped
   the Snowflake query; a job ran on for minutes after a refresh, a closed tab or
   a second click, slowing every other export on the same warehouse and
   connection pool (user, 12-Nov-2026: a 1-2 min pivot became 4-5 min). The page
   polls every 2 s — but Chrome throttles a BACKGROUND tab's timers to about one
   a minute, and switching tabs while waiting is normal, so 3 min of silence is
   the line, not seconds. */
const MPDW_EXPORT_ORPHAN_MS = 3 * 60 * 1000;
/* Optional bigger warehouse for job exports only (e.g. AKS_WH_L, what Generate
   uses). Unset = the service's default warehouse, exactly as before. */
const MPDW_EXPORT_WAREHOUSE = process.env.AKS_SF_EXPORT_WAREHOUSE || '';
const mpdwExportJobs = new Map();
function pruneMpdwExportJobs() {
  const cutoff = Date.now() - MPDW_EXPORT_JOB_TTL_MS;
  for (const [id, j] of mpdwExportJobs) {
    if (j.finishedAt && j.finishedAt < cutoff) {
      if (j.file) require('fs').promises.unlink(j.file).catch(() => {});
      mpdwExportJobs.delete(id);
    }
  }
}
function mpdwExportJobView(id, j) {
  const queuedAhead = j.phase === 'queued'
    ? [...mpdwExportJobs.values()].filter(o => o.phase === 'queued' && o.createdAt < j.createdAt).length
    : 0;
  return {
    job_id: id, type: j.type, kind: j.kind, phase: j.phase, rows: j.rows, total: j.total,
    bytes: j.out ? j.out.bytesWritten : j.bytes, queued_ahead: queuedAhead,
    running_exports: _exportActive, max_exports: MAX_EXPORTS,
    created_at: j.createdAt, started_at: j.startedAt || null, finished_at: j.finishedAt || null,
    timings: mpdwExportTimings(j),
    ...(j.phase === 'error' ? { error: j.error, hint: j.hint, http_status: j.httpStatus } : {}),
  };
}

/** Seconds spent in each phase — what to read when an export is slow:
 *  queue (waiting for a slot), prepare (period list + SQL build), query (until
 *  Snowflake's first row), write (rows -> file). */
function mpdwExportTimings(j) {
  const s = (a, b) => (a && b ? Math.round((b - a) / 100) / 10 : null);
  const now = j.finishedAt || Date.now();
  return {
    queue_s:   s(j.createdAt, j.startedAt || (j.phase === 'queued' ? now : null)),
    prepare_s: s(j.startedAt, j.queryAt || (j.phase === 'preparing' ? now : null)),
    query_s:   s(j.queryAt, j.firstRowAt || (j.queryAt ? now : null)),
    write_s:   s(j.firstRowAt, j.firstRowAt ? now : null),
  };
}

async function runMpdwExportJob(id, j, query) {
  const fs = require('fs');
  const orphanTimer = setInterval(() => {
    if (j.cancelled || Date.now() - j.lastPollAt < MPDW_EXPORT_ORPHAN_MS) return;
    console.log(`[aks day-wise-export job ${id}] no one polling for ${MPDW_EXPORT_ORPHAN_MS / 1000}s — cancelled`);
    j.cancelled = true;
    if (j.out) j.out.destroy();
  }, 5000);
  try {
    // Wait for a slot, oldest job first, instead of answering 503.
    while (!j.cancelled) {
      const older = [...mpdwExportJobs.values()].some(o => o.phase === 'queued' && o.createdAt < j.createdAt);
      if (!older && _exportActive < MAX_EXPORTS) break;
      await new Promise(r => setTimeout(r, 2000));
    }
    if (j.cancelled) { j.phase = 'cancelled'; return; }
    _exportActive++;
    j.holding = true;
    j.phase = 'preparing'; j.startedAt = Date.now();
    await fs.promises.mkdir(MPDW_EXPORT_DIR, { recursive: true });
    j.file = require('path').join(MPDW_EXPORT_DIR, `${id}.${j.kind}`);
    j.out = fs.createWriteStream(j.file);
    const finished = new Promise((resolve, reject) => {
      j.out.once('finish', resolve); j.out.once('close', resolve); j.out.once('error', reject);
    });
    finished.catch(() => {});   // observed below; never an unhandled rejection meanwhile
    const onRow = n => { if (n === 1) j.firstRowAt = Date.now(); j.rows = n; };

    if (j.type === 'mpr') {
      // Month Plan Saved / Live detail export (mprExportCore, 16-Nov-2026).
      const r = await mprExportCore(query, j.out, {
        onTotal: n => { j.total = n; },
        beforeWrite: filename => { j.filename = filename; j.phase = 'writing'; j.queryAt = Date.now(); },
        onRow,
        isCancelled: () => j.cancelled,
      });
      j.rows = r.rows;
    } else if (j.type === 'pivot') {
      const prep = await mpdwPivotPrepare(query);
      if (prep.status) throw dwGenHttpError(prep.status, prep.body);
      j.phase = 'writing'; j.queryAt = Date.now();
      j.rows = 0;
      const n = await prep.stream(j.out, j.kind === 'csv', onRow, MPDW_EXPORT_WAREHOUSE);   // both writers end `out` themselves
      if (!j.cancelled) j.rows = n;
    } else {
      const r = await mpdwExportCore(query, j.kind, j.out, {
        countCsv: true,
        onTotal: n => { j.total = n; },
        beforeWrite: () => { j.phase = 'writing'; j.queryAt = Date.now(); },
        onRow,
        isCancelled: () => j.cancelled,
        warehouse: MPDW_EXPORT_WAREHOUSE,
      });
      if (j.kind === 'csv') j.out.end();
      j.rows = r.rows;
    }
    await finished;
    if (j.cancelled) throw Object.assign(new Error('cancelled'), { code: 'EXPORT_ABANDONED' });
    j.bytes = j.out.bytesWritten; j.out = null;
    j.phase = 'done';
    j.finishedAt = Date.now();
    console.log(`[aks day-wise-export job ${id}] ${j.type}/${j.kind} ${j.rows} rows, ${(j.bytes / 1048576).toFixed(1)} MB · `
      + JSON.stringify(mpdwExportTimings(j)) + (MPDW_EXPORT_WAREHOUSE ? ` · wh ${MPDW_EXPORT_WAREHOUSE}` : ''));
  } catch (err) {
    if (j.out) { j.out.destroy(); j.out = null; }
    if (j.file) fs.promises.unlink(j.file).catch(() => {});
    j.file = null;
    if (err?.code === 'EXPORT_ABANDONED' || j.cancelled) { j.phase = 'cancelled'; return; }
    j.phase = 'error';
    j.httpStatus = err?.httpStatus || 500;
    j.error = err?.body?.error || err?.message || 'Export failed';
    j.hint = err?.body?.hint;
    if (!err?.httpStatus) console.error(`[aks day-wise-export job ${id}] error:`, err);
  } finally {
    clearInterval(orphanTimer);
    if (j.holding) { _exportActive--; j.holding = false; }
    j.finishedAt = j.finishedAt || Date.now();
  }
}

router.post('/month-plan-day-wise-export-job', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    pruneMpdwExportJobs();
    const kind = String(req.query.kind || '').toLowerCase();
    const type = String(req.query.type || 'detail').toLowerCase();
    if (kind !== 'csv' && kind !== 'xlsx') return res.status(400).json({ error: 'kind must be csv or xlsx' });
    if (type !== 'detail' && type !== 'pivot') return res.status(400).json({ error: 'type must be detail or pivot' });
    const query = { ...req.query };
    delete query.kind; delete query.type;
    /* The same export already running for this user (a second click, a second
       tab) is joined, not started again — two copies of one heavy query on the
       same warehouse only make both slower. */
    const user = req.user?.username || null;
    const key = JSON.stringify([user, type, kind, Object.keys(query).sort().map(k => [k, query[k]])]);
    for (const [oid, o] of mpdwExportJobs) {
      if (o.key === key && ['queued', 'preparing', 'writing'].includes(o.phase) && !o.cancelled) {
        o.lastPollAt = Date.now();
        return res.status(202).json({ ...mpdwExportJobView(oid, o), joined: true });
      }
    }
    const id = require('crypto').randomUUID();
    const j = { type, kind, key, phase: 'queued', rows: 0, total: null, bytes: 0, createdAt: Date.now(),
      lastPollAt: Date.now(), user };
    mpdwExportJobs.set(id, j);
    runMpdwExportJob(id, j, query);   // settles on its own; every error lands on the job
    res.status(202).json(mpdwExportJobView(id, j));
  }));

router.get('/month-plan-day-wise-export-job/:id', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const j = mpdwExportJobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Export job not found — the planning service may have restarted, or the file expired. Run the export again.' });
    j.lastPollAt = Date.now();
    res.json(mpdwExportJobView(req.params.id, j));
  }));

router.get('/month-plan-day-wise-export-job/:id/download', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const j = mpdwExportJobs.get(String(req.params.id));
    if (!j || j.phase !== 'done' || !j.file) return res.status(404).json({ error: 'Export file not ready or expired — run the export again.' });
    const ct = j.kind === 'csv' ? 'text/csv; charset=utf-8' : XLSX_MIME;
    res.download(j.file, `DayWise${j.type === 'pivot' ? 'Pivot' : 'Plan'}.${j.kind}`, { headers: { 'Content-Type': ct } });
  }));

router.delete('/month-plan-day-wise-export-job/:id', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const j = mpdwExportJobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Export job not found' });
    j.cancelled = true;
    // Destroying the file stream is what stops the Snowflake read: every writer
    // checks `out.destroyed` (or its gate does) on the next row.
    if (j.out) j.out.destroy();
    res.json({ ok: true });
  }));

// GET /month-plan-day-wise-col-values — distinct values for one column
router.get('/month-plan-day-wise-col-values', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const { sessionId, where } = buildMpdwWhereForCol(req.query);
    const colKey = String(req.query.col || '').toUpperCase();
    if (!MPDW_FILTERABLE[colKey]) return res.status(400).json({ error: 'invalid col' });
    if (!sessionId) return res.json([]);
    const colExpr = MPDW_FILTERABLE[colKey];
    const rows = await sf.query(`
      SELECT DISTINCT ${colExpr} AS VAL
      FROM ${mpdwFrom(colExpr, where)} ${where}
        AND ${colExpr} IS NOT NULL AND ${colExpr} <> ''
      ORDER BY ${colExpr}`);
    res.json(rows.map(r => r.VAL));
  }));


/* ══════════════════════════════════════════════════════════════════════════════
   WEEK WISE PLAN — the day-wise plan, summed to fiscal weeks
   ══════════════════════════════════════════════════════════════════════════════
   Eight routes over GLD_MONTH_PLAN_WEEK_WISE (db-scripts/390), shaped like the
   day-wise eight above them on purpose: the page that reads these is Day Wise
   Plan Live at week grain, and two pages in one menu that behave differently are
   two features to learn instead of one.

   IT IS A ROLL-UP, NOT A SECOND ENGINE. Generate reads the day-wise plan and
   groups it; nothing is recomputed, so a week can never disagree with the days
   under it. This is NOT the Weekly Plan module (GLD_WEEK_PLAN_RESULT), which
   computes its own weekly plan from weekly reference data — different inputs,
   different numbers, and the reason this family is named "week wise" rather than
   "weekly".

   RESOLUTION IS PER WEEK, AND IT PICKS ONE SESSION. Day Wise Plan Live resolves
   each (FY, month) to the most recently updated session that has values for it.
   Here the unit is (FY, FY_WEEK), and the tie-break gains a term: a week can be
   PARTIAL in a session, because a session covers calendar months and a fiscal
   week crosses them, so the session holding SEVEN days of a week beats one
   holding five even if the five-day one is newer. One session per week, never a
   sum across sessions — several sessions hold the same September days, and
   adding two of them would double the week.
   ------------------------------------------------------------------------- */

const MPWW = () => T('MONTH_PLAN_WEEK_WISE');

/** The insert list, in table order — db-scripts/390. */
const MPWW_COLS = [
  'SESSION_ID', 'FY', 'FY_WEEK', 'WK_ST_DT', 'WK_END_DT', 'DAYS_IN_WEEK',
  'MONTH_YEAR', 'FY_MONTHS',
  'ST_CD', 'ST_NM', 'SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT', 'STORE_STATUS', 'SSN',
  'WEEK_CONTRI', 'WITH_STR_FINAL_V', 'WITH_STR_FINAL_Q',
  'SALE_WITH_STR_Q', 'SALE_WITH_STR_V', 'LYSP_SALE_V', 'DISP_VALUE', 'PLAN_QTY',
  'REF_LYSP_SALE_V', 'REF_LYSM_SALE_V',
  'DISP_QTY', 'REV_DISP_QTY',   // db-scripts/394 - month values, see the roll-up
  'PUR_LEAD', 'PUR_FROM', 'PUR_MONTH', 'PUR_DISP_QTY', 'PUR_REV_DISP_QTY',   // db-scripts/394 - purchase, see the roll-up
  'LYSP_SALE_Q', 'LYSM_SALE_Q',   // db-scripts/394 - LY sale qty, see MPWW_QTY_DIV
];

/* ── UNITS: the week table stores SCALED numbers ──────────────────────────────
   The roll-up divides as it sums, so every reader - this page, the Transfer In
   tab, an export - gets the planners' units without a second conversion:
     qty   / 1,000    WITH_STR_FINAL_Q, LYSP_SALE_Q, LYSM_SALE_Q
     value / 1,00,000 WITH_STR_FINAL_V, LYSP_SALE_V, REF_LYSP_SALE_V, REF_LYSM_SALE_V
   (REF_LYSM_SALE_V IS the LY same-month sale value - it equals SLV_FCT_DAY_REF.
   LYSM_SALE_V on every row, 0 mismatches measured - so there is no second
   "LYSM sale value" column.) The other measures (SALE_WITH_STR_*, DISP_VALUE,
   PLAN_QTY) and the display quantities are left as they were. Rows rolled up
   before 2026-09-23 are UNSCALED: roll up every month once so the table is one
   unit throughout. */
const MPWW_QTY_DIV = 1000;
const MPWW_VAL_DIV = 100000;

/* The columns a read hands back. Everything the table stores except the two
   audit columns, which the session list reports once rather than per row. */
const MPWW_READ_COLS = MPWW_COLS;

/* ── PURCHASE DISPLAY QTY ─────────────────────────────────────────────────────
   The Display Qty of week W + N + 1, stored on week W: stock bought in week W
   skips N weeks of lead and is on display in the week after them. With N = 3,
   W28 carries W32's Display Qty (the user's rule: "3 weeks lead, the 4th week's
   qty"). N (the purchase lead) is chosen in the roll-up dialog and stored per row
   as PUR_LEAD, so it is filled by the roll-up exactly like DISP_QTY - a different
   N needs a new roll-up.

   N COUNTS FISCAL WEEKS, NOT 7-DAY BLOCKS. The weeks at the FY boundary are short
   (2026-27 W53 is 3 days, 2027-28 W1 is 4), so the offset is taken in
   SLV_DIM_CALENDAR's week order, never WK_ST_DT + 28 days. The target week's value
   is read from SLV_MTF_DISP_QTY keyed on that week's majority month, so it
   resolves even when the target falls after the last week of the plan. */
const MPWW_PUR_LEAD_DEFAULT = 3;
const MPWW_PUR_LEAD_MAX     = 104;
const mpwwPurLead = v => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), MPWW_PUR_LEAD_MAX) : MPWW_PUR_LEAD_DEFAULT;
};

const MPWW_FILTERABLE = {
  ST_CD: 'ST_CD', ST_NM: 'ST_NM', MAJ_CAT: 'MAJ_CAT', SEG: 'SEG', DIV_CAT: 'DIV_CAT',
  SUB_DIV: 'SUB_DIV', STORE_STATUS: 'STORE_STATUS', SSN: 'SSN',
  FY: 'FY', FY_WEEK: 'FY_WEEK', MONTH_YEAR: 'MONTH_YEAR', FY_MONTHS: 'FY_MONTHS',
  // Same reason as the day grid's date columns: a DATE reaches the driver as an
  // epoch day count, so the value list and the predicate are both text here and
  // the grid's Year > Month > Day tree has something it can parse.
  WK_ST_DT:  `TO_CHAR(WK_ST_DT,'YYYY-MM-DD')`,
  WK_END_DT: `TO_CHAR(WK_END_DT,'YYYY-MM-DD')`,
};
const MPWW_SORTABLE = {
  ...MPWW_FILTERABLE,
  // The dates sort as dates, the week sorts as a NUMBER: FY_WEEK is VARCHAR on
  // this table (it is VARCHAR on the day table), so a text sort puts week 10
  // before week 9 — which is the one sort everybody tries first.
  FY_WEEK: 'TRY_TO_NUMBER(FY_WEEK)',
  WK_ST_DT: 'WK_ST_DT', WK_END_DT: 'WK_END_DT', DAYS_IN_WEEK: 'DAYS_IN_WEEK',
  WEEK_CONTRI: 'WEEK_CONTRI',
  WITH_STR_FINAL_V: 'WITH_STR_FINAL_V', WITH_STR_FINAL_Q: 'WITH_STR_FINAL_Q',
  SALE_WITH_STR_Q: 'SALE_WITH_STR_Q', SALE_WITH_STR_V: 'SALE_WITH_STR_V',
  LYSP_SALE_V: 'LYSP_SALE_V', DISP_VALUE: 'DISP_VALUE', PLAN_QTY: 'PLAN_QTY',
  REF_LYSP_SALE_V: 'REF_LYSP_SALE_V', REF_LYSM_SALE_V: 'REF_LYSM_SALE_V',
  DISP_QTY: 'DISP_QTY', REV_DISP_QTY: 'REV_DISP_QTY', PUR_DISP_QTY: 'PUR_DISP_QTY',
  PUR_REV_DISP_QTY: 'PUR_REV_DISP_QTY',
  LYSP_SALE_Q: 'LYSP_SALE_Q', LYSM_SALE_Q: 'LYSM_SALE_Q',
};

function mpwwColFilterSql(rawColFilters, skipCol = null) {
  let out = '';
  try {
    const cf = JSON.parse(rawColFilters || '{}');
    for (const [c, vals] of Object.entries(cf)) {
      const cKey = String(c).toUpperCase();
      if (cKey === skipCol) continue;
      if (MPWW_FILTERABLE[cKey] && Array.isArray(vals) && vals.length > 0) {
        out += ` AND ${MPWW_FILTERABLE[cKey]} IN (${inList(vals, 200)})`;
      }
    }
  } catch { /* malformed col_filters -> no extra filter, as on the day routes */ }
  return out;
}

/* ── Multi-session scope, weeks instead of months ────────────────────────────
   `scopes` is [{s: sessionId, fy, w: [weeks]}] — the week twin of mpdwScopeSql,
   and it exists for the same reason: no single session covers the span a planner
   means. FY is pinned inside each group because the two fiscal years share week
   numbers, exactly as they share month numbers.

   Weeks are compared as TEXT because FY_WEEK is VARCHAR on the table, and each
   value is forced through Number() first so nothing but a week number can reach
   the SQL. */
function mpwwScopeSql(rawScopes) {
  let parsed;
  try { parsed = JSON.parse(rawScopes || '[]'); } catch { return ''; }
  if (!Array.isArray(parsed) || !parsed.length) return '';
  const groups = [];
  for (const g of parsed) {
    const sid = String(g?.s || '').trim();
    const fy  = String(g?.fy || '').trim();
    const ws  = Array.isArray(g?.w)
      ? [...new Set(g.w.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 53))]
      : [];
    if (!sid || !ws.length) continue;
    groups.push(`(SESSION_ID = '${esc(sid)}'`
      + (fy ? ` AND FY = '${esc(fy)}'` : '')
      + ` AND FY_WEEK IN (${ws.map(w => `'${w}'`).join(',')}))`);
  }
  return groups.length ? `(${groups.join(' OR ')})` : '';
}

function buildMpwwWhere(q) {
  const scopeSql  = mpwwScopeSql(q.scopes);
  const sessionId = scopeSql ? 'multi' : String(q.session_id || '').trim();
  const stCds     = parseMulti(q.st_cds).map(mpdwKey).filter(Boolean);
  const majCats   = parseMulti(q.maj_cats).map(mpdwKey).filter(Boolean);
  const f = [];
  if (scopeSql) f.push(scopeSql);
  else if (sessionId) f.push(`SESSION_ID = '${esc(sessionId)}'`);
  if (stCds.length)   f.push(`ST_CD IN (${inList(stCds)})`);
  if (majCats.length) f.push(`MAJ_CAT IN (${inList(majCats)})`);
  const cf = mpwwColFilterSql(q.col_filters).replace(/^ AND /, '');
  if (cf) f.push(cf);
  return { sessionId, where: f.length ? `WHERE ${f.join(' AND ')}` : '' };
}

/** As buildMpwwWhere, minus the column whose own funnel is being opened — so a
 *  filter can always be widened again. */
function buildMpwwWhereForCol(q) {
  const scopeSql  = mpwwScopeSql(q.scopes);
  const sessionId = scopeSql ? 'multi' : String(q.session_id || '').trim();
  const skipCol   = String(q.col || '').toUpperCase();
  const f = [];
  if (scopeSql) f.push(scopeSql);
  else if (sessionId) f.push(`SESSION_ID = '${esc(sessionId)}'`);
  const cf = mpwwColFilterSql(q.col_filters, skipCol).replace(/^ AND /, '');
  if (cf) f.push(cf);
  return { sessionId, where: f.length ? `WHERE ${f.join(' AND ')}` : 'WHERE 1=1' };
}

const mpwwOrderBy = (q) => {
  const sortKey = q.sort_col ? String(q.sort_col).toUpperCase() : null;
  const dir     = q.sort_dir === 'desc' ? 'DESC' : 'ASC';
  return (sortKey && MPWW_SORTABLE[sortKey])
    ? `${MPWW_SORTABLE[sortKey]} ${dir}, ST_CD, MAJ_CAT, FY, TRY_TO_NUMBER(FY_WEEK)`
    : 'ST_CD, MAJ_CAT, FY, TRY_TO_NUMBER(FY_WEEK)';
};

/* ── THE LIVE DAY-WISE PLAN, RESOLVED SERVER-SIDE ────────────────────────────
   The same answer Day Wise Plan Live works out in the browser, computed here
   because the week roll-up needs it too and two copies of a resolution rule is
   how they drift. Per (FY, calendar month): a session whose month plan still
   exists beats a deleted one, a month WITH values beats one without, and then
   the most recently updated wins.

   Hands back the day-wise scope groups — [{s, fy, m:[months]}] — which is
   exactly the shape mpdwScopeSql() already reads.
   ------------------------------------------------------------------------- */
async function resolveLiveDayWiseMonths() {
  const rows = await sf.query(`
    SELECT d.SESSION_ID, d.FY, d.FY_MONTH, d.WITH_VALUES, d.LAST_UPD,
           IFF(l.SESSION_ID IS NULL, 1, 0) AS ORPHAN
    FROM (
      SELECT SESSION_ID, FY, FY_MONTH,
             MAX(SOURCE_SESSION_ID) AS SRC_SID,   -- db-scripts/515
             COUNT(FINAL_DAY_CONTRI) AS WITH_VALUES,
             MAX(UPDATE_DT) AS LAST_UPD
      FROM ${T('MONTH_PLAN_DAY_WISE')}
      GROUP BY SESSION_ID, FY, FY_MONTH
    ) d
    LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = COALESCE(d.SRC_SID, d.SESSION_ID)`);

  const live = rows.filter(r => Number(r.ORPHAN) !== 1);
  // Nothing has a month plan behind it any more — the same fallback the page
  // makes, and for the same reason: showing the orphans beats showing nothing.
  const pool = live.length ? live : rows;

  const best = new Map();
  for (const r of pool) {
    const key = `${r.FY}|${r.FY_MONTH}`;
    const cur = best.get(key);
    const hasVal = Number(r.WITH_VALUES) > 0;
    const curVal = cur && Number(cur.WITH_VALUES) > 0;
    const better = !cur
      || (hasVal && !curVal)
      || (hasVal === curVal && String(r.LAST_UPD) > String(cur.LAST_UPD));
    if (better) best.set(key, r);
  }
  const bySession = new Map();
  for (const r of best.values()) {
    const k = `${r.SESSION_ID}|${r.FY}`;
    if (!bySession.has(k)) bySession.set(k, { s: r.SESSION_ID, fy: r.FY, m: [] });
    bySession.get(k).m.push(Number(r.FY_MONTH));
  }
  return [...bySession.values()];
}

// GET /month-plan-week-wise-live — what a roll-up WOULD read, without reading it.
// The page shows this beside the button so "roll up the live plan" is a promise
// with a number on it rather than a leap.
router.get('/month-plan-week-wise-live', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const groups = await resolveLiveDayWiseMonths();
    res.json({
      groups,
      sessions: groups.length,
      months: groups.reduce((n, g) => n + g.m.length, 0),
    });
  }));

/* ── POST /month-plan-week-wise-generate ─────────────────────────────────────
   THE LIVE PLAN, ROLLED UP — not a session somebody picked off a list.

   That was the first cut and it was wrong in the way that matters: no single
   saved session covers the span a planner means. The live day-wise plan is
   stitched from several — each calendar month taken from the session that
   actually has it — so rolling up ONE session produces a week table that is a
   slice of the plan people read, and silently missing the months that came from
   somewhere else. The button now says "roll up the live plan" because that is
   the only thing worth rolling up.

   IT REPLACES THE TABLE, WHOLE. This table is a derived cache of one thing: the
   live plan at week grain. Merging a new roll-up into an old one would leave
   week rows from sessions that are no longer live in it, and then the page's own
   per-week resolution would have to sort out which of them to believe — a second
   resolution rule, disagreeing with the first. One DELETE, one INSERT, inside
   the transaction, on the load warehouse.

   Each row still carries the SESSION_ID its days came from, so lineage survives
   the rebuild and a week that spans two sessions still lands as one partial row
   per session — see db-scripts/390.
   ------------------------------------------------------------------------- */
router.post('/month-plan-week-wise-generate', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const genBy = String(req.body?.generated_by || req.user?.username || '').slice(0, 100);
    /* WHICH PART OF THE LIVE PLAN. `pick` is [{fy, m:[months]}] and narrows the
       resolved live span; absent, the whole span is rolled up.

       PER FY, never a bare month list: the two fiscal years share month numbers
       (FY 2026-27 runs 9..3, FY 2027-28 runs 4..8), so `months=[4]` would be two
       different Aprils a year apart. */
    const pick = (() => {
      const raw = req.body?.pick;
      const arr = Array.isArray(raw) ? raw : [];
      const out = new Map();
      for (const g of arr) {
        const fy = String(g?.fy || '').trim();
        const ms = Array.isArray(g?.m)
          ? g.m.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 12) : [];
        if (fy && ms.length) out.set(fy, new Set(ms));
      }
      return out;
    })();

    const purLead = mpwwPurLead(req.body?.pur_lead);

    const cal = await resolveCalendarCols();
    if (!(cal && cal.fyCol && cal.calDateCol && cal.fyWkCol)) {
      return res.status(400).json({ error: 'Store Calendar must be synced before rolling up to weeks' });
    }
    const wkSt  = cal.wkStartCol ? `MIN(c.${cal.wkStartCol})` : `MIN(c.${cal.calDateCol})`;
    const wkEnd = cal.wkEndCol   ? `MAX(c.${cal.wkEndCol})`   : `MAX(c.${cal.calDateCol})`;

    const liveGroups = await resolveLiveDayWiseMonths();
    if (!liveGroups.length) {
      return res.status(404).json({
        error: 'There is no day-wise plan to roll up',
        hint: 'Generate the day-wise plan first — this page only adds its days together.',
      });
    }
    const groups = pick.size
      ? liveGroups
          .map(g => ({ ...g, m: g.m.filter(m => pick.get(String(g.fy))?.has(m)) }))
          .filter(g => g.m.length)
      : liveGroups;
    if (!groups.length) {
      return res.status(400).json({
        error: 'Nothing selected to roll up',
        hint: 'The months picked are not part of the live day-wise plan.',
      });
    }
    const scopeSql = mpdwScopeSql(JSON.stringify(groups));
    if (!scopeSql) return res.status(400).json({ error: 'Nothing selected to roll up' });
    // Every session the live plan draws on, whatever the pick — the stale sweep
    // below is about what is no longer live, not about what was just asked for.
    const liveSessions = [...new Set(liveGroups.map(g => g.s))];

    const t0 = Date.now();
    const inserted = await sf.transaction(async (q) => {
      /* TWO DELETES, AND NEITHER IS "the whole table".

         The first drops week rows belonging to sessions that are no longer part
         of the live plan — a session that was superseded, or whose month plan was
         deleted. They are stale by definition, whatever was picked.

         The second drops exactly the weeks this run is about to rewrite, keyed on
         (SESSION_ID, FY, FY_WEEK) taken from the day rows in scope. That is what
         makes a PARTIAL roll-up safe: ask for two months and the weeks of those
         two months are rebuilt while every other week in the table is left alone.
         Deleting the table whole, as this did when the button rolled up
         everything or nothing, would have thrown away the weeks the user did not
         ask to rebuild. */
      await q(`DELETE FROM ${MPWW()} WHERE SESSION_ID NOT IN (${inList(liveSessions, 200)})`);
      await q(`
        DELETE FROM ${MPWW()} w
        USING (
          SELECT DISTINCT d.SESSION_ID, d.FY, d.FY_WEEK
          FROM ${T('MONTH_PLAN_DAY_WISE')} d
          WHERE ${scopeSql} AND d.FY_WEEK IS NOT NULL
        ) k
        WHERE w.SESSION_ID = k.SESSION_ID AND w.FY = k.FY AND w.FY_WEEK = k.FY_WEEK`);
      const ins = await q(`
        INSERT INTO ${MPWW()} (${MPWW_COLS.join(', ')}, QTY_DIV, GENERATED_BY, UPDATE_DT)
        WITH wk AS (
          /* One row per (FY, week): the dates every store shares.

             THE TWO KEY COLUMNS ARE RENAMED — WK_FY / WK_NO, not FY / FY_WEEK.
             The scope predicate below comes from mpdwScopeSql(), which writes
             UNQUALIFIED names because every other caller selects from one table;
             joined to a CTE that also exposed FY, Snowflake answered "ambiguous
             column name 'FY'" and refused to compile. Renaming here fixes it for
             good, where aliasing the predicate by hand would have to be got right
             again every time either side changes. */
          SELECT c.${cal.fyCol} AS WK_FY, c.${cal.fyWkCol} AS WK_NO,
                 ${wkSt} AS WK_ST_DT, ${wkEnd} AS WK_END_DT
          FROM ${DIM_CAL} c
          WHERE c.${cal.fyWkCol} IS NOT NULL
          GROUP BY 1, 2
        ),
        /* Purchase: every calendar week numbered in date order, then week W
           paired with week W + purLead + 1. Numbered over the WHOLE calendar, not
           the weeks in scope, so the target can lie past the end of the plan. */
        seq AS (
          SELECT WK_FY, WK_NO,
                 UPPER(${weekMonthYearSql('WK_ST_DT', 'WK_END_DT')}) AS MY,
                 ROW_NUMBER() OVER (ORDER BY WK_ST_DT) AS N
          FROM wk
        ),
        pw AS (
          SELECT a.WK_FY, a.WK_NO,
                 b.WK_FY || ' W' || b.WK_NO || ' (' || b.MY || ')' AS PUR_FROM,
                 b.MY AS PUR_MONTH
          FROM seq a JOIN seq b ON b.N = a.N + ${purLead} + 1
        )
        SELECT d.SESSION_ID, d.FY, d.FY_WEEK,
               wk.WK_ST_DT, wk.WK_END_DT,
               COUNT(DISTINCT d.CAL_DATE)                       AS DAYS_IN_WEEK,
               /* From the week's own dates, not MAX(d.MONTH_YEAR): day rows saved
                  before the majority-month rule carry the start-date month, and
                  this way a re-roll-up corrects them without re-running Day Wise. */
               COALESCE(${weekMonthYearSql('wk.WK_ST_DT', 'wk.WK_END_DT')},
                        MAX(d.MONTH_YEAR))                      AS MONTH_YEAR,
               /* Which calendar month(s) the week drew on — '9' or '9,10'. A week
                  crosses the calendar month, so this is how a reader sees that a
                  week's value came out of two different month plans. */
               LISTAGG(DISTINCT TO_VARCHAR(d.FY_MONTH), ',')
                 WITHIN GROUP (ORDER BY TO_VARCHAR(d.FY_MONTH)) AS FY_MONTHS,
               d.ST_CD, MAX(d.ST_NM), MAX(d.SEG), MAX(d.DIV_CAT), MAX(d.SUB_DIV),
               d.MAJ_CAT, MAX(d.STORE_STATUS), MAX(d.SSN),
               /* SUM, not AVG: these are the days of ONE store x category x week,
                  so adding them is the whole operation. WEEK_CONTRI is the share
                  of its month those days account for. */
               /* Value / MPWW_VAL_DIV (lakh), qty / MPWW_QTY_DIV - see UNITS above. */
               SUM(d.FINAL_DAY_CONTRI),
               SUM(d.WITH_STR_FINAL_V) / ${MPWW_VAL_DIV}, SUM(d.WITH_STR_FINAL_Q) / ${MPWW_QTY_DIV},
               SUM(d.SALE_WITH_STR_Q), SUM(d.SALE_WITH_STR_V),
               SUM(d.LYSP_SALE_V) / ${MPWW_VAL_DIV},
               SUM(d.DISP_VALUE), SUM(d.PLAN_QTY),
               SUM(d.REF_LYSP_SALE_V) / ${MPWW_VAL_DIV}, SUM(d.REF_LYSM_SALE_V) / ${MPWW_VAL_DIV},
               /* Transfer In Plan (Monthly) -> Display Qty upload, a MONTH value:
                  every week of the month carries the same number. Keyed on the
                  week's majority month (the MONTH_YEAR above); the sources hold
                  it upper-case. Both are unique on (ST_CD, MAJ_CAT, MONTH_YEAR),
                  so MAX only satisfies the GROUP BY - it never picks. */
               MAX(dq.DISP_QTY), MAX(rq.REV_DISP_QTY),
               ${purLead}, MAX(pw.PUR_FROM), MAX(pw.PUR_MONTH), MAX(pq.DISP_QTY), MAX(prq.REV_DISP_QTY),
               /* The week's own LY sale QUANTITIES, from the same day-reference
                  rows the day plan's REF_*_SALE_V were copied from. */
               SUM(fr.FR_LYSP_Q) / ${MPWW_QTY_DIV}, SUM(fr.FR_LYSM_Q) / ${MPWW_QTY_DIV},
               /* QTY_DIV (db-scripts/395): the divisor the qty columns above were
                  stored with, so a reader - the weekly Transfer In engine - can
                  multiply back without guessing from a date. NULL on rows rolled
                  up before it = raw units. Not in MPWW_COLS: it is not for the grid. */
               ${MPWW_QTY_DIV},
               @genby, CURRENT_TIMESTAMP()
        FROM ${T('MONTH_PLAN_DAY_WISE')} d
        LEFT JOIN wk ON wk.WK_FY = d.FY AND wk.WK_NO = d.FY_WEEK
        LEFT JOIN ${sf.SCHEMA.SILVER}.SLV_MTF_DISP_QTY dq
          ON dq.ST_CD = d.ST_CD AND dq.MAJ_CAT = d.MAJ_CAT
         AND dq.MONTH_YEAR = UPPER(${weekMonthYearSql('wk.WK_ST_DT', 'wk.WK_END_DT')})
        LEFT JOIN ${sf.SCHEMA.SILVER}.SLV_MTF_REVISED_DISP_QTY rq
          ON rq.ST_CD = d.ST_CD AND rq.MAJ_CAT = d.MAJ_CAT
         AND rq.MONTH_YEAR = UPPER(${weekMonthYearSql('wk.WK_ST_DT', 'wk.WK_END_DT')})
        LEFT JOIN pw ON pw.WK_FY = d.FY AND pw.WK_NO = d.FY_WEEK
        LEFT JOIN ${sf.SCHEMA.SILVER}.SLV_MTF_DISP_QTY pq
          ON pq.ST_CD = d.ST_CD AND pq.MAJ_CAT = d.MAJ_CAT AND pq.MONTH_YEAR = pw.PUR_MONTH
        LEFT JOIN ${sf.SCHEMA.SILVER}.SLV_MTF_REVISED_DISP_QTY prq
          ON prq.ST_CD = d.ST_CD AND prq.MAJ_CAT = d.MAJ_CAT AND prq.MONTH_YEAR = pw.PUR_MONTH
        /* SLV_FCT_DAY_REF is unique on (ST_CD, MAJ_CAT, CAL_DATE) - 62.7M keys, 0
           duplicates - so it cannot fan the days out. Through a sub-select with
           RENAMED columns because the scope predicate names FY_MONTH unqualified
           and the fact table has an FY_MONTH of its own (the "ambiguous column"
           trap the wk CTE above documents). A day with no reference row adds 0. */
        LEFT JOIN (
          SELECT ST_CD AS FR_ST, MAJ_CAT AS FR_MC, CAL_DATE AS FR_DT,
                 LYSP_SALE_Q AS FR_LYSP_Q, LYSM_SALE_Q AS FR_LYSM_Q
          FROM ${FCT_DAY_REF}
        ) fr ON fr.FR_ST = d.ST_CD AND fr.FR_MC = d.MAJ_CAT AND fr.FR_DT = d.CAL_DATE
        WHERE ${scopeSql} AND d.FY_WEEK IS NOT NULL
        GROUP BY d.SESSION_ID, d.FY, d.FY_WEEK, wk.WK_ST_DT, wk.WK_END_DT, d.ST_CD, d.MAJ_CAT`,
        { genby: genBy });
      return nRows(ins);
    }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

    if (inserted > 0) await assertKey('MONTH_PLAN_WEEK_WISE');
    mpwwSessCache = { at: 0, data: null };   // the week list just changed
    console.log(`[aks week-wise-generate] ${inserted} week rows from ${groups.length} session(s) in ${Date.now() - t0}ms`);
    res.json({
      ok: true, inserted, sessions: groups.length,
      months: groups.reduce((n, g) => n + g.m.length, 0),
      partial: pick.size > 0,
      pur_lead: purLead,
      ms: Date.now() - t0,
    });
  }));

/* ── GET /month-plan-week-wise-sessions ──────────────────────────────────────
   One row per (session, FY, week): how many plan lines it holds, how many carry
   a value, how many DAYS of that week the session actually covers, and the
   week's dates. The page resolves each (FY, week) from this — see the header.

   ORPHAN is the same flag the day-wise session list carries: a session whose
   month plan has been deleted is not the live plan for anything.
   ------------------------------------------------------------------------- */
const MPWW_SESS_TTL_MS = 5 * 60 * 1000;
let mpwwSessCache = { at: 0, data: null };
router.get('/month-plan-week-wise-sessions', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (mpwwSessCache.data && Date.now() - mpwwSessCache.at < MPWW_SESS_TTL_MS) {
      return res.json(mpwwSessCache.data);
    }
    let rows;
    try {
      rows = await sf.query(`
        SELECT w.SESSION_ID, w.FY, w.FY_WEEK, w.ROWS_N, w.WITH_VALUES, w.DAYS,
               w.WK_ST_DT, w.WK_END_DT, w.MONTH_YEAR, w.LAST_UPD,
               l.SAVED_BY, l.SAVED_AT,
               IFF(l.SESSION_ID IS NULL, 1, 0) AS ORPHAN
        FROM (
          SELECT SESSION_ID, FY, FY_WEEK,
                 COUNT(*) AS ROWS_N,
                 COUNT(WEEK_CONTRI) AS WITH_VALUES,
                 MAX(DAYS_IN_WEEK) AS DAYS,
                 MAX(WK_ST_DT) AS WK_ST_DT, MAX(WK_END_DT) AS WK_END_DT,
                 MAX(MONTH_YEAR) AS MONTH_YEAR,
                 MAX(UPDATE_DT) AS LAST_UPD
          FROM ${MPWW()}
          GROUP BY SESSION_ID, FY, FY_WEEK
        ) w
        /* A multi-FY day-wise session (db-scripts/515) has no save-log row of its
           own; its month-plan session is read off the day rows it was rolled up from. */
        LEFT JOIN (
          SELECT SESSION_ID, FY, MAX(SOURCE_SESSION_ID) AS SRC_SID
            FROM ${T('MONTH_PLAN_DAY_WISE')}
           WHERE SOURCE_SESSION_ID IS NOT NULL
             AND SESSION_ID IN (SELECT DISTINCT SESSION_ID FROM ${MPWW()})
           GROUP BY SESSION_ID, FY
        ) src ON src.SESSION_ID = w.SESSION_ID AND src.FY = w.FY
        LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = COALESCE(src.SRC_SID, w.SESSION_ID)
        ORDER BY w.WK_ST_DT`);
    } catch (e) {
      if (/does not exist|not authorized/i.test(e.message || '')) rows = [];
      else throw e;
    }
    const data = rows.map(r => ({
      SESSION_ID:  r.SESSION_ID,
      FY:          r.FY,
      FY_WEEK:     String(r.FY_WEEK),
      ROWS:        Number(r.ROWS_N || 0),
      WITH_VALUES: Number(r.WITH_VALUES || 0),
      DAYS:        Number(r.DAYS || 0),
      WK_ST_DT:    r.WK_ST_DT,
      WK_END_DT:   r.WK_END_DT,
      MONTH_YEAR:  r.MONTH_YEAR || null,
      LAST_UPD:    r.LAST_UPD,
      SAVED_BY:    r.SAVED_BY || null,
      SAVED_AT:    r.SAVED_AT || null,
      ORPHAN:      Number(r.ORPHAN) === 1,
    }));
    mpwwSessCache = { at: Date.now(), data };
    res.json(data);
  }));

/* ── GET /month-plan-week-wise-dims ──────────────────────────────────────────
   The six filter lists for a whole span, in one call — the week twin of
   /month-plan-day-wise-dims, and cheap for the same reason: two small distinct
   lists cascaded in the browser rather than six DISTINCTs re-fired per change.
   STATE comes from the store master, which this table does not carry. */
router.get('/month-plan-week-wise-dims', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const { sessionId, where } = buildMpwwWhere({ scopes: req.query.scopes });
    if (!sessionId) return res.json({ stores: [], products: [] });
    const [stores, products] = await Promise.all([
      /* The WHERE is applied to the week table ALONE, then the store master is
         joined to what survived. Filtering after the join would make ST_CD (and
         anything else both tables carry) ambiguous — the same compile error the
         roll-up hit above, waiting for the first header filter on Store. */
      sf.query(`
        SELECT s.ST_CD, s.ST_NM, MAX(sm.STATE) AS STATE
        FROM (SELECT ST_CD, MAX(ST_NM) AS ST_NM FROM ${MPWW()} ${where} GROUP BY ST_CD) s
        LEFT JOIN ${DIM_STORE} sm ON sm.ST_CD = s.ST_CD
        GROUP BY s.ST_CD, s.ST_NM ORDER BY s.ST_CD`),
      sf.query(`
        SELECT DISTINCT COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT,
               COALESCE(SUB_DIV,'') AS SUB_DIV, MAJ_CAT
        FROM ${MPWW()} ${where} ORDER BY 1, 2, 3, 4`),
    ]);
    res.json({ stores, products });
  }));

// GET /month-plan-week-wise — paginated browse of the rolled-up plan.
router.get('/month-plan-week-wise', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const page   = parseInt(req.query.page, 10) || 1;
    const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
    const offset = (page - 1) * limit;
    const { sessionId, where } = buildMpwwWhere(req.query);
    if (!sessionId) return res.json({ data: [], total: 0, page, limit, total_rows: 0, last_updated: null });

    const orderBy = mpwwOrderBy(req.query);
    const [countRow, data, meta] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${MPWW()} ${where}`),
      sf.query(`SELECT ${MPWW_READ_COLS.join(', ')} FROM ${MPWW()} ${where}
                ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`),
      sf.queryOne(`SELECT MAX(UPDATE_DT) AS LAST_UPDATED, COUNT(*) AS TOTAL_ROWS FROM ${MPWW()} ${where}`),
    ]);
    res.json({
      data, total: Number(countRow.TOTAL), page, limit,
      last_updated: meta.LAST_UPDATED, total_rows: Number(meta.TOTAL_ROWS),
    });
  }));

// GET /month-plan-week-wise-col-values — one column's distinct values, whole scope.
router.get('/month-plan-week-wise-col-values', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const { sessionId, where } = buildMpwwWhereForCol(req.query);
    const colKey = String(req.query.col || '').toUpperCase();
    if (!MPWW_FILTERABLE[colKey]) return res.status(400).json({ error: 'invalid col' });
    if (!sessionId) return res.json([]);
    const colExpr = MPWW_FILTERABLE[colKey];
    const rows = await sf.query(`
      SELECT DISTINCT ${colExpr} AS VAL FROM ${MPWW()} ${where}
        AND ${colExpr} IS NOT NULL AND ${colExpr} <> ''
      ORDER BY ${colExpr}`);
    res.json(rows.map(r => r.VAL));
  }));

/* ── The grouped read, shared by the grid route and both exports ────────────
   Same contract as the day-wise roll-up: pick dimensions in any order, get the
   rows rolled up to them. WEEK_CONTRI is divided by the plan lines in the group
   for the same reason FINAL_DAY_CONTRI is — it is a share of a month, and adding
   shares across store x category x month lines prints thousands of percent. */
const MPWW_DIM_CFG = {
  FY:           { expr: `FY`,                        maxOnly: false },
  FY_WEEK:      { expr: `FY_WEEK`,                   maxOnly: false },
  MONTH_YEAR:   { expr: `COALESCE(MONTH_YEAR,'')`,   maxOnly: false },
  FY_MONTHS:    { expr: `COALESCE(FY_MONTHS,'')`,    maxOnly: false },
  WK_ST_DT:     { expr: `WK_ST_DT`,                  maxOnly: false },
  WK_END_DT:    { expr: `WK_END_DT`,                 maxOnly: true  },
  ST_CD:        { expr: `ST_CD`,                     maxOnly: false },
  ST_NM:        { expr: `ST_NM`,                     maxOnly: true  },
  STORE_STATUS: { expr: `COALESCE(STORE_STATUS,'')`, maxOnly: false },
  SEG:          { expr: `COALESCE(SEG,'')`,          maxOnly: false },
  DIV_CAT:      { expr: `COALESCE(DIV_CAT,'')`,      maxOnly: false },
  SUB_DIV:      { expr: `COALESCE(SUB_DIV,'')`,      maxOnly: false },
  MAJ_CAT:      { expr: `MAJ_CAT`,                   maxOnly: false },
  SSN:          { expr: `COALESCE(SSN,'')`,          maxOnly: false },
};
const MPWW_LINE_KEY = `COALESCE(ST_CD,'') || '|' || COALESCE(MAJ_CAT,'') || '|' `
  + `|| COALESCE(FY,'') || '|' || COALESCE(MONTH_YEAR,'')`;
const MPWW_GROUP_MEASURES = {
  WEEK_CONTRI:      `SUM(COALESCE(WEEK_CONTRI,0)) / NULLIF(COUNT(DISTINCT ${MPWW_LINE_KEY}),0)`,
  WITH_STR_FINAL_V: 'SUM(COALESCE(WITH_STR_FINAL_V,0))',
  WITH_STR_FINAL_Q: 'SUM(COALESCE(WITH_STR_FINAL_Q,0))',
  LYSP_SALE_V:      'SUM(COALESCE(LYSP_SALE_V,0))',
  REF_LYSP_SALE_V:  'SUM(COALESCE(REF_LYSP_SALE_V,0))',
  REF_LYSM_SALE_V:  'SUM(COALESCE(REF_LYSM_SALE_V,0))',
  LYSP_SALE_Q:      'SUM(COALESCE(LYSP_SALE_Q,0))',
  LYSM_SALE_Q:      'SUM(COALESCE(LYSM_SALE_Q,0))',
  /* Month values repeated on every week of the month, so a plain SUM would count
     one line's number once per week. Each row carries value / (its line's rows),
     so a line adds up to its value once however many of its weeks are selected. */
  DISP_QTY:         'SUM(DISP_QTY_1)',
  REV_DISP_QTY:     'SUM(REV_DISP_QTY_1)',
  // Once per store x category x the month it was bought FOR - the same rule.
  PUR_DISP_QTY:     'SUM(PUR_DISP_QTY_1)',
  PUR_REV_DISP_QTY: 'SUM(PUR_REV_DISP_QTY_1)',
};
/* The grouped read's source: the week table plus the once-per-line shares above.
   The window runs over the FILTERED rows, so a week filter that keeps two of a
   month's four weeks still counts that month's value once, not half. */
const mpwwGroupedFrom = where => `(
  SELECT t.*,
         DISP_QTY     / COUNT(*) OVER (PARTITION BY ${MPWW_LINE_KEY}) AS DISP_QTY_1,
         REV_DISP_QTY / COUNT(*) OVER (PARTITION BY ${MPWW_LINE_KEY}) AS REV_DISP_QTY_1,
         PUR_DISP_QTY / COUNT(*) OVER (PARTITION BY ST_CD, MAJ_CAT, PUR_MONTH) AS PUR_DISP_QTY_1,
         PUR_REV_DISP_QTY / COUNT(*) OVER (PARTITION BY ST_CD, MAJ_CAT, PUR_MONTH) AS PUR_REV_DISP_QTY_1
  FROM ${MPWW()} t ${where})`;
const MPWW_GROUP_PCT = new Set(['WEEK_CONTRI']);

function buildMpwwGroupedSql(q) {
  const dims = [...new Set(String(q.group_cols || '').split(',')
    .map(s => s.trim().toUpperCase()).filter(k => MPWW_DIM_CFG[k]))];
  if (!dims.length) {
    return { error: 'group_cols must name at least one of: ' + Object.keys(MPWW_DIM_CFG).join(', '), dims: [] };
  }
  const { sessionId, where } = buildMpwwWhere(q);
  const selectParts = [], groupParts = [];
  for (const k of dims) {
    const { expr, maxOnly } = MPWW_DIM_CFG[k];
    if (maxOnly) selectParts.push(`MAX(${expr}) AS ${k}`);
    else { selectParts.push(`${expr} AS ${k}`); groupParts.push(expr); }
  }
  if (!groupParts.length) {
    return { error: 'Store Name and Week End are labels, not grouping keys — add a real dimension.', dims };
  }
  selectParts.push('COUNT(*) AS WEEK_ROWS');
  selectParts.push(`COUNT(DISTINCT ${MPWW_LINE_KEY}) AS PLAN_LINES`);
  selectParts.push('SUM(COALESCE(DAYS_IN_WEEK,0)) AS DAYS_IN_WEEK');
  for (const [k, e] of Object.entries(MPWW_GROUP_MEASURES)) selectParts.push(`${e} AS ${k}`);
  for (const k of MPWW_GROUP_PCT) selectParts.push(`SUM(COALESCE(${k},0)) AS ${k}_SUM`);

  const groupSql  = groupParts.join(', ');
  const selectSql = selectParts.join(',\n           ');
  // By ordinal, for the reason the day-wise builder spells out: a select alias
  // shadows a base column of the same name in Snowflake's ORDER BY.
  const rawSort = String(q.sort_col || '').toUpperCase();
  const sortKey = /^[A-Z0-9_]{1,64}$/.test(rawSort) ? rawSort : '';
  const sortDir = String(q.sort_dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sortIx  = sortKey
    ? selectParts.findIndex(p => new RegExp(`\\bAS ${sortKey}$`).test(p)) + 1
    : 0;
  const orderBy = sortIx > 0
    ? `${sortIx} ${sortDir}${sortDir === 'DESC' ? ' NULLS LAST' : ''}`
    : groupSql;

  return {
    dims, sessionId, where, groupSql, selectSql,
    sql: `SELECT ${selectSql} FROM ${mpwwGroupedFrom(where)}
           GROUP BY ${groupSql} ORDER BY ${orderBy}`,
    countSql: `SELECT COUNT(*) AS TOTAL FROM (
                 SELECT ${groupSql} FROM ${MPWW()} ${where} GROUP BY ${groupSql})`,
  };
}

// GET /month-plan-week-wise-grouped — the grid above, rolled up to ?group_cols.
router.get('/month-plan-week-wise-grouped', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const page   = parseInt(req.query.page, 10) || 1;
    const limit  = Math.min(parseInt(req.query.limit, 10) || 100, 1000000);
    const offset = (page - 1) * limit;
    const built  = buildMpwwGroupedSql(req.query);
    if (built.error) return res.status(400).json({ error: built.error });
    if (!built.sessionId) return res.json({ data: [], total: 0, page, limit, group_cols: built.dims });
    const [countRow, data] = await Promise.all([
      sf.queryOne(built.countSql),
      sf.query(`${built.sql} LIMIT ${limit} OFFSET ${offset}`),
    ]);
    res.json({ data, total: Number(countRow.TOTAL), page, limit, group_cols: built.dims });
  }));

/* ── The exports ────────────────────────────────────────────────────────────
   Same two routes, same rules, same caps as the day-wise pair: .xlsx refuses
   past Excel's sheet limit and streams below it, .csv has no ceiling and never
   builds a workbook. A grouped screen exports the grouped file. */
const mpwwFmtDate = v => (v instanceof Date) ? fmtDdMmmmYyyy(v) : (v ?? '');
const mpwwFmtPct  = v => (v === null || v === undefined) ? '' : `${(Number(v) * 100).toFixed(2)}%`;
const MPWW_EXPORT_ALL_COLS = [
  { key: 'FY',               label: 'FY' },
  { key: 'FY_WEEK',          label: 'FY Week' },
  { key: 'WK_ST_DT',         label: 'Week Start', fmt: mpwwFmtDate },
  { key: 'WK_END_DT',        label: 'Week End',   fmt: mpwwFmtDate },
  { key: 'DAYS_IN_WEEK',     label: 'Days' },
  { key: 'MONTH_YEAR',       label: 'Month-Year' },
  { key: 'FY_MONTHS',        label: 'Month No(s)' },
  { key: 'ST_CD',            label: 'Store' },
  { key: 'ST_NM',            label: 'Store Name' },
  { key: 'STORE_STATUS',     label: 'Status' },
  { key: 'SEG',              label: 'Seg' },
  { key: 'DIV_CAT',          label: 'Div' },
  { key: 'SUB_DIV',          label: 'Sub Div' },
  { key: 'MAJ_CAT',          label: 'Category' },
  { key: 'SSN',              label: 'Season' },
  { key: 'WEEK_CONTRI',      label: 'Week %', fmt: mpwwFmtPct },
  { key: 'WITH_STR_FINAL_V', label: 'WITH_STR_FINAL_V (Lakh)' },
  { key: 'WITH_STR_FINAL_Q', label: 'WITH_STR_FINAL_Q (K)' },
  { key: 'LYSP_SALE_V',      label: 'LYSP_SALE_V (Lakh)' },
  { key: 'LYSP_SALE_Q',      label: 'LYSP_SALE_Q (K)' },
  { key: 'LYSM_SALE_Q',      label: 'LYSM_SALE_Q (K)' },
  { key: 'REF_LYSP_SALE_V',  label: 'REF_LYSP_SALE_V (Lakh)' },
  { key: 'REF_LYSM_SALE_V',  label: 'REF_LYSM_SALE_V (Lakh)' },
  { key: 'DISP_QTY',         label: 'Display Qty' },
  { key: 'REV_DISP_QTY',     label: 'Rev Display Qty' },
  { key: 'PUR_LEAD',         label: 'Purchase Lead (wks)' },
  { key: 'PUR_FROM',         label: 'Purchase From' },
  { key: 'PUR_DISP_QTY',     label: 'Purchase Display Qty' },
  { key: 'PUR_REV_DISP_QTY', label: 'Purchase Rev Display Qty' },
];
function mpwwExportCols(q) {
  const reqKeys   = parseMulti(q.cols);
  const colsByKey = Object.fromEntries(MPWW_EXPORT_ALL_COLS.map(c => [c.key, c]));
  return reqKeys.length ? reqKeys.map(k => colsByKey[k]).filter(Boolean) : MPWW_EXPORT_ALL_COLS;
}
function mpwwGroupedExportCols(dims) {
  const dimFmt = { WK_ST_DT: mpwwFmtDate, WK_END_DT: mpwwFmtDate };
  const label  = k => (MPWW_EXPORT_ALL_COLS.find(c => c.key === k)?.label || k);
  return [
    ...dims.map(k => ({ key: k, label: label(k), fmt: dimFmt[k] })),
    { key: 'WEEK_ROWS',    label: 'Week Rows' },
    { key: 'PLAN_LINES',   label: 'Plan Lines' },
    { key: 'DAYS_IN_WEEK', label: 'Days' },
    ...Object.keys(MPWW_GROUP_MEASURES).map(k => ({
      key: k, label: label(k), fmt: MPWW_GROUP_PCT.has(k) ? mpwwFmtPct : undefined,
    })),
  ];
}
const mpwwGroupedReq = q => (String(q.group_cols || '').trim() ? buildMpwwGroupedSql(q) : null);

router.get('/month-plan-week-wise-export', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      const ExcelJS = require('exceljs');
      const { sessionId, where } = buildMpwwWhere(req.query);
      const grouped = mpwwGroupedReq(req.query);
      if (grouped?.error) return res.status(400).json({ error: grouped.error });
      const outCols = grouped ? mpwwGroupedExportCols(grouped.dims) : mpwwExportCols(req.query);
      const orderBy = mpwwOrderBy(req.query);

      if (sessionId) {
        const cnt = Number((await (grouped
          ? sf.queryOne(grouped.countSql).then(r => ({ N: r?.TOTAL }))
          : sf.queryOne(`SELECT COUNT(*) AS N FROM ${MPWW()} ${where}`)))?.N || 0);
        if (cnt > MPDW_XLSX_ROW_CAP) {
          return res.status(413).json({
            error: `That scope is ${cnt.toLocaleString('en-IN')} rows — past Excel's `
                 + `${MPDW_XLSX_ROW_CAP.toLocaleString('en-IN')}-row sheet limit.`,
            hint: 'Narrow it with the week pills or the filter boxes, or use Export CSV which has no row limit.',
            rows: cnt, cap: MPDW_XLSX_ROW_CAP,
          });
        }
      }

      const SHEET_MAX = 1_000_000;
      res.setHeader('Content-Type', XLSX_MIME);
      res.setHeader('Content-Disposition', 'attachment; filename="WeekWisePlan.xlsx"');
      /* useStyles: FALSE, and that is the difference between a 15-second export
         and a 79-second one. MEASURED on this export's own shape (1,86,269 rows
         x 31 columns, same writer options, to a file sink so neither Snowflake
         nor the socket is in the way):

           useStyles: true    78.5 s    2,373 rows/s    29.5 MB
           useStyles: false   14.3 s   13,023 rows/s    29.5 MB

         Identical file size, 5.5x the throughput. With styles on, ExcelJS
         resolves and de-duplicates a style object for EVERY CELL written; this
         export uses styling on exactly one row - the bold, filled header - so
         it was paying per cell for a decoration on the first line. The header
         is still frozen (addWorksheet views, which are not a style), so it stays put while
         scrolling, which is the part that was actually load-bearing. The
         warehouse was never the problem: the same scope's query runs in 2.5 s.

         If bold headers are ever wanted back, the price is that measurement,
         not a guess. */
      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
        stream: res, useStyles: false, useSharedStrings: false, zip: { zlib: { level: 1 } },
      });
      let ws = null, sheetNo = 0, inSheet = 0;
      const startSheet = async () => {
        if (ws) await ws.commit();
        sheetNo++;
        // Frozen via the addWorksheet OPTIONS: on the streaming WorksheetWriter
        // `views` is a getter only, and under 'use strict' assigning it throws
        // ("Cannot set property views") - which failed every export.
        ws = wb.addWorksheet(sheetNo === 1 ? 'Week Wise Plan' : `Week Wise Plan (${sheetNo})`,
          { views: [{ state: 'frozen', ySplit: 1 }] });
        ws.columns = outCols.map(c => ({ header: c.label, key: c.key, width: 16 }));
        ws.getRow(1).commit();
        inSheet = 0;
      };
      await startSheet();

      const t0 = Date.now();
      let n = 0;
      if (sessionId) {
        const { gate } = xlsxBackpressure(res);
        try {
          await sf.stream(grouped ? grouped.sql
            : `SELECT ${MPWW_READ_COLS.join(', ')} FROM ${MPWW()} ${where} ORDER BY ${orderBy}`,
            {}, async row => {
              if (inSheet >= SHEET_MAX) await startSheet();
              ws.addRow(outCols.map(c => c.fmt ? c.fmt(row[c.key]) : (row[c.key] ?? ''))).commit();
              inSheet++; n++;
              return gate();
            });
        } catch (err) {
          if (err && err.code === 'EXPORT_ABANDONED') {
            console.log(`[aks week-wise-export] abandoned by the client after ${n} rows`);
            return;
          }
          throw err;
        }
      }
      await ws.commit();
      await wb.commit();
      console.log(`[aks week-wise-export] ${n} rows / ${sheetNo} sheet(s) in ${Date.now() - t0}ms`);
    } catch (err) {
      console.error('[aks week-wise-export] error:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    } finally { releaseExportSlot(); }
  }));

router.get('/month-plan-week-wise-export-csv', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      const { sessionId, where } = buildMpwwWhere(req.query);
      const grouped = mpwwGroupedReq(req.query);
      if (grouped?.error) return res.status(400).json({ error: grouped.error });
      const outCols = grouped ? mpwwGroupedExportCols(grouped.dims) : mpwwExportCols(req.query);
      const orderBy = mpwwOrderBy(req.query);
      const csvEsc = v => {
        const s = v == null ? '' : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="WeekWisePlan.csv"');
      res.write('﻿');
      res.write(outCols.map(c => csvEsc(c.label)).join(',') + '\r\n');

      const t0 = Date.now();
      let n = 0;
      if (sessionId) {
        try {
          await sf.stream(grouped ? grouped.sql
            : `SELECT ${MPWW_READ_COLS.join(', ')} FROM ${MPWW()} ${where} ORDER BY ${orderBy}`,
            {}, row => {
              const line = outCols.map(c => csvEsc(c.fmt ? c.fmt(row[c.key]) : row[c.key])).join(',') + '\r\n';
              n++;
              if (!res.write(line)) return new Promise(resolve => res.once('drain', resolve));
            });
        } catch (err) {
          console.error('[aks week-wise-export-csv] stream error:', err.message);
        }
      }
      console.log(`[aks week-wise-export-csv] ${n} rows in ${Date.now() - t0}ms`);
      if (!res.writableEnded) res.end();
    } finally { releaseExportSlot(); }
  }));

// GET /month-plan-day-wise-agg — aggregated drill rows.
// group_by: seg | div | subdiv | majcat | storelevel | store | storesum
router.get('/month-plan-day-wise-agg', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const { group_by = 'seg', seg, div_cat, sub_div, maj_cat, st_cd, session_id, months } = req.query;
    const sessionId = String(session_id || '').trim();
    if (!sessionId) return res.json([]);

    const monthArr  = parseMulti(months).map(Number).filter(n => n >= 1 && n <= 12);
    const monthFilt = monthArr.length ? `AND FY_MONTH IN (${monthArr.join(',')})` : '';
    const extraF = [
      `AND SESSION_ID = '${esc(sessionId, 200)}'`,
      seg     ? `AND SEG     = '${esc(seg, 200)}'`     : '',
      div_cat ? `AND DIV_CAT = '${esc(div_cat, 200)}'` : '',
      sub_div ? `AND SUB_DIV = '${esc(sub_div, 200)}'` : '',
      maj_cat ? `AND MAJ_CAT = '${esc(maj_cat, 200)}'` : '',
      st_cd   ? `AND ST_CD   = '${esc(st_cd, 200)}'`   : '',
    ].join(' ');

    // Aliases WSTR_V / WSTR_Q / LYSP_SALE_V are what the shared agg-table UI
    // components expect, so growth% = WSTR_V / LYSP_SALE_V works unchanged.
    const METRICS = `
      SUM(COALESCE(WITH_STR_FINAL_V,0)) AS WSTR_V,
      SUM(COALESCE(WITH_STR_FINAL_Q,0)) AS WSTR_Q,
      SUM(COALESCE(LYSP_SALE_V,0)) AS LYSP_SALE_V,
      SUM(COALESCE(DISP_VALUE,0)) AS DAY_DISP_V,
      SUM(COALESCE(PLAN_QTY,0)) AS DAY_PLAN_Q,
      COUNT(DISTINCT ST_CD)     AS STORE_COUNT,
      COUNT(DISTINCT MAJ_CAT)   AS CAT_COUNT,
      COUNT(DISTINCT CAL_DATE)  AS DAY_COUNT`;

    let selectSql, groupSql, orderSql;
    switch (group_by) {
      case 'seg':
        selectSql = `COALESCE(SEG,'') AS SEG, ${METRICS}`;
        groupSql = `GROUP BY COALESCE(SEG,'')`; orderSql = `ORDER BY COALESCE(SEG,'')`; break;
      case 'div':
        selectSql = `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, ${METRICS}`;
        groupSql = `GROUP BY COALESCE(SEG,''), COALESCE(DIV_CAT,'')`; orderSql = `ORDER BY COALESCE(DIV_CAT,'')`; break;
      case 'subdiv':
        selectSql = `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, COALESCE(SUB_DIV,'') AS SUB_DIV, ${METRICS}`;
        groupSql = `GROUP BY COALESCE(SEG,''), COALESCE(DIV_CAT,''), COALESCE(SUB_DIV,'')`; orderSql = `ORDER BY COALESCE(SUB_DIV,'')`; break;
      case 'majcat':
        selectSql = `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, COALESCE(SUB_DIV,'') AS SUB_DIV, MAJ_CAT, ${METRICS}`;
        groupSql = `GROUP BY COALESCE(SEG,''), COALESCE(DIV_CAT,''), COALESCE(SUB_DIV,''), MAJ_CAT`; orderSql = `ORDER BY MAJ_CAT`; break;
      case 'storelevel':
        selectSql = `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, COALESCE(SUB_DIV,'') AS SUB_DIV,
                     MAJ_CAT, ST_CD, MAX(ST_NM) AS ST_NM, MAX(STORE_STATUS) AS STORE_STATUS, ${METRICS}`;
        groupSql = `GROUP BY COALESCE(SEG,''), COALESCE(DIV_CAT,''), COALESCE(SUB_DIV,''), MAJ_CAT, ST_CD`;
        orderSql = `ORDER BY ST_CD`; break;
      case 'store':
      case 'storesum':
        selectSql = `ST_CD, MAX(ST_NM) AS ST_NM, MAX(STORE_STATUS) AS STORE_STATUS, ${METRICS}`;
        groupSql = `GROUP BY ST_CD`; orderSql = `ORDER BY ST_CD`; break;
      default:
        return res.status(400).json({ error: 'invalid group_by' });
    }

    const rows = await sf.query(`
      SELECT ${selectSql}
      FROM ${T('MONTH_PLAN_DAY_WISE')}
      WHERE 1=1 ${monthFilt} ${extraF}
      ${groupSql}
      ${orderSql}`);
    res.json(upperKeys(rows));
  }));

// GET /month-plan-day-wise-custom — dynamic group_by + metric selection
router.get('/month-plan-day-wise-custom', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const built = buildMpdwCustomSql(req.query);
    if (built.error) return res.status(400).json({ error: built.error });
    if (!built.sql)  return res.json([]);
    if (await customTooWide(req, res, built, 'months')) return;

    res.json(await sf.query(built.sql));
  }));

// GET /month-plan-day-wise-custom-export — ExcelJS export of the custom view
router.get('/month-plan-day-wise-custom-export', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      const { sql, dimKeys, metricKeys, error } = buildMpdwCustomSql(req.query);
      if (error) return res.status(400).json({ error });
      const rows = sql ? await sf.query(sql) : [];
      await writeCustomExport(res, {
        rows, dimKeys, metricKeys, labelOf: mpdwLabelOf,
        sheetName: 'Custom View', filename: 'DayWiseCustom.xlsx',
      });
    } finally { releaseExportSlot(); }
  }));

// GET /month-plan-day-wise-pivot — ONE PAGE of an already-pivoted grid.
//
// The browser used to do this fold: it asked -custom for the period as a row
// dimension and turned it into columns in JS. On a day axis that is rows x 30,
// so Store Code x Category came to 9,470,520 rows fetched to draw 315,684 —
// over both caps, and unrenderable anyway at ~57M cells. Now Snowflake folds,
// sorts and pages, and the wire carries 200 rows.
//
// Two round trips: the period list (it decides both the CASE arms and the
// header labels), then the page and the grand totals in parallel — the row
// count rides on the page query as COUNT(*) OVER () rather than a third
// aggregation, because these warehouses are Small with max_cluster_count=1 and
// concurrent queries queue instead of spreading out.
//
// A SORT here ranks ALL the rows, not the page on screen: that is the point of
// moving it. Clicking "15 Sep (Tue) / PLAN_QTY" finds the top stores for that
// single day out of 315,684 combinations.
router.get('/month-plan-day-wise-pivot', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const fy        = String(req.query.fy || '').trim();
    const scopeWhere = mpdwPivotScopeWhere(req.query);
    if (!fy && !scopeWhere) return res.status(400).json({ error: 'fy or scopes required' });
    const sessionId = String(req.query.session_id || '').trim();
    const months    = parseMulti(req.query.months).map(Number).filter(n => n >= 1 && n <= 12);
    const period    = mpdwPivotPeriod(req.query.period);

    const ctx = {
      // Widens to the derived table only when a row dimension is one of the
      // read-time columns (LYSP_DATE / STORE_REV_STATUS / STATE).
      table: mpdwFrom(String(req.query.group_cols || ''), scopeWhere), fy, sessionId, months,
      period, dialect: SF_DIALECT, dimCfg: MPDW_PIVOT_DIM_CFG, metricCfg: MPDW_PIVOT_METRIC_CFG, scopeWhere,
    };

    const periodRows = await sf.query(pivotPeriodsSql(ctx));
    // The database orders the axis lexically; FY_MONTH needs fiscal ranking on
    // top of that (Apr-26 before Jan-27), which is the period's own comparator.
    const periods = periodRows
      .map(r => r.P).filter(p => p != null)
      .map(p => ({ num: p }))
      .sort(period.cmp)
      .map(p => p.num);

    // LONG FORM, then folded here. The wide builder spent one conditional
    // aggregate per cell, so 212 days x 6 metrics was 1,272 arms over 60M rows
    // and Snowflake cancelled it at 300 s; this asks for `metrics` aggregates
    // whatever the width, and the same page comes back in ~3 s. There is no
    // cell cap left to hit on this path — see buildPivotLongSql.
    const built = buildPivotLongSql(req.query, { ...ctx, periods });
    if (built.error) return res.status(400).json({ error: built.error });

    // ?with_totals=1 asks for the grand-total row as well. It is a SECOND full
    // aggregation of the same rows, and it cannot change between pages of one
    // configuration — so the client asks once and keeps it, and a page turn
    // costs one query instead of two.
    const wantTotals = req.query.with_totals === '1';
    const [keyRows, totalsLong] = await Promise.all([
      sf.query(built.keysSql),
      wantTotals ? sf.query(built.totalsSql) : Promise.resolve([]),
    ]);
    const totalRows = Number(keyRows[0]?._TOTAL_ROWS ?? keyRows.length);
    // No keys means no page: skip the cells query rather than send a CTE that
    // can only match nothing.
    const cellRows = keyRows.length ? await sf.query(built.cellsSql) : [];
    const rows = foldPivotRows(keyRows, cellRows, { ...built, periods });
    const totalsRows = wantTotals ? [foldPivotTotals(totalsLong, { ...built, periods })] : [];
    const labelOfPeriod = await mpdwPeriodLabeller(ctx, period);

    res.json({
      rows,
      periods: periods.map(p => ({ num: String(p), label: labelOfPeriod(p) })),
      totals: wantTotals ? (totalsRows[0] || {}) : null,
      total_rows: totalRows,
      limit: built.limit,
      page: Math.floor(built.offset / built.limit) + 1,
    });
  }));

// GET /month-plan-day-wise-pivot-export — the .xlsx of the grid above.
//
// ?period=date puts calendar DAYS across the top, ?period=month the months.
//
// IT STREAMS, AND IT PIVOTS IN SQL. Until 2026-09-12 this route kept the
// pre-server-pivot shape: SELECT the dims AND the period as rows, pull the lot
// into Node, fold in JS. At Store Code x Category x 30 days that is 9,470,520
// rows to produce 315,684, and it did not merely run slowly — it hit
// "FATAL ERROR: Reached heap limit" and took planning-service down with it.
// Now the database folds (one row per dimension combination) and the rows go
// to the wire as they arrive, so peak memory is one row, not the result set.
// `csv` (the -csv route below): the same pivot as CSV instead of .xlsx.
/** Everything the Day Wise pivot export needs before its first byte, shared by
 *  the direct routes and the background export job. Returns { status, body } on
 *  a bad / too-big request, else { stream(out, csv, onRow) }. */
async function mpdwPivotPrepare(query) {
  const sessionId = String(query.session_id || '').trim();
  const monthArr  = parseMulti(query.months).map(Number).filter(n => n >= 1 && n <= 12);
  const period    = mpdwPivotPeriod(query.period);
  const scopeWhere = mpdwPivotScopeWhere(query);
  const ctx = {
    table: mpdwFrom(String(query.group_cols || ''), scopeWhere), fy: String(query.fy || '').trim(),
    sessionId, months: monthArr, period, dialect: SF_DIALECT,
    dimCfg: MPDW_PIVOT_DIM_CFG, metricCfg: MPDW_PIVOT_METRIC_CFG, scopeWhere,
  };
  if (!ctx.fy && !scopeWhere) return { status: 400, body: { error: 'fy or scopes required' } };

  const periodRows = await sf.query(pivotPeriodsSql(ctx));
  const periods = periodRows.map(r => r.P).filter(p => p != null)
    .map(p => ({ num: p })).sort(period.cmp).map(p => p.num);

  // The sheet's ceiling, not the screen's — see PIVOT_EXPORT_CELL_CAP. Cells rounded
  // in the database: the driver is what makes a big pivot slow (buildPivotPageSql).
  const built = buildPivotPageSql(query, { ...ctx, periods, cellCap: PIVOT_EXPORT_CELL_CAP, round: true });
  if (built.error) return { status: built.cells ? 413 : 400, body: { error: built.error, hint: built.hint } };
  const periodLabel = await mpdwPeriodLabeller(ctx, period);
  return {
    stream: (out, csv, onRow, warehouse) => (csv ? streamPivotCsv : streamPivotExport)(out, {
      sql: built.allSql, dimKeys: built.dimKeys, metricKeys: built.metricKeys,
      periods, period, labelOf: mpdwLabelOf, periodLabel, onRow, warehouse,
      sheetName: 'Pivot', filename: csv ? 'DayWisePivot.csv' : 'DayWisePivot.xlsx',
    }),
  };
}

const mpdwPivotExport = csv => asyncHandler(async (req, res) => {
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      const prep = await mpdwPivotPrepare(req.query);
      if (prep.status) return res.status(prep.status).json(prep.body);
      await prep.stream(res, csv);
    } finally { releaseExportSlot(); }
  });
router.get('/month-plan-day-wise-pivot-export', requirePermission('aks_dw_plan:view'), mpdwPivotExport(false));

// GET /month-plan-day-wise-pivot-export-csv — the same pivot as CSV (user, 23-Oct-2026):
// no zip, no styles, one line per row, so a pivot too big for a comfortable .xlsx still
// downloads. Same query, params and permission as the .xlsx route above.
router.get('/month-plan-day-wise-pivot-export-csv', requirePermission('aks_dw_plan:view'), mpdwPivotExport(true));

/* ============================================================================
   GROUP D — Dynamic Sale Plan                                    (2 endpoints)
   ============================================================================
   A dynamic time-hierarchy view over the saved day-wise plan. Day rows are the
   finest grain and every metric is additive, so day -> week -> month -> quarter
   -> year is just a GROUP BY on a derived period key. Quarter and year are
   FISCAL and derived in-query — no new tables, no re-compute.

   ONE DELIBERATE SIMPLIFICATION: the original resolves the metric column names
   at runtime because MONTH_PLAN_DAY_WISE may still carry the legacy DAY_SALE_V /
   DAY_PLAN_Q names if db-scripts/49 was never applied. GLD_MONTH_PLAN_DAY_WISE
   was created once, from the current catalogue, so the legacy names cannot
   exist here and the fallback is dropped rather than carried as dead code.
   ------------------------------------------------------------------------- */
// FY_MONTH is the CALENDAR month (Jun=6). Fiscal quarters, FY starting April.
const DSP_QTR_EXPR = `CASE WHEN FY_MONTH BETWEEN 4 AND 6   THEN 'Q1'
                          WHEN FY_MONTH BETWEEN 7 AND 9   THEN 'Q2'
                          WHEN FY_MONTH BETWEEN 10 AND 12 THEN 'Q3'
                          ELSE 'Q4' END`;
// Fiscal ordinal of a calendar month (Apr->0 ... Mar->11) so Jan-Mar sort AFTER Dec.
const DSP_FISCAL_ORD = `((FY_MONTH + 8) % 12)`;
// 'WK-5' -> 5, for sortable week ordering.
const DSP_WK_NUM = `TRY_TO_NUMBER(REPLACE(REPLACE(UPPER(COALESCE(FY_WEEK,'')),'WK-',''),'WK',''))`;

const DSP_PERIOD = {
  // T-SQL CONVERT(VARCHAR(10), d, 105) is dd-mm-yyyy.
  day:     { sel: `FY AS PERIOD_FY, TO_CHAR(CAL_DATE, 'DD-MM-YYYY') AS PERIOD_LABEL`,
             grp: `FY, CAL_DATE`,  ord: `FY, CAL_DATE` },
  week:    { sel: `FY AS PERIOD_FY, COALESCE(FY_WEEK,'') AS PERIOD_LABEL`,
             grp: `FY, FY_WEEK`,   ord: `FY, ${DSP_WK_NUM}` },
  // Label is derived from the GROUP KEYS (FY + FY_MONTH), never MAX(MONTH_YEAR):
  // a plan month's days straddle two calendar months, so MONTH_YEAR holds two
  // values inside one FY_MONTH group and MAX() picked the alphabetically largest
  // string — which mislabelled Oct's row as "Sep". FY "2026-27": Apr-Dec -> 2026,
  // Jan-Mar -> 2027.
  month:   { sel: `FY AS PERIOD_FY, MONTHNAME(DATEADD(month, FY_MONTH - 1, DATE '2000-01-01')) || '-' || `
                + `TO_CHAR(TRY_TO_NUMBER(LEFT(FY, 4)) + CASE WHEN FY_MONTH BETWEEN 1 AND 3 THEN 1 ELSE 0 END) AS PERIOD_LABEL`,
             grp: `FY, FY_MONTH`,  ord: `FY, ${DSP_FISCAL_ORD}` },
  quarter: { sel: `FY AS PERIOD_FY, (${DSP_QTR_EXPR}) AS PERIOD_LABEL`,
             grp: `FY, (${DSP_QTR_EXPR})`, ord: `FY, (${DSP_QTR_EXPR})` },
  year:    { sel: `FY AS PERIOD_FY, FY AS PERIOD_LABEL`,
             grp: `FY`,            ord: `FY` },
};

const DSP_DIM = {
  none:   { sel: ``, grp: ``, cols: [] },
  seg:    { sel: `COALESCE(SEG,'') AS SEG`, grp: `COALESCE(SEG,'')`, cols: ['SEG'] },
  div:    { sel: `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT`,
            grp: `COALESCE(SEG,''), COALESCE(DIV_CAT,'')`, cols: ['SEG', 'DIV_CAT'] },
  subdiv: { sel: `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, COALESCE(SUB_DIV,'') AS SUB_DIV`,
            grp: `COALESCE(SEG,''), COALESCE(DIV_CAT,''), COALESCE(SUB_DIV,'')`, cols: ['SEG', 'DIV_CAT', 'SUB_DIV'] },
  majcat: { sel: `COALESCE(SEG,'') AS SEG, COALESCE(DIV_CAT,'') AS DIV_CAT, COALESCE(SUB_DIV,'') AS SUB_DIV, MAJ_CAT`,
            grp: `COALESCE(SEG,''), COALESCE(DIV_CAT,''), COALESCE(SUB_DIV,''), MAJ_CAT`, cols: ['SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT'] },
  store:  { sel: `ST_CD, MAX(ST_NM) AS ST_NM, MAX(STORE_STATUS) AS STORE_STATUS`,
            grp: `ST_CD`, cols: ['ST_CD', 'ST_NM', 'STORE_STATUS'] },
};

// Output aliases are stable for the UI; growth% is derived client-side as
// WSTR_V / LYSP_SALE_V.
const DSP_METRICS = `
    SUM(COALESCE(WITH_STR_FINAL_V,0)) AS WSTR_V,
    SUM(COALESCE(WITH_STR_FINAL_Q,0)) AS WSTR_Q,
    SUM(COALESCE(LYSP_SALE_V,0))      AS LYSP_SALE_V,
    SUM(COALESCE(DISP_VALUE,0))       AS DISP_V,
    SUM(COALESCE(PLAN_QTY,0))         AS PLAN_Q,
    COUNT(DISTINCT ST_CD)    AS STORE_COUNT,
    COUNT(DISTINCT MAJ_CAT)  AS CAT_COUNT,
    COUNT(DISTINCT CAL_DATE) AS DAY_COUNT`;

function buildDspWhere(q) {
  const sessionId = String(q.session_id || '').trim();
  const monthArr  = parseMulti(q.months).map(Number).filter(n => n >= 1 && n <= 12);
  const f = [];
  if (sessionId)       f.push(`SESSION_ID = '${esc(sessionId, 200)}'`);
  if (monthArr.length) f.push(`FY_MONTH IN (${monthArr.join(',')})`);
  for (const [k, col] of [['seg', 'SEG'], ['div_cat', 'DIV_CAT'], ['sub_div', 'SUB_DIV'],
                          ['maj_cat', 'MAJ_CAT'], ['st_cd', 'ST_CD']]) {
    const v = String(q[k] || '').trim(); if (v) f.push(`${col} = '${esc(v, 200)}'`);
  }
  const cf = mpdwColFilterSql(q.col_filters).replace(/^ AND /, '');
  if (cf) f.push(cf);
  return { sessionId, where: f.length ? `WHERE ${f.join(' AND ')}` : '' };
}

function buildDspSql(q) {
  const gran = String(q.gran || 'month').toLowerCase();
  const dimK = String(q.group_by || 'none').toLowerCase();
  const P = DSP_PERIOD[gran], D = DSP_DIM[dimK];
  if (!P) return { error: 'invalid gran' };
  if (!D) return { error: 'invalid group_by' };
  const { sessionId, where } = buildDspWhere(q);
  if (!sessionId) return { sql: null, dimCols: D.cols };
  const selParts = [P.sel, D.sel].filter(Boolean).join(', ');
  const grpParts = [P.grp, D.grp].filter(Boolean).join(', ');
  const sql = `
    SELECT ${selParts}, ${DSP_METRICS}
    FROM ${T('MONTH_PLAN_DAY_WISE')}
    ${where}
    GROUP BY ${grpParts}
    ORDER BY ${P.ord}${D.grp ? ', ' + D.grp : ''}`;
  return { sql, dimCols: D.cols };
}

// GET /dynamic-sale-plan-agg — period (+ optional dimension) rolled-up rows
router.get('/dynamic-sale-plan-agg', requirePermission('aks_dsp_plan:view'),
  asyncHandler(async (req, res) => {
    const { sql, error } = buildDspSql(req.query);
    if (error) return res.status(400).json({ error });
    if (!sql)  return res.json([]);
    res.json(upperKeys(await sf.query(sql)));
  }));

// GET /dynamic-sale-plan-export — single-sheet .xlsx of the current granularity
router.get('/dynamic-sale-plan-export', requirePermission('aks_dsp_plan:view'),
  asyncHandler(async (req, res) => {
    const XLSX = require('xlsx');
    const { sql, error, dimCols } = buildDspSql(req.query);
    const gran = String(req.query.gran || 'month').toLowerCase();
    const GRAN_LABEL = { day: 'Day', week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year' };

    const sendXlsx = (recordset) => {
      const cols = [
        { key: 'PERIOD_FY',    label: 'FY' },
        { key: 'PERIOD_LABEL', label: GRAN_LABEL[gran] || 'Period' },
        ...(dimCols || []).map(c => ({ key: c, label: c })),
        { key: 'WSTR_V',      label: 'DAY_SALE_V' },
        { key: 'WSTR_Q',      label: 'DAY_SALE_Q' },
        { key: 'LYSP_SALE_V', label: 'LYSP_V' },
        { key: 'DISP_V',      label: 'DAY_DISP_V' },
        { key: 'PLAN_Q',      label: 'DAY_PLAN_Q' },
      ];
      const rows = recordset.map(r => {
        const o = {}; cols.forEach(c => { o[c.label] = r[c.key] ?? ''; }); return o;
      });
      const headers = cols.map(c => c.label);
      const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
      ws['!cols'] = headers.map(() => ({ wch: 16 }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Dynamic Sale Plan');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="DynamicSalePlan_${GRAN_LABEL[gran] || 'Period'}.xlsx"`);
      res.send(buf);
    };

    if (error) return res.status(400).json({ error });
    if (!sql)  return sendXlsx([]);
    sendXlsx(upperKeys(await sf.query(sql)));
  }));

/* ============================================================================
   GROUPS E and F — plan configuration                           (14 endpoints)
   ============================================================================
   Everything typed into a configuration screen: the per-period base-term
   toggles, the season % ticks and the named reference periods.

   T-SQL's OPENJSON(@json) WITH (col TYPE '$.col') becomes
   TABLE(FLATTEN(input => PARSE_JSON(@json))) with v.value:col::TYPE. Two
   Snowflake-specific details that both matter:

     * MERGE aborts on a duplicated join key in the SOURCE ("nondeterministic
       results") where MSSQL's MERGE only complains about the target. The UI can
       and does post the same (FY, FY_MONTH) twice, so every source is
       de-duplicated with QUALIFY ROW_NUMBER() = 1. Last row wins, matching how
       a row-by-row MSSQL MERGE would end up.

     * BIT becomes BOOLEAN, and `v.value:BASE1::BOOLEAN` DOES NOT WORK. The UI
       posts JSON numbers, and Snowflake refuses to cast a VARIANT number to
       BOOLEAN outright — "Failed to cast variant value 1 to BOOLEAN". Going
       through TO_VARCHAR first is what makes 1 / 0 / true / "1" all land
       correctly, and IS_NULL_VALUE distinguishes a JSON `null` from an absent
       key so the three-state "not configured (grey) / disabled (red) / enabled
       (blue)" behaviour survives. Found by the smoke test, not by UAT.
   ------------------------------------------------------------------------- */

// VARIANT -> BOOLEAN, tolerant of every shape the UI actually sends.
const flatBool = col =>
  `IFF(v.value:${col} IS NULL OR IS_NULL_VALUE(v.value:${col}), NULL, `
  + `TO_BOOLEAN(TO_VARCHAR(v.value:${col})))`;

// GET /month-plan-all-months — all {FY, FY_MONTH, MONTH_NAME, MONTH_DATE} for pickers
// These two feed the Month/Week Plan Explorer period pickers. They are the
// FIRST call each Explorer makes, so a swallowed failure here presented as
// "this FY has no months" — the exact ambiguity selector() removes.
router.get('/month-plan-all-months', ANY_PLAN, asyncHandler((req, res) =>
  selector(res, 'GET /month-plan-all-months', () => sf.query(`
      SELECT FY_YEAR AS FY, FY_MONTH, MIN(MONTH_NAME) AS MONTH_NAME, MIN(MONTH_DATE) AS MONTH_DATE
      FROM ${FCT_MTH_REF}
      WHERE FY_YEAR IS NOT NULL
      GROUP BY FY_YEAR, FY_MONTH
      ORDER BY FY_YEAR DESC, FY_MONTH`))));

// GET /week-plan-all-weeks — FY/week selector, from what has actually been saved
router.get('/week-plan-all-weeks', ANY_PLAN, asyncHandler((req, res) =>
  selector(res, 'GET /week-plan-all-weeks', () => sf.query(`
      SELECT FY, FY_WEEK, MIN(WEEK_LABEL) AS WEEK_LABEL
      FROM ${T('WEEK_PLAN_RESULT')}
      WHERE FY IS NOT NULL
      GROUP BY FY, FY_WEEK
      ORDER BY FY DESC, FY_WEEK`))));

/* ── Per-period base-term toggles ────────────────────────────────────────────
   The monthly and weekly tables are siblings with DIFFERENT flag names:
     MONTH_PLAN_REF_CONFIG  BASE1-4 + MIN_RXL_GR, MIN_LYSP, LW
     WEEK_PLAN_REF_CONFIG   BASE1-4 + RXL_GR,     LYSP,     LW
   That is real in the source and is preserved, so the two configs are generated
   from one factory parameterised by the period column and the flag list.
   ------------------------------------------------------------------------- */
function refConfigRoutes({ getPath, postPath, logical, periodCol, flags, perm }) {
  const cols = ['BASE1', 'BASE2', 'BASE3', 'BASE4', ...flags];

  router.get(getPath, requirePermission(perm), asyncHandler((req, res) =>
    selector(res, `GET ${getPath}`, () => sf.query(
      `SELECT FY, ${periodCol}, ${cols.join(', ')}
       FROM ${T(logical)} ORDER BY FY, ${periodCol}`))));   // [] only if the table is absent

  router.post(postPath, requirePermission(perm), asyncHandler(async (req, res) => {
    const rows = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows array required' });

    const src = `
      SELECT v.value:FY::VARCHAR(20)   AS FY,
             v.value:${periodCol}::NUMBER(10,0) AS ${periodCol},
             ${cols.map(c => `${flatBool(c)} AS ${c}`).join(',\n             ')}
      FROM TABLE(FLATTEN(input => PARSE_JSON(@json))) v
      QUALIFY ROW_NUMBER() OVER (PARTITION BY FY, ${periodCol} ORDER BY 1) = 1`;

    await sf.query(`
      MERGE INTO ${T(logical)} t
      USING (${src}) s
        ON t.FY = s.FY AND t.${periodCol} = s.${periodCol}
      WHEN MATCHED THEN UPDATE SET
        ${cols.map(c => `t.${c} = s.${c}`).join(', ')},
        t.UPDATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN
        INSERT (FY, ${periodCol}, ${cols.join(', ')}, UPDATED_AT)
        VALUES (s.FY, s.${periodCol}, ${cols.map(c => `s.${c}`).join(', ')}, CURRENT_TIMESTAMP())`,
      { json: JSON.stringify(rows) });

    // (FY, period) is the source primary key; without an enforced constraint a
    // double-posted config would silently give one month two flag rows and the
    // compute would read whichever it saw first.
    await assertKey(logical);
    res.json({ ok: true });
  }));
}

refConfigRoutes({
  getPath: '/month-plan-ref-config', postPath: '/month-plan-ref-config',
  logical: 'MONTH_PLAN_REF_CONFIG', periodCol: 'FY_MONTH',
  // B1_GR..B4_GR (db-scripts/545): Bn GR% QTY switches; NULL = on (default).
  flags: ['MIN_RXL_GR', 'MIN_LYSP', 'LW', 'B1_GR', 'B2_GR', 'B3_GR', 'B4_GR'], perm: 'aks_pm_refcfg:view',
});
refConfigRoutes({
  getPath: '/week-plan-ref-config', postPath: '/week-plan-ref-config',
  logical: 'WEEK_PLAN_REF_CONFIG', periodCol: 'FY_WEEK',
  flags: ['RXL_GR', 'LYSP', 'LW'], perm: 'aks_pw_refcfg:view',
});

// GET /reference-season-config — per-month per-base season ticks
router.get('/reference-season-config', requirePermission('aks_pm_seasoncfg:view'),
  asyncHandler((req, res) =>
    selector(res, 'GET /reference-season-config', () => sf.query(`
        SELECT FY, FY_MONTH, REF_TYPE, SSN
        FROM ${T('REFERENCE_SEASON_CONFIG')}
        ORDER BY FY, FY_MONTH, REF_TYPE, SSN`))));

// POST /reference-season-config
// body = { months: [{FY, FY_MONTH}], cells: [{FY, FY_MONTH, REF_TYPE, SSN}] }
// For each listed month: delete its rows, then insert the ticked cells. Only
// TICKED cells are stored, so an absent row means unticked — which is why this
// is delete-then-insert per month and not a MERGE.
router.post('/reference-season-config', requirePermission('aks_pm_seasoncfg:view'),
  asyncHandler(async (req, res) => {
    const months = Array.isArray(req.body?.months) ? req.body.months : [];
    const cells  = Array.isArray(req.body?.cells)  ? req.body.cells  : [];
    if (!months.length) return res.status(400).json({ error: 'months array required' });

    const tbl = T('REFERENCE_SEASON_CONFIG');
    await sf.transaction(async (q) => {
      await q(`
        DELETE FROM ${tbl} t
        USING (
          SELECT DISTINCT v.value:FY::VARCHAR(20) AS FY, v.value:FY_MONTH::NUMBER(10,0) AS FY_MONTH
          FROM TABLE(FLATTEN(input => PARSE_JSON(@months))) v
        ) m
        WHERE t.FY = m.FY AND t.FY_MONTH = m.FY_MONTH`, { months: JSON.stringify(months) });

      if (cells.length) {
        await q(`
          INSERT INTO ${tbl} (FY, FY_MONTH, REF_TYPE, SSN, UPDATED_AT)
          SELECT v.value:FY::VARCHAR(20)        AS FY,
                 v.value:FY_MONTH::NUMBER(10,0) AS FY_MONTH,
                 v.value:REF_TYPE::VARCHAR(20)  AS REF_TYPE,
                 v.value:SSN::VARCHAR(10)       AS SSN,
                 CURRENT_TIMESTAMP()
          FROM TABLE(FLATTEN(input => PARSE_JSON(@cells))) v
          QUALIFY ROW_NUMBER() OVER (PARTITION BY FY, FY_MONTH, REF_TYPE, SSN ORDER BY 1) = 1`,
          { cells: JSON.stringify(cells) });
      }
    });

    await assertKey('REFERENCE_SEASON_CONFIG');
    res.json({ ok: true });
  }));

/* ── Named reference periods ─────────────────────────────────────────────────
   A reference = { name, entries:[{fy, months|weeks:[...]}] }. Monthly and weekly
   are identical apart from the table, so one factory serves both.

   ENTRIES_JSON is VARIANT here (plan sheet 06), written with TRY_PARSE_JSON and
   read back with TO_JSON so the response still carries a JSON *string* the
   frontend's JSON.parse consumes. Key order inside that string is Snowflake's,
   not the browser's — irrelevant to a parse, and recorded here so it is not
   mistaken for data loss during parity testing.
   ------------------------------------------------------------------------- */
// readPerms: extra permissions that may LIST (never write) — see SP_FIXTURE_READ.
function refPeriodRoutes({ listPath, writePath, deletePath, logical, perm, readPerms = [] }) {
  const tbl = () => T(logical);

  router.get(listPath, requireAny([perm, ...readPerms]), asyncHandler((req, res) =>
    selector(res, `GET ${listPath}`, async () => {
      const rows = await sf.query(
        `SELECT ID, NAME, TO_JSON(ENTRIES_JSON) AS ENTRIES_JSON, SOURCE, CREATED_BY, CREATED_AT
         FROM ${tbl()} ORDER BY NAME`);
      return rows.map(row => ({
        id: row.ID, name: row.NAME,
        entries: (() => { try { return JSON.parse(row.ENTRIES_JSON); } catch { return []; } })(),
        source: row.SOURCE || 'LYSP',
        created_by: row.CREATED_BY, created_at: row.CREATED_AT,
      }));
    })));   // [] only if the table is absent

  router.post(writePath, requirePermission(perm), asyncHandler(async (req, res) => {
    const { name, entries, source } = req.body || {};
    if (!name || !String(name).trim())            return res.status(400).json({ error: 'name required' });
    if (!Array.isArray(entries) || !entries.length) return res.status(400).json({ error: 'entries required' });
    // ACT / BGT pick a distinct data source; 3M / 4M are STR-CAP tags that still
    // read LYSP data. Anything else falls back to LYSP.
    const up  = String(source || 'LYSP').toUpperCase();
    const src = ['ACT', 'BGT', '3M', '4M'].includes(up) ? up : 'LYSP';

    // ID is app-assigned (MAX+1), not an identity: DELETE /:id needs a handle.
    const newId = await nextId(tbl(), 'ID');
    await sf.query(`
      MERGE INTO ${tbl()} t
      USING (SELECT @name AS NAME) s ON t.NAME = s.NAME
      WHEN MATCHED THEN UPDATE SET
        t.ENTRIES_JSON = TRY_PARSE_JSON(@entries), t.SOURCE = @source,
        t.CREATED_BY = @by, t.CREATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN
        INSERT (ID, NAME, ENTRIES_JSON, SOURCE, CREATED_BY, CREATED_AT)
        VALUES (@newid, @name, TRY_PARSE_JSON(@entries), @source, @by, CURRENT_TIMESTAMP())`,
      {
        name: String(name).trim().slice(0, 100),
        entries: JSON.stringify(entries),
        source: src,
        by: (req.user && req.user.username) || 'system',
        newid: newId,
      });

    await assertKey(logical);
    res.json({ ok: true });
  }));

  router.delete(deletePath, requirePermission(perm), asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
    await sf.query(`DELETE FROM ${tbl()} WHERE ID = @id`, { id });
    res.json({ ok: true });
  }));
}

refPeriodRoutes({
  listPath: '/month-plan-ref-periods', writePath: '/month-plan-ref-period',
  deletePath: '/month-plan-ref-period/:id', logical: 'MONTH_PLAN_REF_PERIOD',
  perm: 'aks_pm_refcfg:view',
  readPerms: [SP_FIXTURE_READ],
});
refPeriodRoutes({
  listPath: '/week-plan-ref-periods', writePath: '/week-plan-ref-period',
  deletePath: '/week-plan-ref-period/:id', logical: 'WEEK_PLAN_REF_PERIOD',
  perm: 'aks_pw_refcfg:view',
});

/* ============================================================================
   GROUP G — monthly compute proxies to ml-engine                 (7 endpoints)
   ============================================================================
   The monthly plan mathematics live in Python (ml-engine month_plan.py,
   month_plan_rows.py, month_plan_export_rows.py). Porting that is the OTHER half
   of P2 and is not this file's scope, so these stay proxies.

   agg / export / export-rows only COMPUTE and stream a result back — safe to
   forward untouched. save / save-rows / stage / stage-from-db WRITE, and are
   wrapped in mlWriteThrough so a Python engine that still writes SQL Server
   produces a 502 naming the reason instead of a 200 the user would believe.
   ------------------------------------------------------------------------- */
const PM_WRITE = requireAny(['aks_pm_explore:view', 'aks_pm_saved:view']);

// Rows for a session in Gold / a stage in Silver — the "did it actually land?" probe.
const countSession = (logical, sessionId) => async () => Number(await sf.scalar(
  `SELECT COUNT(*) FROM ${T(logical)} WHERE SESSION_ID = @sid`, { sid: String(sessionId || '') }));
const countStage = (logical, stageId) => async () => Number(await sf.scalar(
  `SELECT COUNT(*) FROM ${T(logical)} WHERE STAGE_ID = @stg`, { stg: String(stageId || '') }));

/* ── Base growth columns (db-scripts/441 + 442, SALE REVIEW TEMPLATE) ─────────
   Per base n, stored as RATIOS (1 + growth) like Bn_INTERNAL_GR; the screens and
   the Excel export show them as growth %. Template column for B1 in brackets.
   Every growth is capped by the Sale Growth % Cap grid (Algo Config, the saved
   SALE_PLAN_ALGO_PARAMS): cap = grid % for the row's month x season x segment,
   read as growth: 400 -> +400%, -100 -> -100%. GM: GM cell, else GM Default,
   else the APP cell, else the APP Default (ml-engine plan_formulas.seg_cap_pct).

     Bn_MAJCAT_OWN_GR        [Z]   MIN(cap, LYSP_SALE_V / Bn_LYSP_VAL - 1 when both > 0, else -100%)
     Bn_MAJCAT_PEER_GR       [AA]  MIN(cap, AVG(peer LYSP_SALE_V > 0) / AVG(peer Bn_LYSP_VAL > 0) - 1, else 0)
     Bn_ST_MAJCAT_GR_PCT     [AB]  OLD store -> Z, else AA
     Bn_SUBDIV_ACT_VAL       [AC]  SUM(Bn_LYSP_VAL) / 10^5 over the store's categories, same SUB_DIV, SSN, month
                                   (template col S; the name says ACT, the template sums B1 LYSP)
     Bn_SUBDIV_LYSP_VAL      [AD]  SUM(LYSP_SALE_V) / 10^5 over the same rows (template col AL)
     Bn_SUBDIV_OWN_GR        [AE]  MIN(cap, AD / AC - 1, else 0)
     Bn_SUBDIV_PEER_GR       [AF]  MIN(cap, AVG(peer rows' AD > 0) / AVG(peer rows' AC > 0) - 1, else 0)
     Bn_ST_SUBDIV_SSN_GR_PCT [AG]  OLD store -> AE, else AF

   peers = rows of OLD-status stores whose REF_GRP_OLD = this row's REF_GRP_NEW,
   same month (+ category for AA, + sub-division x season for AF), as the
   template's AVERAGEIFS. AB and AG feed the AH Internal GR blend — the SAME
   formulas as ml-engine plan_formulas (z_gr / aa_gr / ae_gr / af_gr), which the
   plan itself used. A base that is off for the month (Bn_SALE_Q NULL) -> NULL.
   Run once per session after every save / commit so it sees the whole session
   (rows arrive in chunks). One statement; failures are reported, not fatal. */
const GROWTH_BASES = [1, 2, 3, 4];
const VALID_REF = col => `COALESCE(TO_VARCHAR(${col}), '') NOT IN ('', '0')`;

/* The saved Sale Growth % Cap grid as a VALUES table (YR, ORD, SSN, SEG, PCT),
   plus the two defaults. YR = FY start year, ORD = FY ordinal (Apr = 1). */
async function loadSaleCapGrid() {
  const row = await sf.queryOne(
    `SELECT PARAMS_JSON FROM ${T('SALE_PLAN_ALGO_PARAMS')} ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
  let m = {};
  try { m = (JSON.parse(row?.PARAMS_JSON || '{}') || {}).monthly || {}; } catch { m = {}; }
  const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
  const cells = [];
  for (const [seg, grid] of [['APP', m.sale_q_cap_by_year_month_season], ['GM', m.sale_q_cap_gm_by_year_month_season]]) {
    for (const [yr, months] of Object.entries(grid || {})) {
      for (const [ord, ssns] of Object.entries(months || {})) {
        for (const [ssn, pct] of Object.entries(ssns || {})) {
          if (num(yr) === null || num(ord) === null || num(pct) === null) continue;
          cells.push(`(${num(yr)}, ${num(ord)}, '${String(ssn).replace(/'/g, "''")}', '${seg}', ${num(pct)})`);
        }
      }
    }
  }
  return { cells, appDef: num(m.sale_q_cap_default_pct) ?? 200, gmDef: num(m.sale_q_cap_gm_default_pct) };
}

async function fillMonthPlanGrowth(sessionId) {
  const sid = String(sessionId || '').slice(0, 50);
  if (!sid) return null;
  const MPR = T('MONTH_PLAN_RESULT');
  const cap = await loadSaleCapGrid();
  const capTbl = cap.cells.length
    ? `(SELECT column1 AS YR, column2 AS ORD, column3 AS SSN, column4 AS SEG, column5 AS PCT FROM VALUES ${cap.cells.join(', ')})`
    : `(SELECT NULL::INT AS YR, NULL::INT AS ORD, NULL::VARCHAR AS SSN, NULL::VARCHAR AS SEG, NULL::FLOAT AS PCT WHERE FALSE)`;
  const capPct = `CASE WHEN UPPER(r.SEG) = 'GM'
          THEN COALESCE(cg.PCT, ${cap.gmDef ?? 'NULL'}, ca.PCT, ${cap.appDef})
          ELSE COALESCE(ca.PCT, ${cap.appDef}) END`;
  const capJoin = seg => `LEFT JOIN ${capTbl} c${seg === 'APP' ? 'a' : 'g'}
        ON c${seg === 'APP' ? 'a' : 'g'}.SEG = '${seg}'
       AND c${seg === 'APP' ? 'a' : 'g'}.YR = TRY_TO_NUMBER(SPLIT_PART(r.FY, '-', 1))
       AND c${seg === 'APP' ? 'a' : 'g'}.ORD = IFF(r.FY_MONTH >= 4, r.FY_MONTH - 3, r.FY_MONTH + 9)
       AND c${seg === 'APP' ? 'a' : 'g'}.SSN = r.SSN`;

  const isOld = `UPPER(x.STORE_STATUS) = 'OLD'`;
  const off = n => `x.B${n}_SALE_Q IS NULL`;
  const z  = n => `LEAST(x.CAPG, IFF(x.LYSP_SALE_V > 0 AND x.B${n}_LYSP_VAL > 0, x.LYSP_SALE_V / x.B${n}_LYSP_VAL - 1, -1))`;
  const aa = n => `LEAST(x.CAPG, IFF(pc.PL IS NOT NULL AND pc.PB${n} IS NOT NULL, pc.PL / pc.PB${n} - 1, 0))`;
  const ae = n => `LEAST(x.CAPG, IFF(COALESCE(g.GA${n}, 0) <> 0, COALESCE(g.GB${n}, 0) / g.GA${n} - 1, 0))`;
  const af = n => `LEAST(x.CAPG, IFF(pg.SA${n} IS NOT NULL AND pg.SB${n} IS NOT NULL, pg.SB${n} / pg.SA${n} - 1, 0))`;
  const ratio = (n, g) => `IFF(${off(n)}, NULL, 1 + ${g})`;
  const cols = GROWTH_BASES.flatMap(n => [
    `${ratio(n, z(n))} AS Z${n}`,
    `${ratio(n, aa(n))} AS AA${n}`,
    `${ratio(n, `IFF(${isOld}, ${z(n)}, ${aa(n)})`)} AS AB${n}`,
    `IFF(${off(n)}, NULL, COALESCE(g.GA${n}, 0)) AS AC${n}`,
    `IFF(${off(n)}, NULL, COALESCE(g.GB${n}, 0)) AS AD${n}`,
    `${ratio(n, ae(n))} AS AE${n}`,
    `${ratio(n, af(n))} AS AF${n}`,
    `${ratio(n, `IFF(${isOld}, ${ae(n)}, ${af(n)})`)} AS AG${n}`,
  ]);
  const sets = GROWTH_BASES.flatMap(n => [
    `B${n}_MAJCAT_OWN_GR = v.Z${n}`, `B${n}_MAJCAT_PEER_GR = v.AA${n}`,
    `B${n}_ST_MAJCAT_GR_PCT = v.AB${n}`,
    `B${n}_SUBDIV_ACT_VAL = v.AC${n}`, `B${n}_SUBDIV_LYSP_VAL = v.AD${n}`,
    `B${n}_SUBDIV_OWN_GR = v.AE${n}`, `B${n}_SUBDIV_PEER_GR = v.AF${n}`,
    `B${n}_ST_SUBDIV_SSN_GR_PCT = v.AG${n}`]);
  // store x sub-division x season sums in lakh — GA = AC (Bn LYSP), GB = AD (plan-month
  // LYSP, same for every base) — used for the row itself and for its peers
  const sdSums = `(
        SELECT FY, FY_MONTH, ST_CD, SUB_DIV, SSN,
               ${GROWTH_BASES.map(n => `SUM(B${n}_LYSP_VAL) / 100000 AS GA${n}, SUM(LYSP_SALE_V) / 100000 AS GB${n}`).join(', ')}
        FROM ${MPR} WHERE SESSION_ID = @sid
        GROUP BY FY, FY_MONTH, ST_CD, SUB_DIV, SSN)`;
  const peerWhere = `p.SESSION_ID = @sid AND UPPER(p.STORE_STATUS) = 'OLD' AND ${VALID_REF('p.REF_GRP_OLD')}`;
  const pos = c => `IFF(${c} > 0, ${c}, NULL)`;
  const r = await sf.query(`
    UPDATE ${MPR} t SET ${sets.join(', ')}
    FROM (
      SELECT x.FY, x.FY_MONTH, x.ST_CD, x.MAJ_CAT,
             ${cols.join(',\n             ')}
      FROM (
        SELECT r.*, (${capPct}) / 100 AS CAPG
        FROM ${MPR} r
        ${capJoin('APP')}
        ${capJoin('GM')}
        WHERE r.SESSION_ID = @sid
      ) x
      LEFT JOIN ${sdSums} g
        ON g.FY = x.FY AND g.FY_MONTH = x.FY_MONTH AND g.ST_CD = x.ST_CD
       AND EQUAL_NULL(g.SUB_DIV, x.SUB_DIV) AND EQUAL_NULL(g.SSN, x.SSN)
      -- AA: ref-group peers per category, averages of positive values
      LEFT JOIN (
        SELECT p.FY, p.FY_MONTH, p.REF_GRP_OLD, p.MAJ_CAT, AVG(${pos('p.LYSP_SALE_V')}) AS PL,
               ${GROWTH_BASES.map(n => `AVG(${pos(`p.B${n}_LYSP_VAL`)}) AS PB${n}`).join(', ')}
        FROM ${MPR} p WHERE ${peerWhere}
        GROUP BY p.FY, p.FY_MONTH, p.REF_GRP_OLD, p.MAJ_CAT
      ) pc ON pc.FY = x.FY AND pc.FY_MONTH = x.FY_MONTH
          AND pc.REF_GRP_OLD = x.REF_GRP_NEW AND pc.MAJ_CAT = x.MAJ_CAT
      -- AF: ref-group peers per sub-division x season, averages of the peer rows' AC / AD
      LEFT JOIN (
        SELECT p.FY, p.FY_MONTH, p.REF_GRP_OLD, p.SUB_DIV, p.SSN,
               ${GROWTH_BASES.map(n => `AVG(${pos(`q.GA${n}`)}) AS SA${n}, AVG(${pos(`q.GB${n}`)}) AS SB${n}`).join(', ')}
        FROM ${MPR} p
        JOIN ${sdSums} q
          ON q.FY = p.FY AND q.FY_MONTH = p.FY_MONTH AND q.ST_CD = p.ST_CD
         AND EQUAL_NULL(q.SUB_DIV, p.SUB_DIV) AND EQUAL_NULL(q.SSN, p.SSN)
        WHERE ${peerWhere}
        GROUP BY p.FY, p.FY_MONTH, p.REF_GRP_OLD, p.SUB_DIV, p.SSN
      ) pg ON pg.FY = x.FY AND pg.FY_MONTH = x.FY_MONTH
          AND pg.REF_GRP_OLD = x.REF_GRP_NEW
          AND EQUAL_NULL(pg.SUB_DIV, x.SUB_DIV) AND EQUAL_NULL(pg.SSN, x.SSN)
    ) v
    WHERE t.SESSION_ID = @sid AND t.FY = v.FY AND t.FY_MONTH = v.FY_MONTH
      AND t.ST_CD = v.ST_CD AND t.MAJ_CAT = v.MAJ_CAT`,
    { sid }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  return Number(r?.[0]?.['number of rows updated'] ?? 0);
}

// Never fails the save that preceded it: the plan rows are correct without these
// two derived columns, so a failure is logged and reported alongside the result.
/* LYSM beside the (final) LYSP on the saved plan — db-scripts/445. The plan's
   LYSP_* already ARE SLV_FCT_MTH_REF.FINAL_LYSP_* (aks_month_plan_algo
   PLAN_LYSP_COLS); this copies the LYSM_* of the same store x category x month
   so both can be reviewed. Session-scoped, one statement, after every save /
   commit, alongside the growth columns. */
async function fillMonthPlanLysm(sessionId) {
  const sid = String(sessionId || '').slice(0, 50);
  if (!sid) return null;
  const r = await sf.query(`
    UPDATE ${T('MONTH_PLAN_RESULT')} t
       SET LYSM_SALE_Q = COALESCE(s.LYSM_SALE_Q, 0),
           LYSM_SALE_V = COALESCE(s.LYSM_SALE_V, 0),
           LYSM_GM_VAL = COALESCE(s.LYSM_GM_VAL, 0)
      FROM (SELECT FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT,
                   SUM(LYSM_SALE_Q) AS LYSM_SALE_Q, SUM(LYSM_SALE_V) AS LYSM_SALE_V,
                   SUM(LYSM_GM_VAL) AS LYSM_GM_VAL
              FROM ${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF
             GROUP BY FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT) s
     WHERE t.SESSION_ID = @sid
       AND s.FY_YEAR = t.FY AND s.FY_MONTH = t.FY_MONTH
       AND s.ST_CD = t.ST_CD AND s.MAJ_CAT = t.MAJ_CAT`,
    { sid }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  /* REV LYSM QTY-1 / QTY-2 (db-scripts/446): plan_formulas.rev_lysp_qty_for_row
     and rev_lysp_qty2_for_row, verbatim, on the LYSM columns just filled. The
     QTY-2 category ASP is summed over THIS session's rows of the same
     FY x month x category — the run's rows, which is the scope the plan's own
     REV LYSP QTY-2 used. Display only. */
  /* SALE REVIEW TEMPLATE AP / AQ, cell for cell (= plan_formulas.rev_qty1_excel
     / rev_qty2_excel, which the Excel export uses):
       QTY-1 = MAX(IF(IFERROR(GM/V,0) >= 30%, Q, Q*MAX(30%, IFERROR(V/((V-GM)/0.7),0))), 0)
       QTY-2 = IF(AND(QTY-1 > 0, V > 0),
                  IFERROR(V / ((IFERROR(SUM V / SUM QTY-1, 0) + ASP) / 2), 0), QTY-1)
     A blank cell is 0, as in the sheet. */
  const V = 'COALESCE(LYSM_SALE_V, 0)', G = 'COALESCE(LYSM_GM_VAL, 0)', Q = 'COALESCE(LYSM_SALE_Q, 0)';
  const q1 = `GREATEST(
      IFF(COALESCE(${G} / NULLIF(${V}, 0), 0) >= 0.30,
          ${Q},
          ${Q} * GREATEST(0.30, COALESCE(${V} / NULLIF((${V} - ${G}) / 0.70, 0), 0))), 0)`;
  await sf.query(`
    UPDATE ${T('MONTH_PLAN_RESULT')} t
       SET REV_LYSM_QTY1 = v.Q1,
           REV_LYSM_QTY2 = IFF(v.Q1 > 0 AND v.V > 0,
                               COALESCE(v.V / NULLIF((v.LY_ASP + COALESCE(v.ASP, 0)) / 2, 0), 0),
                               v.Q1)
      FROM (SELECT FY, FY_MONTH, ST_CD, MAJ_CAT, ASP, V, Q1,
                   COALESCE(SUM(V) OVER (PARTITION BY FY, FY_MONTH, MAJ_CAT)
                            / NULLIF(SUM(Q1) OVER (PARTITION BY FY, FY_MONTH, MAJ_CAT), 0), 0) AS LY_ASP
              FROM (SELECT FY, FY_MONTH, ST_CD, MAJ_CAT, ASP, ${V} AS V, ${q1} AS Q1
                      FROM ${T('MONTH_PLAN_RESULT')} WHERE SESSION_ID = @sid)) v
     WHERE t.SESSION_ID = @sid
       AND t.FY = v.FY AND t.FY_MONTH = v.FY_MONTH AND t.ST_CD = v.ST_CD AND t.MAJ_CAT = v.MAJ_CAT`,
    { sid }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  return Number(r?.[0]?.['number of rows updated'] ?? 0);
}

async function fillGrowthSafe(sessionId) {
  // LYSM first and on its own: a growth failure must not leave LYSM blank.
  let lysm;
  try { lysm = { lysm_rows: await fillMonthPlanLysm(sessionId) }; }
  catch (e) {
    console.warn(`[aks month-plan lysm] fill failed sid=${sessionId}: ${e.message}`);
    lysm = { lysm_error: e.message };
  }
  try { return { ...lysm, growth_rows: await fillMonthPlanGrowth(sessionId) }; }
  catch (e) {
    console.warn(`[aks month-plan growth] fill failed sid=${sessionId}: ${e.message}`);
    return { ...lysm, growth_error: e.message };
  }
}

// POST /month-plan-agg — NDJSON stream straight through
router.post('/month-plan-agg', requirePermission('aks_pm_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/month-plan-agg', req.body,
    { contentType: 'application/x-ndjson; charset=utf-8' })));

// POST /month-plan-export — xlsx binary + headers straight through
router.post('/month-plan-export', requirePermission('aks_pm_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/month-plan-export', req.body, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    disposition: 'attachment; filename="MONTH_PLAN.xlsx"',
  })));

// POST /month-plan-export-rows — xlsx from pre-fetched rows
router.post('/month-plan-export-rows', requirePermission('aks_pm_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/month-plan-export-rows', req.body, {
    contentType: 'application/octet-stream', disposition: 'attachment',
  })));

// POST /month-plan-save — full compute + save
router.post('/month-plan-save', PM_WRITE, asyncHandler(async (req, res) => {
  const savedBy = (req.user && req.user.username) || 'system';
  const body = { ...req.body, saved_by: savedBy };
  await mlWriteThrough(res, '/compute/month-plan-save', body,
    countSession('MONTH_PLAN_RESULT', body.session_id),
    { afterLanded: () => fillGrowthSafe(body.session_id) });
}));

// POST /month-plan-save-rows — fast path: rows already computed by "View Data"
router.post('/month-plan-save-rows', PM_WRITE, asyncHandler(async (req, res) => {
  const savedBy = (req.user && req.user.username) || 'system';
  const body = { ...req.body, saved_by: savedBy };
  await mlWriteThrough(res, '/compute/month-plan-save-rows', body,
    countSession('MONTH_PLAN_RESULT', body.session_id),
    { afterLanded: () => fillGrowthSafe(body.session_id) });
}));

// POST /month-plan-stage — pre-compute into the staging table under a STAGE_ID
router.post('/month-plan-stage', PM_WRITE, asyncHandler(async (req, res) => {
  const savedBy = (req.user && req.user.username) || 'system';
  const body = { ...req.body, saved_by: savedBy };
  await mlWriteThrough(res, '/compute/month-plan-stage', body,
    countStage('MONTH_PLAN_RESULT_STAGE', body.stage_id));
}));

// POST /month-plan-stage-from-db — DB-to-DB staging, no rows over HTTP
router.post('/month-plan-stage-from-db', PM_WRITE, asyncHandler(async (req, res) => {
  const { stage_id, session_id, fy, months } = req.body || {};
  if (!stage_id || !fy || !months?.length) {
    return res.status(400).json({ error: 'stage_id, fy, months required' });
  }
  await mlWriteThrough(res, '/compute/month-plan-stage-from-db',
    { stage_id, session_id: session_id || '', fy, months },
    countStage('MONTH_PLAN_RESULT_STAGE', stage_id),
    { timeoutMs: 120_000 });
}));

/* ============================================================================
   GROUP H — monthly commit and the background job feed           (8 endpoints)
   ============================================================================ */

// The 78 measure columns the commit copies stage -> result, in the source's own
// order. Written once and reused by the INSERT and the SELECT so the two lists
// cannot drift — column-order drift is the failure mode that produces plausible
// wrong numbers rather than an error (plan sheet 12 §1).
const MPR_COMMIT_COLS = [
  'FY', 'FY_MONTH', 'ST_CD', 'ST_NM', 'ST_OP_DATE', 'MAJ_CAT',
  'SEG', 'DIV_CAT', 'SUB_DIV', 'SSN', 'ASP', 'MONTH_NAME', 'MONTH_YEAR',
  'STORE_STATUS', 'STATE', 'REF_GRP_NEW', 'REF_GRP_OLD',
  'B1_LYSP_QTY', 'B1_LYSP_VAL', 'B1_ACT_QTY', 'B1_ACT_VAL', 'B1_ACT_GM', 'REV_B1_ACT_QTY', 'B1_GR_PCT', 'B1_VAL_GR_PCT',
  'B2_LYSP_QTY', 'B2_LYSP_VAL', 'B2_ACT_QTY', 'B2_ACT_VAL', 'B2_ACT_GM', 'REV_B2_ACT_QTY', 'B2_GR_PCT', 'B2_VAL_GR_PCT',
  'B3_LYSP_QTY', 'B3_LYSP_VAL', 'B3_ACT_QTY', 'B3_ACT_VAL', 'B3_ACT_GM', 'REV_B3_ACT_QTY', 'B3_GR_PCT', 'B3_VAL_GR_PCT',
  'B4_LYSP_QTY', 'B4_LYSP_VAL', 'B4_ACT_QTY', 'B4_ACT_VAL', 'B4_ACT_GM', 'REV_B4_ACT_QTY', 'B4_GR_PCT', 'B4_VAL_GR_PCT',
  'REV_LYSP_QTY2', 'REV_LYSP_QTY1', 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL',
  'STAT', 'BGT_RXL', 'LYSP_RXL', 'MIN_RXL_GR_QTY', 'MIN_LYSP_QTY', 'MIN_LYSP_VAL',
  'B1_SALE_Q', 'B2_SALE_Q', 'B3_SALE_Q', 'B4_SALE_Q',
  'PLAN_QTY', 'PLAN_VAL', 'AVG_MIX_VAL', 'AVG_MIX_CNT_PCT', 'DISP_VALUE',
  'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL', 'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
  'INTIAL_SALE_Q', 'INTIAL_SALE_V',
  'RETAIL_FINAL_V', 'RETAIL_FINAL_Q', 'WO_STR_FINAL_V', 'WO_STR_FINAL_Q',
  'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V',
  // SALE REVIEW TEMPLATE "ADD" columns (db-scripts/447), computed by ml-engine
  // aks_month_plan_finals and written to the stage with the row.
  'REV_SSN', 'MIN_LYSP_VAL_QTY', 'BGT_W_CONT_PCT', 'INT_LYSM_W_CONT_PCT',
  'LYSM_W_CONT_PCT', 'W_SALES', 'SALE_VAL_WITH_WINTER',
  // V-0073 SALE SUMMARY W & PW "ADD" columns, January only (db-scripts/498).
  'WO_STR_ACP', 'WO_STR_REV_ASP', 'WO_STR_GM_PCT', 'WO_STR_REV_QTY',
  'WITH_STR_ACP', 'WITH_STR_REV_ASP', 'WITH_STR_GM_PCT', 'WITH_STR_REV_QTY',
  // STR SALE V tab: DISP-QTY / the MAJ_CAT x month divisor x days (db-scripts/520).
  'STR_SALE_DIV', 'STR_SALE_Q', 'STR_SALE_V',
  // Bn GR% QTY (template BB, db-scripts/544). Written to the stage by ml-engine;
  // without them here every committed plan had them NULL (found 06-Nov-2026).
  'B1_GR_PCT_QTY', 'B2_GR_PCT_QTY', 'B3_GR_PCT_QTY', 'B4_GR_PCT_QTY',
  // Bn GR% VAL = Bn GR% QTY x ASP (db-scripts/546), written to the stage by ml-engine.
  'B1_GR_PCT_VAL', 'B2_GR_PCT_VAL', 'B3_GR_PCT_VAL', 'B4_GR_PCT_VAL',
];

/**
 * Upsert the save log. The MSSQL original is IF EXISTS / UPDATE / ELSE INSERT;
 * Snowflake gets a MERGE, which is the same thing without the race between the
 * EXISTS and the INSERT.
 */
async function upsertSaveLog(q, {
  logical, sessionId, fy, periods, rowCount, durationMs, savedBy,
  periodCol, baseCols, baseVals, algoParamsJson, genStart, includeGenStart,
}) {
  const tbl = T(logical);
  const newId = await nextId(tbl, 'ID');
  await q(`
    MERGE INTO ${tbl} t
    USING (SELECT @session_id AS SESSION_ID) s ON t.SESSION_ID = s.SESSION_ID
    WHEN MATCHED THEN UPDATE SET
      t.ROW_COUNT = @row_count, t.DURATION_MS = @duration_ms,
      t.ALGO_PARAMS_JSON = TRY_PARSE_JSON(@algo_params_json)
      ${includeGenStart ? `, t.GEN_START = COALESCE(t.GEN_START, @gen_start, SYSDATE())` : ''}
    WHEN NOT MATCHED THEN
      INSERT (ID, SESSION_ID, FY, ${periodCol}, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT,
              ${baseCols.join(', ')}, ALGO_PARAMS_JSON${includeGenStart ? ', GEN_START' : ''})
      VALUES (@newid, @session_id, @fy, @periods, TRY_PARSE_JSON('{}'), @row_count, @duration_ms,
              @saved_by, CURRENT_TIMESTAMP(),
              ${baseVals.map((_, i) => `@b${i}`).join(', ')}, TRY_PARSE_JSON(@algo_params_json)
              ${includeGenStart ? ', COALESCE(@gen_start, SYSDATE())' : ''})`,
    {
      session_id: sessionId, fy, periods, row_count: rowCount, duration_ms: durationMs,
      saved_by: savedBy, algo_params_json: algoParamsJson, newid: newId,
      ...(includeGenStart ? { gen_start: genStart } : {}),
      ...Object.fromEntries(baseVals.map((v, i) => [`b${i}`, v])),
    });
}

/** The shared monthly commit: stage -> result, clean the stage, upsert the log. */
async function commitMonthPlanStage(params) {
  const t0 = Date.now();
  const {
    stage_id, session_id, fy, months = [], saved_by,
    all_months, b1_months, b2_months, b3_months, b4_months,
    algo_params_json, gen_start,
    cap_pct = 200, min_lysp_pct = 80, str_q_div = 120,
    bgt_special_stores, bgt_special_divs, b1_entries, b2_entries, b3_entries, b4_entries,
  } = params;

  if (!stage_id || !session_id || !fy || !months.length) {
    throw new Error('stage_id, session_id, fy, months required');
  }

  const fyClean      = String(fy).replace(/'/g, '');
  const planMonths   = toInts(months);
  const monthList    = planMonths.join(',');
  const savedByClean = String(saved_by || session_id).slice(0, 100);
  const sessionClean = String(session_id).slice(0, 50);
  const stageClean   = String(stage_id).slice(0, 50);

  const MPR  = T('MONTH_PLAN_RESULT');
  const MPRS = T('MONTH_PLAN_RESULT_STAGE');

  const rowsSaved = await sf.transaction(async (q) => {
    // 1. idempotent re-save: drop this session's rows for these months first
    await q(`DELETE FROM ${MPR} WHERE FY = @fy AND FY_MONTH IN (${monthList}) AND SESSION_ID = @sid`,
      { fy: fyClean, sid: sessionClean });

    // 2. stage -> result. Pure in-DB, no rows over the wire.
    const ins = await q(`
      INSERT INTO ${MPR} (${MPR_COMMIT_COLS.join(', ')}, SESSION_ID, SAVED_BY, SAVED_AT)
      SELECT ${MPR_COMMIT_COLS.join(', ')}, @sid, @sby, CURRENT_TIMESTAMP()
      FROM ${MPRS}
      WHERE STAGE_ID = @stg AND FY = @fy AND FY_MONTH IN (${monthList})`,
      { sid: sessionClean, sby: savedByClean, stg: stageClean, fy: fyClean });
    const saved = nRows(ins);

    // 3. staging is ephemeral — clear this stage id
    await q(`DELETE FROM ${MPRS} WHERE STAGE_ID = @stg`, { stg: stageClean });

    // 4. save log
    const sessionMonths = (Array.isArray(all_months) && all_months.length ? all_months : planMonths).join(',');
    const toMonthStr = v => Array.isArray(v) ? v.join(',') : (v || '');
    const algoP = algo_params_json || JSON.stringify({
      min_lysp_pct, cap_pct, str_q_div, bgt_special_stores, bgt_special_divs,
      b1_entries, b2_entries, b3_entries, b4_entries,
    });
    await upsertSaveLog(q, {
      logical: 'MONTH_PLAN_SAVE_LOG', sessionId: sessionClean, fy: fyClean,
      periods: sessionMonths, periodCol: 'MONTHS',
      rowCount: saved, durationMs: Date.now() - t0, savedBy: savedByClean,
      baseCols: ['B1_MONTHS', 'B2_MONTHS', 'B3_MONTHS', 'B4_MONTHS'],
      baseVals: [toMonthStr(b1_months), toMonthStr(b2_months), toMonthStr(b3_months), toMonthStr(b4_months)],
      algoParamsJson: algoP,
      genStart: gen_start ? new Date(gen_start) : null,
      includeGenStart: true,
    });
    return saved;
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  // THE constraint. UQ_MPR_SESSION_KEY is declarable in Snowflake and not
  // enforced, so a stage that somehow held the same key twice would land two
  // plan rows and every downstream SUM would be doubled. That is the bug the
  // MSSQL index was added to stop, so it is asserted here.
  await assertKey('MONTH_PLAN_RESULT');
  await assertKey('MONTH_PLAN_SAVE_LOG');

  // The commit copies MPR_COMMIT_COLS only, so the growth columns land NULL here.
  const growth = await fillGrowthSafe(sessionClean);

  const duration_ms = Date.now() - t0;
  console.log(`[aks month-plan-commit] ${rowsSaved} rows committed in ${duration_ms}ms sid=${session_id}`);
  return { rows_saved: rowsSaved, duration_ms, ...growth };
}

// POST /month-plan-commit
router.post('/month-plan-commit', PM_WRITE, asyncHandler(async (req, res) => {
  const { stage_id, session_id, fy, months = [] } = req.body || {};
  if (!stage_id || !session_id || !fy || !months.length) {
    return res.status(400).json({ error: 'stage_id, session_id, fy, months required' });
  }
  res.json(await commitMonthPlanStage(req.body));
}));

/* ── Background monthly generation job ───────────────────────────────────────
   Runs the FULL generation server-side so the user can navigate away:
     1. compute → /compute/month-plan-agg   (NDJSON, parsed incrementally)
     2. save    → /compute/month-plan-save-rows, one month at a time
   Progress goes to AKS_OPS.PLAN_JOB and is polled by the frontend.

   The incremental NDJSON parse is not an optimisation, it is a requirement:
   buffering the whole response hit V8's 512 MB max string length once the plan
   outgrew it ("Cannot create a string longer than 0x1fffffe8 characters") and
   killed the job before a single row was read.
   ------------------------------------------------------------------------- */
const mpJobAborters = new Map();   // jobId -> AbortController
const JOB_HEARTBEAT_MS = 60_000;   // see reapStaleMonthPlanJobs

/**
 * The fiscal years a monthly job has to run, one {fy, months, session_id} each.
 *
 * `plan_entries` is the multi-year request the Month Plan page now sends: plan
 * months carry their own fiscal year, so a single run can span years. A body
 * without it is the single-year shape every caller sent before, and collapses
 * to exactly one entry — so the loop in runMonthPlanJob IS the old single-year
 * run when there is one year, not a second code path beside it.
 *
 * One session id PER YEAR, never one across them: MONTH_PLAN_SAVE_LOG is
 * MERGEd on SESSION_ID alone and holds a single FY column, so two years under
 * one session would overwrite each other's row count and label the second with
 * the first one's year.
 */
function monthPlanJobEntries(params) {
  const base = params.session_id
    || `mpjob_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const raw = (Array.isArray(params.plan_entries) && params.plan_entries.length)
    ? params.plan_entries
    : [{ fy: params.fy, months: params.months, session_id: params.session_id }];
  return raw
    .map((e, i) => ({
      fy: String(e?.fy || '').trim(),
      months: toInts(e?.months),
      session_id: e?.session_id || (i === 0 ? base : `${base}-${i}`),
    }))
    .filter(e => e.fy && e.months.length);
}

async function setJob(jobId, f) {
  const sets = ['UPDATED_AT = CURRENT_TIMESTAMP()'];
  const binds = { id: jobId };
  if (f.status     != null) { sets.push('STATUS = @st');      binds.st  = f.status; }
  if (f.phase      != null) { sets.push('PHASE = @ph');       binds.ph  = f.phase; }
  if (f.total_rows != null) { sets.push('TOTAL_ROWS = @tr');  binds.tr  = f.total_rows; }
  if (f.saved_rows != null) { sets.push('SAVED_ROWS = @sr');  binds.sr  = f.saved_rows; }
  if (f.message    != null) { sets.push('MESSAGE = @msg');    binds.msg = String(f.message).slice(0, 1000); }
  await sf.query(`UPDATE ${T('MONTH_PLAN_JOB')} SET ${sets.join(', ')} WHERE JOB_ID = @id`, binds);
}

async function runMonthPlanJob(jobId, params) {
  const aborter = new AbortController();
  mpJobAborters.set(jobId, aborter);
  // Both go through mlCompute, so the background job is held to the SAME three
  // locks as a foreground request: it used to build its own fetch against
  // ML_ENGINE() with no allow-list and no route proof.
  const jobSignal = () => AbortSignal.any([aborter.signal, AbortSignal.timeout(3_600_000)]);
  const postRaw = (path, bodyStr) => mlCompute(path, null, { rawBody: bodyStr, signal: jobSignal() });
  const postObj = (path, body) => mlCompute(path, body, { signal: jobSignal() });
  // Heartbeat: a compute phase can run for minutes with nothing to report, and
  // silence is how reapStaleMonthPlanJobs tells a dead runner from a busy one.
  const heartbeat = setInterval(() => { setJob(jobId, {}).catch(() => {}); }, JOB_HEARTBEAT_MS);

  try {
    const entries = monthPlanJobEntries(params);
    if (!entries.length) throw new Error('fy and months required');
    // plan_entries never reaches the engine: it is this runner's instruction
    // sheet, and every call below is a single-year request built from one entry.
    const engineParams = { ...params };
    delete engineParams.plan_entries;

    // Compact each row to the field set save-rows reads, and re-serialise it as
    // it arrives: an array of JSON strings costs a fraction of the heap live row
    // objects would. B3/B4 are decided PER ROW because the full set never exists
    // at once to sweep.
    const compact = r => {
      const c = {
        FY_MONTH: r.FY_MONTH, ST_CD: r.ST_CD, ST_NM: r.ST_NM, st_op_date: r.st_op_date, MAJ_CAT: r.MAJ_CAT,
        seg: r.seg, div_cat: r.div_cat, sub_div: r.sub_div, ssn: r.ssn, asp: r.asp,
        MONTH_NAME: r.MONTH_NAME, MONTH_DATE: r.MONTH_DATE, store_status: r.store_status, state: r.state,
        REF_GRP_NEW: r.REF_GRP_NEW, REF_GRP_OLD: r.REF_GRP_OLD, stat: r.stat,
        LYSP_SALE_Q: r.LYSP_SALE_Q, LYSP_SALE_V: r.LYSP_SALE_V, LYSP_GM_VAL: r.LYSP_GM_VAL,
        // LYSM rides along: ml-engine aks_month_plan_finals needs LYSM Value for the
        // INT LYSM W CONT% / LYSM W CONT% winter shares (without it both are 0).
        LYSM_SALE_Q: r.LYSM_SALE_Q, LYSM_SALE_V: r.LYSM_SALE_V, LYSM_GM_VAL: r.LYSM_GM_VAL,
        density_7ft: r.density_7ft, apf: r.apf,
        rxl_value: r.rxl_value, lysp_rxl_value: r.lysp_rxl_value,
        disp_value: r.disp_value, disp_val_money: r.disp_val_money,
        b1_lysp_qty: r.b1_lysp_qty, b1_lysp_val: r.b1_lysp_val, b1_act_qty: r.b1_act_qty, b1_act_val: r.b1_act_val, b1_act_gm: r.b1_act_gm,
        b2_lysp_qty: r.b2_lysp_qty, b2_lysp_val: r.b2_lysp_val, b2_act_qty: r.b2_act_qty, b2_act_val: r.b2_act_val, b2_act_gm: r.b2_act_gm,
      };
      if (r.b3_lysp_qty != null || r.b3_lysp_val != null || r.b3_act_qty != null || r.b3_act_val != null || r.b3_act_gm != null) {
        c.b3_lysp_qty = r.b3_lysp_qty; c.b3_lysp_val = r.b3_lysp_val;
        c.b3_act_qty = r.b3_act_qty; c.b3_act_val = r.b3_act_val; c.b3_act_gm = r.b3_act_gm;
      }
      if (r.b4_lysp_qty != null || r.b4_lysp_val != null || r.b4_act_qty != null || r.b4_act_val != null || r.b4_act_gm != null) {
        c.b4_lysp_qty = r.b4_lysp_qty; c.b4_lysp_val = r.b4_lysp_val;
        c.b4_act_qty = r.b4_act_qty; c.b4_act_val = r.b4_act_val; c.b4_act_gm = r.b4_act_gm;
      }
      return c;
    };

    /* ONE COMPUTE AND ONE SAVE PASS PER FISCAL YEAR. The engine's monthly SQL
       is anchored on a single FY, so a two-year plan is two runs of what was
       already here, and each year lands exactly what it would land alone. */
    let totalRows = 0, savedTotal = 0;
    for (let ei = 0; ei < entries.length; ei++) {
      const ent = entries[ei];
      const yearLabel = entries.length > 1
        ? ` (${ent.fy}, year ${ei + 1} of ${entries.length})` : '';

      await setJob(jobId, { status: 'running', phase: 'computing',
                            ...(yearLabel ? { message: `Computing${yearLabel}` } : {}) });
      const aggRes = await postObj('/compute/month-plan-agg',
                                   { ...engineParams, fy: ent.fy, months: ent.months });
      if (!aggRes.ok) throw new Error(`compute failed (${ent.fy}): ` + (await aggRes.text()).slice(0, 400));

      const byMonth = new Map(ent.months.map(m => [m, []]));
      let yearRows = 0;
      const handleLine = (s) => {
        if (!s) return;
        let obj; try { obj = JSON.parse(s); } catch { return; }
        if (obj.__meta) return;
        if (obj.__error) throw new Error('compute error: ' + obj.__error);
        yearRows++;
        const bucket = byMonth.get(Number(obj.FY_MONTH));   // rows for unrequested months are dropped
        if (bucket) bucket.push(JSON.stringify(compact(obj)));
      };
      if (!aggRes.body) throw new Error('compute returned an empty response body');
      const reader  = aggRes.body.getReader();
      const decoder = new TextDecoder();
      try {
        let buf = '';
        for (;;) {
          if (aborter.signal.aborted) throw new Error('__cancelled__');
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          // Index-scan and slice ONCE per chunk; buf = buf.slice(nl+1) per line
          // would be quadratic in lines per chunk.
          let start = 0, nl;
          while ((nl = buf.indexOf('\n', start)) >= 0) {
            handleLine(buf.slice(start, nl).trim());
            start = nl + 1;
          }
          if (start) buf = buf.slice(start);
        }
        handleLine((buf + decoder.decode()).trim());
      } finally {
        try { await reader.cancel(); } catch { /* already drained */ }
      }

      totalRows += yearRows;
      await setJob(jobId, { phase: 'saving', total_rows: totalRows });
      if (!yearRows) continue;   // a year with no reference data does not fail the run

      const landed = countSession('MONTH_PLAN_RESULT', ent.session_id);
      const before = await landed();
      for (const m of ent.months) {
        if (aborter.signal.aborted) throw new Error('__cancelled__');
        const parts = byMonth.get(m) || [];
        if (!parts.length) continue;
        // Splice the body by hand: the rows are already JSON, so this avoids a
        // second full-size stringify AND a second full-size copy.
        const meta = { ...engineParams, fy: ent.fy, months: [m], all_months: ent.months,
                       session_id: ent.session_id,
                       saved_by: params.saved_by, aks_target: 'snowflake' };
        delete meta.rows;
        const metaJson = JSON.stringify(meta);
        const body = (metaJson === '{}' ? '{' : metaJson.slice(0, -1) + ',') + '"rows":[' + parts.join(',') + ']}';
        parts.length = 0;                                   // body owns the data now
        const saveRes = await postRaw('/compute/month-plan-save-rows', body);
        if (!saveRes.ok) throw new Error(`save failed (${ent.fy} month ${m}): ` + (await saveRes.text()).slice(0, 400));
        const sd = await saveRes.json();
        savedTotal += (sd.rows_saved ?? sd.saved_rows ?? 0);
        await setJob(jobId, { saved_rows: savedTotal });
      }

      // Same guard as mlWriteThrough, per year: a job that reports "done" while
      // AKS_GOLD is unchanged would be the worst possible outcome, because every
      // later report reads Gold and looks plausible.
      const after = await landed();
      if (after <= before) {
        throw new Error(
          `ml-engine reported rows saved for ${ent.fy} but nothing landed in AKS_GOLD. The Python ` +
          'compute engine has not been ported to Snowflake yet — it ignored aks_target="snowflake" ' +
          'and wrote SQL Server.');
      }
      // Growth columns once per session, after ALL its months are in (db-scripts/441).
      await fillGrowthSafe(ent.session_id);
    }

    if (!totalRows) {
      await setJob(jobId, { status: 'done', phase: 'done', total_rows: 0, saved_rows: 0,
                            message: 'No data for the selected months' });
      return;
    }
    await assertKey('MONTH_PLAN_RESULT');

    await setJob(jobId, { status: 'done', phase: 'done', saved_rows: savedTotal,
                          message: `Saved ${savedTotal.toLocaleString()} rows` });
  } catch (e) {
    const cancelled = aborter.signal.aborted || e.message === '__cancelled__' || e.name === 'AbortError';
    // Surface the underlying network cause (ECONNRESET etc.) rather than the
    // generic "fetch failed".
    const detail = e.cause?.code || e.cause?.message || e.message || String(e);
    await setJob(jobId, cancelled
      ? { status: 'cancelled', phase: 'cancelled', message: 'Cancelled by user' }
      : { status: 'error', phase: 'error', message: detail }).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    mpJobAborters.delete(jobId);
  }
}

// POST /month-plan-generate-job — kick off a background generation job
router.post('/month-plan-generate-job', PM_WRITE, asyncHandler(async (req, res) => {
  // Either shape is a valid request: plan_entries (one {fy, months} per fiscal
  // year) or the single-year fy + months every caller sent before it.
  if (!monthPlanJobEntries(req.body || {}).length) {
    return res.status(400).json({ error: 'fy and months (or plan_entries) required' });
  }
  const savedBy = (req.user && req.user.username) || 'system';
  const PJ = T('MONTH_PLAN_JOB');
  // JOB_ID is app-assigned (MAX+1). The MSSQL original used OUTPUT INSERTED
  // .JOB_ID off an identity; identities are not migrated, and this id is the
  // handle the frontend polls and cancels with, so it has to be deterministic.
  const jobId = await nextId(PJ, 'JOB_ID');
  await sf.query(`
    INSERT INTO ${PJ} (JOB_ID, STATUS, PHASE, CREATED_BY, PARAMS_JSON, CREATED_AT, UPDATED_AT)
    SELECT @id, 'queued', 'queued', @by, TRY_PARSE_JSON(@params), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP()`,
    { id: jobId, by: savedBy, params: JSON.stringify(req.body) });

  // Fire-and-forget: runs after the response is sent so the client is not held.
  runMonthPlanJob(jobId, { ...req.body, saved_by: savedBy })
    .catch(err => console.error('[aks month-plan-generate-job] runner crashed:', err));
  res.json({ job_id: jobId });
}));

/* A JOB THAT DIED WITH ITS PROCESS. The runner lives inside planning-service, so
   a restart mid-run kills it without a word, and its row says "running" for ever
   — job 28 (23 Sep 2026) stopped in "Computing (2027-28, year 2 of 2)" when the
   services restarted at 10:00, having saved its first year only, and the page
   went on showing a run in progress.

   Judged by SILENCE, not by "this process does not know the job": another
   instance on the same Snowflake tables may be running it, and a startup sweep
   would kill that one's job. A live runner beats every JOB_HEARTBEAT_MS (see
   runMonthPlanJob), so a row unchanged for MPJ_STALE_MIN minutes has no runner
   anywhere. Jobs this process is running are never touched. */
const MPJ_STALE_MIN = 15;
/* At most once a minute. It ran on every job poll: 3,428 UPDATEs a week to clear 5
   rows, each taking the job table's write lock while the live runner's heartbeat
   waited on it. A job goes stale after MPJ_STALE_MIN minutes, so reaping it up to a
   minute later changes nothing a user can see. */
let mpjReapedAt = 0;
async function reapStaleMonthPlanJobs() {
  if (Date.now() - mpjReapedAt < 60_000) return;
  mpjReapedAt = Date.now();
  const mine = [...mpJobAborters.keys()].map(Number).filter(Number.isFinite);
  await sf.query(`
    UPDATE ${T('MONTH_PLAN_JOB')}
       SET STATUS = 'error', PHASE = 'error', UPDATED_AT = CURRENT_TIMESTAMP(),
           MESSAGE = LEFT('Interrupted — the job stopped reporting (the planning service was most likely restarted while it ran). '
                     || 'Whatever it had saved is kept; generate again for the rest. Last step: ' || COALESCE(MESSAGE, PHASE, ''), 1000)
     WHERE LOWER(STATUS) IN ('queued', 'running')
       AND UPDATED_AT < DATEADD(minute, -${MPJ_STALE_MIN}, CURRENT_TIMESTAMP())
       ${mine.length ? `AND JOB_ID NOT IN (${mine.join(',')})` : ''}`).catch(() => {});
}

// GET /month-plan-job/:id — poll one job
router.get('/month-plan-job/:id', ANY_PLAN, asyncHandler(async (req, res) => {
  await reapStaleMonthPlanJobs();
  const row = await sf.queryOne(`
    SELECT JOB_ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, MESSAGE, CREATED_BY, CREATED_AT, UPDATED_AT
    FROM ${T('MONTH_PLAN_JOB')} WHERE JOB_ID = @id`, { id: parseInt(req.params.id, 10) });
  if (!row) return res.status(404).json({ error: 'job not found' });
  res.json(row);
}));

// GET /month-plan-jobs — recent jobs
router.get('/month-plan-jobs', ANY_PLAN, asyncHandler(async (req, res) => {
  await reapStaleMonthPlanJobs();
  res.json(await sf.query(`
    SELECT JOB_ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, MESSAGE, CREATED_BY, CREATED_AT, UPDATED_AT
    FROM ${T('MONTH_PLAN_JOB')} ORDER BY JOB_ID DESC LIMIT 50`));
}));

/* ── Unified background-jobs feed (the header notification bell) ─────────────
   Aggregates the three job tables into one normalised list, newest first.
   Space Plan (P3) and Transfer In (P4) have not been ported yet, so their AKS
   tables do not exist. Each read is wrapped exactly as the original wraps it —
   a missing table contributes nothing instead of failing the whole feed, and the
   list starts including them the moment those phases land.
   ------------------------------------------------------------------------- */
const AKS_SPACE_PLAN_JOB = `${sf.SCHEMA.OPS}.SPACE_PLAN_SAVE_JOB`;
const AKS_TRF_JOB        = `${sf.SCHEMA.OPS}.MTF_COMPUTE_JOBS`;
const _JOB_FINISHED = `('done','error','cancelled','cancelling')`;

router.get('/jobs', ANY_PLAN, asyncHandler(async (req, res) => {
  const out = [];
  try {
    await reapStaleMonthPlanJobs();
    const rows = await sf.query(`
      SELECT JOB_ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, MESSAGE, CREATED_BY, CREATED_AT, UPDATED_AT
      FROM ${T('MONTH_PLAN_JOB')} ORDER BY JOB_ID DESC LIMIT 30`);
    for (const j of rows) out.push({
      kind: 'month_plan', label: 'Month Plan', id: String(j.JOB_ID),
      status: String(j.STATUS || '').toLowerCase(), phase: j.PHASE,
      saved: j.SAVED_ROWS, total: j.TOTAL_ROWS, message: j.MESSAGE,
      by: j.CREATED_BY, createdAt: j.CREATED_AT, updatedAt: j.UPDATED_AT,
    });
  } catch (_) { /* PLAN_JOB missing — nothing to report */ }
  try {
    const rows = await sf.query(`
      SELECT ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, MESSAGE, SAVED_BY, CREATED_AT, UPDATED_AT
      FROM ${AKS_SPACE_PLAN_JOB} ORDER BY ID DESC LIMIT 30`);
    for (const j of rows) out.push({
      kind: 'space_plan', label: 'Space Plan', id: String(j.ID),
      status: String(j.STATUS || '').toLowerCase(), phase: j.PHASE,
      saved: j.SAVED_ROWS, total: j.TOTAL_ROWS, message: j.MESSAGE,
      by: j.SAVED_BY, createdAt: j.CREATED_AT, updatedAt: j.UPDATED_AT,
    });
  } catch (_) { /* P3 not built yet */ }
  try {
    const rows = await sf.query(`
      SELECT JOB_ID, JOB_TYPE, STATUS, STAGE, ROWS_DONE, TOTAL_ROWS, ERROR_MSG, STARTED_AT, UPDATED_AT
      FROM ${AKS_TRF_JOB} ORDER BY STARTED_AT DESC LIMIT 30`);
    /* the bell names a sub-level run by its tab, not the table code (user, 18-Nov-2026: computing
       "FAB_MAIN MVGR_2 (WEAVE)" showed "SUB_LEVEL YRN") */
    const SUB_NAME = { YRN: 'FAB_MAIN MVGR_2 (WEAVE)', WVE: 'FAB_MAIN MVGR_1(YARN)', SZ: 'SIZE', SEG: 'SEGMENT', CLR: 'COLOUR' };
    const jobLabel = t => (/^SUB_LEVEL\b/i.test(String(t || ''))
      ? `SUB LEVEL ${String(t).replace(/^SUB_LEVEL\s*/i, '').split('+').map(c => SUB_NAME[c.trim()] || c.trim()).join(' + ')}`
      : (t || 'TRF-IN'));
    for (const j of rows) out.push({
      kind: 'trf_in', label: jobLabel(j.JOB_TYPE), id: String(j.JOB_ID),
      status: String(j.STATUS || '').toLowerCase(), phase: j.STAGE,
      saved: j.ROWS_DONE, total: j.TOTAL_ROWS, message: j.ERROR_MSG,
      by: null, createdAt: j.STARTED_AT, updatedAt: j.UPDATED_AT,
    });
  } catch (_) { /* P4 not built yet */ }
  out.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  res.json(out);
}));

// POST /jobs/:kind/:id/cancel
router.post('/jobs/:kind/:id/cancel', ANY_PLAN, asyncHandler(async (req, res) => {
  const { kind, id } = req.params;
  if (kind === 'month_plan') {
    const ab = mpJobAborters.get(parseInt(id, 10));
    if (ab) ab.abort();   // truly abort the in-flight ML calls
    await sf.query(`
      UPDATE ${T('MONTH_PLAN_JOB')}
         SET STATUS='cancelled', PHASE='cancelled', MESSAGE='Cancelled by user',
             UPDATED_AT=CURRENT_TIMESTAMP()
       WHERE JOB_ID=@id AND LOWER(STATUS) IN ('queued','running')`, { id: parseInt(id, 10) });
    return res.json({ ok: true, aborted: !!ab });
  }
  // ML-side jobs cannot be force-aborted; mark them terminal so the record is
  // clean and deletable. A still-live worker may later overwrite it — accepted.
  if (kind === 'space_plan') {
    await sf.query(`
      UPDATE ${AKS_SPACE_PLAN_JOB} SET STATUS='cancelled', MESSAGE='Cancelled by user',
             UPDATED_AT=CURRENT_TIMESTAMP()
       WHERE ID=@id AND LOWER(STATUS) IN ('running','queued','cancelling')`, { id: parseInt(id, 10) });
    return res.json({ ok: true, cooperative: true });
  }
  if (kind === 'trf_in') {
    await sf.query(`
      UPDATE ${AKS_TRF_JOB} SET STATUS='cancelled', ERROR_MSG='Cancelled by user',
             UPDATED_AT=CURRENT_TIMESTAMP()
       WHERE JOB_ID=@id AND LOWER(STATUS) IN ('running','queued','cancelling','starting')`, { id: String(id) });
    return res.json({ ok: true, cooperative: true });
  }
  res.status(400).json({ error: 'unknown job kind' });
}));

// DELETE /jobs/:kind/:id — remove a finished job (done/error/cancelled only)
router.delete('/jobs/:kind/:id', ANY_PLAN, asyncHandler(async (req, res) => {
  const { kind, id } = req.params;
  const t = kind === 'month_plan' ? { name: T('MONTH_PLAN_JOB'),   col: 'JOB_ID', val: parseInt(id, 10) }
          : kind === 'space_plan' ? { name: AKS_SPACE_PLAN_JOB,     col: 'ID',     val: parseInt(id, 10) }
          : kind === 'trf_in'     ? { name: AKS_TRF_JOB,            col: 'JOB_ID', val: String(id) }
          : null;
  if (!t) return res.status(400).json({ error: 'unknown job kind' });
  const r = await sf.query(
    `DELETE FROM ${t.name} WHERE ${t.col}=@id AND LOWER(STATUS) IN ${_JOB_FINISHED}`, { id: t.val });
  if (!nRows(r)) return res.status(409).json({ error: 'Job is still running — cancel it first' });
  res.json({ ok: true });
}));

// DELETE /jobs — bulk-clear finished / cancelled / stuck-cancelling jobs
router.delete('/jobs', ANY_PLAN, asyncHandler(async (req, res) => {
  let removed = 0;
  for (const tbl of [T('MONTH_PLAN_JOB'), AKS_SPACE_PLAN_JOB, AKS_TRF_JOB]) {
    try {
      removed += nRows(await sf.query(`DELETE FROM ${tbl} WHERE LOWER(STATUS) IN ${_JOB_FINISHED}`));
    } catch (_) { /* table may not exist */ }
  }
  res.json({ ok: true, removed });
}));

/* ============================================================================
   GROUPS I and O — save logs and session end                     (8 endpoints)
   ============================================================================
   One factory, two plan grains. Deleting a log entry also deletes that session's
   plan rows — the log row IS the handle for the whole session.

   ONE DELIBERATE SIMPLIFICATION: the MSSQL original deletes plan rows in
   DELETE TOP (5000) batches to avoid a single long-running lock on a 255K-row
   session. Snowflake has no lock escalation and no readers to block, so the
   batching loop is dropped in favour of one DELETE. Same rows removed, one
   statement instead of 51.
   ------------------------------------------------------------------------- */
function saveLogRoutes({
  sessionEndPath, listPath, bulkDeletePath, deletePath,
  logLogical, resultLogical, periodCol, baseCols, isoGenCols, perm, listPerm,
  reviewCols = false, cascadeLogicals = [], approvalGuard = false,
}) {
  const logTbl = () => T(logLogical);
  const resTbl = () => T(resultLogical);

  /* ── DELETING AN APPROVED SESSION (db-scripts/582) ───────────────────────
     A session that is the approved source of a month is not an ordinary trial
     run: Month Plan Live names it as the plan's origin. Deleting one is refused
     (409 SESSION_APPROVED, with the impact) unless the caller says
     ?confirm_approved=1 AND holds aks_pm_saved:approve — the same right that
     made it live. On a confirmed delete the approval and its approved rows
     STAY (GLD_MONTH_PLAN_APPROVED is a copy, db-scripts/413), the approval row
     is stamped SRC_DELETED_AT / BY, and the journal gets DELETE_SESSION per
     month. Monthly only (approvalGuard). Returns true when it has answered. */
  const guardApproved = async (req, res, sessionIds) => {
    if (!approvalGuard || !sessionIds.length) return { blocked: false, current: [] };
    const impact = await sessionApprovalImpact(sessionIds);
    if (!impact.current.length) return { blocked: false, current: [] };
    const confirmed = ['1', 'true', 'yes'].includes(String(req.query.confirm_approved || '').toLowerCase());
    if (!confirmed) {
      res.status(409).json({
        error: `${impact.current.length} approved month${impact.current.length === 1 ? ' comes' : 's come'} from `
             + 'this session — confirm to delete it anyway. The approved plan stays live.',
        code: 'SESSION_APPROVED', ...impact,
      });
      return { blocked: true };
    }
    if (!req.user?.permissions?.includes('aks_pm_saved:approve')) {
      res.status(403).json({
        error: 'This session is the source of an approved month. Deleting it needs the Approve permission (aks_pm_saved:approve).',
        code: 'SESSION_APPROVED_PERM', required: 'aks_pm_saved:approve', ...impact,
      });
      return { blocked: true };
    }
    return { blocked: false, current: impact.current };
  };
  // After a confirmed delete: stamp the orphaned approvals and journal it.
  const recordApprovedDelete = async (req, current, logBySid) => {
    if (!current.length) return;
    const by = req.user?.username || 'unknown';
    if (await apprProvOn()) {
      const sids = [...new Set(current.map(r => r.SESSION_ID))].map(s => `'${esc(s)}'`).join(', ');
      await sf.query(`UPDATE ${APPROVAL()} SET SRC_DELETED_AT = CURRENT_TIMESTAMP(), SRC_DELETED_BY = @by
                       WHERE SESSION_ID IN (${sids})`, { by })
        .catch(e => console.error('[aks approval] delete stamp failed:', e?.message || e));
    }
    for (const r of current) {
      const lg = logBySid.get(r.SESSION_ID);
      await vetLog({
        sessionId: r.SESSION_ID, fy: String(r.FY || '').trim(), action: 'DELETE_SESSION',
        month: Number(r.FY_MONTH), by,
        note: `source session${lg?.ID ? ` #${lg.ID}` : ''} deleted while approved for this month — approved plan kept live`,
      });
    }
    console.log(`[aks approval] ${by} deleted approved session(s) ${[...logBySid.keys()].join(', ')} — ${current.length} month(s) kept live`);
  };

  /* ── DELETING A PLAN DELETES WHAT WAS BUILT FROM IT ──────────────────────
     Until 2026-09-22 a delete removed the log row and the plan rows and stopped
     there, so a month plan's DAY-WISE distribution outlived the plan it
     distributed. Measured that day: 5 of the 12 sessions in
     GLD_MONTH_PLAN_DAY_WISE had no save-log row and no MONTH_PLAN_RESULT rows —
     107,638,368 rows in the largest — and because Day Wise Plan Live resolves
     each month independently, those dead sessions were the only source of
     Apr-26 … Jul-26 and were being offered as the live plan for them.

     Per session and outside a transaction, exactly like the result delete above
     it: these are multi-crore DELETEs on a clustered key, and wrapping them
     would hold a transaction open for minutes. A half-done delete leaves rows
     the next delete removes; a timed-out transaction leaves the plan intact and
     the page lying, which is the failure that was actually happening. */
  const deleteDerived = async (sid) => {
    for (const logical of cascadeLogicals) {
      // Day-wise rows of this plan may also sit inside a multi-FY day-wise
      // session made by Day Wise Plan Live's Generate (db-scripts/515).
      const viaSource = logical === 'MONTH_PLAN_DAY_WISE' ? ' OR SOURCE_SESSION_ID = @sid' : '';
      await sf.query(`DELETE FROM ${T(logical)} WHERE SESSION_ID = @sid${viaSource}`, { sid },
        { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
    }
  };

  // PUT .../:sessionId — the browser-side end timestamp, recorded on the same
  // clock as GEN_START so the Duration column is accurate.
  router.put(sessionEndPath, requirePermission(perm), asyncHandler(async (req, res) => {
    const { sessionId } = req.params;
    if (!sessionId) return res.status(400).json({ error: 'sessionId required' });
    await sf.query(`UPDATE ${logTbl()} SET GEN_END = SYSDATE() WHERE SESSION_ID = @sid`,
      { sid: String(sessionId) });
    res.json({ ok: true });
  }));

  // listPerm, when given, widens ONLY this read. The PUT above and the two
  // DELETEs below keep `perm`, so a page allowed to read the session list still
  // cannot end a session or delete one.
  router.get(listPath, listPerm || requirePermission(perm), asyncHandler(async (req, res) => {
    // The two GEN_* columns are handed back as 'YYYY-MM-DDTHH:MM:SSZ' strings,
    // exactly as the T-SQL CONVERT(120) + REPLACE did, because the frontend
    // subtracts them as UTC. TO_JSON on the VARIANT columns keeps them JSON
    // strings for the frontend's JSON.parse.
    const gen = isoGenCols
      ? `,
             REPLACE(TO_CHAR(GEN_START, 'YYYY-MM-DD HH24:MI:SS'), ' ', 'T') || 'Z' AS GEN_START,
             REPLACE(TO_CHAR(GEN_END,   'YYYY-MM-DD HH24:MI:SS'), ' ', 'T') || 'Z' AS GEN_END`
      : '';
    // Review + lineage columns, MONTHLY ONLY. db-scripts/335 added them to
    // MONTH_PLAN_SAVE_LOG; WEEK_PLAN_SAVE_LOG does not have them and selecting
    // them there would fail every weekly page. Opt-in per config, exactly like
    // isoGenCols above.
    //
    // Omitting these was a real defect, not a nicety: the Vetting page renders
    // its status badge and its whole Sign-off tab from THIS payload, so with
    // STATUS missing a session stayed on "NOT REVIEWED" for ever — Submit wrote
    // PENDING to the database and the screen never moved.
    const review = reviewCols
      ? `, STATUS, REVIEWED_BY, REVIEWED_AT, REVIEW_NOTE, PARENT_SESSION_ID`
      : '';
    res.json(await sf.query(`
      SELECT ID, SESSION_ID, FY, ${periodCol}, TO_JSON(FILTER_JSON) AS FILTER_JSON,
             ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT,
             ${baseCols.join(', ')}, TO_JSON(ALGO_PARAMS_JSON) AS ALGO_PARAMS_JSON${gen}${review}
      FROM ${logTbl()}
      ORDER BY SAVED_AT DESC`));
  }));

  // DELETE ... (body: { ids: [...] }) — bulk remove logs + their plan rows
  router.delete(bulkDeletePath, requirePermission(perm), asyncHandler(async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids array required' });
    const safeIds = ids.map(id => parseInt(id, 10)).filter(id => Number.isFinite(id) && id > 0);
    if (safeIds.length === 0) return res.status(400).json({ error: 'no valid ids' });
    if (safeIds.length > 100) return res.status(400).json({ error: 'max 100 ids per request' });

    const idList = safeIds.join(',');
    const logRows = await sf.query(`SELECT ID, SESSION_ID FROM ${logTbl()} WHERE ID IN (${idList})`);
    const sessionIds = logRows.map(r => r.SESSION_ID).filter(Boolean);
    const guard = await guardApproved(req, res, sessionIds);
    if (guard.blocked) return;
    for (const sid of sessionIds) {
      await sf.query(`DELETE FROM ${resTbl()} WHERE SESSION_ID = @sid`, { sid },
        { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
      await deleteDerived(sid);
    }
    await sf.query(`DELETE FROM ${logTbl()} WHERE ID IN (${idList})`);
    await recordApprovedDelete(req, guard.current, new Map(logRows.map(r => [r.SESSION_ID, r])));
    res.json({ deleted: safeIds.length, approved_months_kept: guard.current.length });
  }));

  // DELETE .../:id — one log entry + all plan rows for its session
  router.delete(deletePath, requirePermission(perm), asyncHandler(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!id || isNaN(id)) return res.status(400).json({ error: 'invalid id' });
    const log = await sf.queryOne(`SELECT ID, SESSION_ID FROM ${logTbl()} WHERE ID = @id`, { id });
    const guard = await guardApproved(req, res, log?.SESSION_ID ? [log.SESSION_ID] : []);
    if (guard.blocked) return;
    if (log && log.SESSION_ID) {
      await sf.query(`DELETE FROM ${resTbl()} WHERE SESSION_ID = @sid`, { sid: log.SESSION_ID },
        { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
      await deleteDerived(log.SESSION_ID);
    }
    await sf.query(`DELETE FROM ${logTbl()} WHERE ID = @id`, { id });
    if (log?.SESSION_ID) await recordApprovedDelete(req, guard.current, new Map([[log.SESSION_ID, log]]));
    res.json({ deleted: true, approved_months_kept: guard.current.length });
  }));
}

saveLogRoutes({
  sessionEndPath: '/month-plan-session-end/:sessionId',
  listPath: '/month-plan-save-log',
  bulkDeletePath: '/month-plan-save-log',
  deletePath: '/month-plan-save-log/:id',
  logLogical: 'MONTH_PLAN_SAVE_LOG', resultLogical: 'MONTH_PLAN_RESULT',
  periodCol: 'MONTHS', baseCols: ['B1_MONTHS', 'B2_MONTHS', 'B3_MONTHS', 'B4_MONTHS'],
  // The day-wise distribution is built FROM a saved month plan and is meaningless
  // without it — see deleteDerived. Monthly only: there is no weekly day-wise
  // table, and the weekly config below deliberately passes nothing.
  cascadeLogicals: ['MONTH_PLAN_DAY_WISE'],
  // A session that is the approved source of a month needs a confirmed delete
  // by an approver — see guardApproved (db-scripts/582).
  approvalGuard: true,
  isoGenCols: true, perm: 'aks_pm_saved:view',
  // The Vetting Environment reads STATUS / REVIEWED_* / PARENT_SESSION_ID from
  // this list (db-scripts/335). Monthly only — the weekly log has no such columns.
  reviewCols: true,
  // Read-only widening for Retail Insights — see MONTH_RESULT_CFG.aggPerm —
  // and the Retail Sale Dashboard's session picker.
  listPerm: requireAny(['aks_pm_saved:view', 'aks_pm_insights:view', 'aks_pm_retail_dash:view']),
});
saveLogRoutes({
  sessionEndPath: '/week-plan-session-end/:sessionId',
  listPath: '/week-plan-save-log',
  bulkDeletePath: '/week-plan-save-log',
  deletePath: '/week-plan-save-log/:id',
  logLogical: 'WEEK_PLAN_SAVE_LOG', resultLogical: 'WEEK_PLAN_RESULT',
  periodCol: 'WEEKS', baseCols: ['B1_WEEKS', 'B2_WEEKS', 'B3_WEEKS', 'B4_WEEKS'],
  // The weekly save-log endpoint does not project GEN_START/GEN_END, unlike the
  // monthly one. Asymmetric in the original; preserved.
  isoGenCols: false, perm: 'aks_pw_saved:view',
});

/* ============================================================================
   GROUP I.1 — MONTH APPROVAL                                      (3 endpoints)
   ============================================================================
   Which saved session is the plan for a month. Table and reasoning:
   db-scripts/360; the view that reads it downstream: db-scripts/362.

   -- THE PROBLEM ---------------------------------------------------------------
   ----------------------------------------------------------------------------
   Month Plan Live answers "what is the plan right now" by taking, for each
   month, the NEWEST save that contains it. No maintenance, and that is the
   trouble: a trial run saved at 11pm to test one parameter becomes the live
   plan for its months the moment it lands, with nobody having said it should.

   These three endpoints are the said-so. Approving is per MONTH, not per
   session, because a save covers whatever months its run was asked for — the
   14 Sep save holds Sep-26 alone while Oct-26..Mar-27 sit in the save behind
   it. A session-level approval would approve months nobody looked at, or leave
   approved months unreachable.

   -- WHAT THIS IS NOT ----------------------------------------------------------
   ----------------------------------------------------------------------------
   NOT the vetting sign-off. MONTH_PLAN_SAVE_LOG.STATUS = 'ACCEPTED' is a
   SESSION passing review; it gates vetting edits, publish and the monthly
   transfer-in bridge (db-scripts/342). Approving a month writes no STATUS,
   clears no review and cannot reach procurement. The two questions have two
   consumers and are kept apart on purpose — see db-scripts/360.

   The journal is shared, though: MONTH_PLAN_VET_LOG under ACTION
   'APPROVE_MONTH' / 'UNAPPROVE_MONTH' with FY_MONTH set, so a session's Audit
   tab shows its approvals alongside its vets without a second log table.
   ------------------------------------------------------------------------- */
const APPROVAL       = () => T('MONTH_PLAN_APPROVAL');
// The approved plan's own rows (db-scripts/413) — what Month Plan Live reads.
const APPROVED       = () => T('MONTH_PLAN_APPROVED');

/* PROVENANCE SNAPSHOT (db-scripts/582). Each approval keeps the save-log ID,
   saved at / by and row count of the session it came from, so "approved from
   Session #98" still reads after that session is deleted, plus SRC_DELETED_AT /
   BY once it is. Probed, not assumed: before 582 is applied the routes behave
   exactly as they did (no snapshot), so deploy order does not matter. */
let apprProvCache = { at: 0, on: false };
async function apprProvOn() {
  if (Date.now() - apprProvCache.at < 60_000) return apprProvCache.on;
  let on = false;
  try {
    const cols = await sf.columnsOf(LAYER_SCHEMA.OPS, specOf('MONTH_PLAN_APPROVAL').table);
    on = cols.some(c => String(c.COLUMN_NAME).toUpperCase() === 'SRC_DELETED_AT');
  } catch (_) { on = false; }
  apprProvCache = { at: Date.now(), on };
  return on;
}

/* What deleting these sessions would touch, for the confirm dialog and for the
   delete routes' guard. `current` = months whose APPROVED plan comes from one of
   the sessions right now; `history` = every approve / un-approve those sessions
   ever had (MONTH_PLAN_VET_LOG), newest first. */
async function sessionApprovalImpact(sessionIds) {
  const sids = [...new Set(sessionIds.filter(Boolean).map(String))];
  if (!sids.length) return { current: [], history: [] };
  const inSids = sids.map(s => `'${esc(s)}'`).join(', ');
  const [current, history] = await Promise.all([
    sf.query(`
      SELECT a.FY, a.FY_MONTH, a.SESSION_ID, a.APPROVED_BY, a.APPROVED_AT, l.ID AS LOG_ID
        FROM ${APPROVAL()} a
        LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = a.SESSION_ID
       WHERE a.SESSION_ID IN (${inSids})
       ORDER BY a.FY, ${APPROVAL_ORD}`).catch(() => []),
    sf.query(`
      SELECT SESSION_ID, FY, FY_MONTH, ACTION, NOTE, ACTED_BY, ACTED_AT
        FROM ${T('MONTH_PLAN_VET_LOG')}
       WHERE SESSION_ID IN (${inSids})
         AND ACTION IN ('APPROVE_MONTH', 'UNAPPROVE_MONTH', 'DELETE_SESSION')
       ORDER BY ACTED_AT DESC
       LIMIT 200`).catch(() => []),
  ]);
  return { current: upperKeys(current), history: upperKeys(history) };
}

/* Copy months of one saved session into GLD_MONTH_PLAN_APPROVED, replacing
   whatever those months held. The column list is the INTERSECTION of the two
   tables, read at write time: a column added to the result table later is not
   copied until 413's table gets it too, and never breaks the approval before
   then. Returns the rows inserted. */
async function copyApprovedMonths({ fy, sessionId, months, by }) {
  const [resCols, apCols] = await Promise.all([
    sf.columnsOf(LAYER_SCHEMA.GOLD, specOf('MONTH_PLAN_RESULT').table),
    sf.columnsOf(LAYER_SCHEMA.GOLD, specOf('MONTH_PLAN_APPROVED').table),
  ]);
  if (!apCols.length) {
    const err = new Error('GLD_MONTH_PLAN_APPROVED does not exist — apply db-scripts/413 before approving.');
    err.status = 503;
    throw err;
  }
  const have = new Set(apCols.map(c => c.COLUMN_NAME.toUpperCase()));
  const cols = resCols.map(c => c.COLUMN_NAME.toUpperCase())
    .filter(c => have.has(c) && c !== 'APPROVED_BY' && c !== 'APPROVED_AT')
    .map(c => sf.q(c));
  const monthList = months.join(',');
  return sf.transaction(async (q) => {
    await q(`DELETE FROM ${APPROVED()} WHERE TRIM(FY) = @fy AND FY_MONTH IN (${monthList})`, { fy });
    return nRows(await q(`
      INSERT INTO ${APPROVED()} (${cols.join(', ')}, APPROVED_BY, APPROVED_AT)
      SELECT ${cols.join(', ')}, @by, CURRENT_TIMESTAMP()
        FROM ${T('MONTH_PLAN_RESULT')}
       WHERE SESSION_ID = @sid AND TRIM(FY) = @fy AND FY_MONTH IN (${monthList})`,
      { fy, sid: sessionId, by }));
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
}

/* THE APPROVED DAY-WISE PLAN (db-scripts/486), the day-grain twin of the copy
   above. Day Wise Plan Live used to read GLD_MONTH_PLAN_DAY_WISE and pick, per
   month, the newest session with values — so the table held every session's
   distribution side by side (6-7 copies of each month, measured 15-Oct-2026)
   and generating an unapproved session made it "live". Now the approved
   session's day rows are copied into GLD_MONTH_PLAN_DAY_WISE_LIVE, one copy per
   (FY, FY_MONTH), and Live reads only that.

   Called on approve (the month now belongs to this session) and after a Generate
   of a session that is approved for the months it wrote. DELETE + INSERT in one
   transaction, so a reader never sees the month doubled. A month the session
   has not generated yet comes back EMPTY rather than keeping the previous
   approval's days: Live shows only the approved plan, and the count it returns
   per month is what tells the caller to generate it. */
/* WHICH DAY-WISE ROWS (db-scripts/515). `sessionId` is the MONTH-PLAN session.
   Its days may sit under that same id (Day Wise Plan / Day Wise Saved Plan's
   Generate) or inside a multi-FY day-wise session made by Day Wise Plan Live's
   Generate (SOURCE_SESSION_ID = it). Per month the newest copy with values wins.
   `dwSessionId` skips that and copies straight from the day-wise session named. */
async function refreshDayWiseLive({ fy, sessionId, months, dwSessionId = null }) {
  if (!months.length) return { copied: 0, months: [] };
  let pairs;
  if (dwSessionId) {
    pairs = months.map(m => [m, dwSessionId]);
  } else {
    pairs = (await sf.query(`
      SELECT FY_MONTH, SESSION_ID FROM ${T('MONTH_PLAN_DAY_WISE')}
       WHERE TRIM(FY) = TRIM(@fy) AND FY_MONTH IN (${months.join(',')})
         AND (SESSION_ID = @sid OR SOURCE_SESSION_ID = @sid)
       GROUP BY FY_MONTH, SESSION_ID
      HAVING COUNT(FINAL_DAY_CONTRI) > 0
     QUALIFY ROW_NUMBER() OVER (PARTITION BY FY_MONTH ORDER BY MAX(UPDATE_DT) DESC) = 1`,
      { fy, sid: sessionId })).map(r => [Number(r.FY_MONTH), r.SESSION_ID]);
    // A month with no generated copy is still cleared below — Live shows only
    // the approved plan, as before.
  }
  const pairSql = pairs.length
    ? pairs.map(([m, s]) => `(${Number(m)}, '${esc(s)}')`).join(', ')
    : null;
  const [srcCols, liveCols] = await Promise.all([
    sf.columnsOf(LAYER_SCHEMA.GOLD, specOf('MONTH_PLAN_DAY_WISE').table),
    sf.columnsOf(LAYER_SCHEMA.GOLD, specOf('MONTH_PLAN_DAY_WISE_LIVE').table),
  ]);
  if (!liveCols.length) {
    const err = new Error('GLD_MONTH_PLAN_DAY_WISE_LIVE does not exist — apply db-scripts/486 first.');
    err.status = 503;
    throw err;
  }
  const have = new Set(liveCols.map(c => c.COLUMN_NAME.toUpperCase()));
  const cols = srcCols.map(c => c.COLUMN_NAME.toUpperCase()).filter(c => have.has(c)).map(c => sf.q(c));
  const monthList = months.join(',');
  const LIVE = T('MONTH_PLAN_DAY_WISE_LIVE');
  const copied = await sf.transaction(async (q) => {
    await q(`DELETE FROM ${LIVE} WHERE TRIM(FY) = TRIM(@fy) AND FY_MONTH IN (${monthList})`, { fy });
    if (!pairSql) return 0;
    return nRows(await q(`
      INSERT INTO ${LIVE} (${cols.join(', ')})
      SELECT ${cols.join(', ')}
        FROM ${T('MONTH_PLAN_DAY_WISE')}
       WHERE TRIM(FY) = TRIM(@fy) AND (FY_MONTH, SESSION_ID) IN (${pairSql})`,
      { fy }));
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  if (copied > 0) {
    await assertKey('MONTH_PLAN_DAY_WISE_LIVE',
      { scope: { where: 'TRIM(FY) = TRIM(@fy)', params: { fy } } });
  }
  // The copy brings the AVERAGE_ columns over NULL (the session table has none),
  // so the re-copied months are re-averaged here. Never fails the copy: the
  // button on Day Wise Plan Live can always redo it.
  if (copied > 0) {
    try { await computeDayWiseLiveAverages({ fy, months }); }
    catch (e) { console.error('[day-wise-live] AVERAGE_ refresh failed:', e.message); }
  }
  // Both caches describe what Live reads, and this is exactly when they go stale.
  mpdwSessCache = {};
  mpdwDimsCache.clear();
  return { copied, months };
}

/* ── AVERAGE_ columns on Day Wise Plan Live (db-scripts/487) ─────────────────
   One MERGE per FY: for every store x category x month picked, the AVG of that
   month's day rows, written onto all of those day rows.
     AVERAGE_BGT_STR_SALE_V / _Q = AVG(WITH_STR_FINAL_V / _Q)
     AVERAGE_LYSP_SALE_V         = AVG(LYSP_SALE_V)
     AVERAGE_LYSP_SALE_Q         = AVG(month LYSP_SALE_Q x FINAL_DAY_CONTRI)
     GROWTH_DEGROWTH_SALE_V (per day) = WITH_STR_FINAL_V / AVERAGE_BGT_STR_SALE_V - 1
     GROWTH_DEGROWTH_LYSP   (per day) = LYSP_SALE_V      / AVERAGE_LYSP_SALE_V    - 1
     PRE_POST_POOJA_AVERAGE_BGT_STR_SALE_V (Oct) = AVG(WITH_STR_FINAL_V) of the day's own
         period: 01..20 (Pooja) or 21..end (post-Pooja)
     GROWTH_DEGROWTH_PRE_POST_POOJA (Oct)        = WITH_STR_FINAL_V / that period avg - 1
   The day table stores no LYSP qty, so it is spread from the month plan row the
   day was cut from (same SESSION_ID / FY_MONTH / ST_CD / MAJ_CAT — the key of
   GLD_MONTH_PLAN_RESULT), exactly as Generate spreads LYSP_SALE_V. NULL measures
   count as 0, so a month's average is its total / its number of days.
   Returns 0 (does nothing) when 487 has not been applied. */
async function computeDayWiseLiveAverages({ fy, months }) {
  if (!months.length) return 0;
  if ((await mpdwLiveAvgCols()).length < MPDW_AVG_COLS.length) return 0;
  const LIVE = T('MONTH_PLAN_DAY_WISE_LIVE');
  const monthList = months.join(',');
  return sf.transaction(async (q) => nRows(await q(`
    MERGE INTO ${LIVE} t
    USING (
      SELECT d.FY, d.FY_MONTH, d.ST_CD, d.MAJ_CAT,
             AVG(COALESCE(d.WITH_STR_FINAL_V, 0)) AS A_BV,
             AVG(COALESCE(d.WITH_STR_FINAL_Q, 0)) AS A_BQ,
             AVG(COALESCE(d.LYSP_SALE_V, 0))      AS A_LV,
             AVG(COALESCE(m.LYSP_SALE_Q, 0) * COALESCE(d.FINAL_DAY_CONTRI, 0)) AS A_LQ,
             AVG(IFF(DAY(d.CAL_DATE) <= 20, COALESCE(d.WITH_STR_FINAL_V, 0), NULL)) AS A_PBV,
             AVG(IFF(DAY(d.CAL_DATE) >  20, COALESCE(d.WITH_STR_FINAL_V, 0), NULL)) AS A_PPBV
        FROM ${LIVE} d
        LEFT JOIN ${T('MONTH_PLAN_RESULT')} m
          ON m.SESSION_ID = COALESCE(d.SOURCE_SESSION_ID, d.SESSION_ID) AND m.FY_MONTH = d.FY_MONTH
         AND m.ST_CD = d.ST_CD AND m.MAJ_CAT = d.MAJ_CAT
       WHERE TRIM(d.FY) = TRIM(@fy) AND d.FY_MONTH IN (${monthList})
       GROUP BY d.FY, d.FY_MONTH, d.ST_CD, d.MAJ_CAT
    ) s
       ON t.FY = s.FY AND t.FY_MONTH = s.FY_MONTH AND t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT
    WHEN MATCHED THEN UPDATE SET
      AVERAGE_BGT_STR_SALE_V = s.A_BV, AVERAGE_BGT_STR_SALE_Q = s.A_BQ,
      AVERAGE_LYSP_SALE_V    = s.A_LV, AVERAGE_LYSP_SALE_Q    = s.A_LQ,
      -- per DAY: this day against its month average (488, 489)
      GROWTH_DEGROWTH_SALE_V = IFF(s.A_BV = 0, NULL, COALESCE(t.WITH_STR_FINAL_V, 0) / s.A_BV - 1),
      GROWTH_DEGROWTH_LYSP   = IFF(s.A_LV = 0, NULL, COALESCE(t.LYSP_SALE_V, 0)      / s.A_LV - 1),
      -- October only: the day's own period average, Pooja 01..20 / post-Pooja 21..end (492)
      PRE_POST_POOJA_AVERAGE_BGT_STR_SALE_V = IFF(s.FY_MONTH = 10,
                                                  IFF(DAY(t.CAL_DATE) <= 20, s.A_PBV, s.A_PPBV), NULL),
      -- and the day against that average
      GROWTH_DEGROWTH_PRE_POST_POOJA = IFF(s.FY_MONTH = 10
                                           AND IFF(DAY(t.CAL_DATE) <= 20, s.A_PBV, s.A_PPBV) <> 0,
                                           COALESCE(t.WITH_STR_FINAL_V, 0)
                                             / IFF(DAY(t.CAL_DATE) <= 20, s.A_PBV, s.A_PPBV) - 1, NULL)`, { fy })),
  { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
}

/* POST /month-plan-day-wise-live-averages — the "Compute Averages" button.
   Body: { months: ['2026-27|10', '2026-27|11', ...] } (FY|calendar month, the
   page's month-pill keys). One MERGE per FY, in sequence. */
/* BACKGROUND MODE (20-Nov-2026): a whole FY's MERGE can outlast the proxy in
   front, which left the page spinning after the work had finished. With
   `async: true` the POST answers 202 { job_id } and the page polls
   GET /month-plan-day-wise-live-averages-job/:id — same contract as Generate. */
const mpdwAvgJobs = new Map();
router.get('/month-plan-day-wise-live-averages-job/:id', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    const j = mpdwAvgJobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Averages job not found — the planning service may have restarted. Reload Day Wise Plan Live to check.' });
    res.json({ job_id: req.params.id, status: j.status, started_at: j.startedAt, finished_at: j.finishedAt || null,
      ...(j.status === 'done' ? { result: j.result } : {}),
      ...(j.status === 'error' ? { error: j.error, http_status: j.httpStatus } : {}) });
  }));

router.post('/month-plan-day-wise-live-averages', requirePermission('aks_dw_plan:view'),
  asyncHandler(async (req, res) => {
    if (req.body?.async) {
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;
      for (const [k, j] of mpdwAvgJobs) if ((j.finishedAt || j.startedAt) < cutoff) mpdwAvgJobs.delete(k);
      const id = require('crypto').randomUUID();
      const job = { status: 'running', startedAt: Date.now() };
      mpdwAvgJobs.set(id, job);
      runDayWiseLiveAverages(req.body)
        .then(result => { job.status = 'done'; job.result = result; })
        .catch(e => {
          job.status = 'error'; job.httpStatus = e.httpStatus || 500;
          job.error = e.body?.error || e.message || 'Compute averages failed';
          if (!e.httpStatus) console.error('[day-wise-live-averages job]', id, e);
        })
        .finally(() => { job.finishedAt = Date.now(); });
      return res.status(202).json({ job_id: id, status: 'running' });
    }
    try {
      res.json(await runDayWiseLiveAverages(req.body));
    } catch (e) {
      if (e.httpStatus) return res.status(e.httpStatus).json(e.body);
      throw e;
    }
  }));

async function runDayWiseLiveAverages(body) {
    const raw = Array.isArray(body?.months) ? body.months : parseMulti(body?.months);
    const byFy = new Map();
    for (const k of raw) {
      const [fy, m] = String(k).split('|');
      const mi = parseInt(m, 10);
      if (!/^\d{4}-\d{2}$/.test(String(fy).trim()) || !(mi >= 1 && mi <= 12)) {
        throw dwGenHttpError(400, { error: `Bad month key: ${k}` });
      }
      const f = fy.trim();
      if (!byFy.has(f)) byFy.set(f, []);
      if (!byFy.get(f).includes(mi)) byFy.get(f).push(mi);
    }
    if (!byFy.size) throw dwGenHttpError(400, { error: 'Pick at least one month' });
    if ((await mpdwLiveAvgCols()).length < MPDW_AVG_COLS.length) {
      mpdwAvgColsCache = { at: 0, cols: null };   // re-check next time: 487 may land any moment
      throw dwGenHttpError(503, { error: 'AVERAGE_ columns missing — apply db-scripts/487 first.' });
    }
    let updated = 0;
    for (const [fy, months] of byFy) updated += await computeDayWiseLiveAverages({ fy, months });
    return { ok: true, updated, fys: [...byFy.keys()] };
}
// Read is as wide as the save-log list it decorates — Retail Insights included,
// for the same reason MONTH_RESULT_CFG.aggPerm widens that one. Seeing which
// month is approved is reading, and a page that can read the plan but not its
// approval state would show figures with no way to say whose they are.
const APPROVAL_READ  = requireAny(['aks_pm_saved:view', 'aks_pm_insights:view']);
// Write is its own action (db-scripts/361), not :view and not the vetting
// approver's. Approving changes what Month Plan Live shows to every reader.
const APPROVAL_WRITE = requirePermission('aks_pm_saved:approve');

// FY order, not calendar order: Apr is the first month of 2026-27 and Mar the
// last. FISCAL_MONTH_ORD says the same thing for an unaliased column.
const APPROVAL_ORD = 'IFF(a.FY_MONTH >= 4, a.FY_MONTH - 3, a.FY_MONTH + 9)';

/* GET /month-plan-approval?fy= — the approved session per month.

   LEFT JOIN to the save log, never INNER: an approval whose session has since
   been deleted must still come back, flagged, rather than vanish. The page
   needs the difference between "Oct-26 is not approved" and "Oct-26 was
   approved from a session somebody then deleted" — the first is a month waiting
   for a decision, the second is a decision that lost its plan.

   Answers [] when the table does not exist yet (db-script 360 not applied), via
   selector(). The page treats [] as "nothing approved", which is exactly the
   pre-approval behaviour, so the deploy order of script and code does not
   matter. */
router.get('/month-plan-approval', APPROVAL_READ, asyncHandler(async (req, res) => {
  const fy = String(req.query.fy || '').replace(/'/g, '').trim();
  // SRC_* (db-scripts/582): the snapshot of the source session taken at approve
  // time — what still names "Session #98" once that session is deleted.
  const prov = (await apprProvOn())
    ? `a.SRC_LOG_ID, a.SRC_SAVED_AT, a.SRC_SAVED_BY, a.SRC_ROW_COUNT,
           a.SRC_DELETED_AT, a.SRC_DELETED_BY,`
    : '';
  await selector(res, 'month-plan-approval', async () => upperKeys(await sf.query(`
    SELECT a.FY, a.FY_MONTH, a.SESSION_ID, a.NOTE,
           a.APPROVED_BY, a.APPROVED_AT, ${prov}
           -- Does the approved COPY hold rows for this month? FALSE for an
           -- approval older than db-scripts/413 whose session was deleted before
           -- the backfill (Sep-26, measured 25-Nov-2026): a decision with no
           -- plan, which Live must not draw as an empty grid.
           EXISTS (SELECT 1 FROM ${APPROVED()} p
                    WHERE TRIM(p.FY) = TRIM(a.FY) AND p.FY_MONTH = a.FY_MONTH) AS HAS_ROWS,
           l.ID       AS LOG_ID,
           l.SAVED_AT AS SESSION_SAVED_AT,
           l.SAVED_BY AS SESSION_SAVED_BY,
           l.STATUS   AS SESSION_STATUS,
           IFF(l.SESSION_ID IS NULL, TRUE, FALSE) AS SESSION_MISSING
      FROM ${APPROVAL()} a
      LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = a.SESSION_ID
     ${fy ? 'WHERE TRIM(a.FY) = @fy' : ''}
     ORDER BY a.FY, ${APPROVAL_ORD}`, fy ? { fy } : {})));
}));

/* GET /month-plan-approval-history?fy=&session_id= — the approval journal by
   MONTH, across every session (Approval history panel on Month Plan Saved /
   Live, db-scripts/582).

     current   one row per approved month: the session it is approved from
               (with its save-log number, live or from the snapshot), who / when,
               whether that session still exists, and HAS_ROWS — whether the
               approved copy actually holds a plan for it.
     events    every APPROVE_MONTH / UNAPPROVE_MONTH / DELETE_SESSION in
               MONTH_PLAN_VET_LOG, oldest first, each with its session's number.
               The page derives "approved / replaced #85 → #98 / re-approved /
               removed" from the sequence, so the server does not guess.

   SESSION_NO resolves the save-log ID three ways, best first: the live save
   log, the approval snapshot (SRC_LOG_ID), else NULL — a session deleted
   before 582 has no number left, and the page then shows its short id.
   Read-only; same permission as GET /month-plan-approval. */
// Day Wise Plan users read ?kind=day_wise from Day Wise Saved / Live: their view permission counts too.
router.get('/month-plan-approval-history', requireAny(['aks_pm_saved:view', 'aks_pm_insights:view', 'aks_dw_plan:view']), asyncHandler(async (req, res) => {
  const fy  = String(req.query.fy || '').replace(/'/g, '').trim();
  const sid = String(req.query.session_id || '').replace(/'/g, '').trim();

  /* ?kind=day_wise — Day Wise Plan Live (25-Nov-2026): which day-wise session each
     month is live from (GLD_MONTH_PLAN_DAY_WISE_LIVE carries SESSION_ID on every row)
     and the APPROVE_DAY_WISE / UNAPPROVE_DAY_WISE journal, in the same shape.
     Approving a MONTH also refreshes Day Wise Live; that step is in the month's own
     history, so "approved by / at" here is the newest of either kind of entry.
     Day-wise session ids are not save-log rows: SESSION_NO stays NULL (short id shown). */
  if (String(req.query.kind || '') === 'day_wise') {
    const LIVE = T('MONTH_PLAN_DAY_WISE_LIVE');
    const fyW = fy ? 'AND TRIM(x.FY) = @fy' : '';
    const [events, current] = await Promise.all([
      sf.query(`
        SELECT x.LOG_ID, x.SESSION_ID, TRIM(x.FY) AS FY, x.FY_MONTH,
               IFF(x.ACTION = 'APPROVE_DAY_WISE', 'APPROVE_MONTH', 'UNAPPROVE_MONTH') AS ACTION,
               x.NOTE, x.ACTED_BY, x.ACTED_AT, NULL AS SESSION_NO, FALSE AS SESSION_MISSING
          FROM ${T('MONTH_PLAN_VET_LOG')} x
         WHERE x.ACTION IN ('APPROVE_DAY_WISE', 'UNAPPROVE_DAY_WISE') AND x.FY_MONTH IS NOT NULL ${fyW}
         ORDER BY TRIM(x.FY), IFF(x.FY_MONTH >= 4, x.FY_MONTH - 3, x.FY_MONTH + 9), x.ACTED_AT, x.LOG_ID
         LIMIT 5000`, fy ? { fy } : {}),
      sf.query(`
        SELECT d.FY, d.FY_MONTH, d.SESSION_ID, ev.ACTED_BY AS APPROVED_BY, ev.ACTED_AT AS APPROVED_AT,
               NULL AS SESSION_NO, FALSE AS SESSION_MISSING, TRUE AS HAS_ROWS
          FROM (SELECT DISTINCT TRIM(FY) AS FY, FY_MONTH, SESSION_ID FROM ${LIVE}
                 ${fy ? 'WHERE TRIM(FY) = @fy' : ''}) d
          LEFT JOIN (SELECT TRIM(x.FY) AS FY, x.FY_MONTH, x.ACTED_BY, x.ACTED_AT
                       FROM ${T('MONTH_PLAN_VET_LOG')} x
                      WHERE x.ACTION IN ('APPROVE_DAY_WISE', 'APPROVE_MONTH') AND x.FY_MONTH IS NOT NULL
                    QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(x.FY), x.FY_MONTH ORDER BY x.ACTED_AT DESC) = 1) ev
            ON ev.FY = d.FY AND ev.FY_MONTH = d.FY_MONTH
         ORDER BY d.FY, IFF(d.FY_MONTH >= 4, d.FY_MONTH - 3, d.FY_MONTH + 9)`, fy ? { fy } : {}),
    ]);
    return res.json({ current: upperKeys(current), events: upperKeys(events), truncated: events.length >= 5000 });
  }
  const prov = await apprProvOn();
  const snap = prov
    ? `LEFT JOIN (SELECT SESSION_ID, MAX(SRC_LOG_ID) AS SRC_LOG_ID FROM ${APPROVAL()}
                   WHERE SRC_LOG_ID IS NOT NULL GROUP BY SESSION_ID) s ON s.SESSION_ID = x.SESSION_ID`
    : '';
  const noExpr = prov ? 'COALESCE(l.ID, s.SRC_LOG_ID)' : 'l.ID';
  const where = [
    `x.ACTION IN ('APPROVE_MONTH', 'UNAPPROVE_MONTH', 'DELETE_SESSION')`,
    'x.FY_MONTH IS NOT NULL',
    fy  ? 'TRIM(x.FY) = @fy' : null,
    sid ? 'x.SESSION_ID = @sid' : null,
  ].filter(Boolean).join(' AND ');
  const params = { ...(fy ? { fy } : {}), ...(sid ? { sid } : {}) };

  const [events, current] = await Promise.all([
    sf.query(`
      SELECT x.LOG_ID, x.SESSION_ID, TRIM(x.FY) AS FY, x.FY_MONTH, x.ACTION, x.NOTE,
             x.ACTED_BY, x.ACTED_AT,
             ${noExpr} AS SESSION_NO,
             IFF(l.SESSION_ID IS NULL, TRUE, FALSE) AS SESSION_MISSING
        FROM ${T('MONTH_PLAN_VET_LOG')} x
        LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = x.SESSION_ID
        ${snap}
       WHERE ${where}
       ORDER BY TRIM(x.FY), IFF(x.FY_MONTH >= 4, x.FY_MONTH - 3, x.FY_MONTH + 9), x.ACTED_AT, x.LOG_ID
       LIMIT 5000`, params),
    sf.query(`
      SELECT TRIM(a.FY) AS FY, a.FY_MONTH, a.SESSION_ID, a.NOTE, a.APPROVED_BY, a.APPROVED_AT,
             ${prov ? 'COALESCE(l.ID, a.SRC_LOG_ID)' : 'l.ID'} AS SESSION_NO,
             ${prov ? 'COALESCE(l.SAVED_AT, a.SRC_SAVED_AT)' : 'l.SAVED_AT'} AS SESSION_SAVED_AT,
             ${prov ? 'COALESCE(l.SAVED_BY, a.SRC_SAVED_BY)' : 'l.SAVED_BY'} AS SESSION_SAVED_BY,
             ${prov ? 'a.SRC_DELETED_AT, a.SRC_DELETED_BY,' : ''}
             IFF(l.SESSION_ID IS NULL, TRUE, FALSE) AS SESSION_MISSING,
             EXISTS (SELECT 1 FROM ${APPROVED()} p
                      WHERE TRIM(p.FY) = TRIM(a.FY) AND p.FY_MONTH = a.FY_MONTH) AS HAS_ROWS
        FROM ${APPROVAL()} a
        LEFT JOIN ${T('MONTH_PLAN_SAVE_LOG')} l ON l.SESSION_ID = a.SESSION_ID
       ${fy ? 'WHERE TRIM(a.FY) = @fy' : ''}
       ORDER BY TRIM(a.FY), ${APPROVAL_ORD}`, fy ? { fy } : {}),
  ]);
  res.json({ current: upperKeys(current), events: upperKeys(events), truncated: events.length >= 5000 });
}));

/* GET /month-plan-delete-impact?ids=97,98 — what deleting these save sessions
   would touch, for Month Plan Saved's delete confirmation (db-scripts/582).
     sessions      the save-log rows (ID, FY, months, saved at / by, rows, status)
     current       months whose approved plan comes from them right now
     history       their approve / un-approve journal, newest first
     needs_confirm a delete will be refused (409) without ?confirm_approved=1
     can_confirm   this user holds aks_pm_saved:approve and may confirm it
   Read-only; same permission as the save-log list it sits beside. */
router.get('/month-plan-delete-impact', APPROVAL_READ, asyncHandler(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(x => parseInt(x, 10))
    .filter(n => Number.isFinite(n) && n > 0).slice(0, 100);
  if (!ids.length) return res.status(400).json({ error: 'ids required, e.g. ?ids=97,98' });
  const sessions = upperKeys(await sf.query(`
    SELECT ID, SESSION_ID, FY, MONTHS, SAVED_AT, SAVED_BY, ROW_COUNT, STATUS
      FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE ID IN (${ids.join(',')})
     ORDER BY SAVED_AT DESC`));
  const impact = await sessionApprovalImpact(sessions.map(s => s.SESSION_ID));
  res.json({
    sessions, ...impact,
    needs_confirm: impact.current.length > 0,
    can_confirm: !!req.user?.permissions?.includes('aks_pm_saved:approve'),
  });
}));

/* POST /month-plan-approval — approve one or more months of ONE session.
   body = { session_id, months: [9, 10, ...], note? }

   MERGE, so approving a month a different session already owns REPLACES it.
   That is the whole point: "the plan for Oct-26" is one thing, and a second row
   would make it ambiguous. The replaced session id goes into the journal, so
   "who took Oct-26 off the 03 Sep run" stays answerable.

   THE MONTHS ARE VALIDATED AGAINST THE SESSION. Approving a month this session
   does not contain would produce a row whose join matches nothing — the Live
   page would show the month as approved and then draw an empty grid, which is
   the plausible-wrong-answer failure this module refuses. Rejected by name,
   with the months the session actually holds. */
/* ── Approve-time contribution vetting (db-scripts/448) ──────────────────────
   Month Plan Saved → Approve opens a wizard SEG → DIV → SUB DIV → MAJ CAT per
   month. GET hands it the plan's W/O STR and With STR V / Q at MAJ_CAT grain
   (the browser rolls it up — a few thousand rows, one query) plus any vetting
   saved earlier for those months. POST replaces the vetting of session x months.
   The approval itself is the unchanged POST /month-plan-approval, called by the
   page after this save succeeds. */
const T_VET_CONT = `${sf.SCHEMA.SILVER}.SLV_MONTH_PLAN_VET_CONT`;
const VET_CONT_LEVELS = new Set(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT']);
// Snowflake literal: '' for a quote AND a doubled backslash (a bare one escapes).
const vcLit = v => (v === null || v === undefined ? 'NULL'
  : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
const vcNum = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? 'NULL' : String(Number(v)));
const vcMonths = raw => [...new Set(String(raw ?? '').split(',').map(x => parseInt(x, 10))
  .filter(n => Number.isInteger(n) && n >= 1 && n <= 12))];

// The picked months as { sid, fy, months } — the wizard can span two sessions
// (each FY half has its own SESSION_ID). Query form: "sid:4,5,6;sid2:1,2".
const vcPicksQuery = raw => String(raw || '').split(';').map(part => {
  const [sid, ms] = part.split(':');
  return { sid: String(sid || '').trim().slice(0, 100), months: vcMonths(ms) };
}).filter(x => x.sid && x.months.length);
const vcPickCond = picks => picks.map(x =>
  `(SESSION_ID = ${vcLit(x.sid)} AND FY_MONTH IN (${x.months.join(',')}))`).join(' OR ');
// Same blank handling as the GET below, so keys built here and in the browser agree.
const vcKeyCols = pfx => ['SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT']
  .map(c => `COALESCE(NULLIF(TRIM(${pfx}${c}), ''), '(blank)')`);
// Which plan the wizard reads. Month Plan Live vets the APPROVED copy
// (src=approved, db-scripts/413/537), so the vetting matches the live column
// even if the session was re-saved since; Saved reads the session itself.
const vcPlanTable = src => (src === 'approved' ? T('MONTH_PLAN_APPROVED') : T('MONTH_PLAN_RESULT'));

router.get('/month-plan-vet-cont', APPROVAL_READ, asyncHandler(async (req, res) => {
  const sid = String(req.query.session_id || '').slice(0, 100);
  const months = vcMonths(req.query.months);
  if (!sid || !months.length) return res.status(400).json({ error: 'session_id and months required' });
  const inList = months.join(',');
  const [rows, saved] = await Promise.all([
    sf.query(`
      SELECT FY, FY_MONTH,
             COALESCE(NULLIF(TRIM(SEG), ''), '(blank)')     AS SEG,
             COALESCE(NULLIF(TRIM(DIV_CAT), ''), '(blank)') AS DIV_CAT,
             COALESCE(NULLIF(TRIM(SUB_DIV), ''), '(blank)') AS SUB_DIV,
             COALESCE(NULLIF(TRIM(MAJ_CAT), ''), '(blank)') AS MAJ_CAT,
             SUM(COALESCE(WO_STR_FINAL_V, 0))   AS WO_V,
             SUM(COALESCE(WO_STR_FINAL_Q, 0))   AS WO_Q,
             SUM(COALESCE(WITH_STR_FINAL_V, 0)) AS WITH_V,
             SUM(COALESCE(WITH_STR_FINAL_Q, 0)) AS WITH_Q
        FROM ${vcPlanTable(req.query.src)}
       WHERE SESSION_ID = @sid AND FY_MONTH IN (${inList})
       GROUP BY 1, 2, 3, 4, 5, 6
       ORDER BY 2, 3, 4, 5, 6`, { sid }),
    // STORE rows are fetched per MAJ_CAT by /month-plan-vet-cont/stores — a
    // session x month holds ~3 lakh of them.
    sf.query(`
      SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_CONT_PCT, SAVED_BY, SAVED_AT
        FROM ${T_VET_CONT}
       WHERE SESSION_ID = @sid AND FY_MONTH IN (${inList}) AND VET_LEVEL <> 'STORE'`, { sid }),
  ]);
  res.json({ session_id: sid, months, rows, saved });
}));

// One MAJ_CAT's stores, summed over the picked months, plus the store vetting %
// saved earlier (the same % is stored in every month).
router.get('/month-plan-vet-cont/stores', APPROVAL_READ, asyncHandler(async (req, res) => {
  const picks = vcPicksQuery(req.query.picks);
  const path = ['seg', 'div', 'sub', 'maj'].map(k => String(req.query[k] ?? ''));
  if (!picks.length || path.some(x => !x)) {
    return res.status(400).json({ error: 'picks and seg, div, sub, maj required' });
  }
  const kc = vcKeyCols('');
  const pathCond = kc.map((c, i) => `${c} = ${vcLit(path[i])}`).join(' AND ');
  const mkey = path.join('|');
  const [rows, saved] = await Promise.all([
    sf.query(`
      SELECT ST_CD, MAX(ST_NM) AS ST_NM,
             SUM(COALESCE(WO_STR_FINAL_V, 0))   AS WO_V,
             SUM(COALESCE(WO_STR_FINAL_Q, 0))   AS WO_Q,
             SUM(COALESCE(WITH_STR_FINAL_V, 0)) AS WITH_V,
             SUM(COALESCE(WITH_STR_FINAL_Q, 0)) AS WITH_Q
        FROM ${vcPlanTable(req.query.src)}
       WHERE (${vcPickCond(picks)}) AND ${pathCond}
       GROUP BY ST_CD
       ORDER BY WO_V DESC`),
    sf.query(`
      SELECT ST_CD, ANY_VALUE(VET_CONT_PCT) AS VET_CONT_PCT
        FROM ${T_VET_CONT}
       WHERE (${vcPickCond(picks)}) AND VET_LEVEL = 'STORE' AND PARENT_KEY = ${vcLit(mkey)}
       GROUP BY ST_CD`),
  ]);
  res.json({ maj_key: mkey, rows, saved });
}));

// Many MAJ_CATs at once (STORE step "select all" → Export / Open in Excel, and
// Save carrying forward store % saved earlier). Body:
//   { picks: "sid:4,5;sid2:1", maj_keys: ["SEG|DIV|SUB|MAJ", ...] | null (= all),
//     saved_only: bool }
// rows  = store sums over the picked months (omitted when saved_only)
// saved = STORE vetting % saved earlier: { PARENT_KEY, ST_CD, VET_CONT_PCT }
router.post('/month-plan-vet-cont/stores-bulk', APPROVAL_READ, asyncHandler(async (req, res) => {
  const picks = vcPicksQuery(req.body?.picks);
  if (!picks.length) return res.status(400).json({ error: 'picks required' });
  const keys = Array.isArray(req.body?.maj_keys) ? req.body.maj_keys.map(String).slice(0, 5000) : null;
  const [kSeg, kDiv, kSub, kMaj] = vcKeyCols('');
  const keyExpr = `${kSeg} || '|' || ${kDiv} || '|' || ${kSub} || '|' || ${kMaj}`;
  const keyCond = keys ? (keys.length ? `AND ${keyExpr} IN (${keys.map(vcLit).join(',')})` : 'AND FALSE') : '';
  const savedCond = keys ? (keys.length ? `AND PARENT_KEY IN (${keys.map(vcLit).join(',')})` : 'AND FALSE') : '';
  /* with_months (Export with the month split, V-0073 ALGO SHEET): each row also
     carries its plan W/O STR V per picked month (WOM_0..WOM_n, picks order), and
     store_months gives every store's plan W/O STR V per picked month over ALL its
     MAJ CATs — the shape the sheet spreads the vetted total with:
       REV month = vetted store x MAJ CAT total x store month / store period total */
  const withMonths = !!req.body?.with_months && !req.body?.saved_only;
  const mList = picks.flatMap(x => x.months.map(m => ({ sid: x.sid, m })));
  const monthCols = withMonths
    ? mList.map((x, i) => `,
             SUM(IFF(SESSION_ID = ${vcLit(x.sid)} AND FY_MONTH = ${x.m}, COALESCE(WO_STR_FINAL_V, 0), 0)) AS WOM_${i}`).join('')
    : '';
  const [rows, saved, storeMonths] = await Promise.all([
    req.body?.saved_only ? Promise.resolve([]) : sf.query(`
      SELECT ${kSeg} AS SEG, ${kDiv} AS DIV_CAT, ${kSub} AS SUB_DIV, ${kMaj} AS MAJ_CAT,
             ST_CD, MAX(ST_NM) AS ST_NM,
             SUM(COALESCE(WO_STR_FINAL_V, 0))   AS WO_V,
             SUM(COALESCE(WO_STR_FINAL_Q, 0))   AS WO_Q,
             SUM(COALESCE(WITH_STR_FINAL_V, 0)) AS WITH_V,
             SUM(COALESCE(WITH_STR_FINAL_Q, 0)) AS WITH_Q${monthCols}
        FROM ${vcPlanTable(req.body?.src)}
       WHERE (${vcPickCond(picks)}) ${keyCond}
       GROUP BY 1, 2, 3, 4, ST_CD
       ORDER BY 1, 2, 3, 4, WO_V DESC`),
    sf.query(`
      SELECT PARENT_KEY, ST_CD, ANY_VALUE(VET_CONT_PCT) AS VET_CONT_PCT
        FROM ${T_VET_CONT}
       WHERE (${vcPickCond(picks)}) AND VET_LEVEL = 'STORE' ${savedCond}
       GROUP BY PARENT_KEY, ST_CD`),
    withMonths ? sf.query(`
      SELECT ST_CD${mList.map((x, i) => `,
             SUM(IFF(SESSION_ID = ${vcLit(x.sid)} AND FY_MONTH = ${x.m}, COALESCE(WO_STR_FINAL_V, 0), 0)) AS WOM_${i}`).join('')}
        FROM ${vcPlanTable(req.body?.src)}
       WHERE (${vcPickCond(picks)})
       GROUP BY ST_CD`) : Promise.resolve(null),
  ]);
  res.json({ rows, saved, ...(withMonths ? { months: mList, store_months: storeMonths } : {}) });
}));

/* Save / split — the browser sends the vetting %:
     picks  [{ session_id, fy, months }]
     cont   [{ level SEG|DIV|SUB_DIV|MAJ_CAT, scope_key, bgt_pct, vet_pct, vet_wo_v }]
            (vet_wo_v = the MAJ_CAT's vetted W/O STR V over all picked months)
     stores [{ maj_key, st_cd, vet_pct }] — ONLY for MAJ_CATs whose stores were
            edited (all stores of that MAJ_CAT); the others take the BGT share.
   STORE x MAJ_CAT vetted period total (J)
     W/O STR  = MAJ_CAT vetted W/O STR V x store %
     With STR = plan With x (that / plan W/O); W/O = 0 with a % -> vetted W/O;
                With-only rows (W/O = 0) -> plan With x MAJ_CAT factor
   MONTH SPLIT (operator, 10-Oct-2026 — replaces the V-0073 store-shape split):
   Store x Category balancing, 2-way IPF / RAS (utils/rasMonthSplit.js), so
     Σ store x month  = the store's plan for the month   (W/O STR)
     Σ category total = its vetted total J
   A row's own month total may differ from its J — value moves between stores
   inside a category. With STR runs the same balancing on its own plan months;
   its vetted grand total differs from plan, so its store-month targets are
   scaled by ΣJ/ΣI (category totals stay exact). Q follows V at the plan's ASP
   (vetted Q = plan Q x vetted V / plan V — decision 03-Nov-2026). SEG..MAJ_CAT
   month rows = sums of the STORE month rows. */
const vcParsePicks = (picksIn) => {
  const picks = [];
  for (const x of picksIn) {
    const sid = String(x?.session_id || '').slice(0, 100);
    const fy = String(x?.fy || '').trim().slice(0, 10);
    const months = vcMonths((x?.months || []).join(','));
    if (!sid || !/^\d{4}-\d{2}$/.test(fy) || !months.length) return null;
    picks.push({ sid, fy, months });
  }
  return picks;
};

// The plan rows of the picked months, vetted and RAS-balanced, in memory.
async function vetSplitCompute(picks, contIn, storesIn, src) {
  const { rasMonthSplit } = require('../../utils/rasMonthSplit');
  const mList = picks.flatMap(x => x.months.map(m => ({ sid: x.sid, fy: x.fy, m })));
  const K = mList.length;
  const mIdx = new Map(mList.map((x, i) => [`${x.sid}#${x.m}`, i]));
  const [kSeg, kDiv, kSub, kMaj] = vcKeyCols('');
  // one row per store x MAJ_CAT; month values in growable arrays
  const rowOf = new Map();
  const R = [];                         // { st, nm, seg, div, sub, maj, mkey, wo[], woq[], wi[], wiq[] }
  await sf.stream(`
    SELECT SESSION_ID AS SID, FY_MONTH AS FM, ST_CD, MAX(ST_NM) AS ST_NM,
           ${kSeg} AS SEG, ${kDiv} AS DIV_CAT, ${kSub} AS SUB_DIV, ${kMaj} AS MAJ_CAT,
           SUM(COALESCE(WO_STR_FINAL_V, 0))   AS WO_V,  SUM(COALESCE(WO_STR_FINAL_Q, 0))   AS WO_Q,
           SUM(COALESCE(WITH_STR_FINAL_V, 0)) AS WITH_V, SUM(COALESCE(WITH_STR_FINAL_Q, 0)) AS WITH_Q
      FROM ${vcPlanTable(src)}
     WHERE (${vcPickCond(picks)})
     GROUP BY SESSION_ID, FY_MONTH, ST_CD, 5, 6, 7, 8`, {}, (r) => {
    const mkey = [r.SEG, r.DIV_CAT, r.SUB_DIV, r.MAJ_CAT].join('|');
    const key = `${r.ST_CD}\u0001${mkey}`;
    let x = rowOf.get(key);
    if (!x) {
      x = { st: r.ST_CD, nm: r.ST_NM, seg: r.SEG, div: r.DIV_CAT, sub: r.SUB_DIV, maj: r.MAJ_CAT, mkey,
            wo: new Array(K).fill(0), woq: new Array(K).fill(0), wi: new Array(K).fill(0), wiq: new Array(K).fill(0) };
      rowOf.set(key, x); R.push(x);
    }
    const m = mIdx.get(`${r.SID}#${Number(r.FM)}`);
    if (m === undefined) return;
    x.wo[m] += Number(r.WO_V) || 0; x.woq[m] += Number(r.WO_Q) || 0;
    x.wi[m] += Number(r.WITH_V) || 0; x.wiq[m] += Number(r.WITH_Q) || 0;
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  // period totals, MAJ_CAT totals, the vetting % and J per row
  const n = R.length;
  const sumA = a => a.reduce((s, v) => s + v, 0);
  const mt = new Map();                 // mkey -> { wo, n }
  for (const x of R) {
    x.WO = sumA(x.wo); x.WI = sumA(x.wi);
    const t = mt.get(x.mkey) || { wo: 0, n: 0 }; t.wo += x.WO; t.n += 1; mt.set(x.mkey, t);
  }
  const contMaj = new Map(contIn.filter(c => c?.level === 'MAJ_CAT').map(c => [String(c.scope_key), Number(c.vet_wo_v)]));
  const ovr = new Map();                // mkey -> Map(st -> pct)
  for (const o of storesIn) {
    if (!ovr.has(String(o.maj_key))) ovr.set(String(o.maj_key), new Map());
    ovr.get(String(o.maj_key)).set(String(o.st_cd), Number(o.vet_pct) || 0);
  }
  for (const x of R) {
    const t = mt.get(x.mkey);
    x.bgt = t.wo ? x.WO / t.wo : 1 / t.n;
    const ov = ovr.get(x.mkey);
    x.pct = ov ? (ov.get(x.st) ?? 0) : x.bgt;
    const cv = contMaj.get(x.mkey);
    const mvwo = Number.isFinite(cv) ? cv : t.wo;
    x.vt = mvwo * x.pct;
    x.vwt = x.WO ? x.WI * x.vt / x.WO : (x.vt > 0 ? x.vt : x.WI * (t.wo ? mvwo / t.wo : 1));
  }

  // integer indexes for the balancing
  const stIdx = new Map(), catIdx = new Map();
  const store = new Int32Array(n), cat = new Int32Array(n);
  const planWo = new Float64Array(n * K), planWi = new Float64Array(n * K);
  const Jwo = new Float64Array(n), Jwi = new Float64Array(n);
  R.forEach((x, i) => {
    if (!stIdx.has(x.st)) stIdx.set(x.st, stIdx.size);
    if (!catIdx.has(x.mkey)) catIdx.set(x.mkey, catIdx.size);
    store[i] = stIdx.get(x.st); cat[i] = catIdx.get(x.mkey);
    for (let m = 0; m < K; m++) { planWo[i * K + m] = x.wo[m]; planWi[i * K + m] = x.wi[m]; }
    Jwo[i] = Math.max(x.vt, 0); Jwi[i] = Math.max(x.vwt, 0);
  });
  const t0 = Date.now();
  const wo = rasMonthSplit({ n, K, store, cat, plan: planWo, J: Jwo, nStore: stIdx.size, nCat: catIdx.size, scale: 'category' });
  const wi = rasMonthSplit({ n, K, store, cat, plan: planWi, J: Jwi, nStore: stIdx.size, nCat: catIdx.size, scale: 'store' });
  const ms = Date.now() - t0;
  const stNames = [...stIdx.keys()], catNames = [...catIdx.keys()];
  const named = rep => ({ ...rep,
    infeasibleStore: rep.infeasibleStore.slice(0, 50).map(z => ({ ...z, store: stNames[z.store], month: mList[z.month] })),
    infeasibleCat: rep.infeasibleCat.slice(0, 50).map(z => ({ ...z, cat: catNames[z.cat] })) });
  const report = { rows: n, stores: stIdx.size, cats: catIdx.size, months: K, ms, wo: named(wo.report), with: named(wi.report) };
  console.log(`[aks vet-cont] RAS split ${n} rows x ${K} months in ${ms}ms — W/O ${wo.report.rounds} rounds gap ${wo.report.maxGap.toFixed(3)}, `
    + `With ${wi.report.rounds} rounds gap ${wi.report.maxGap.toFixed(3)}, negatives ${wo.report.negatives + wi.report.negatives}`
    + (wo.report.warnings.length || wi.report.warnings.length ? ` — ${[...wo.report.warnings, ...wi.report.warnings].join('; ')}` : ''));
  return { R, K, mList, outWo: wo.out, outWi: wi.out, report };
}

/* ── Month Plan LIVE vetting rounds (db-scripts/537) ────────────────────────
   The wizard's Save with src=approved is one ROUND over its session x months.
   vcFlowCheck decides what the Save means (utils/vetContFlow.decideSave) and
   refuses before any write; vcFlowRecord writes the round after the vetting
   rows landed. Approve / Assigned to me / the trail are in monthPlanVetFlow.js. */
const VC_ROUND       = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_ROUND`;
const VC_ROUND_MONTH = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_ROUND_MONTH`;
const VC_EVENT       = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_EVENT`;

async function vcFlowCheck(picks, user, assignedTo) {
  const fy = picks[0].fy;
  if (picks.some(p => p.fy !== fy)) return { error: 'Vet one financial year at a time', status: 400 };
  // (a) every picked month must still be approved FROM THIS SESSION — a stale
  // Live tab must not vet a plan that is no longer the live one.
  const months = [...new Set(picks.flatMap(p => p.months))];
  const appr = new Map((await sf.query(
    `SELECT FY_MONTH, SESSION_ID FROM ${T('MONTH_PLAN_APPROVAL')}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy }))
    .map(r => [Number(r.FY_MONTH), String(r.SESSION_ID).trim()]));
  for (const p of picks) for (const m of p.months) {
    if (appr.get(m) !== p.sid) {
      return { error: `Month ${m} of ${fy} is no longer approved from this session — reload Month Plan Live` };
    }
  }
  // (b) the live rounds already covering any of these session x months
  const liveRows = await vcLiveRounds(picks);
  const overlapping = [...new Map(liveRows.map(r => [r.ROUND_ID, r])).values()];
  // (c) what this Save means
  const d = vetFlow.decideSave({ user, assignedTo: assignedTo ? String(assignedTo).slice(0, 100) : null, overlapping });
  if (d.error) return { error: d.error, status: /Pick who|yourself/.test(d.error) ? 400 : 409 };
  if (d.mode === 'RECHECK') {
    // (d) a recheck saves exactly the round's months — the split couples them
    const own = await sf.query(`SELECT SESSION_ID, FY_MONTH FROM ${VC_ROUND_MONTH} WHERE ROUND_ID = @r`, { r: d.roundId });
    const a = new Set(own.map(r => `${String(r.SESSION_ID).trim()}#${Number(r.FY_MONTH)}`));
    const b = new Set(picks.flatMap(p => p.months.map(m => `${p.sid}#${m}`)));
    if (a.size !== b.size || [...a].some(k => !b.has(k))) {
      return { error: 'A recheck must save the same months the vetter sent — open it from Assigned to me' };
    }
    return { ...d, fy };
  }
  // (e) re-vetting part of an approved round would drop the rest of it
  const keys = new Set(picks.flatMap(p => p.months.map(m => `${p.sid}#${m}`)));
  const left = vetFlow.uncoveredMonths(liveRows, keys);
  if (left.length) {
    return { error: `An approved vetting also covers month${left.length === 1 ? '' : 's'} ${left.join(', ')} - `
                  + 'vet those months together with these' };
  }
  // (f) the assignee must hold aks_pm_saved:approve
  const ok = await vetFlow.listApprovers(String(assignedTo));
  if (!ok.length) return { error: `${assignedTo} does not have approval rights`, status: 400 };
  // (g) CLAIM the months now, before the slow split + bulk load: a second Save
  // of them is refused while this one runs (decideSave: SAVING). The approved
  // rounds this replaces are superseded here too - if the save then fails,
  // the months show live, never numbers nobody rechecked under an approval.
  const roundId = vetFlow.newRoundId();
  const vals = picks.flatMap(p => p.months.map(m => `(${vcLit(roundId)}, ${vcLit(p.sid)}, ${vcLit(p.fy)}, ${m})`));
  await sf.transaction(async (q) => {
    await q(`INSERT INTO ${VC_ROUND} (ROUND_ID, FY, STATUS, VETTED_BY, CREATED_AT, ASSIGNED_TO, ASSIGNED_TO_NAME, UPDATED_AT)
             SELECT @r, @fy, '${vetFlow.SAVING}', @by, CURRENT_TIMESTAMP(), @to, @toName, CURRENT_TIMESTAMP()`,
      { r: roundId, fy, by: user, to: ok[0].username, toName: ok[0].full_name });
    await q(`INSERT INTO ${VC_ROUND_MONTH} (ROUND_ID, SESSION_ID, FY, FY_MONTH) VALUES ${vals.join(',')}`);
    if (d.supersede.length) {
      await q(`UPDATE ${VC_ROUND} SET STATUS = '${vetFlow.SUPERSEDED}', UPDATED_AT = CURRENT_TIMESTAMP()
                WHERE ROUND_ID IN (${d.supersede.map(vcLit).join(',')})`);
    }
  });
  // Lost a race with another claim made in the same instant? Then back out.
  const rival = (await vcLiveRounds(picks)).filter(r => r.ROUND_ID !== roundId
    && (r.STATUS === vetFlow.SAVING || r.STATUS === vetFlow.PENDING));
  if (rival.length) {
    await vcFlowAbort(roundId);
    return { error: 'Someone else saved a vetting for these months at the same moment - reload and try again' };
  }
  return { ...d, fy, roundId, assignedTo: ok[0].username, assignedToName: ok[0].full_name };
}

/* Round-months of every round that still governs any of these session x months
   (all months of those rounds, for the partial-overlap check). Not governing:
   SUPERSEDED, a SAVING claim older than SAVING_TTL_MIN, and a month approved
   again since the round was created (its vetting no longer shows). */
async function vcLiveRounds(picks) {
  return upperKeys(await sf.query(`
    SELECT f.ROUND_ID, f.STATUS, f.VETTED_BY, f.ASSIGNED_TO, f.ASSIGNED_TO_NAME, m.SESSION_ID, m.FY_MONTH
      FROM ${VC_ROUND_MONTH} m
      JOIN ${VC_ROUND} f ON f.ROUND_ID = m.ROUND_ID
      LEFT JOIN ${T('MONTH_PLAN_APPROVAL')} a ON TRIM(a.FY) = TRIM(m.FY) AND a.FY_MONTH = m.FY_MONTH
     WHERE f.STATUS <> '${vetFlow.SUPERSEDED}'
       AND (f.STATUS <> '${vetFlow.SAVING}' OR f.CREATED_AT > DATEADD(minute, -${vetFlow.SAVING_TTL_MIN}, CURRENT_TIMESTAMP()))
       AND (f.STATUS = '${vetFlow.SAVING}'
            OR (TRIM(a.SESSION_ID) = TRIM(m.SESSION_ID) AND a.APPROVED_AT <= f.CREATED_AT))
       AND f.ROUND_ID IN (SELECT ROUND_ID FROM ${VC_ROUND_MONTH} WHERE ${vcPickCond(picks)})`));
}

async function vcFlowAbort(roundId) {
  await sf.query(`DELETE FROM ${VC_ROUND_MONTH} WHERE ROUND_ID = @r`, { r: roundId }).catch(() => {});
  await sf.query(`DELETE FROM ${VC_ROUND} WHERE ROUND_ID = @r AND STATUS = '${vetFlow.SAVING}'`, { r: roundId }).catch(() => {});
}

async function vcFlowRecord(flow, picks, user) {
  const byName = await vetFlow.nameOf(user);
  const roundId = flow.roundId;
  if (flow.mode === 'NEW') {
    // The claim made in vcFlowCheck becomes the round. CREATED_AT moves to now
    // so the vetting counts from when its numbers actually landed.
    await sf.transaction(async (q) => {
      await q(`UPDATE ${VC_ROUND} SET STATUS = '${vetFlow.PENDING}', CREATED_AT = CURRENT_TIMESTAMP(),
                      ASSIGNED_AT = CURRENT_TIMESTAMP(), UPDATED_AT = CURRENT_TIMESTAMP()
                WHERE ROUND_ID = @r AND STATUS = '${vetFlow.SAVING}'`, { r: roundId });
      await q(`INSERT INTO ${VC_EVENT} (ROUND_ID, ACTION, ACTED_BY, ACTED_BY_NAME, ASSIGNED_TO, ASSIGNED_TO_NAME)
               SELECT @r, 'VET_SAVE', @by, @byName, @to, @toName`,
        { r: roundId, by: user, byName, to: flow.assignedTo, toName: flow.assignedToName });
    });
  } else {
    await sf.query(`UPDATE ${VC_ROUND} SET UPDATED_AT = CURRENT_TIMESTAMP() WHERE ROUND_ID = @r`, { r: roundId });
    await sf.query(`INSERT INTO ${VC_EVENT} (ROUND_ID, ACTION, ACTED_BY, ACTED_BY_NAME)
                    SELECT @r, 'RECHECK_SAVE', @by, @byName`, { r: roundId, by: user, byName });
  }
  // and the shared vetting journal, one line per session
  for (const p of picks) {
    await vetLog({ sessionId: p.sid, fy: p.fy, action: flow.mode === 'NEW' ? 'VET_CONT_SAVE' : 'VET_CONT_RECHECK',
                   note: `${roundId} months ${p.months.join(',')}`, by: user });
  }
  return { roundId, mode: flow.mode };
}

const vcBadBody = (req) => {
  const picks = vcParsePicks(Array.isArray(req.body?.picks) ? req.body.picks : []);
  if (!picks) return { error: 'each pick needs session_id, fy (YYYY-YY) and months' };
  const contIn = Array.isArray(req.body?.cont) ? req.body.cont : [];
  if (!picks.length || !contIn.length) return { error: 'picks and cont required' };
  for (const c of contIn) if (!VET_CONT_LEVELS.has(c?.level)) return { error: `bad level ${c?.level}` };
  return { picks, contIn, storesIn: Array.isArray(req.body?.stores) ? req.body.stores : [],
           src: req.body?.src === 'approved' ? 'approved' : undefined };
};

// POST /month-plan-vet-cont/split — the same split Save writes, without saving:
// the STORE sheet export's REV month columns. Body = Save's + maj_keys (rows
// returned only for those; the balancing always runs over every MAJ_CAT).
router.post('/month-plan-vet-cont/split', APPROVAL_READ, asyncHandler(async (req, res) => {
  const b = vcBadBody(req);
  if (b.error) return res.status(400).json({ error: b.error });
  const keys = Array.isArray(req.body?.maj_keys) ? new Set(req.body.maj_keys.map(String)) : null;
  const { R, K, mList, outWo, outWi, report } = await vetSplitCompute(b.picks, b.contIn, b.storesIn, b.src);
  const r4 = v => Math.round(v * 1e4) / 1e4;
  const rows = [];
  R.forEach((x, i) => {
    if (keys && !keys.has(x.mkey)) return;
    rows.push([x.mkey, x.st, x.nm, x.bgt, x.pct, r4(x.WO), r4(x.vt), r4(sumQ(x.woq)), r4(x.WI), r4(x.vwt), r4(sumQ(x.wiq)),
      x.wo.map(r4), Array.from(outWo.subarray(i * K, i * K + K), r4),
      x.wi.map(r4), Array.from(outWi.subarray(i * K, i * K + K), r4)]);
  });
  res.json({ months: mList.map(x => ({ sid: x.sid, fy: x.fy, m: x.m })), rows, report });
}));
const sumQ = a => a.reduce((s, v) => s + v, 0);

router.post('/month-plan-vet-cont', APPROVAL_WRITE, asyncHandler(async (req, res) => {
  const b = vcBadBody(req);
  if (b.error) return res.status(400).json({ error: b.error });
  const { picks, contIn, storesIn, src } = b;
  const user = req.user?.username || 'system';
  // Month Plan Live: the save is a vetting ROUND (vet -> recheck -> approve).
  // Every check runs BEFORE anything is written.
  if (src !== 'approved' && vetFlow.rawSaveBlocked(await vcLiveRounds(picks))) {
    // the old Saved-page save must not overwrite numbers a Live round owns
    return res.status(409).json({ error: 'These months are vetted on Month Plan Live - vet them there' });
  }
  const flow = src === 'approved' ? await vcFlowCheck(picks, user, req.body?.assigned_to) : null;
  if (flow?.error) return res.status(flow.status || 409).json({ error: flow.error });
  try {
  const { R, K, mList, outWo, outWi, report } = await vetSplitCompute(picks, contIn, storesIn, src);
  const wh = { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' };

  // 1. STORE month rows — computed here, bulk-loaded (replacing the picked scope).
  const cols = ['SESSION_ID', 'FY', 'FY_MONTH', 'VET_LEVEL', 'SCOPE_KEY', 'PARENT_KEY', 'SEG', 'DIV_CAT', 'SUB_DIV',
    'MAJ_CAT', 'ST_CD', 'ST_NM', 'BGT_CONT_PCT', 'VET_CONT_PCT', 'WO_STR_V', 'WO_STR_Q', 'WITH_STR_V', 'WITH_STR_Q',
    'VET_WO_STR_V', 'VET_WO_STR_Q', 'VET_WITH_STR_V', 'VET_WITH_STR_Q', 'SAVED_BY'];
  function* storeRows() {
    for (let i = 0; i < R.length; i++) {
      const x = R[i];
      for (let m = 0; m < K; m++) {
        const vwo = outWo[i * K + m], vwi = outWi[i * K + m];
        if (!x.wo[m] && !x.woq[m] && !x.wi[m] && !x.wiq[m] && Math.abs(vwo) < 1e-9 && Math.abs(vwi) < 1e-9) continue;
        const mm = mList[m];
        yield [mm.sid, mm.fy, mm.m, 'STORE', `${x.mkey}|${x.st}`, x.mkey, x.seg, x.div, x.sub, x.maj, x.st, x.nm,
          x.bgt, x.pct, x.wo[m], x.woq[m], x.wi[m], x.wiq[m],
          // vetted Q follows vetted V at the plan's ASP (03-Nov-2026)
          vwo, vetQ(x.woq[m], x.wo[m], vwo), vwi, vetQ(x.wiq[m], x.wi[m], vwi), user];
      }
    }
  }
  const pickCond = vcPickCond(picks);
  await sf.bulkLoad({ table: T_VET_CONT, columns: cols, rows: storeRows(), deleteWhere: `(${pickCond})`, ...wh });

  // 2. SEG..MAJ_CAT month rows = sums of the STORE month rows just written.
  const contVals = contIn.map(c =>
    `(${vcLit(c.level)}, ${vcLit(c.scope_key)}, ${vcNum(c.bgt_pct)}, ${vcNum(c.vet_pct)})`);
  const sums = `SUM(WO_V) AS WO_V, SUM(WO_Q) AS WO_Q, SUM(WITH_V) AS WITH_V, SUM(WITH_Q) AS WITH_Q,
                SUM(VET_WO_V) AS VET_WO_V, SUM(VET_WO_Q) AS VET_WO_Q, SUM(VET_WITH_V) AS VET_WITH_V, SUM(VET_WITH_Q) AS VET_WITH_Q`;
  const upper = (lvl, key, parent, cols4) => {
    const shown = cols4.map(c => c || 'NULL::VARCHAR').join(', ');
    const grp = cols4.filter(Boolean).join(', ');
    return `
      SELECT s2.SID, s2.FY, s2.FM, '${lvl}', ${key}, ${parent}, ${shown}, NULL::VARCHAR, NULL::VARCHAR,
             c.BGT, c.VET, ${sums}, ${vcLit(user)}
        FROM s2 LEFT JOIN cont c ON c.LVL = '${lvl}' AND c.KEY = ${key}
       GROUP BY s2.SID, s2.FY, s2.FM, ${key}, ${parent}, ${grp}, c.BGT, c.VET`;
  };
  const sql = `
    INSERT INTO ${T_VET_CONT}
      (SESSION_ID, FY, FY_MONTH, VET_LEVEL, SCOPE_KEY, PARENT_KEY, SEG, DIV_CAT, SUB_DIV, MAJ_CAT, ST_CD, ST_NM,
       BGT_CONT_PCT, VET_CONT_PCT, WO_STR_V, WO_STR_Q, WITH_STR_V, WITH_STR_Q,
       VET_WO_STR_V, VET_WO_STR_Q, VET_WITH_STR_V, VET_WITH_STR_Q, SAVED_BY)
    WITH cont AS (SELECT column1 AS LVL, column2 AS KEY, column3::FLOAT AS BGT, column4::FLOAT AS VET
                    FROM VALUES ${contVals.join(',')}),
    s2 AS (SELECT SESSION_ID AS SID, FY, FY_MONTH AS FM, PARENT_KEY AS MKEY, SEG, DIV_CAT, SUB_DIV, MAJ_CAT,
                  WO_STR_V AS WO_V, WO_STR_Q AS WO_Q, WITH_STR_V AS WITH_V, WITH_STR_Q AS WITH_Q,
                  VET_WO_STR_V AS VET_WO_V, VET_WITH_STR_V AS VET_WITH_V,
                  VET_WO_STR_Q AS VET_WO_Q, VET_WITH_STR_Q AS VET_WITH_Q
             FROM ${T_VET_CONT} WHERE (${pickCond}) AND VET_LEVEL = 'STORE')
    ${upper('MAJ_CAT', 's2.MKEY', "s2.SEG || '|' || s2.DIV_CAT || '|' || s2.SUB_DIV", ['s2.SEG', 's2.DIV_CAT', 's2.SUB_DIV', 's2.MAJ_CAT'])}
    UNION ALL ${upper('SUB_DIV', "s2.SEG || '|' || s2.DIV_CAT || '|' || s2.SUB_DIV", "s2.SEG || '|' || s2.DIV_CAT", ['s2.SEG', 's2.DIV_CAT', 's2.SUB_DIV', null])}
    UNION ALL ${upper('DIV', "s2.SEG || '|' || s2.DIV_CAT", 's2.SEG', ['s2.SEG', 's2.DIV_CAT', null, null])}
    UNION ALL ${upper('SEG', 's2.SEG', "''", ['s2.SEG', null, null, null])}`;
  let n = 0;
  try {
    await sf.transaction(async (q) => {
      await q(`DELETE FROM ${T_VET_CONT} WHERE (${pickCond}) AND VET_LEVEL <> 'STORE'`);
      await q(sql);
      const r = await q(`SELECT COUNT(*) AS N FROM ${T_VET_CONT} WHERE ${pickCond}`);
      n = Number((r?.rows || r)?.[0]?.N ?? 0);
    }, wh);
  } catch (err) {
    // the STORE rows landed but the levels above did not: leave nothing half-saved
    await sf.query(`DELETE FROM ${T_VET_CONT} WHERE ${pickCond}`, {}, wh).catch(() => {});
    throw err;
  }
  console.log(`[aks vet-cont] ${user} saved ${n} rows (${picks.map(x => `${x.sid}:${x.months}`).join(' ')})`);
  const round = flow ? await vcFlowRecord(flow, picks, user) : null;
  res.json({ ok: true, rows: n, split: report, ...(round ? { round_id: round.roundId, mode: round.mode } : {}) });
  } catch (err) {
    if (flow?.mode === 'NEW') await vcFlowAbort(flow.roundId);   // release the claim
    throw err;
  }
}));

router.post('/month-plan-approval', APPROVAL_WRITE, asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const note      = String(req.body?.note || '').slice(0, 500) || null;
  const user      = req.user?.username || 'unknown';
  const months    = [...new Set(toInts(
    Array.isArray(req.body?.months) ? req.body.months : parseMulti(req.body?.months)))];

  if (!sessionId)     return res.status(400).json({ error: 'session_id required' });
  if (!months.length) return res.status(400).json({ error: 'months array required' });

  const log = await sf.queryOne(
    `SELECT SESSION_ID, FY, MONTHS FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  if (!log) return res.status(404).json({ error: 'Saved session not found' });
  const fy = String(log.FY || '').trim();

  const owned = new Set(toInts(String(log.MONTHS || '').split(',')));
  const alien = months.filter(m => !owned.has(m));
  if (alien.length) {
    return res.status(400).json({
      error: `This session does not contain month${alien.length === 1 ? '' : 's'} `
           + `${alien.join(', ')} — approving ${alien.length === 1 ? 'it' : 'them'} would `
           + 'point the Live page at a session with no rows for that month. '
           + `The session covers: ${[...owned].join(', ') || 'no months'}.`,
      months: alien, session_months: [...owned],
    });
  }

  // What each month was approved from BEFORE this write, for the journal. Read
  // first because the MERGE overwrites it.
  const prior = new Map((await sf.query(
    `SELECT FY_MONTH, SESSION_ID FROM ${APPROVAL()}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy }))
    .map(r => [Number(r.FY_MONTH), r.SESSION_ID]));

  // THE COPY (db-scripts/413). Month Plan Live reads GLD_MONTH_PLAN_APPROVED,
  // not the saved session, so the approved plan no longer moves when that
  // session is re-saved, vetted or deleted. Same month approved again REPLACES
  // its rows: DELETE (FY, FY_MONTH) + INSERT in one transaction, so a reader
  // never sees the month empty or doubled. Done BEFORE the pointer MERGE: if
  // the table is missing the approval fails whole instead of pointing Live at
  // rows that were never copied.
  const copied = await copyApprovedMonths({ fy, sessionId, months, by: user });
  // Day Wise Plan Live is NOT touched here (user, 27-Nov-2026). It used to be
  // refreshed from this session, which deleted the month from Live whenever the
  // newly approved session had no day-wise generated yet (24-Nov and 27-Nov:
  // every month approval blanked it and it was re-approved by hand). Day Wise
  // Live now changes only when a day-wise plan is generated for an approved
  // session (runDayWiseGenerate) or approved on Day Wise Saved Plan
  // (/month-plan-day-wise-live-approve). Unapproving a month still clears it.
  const dayWise = { copied: 0 };

  // One MERGE for the batch. The VALUES list is built from months already
  // parsed to integers by toInts(), so there is nothing in it a caller shapes.
  const src = months.map(m => `(${m})`).join(', ');
  const merged = nRows(await sf.query(`
    MERGE INTO ${APPROVAL()} t
    USING (SELECT COLUMN1 AS FY_MONTH FROM VALUES ${src}) s
       ON TRIM(t.FY) = @fy AND t.FY_MONTH = s.FY_MONTH
    WHEN MATCHED THEN UPDATE SET
      t.SESSION_ID = @sid, t.NOTE = @note,
      t.APPROVED_BY = @by, t.APPROVED_AT = CURRENT_TIMESTAMP()
    WHEN NOT MATCHED THEN INSERT (FY, FY_MONTH, SESSION_ID, NOTE, APPROVED_BY, APPROVED_AT)
    VALUES (@fy, s.FY_MONTH, @sid, @note, @by, CURRENT_TIMESTAMP())`,
    { fy, sid: sessionId, note, by: user }));

  // Provenance snapshot (db-scripts/582): copy the session's handle onto the
  // approval now, while the save-log row exists. A re-approval clears any
  // SRC_DELETED_* left by a previous source. Non-fatal: the approval itself
  // has already landed, and a missing snapshot only costs the label.
  if (await apprProvOn()) {
    await sf.query(`
      UPDATE ${APPROVAL()} a
         SET SRC_LOG_ID = l.ID, SRC_SAVED_AT = l.SAVED_AT, SRC_SAVED_BY = l.SAVED_BY,
             SRC_ROW_COUNT = l.ROW_COUNT, SRC_DELETED_AT = NULL, SRC_DELETED_BY = NULL
        FROM ${T('MONTH_PLAN_SAVE_LOG')} l
       WHERE l.SESSION_ID = @sid AND a.SESSION_ID = @sid
         AND TRIM(a.FY) = @fy AND a.FY_MONTH IN (${months.join(',')})`,
      { fy, sid: sessionId })
      .catch(e => console.error('[aks approval] provenance snapshot failed:', e?.message || e));
  }

  // The key is asserted, not enforced — Snowflake accepts UNIQUE without
  // honouring it. Two rows for one month is the failure that would make the
  // Live page pick a session silently, so it is checked at the write.
  await assertKey('MONTH_PLAN_APPROVAL');
  await assertKey('MONTH_PLAN_APPROVED');

  for (const m of months) {
    const from = prior.get(m);
    await vetLog({
      sessionId, fy, action: 'APPROVE_MONTH', month: m,
      note: (from && from !== sessionId)
        ? `month approved — replaces ${from}${note ? ` · ${note}` : ''}`
        : (note || 'month approved for Month Plan Live'),
      by: user,
    });
  }

  res.json({ ok: true, approved: months.length, merged, copied, day_wise_rows: dayWise.copied,
             fy, session_id: sessionId });
}));

/* DELETE /month-plan-approval — remove the approval on one or more months.
   body = { fy, months: [9, 10, ...] }

   Keyed on the MONTH, not on a session: the caller is saying "Oct-26 is no
   longer decided", and which session it happened to be approved from is a
   detail this route reads for the journal rather than a thing to match on.
   Those months fall back to the newest-save rule on the next read. */
router.delete('/month-plan-approval', APPROVAL_WRITE, asyncHandler(async (req, res) => {
  const fy     = String(req.body?.fy || '').replace(/'/g, '').trim();
  const user   = req.user?.username || 'unknown';
  const months = [...new Set(toInts(
    Array.isArray(req.body?.months) ? req.body.months : parseMulti(req.body?.months)))];

  if (!fy)            return res.status(400).json({ error: 'fy required' });
  if (!months.length) return res.status(400).json({ error: 'months array required' });

  // Read before the delete: the journal entry names the session that WAS
  // approved, which is the only record of it once the row is gone.
  const gone = await sf.query(
    `SELECT FY_MONTH, SESSION_ID FROM ${APPROVAL()}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy });

  // The copied rows go with the approval: an un-approved month is absent from
  // Month Plan Live, not left showing its last approved plan.
  const removed = await sf.transaction(async (q) => {
    await q(`DELETE FROM ${APPROVED()}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy });
    // Day Wise Plan Live too: an un-approved month has no day-wise plan there.
    await q(`DELETE FROM ${T('MONTH_PLAN_DAY_WISE_LIVE')}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy });
    return nRows(await q(`DELETE FROM ${APPROVAL()}
      WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy }));
  });

  mpdwSessCache = {};
  mpdwDimsCache.clear();

  for (const r of gone) {
    await vetLog({
      sessionId: r.SESSION_ID, fy, action: 'UNAPPROVE_MONTH', month: Number(r.FY_MONTH),
      note: 'month approval removed — it falls back to the newest save', by: user,
    });
  }

  res.json({ ok: true, removed, months });
}));

/* ── Day Wise Saved Plan: approve a session's DAY rows into Live ────────────
   POST   /month-plan-day-wise-live-approve  { session_id, fy, months:[…] }
   DELETE /month-plan-day-wise-live-approve  { fy, months:[…] }

   The day-grain twin of /month-plan-approval, for the Day Wise Saved Plan page.
   Approving a MONTH already refreshes Day Wise Plan Live from that month's
   session; this lets a planner put a session's day distribution live on its
   own — after re-generating it, or from a different session — without touching
   the approved month plan.

   No new table: GLD_MONTH_PLAN_DAY_WISE_LIVE carries SESSION_ID on every row,
   so "which session is live for Oct-26" is read straight off it
   (/month-plan-day-wise-sessions?src=live). The journal entry goes to the
   vetting log like the month approval's does.

   Refuses months the session has not generated, or generated with no values:
   refreshDayWiseLive would otherwise empty that month in Live. Same permission
   as approving a month — both change what every Live reader sees. */
router.post('/month-plan-day-wise-live-approve', APPROVAL_WRITE, asyncHandler(async (req, res) => {
  const sid    = String(req.body?.session_id || '').replace(/'/g, '').trim();
  const fy     = String(req.body?.fy || '').replace(/'/g, '').trim();
  const user   = req.user?.username || 'unknown';
  const months = [...new Set(toInts(
    Array.isArray(req.body?.months) ? req.body.months : parseMulti(req.body?.months)))]
    .filter(m => m >= 1 && m <= 12);

  if (!sid)           return res.status(400).json({ error: 'session_id required' });
  if (!/^\d{4}-\d{2}$/.test(fy)) return res.status(400).json({ error: 'fy required (e.g. 2026-27)' });
  if (!months.length) return res.status(400).json({ error: 'months array required' });

  const have = await sf.query(`
    SELECT FY_MONTH, COUNT(*) AS ROWS_N, COUNT(FINAL_DAY_CONTRI) AS WITH_VALUES
      FROM ${T('MONTH_PLAN_DAY_WISE')}
     WHERE (SESSION_ID = @sid OR SOURCE_SESSION_ID = @sid)   -- db-scripts/515
       AND TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})
     GROUP BY FY_MONTH`, { sid, fy });
  const ok = new Set(have.filter(r => Number(r.WITH_VALUES) > 0).map(r => Number(r.FY_MONTH)));
  const missing = months.filter(m => !ok.has(m));
  if (missing.length) {
    return res.status(400).json({
      error: `Session has no day-wise values for month(s) ${missing.join(', ')} — generate them first.`,
      missing,
    });
  }

  const { copied } = await refreshDayWiseLive({ fy, sessionId: sid, months });

  for (const m of months) {
    await vetLog({
      sessionId: sid, fy, action: 'APPROVE_DAY_WISE', month: m,
      note: 'day-wise plan approved into Day Wise Plan Live', by: user,
    });
  }
  res.json({ ok: true, copied, months, fy, session_id: sid });
}));

router.delete('/month-plan-day-wise-live-approve', APPROVAL_WRITE, asyncHandler(async (req, res) => {
  const fy     = String(req.body?.fy || '').replace(/'/g, '').trim();
  const user   = req.user?.username || 'unknown';
  const months = [...new Set(toInts(
    Array.isArray(req.body?.months) ? req.body.months : parseMulti(req.body?.months)))]
    .filter(m => m >= 1 && m <= 12);

  if (!/^\d{4}-\d{2}$/.test(fy)) return res.status(400).json({ error: 'fy required (e.g. 2026-27)' });
  if (!months.length) return res.status(400).json({ error: 'months array required' });

  const LIVE = T('MONTH_PLAN_DAY_WISE_LIVE');
  // Read first: the journal names the session that WAS live.
  const gone = await sf.query(`
    SELECT DISTINCT FY_MONTH, SESSION_ID FROM ${LIVE}
     WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy });
  const removed = await sf.transaction(async (q) => nRows(await q(`
    DELETE FROM ${LIVE} WHERE TRIM(FY) = @fy AND FY_MONTH IN (${months.join(',')})`, { fy })),
  { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  mpdwSessCache = {};
  mpdwDimsCache.clear();

  for (const r of gone) {
    await vetLog({
      sessionId: r.SESSION_ID, fy, action: 'UNAPPROVE_DAY_WISE', month: Number(r.FY_MONTH),
      note: 'day-wise plan removed from Day Wise Plan Live', by: user,
    });
  }
  res.json({ ok: true, removed, months, fy });
}));

/* ============================================================================
   GROUPS J and P — plan result report families           (7 + 8 = 15 endpoints)
   ============================================================================
   Grid, filter dropdowns, drill aggregates, custom view and pivot, for the
   monthly and weekly plan results. The original states the weekly family
   "mirrors" the monthly one; where they genuinely differ, the difference is real
   and preserved:

     * Monthly joins STORE_MONTH_DISP for the BGT_DISP_FIX / DISP_QTY /
       BGT_DISP_AREA columns and the SMD_DISP_VALUE metric. The weekly result has
       no MONTH_YEAR to join on, so it has none of those.
     * Monthly carries B*_LYSP_STK_Q/V, AVG_MIX_*, MONTH_NAME / MONTH_YEAR.
       Weekly carries WEEK_LABEL.
     * Monthly agg exposes DISP_VALUE_SUM (from the display budget) as well as
       DISP_QTY_SUM; weekly has only DISP_QTY_SUM.
   ------------------------------------------------------------------------- */

// The STORE_MONTH_DISP join, monthly only. MAJCAT — not MAJ_CAT — is the real
// column name on the display table, and it is preserved in Silver (P1 conforms
// values, never column names).
// MONTH_YEAR is compared upper-cased: Silver stores it as NOV-2026, the plan
// result as Nov-2026, and Snowflake string equality is case-sensitive — the
// plain equality matched 0 rows, so every DISP / FIX column came back blank.
const SMD_JOIN = `LEFT JOIN ${ST_MTH_DISP} smd
  ON smd.ST_CD = r.ST_CD AND smd.MAJCAT = r.MAJ_CAT AND UPPER(smd.MONTH_YEAR) = UPPER(r.MONTH_YEAR)`;

const MPR_FILTERABLE = {
  ST_CD: 'r.ST_CD', ST_NM: 'r.ST_NM', MAJ_CAT: 'r.MAJ_CAT', SEG: 'r.SEG',
  DIV_CAT: 'r.DIV_CAT', SUB_DIV: 'r.SUB_DIV', STORE_STATUS: 'r.STORE_STATUS',
};
// Fiscal-calendar month rank: the FY runs Apr → Mar but FY_MONTH is a CALENDAR
// number (Sep = 9), so ORDER BY FY_MONTH lists Jan-27 / Feb-27 / Mar-27 ahead of
// Apr-26. Every month sequence the user sees has to order by this instead.
// Mirrors fyMonthOrder() in frontend/src/lib/fiscalMonths.js.
const FY_MONTH_RANK = `CASE WHEN r.FY_MONTH >= 4 THEN r.FY_MONTH - 4 ELSE r.FY_MONTH + 9 END`;
const MPR_SORTABLE = {
  ...MPR_FILTERABLE,
  FY_MONTH: FY_MONTH_RANK, WITH_STR_FINAL_V: 'r.WITH_STR_FINAL_V', LYSP_SALE_V: 'r.LYSP_SALE_V',
  BGT_DISP_FIX: 'smd.BGT_DISP_FIX', BGT_DISP_QTY: 'smd.DISP_QTY', BGT_DISP_AREA: 'smd.BGT_DISP_AREA',
  // The other three WO STR / W/ STR finals. WITH_STR_FINAL_V was sortable long
  // before its three siblings because it is the Detail grid's headline column;
  // the Live tab shows all four side by side, so all four must sort.
  WO_STR_FINAL_V: 'r.WO_STR_FINAL_V', WO_STR_FINAL_Q: 'r.WO_STR_FINAL_Q',
  WITH_STR_FINAL_Q: 'r.WITH_STR_FINAL_Q',
};
const WPR_FILTERABLE = { ...MPR_FILTERABLE };
const WPR_SORTABLE = {
  ...WPR_FILTERABLE,
  FY_WEEK: 'r.FY_WEEK', WITH_STR_FINAL_V: 'r.WITH_STR_FINAL_V', LYSP_SALE_V: 'r.LYSP_SALE_V',
};

/** Dim/metric whitelists for the custom + pivot views. */
const CUSTOM_DIM_LABEL = {
  SEG: 'Segment', DIV_CAT: 'Division', SUB_DIV: 'Sub Division', MAJ_CAT: 'Category',
  ST_CD: 'Store Code', ST_NM: 'Store Name', STORE_STATUS: 'Status', STATE: 'State',
  FY: 'FY', FY_MONTH: 'Month No', MONTH_YEAR: 'Month-Year', FY_WEEK: 'Week No',
  WEEK_LABEL: 'Week', SSN: 'Season', REF_GRP_NEW: 'Ref Grp New', REF_GRP_OLD: 'Ref Grp Old',
  STAT: 'STAT', REV_SSN: 'REV SSN',
};
const CUSTOM_METRIC_LABEL = {
  B1_LYSP_QTY: 'B1 LYSP Qty', B1_LYSP_VAL: 'B1 LYSP Val', REV_B1_ACT_QTY: 'REV B1 Act Qty',
  B1_ACT_QTY: 'B1 Act Qty', B1_ACT_VAL: 'B1 Act Val', B1_ACT_GM: 'B1 Act GM', B1_INTERNAL_GR: 'B1 Internal GR',
  B2_LYSP_QTY: 'B2 LYSP Qty', B2_LYSP_VAL: 'B2 LYSP Val', REV_B2_ACT_QTY: 'REV B2 Act Qty',
  B2_ACT_QTY: 'B2 Act Qty', B2_ACT_VAL: 'B2 Act Val', B2_ACT_GM: 'B2 Act GM', B2_INTERNAL_GR: 'B2 Internal GR',
  B3_LYSP_QTY: 'B3 LYSP Qty', B3_LYSP_VAL: 'B3 LYSP Val', REV_B3_ACT_QTY: 'REV B3 Act Qty',
  B3_ACT_QTY: 'B3 Act Qty', B3_ACT_VAL: 'B3 Act Val', B3_ACT_GM: 'B3 Act GM', B3_INTERNAL_GR: 'B3 Internal GR',
  B4_LYSP_QTY: 'B4 LYSP Qty', B4_LYSP_VAL: 'B4 LYSP Val', REV_B4_ACT_QTY: 'REV B4 Act Qty',
  B4_ACT_QTY: 'B4 Act Qty', B4_ACT_VAL: 'B4 Act Val', B4_ACT_GM: 'B4 Act GM', B4_INTERNAL_GR: 'B4 Internal GR',
  REV_LYSP_QTY2: 'REV LYSP QTY-2', REV_LYSP_QTY1: 'REV LYSP QTY-1',
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Value', LYSP_GM_VAL: 'LYSP GM',
  BGT_RXL: 'BGT RXL', LYSP_RXL: 'LYSP RXL', MIN_RXL_GR_QTY: 'Min RXL GR% Qty',
  MIN_LYSP_QTY: 'Min LYSP Qty', MIN_LYSP_VAL: 'Min LYSP Val',
  B1_GR_PCT_QTY: 'B1 GR% QTY', B2_GR_PCT_QTY: 'B2 GR% QTY', B3_GR_PCT_QTY: 'B3 GR% QTY', B4_GR_PCT_QTY: 'B4 GR% QTY',
  B1_GR_PCT_VAL: 'B1 GR% VAL', B2_GR_PCT_VAL: 'B2 GR% VAL', B3_GR_PCT_VAL: 'B3 GR% VAL', B4_GR_PCT_VAL: 'B4 GR% VAL',
  B1_SALE_Q: 'B1 Sale-Q', B2_SALE_Q: 'B2 Sale-Q', B3_SALE_Q: 'B3 Sale-Q', B4_SALE_Q: 'B4 Sale-Q',
  PLAN_QTY: 'Plan Qty', PLAN_VAL: 'Plan Val', DISP_VALUE: 'DISP QTY', SMD_DISP_VALUE: 'Disp Val', BGT_DISP_FIX: 'FIX',
  BGT_SALE_AVG_QTY: 'BGT Sale Avg Qty', BGT_SALE_AVG_VAL: 'BGT Sale Avg Val',
  SALE_WITH_STR_Q: 'Sale W/ Str Q', SALE_WITH_STR_V: 'Sale W/ Str V',
  INTIAL_SALE_Q: 'Initial Sale Q', INTIAL_SALE_V: 'Initial Sale V',
  RETAIL_FINAL_V: 'Retail Final V', RETAIL_FINAL_Q: 'Retail Final Q',
  WO_STR_FINAL_V: 'WO STR Final V', WO_STR_FINAL_Q: 'WO STR Final Q',
  WITH_STR_FINAL_Q: 'W/ STR Final Q', WITH_STR_FINAL_V: 'W/ STR Final V',
  AREA: 'Area', PSF: 'PSF',
  // the pivot-only columns (MONTH_PIVOT_METRIC_CFG), headed as the grid heads them
  ASP: 'ASP', MIN_LYSP_VAL_QTY: 'Min LYSP Val QTY', LISTING: 'LISTING',
  AVG_MIX_VAL: 'AVG MIX VAL', AVG_MIX_CNT_PCT: 'AVG MIX CNT%',
  BGT_W_CONT_PCT: 'BGT W CONT%', INT_LYSM_W_CONT_PCT: 'INT LYSM W CONT%', LYSM_W_CONT_PCT: 'LYSM W CONT%',
  W_SALES: 'W-SALES', SALE_VAL_WITH_WINTER: 'SALE VAL WITH WINTER',
  WO_STR_ACP: 'WO STR ACP', WO_STR_REV_ASP: 'WO STR REV-ASP', WO_STR_GM_PCT: 'WO STR GM%', WO_STR_REV_QTY: 'WO STR REV-QTY',
  WITH_STR_ACP: 'With STR ACP', WITH_STR_REV_ASP: 'With STR REV-ASP', WITH_STR_GM_PCT: 'With STR GM%', WITH_STR_REV_QTY: 'With STR REV-QTY',
  STR_SALE_DIV: 'STR Sale Divisor', STR_SALE_Q: 'STR Sale Q', STR_SALE_V: 'STR Sale V',
  BGT_DISP_FIX: 'BGT DISP FIX', BGT_DISP_QTY: 'BGT DISP QTY', BGT_DISP_AREA: 'BGT DISP AREA',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Value', LYSM_GM_VAL: 'LYSM GM',
  REV_LYSM_QTY1: 'REV LYSM QTY-1', REV_LYSM_QTY2: 'REV LYSM QTY-2',
  ...Object.fromEntries([1, 2, 3, 4].flatMap(n => [
    [`B${n}_GR_PCT`, `B${n} GR%`], [`B${n}_VAL_GR_PCT`, `B${n} VAL GR%`],
    [`B${n}_MAJCAT_OWN_GR`, `B${n} ST-MAJ_CAT OWN GR`], [`B${n}_MAJCAT_PEER_GR`, `B${n} AVG MAJ_CAT GR`],
    [`B${n}_ST_MAJCAT_GR_PCT`, `B${n} ST-MAJ_CAT GR`], [`B${n}_SUBDIV_ACT_VAL`, `B${n}-ACT-SUB DIV`],
    [`B${n}_SUBDIV_LYSP_VAL`, `B${n}-LYSP-SUB DIV`], [`B${n}_SUBDIV_OWN_GR`, `B${n} SUB_DIV-SSN OWN GR`],
    [`B${n}_SUBDIV_PEER_GR`, `B${n} AVG SUB_DIV-SSN GR`], [`B${n}_ST_SUBDIV_SSN_GR_PCT`, `B${n} ST-SUB_DIV-SSN GR`],
  ])),
};
const customLabelOf = k => CUSTOM_DIM_LABEL[k] || CUSTOM_METRIC_LABEL[k] || k;

// Metrics common to both grains, all on the result row.
// Month Plan Live vetted columns (db-scripts/537). They exist only in the
// approved+vetted view, so a request without src=approved never selects them.
const VET_METRICS = ['VET_WO_STR_FINAL_V', 'VET_WO_STR_FINAL_Q', 'VET_WITH_STR_FINAL_V', 'VET_WITH_STR_FINAL_Q'];
const VET_METRIC_SET = new Set(VET_METRICS);
/* Live reads the vetted view only while it is USABLE. It is missing until
   db-scripts/537 is applied, and any later ADD COLUMN on the approved table
   breaks it until the view is re-created (its r.* list is frozen). Probed at
   start and every 5 minutes; while unusable Live reads the plain approved
   table, exactly as before, just without the Vetted columns. */
const VET_VIEW = `${sf.SCHEMA.GOLD}.VW_MONTH_PLAN_APPROVED_VET`;
let vetViewReady = false, vetViewProbedAt = 0;
async function probeVetView() {
  vetViewProbedAt = Date.now();
  try { await sf.query(`SELECT * FROM ${VET_VIEW} LIMIT 0`); vetViewReady = true; }
  catch (e) {
    if (vetViewReady) console.error('[aks vet-view] unusable, Live falls back to the approved table:', e?.message || e);
    vetViewReady = false;
  }
}
const maybeProbeVetView = () => {
  if (Date.now() - vetViewProbedAt > 5 * 60 * 1000) probeVetView().catch(() => {});
};
if (!process.env.NODE_TEST_CONTEXT) setTimeout(maybeProbeVetView, 0).unref?.();
const vetColsLive = q => q?.src === 'approved' && (maybeProbeVetView(), vetViewReady);
const vetMetricOk = (k, q) => !VET_METRIC_SET.has(k) || vetColsLive(q);
const vetRowSelect = q => (vetColsLive(q)
  ? `,
           ${VET_METRICS.map(k => `r.${k}`).join(', ')}, r.VET_ROUND_ID, r.VET_STATUS` : '');

const PLAN_METRIC_BASE = Object.fromEntries([
  'B1_LYSP_QTY', 'B1_LYSP_VAL', 'REV_B1_ACT_QTY', 'B1_ACT_QTY', 'B1_ACT_VAL', 'B1_ACT_GM', 'B1_INTERNAL_GR',
  'B2_LYSP_QTY', 'B2_LYSP_VAL', 'REV_B2_ACT_QTY', 'B2_ACT_QTY', 'B2_ACT_VAL', 'B2_ACT_GM', 'B2_INTERNAL_GR',
  'B3_LYSP_QTY', 'B3_LYSP_VAL', 'REV_B3_ACT_QTY', 'B3_ACT_QTY', 'B3_ACT_VAL', 'B3_ACT_GM', 'B3_INTERNAL_GR',
  'B4_LYSP_QTY', 'B4_LYSP_VAL', 'REV_B4_ACT_QTY', 'B4_ACT_QTY', 'B4_ACT_VAL', 'B4_ACT_GM', 'B4_INTERNAL_GR',
  'REV_LYSP_QTY2', 'REV_LYSP_QTY1', 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL',
  'BGT_RXL', 'LYSP_RXL', 'MIN_RXL_GR_QTY', 'MIN_LYSP_QTY', 'MIN_LYSP_VAL',
  'B1_SALE_Q', 'B2_SALE_Q', 'B3_SALE_Q', 'B4_SALE_Q',
  'PLAN_QTY', 'PLAN_VAL', 'DISP_VALUE',
  'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL', 'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
  'INTIAL_SALE_Q', 'INTIAL_SALE_V', 'RETAIL_FINAL_V', 'RETAIL_FINAL_Q',
  'WO_STR_FINAL_V', 'WO_STR_FINAL_Q', 'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V',
  'STR_SALE_DIV', 'STR_SALE_Q', 'STR_SALE_V',
  'AREA', 'PSF',
].map(k => [k, `r.${k}`]));

const MONTH_DIM_CFG = {
  SEG:          { expr: `COALESCE(r.SEG,'')`,          maxOnly: false },
  DIV_CAT:      { expr: `COALESCE(r.DIV_CAT,'')`,      maxOnly: false },
  SUB_DIV:      { expr: `COALESCE(r.SUB_DIV,'')`,      maxOnly: false },
  MAJ_CAT:      { expr: `r.MAJ_CAT`,                   maxOnly: false },
  ST_CD:        { expr: `r.ST_CD`,                     maxOnly: false },
  ST_NM:        { expr: `r.ST_NM`,                     maxOnly: true  },
  STORE_STATUS: { expr: `COALESCE(r.STORE_STATUS,'')`, maxOnly: false },
  STATE:        { expr: `COALESCE(r.STATE,'')`,        maxOnly: false },
  FY:           { expr: `r.FY`,                        maxOnly: false },
  FY_MONTH:     { expr: `r.FY_MONTH`,                  maxOnly: false },
  MONTH_YEAR:   { expr: `COALESCE(r.MONTH_YEAR,'')`,   maxOnly: false },
  SSN:          { expr: `COALESCE(r.SSN,'')`,          maxOnly: false },
  REF_GRP_NEW:  { expr: `r.REF_GRP_NEW`,               maxOnly: false },
  REF_GRP_OLD:  { expr: `r.REF_GRP_OLD`,               maxOnly: false },
  // grid Identity / STAT columns, as pivot rows too (03-Nov-2026)
  STAT:         { expr: `COALESCE(r.STAT,'')`,         maxOnly: false },
  REV_SSN:      { expr: `COALESCE(r.REV_SSN,'')`,      maxOnly: false },
};
// LYSM is monthly only (GLD_WEEK_PLAN_RESULT has no LYSM columns). Without it here
// the page's LYSM measures were dropped from the pivot SQL and showed blank.
const MONTH_METRIC_CFG = {
  ...PLAN_METRIC_BASE,
  ...Object.fromEntries(['LYSM_SALE_Q', 'LYSM_SALE_V', 'LYSM_GM_VAL', 'REV_LYSM_QTY1', 'REV_LYSM_QTY2']
    .map(k => [k, `r.${k}`])),
  // Bn GR% QTY — monthly only (db-scripts/544; the week table has no such column)
  ...Object.fromEntries([1, 2, 3, 4].map(n => [`B${n}_GR_PCT_QTY`, `r.B${n}_GR_PCT_QTY`])),
  ...Object.fromEntries([1, 2, 3, 4].map(n => [`B${n}_GR_PCT_VAL`, `r.B${n}_GR_PCT_VAL`])),
  SMD_DISP_VALUE: 'smd.DISP_VALUE',
  BGT_DISP_FIX: 'smd.BGT_DISP_FIX',     // Store Month Disp fixtures (FIX)
  // Month Plan Live only (VW_MONTH_PLAN_APPROVED_VET, db-scripts/537):
  // the vetted plan beside the live one. Dropped on Saved by vetMetricOk.
  ...Object.fromEntries(VET_METRICS.map(k => [k, `r.${k}`])),
};

/* PIVOT: EVERY GRID COLUMN (user 03-Nov-2026 — "why not show all columns in pivot").
   MONTH_METRIC_CFG is a hand-picked subset (it also feeds the Custom view), and the
   pivot can only SUM, so GR% / PSF / Winter shares / ACP were either missing or —
   B*_INTERNAL_GR, PSF — summed into nonsense. The pivot reads this map instead:
   a string is summed per month cell as before; a function (cond) => SQL is the
   column's own roll-up over the rows of that cell, the same rules as the Detail
   grid's Group by (monthResultGroupedSelect): ratios of sums, weighted prices,
   and per-row values (peer GR, divisor) shown only when the cell holds one row. */
const pvIn  = (c, e) => `CASE WHEN ${c} THEN ${e} END`;
const pvSum = (c, e) => `SUM(${pvIn(c, `COALESCE(${e}, 0)`)})`;
const pvRatio = (num, den, minus1 = false) => c =>
  `IFF(COALESCE(${pvSum(c, den)}, 0) = 0, ${minus1 ? '0' : 'NULL'}, ${pvSum(c, num)} / ${pvSum(c, den)}${minus1 ? ' - 1' : ''})`;
const pvSingle = e => c => `IFF(COUNT(${pvIn(c, '1')}) = 1, MAX(${pvIn(c, e)}), NULL)`;
const pvAvg    = e => c => `AVG(${pvIn(c, e)})`;
const MONTH_PIVOT_METRIC_CFG = (() => {
  const m = { ...MONTH_METRIC_CFG };
  m.ASP = c => `COALESCE(SUM(${pvIn(c, 'r.ASP * r.PLAN_QTY')}) / NULLIF(SUM(${pvIn(c, 'IFF(r.ASP IS NULL, 0, r.PLAN_QTY)')}), 0), AVG(${pvIn(c, 'r.ASP')}))`;
  for (const n of [1, 2, 3, 4]) {
    m[`B${n}_GR_PCT`]     = pvRatio(`r.B${n}_ACT_QTY`, `r.B${n}_LYSP_QTY`, true);
    m[`B${n}_VAL_GR_PCT`] = pvRatio(`r.B${n}_ACT_VAL`, `r.B${n}_LYSP_VAL`, true);
    for (const k of ['MAJCAT_OWN_GR', 'ST_MAJCAT_GR_PCT', 'SUBDIV_OWN_GR', 'ST_SUBDIV_SSN_GR_PCT', 'INTERNAL_GR'])
      m[`B${n}_${k}`] = pvRatio('r.LYSP_SALE_V', `r.B${n}_LYSP_VAL`);
    m[`B${n}_MAJCAT_PEER_GR`] = pvSingle(`r.B${n}_MAJCAT_PEER_GR`);
    m[`B${n}_SUBDIV_PEER_GR`] = pvSingle(`r.B${n}_SUBDIV_PEER_GR`);
    m[`B${n}_SUBDIV_ACT_VAL`]  = `r.B${n}_LYSP_VAL / 100000`;
    m[`B${n}_SUBDIV_LYSP_VAL`] = 'r.LYSP_SALE_V / 100000';
  }
  for (const k of ['MIN_LYSP_VAL_QTY', 'W_SALES', 'SALE_VAL_WITH_WINTER']) m[k] = `r.${k}`;
  // = MPR_LISTING (declared further down, so inlined here: 1 = APP, or GM with DISP-QTY > 0)
  m.LISTING = `IFF(UPPER(r.SEG) = 'APP' OR (UPPER(r.SEG) = 'GM' AND COALESCE(r.DISP_VALUE, 0) > 0), 1, 0)`;
  m.AVG_MIX_VAL = pvAvg('r.AVG_MIX_VAL');
  m.AVG_MIX_CNT_PCT = pvAvg('r.AVG_MIX_CNT_PCT');
  m.BGT_W_CONT_PCT      = pvRatio(`IFF(r.REV_SSN = 'W', r.RETAIL_FINAL_V, 0)`, 'r.RETAIL_FINAL_V');
  m.INT_LYSM_W_CONT_PCT = pvRatio(`IFF(r.REV_SSN = 'W', r.LYSM_SALE_V, 0)`, 'r.LYSM_SALE_V');
  m.LYSM_W_CONT_PCT = pvSingle('r.LYSM_W_CONT_PCT');
  m.STR_SALE_DIV    = pvSingle('r.STR_SALE_DIV');
  m.PSF = c => `IFF(COALESCE(${pvSum(c, 'r.AREA')}, 0) = 0, NULL, ${pvSum(c, 'r.WITH_STR_FINAL_V')} / ${pvSum(c, 'r.AREA')} / 30)`;
  for (const b of ['WO_STR', 'WITH_STR']) {
    const q    = `IFF(r.${b}_ACP IS NULL, NULL, r.${b}_FINAL_Q)`;
    const acp  = c => `SUM(${pvIn(c, `r.${b}_ACP * ${q}`)}) / NULLIF(SUM(${pvIn(c, q)}), 0)`;
    const rasp = c => `SUM(${pvIn(c, `${q} * r.ASP`)}) / NULLIF(SUM(${pvIn(c, `r.${b}_REV_QTY`)}), 0)`;
    m[`${b}_ACP`]     = acp;
    m[`${b}_REV_ASP`] = rasp;
    m[`${b}_GM_PCT`]  = c => `${rasp(c)} / NULLIF(${acp(c)}, 0) - 1`;
    m[`${b}_REV_QTY`] = `r.${b}_REV_QTY`;
  }
  // the display budget (STORE_MONTH_DISP), as the Summary grid shows it
  m.BGT_DISP_FIX = 'smd.BGT_DISP_FIX'; m.BGT_DISP_QTY = 'smd.DISP_QTY'; m.BGT_DISP_AREA = 'smd.BGT_DISP_AREA';
  return m;
})();
// One pivot cell: a summed column, or the column's own roll-up (see above).
const pivotCellSql = (def, cond) => (typeof def === 'function'
  ? def(cond) : `SUM(CASE WHEN ${cond} THEN COALESCE(${def},0) ELSE 0 END)`);
const pivotDefText = def => (typeof def === 'function' ? def('TRUE') : def);

const WEEK_DIM_CFG = {
  ...Object.fromEntries(Object.entries(MONTH_DIM_CFG)
    .filter(([k]) => !['FY_MONTH', 'MONTH_YEAR', 'STAT', 'REV_SSN'].includes(k))),
  FY_WEEK:    { expr: `r.FY_WEEK`,                  maxOnly: false },
  WEEK_LABEL: { expr: `COALESCE(r.WEEK_LABEL,'')`,  maxOnly: false },
};
// No STORE_MONTH_DISP join on the weekly side, so no SMD_DISP_VALUE metric.
const WEEK_METRIC_CFG = { ...PLAN_METRIC_BASE };

/** Filters shared by every endpoint in a result family. */
function planResultFilters(q, cfg, { skipCol = null } = {}) {
  const fy = String(q.fy || '').replace(/\\/g, '').replace(/'/g, '');
  const periodArr = q[cfg.periodParam]
    ? String(q[cfg.periodParam]).split(',').map(Number).filter(n => !isNaN(n)) : [];
  const periodFilt = periodArr.length ? `AND r.${cfg.periodCol} IN (${periodArr.join(',')})` : '';
  const parts = [
    q.st_cd      ? `AND r.ST_CD      = '${esc(q.st_cd)}'`      : '',
    q.maj_cat    ? `AND r.MAJ_CAT    = '${esc(q.maj_cat)}'`    : '',
    q.session_id ? `AND r.SESSION_ID = '${esc(q.session_id)}'` : '',
  ].join(' ');

  let cfWhere = '';
  try {
    const cf = JSON.parse(q.col_filters || '{}');
    for (const [c, vals] of Object.entries(cf)) {
      const cKey = String(c).toUpperCase();
      if (skipCol && cKey === skipCol) continue;
      if (cfg.filterable[cKey] && Array.isArray(vals) && vals.length > 0) {
        cfWhere += ` AND ${cfg.filterable[cKey]} IN (${inList(vals)})`;
      }
    }
  } catch { /* malformed col_filters -> ignored, as in the original */ }

  return { fy, periodArr, where: `r.FY = '${fy}' ${periodFilt} ${parts} ${cfWhere}` };
}

/** GROUP BY + SUM SQL for the custom view and its export. */
/* ── Server-side pivot ───────────────────────────────────────────────────────
   The Pivot grid used to be built in the browser: it asked -custom for the
   period as a ROW dimension and folded it into columns in JS. At store grain
   that is 2,298,366 rows / 378 MB to draw 328,338 — 45-100 s in this process
   and an unresponsive tab, for a screenful of data.

   Snowflake can pivot and paginate instead, so the wire carries one page:
     one SUM(CASE WHEN period = p THEN metric END) per period x metric,
     GROUP BY the row dimensions, ORDER BY, LIMIT/OFFSET.
   Measured on the FY 2026-27 store-grain session: 318 ms for page 1 of 200,
   against 1,407 ms with the STORE_MONTH_DISP join that nothing had asked for
   (hence needsSmd below) and ~90 s for the old fetch-everything path.

   Aliases are `<period>__<METRIC>` quoted, which is exactly the key the grid
   already reads (`row[`${mth.num}__${m}`]`), so the renderer is unchanged.
   ------------------------------------------------------------------------- */
const PIVOT_PAGE_MAX = 500;

// The STORE_MONTH_DISP join is only needed when a chosen dim or metric actually
// references it. Applying it unconditionally cost 4.4x on the store-grain pivot.
const needsSmdJoin = exprs => exprs.some(e => /\bsmd\./.test(e));

/* Pivot over SEVERAL saved sessions at once (operator, 10-Oct-2026): Month Plan
   Saved shows a run split per FY (e.g. 2026-27 Oct–Mar + 2027-28 Apr–Sep) as
   one 12-month strip, and its Pivot must cover all of it. `parts` =
   JSON [{ fy, session_id, months:[..] }]. The period becomes the calendar
   year-month YYYYMM so months of two FYs never collide and sort in time order;
   the column label is MONTH_YEAR (Oct-2026). Monthly only. */
const PIVOT_YM = `((CAST(LEFT(r.FY, 4) AS INT) + IFF(r.FY_MONTH < 4, 1, 0)) * 100 + r.FY_MONTH)`;
function pivotParts(q) {
  let arr;
  try { arr = JSON.parse(q.parts || 'null'); } catch { return null; }
  if (!Array.isArray(arr) || !arr.length) return null;
  const out = [];
  for (const x of arr.slice(0, 24)) {
    const fy = String(x?.fy || '').replace(/[^0-9-]/g, '').slice(0, 10);
    const sid = String(x?.session_id || '').slice(0, 100);
    const months = (Array.isArray(x?.months) ? x.months : []).map(Number)
      .filter(n => Number.isInteger(n) && n >= 1 && n <= 12);
    if (fy && months.length) out.push({ fy, sid, months });
  }
  return out.length ? out : null;
}
const pivotPartsWhere = parts => '(' + parts.map(x =>
  `(r.FY = '${x.fy}'${x.sid ? ` AND r.SESSION_ID = '${esc(x.sid)}'` : ''} AND r.FY_MONTH IN (${x.months.join(',')}))`
).join(' OR ') + ')';

function planPivotSql(q, cfg, periods, opts = {}) {
  const fy = String(q.fy || '').replace(/\\/g, '').replace(/'/g, '');
  const periodArr = periods || [];
  // opts.scopeWhere / opts.periodExpr: the multi-session form (pivotParts)
  const periodExpr = opts.periodExpr || `r.${cfg.periodCol}`;
  const periodFilt = opts.scopeWhere ? ''
    : periodArr.length ? `AND r.${cfg.periodCol} IN (${periodArr.join(',')})` : '';
  const sessF = opts.scopeWhere ? '' : q.session_id ? `AND r.SESSION_ID = '${esc(q.session_id)}'` : '';

  // The period is supplied BY the pivot, so a caller that still lists it among
  // group_cols (the old client-side shape) gets it dropped rather than doubled.
  const skip = new Set([cfg.periodCol, cfg.labelKey]);
  const dimKeys = String(q.group_cols || '').split(',').map(s => s.trim().toUpperCase())
    .filter(s => cfg.dimCfg[s] && !skip.has(s));
  // The pivot's own metric map where the family has one (monthly: every grid column).
  const mc = cfg.pivotMetricCfg || cfg.metricCfg;
  const metricKeys = String(q.metric_cols || '').split(',').map(s => s.trim().toUpperCase())
    .filter(s => mc[s] && vetMetricOk(s, q));
  if (!dimKeys.length)    return { error: 'At least one valid group_col required' };
  if (!metricKeys.length) return { error: 'At least one valid metric_col required' };
  if (!periodArr.length)  return { error: 'No periods found for this selection' };

  const dimSelect = [], groupBy = [];
  for (const k of dimKeys) {
    const { expr, maxOnly } = cfg.dimCfg[k];
    if (maxOnly) dimSelect.push(`MAX(${expr}) AS ${k}`);
    else { dimSelect.push(`${expr} AS ${k}`); groupBy.push(expr); }
  }
  if (!groupBy.length) return { error: 'No groupable dim columns found' };

  const cells = [];
  for (const p of periodArr) {
    for (const m of metricKeys) {
      cells.push(`${pivotCellSql(mc[m], `${periodExpr} = ${p}`)} AS "${p}__${m}"`);
    }
  }

  const join = needsSmdJoin([...dimKeys.map(k => cfg.dimCfg[k].expr),
                             ...metricKeys.map(m => pivotDefText(mc[m]))]) ? cfg.join : '';
  // Hierarchy filters from the Pivot dialog (operator, 10-Oct-2026): the same
  // col_filters shape and whitelist as planCustomSql / planResultFilters. The
  // Pivot tab never sends them, so it is unaffected; the export reads the same
  // SQL, so a filtered pivot exports filtered.
  let cfF = '';
  try {
    const cf = JSON.parse(q.col_filters || '{}');
    for (const [c, vals] of Object.entries(cf)) {
      const cKey = String(c).toUpperCase();
      if (cfg.filterable[cKey] && Array.isArray(vals) && vals.length > 0) {
        cfF += ` AND ${cfg.filterable[cKey]} IN (${inList(vals)})`;
      }
    }
  } catch { /* malformed col_filters -> ignored, as everywhere else */ }
  const fromSql = `
    FROM ${resultFq(cfg, q)} r
    ${join}
    WHERE ${opts.scopeWhere || `r.FY = '${fy}'`} ${periodFilt} ${sessF}${cfF}`;

  // Sort: a `<period>__<METRIC>` cell, or a row dimension, else the dimensions.
  // The dimensions are ALWAYS appended as tiebreakers — without a total order,
  // LIMIT/OFFSET paging can repeat or skip rows between pages.
  const dir = String(q.sort_dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortCol = String(q.sort_col || '').trim().toUpperCase();
  let orderBy;
  const cellMatch = /^(\d+)__([A-Z0-9_]+)$/.exec(sortCol);
  if (cellMatch && periodArr.includes(Number(cellMatch[1])) && mc[cellMatch[2]]) {
    orderBy = `"${cellMatch[1]}__${cellMatch[2]}" ${dir}, ${groupBy.join(', ')}`;
  } else if (dimKeys.includes(sortCol) && !cfg.dimCfg[sortCol].maxOnly) {
    orderBy = `${cfg.dimCfg[sortCol].expr} ${dir}, ${groupBy.join(', ')}`;
  } else {
    orderBy = groupBy.join(', ');
  }

  const limit  = Math.min(PIVOT_PAGE_MAX, Math.max(1, Number(q.limit) || 200));
  const offset = Math.max(0, (Math.max(1, Number(q.page) || 1) - 1) * limit);

  // COUNT(*) OVER () rides along on the page query: the window is evaluated over
  // the whole grouped set before LIMIT, so it is the true row count for free. A
  // separate COUNT query would be a third full aggregation, and these warehouses
  // are Small with max_cluster_count=1 — concurrent queries queue rather than
  // spread out, so fewer of them beats more of them running in parallel.
  return {
    dimKeys, metricKeys, limit, offset,
    pageSql: `
    SELECT ${[...dimSelect, ...cells].join(',\n           ')},
           COUNT(*) OVER () AS "_TOTAL_ROWS"${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}
    LIMIT ${limit} OFFSET ${offset}`,
    // Every group, unpaged — what the pivot export streams to the sheet.
    allSql: `
    SELECT ${[...dimSelect, ...cells].join(',\n           ')}${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}`,
    // Grand totals over EVERY group, not just the page on screen.
    totalsSql: `
    SELECT ${cells.join(',\n           ')}${fromSql}`,
  };
}

function planCustomSql(q, cfg) {
  const fy = String(q.fy || '').replace(/\\/g, '').replace(/'/g, '');
  const periodArr = q[cfg.periodParam]
    ? String(q[cfg.periodParam]).split(',').map(Number).filter(n => !isNaN(n)) : [];
  const periodFilt = periodArr.length ? `AND r.${cfg.periodCol} IN (${periodArr.join(',')})` : '';
  const sessF = q.session_id ? `AND r.SESSION_ID = '${esc(q.session_id)}'` : '';
  // Store / category narrowing, same exact-equality semantics as
  // planResultFilters. The Custom tab never sends these, so this is inert for
  // it; the Live tab's Excel does, and without them a filtered screen would
  // export the unfiltered plan.
  const dimF = [
    q.st_cd   ? `AND r.ST_CD   = '${esc(q.st_cd)}'`   : '',
    q.maj_cat ? `AND r.MAJ_CAT = '${esc(q.maj_cat)}'` : '',
  ].join(' ');
  // Excel-style header filters, same shape and same whitelist as
  // planResultFilters. Month Plan Live's Excel sends these; the Custom tab does
  // not, so it is unaffected either way.
  let cfF = '';
  try {
    const cf = JSON.parse(q.col_filters || '{}');
    for (const [c, vals] of Object.entries(cf)) {
      const cKey = String(c).toUpperCase();
      if (cfg.filterable[cKey] && Array.isArray(vals) && vals.length > 0) {
        cfF += ` AND ${cfg.filterable[cKey]} IN (${inList(vals)})`;
      }
    }
  } catch { /* malformed col_filters -> ignored, as everywhere else */ }

  const dimKeys    = String(q.group_cols  || '').split(',').map(s => s.trim().toUpperCase()).filter(s => cfg.dimCfg[s]);
  const metricKeys = String(q.metric_cols || '').split(',').map(s => s.trim().toUpperCase()).filter(s => cfg.metricCfg[s] && vetMetricOk(s, q));
  if (!dimKeys.length) return { error: 'At least one valid group_col required' };

  const selectParts = [], groupByParts = [];
  for (const k of dimKeys) {
    const { expr, maxOnly } = cfg.dimCfg[k];
    if (maxOnly) selectParts.push(`MAX(${expr}) AS ${k}`);
    else { selectParts.push(`${expr} AS ${k}`); groupByParts.push(expr); }
  }
  selectParts.push(`COUNT(*) AS ROW_COUNT`);
  for (const k of metricKeys) selectParts.push(`SUM(COALESCE(${cfg.metricCfg[k]},0)) AS ${k}`);
  if (!groupByParts.length) return { error: 'No groupable dim columns found' };

  // Only join STORE_MONTH_DISP when something actually reads it — measured at
  // 4.4x on the store-grain grouping (1,407 ms -> 318 ms).
  const join = needsSmdJoin([...dimKeys.map(k => cfg.dimCfg[k].expr),
                             ...metricKeys.map(m => cfg.metricCfg[m])]) ? cfg.join : '';
  const whereSql = `
    FROM ${resultFq(cfg, q)} r
    ${join}
    WHERE r.FY = '${fy}' ${periodFilt} ${sessF} ${dimF} ${cfF}`;
  const from = `${whereSql}
    GROUP BY ${groupByParts.join(', ')}`;

  const sql = `
    SELECT ${selectParts.join(',\n           ')}${from}
    ORDER BY ${groupByParts[0]}`;

  // TWO counts, because the Custom grid and the Pivot grid are limited by
  // different things — and neither costs a row of transfer.
  //
  //   fetchCountSql   rows that come over the wire, i.e. the grouping as asked.
  //   displayCountSql rows the user actually SEES.
  //
  // They differ only for the Pivot (?pivot=1), which asks for the period as a
  // ROW dimension and then folds it into COLUMNS in the browser. So a pivot of
  // SEG+MAJ_CAT+ST_CD over 7 months fetches 2,298,366 rows but draws 328,338 of
  // them (666 stores x 493 maj-cats) — reporting the fetch number to the user as
  // "rows" was simply wrong, since it is 7x what the grid would show.
  const fetchCountSql = `SELECT COUNT(*) AS N FROM (SELECT 1${from})`;

  const colDims   = q.pivot === '1' ? [cfg.periodCol, cfg.labelKey] : [];
  const rowGroups = dimKeys
    .filter(k => !colDims.includes(k) && !cfg.dimCfg[k].maxOnly)
    .map(k => cfg.dimCfg[k].expr);
  const displayCountSql = rowGroups.length && rowGroups.length !== groupByParts.length
    ? `SELECT COUNT(*) AS N FROM (SELECT 1${whereSql}
    GROUP BY ${rowGroups.join(', ')})`
    : fetchCountSql;

  return { sql, fetchCountSql, displayCountSql, dimKeys, metricKeys, fy, periodArr };
}

const MONTH_RESULT_CFG = {
  logical: 'MONTH_PLAN_RESULT', periodCol: 'FY_MONTH', periodParam: 'months',
  filterable: MPR_FILTERABLE, sortable: MPR_SORTABLE,
  dimCfg: MONTH_DIM_CFG, metricCfg: MONTH_METRIC_CFG, pivotMetricCfg: MONTH_PIVOT_METRIC_CFG, join: SMD_JOIN,
  labelKey: 'MONTH_YEAR', perm: 'aks_pm_saved:view',
  // fiscal Apr->Mar, so the pivot's month columns read in FY order
  periodOrder: FY_MONTH_RANK,
  prefix: 'month-plan-result', sheetPrefix: 'Month',
  // Retail Insights (/aks/month-plan-insights) reads ONLY the drill aggregate
  // and the save-log list, so its page permission is accepted on those two
  // routes and NOWHERE else in this family. That is the point of the separate
  // perm: aks_pm_insights:view must not unlock the 175-column row grid, the
  // custom / pivot views, or any of the exports.
  aggPerm: requireAny(['aks_pm_saved:view', 'aks_pm_insights:view']),
};
// ?src=approved — Month Plan Live. Reads the APPROVED copy (db-scripts/413)
// instead of the saved sessions; nothing else about the query changes. The
// copied rows keep their source SESSION_ID, so the session_id / month filters
// the Live page sends match the same rows in either table. Monthly only.
// Live reads VW_MONTH_PLAN_APPROVED_VET (db-scripts/537): the approved rows
// unchanged plus the vetted columns beside them.
const resultFq = (cfg, q) => (cfg.logical !== 'MONTH_PLAN_RESULT' ? T(cfg.logical)
  : q?.src !== 'approved' ? T(cfg.logical)
  : vetColsLive(q) ? VET_VIEW : T('MONTH_PLAN_APPROVED'));
const WEEK_RESULT_CFG = {
  logical: 'WEEK_PLAN_RESULT', periodCol: 'FY_WEEK', periodParam: 'weeks',
  filterable: WPR_FILTERABLE, sortable: WPR_SORTABLE,
  dimCfg: WEEK_DIM_CFG, metricCfg: WEEK_METRIC_CFG, join: '',
  labelKey: 'WEEK_LABEL', perm: 'aks_pw_saved:view',
  periodOrder: 'r.FY_WEEK',
  prefix: 'week-plan-result', sheetPrefix: 'Week',
};

/**
 * Register the four endpoints that are identical bar their config:
 * col-values, custom, custom-export, pivot-export.
 */
function planResultReportRoutes(cfg) {
  const p = cfg.prefix;
  const monthly = cfg.periodCol === 'FY_MONTH';

  router.get(`/${p}-col-values`, requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    const colKey = String(req.query.col || '').toUpperCase();
    if (!cfg.filterable[colKey]) return res.status(400).json({ error: 'invalid col' });
    // Skip the column being opened so the user sees ALL of its values.
    let { where } = planResultFilters(req.query, cfg, { skipCol: colKey });
    // the Pivot's header filters over several sessions (pivotParts)
    const parts = monthly ? pivotParts(req.query) : null;
    if (parts) {
      where = pivotPartsWhere(parts);
      try {
        const cf = JSON.parse(req.query.col_filters || '{}');
        for (const [c, vals] of Object.entries(cf)) {
          const cKey = String(c).toUpperCase();
          if (cKey !== colKey && cfg.filterable[cKey] && Array.isArray(vals) && vals.length) {
            where += ` AND ${cfg.filterable[cKey]} IN (${inList(vals)})`;
          }
        }
      } catch { /* malformed col_filters -> ignored */ }
    }
    const colExpr = cfg.filterable[colKey];
    const rows = await sf.query(`
      SELECT DISTINCT ${colExpr} AS VAL
      FROM ${resultFq(cfg, req.query)} r
      WHERE ${where}
        AND ${colExpr} IS NOT NULL AND ${colExpr} <> ''
      ORDER BY ${colExpr}`);
    res.json(rows.map(r => r.VAL));
  }));

  router.get(`/${p}-custom`, requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    const built = planCustomSql(req.query, cfg);
    if (built.error) return res.status(400).json({ error: built.error });
    if (await customTooWide(req, res, built, monthly ? 'months' : 'weeks')) return;

    // No upperKeys() here on purpose: it rebuilds every row object to uppercase
    // keys that Snowflake already returns uppercase (see its own comment), which
    // on a large result doubles peak heap to change nothing.
    res.json(await sf.query(built.sql));
  }));

  // GET /<prefix>-pivot — one page of an already-pivoted grid.
  // Two round trips: the period list (needed for both the CASE arms and the
  // header labels), then the page and the grand totals in parallel. The row
  // count rides on the page query as COUNT(*) OVER (), not a third query.
  router.get(`/${p}-pivot`, requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    const fy = String(req.query.fy).replace(/\\/g, '').replace(/'/g, '');
    const wanted = String(req.query[cfg.periodParam] || '').split(',')
      .map(Number).filter(n => !isNaN(n));
    const sessF = req.query.session_id ? `AND r.SESSION_ID = '${esc(req.query.session_id)}'` : '';

    // several sessions (a run split per FY) → year-month periods; else as before
    const parts = monthly ? pivotParts(req.query) : null;
    const scope = parts ? pivotPartsWhere(parts) : null;
    const periodRows = parts ? await sf.query(`
      SELECT ${PIVOT_YM} AS P, MAX(COALESCE(r.${cfg.labelKey},'')) AS L
      FROM ${resultFq(cfg, req.query)} r
      WHERE ${scope}
      GROUP BY 1 ORDER BY 1`) : await sf.query(`
      SELECT r.${cfg.periodCol} AS P, MAX(COALESCE(r.${cfg.labelKey},'')) AS L
      FROM ${resultFq(cfg, req.query)} r
      WHERE r.FY = '${fy}' ${sessF}
        ${wanted.length ? `AND r.${cfg.periodCol} IN (${wanted.join(',')})` : ''}
      GROUP BY r.${cfg.periodCol}
      ORDER BY ${cfg.periodOrder}`);
    const periods = periodRows.map(r => Number(r.P));

    const built = planPivotSql(req.query, cfg, periods, parts ? { scopeWhere: scope, periodExpr: PIVOT_YM } : {});
    if (built.error) return res.status(400).json({ error: built.error });

    const [rows, totalsRows] = await Promise.all([
      sf.query(built.pageSql),
      sf.query(built.totalsSql),
    ]);
    // Carried on every page row by the window function; strip it before sending.
    const totalRows = Number(rows[0]?._TOTAL_ROWS ?? rows.length);
    for (const r of rows) delete r._TOTAL_ROWS;

    res.json({
      rows,
      months: periodRows.map(r => ({ num: Number(r.P), label: r.L || String(r.P) })),
      totals: totalsRows[0] || {},
      total_rows: totalRows,
      limit: built.limit,
      page: Math.floor(built.offset / built.limit) + 1,
    });
  }));
  router.get(`/${p}-custom-export`, requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      const { sql, dimKeys, metricKeys, error, fy, periodArr } = planCustomSql(req.query, cfg);
      if (error) return res.status(400).json({ error });
      const rows = await sf.query(sql);
      const label = cfg.periodCol === 'FY_MONTH'
        ? (periodArr.map(m => DWC_EXPORT_MONTHS[m] || m).join('_') || 'All')
        : (periodArr.map(w => `WK-${String(w).padStart(2, '0')}`).join('_') || 'All');
      await writeCustomExport(res, {
        rows, dimKeys, metricKeys, labelOf: customLabelOf,
        sheetName: 'Custom View', filename: `CustomView_${fy}_${label}.xlsx`,
      });
    } finally { releaseExportSlot(); }
  }));

  router.get(`/${p}-pivot-export`, requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      // PIVOTED IN SNOWFLAKE, STREAMED TO THE SHEET — the same SQL the on-screen
      // grid pages through (planPivotSql), just without the LIMIT. Until
      // 2026-10-06 this pulled period-as-a-row (~1.2M rows at store grain x 4
      // months) into Node, folded them in JS, built the whole workbook in
      // memory with a style object per cell, and only then sent byte one.
      const fy = String(req.query.fy).replace(/\\/g, '').replace(/'/g, '');
      const wanted = String(req.query[cfg.periodParam] || '').split(',')
        .map(Number).filter(n => !isNaN(n));
      const sessF = req.query.session_id ? `AND r.SESSION_ID = '${esc(req.query.session_id)}'` : '';
      const parts = monthly ? pivotParts(req.query) : null;
      const scope = parts ? pivotPartsWhere(parts) : null;
      const periodRows = parts ? await sf.query(`
        SELECT ${PIVOT_YM} AS P, MAX(COALESCE(r.${cfg.labelKey},'')) AS L
        FROM ${resultFq(cfg, req.query)} r
        WHERE ${scope}
        GROUP BY 1 ORDER BY 1`) : await sf.query(`
        SELECT r.${cfg.periodCol} AS P, MAX(COALESCE(r.${cfg.labelKey},'')) AS L
        FROM ${resultFq(cfg, req.query)} r
        WHERE r.FY = '${fy}' ${sessF}
          ${wanted.length ? `AND r.${cfg.periodCol} IN (${wanted.join(',')})` : ''}
        GROUP BY r.${cfg.periodCol}
        ORDER BY ${cfg.periodOrder}`);
      const periods = periodRows.map(r => Number(r.P));
      const labels  = new Map(periodRows.map(r => [Number(r.P), r.L || String(r.P)]));

      const built = planPivotSql(req.query, cfg, periods, parts ? { scopeWhere: scope, periodExpr: PIVOT_YM } : {});
      if (built.error) return res.status(400).json({ error: built.error });

      await streamPivotExport(res, {
        sql: built.allSql, dimKeys: built.dimKeys, metricKeys: built.metricKeys,
        periods, periodLabel: p => labels.get(p), labelOf: customLabelOf,
        sheetName: 'Pivot', filename: `${cfg.sheetPrefix}Pivot_${fy}.xlsx`,
      });
    } finally { releaseExportSlot(); }
  }));
}

planResultReportRoutes(MONTH_RESULT_CFG);
planResultReportRoutes(WEEK_RESULT_CFG);

/* ── Drill aggregates ────────────────────────────────────────────────────────
   group_by: seg | div | subdiv | majcat | storelevel | store | storesum

   WITH_STR_FINAL_* is MAX(WO_STR_FINAL_*, SALE_STR_*), so WOSTR_* is the same
   budget BEFORE the display-driven SALE_STR floor. It is emitted at every level
   because the UI derives "W/O CO BGT GR%" from it client-side.

   The STAT='OLD' same-store sums (WSTR_V_OLD / WOSTR_V_OLD / LYSP_SALE_V) and the
   B1 growth bases are also emitted at EVERY level. They used to be skipped for
   group_by=store and storelevel, which is what the By Store root and the By Seg
   store leaf ask for — so those two grids rendered every SM-ST value as 0.00 and
   every GR% as +0.0% while the same numbers were fine one level up. The columns
   are labelled "(SM-ST)" on screen, so LYSP_SALE_V is STAT-filtered here too.
   ------------------------------------------------------------------------- */
function planAggRoutes(cfg) {
  const monthly = cfg.periodCol === 'FY_MONTH';

  router.get(`/${cfg.prefix}-agg`, cfg.aggPerm || requirePermission(cfg.perm), asyncHandler(async (req, res) => {
    const { fy, group_by = 'seg', seg, div_cat, sub_div, maj_cat, st_cd, session_id } = req.query;
    if (!fy) return res.status(400).json({ error: 'fy required' });

    const fyClean   = String(fy).replace(/\\/g, '').replace(/'/g, '');
    const periodArr = req.query[cfg.periodParam]
      ? String(req.query[cfg.periodParam]).split(',').map(Number).filter(n => !isNaN(n)) : [];
    const periodFilt = periodArr.length ? `AND r.${cfg.periodCol} IN (${periodArr.join(',')})` : '';
    const extraF = [
      seg        ? `AND r.SEG        = '${esc(seg)}'`        : '',
      div_cat    ? `AND r.DIV_CAT    = '${esc(div_cat)}'`    : '',
      sub_div    ? `AND r.SUB_DIV    = '${esc(sub_div)}'`    : '',
      maj_cat    ? `AND r.MAJ_CAT    = '${esc(maj_cat)}'`    : '',
      st_cd      ? `AND r.ST_CD      = '${esc(st_cd)}'`      : '',
      session_id ? `AND r.SESSION_ID = '${esc(session_id)}'` : '',
    ].join(' ');

    const CORE = `
                   SUM(COALESCE(r.WITH_STR_FINAL_Q,0)) AS WSTR_Q,
                   SUM(COALESCE(r.WITH_STR_FINAL_V,0)) AS WSTR_V,
                   SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_V,0) ELSE 0 END) AS WSTR_V_OLD,
                   SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_V,0) ELSE 0 END) AS LYSP_SALE_V,
                   COUNT(DISTINCT r.ST_CD)   AS STORE_COUNT,
                   COUNT(DISTINCT r.MAJ_CAT) AS CAT_COUNT`;
    const STORE_ATTRS = `r.ST_CD, MAX(r.ST_NM) AS ST_NM, MAX(r.STORE_STATUS) AS STORE_STATUS, MAX(r.ST_OP_DATE) AS ST_OP_DATE`;

    let selectSql, groupSql, orderSql;
    switch (group_by) {
      case 'seg':
        selectSql = `COALESCE(r.SEG,'') AS SEG,${CORE}`;
        groupSql = `GROUP BY COALESCE(r.SEG,'')`; orderSql = `ORDER BY COALESCE(r.SEG,'')`; break;
      case 'div':
        selectSql = `COALESCE(r.SEG,'') AS SEG, COALESCE(r.DIV_CAT,'') AS DIV_CAT,${CORE}`;
        groupSql = `GROUP BY COALESCE(r.SEG,''), COALESCE(r.DIV_CAT,'')`;
        orderSql = `ORDER BY COALESCE(r.DIV_CAT,'')`; break;
      case 'subdiv':
        selectSql = `COALESCE(r.SEG,'') AS SEG, COALESCE(r.DIV_CAT,'') AS DIV_CAT, COALESCE(r.SUB_DIV,'') AS SUB_DIV,${CORE}`;
        groupSql = `GROUP BY COALESCE(r.SEG,''), COALESCE(r.DIV_CAT,''), COALESCE(r.SUB_DIV,'')`;
        orderSql = `ORDER BY COALESCE(r.SUB_DIV,'')`; break;
      case 'storelevel':
        selectSql = `COALESCE(r.SEG,'') AS SEG, COALESCE(r.DIV_CAT,'') AS DIV_CAT, COALESCE(r.SUB_DIV,'') AS SUB_DIV,
                     r.MAJ_CAT, ${STORE_ATTRS},
                     SUM(COALESCE(r.WITH_STR_FINAL_Q,0)) AS WSTR_Q,
                     SUM(COALESCE(r.WITH_STR_FINAL_V,0)) AS WSTR_V,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_V,0) ELSE 0 END) AS WSTR_V_OLD,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_V,0) ELSE 0 END) AS LYSP_SALE_V${monthly ? `,
                     SUM(COALESCE(smd.BGT_DISP_FIX,0))  AS BGT_DISP_FIX,
                     SUM(COALESCE(smd.DISP_QTY,0))      AS BGT_DISP_QTY,
                     SUM(COALESCE(smd.BGT_DISP_AREA,0)) AS BGT_DISP_AREA` : ''}`;
        groupSql = `GROUP BY COALESCE(r.SEG,''), COALESCE(r.DIV_CAT,''), COALESCE(r.SUB_DIV,''), r.MAJ_CAT, r.ST_CD`;
        orderSql = `ORDER BY r.ST_CD`; break;
      case 'store':
        selectSql = `${STORE_ATTRS},
                     SUM(COALESCE(r.WITH_STR_FINAL_Q,0)) AS WSTR_Q,
                     SUM(COALESCE(r.WITH_STR_FINAL_V,0)) AS WSTR_V,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_V,0) ELSE 0 END) AS WSTR_V_OLD,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_V,0) ELSE 0 END) AS LYSP_SALE_V,
                     COUNT(DISTINCT r.MAJ_CAT) AS CAT_COUNT`;
        groupSql = `GROUP BY r.ST_CD`; orderSql = `ORDER BY r.ST_CD`; break;
      // storesum: one row per store across all MAJ_CATs — used for inline store
      // expansion at SEG / DIV / SUB DIV level, where storelevel would duplicate.
      case 'storesum':
        selectSql = `${STORE_ATTRS},
                     SUM(COALESCE(r.WITH_STR_FINAL_Q,0)) AS WSTR_Q,
                     SUM(COALESCE(r.WITH_STR_FINAL_V,0)) AS WSTR_V,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_V,0) ELSE 0 END) AS WSTR_V_OLD,
                     SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_V,0) ELSE 0 END) AS LYSP_SALE_V`;
        groupSql = `GROUP BY r.ST_CD`; orderSql = `ORDER BY r.ST_CD`; break;
      case 'majcat':
        selectSql = `COALESCE(r.SEG,'') AS SEG, COALESCE(r.DIV_CAT,'') AS DIV_CAT, COALESCE(r.SUB_DIV,'') AS SUB_DIV, r.MAJ_CAT,${CORE}`;
        groupSql = `GROUP BY COALESCE(r.SEG,''), COALESCE(r.DIV_CAT,''), COALESCE(r.SUB_DIV,''), r.MAJ_CAT`;
        orderSql = `ORDER BY r.MAJ_CAT`; break;
      default:
        // The monthly handler 400s on an unknown group_by; the weekly one falls
        // through to majcat. Asymmetric in the original, preserved.
        if (monthly) return res.status(400).json({ error: 'invalid group_by' });
        selectSql = `COALESCE(r.SEG,'') AS SEG, COALESCE(r.DIV_CAT,'') AS DIV_CAT, COALESCE(r.SUB_DIV,'') AS SUB_DIV, r.MAJ_CAT,${CORE}`;
        groupSql = `GROUP BY COALESCE(r.SEG,''), COALESCE(r.DIV_CAT,''), COALESCE(r.SUB_DIV,''), r.MAJ_CAT`;
        orderSql = `ORDER BY r.MAJ_CAT`;
    }

    selectSql += `,
      SUM(COALESCE(r.WO_STR_FINAL_V,0)) AS WOSTR_V,
      SUM(COALESCE(r.WO_STR_FINAL_Q,0)) AS WOSTR_Q`;
    selectSql += `,
      SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WO_STR_FINAL_V,0) ELSE 0 END) AS WOSTR_V_OLD,
      SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WO_STR_FINAL_Q,0) ELSE 0 END) AS WOSTR_Q_OLD,
      SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_Q,0) ELSE 0 END) AS WSTR_Q_OLD,
      SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_Q,0) ELSE 0 END) AS LYSP_SALE_Q_OLD,
      SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.REV_LYSP_QTY2,0) ELSE 0 END) AS REV_LYSP_QTY2_OLD,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_ACT_QTY,0)  ELSE 0 END) AS B1_ACT_QTY_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_LYSP_QTY,0) ELSE 0 END) AS B1_LYSP_QTY_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_ACT_VAL,0)  ELSE 0 END) AS B1_ACT_VAL_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_LYSP_VAL,0) ELSE 0 END) AS B1_LYSP_VAL_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_ACT_QTY,0)  ELSE 0 END) AS B2_ACT_QTY_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_LYSP_QTY,0) ELSE 0 END) AS B2_LYSP_QTY_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_ACT_VAL,0)  ELSE 0 END) AS B2_ACT_VAL_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_LYSP_VAL,0) ELSE 0 END) AS B2_LYSP_VAL_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_ACT_QTY,0)  ELSE 0 END) AS B3_ACT_QTY_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_LYSP_QTY,0) ELSE 0 END) AS B3_LYSP_QTY_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_ACT_VAL,0)  ELSE 0 END) AS B3_ACT_VAL_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_LYSP_VAL,0) ELSE 0 END) AS B3_LYSP_VAL_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_ACT_QTY,0)  ELSE 0 END) AS B4_ACT_QTY_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_LYSP_QTY,0) ELSE 0 END) AS B4_LYSP_QTY_SUM,
      SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_ACT_VAL,0)  ELSE 0 END) AS B4_ACT_VAL_SUM,  SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_LYSP_VAL,0) ELSE 0 END) AS B4_LYSP_VAL_SUM,
      SUM(COALESCE(r.DISP_VALUE,0)) AS DISP_QTY_SUM,${monthly ? `
      SUM(COALESCE(smd.BGT_DISP_FIX,0)) AS FIX_SUM,
      SUM(COALESCE(smd.DISP_VALUE,0)) AS DISP_VALUE_SUM,` : ''}
      SUM(COALESCE(r.AREA,0))       AS AREA_SUM`;

    const rows = await sf.query(`
      SELECT ${selectSql}
      FROM ${resultFq(cfg, req.query)} r ${cfg.join}
      WHERE r.FY = '${fyClean}' ${periodFilt} ${extraF}
      ${groupSql}
      ${orderSql}`);
    res.json(upperKeys(rows));
  }));
}

planAggRoutes(MONTH_RESULT_CFG);
planAggRoutes(WEEK_RESULT_CFG);

/* ── The two result grids ────────────────────────────────────────────────────
   Explicit rather than generated: the projected column lists genuinely differ
   (the monthly one carries the LYSP stock columns, AVG_MIX_*, MONTH_NAME /
   MONTH_YEAR and the three display-budget columns; the weekly one carries
   WEEK_LABEL and none of those), and generating them would hide that.

   ID is synthesised with ROW_NUMBER(). The identity column is not migrated, and
   the frontend uses r.ID only as a React key — never as a handle for a write —
   so a per-page ordinal is sufficient and nothing is stored.
   ------------------------------------------------------------------------- */
/* ── Detail grid "Group by" ──────────────────────────────────────────────────
   The Detail grid keeps its columns but rolls rows up to the dimensions the user
   picks (group_cols=ST_CD,SEG ...). Every other column is aggregated by what it
   IS, never blindly summed:
     * a dimension not grouped on shows its value when the group holds exactly
       one (group by store keeps Store Name / State / Status), else blank;
     * quantities / values / RXL / area / display budget are SUMmed;
     * ratios are recomputed from the summed parts with the engine's formulas
       (ml-engine utils/plan_formulas.py): GR% = SUM(act)/SUM(lysp) - 1,
       Internal GR = SUM(LYSP_SALE_V)/SUM(Bn_LYSP_VAL), PSF = (V / AREA) / 30,
       ASP weighted by plan qty, AVG_MIX_* averaged.
   Internal GR of a NEW store comes from its ref-group average in the engine,
   which a roll-up cannot reproduce; the grouped figure is the plain ratio.
   Used by the grid and by its Excel export, so the two always agree.
   ------------------------------------------------------------------------- */
const MPR_GROUP_DIMS = {
  FY_MONTH: 'r.FY_MONTH', ST_CD: 'r.ST_CD', ST_NM: 'r.ST_NM', STORE_STATUS: 'r.STORE_STATUS',
  STAT: 'r.STAT', STATE: 'r.STATE', SEG: 'r.SEG', DIV_CAT: 'r.DIV_CAT', SUB_DIV: 'r.SUB_DIV',
  MAJ_CAT: 'r.MAJ_CAT', SSN: 'r.SSN', REF_GRP_NEW: 'r.REF_GRP_NEW', REF_GRP_OLD: 'r.REF_GRP_OLD',
};
const mprGroupCols = q => [...new Set(String(q.group_cols || '').split(',')
  .map(c => c.trim().toUpperCase()).filter(c => MPR_GROUP_DIMS[c]))];

/* LISTING (SALE REVIEW TEMPLATE col AO), derived on read from columns every saved
   row already has, so older sessions show it too: 1 = APP, or GM with DISP-QTY
   (DISP_VALUE) > 0; else 0. Same rule as ml-engine aks_month_plan_algo.listing_of. */
const MPR_LISTING = `IFF(UPPER(r.SEG) = 'APP' OR (UPPER(r.SEG) = 'GM' AND COALESCE(r.DISP_VALUE, 0) > 0), 1, 0)`;
/* FINAL SALE SRC (16-Nov-2026): which term of the engine's MAX gave the row its final
   sale value, derived on read from the saved terms, so older sessions and the approved
   (Live) plan show it too. Mirrors ml-engine aks_month_plan_finals.compute():
     WO STR Final V = Oct/Nov/Dec -> MAX(SALE VAL WITH WINTER, GR, MIN(Min LYSP Val, LYSP Value))
                      other months -> MAX(GR, Retail Final V)
       GR = the largest Bn GR% VAL of the bases on; Retail Final V = MAX(Min LYSP Val, RXL share)
     With STR Final = WO STR Final, or the display (STR) sale when WO STR Final is 0.
   Ties go to the first match below (Bn GR%, then winter split / RXL share, then Min LYSP).
   Every label is checked against WO STR Final V; a row that matches no saved term (sessions
   saved before the engine stored SALE VAL WITH WINTER / Bn GR% VAL) says NOT TRACEABLE.
   A 0.5 rupee tolerance absorbs the saved values' rounding. */
const FSRC_GR = `GREATEST(COALESCE(r.B1_GR_PCT_VAL,0), COALESCE(r.B2_GR_PCT_VAL,0), COALESCE(r.B3_GR_PCT_VAL,0), COALESCE(r.B4_GR_PCT_VAL,0))`;
const fsrcEq = (a, b) => `ABS(COALESCE(${a},0) - COALESCE(${b},0)) <= 0.5 + 0.0001 * ABS(COALESCE(${b},0))`;
const MPR_FINAL_SRC = `CASE
    WHEN COALESCE(r.WITH_STR_FINAL_V,0) <= 0 THEN 'ZERO'
    WHEN COALESCE(r.WO_STR_FINAL_V,0) <= 0 THEN 'STR SALE (DISP)'
    WHEN ${FSRC_GR} > 0 AND ${fsrcEq('r.WO_STR_FINAL_V', FSRC_GR)} THEN CASE
      WHEN ${fsrcEq('r.B1_GR_PCT_VAL', FSRC_GR)} THEN 'B1 GR%'
      WHEN ${fsrcEq('r.B2_GR_PCT_VAL', FSRC_GR)} THEN 'B2 GR%'
      WHEN ${fsrcEq('r.B3_GR_PCT_VAL', FSRC_GR)} THEN 'B3 GR%'
      ELSE 'B4 GR%' END
    WHEN r.FY_MONTH IN (10,11,12) AND r.SALE_VAL_WITH_WINTER IS NOT NULL
         AND ${fsrcEq('r.WO_STR_FINAL_V', 'r.SALE_VAL_WITH_WINTER')}
      THEN IFF(r.REV_SSN = 'W', 'WINTER SPLIT (W)', 'WINTER SPLIT (NON-W)')
    WHEN r.FY_MONTH IN (10,11,12) AND r.SALE_VAL_WITH_WINTER IS NOT NULL
         AND ${fsrcEq('r.WO_STR_FINAL_V', 'LEAST(COALESCE(r.MIN_LYSP_VAL,0), COALESCE(r.LYSP_SALE_V,0))')}
      THEN IFF(COALESCE(r.LYSP_SALE_V,0) < COALESCE(r.MIN_LYSP_VAL,0), 'LYSP VALUE', 'MIN LYSP VAL')
    WHEN r.FY_MONTH NOT IN (10,11,12) AND ${fsrcEq('r.WO_STR_FINAL_V', 'r.RETAIL_FINAL_V')}
      THEN IFF(${fsrcEq('r.RETAIL_FINAL_V', 'r.MIN_LYSP_VAL')}, 'MIN LYSP VAL', 'RXL SHARE')
    ELSE 'NOT TRACEABLE'
  END`;
// Groupable too: the MAJ CAT hover of By Seg · Table reads group_cols=STORE_STATUS,FINAL_SALE_SRC.
MPR_GROUP_DIMS.FINAL_SALE_SRC = MPR_FINAL_SRC;
// Growth columns stored as ratios (1.25); the Excel export writes them as growth % (+25%).
const MPR_GR_RATIO_KEYS = new Set([1, 2, 3, 4].flatMap(n =>
  [`B${n}_MAJCAT_OWN_GR`, `B${n}_MAJCAT_PEER_GR`, `B${n}_ST_MAJCAT_GR_PCT`, `B${n}_SUBDIV_OWN_GR`,
   `B${n}_SUBDIV_PEER_GR`, `B${n}_ST_SUBDIV_SSN_GR_PCT`, `B${n}_INTERNAL_GR`]));

/** SELECT list + GROUP BY for a grouped read of MONTH_PLAN_RESULT r (+ smd). */
function monthResultGroupedSelect(groupKeys, { live = false } = {}) {
  const g = new Set(groupKeys);
  // Dimension-like columns: grouped -> the value; otherwise the value when single.
  const one = (expr, alias) => g.has(alias)
    ? `${expr} AS ${alias}`
    : `IFF(COUNT(DISTINCT ${expr}) = 1, MAX(${expr}), NULL) AS ${alias}`;
  const sum = (expr, alias) => `SUM(${expr}) AS ${alias}`;
  const ratio = (num, den, alias, minus1 = false) =>
    `IFF(COALESCE(SUM(${den}),0) = 0, ${minus1 ? '0' : 'NULL'}, SUM(${num}) / SUM(${den})${minus1 ? ' - 1' : ''}) AS ${alias}`;
  const cols = [
    `COUNT(*) AS ROW_COUNT`,
    `COUNT(DISTINCT r.ST_CD) AS STORE_CNT`,
    one('r.FY', 'FY'), one('r.FY_MONTH', 'FY_MONTH'), one('r.ST_CD', 'ST_CD'), one('r.ST_NM', 'ST_NM'),
    one('r.ST_OP_DATE', 'ST_OP_DATE'), one('r.MAJ_CAT', 'MAJ_CAT'),
    one('r.SEG', 'SEG'), one('r.DIV_CAT', 'DIV_CAT'), one('r.SUB_DIV', 'SUB_DIV'), one('r.SSN', 'SSN'),
    `COALESCE(SUM(r.ASP * r.PLAN_QTY) / NULLIF(SUM(IFF(r.ASP IS NULL, 0, r.PLAN_QTY)), 0), AVG(r.ASP)) AS ASP`,
    one('r.MONTH_NAME', 'MONTH_NAME'), one('r.MONTH_YEAR', 'MONTH_YEAR'),
    one('r.STORE_STATUS', 'STORE_STATUS'), one('r.STATE', 'STATE'),
    one('r.REF_GRP_NEW', 'REF_GRP_NEW'), one('r.REF_GRP_OLD', 'REF_GRP_OLD'),
  ];
  for (const n of [1, 2, 3, 4]) {
    for (const c of ['LYSP_QTY', 'LYSP_VAL', 'LYSP_STK_Q', 'LYSP_STK_V', 'ACT_QTY', 'ACT_VAL', 'ACT_GM'])
      cols.push(sum(`r.B${n}_${c}`, `B${n}_${c}`));
    cols.push(sum(`r.REV_B${n}_ACT_QTY`, `REV_B${n}_ACT_QTY`));
    cols.push(ratio(`r.B${n}_ACT_QTY`, `r.B${n}_LYSP_QTY`, `B${n}_GR_PCT`, true));
    cols.push(ratio(`r.B${n}_ACT_VAL`, `r.B${n}_LYSP_VAL`, `B${n}_VAL_GR_PCT`, true));
    // db-scripts/441 + 442 growth columns at a grouped level: the group's own
    // ratio of sums — both category and sub-division growth are LYSP / Bn LYSP
    // (template AC = SUM(Bn LYSP) / 10^5, AD = SUM(LYSP) / 10^5, AE = AD / AC).
    // Peer averages have no group meaning and stay blank.
    cols.push(ratio(`r.LYSP_SALE_V`, `r.B${n}_LYSP_VAL`, `B${n}_MAJCAT_OWN_GR`));
    cols.push(`NULL AS B${n}_MAJCAT_PEER_GR`);
    cols.push(ratio(`r.LYSP_SALE_V`, `r.B${n}_LYSP_VAL`, `B${n}_ST_MAJCAT_GR_PCT`));
    cols.push(sum(`r.B${n}_LYSP_VAL / 100000`, `B${n}_SUBDIV_ACT_VAL`), sum(`r.LYSP_SALE_V / 100000`, `B${n}_SUBDIV_LYSP_VAL`));
    cols.push(ratio(`r.LYSP_SALE_V`, `r.B${n}_LYSP_VAL`, `B${n}_SUBDIV_OWN_GR`));
    cols.push(`NULL AS B${n}_SUBDIV_PEER_GR`);
    cols.push(ratio(`r.LYSP_SALE_V`, `r.B${n}_LYSP_VAL`, `B${n}_ST_SUBDIV_SSN_GR_PCT`));
    cols.push(ratio(`r.LYSP_SALE_V`, `r.B${n}_LYSP_VAL`, `B${n}_INTERNAL_GR`));
  }
  for (const c of ['REV_LYSP_QTY2', 'REV_LYSP_QTY1', 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL',
                   'LYSM_SALE_Q', 'REV_LYSM_QTY1', 'REV_LYSM_QTY2', 'LYSM_SALE_V', 'LYSM_GM_VAL'])
    cols.push(sum(`r.${c}`, c));
  cols.push(one('r.STAT', 'STAT'));
  cols.push(sum(MPR_LISTING, 'LISTING'));   // grouped: how many rows are listed
  cols.push(`IFF(COUNT(DISTINCT ${MPR_FINAL_SRC}) = 1, MAX(${MPR_FINAL_SRC}), 'MIXED') AS FINAL_SALE_SRC`);
  for (const c of ['BGT_RXL', 'LYSP_RXL', 'MIN_RXL_GR_QTY', 'MIN_LYSP_QTY', 'MIN_LYSP_VAL_QTY', 'MIN_LYSP_VAL',
                   'B1_GR_PCT_QTY', 'B2_GR_PCT_QTY', 'B3_GR_PCT_QTY', 'B4_GR_PCT_QTY',
                   'B1_GR_PCT_VAL', 'B2_GR_PCT_VAL', 'B3_GR_PCT_VAL', 'B4_GR_PCT_VAL',
                   'B1_SALE_Q', 'B2_SALE_Q', 'B3_SALE_Q', 'B4_SALE_Q', 'PLAN_QTY', 'PLAN_VAL'])
    cols.push(sum(`r.${c}`, c));
  cols.push(`AVG(r.AVG_MIX_VAL) AS AVG_MIX_VAL`, `AVG(r.AVG_MIX_CNT_PCT) AS AVG_MIX_CNT_PCT`);
  for (const c of ['DISP_VALUE', 'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL', 'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
                   'INTIAL_SALE_Q', 'INTIAL_SALE_V', 'RETAIL_FINAL_V', 'RETAIL_FINAL_Q',
                   'W_SALES', 'SALE_VAL_WITH_WINTER',
                   'WO_STR_FINAL_V', 'WO_STR_FINAL_Q', 'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V', 'AREA',
                   'STR_SALE_Q', 'STR_SALE_V'])
    cols.push(sum(`r.${c}`, c));
  // the divisor is per MAJ_CAT x month: the value when the group has one, else blank
  cols.push(`IFF(COUNT(DISTINCT r.STR_SALE_DIV) = 1, MAX(r.STR_SALE_DIV), NULL) AS STR_SALE_DIV`);
  // Winter shares are store-level ratios: a group's ratio of sums, not a sum.
  cols.push(`IFF(SUM(r.RETAIL_FINAL_V) = 0, NULL, SUM(IFF(r.REV_SSN = 'W', r.RETAIL_FINAL_V, 0)) / SUM(r.RETAIL_FINAL_V)) AS BGT_W_CONT_PCT`,
            `IFF(SUM(r.LYSM_SALE_V) = 0, NULL, SUM(IFF(r.REV_SSN = 'W', r.LYSM_SALE_V, 0)) / SUM(r.LYSM_SALE_V)) AS INT_LYSM_W_CONT_PCT`,
            `NULL AS LYSM_W_CONT_PCT`, `NULL AS REV_SSN`);
  cols.push(`IFF(COALESCE(SUM(r.AREA),0) = 0, NULL, SUM(r.WITH_STR_FINAL_V) / SUM(r.AREA) / 30) AS PSF`);
  // January revised price (db-scripts/498): REV-QTY sums; ACP is Q-weighted and
  // REV-ASP keeps the group's sale value (SUM(Q x ASP) / SUM(REV-QTY)).
  for (const b of ['WO_STR', 'WITH_STR']) {
    const q = `IFF(r.${b}_ACP IS NULL, NULL, r.${b}_FINAL_Q)`;
    const acp = `SUM(r.${b}_ACP * ${q}) / NULLIF(SUM(${q}), 0)`;
    const rasp = `SUM(${q} * r.ASP) / NULLIF(SUM(r.${b}_REV_QTY), 0)`;
    cols.push(`${acp} AS ${b}_ACP`, `${rasp} AS ${b}_REV_ASP`,
              `${rasp} / NULLIF(${acp}, 0) - 1 AS ${b}_GM_PCT`, sum(`r.${b}_REV_QTY`, `${b}_REV_QTY`));
  }
  cols.push(`MAX(r.SAVED_AT) AS SAVED_AT`, one('r.SAVED_BY', 'SAVED_BY'));
  if (live) for (const c of VET_METRICS) cols.push(sum(`r.${c}`, c));
  cols.push(sum('smd.BGT_DISP_FIX', 'BGT_DISP_FIX'), sum('smd.DISP_QTY', 'BGT_DISP_QTY'),
            sum('smd.BGT_DISP_AREA', 'BGT_DISP_AREA'), sum('smd.DISP_VALUE', 'SMD_DISP_VALUE'));
  return {
    select: cols.join(',\n           '),
    groupBy: groupKeys.map(k => MPR_GROUP_DIMS[k]).join(', '),
  };
}

// Output columns a grouped grid may sort on (the subquery exposes all of them).
const MPR_GROUP_SORTABLE = new Set([
  'ROW_COUNT', 'STORE_CNT', ...Object.keys(MPR_GROUP_DIMS), 'FY', 'MONTH_NAME', 'MONTH_YEAR', 'ASP', 'ST_OP_DATE',
  ...[1, 2, 3, 4].flatMap(n => ['LYSP_QTY', 'LYSP_VAL', 'ACT_QTY', 'ACT_VAL', 'ACT_GM', 'GR_PCT', 'VAL_GR_PCT', 'MAJCAT_OWN_GR', 'ST_MAJCAT_GR_PCT', 'SUBDIV_ACT_VAL', 'SUBDIV_LYSP_VAL', 'SUBDIV_OWN_GR', 'ST_SUBDIV_SSN_GR_PCT', 'INTERNAL_GR', 'SALE_Q']
    .map(c => `B${n}_${c}`).concat(`REV_B${n}_ACT_QTY`)),
  'REV_LYSP_QTY2', 'REV_LYSP_QTY1', 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL',
  'LYSM_SALE_Q', 'REV_LYSM_QTY1', 'REV_LYSM_QTY2', 'LYSM_SALE_V', 'LYSM_GM_VAL',
  'BGT_RXL', 'LYSP_RXL', 'MIN_RXL_GR_QTY', 'MIN_LYSP_QTY', 'MIN_LYSP_VAL_QTY', 'MIN_LYSP_VAL', 'PLAN_QTY', 'PLAN_VAL',
  'B1_GR_PCT_QTY', 'B2_GR_PCT_QTY', 'B3_GR_PCT_QTY', 'B4_GR_PCT_QTY',
  'B1_GR_PCT_VAL', 'B2_GR_PCT_VAL', 'B3_GR_PCT_VAL', 'B4_GR_PCT_VAL',
  'REV_SSN', 'BGT_W_CONT_PCT', 'INT_LYSM_W_CONT_PCT', 'LYSM_W_CONT_PCT', 'W_SALES', 'SALE_VAL_WITH_WINTER',
  'DISP_VALUE', 'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL', 'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
  'INTIAL_SALE_Q', 'INTIAL_SALE_V', 'RETAIL_FINAL_V', 'RETAIL_FINAL_Q', 'WO_STR_FINAL_V', 'WO_STR_FINAL_Q',
  'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V', 'AREA', 'PSF', 'LISTING', 'FINAL_SALE_SRC',
  'BGT_DISP_FIX', 'BGT_DISP_QTY', 'BGT_DISP_AREA', 'SMD_DISP_VALUE',
  'WO_STR_ACP', 'WO_STR_REV_ASP', 'WO_STR_GM_PCT', 'WO_STR_REV_QTY',
  'WITH_STR_ACP', 'WITH_STR_REV_ASP', 'WITH_STR_GM_PCT', 'WITH_STR_REV_QTY',
  'STR_SALE_DIV', 'STR_SALE_Q', 'STR_SALE_V',
]);
const G_FY_MONTH_RANK = `IFF(g.FY_MONTH >= 4, g.FY_MONTH - 4, g.FY_MONTH + 9)`;

/** ORDER BY over the grouped subquery g: a chosen output column, else the groups. */
function monthResultGroupedOrder(groupKeys, sortKey, sortDir) {
  const byGroups = groupKeys.map(k => (k === 'FY_MONTH' ? G_FY_MONTH_RANK : `g.${k}`)).join(', ');
  if (sortKey && MPR_GROUP_SORTABLE.has(sortKey)) {
    const k = sortKey === 'FY_MONTH' ? G_FY_MONTH_RANK : `g.${sortKey}`;
    return `${k} ${sortDir} NULLS LAST, ${byGroups}`;
  }
  return byGroups;
}

router.get('/month-plan-result', requirePermission('aks_pm_saved:view'), asyncHandler(async (req, res) => {
  const { page = 1, limit = 500, sort_col, sort_dir } = req.query;
  if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
  const cfg = MONTH_RESULT_CFG;
  const { where } = planResultFilters(req.query, cfg);
  const offset = (Math.max(1, Number(page)) - 1) * Number(limit);

  const sortKey = sort_col ? String(sort_col).toUpperCase() : null;
  const sortDir = sort_dir === 'desc' ? 'DESC' : 'ASC';
  const orderBy = (sortKey && cfg.sortable[sortKey])
    ? `${cfg.sortable[sortKey]} ${sortDir}`
    : `${FY_MONTH_RANK} ASC, r.ST_CD ASC, r.MAJ_CAT ASC`;

  const MPR = resultFq(cfg, req.query);

  // Group by: same columns, one row per chosen-dimension combination.
  const groupKeys = mprGroupCols(req.query);
  if (groupKeys.length) {
    const gs = monthResultGroupedSelect(groupKeys, { live: vetColsLive(req.query) });
    const gOrder = monthResultGroupedOrder(groupKeys, sortKey, sortDir);
    const inner = `SELECT ${gs.select}
      FROM ${MPR} r ${SMD_JOIN}
      WHERE ${where}
      GROUP BY ${gs.groupBy}`;
    const gTotal = Number(await sf.scalar(`SELECT COUNT(*) FROM (${inner}) g`));
    const gData = await sf.query(`
      SELECT ROW_NUMBER() OVER (ORDER BY ${gOrder}) + ${offset} AS ID, g.*
        FROM (${inner}) g
       ORDER BY ${gOrder}
       LIMIT ${Number(limit)} OFFSET ${offset}`);
    return res.json({ total: gTotal, page: Number(page), limit: Number(limit), group_cols: groupKeys, data: gData });
  }

  const total = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${MPR} r ${SMD_JOIN} WHERE ${where}`));
  const data = await sf.query(`
    SELECT ROW_NUMBER() OVER (ORDER BY ${orderBy}) + ${offset} AS ID,
           r.FY, r.FY_MONTH, r.ST_CD, r.ST_NM, r.ST_OP_DATE, r.MAJ_CAT,
           r.SEG, r.DIV_CAT, r.SUB_DIV, r.SSN, r.REV_SSN, r.ASP,
           r.MONTH_NAME, r.MONTH_YEAR, r.STORE_STATUS, r.STATE,
           r.REF_GRP_NEW, r.REF_GRP_OLD,
           r.B1_LYSP_QTY, r.B1_LYSP_VAL, r.B1_LYSP_STK_Q, r.B1_LYSP_STK_V, r.B1_ACT_QTY, r.B1_ACT_VAL, r.B1_ACT_GM, r.REV_B1_ACT_QTY, r.B1_GR_PCT, r.B1_VAL_GR_PCT, r.B1_MAJCAT_OWN_GR, r.B1_MAJCAT_PEER_GR, r.B1_ST_MAJCAT_GR_PCT, r.B1_SUBDIV_ACT_VAL, r.B1_SUBDIV_LYSP_VAL, r.B1_SUBDIV_OWN_GR, r.B1_SUBDIV_PEER_GR, r.B1_ST_SUBDIV_SSN_GR_PCT, r.B1_INTERNAL_GR,
           r.B2_LYSP_QTY, r.B2_LYSP_VAL, r.B2_LYSP_STK_Q, r.B2_LYSP_STK_V, r.B2_ACT_QTY, r.B2_ACT_VAL, r.B2_ACT_GM, r.REV_B2_ACT_QTY, r.B2_GR_PCT, r.B2_VAL_GR_PCT, r.B2_MAJCAT_OWN_GR, r.B2_MAJCAT_PEER_GR, r.B2_ST_MAJCAT_GR_PCT, r.B2_SUBDIV_ACT_VAL, r.B2_SUBDIV_LYSP_VAL, r.B2_SUBDIV_OWN_GR, r.B2_SUBDIV_PEER_GR, r.B2_ST_SUBDIV_SSN_GR_PCT, r.B2_INTERNAL_GR,
           r.B3_LYSP_QTY, r.B3_LYSP_VAL, r.B3_LYSP_STK_Q, r.B3_LYSP_STK_V, r.B3_ACT_QTY, r.B3_ACT_VAL, r.B3_ACT_GM, r.REV_B3_ACT_QTY, r.B3_GR_PCT, r.B3_VAL_GR_PCT, r.B3_MAJCAT_OWN_GR, r.B3_MAJCAT_PEER_GR, r.B3_ST_MAJCAT_GR_PCT, r.B3_SUBDIV_ACT_VAL, r.B3_SUBDIV_LYSP_VAL, r.B3_SUBDIV_OWN_GR, r.B3_SUBDIV_PEER_GR, r.B3_ST_SUBDIV_SSN_GR_PCT, r.B3_INTERNAL_GR,
           r.B4_LYSP_QTY, r.B4_LYSP_VAL, r.B4_LYSP_STK_Q, r.B4_LYSP_STK_V, r.B4_ACT_QTY, r.B4_ACT_VAL, r.B4_ACT_GM, r.REV_B4_ACT_QTY, r.B4_GR_PCT, r.B4_VAL_GR_PCT, r.B4_MAJCAT_OWN_GR, r.B4_MAJCAT_PEER_GR, r.B4_ST_MAJCAT_GR_PCT, r.B4_SUBDIV_ACT_VAL, r.B4_SUBDIV_LYSP_VAL, r.B4_SUBDIV_OWN_GR, r.B4_SUBDIV_PEER_GR, r.B4_ST_SUBDIV_SSN_GR_PCT, r.B4_INTERNAL_GR,
           r.REV_LYSP_QTY2, r.REV_LYSP_QTY1,
           r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
           r.LYSM_SALE_Q, r.REV_LYSM_QTY1, r.REV_LYSM_QTY2, r.LYSM_SALE_V, r.LYSM_GM_VAL,
           r.STAT, ${MPR_LISTING} AS LISTING, ${MPR_FINAL_SRC} AS FINAL_SALE_SRC, r.BGT_RXL, r.LYSP_RXL, r.MIN_RXL_GR_QTY,
           r.MIN_LYSP_QTY, r.MIN_LYSP_VAL_QTY, r.MIN_LYSP_VAL,
           r.B1_GR_PCT_QTY, r.B2_GR_PCT_QTY, r.B3_GR_PCT_QTY, r.B4_GR_PCT_QTY,
           r.B1_GR_PCT_VAL, r.B2_GR_PCT_VAL, r.B3_GR_PCT_VAL, r.B4_GR_PCT_VAL,
           r.B1_SALE_Q, r.B2_SALE_Q, r.B3_SALE_Q, r.B4_SALE_Q,
           r.PLAN_QTY, r.PLAN_VAL, r.AVG_MIX_VAL, r.AVG_MIX_CNT_PCT, r.DISP_VALUE,
           r.BGT_SALE_AVG_QTY, r.BGT_SALE_AVG_VAL, r.SALE_WITH_STR_Q, r.SALE_WITH_STR_V,
           r.INTIAL_SALE_Q, r.INTIAL_SALE_V,
           r.RETAIL_FINAL_V, r.RETAIL_FINAL_Q,
           r.BGT_W_CONT_PCT, r.INT_LYSM_W_CONT_PCT, r.LYSM_W_CONT_PCT, r.W_SALES, r.SALE_VAL_WITH_WINTER,
           r.WO_STR_FINAL_V, r.WO_STR_FINAL_Q,
           r.WITH_STR_FINAL_Q, r.WITH_STR_FINAL_V,
           r.WO_STR_ACP, r.WO_STR_REV_ASP, r.WO_STR_GM_PCT, r.WO_STR_REV_QTY,
           r.WITH_STR_ACP, r.WITH_STR_REV_ASP, r.WITH_STR_GM_PCT, r.WITH_STR_REV_QTY,
           r.STR_SALE_DIV, r.STR_SALE_Q, r.STR_SALE_V,
           r.AREA, r.PSF,
           r.SAVED_AT, r.SAVED_BY${vetRowSelect(req.query)},
           smd.BGT_DISP_FIX, smd.DISP_QTY AS BGT_DISP_QTY, smd.BGT_DISP_AREA,
           smd.DISP_VALUE AS SMD_DISP_VALUE
    FROM ${MPR} r
    ${SMD_JOIN}
    WHERE ${where}
    ORDER BY ${orderBy}
    LIMIT ${Number(limit)} OFFSET ${offset}`);
  res.json({ total, page: Number(page), limit: Number(limit), data });
}));

router.get('/week-plan-result', requirePermission('aks_pw_saved:view'), asyncHandler(async (req, res) => {
  const { page = 1, limit = 500, sort_col, sort_dir } = req.query;
  if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
  const cfg = WEEK_RESULT_CFG;
  const { where } = planResultFilters(req.query, cfg);
  const offset = (Math.max(1, Number(page)) - 1) * Number(limit);

  const sortKey = sort_col ? String(sort_col).toUpperCase() : null;
  const sortDir = sort_dir === 'desc' ? 'DESC' : 'ASC';
  const orderBy = (sortKey && cfg.sortable[sortKey])
    ? `${cfg.sortable[sortKey]} ${sortDir}`
    : 'r.FY_WEEK ASC, r.ST_CD ASC, r.MAJ_CAT ASC';

  const WPR = T('WEEK_PLAN_RESULT');
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${WPR} r WHERE ${where}`));
  const data = await sf.query(`
    SELECT ROW_NUMBER() OVER (ORDER BY ${orderBy}) + ${offset} AS ID,
           r.FY, r.FY_WEEK, r.WEEK_LABEL, r.ST_CD, r.ST_NM, r.ST_OP_DATE, r.MAJ_CAT,
           r.SEG, r.DIV_CAT, r.SUB_DIV, r.SSN, r.ASP, r.STORE_STATUS, r.STATE,
           r.REF_GRP_NEW, r.REF_GRP_OLD,
           r.B1_LYSP_QTY, r.B1_LYSP_VAL, r.B1_ACT_QTY, r.B1_ACT_VAL, r.B1_ACT_GM, r.REV_B1_ACT_QTY, r.B1_GR_PCT,
           r.B2_LYSP_QTY, r.B2_LYSP_VAL, r.B2_ACT_QTY, r.B2_ACT_VAL, r.B2_ACT_GM, r.REV_B2_ACT_QTY, r.B2_GR_PCT,
           r.B3_LYSP_QTY, r.B3_LYSP_VAL, r.B3_ACT_QTY, r.B3_ACT_VAL, r.B3_ACT_GM, r.REV_B3_ACT_QTY, r.B3_GR_PCT,
           r.B4_LYSP_QTY, r.B4_LYSP_VAL, r.B4_ACT_QTY, r.B4_ACT_VAL, r.B4_ACT_GM, r.REV_B4_ACT_QTY, r.B4_GR_PCT,
           r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
           r.MIN_LYSP_QTY, r.MIN_LYSP_VAL,
           r.B1_SALE_Q, r.B2_SALE_Q, r.B3_SALE_Q, r.B4_SALE_Q,
           r.PLAN_QTY, r.PLAN_VAL, r.DISP_VALUE,
           r.BGT_SALE_AVG_QTY, r.BGT_SALE_AVG_VAL,
           r.SALE_WITH_STR_Q, r.SALE_WITH_STR_V,
           r.INTIAL_SALE_Q, r.INTIAL_SALE_V,
           r.RETAIL_FINAL_Q, r.RETAIL_FINAL_V,
           r.WO_STR_FINAL_Q, r.WO_STR_FINAL_V,
           r.WITH_STR_FINAL_Q, r.WITH_STR_FINAL_V,
           r.SAVED_AT, r.SAVED_BY
    FROM ${WPR} r
    WHERE ${where}
    ORDER BY ${orderBy}
    LIMIT ${Number(limit)} OFFSET ${offset}`);
  res.json({ total, page: Number(page), limit: Number(limit), data });
}));

/* ── Streamed .xlsx exports of a saved plan ──────────────────────────────────
   ExcelJS's streaming WorkbookWriter fed by sf.stream: rows go from Snowflake
   into the ZIP without ever being held in an array. The download starts within
   seconds and the heap stays flat regardless of row count. Buffering these was
   what OOM-killed this service before.
   ------------------------------------------------------------------------- */
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function styleColumns(ws, colDefs, { pctKeys, dateKeys, strKeys }) {
  ws.columns = colDefs.map(c => ({
    header: c.header, key: c.key, width: c.width || 14,
    style: {
      numFmt:    pctKeys.has(c.key)  ? '0.00%'
               : dateKeys.has(c.key) ? 'DD-MMM-YYYY'
               : strKeys.has(c.key)  ? '@'
               :                       NUM_FMT,
      alignment: {
        vertical: 'middle',
        horizontal: (strKeys.has(c.key) || dateKeys.has(c.key)) ? 'left' : 'right',
      },
    },
  }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).commit();
}

/* ── THE MONTH PLAN DETAIL EXPORT, ONCE (16-Nov-2026) ─────────────────────────
   Shared by the direct GET route and the background job (POST
   /month-plan-result-export-job). Month Plan Live is a whole approved month —
   ~3 lakh rows x ~160 columns — and as one long request it was cut by the
   proxies in front (Cloudflare / nginx), the same failure Day Wise had. It
   writes to any Writable (the response, or the job's temp file).
     beforeWrite(filename)  once the pre-scan is done, before byte one
     onTotal(n)             rows to write (detail only)
     onRow(n)               rows written so far
     isCancelled()          true -> the read stops with EXPORT_ABANDONED
   Past Excel's sheet limit it SPILLS onto 'Saved Plan (2)', … instead of
   writing a file Excel refuses to open. */
async function mprExportCore(query, out, opts = {}) {
  const req = { query };
  {
    {
      const ExcelJS = require('exceljs');
      const fyClean   = String(req.query.fy).replace(/\\/g, '').replace(/'/g, '');
      const monthArr  = req.query.months ? String(req.query.months).split(',').map(Number).filter(n => !isNaN(n)) : [];
      const monthFilt = monthArr.length ? `AND FY_MONTH IN (${monthArr.join(',')})` : '';
      const stFilt    = req.query.st_cd      ? `AND ST_CD      = '${esc(req.query.st_cd)}'`      : '';
      const catFilt   = req.query.maj_cat    ? `AND MAJ_CAT    = '${esc(req.query.maj_cat)}'`    : '';
      const sessFilt  = req.query.session_id ? `AND SESSION_ID = '${esc(req.query.session_id)}'` : '';
      // Bare scope for the single-table pre-scan. The streamed SELECT uses the
      // grid's own WHERE (planResultFilters: scope + column filters), below.
      const scope   = `FY = '${fyClean}' ${monthFilt} ${stFilt} ${catFilt} ${sessFilt}`;

      const MONTH_NAMES = DWC_EXPORT_MONTHS;
      const monthLabel  = monthArr.map(m => MONTH_NAMES[m] || m).join('_') || 'All';
      const filename    = `SalePlan_${fyClean}_${monthLabel}.xlsx`;
      const MPR = resultFq(MONTH_RESULT_CFG, req.query);

      // Pre-scan: which Bx groups carry any data? Empty base columns are dropped
      // from the sheet entirely rather than exported as a wall of zeroes.
      const sc = await sf.queryOne(`
        SELECT COALESCE(MAX(ABS(B2_LYSP_QTY)), 0) AS B2CNT,
               COALESCE(MAX(ABS(B3_LYSP_QTY)), 0) AS B3CNT,
               COALESCE(MAX(ABS(B4_LYSP_QTY)), 0) AS B4CNT,
               COALESCE(MAX(ABS(B2_SALE_Q)),   0) AS B2SQ,
               COALESCE(MAX(ABS(B3_SALE_Q)),   0) AS B3SQ,
               COALESCE(MAX(ABS(B4_SALE_Q)),   0) AS B4SQ
        FROM ${MPR} WHERE ${scope}`) || {};
      const hasB2 = Number(sc.B2CNT) > 0 || Number(sc.B2SQ) > 0;
      const hasB3 = Number(sc.B3CNT) > 0 || Number(sc.B3SQ) > 0;
      const hasB4 = Number(sc.B4CNT) > 0 || Number(sc.B4SQ) > 0;

      const fmt = {
        pctKeys: new Set(['B1_GR_PCT', 'B1_VAL_GR_PCT', 'B2_GR_PCT', 'B2_VAL_GR_PCT',
                          'B3_GR_PCT', 'B3_VAL_GR_PCT', 'B4_GR_PCT', 'B4_VAL_GR_PCT',
                          'AVG_MIX_CNT_PCT', ...MPR_GR_RATIO_KEYS,
                          'BGT_W_CONT_PCT', 'INT_LYSM_W_CONT_PCT', 'LYSM_W_CONT_PCT']),
        dateKeys: new Set(['ST_OP_DATE']),
        strKeys: new Set(['FY', 'FY_MONTH', 'MONTH_NAME', 'MONTH_YEAR', 'ST_CD', 'ST_NM', 'MAJ_CAT',
                          'SEG', 'DIV_CAT', 'SUB_DIV', 'SSN', 'REV_SSN', 'STORE_STATUS', 'STATE',
                          'REF_GRP_NEW', 'REF_GRP_OLD', 'STAT', 'SAVED_AT', 'SAVED_BY']),
      };
      const bBlock = n => [
        { header: `B${n} LYSP Qty`,    key: `B${n}_LYSP_QTY`,    width: 12 },
        { header: `B${n} LYSP Val`,    key: `B${n}_LYSP_VAL`,    width: 12 },
        { header: `REV B${n} Act Qty`, key: `REV_B${n}_ACT_QTY`, width: 14 },
        { header: `B${n} Act Qty`,     key: `B${n}_ACT_QTY`,     width: 12 },
        { header: `B${n} Act VAL`,     key: `B${n}_ACT_VAL`,     width: 12 },
        { header: `B${n} ACT GM_V`,    key: `B${n}_ACT_GM`,      width: 12 },
        { header: `B${n} GR%`,         key: `B${n}_GR_PCT`,      width: 10 },
        { header: `B${n} VAL GR%`,     key: `B${n}_VAL_GR_PCT`,  width: 10 },
        { header: `B${n} ST-MAJ_CAT OWN GR`,    key: `B${n}_MAJCAT_OWN_GR`,        width: 14 },
        { header: `B${n} AVG MAJ_CAT GR`,       key: `B${n}_MAJCAT_PEER_GR`,       width: 14 },
        { header: `B${n} ST-MAJ_CAT GR`,        key: `B${n}_ST_MAJCAT_GR_PCT`,     width: 14 },
        { header: `B${n}-ACT-SUB DIV`,          key: `B${n}_SUBDIV_ACT_VAL`,       width: 14 },
        { header: `B${n}-LYSP-SUB DIV`,         key: `B${n}_SUBDIV_LYSP_VAL`,      width: 14 },
        { header: `B${n} SUB_DIV-SSN OWN GR`,   key: `B${n}_SUBDIV_OWN_GR`,        width: 16 },
        { header: `B${n} AVG SUB_DIV-SSN GR`,   key: `B${n}_SUBDIV_PEER_GR`,       width: 16 },
        { header: `B${n} ST-SUB_DIV-SSN GR`,    key: `B${n}_ST_SUBDIV_SSN_GR_PCT`, width: 16 },
        { header: `B${n} Internal GR`, key: `B${n}_INTERNAL_GR`, width: 14 },
      ];
      const colDefs = [
        { header: 'FY',           key: 'FY',           width: 10 },
        { header: 'Month No',     key: 'FY_MONTH',     width: 8  },
        { header: 'Month',        key: 'MONTH_NAME',   width: 10 },
        { header: 'Month-Year',   key: 'MONTH_YEAR',   width: 12 },
        { header: 'Store Code',   key: 'ST_CD',        width: 10 },
        { header: 'Store Name',   key: 'ST_NM',        width: 22 },
        { header: 'Status',       key: 'STORE_STATUS', width: 8  },
        { header: 'State',        key: 'STATE',        width: 12 },
        { header: 'ST OP DATE',   key: 'ST_OP_DATE',   width: 14 },
        { header: 'Ref Grp New',  key: 'REF_GRP_NEW',  width: 12 },
        { header: 'Ref Grp Old',  key: 'REF_GRP_OLD',  width: 12 },
        { header: 'Segment',      key: 'SEG',          width: 8  },
        { header: 'Division',     key: 'DIV_CAT',      width: 10 },
        { header: 'Sub Division', key: 'SUB_DIV',      width: 12 },
        { header: 'Category',     key: 'MAJ_CAT',      width: 24 },
        { header: 'Season',       key: 'SSN',          width: 10 },
        { header: 'REV SSN',      key: 'REV_SSN',      width: 8  },
        { header: 'ASP',          key: 'ASP',          width: 10 },
        ...bBlock(1),
        ...(hasB2 ? bBlock(2) : []),
        ...(hasB3 ? bBlock(3) : []),
        ...(hasB4 ? bBlock(4) : []),
        { header: 'REV LYSP QTY-2',   key: 'REV_LYSP_QTY2',    width: 14 },
        { header: 'REV LYSP QTY-1',   key: 'REV_LYSP_QTY1',    width: 14 },
        { header: 'LYSP Qty',         key: 'LYSP_SALE_Q',      width: 12 },
        { header: 'LYSP Value',       key: 'LYSP_SALE_V',      width: 12 },
        { header: 'LYSP GM',          key: 'LYSP_GM_VAL',      width: 12 },
        { header: 'REV LYSM QTY-2',   key: 'REV_LYSM_QTY2',    width: 14 },
        { header: 'REV LYSM QTY-1',   key: 'REV_LYSM_QTY1',    width: 14 },
        { header: 'LYSM Qty',         key: 'LYSM_SALE_Q',      width: 12 },
        { header: 'LYSM Value',       key: 'LYSM_SALE_V',      width: 12 },
        { header: 'LYSM GM',          key: 'LYSM_GM_VAL',      width: 12 },
        { header: 'STAT',             key: 'STAT',             width: 8  },
        { header: 'LISTING',          key: 'LISTING',          width: 8  },
        { header: 'BGT RXL',          key: 'BGT_RXL',          width: 10 },
        { header: 'LYSP RXL',         key: 'LYSP_RXL',         width: 10 },
        { header: 'MIN RXL GR% QTY',  key: 'MIN_RXL_GR_QTY',   width: 14 },
        { header: 'Min LYSP Qty',     key: 'MIN_LYSP_QTY',     width: 12 },
        { header: 'Min LYSP Val QTY', key: 'MIN_LYSP_VAL_QTY', width: 14 },
        { header: 'Min LYSP Val',     key: 'MIN_LYSP_VAL',     width: 12 },
        { header: 'B1 GR% QTY',       key: 'B1_GR_PCT_QTY',    width: 12 },
        ...(hasB2 ? [{ header: 'B2 GR% QTY', key: 'B2_GR_PCT_QTY', width: 12 }] : []),
        ...(hasB3 ? [{ header: 'B3 GR% QTY', key: 'B3_GR_PCT_QTY', width: 12 }] : []),
        ...(hasB4 ? [{ header: 'B4 GR% QTY', key: 'B4_GR_PCT_QTY', width: 12 }] : []),
        { header: 'B1 GR% VAL',       key: 'B1_GR_PCT_VAL',    width: 12 },
        ...(hasB2 ? [{ header: 'B2 GR% VAL', key: 'B2_GR_PCT_VAL', width: 12 }] : []),
        ...(hasB3 ? [{ header: 'B3 GR% VAL', key: 'B3_GR_PCT_VAL', width: 12 }] : []),
        ...(hasB4 ? [{ header: 'B4 GR% VAL', key: 'B4_GR_PCT_VAL', width: 12 }] : []),
        { header: 'B1 Sale-Q',        key: 'B1_SALE_Q',        width: 12 },
        ...(hasB2 ? [{ header: 'B2 Sale-Q', key: 'B2_SALE_Q', width: 12 }] : []),
        ...(hasB3 ? [{ header: 'B3 Sale-Q', key: 'B3_SALE_Q', width: 12 }] : []),
        ...(hasB4 ? [{ header: 'B4 Sale-Q', key: 'B4_SALE_Q', width: 12 }] : []),
        { header: 'Plan Qty',         key: 'PLAN_QTY',         width: 12 },
        { header: 'Plan Val',         key: 'PLAN_VAL',         width: 12 },
        { header: 'AVG MIX VAL',      key: 'AVG_MIX_VAL',      width: 14 },
        { header: 'AVG MIX CNT%',     key: 'AVG_MIX_CNT_PCT',  width: 14 },
        // FIXTURE / DISP-QTY / DISP-VAL: Store Month Disp upload (SLV_STORE_MONTH_DISP)
        { header: 'FIXTURE',          key: 'BGT_DISP_FIX',     width: 12 },
        { header: 'DISP-QTY',         key: 'BGT_DISP_QTY',     width: 12 },
        { header: 'DISP-VAL',         key: 'SMD_DISP_VALUE',   width: 12 },
        { header: 'BGT Sale Avg Val', key: 'BGT_SALE_AVG_VAL', width: 16 },
        { header: 'BGT Sale Avg Qty', key: 'BGT_SALE_AVG_QTY', width: 16 },
        { header: 'Sale with Str Q',  key: 'SALE_WITH_STR_Q',  width: 14 },
        { header: 'Sale with Str V',  key: 'SALE_WITH_STR_V',  width: 14 },
        { header: 'INTIAL SALE_V',    key: 'INTIAL_SALE_V',    width: 12 },
        { header: 'INTIAL SALE_Q',    key: 'INTIAL_SALE_Q',    width: 12 },
        { header: 'Retail Final V',   key: 'RETAIL_FINAL_V',   width: 14 },
        { header: 'Retail Final Q',   key: 'RETAIL_FINAL_Q',   width: 14 },
        { header: 'BGT W CONT%',      key: 'BGT_W_CONT_PCT',       width: 12 },
        { header: 'INT LYSM W CONT%', key: 'INT_LYSM_W_CONT_PCT',  width: 14 },
        { header: 'LYSM W CONT%',     key: 'LYSM_W_CONT_PCT',      width: 12 },
        { header: 'W-SALES',          key: 'W_SALES',              width: 12 },
        { header: 'SALE VAL WITH WINTER', key: 'SALE_VAL_WITH_WINTER', width: 16 },
        { header: 'WO STR Final V',   key: 'WO_STR_FINAL_V',   width: 14 },
        { header: 'WO STR Final Q',   key: 'WO_STR_FINAL_Q',   width: 14 },
        { header: 'With STR Final Q', key: 'WITH_STR_FINAL_Q', width: 14 },
        { header: 'With STR Final V', key: 'WITH_STR_FINAL_V', width: 14 },
        { header: 'FINAL SALE SRC',   key: 'FINAL_SALE_SRC',   width: 20 },
        { header: 'AREA',             key: 'AREA',             width: 12 },
        { header: 'PSF',              key: 'PSF',              width: 12 },
        { header: 'Saved At',         key: 'SAVED_AT',         width: 18 },
        { header: 'Saved By',         key: 'SAVED_BY',         width: 14 },
        // After the operator's column sequence (06-Nov-2026): January revised
        // price (db-scripts/498), then STR SALE (db-scripts/520).
        { header: 'WO STR ACP',       key: 'WO_STR_ACP',       width: 12 },
        { header: 'WO STR REV-ASP',   key: 'WO_STR_REV_ASP',   width: 14 },
        { header: 'WO STR GM%',       key: 'WO_STR_GM_PCT',    width: 12 },
        { header: 'WO STR REV-QTY',   key: 'WO_STR_REV_QTY',   width: 14 },
        { header: 'With STR ACP',     key: 'WITH_STR_ACP',     width: 12 },
        { header: 'With STR REV-ASP', key: 'WITH_STR_REV_ASP', width: 14 },
        { header: 'With STR GM%',     key: 'WITH_STR_GM_PCT',  width: 12 },
        { header: 'With STR REV-QTY', key: 'WITH_STR_REV_QTY', width: 14 },
        { header: 'STR Sale Divisor', key: 'STR_SALE_DIV',     width: 12 },
        { header: 'STR Sale Q',       key: 'STR_SALE_Q',       width: 12 },
        { header: 'STR Sale V',       key: 'STR_SALE_V',       width: 14 },
      ];
      // Month Plan Live: the vetted plan beside the live one (db-scripts/537).
      if (vetColsLive(req.query)) colDefs.push(
        { header: 'Vetted WO STR V', key: 'VET_WO_STR_FINAL_V', width: 14 },
        { header: 'Vetted WO STR Q', key: 'VET_WO_STR_FINAL_Q', width: 14 },
        { header: 'Vetted With STR V', key: 'VET_WITH_STR_FINAL_V', width: 14 },
        { header: 'Vetted With STR Q', key: 'VET_WITH_STR_FINAL_Q', width: 14 });
      // Group by (the Detail grid's): same sheet, rolled up, with a Rows count
      // after the grouped dimensions. Dimensions that are not grouped still get
      // their column — blank where the group holds more than one value.
      const groupKeys = mprGroupCols(req.query);
      if (groupKeys.length) colDefs.unshift({ header: 'Rows', key: 'ROW_COUNT', width: 8 });

      /* THE DISPLAYED VIEW (operator, 15-Oct-2026). `cols` = the grid's visible
         columns in grid order, `labels` = their on-screen headings (JSON). A key
         the sheet does not carry is dropped; none known = every column, as
         before. Grouped, the Rows count stays first. */
      const wantCols = parseMulti(req.query.cols).map(k => String(k).toUpperCase());
      if (wantCols.length) {
        let labels = {};
        try { labels = JSON.parse(String(req.query.labels || '{}')) || {}; } catch (_) { labels = {}; }
        const byKey = Object.fromEntries(colDefs.map(c => [c.key, c]));
        const picked = wantCols.filter(k => k !== 'ROW_COUNT').map(k => byKey[k]).filter(Boolean)
          .map(c => (labels[c.key] ? { ...c, header: String(labels[c.key]).slice(0, 120) } : c));
        if (picked.length) {
          colDefs.splice(0, colDefs.length,
            ...(groupKeys.length ? [byKey.ROW_COUNT] : []), ...picked);
        }
      }
      // The grid's sort, so the file arrives in the order it was looked at.
      const sortKey = req.query.sort_col ? String(req.query.sort_col).toUpperCase() : null;
      const sortDir = req.query.sort_dir === 'desc' ? 'DESC' : 'ASC';
      // The grid's WHERE — scope plus header (column) filters — for detail too;
      // it used to apply the column filters only to a grouped file.
      const gridWhere = planResultFilters(req.query, MONTH_RESULT_CFG).where;
      const detailOrder = (sortKey && MONTH_RESULT_CFG.sortable[sortKey])
        ? `${MONTH_RESULT_CFG.sortable[sortKey]} ${sortDir}, ${FY_MONTH_RANK}, r.ST_CD, r.MAJ_CAT`
        : `${FY_MONTH_RANK}, r.ST_CD, r.MAJ_CAT`;

      const gs = groupKeys.length ? monthResultGroupedSelect(groupKeys, { live: vetColsLive(req.query) }) : null;
      if (!gs && opts.onTotal) {
        const c = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${MPR} r WHERE ${gridWhere}`);
        opts.onTotal(Number(c?.N) || 0);
      }
      opts.beforeWrite?.(filename);
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out });
      const SHEET_MAX = 1_000_000;   // Excel's per-sheet ceiling, with room for the header
      let ws = null, sheetNo = 0, inSheet = 0;
      // Awaited: starting the next sheet before the previous one is flushed into
      // the zip corrupts the workbook (see mpdwExportCore).
      const startSheet = async () => {
        if (ws) await ws.commit();
        sheetNo++;
        ws = workbook.addWorksheet(sheetNo === 1 ? 'Saved Plan' : `Saved Plan (${sheetNo})`);
        styleColumns(ws, colDefs, fmt);
        inSheet = 0;
      };
      await startSheet();
      // ExcelJS never says "slow down": without the gate 3 lakh x 160 cells pile
      // up in memory faster than the zip drains.
      const { gate } = xlsxBackpressure(out);
      const abandoned = () => Object.assign(new Error('export cancelled'), { code: 'EXPORT_ABANDONED' });
      let written = 0;

      // Numeric nulls become 0, string/date nulls become '' — matching the
      // original cell-for-cell.
      const nullAsEmpty = new Set([...fmt.strKeys, ...fmt.dateKeys]);
      const t0 = Date.now();
      const streamSql = gs ? `
        SELECT g.* FROM (
          SELECT ${gs.select}
            FROM ${MPR} r
            ${SMD_JOIN}
           WHERE ${gridWhere}
           GROUP BY ${gs.groupBy}) g
        ORDER BY ${monthResultGroupedOrder(groupKeys, sortKey, sortDir)}` : null;
      const rowCount = await sf.stream(streamSql || `
        SELECT r.FY, r.FY_MONTH, r.MONTH_NAME, r.MONTH_YEAR, r.ST_CD, r.ST_NM, r.MAJ_CAT,
               r.SEG, r.DIV_CAT, r.SUB_DIV, r.SSN, r.STORE_STATUS, r.STATE, r.ASP,
               r.ST_OP_DATE, r.REF_GRP_NEW, r.REF_GRP_OLD,
               r.B1_LYSP_QTY, r.B1_LYSP_VAL, r.REV_B1_ACT_QTY, r.B1_ACT_QTY, r.B1_ACT_VAL, r.B1_ACT_GM, r.B1_GR_PCT, r.B1_VAL_GR_PCT, r.B1_MAJCAT_OWN_GR, r.B1_MAJCAT_PEER_GR, r.B1_ST_MAJCAT_GR_PCT, r.B1_SUBDIV_ACT_VAL, r.B1_SUBDIV_LYSP_VAL, r.B1_SUBDIV_OWN_GR, r.B1_SUBDIV_PEER_GR, r.B1_ST_SUBDIV_SSN_GR_PCT, r.B1_INTERNAL_GR,
               r.B2_LYSP_QTY, r.B2_LYSP_VAL, r.REV_B2_ACT_QTY, r.B2_ACT_QTY, r.B2_ACT_VAL, r.B2_ACT_GM, r.B2_GR_PCT, r.B2_VAL_GR_PCT, r.B2_MAJCAT_OWN_GR, r.B2_MAJCAT_PEER_GR, r.B2_ST_MAJCAT_GR_PCT, r.B2_SUBDIV_ACT_VAL, r.B2_SUBDIV_LYSP_VAL, r.B2_SUBDIV_OWN_GR, r.B2_SUBDIV_PEER_GR, r.B2_ST_SUBDIV_SSN_GR_PCT, r.B2_INTERNAL_GR,
               r.B3_LYSP_QTY, r.B3_LYSP_VAL, r.REV_B3_ACT_QTY, r.B3_ACT_QTY, r.B3_ACT_VAL, r.B3_ACT_GM, r.B3_GR_PCT, r.B3_VAL_GR_PCT, r.B3_MAJCAT_OWN_GR, r.B3_MAJCAT_PEER_GR, r.B3_ST_MAJCAT_GR_PCT, r.B3_SUBDIV_ACT_VAL, r.B3_SUBDIV_LYSP_VAL, r.B3_SUBDIV_OWN_GR, r.B3_SUBDIV_PEER_GR, r.B3_ST_SUBDIV_SSN_GR_PCT, r.B3_INTERNAL_GR,
               r.B4_LYSP_QTY, r.B4_LYSP_VAL, r.REV_B4_ACT_QTY, r.B4_ACT_QTY, r.B4_ACT_VAL, r.B4_ACT_GM, r.B4_GR_PCT, r.B4_VAL_GR_PCT, r.B4_MAJCAT_OWN_GR, r.B4_MAJCAT_PEER_GR, r.B4_ST_MAJCAT_GR_PCT, r.B4_SUBDIV_ACT_VAL, r.B4_SUBDIV_LYSP_VAL, r.B4_SUBDIV_OWN_GR, r.B4_SUBDIV_PEER_GR, r.B4_ST_SUBDIV_SSN_GR_PCT, r.B4_INTERNAL_GR,
               r.REV_LYSP_QTY2, r.REV_LYSP_QTY1,
               r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
               r.LYSM_SALE_Q, r.REV_LYSM_QTY1, r.REV_LYSM_QTY2, r.LYSM_SALE_V, r.LYSM_GM_VAL,
               r.STAT, ${MPR_LISTING} AS LISTING, ${MPR_FINAL_SRC} AS FINAL_SALE_SRC, r.MIN_LYSP_QTY, r.MIN_LYSP_VAL_QTY, r.MIN_LYSP_VAL, r.BGT_RXL, r.LYSP_RXL, r.MIN_RXL_GR_QTY,
               r.B1_GR_PCT_QTY, r.B2_GR_PCT_QTY, r.B3_GR_PCT_QTY, r.B4_GR_PCT_QTY,
               r.B1_GR_PCT_VAL, r.B2_GR_PCT_VAL, r.B3_GR_PCT_VAL, r.B4_GR_PCT_VAL,
               r.B1_SALE_Q, r.B2_SALE_Q, r.B3_SALE_Q, r.B4_SALE_Q,
               r.PLAN_QTY, r.PLAN_VAL, r.AVG_MIX_VAL, r.AVG_MIX_CNT_PCT, r.DISP_VALUE,
               r.BGT_SALE_AVG_QTY, r.BGT_SALE_AVG_VAL, r.SALE_WITH_STR_Q, r.SALE_WITH_STR_V,
               r.INTIAL_SALE_Q, r.INTIAL_SALE_V,
               r.RETAIL_FINAL_V, r.RETAIL_FINAL_Q,
               r.REV_SSN, r.BGT_W_CONT_PCT, r.INT_LYSM_W_CONT_PCT, r.LYSM_W_CONT_PCT, r.W_SALES, r.SALE_VAL_WITH_WINTER,
               r.WO_STR_FINAL_V, r.WO_STR_FINAL_Q,
               r.WITH_STR_FINAL_Q, r.WITH_STR_FINAL_V,
               r.WO_STR_ACP, r.WO_STR_REV_ASP, r.WO_STR_GM_PCT, r.WO_STR_REV_QTY,
               r.WITH_STR_ACP, r.WITH_STR_REV_ASP, r.WITH_STR_GM_PCT, r.WITH_STR_REV_QTY,
               r.STR_SALE_DIV, r.STR_SALE_Q, r.STR_SALE_V,
               r.AREA, r.PSF,
               r.SAVED_AT, r.SAVED_BY${vetRowSelect(req.query)},
               smd.BGT_DISP_FIX, smd.DISP_QTY AS BGT_DISP_QTY,
               smd.DISP_VALUE AS SMD_DISP_VALUE
        FROM ${MPR} r
        ${SMD_JOIN}
        WHERE ${gridWhere}
        ORDER BY ${detailOrder}`, {}, async row => {
          if (opts.isCancelled?.() || out.destroyed) throw abandoned();
          if (inSheet >= SHEET_MAX) await startSheet();
          const cells = {};
          for (const k of Object.keys(row)) {
            const v = row[k];
            cells[k] = (v === null || v === undefined) ? (nullAsEmpty.has(k) ? '' : 0) : v;
            // Ratio -> growth (1.25 -> 0.25, shown 25%); a blank base stays blank, not -100%.
            if (MPR_GR_RATIO_KEYS.has(k)) cells[k] = (v === null || v === undefined) ? '' : Number(v) - 1;
          }
          ws.addRow({
            ...cells,
            FY_MONTH: MONTH_NAMES[row.FY_MONTH] || row.FY_MONTH,
            // Re-anchored to UTC midnight so ExcelJS writes the calendar date the
            // user stored, not that date shifted by the server's offset.
            ST_OP_DATE: row.ST_OP_DATE
              ? (() => { const d = new Date(row.ST_OP_DATE); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); })()
              : '',
            SAVED_AT: row.SAVED_AT ? new Date(row.SAVED_AT).toLocaleString('en-IN') : '',
          }).commit();
          inSheet++; written++; opts.onRow?.(written);
          return gate();
        });

      await ws.commit();
      await workbook.commit();   // finalises the ZIP and flushes to `out`
      console.log(`[aks month-plan-result-export] ${rowCount} rows, ${sheetNo} sheet(s) in ${Date.now() - t0}ms`);
      return { rows: rowCount, sheets: sheetNo, filename };
    }
  }
}

// GET /month-plan-result-export — direct download. The pages now use the
// background job below; this stays for scripts and old tabs.
router.get('/month-plan-result-export', requirePermission('aks_pm_saved:view'),
  asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    if (busy(res)) return;
    const releaseExportSlot = holdExportSlot(res);
    try {
      await mprExportCore(req.query, res, {
        beforeWrite: filename => {
          res.setHeader('Content-Type', XLSX_MIME);
          res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        },
      });
    } catch (err) {
      if (err?.code === 'EXPORT_ABANDONED') { console.log('[aks month-plan-result-export] abandoned by the client'); return; }
      console.error('[aks month-plan-result-export] error:', err.message);
      // Once streaming has begun the status line is gone; the client gets a
      // partial file and the cause is logged. Same trade-off as the original.
      if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    } finally { releaseExportSlot(); }
  }));

/* Background Month Plan export (16-Nov-2026): start / progress / download /
   cancel, on the Day Wise job machinery (runMpdwExportJob, type 'mpr'). Same
   query string as the direct route, so filters, grouping, columns and sort
   carry over. */
const mprJob = id => { const j = mpdwExportJobs.get(String(id)); return j && j.type === 'mpr' ? j : null; };
router.post('/month-plan-result-export-job', requirePermission('aks_pm_saved:view'),
  asyncHandler(async (req, res) => {
    if (!req.query.fy) return res.status(400).json({ error: 'fy required' });
    pruneMpdwExportJobs();
    const query = { ...req.query };
    const user = req.user?.username || null;
    const key = JSON.stringify([user, 'mpr', Object.keys(query).sort().map(k => [k, query[k]])]);
    for (const [oid, o] of mpdwExportJobs) {
      if (o.key === key && ['queued', 'preparing', 'writing'].includes(o.phase) && !o.cancelled) {
        o.lastPollAt = Date.now();
        return res.status(202).json({ ...mpdwExportJobView(oid, o), joined: true });
      }
    }
    const id = require('crypto').randomUUID();
    const j = { type: 'mpr', kind: 'xlsx', key, phase: 'queued', rows: 0, total: null, bytes: 0,
      createdAt: Date.now(), lastPollAt: Date.now(), user };
    mpdwExportJobs.set(id, j);
    runMpdwExportJob(id, j, query);   // settles on its own; every error lands on the job
    res.status(202).json(mpdwExportJobView(id, j));
  }));

router.get('/month-plan-result-export-job/:id', requirePermission('aks_pm_saved:view'),
  asyncHandler(async (req, res) => {
    const j = mprJob(req.params.id);
    if (!j) return res.status(404).json({ error: 'Export job not found — the planning service may have restarted, or the file expired. Run the export again.' });
    j.lastPollAt = Date.now();
    res.json(mpdwExportJobView(req.params.id, j));
  }));

router.get('/month-plan-result-export-job/:id/download', requirePermission('aks_pm_saved:view'),
  asyncHandler(async (req, res) => {
    const j = mprJob(req.params.id);
    if (!j || j.phase !== 'done' || !j.file) return res.status(404).json({ error: 'Export file not ready or expired — run the export again.' });
    res.download(j.file, j.filename || 'SalePlan.xlsx', { headers: { 'Content-Type': XLSX_MIME } });
  }));

router.delete('/month-plan-result-export-job/:id', requirePermission('aks_pm_saved:view'),
  asyncHandler(async (req, res) => {
    const j = mprJob(req.params.id);
    if (!j) return res.status(404).json({ error: 'Export job not found' });
    j.cancelled = true;
    if (j.out) j.out.destroy();
    res.json({ ok: true });
  }));

/* Weekly export, registered on BOTH verbs: the POST variant exists because a
   long session_id + week list overflows a URL. Identical output. */
async function weekPlanResultExport(req, res, src) {
  if (!src.fy) return res.status(400).json({ error: 'fy required' });
  if (busy(res)) return;
  const releaseExportSlot = holdExportSlot(res);
  try {
    const ExcelJS = require('exceljs');
    const fyClean  = String(src.fy).replace(/\\/g, '').replace(/'/g, '');
    const weekArr  = src.weeks ? String(src.weeks).split(',').map(Number).filter(n => !isNaN(n)) : [];
    const weekFilt = weekArr.length ? `AND FY_WEEK IN (${weekArr.join(',')})` : '';
    const stFilt   = src.st_cd      ? `AND ST_CD      = '${esc(src.st_cd)}'`      : '';
    const catFilt  = src.maj_cat    ? `AND MAJ_CAT    = '${esc(src.maj_cat)}'`    : '';
    const sessFilt = src.session_id ? `AND SESSION_ID = '${esc(src.session_id)}'` : '';
    const wkLabel  = weekArr.map(w => `WK-${String(w).padStart(2, '0')}`).join('_') || 'All';
    const filename = `WeekPlan_${fyClean}_${wkLabel}.xlsx`;

    const fmt = {
      pctKeys: new Set(['B1_GR_PCT', 'B1_VAL_GR_PCT', 'B2_GR_PCT', 'B2_VAL_GR_PCT',
                        'B3_GR_PCT', 'B3_VAL_GR_PCT', 'B4_GR_PCT', 'B4_VAL_GR_PCT']),
      dateKeys: new Set(['ST_OP_DATE']),
      strKeys: new Set(['FY', 'FY_WEEK', 'WEEK_LABEL', 'ST_CD', 'ST_NM', 'MAJ_CAT', 'SEG', 'DIV_CAT',
                        'SUB_DIV', 'SSN', 'STORE_STATUS', 'STATE', 'REF_GRP_NEW', 'REF_GRP_OLD',
                        'SAVED_AT', 'SAVED_BY']),
    };
    const bBlock = n => [
      { header: `B${n} LYSP Qty`,    key: `B${n}_LYSP_QTY`,    width: 12 },
      { header: `B${n} LYSP Val`,    key: `B${n}_LYSP_VAL`,    width: 12 },
      { header: `REV B${n} Act Qty`, key: `REV_B${n}_ACT_QTY`, width: 14 },
      { header: `B${n} Act Qty`,     key: `B${n}_ACT_QTY`,     width: 12 },
      { header: `B${n} Act VAL`,     key: `B${n}_ACT_VAL`,     width: 12 },
      { header: `B${n} ACT GM`,      key: `B${n}_ACT_GM`,      width: 12 },
      { header: `B${n} GR%`,         key: `B${n}_GR_PCT`,      width: 10 },
      { header: `B${n} VAL GR%`,     key: `B${n}_VAL_GR_PCT`,  width: 10 },
    ];
    const colDefs = [
      { header: 'FY',           key: 'FY',           width: 10 },
      { header: 'Week No',      key: 'FY_WEEK',      width: 8  },
      { header: 'Week',         key: 'WEEK_LABEL',   width: 8  },
      { header: 'Store Code',   key: 'ST_CD',        width: 10 },
      { header: 'Store Name',   key: 'ST_NM',        width: 22 },
      { header: 'Status',       key: 'STORE_STATUS', width: 8  },
      { header: 'State',        key: 'STATE',        width: 12 },
      { header: 'ST OP DATE',   key: 'ST_OP_DATE',   width: 14 },
      { header: 'Ref Grp New',  key: 'REF_GRP_NEW',  width: 12 },
      { header: 'Ref Grp Old',  key: 'REF_GRP_OLD',  width: 12 },
      { header: 'Segment',      key: 'SEG',          width: 8  },
      { header: 'Division',     key: 'DIV_CAT',      width: 10 },
      { header: 'Sub Division', key: 'SUB_DIV',      width: 12 },
      { header: 'Category',     key: 'MAJ_CAT',      width: 24 },
      { header: 'Season',       key: 'SSN',          width: 10 },
      { header: 'ASP',          key: 'ASP',          width: 10 },
      ...bBlock(1), ...bBlock(2), ...bBlock(3), ...bBlock(4),
      { header: 'LYSP Qty',         key: 'LYSP_SALE_Q',      width: 12 },
      { header: 'LYSP Value',       key: 'LYSP_SALE_V',      width: 12 },
      { header: 'LYSP GM',          key: 'LYSP_GM_VAL',      width: 12 },
      { header: 'Min LYSP Qty',     key: 'MIN_LYSP_QTY',     width: 12 },
      { header: 'Min LYSP Val',     key: 'MIN_LYSP_VAL',     width: 12 },
      { header: 'B1 Sale-Q',        key: 'B1_SALE_Q',        width: 12 },
      { header: 'B2 Sale-Q',        key: 'B2_SALE_Q',        width: 12 },
      { header: 'B3 Sale-Q',        key: 'B3_SALE_Q',        width: 12 },
      { header: 'B4 Sale-Q',        key: 'B4_SALE_Q',        width: 12 },
      { header: 'Plan Qty',         key: 'PLAN_QTY',         width: 12 },
      { header: 'Plan Val',         key: 'PLAN_VAL',         width: 12 },
      { header: 'DISP-QTY',         key: 'DISP_VALUE',       width: 12 },
      { header: 'BGT Sale Avg Qty', key: 'BGT_SALE_AVG_QTY', width: 16 },
      { header: 'BGT Sale Avg Val', key: 'BGT_SALE_AVG_VAL', width: 16 },
      { header: 'Sale with Str Q',  key: 'SALE_WITH_STR_Q',  width: 14 },
      { header: 'Sale with Str V',  key: 'SALE_WITH_STR_V',  width: 14 },
      { header: 'Initial Sale Q',   key: 'INTIAL_SALE_Q',    width: 12 },
      { header: 'Initial Sale V',   key: 'INTIAL_SALE_V',    width: 12 },
      { header: 'Retail Final Q',   key: 'RETAIL_FINAL_Q',   width: 14 },
      { header: 'Retail Final V',   key: 'RETAIL_FINAL_V',   width: 14 },
      { header: 'WO STR Final Q',   key: 'WO_STR_FINAL_Q',   width: 14 },
      { header: 'WO STR Final V',   key: 'WO_STR_FINAL_V',   width: 14 },
      { header: 'With STR Final Q', key: 'WITH_STR_FINAL_Q', width: 14 },
      { header: 'With STR Final V', key: 'WITH_STR_FINAL_V', width: 14 },
      { header: 'Saved At',         key: 'SAVED_AT',         width: 18 },
      { header: 'Saved By',         key: 'SAVED_BY',         width: 14 },
    ];

    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
    const ws = workbook.addWorksheet('Week Plan');
    styleColumns(ws, colDefs, fmt);

    const t0 = Date.now();
    const rowCount = await sf.stream(`
      SELECT FY, FY_WEEK, WEEK_LABEL, ST_CD, ST_NM, STORE_STATUS, STATE, ST_OP_DATE, REF_GRP_NEW, REF_GRP_OLD,
             SEG, DIV_CAT, SUB_DIV, MAJ_CAT, SSN, ASP,
             B1_LYSP_QTY, B1_LYSP_VAL, REV_B1_ACT_QTY, B1_ACT_QTY, B1_ACT_VAL, B1_ACT_GM, B1_GR_PCT, B1_VAL_GR_PCT,
             B2_LYSP_QTY, B2_LYSP_VAL, REV_B2_ACT_QTY, B2_ACT_QTY, B2_ACT_VAL, B2_ACT_GM, B2_GR_PCT, B2_VAL_GR_PCT,
             B3_LYSP_QTY, B3_LYSP_VAL, REV_B3_ACT_QTY, B3_ACT_QTY, B3_ACT_VAL, B3_ACT_GM, B3_GR_PCT, B3_VAL_GR_PCT,
             B4_LYSP_QTY, B4_LYSP_VAL, REV_B4_ACT_QTY, B4_ACT_QTY, B4_ACT_VAL, B4_ACT_GM, B4_GR_PCT, B4_VAL_GR_PCT,
             LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL,
             MIN_LYSP_QTY, MIN_LYSP_VAL,
             B1_SALE_Q, B2_SALE_Q, B3_SALE_Q, B4_SALE_Q,
             PLAN_QTY, PLAN_VAL, DISP_VALUE,
             BGT_SALE_AVG_QTY, BGT_SALE_AVG_VAL,
             SALE_WITH_STR_Q, SALE_WITH_STR_V, INTIAL_SALE_Q, INTIAL_SALE_V,
             RETAIL_FINAL_Q, RETAIL_FINAL_V, WO_STR_FINAL_Q, WO_STR_FINAL_V,
             WITH_STR_FINAL_Q, WITH_STR_FINAL_V,
             SAVED_AT, SAVED_BY
      FROM ${T('WEEK_PLAN_RESULT')}
      WHERE FY = '${fyClean}' ${weekFilt} ${stFilt} ${catFilt} ${sessFilt}
      ORDER BY FY_WEEK, ST_CD, MAJ_CAT`, {}, row => { ws.addRow(row).commit(); });

    await ws.commit();
    await workbook.commit();
    console.log(`[aks week-plan-result-export] ${rowCount} rows in ${Date.now() - t0}ms fy=${fyClean}`);
  } catch (err) {
    console.error('[aks week-plan-result-export] error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
  } finally { releaseExportSlot(); }
}

router.post('/week-plan-result-export', requirePermission('aks_pw_saved:view'),
  asyncHandler((req, res) => weekPlanResultExport(req, res, req.body || {})));
router.get('/week-plan-result-export', requirePermission('aks_pw_saved:view'),
  asyncHandler((req, res) => weekPlanResultExport(req, res, req.query || {})));

/* ============================================================================
   GROUP K — configuration and small lookups                      (5 endpoints)
   ============================================================================ */

// GET /configs — legacy config list, newest first.
// SALE_PLAN_CONFIG's identity ID is not migrated, so this orders by CREATED_AT
// DESC instead of ID DESC and synthesises ID with ROW_NUMBER() to keep the
// response shape identical. Nothing writes this table in the mirrored scope.
router.get('/configs', ANY_PLAN, asyncHandler(async (req, res) => {
  res.json(await sf.query(`
    SELECT ROW_NUMBER() OVER (ORDER BY CREATED_AT DESC, CONFIG_NAME) AS ID,
           CONFIG_NAME, BUDGET_FY, BUDGET_WEEK, STATUS, CREATED_AT
    FROM ${T('SALE_PLAN_CONFIG')}
    ORDER BY CREATED_AT DESC, CONFIG_NAME`));
}));

// GET /product-seasons — SSN codes, for the season-based min-LYSP config
router.get('/product-seasons', ANY_PLAN_OR_FIXTURE, asyncHandler(async (req, res) => {
  const rows = await sf.query(
    `SELECT DISTINCT SSN FROM ${DIM_PRODUCT} WHERE SSN IS NOT NULL AND SSN <> '' ORDER BY SSN`);
  res.json(rows.map(x => x.SSN));
}));

// GET /algo-params — the saved parameter set, or {}
//
// PARAMS_JSON here is VARCHAR(16777216), *not* VARIANT — unlike the JSON columns
// on the save logs, the ref periods and PLAN_JOB. This table is generated into
// 211 straight from the catalogue (nvarchar(max) -> VARCHAR), and only the
// hand-written tables in 212 got the sheet-06 VARIANT treatment. So it is read
// and written as plain text, which also keeps the stored bytes identical to SQL
// Server's. TO_JSON() on a VARCHAR is a compile error, not a no-op — caught by
// the smoke test rather than in UAT.
router.get('/algo-params', ANY_PLAN, asyncHandler(async (req, res) => {
  const row = await sf.queryOne(
    `SELECT PARAMS_JSON FROM ${T('SALE_PLAN_ALGO_PARAMS')}
     ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
  if (!row || !row.PARAMS_JSON) return res.json({});
  try { res.json(JSON.parse(row.PARAMS_JSON)); } catch { res.json({}); }
}));

// POST /algo-params — keep exactly ONE row.
// DOCUMENTED DEVIATION: MSSQL does UPDATE ... WHERE ID = MIN(ID), which relies
// on the identity column and lets superseded rows accumulate if one is ever
// inserted out of band. Without an identity there is nothing to order by, so
// this is DELETE + INSERT: the table holds at most one row, which is what the
// GET above (TOP 1) already assumed.
router.post('/algo-params', requireAny(['aks_pm_algo:view', 'aks_pw_algo:view']), asyncHandler(async (req, res) => {
  const tbl = T('SALE_PLAN_ALGO_PARAMS');
  await sf.transaction(async (q) => {
    await q(`DELETE FROM ${tbl}`);
    // Plain text, not TRY_PARSE_JSON — see the note on GET /algo-params.
    await q(`INSERT INTO ${tbl} (PARAMS_JSON, UPDATED_BY, UPDATED_AT)
             SELECT @json, @by, CURRENT_TIMESTAMP()`,
      { json: JSON.stringify(req.body), by: req.user?.username || 'system' });
  });
  const n = Number(await sf.scalar(`SELECT COUNT(*) FROM ${tbl}`));
  if (n !== 1) {
    // The real invariant for this table is "at most one row"; the registry's
    // UPDATED_AT key cannot express it, so it is checked directly.
    return res.status(409).json({
      error: `${tbl} must hold exactly one row after a save, found ${n}.`,
    });
  }
  res.json({ ok: true });
}));

// GET /current-fy — the newest FY in the weekly reference data + its week list
router.get('/current-fy', ANY_PLAN, asyncHandler(async (req, res) => {
  const fy = await sf.scalar(`SELECT MAX(FY_YEAR) FROM ${FCT_WK_REF}`);
  if (!fy) return res.json({ fy: null, weeks: [] });
  const weeks = await sf.query(`
    SELECT DISTINCT FY_WEEK AS N, 'WK-' || CAST(FY_WEEK AS VARCHAR(10)) AS LABEL
    FROM ${FCT_WK_REF} WHERE FY_YEAR = @fy ORDER BY FY_WEEK`, { fy });
  res.json({ fy, weeks: weeks.map(w => ({ n: w.N, label: w.LABEL })) });
}));

/* ============================================================================
   GROUP L — Reference Explorer                                    (5 endpoints)
   ============================================================================
   The BRD reference algorithm, run live over the weekly reference data: pick a
   plan FY + weeks and up to four base periods, and get one row per store x
   category x week with the base averages, the OLD/NEW store budget quantity
   (BRD REF5-REF22) and the derived budget columns.

   THE #fb TEMP TABLE IS GONE.
   The original materialises the filtered join into #fb, builds two indexes on
   it, pads it with an INSERT and then reads it three times. In Snowflake:
     * there are no indexes to build,
     * a session temp table is invisible to any other pooled connection, and
     * the optimiser handles a re-read CTE without help.
   So #fb becomes three chained CTEs — fb_base, fb_pad, fb — and the padding
   INSERT becomes fb_pad UNION ALL'd in. Same rows, one statement, no session
   state to leak between pooled connections.

   fb_pad is why "all 656 stores appear even with no history": every store from
   the store master is added for the plan FY/weeks with NULL measures. Suppressed
   when hide_no_history is set.
   ------------------------------------------------------------------------- */

// View-data result cache, keyed by a fingerprint of the whole query config.
const viewCache    = new Map();
const viewCacheLog = [];
const VIEW_CACHE_MAX = 10;
const VIEW_LIMIT     = 300000;

const toWkInts = arr => (arr || [])
  .map(w => parseInt(String(w).replace('WK-', ''), 10))
  .filter(n => Number.isFinite(n) && n > 0);

// Accept the current [{fy, weeks}] shape OR the legacy b_weeks + b_fy pair.
function normEntries(entries, fallbackWks, fallbackFy, fy) {
  if (Array.isArray(entries) && entries.length) {
    return entries
      .map(e => ({ fy: String(e.fy || '').replace(/\\/g, '').replace(/'/g, ''), wks: toWkInts(e.weeks || []) }))
      .filter(e => e.fy && e.wks.length > 0);
  }
  const wks = toWkInts(fallbackWks || []);
  if (!wks.length) return [];
  return [{ fy: String(fallbackFy || fy).replace(/\\/g, '').replace(/'/g, ''), wks }];
}

// AVG over the union of a base period's (FY, week) combinations.
const mkCondMulti = (entries, col) => {
  if (!entries || !entries.length) return 'CAST(NULL AS NUMBER(18,4))';
  const conds = entries.map(({ fy, wks }) => `(FY_YEAR='${fy}' AND FY_WEEK IN (${wks.join(',')}))`).join(' OR ');
  return `AVG(CASE WHEN ${conds} THEN ${col} END)`;
};

/**
 * Build the shared Reference Explorer statement.
 * @param {'view'|'export'} variant  the two callers project slightly different
 *        column sets (the export rounds every measure and carries store_name;
 *        the view carries ST_NM / st_op_date and the un-rounded values), so the
 *        difference is a parameter rather than two copies of a 120-line query.
 */
function refExploreSql(body, variant) {
  const {
    fy, weeks = [],
    b1_entries, b2_entries, b3_entries, b4_entries,
    b1_weeks = [], b2_weeks = [], b3_weeks = [], b4_weeks = [],
    b1_fy, b2_fy, b3_fy, b4_fy,
    st_cds = [], maj_cats = [], segs = [], divs = [], sub_divs = [],
    hide_no_history = false,
  } = body;

  const fyClean = String(fy).replace(/\\/g, '').replace(/'/g, '');
  const mainWks = toWkInts(weeks);
  const b1E = normEntries(b1_entries, b1_weeks, b1_fy, fy);
  const b2E = normEntries(b2_entries, b2_weeks, b2_fy, fy);
  const b3E = normEntries(b3_entries, b3_weeks, b3_fy, fy);
  const b4E = normEntries(b4_entries, b4_weeks, b4_fy, fy);
  const allBaseWks = [...new Set([...b1E, ...b2E, ...b3E, ...b4E].flatMap(e => e.wks))];
  const allFYs = [...new Set([fyClean, ...b1E.map(e => e.fy), ...b2E.map(e => e.fy),
                              ...b3E.map(e => e.fy), ...b4E.map(e => e.fy)])];
  const allWks     = [...new Set([...mainWks, ...allBaseWks])].join(',');
  const mainWksCsv = mainWks.join(',');
  const hasBase = !!(b1E.length || b2E.length || b3E.length || b4E.length);

  const stFilter  = st_cds.length   ? `AND r.ST_CD   IN (${inList(st_cds, 100)})` : '';
  const stFilterS = st_cds.length   ? `AND sm.ST_CD  IN (${inList(st_cds, 100)})` : '';
  const catFilter = maj_cats.length ? `AND r.MAJ_CAT IN (${inList(maj_cats, 100)})` : '';
  const pmFilt = `WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''`
    + (segs.length     ? ` AND SEG     IN (${inList(segs, 100)})` : '')
    + (divs.length     ? ` AND DIV     IN (${inList(divs, 100)})` : '')
    + (sub_divs.length ? ` AND SUB_DIV IN (${inList(sub_divs, 100)})` : '');

  const isExport = variant === 'export';
  // The two variants differ only in these three projections.
  const fbAttrs = isExport
    ? `COALESCE(sm.ST_NM,'')       AS STORE_NAME`
    : `COALESCE(sm.ST_NM,'')       AS ST_NM,
       sm.OP_DATE                  AS ST_OP_DATE`;
  const fbAttrsNull = isExport
    ? `COALESCE(sm.ST_NM,'')`
    : `COALESCE(sm.ST_NM,''), sm.OP_DATE`;
  const stepAttrs = isExport ? `f.STORE_NAME` : `f.ST_NM, f.ST_OP_DATE`;

  const baseE = { 1: b1E, 2: b2E, 3: b3E, 4: b4E };
  const bColsSafe = n => [
    ['LYSP_SALE_Q', `B${n}_LYSP_QTY`], ['LYSP_SALE_V', `B${n}_LYSP_VAL`],
    ['LYSP_GM_VAL', `B${n}_LYSP_GM`],  ['ACT_SALE_Q',  `B${n}_ACT_QTY`],
    ['ACT_SALE_V',  `B${n}_ACT_VAL`],  ['GM_VAL',      `B${n}_GM_VAL`],
  ].map(([src, alias]) => `${mkCondMulti(baseE[n], src)} AS ${alias}`).join(',\n             ');

  const allBasesCte = hasBase ? `
    all_bases AS (
      SELECT ST_CD, MAJ_CAT,
             ${bColsSafe(1)},
             ${bColsSafe(2)},
             ${bColsSafe(3)},
             ${bColsSafe(4)}
      FROM fb
      GROUP BY ST_CD, MAJ_CAT
    ),` : '';
  const BNAMES = [1, 2, 3, 4].flatMap(n =>
    [`B${n}_LYSP_QTY`, `B${n}_LYSP_VAL`, `B${n}_LYSP_GM`, `B${n}_ACT_QTY`, `B${n}_ACT_VAL`, `B${n}_GM_VAL`]);
  const baseColsSql = hasBase
    ? BNAMES.map(c => `ab.${c}`).join(', ')
    : BNAMES.map(c => `CAST(NULL AS NUMBER(18,4)) AS ${c}`).join(', ');
  const baseJoin = hasBase ? `LEFT JOIN all_bases ab ON ab.ST_CD = f.ST_CD AND ab.MAJ_CAT = f.MAJ_CAT` : '';
  const refCols = [1, 2, 3, 4]
    .map(n => baseE[n].length ? `COALESCE(ab.B${n}_ACT_QTY, 0) AS REF${n}_QTY` : `NULL AS REF${n}_QTY`)
    .join(',\n             ');

  // BRD REF5-REF14 (OLD store) / REF15-REF22 (NEW store).
  // T-SQL's (SELECT MAX(v) FROM (VALUES ...) x(v)) becomes GREATEST(...). Every
  // argument is already a CASE ... ELSE 0, so GREATEST's "NULL if any argument is
  // NULL" rule cannot fire; the trailing 0.0 keeps the floor at zero exactly as
  // the VALUES list did.
  const budgetQty = hasBase ? `CASE
        WHEN s.STORE_STATUS = 'OLD' THEN GREATEST(
          CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.LYSP_QTY_V,0)/s.B4_LYSP_VAL*COALESCE(s.ACT_QTY,0)      ELSE 0 END,
          CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B1_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B1_ACT_QTY,0)  ELSE 0 END,
          CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B2_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B2_ACT_QTY,0)  ELSE 0 END,
          CASE WHEN COALESCE(s.B4_LYSP_VAL,0)>0 THEN COALESCE(s.B3_LYSP_VAL,0)/s.B4_LYSP_VAL*COALESCE(s.B3_ACT_QTY,0)  ELSE 0 END,
          COALESCE(s.B4_LYSP_QTY,0) * 0.80,
          COALESCE(s.B3_LYSP_QTY,0) * 0.80,
          0.0)
        ELSE GREATEST(
          CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_BASE,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_BASE_QTY,0) ELSE 0 END,
          CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF1,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF1_QTY,0) ELSE 0 END,
          CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF2,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF2_QTY,0) ELSE 0 END,
          CASE WHEN COALESCE(sa.AVG_LYSP_REF4,0)>0 THEN COALESCE(sa.AVG_LYSP_REF3,0)/sa.AVG_LYSP_REF4*COALESCE(sa.AVG_REF3_QTY,0) ELSE 0 END,
          0.0)
      END` : `NULL`;

  const stateAvgsCte = hasBase ? `,
    state_avgs AS (
      SELECT WEEK, STATE, MAJ_CAT,
             AVG(COALESCE(ACT_QTY,0))   AS AVG_BASE_QTY,
             AVG(COALESCE(LYSP_QTY,0))  AS AVG_LYSP_BASE_QTY,
             AVG(COALESCE(LYSP_QTY_V,0)) AS AVG_LYSP_BASE,
             AVG(B1_ACT_QTY) AS AVG_REF1_QTY, AVG(B1_LYSP_VAL) AS AVG_LYSP_REF1,
             AVG(B2_ACT_QTY) AS AVG_REF2_QTY, AVG(B2_LYSP_VAL) AS AVG_LYSP_REF2,
             AVG(B3_ACT_QTY) AS AVG_REF3_QTY, AVG(B3_LYSP_VAL) AS AVG_LYSP_REF3,
             AVG(B3_LYSP_QTY) AS AVG_LYSP_REF3_QTY,
             AVG(B4_ACT_QTY) AS AVG_REF4_QTY, AVG(B4_LYSP_VAL) AS AVG_LYSP_REF4,
             AVG(B4_LYSP_QTY) AS AVG_LYSP_REF4_QTY
      FROM step1
      WHERE STORE_STATUS = 'OLD' AND LYSP_QTY IS NOT NULL
      GROUP BY WEEK, STATE, MAJ_CAT
    )` : '';

  const sql = `
    WITH pm_cats AS (
      SELECT DISTINCT MAJ_CAT FROM ${DIM_PRODUCT} ${pmFilt}
    ),
    fb_base AS (
      SELECT r.ST_CD, r.MAJ_CAT, r.FY_YEAR, r.FY_WEEK,
             UPPER(COALESCE(sm.STATUS,'OLD')) AS STORE_STATUS,
             COALESCE(sm.STATE,'')            AS STATE,
             -- 0, NOT ''. REF_GRP_NEW / REF_GRP_OLD are NUMBER on SLV_DIM_STORE
             -- (they are nvarchar on the plan RESULT tables — the same name, two
             -- types, in one module). The T-SQL original writes ISNULL(x,'') and
             -- only survives because MSSQL implicitly converts '' to 0 for an int
             -- column. Snowflake refuses: "Numeric value '' is not recognized".
             -- COALESCE(x, 0) reproduces what MSSQL actually returns, so the
             -- downstream ref-group maps and their falsy checks behave identically.
             COALESCE(sm.REF_GRP_NEW, 0)      AS REF_GRP_NEW,
             COALESCE(sm.REF_GRP_OLD, 0)      AS REF_GRP_OLD,
             ${fbAttrs},
             r.WK_START_DT, r.WK_END_DT,
             r.LYSP_SALE_Q, r.LYSP_SALE_V, r.LYSP_GM_VAL,
             r.ACT_SALE_Q,  r.ACT_SALE_V,  r.GM_VAL
      FROM ${FCT_WK_REF} r
      INNER JOIN ${DIM_STORE} sm ON sm.ST_CD = r.ST_CD
      INNER JOIN pm_cats pm      ON pm.MAJ_CAT = r.MAJ_CAT
      WHERE r.FY_YEAR IN (${inList(allFYs, 20)}) AND r.FY_WEEK IN (${allWks}) ${stFilter} ${catFilter}
    ),
    ${hide_no_history ? `fb AS (SELECT * FROM fb_base),` : `
    fb_pad AS (
      SELECT sm.ST_CD, cats.MAJ_CAT, '${fyClean}' AS FY_YEAR, wks.FY_WEEK,
             UPPER(COALESCE(sm.STATUS,'OLD')), COALESCE(sm.STATE,''),
             COALESCE(sm.REF_GRP_NEW, 0), COALESCE(sm.REF_GRP_OLD, 0),
             ${fbAttrsNull},
             NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM ${DIM_STORE} sm
      CROSS JOIN (SELECT DISTINCT MAJ_CAT FROM fb_base) cats
      CROSS JOIN (SELECT DISTINCT FY_WEEK FROM fb_base
                  WHERE FY_YEAR = '${fyClean}' AND FY_WEEK IN (${mainWksCsv})) wks
      WHERE NOT EXISTS (
        SELECT 1 FROM fb_base f2
        WHERE f2.ST_CD = sm.ST_CD AND f2.MAJ_CAT = cats.MAJ_CAT
          AND f2.FY_YEAR = '${fyClean}' AND f2.FY_WEEK = wks.FY_WEEK
      ) ${stFilterS}
    ),
    fb AS (SELECT * FROM fb_base UNION ALL SELECT * FROM fb_pad),`}
    cal AS (
      SELECT FY_FY_WK AS FY_WEEK,
             MIN(FY_WK_ST_DT)  AS FY_WK_ST_DT,
             MAX(FY_WK_END_DT) AS FY_WK_END_DT
      FROM ${DIM_CAL}
      WHERE FY = '${fyClean}'
      GROUP BY FY_FY_WK
    ),
    ${allBasesCte}
    step1 AS (
      SELECT f.FY_WEEK AS WEEK, f.FY_YEAR, f.ST_CD, f.MAJ_CAT,
             f.STORE_STATUS, f.STATE, f.REF_GRP_NEW, f.REF_GRP_OLD,
             ${stepAttrs},
             cal.FY_WK_ST_DT, cal.FY_WK_END_DT,
             f.LYSP_SALE_Q AS LYSP_QTY, f.LYSP_SALE_V AS LYSP_QTY_V, f.LYSP_GM_VAL AS LYSP_GM,
             f.ACT_SALE_Q  AS ACT_QTY,  f.ACT_SALE_V  AS ACT_VAL,   f.GM_VAL      AS ACT_GM,
             ${baseColsSql},
             ${refCols}
      FROM fb f
      LEFT JOIN cal ON cal.FY_WEEK = f.FY_WEEK
      ${baseJoin}
      WHERE f.FY_YEAR = '${fyClean}' AND f.FY_WEEK IN (${mainWksCsv})
    )${stateAvgsCte}
    SELECT t.*,
           CASE WHEN COALESCE(t.ASP,0) > 0 THEN ROUND(t.BUDGET_QTY * t.ASP, 0) ELSE NULL END AS BUDGET_VAL
    FROM (
      SELECT s.*,
             pm.SEG AS SEG, pm.DIV AS DIV_CAT, pm.SUB_DIV AS SUB_DIV, pm.SSN AS SSN, pm.ASP AS ASP,
             wrxl.RXL_VALUE AS RXL_VALUE, swd.DISP_VALUE AS DISP_VALUE,
             ${budgetQty} AS BUDGET_QTY
      FROM step1 s
      LEFT JOIN ${DIM_PRODUCT} pm ON pm.MAJ_CAT = s.MAJ_CAT
      ${hasBase ? `LEFT JOIN state_avgs sa ON sa.WEEK = s.WEEK AND sa.STATE = s.STATE AND sa.MAJ_CAT = s.MAJ_CAT` : ''}
      LEFT JOIN ${ST_WK_RXL} wrxl ON wrxl.ST_CD = s.ST_CD AND wrxl.FY_YEAR = '${fyClean}' AND wrxl.FY_WEEK = s.WEEK
      LEFT JOIN ${ST_WK_DISP} swd ON swd.ST_CD = s.ST_CD AND swd.MAJCAT = s.MAJ_CAT
                                 AND swd.FY_YEAR = '${fyClean}' AND swd.FY_WEEK = s.WEEK
    ) t
    ORDER BY t.ST_CD, t.MAJ_CAT, t.WEEK`;

  return { sql, fyClean, mainWks, b1E, b2E, b3E, b4E, hasBase };
}

// Every row key the JS math below reads, lower-cased from Snowflake's UPPERCASE
// so the ported formulas stay identical to the original line for line.
function lowerRefRow(r) {
  const o = {};
  for (const [k, v] of Object.entries(r)) o[k.toLowerCase()] = v;
  // The three keys the original reads in their original casing.
  o.ST_CD = r.ST_CD; o.MAJ_CAT = r.MAJ_CAT; o.FY_YEAR = r.FY_YEAR;
  o.FY_WK_ST_DT = r.FY_WK_ST_DT; o.FY_WK_END_DT = r.FY_WK_END_DT;
  o.week = r.WEEK;
  o.lysp_val = r.LYSP_QTY_V;   // step1 renames LYSP_SALE_V -> LYSP_QTY_V
  o.lysp_qty = r.LYSP_QTY;
  o.store_name = r.STORE_NAME ?? r.ST_NM;
  return o;
}

// POST /ref-data-explore-agg
router.post('/ref-data-explore-agg', ANY_PLAN, asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!body.fy) return res.status(400).json({ error: 'fy is required' });
  const built = refExploreSql(body, 'view');
  const { fyClean, mainWks, b1E, b2E, b3E, b4E } = built;
  if (!mainWks.length) return res.status(400).json({ error: 'weeks array required' });

  const cacheKey = JSON.stringify({
    fy: fyClean,
    wks: [...mainWks].sort((a, b) => a - b),
    b1: b1E, b2: b2E, b3: b3E, b4: b4E,
    st: [...(body.st_cds || [])].sort(), cats: [...(body.maj_cats || [])].sort(),
    segs: [...(body.segs || [])].sort(), divs: [...(body.divs || [])].sort(),
    subs: [...(body.sub_divs || [])].sort(),
    hide: !!body.hide_no_history,
  });
  const cacheLabel = `FY ${fyClean} · ${mainWks.length} wks `
    + `(${mainWks.slice(0, 3).map(w => `WK-${String(w).padStart(2, '0')}`).join(',')}${mainWks.length > 3 ? '…' : ''}) · `
    + `${(body.st_cds || []).length ? (body.st_cds || []).length + ' stores' : 'All stores'} · `
    + `${(body.maj_cats || []).length ? (body.maj_cats || []).length + ' cats' : 'All cats'}`;

  if (viewCache.has(cacheKey)) {
    console.log(`[aks ref-data-explore-agg] CACHE HIT: ${cacheLabel}`);
    return res.json({ ...viewCache.get(cacheKey), cached: true });
  }

  // Fetch LIMIT+1 so "is there more?" needs no second COUNT.
  const t0 = Date.now();
  const raw = await sf.query(`${built.sql} LIMIT ${VIEW_LIMIT + 1}`, {},
    { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  const query_ms  = Date.now() - t0;
  const fetched   = raw.length;
  const truncated = fetched > VIEW_LIMIT;
  const rows      = (truncated ? raw.slice(0, VIEW_LIMIT) : raw).map(lowerRefRow);
  console.log(`[aks ref-data-explore-agg] ${query_ms}ms | FY=${fyClean} | fetched=${fetched} truncated=${truncated}`);

  const payload = {
    data: rows,
    total_rows: truncated ? `>${VIEW_LIMIT}` : fetched,
    truncated,
    fy: fyClean, weeks: mainWks,
    b1_entries: b1E, b2_entries: b2E, b3_entries: b3E, b4_entries: b4E,
    query: built.sql,
    cached: false,
    cached_at: new Date().toISOString(),
    query_ms,
    cache_label: cacheLabel,
  };

  viewCache.set(cacheKey, payload);
  viewCacheLog.unshift({
    key: cacheKey, label: cacheLabel, cached_at: payload.cached_at, query_ms, rows: fetched,
    params: {
      fy: fyClean, weeks: body.weeks,
      b1_entries: body.b1_entries, b2_entries: body.b2_entries,
      b3_entries: body.b3_entries, b4_entries: body.b4_entries,
      st_cds: body.st_cds, maj_cats: body.maj_cats,
      segs: body.segs, divs: body.divs, sub_divs: body.sub_divs,
    },
  });
  if (viewCache.size > VIEW_CACHE_MAX) {
    viewCache.delete(viewCache.keys().next().value);
    if (viewCacheLog.length > VIEW_CACHE_MAX) viewCacheLog.pop();
  }

  res.json(payload);
}));

// GET /ref-data-cache — list cached view-data entries
router.get('/ref-data-cache', ANY_PLAN, asyncHandler(async (req, res) => {
  res.json(viewCacheLog.map(e => ({
    label: e.label, cached_at: e.cached_at, query_ms: e.query_ms, rows: e.rows, params: e.params,
  })));
}));

// DELETE /ref-data-cache — clear all
router.delete('/ref-data-cache', ANY_PLAN, asyncHandler(async (req, res) => {
  viewCache.clear();
  viewCacheLog.length = 0;
  res.json({ ok: true, message: 'Cache cleared' });
}));

// DELETE /ref-data-cache/:idx — remove one entry by index
router.delete('/ref-data-cache/:idx', ANY_PLAN, asyncHandler(async (req, res) => {
  const idx = parseInt(req.params.idx, 10);
  if (isNaN(idx) || idx < 0 || idx >= viewCacheLog.length) {
    return res.status(404).json({ error: 'Cache entry not found' });
  }
  viewCache.delete(viewCacheLog[idx].key);
  viewCacheLog.splice(idx, 1);
  res.json({ ok: true });
}));

/* POST /ref-explore-export — .xlsb download from a Reference Explorer config.
   The SQL comes from the shared builder; everything below it is the ORIGINAL
   JavaScript budget mathematics, carried over unchanged. It is pure arithmetic
   over the fetched rows and has no database dependency, so re-deriving it in SQL
   would be a rewrite of validated numbers for no gain.

   Sheets are split so a WEEK's rows are never spread across two sheets: Excel's
   hard limit is 1,048,576 rows and a week straddling the boundary would make the
   per-week totals in the sheet wrong. */
router.post('/ref-explore-export', ANY_PLAN, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const body = req.body || {};
  const {
    export_type = 'ref',              // 'ref' | 'budget' | 'all'
    cap_pct = 200, min_lysp_pct = 80,
    weekly_days = 7, lakh_factor = 100000, str_q_div = 120,
    bgt_avg_div = 31, bgt_special_stores = ['HO25'], bgt_special_divs = ['KIDS'],
    seasonal_codes,
  } = body;
  if (!body.fy || !(body.weeks || []).length) {
    return res.status(400).json({ error: 'fy and weeks are required' });
  }

  const built = refExploreSql(body, 'export');
  const { fyClean, mainWks, b1E, b2E, b3E, b4E, hasBase } = built;
  if (!mainWks.length) return res.status(400).json({ error: 'weeks array required' });

  const t0 = Date.now();
  const rows = (await sf.query(built.sql, {},
    { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' })).map(lowerRefRow);
  console.log(`[aks ref-explore-export] ${Date.now() - t0}ms | ${rows.length} rows`);

  // ── Column helpers ──
  const toCell = v => (v === null || v === undefined) ? 0 : v;
  const fmtDt  = v => v ? new Date(v).toLocaleDateString('en-IN') : '';
  const grCalc = (lyspVal, bLyspVal) => (bLyspVal && bLyspVal !== 0) ? (lyspVal / bLyspVal - 1) : 0;

  // Ref-group averages from OLD stores only: key = "week|ref_grp_old|MAJ_CAT"
  const rgAcc = {};
  rows.forEach(r => {
    if (!r.ref_grp_old || r.store_status !== 'OLD') return;
    const key = `${r.week}|${r.ref_grp_old}|${r.MAJ_CAT}`;
    if (!rgAcc[key]) rgAcc[key] = {};
    const add = (f, v) => {
      if (v == null) return;
      if (!rgAcc[key][f]) rgAcc[key][f] = { s: 0, n: 0 };
      rgAcc[key][f].s += Number(v); rgAcc[key][f].n++;
    };
    add('lysp', r.lysp_val);
    add('b1_lysp', r.b1_lysp_val); add('b2_lysp', r.b2_lysp_val);
    add('b3_lysp', r.b3_lysp_val); add('b4_lysp', r.b4_lysp_val);
  });
  const rgMap = {};
  Object.entries(rgAcc).forEach(([k, v]) => {
    rgMap[k] = Object.fromEntries(Object.entries(v).map(([f, { s, n }]) => [f, n ? s / n : null]));
  });

  // GR% / Sale-Q per row, store-type aware (bIdx = 1..4)
  const grForRow = (r, bIdx) => {
    if (r.store_status === 'NEW') {
      const a = rgMap[`${r.week}|${r.ref_grp_new}|${r.MAJ_CAT}`] || {};
      const bLyspAvg = a[`b${bIdx}_lysp`];
      return (bLyspAvg && a.lysp != null) ? (a.lysp / bLyspAvg - 1) : 0;
    }
    return grCalc(r.lysp_val, r[`b${bIdx}_lysp_val`]);
  };
  const saleQForRow = (r, bIdx, gr) => {
    const qty = r[`b${bIdx}_act_qty`];
    if (qty == null) return 0;
    return Math.round(Math.min(qty * (1 + gr), qty * (cap_pct / 100)) * 10) / 10;
  };
  const planQtyForRow = r => {
    if (r.store_status === 'UPC') return 0;
    const minLysp = r.lysp_qty != null ? r.lysp_qty * (min_lysp_pct / 100) : 0;
    const vals = [
      ...(b1E.length ? [saleQForRow(r, 1, grForRow(r, 1))] : []),
      ...(b2E.length ? [saleQForRow(r, 2, grForRow(r, 2))] : []),
      ...(b3E.length ? [saleQForRow(r, 3, grForRow(r, 3))] : []),
      ...(b4E.length ? [saleQForRow(r, 4, grForRow(r, 4))] : []),
      minLysp, 0,
    ];
    return Math.round(Math.max(...vals) * 10) / 10;
  };

  // Derived-column plan constants, from the request or the plan defaults.
  const LAKH        = Number(lakh_factor) || 100000;
  const BGT_DIV     = Number(bgt_avg_div) || 31;
  const SPEC_STORES = Array.isArray(bgt_special_stores) ? bgt_special_stores : ['HO25'];
  const SPEC_DIVS   = Array.isArray(bgt_special_divs)   ? bgt_special_divs   : ['KIDS'];
  const WEEKLY_DAYS = Number(weekly_days) || 7;
  const STR_Q_DIV   = Number(str_q_div)   || 120;
  // Seasonal = AKS_SILVER.SLV_SEASON_GROUP.IS_SEASONAL (db-scripts/503: HW, MW, W, PW),
  // plus any extra codes the request names. The product master has no plain W.
  const SSN_CODES   = [...new Set([
    ...(await getSeasonGroups()).seasonal,
    ...(Array.isArray(seasonal_codes) ? seasonal_codes.map(s => String(s).trim().toUpperCase()) : []),
  ])];

  const planValMap = {};
  rows.forEach(r => {
    const key = `${r.week}|${r.ST_CD}|${r.MAJ_CAT}`;
    const planQty = planQtyForRow(r);
    const aspV = r.asp || 0;
    planValMap[key] = { planQty, planVal: aspV > 0 ? planQty * aspV : 0 };
  });

  // X: AVERAGEIFS(planVal, ref_grp_old = this.ref_grp_new, MAJ_CAT, planVal > 0)
  const xAcc = {};
  rows.forEach(r => {
    if (!r.ref_grp_old) return;
    const pv = (planValMap[`${r.week}|${r.ST_CD}|${r.MAJ_CAT}`] || {}).planVal || 0;
    if (pv <= 0) return;
    const k = `${r.week}|${r.ref_grp_old}|${r.MAJ_CAT}`;
    if (!xAcc[k]) xAcc[k] = { sum: 0, n: 0 };
    xAcc[k].sum += pv; xAcc[k].n++;
  });
  const xMap = {};
  rows.forEach(r => {
    const a = xAcc[`${r.week}|${r.ref_grp_new}|${r.MAJ_CAT}`];
    xMap[`${r.week}|${r.ST_CD}|${r.MAJ_CAT}`] = a && a.n > 0 ? a.sum / a.n : 0;
  });

  // Y: X / SUMIFS(X by ST_CD)
  const storeSumX = {};
  rows.forEach(r => {
    const x = xMap[`${r.week}|${r.ST_CD}|${r.MAJ_CAT}`] || 0;
    storeSumX[`${r.week}|${r.ST_CD}`] = (storeSumX[`${r.week}|${r.ST_CD}`] || 0) + x;
  });
  const yMap = {};
  rows.forEach(r => {
    const key = `${r.week}|${r.ST_CD}|${r.MAJ_CAT}`;
    if (!r.ref_grp_new) { yMap[key] = 0; return; }
    const sumX = storeSumX[`${r.week}|${r.ST_CD}`] || 0;
    yMap[key] = sumX > 0 ? (xMap[key] || 0) / sumX : 0;
  });

  const bgtMap = {};
  rows.forEach(r => {
    const key = `${r.week}|${r.ST_CD}|${r.MAJ_CAT}`;
    const planQty = (planValMap[key] || {}).planQty || 0;
    const y = yMap[key] || 0;
    const rxlV = r.rxl_value || 0;
    const aspV = r.asp || 0;
    const bgtCalc = aspV > 0 ? y * rxlV * (LAKH / (aspV * BGT_DIV)) : 0;
    const isSpec = SPEC_STORES.includes(r.ST_CD) && SPEC_DIVS.includes(r.div_cat);
    const minLysp = r.lysp_qty != null ? r.lysp_qty * (min_lysp_pct / 100) : 0;
    let rawBgt;
    if (r.store_status === 'UPC') rawBgt = bgtCalc;
    else rawBgt = Math.max(minLysp, r.store_status === 'NEW' ? bgtCalc : (isSpec ? bgtCalc : 0), 0);
    bgtMap[key] = Math.max(rawBgt, planQty);
  });

  const woCapValMap = {};
  rows.forEach(r => {
    const key = `${r.week}|${r.ST_CD}|${r.MAJ_CAT}`;
    const aspV = r.asp || 0;
    woCapValMap[key] = aspV > 0 ? (bgtMap[key] || 0) * WEEKLY_DAYS * aspV : 0;
  });
  const storeWcvSum = {};
  rows.forEach(r => {
    const wcv = woCapValMap[`${r.week}|${r.ST_CD}|${r.MAJ_CAT}`] || 0;
    const sk = `${r.week}|${r.ST_CD}`;
    storeWcvSum[sk] = (storeWcvSum[sk] || 0) + wcv;
  });

  const derivedForRow = r => {
    const key = `${r.week}|${r.ST_CD}|${r.MAJ_CAT}`;
    const aspV = r.asp || 0;
    const rxlV = r.rxl_value || 0;
    const bgt  = bgtMap[key] || 0;
    const wcv  = woCapValMap[key] || 0;
    const X_st = storeWcvSum[`${r.week}|${r.ST_CD}`] || 0;
    const saleStrQ = r.disp_value > 0 ? r.disp_value / STR_Q_DIV : 0;
    const rtlRatio = X_st > 0 ? wcv / X_st : 0;
    const rtlMult  = Math.max(X_st, rxlV);
    const seasonal = SSN_CODES.includes(String(r.ssn || '').toUpperCase());
    const finalRetQ = rxlV === 0 ? 0 : (seasonal ? Math.max(0, rtlRatio * rtlMult) : rtlRatio * rtlMult);
    const finalRetV = aspV > 0 ? finalRetQ * LAKH / aspV : 0;
    const minLSV = Math.max((r.lysp_val || 0) * (min_lysp_pct / 100), 0);
    const woStrQ = rxlV <= 0 ? 0 : Math.max(
      (minLSV / LAKH) * WEEKLY_DAYS,
      X_st > 0 ? (wcv / X_st) * rxlV : 0);
    const woStrV = aspV > 0 ? woStrQ * LAKH / aspV : 0;
    const withStrQ = Math.max(aspV > 0 ? saleStrQ * aspV * WEEKLY_DAYS / LAKH : 0, woStrQ) * (rxlV > 0 ? 1 : 0);
    const withStrV = aspV > 0 ? withStrQ * LAKH / aspV : 0;
    return { bgt, bgtVal: aspV > 0 ? bgt * aspV : 0, saleStrQ, woCap: bgt * WEEKLY_DAYS,
             finalRetQ, finalRetV, woStrQ, woStrV, withStrQ, withStrV };
  };

  const bBlockCols = (n, entries) => entries.length ? [
    [`b${n}_lysp_qty`, `B${n} LYSP Qty (${entries.reduce((s, e) => s + e.wks.length, 0)}wk avg)`, r => r[`b${n}_lysp_qty`]],
    [`b${n}_lysp_val`, `B${n} LYSP Val`, r => r[`b${n}_lysp_val`]],
    [`b${n}_lysp_gm`,  `B${n} LYSP GM`,  r => r[`b${n}_lysp_gm`]],
    [`b${n}_act_qty`,  `B${n} Act Qty`,  r => r[`b${n}_act_qty`]],
    [`b${n}_act_val`,  `B${n} Act Val`,  r => r[`b${n}_act_val`]],
    [`b${n}_gm_val`,   `B${n} Act GM`,   r => r[`b${n}_gm_val`]],
    [`b${n}_gr_pct`,   `B${n} GR%`,      r => grForRow(r, n)],
    [`b${n}_sale_q`,   `B${n} Sale-Q`,   r => saleQForRow(r, n, grForRow(r, n))],
  ] : [];

  const monthYearOf = r => {
    if (!r.FY_WK_ST_DT) return '';
    const d = new Date(r.FY_WK_ST_DT);
    return `${d.toLocaleString('en-US', { month: 'short' })}-${d.getFullYear()}`;
  };

  const refCols = [
    ['week',        'FY Week',      r => `WK-${r.week}`],
    ['fy_year',     'FY Year',      r => r.FY_YEAR || fyClean],
    ['wk_start',    'FY WK ST DT',  r => fmtDt(r.FY_WK_ST_DT)],
    ['wk_end',      'FY WK END DT', r => fmtDt(r.FY_WK_END_DT)],
    ['month_year',  'Month-Year',   monthYearOf],
    ['ST_CD',       'Store Code',   r => r.ST_CD],
    ['store_name',  'Store Name',   r => r.store_name],
    ['MAJ_CAT',     'Category',     r => r.MAJ_CAT],
    ['seg',         'Segment',      r => r.seg],
    ['div_cat',     'Division',     r => r.div_cat],
    ['sub_div',     'Sub Division', r => r.sub_div],
    ['ssn',         'Season',       r => r.ssn],
    ['asp',         'ASP',          r => r.asp],
    ['store_status', 'Status',      r => r.store_status],
    ['state',       'State',        r => r.state],
    ['ref_grp_new', 'Ref Grp New',  r => r.ref_grp_new],
    ['ref_grp_old', 'Ref Grp Old',  r => r.ref_grp_old],
    ['lysp_qty',    'LYSP Qty',     r => r.lysp_qty],
    ['lysp_val',    'LYSP Value',   r => r.lysp_val],
    ['lysp_gm',     'LYSP GM',      r => r.lysp_gm],
    ['act_qty',     'Act Qty',      r => r.act_qty],
    ['act_val',     'Act Value',    r => r.act_val],
    ['act_gm',      'Act GM',       r => r.act_gm],
    ['min_lysp_qty', `Min LYSP Qty (${min_lysp_pct}%)`,
      r => r.lysp_qty != null ? Math.round(r.lysp_qty * (min_lysp_pct / 100) * 10) / 10 : null],
    ['min_lysp_val', `Min LYSP Val (${min_lysp_pct}%)`,
      r => (r.lysp_qty != null && r.asp != null) ? Math.round(r.lysp_qty * (min_lysp_pct / 100) * r.asp) : null],
    ...bBlockCols(1, b1E), ...bBlockCols(2, b2E), ...bBlockCols(3, b3E), ...bBlockCols(4, b4E),
    ['plan_qty',    'Plan Qty', r => planQtyForRow(r)],
    ['plan_val',    'Plan Val', r => r.asp != null ? Math.round(planQtyForRow(r) * r.asp) : null],
    ['rxl_value',   'RXL',      r => r.rxl_value],
    ['disp_value',  'Disp',     r => r.disp_value],
    ['bgt_avg_qty',     'BGT Sale Avg Qty', r => { const d = derivedForRow(r); return d.bgt > 0 ? Math.round(d.bgt * 10) / 10 : 0; }],
    ['bgt_avg_val',     'BGT Sale Avg Val', r => { const d = derivedForRow(r); return (r.asp || 0) > 0 ? Math.round(d.bgtVal) : null; }],
    ['sale_with_str_q', 'Sale with Str Q',  r => Math.round(derivedForRow(r).saleStrQ * 10) / 10],
    ['wo_cap_qty',      'W/O Cap Sale Qty', r => Math.round(derivedForRow(r).woCap * 10) / 10],
    ['wo_cap_sale_val', 'W/O Cap Sale Val', r => { const d = derivedForRow(r); return (r.asp || 0) > 0 ? Math.round(d.woCap * (r.asp || 0)) : null; }],
    ['ret_final_q',     'Retail Final Q',   r => Math.round(derivedForRow(r).finalRetQ * 10) / 10],
    ['ret_final_v',     'Retail Final V',   r => Math.round(derivedForRow(r).finalRetV * 10) / 10],
    ['wo_str_q',        'WO STR Final Q',   r => Math.round(derivedForRow(r).woStrQ * 10) / 10],
    ['wo_str_v',        'WO STR Final V',   r => Math.round(derivedForRow(r).woStrV * 10) / 10],
    ['with_str_q',      'With STR Final Q', r => Math.round(derivedForRow(r).withStrQ * 10) / 10],
    ['with_str_v',      'With STR Final V', r => Math.round(derivedForRow(r).withStrV * 10) / 10],
  ];

  const budgetCols = [
    ['week',        'FY Week',      r => `WK-${r.week}`],
    ['fy_year',     'FY Year',      r => r.FY_YEAR || fyClean],
    ['wk_start',    'FY WK ST DT',  r => fmtDt(r.FY_WK_ST_DT)],
    ['wk_end',      'FY WK END DT', r => fmtDt(r.FY_WK_END_DT)],
    ['month_year',  'Month-Year',   monthYearOf],
    ['ST_CD',       'Store Code',   r => r.ST_CD],
    ['store_name',  'Store Name',   r => r.store_name],
    ['MAJ_CAT',     'Category',     r => r.MAJ_CAT],
    ['seg',         'Segment',      r => r.seg],
    ['div_cat',     'Division',     r => r.div_cat],
    ['sub_div',     'Sub Division', r => r.sub_div],
    ['store_status', 'Status',      r => r.store_status],
    ['state',       'State',        r => r.state],
    ['ref_grp_new', 'Ref Grp New',  r => r.ref_grp_new],
    ['ref_grp_old', 'Ref Grp Old',  r => r.ref_grp_old],
    ...(b1E.length ? [['ref1_qty', 'REF1 Qty', r => r.ref1_qty]] : []),
    ...(b2E.length ? [['ref2_qty', 'REF2 Qty', r => r.ref2_qty]] : []),
    ...(b3E.length ? [['ref3_qty', 'REF3 Qty', r => r.ref3_qty]] : []),
    ...(b4E.length ? [['ref4_qty', 'REF4 Qty', r => r.ref4_qty]] : []),
    ['budget_qty',  'Budget Qty',   r => r.budget_qty],
    ['asp',         'ASP',          r => r.asp],
    ['budget_val',  'Budget Value', r => r.budget_val],
  ];

  // Week-safe multi-sheet: flush at 900,000 data rows, never mid-week.
  const MAX_DATA_ROWS = 900000;
  const addWeekSafeSheets = (wb, cols, allRows, baseName) => {
    const weekOrder = [];
    const weekGroups = {};
    for (const r of allRows) {
      const wk = r.week ?? '__no_week__';
      if (!weekGroups[wk]) { weekGroups[wk] = []; weekOrder.push(wk); }
      weekGroups[wk].push(r);
    }
    let sheetIdx = 1;
    let sheetRows = [];
    const flushSheet = () => {
      const name = sheetIdx === 1 ? baseName : `${baseName} ${sheetIdx}`;
      const wsData = [
        cols.map(([, h]) => h),
        ...sheetRows.map(r => cols.map(([, , fn]) => toCell(fn(r)))),
      ];
      const ws = XLSX.utils.aoa_to_sheet(wsData);
      ws['!cols'] = cols.map(([, h], ci) => ({
        wch: Math.min(
          Math.max(h.length, ...sheetRows.slice(0, 200).map(r => String(cols[ci][2](r) ?? '').length)) + 2, 35),
      }));
      XLSX.utils.book_append_sheet(wb, ws, name);
      sheetIdx++;
      sheetRows = [];
    };
    for (const wk of weekOrder) {
      const grp = weekGroups[wk];
      if (sheetRows.length > 0 && sheetRows.length + grp.length > MAX_DATA_ROWS) flushSheet();
      sheetRows.push(...grp);
    }
    // Always flush at least once. The original guards this with
    // `if (sheetRows.length > 0)`, so a config that matches no rows adds NO sheet,
    // XLSX.write then throws "Workbook is empty" and the user gets a 500 instead
    // of an empty report. That is a latent bug in the original — the mirror runs
    // against freshly-created empty tables, where it would fire on the first
    // click — so it is fixed here: zero rows yields a header-only sheet.
    flushSheet();
  };

  const wb = XLSX.utils.book_new();
  if (export_type === 'ref' || export_type === 'all') addWeekSafeSheets(wb, refCols, rows, 'Ref Data');
  if ((export_type === 'budget' || export_type === 'all') && hasBase) addWeekSafeSheets(wb, budgetCols, rows, 'Budget');
  // Budget requested but no base weeks picked -> fall back to the ref sheet
  // rather than sending an empty workbook.
  if (wb.SheetNames.length === 0) addWeekSafeSheets(wb, refCols, rows, 'Ref Data');

  const suffix   = export_type === 'budget' ? '_Budget' : export_type === 'all' ? '_Full' : '_RefData';
  const buf      = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  const filename = `RefExplore_${fyClean}_WK-${mainWks.join('-')}${suffix}.xlsb`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.send(buf);
}));

/* ============================================================================
   GROUPS M and N — weekly compute proxies and commit              (8 endpoints)
   ============================================================================ */
const PW_WRITE = requireAny(['aks_pw_explore:view', 'aks_pw_saved:view']);

// POST /week-plan-agg — NDJSON straight through
router.post('/week-plan-agg', requirePermission('aks_pw_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/week-plan-agg', req.body,
    { contentType: 'application/x-ndjson; charset=utf-8' })));

// POST /week-plan-export — xlsx binary straight through
router.post('/week-plan-export', requirePermission('aks_pw_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/week-plan-export', req.body, {
    contentType: XLSX_MIME, disposition: 'attachment; filename="WEEK_PLAN.xlsx"',
  })));

// POST /week-plan-export-rows — xlsx from pre-fetched rows
router.post('/week-plan-export-rows', requirePermission('aks_pw_explore:view'), asyncHandler((req, res) =>
  mlPassThrough(res, '/compute/week-plan-export-rows', req.body, {
    contentType: 'application/octet-stream', disposition: 'attachment',
  })));

// POST /week-plan-save
router.post('/week-plan-save', PW_WRITE, asyncHandler(async (req, res) => {
  const body = { ...req.body, saved_by: (req.user && req.user.username) || 'system' };
  await mlWriteThrough(res, '/compute/week-plan-save', body,
    countSession('WEEK_PLAN_RESULT', body.session_id));
}));

// POST /week-plan-save-rows — the ml-engine answer is NDJSON; the RESULT is its last line
router.post('/week-plan-save-rows', PW_WRITE, asyncHandler(async (req, res) => {
  const body = { ...req.body, saved_by: (req.user && req.user.username) || 'system' };
  await mlWriteThrough(res, '/compute/week-plan-save-rows', body,
    countSession('WEEK_PLAN_RESULT', body.session_id), { ndjson: true });
}));

// POST /week-plan-stage
router.post('/week-plan-stage', PW_WRITE, asyncHandler(async (req, res) => {
  await mlWriteThrough(res, '/compute/week-plan-stage', req.body || {},
    countStage('WEEK_PLAN_RESULT_STAGE', (req.body || {}).stage_id), { ndjson: true });
}));

// POST /week-plan-stage-from-db
router.post('/week-plan-stage-from-db', PW_WRITE, asyncHandler(async (req, res) => {
  const { stage_id, session_id, fy, weeks } = req.body || {};
  if (!stage_id || !fy || !weeks?.length) {
    return res.status(400).json({ error: 'stage_id, fy, weeks required' });
  }
  await mlWriteThrough(res, '/compute/week-plan-stage-from-db',
    { stage_id, session_id: session_id || '', fy, weeks },
    countStage('WEEK_PLAN_RESULT_STAGE', stage_id), { timeoutMs: 120_000 });
}));

// The weekly result's copy list. WEEK_PLAN_RESULT has WEEK_LABEL and the
// B*_INTERNAL_GR / AREA / PSF columns but no MONTH_NAME / MONTH_YEAR and no
// LYSP stock columns — the monthly-only members of MPR_COMMIT_COLS.
const WPR_COMMIT_COLS = [
  'FY', 'FY_WEEK', 'WEEK_LABEL', 'ST_CD', 'ST_NM', 'ST_OP_DATE', 'MAJ_CAT',
  'SEG', 'DIV_CAT', 'SUB_DIV', 'SSN', 'ASP', 'STORE_STATUS', 'STATE', 'REF_GRP_NEW', 'REF_GRP_OLD',
  'B1_LYSP_QTY', 'B1_LYSP_VAL', 'B1_ACT_QTY', 'B1_ACT_VAL', 'B1_ACT_GM', 'REV_B1_ACT_QTY', 'B1_GR_PCT', 'B1_VAL_GR_PCT', 'B1_INTERNAL_GR',
  'B2_LYSP_QTY', 'B2_LYSP_VAL', 'B2_ACT_QTY', 'B2_ACT_VAL', 'B2_ACT_GM', 'REV_B2_ACT_QTY', 'B2_GR_PCT', 'B2_VAL_GR_PCT', 'B2_INTERNAL_GR',
  'B3_LYSP_QTY', 'B3_LYSP_VAL', 'B3_ACT_QTY', 'B3_ACT_VAL', 'B3_ACT_GM', 'REV_B3_ACT_QTY', 'B3_GR_PCT', 'B3_VAL_GR_PCT', 'B3_INTERNAL_GR',
  'B4_LYSP_QTY', 'B4_LYSP_VAL', 'B4_ACT_QTY', 'B4_ACT_VAL', 'B4_ACT_GM', 'REV_B4_ACT_QTY', 'B4_GR_PCT', 'B4_VAL_GR_PCT', 'B4_INTERNAL_GR',
  'REV_LYSP_QTY2', 'REV_LYSP_QTY1', 'LYSP_SALE_Q', 'LYSP_SALE_V', 'LYSP_GM_VAL', 'STAT',
  'BGT_RXL', 'LYSP_RXL', 'MIN_RXL_GR_QTY', 'MIN_LYSP_QTY', 'MIN_LYSP_VAL',
  'B1_SALE_Q', 'B2_SALE_Q', 'B3_SALE_Q', 'B4_SALE_Q',
  'PLAN_QTY', 'PLAN_VAL', 'AVG_MIX_VAL', 'AVG_MIX_CNT_PCT', 'DISP_VALUE',
  'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL',
  'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
  'INTIAL_SALE_Q', 'INTIAL_SALE_V',
  'RETAIL_FINAL_Q', 'RETAIL_FINAL_V',
  'WO_STR_FINAL_Q', 'WO_STR_FINAL_V',
  'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V',
  'AREA', 'PSF',
];

// POST /week-plan-commit — fast commit from staged rows
router.post('/week-plan-commit', PW_WRITE, asyncHandler(async (req, res) => {
  const t0 = Date.now();
  const {
    stage_id, session_id, fy, weeks = [], saved_by,
    b1_entries, b2_entries, b3_entries, b4_entries,
    algo_params_json, cap_pct = 200, min_lysp_pct = 80, str_q_div = 120,
    bgt_special_stores, bgt_special_divs, bgt_avg_div, lakh_factor, seasonal_codes,
  } = req.body || {};

  if (!stage_id || !session_id || !fy || !weeks.length) {
    return res.status(400).json({ error: 'stage_id, session_id, fy, weeks required' });
  }
  const planWeeks = toInts(weeks);
  if (!planWeeks.length) return res.status(400).json({ error: 'weeks contains no valid integers' });

  const fyClean      = String(fy).replace(/'/g, '');
  const weekList     = planWeeks.join(',');
  const savedByClean = String(saved_by || session_id).slice(0, 100);
  const sessionClean = String(session_id).slice(0, 50);
  const stageClean   = String(stage_id).slice(0, 50);
  const WPR  = T('WEEK_PLAN_RESULT');
  const WPRS = T('WEEK_PLAN_RESULT_STAGE');

  // Verify staging rows exist BEFORE touching the production table — otherwise an
  // expired stage would delete the session's rows and put nothing back.
  const stageCount = Number(await sf.scalar(
    `SELECT COUNT(*) FROM ${WPRS} WHERE STAGE_ID = @stg AND FY = @fy`,
    { stg: stageClean, fy: fyClean }));
  if (stageCount === 0) {
    return res.status(400).json({
      error: 'Staging data not found or has expired. Please regenerate and try again.',
    });
  }

  let rowsSaved = 0;
  try {
    rowsSaved = await sf.transaction(async (q) => {
      await q(`DELETE FROM ${WPR} WHERE FY=@fy AND FY_WEEK IN (${weekList}) AND SESSION_ID=@sid`,
        { fy: fyClean, sid: sessionClean });
      const ins = await q(`
        INSERT INTO ${WPR} (${WPR_COMMIT_COLS.join(', ')}, SESSION_ID, SAVED_BY, SAVED_AT)
        SELECT ${WPR_COMMIT_COLS.join(', ')}, @sid, @sby, CURRENT_TIMESTAMP()
        FROM ${WPRS}
        WHERE STAGE_ID = @stg AND FY = @fy AND FY_WEEK IN (${weekList})`,
        { sid: sessionClean, sby: savedByClean, stg: stageClean, fy: fyClean });
      const saved = nRows(ins);
      // A commit that deletes and inserts nothing must roll back, not report 0.
      if (saved === 0) throw Object.assign(new Error('__no_rows__'), { noRows: true });
      return saved;
    }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });
  } catch (e) {
    if (e.noRows) {
      return res.status(400).json({
        error: 'No rows committed — staging data may have expired. Please regenerate.',
      });
    }
    throw e;
  }

  // Stage cleanup is outside the transaction: the staging table is ephemeral and
  // a cleanup failure must not undo a good commit.
  await sf.query(`DELETE FROM ${WPRS} WHERE STAGE_ID = @stg`, { stg: stageClean });

  const toWkStr = v => Array.isArray(v) ? v.join(',') : (v || '');
  const algoP = algo_params_json || JSON.stringify({
    min_lysp_pct, cap_pct, str_q_div, bgt_avg_div, lakh_factor, seasonal_codes,
    bgt_special_stores, bgt_special_divs, b1_entries, b2_entries, b3_entries, b4_entries,
  });
  await sf.transaction(async (q) => upsertSaveLog(q, {
    logical: 'WEEK_PLAN_SAVE_LOG', sessionId: sessionClean, fy: fyClean,
    periods: planWeeks.join(','), periodCol: 'WEEKS',
    rowCount: rowsSaved, durationMs: Date.now() - t0, savedBy: savedByClean,
    baseCols: ['B1_WEEKS', 'B2_WEEKS', 'B3_WEEKS', 'B4_WEEKS'],
    baseVals: [
      toWkStr(b1_entries?.flatMap?.(e => e.weeks || [])),
      toWkStr(b2_entries?.flatMap?.(e => e.weeks || [])),
      toWkStr(b3_entries?.flatMap?.(e => e.weeks || [])),
      toWkStr(b4_entries?.flatMap?.(e => e.weeks || [])),
    ],
    algoParamsJson: algoP, includeGenStart: false,
  }));

  await assertKey('WEEK_PLAN_RESULT');
  await assertKey('WEEK_PLAN_SAVE_LOG');

  const duration_ms = Date.now() - t0;
  console.log(`[aks week-plan-commit] ${rowsSaved} rows committed in ${duration_ms}ms sid=${session_id}`);
  res.json({ rows_saved: rowsSaved, duration_ms });
}));

/* ============================================================================
   GROUP Q — Weekly Sale (Display) KPI build                       (1 endpoint)
   ============================================================================
   Aggregates the weekly reference data over user-picked reference week-sets into
   SLV_WEEK_DISPLAY_KPI_DATA. KPI in (LW | L4W | SSN | LY_SSN_AVG | LYSP_MONTH):
   current-year KPIs read the ACT_* columns, last-year ones (LY_*) read LYSP_*.
   Stock columns default 0 — no stock source is wired in yet.

   The target's own columns are B_FY_YEAR / B_FY_WEEK, where B_ means "the TARGET
   week being planned" and NOT a base period. Easy to misread; the source names it
   that way and so does the mirror.
   ------------------------------------------------------------------------- */
const _WDK_LY_KPIS = new Set(['LY_SSN_AVG', 'LYSP_MONTH']);

router.post('/week-display-kpi-build', requirePermission('aks_pw_explore:view'),
  asyncHandler(async (req, res) => {
    const { fy, week, refs } = req.body || {};
    if (!fy || !week || !Array.isArray(refs) || !refs.length) {
      return res.status(400).json({ error: 'fy, week and refs[] required' });
    }
    const fyClean = String(fy).replace(/'/g, '');
    const wk = parseInt(week, 10);
    if (isNaN(wk)) return res.status(400).json({ error: 'week must be an integer' });

    const WDK = T('WEEK_DISPLAY_KPI_DATA');
    // Idempotent rebuild: clear this target week/year first.
    await sf.query(`DELETE FROM ${WDK} WHERE B_FY_YEAR = @fy AND B_FY_WEEK = @wk`,
      { fy: fyClean, wk });

    const built = [];
    for (const r of refs) {
      const kpi   = String(r.kpi || '').trim().toUpperCase();
      const refFy = String(r.fy || fy).replace(/'/g, '');
      const wks   = (Array.isArray(r.weeks) ? r.weeks : []).map(v => parseInt(v, 10)).filter(n => !isNaN(n));
      if (!kpi || !wks.length) continue;
      const isLY  = _WDK_LY_KPIS.has(kpi);
      const qCol  = isLY ? 'LYSP_SALE_Q' : 'ACT_SALE_Q';
      const vCol  = isLY ? 'LYSP_SALE_V' : 'ACT_SALE_V';
      const gmCol = isLY ? 'LYSP_GM_VAL' : 'GM_VAL';

      const ins = await sf.query(`
        INSERT INTO ${WDK}
          (B_FY_YEAR, B_FY_WEEK, ST_CD, MAJ_CAT, KPI, AVG_STK_Q, AVG_STK_V, AVG_SAL_Q, AVG_SAL_V, AVG_GM_V, BUILT_AT)
        SELECT @tfy, @twk, ST_CD, MAJ_CAT, @kpi,
               0, 0,
               COALESCE(AVG(${qCol}),0), COALESCE(AVG(${vCol}),0), COALESCE(AVG(${gmCol}),0),
               CURRENT_TIMESTAMP()
        FROM ${FCT_WK_REF}
        WHERE FY_YEAR = @rfy AND FY_WEEK IN (${wks.join(',')})
        GROUP BY ST_CD, MAJ_CAT`,
        { tfy: fyClean, twk: wk, rfy: refFy, kpi });
      built.push({ kpi, weeks: wks, source: isLY ? 'LYSP' : 'ACT', rows: nRows(ins) });
    }

    // One KPI listed twice in refs[] would double every AVG downstream; IX_WDK_KEY
    // was non-unique in MSSQL, so this assertion is stricter than the source and
    // deliberately so — a duplicate here has no legitimate meaning.
    if (built.length) await assertKey('WEEK_DISPLAY_KPI_DATA');

    res.json({
      ok: true, fy: fyClean, week: wk,
      total_rows: built.reduce((a, b) => a + b.rows, 0),
      by_kpi: built,
    });
  }));

/* ============================================================================
   GROUP R — "New Algo Week Plan" ml-engine proxies                (9 endpoints)
   ============================================================================
   These nine are in the plan's 113 because they do not match any of its
   exclusion patterns, but they are not Sale Plan endpoints in substance: they
   forward to ml-engine's /datav2/* and /sf-gandola/params, which drive the AUTO
   GANDOLA pipeline against the DataV2 database and Snowflake's existing
   D_WEEKLY_* tables. Neither reads nor writes any AKS_* table.

   They are ported anyway, as thin proxies, so the mirror's endpoint surface is
   complete and no page silently 404s. They are FLAGGED because whoever owns the
   D-Weekly module may prefer to hold them there instead — see the report
   accompanying this change. Nothing here needs a Snowflake port.
   ------------------------------------------------------------------------- */
/* TWO DEFECTS WERE LIVE HERE, both created by the §9 fix and both measured.

   1. ML_ENGINE() appends /aks. These nine target /datav2/* and
      /sf-gandola/params, which have NO /aks twin, so every one of them resolved
      to /aks/datav2/... and 404'd (or, for report-dump-fys, silently answered
      []). They use ML_ENGINE_RAW() now — correct, because none of them is a
      compute engine and none may pretend to be.

   2. TWO OF THEM WRITE SQL SERVER. datav2_display_plan.py:135 and :257 run
        DELETE FROM dbo.<TARGET> WHERE FY_WEEK=? AND FY_YEAR=?
      over a pyodbc connection to DataV2, and /datav2/run then executes the
      load proc. `POST /api/aks-saleplan/datav2-run` therefore deleted and
      rewrote SQL Server rows from an AKASH URL. That contradicts the premise of
      the mirror outright, so they are REFUSED here rather than forwarded. The
      routes stay registered (the ledger counts them, and a 404 would look like
      a deployment fault) but they answer 501 naming the reason.

   The seven that remain are READS of DataV2. They are honest about it: the
   response carries X-Aks-Data-Source, because a DataV2 grid under an AKASH
   heading is the §9 confusion in miniature. Whoever owns D-Weekly should take
   this family; nothing here belongs to Sale Plan. */
// ASCII ONLY. Node's HTTP layer rejects a non-latin1 header VALUE outright
// ("Invalid character in header content"), and because this header is set on
// the success path it turned every one of these reads into a 500 that looked
// like an ml-engine fault. An em dash here cost a working endpoint.
const DATAV2_SOURCE_HDR = 'DataV2 (SQL Server) via ml-engine - NOT V2RETAIL.AKS_*';

async function proxyMl(path, res, { method = 'GET', body, timeoutMs = 60_000 } = {}) {
  let r;
  const url = `${ML_ENGINE_RAW()}${path}`;
  try {
    r = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // Never throw on an unreachable ml-engine: surface the REAL cause so the UI
    // shows it instead of the generic "Internal server error".
    const reason = e?.name === 'TimeoutError'
      ? `ml-engine did not respond within ${Math.round(timeoutMs / 1000)}s`
      : `ml-engine unreachable at ${url} (${e?.cause?.code || e?.message || e})`;
    return res.status(502).json({ error: reason, detail: reason });
  }
  const text = await r.text().catch(() => '');
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { error: text || `ml-engine returned ${r.status} with a non-JSON body` }; }
  res.setHeader('X-Aks-Data-Source', DATAV2_SOURCE_HDR);
  return res.status(r.status).json(data);
}

/** A DataV2 write the mirror refuses to make. */
const refuseSqlServerWrite = (what, detail) => (req, res) => res.status(501).json({
  error: `${what} is not available in the AKASH SIR MODULE. ${detail} A mirrored module must ` +
         `never write to the source database, so this endpoint refuses instead of forwarding. ` +
         `Use the live module for this action.`,
  aks_refused: 'sql-server-write',
});

router.get('/datav2-tables', ANY_PLAN, asyncHandler((req, res) =>
  proxyMl('/datav2/tables', res)));
router.get('/datav2-params', ANY_PLAN, asyncHandler((req, res) =>
  proxyMl('/datav2/params', res)));
router.post('/datav2-preview', ANY_PLAN, asyncHandler((req, res) =>
  proxyMl('/datav2/preview', res, { method: 'POST', body: req.body, timeoutMs: 120_000 })));
router.post('/datav2-run', ANY_PLAN, refuseSqlServerWrite('New Algo Week Plan "Run"',
  'ml-engine /datav2/run DELETEs and reloads rows in the DataV2 SQL Server database (pyodbc).'));
router.post('/datav2-delete', ANY_PLAN, refuseSqlServerWrite('New Algo Week Plan "Delete"',
  'ml-engine /datav2/delete DELETEs rows from the DataV2 SQL Server database (pyodbc).'));
router.get('/datav2-result-params', ANY_PLAN, asyncHandler((req, res) =>
  proxyMl('/datav2/result-params', res)));
router.post('/datav2-result', ANY_PLAN, asyncHandler((req, res) =>
  proxyMl('/datav2/result', res, { method: 'POST', body: req.body, timeoutMs: 120_000 })));

// Full CSV of all rows for the selected FY + week — streamed straight through.
// NOT mlPassThrough: that helper is now compute-only and would (correctly)
// refuse a non-/aks/compute path.
router.post('/datav2-result-export', ANY_PLAN, asyncHandler(async (req, res) => {
  const url = `${ML_ENGINE_RAW()}/datav2/result-export`;
  let pyRes;
  try {
    pyRes = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}), signal: AbortSignal.timeout(1_800_000),
    });
  } catch (e) {
    return res.status(502).json({ error: `ml-engine unreachable at ${url} (${e?.cause?.code || e?.message || e})` });
  }
  if (!pyRes.ok) return res.status(pyRes.status).send(await pyRes.text());
  res.setHeader('X-Aks-Data-Source', DATAV2_SOURCE_HDR);
  res.setHeader('Content-Type', pyRes.headers.get('content-type') || 'text/csv');
  res.setHeader('Content-Disposition',
    pyRes.headers.get('content-disposition') || 'attachment; filename="AutoGandola.csv"');
  Readable.fromWeb(pyRes.body).pipe(res);
}));

// Flat FY list for a dump schedule's FY dropdown.
// It used to answer [] on ANY error — including the 404 the /aks prefix bug
// produced on every single call — so the dropdown was permanently empty and
// looked like "no fiscal years exist". An unreachable engine now says so.
router.get('/report-dump-fys', ANY_PLAN, asyncHandler(async (req, res) => {
  const url = `${ML_ENGINE_RAW()}/sf-gandola/params`;
  let r;
  try { r = await fetch(url, { signal: AbortSignal.timeout(60_000) }); }
  catch (e) {
    console.error('[aks-saleplan] report-dump-fys: ml-engine unreachable:', e?.message || e);
    return res.status(502).json({ error: `ml-engine unreachable at ${url} (${e?.cause?.code || e?.message || e})` });
  }
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).slice(0, 300);
    console.error(`[aks-saleplan] report-dump-fys: ${url} -> HTTP ${r.status} ${body}`);
    return res.status(502).json({ error: `ml-engine ${url} answered HTTP ${r.status}`, detail: body });
  }
  const j = await r.json().catch(() => ({}));
  res.json(Array.isArray(j?.fys) ? j.fys : []);
}));

/* ============================================================================
   VETTING ENVIRONMENT — the Health read path                       (ADDITIVE)
   ============================================================================
   Serves /aks/month-plan-vetting. MIRROR-ONLY: there is no saleplan.js twin, so
   every route here is listed in ADDITIVE below and does NOT move
   EXPECTED_ENDPOINTS. All three are reads; nothing in this section writes.

   -- WHY THE FIRST NUMBER ON THE PAGE IS A STORE_STATUS SPLIT ------------------
   ----------------------------------------------------------------------------
   Measured on session d1b1945a-193c-44e6-aac6-bc5ec229c9c9 (2,950,380 rows,
   666 stores, 10 months, FY 2026-27):

       STATUS  STORES        LY        BUDGET         PLAN     vs LY
       OLD        205   2,055 Cr     2,187 Cr     1,897 Cr     -7.7%
       NEW        186     351 Cr       906 Cr     1,318 Cr   +275.5%
       UPC        275         0             0       804 Cr        --
       blended    666   2,406 Cr     3,094 Cr     4,019 Cr    +67.1%

   The blended +67% is not a number anyone can act on: it is a mature estate
   planned to DECLINE 7.7% and sit 290 Cr under budget, averaged with 275
   not-yet-open stores carrying 804 Cr against no budget and no history. So
   /month-plan-vet-health leads with the split and never emits a blended growth
   figure as a headline.

   -- WHY STORE_STATUS AND NOT STAT -------------------------------------------
   ----------------------------------------------------------------------------
   STAT reads 'OLD' on all 2,950,380 rows of that session, NEW and UPC stores
   included, so it cannot separate the three populations. STORE_STATUS can.
   STAT keeps its existing meaning as the same-store filter in planAggRoutes and
   is not touched here. ST_OP_DATE would be the obvious third option and is
   unusable: it holds -709941 / -709942 / -709944 / -709953 for every store
   sampled, not a date. Nothing here reads it.

   -- WHY THE RULES ARE EVALUATED AT TWO GRAINS AND RANKED BY MONEY ------------
   ----------------------------------------------------------------------------
   Presence rules (a category dropped, a plan with no display, a plan with
   nothing anchoring it) are true or false about a single plan row, so they are
   evaluated at row grain in ONE scan.

   Band rules (growth, budget, ASP) are only meaningful about something a
   planner can act on, and "this store in this month" is that thing. They are
   evaluated over a STORE x MONTH rollup — 666 x 10 = 6,660 groups, cheap — not
   over 2.95M individual rows, where the ratio of two small numbers says
   nothing.

   Every rule reports VALUE_AT_RISK in rupees and the page sorts on it, because
   ranking by row count inverts the priority order completely. Measured:

       UNANCHORED_PLAN    804 Cr   over    348,032 rows
       BUDGET_VARIANCE    412 Cr / 290 Cr  (NEW over / OLD under)
       DROPPED_CATEGORY   4.2 Cr   over     16,469 rows

   By count, dropped categories is the biggest finding in the file. By money it
   is the smallest of the three. MATERIALITY_V on each rule is the same idea
   applied per-scope: below it the rule does not fire at all.
   ------------------------------------------------------------------------- */

const VET_PERM      = requirePermission('aks_pm_vetting:view');
const MPR_FOR_VET   = () => T('MONTH_PLAN_RESULT');
const VET_RULE_TBL  = () => T('MONTH_PLAN_VET_RULE');

/**
 * WHERE clause shared by every vetting read.
 *
 * session_id is REQUIRED here, unlike the Saved-page routes which allow an
 * FY-wide read. Vetting is always about ONE plan: summing exceptions across
 * sessions would double-count the same store-month under two different plans
 * and produce a value-at-risk figure that means nothing.
 */
function vetScope(query) {
  const fy = String(query.fy || '').replace(/'/g, '');
  const sessionId = String(query.session_id || '').replace(/'/g, '');
  const monthArr = toInts(parseMulti(query.months));
  const where = [
    `r.FY = '${esc(fy, 20)}'`,
    `r.SESSION_ID = '${esc(sessionId, 50)}'`,
    monthArr.length ? `r.FY_MONTH IN (${monthArr.join(',')})` : '',
  ].filter(Boolean).join(' AND ');
  return { fy, sessionId, monthArr, where };
}

/* GET /month-plan-vet-rules — the tunable thresholds.
   Read from the table, never from a literal in this file. The L6M 80% weight is
   the cautionary example: a real column in one engine, a hardcoded literal in
   its W/O CAP twin, and the two drifted. */
router.get('/month-plan-vet-rules', VET_PERM, asyncHandler(async (req, res) => {
  res.json(upperKeys(await sf.query(
    `SELECT RULE_CODE, RULE_NAME, SEVERITY, APPLIES_TO, ENABLED,
            THRESHOLD_LO, THRESHOLD_HI, MATERIALITY_V, SORT_ORDER, DESCRIPTION,
            UPDATED_BY, UPDATED_AT
       FROM ${VET_RULE_TBL()}
      ORDER BY SORT_ORDER, RULE_CODE`)));
}));

/* GET /month-plan-vet-health — the scorecard.
   Three result sets in one response so the page paints in a single round trip:
   the STORE_STATUS split, the per-month picture, and the session's review
   state. Rule breaches are a separate call (/month-plan-vet-exceptions) because
   they scan the fact table and the scorecard should not wait on them. */
router.get('/month-plan-vet-health', VET_PERM, asyncHandler(async (req, res) => {
  const { fy, sessionId, monthArr, where } = vetScope(req.query);
  if (!fy)        return res.status(400).json({ error: 'fy required' });
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const MPR = MPR_FOR_VET();

  // The three measures every panel is built from. LY and BUDGET both come off
  // the plan row: BGT_SALE_AVG_VAL is already in rupees, the same unit as
  // WITH_STR_FINAL_V (30,937,784,661 vs 40,191,250,132 on the measured
  // session). AKS_SILVER.SLV_SALE_BGT is the fuller budget source and is NOT
  // used — it is denominated in LAKHS and keys on FY_YEAR with FY_MONTH as a
  // month NAME, so joining it would mix units by 1e5 with nothing on screen
  // saying so.
  const MEASURES = `
    COUNT(*)                                   AS ROW_CNT,
    COUNT(DISTINCT r.ST_CD)                    AS STORE_CNT,
    COUNT(DISTINCT r.MAJ_CAT)                  AS CAT_CNT,
    SUM(COALESCE(r.LYSP_SALE_V, 0))            AS LY_V,
    SUM(COALESCE(r.LYSP_SALE_Q, 0))            AS LY_Q,
    SUM(COALESCE(r.BGT_SALE_AVG_VAL, 0))       AS BGT_V,
    SUM(COALESCE(r.WITH_STR_FINAL_V, 0))       AS PLAN_V,
    SUM(COALESCE(r.WITH_STR_FINAL_Q, 0))       AS PLAN_Q,
    SUM(COALESCE(r.WO_STR_FINAL_V, 0))         AS WO_PLAN_V,
    COUNT_IF(COALESCE(r.BGT_SALE_AVG_VAL,0) > 0) AS BGT_ROW_CNT,
    COUNT_IF(COALESCE(r.LYSP_SALE_V,0)    > 0) AS LY_ROW_CNT`;

  const [byStatus, byMonth, logRow] = await Promise.all([
    sf.query(`
      SELECT COALESCE(NULLIF(TRIM(r.STORE_STATUS), ''), '(blank)') AS STORE_STATUS, ${MEASURES}
        FROM ${MPR} r
       WHERE ${where}
       GROUP BY 1
       ORDER BY PLAN_V DESC`),
    // FY_MONTH_RANK, not FY_MONTH: the fiscal year runs Apr->Mar, so a plain
    // numeric sort would put January first and read as a broken calendar.
    sf.query(`
      SELECT r.FY_MONTH, MAX(r.MONTH_NAME) AS MONTH_NAME, MAX(r.MONTH_YEAR) AS MONTH_YEAR, ${MEASURES}
        FROM ${MPR} r
       WHERE ${where}
       GROUP BY r.FY_MONTH
       ORDER BY ${FY_MONTH_RANK}`),
    sf.queryOne(`
      SELECT SESSION_ID, FY, MONTHS, ROW_COUNT, SAVED_BY, SAVED_AT,
             STATUS, REVIEWED_BY, REVIEWED_AT, REVIEW_NOTE, PARENT_SESSION_ID
        FROM ${T('MONTH_PLAN_SAVE_LOG')}
       WHERE SESSION_ID = @sid`, { sid: sessionId }),
  ]);

  // MONTH_COVERAGE. MONTHS on the save log is what the session was ASKED for;
  // the group-by above is what it actually PRODUCED. Comparing the two is the
  // whole rule — comparing against a full twelve would flag every month nobody
  // requested and get the rule ignored. On the measured session this is not
  // hypothetical: requested 1,2,3,4,5,6,7,8,10,11,12, produced
  // 1,2,3,4,5,6,7,8,10,11. December was asked for and never generated.
  const requested = toInts(parseMulti(logRow?.MONTHS));
  const present   = new Set(byMonth.map(m => Number(m.FY_MONTH)));
  const scoped    = monthArr.length ? requested.filter(m => monthArr.includes(m)) : requested;
  const missingMonths = scoped.filter(m => !present.has(m));

  // ROW_COUNT_MISMATCH. The save log's ROW_COUNT is the session's own manifest;
  // summing the group-by above is what the fact table actually holds. They are
  // free to compare — no extra query — and they disagree in the wild.
  //
  // Measured across all 15 sessions: 14 agree exactly, and the ONE that does
  // not is the largest, the one anybody would actually vet. Its log claims
  // 2,655,342 rows and the table holds 2,950,380 — short by 295,038, which is
  // exactly one month at this session's 295,038 rows/month. So the manifest
  // describes nine months of a ten-month plan, and no existing page says so.
  //
  // Only meaningful for a WHOLE-session read: with a month filter applied the
  // group-by covers a subset by construction and any comparison would be noise.
  const scanned = byMonth.reduce((a, m) => a + Number(m.ROW_CNT || 0), 0);
  const logged  = Number(logRow?.ROW_COUNT ?? NaN);
  const wholeSession = !monthArr.length;
  const rowCount = {
    logged:  Number.isFinite(logged) ? logged : null,
    actual:  scanned,
    diff:    (wholeSession && Number.isFinite(logged)) ? scanned - logged : null,
    checked: wholeSession && Number.isFinite(logged),
  };

  res.json({
    session: logRow
      ? { ...upperKeys([logRow])[0], EFFECTIVE_STATUS: logRow.STATUS || 'ACCEPTED' }
      : null,
    by_status: upperKeys(byStatus),
    by_month:  upperKeys(byMonth),
    coverage:  { requested, present: [...present].sort((a, b) => a - b), missing: missingMonths },
    row_count: rowCount,
  });
}));

/* ── The rule shapes ────────────────────────────────────────────────────────
   The TABLE owns thresholds, severity, enablement and which STORE_STATUS
   population a rule applies to — all of which a planner tunes. THIS owns the
   shape of each test, which is not data and must not pretend to be: a band on
   a ratio, a presence test, a window over months.

   `grain` says which scan a rule rides on:
     'row'     evaluated per plan row, in one pass over the fact table
     'store'   evaluated over a STORE x MONTH rollup (666 x 10 = 6,660 groups)
     'mom'     evaluated over the same rollup with a LAG across fiscal months
     'session' one fact about the whole session, answered by
               /month-plan-vet-health from the save log — no fact-table scan

   A 'session' rule has no `pred`. It is still listed here, and that is the
   point: the exceptions route reports every enabled rule it has no shape for,
   so a rule evaluated ELSEWHERE would otherwise be announced as "neither
   passing nor failing". Saying that about a BLOCKER is worse than saying
   nothing.

   Band rules are deliberately NOT row-grain. WITH_STR_FINAL_V / LYSP_SALE_V for
   one store x maj-cat x month is the ratio of two small numbers and says
   nothing a planner can act on; "this store, this month" is the smallest thing
   anyone actually vets.

   VALUE_AT_RISK is rupees, always, and is what the page sorts on. It is the
   amount BEYOND the band for a band rule, and the exposed plan (or lost LY) for
   a presence rule.
   ------------------------------------------------------------------------- */

// STORE_STATUS predicate from a rule's APPLIES_TO. 'ALL' and 'SESSION' do not
// narrow. Anything else is matched literally, so changing a rule from OLD to
// ALL in the table genuinely widens it.
const vetStatusPred = (appliesTo, col = 'r.STORE_STATUS') => {
  const a = String(appliesTo || 'ALL').toUpperCase();
  return (a === 'ALL' || a === 'SESSION') ? '1=1' : `UPPER(TRIM(${col})) = '${esc(a, 20)}'`;
};

// A threshold that is NULL in the table must not silently become 0 in SQL — a
// NULL THRESHOLD_LO with a 0 fallback would make every row breach the low side.
// Callers pass the neutral value for their side of the band (0 for LO, a large
// number for HI), which is why the fallback is an argument and not a constant.
const num = (v, fallback) => (v === null || v === undefined || v === '' || isNaN(Number(v))
  ? fallback : Number(v));

/** Rupees by which `actual` sits outside the band around `base`. */
const bandExcess = (actual, base, r) => `GREATEST(
    ${actual} - ${base} * ${num(r.THRESHOLD_HI, 1e9)},
    ${base} * ${num(r.THRESHOLD_LO, 0)} - ${actual},
    0)`;

const VET_RULE_SHAPES = {
  // ── session grain: answered by /month-plan-vet-health, not by a scan ─────
  MONTH_COVERAGE:     { grain: 'session', answeredBy: 'coverage' },
  ROW_COUNT_MISMATCH: { grain: 'session', answeredBy: 'row_count' },

  // ── row grain ────────────────────────────────────────────────────────────
  UNANCHORED_PLAN: {
    grain: 'row',
    // Plan value with NOTHING behind it: no history and no budget. The whole
    // plan is the exposure, so the whole plan is the value.
    //
    // It ships APPLIES_TO='ALL' and that was measured, not assumed. Restricting
    // it to UPC — the obvious reading, since UPC stores are not open yet —
    // reports 803.7 Cr over 348,032 rows and HIDES a further 274.6 Cr in NEW
    // stores and 28.4 Cr in OLD ones. The real exposure on the measured session
    // is 1,106.7 Cr, 27% of the whole plan. An OLD store planning value with no
    // history and no budget is the most alarming of the three cases, not the
    // least, and a rule scoped to UPC would never show it.
    pred: r => `COALESCE(r.WITH_STR_FINAL_V,0) > 0
             AND COALESCE(r.LYSP_SALE_V,0) = 0
             AND COALESCE(r.BGT_SALE_AVG_VAL,0) = 0
             AND ${vetStatusPred(r.APPLIES_TO)}`,
    value: 'COALESCE(r.WITH_STR_FINAL_V,0)',
  },
  DROPPED_CATEGORY: {
    grain: 'row',
    // Sold last year, planned at nothing this year. The exposure is the LY that
    // is being walked away from, not the plan (which is zero by definition).
    pred: r => `COALESCE(r.LYSP_SALE_V,0) > 0
             AND COALESCE(r.WITH_STR_FINAL_V,0) = 0
             AND ${vetStatusPred(r.APPLIES_TO)}`,
    value: 'COALESCE(r.LYSP_SALE_V,0)',
  },
  NO_DISPLAY: {
    grain: 'row',
    // Value planned with nothing on the floor to sell it from.
    pred: r => `COALESCE(r.WITH_STR_FINAL_V,0) > 0
             AND COALESCE(r.DISP_VALUE,0) = 0
             AND ${vetStatusPred(r.APPLIES_TO)}`,
    value: 'COALESCE(r.WITH_STR_FINAL_V,0)',
  },

  // ── store x month grain ──────────────────────────────────────────────────
  /* THIN_LY_BASE and SAME_STORE_GROWTH PARTITION the store-months that have an
     anchor, on the same MATERIALITY_V floor. Keep the two floors equal in the
     rule table or a band opens between them where neither rule fires.

     They partition on WHETHER A COMPARABLE LY EXISTS, not on the STORE_STATUS
     label, and that distinction is the whole point. An OLD store can have a
     thin LY (relocated, shut for a refit) and a NEW store can have a perfectly
     comparable one; splitting on the label would let the first fall through
     both rules and deny the second any growth check at all. Both therefore
     ship as APPLIES_TO='ALL' — the column still works if someone narrows them,
     it just is not what separates these two.

     Store-months with NO anchor at all belong to UNANCHORED_PLAN and are kept
     out of THIN_LY_BASE by its BGT_V > 0 test. That is a clean separation for a
     store with no budget anywhere (every UPC store), and a partial one
     otherwise: UNANCHORED_PLAN counts ROWS while these two count STORE-MONTHS,
     so a store with some budgeted maj-cats and some unbudgeted ones legitimately
     appears in both. The two counts are never added together — each rule is
     read on its own line, with its own grain stated. */
  THIN_LY_BASE: {
    grain: 'store',
    // LY below the floor, but a budget exists — so the number is judgeable,
    // just not against history. This is what stops PANCHKULA (+15,748% on an
    // LY base of 3.8 lakh) being reported as the worst store in the file. It is
    // not a bad plan; it is a store with no comparable base, and it belongs in
    // a budget conversation instead.
    pred: r => `s.PLAN_V > 0
             AND s.LY_V < ${num(r.MATERIALITY_V, 0)}
             AND s.BGT_V > 0
             AND ${vetStatusPred(r.APPLIES_TO, 's.STORE_STATUS')}`,
    value: 's.PLAN_V',
  },
  SAME_STORE_GROWTH: {
    grain: 'store',
    // The other half of the partition: LY at or above the floor, so a growth
    // ratio means something.
    pred: r => `s.LY_V >= ${num(r.MATERIALITY_V, 0)}
             AND ( s.PLAN_V > s.LY_V * ${num(r.THRESHOLD_HI, 1e9)}
                OR s.PLAN_V < s.LY_V * ${num(r.THRESHOLD_LO, 0)} )
             AND ${vetStatusPred(r.APPLIES_TO, 's.STORE_STATUS')}`,
    value: r => bandExcess('s.PLAN_V', 's.LY_V', r),
  },
  BUDGET_VARIANCE: {
    grain: 'store',
    pred: r => `s.BGT_V >= ${num(r.MATERIALITY_V, 0)}
             AND ( s.PLAN_V > s.BGT_V * ${num(r.THRESHOLD_HI, 1e9)}
                OR s.PLAN_V < s.BGT_V * ${num(r.THRESHOLD_LO, 0)} )
             AND ${vetStatusPred(r.APPLIES_TO, 's.STORE_STATUS')}`,
    value: r => bandExcess('s.PLAN_V', 's.BGT_V', r),
  },
  ASP_DRIFT: {
    grain: 'store',
    // Catches a plan that is right in value and wrong in mix. Both quantities
    // must be positive or the ratio is undefined rather than extreme.
    pred: r => `s.PLAN_Q > 0 AND s.LY_Q > 0 AND s.LY_V > 0
             AND s.PLAN_V >= ${num(r.MATERIALITY_V, 0)}
             AND ( (s.PLAN_V / s.PLAN_Q) > (s.LY_V / s.LY_Q) * ${num(r.THRESHOLD_HI, 1e9)}
                OR (s.PLAN_V / s.PLAN_Q) < (s.LY_V / s.LY_Q) * ${num(r.THRESHOLD_LO, 0)} )
             AND ${vetStatusPred(r.APPLIES_TO, 's.STORE_STATUS')}`,
    value: 's.PLAN_V',
  },

  // ── store x month grain, with a look back one fiscal month ───────────────
  MOM_SWING: {
    grain: 'mom',
    // Seasonality is real in this business, so the default band is wide by
    // design. This is for step changes no season explains.
    //
    // ADJACENCY IS REQUIRED, and it is not a detail. LAG walks the months the
    // session actually contains, so across a gap it compares August to October
    // and reports a two-month jump as a month-on-month swing. On the measured
    // session — which requested December and never produced it — 1,332 of 5,994
    // pairs (22%) are gapped, and dropping them takes the breach count from 464
    // to 395. Those 69 were an artefact of the hole, not a plan someone wrote.
    // The hole itself is MONTH_COVERAGE's job to report; each rule says one
    // thing.
    pred: r => `s.FY_RANK - s.PREV_RANK = 1
             AND s.PREV_PLAN_V >= ${num(r.MATERIALITY_V, 0)}
             AND ( s.PLAN_V > s.PREV_PLAN_V * ${num(r.THRESHOLD_HI, 1e9)}
                OR s.PLAN_V < s.PREV_PLAN_V * ${num(r.THRESHOLD_LO, 0)} )
             AND ${vetStatusPred(r.APPLIES_TO, 's.STORE_STATUS')}`,
    value: r => bandExcess('s.PLAN_V', 's.PREV_PLAN_V', r),
  },
};

/* GET /month-plan-vet-exceptions — every enabled rule, counted and priced.
   Two scans total regardless of how many rules are enabled: one over the fact
   table for the row-grain rules, one over a STORE x MONTH rollup for the rest.
   Adding a rule does not add a query. */
router.get('/month-plan-vet-exceptions', VET_PERM, asyncHandler(async (req, res) => {
  const { fy, sessionId, where } = vetScope(req.query);
  if (!fy)        return res.status(400).json({ error: 'fy required' });
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const rules = upperKeys(await sf.query(
    `SELECT RULE_CODE, RULE_NAME, SEVERITY, APPLIES_TO, ENABLED,
            THRESHOLD_LO, THRESHOLD_HI, MATERIALITY_V, SORT_ORDER, DESCRIPTION
       FROM ${VET_RULE_TBL()} WHERE ENABLED ORDER BY SORT_ORDER, RULE_CODE`));

  const MPR = MPR_FOR_VET();
  // Session-grain rules are real and implemented, just not here. They are
  // excluded from the scan AND from `unimplemented`, and named in
  // `answered_elsewhere` so the page can show them under the health panel that
  // does answer them.
  const scanned = rules.filter(r => VET_RULE_SHAPES[r.RULE_CODE]?.pred);
  const live = scanned;
  const of = g => live.filter(r => VET_RULE_SHAPES[r.RULE_CODE].grain === g);

  // One conditional aggregate pair per rule. `value` is either a fixed
  // expression or a function of the rule row (band rules need the thresholds).
  const agg = (r, alias) => {
    const shape = VET_RULE_SHAPES[r.RULE_CODE];
    const valExpr = typeof shape.value === 'function' ? shape.value(r) : shape.value;
    const code = r.RULE_CODE;
    return `COUNT_IF(${shape.pred(r)}) AS "${code}__N",
            SUM(IFF(${shape.pred(r)}, ${valExpr}, 0)) AS "${code}__V"`;
  };

  const rowRules   = of('row');
  const storeRules = of('store');
  const momRules   = of('mom');

  // The STORE x MONTH rollup both non-row grains ride on. MAX() over the store
  // attributes is safe: they are store-level columns repeated on every one of
  // that store's maj-cat rows, not measures.
  const SM_CTE = `
    WITH sm AS (
      SELECT r.ST_CD,
             MAX(r.ST_NM)        AS ST_NM,
             MAX(r.STORE_STATUS) AS STORE_STATUS,
             MAX(r.STATE)        AS STATE,
             r.FY_MONTH,
             ${FY_MONTH_RANK}                       AS FY_RANK,
             SUM(COALESCE(r.LYSP_SALE_V,0))         AS LY_V,
             SUM(COALESCE(r.LYSP_SALE_Q,0))         AS LY_Q,
             SUM(COALESCE(r.BGT_SALE_AVG_VAL,0))    AS BGT_V,
             SUM(COALESCE(r.WITH_STR_FINAL_V,0))    AS PLAN_V,
             SUM(COALESCE(r.WITH_STR_FINAL_Q,0))    AS PLAN_Q
        FROM ${MPR} r
       WHERE ${where}
       GROUP BY r.ST_CD, r.FY_MONTH
    )`;

  const [rowRes, storeRes, momRes] = await Promise.all([
    rowRules.length
      ? sf.queryOne(`SELECT ${rowRules.map(r => agg(r)).join(',\n')} FROM ${MPR} r WHERE ${where}`)
      : Promise.resolve({}),
    storeRules.length
      ? sf.queryOne(`${SM_CTE} SELECT ${storeRules.map(r => agg(r)).join(',\n')} FROM sm s`)
      : Promise.resolve({}),
    // LAG over FY_RANK, not FY_MONTH: the fiscal year runs Apr->Mar, so lagging
    // on the calendar number would compare March to February across a year
    // boundary and call the jump a swing.
    momRules.length
      ? sf.queryOne(`${SM_CTE}, mom AS (
            SELECT s.*,
                   LAG(s.PLAN_V)  OVER (PARTITION BY s.ST_CD ORDER BY s.FY_RANK) AS PREV_PLAN_V,
                   LAG(s.FY_RANK) OVER (PARTITION BY s.ST_CD ORDER BY s.FY_RANK) AS PREV_RANK
              FROM sm s)
          SELECT ${momRules.map(r => agg(r)).join(',\n')} FROM mom s WHERE s.PREV_PLAN_V IS NOT NULL`)
      : Promise.resolve({}),
  ]);

  const merged = { ...(rowRes || {}), ...(storeRes || {}), ...(momRes || {}) };
  const findings = live.map(r => ({
    RULE_CODE:     r.RULE_CODE,
    RULE_NAME:     r.RULE_NAME,
    SEVERITY:      r.SEVERITY,
    APPLIES_TO:    r.APPLIES_TO,
    GRAIN:         VET_RULE_SHAPES[r.RULE_CODE].grain,
    THRESHOLD_LO:  r.THRESHOLD_LO,
    THRESHOLD_HI:  r.THRESHOLD_HI,
    MATERIALITY_V: r.MATERIALITY_V,
    DESCRIPTION:   r.DESCRIPTION,
    BREACH_CNT:    Number(merged[`${r.RULE_CODE}__N`] || 0),
    VALUE_AT_RISK: Number(merged[`${r.RULE_CODE}__V`] || 0),
  }));

  // Sorted by MONEY, then severity. Ranking by BREACH_CNT inverts the real
  // priority order: on the measured session dropped categories is the largest
  // finding by count (16,469 rows) and the smallest by value (4.2 Cr), against
  // an 804 Cr unanchored-plan exposure over 348,032 rows.
  const sevRank = { BLOCKER: 0, WARN: 1, INFO: 2 };
  findings.sort((a, b) =>
    b.VALUE_AT_RISK - a.VALUE_AT_RISK ||
    (sevRank[a.SEVERITY] ?? 9) - (sevRank[b.SEVERITY] ?? 9));

  // A rule row the table carries but this file has no shape for AT ALL is
  // reported, not dropped. Silently ignoring it is how a rule someone added
  // ends up looking like it passed.
  const unimplemented = rules
    .filter(r => !VET_RULE_SHAPES[r.RULE_CODE])
    .map(r => r.RULE_CODE);

  const answeredElsewhere = rules
    .filter(r => VET_RULE_SHAPES[r.RULE_CODE] && !VET_RULE_SHAPES[r.RULE_CODE].pred)
    .map(r => ({ RULE_CODE: r.RULE_CODE, SEVERITY: r.SEVERITY, RULE_NAME: r.RULE_NAME,
                 ANSWERED_BY: VET_RULE_SHAPES[r.RULE_CODE].answeredBy }));

  res.json({ findings, unimplemented, answered_elsewhere: answeredElsewhere });
}));

/* ============================================================================
   VETTING ENVIRONMENT — the Vet grid                               (ADDITIVE)
   ============================================================================
   Tab 2. Rows are the level the planner works at, columns are months, and each
   cell carries LY · Budget · Algo plus one editable override.

   -- WHY OVERRIDES ARE NOT STORED AT PLAN GRAIN -------------------------------
   ----------------------------------------------------------------------------
   ST_CD x MAJ_CAT x FY_MONTH is 2.95M rows. Nobody vets that by hand. The
   levels below are what a human actually works in, and every one of them is
   small enough to read in a sitting:

       SEG 2 · DIV_CAT 13 · SUB_DIV 57 · MAJ_CAT 443 · STATE 65 · ST_CD 666

   Div x month is 130 cells and is the useful first cut — on the measured
   session MENS sits 143 Cr under budget at -10.7% same-store, which is exactly
   one cell a category head types a new number into.

   -- TWO LADDERS, NOT ONE ------------------------------------------------------
   ----------------------------------------------------------------------------
   SEG -> DIV_CAT -> SUB_DIV -> MAJ_CAT is a containment hierarchy: a MAJ_CAT
   vet sits inside a DIV vet and can be resolved against it by specificity.
   STATE -> ST_CD is a SECOND such hierarchy. The two are INDEPENDENT axes —
   'MENS' and 'HP18' are not parent and child, they INTERSECT — so "the most
   specific vet wins" is not defined across them.

   For now a month may be vetted on ONE axis only, and POST refuses the second
   with a message naming the vets already in force. That is a real constraint a
   planner can work with. The alternative reading — store vets are absolute
   facts (a closure), category vets are judgements distributed over what is left
   — is defensible and is what a later version should implement, but silently
   multiplying two factors and calling it resolved would produce a plan nobody
   could explain. Refusing is the honest v1.

   -- PRECEDENCE WITHIN AN AXIS -------------------------------------------------
   ----------------------------------------------------------------------------
   Most specific wins, and the parent's residual redistributes across its
   UN-VETTED children only, so the parent total is preserved. Standard top-down
   planning: vet MENS to X, then pin MENS/DENIM at Y, and the remaining MENS
   sub-divisions share X - Y pro-rata on their algo values.

   -- THE ZERO-ALGO GUARD ------------------------------------------------------
   ----------------------------------------------------------------------------
   A spread is pro-rata on the algo plan inside the scope, so the factor is
   VET_V / ALGO_V. Where ALGO_V is 0 that is a division by zero, not a large
   number: 1.5M of the 2.95M rows carry no plan at all, so this is the common
   case and not an edge case. Such a cell is REFUSED with its reason stated.
   Silently spreading nothing, or spreading evenly instead, would both invent a
   distribution the planner never chose.

   -- ROWS THAT ARE NOT LEVELS: COMPANY AND FLOOR ------------------------------
   ----------------------------------------------------------------------------
   Two scopes a planner vets are deliberately NOT in VET_LEVELS, and no vet is
   ever stored at either. COMPANY (F2) is the store ladder's root: a root level
   would change every store-axis SCOPE_KEY. FLOOR (F2b, level ST_FLR) is a
   store's floor, and it is not on the ladder at all: its MAJ_CATs cut across
   SEG / DIV_CAT / SUB_DIV, so no key prefix names it and "deepest wins" has
   nothing to say about it. Both are grid rows (GET /month-plan-vet-grid
   level=COMPANY | ST_FLR) and edit forms (POST /month-plan-vet), and a target
   at either is expanded into ladder vets before it is written: STATE vets for
   a company, ST_MAJ_CAT vets over the floor's categories for a floor. What is
   stored therefore resolves, previews and publishes exactly as a hand-typed
   vet does. See VET_COMPANY / VET_FLOOR and expandVetEdits() below.
   ------------------------------------------------------------------------- */

/* The two ladders. `path` is the column list from the root of that axis down,
   and its length is the specificity depth used for precedence. SCOPE_KEY is
   those columns pipe-joined, so one column parses the same way at every level
   and a child's key literally starts with its parent's. */
const VET_LEVELS = {
  SEG:     { axis: 'cat',   path: ['SEG'] },
  DIV_CAT: { axis: 'cat',   path: ['SEG', 'DIV_CAT'] },
  SUB_DIV: { axis: 'cat',   path: ['SEG', 'DIV_CAT', 'SUB_DIV'] },
  MAJ_CAT: { axis: 'cat',   path: ['SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT'] },
  STATE:   { axis: 'store', path: ['STATE'] },
  ST_CD:   { axis: 'store', path: ['STATE', 'ST_CD'] },
  // ── the store ladder continued INTO the category columns ──────────────────
  // "Vet this store's MENS down 8%" is the question a regional head actually
  // asks, and until these existed the answer was "vet MENS everywhere, or vet
  // the whole store". They extend the STORE ladder rather than opening a third
  // axis: STATE|ST_CD|SEG|DIV_CAT|SUB_DIV|MAJ_CAT is still one containment
  // chain, so a key is still a literal prefix of every key beneath it and the
  // precedence rule ("deepest wins, the parent's residual re-spreads") holds
  // unchanged. The cross-axis refusal is untouched — these are store-axis vets,
  // so a month vetted on MENS still refuses HP18|MENS and says why.
  ST_SEG:     { axis: 'store', path: ['STATE', 'ST_CD', 'SEG'] },
  ST_DIV_CAT: { axis: 'store', path: ['STATE', 'ST_CD', 'SEG', 'DIV_CAT'] },
  ST_SUB_DIV: { axis: 'store', path: ['STATE', 'ST_CD', 'SEG', 'DIV_CAT', 'SUB_DIV'] },
  ST_MAJ_CAT: { axis: 'store', path: ['STATE', 'ST_CD', 'SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT'] },
};

/* ONE definition of the key expression, used by the grid, the validator and the
   preview alike. If these ever drift, a vet written by one and read by another
   silently stops matching — so there is deliberately no second copy. */
const vetKeyExpr = (level, alias = 'r') => {
  const cfg = VET_LEVELS[level];
  return `CONCAT_WS('|', ${cfg.path.map(c => `COALESCE(TRIM(${alias}.${c}), '')`).join(', ')})`;
};

const vetLevelOf = raw => {
  const k = String(raw || '').toUpperCase();
  return VET_LEVELS[k] ? k : null;
};

/* COMPANY: the store ladder's root, above STATE. It is NOT a VET_LEVELS entry and
   no vet is ever stored at it: a root level would change every store-axis
   SCOPE_KEY. The grid can show it (one row per month, SCOPE_KEY 'ALL'), and a
   company target or SSSG sent to POST /month-plan-vet is expanded into STATE or
   ST_CD vets first (expandVetEdits below; the arithmetic is utils/vetLive.js). */
const vetLive = require('../../utils/vetLive');
const VET_COMPANY = 'COMPANY';

/* ST_FLR: a store's FLOOR (F2b). Not a VET_LEVELS entry either, and not only for
   the COMPANY reason: a floor is not on the store ladder at all. Its MAJ_CATs cut
   across SEG / DIV_CAT / SUB_DIV (floor 0 holds some MENS and some LADIES), so no
   prefix of STATE|ST_CD|SEG|DIV_CAT|SUB_DIV|MAJ_CAT names it and a vet stored at
   it could not take part in "deepest wins". So, like COMPANY, it is a grid row
   and an edit form only:
     - the grid shows it, one row per month x STATE x ST_CD x FLR, SCOPE_KEY
       'STATE|ST_CD|FLR=<floor>' (vetLive.floorKey; the 'FLR=' tag keeps it from
       ever reading as the SEG key of the same store);
     - a floor target sent to POST /month-plan-vet becomes ST_MAJ_CAT vets over
       that floor's MAJ_CATs (expandVetEdits; the arithmetic is
       vetLive.planFloorEdits), so what is STORED is still ladder vets, and a
       later move of a category to another floor never changes a stored vet.
   The floor of a store x MAJ_CAT in a month is the RxL Summary snapshot's
   (AKS_GOLD.RXL_SUMMARY_MAT: the space plan's layout first, then D-Monthly, then
   ALC; see rxlSummarySql.js). A MAJ_CAT with no row there is floor 'NA'. */
const VET_FLOOR = 'ST_FLR';
const { T_MAT: RXL_MAT } = require('./rxlSummarySql');

// The snapshot is keyed by calendar MONTH_ID, the plan by FY + FY_MONTH (the
// calendar month number). FY '2026-27' runs Apr-2026 .. Mar-2027, so FY_MONTH 10
// is 202610 and FY_MONTH 1 is 202701. Null when the FY does not start with a year.
const vetFyStart = fy => {
  const m = /^\s*(\d{4})/.exec(String(fy || ''));
  return m ? Number(m[1]) : null;
};
const vetMonthId = (y0, month) => (month >= 4 ? y0 : y0 + 1) * 100 + month;

/* ONE definition of "the floor of a plan row", like vetKeyExpr for the key: the
   grid joins it, and vetFloorLeaves() below (resolved floor rows, floor edits)
   reads through the same join. Grouped to one FLR per (MONTH_ID, ST_CD, MAJ_CAT)
   even though the snapshot already holds one row per key (4,459,121 rows and
   keys, 1-Oct-2026), for the SMD_1TO1 reason: a duplicate map row must never fan
   the plan rows it is joined to. Read once per statement, for the months (and,
   when known, the stores) that statement is about.
   The month id is year-hundreds PLUS the month (202600 + 10), never year x 100
   + month: with one MONTH_ID in the map's IN list Snowflake folds that constant
   into the join and refuses the product, "Numeric value '202610' is out of
   range" (GLD_MONTH_PLAN_RESULT, 1-Oct-2026). */
function vetFloorJoin(y0, months, stores = null) {
  const ids = months.map(m => vetMonthId(y0, m));
  return `
      LEFT JOIN (
        SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
               COALESCE(MAX(NULLIF(NULLIF(TRIM(FLR), ''), 'NA')), 'NA') AS FLR
          FROM ${RXL_MAT}
         WHERE MONTH_ID IN (${ids.join(',')})${stores ? ` AND TRIM(ST_CD) IN (${inList(stores)})` : ''}
         GROUP BY MONTH_ID, TRIM(ST_CD), TRIM(MAJ_CAT)
      ) fm ON fm.MONTH_ID = (CASE WHEN r.FY_MONTH >= 4 THEN ${y0 * 100} ELSE ${(y0 + 1) * 100} END) + r.FY_MONTH
          AND fm.ST_CD = COALESCE(TRIM(r.ST_CD), '') AND fm.MAJ_CAT = COALESCE(TRIM(r.MAJ_CAT), '')`;
}
const VET_FLR_EXPR = `COALESCE(fm.FLR, 'NA')`;
// 1 where a plan row found its category in the snapshot. A store-month with none
// has no floor map at all: every category would read 'NA' and the store one floor.
const VET_FLR_MAPPED = `MAX(CASE WHEN fm.MONTH_ID IS NULL THEN 0 ELSE 1 END)`;
const VET_FLR_KEY  = `CONCAT_WS('|', COALESCE(TRIM(r.STATE), ''), COALESCE(TRIM(r.ST_CD), ''), '${vetLive.FLOOR_TAG}' || ${VET_FLR_EXPR})`;

/**
 * The MAJ_CAT leaves of every floor of `stores` in `months`, with their floor.
 * One grouped read (the map joined once) for a resolved floor grid or a batch of
 * floor edits. At most ~450 leaves per store and month, and only ever for the
 * stores the caller names.
 * @returns {{leaves: Map<string, Array<{scope, algoV, lyV}>>, stores: Map<string, boolean>}}
 *   leaves keyed `${month}||${STATE|ST_CD}||${floor}`; stores keyed
 *   `${month}||${STATE|ST_CD}` for every store-month with plan rows, true when
 *   the snapshot has a floor for at least one of its categories
 */
async function vetFloorLeaves(fy, sessionId, months, stores) {
  const leaves = new Map(), mapped = new Map();
  const y0 = vetFyStart(fy);
  if (y0 == null || !months.length || !stores.length) return { leaves, stores: mapped };
  const rows = upperKeys(await sf.query(`
    SELECT r.FY_MONTH, ${vetKeyExpr('ST_MAJ_CAT')} AS SCOPE_KEY, ${vetKeyExpr('ST_CD')} AS STORE_KEY,
           ${VET_FLR_EXPR} AS FLR,
           SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V,
           SUM(COALESCE(r.LYSP_SALE_V, 0))      AS LY_V,
           ${VET_FLR_MAPPED}                    AS MAPPED
      FROM ${MPR_FOR_VET()} r ${vetFloorJoin(y0, months, stores)}
     WHERE r.FY = '${esc(fy, 20)}' AND r.SESSION_ID = '${esc(sessionId, 50)}'
       AND r.FY_MONTH IN (${months.join(',')})
       AND COALESCE(TRIM(r.ST_CD), '') IN (${inList(stores)})
     GROUP BY r.FY_MONTH, ${vetKeyExpr('ST_MAJ_CAT')}, ${vetKeyExpr('ST_CD')}, ${VET_FLR_EXPR}
     ORDER BY 2`));
  for (const r of rows) {
    const sk = `${Number(r.FY_MONTH)}||${String(r.STORE_KEY)}`;
    const k = `${sk}||${String(r.FLR)}`;
    if (!leaves.has(k)) leaves.set(k, []);
    leaves.get(k).push({ scope: String(r.SCOPE_KEY), algoV: Number(r.ALGO_V || 0), lyV: Number(r.LY_V || 0) });
    mapped.set(sk, mapped.get(sk) === true || Number(r.MAPPED) > 0);
  }
  return { leaves, stores: mapped };
}

/* GET /month-plan-vet-grid — one row per (scope, month).
   Returned FLAT, not folded into a pivot: the page folds it into a tree itself
   by asking for one level at a time and passing the parent row's own values
   back as drill filters. The server-side pivot /month-plan-result-pivot needs
   exists because that one folds 100k rows in a single response; this one never
   holds more than one level of one parent, so borrowing it would be machinery
   for a problem this does not have.

   The levels a drill CANNOT save from itself — store x sub-div and store x maj
   cat, un-narrowed — are counted and refused rather than sent. See the guard. */
router.get('/month-plan-vet-grid', VET_PERM, asyncHandler(async (req, res) => {
  const { fy, sessionId, where, monthArr } = vetScope(req.query);
  if (!fy)        return res.status(400).json({ error: 'fy required' });
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const isCompany = String(req.query.level || '').toUpperCase() === VET_COMPANY;
  const isFloor   = String(req.query.level || '').toUpperCase() === VET_FLOOR;
  const level = isCompany ? VET_COMPANY : isFloor ? VET_FLOOR : vetLevelOf(req.query.level || 'DIV_CAT');
  if (!level) {
    return res.status(400).json({
      error: `level must be one of ${[VET_COMPANY, VET_FLOOR, ...Object.keys(VET_LEVELS)].join(', ')}`,
    });
  }
  const cfg = isCompany ? { axis: 'store', path: [] }
    : isFloor ? { axis: 'store', path: ['STATE', 'ST_CD'] } : VET_LEVELS[level];

  // The floor (F2b): ST_FLR rows, and a `flr` filter on ST_MAJ_CAT (that floor's
  // categories only, each row carrying FLR). Everywhere else the floor map is not
  // read and the SQL below is exactly what it was.
  const flr = String(req.query.flr ?? '').trim();
  const useFloor = isFloor || (level === 'ST_MAJ_CAT' && !!flr);
  const fyStart = useFloor ? vetFyStart(fy) : null;
  if (useFloor && fyStart == null) {
    return res.status(400).json({ error: `fy must start with its year (e.g. 2026-27) to find a floor's month` });
  }
  // Both reach the floor SQL, so on the floor paths each must look like what it
  // names rather than only be escaped.
  if (useFloor && req.query.st_cd && !vetLive.ST_CD_RE.test(String(req.query.st_cd).trim())) {
    return res.status(400).json({ error: 'st_cd must be a store code: letters, digits, _ or -, up to 20' });
  }
  if (useFloor && flr && !vetLive.FLR_RE.test(flr)) {
    return res.status(400).json({ error: 'flr must be a floor as the RxL snapshot spells it, e.g. 0, 1, -1, 0&1 or NA' });
  }
  if (isFloor) {
    // A floor row is the WHOLE floor: it is what a floor target spreads over. A
    // category filter would make it a part of one while keeping the whole
    // floor's SCOPE_KEY, so it is refused rather than honoured.
    const cut = ['seg', 'div_cat', 'sub_div', 'maj_cat'].filter(k => req.query[k]);
    if (cut.length) {
      return res.status(400).json({
        error: `${VET_FLOOR} rows are whole floors: filter them by state, st_cd or flr, not ${cut.join(', ')}`,
      });
    }
  }

  // Drill filters. Only the columns of the CURRENT axis narrow the rows; a
  // cat-level grid filtered by st_cd is a legitimate ask (vet MENS within one
  // store) but it changes what the scope MEANS, so it is passed through to the
  // response and the page states it rather than the server hiding it.
  //
  // Compared with COALESCE(TRIM(...)), NOT with the raw column: that is the
  // expression SCOPE_KEY is built from, and a plain `= 'MENS'` misses a stored
  // 'MENS ' — which is not hypothetical on these tables. A tree expansion sends
  // the parent row's own values back as filters, so a mismatch here would draw
  // an empty child list under a node that plainly has children.
  const f = k => (req.query[k]
    ? `AND COALESCE(TRIM(r.${k.toUpperCase()}), '') = '${esc(String(req.query[k]).trim())}'` : '');
  const drill = ['seg', 'div_cat', 'sub_div', 'maj_cat', 'state', 'st_cd'].map(f).join(' ');

  const KEY  = isCompany ? `'${vetLive.COMPANY_KEY}'` : isFloor ? VET_FLR_KEY : vetKeyExpr(level);
  const cols = cfg.path.map(c => `COALESCE(TRIM(r.${c}), '') AS ${c}, `).join('')
    + (useFloor ? `${VET_FLR_EXPR} AS FLR, ` : '');
  // COMPANY groups by month alone: its key is a constant.
  const groupCols = [...(isCompany ? [] : [KEY]),
    ...cfg.path.map(c => `COALESCE(TRIM(r.${c}), '')`), ...(useFloor ? [VET_FLR_EXPR] : []), 'r.FY_MONTH'].join(', ');
  // The floor map, joined once per statement for the months asked (all twelve
  // when none are) and the one store when st_cd narrows the grid. FLR is a
  // function of (month, store, category), so on ST_MAJ_CAT it narrows the rows
  // and adds a column without changing the grouping.
  const floorJoin  = useFloor
    ? vetFloorJoin(fyStart, monthArr.length ? monthArr : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        req.query.st_cd ? [String(req.query.st_cd).trim()] : null)
    : '';
  // ST_FLR applies its flr filter after the read (see FLOOR_MAP below), so only
  // ST_MAJ_CAT filters on the floor in SQL.
  const floorWhere = flr && useFloor && !isFloor ? ` AND ${VET_FLR_EXPR} = '${esc(flr, 40)}'` : '';
  // resolved=1: each row also carries what it resolves to under the stored vets
  // (FINAL_V) and, on the store ladder, its comparable-store split for SSSG. See
  // attachVetResolved(). Opt-in, like full=1: the Vetting page resolves in the
  // browser against its own draft and does not need it.
  const resolved = req.query.resolved === '1' || req.query.resolved === 'true';

  // -- the un-drilled deep-level guard ----------------------------------------
  // The route's original promise — "the widest level is ST_CD x 12 = 7,992 rows,
  // which the browser folds in microseconds" — stopped being true when the store
  // ladder grew a category tail. ST_CD x MAJ_CAT is 328,338 rows in ONE month of
  // the measured session: a JSON body that locks the tab rather than an error
  // anybody can act on.
  //
  // These levels are meant to be reached by DRILLING — the tree opens a store,
  // then its categories, and the whole thing is five rows. So the deep levels
  // are counted before they are fetched, and an un-narrowed one is refused with
  // its own row count and the way out. Refusing beats truncating: a silently
  // truncated vetting grid is a grid missing the row somebody needed to vet.
  const VET_GRID_ROW_CAP = 20000;
  // ST_FLR is counted too: ~1,900 floor rows a month (11,319 over the six months
  // of session 93906191, 1-Oct-2026), so a twelve-month plan un-narrowed is past it.
  if ((cfg.path.length >= 5 || isFloor) && !req.query.st_cd) {
    const c = await sf.queryOne(`
      SELECT COUNT(*) AS N FROM (
        SELECT 1 FROM ${MPR_FOR_VET()} r${floorJoin}
         WHERE ${where} ${drill}${floorWhere}
         GROUP BY ${KEY}, r.FY_MONTH)`);
    const n = Number(c?.N || 0);
    if (n > VET_GRID_ROW_CAP) {
      return res.status(413).json({
        error: `${n.toLocaleString('en-IN')} scopes at ${level} for this month — past the `
             + `${VET_GRID_ROW_CAP.toLocaleString('en-IN')} the grid will render. Open a store in `
             + 'the Tree and expand down to this level, or pass st_cd to narrow it.',
        rows: n, cap: VET_GRID_ROW_CAP, level,
      });
    }
  }

  // -- full=1: the Month Plan Saved measure block ------------------------------
  // The tree on this page shows the SAME columns as the saved-plan tree, because
  // a planner deciding whether MENS is worth 12.9 Cr is looking at the same
  // W/O BGT, SM-ST and display numbers there — asking them to keep two tabs
  // open and reconcile the layouts is how a vet gets typed against the wrong
  // row. The aliases match /month-plan-result-agg exactly so the two grids can
  // share their formatters.
  //
  // OPT-IN, because DISP VAL comes from STORE_MONTH_DISP and joining it
  // unconditionally measured 4.4x on the custom view. The flat grid does not ask
  // for it and stays as cheap as it was.
  //
  // And it joins a PRE-AGGREGATED display budget, not the table. The drill
  // aggregate joins SLV_STORE_MONTH_DISP raw, which is fine there because every
  // measure in that query comes from the display budget or is meant to fan with
  // it. Here the same SELECT also carries LY / BUDGET / ALGO — the numbers the
  // vet divides by — so a single duplicated (ST_CD, MAJCAT, MONTH_YEAR) row
  // would silently double the algo total in the tree while the flat grid, which
  // does not join, kept the true one. Two views of the same scope disagreeing by
  // a factor of two on the page whose entire job is to be believed is not a
  // trade worth making for one column.
  const full = req.query.full === '1' || req.query.full === 'true';
  const SMD_1TO1 = `LEFT JOIN (
        SELECT ST_CD, MAJCAT, MONTH_YEAR, SUM(COALESCE(DISP_VALUE, 0)) AS DISP_VALUE
          FROM ${ST_MTH_DISP} GROUP BY ST_CD, MAJCAT, MONTH_YEAR
      ) smd ON smd.ST_CD = r.ST_CD AND smd.MAJCAT = r.MAJ_CAT AND UPPER(smd.MONTH_YEAR) = UPPER(r.MONTH_YEAR)`;
  const storeAttrs = cfg.path.includes('ST_CD')
    ? `, MAX(r.ST_NM) AS ST_NM, MAX(r.STORE_STATUS) AS STORE_STATUS, MAX(r.ST_OP_DATE) AS ST_OP_DATE`
    : '';
  const planCols = full ? `,
             SUM(COALESCE(r.WITH_STR_FINAL_Q, 0))        AS WSTR_Q,
             SUM(COALESCE(r.WITH_STR_FINAL_V, 0))        AS WSTR_V,
             SUM(COALESCE(r.WO_STR_FINAL_V, 0))          AS WOSTR_V,
             SUM(COALESCE(r.WO_STR_FINAL_Q, 0))          AS WOSTR_Q,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_V, 0) ELSE 0 END) AS WSTR_V_OLD,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WO_STR_FINAL_V, 0)   ELSE 0 END) AS WOSTR_V_OLD,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_V, 0)      ELSE 0 END) AS LYSP_SALE_V,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WO_STR_FINAL_Q,0) ELSE 0 END) AS WOSTR_Q_OLD,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.WITH_STR_FINAL_Q,0) ELSE 0 END) AS WSTR_Q_OLD,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.LYSP_SALE_Q,0) ELSE 0 END) AS LYSP_SALE_Q_OLD,
             SUM(CASE WHEN r.STAT='OLD' THEN COALESCE(r.REV_LYSP_QTY2,0) ELSE 0 END) AS REV_LYSP_QTY2_OLD,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_ACT_QTY, 0)  ELSE 0 END) AS B1_ACT_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_LYSP_QTY, 0) ELSE 0 END) AS B1_LYSP_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_ACT_VAL, 0)  ELSE 0 END) AS B1_ACT_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B1_LYSP_VAL, 0) ELSE 0 END) AS B1_LYSP_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_ACT_QTY, 0)  ELSE 0 END) AS B2_ACT_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_LYSP_QTY, 0) ELSE 0 END) AS B2_LYSP_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_ACT_VAL, 0)  ELSE 0 END) AS B2_ACT_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B2_LYSP_VAL, 0) ELSE 0 END) AS B2_LYSP_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_ACT_QTY, 0)  ELSE 0 END) AS B3_ACT_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_LYSP_QTY, 0) ELSE 0 END) AS B3_LYSP_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_ACT_VAL, 0)  ELSE 0 END) AS B3_ACT_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B3_LYSP_VAL, 0) ELSE 0 END) AS B3_LYSP_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_ACT_QTY, 0)  ELSE 0 END) AS B4_ACT_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_LYSP_QTY, 0) ELSE 0 END) AS B4_LYSP_QTY_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_ACT_VAL, 0)  ELSE 0 END) AS B4_ACT_VAL_SUM,
             SUM(CASE WHEN r.STORE_STATUS='OLD' THEN COALESCE(r.B4_LYSP_VAL, 0) ELSE 0 END) AS B4_LYSP_VAL_SUM,
             SUM(COALESCE(r.DISP_VALUE, 0))              AS DISP_QTY_SUM,
             SUM(COALESCE(smd.DISP_VALUE, 0))            AS DISP_VALUE_SUM,
             SUM(COALESCE(r.AREA, 0))                    AS AREA_SUM` : '';

  const rows = await sf.query(`
    WITH g AS (
      SELECT ${KEY} AS SCOPE_KEY, ${cols}r.FY_MONTH,
             ${FY_MONTH_RANK}                            AS FY_RANK,
             MAX(r.MONTH_YEAR)                           AS MONTH_YEAR,
             SUM(COALESCE(r.LYSP_SALE_V, 0))             AS LY_V,
             SUM(COALESCE(r.LYSP_SALE_Q, 0))             AS LY_Q,
             SUM(COALESCE(r.BGT_SALE_AVG_VAL, 0))        AS BGT_V,
             SUM(COALESCE(r.WITH_STR_FINAL_V, 0))        AS ALGO_V,
             SUM(COALESCE(r.WITH_STR_FINAL_Q, 0))        AS ALGO_Q,
             COUNT(*)                                    AS ROW_CNT,
             COUNT(DISTINCT r.ST_CD)                     AS STORE_CNT,
             COUNT(DISTINCT r.MAJ_CAT)                   AS CAT_CNT${storeAttrs}${planCols}${isFloor ? `,
             ${VET_FLR_MAPPED}                           AS FLR_MAPPED` : ''}
        FROM ${MPR_FOR_VET()} r ${full ? SMD_1TO1 : ''}${floorJoin}
       WHERE ${where} ${drill}${floorWhere}
       GROUP BY ${groupCols}
    )
    SELECT g.*,
           v.VET_V, v.VET_Q, v.REASON_CODE, v.NOTE,
           v.UPDATED_BY, v.UPDATED_AT, v.CREATED_BY, v.CREATED_AT
      FROM g
      LEFT JOIN ${T('MONTH_PLAN_VET')} v
             ON v.SESSION_ID = '${esc(sessionId, 50)}'
            AND v.FY_MONTH   = g.FY_MONTH
            AND v.VET_LEVEL  = '${esc(level, 20)}'
            AND v.SCOPE_KEY  = g.SCOPE_KEY
     ORDER BY g.SCOPE_KEY, g.FY_RANK`);

  let out = upperKeys(rows);
  // ST_FLR: FLOOR_MAP says whether the RxL snapshot has this store's floors at
  // all in the month. Where it does not (a month outside the snapshot's horizon,
  // a store it has not seen) every category falls to 'NA' and the store reads as
  // one floor, which a planner must be told rather than shown. `floor_map` is the
  // same per month (false when any store in it has no map). Decided over ALL the
  // store's floors, which is why ST_FLR's flr filter is applied here, not in SQL.
  let floorMap;
  if (isFloor) {
    const mapped = new Set(out.filter(r => Number(r.FLR_MAPPED) > 0).map(r => `${r.FY_MONTH}||${r.ST_CD}`));
    floorMap = {};
    for (const r of out) {
      delete r.FLR_MAPPED;
      r.FLOOR_MAP = mapped.has(`${r.FY_MONTH}||${r.ST_CD}`);
      floorMap[r.FY_MONTH] = (floorMap[r.FY_MONTH] ?? true) && r.FLOOR_MAP;
    }
    if (flr) out = out.filter(r => r.FLR === flr);
  }
  const months = resolved
    ? await attachVetResolved({ fy, sessionId, level, axis: cfg.axis, rows: out })
    : undefined;
  res.json({
    level, axis: cfg.axis, path: isFloor ? [...cfg.path, 'FLR'] : cfg.path, full,
    drill: Object.fromEntries(
      ['seg', 'div_cat', 'sub_div', 'maj_cat', 'state', 'st_cd', ...(useFloor ? ['flr'] : [])]
        .filter(k => req.query[k]).map(k => [k, req.query[k]])),
    rows: out,
    ...(isFloor ? { floor_map: floorMap } : {}),
    // `can`: what this caller may do next, so a page acting for a planner (PST)
    // can offer only the buttons forecasthub would accept.
    ...(resolved ? { resolved: true, months, can: {
      edit: !!req.user?.permissions?.includes('aks_pm_vetting:edit'),
      approve: !!req.user?.permissions?.includes('aks_pm_vetting:approve'),
      make_live: !!req.user?.permissions?.includes('aks_pm_saved:approve'),
    } } : {}),
  });
}));

/* GET /month-plan-vet — every override stored against a session.
   Feeds the Audit tab and the cross-axis check below. Small by construction:
   these are hand-typed cells, not plan rows. */
router.get('/month-plan-vet', VET_PERM, asyncHandler(async (req, res) => {
  const sessionId = String(req.query.session_id || '').replace(/'/g, '');
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });
  res.json(upperKeys(await sf.query(`
    SELECT SESSION_ID, FY, FY_MONTH, VET_LEVEL, SCOPE_KEY,
           ALGO_V, ALGO_Q, VET_V, VET_Q, REASON_CODE, NOTE,
           CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
      FROM ${T('MONTH_PLAN_VET')}
     WHERE SESSION_ID = @sid
     ORDER BY FY_MONTH, VET_LEVEL, SCOPE_KEY`, { sid: sessionId })));
}));

const VET_EDIT    = requirePermission('aks_pm_vetting:edit');
const VET_APPROVE = requirePermission('aks_pm_vetting:approve');

/**
 * Append one row to the vetting journal.
 *
 * NEVER throws into the caller. An audit write that fails must not roll back
 * the thing it is auditing — losing the history of a vet is bad, losing the vet
 * is worse, and a planner watching a save fail because a log insert deadlocked
 * would rightly stop trusting the page. Failures are logged to the service log,
 * which is itself the fallback record.
 */
async function vetLog(entry) {
  try {
    const tbl = T('MONTH_PLAN_VET_LOG');
    const id  = await nextId(tbl, 'LOG_ID');
    await sf.query(`
      INSERT INTO ${tbl}
        (LOG_ID, SESSION_ID, FY, ACTION, FY_MONTH, VET_LEVEL, SCOPE_KEY,
         ALGO_V, PREV_VET_V, VET_V, REASON_CODE, NOTE,
         FROM_STATUS, TO_STATUS, CHILD_SESSION_ID, ROWS_AFFECTED, ACTED_BY, ACTED_AT)
      VALUES
        (@id, @sid, @fy, @action, @month, @level, @scope,
         @algoV, @prevV, @vetV, @reason, @note,
         @fromS, @toS, @child, @rows, @by, CURRENT_TIMESTAMP())`, {
      id, sid: entry.sessionId, fy: entry.fy ?? null, action: entry.action,
      month: entry.month ?? null, level: entry.level ?? null, scope: entry.scope ?? null,
      algoV: entry.algoV ?? null, prevV: entry.prevV ?? null, vetV: entry.vetV ?? null,
      reason: entry.reason ?? null, note: entry.note ?? null,
      fromS: entry.fromStatus ?? null, toS: entry.toStatus ?? null,
      child: entry.childSessionId ?? null, rows: entry.rowsAffected ?? null,
      by: entry.by || 'unknown',
    });
  } catch (e) {
    console.error('[aks vet-log] could not record', entry.action, entry.scope || '', e?.message || e);
  }
}

// The reason codes the page offers. Held here, not in a lookup table, because
// unlike a threshold this is not something a planner tunes between releases —
// each code is a branch the Audit tab and any later reporting reads by name.
// 'OTHER' exists so an unusual case is recorded with a note instead of being
// forced into the nearest wrong bucket.
const VET_REASONS = new Set([
  'BUDGET_ALIGNMENT', 'RENOVATION_CLOSURE', 'NEW_STORE_RAMP', 'CATEGORY_EXIT',
  'SUPPLY_CONSTRAINT', 'LY_BASE_ANOMALY', 'EVENT_SHIFT', 'OTHER',
  // A reason is NOT required to save a vet. It used to be, and the effect was
  // the opposite of the one intended: faced with a mandatory dropdown on a
  // number they were sure about, a planner picks whatever is at the top, and
  // the Audit tab fills with BUDGET_ALIGNMENT rows that mean nothing. An honest
  // blank is better evidence than a coerced code.
  //
  // It is stored as this explicit value rather than NULL. REASON_CODE is NOT
  // NULL in the DDL (db-scripts/335), and more to the point "nobody gave a
  // reason" is a FACT about the vet, not missing data — reporting can count it,
  // and a reviewer can ask about it. A NULL would read as a load failure.
  'UNSPECIFIED',
]);
const VET_REASON_NONE = 'UNSPECIFIED';

/* ============================================================================
   THE VET WRITE PATH, BATCHED — and the bulk uploader on top of it  (ADDITIVE)
   ============================================================================
   -- WHY THIS EXISTS ----------------------------------------------------------
   ----------------------------------------------------------------------------
   A planner cannot vet 443 categories or 666 stores one cell at a time, so the
   Vet tab needed a bulk path. The file parsing turned out to be the easy half.
   The write path was the problem: POST /month-plan-vet used to do FOUR
   sequential Snowflake round-trips PER EDIT — the scope's algo total, the prior
   value for the journal, the MERGE, and the audit insert (five, counting the
   MAX(LOG_ID)+1 inside it). At Snowflake latency that is roughly half a second
   a row, which is invisible for the three cells somebody types by hand and
   twenty-five minutes for a three-thousand-row upload.

   So the loop was turned inside out. Every read is now one query for the whole
   batch, every write is a chunked multi-row statement, and the per-edit work is
   pure arithmetic:

       cross-axis map        1 query   (was 1)
       algo totals           1 query per LEVEL, chunked by scope key
       prior values          1 query   (the whole session's vet table — small by
                                        construction, these are typed cells)
       next LOG_ID           1 query
       DELETE / MERGE / LOG  1 statement per VET_WRITE_CHUNK rows

   A 3,000-row upload across two levels is ~8 statements instead of ~15,000.
   Manual Save got the same speedup for free, because there is still exactly ONE
   write path — `applyVetEdits` — and POST is now a thin wrapper over it. Two
   implementations of "what does saving a vet mean" is how the grid and the
   uploader would drift apart.

   -- THE ONE BEHAVIOUR CHANGE -------------------------------------------------
   ----------------------------------------------------------------------------
   The cross-axis claim moves from "after this edit was written" to "after this
   edit passed structural validation". In the old per-edit loop, an edit that
   established a month's axis and then failed the zero-algo guard did not claim
   it; now it does. Unobservable on manual Save (a grid shows one ladder, so
   every cell in the batch agrees), and BETTER for an upload: a file that mixes
   the product and store ladders inside one month is caught wholesale on the
   first row rather than row by row after the axis happened to be set.

   -- DRY RUN ------------------------------------------------------------------
   ----------------------------------------------------------------------------
   `dryRun` runs every read and every check and writes nothing, returning the
   same accepted/rejected shape with the actions named `would_save` /
   `would_clear`. That is what makes the uploader's report trustworthy: it is not
   a second, looser validator written for the preview — it is the write path,
   stopped one step short.
   ------------------------------------------------------------------------- */

// Scope keys per IN-list. The longest key measured is 59 chars, so 800 of them
// is ~50 KB of SQL text — comfortably inside Snowflake's statement limit with
// room for a key three times longer than anything the ladders produce today.
const VET_KEY_CHUNK   = 800;
// Rows per MERGE / INSERT. Small enough that one bad chunk is a small loss on a
// lenient apply, large enough that 3,000 rows is eight statements.
const VET_WRITE_CHUNK = 400;
// A hand-vetted plan is thousands of cells, not hundreds of thousands. The cap
// exists so a wrong-file upload (a 2.9M-row plan dump, say) is refused with a
// number the planner recognises instead of running for an hour.
const VET_EDIT_CAP    = 50000;

const vetChunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

// Literals for the multi-row VALUES lists. Numbers are validated before they
// get here, but NULL still has to be spelled out rather than becoming the string
// 'null' — which is how a NOT NULL column ends up holding four characters.
const numLit = v => (v == null || !Number.isFinite(Number(v))) ? 'NULL' : String(Number(v));
const strLit = (v, len = 400) => (v == null || v === '') ? 'NULL' : `'${esc(String(v), len)}'`;

/**
 * Algo totals for every (level, month, scope) the batch touches.
 *
 * One grouped query per LEVEL, because the key expression differs per level and
 * is the thing being grouped by. Read from the fact table, never trusted from
 * the request: the browser's number is a rendered, possibly K/L-scaled copy, and
 * the factor that spreads a vet has to divide by the real one. Same reason the
 * per-edit version did it, same SQL — just once per level instead of once per
 * row.
 *
 * @param {Map<string, Set<string>>} want  level -> Set of `${month}||${scope}`
 * @returns {Map<string, {algoV, algoQ, rowCnt}>} keyed `${level}||${month}||${scope}`
 */
async function vetAlgoByScope(fy, sessionId, want) {
  const out = new Map();
  for (const [level, pairs] of want) {
    const KEY    = vetKeyExpr(level);
    const scopes = [...new Set([...pairs].map(p => p.slice(p.indexOf('||') + 2)))];
    const months = [...new Set([...pairs].map(p => Number(p.slice(0, p.indexOf('||')))))];
    if (!scopes.length || !months.length) continue;

    for (const part of vetChunk(scopes, VET_KEY_CHUNK)) {
      const rows = await sf.query(`
        SELECT r.FY_MONTH,
               ${KEY}                               AS SCOPE_KEY,
               SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V,
               SUM(COALESCE(r.WITH_STR_FINAL_Q, 0)) AS ALGO_Q,
               SUM(COALESCE(r.LYSP_SALE_V, 0))      AS LY_V,
               COUNT(*)                             AS ROW_CNT
          FROM ${MPR_FOR_VET()} r
         WHERE r.FY = '${esc(fy, 20)}' AND r.SESSION_ID = '${esc(sessionId, 50)}'
           AND r.FY_MONTH IN (${months.join(',')})
           AND ${KEY} IN (${inList(part, 400)})
         GROUP BY r.FY_MONTH, ${KEY}`);
      // The month x scope cross product over-fetches slightly against a batch
      // that does not fill every combination. Harmless — an unasked-for entry is
      // never looked up — and it keeps this to one statement per chunk.
      for (const r of upperKeys(rows)) {
        out.set(`${level}||${Number(r.FY_MONTH)}||${String(r.SCOPE_KEY)}`, {
          algoV: Number(r.ALGO_V || 0),
          algoQ: Number(r.ALGO_Q || 0),
          // The base of a growth on LY (pct_base 'LY'), read here for the same
          // reason as the algo: never trusted from the request.
          lyV: Number(r.LY_V || 0),
          rowCnt: Number(r.ROW_CNT || 0),
        });
      }
    }
  }
  return out;
}

/**
 * Append many rows to the vetting journal, chunked.
 *
 * Same contract as vetLog(): NEVER throws into the caller. An audit write that
 * fails must not roll back the thing it is auditing. LOG_ID is allocated once
 * for the batch and handed out sequentially, because MAX(LOG_ID)+1 per row was
 * itself one of the four round-trips this whole section exists to remove.
 */
async function vetLogMany(entries) {
  if (!entries.length) return;
  try {
    const tbl  = T('MONTH_PLAN_VET_LOG');
    let   id   = await nextId(tbl, 'LOG_ID');
    for (const part of vetChunk(entries, VET_WRITE_CHUNK)) {
      const values = part.map(e => `(${[
        numLit(id++), strLit(e.sessionId, 50), strLit(e.fy, 20), strLit(e.action, 20),
        numLit(e.month), strLit(e.level, 20), strLit(e.scope, 400),
        numLit(e.algoV), numLit(e.prevV), numLit(e.vetV),
        strLit(e.reason, 40), strLit(e.note, 500),
        strLit(e.by || 'unknown', 100),
      ].join(', ')})`).join(',\n                  ');
      // ACTED_AT is CURRENT_TIMESTAMP() in the SELECT, never inside the VALUES
      // literal. A Snowflake VALUES table literal takes CONSTANTS — the same
      // constraint that makes TRY_PARSE_JSON illegal there and legal inside a
      // MERGE's INSERT (ref: the vetting build notes). Putting the clock in the
      // projection is both legal and the shape transferInMonth.js already uses.
      await sf.query(`
        INSERT INTO ${tbl}
          (LOG_ID, SESSION_ID, FY, ACTION, FY_MONTH, VET_LEVEL, SCOPE_KEY,
           ALGO_V, PREV_VET_V, VET_V, REASON_CODE, NOTE, ACTED_BY, ACTED_AT)
        SELECT C1::NUMBER,  C2::VARCHAR, C3::VARCHAR, C4::VARCHAR,
               C5::NUMBER,  C6::VARCHAR, C7::VARCHAR,
               C8::FLOAT,   C9::FLOAT,   C10::FLOAT,
               C11::VARCHAR, C12::VARCHAR, C13::VARCHAR, CURRENT_TIMESTAMP()
          FROM VALUES\n                  ${values}
               AS v(C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, C11, C12, C13)`);
    }
  } catch (e) {
    console.error('[aks vet-log] could not record a batch of',
      entries.length, 'entries:', e?.message || e);
  }
}

/**
 * THE write path. Validates a batch of edits and, unless dryRun, applies it.
 *
 * Shared by POST /month-plan-vet (the grid's Save) and the bulk uploader's
 * report. Returns { accepted, rejected } in the shape the grid already reads,
 * so the manual path is unchanged from the browser's point of view.
 *
 * An edit is { fy_month, vet_level, scope_key, vet_v | vet_pct | clear,
 *              reason_code?, note?, row? } — `row` being the spreadsheet line
 * number, carried through untouched so the uploader's report can point at it.
 */
async function applyVetEdits({ fy, sessionId, edits, user, dryRun = false }) {
  const accepted = [];
  const rejected = [];

  // ── which axes already carry a vet, per month ─────────────────────────────
  const existing = await sf.query(
    `SELECT DISTINCT FY_MONTH, VET_LEVEL FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  const axesByMonth = new Map();
  for (const e of upperKeys(existing)) {
    const ax = VET_LEVELS[String(e.VET_LEVEL).toUpperCase()]?.axis;
    if (!ax) continue;
    const m = Number(e.FY_MONTH);
    if (!axesByMonth.has(m)) axesByMonth.set(m, new Set());
    axesByMonth.get(m).add(ax);
  }

  /* ── PASS 1 — structural. No database. ───────────────────────────────────
     Everything that can be decided from the edit itself, so a malformed batch
     costs nothing. Also the DEDUPE pass: two rows targeting the same scope and
     month are two different opinions, and picking one silently is how a planner
     ends up looking at a number nobody chose. Both are refused, naming each
     other. */
  const staged = [];
  const firstAt = new Map();
  for (const [i, e] of edits.entries()) {
    // `origin` is the caller's own edit index when expandVetEdits() turned one
    // COMPANY or SSSG edit into many, so the answer maps back to what was typed.
    const at = {
      index: i, row: e?.row ?? null, origin: e?.origin ?? i,
      fy_month: e?.fy_month, vet_level: e?.vet_level, scope_key: e?.scope_key,
    };
    const reject = reason => rejected.push({ ...at, reason });

    const level = vetLevelOf(e?.vet_level);
    const month = parseInt(e?.fy_month, 10);
    const scope = String(e?.scope_key ?? '').trim();
    const clear = e?.clear === true || e?.clear === 'true';
    const hasV  = e?.vet_v   != null && String(e.vet_v).trim()   !== '';
    const hasP  = e?.vet_pct != null && String(e.vet_pct).trim() !== '';

    if (!level)                  { reject(`Unknown level "${e?.vet_level}"`); continue; }
    if (!Number.isFinite(month) || month < 1 || month > 12) {
      reject('fy_month must be a month number, 1-12'); continue;
    }
    if (!scope)                  { reject('scope_key required'); continue; }
    if (!clear && !hasV && !hasP) { reject('Give a vetted value, a growth %, or CLEAR'); continue; }
    if (hasV && hasP) {
      reject('Both an absolute value and a growth % were given — fill one or the other, '
           + 'because they resolve to different numbers and neither can be preferred for you');
      continue;
    }

    const vetV = hasV ? Number(e.vet_v)   : null;
    const pct  = hasP ? Number(e.vet_pct) : null;
    if (hasV && !Number.isFinite(vetV)) { reject('vet_v must be a number'); continue; }
    if (hasV && vetV < 0)               { reject('A vetted value cannot be negative'); continue; }
    if (hasP && !Number.isFinite(pct))  { reject('The growth % must be a number, e.g. -8 for 8% down'); continue; }
    if (hasP && pct <= -100)            { reject('A growth of -100% or worse would plan nothing — use 0 to plan zero'); continue; }
    // What a growth % grows: the algo plan (the default, and the only base before
    // F2) or last year's sale for the same scope and month.
    const base = String(e?.pct_base || 'ALGO').trim().toUpperCase();
    if (hasP && base !== 'ALGO' && base !== 'LY') { reject('pct_base must be ALGO or LY'); continue; }

    // Blank is allowed and becomes UNSPECIFIED. A code that was SUPPLIED but is
    // not one we know is still refused — that is a typo or a stale client, and
    // quietly filing it as "no reason" would lose the reason the planner gave.
    const rawReason = String(e?.reason_code ?? '').trim().toUpperCase();
    const reason    = rawReason || VET_REASON_NONE;
    if (!VET_REASONS.has(reason)) {
      reject(`reason_code must be blank or one of ${[...VET_REASONS].join(', ')}`);
      continue;
    }

    const dk = `${month}||${level}||${scope}`;
    if (firstAt.has(dk)) {
      const other = firstAt.get(dk);
      reject(`Duplicate of ${other.row != null ? `row ${other.row}` : `edit ${other.index + 1}`} `
           + '— the same scope and month appears twice with different targets. Remove one; '
           + 'choosing for you would apply a number nobody picked.');
      continue;
    }
    firstAt.set(dk, at);

    // Cross-axis: one month, one axis. See the Vet grid header for why this
    // refuses rather than resolving.
    const axis = VET_LEVELS[level].axis;
    const held = axesByMonth.get(month);
    if (held && held.size && !held.has(axis)) {
      reject(`Month ${month} already has ${[...held].join('/')}-axis vets. `
           + 'A month can be vetted on the product ladder or the store ladder, not both — '
           + 'clear the existing vets for this month first.');
      continue;
    }
    if (!axesByMonth.has(month)) axesByMonth.set(month, new Set());
    axesByMonth.get(month).add(axis);

    staged.push({ at, level, month, scope, vetV, pct, base, clear, reason,
                  note: String(e?.note || '').slice(0, 500) || null });
  }

  if (!staged.length) return { accepted, rejected };

  // ── PASS 2 — the batched reads ────────────────────────────────────────────
  const want = new Map();
  for (const s of staged) {
    if (!want.has(s.level)) want.set(s.level, new Set());
    want.get(s.level).add(`${s.month}||${s.scope}`);
  }
  const algo = await vetAlgoByScope(fy, sessionId, want);

  // Every prior value in one read. The whole vet table for a session is small by
  // construction — hand-typed cells, not plan rows — so filtering it down to the
  // batch would cost more in SQL text than it saves in rows.
  const priors = new Map();
  for (const p of upperKeys(await sf.query(
    `SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`,
    { sid: sessionId }))) {
    priors.set(`${Number(p.FY_MONTH)}||${String(p.VET_LEVEL)}||${String(p.SCOPE_KEY)}`,
      p.VET_V == null ? null : Number(p.VET_V));
  }

  // ── PASS 3 — semantic. Still no writes. ───────────────────────────────────
  const upserts = [];
  const deletes = [];
  const logs    = [];

  for (const s of staged) {
    const reject = reason => rejected.push({ ...s.at, reason });
    const a = algo.get(`${s.level}||${s.month}||${s.scope}`);

    if (!a || !a.rowCnt) {
      reject(`No plan rows for ${s.scope} in month ${s.month} — nothing to vet. `
           + 'Check the spelling against the template, and that this scope was planned in '
           + 'this month.');
      continue;
    }

    // The growth form resolves HERE, against the algo total the fact table just
    // gave us. It cannot resolve any earlier: "-8%" is only a number once you
    // know what it is 8% of, and letting the browser or the sheet compute it
    // would be trusting a rendered copy of the very figure being divided by.
    if (!s.clear && s.pct != null && s.base === 'LY' && !(a.lyV > 0)) {
      reject(`${s.scope} has no LY sale in month ${s.month}, so a growth on LY has nothing to grow. `
           + 'Give a value, or a growth on the algorithm plan.');
      continue;
    }
    let target = s.clear ? a.algoV
      : (s.pct != null ? (s.base === 'LY' ? a.lyV : a.algoV) * (1 + s.pct / 100) : s.vetV);
    if (!Number.isFinite(target) || target < 0) {
      reject('That resolves to a negative or unreadable target'); continue;
    }

    // THE ZERO-ALGO GUARD. Pro-rata needs a non-zero denominator; 1.5M of the
    // 2.95M plan rows carry none, so this fires in normal use. Refused with the
    // reason rather than spread evenly, which would invent a distribution.
    if (a.algoV === 0 && target !== 0) {
      reject(`${s.scope} has no algo plan in month ${s.month} (0.00), so a vetted value cannot `
           + 'be spread pro-rata — there is nothing to spread it across. Vet a level that has '
           + 'a plan, or set the target at a scope that does.');
      continue;
    }

    const pk    = `${s.month}||${s.level}||${s.scope}`;
    const had   = priors.has(pk);
    const prevV = had ? priors.get(pk) : null;

    // A vet that changes nothing is a DELETE, not a stored zero-delta row.
    if (a.algoV === target) {
      if (had) {
        deletes.push(s);
        logs.push({ sessionId, fy, action: 'CLEAR', month: s.month, level: s.level,
                    scope: s.scope, algoV: a.algoV, prevV, vetV: null, by: user,
                    note: 'value returned to the algo figure' });
      }
      accepted.push({ ...s.at, action: dryRun ? 'would_clear' : 'cleared',
                      algo_v: a.algoV, vet_v: target, prev_vet_v: prevV });
      continue;
    }

    upserts.push({ ...s, algoV: a.algoV, algoQ: a.algoQ, target });
    logs.push({ sessionId, fy, action: 'SET', month: s.month, level: s.level, scope: s.scope,
                algoV: a.algoV, prevV, vetV: target, reason: s.reason, note: s.note, by: user });
    accepted.push({
      ...s.at, action: dryRun ? 'would_save' : 'saved',
      algo_v: a.algoV, vet_v: target, prev_vet_v: prevV, ly_v: a.lyV,
      factor: a.algoV > 0 ? target / a.algoV : null,
      ...(s.pct != null ? { pct: s.pct, pct_base: s.base } : {}),
    });
  }

  if (dryRun) return { accepted, rejected, dry_run: true };

  // ── PASS 4 — the writes, chunked ──────────────────────────────────────────
  // Clears, grouped by (month, level) so each statement is a plain scope
  // IN-list. Deliberately NOT `DELETE ... USING` a VALUES literal: nothing in
  // this service exercises that form against Snowflake, and a write path is the
  // wrong place to find out. The grouping is free — a batch spans one or two
  // (month, level) pairs in practice, and months x levels caps it at ~120.
  const delGroups = new Map();
  for (const d of deletes) {
    const k = `${d.month}||${d.level}`;
    if (!delGroups.has(k)) delGroups.set(k, []);
    delGroups.get(k).push(d.scope);
  }
  for (const [k, scopes] of delGroups) {
    const [m, lvl] = k.split('||');
    for (const part of vetChunk(scopes, VET_KEY_CHUNK)) {
      await sf.query(`
        DELETE FROM ${T('MONTH_PLAN_VET')}
         WHERE SESSION_ID = '${esc(sessionId, 50)}'
           AND FY_MONTH   = ${Number(m)}
           AND VET_LEVEL  = '${esc(lvl, 20)}'
           AND SCOPE_KEY IN (${inList(part, 400)})`);
    }
  }

  for (const part of vetChunk(upserts, VET_WRITE_CHUNK)) {
    const values = part.map(u => `(${[
      numLit(u.month), strLit(u.level, 20), strLit(u.scope, 400),
      numLit(u.algoV), numLit(u.algoQ), numLit(u.target),
      // VET_Q is derived, not typed: holding the algo's ASP is what a value vet
      // MEANS. A planner changing mix instead of value edits qty directly, which
      // is a later control — until then, deriving is honest and stated.
      numLit((u.algoV > 0 && u.algoQ > 0) ? (u.algoQ * (u.target / u.algoV)) : null),
      strLit(u.reason, 40), strLit(u.note, 500),
    ].join(', ')})`).join(',\n                    ');

    // Named via `AS v(...)` and cast explicitly. The naming form is the one
    // transferInMonth.js already runs against Snowflake; the casts are on top of
    // it because a chunk in which one column is NULL throughout would otherwise
    // be typed from the literal and could arrive as VARCHAR on a FLOAT column.
    await sf.query(`
      MERGE INTO ${T('MONTH_PLAN_VET')} t
      USING (SELECT C1::NUMBER  AS FY_MONTH,
                    C2::VARCHAR AS VET_LEVEL,
                    C3::VARCHAR AS SCOPE_KEY,
                    C4::FLOAT   AS ALGO_V,
                    C5::FLOAT   AS ALGO_Q,
                    C6::FLOAT   AS VET_V,
                    C7::FLOAT   AS VET_Q,
                    C8::VARCHAR AS REASON_CODE,
                    C9::VARCHAR AS NOTE
               FROM VALUES ${values}
                    AS v(C1, C2, C3, C4, C5, C6, C7, C8, C9)) s
         ON t.SESSION_ID = '${esc(sessionId, 50)}' AND t.FY_MONTH = s.FY_MONTH
        AND t.VET_LEVEL  = s.VET_LEVEL             AND t.SCOPE_KEY = s.SCOPE_KEY
      WHEN MATCHED THEN UPDATE SET
        t.ALGO_V = s.ALGO_V, t.ALGO_Q = s.ALGO_Q, t.VET_V = s.VET_V, t.VET_Q = s.VET_Q,
        t.REASON_CODE = s.REASON_CODE, t.NOTE = s.NOTE,
        t.UPDATED_BY = '${esc(user, 100)}', t.UPDATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT
        (SESSION_ID, FY, FY_MONTH, VET_LEVEL, SCOPE_KEY, ALGO_V, ALGO_Q, VET_V, VET_Q,
         REASON_CODE, NOTE, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT)
      VALUES
        ('${esc(sessionId, 50)}', '${esc(fy, 20)}', s.FY_MONTH, s.VET_LEVEL, s.SCOPE_KEY,
         s.ALGO_V, s.ALGO_Q, s.VET_V, s.VET_Q, s.REASON_CODE, s.NOTE,
         '${esc(user, 100)}', CURRENT_TIMESTAMP(), '${esc(user, 100)}', CURRENT_TIMESTAMP())`);
  }

  await vetLogMany(logs);
  if (upserts.length || deletes.length) await assertKey('MONTH_PLAN_VET');

  return { accepted, rejected };
}

/* POST /month-plan-vet — write the cells the planner actually changed.
   body = { fy, session_id, edits: [{ fy_month, vet_level, scope_key, vet_v,
                                      vet_q?, reason_code, note? }] }

   Diff-only: the page sends the cells it touched, never the whole grid. Every
   edit is validated INDEPENDENTLY and the response says what happened to each
   one, because a batch that fails whole because of a single bad cell makes a
   planner re-type nine good ones.

   A vet_v equal to the algo value DELETES the row rather than storing a
   no-change override — the SLV_STATE_SSN_MANUAL_OVERRIDE convention. "Is this
   cell vetted?" and "is this cell unchanged?" have to stay different questions,
   or the Audit tab fills with entries nobody made. */
router.post('/month-plan-vet', VET_EDIT, asyncHandler(async (req, res) => {
  const fy        = String(req.body?.fy || '').replace(/'/g, '');
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const edits     = Array.isArray(req.body?.edits) ? req.body.edits : [];
  const user      = req.user?.username || 'unknown';

  if (!fy)          return res.status(400).json({ error: 'fy required' });
  if (!sessionId)   return res.status(400).json({ error: 'session_id required' });
  if (!edits.length) return res.status(400).json({ error: 'edits array required' });
  if (edits.length > VET_EDIT_CAP) {
    return res.status(413).json({
      error: `${edits.length.toLocaleString('en-IN')} edits in one request — past the `
           + `${VET_EDIT_CAP.toLocaleString('en-IN')} this route accepts. Split the batch.`,
      rows: edits.length, cap: VET_EDIT_CAP,
    });
  }

  // Sign-off lock. NULL is NOT treated as ACCEPTED here, and the asymmetry with
  // db-scripts/335 is deliberate: for a DOWNSTREAM consumer, NULL means "behave
  // as it did before the workflow existed", so it reads as ACCEPTED. For an
  // EDITOR, NULL means "nobody has reviewed this", which is editable. Two
  // different questions; conflating them would either lock every pre-existing
  // session or let an approved plan be edited under the approver's signature.
  const log = await sf.queryOne(
    `SELECT STATUS, FY FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  if (!log) return res.status(404).json({ error: 'Saved session not found' });
  if (String(log.STATUS || '').toUpperCase() === 'ACCEPTED') {
    return res.status(409).json({
      error: 'This session is APPROVED and locked. Re-open it on the Sign-off tab before vetting.',
    });
  }

  /* One write path, batched. See THE VET WRITE PATH above: this route used to
     hold the per-edit loop, and every read in it is now one query for the whole
     batch. `dry_run` validates and writes nothing, which is what the bulk
     uploader's report is built from. */
  const dryRun = req.body?.dry_run === true || req.body?.dry_run === 'true';
  // A COMPANY target, a FLOOR target or an SSSG % becomes the STATE /
  // ST_MAJ_CAT / ST_CD vets it means first; everything else passes through
  // untouched. The expanded edits then take the one write path like any typed
  // cell.
  const x = await expandVetEdits({ fy, sessionId, edits });
  if (x.edits.length > VET_EDIT_CAP) {
    return res.status(413).json({
      error: `These edits expand to ${x.edits.length.toLocaleString('en-IN')} vets — past the `
           + `${VET_EDIT_CAP.toLocaleString('en-IN')} this route accepts. Split the batch.`,
      rows: x.edits.length, cap: VET_EDIT_CAP,
    });
  }
  const { accepted, rejected } = x.edits.length
    ? await applyVetEdits({ fy, sessionId, edits: x.edits, user, dryRun })
    : { accepted: [], rejected: [] };
  rejected.unshift(...x.rejected);
  res.json({
    ok: rejected.length === 0, accepted, rejected,
    ...(x.expanded.length ? { expanded: x.expanded } : {}),
    ...(dryRun ? { dry_run: true } : {}),
  });
}));

/**
 * COMPANY and FLOOR targets and SSSG %s, expanded into the vets they mean (F2, F2b).
 *
 *   { fy_month, vet_level: 'COMPANY', scope_key: 'ALL', vet_v | vet_pct [, pct_base] | clear }
 *       -> STATE vets: states with a planner's own vet keep it, the rest share
 *          what is left pro-rata on their algo plan. `clear` removes the state
 *          vets an earlier company target wrote and nothing else.
 *   { fy_month, vet_level: 'ST_FLR', scope_key: 'STATE|ST_CD|FLR=<floor>',
 *     vet_v | vet_pct [, pct_base] | clear }
 *       -> ST_MAJ_CAT vets over that floor's MAJ_CATs in that month (the floor
 *          map as the grid reads it): MAJ_CATs with a planner's own vet keep it,
 *          the rest share (target - kept) pro-rata on their algo, each NOTE
 *          '[FLOOR target FLR=<floor>] ...'. `clear` removes only that floor's
 *          marked vets. Vets above the floor (the store's, its state's, a SEG
 *          inside the store) re-spread their residual over what the pins leave,
 *          as they would round a pinned MAJ_CAT typed by hand; a floor edit that
 *          would leave one of them nothing to spread is refused, and one that
 *          makes one child-led carries `warnings` (see the check after the
 *          loop). A store the RxL snapshot has no floor map for that month is
 *          refused: it would read as one 'NA' floor.
 *   { fy_month, vet_level: 'COMPANY' | 'STATE' | 'ST_CD', scope_key, sssg_pct }
 *       -> ST_CD vets of LY x (1 + pct) for the comparable (STAT 'OLD') stores
 *          in the scope; other stores keep what they had.
 *
 * `expanded` says what each became: { origin, kind: 'COMPANY' | 'COMPANY_CLEAR' |
 * 'FLOOR' | 'FLOOR_CLEAR' | 'SSSG', edits, ... } with the plan's summary, and
 * on a FLOOR entry `warnings` when it makes a vet above it child-led.
 *
 * Every other edit passes through with `origin` = its index. Refusals use the
 * applyVetEdits() shape so a caller reads one list. Reads only: never writes.
 */
async function expandVetEdits({ fy, sessionId, edits }) {
  const out = [], rejected = [], expanded = [];
  const special = [];
  edits.forEach((e, i) => {
    const lvl = String(e?.vet_level || '').trim().toUpperCase();
    const hasS = e?.sssg_pct != null && String(e.sssg_pct).trim() !== '';
    if (hasS || lvl === VET_COMPANY || lvl === VET_FLOOR) special.push({ e, i, lvl, hasS });
    else out.push({ ...e, origin: i });
  });
  if (!special.length) return { edits: out, rejected, expanded };

  const refuse = (s, reason) => rejected.push({
    index: s.i, row: s.e?.row ?? null, origin: s.i,
    fy_month: s.e?.fy_month, vet_level: s.e?.vet_level, scope_key: s.e?.scope_key, reason });

  // The target a COMPANY or FLOOR edit asks for: a value, a growth % (on the
  // algo plan or on LY), or clear. One reading for both, so they refuse alike.
  const targetOf = (e, noun) => {
    const clear = e?.clear === true || e?.clear === 'true';
    const hasV = e?.vet_v != null && String(e.vet_v).trim() !== '';
    const hasP = e?.vet_pct != null && String(e.vet_pct).trim() !== '';
    if (!clear && hasV === hasP) return { error: `Give a ${noun} value or a growth %, one of the two, or CLEAR` };
    const vetV = hasV ? Number(e.vet_v) : null;
    const pct = hasP ? Number(e.vet_pct) : null;
    if (hasV && !Number.isFinite(vetV)) return { error: 'vet_v must be a number' };
    if (hasP && (!Number.isFinite(pct) || pct <= -100)) return { error: 'The growth % must be a number above -100' };
    const base = String(e?.pct_base || 'ALGO').trim().toUpperCase();
    if (hasP && base !== 'ALGO' && base !== 'LY') return { error: 'pct_base must be ALGO or LY' };
    return { clear, vetV, pct, base };
  };

  // Structural checks first, so a malformed edit costs no read.
  const ok = [];
  for (const s of special) {
    const month = parseInt(s.e?.fy_month, 10);
    if (!Number.isFinite(month) || month < 1 || month > 12) { refuse(s, 'fy_month must be a month number, 1-12'); continue; }
    const scope = String(s.e?.scope_key ?? '').trim();
    if (s.hasS) {
      const pct = Number(s.e.sssg_pct);
      if (!['COMPANY', 'STATE', 'ST_CD'].includes(s.lvl)) { refuse(s, 'SSSG applies at COMPANY, STATE or ST_CD'); continue; }
      if (s.e?.vet_v != null && String(s.e.vet_v).trim() !== '') { refuse(s, 'Give an SSSG % or a value, not both'); continue; }
      if (s.e?.vet_pct != null && String(s.e.vet_pct).trim() !== '') { refuse(s, 'Give an SSSG % or a growth %, not both'); continue; }
      if (!Number.isFinite(pct)) { refuse(s, 'The SSSG % must be a number, e.g. 8 for 8% up'); continue; }
      if (pct <= -100) { refuse(s, 'An SSSG of -100% or worse would plan nothing'); continue; }
      if (s.lvl !== VET_COMPANY && !scope) { refuse(s, 'scope_key required'); continue; }
      ok.push({ ...s, month, scope: s.lvl === VET_COMPANY ? vetLive.COMPANY_KEY : scope, pct, kind: 'SSSG' });
    } else if (s.lvl === VET_FLOOR) {
      const fk = vetLive.parseFloorKey(scope);
      if (!fk) { refuse(s, `A ${VET_FLOOR} edit's scope_key is STATE|ST_CD|${vetLive.FLOOR_TAG}<floor>`); continue; }
      if (vetFyStart(fy) == null) { refuse(s, "fy must start with its year (e.g. 2026-27) to find a floor's month"); continue; }
      const w = targetOf(s.e, 'floor');
      if (w.error) { refuse(s, w.error); continue; }
      ok.push({ ...s, month, scope, fk, ...w, kind: 'FLOOR' });
    } else {
      if (scope && scope.toUpperCase() !== vetLive.COMPANY_KEY) { refuse(s, `A COMPANY edit's scope_key is ${vetLive.COMPANY_KEY}`); continue; }
      const w = targetOf(s.e, 'company');
      if (w.error) { refuse(s, w.error); continue; }
      ok.push({ ...s, month, scope: vetLive.COMPANY_KEY, ...w, kind: 'COMPANY' });
    }
  }
  if (!ok.length) return { edits: out, rejected, expanded };

  const months = [...new Set(ok.map(s => s.month))];
  const stored = upperKeys(await sf.query(
    `SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V, NOTE FROM ${T('MONTH_PLAN_VET')}
      WHERE SESSION_ID = @sid AND FY_MONTH IN (${months.join(',')})`, { sid: sessionId }));
  const where = `r.FY = '${esc(fy, 20)}' AND r.SESSION_ID = '${esc(sessionId, 50)}' AND r.FY_MONTH IN (${months.join(',')})`;
  const stKey = vetKeyExpr('STATE');
  const stateRows = ok.some(s => s.kind === 'COMPANY') ? upperKeys(await sf.query(`
    SELECT r.FY_MONTH, ${stKey} AS SCOPE_KEY,
           SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V, SUM(COALESCE(r.LYSP_SALE_V, 0)) AS LY_V
      FROM ${MPR_FOR_VET()} r WHERE ${where} GROUP BY r.FY_MONTH, ${stKey}`)) : [];
  const storeRows = ok.some(s => s.kind === 'SSSG') ? upperKeys(await sf.query(`
    SELECT r.FY_MONTH, ${vetKeyExpr('ST_CD')} AS SCOPE_KEY, ${stKey} AS STATE,
           SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V, SUM(COALESCE(r.LYSP_SALE_V, 0)) AS LY_V,
           MIN(COALESCE(TRIM(r.STAT), '')) AS STAT_MIN, MAX(COALESCE(TRIM(r.STAT), '')) AS STAT_MAX
      FROM ${MPR_FOR_VET()} r WHERE ${where} GROUP BY r.FY_MONTH, ${vetKeyExpr('ST_CD')}, ${stKey}`)) : [];
  // Floor edits: every floor's MAJ_CAT leaves of the stores named, one read.
  const floorOk = ok.filter(s => s.kind === 'FLOOR');
  const floorRead = floorOk.length
    ? await vetFloorLeaves(fy, sessionId, [...new Set(floorOk.map(s => s.month))], [...new Set(floorOk.map(s => s.fk.stCd))])
    : { leaves: new Map(), stores: new Map() };
  const floorPlans = [];

  for (const s of ok) {
    const mine = stored.filter(v => Number(v.FY_MONTH) === s.month);
    const catAxis = mine.some(v => VET_LEVELS[String(v.VET_LEVEL).toUpperCase()]?.axis === 'cat');
    if (catAxis) {
      refuse(s, `Month ${s.month} already has category-ladder vets. A month can be vetted on the product `
        + 'ladder or the store ladder, not both — clear the existing vets for this month first.');
      continue;
    }
    const stateVets = new Map(mine.filter(v => v.VET_LEVEL === 'STATE')
      .map(v => [String(v.SCOPE_KEY), { vetV: Number(v.VET_V || 0), note: v.NOTE }]));
    const meta = { reason: s.e?.reason_code || '', note: String(s.e?.note || '').trim() };

    if (s.kind === 'COMPANY' && s.clear) {
      const mark = [...stateVets].filter(([, v]) => String(v.note || '').startsWith(vetLive.COMPANY_MARK));
      if (!mark.length) { refuse(s, `Month ${s.month} has no state vets from a company target to clear`); continue; }
      for (const [scope] of mark) out.push({ fy_month: s.month, vet_level: 'STATE', scope_key: scope, clear: true, origin: s.i });
      expanded.push({ origin: s.i, kind: 'COMPANY_CLEAR', fy_month: s.month, edits: mark.length });
      continue;
    }
    if (s.kind === 'COMPANY') {
      const states = stateRows.filter(r => Number(r.FY_MONTH) === s.month)
        .map(r => ({ scope: String(r.SCOPE_KEY), algoV: Number(r.ALGO_V || 0), lyV: Number(r.LY_V || 0) }));
      if (!states.length) { refuse(s, `No plan rows in month ${s.month} — nothing to vet.`); continue; }
      const p = vetLive.planCompanyEdits({ month: s.month, want: { vetV: s.vetV, pct: s.pct, base: s.base },
        states, stateVets, meta });
      if (p.error) { refuse(s, p.error); continue; }
      for (const e of p.edits) out.push({ ...e, origin: s.i });
      expanded.push({ origin: s.i, kind: 'COMPANY', edits: p.edits.length, ...p.summary });
      continue;
    }
    if (s.kind === 'FLOOR') {
      // A store the snapshot has no floor map for this month reads as one 'NA'
      // floor; a target on it would be a target on the whole store under a
      // floor's name, so it is refused.
      if (floorRead.stores.get(`${s.month}||${s.fk.storeKey}`) === false) {
        refuse(s, `The RxL snapshot has no floor map for ${vetMonthLabel(s.month, fy)} at ${s.fk.stCd}: `
          + 'refresh the RxL summary first.');
        continue;
      }
      const leaves = floorRead.leaves.get(`${s.month}||${s.fk.storeKey}||${s.fk.flr}`) || [];
      if (!leaves.length) {
        refuse(s, `No plan rows for ${s.scope} in month ${s.month} — nothing to vet. `
          + `Check the floor against the grid's ${VET_FLOOR} rows for this store.`);
        continue;
      }
      const leafVets = new Map(mine.filter(v => v.VET_LEVEL === 'ST_MAJ_CAT')
        .map(v => [String(v.SCOPE_KEY), { vetV: Number(v.VET_V || 0), note: v.NOTE }]));
      const p = vetLive.planFloorEdits({ month: s.month, scope: s.scope,
        want: { vetV: s.vetV, pct: s.pct, base: s.base, clear: s.clear }, leaves, leafVets, meta });
      if (p.error) { refuse(s, p.error); continue; }
      // Written after the loop, once checked against the vets above the floor.
      floorPlans.push({ s, p, leaves });
      continue;
    }
    // SSSG
    const stores = storeRows.filter(r => Number(r.FY_MONTH) === s.month && vetLive.covers(s.scope, String(r.SCOPE_KEY)))
      .map(r => ({ scope: String(r.SCOPE_KEY), state: String(r.STATE),
        // A store is comparable only when every row of it says OLD.
        stat: r.STAT_MIN === r.STAT_MAX ? r.STAT_MAX : 'MIXED',
        algoV: Number(r.ALGO_V || 0), lyV: Number(r.LY_V || 0) }));
    if (!stores.length) { refuse(s, `No plan rows for ${s.scope} in month ${s.month} — nothing to vet.`); continue; }
    const p = vetLive.planSssgEdits({ month: s.month, pct: s.pct, stores, vettedStates: new Set(stateVets.keys()), meta });
    for (const e of p.edits) out.push({ ...e, origin: s.i });
    for (const r of p.refused) {
      rejected.push({ index: s.i, row: s.e?.row ?? null, origin: s.i,
        fy_month: r.fy_month, vet_level: r.vet_level, scope_key: r.scope_key, reason: r.reason });
    }
    expanded.push({ origin: s.i, kind: 'SSSG', scope_key: s.scope, pct: s.pct, ...p.summary });
  }

  /* A floor's pins against the stored vets above them. A floor target that pins
     every category with a plan under a store, SEG, DIV or SUB_DIV vet leaves
     that vet's remainder nothing to spread across (resolveVets() NO_BASE), and
     accept would then refuse the session although this POST said ok. So each
     (month, state)'s floor edits are resolved without and with their pins, by
     resolveVets() itself (the one implementation accept and publish use): an
     edit that would break a vet is refused, naming it; one that only makes a vet
     child-led (its pins above its target, which forecasthub allows) goes through
     with `warnings` on its expanded entry. The state's floor edits are tried
     together, and one at a time in the order sent only when that breaks
     something. Only floor edits are simulated, not the rest of the request.
     Nothing is read when no stored vet sits above the floors. */
  const accept = (f, warnings) => {
    for (const e of f.p.edits) out.push({ ...e, origin: f.s.i });
    expanded.push(f.s.clear
      ? { origin: f.s.i, kind: 'FLOOR_CLEAR', fy_month: f.s.month, scope_key: f.s.scope, edits: f.p.edits.length,
          categories: f.p.summary.categories }
      : { origin: f.s.i, kind: 'FLOOR', scope_key: f.s.scope, edits: f.p.edits.length, ...f.p.summary,
          ...(warnings.length ? { warnings } : {}) });
  };
  const groups = new Map();
  for (const f of floorPlans) {
    const k = `${f.s.month}||${f.s.fk.state}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  for (const group of groups.values()) {
    const { month, fk } = group[0].s;
    const base = stored.filter(v => Number(v.FY_MONTH) === month && VET_LEVELS[v.VET_LEVEL]?.axis === 'store'
      && vetLive.covers(fk.state, String(v.SCOPE_KEY)));
    const above = f => !f.s.clear && base.some(v => v.VET_LEVEL !== 'ST_MAJ_CAT'
      && f.leaves.some(l => vetLive.covers(String(v.SCOPE_KEY), l.scope)));
    if (!group.some(above)) { group.forEach(f => accept(f, [])); continue; }

    const resolve = async list => (list.length ? (await resolveVets(fy, sessionId, list, [month])).perVet : []);
    const apply = (list, f) => vetLive.applyFloorPins(list, f.p.edits, f.leaves, month);
    const effects = (before, after, f) => (f.s.clear ? { error: null, warnings: [] }
      : vetLive.floorPinEffects({ before, after, pins: f.p.edits.map(e => e.scope_key) }));
    const before = await resolve(base);
    let after = await resolve(group.reduce(apply, base));
    let kept = group;
    if (group.some(f => effects(before, after, f).error)) {
      kept = [];
      let cur = base, curRes = before;
      for (const f of group) {
        const next = apply(cur, f);
        const nextRes = await resolve(next);
        const x = effects(curRes, nextRes, f);
        if (x.error) { refuse(f.s, x.error); continue; }
        cur = next; curRes = nextRes; kept.push(f);
      }
      after = curRes;
    }
    for (const f of kept) accept(f, effects(before, after, f).warnings);
  }
  // Floor edits were written after the loop; the answer still reads in the order sent.
  expanded.sort((a, b) => a.origin - b.origin);
  return { edits: out, rejected, expanded };
}

/**
 * resolved=1 on GET /month-plan-vet-grid: each row's value under the STORED vets.
 *
 *   FINAL_V      what the row resolves to (resolveVets() entries, read by
 *                vetLive.liveValue: the same precedence publish applies)
 *   GOV_LEVEL / GOV_SCOPE   the vet spreading into the row from above, if any
 *   CHILD_VETS   vets inside the row
 *   VS_LY        FINAL_V / LY_V - 1
 *   store ladder only: OLD_FINAL_V, OLD_LY_V, OLD_STORES, NEW_FINAL_V, SSSG,
 *                from the comparable (STAT 'OLD') stores inside the row
 *
 * ST_FLR rows (F2b): FINAL_V is the sum of the floor's MAJ_CAT leaves under the
 * store-ladder vets (vetLive.floorLiveValue), GOV_* the deepest vet covering the
 * store, CHILD_VETS the vets on the floor's MAJ_CATs, and the OLD / NEW split is
 * the store's, as on an ST_CD row, over the floor's own values.
 *
 * A month vetted on the OTHER ladder cannot be resolved per row on this one
 * (a MENS vet cuts across every store), so FINAL_V is null there with the reason
 * in RESOLVE_NOTE, except at COMPANY, which contains every vet.
 * Returns, per month, the ladder in force and its vet and error counts.
 */
async function attachVetResolved({ fy, sessionId, level, axis, rows }) {
  const monthArr = [...new Set(rows.map(r => Number(r.FY_MONTH)))].filter(Number.isFinite).sort((a, b) => a - b);
  if (!monthArr.length) return [];
  const vets = upperKeys(await sf.query(`
    SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V, REASON_CODE, NOTE
      FROM ${T('MONTH_PLAN_VET')}
     WHERE SESSION_ID = @sid AND FY_MONTH IN (${monthArr.join(',')})`, { sid: sessionId }));
  const res = vets.length ? await resolveVets(fy, sessionId, vets, monthArr) : { perVet: [], errors: [] };
  const byMonth = new Map();
  for (const m of monthArr) {
    const e = res.perVet.filter(v => Number(v.FY_MONTH) === m);
    byMonth.set(m, {
      axis: e.length ? VET_LEVELS[e[0].VET_LEVEL]?.axis || null : null,
      index: vetLive.liveIndex(e), vets: e.length,
      errors: res.errors.filter(v => Number(v.FY_MONTH) === m).length,
    });
  }

  // The stores, for the comparable-store split. One grouped read per call:
  // at most 666 stores x the months on screen.
  let stores = null;
  if (axis === 'store') {
    const KEY = vetKeyExpr('ST_CD');
    const srows = upperKeys(await sf.query(`
      SELECT r.FY_MONTH, ${KEY} AS SCOPE_KEY,
             SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V,
             SUM(COALESCE(r.LYSP_SALE_V, 0))      AS LY_V,
             MIN(COALESCE(TRIM(r.STAT), ''))      AS STAT_MIN,
             MAX(COALESCE(TRIM(r.STAT), ''))      AS STAT_MAX
        FROM ${MPR_FOR_VET()} r
       WHERE r.FY = '${esc(fy, 20)}' AND r.SESSION_ID = '${esc(sessionId, 50)}'
         AND r.FY_MONTH IN (${monthArr.join(',')})
       GROUP BY r.FY_MONTH, ${KEY}`));
    stores = new Map();
    for (const s of srows) {
      const m = Number(s.FY_MONTH);
      const mm = byMonth.get(m);
      const live = !mm.vets ? Number(s.ALGO_V || 0)
        : (mm.axis === 'store' ? vetLive.liveValue(mm.index, s.SCOPE_KEY, s.ALGO_V).live : null);
      if (!stores.has(m)) stores.set(m, new Map());
      stores.get(m).set(String(s.SCOPE_KEY), {
        ly: Number(s.LY_V || 0), live,
        old: s.STAT_MIN === 'OLD' && s.STAT_MAX === 'OLD',
      });
    }
  }

  // ST_FLR rows: a floor is summed from its MAJ_CAT leaves (vetLive.floorLiveValue).
  // The leaves are read only for the stores a vet sits INSIDE in that month — in
  // the rest every leaf shares the store's governor and the floor's own algo is
  // enough — so this is bounded by the hand-typed vets, not by the plan's grain.
  let floorLeaves = new Map();
  if (level === VET_FLOOR) {
    const need = new Set(), needMonths = new Set();
    for (const r of rows) {
      const m = Number(r.FY_MONTH);
      const mm = byMonth.get(m);
      const fk = vetLive.parseFloorKey(r.SCOPE_KEY);
      if (!fk || mm.axis !== 'store' || !vetLive.hasVetInside(mm.index, fk.storeKey)) continue;
      need.add(fk.stCd); needMonths.add(m);
    }
    if (need.size) floorLeaves = (await vetFloorLeaves(fy, sessionId, [...needMonths], [...need])).leaves;

  }

  const ratio = (a, b) => (a != null && b > 0 ? a / b - 1 : null);
  const depth = level === VET_COMPANY ? 0 : level === VET_FLOOR ? 3 : VET_LEVELS[level].path.length;
  for (const r of rows) {
    const m = Number(r.FY_MONTH);
    const mm = byMonth.get(m);
    const key = String(r.SCOPE_KEY);
    let final = Number(r.ALGO_V || 0), gov = null, childVets = 0, note = null;
    if (mm.vets) {
      if (level === VET_FLOOR && mm.axis === axis) {
        const fk = vetLive.parseFloorKey(key);
        const fv = vetLive.floorLiveValue(mm.index, fk.storeKey, r.ALGO_V,
          floorLeaves.get(`${m}||${fk.storeKey}||${fk.flr}`) || []);
        final = fv.live; gov = fv.governor; childVets = fv.childVets;
      } else if (level === VET_COMPANY || mm.axis === axis) {
        const lv = vetLive.liveValue(mm.index, key, r.ALGO_V);
        final = lv.live; gov = lv.governor; childVets = lv.childVets;
      } else {
        final = null;
        note = `Month ${m} is vetted on the ${mm.axis === 'cat' ? 'category' : 'store'} ladder, so this row's `
          + 'value is known only after publish.';
      }
    }
    Object.assign(r, {
      FINAL_V: final, GOV_LEVEL: gov?.level ?? null, GOV_SCOPE: gov?.scope ?? null,
      CHILD_VETS: childVets, RESOLVE_NOTE: note, VS_LY: ratio(final, Number(r.LY_V || 0)),
    });
    if (!stores) continue;
    const sm = stores.get(m) || new Map();
    let inRow;
    if (depth <= 2) {
      inRow = [...sm].filter(([k]) => vetLive.covers(key, k)).map(([, v]) => v);
    } else {
      // A row inside one store: that store's status decides the whole row.
      // A floor is such a row too.
      const st = sm.get(key.split('|').slice(0, 2).join('|'));
      inRow = st ? [{ ly: Number(r.LY_V || 0), live: final, old: st.old }] : [];
    }
    const old = inRow.filter(s => s.old);
    const oldFinal = old.some(s => s.live == null) ? null : old.reduce((a, s) => a + s.live, 0);
    const oldLy = old.reduce((a, s) => a + s.ly, 0);
    Object.assign(r, {
      // A floor counts its store, as the ST_CD row does, so its split reads the
      // same way; the deeper category rows leave the count to their store.
      OLD_STORES: depth <= 2 || level === VET_FLOOR ? old.length : null,
      OLD_LY_V: oldLy, OLD_FINAL_V: oldFinal,
      NEW_FINAL_V: final == null || oldFinal == null ? null : final - oldFinal,
      SSSG: ratio(oldFinal, oldLy),
    });
  }
  return monthArr.map(m => ({ fy_month: m, axis: byMonth.get(m).axis, vets: byMonth.get(m).vets,
    errors: byMonth.get(m).errors }));
}

/* ============================================================================
   THE BULK VETTING TEMPLATE AND UPLOADER                           (ADDITIVE)
   ============================================================================
   -- THE ROUND TRIP -----------------------------------------------------------
   ----------------------------------------------------------------------------
       GET  /month-plan-vet-template   download the scopes, pre-filled, as .xlsx
       POST /month-plan-vet-upload     parse + validate, WRITE NOTHING
       POST /month-plan-vet            apply the edits the report says are valid

   The uploader deliberately does not write. It parses the sheet, resolves each
   row to the same { fy_month, vet_level, scope_key, vet_v } shape the grid's
   Save posts, runs `applyVetEdits` in DRY RUN, and hands back the report plus
   those resolved edits. Apply then posts them to the normal write route. So
   there is one write path, one set of guards, one audit trail, and the report is
   the write path stopped one step short rather than a looser second opinion.

   -- WHY THE LEVEL IS DERIVED, NOT DECLARED -----------------------------------
   ----------------------------------------------------------------------------
   A row's level is read from WHICH PATH COLUMNS IT FILLED. Fill SEG only and it
   is a SEG vet; fill SEG + DIV_CAT + SUB_DIV and it is a SUB_DIV vet. This is
   not cleverness for its own sake — it is what lets ONE file carry a segment
   target, a handful of division corrections and three category pins, which is
   how a planner actually reviews. A declared level would force one file per
   level and would let the declaration disagree with the data.

   The prefix must be CONTIGUOUS. SEG + SUB_DIV with DIV_CAT blank is refused by
   name, because there is no such scope: SCOPE_KEY is the path pipe-joined, so a
   hole in the middle would silently key against something else. Likewise ST_CD
   without STATE — a store's key STARTS with its state.

   -- THE UNIT TRAP ------------------------------------------------------------
   ----------------------------------------------------------------------------
   The grid works in lakhs when K/L is on, so the template exports in lakhs and
   SAYS SO IN THE HEADER — `VETT (L)`. The parser reads the unit back off that
   header rather than assuming, because the one thing worse than refusing an
   upload is accepting one that is out by a factor of 100,000. A header with no
   unit falls back to the unit the client declares it was working in, and if
   neither is present the file is refused rather than guessed at.

   -- GROWTH, BECAUSE EXCEL EATS PERCENTAGES -----------------------------------
   ----------------------------------------------------------------------------
   The grid accepts `-8%` typed into the cell. A spreadsheet cannot: type -8% in
   Excel and you get a percent-formatted 0.08, and there is no way to tell that
   apart from someone planning eight paise. So the template has a separate
   `VETT %` column holding a plain number (-8 meaning 8% down), resolved against
   the algo total SERVER-SIDE where the real figure lives. In the wide shape it
   is one column applying to every month on the row, which is the whole point:
   "MENS down 8% all year" is one cell.
   ------------------------------------------------------------------------- */

/* The sheet parsing itself lives in utils/vetSheetParser.js — pure, no DB, no
   Express, and unit-tested there. This module keeps what only it can own: the
   file read, VET_LEVELS, the database, and the write. `vetLevelAtDepth` is the
   one thing the parser needs from here and cannot know, so it is INJECTED
   rather than restated: a level added to VET_LEVELS becomes reachable from a
   template with no second edit. */
const vetSheet = require('../../utils/vetSheetParser');
const { UNITS: VET_UNITS, unitOf: vetUnitOf, monthLabel: vetMonthLabel,
        LADDER_PATHS: VET_LADDER_PATHS } = vetSheet;

const vetLevelAtDepth = (axis, depth) => {
  const id = Object.keys(VET_LEVELS).find(k =>
    VET_LEVELS[k].axis === axis && VET_LEVELS[k].path.length === depth);
  return id ? { id, path: VET_LEVELS[id].path } : null;
};

/**
 * The scopes a template covers: one row per (scope, month) at one level.
 *
 * A focused SELECT rather than a call into /month-plan-vet-grid, because the
 * template needs the path columns, three reference figures and the vet already
 * in force — not the seventeen-column plan block, and not the display-budget
 * join that block pays for.
 */
async function vetTemplateRows({ fy, sessionId, where, level, drill }) {
  const cfg  = VET_LEVELS[level];
  const KEY  = vetKeyExpr(level);
  const cols = cfg.path.map(c => `COALESCE(TRIM(r.${c}), '') AS ${c}`).join(', ');
  const storeNm = cfg.path.includes('ST_CD') ? ', MAX(r.ST_NM) AS ST_NM' : '';

  return upperKeys(await sf.query(`
    WITH g AS (
      SELECT ${KEY} AS SCOPE_KEY, ${cols}, r.FY_MONTH,
             ${FY_MONTH_RANK}                      AS FY_RANK,
             SUM(COALESCE(r.LYSP_SALE_V, 0))       AS LY_V,
             SUM(COALESCE(r.BGT_SALE_AVG_VAL, 0))  AS BGT_V,
             SUM(COALESCE(r.WITH_STR_FINAL_V, 0))  AS ALGO_V${storeNm}
        FROM ${MPR_FOR_VET()} r
       WHERE ${where} ${drill}
       GROUP BY ${KEY}, ${cfg.path.map(c => `COALESCE(TRIM(r.${c}), '')`).join(', ')}, r.FY_MONTH
    )
    SELECT g.*, v.VET_V, v.REASON_CODE, v.NOTE
      FROM g
      LEFT JOIN ${T('MONTH_PLAN_VET')} v
             ON v.SESSION_ID = '${esc(sessionId, 50)}'
            AND v.FY_MONTH   = g.FY_MONTH
            AND v.VET_LEVEL  = '${esc(level, 20)}'
            AND v.SCOPE_KEY  = g.SCOPE_KEY
     ORDER BY g.SCOPE_KEY, g.FY_RANK`));
}

// A template big enough to be unusable is a template nobody fills. The deep
// store levels un-narrowed are 38,628 and 328,338 scopes in ONE month; refuse
// with the count and the way out, exactly as the grid route does.
const VET_TEMPLATE_ROW_CAP = 50000;

/* GET /month-plan-vet-template — the .xlsx a planner fills in.
   query = { fy, session_id, months, level, shape=long|wide, unit=L|RS, + drill }

   Two sheets. The first is the data. The second is how to fill it, because a
   template whose rules live in a chat message is a template that comes back
   wrong — it lists the recognised columns, the valid reason codes, the unit, and
   the three ways a row can be a no-op. */
router.get('/month-plan-vet-template', VET_PERM, asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const { fy, sessionId, monthArr, where } = vetScope(req.query);
  if (!fy)        return res.status(400).json({ error: 'fy required' });
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const level = vetLevelOf(req.query.level || 'MAJ_CAT');
  if (!level) return res.status(400).json({ error: `level must be one of ${Object.keys(VET_LEVELS).join(', ')}` });
  const shape = String(req.query.shape || 'long').toLowerCase() === 'wide' ? 'wide' : 'long';
  // Same unit table the parser reads back, so a template always round-trips.
  const unit  = vetUnitOf(req.query.unit) || VET_UNITS.L;
  const cfg   = VET_LEVELS[level];

  const f = k => (req.query[k]
    ? `AND COALESCE(TRIM(r.${k.toUpperCase()}), '') = '${esc(String(req.query[k]).trim())}'` : '');
  const drill = ['seg', 'div_cat', 'sub_div', 'maj_cat', 'state', 'st_cd'].map(f).join(' ');

  const rows = await vetTemplateRows({ fy, sessionId, where, level, drill });
  if (!rows.length) {
    return res.status(404).json({
      error: `No plan rows at ${level} for the months selected — nothing to build a template from.`,
    });
  }

  const months = [...new Set(rows.map(r => Number(r.FY_MONTH)))];
  const outRows = shape === 'wide'
    ? [...new Map(rows.map(r => [String(r.SCOPE_KEY), r])).keys()].length
    : rows.length;
  if (outRows > VET_TEMPLATE_ROW_CAP) {
    return res.status(413).json({
      error: `${outRows.toLocaleString('en-IN')} rows at ${level} — past the `
           + `${VET_TEMPLATE_ROW_CAP.toLocaleString('en-IN')} a fillable template should hold. `
           + 'Narrow it with a store, or take a shallower level.',
      rows: outRows, cap: VET_TEMPLATE_ROW_CAP, level,
    });
  }

  const U = `(${unit.label})`;
  const div = v => (v == null ? null : Number((Number(v) / unit.mult).toFixed(2)));
  const nm  = cfg.path.includes('ST_CD');
  const header = [];
  const aoa    = [];

  if (shape === 'long') {
    header.push('FY_MONTH', 'MONTH', ...cfg.path, ...(nm ? ['ST_NM'] : []),
      `LY ${U}`, `BUDGET ${U}`, `ALGO ${U}`, `VETT ${U}`, 'VETT %', 'REASON', 'NOTE');
    for (const r of rows) {
      aoa.push([
        Number(r.FY_MONTH), vetMonthLabel(r.FY_MONTH, fy),
        ...cfg.path.map(c => r[c] ?? ''), ...(nm ? [r.ST_NM ?? ''] : []),
        div(r.LY_V), div(r.BGT_V), div(r.ALGO_V),
        // Pre-filled with the vet already in force, blank where there is none.
        // Blank means "no vet", so a downloaded template that is uploaded back
        // untouched changes nothing — which is the only safe default.
        r.VET_V == null ? null : div(r.VET_V),
        null,
        r.REASON_CODE && r.REASON_CODE !== VET_REASON_NONE ? r.REASON_CODE : '',
        r.NOTE ?? '',
      ]);
    }
  } else {
    // WIDE. One row per scope, a pair of columns per month. Reason and note are
    // per ROW and apply to every month filled on it — stated on the notes sheet,
    // because that is the one place the two shapes genuinely differ.
    header.push(...cfg.path, ...(nm ? ['ST_NM'] : []));
    for (const m of months) {
      header.push(`${vetMonthLabel(m, fy)} ALGO ${U}`, `${vetMonthLabel(m, fy)} VETT ${U}`);
    }
    header.push('VETT %', 'REASON', 'NOTE');

    const byScope = new Map();
    for (const r of rows) {
      const k = String(r.SCOPE_KEY);
      if (!byScope.has(k)) byScope.set(k, { path: r, months: new Map() });
      byScope.get(k).months.set(Number(r.FY_MONTH), r);
    }
    for (const { path: p, months: mm } of byScope.values()) {
      const line = [...cfg.path.map(c => p[c] ?? ''), ...(nm ? [p.ST_NM ?? ''] : [])];
      let reason = '', note = '';
      for (const m of months) {
        const r = mm.get(m);
        line.push(r ? div(r.ALGO_V) : null,
                  r && r.VET_V != null ? div(r.VET_V) : null);
        if (r?.REASON_CODE && r.REASON_CODE !== VET_REASON_NONE) reason = r.REASON_CODE;
        if (r?.NOTE) note = r.NOTE;
      }
      line.push(null, reason, note);
      aoa.push(line);
    }
  }

  const ws = XLSX.utils.aoa_to_sheet([header, ...aoa]);
  ws['!cols'] = header.map(h => ({ wch: Math.max(10, Math.min(28, String(h).length + 3)) }));
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  const notes = [
    ['HOW TO FILL THIS'],
    [],
    ['Session', sessionId],
    ['FY', fy],
    ['Level', level],
    ['Shape', shape === 'wide' ? 'WIDE — one row per scope, a VETT column per month'
                               : 'LONG — one row per scope and month'],
    ['Unit', unit.label === 'L' ? 'LAKHS. Every value column is in lakhs, as the (L) in its header says.'
                                : 'RUPEES. Every value column is in rupees, as the (RS) in its header says.'],
    ['Months', months.map(m => vetMonthLabel(m, fy)).join(', ')],
    [],
    ['WHAT TO CHANGE'],
    [`Type your target into the VETT ${U} column. Leave it BLANK to leave that scope alone.`],
    ['A value equal to ALGO clears the vet instead of storing a no-change row.'],
    ['Type CLEAR in the VETT column to remove a vet that is already in force.'],
    ['Or use VETT % for a growth off ALGO: -8 means 8% down, 12 means 12% up.'],
    ['Fill VETT or VETT %, never both on the same scope and month — they resolve to'],
    ['different numbers and neither can be preferred for you.'],
    shape === 'wide'
      ? ['In the WIDE shape, VETT % applies to EVERY month on the row, and an explicit'
        + ' month VETT column overrides it for that month.']
      : ['In the LONG shape, each row has its own REASON and NOTE.'],
    [],
    ['WHAT IS IGNORED'],
    ['MONTH, ST_NM, LY, BUDGET and ALGO are for reference only and are not read back.'],
    ['Extra columns are ignored. Extra ROWS are read, so you may add scopes that are'],
    ['not listed — they are validated against the plan like any other.'],
    [],
    ['THE PATH COLUMNS DECIDE THE LEVEL'],
    ['Fill only SEG and the row is a segment vet; fill SEG + DIV_CAT and it is a division'],
    ['vet, and so on. The filled columns must be a contiguous run from the left — a gap'],
    ['in the middle is refused, because no such scope exists.'],
    ['Product ladder:', VET_LADDER_PATHS.cat.join(' -> ')],
    ['Store ladder:', VET_LADDER_PATHS.store.join(' -> ')],
    ['A month may be vetted on ONE ladder, never both.'],
    [],
    ['REASON CODES (optional; blank is stored as UNSPECIFIED)'],
    ...[...VET_REASONS].filter(r => r !== VET_REASON_NONE).map(r => [r]),
  ];
  const wsN = XLSX.utils.aoa_to_sheet(notes);
  wsN['!cols'] = [{ wch: 22 }, { wch: 96 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws,  'Vet');
  XLSX.utils.book_append_sheet(wb, wsN, 'How to fill');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',
    `attachment; filename="VetTemplate_${level}_${shape}_${fy.replace('-', '')}.xlsx"`);
  res.send(buf);
}));

/** Read the first sheet of an .xlsx/.xlsb/.csv buffer as an array of arrays. */
function vetParseSheet(buf, fileName) {
  const XLSX = require('xlsx');
  if (/\.csv$/i.test(fileName || '')) {
    // Normalise CR-only and CRLF to LF FIRST. A CR-only file has no LF at all,
    // so a naive split yields one row of a million fields — that exact input
    // took planning-service down once (ref_gandola_upload_cr_crash).
    const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n').filter(l => l.trim() !== '');
    const split = line => {
      const out = []; let cur = ''; let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cur += ch;
        } else if (ch === '"') inQ = true;
        else if (ch === ',') { out.push(cur); cur = ''; }
        else cur += ch;
      }
      out.push(cur);
      return out;
    };
    return { aoa: lines.map(split), sheet: 'csv' };
  }
  /* Lean read, same rows. Only the two sheets the pick below can land on are
     parsed ('Vet', and sheet one); dense and cellHTML:false change how cells are
     stored, not their values (blankrows:false below, so dense is exact here).
     cellText stays on: with cellDates:true, SheetJS 0.18.5 silently drops the
     whole sheet when cellText is off and a cell uses a built-in number format
     the file does not define (e.g. 43, as POI / openpyxl write it). */
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellHTML: false, dense: true, sheets: ['Vet', 0] });
  // The template's own first sheet is 'Vet'; anything else, take sheet one. The
  // 'How to fill' sheet is never the first, so a round-tripped template lands on
  // the data even if the planner left both sheets in place.
  const name = wb.SheetNames.includes('Vet') ? 'Vet' : wb.SheetNames[0];
  const ws = wb.Sheets[name];
  if (!ws) return { aoa: [], sheet: name };
  return { aoa: XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, blankrows: false }), sheet: name };
}

/* POST /month-plan-vet-upload — parse and validate a filled template.
   multipart: file + { fy, session_id, unit? }

   WRITES NOTHING, ever. It returns the report and the resolved edits; Apply
   posts those to POST /month-plan-vet. See the section header. */
router.post('/month-plan-vet-upload', VET_EDIT, vetUpload.single('file'),
  asyncHandler(async (req, res) => {
    const fy        = String(req.body?.fy || '').replace(/'/g, '');
    const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
    if (!req.file)  return res.status(400).json({ error: 'file required' });
    if (!fy)        return res.status(400).json({ error: 'fy required' });
    if (!sessionId) return res.status(400).json({ error: 'session_id required' });

    const log = await sf.queryOne(
      `SELECT STATUS FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE SESSION_ID = @sid`, { sid: sessionId });
    if (!log) return res.status(404).json({ error: 'Saved session not found' });
    if (String(log.STATUS || '').toUpperCase() === 'ACCEPTED') {
      return res.status(409).json({
        error: 'This session is APPROVED and locked. Re-open it on the Sign-off tab before vetting.',
      });
    }

    const fileName = req.file.originalname || 'upload';
    const { aoa, sheet } = vetParseSheet(req.file.buffer, fileName);
    if (aoa.length < 2) {
      return res.status(400).json({ error: 'That sheet has a header and no data rows.' });
    }

    const parsed = vetSheet.parseVetSheet({
      aoa, fy, clientUnit: req.body?.unit, levelAt: vetLevelAtDepth,
    });
    if (parsed.fatal) {
      return res.status(400).json({ error: parsed.fatal, header_seen: parsed.header_seen });
    }
    const { shape, unit, header, edits, invalid, counts } = parsed;

    if (edits.length > VET_EDIT_CAP) {
      return res.status(413).json({
        error: `${edits.length.toLocaleString('en-IN')} filled cells — past the `
             + `${VET_EDIT_CAP.toLocaleString('en-IN')} this uploader accepts in one go. `
             + 'Split the file, or check you did not upload a plan dump by mistake.',
        rows: edits.length, cap: VET_EDIT_CAP,
      });
    }

    // ── the write path, stopped one step short ──────────────────────────────
    const dry = edits.length
      ? await applyVetEdits({ fy, sessionId, edits, user: req.user?.username || 'unknown', dryRun: true })
      : { accepted: [], rejected: [] };

    const okIdx = new Set(dry.accepted.map(a => a.index));
    const valid = edits.filter((_, i) => okIdx.has(i));

    // What the session becomes if this is applied — resolved by resolveVets, the
    // same function the publish gate uses, over the stored vets with this upload
    // overlaid. A count of valid rows says nothing about whether the plan moved
    // by four lakh or four hundred crore.
    let preview = null;
    try {
      const stored = upperKeys(await sf.query(
        `SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V, REASON_CODE, NOTE
           FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`, { sid: sessionId }));
      const merged = new Map(stored.map(v => [`${Number(v.FY_MONTH)}||${v.VET_LEVEL}||${v.SCOPE_KEY}`, v]));
      for (const a of dry.accepted) {
        const k = `${Number(a.fy_month)}||${a.vet_level}||${a.scope_key}`;
        if (a.action === 'would_clear') merged.delete(k);
        else merged.set(k, { FY_MONTH: a.fy_month, VET_LEVEL: a.vet_level,
                             SCOPE_KEY: a.scope_key, VET_V: a.vet_v, REASON_CODE: null, NOTE: null });
      }
      const before = stored.length ? await resolveVets(fy, sessionId, stored) : null;
      const after  = merged.size   ? await resolveVets(fy, sessionId, [...merged.values()]) : null;
      preview = {
        before: before?.totals || null,
        after:  after?.totals  || null,
        errors: after?.errors?.map(e => ({
          fy_month: e.FY_MONTH, scope_key: e.SCOPE_KEY, status: e.STATUS, message: e.MESSAGE })) || [],
      };
    } catch (e) {
      // Advisory. A failed preview must not stop a valid upload from being
      // applied — the per-row report is the part that has to be right.
      console.error('[aks vet-upload] preview failed:', e?.message || e);
    }

    const levels = {};
    for (const v of valid) levels[v.vet_level] = (levels[v.vet_level] || 0) + 1;

    res.json({
      ok: invalid.length === 0 && dry.rejected.length === 0,
      file: { name: fileName, bytes: req.file.size, sheet },
      shape, unit,
      header,
      counts: {
        ...counts,
        valid: valid.length,
        invalid: invalid.length + dry.rejected.length,
        clears: dry.accepted.filter(a => a.action === 'would_clear').length,
      },
      levels,
      months: [...new Set(valid.map(v => v.fy_month))].sort((a, b) => a - b),
      // Ready to POST to /month-plan-vet. Sent back rather than held server-side
      // so Apply needs no session state and no second parse of the file.
      edits: valid,
      // Structural failures first: they are the ones a planner fixes in the
      // sheet, and they are ordered by row so the list reads like the file.
      invalid: [
        ...invalid,
        ...dry.rejected.map(r => ({ row: r.row, reason: r.reason,
                                    scope_key: r.scope_key, fy_month: r.fy_month })),
      ].sort((a, b) => (a.row || 0) - (b.row || 0)).slice(0, 2000),
      invalid_truncated: (invalid.length + dry.rejected.length) > 2000,
      preview,
    });
  }));

/* DELETE /month-plan-vet — clear one cell, or every vet on a session.
   body = { session_id, fy_month?, vet_level?, scope_key? }
   Omitting the cell clears the whole session, which is the "start the review
   again" button and is why it is a separate, explicit shape rather than a
   missing filter falling through to the same statement. */
router.delete('/month-plan-vet', VET_EDIT, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const sessionId = String(b.session_id || '').replace(/'/g, '');
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const whole = b.fy_month === undefined && !b.vet_level && !b.scope_key;
  if (!whole) {
    const level = vetLevelOf(b.vet_level);
    const month = parseInt(b.fy_month, 10);
    if (!level || !Number.isFinite(month) || !b.scope_key) {
      return res.status(400).json({
        error: 'To clear one cell send fy_month + vet_level + scope_key; '
             + 'to clear the whole session send session_id alone.',
      });
    }
    const prior = await sf.queryOne(
      `SELECT FY, ALGO_V, VET_V FROM ${T('MONTH_PLAN_VET')}
        WHERE SESSION_ID = @sid AND FY_MONTH = @m AND VET_LEVEL = @lvl AND SCOPE_KEY = @scope`,
      { sid: sessionId, m: month, lvl: level, scope: String(b.scope_key) });
    const r = await sf.query(
      `DELETE FROM ${T('MONTH_PLAN_VET')}
        WHERE SESSION_ID = @sid AND FY_MONTH = @m AND VET_LEVEL = @lvl AND SCOPE_KEY = @scope`,
      { sid: sessionId, m: month, lvl: level, scope: String(b.scope_key) });
    if (prior) {
      await vetLog({ sessionId, fy: prior.FY, action: 'CLEAR', month, level,
                     scope: String(b.scope_key), algoV: prior.ALGO_V,
                     prevV: prior.VET_V, by: req.user?.username || 'unknown' });
    }
    return res.json({ deleted: nRows(r) });
  }

  const r = await sf.query(`DELETE FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  const n = nRows(r);
  // One journal row for a whole-session clear, not one per cell. The action was
  // one click, and a log that says otherwise misrepresents what happened.
  if (n) {
    await vetLog({ sessionId, action: 'CLEAR', rowsAffected: n,
                   note: 'all overrides cleared for the session',
                   by: req.user?.username || 'unknown' });
  }
  res.json({ deleted: n, cleared_session: true });
}));

/* GET /month-plan-vet-preview — resolve every stored vet down to plan grain and
   say whether it can actually be met.

   This is the step that has to exist BEFORE publish, not after. A vet is a
   target; whether the plan can carry it is a separate question, and there is one
   way it cannot: the rows the vet must spread across carry no algo plan, so the
   denominator is 0 and there is no pro-rata share to compute. That is REPORTED
   rather than clamped, and it blocks publish.

   -- A PARENT'S TARGET IS A FLOOR, NOT A CEILING -------------------------------
   ----------------------------------------------------------------------------
   Vetting the children of a scope PAST that scope's own target used to be the
   second failure ('OVER_ALLOCATED'), on the reasoning that a negative residual
   cannot be spread and clamping it to zero would silently delete the parent's
   remaining categories. Clamping to zero is still wrong, but refusing was the
   wrong answer to it, because it is a perfectly ordinary thing to do: pin KIDS
   at what buying has actually committed to, and APP is now worth more than the
   number somebody typed against it last week. Refusing left the planner with a
   red row, a blocked publish, and a parent whose only way forward was to retype
   a total it could compute itself.

   So a parent's target is a FLOOR its children may raise, never a ceiling they
   breach:

       child_target(G)  = Σ target(immediate vetted descendants)
       direct_algo(G)   = algo(G) − Σ algo(immediate vetted descendants)
       effective(G)     = MAX( target(G), child_target(G) + direct_algo(G) )
       direct_target(G) = effective(G) − child_target(G)

   Where the parent still leads, effective(G) IS target(G) and every number is
   byte-identical to before. Where the children have overtaken it, the residual
   lands on direct_algo(G) — so the rows nobody vetted keep exactly the plan they
   already had, and the parent becomes the sum of its parts. Nothing is zeroed,
   nothing is refused, and the arithmetic is the same identity as always. Such a
   vet is flagged CHILD_LED for the audit trail; its STATUS stays OK, because it
   resolves.

   -- HOW PRECEDENCE RESOLVES ---------------------------------------------------
   ----------------------------------------------------------------------------
   Resolution reads SUMS, never rows: one grouped total per month, and one per
   vetted scope. Both are bounded by how many cells a human typed, which is why
   a ladder that now bottoms out at store x maj-cat resolves as cheaply as one
   that stopped at the store.

   A leaf is governed by the DEEPEST vet whose key it sits under. A vet G then
   distributes, over the leaves it governs DIRECTLY, whatever is left of its own
   target after its vetted descendants have taken theirs:

       direct_target(G) = target(G) − Σ target(immediate vetted descendants)
       direct_algo(G)   = algo(G)   − Σ algo(immediate vetted descendants)
       factor(G)        = direct_target(G) / direct_algo(G)

   which is the standard top-down rule: pin a child, and the parent's remainder
   re-spreads across its un-pinned siblings so the parent total still holds.
   ------------------------------------------------------------------------- */
/**
 * Resolve a session's overrides down to a per-leaf factor.
 *
 * ONE implementation, shared by the preview, the `accept` gate and publish. It
 * has to be: three different answers to "what does this vet actually do" is how
 * a plan gets approved on one set of numbers and published as another.
 *
 * Returns { axes, perVet, totals, factors } where `factors` is, per month, the
 * governing vets ordered DEEPEST FIRST — which is exactly the order publish
 * emits its CASE branches in, so first-match is the precedence rule.
 */
async function resolveVets(fy, sessionId, vets, monthArr = []) {
  const where = [
    `r.FY = '${esc(fy, 20)}'`,
    `r.SESSION_ID = '${esc(sessionId, 50)}'`,
    monthArr.length ? `r.FY_MONTH IN (${monthArr.join(',')})` : '',
  ].filter(Boolean).join(' AND ');

  // Which ladders are actually in use. POST refuses mixing them within a month,
  // so at most one axis is live per month, but a session may legitimately use
  // the category ladder in one month and the store ladder in another.
  const axes = [...new Set(vets.map(v => VET_LEVELS[v.VET_LEVEL]?.axis).filter(Boolean))];

  // -- WHY THIS NO LONGER READS LEAVES ---------------------------------------
  // It used to pull one row per (month, deepest key) and sum them in JS: 4,430
  // rows on the category ladder, 6,660 on the store one. Then the store ladder
  // grew a category tail, and its deepest key became ST_CD x MAJ_CAT — 295,000
  // rows PER MONTH, three and a half million across a full year. Materialising
  // that in Node to add it up is not a slower version of the same idea, it is
  // an out-of-memory error on a page whose whole job is to be trusted.
  //
  // Nothing here ever needed the individual leaves. Every use was a SUM:
  //
  //     algo(G)   = SUM of the plan inside G          -> one grouped SUM in SQL
  //     total     = SUM of the plan in the month      -> one SUM in SQL
  //     final     = ungoverned algo + SUM over vets of direct_target(G)
  //
  // The last line is the same arithmetic the leaf loop did. A leaf's governor is
  // the deepest vet covering it, so the leaves G governs DIRECTLY total
  // direct_algo(G), and they leave the sum as direct_algo(G) x factor(G), which
  // IS direct_target(G) by the definition of the factor. Leaves under no vet at
  // all keep their algo, and those total the month less the top-level vets'
  // spans (top-level vets are pairwise disjoint, because keys nest or miss).
  //
  // So the queries below are bounded by the number of HAND-TYPED cells rather
  // than by the plan's grain — one grouped SUM per level in use, restricted to
  // the scope keys actually vetted, plus one per-month total.
  const monthTotals = await sf.query(`
    SELECT r.FY_MONTH, SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V
      FROM ${MPR_FOR_VET()} r
     WHERE ${where}
     GROUP BY r.FY_MONTH`);
  const algoByMonth = new Map(monthTotals.map(r => [Number(r.FY_MONTH), Number(r.ALGO_V || 0)]));

  // (month, level, scope) -> algo. Keyed by level as well as scope because two
  // ladders can carry the same leaf string and only the level says which
  // expression produced it.
  const scopeAlgoKey = (m, level, scope) => `${m}||${level}||${scope}`;
  const algoByScope  = new Map();
  const levelsInUse  = [...new Set(vets.map(v => v.VET_LEVEL).filter(l => VET_LEVELS[l]))];
  for (const level of levelsInUse) {
    const keys = [...new Set(vets.filter(v => v.VET_LEVEL === level).map(v => String(v.SCOPE_KEY)))];
    if (!keys.length) continue;
    const KEY  = vetKeyExpr(level);
    const rows = await sf.query(`
      SELECT r.FY_MONTH, ${KEY} AS SCOPE_KEY,
             SUM(COALESCE(r.WITH_STR_FINAL_V, 0)) AS ALGO_V
        FROM ${MPR_FOR_VET()} r
       WHERE ${where}
         AND ${KEY} IN (${keys.map(k => `'${esc(k, 400)}'`).join(', ')})
       GROUP BY r.FY_MONTH, ${KEY}`);
    for (const r of rows) {
      algoByScope.set(scopeAlgoKey(Number(r.FY_MONTH), level, String(r.SCOPE_KEY)), Number(r.ALGO_V || 0));
    }
  }

  const covers = (vetKey, leafKey) => leafKey === vetKey || leafKey.startsWith(`${vetKey}|`);
  const perVet  = [];
  const errors  = [];
  const factors = [];
  let totalAlgo = 0, totalFinal = 0;

  const months = [...new Set(vets.map(v => Number(v.FY_MONTH)))].sort((a, b) => a - b);
  for (const month of months) {
    const mVets = vets.filter(v => Number(v.FY_MONTH) === month);
    const axis  = VET_LEVELS[mVets[0].VET_LEVEL].axis;

    const monthAlgo = algoByMonth.get(month) || 0;
    totalAlgo += monthAlgo;

    // algo(G) — the whole plan inside the vet's scope, vetted descendants
    // included. Read from the grouped SUM above, not re-derived.
    const algoOf = v => algoByScope.get(scopeAlgoKey(month, v.VET_LEVEL, String(v.SCOPE_KEY))) || 0;

    // Immediate vetted descendants: under G, with no other vet in between.
    const immediateOf = v => mVets.filter(d =>
      d !== v && covers(v.SCOPE_KEY, d.SCOPE_KEY) && d.SCOPE_KEY !== v.SCOPE_KEY &&
      !mVets.some(mid => mid !== v && mid !== d &&
        covers(v.SCOPE_KEY, mid.SCOPE_KEY) && covers(mid.SCOPE_KEY, d.SCOPE_KEY)));

    // Vets with nothing above them. Keys nest or miss entirely, so these are
    // pairwise disjoint and their spans add — which is what makes "everything
    // no vet touches" a subtraction rather than another scan.
    const topLevel = mVets.filter(v =>
      !mVets.some(o => o !== v && o.SCOPE_KEY !== v.SCOPE_KEY && covers(o.SCOPE_KEY, v.SCOPE_KEY)));

    const factorByScope = new Map();

    for (const v of mVets) {
      const target = Number(v.VET_V || 0);
      const algo   = algoOf(v);
      const kids   = immediateOf(v);
      const childTarget = kids.reduce((a, k) => a + Number(k.VET_V || 0), 0);
      const directAlgo  = algo - kids.reduce((a, k) => a + algoOf(k), 0);

      // The floor rule. See the header: where the children have overtaken the
      // parent, the parent's own target is superseded and its residual lands on
      // direct_algo, so the rows nobody vetted keep the plan they already had.
      // Where the parent still leads — every ordinary vet — effective IS target
      // and this changes nothing.
      const childLed  = (target - childTarget) < -0.005;
      const effective = childLed ? childTarget + directAlgo : target;
      const directTarget = effective - childTarget;

      const entry = {
        FY_MONTH: month, VET_LEVEL: v.VET_LEVEL, SCOPE_KEY: v.SCOPE_KEY,
        REASON_CODE: v.REASON_CODE,
        TARGET_V: target, ALGO_V: algo,
        EFFECTIVE_TARGET_V: effective, CHILD_TARGET_V: childTarget,
        DIRECT_TARGET_V: directTarget, DIRECT_ALGO_V: directAlgo,
        VETTED_CHILDREN: kids.length, CHILD_LED: childLed,
        FACTOR: null, STATUS: 'OK', MESSAGE: null,
      };

      // Messages name the fields rather than inlining raw rupees: every number
      // here is also a field on this object, and the page renders them in the
      // planner's chosen K/L unit. A message carrying "1200000000" is unreadable
      // in the one place someone has to act on it.
      if (childLed) {
        // Informational, NOT an error: `vetResolutionErrors` gates accept and
        // publish on STATUS, and this one resolves. The typed target is kept on
        // the entry so the audit trail can still say what was asked for, and so
        // that lowering the child makes it bind again.
        entry.MESSAGE = `Its ${kids.length} vetted ${kids.length === 1 ? 'child' : 'children'} `
          + 'total more than the target typed against this scope, so that target is superseded: '
          + 'the scope becomes the sum of its parts and the rows nobody vetted keep the plan they '
          + 'already had. Lower the child and the typed target binds again.';
      }

      if (directAlgo <= 0 && Math.abs(directTarget) > 0.005) {
        entry.STATUS = 'NO_BASE';
        entry.MESSAGE = 'The residual has to spread across rows whose algo plan totals zero, so '
          + 'there is no pro-rata share to compute. Vet a scope that carries a plan.';
        errors.push(entry);
      } else {
        entry.FACTOR = directAlgo > 0 ? directTarget / directAlgo : 0;
      }
      factorByScope.set(v.SCOPE_KEY, entry);
      perVet.push(entry);
    }

    // The governing vets for this month, DEEPEST FIRST. publish emits its CASE
    // branches in exactly this order, so SQL first-match IS the precedence rule
    // rather than a second implementation of it.
    factors.push({
      month, axis,
      branches: [...mVets]
        .sort((a, b) => b.SCOPE_KEY.length - a.SCOPE_KEY.length)
        .map(v => ({
          level: v.VET_LEVEL, scope: v.SCOPE_KEY,
          factor: factorByScope.get(v.SCOPE_KEY)?.FACTOR,
        }))
        .filter(b => b.factor != null),
    });

    // Apply. Rows no vet covers keep their algo value untouched, which is what
    // makes an un-vetted session byte-identical to today. Rows a vet governs
    // DIRECTLY land on its direct target — or, where the vet could not be
    // spread at all, on their own algo, the same fallback the leaf loop used so
    // a broken cell never silently zeroes the plan under it.
    totalFinal += monthAlgo - topLevel.reduce((a, v) => a + algoOf(v), 0);
    for (const v of mVets) {
      const e = factorByScope.get(v.SCOPE_KEY);
      if (!e) continue;
      totalFinal += (e.FACTOR != null) ? e.DIRECT_TARGET_V : e.DIRECT_ALGO_V;
    }
  }

  return {
    axes, perVet, errors, factors,
    totals: { ALGO_V: totalAlgo, FINAL_V: totalFinal, DELTA_V: totalFinal - totalAlgo },
  };
}

router.get('/month-plan-vet-preview', VET_PERM, asyncHandler(async (req, res) => {
  const { fy, sessionId, monthArr } = vetScope(req.query);
  if (!fy)        return res.status(400).json({ error: 'fy required' });
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const vets = upperKeys(await sf.query(`
    SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V, REASON_CODE, NOTE
      FROM ${T('MONTH_PLAN_VET')}
     WHERE SESSION_ID = @sid ${monthArr.length ? `AND FY_MONTH IN (${monthArr.join(',')})` : ''}`,
    { sid: sessionId }));

  if (!vets.length) {
    return res.json({
      vetted: false, per_vet: [], errors: [],
      totals: { ALGO_V: null, FINAL_V: null, DELTA_V: 0 },
      note: 'No overrides stored for this session — publishing it would produce the algo plan unchanged.',
    });
  }

  const r = await resolveVets(fy, sessionId, vets, monthArr);
  res.json({
    vetted: true,
    axes: r.axes,
    per_vet: r.perVet,
    errors: r.errors,
    totals: r.totals,
    publishable: r.errors.length === 0,
  });
}));

/* ============================================================================
   VETTING ENVIRONMENT — Audit, Sign-off and Publish            (ADDITIVE)
   ============================================================================ */

/* GET /month-plan-vet-audit — the journal for one session, newest first. */
router.get('/month-plan-vet-audit', VET_PERM, asyncHandler(async (req, res) => {
  const sessionId = String(req.query.session_id || '').replace(/'/g, '');
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });
  const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 500));
  res.json(upperKeys(await sf.query(`
    SELECT LOG_ID, SESSION_ID, FY, ACTION, FY_MONTH, VET_LEVEL, SCOPE_KEY,
           ALGO_V, PREV_VET_V, VET_V, REASON_CODE, NOTE,
           FROM_STATUS, TO_STATUS, CHILD_SESSION_ID, ROWS_AFFECTED,
           ACTED_BY, ACTED_AT
      FROM ${T('MONTH_PLAN_VET_LOG')}
     WHERE SESSION_ID = @sid
     ORDER BY LOG_ID DESC
     LIMIT ${limit}`, { sid: sessionId })));
}));

/* ── The sign-off state machine ──────────────────────────────────────────────
   Mirrors Space Plan's /space-plan-review/:id (spacePlan.js:1221-1270), which
   is the only review workflow this codebase already runs in anger, down to the
   NULL-reads-as-ACCEPTED rule and the auto-SUPERSEDE of the previously accepted
   run. Copying a proven state machine beats inventing a second one.

       NULL / REJECTED  --submit-->  PENDING
       PENDING          --accept-->  ACCEPTED   (supersedes the prior ACCEPTED)
       PENDING          --reject-->  REJECTED
       REJECTED         --revert-->  PENDING
       ACCEPTED         --reject-->  REJECTED   (re-open an approved plan)

   NULL IS TWO DIFFERENT ANSWERS, and the asymmetry is deliberate:
     * to a DOWNSTREAM consumer NULL reads as ACCEPTED, so the 15 sessions that
       predate this workflow keep behaving exactly as they did;
     * to this state machine NULL means NOT YET REVIEWED, so `submit` is legal
       from it and `accept` is not — approving something nobody submitted would
       put a signature on a plan no one had put forward.
   ------------------------------------------------------------------------- */
const VET_TRANSITIONS = {
  submit: { from: [null, 'REJECTED'],  to: 'PENDING'  },
  accept: { from: ['PENDING'],         to: 'ACCEPTED' },
  reject: { from: ['PENDING', 'ACCEPTED'], to: 'REJECTED' },
  revert: { from: ['REJECTED'],        to: 'PENDING'  },
};

router.post('/month-plan-vet-review', asyncHandler(async (req, res, next) => {
  // submit is an editor's action; accept / reject / revert are an approver's.
  // Gating them the same would mean anyone who can type a number can also sign
  // it off, and sign-off is what decides which plan buying works to.
  const action = String(req.body?.action || '').toLowerCase();
  const gate = action === 'submit' ? VET_EDIT : VET_APPROVE;
  return gate(req, res, next);
}), asyncHandler(async (req, res) => {
  const action    = String(req.body?.action || '').toLowerCase();
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const note      = String(req.body?.note || '').slice(0, 500) || null;
  const user      = req.user?.username || 'unknown';

  if (!sessionId) return res.status(400).json({ error: 'session_id required' });
  const t = VET_TRANSITIONS[action];
  if (!t) {
    return res.status(400).json({
      error: `action must be one of ${Object.keys(VET_TRANSITIONS).join(', ')}`,
    });
  }

  const LOG = T('MONTH_PLAN_SAVE_LOG');
  const row = await sf.queryOne(`SELECT FY, STATUS FROM ${LOG} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  if (!row) return res.status(404).json({ error: 'Saved session not found' });

  const from = row.STATUS ? String(row.STATUS).toUpperCase() : null;
  if (!t.from.includes(from)) {
    return res.status(409).json({
      error: `Cannot ${action} a session that is ${from || 'not yet reviewed'}. `
           + `${action} is allowed from: ${t.from.map(s => s || 'not yet reviewed').join(', ')}.`,
      status: from,
    });
  }

  // Approving requires a plan that can actually be produced. Checking at the
  // click is the point: a signature on a set of overrides that cannot be spread
  // is a signature on nothing.
  if (action === 'accept') {
    const errs = await vetResolutionErrors(row.FY, sessionId);
    if (errs.length) {
      return res.status(409).json({
        error: `${errs.length} override${errs.length === 1 ? '' : 's'} cannot be spread. `
             + 'Fix them on the Vet tab before approving.',
        errors: errs,
      });
    }
  }

  let superseded = 0;
  await sf.transaction(async (q) => {
    if (action === 'accept') {
      // At most one live plan per FY — the SP_SAVE_LOG rule. Without this,
      // "latest ACCEPTED" would be ambiguous the moment a second plan is
      // approved, and the view that reads it would pick one silently.
      const sup = await q(`
        UPDATE ${LOG} SET STATUS = 'SUPERSEDED'
         WHERE FY = @fy AND STATUS = 'ACCEPTED' AND SESSION_ID <> @sid`,
        { fy: row.FY, sid: sessionId });
      superseded = nRows(sup);
    }
    await q(`
      UPDATE ${LOG}
         SET STATUS = @to, REVIEWED_BY = @by,
             REVIEWED_AT = CURRENT_TIMESTAMP(), REVIEW_NOTE = @note
       WHERE SESSION_ID = @sid`,
      { to: t.to, by: user, note, sid: sessionId });
  });

  await vetLog({ sessionId, fy: row.FY, action: action.toUpperCase(),
                 fromStatus: from, toStatus: t.to, rowsAffected: superseded || null,
                 note, by: user });

  res.json({ ok: true, status: t.to, from, superseded });
}));

/* ── POST /month-plan-vet-publish ────────────────────────────────────────────
   Write the vetted plan as a NEW session whose PARENT_SESSION_ID points back at
   the algo one. The parent is never rewritten: "what did the algorithm say" and
   "what did we decide" are different questions and both have to stay answerable
   a quarter later.

   -- WHY NOT THE EXISTING stage -> commit PATH ---------------------------------
   ----------------------------------------------------------------------------
   commitMonthPlanStage() copies MPR_COMMIT_COLS — 78 columns — from the stage
   table into the result. GLD_MONTH_PLAN_RESULT is WIDER than that, and the
   extra columns are not empty: on the measured session B1_INTERNAL_GR is
   populated on all 2,950,380 rows, AREA on 2,723,940 and PSF on 1,276,287.
   Publishing through that path would have silently NULLed all three in the
   child — the report projects AREA and PSF, and the drill aggregate sums
   AREA_SUM, so a vetted session would have shown blank PSF against a parent
   that had it. Plausible wrong numbers, which is the failure mode this module
   is built to refuse.

   So the child is written TABLE TO TABLE, with the column list read from
   INFORMATION_SCHEMA at run time. Same table on both sides means the column set
   is identical by construction and cannot drift — no list to maintain, and a
   column added to the result table tomorrow is carried without anyone
   remembering to add it here.

   -- WHICH COLUMNS THE FACTOR TOUCHES -----------------------------------------
   ----------------------------------------------------------------------------
   SCALED — the plan itself, all six moving by the SAME factor:
       WITH_STR_FINAL_V / WITH_STR_FINAL_Q     what downstream reads
       WO_STR_FINAL_V   / WO_STR_FINAL_Q       the pre-display-floor twin
       RETAIL_FINAL_V   / RETAIL_FINAL_Q

   Scaling WITH_STR alone would have been the obvious minimum — it is the only
   pair the day-wise generator reads — and it would have broken an invariant the
   app already relies on. WITH_STR_FINAL is a MAX() over WO_STR_FINAL, so
   WSTR >= WOSTR always; Retail Insights derives "display uplift" from that gap
   and states it can never be negative. Vetting down while leaving WO alone
   would have produced a negative uplift on any vetted session. Moving all six
   together preserves every ratio between them.

   NOT SCALED — everything else, deliberately:
       LYSP_*, B1..B4_*, BGT_*      history and budget. They are the EVIDENCE a
                                    vet was judged against; rewriting them would
                                    destroy the comparison that justified it.
       ASP                          V and Q move by the same factor, so ASP is
                                    unchanged by construction. That is what a
                                    value vet MEANS: same mix, different value.
       DISP_VALUE, AREA             physical facts about the store. A plan
                                    decision does not move a fixture.
       PSF                          left as the parent's. It is V/AREA and so is
                                    now stale on a vetted row — recomputing it
                                    here would be inventing a number the engine
                                    never produced, and this route deliberately
                                    does no arithmetic the engine does not. It
                                    is reported in the response rather than
                                    quietly patched.
   ------------------------------------------------------------------------- */

// The plan columns a vet moves. Everything else is copied verbatim.
const VET_SCALED_COLS = new Set([
  'WITH_STR_FINAL_V', 'WITH_STR_FINAL_Q',
  'WO_STR_FINAL_V',   'WO_STR_FINAL_Q',
  'RETAIL_FINAL_V',   'RETAIL_FINAL_Q',
]);

router.post('/month-plan-vet-publish', VET_APPROVE, asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const user      = req.user?.username || 'unknown';
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const LOG = T('MONTH_PLAN_SAVE_LOG');
  const parent = await sf.queryOne(
    `SELECT SESSION_ID, FY, MONTHS, STATUS, B1_MONTHS, B2_MONTHS, B3_MONTHS, B4_MONTHS,
            TO_JSON(ALGO_PARAMS_JSON) AS ALGO_PARAMS_JSON
       FROM ${LOG} WHERE SESSION_ID = @sid`, { sid: sessionId });
  if (!parent) return res.status(404).json({ error: 'Saved session not found' });

  // Only an APPROVED plan is publishable. NULL is not enough here — it means
  // nobody reviewed it, and publishing an unreviewed plan into the lineage that
  // buying reads is the exact thing this workflow exists to prevent.
  if (String(parent.STATUS || '').toUpperCase() !== 'ACCEPTED') {
    return res.status(409).json({
      error: `Only an ACCEPTED session can be published; this one is `
           + `${parent.STATUS || 'not yet reviewed'}. Approve it on the Sign-off tab first.`,
      status: parent.STATUS || null,
    });
  }

  const vets = upperKeys(await sf.query(
    `SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`,
    { sid: sessionId }));
  if (!vets.length) {
    return res.status(400).json({
      error: 'This session has no overrides, so a published child would be an exact copy of it. '
           + 'Nothing to publish.',
    });
  }

  const resolved = await resolveVets(parent.FY, sessionId, vets);
  if (resolved.errors.length) {
    return res.status(409).json({
      error: `${resolved.errors.length} override${resolved.errors.length === 1 ? '' : 's'} `
           + 'cannot be spread. Fix them on the Vet tab.',
      errors: resolved.errors,
    });
  }

  // The factor expression. Branches are already ordered deepest-first by
  // resolveVets, so CASE first-match IS the precedence rule — there is no
  // second implementation of "which vet governs this row" to drift.
  const branches = [];
  for (const m of resolved.factors) {
    for (const b of m.branches) {
      branches.push(
        `WHEN r.FY_MONTH = ${Number(m.month)} AND ${vetKeyExpr(b.level)} = '${esc(b.scope, 400)}' `
        + `THEN ${Number(b.factor)}`);
    }
  }
  if (!branches.length) {
    return res.status(400).json({ error: 'No spreadable overrides resolved — nothing to publish.' });
  }
  const FACTOR = `CASE\n      ${branches.join('\n      ')}\n      ELSE 1 END`;

  // Column list from the table itself. See the header: a maintained list is how
  // AREA and PSF would have gone missing.
  const spec = specOf('MONTH_PLAN_RESULT');
  const allCols = (await sf.columnsOf(LAYER_SCHEMA[spec.layer], spec.table))
    .map(c => c.COLUMN_NAME.toUpperCase());
  const carried = allCols.filter(c => !['SESSION_ID', 'SAVED_BY', 'SAVED_AT'].includes(c));

  const childId = `vet-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const MPR = MPR_FOR_VET();

  const selectList = carried.map(c => (VET_SCALED_COLS.has(c)
    ? `ROUND(COALESCE(r.${c}, 0) * (${FACTOR}), 4) AS ${c}`
    : `r.${c}`)).join(',\n           ');

  const t0 = Date.now();
  const rowsWritten = await sf.transaction(async (q) => {
    const ins = await q(`
      INSERT INTO ${MPR} (${carried.join(', ')}, SESSION_ID, SAVED_BY, SAVED_AT)
      SELECT ${selectList},
             @child, @by, CURRENT_TIMESTAMP()
        FROM ${MPR} r
       WHERE r.FY = @fy AND r.SESSION_ID = @sid`,
      { child: childId, by: user, fy: parent.FY, sid: sessionId });
    const n = nRows(ins);

    const newId = await nextId(LOG, 'ID');
    // INSERT ... SELECT, not INSERT ... VALUES. Snowflake rejects
    // TRY_PARSE_JSON in a VALUES clause ("Invalid expression in VALUES") — it is
    // allowed inside a MERGE's INSERT, which is why upsertSaveLog above gets
    // away with the same call and this one could not.
    await q(`
      INSERT INTO ${LOG}
        (ID, SESSION_ID, FY, MONTHS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT,
         B1_MONTHS, B2_MONTHS, B3_MONTHS, B4_MONTHS, ALGO_PARAMS_JSON,
         GEN_START, GEN_END, STATUS, PARENT_SESSION_ID)
      SELECT @id, @child, @fy, @months, TRY_PARSE_JSON('{}'), @rows, @dur, @by, CURRENT_TIMESTAMP(),
             @b1, @b2, @b3, @b4, TRY_PARSE_JSON(@algo),
             CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'PENDING', @parent`,
      {
        id: newId, child: childId, fy: parent.FY, months: parent.MONTHS,
        rows: n, dur: Date.now() - t0, by: user,
        b1: parent.B1_MONTHS, b2: parent.B2_MONTHS, b3: parent.B3_MONTHS, b4: parent.B4_MONTHS,
        // The child's params record WHAT WAS DONE TO IT, not just what the
        // engine was run with. Without this a reader six months on has a plan
        // whose numbers do not reproduce from the parent and nothing on the row
        // saying a human moved them.
        algo: JSON.stringify({
          ...(JSON.parse(parent.ALGO_PARAMS_JSON || '{}') || {}),
          vetting: {
            parent_session_id: sessionId,
            vets: vets.length,
            axes: resolved.axes,
            scaled_columns: [...VET_SCALED_COLS],
            algo_v: resolved.totals.ALGO_V,
            final_v: resolved.totals.FINAL_V,
            published_by: user,
          },
        }),
        parent: sessionId,
      });
    return n;
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  // Same assertion the ordinary commit runs, for the same reason: Snowflake
  // declares UQ_MPR_SESSION_KEY without enforcing it, and a duplicated plan row
  // doubles every downstream SUM.
  await assertKey('MONTH_PLAN_RESULT');
  await assertKey('MONTH_PLAN_SAVE_LOG');

  await vetLog({ sessionId, fy: parent.FY, action: 'PUBLISH',
                 childSessionId: childId, rowsAffected: rowsWritten,
                 note: `${vets.length} override(s), ${branches.length} factor branch(es)`,
                 by: user });

  res.json({
    ok: true,
    child_session_id: childId,
    parent_session_id: sessionId,
    rows_written: rowsWritten,
    duration_ms: Date.now() - t0,
    scaled_columns: [...VET_SCALED_COLS],
    totals: resolved.totals,
    // Said out loud rather than left for someone to discover: the child's PSF
    // is the parent's, and is now stale against the vetted value.
    note: 'The child session is PENDING — approve it too if it is meant to be the plan buying '
        + 'reads. PSF is carried from the parent unchanged and is therefore stale on vetted '
        + 'rows: it is V/AREA and the V moved. Nothing else derived was recomputed.',
  });
}));

/* ============================================================================
   THE MONTHLY BRIDGE — Month Plan -> Monthly Transfer-In      (ADDITIVE)
   ============================================================================
   The weekly chain has been automated since db-scripts/282-283:
   GLD_MONTH_PLAN_RESULT -> day-wise -> V_AKS_TRF_SALE_QTY -> TRF_IN_PLAN.
   The MONTHLY chain has not: the plan reaches monthly transfer-in and monthly
   purchase plan through a MANUAL EXCEL ROUND-TRIP into
   SLV_MTF_SALE_QTY_LONG. These routes replace the spreadsheet.

   -- IT IS AN OVERLAY, AND THAT IS NOT CAUTION ---------------------------------
   ----------------------------------------------------------------------------
   SLV_MTF_SALE_QTY pivots CM_0..CM_11 over a TWELVE-month window starting in
   JUNE, not April. A single fiscal-year plan cannot fill it. Measured on
   session d1b1945a… against the live upload window (Jun-2026 -> May-2027):

       supplied by the plan   Jun Jul Aug Oct Nov 2026, Jan Feb Mar 2027   (8)
       NOT supplied           Sep-2026   never requested
                              Dec-2026   requested, never generated
                              Apr-2027   FY 2027-28, outside any 2026-27 plan
                              May-2027   FY 2027-28, outside any 2026-27 plan

   And a gap does not read as a gap. The monthly engine builds its map with
   `float(row.get(f'CM_{n}') or 0)`
   (ml-engine/app/algorithms/transfer_in_month.py:258), so a NULL column is
   ZERO SALE. Replacing the upload wholesale would plan zero for four months and
   collapse their transfer-in silently. So the plan fills what it has and the
   upload keeps the rest, row by row, in the view.

   -- SALE_QTY IS IN THOUSANDS --------------------------------------------------
   ----------------------------------------------------------------------------
   Undocumented and not guessable from the column name — upload values look like
   0.0304 against a plan figure of 30.4. Established by joining the two on
   (ST_CD, MAJ_CAT, MONTH_YEAR) over 938,005 cells where both are non-zero:
   MEDIAN(plan / upload) = 1000.00 exactly. The spread around that median is not
   unit noise, it is the upload being an OLDER plan run — which is precisely what
   a manual round-trip produces.
   ------------------------------------------------------------------------- */

const MTF_FROM_PLAN = () => T('MTF_SALE_QTY_FROM_PLAN');

/* GET /mtf-sale-qty-coverage — which months is monthly transfer-in actually
   planning to, and where did each come from?
   The question has no other answer once an overlay exists, and "I assumed the
   upload was current" is how a stale spreadsheet drives a quarter of buying. */
router.get('/mtf-sale-qty-coverage', VET_PERM, asyncHandler(async (req, res) => {
  // SLV_MTF_SALE_QTY_LONG belongs to the TRANSFER-IN registry, not this
  // module's, so it is named directly rather than through T(). Registering a
  // second logical name for a table another module already owns is how two
  // modules end up disagreeing about its merge mode.
  const MTF_LONG = `${sf.SCHEMA.SILVER}.SLV_MTF_SALE_QTY_LONG`;
  const rows = await sf.query(`
    WITH win AS (
      -- The wide views' window since db-scripts/443: slot 0 = the plan calendar's
      -- first month, fifteen slots (12 months + 3 of look-ahead). Was JUN..MAY.
      SELECT DATE_FROM_PARTS(FLOOR(MIN(MONTH_ID) / 100), MOD(MIN(MONTH_ID), 100), 1) AS W0
        FROM ${sf.SCHEMA.SILVER}.SLV_MTF_MONTH_CALENDAR
    ),
    cells AS (
      SELECT UPPER(l.MONTH_YEAR) AS MONTH_YEAR, l.MONTH_DATE,
             IFF(p.ST_CD IS NULL, 0, 1) AS FROM_PLAN,
             COALESCE(p.SALE_QTY, l.SALE_QTY) AS QTY,
             p.SESSION_ID
        FROM ${MTF_LONG} l
        LEFT JOIN ${MTF_FROM_PLAN()} p
               ON p.ST_CD = l.ST_CD AND p.MAJ_CAT = l.MAJ_CAT AND p.MONTH_DATE = l.MONTH_DATE
      UNION ALL
      SELECT UPPER(p.MONTH_YEAR), p.MONTH_DATE, 1, p.SALE_QTY, p.SESSION_ID
        FROM ${MTF_FROM_PLAN()} p
       WHERE NOT EXISTS (SELECT 1 FROM ${MTF_LONG} l
                          WHERE l.ST_CD = p.ST_CD AND l.MAJ_CAT = p.MAJ_CAT
                            AND l.MONTH_DATE = p.MONTH_DATE)
    )
    SELECT c.MONTH_YEAR, c.MONTH_DATE,
           COUNT(*)                       AS CELLS,
           SUM(c.FROM_PLAN)               AS FROM_PLAN,
           COUNT(*) - SUM(c.FROM_PLAN)    AS FROM_UPLOAD,
           SUM(c.QTY)                     AS SALE_KQTY,
           MAX(c.SESSION_ID)              AS PLAN_SESSION_ID,
           IFF(c.MONTH_DATE >= w.W0
           AND c.MONTH_DATE <  DATEADD(MONTH, 15, w.W0), TRUE, FALSE) AS IN_WINDOW
      FROM cells c CROSS JOIN win w
     GROUP BY c.MONTH_YEAR, c.MONTH_DATE, w.W0
     ORDER BY c.MONTH_DATE`);
  res.json(upperKeys(rows));
}));

/* POST /mtf-sale-qty-from-plan — push a saved session into the monthly chain.
   body = { session_id, months? }

   Gated on :approve, not :edit. This is the same weight of act as publishing a
   vetted plan — it changes what buying works to — and it is deliberately a
   SEPARATE act from publish, because the plan a planner wants to model is not
   always the one they want procurement acting on. */
router.post('/mtf-sale-qty-from-plan', VET_APPROVE, asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const user      = req.user?.username || 'unknown';
  const monthArr  = toInts(parseMulti(req.body?.months));
  if (!sessionId) return res.status(400).json({ error: 'session_id required' });

  const log = await sf.queryOne(
    `SELECT SESSION_ID, FY, STATUS FROM ${T('MONTH_PLAN_SAVE_LOG')} WHERE SESSION_ID = @sid`,
    { sid: sessionId });
  if (!log) return res.status(404).json({ error: 'Saved session not found' });

  // Only an APPROVED plan may drive buying. NULL is not enough: it means nobody
  // reviewed it, and an unreviewed plan reaching procurement automatically is
  // the exact hole this whole workflow was built to close.
  if (String(log.STATUS || '').toUpperCase() !== 'ACCEPTED') {
    return res.status(409).json({
      error: `Only an ACCEPTED session can drive monthly transfer-in; this one is `
           + `${log.STATUS || 'not yet reviewed'}. Approve it on the Sign-off tab first.`,
      status: log.STATUS || null,
    });
  }

  const monthFilt = monthArr.length ? `AND r.FY_MONTH IN (${monthArr.join(',')})` : '';
  const t0 = Date.now();

  const merged = await sf.transaction(async (q) => {
    // MERGE, not DELETE-then-INSERT. The overlay is keyed (ST_CD, MAJ_CAT,
    // MONTH_DATE) with no SESSION_ID, so re-running for a month REPLACES that
    // month and leaves every other month — possibly filled from a different
    // session, possibly still the upload — exactly where it was.
    const r = await q(`
      MERGE INTO ${MTF_FROM_PLAN()} t
      USING (
        SELECT r.ST_CD,
               r.MAJ_CAT,
               MAX(r.SSN)                                       AS SSN,
               UPPER(MAX(r.MONTH_YEAR))                          AS MONTH_YEAR,
               TO_DATE('01-' || MAX(r.MONTH_YEAR), 'DD-MON-YYYY') AS MONTH_DATE,
               -- THOUSANDS. See the header: measured, not assumed.
               SUM(COALESCE(r.WITH_STR_FINAL_Q, 0)) / 1000        AS SALE_QTY
          FROM ${MPR_FOR_VET()} r
         WHERE r.SESSION_ID = @sid ${monthFilt}
         GROUP BY r.ST_CD, r.MAJ_CAT, r.FY_MONTH
      ) s
         ON t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT AND t.MONTH_DATE = s.MONTH_DATE
      WHEN MATCHED THEN UPDATE SET
        t.SSN = s.SSN, t.MONTH_YEAR = s.MONTH_YEAR, t.SALE_QTY = s.SALE_QTY,
        t.SESSION_ID = @sid, t.SOURCE_FY = @fy,
        t.GENERATED_BY = @by, t.GENERATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT
        (ST_CD, MAJ_CAT, SSN, MONTH_YEAR, MONTH_DATE, SALE_QTY,
         SESSION_ID, SOURCE_FY, GENERATED_BY, GENERATED_AT)
      VALUES
        (s.ST_CD, s.MAJ_CAT, s.SSN, s.MONTH_YEAR, s.MONTH_DATE, s.SALE_QTY,
         @sid, @fy, @by, CURRENT_TIMESTAMP())`,
      { sid: sessionId, fy: log.FY, by: user });
    return nRows(r);
  }, { warehouse: process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L' });

  await assertKey('MTF_SALE_QTY_FROM_PLAN');

  // What the monthly chain will actually read now, month by month. Returned
  // rather than left to a separate call, because the one thing worth knowing
  // straight after this runs is which months are STILL the old spreadsheet.
  const coverage = upperKeys(await sf.query(`
    SELECT UPPER(MONTH_YEAR) AS MONTH_YEAR, MONTH_DATE, COUNT(*) AS CELLS,
           MAX(SESSION_ID) AS PLAN_SESSION_ID
      FROM ${MTF_FROM_PLAN()}
     GROUP BY 1, 2 ORDER BY 2`));

  await vetLog({ sessionId, fy: log.FY, action: 'PUBLISH',
                 rowsAffected: merged,
                 note: `monthly bridge: ${merged} cells into SLV_MTF_SALE_QTY_FROM_PLAN `
                     + `across ${coverage.length} month(s)`,
                 by: user });

  res.json({
    ok: true,
    cells_merged: merged,
    duration_ms: Date.now() - t0,
    coverage,
    note: 'Months this plan does not cover still read from the uploaded spreadsheet — the '
        + 'monthly window runs Jun→May and straddles two fiscal years, so no single plan can '
        + 'fill it. Check /mtf-sale-qty-coverage to see which months are still the upload.',
  });
}));

/* DELETE /mtf-sale-qty-from-plan — hand the monthly chain back to the upload.
   body = { session_id? }  — omit to clear the whole overlay.
   The view falls back row by row, so emptying this table is a complete revert
   with no view change required. */
router.delete('/mtf-sale-qty-from-plan', VET_APPROVE, asyncHandler(async (req, res) => {
  const sessionId = String(req.body?.session_id || '').replace(/'/g, '');
  const r = sessionId
    ? await sf.query(`DELETE FROM ${MTF_FROM_PLAN()} WHERE SESSION_ID = @sid`, { sid: sessionId })
    : await sf.query(`DELETE FROM ${MTF_FROM_PLAN()}`);
  const n = nRows(r);
  if (n) {
    await vetLog({ sessionId: sessionId || '(all)', action: 'CLEAR', rowsAffected: n,
                   note: 'monthly bridge cleared — transfer-in reverts to the uploaded sheet',
                   by: req.user?.username || 'unknown' });
  }
  res.json({ deleted: n, scope: sessionId || 'all' });
}));

/** Shared by `accept` and the publish route: does every override resolve? */
async function vetResolutionErrors(fy, sessionId) {
  const vets = upperKeys(await sf.query(
    `SELECT FY_MONTH, VET_LEVEL, SCOPE_KEY, VET_V FROM ${T('MONTH_PLAN_VET')} WHERE SESSION_ID = @sid`,
    { sid: sessionId }));
  if (!vets.length) return [];
  const resolved = await resolveVets(fy, sessionId, vets);
  return resolved.perVet.filter(v => v.STATUS !== 'OK');
}

/* ── GET /compute-guard — is THIS process's write guard in place? (ADDITIVE) ──
   A page cannot tell a fixed planning-service from a stale one by looking at
   its answers: the stale build returns HTTP 200 with SQL Server numbers, which
   is precisely why defect §9 survived so long. Measured on the running service
   while this fix sat un-deployed:

     POST :3001/api/aks-saleplan/month-plan-agg  fy=2025-26  -> 200, 443 rows
     POST :3101 (same code + this fix)           fy=2025-26  -> 200,   0 rows

   FY 2025-26 exists only in DEMANFORCASTING. The stale process was serving it
   under an AKASH heading, and nothing in the response said so.

   So the guard publishes itself. This route does not exist in the stale build,
   and the two Explorer pages refuse to compute when it 404s or reports ok:false
   — the page shows why instead of showing the other database's numbers. It also
   re-derives every lock live rather than reporting a constant, so it stays
   honest if AKS_ML_ENGINE_URL or ml-engine's mounting changes.
   ------------------------------------------------------------------------- */
const COMPUTE_GUARD_VERSION = '2026-08-12.mlComputeGuard.locks-3';

router.get('/compute-guard', ANY_PLAN, asyncHandler(async (req, res) => {
  const base = ML_ENGINE();
  let paths = null, openapiError = null;
  try { paths = await mlOpenApiPaths(); }
  catch (e) { openapiError = e.message; }

  const checks = [...ML_COMPUTE_PATHS].sort().map(p => {
    let pathname = null;
    try { pathname = new URL(`${base}${p}`).pathname; } catch { /* reported below */ }
    const op   = (pathname && paths && paths[pathname]) ? paths[pathname].post : null;
    const tags = (op && Array.isArray(op.tags)) ? op.tags : [];
    return {
      path: p,
      resolves_to: pathname,
      under_aks_compute: !!pathname && pathname.startsWith('/aks/compute/'),
      served_by_ml_engine: !!op,
      tags,
      aks_compute_tagged: tags.includes(AKS_COMPUTE_TAG),
    };
  });

  const failed = checks.filter(c =>
    !c.under_aks_compute || !c.served_by_ml_engine || !c.aks_compute_tagged);
  const ok = !openapiError && failed.length === 0;

  res.json({
    ok,
    guard_version: COMPUTE_GUARD_VERSION,
    stamps_aks_target: AKS_TARGET,          // lock 3, on reads as well as writes
    required_tag: AKS_COMPUTE_TAG,          // lock 2
    ml_engine_compute_base: base,           // lock 1
    ml_engine_raw_base: ML_ENGINE_RAW(),    // the /datav2 family only
    openapi_reachable: !openapiError,
    ...(openapiError ? { openapi_error: openapiError } : {}),
    compute_paths: checks.length,
    failing_paths: failed.map(c => c.path),
    checks,
    note: ok
      ? 'All compute forwards are locked to /aks/compute/* on a router ml-engine itself ' +
        'tags aks-compute, and every request is stamped aks_target=snowflake before it is ' +
        'sent. A SQL Server write from this module is not reachable.'
      : 'AT LEAST ONE COMPUTE PATH IS UNPROVEN. Nothing will be forwarded (the guard fails ' +
        'closed), so compute endpoints will answer 502 rather than risk the wrong database.',
  });
}));

/* ── Retail Sale Dashboard (/aks/retail-sale-dashboard) ── MIRROR-ONLY ─────────
   Like-to-like (SSG) vs CO growth, month by month, off the same rows Month Plan
   Live / Saved read. L2L = STAT='OLD', the population the Saved page's "(SM-ST)"
   columns already use, so SSG here ties to BGT SSG GR% there and CO to CO BGT
   GR% (all-store BGT over same-store LYSP, as the business reads it).

   ?src=approved (default) reads GLD_MONTH_PLAN_APPROVED across every FY — each
   month is the plan approved for it; ?session_id= reads one saved session.
   Three small result sets come back in one call (month, category x month,
   store x month — a few thousand rows each) and the page derives everything
   else, so switching month / segment / metric costs no query. */
const RD_PERM = requireAny(['aks_pm_retail_dash:view']);
const RD_YM = `((CAST(LEFT(r.FY, 4) AS INT) + IFF(r.FY_MONTH >= 4, 0, 1)) * 100 + r.FY_MONTH)`;
const RD_OLD = `r.STAT = 'OLD'`;
router.get('/month-plan-retail-dash', RD_PERM, asyncHandler(async (req, res) => {
  const sid = String(req.query.session_id || '').trim().slice(0, 100);
  const src = sid ? T('MONTH_PLAN_RESULT') : T('MONTH_PLAN_APPROVED');
  const where = sid ? 'WHERE r.SESSION_ID = @sid' : '';
  const binds = sid ? { sid } : {};
  const V = c => `SUM(COALESCE(r.${c}, 0))`;
  const OLD = c => `SUM(IFF(${RD_OLD}, COALESCE(r.${c}, 0), 0))`;
  const [months, stats, cats, stores] = await Promise.all([
    sf.query(`
      SELECT ${RD_YM} AS YM, MAX(r.FY) AS FY, MAX(r.FY_MONTH) AS FY_MONTH,
             COUNT(DISTINCT IFF(${RD_OLD}, r.ST_CD, NULL)) AS L2L_STORES,
             COUNT(DISTINCT IFF(${RD_OLD}, NULL, r.ST_CD)) AS NON_L2L_STORES,
             ${V('WITH_STR_FINAL_V')} AS BGT_V,           ${V('WITH_STR_FINAL_Q')} AS BGT_Q,
             ${OLD('WITH_STR_FINAL_V')} AS BGT_L2L_V,     ${OLD('WITH_STR_FINAL_Q')} AS BGT_L2L_Q,
             ${OLD('LYSP_SALE_V')} AS LYSP_L2L_V,         ${OLD('LYSP_SALE_Q')} AS LYSP_L2L_Q,
             ${V('LYSP_SALE_V')} AS LYSP_ALL_V,
             ${OLD('AREA')} AS AREA_L2L,                  ${V('AREA')} AS AREA,
             ${V('WO_STR_FINAL_V')} AS WOSTR_V
        FROM ${src} r ${where}
       GROUP BY 1 ORDER BY 1`, binds),
    sf.query(`
      SELECT ${RD_YM} AS YM, COALESCE(r.STAT, '?') AS STAT,
             COUNT(DISTINCT r.ST_CD) AS STORES, ${V('WITH_STR_FINAL_V')} AS BGT_V, ${V('LYSP_SALE_V')} AS LYSP_V
        FROM ${src} r ${where}
       GROUP BY 1, 2 ORDER BY 1, 2`, binds),
    sf.query(`
      SELECT ${RD_YM} AS YM, COALESCE(r.SEG, '') AS SEG, r.MAJ_CAT,
             ${V('WITH_STR_FINAL_V')} AS BGT_V,           ${V('WITH_STR_FINAL_Q')} AS BGT_Q,
             ${OLD('WITH_STR_FINAL_V')} AS BGT_L2L_V, ${OLD('LYSP_SALE_V')} AS LYSP_L2L_V,
             ${OLD('WITH_STR_FINAL_Q')} AS BGT_L2L_Q, ${OLD('LYSP_SALE_Q')} AS LYSP_L2L_Q
        FROM ${src} r ${where}
       GROUP BY 1, 2, 3`, binds),
    sf.query(`
      SELECT ${RD_YM} AS YM, r.ST_CD, MAX(r.ST_NM) AS ST_NM, MAX(r.STATE) AS STATE,
             MAX(r.STAT) AS STAT,
             ${V('WITH_STR_FINAL_V')} AS BGT_V,
             ${OLD('WITH_STR_FINAL_V')} AS BGT_L2L_V, ${OLD('LYSP_SALE_V')} AS LYSP_L2L_V
        FROM ${src} r ${where}
       GROUP BY 1, 2`, binds),
  ]);
  res.json({ source: sid ? 'session' : 'approved', session_id: sid || null,
             months: upperKeys(months), stats: upperKeys(stats),
             cats: upperKeys(cats), stores: upperKeys(stores) });
}));

/* L3M momentum — actual sale vs LYSP for the last three CLOSED months in
   SLV_FCT_MTH_REF (a month counts once it has actual sale). Every row carries
   both cuts: all stores (CO) and same-store (L2L), where a store x month is L2L
   when that store had LYSP sale that month (portal rule), so a new store's first
   year cannot pass for growth.

   STOCK IS COMPARED ONLY IN MONTHS WHOSE LYSP STOCK IS USABLE (STK_OK). Measured
   2026-10-15: LYSP_AVG_STK_Q is 3.6x the actual stock in Aug-26 and Sep-26
   (about 20x at store level) against 1.2x in Jul-26 — a load error, not a
   business fact. A month counts for stock when its total LYSP stock is at most
   2x the actual; *_S columns are the sale qty of those same months, so cover is
   compared month-for-month. Sale growth uses all 3 months.

   L3M_BASE is shared by the three L3M routes so the months, the L2L rule and
   the stock rule cannot drift between the category, store and drill views.
   AV/LV/AQ/LQ/AG/LG/AK/LK = actual / LYSP value, qty, GM, average stock. */
const MIS_STORE_MASTER = `${sf.SCHEMA.SILVER}.SLV_MIS_STORE_MASTER`;
const L3M_BASE = `
  WITH m AS (
    SELECT MONTH_DATE FROM ${FCT_MTH_REF}
     WHERE MONTH_DATE < DATE_TRUNC('month', CURRENT_DATE())
     GROUP BY MONTH_DATE HAVING SUM(COALESCE(ACT_SALE_V, 0)) > 0
     ORDER BY MONTH_DATE DESC LIMIT 3
  ), b AS (
    SELECT f.ST_CD, COALESCE(NULLIF(f.MAJ_CAT, ''), 'UNMAPPED') AS MAJ_CAT, f.MONTH_DATE,
           COALESCE(f.ACT_SALE_V, 0) AS AV, COALESCE(f.LYSP_SALE_V, 0) AS LV,
           COALESCE(f.ACT_SALE_Q, 0) AS AQ, COALESCE(f.LYSP_SALE_Q, 0) AS LQ,
           COALESCE(f.ACT_GM_VAL, 0) AS AG, COALESCE(f.LYSP_GM_VAL, 0) AS LG,
           COALESCE(f.ACT_AVG_STK_Q, 0) AS AK, COALESCE(f.LYSP_AVG_STK_Q, 0) AS LK
      FROM ${FCT_MTH_REF} f JOIN m ON m.MONTH_DATE = f.MONTH_DATE
  ), mk AS (
    SELECT MONTH_DATE, IFF(SUM(LK) <= 2 * SUM(AK), 1, 0) AS STK_OK FROM b GROUP BY 1
  ), sl AS (
    SELECT ST_CD, MONTH_DATE, IFF(SUM(LV) > 0, 1, 0) AS L2L FROM b GROUP BY 1, 2
  ), x AS (
    SELECT b.*, sl.L2L, mk.STK_OK, sl.L2L * mk.STK_OK AS LS
      FROM b JOIN sl ON sl.ST_CD = b.ST_CD AND sl.MONTH_DATE = b.MONTH_DATE
             JOIN mk ON mk.MONTH_DATE = b.MONTH_DATE
  ), lm AS (SELECT MAX(MONTH_DATE) AS MD FROM m)`;

/* Category grain. SEG / DIV come from the product master (the fact's SEGMENT
   column is empty), AKS master first, MIS fallback — the same ladder the Month
   Ref grid uses. An article with no category is kept as UNMAPPED / (NA) so the
   company total still adds up and the page can say how much is unmapped.
   `stock` = every category's average stock, sale qty and value in the latest
   closed month, all stores, this year's columns — the Plan check's stock cover. */
router.get('/month-plan-retail-dash-l3m', RD_PERM, asyncHandler(async (_req, res) => {
  const [rows, stock] = await Promise.all([
    sf.query(`${L3M_BASE}, seg AS (
      SELECT k.MAJ_CAT, COALESCE(p.SEG, mm.SEG) AS SEG, COALESCE(p.DIV, mm.DIV) AS DIV FROM
        (SELECT DISTINCT MAJ_CAT FROM b) k
        LEFT JOIN (SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV) AS DIV FROM ${DIM_PRODUCT}
                    WHERE MAJ_CAT IS NOT NULL AND MAJ_CAT <> '' GROUP BY MAJ_CAT) p ON p.MAJ_CAT = k.MAJ_CAT
        LEFT JOIN (SELECT MAJOR_CATEGORY_DESCRIPTION AS MAJ_CAT, SEGMENT AS SEG, DIVISION AS "DIV"
                     FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
                    WHERE MAJOR_CATEGORY_DESCRIPTION IS NOT NULL AND MAJOR_CATEGORY_DESCRIPTION <> ''
                    GROUP BY 1, 2, 3
                  QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJOR_CATEGORY_DESCRIPTION
                                             ORDER BY COUNT(*) DESC, SEGMENT, DIVISION) = 1) mm
          ON mm.MAJ_CAT = k.MAJ_CAT
    )
    SELECT COALESCE(NULLIF(s.SEG, ''), '(NA)') AS SEG, COALESCE(NULLIF(s.DIV, ''), '(NA)') AS DIV, x.MAJ_CAT,
           TO_CHAR(x.MONTH_DATE, 'YYYY-MM') AS MONTH, MAX(x.STK_OK) AS STK_OK,
           SUM(x.AV) AS ACT_V, SUM(x.LV) AS LY_V, SUM(x.AQ) AS ACT_Q, SUM(x.LQ) AS LY_Q,
           SUM(x.AK) AS ACT_STK_Q, SUM(x.LK) AS LY_STK_Q,
           SUM(x.AV * x.L2L) AS ACT_V_L2L, SUM(x.LV * x.L2L) AS LY_V_L2L,
           SUM(x.AQ * x.L2L) AS ACT_Q_L2L, SUM(x.LQ * x.L2L) AS LY_Q_L2L,
           SUM(x.AG * x.L2L) AS ACT_GM_L2L, SUM(x.LG * x.L2L) AS LY_GM_L2L,
           SUM(x.AK * x.LS) AS ACT_STK_Q_L2L, SUM(x.LK * x.LS) AS LY_STK_Q_L2L,
           SUM(x.AQ * x.LS) AS ACT_Q_L2L_S, SUM(x.LQ * x.LS) AS LY_Q_L2L_S
      FROM x LEFT JOIN seg s ON s.MAJ_CAT = x.MAJ_CAT
     GROUP BY 1, 2, 3, 4`),
    sf.query(`${L3M_BASE}
    SELECT b.MAJ_CAT, TO_CHAR(lm.MD, 'YYYY-MM') AS STK_MONTH,
           SUM(b.AK) AS STK_Q, SUM(b.AQ) AS SALE_Q, SUM(b.AV) AS SALE_V
      FROM b JOIN lm ON b.MONTH_DATE = lm.MD GROUP BY 1, 2`),
  ]);
  res.json({ rows: upperKeys(rows), stock: upperKeys(stock) });
}));

/* Store grain for the Store-wise L3M panel and the Plan check's store rows.
   `stores`  — store x month: actual vs LYSP value, qty, GM, stock (STK_OK months
               only) and how many categories sold, with the MIS store master's
               readable name, state and zone. L2L = the store had LYSP sale that month.
   `drivers` — per store, the 3 categories with the biggest same-store loss and
               the 3 with the biggest gain over the L2L months, with their stock.
   `stOp`    — opening date (the approved plan's ST_OP_DATE, else the MIS store
               master's ST_OP_DT) and closing date (ST_CL_DT, master only). */
router.get('/month-plan-retail-dash-l3m-store', RD_PERM, asyncHandler(async (_req, res) => {
  const [stores, drivers, stOp] = await Promise.all([
    sf.query(`${L3M_BASE}, sm AS (
      SELECT UPPER(ST_CD) AS ST_CD, MAX(COALESCE(NULLIF(ST_FULL_NM, ''), ST_NM)) AS ST_NM,
             MAX(STATE) AS STATE, MAX(ZONE) AS ZONE
        FROM ${MIS_STORE_MASTER} GROUP BY 1)
    SELECT x.ST_CD, TO_CHAR(x.MONTH_DATE, 'YYYY-MM') AS MONTH, MAX(x.L2L) AS L2L,
           MAX(sm.ST_NM) AS ST_NM, MAX(sm.STATE) AS STATE, MAX(sm.ZONE) AS ZONE,
           SUM(x.AV) AS ACT_V, SUM(x.LV) AS LY_V, SUM(x.AQ) AS ACT_Q, SUM(x.LQ) AS LY_Q,
           SUM(x.AG) AS ACT_GM, SUM(x.LG) AS LY_GM,
           SUM(x.AK * x.STK_OK) AS ACT_STK_Q, SUM(x.LK * x.STK_OK) AS LY_STK_Q,
           SUM(x.AQ * x.STK_OK) AS ACT_Q_S, SUM(x.LQ * x.STK_OK) AS LY_Q_S,
           COUNT(DISTINCT IFF(x.AV > 0, x.MAJ_CAT, NULL)) AS CATS_TY,
           COUNT(DISTINCT IFF(x.LV > 0, x.MAJ_CAT, NULL)) AS CATS_LY
      FROM x LEFT JOIN sm ON sm.ST_CD = UPPER(x.ST_CD)
     GROUP BY 1, 2`),
    sf.query(`${L3M_BASE}, d AS (
      SELECT ST_CD, MAJ_CAT, SUM(AV * L2L) - SUM(LV * L2L) AS DELTA_V,
             SUM(AK * LS) AS ACT_STK_Q, SUM(LK * LS) AS LY_STK_Q
        FROM x GROUP BY 1, 2)
    SELECT ST_CD, MAJ_CAT, DELTA_V, ACT_STK_Q, LY_STK_Q, IFF(DELTA_V < 0, 'DOWN', 'UP') AS DIR,
           ROW_NUMBER() OVER (PARTITION BY ST_CD, DELTA_V < 0 ORDER BY ABS(DELTA_V) DESC) AS RNK
      FROM d WHERE DELTA_V <> 0
    QUALIFY RNK <= 3`),
    sf.query(`
    WITH pl AS (SELECT ST_CD, MAX(ST_OP_DATE) AS OP FROM ${T('MONTH_PLAN_APPROVED')} GROUP BY 1),
    sm AS (SELECT UPPER(ST_CD) AS ST_CD, MAX(ST_OP_DT) AS OP, MAX(ST_CL_DT) AS CL
             FROM ${MIS_STORE_MASTER} GROUP BY 1)
    SELECT COALESCE(pl.ST_CD, sm.ST_CD) AS ST_CD, TO_CHAR(COALESCE(pl.OP, sm.OP), 'YYYY-MM-DD') AS OP_DT,
           TO_CHAR(sm.CL, 'YYYY-MM-DD') AS CL_DT,
           IFF(pl.OP IS NOT NULL, 'PLAN', IFF(sm.OP IS NOT NULL, 'MASTER', NULL)) AS OP_SRC
      FROM pl FULL OUTER JOIN sm ON sm.ST_CD = UPPER(pl.ST_CD)
     WHERE COALESCE(pl.OP, sm.OP, sm.CL) IS NOT NULL`),
  ]);
  res.json({ stores: upperKeys(stores), drivers: upperKeys(drivers), stOp: upperKeys(stOp) });
}));

/* One category, every store: same-store (L2L months) and all-month actual vs
   LYSP, stock in the usable months, and stock in the latest month (STK_NOW).
   Asked per category because the page shows one at a time — the whole store x
   category grid is ~1,200 categories x ~450 stores. */
router.get('/month-plan-retail-dash-l3m-stcat', RD_PERM, asyncHandler(async (req, res) => {
  const cat = String(req.query.cat || '').trim().slice(0, 200);
  if (!cat) return res.status(400).json({ error: 'cat is required' });
  const rows = await sf.query(`${L3M_BASE}
    SELECT x.ST_CD,
           SUM(x.AV * x.L2L) AS ACT_V_L2L, SUM(x.LV * x.L2L) AS LY_V_L2L,
           SUM(x.AQ * x.L2L) AS ACT_Q_L2L, SUM(x.LQ * x.L2L) AS LY_Q_L2L,
           SUM(x.AK * x.LS) AS ACT_STK_Q, SUM(x.LK * x.LS) AS LY_STK_Q,
           SUM(x.AQ * x.LS) AS ACT_Q_S, SUM(x.LQ * x.LS) AS LY_Q_S,
           SUM(IFF(x.MONTH_DATE = lm.MD, x.AK, 0)) AS STK_NOW,
           SUM(x.AV) AS ACT_V, SUM(x.LV) AS LY_V, SUM(x.AQ) AS ACT_Q, SUM(x.LQ) AS LY_Q
      FROM x CROSS JOIN lm
     WHERE x.MAJ_CAT = @cat
     GROUP BY 1
    HAVING SUM(x.AV) <> 0 OR SUM(x.LV) <> 0 OR SUM(IFF(x.MONTH_DATE = lm.MD, x.AK, 0)) <> 0`, { cat });
  res.json({ cat, rows: upperKeys(rows) });
}));

/* ── GET /schema-check — this module's own R-1 check (ADDITIVE) ──────────────
   /api/aks-upload/schema-check reports all 19 Sale Plan tables as SKIPPED,
   correctly: they are MODE.DERIVED and have no Bronze ancestor to compare. So
   the medallion check for this module lives here instead: for every registered
   table, does it exist in the LAYER aksRegistry.saleplan.js claims, and does it
   carry every key column the assertion needs?

   This is the command db-scripts/212 tells you to run after applying it.
   ------------------------------------------------------------------------- */
router.get('/schema-check', ANY_PLAN, asyncHandler(async (req, res) => {
  const results = [];
  for (const [logical, meta] of Object.entries(module.exports.TABLES || {})) {
    const s = specOf(logical);
    const schema = LAYER_SCHEMA[s.layer];
    const cols = await sf.columnsOf(schema, s.table).catch(() => []);
    const problems = [];
    if (!cols.length) {
      problems.push(`${schema}.${s.table} missing — apply db-scripts/210, 211 and 212`);
    } else {
      const have = new Set(cols.map(c => c.COLUMN_NAME.toUpperCase()));
      for (const k of s.key.map(x => x.toUpperCase())) {
        if (!have.has(k)) problems.push(`key column ${k} missing from ${s.table}`);
      }
    }
    results.push({
      table: logical, layer: s.layer, object: `${s.layer}.${s.table}`,
      key: s.key, columns: cols.length,
      status: problems.length ? 'FAIL' : 'PASS',
      ...(problems.length ? { problems } : {}),
    });
  }
  const fail = results.filter(r => r.status === 'FAIL').length;
  res.json({
    ok: fail === 0,
    summary: { total: results.length, pass: results.length - fail, fail },
    results,
  });
}));

/* ============================================================================
   ENDPOINT LEDGER
   ============================================================================
   Plan sheet 05 scopes this module at 113 of saleplan.js's 299 router
   registrations. EIGHT of those 113 are dead — they sit inside
   `BEGIN_REMOVED_*_v1` block comments, the pre-ml-engine originals kept for
   reference:
     month-plan-agg, month-plan-export, month-plan-save, month-plan-save-rows,
     month-plan-stage, month-plan-export-rows, week-plan-save-rows,
     week-plan-stage
   Each has a LIVE registration on the same path immediately above it, which is
   the one ported here. So the real number is 105, and 105 are registered below.

   The count is ASSERTED, not asserted-in-a-comment: if a route is added or
   dropped without updating EXPECTED, require() of this module throws at boot.
   A silently-drifting endpoint count is how a page ends up 404ing in UAT.
   ------------------------------------------------------------------------- */
// 105 -> 107 on 2026-09-04: saleplan.js gained `GET /month-plan-result-pivot` and
// `GET /week-plan-result-pivot` (the server-side pivot that replaced the browser
// folding 100k rows itself), and both were mirrored here. A genuine port on both
// sides, so the ported count moves — unlike /day-ref-data/distinct, which was
// mirror-only and went to ADDITIVE instead. See build status §10 and §11.
//
// 107 -> 108 on 2026-09-11: `GET /month-plan-day-wise-pivot`. The 2026-09-04
// change server-side-pivoted Month and Week Plan Saved but left Day Wise Plan
// folding in the browser, which its new DAY column axis made untenable — Store
// Code x Category is 315,684 rows x 30 days. saleplan.js gained the identical
// route in the same change, so this is a port on both sides. See §12.
//
// 108 -> 109 on 2026-09-15: `GET /month-plan-day-wise-export-csv`. The .xlsx
// export now refuses a scope past Excel's 1,048,576-row sheet limit — measured,
// the writer stops making progress long before a whole 9.4M-row session — so
// there has to be a route that CAN produce the big ones. CSV needs no workbook,
// so it streams with flat memory and no ceiling. saleplan.js gained the
// identical route in the same change: a port on both sides, exactly like the
// day-wise-contribution-export-csv pair it is modelled on.
const EXPECTED_ENDPOINTS = 109;

// Endpoints that exist ONLY in the mirror and are not ported from saleplan.js,
// so they are excluded from the ported count. masterData.js does the same with
// /master-table-list and /upload-logs.
//   /day-ref-data/distinct and /month-ref-data/distinct — the Day Wise and Month
//     Wise ref grids' per-column filter lists. saleplan.js has no counterpart:
//     the MSSQL pages filtered client-side on the page they already held, which
//     cannot see the rest of the scope.
const ADDITIVE = new Set([
  //   /month-plan-vet-cont — Approve-time contribution vetting (db-scripts/448).
  //   MIRROR-ONLY. ADDITIVE, so EXPECTED_ENDPOINTS does NOT move — 2026-10-08.
  'GET /month-plan-vet-cont',
  'POST /month-plan-vet-cont',
  'GET /month-plan-vet-cont/stores',
  'POST /month-plan-vet-cont/stores-bulk',
  //   RAS month split preview for the STORE sheet export (2026-10-10).
  'POST /month-plan-vet-cont/split',
  'GET /schema-check',
  'GET /compute-guard',
  'GET /day-ref-data/distinct',
  'GET /month-ref-data/distinct',
  //   /month-ref-data/totals — Month Ref Data's totals row (24-Nov-2026). MIRROR-ONLY.
  'GET /month-ref-data/totals',
  //   /month-ref-data/final-lysp — Month Ref Data's Season Condition (read the
  //   seasons + saved condition / save it and fill FINAL_LYSP_*, db-scripts/444).
  //   MIRROR-ONLY: the FINAL columns exist on SLV_FCT_MTH_REF alone. ADDITIVE,
  //   so EXPECTED_ENDPOINTS does NOT move — added 2026-10-07.
  'GET /month-ref-data/final-lysp',
  'POST /month-ref-data/final-lysp',
  //   /month-plan-day-wise-sessions — the session list Day Wise Plan LIVE reads.
  //   MIRROR-ONLY, and not a port of anything: saleplan.js has no counterpart
  //   because the MSSQL page lists MONTH_PLAN_SAVE_LOG, which on this mirror is
  //   demonstrably the wrong list for an export page — 21 log rows against 12
  //   real day-wise sessions, 14 of the logged ones with no day-wise data and 5
  //   real ones missing from the log entirely, including the only twelve-month
  //   session. This route groups GLD_MONTH_PLAN_DAY_WISE itself instead, which
  //   also lets it return WITH_VALUES — the column that tells a full session
  //   apart from a full-but-all-NULL one. ADDITIVE, so EXPECTED_ENDPOINTS does
  //   NOT move — added 2026-09-21.
  'GET /month-plan-day-wise-sessions',
  //   /month-plan-approved-groups - the approved month plan as generate
  //   scopes, so Day Wise Plan Live can distribute what Month Plan Live shows
  //   without a third copy of the resolution rule. MIRROR-ONLY: the approval
  //   table is AKS_OPS and the live module has no twin. ADDITIVE, so
  //   EXPECTED_ENDPOINTS does NOT move - added 2026-09-22.
  'GET /month-plan-approved-groups',
  //   /month-plan-day-wise-dims - the six filter lists Day Wise Plan LIVE
  //   offers (State, Store, Segment, Division, Sub Division, Category), as two
  //   distinct lists in one call. MIRROR-ONLY and not a port: saleplan.js has
  //   no counterpart because the MSSQL page has no such toolbar, and the STATE
  //   half of it is derived from VW_DIM_STORE_PLANNING, which is a Snowflake
  //   view. ADDITIVE, so EXPECTED_ENDPOINTS does NOT move - added 2026-09-21.
  'GET /month-plan-day-wise-dims',
  //   /month-plan-day-wise-grouped — the same dynamic GROUP BY, on Day Wise Plan
  //   LIVE's grid: pick the dimensions, get the day rows rolled up to them.
  //   MIRROR-ONLY for the same reasons as the two above — saleplan.js has no
  //   counterpart because the MSSQL page has no such surface, and the roll-up
  //   can group by STATE / STORE REV STATUS / LYSP DATE, which are derived from
  //   Snowflake views at read time. ADDITIVE, so EXPECTED_ENDPOINTS does NOT
  //   move — added 2026-09-22.
  'GET /month-plan-day-wise-grouped',
  //   The WEEK WISE family - the day-wise plan summed to fiscal weeks
  //   (db-scripts/390) and the page that reads it. MIRROR-ONLY and not a port:
  //   saleplan.js has no counterpart, there is no dbo.MONTH_PLAN_WEEK_WISE to
  //   mirror, and the roll-up exists because the day grain is 7x too large to
  //   hand over for a whole state. NOT the Weekly Plan module, which computes its
  //   own plan from weekly reference data and already has its routes above.
  //   ADDITIVE, so EXPECTED_ENDPOINTS does NOT move - added 2026-09-22.
  'POST /month-plan-week-wise-generate',
  'GET /month-plan-week-wise-live',
  'GET /month-plan-week-wise-sessions',
  'GET /month-plan-week-wise-dims',
  'GET /month-plan-week-wise',
  'GET /month-plan-week-wise-col-values',
  'GET /month-plan-week-wise-grouped',
  'GET /month-plan-week-wise-export',
  'GET /month-plan-week-wise-export-csv',
  //   /month-ref-data/grouped — the Month Ref grid's dynamic GROUP BY (pick the
  //     dimensions, get the rows rolled up to them). MIRROR-ONLY for the same
  //     reason as the two above: saleplan.js has no counterpart, the MSSQL page
  //     has no grouping surface, and the roll-up leans on SEG/DIV/SUB_DIV, which
  //     only the mirror's grid joins in. ADDITIVE, so EXPECTED_ENDPOINTS does
  //     NOT move — added 2026-09-10.
  'GET /month-ref-data/grouped',
  //   /day-ref-data/grouped — the same dynamic GROUP BY on the Day Ref grid.
  //     MIRROR-ONLY like /month-ref-data/grouped. ADDITIVE — added 2026-10-13.
  'GET /day-ref-data/grouped',
  //   /day-ref-data-export — the displayed Day Ref view as .xlsx. MIRROR-ONLY
  //     like /day-ref-data/grouped. ADDITIVE — added 2026-10-15.
  'GET /day-ref-data-export',
  //   /day-ref-data/pivot (+ -meta, -export) — the Day Ref rows pivoted
  //     months-across. MIRROR-ONLY like /grouped above. ADDITIVE — added 2026-11-03.
  'GET /day-ref-data/pivot-meta',
  'GET /day-ref-data/pivot',
  'GET /day-ref-data/pivot-export',
  //   /day-wise-contribution/pivot (+ -meta, -export) — the saved contribution
  //     pivoted months-across. MIRROR-ONLY. ADDITIVE — added 2026-11-03.
  //   /month-plan-day-wise-level-export — By Store / By Seg / Custom as .xlsx with
  //     a subtotal per level. MIRROR-ONLY. ADDITIVE — added 2026-11-03.
  'GET /month-plan-day-wise-level-export',
  'GET /day-wise-contribution/pivot-meta',
  'GET /day-wise-contribution/pivot',
  'GET /day-wise-contribution/pivot-export',
  //   /month-ref-data/pivot (+ -export) — the same rows pivoted months-across.
  //     MIRROR-ONLY like /grouped above. ADDITIVE — added 2026-10-07.
  'GET /month-ref-data/pivot',
  'GET /month-ref-data/pivot-export',
  'GET /month-ref-data/pivot-export-csv',
  //   The Vetting Environment (db-scripts/335, 336). MIRROR-ONLY: saleplan.js
  //   has no counterpart and is not getting one — the MSSQL page has no vetting
  //   surface, and the workflow's whole point is to govern which SNOWFLAKE
  //   session AKS_SILVER.V_AKS_TRF_SALE_QTY reads. So these are ADDITIVE and
  //   EXPECTED_ENDPOINTS does NOT move. Getting that backwards throws at
  //   require() time and takes down every AKS page, not just this one.
  'GET /month-plan-vet-rules',
  'GET /month-plan-vet-health',
  'GET /month-plan-vet-exceptions',
  'GET /month-plan-vet-grid',
  'GET /month-plan-vet-preview',
  'GET /month-plan-vet',
  'POST /month-plan-vet',
  'DELETE /month-plan-vet',
  'GET /month-plan-vet-template',
  'POST /month-plan-vet-upload',
  'GET /month-plan-vet-audit',
  'POST /month-plan-vet-review',
  'POST /month-plan-vet-publish',
  'GET /mtf-sale-qty-coverage',
  'POST /mtf-sale-qty-from-plan',
  'DELETE /mtf-sale-qty-from-plan',
  //   Month approval (db-scripts/360, 361). MIRROR-ONLY for the same reason as
  //   the vetting block above: AKS_OPS.MONTH_PLAN_APPROVAL is a Snowflake table
  //   with no dbo.* ancestor, and the MSSQL Month Plan Live resolves months by
  //   save date alone. ADDITIVE, so EXPECTED_ENDPOINTS does NOT move — added
  //   2026-09-14.
  'GET /month-plan-approval',
  'POST /month-plan-approval',
  'DELETE /month-plan-approval',
  //   Delete-confirm impact for an approved session (db-scripts/582). ADDITIVE — 2026-11-25.
  'GET /month-plan-delete-impact',
  //   Approval history by month, all sessions (db-scripts/582). ADDITIVE — 2026-11-25.
  'GET /month-plan-approval-history',
  //   Retail Sale Dashboard — SSG vs CO by month + L3M momentum. MIRROR-ONLY:
  //   reads GLD_MONTH_PLAN_APPROVED, which has no MSSQL twin. ADDITIVE — 2026-10-13.
  'GET /month-plan-retail-dash',
  'GET /month-plan-retail-dash-l3m',
  //   Store-wise L3M + one category by store, for the same dashboard. ADDITIVE — 2026-10-15.
  'GET /month-plan-retail-dash-l3m-store',
  'GET /month-plan-retail-dash-l3m-stcat',
  //   Day Wise Plan Live AVERAGE_ columns (db-scripts/487). MIRROR-ONLY: writes
  //   GLD_MONTH_PLAN_DAY_WISE_LIVE, which has no MSSQL twin. ADDITIVE — 2026-10-16.
  'POST /month-plan-day-wise-live-averages',
  //   Background Generate's status poll (POST ...-generate with async:true).
  //   MIRROR-ONLY. ADDITIVE — 2026-11-12.
  'GET /month-plan-day-wise-generate-job/:id',
  //   Background Day Wise export, detail or pivot (Day Wise Plan Live): start /
  //   progress / download / cancel. MIRROR-ONLY. ADDITIVE — 2026-11-12.
  'POST /month-plan-day-wise-export-job',
  'GET /month-plan-day-wise-export-job/:id',
  'GET /month-plan-day-wise-export-job/:id/download',
  'DELETE /month-plan-day-wise-export-job/:id',
  //   Background Month Plan Saved / Live detail export, on the same job
  //   machinery. MIRROR-ONLY. ADDITIVE — 2026-11-16.
  'POST /month-plan-result-export-job',
  'GET /month-plan-result-export-job/:id',
  'GET /month-plan-result-export-job/:id/download',
  'DELETE /month-plan-result-export-job/:id',
  //   Column totals under the headers on Day Wise Plan Live. ADDITIVE — 2026-10-16.
  'GET /month-plan-day-wise-totals',
  //   Day Wise Saved Plan: approve / remove a session's day rows in Day Wise Plan
  //   Live. MIRROR-ONLY (the LIVE table has no MSSQL twin). ADDITIVE — 2026-10-17.
  'POST /month-plan-day-wise-live-approve',
  'DELETE /month-plan-day-wise-live-approve',
  //   The Day Wise pivot as CSV, beside its .xlsx. ADDITIVE — 2026-10-23.
  'GET /month-plan-day-wise-pivot-export-csv',
  //   Day Wise Contribution Generate as a background job (Cloudflare 524 on a
  //   whole FY). MIRROR-ONLY. ADDITIVE — 2026-11-20.
  'GET /day-wise-contribution-generate-job/:id',
  //   Compute Averages as a background job, same reason. ADDITIVE — 2026-11-20.
  'GET /month-plan-day-wise-live-averages-job/:id',
]);

function countRegistered() {
  const seen = new Set();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) {
      if (layer.route.methods[m]) seen.add(`${m.toUpperCase()} ${layer.route.path}`);
    }
  }
  return seen;
}

const REGISTERED = countRegistered();
const PORTED = [...REGISTERED].filter(e => !ADDITIVE.has(e));
if (PORTED.length !== EXPECTED_ENDPOINTS) {
  throw new Error(
    `akash/salePlan.js registers ${PORTED.length} ported endpoints but EXPECTED_ENDPOINTS is ` +
    `${EXPECTED_ENDPOINTS}. Plan sheet 05 scopes this module at 115 registrations in ` +
    `saleplan.js, of which 8 are dead BEGIN_REMOVED blocks — 107 live. If you deliberately ` +
    `added or removed a route, update EXPECTED_ENDPOINTS and say so in the build status doc; ` +
    `do not let the count drift.\nRegistered:\n  ` +
    [...REGISTERED].sort().join('\n  '));
}

module.exports = router;
// The literal escaper, so test_vet_floor_route.js checks the one every query here uses.
module.exports.esc = esc;
// Month Plan Live vetting helpers, for test/vetContFlow.test.js.
module.exports._vetCont = { vcPlanTable, resultFq, MONTH_RESULT_CFG, monthResultGroupedSelect, vetMetricOk, vetLog,
  setVetViewReady: v => { vetViewReady = !!v; vetViewProbedAt = Date.now(); } };
module.exports.ENDPOINTS = PORTED.sort();
/* the pivot .xlsx / .csv writers, reused by Store Day Wise Live's pivot (storeDayWiseLive.js) */
module.exports.pivotStreams = { streamPivotExport, streamPivotCsv };
// Shared with varRef.js (Variant Ref Data), which serves the same grid shape
// over SLV_FCT_VAR_REF. Same _exportActive slot counter, so exports in both
// routers share one MAX_EXPORTS budget.
module.exports.refGridHelpers = {
  makeGridFilters, mergeWhere, parseDwcFilters, parseMulti, inList, esc,
  streamPivotExport, busy, holdExportSlot, FISCAL_MONTH_ORD, ANY_PLAN,
  streamPivotCsv, refFyMonthsClause,
};
module.exports.ADDITIVE_ENDPOINTS = [...ADDITIVE];
module.exports.TABLES = Object.fromEntries(
  promote.listTables()
    .filter(n => { try { return !!promote.spec(n).layer && promote.spec(n)._module === 'saleplan'; } catch { return false; } })
    .map(n => { const s = specOf(n); return [n, { layer: s.layer, table: s.table, key: s.key }]; }));
