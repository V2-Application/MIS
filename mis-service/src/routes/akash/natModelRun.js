'use strict';
/* ============================================================================
   akash/natModelRun.js — NAT MODEL STUDIO : named runs over the STATE x MAJ_CAT
   plane, materialised and exportable.
   ----------------------------------------------------------------------------
   Mounted at /api/aks-nat-model. Reads Snowflake DIRECTLY; it does not proxy to
   ml-engine.

   WHY THIS READS AND DOES NOT BUILD
   Building the plane is a period-scoped DELETE + INSERT ... SELECT that lives in
   ml-engine (POST /aks/state-majcat-model/build, db-scripts/326). Duplicating
   that here would give the same table two writers with two copies of the
   allocation logic, and the copies would drift. So the CLIENT orchestrates:
   build the plane through the existing endpoint if it needs building, then start
   a studio run. This file only ever reads the plane and materialises a sheet
   from it — and refuses with a 409 that says so if the plane is empty.

   WHAT A RUN IS
   One row in AKS_OPS.NAT_MODEL_RUN carrying the planner's NAME, plus one
   materialised AKS_OPS.NAT_MODEL_RESULT_<RUN_ID> holding the wide sheet exactly
   as exported. The plane itself keys on PERIOD only and is overwritten by the
   next build, so the per-run table is the only thing that makes two named runs
   independently readable. See db-scripts/345.

   THE SOURCE IS THE BUILT TABLE, NOT THE BUILD VIEW, and that is deliberate.
   VW_SP_STATE_MAJCAT_MODEL_BUILD recomputes live from GOLD.V_GND_PLAN_BASE, so
   reading it would give a named run a different answer every time the warehouse
   moved and BUILT_AT would always be CURRENT_TIMESTAMP(). A named run has to be
   a frozen answer, so it reads SLV_SP_STATE_MAJCAT_MODEL.

   ONE CONSEQUENCE OF THAT, MEASURED: the build view emits SUB_DIV, N_STORES and
   FY_YEAR but the TABLE HAS NO SUCH COLUMNS (db-scripts/323's DDL), and the
   engine's INSERT is name-matched against the target, so those three are
   computed and silently dropped on every build. NEW_SUB_DIV carries the
   sub-division value, which is why nothing is actually lost — but do not add
   SUB_DIV / N_STORES / FY_YEAR to the column list below expecting them to
   resolve. They will not, and the CTAS will fail on an unknown identifier.
   ========================================================================== */

const express = require('express');
const crypto  = require('crypto');

const router = express.Router();

const sf = require('../../db/snowflake');
/* Heavy statements here (a run's CTAS and the per-level export queries) scan the
   full plane and ran on the default AKS_WH_XS, where interactive screens queued
   behind them (164 s on 24-Sep) and some died at XS's 300 s limit.
   They go to the engine warehouse, as articlePlan.js / natModelVerticleDay.js do. */
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const { requirePermission }       = require('../../middleware/rbac');
const D = require('./natModelDefs');
const DOCS = require('./natModelColumnDocs');
const MasterDims = require('./natModelMasterDims');
const Bands = require('./natModelBands');
const MRefs = require('./natModelMeasureRefs');
const BaseGrain = require('./natModelBaseGrain');

/* ONE coarse permission, the same one the planes use. db-scripts/322 seeds only
   aks_state_ssn:view, and the existing build endpoints already run a WRITE under
   it — so introducing an :export or :manage action here would either be
   unseeded (locking every user out of the new page) or need an RBAC migration
   that is not this change's business. Split it when the RBAC seed lands. */
const PERM = 'aks_state_ssn:view';

router.use(requireAuth);

/* ── The master-table dimensions, refreshed before ANY handler runs ──────────
   Every endpoint here either resolves a grain or describes one, and a grain may
   name a dimension discovered from a master table — so the registry has to be
   current before the first line of a handler, not only on /shapes. One cached
   probe covers the request; a cold cache costs two small queries against a
   few-hundred-row table. AFTER requireAuth, so an unauthenticated caller cannot make the
   service talk to the warehouse.

   A FAILURE DOES NOT FAIL THE REQUEST. Discovery is an enrichment: if the probe
   throws, the plane's own grain columns still work, and a saved definition naming
   a discovered dimension fails loudly in the grain validator rather than the whole
   page going dark because the warehouse blinked. */
router.use((_req, _res, next) => {
  /* Both registries, in parallel: a request can name a discovered grain column, a
     user-defined band, or both, and neither can be resolved from a stale list. */
  Promise.all([
    MasterDims.ensureMasterDims().catch(() => {}),
    Bands.ensureBands().catch(() => {}),
  ]).then(() => next(), () => next());
});

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ── Identifiers, and why they are safe to interpolate ────────────────────── */
const T_PLANE   = D.T_PLANE;
const T_NAT_DIM = D.T_NAT_DIM;
const T_PERIODS = `${sf.SCHEMA.SILVER}.SLV_STATE_SSN_PERIOD_DEF`;
const T_RUN_LOG = `${sf.SCHEMA.OPS}.NAT_MODEL_RUN`;
const T_DEF     = `${sf.SCHEMA.OPS}.NAT_MODEL_DEF`;
const RESULT_SCHEMA = sf.SCHEMA.OPS;

const NAT_RUN_KEEP  = Number(process.env.AKS_NAT_MODEL_RUN_KEEP || 8);
/* ── HOW MUCH OF A SHEET THE GRID GETS ───────────────────────────────────────
   500 meant the grid held a SLICE and quietly behaved as though it held the
   sheet: its column filter offered only the values in those 500 rows, its sort
   ordered only those, and nothing on screen said so — a value missing from the
   filter read as "this sheet has none of those" rather than "you have not
   loaded that far".

   RAISED SO A REAL SHEET ARRIVES WHOLE. The runs this page produces are 4k-26k
   rows; at that size the honest thing is to send all of them and let the grid
   page, filter and sort over the real population. Rows travel as ARRAYS in
   column order (see the preview header), which is what keeps that affordable.

   IT IS STILL A CEILING, not a promise. Past it the response is truncated and
   the page says "showing the first N — export for all of them", which is true
   and visible rather than inferred. */
const PREVIEW_MAX   = 50000;
const XLSX_MAX_ROWS = Number(process.env.AKS_NAT_MODEL_XLSX_MAX_ROWS || 150000);

/* A run id is generated here and never taken from user input — that, plus the
   isRunId gate on every path that reads one back, is what makes it safe to
   interpolate into a table name. Same contract as articlePlan.js. */
const newRunId     = () => crypto.randomBytes(8).toString('hex');
const isRunId      = v => typeof v === 'string' && /^[0-9a-f]{12,32}$/.test(v);
const runTableName = runId => `NAT_MODEL_RESULT_${runId}`;

/* PERIOD is the plane's DELETE scope, so it is normalised to exactly the shape
   stateSsnModel.js uses. An unnormalised 'jul-sep 2026' would look up as a
   different period and report the plane empty when it is not. */
const normPeriod = v => String(v || '').toUpperCase()
  .replace(/[^A-Z0-9 \-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);

/* Dates out of the driver are Date objects; both exports and the preview go
   through this so a CSV and an .xlsx can never disagree on a date. SheetJS
   would otherwise compute an Excel serial in LOCAL time, and IST turned
   2017-02-03 into 42769.4584. */
function isoDate(v) {
  if (!(v instanceof Date)) return v;
  return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-`
       + `${String(v.getUTCDate()).padStart(2, '0')}`;
}

/* The model vocabulary — bands, levels, reference blocks and the SQL a
   (band, level) pair becomes — lives in natModelDefs.js. It moved out when the
   four hardcoded types became user-definable (db-scripts/346): this file is
   transport, that file is the model, and keeping them apart is what lets the SQL
   be tested without a warehouse or an HTTP layer. */

/* ── Stored model definitions ────────────────────────────────────────────────
   The user-created half of the type list (db-scripts/346). Read on every request
   that needs to resolve a def rather than cached: the list is small, it is shared
   between planners, and a stale cache would offer a definition someone else has
   just deactivated. */
/* ── A COLUMN ADDED BY A MIGRATION IS OPTIONAL UNTIL THAT MIGRATION IS APPLIED ──
   Naming a column the warehouse does not have fails the WHOLE query, and this
   query is where every model type comes from. So adding MEASURE_REFS (db-scripts
   /372) to the select list did not degrade the new feature when the script had
   not been run — it emptied the type dropdown outright, and the page went to
   "pick a model type to continue" with nothing to pick.

   That is the same class of failure this function already guards against for the
   TABLE, and a column added to it is owed the same care. Probed by trying the
   full list and remembering the answer, rather than reading INFORMATION_SCHEMA:
   the fallback path is the migration's own error, so there is no second source of
   truth to keep in step.

   A "MISSING" ANSWER EXPIRES; A "PRESENT" ONE DOES NOT. A column cannot be added
   and then un-added, so once the full select works it always will. The other
   direction is temporary by definition — someone is about to run the script — and
   latching `false` for the life of the process would mean the service kept
   ignoring the column until the next restart, which is a restart nobody would
   know to perform. So the negative is retried on a timer and the whole thing
   heals itself a few minutes after db-scripts/372 is applied. */
const MEASURE_REF_COL_TTL = 5 * 60 * 1000;
let hasMeasureRefsCol = null;   // null = not yet known
let measureRefsColAt  = 0;      // when that answer was last decided
const DEF_COLS_BASE = 'DEF_ID, DEF_NAME, NOTE, BAND, LEVEL_ID, GRAIN, FILTERS, REF_SLOTS, '
                    + 'MONTH_BLOCKS, SOURCE, DRIVER, IS_ACTIVE, CREATED_BY, CREATED_AT';
/* ── AND THE SAME AGAIN FOR db-scripts/384's TWO COLUMNS ─────────────────────
   A SECOND LATCH RATHER THAN ONE SHARED FLAG, and the distinction matters:
   MEASURE_REFS is already there on every installation while FY_YEAR / FY_MONTHS
   are not, so a single flag would drop the references too for the five minutes
   between a failed probe and its retry — losing a working feature to announce a
   missing one. Each optional group is asked for, and given up, on its own. */
const DEF_MONTHS_COL_TTL = 5 * 60 * 1000;
let hasDefMonthsCol = null;
let defMonthsColAt  = 0;
const setDefMonthsCol = (v) => { hasDefMonthsCol = v; defMonthsColAt = Date.now(); };
const tryDefMonthsCol = () => hasDefMonthsCol !== false
  || (Date.now() - defMonthsColAt) > DEF_MONTHS_COL_TTL;

/* ── AND A THIRD FOR db-scripts/385's AUTO_MODEL_FIX ─────────────────────────
   Its own latch for the same reason 384 has one rather than sharing 372's: the
   three migrations are applied independently, and one flag would give up a
   column that IS there in order to report one that is not. */
const DEF_AUTOFIX_COL_TTL = 5 * 60 * 1000;
let hasDefAutoFixCol = null;
let defAutoFixColAt  = 0;
const setDefAutoFixCol = (v) => { hasDefAutoFixCol = v; defAutoFixColAt = Date.now(); };
const tryDefAutoFixCol = () => hasDefAutoFixCol !== false
  || (Date.now() - defAutoFixColAt) > DEF_AUTOFIX_COL_TTL;

const defSelect = (withRefs, withMonths, withFix) =>
  `SELECT ${DEF_COLS_BASE}${withRefs ? ', MEASURE_REFS' : ''}`
  + `${withMonths ? ', FY_YEAR, FY_MONTHS' : ''}`
  + `${withFix ? ', AUTO_MODEL_FIX' : ''} FROM ${T_DEF}`;
const setMeasureRefsCol = (v) => { hasMeasureRefsCol = v; measureRefsColAt = Date.now(); };
/* Ask for the column unless we recently learned it is not there. */
const tryMeasureRefsCol = () => hasMeasureRefsCol !== false
  || (Date.now() - measureRefsColAt) > MEASURE_REF_COL_TTL;

async function storedDefs({ includeInactive = false } = {}) {
  const tail = `${includeInactive ? '' : ' WHERE IS_ACTIVE'} ORDER BY CREATED_AT DESC`;
  const optimistic = tryMeasureRefsCol();
  const wantMonths = tryDefMonthsCol();
  const wantFix    = tryDefAutoFixCol();
  let rows = [];
  try {
    rows = await sf.query(defSelect(optimistic, wantMonths, wantFix) + tail);
    if (optimistic) setMeasureRefsCol(true);
    if (wantMonths) setDefMonthsCol(true);
    if (wantFix) setDefAutoFixCol(true);
  } catch (e) {
    /* THE NEWEST MIGRATION IS GIVEN UP FIRST. 384 is the one most likely to be
       unapplied, and dropping it alone keeps the references — which 372 already
       delivered — rather than falling all the way back and losing both. */
    /* 385 IS NEWER THAN 384, so it is the first thing given up — the rung
       above 384's, by the same argument that puts 384's above 372's. */
    if (wantFix) {
      try {
        rows = await sf.query(defSelect(optimistic, wantMonths, false) + tail);
        if (optimistic) setMeasureRefsCol(true);
        if (wantMonths) setDefMonthsCol(true);
        if (hasDefAutoFixCol !== false) {
          console.warn(`[aks-nat-model] ${T_DEF}.AUTO_MODEL_FIX missing `
                     + '(db-scripts/385 not applied) — model types load without their '
                     + 'AUTO-FIX rules, so the matrix starts empty on every reopen.');
        }
        setDefAutoFixCol(false);
        return shapeDefs(rows);
      } catch (_) { /* fall through: something older is missing too */ }
    }
    if (wantMonths) {
      try {
        rows = await sf.query(defSelect(optimistic, false, false) + tail);
        setDefAutoFixCol(false);
        if (optimistic) setMeasureRefsCol(true);
        if (hasDefMonthsCol !== false) {
          console.warn(`[aks-nat-model] ${T_DEF}.FY_YEAR / FY_MONTHS missing `
                     + '(db-scripts/384 not applied) — model types load without the '
                     + 'months they were built for, so the reference shortlist starts empty.');
        }
        setDefMonthsCol(false);
        return shapeDefs(rows);
      } catch (_) { /* fall through: something older is missing too */ }
    }
    /* Try once more WITHOUT the migration's column before giving up. If that
       works, the table is fine and only db-scripts/372 is missing — which must
       cost the default references and nothing else. */
    if (optimistic) {
      try {
        rows = await sf.query(defSelect(false, false, false) + tail);
        setDefAutoFixCol(false);
        /* Logged only on the transition, not on every retry — this path runs
           again every TTL until the script is applied, and a warning per read
           would bury the console. */
        if (hasMeasureRefsCol !== false) {
          console.warn(`[aks-nat-model] ${T_DEF}.MEASURE_REFS missing `
                     + '(db-scripts/372 not applied) — model types load without their '
                     + 'default measure references.');
        }
        setMeasureRefsCol(false);
        return shapeDefs(rows);
      } catch (_) { /* fall through: the table itself is unreadable */ }
    }
    /* db-scripts/346 not applied yet. Reported as "no user definitions" rather
       than as a failure — the four built-ins still work, which is exactly the
       state this module shipped in. */
    console.warn(`[aks-nat-model] ${T_DEF} unreadable (db-scripts/346 applied?): ${e.message}`);
    return [];
  }
  return shapeDefs(rows);
}

/* Whether the definition table has the migration's column, for the WRITE path.
   Reads the flag the select above sets, and probes with a cheap read when nothing
   has asked yet — so the first thing a fresh process does is never a failed
   INSERT. */
async function defHasMeasureRefs() {
  if (hasMeasureRefsCol === null) await storedDefs();
  return hasMeasureRefsCol === true;
}

/* The same question for db-scripts/384's columns, and the same reason: a fresh
   process must not learn that a column is missing by failing an INSERT. */
async function defHasMonths() {
  if (hasDefMonthsCol === null) await storedDefs();
  return hasDefMonthsCol === true;
}

/* The same question for db-scripts/385's column. */
async function defHasAutoFix() {
  if (hasDefAutoFixCol === null) await storedDefs();
  return hasDefAutoFixCol === true;
}

/* ── THE AUTO-FIX MATRIX A TYPE IS SAVED WITH (db-scripts/385) ───────────────
   Accepted from a request or read back from the table, through one validator, so
   what is stored and what is served cannot disagree about the shape.

   KEYS AND RULES, OR NOTHING. A matrix with no keys names no columns and a matrix
   with no rules decides nothing; either way there is nothing to apply, and NULL
   says that unambiguously where an empty object would have to be interpreted.

   A RULE MUST BE THE SHAPE THE RUN WILL ACCEPT: combinations of store values, and
   a reference per season. resolveRun applies exactly that test and drops anything
   else, so storing a looser shape here would let a matrix save cleanly, seed the
   page on reopen, and then produce no algo columns at all — the save reporting
   success for rules that can never run. The FIELDS INSIDE are still passed
   through: resolveRun owns what a combination and a weight mean, and a second
   opinion here would be a second place to update.

   The cap is the other thing enforced: the column is a VARIANT and a runaway
   payload belongs nowhere near it. */
const MAX_AUTOFIX_RULES = 500;
function normaliseAutoFix(v) {
  let o = v;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch (_) { return null; } }
  if (!o || typeof o !== 'object') return null;
  const keys = [...new Set((Array.isArray(o.keys) ? o.keys : [])
    .map(x => String(x || '').trim().toUpperCase()).filter(Boolean))];
  const rules = (Array.isArray(o.rules) ? o.rules : [])
    .filter(r => r && typeof r === 'object'
      && Array.isArray(r.combos) && r.combos.length
      && r.bySsn && typeof r.bySsn === 'object' && Object.keys(r.bySsn).length)
    .slice(0, MAX_AUTOFIX_RULES);
  if (!keys.length || !rules.length) return null;
  return { keys, rules };
}

/* The row-to-definition mapping, lifted out so both paths above share it. */
function shapeDefs(rows) {
  const parse = (v) => {
    try { return typeof v === 'string' ? JSON.parse(v) : (v || null); }
    catch (_) { return null; }
  };
  return rows
    /* A definition naming a band or level this build does not know about is
       SKIPPED, not served. It would otherwise sit in the dropdown and fail at
       run time — which is what happens if a definition outlives the code that
       understood it (a rolled-back deploy, say). */
    /* A definition must name a band this build knows AND resolve to a non-empty
       grain, from either GRAIN or LEVEL_ID. One that does not is SKIPPED rather
       than served: it would otherwise sit in the dropdown and fail at run time,
       which is what happens when a definition outlives the code that understood
       it (a rolled-back deploy, say). */
    .map(r => ({
      defId: r.DEF_ID, defName: r.DEF_NAME, note: r.NOTE || null,
      band: r.BAND, levelId: r.LEVEL_ID || null,
      /* WHICH SOURCE THIS TYPE READS (db-scripts/371). 'plane' is the aggregate
         the four built-ins read; 'base' is the store-grain V_GND_PLAN_BASE, where
         a store attribute is a column on the row and nothing has to be split.
         Rows written before 371 are backfilled to 'plane'. */
      source: String(r.SOURCE || 'plane').toLowerCase() === 'base' ? 'base' : 'plane',
      driver: r.DRIVER || null,
      grain: String(r.SOURCE || '').toLowerCase() === 'base'
        ? (parse(r.GRAIN) || []).map(x => String(x).trim().toUpperCase())
        : D.grainOf(r.LEVEL_ID, parse(r.GRAIN)),
      /* Kept for the check below, dropped before the definition is served. */
      askedGrain: (parse(r.GRAIN) || []).map(x => String(x).trim().toUpperCase()),
      monthBlocks: (parse(r.MONTH_BLOCKS) || []).filter(x => D.MONTH_BY_SLOT[x]),
      /* IDS ONLY, resolved against the live reference list at run time rather
         than copied. A reference owns its own months and can be corrected; a
         definition holding a snapshot of them would keep reading the old set
         and there would be no way to tell from either end. */
      measureRefIds: (parse(r.MEASURE_REFS) || [])
        .map(x => String(x || '').trim().toUpperCase()).filter(Boolean),
      /* THE MONTHS THIS TYPE WAS BUILT FOR (db-scripts/384). A DEFAULT, not a
         constraint: they seed the run setup when the type is chosen, and with it
         the reference shortlist — which offers the references about these months
         and the one either side. A run may tick different months without
         changing the type, exactly as it may untick a reference. NULL, or the
         column being absent, means month-agnostic and is the historical
         behaviour rather than an error. */
      fyYear: r.FY_YEAR ? String(r.FY_YEAR).trim() : null,
      fyMonths: (parse(r.FY_MONTHS) || [])
        .map(x => String(x || '').trim().toUpperCase())
        .filter(x => D.isFyMonth(x)),
      /* THE AUTO-FIX MATRIX (db-scripts/385), and the grain it was written
         against. Served whole; the KEY CHECK is below, with the grain check it
         belongs beside — a matrix keyed on columns this type no longer carries
         must not be seeded into the page, because every combination in it names
         values the new grain cannot produce. */
      autoModelFix: normaliseAutoFix(r.AUTO_MODEL_FIX),
      filters: parse(r.FILTERS), refSlots: parse(r.REF_SLOTS) || [],
      isActive: !!r.IS_ACTIVE, createdBy: r.CREATED_BY, createdAt: r.CREATED_AT,
      builtin: false,
    }))
    /* A STORED COLUMN THAT NO LONGER RESOLVES INVALIDATES THE DEFINITION, and
       this is the one place it can be caught. normaliseGrain DROPS what it does
       not recognise, so a definition naming a store-master dimension that has
       since stopped being one value per state would keep running — silently, at a
       coarser grain than its own name claims. 'By climate zone' quietly becoming
       'by maj-cat' is worse than the type disappearing from the dropdown. */
    .filter(d => {
      const known = d.source === 'base'
        ? (x) => !!BaseGrain.resolveCol(x)
        : (x) => !!D.GRAIN_BY_ID[x];
      const lost = d.askedGrain.filter(x => !known(x));
      if (lost.length) {
        console.warn(`[aks-nat-model] def ${d.defId} (${d.defName}) hidden: `
                   + `grain column(s) ${lost.join(', ')} no longer resolve`);
        return false;
      }
      /* A MATRIX WRITTEN AGAINST A DIFFERENT GRAIN IS DROPPED, not served. The
         page clears its rules whenever the store columns change, for the reason
         given there: a rule names a combination of values, and the combinations
         only exist against the columns they were written for. A stored matrix
         outlives that edit, so the same check has to happen here — and dropping
         the RULES is the whole cost, where dropping the definition over them
         would take the type out of the dropdown. */
      if (d.autoModelFix) {
        const grain = new Set(d.grain);
        const lost = d.autoModelFix.keys.filter(k => !grain.has(k));
        if (lost.length) {
          console.warn(`[aks-nat-model] def ${d.defId} (${d.defName}): AUTO-FIX rules `
                     + `dropped — keyed on ${lost.join(', ')}, which the grain no `
                     + 'longer carries');
          d.autoModelFix = null;
        }
      }
      /* A base type has no band — 371 dropped that NOT NULL for exactly this. */
      return (d.source === 'base' || D.NAT_BANDS[d.band]) && d.grain.length;
    })
    .map(({ askedGrain, ...d }) => d);
}

const newDefId = () => 'd' + crypto.randomBytes(6).toString('hex');

/* ── Run log ─────────────────────────────────────────────────────────────── */
/* ── COLUMNS NO ONE SEES ──────────────────────────────────────────────────────
   Still computed and still stored in the result table, but dropped from every
   view of a run — the grid, the report, CSV and every .xlsx sheet. Filtered in
   loadRun (the one place a stored run is read, so old runs lose it too) and again
   in addBandedSheet, because the coarser level sheets are rebuilt, not read.

   N_STORES (2026-09-25, on request): a coverage count nothing downstream reads —
   each reference's per-store figures divide by its own ST_COUNT instead. */
const HIDDEN_COLS = new Set(['N_STORES']);
const visibleCols = cols => cols.filter(c => !HIDDEN_COLS.has(c));

async function loadRun(runId) {
  if (!isRunId(runId)) return null;
  const r = await sf.query(
    `SELECT RUN_ID, RUN_NAME, DIM_TYPE, PERIOD, STATUS, COLS, COL_COUNT, ROW_COUNT,
            RESULT_TABLE, REF_SLOTS, CREATED_AT, CREATED_BY, DURATION_MS, ERROR,
            PLANE_BUILT_AT, DEF_ID, DEF_NAME, LEVEL_ID, GRAIN, SCOPE, SOURCE,
            MONTH_BLOCKS, MEASURE_FY_YEAR, MEASURE_FY_MONTH
       FROM ${T_RUN_LOG} WHERE RUN_ID = @rid`, { rid: runId });
  if (!r.length) return null;
  const row = r[0];
  const parse = v => {
    try { return typeof v === 'string' ? JSON.parse(v) : (v || []); }
    catch (_) { return []; }
  };
  /* REFERENCE BLOCKS IN NUMBERED ORDER, for runs stored before modelSql sorted
     them. Applied HERE, in the one place a stored run is read, so the preview
     grid and both export entry points — this router's and the ticketed twin in
     natModelRunExportFile.js — cannot disagree about which block is REF_1. */
  return { row, cols: visibleCols(D.orderRefBlocks(parse(row.COLS))), refSlots: parse(row.REF_SLOTS) };
}

/* In-memory stage, so a running job can say WHERE it is. The log table is the
   fallback, which is what keeps a mid-run service restart from 404ing. */
const runJobs = new Map();

/* Drop the result tables of every run past the newest NAT_RUN_KEEP. The LOG ROW
   SURVIVES and its RESULT_TABLE is nulled, so the saved-runs list can still show
   the run and its name and mark it not openable. Without this a ~50-column
   13k-row table would accumulate per click. */
async function pruneRunTables() {
  const olds = await sf.query(
    `SELECT RUN_ID, RESULT_TABLE FROM ${T_RUN_LOG}
      WHERE STATUS = 'done' AND RESULT_TABLE IS NOT NULL
      ORDER BY CREATED_AT DESC
      LIMIT 1000 OFFSET ${NAT_RUN_KEEP}`);
  for (const r of olds) {
    if (!isRunId(r.RUN_ID)) continue;
    try {
      await sf.query(`DROP TABLE IF EXISTS ${RESULT_SCHEMA}."${runTableName(r.RUN_ID)}"`);
      await sf.query(
        `UPDATE ${T_RUN_LOG} SET RESULT_TABLE = NULL WHERE RUN_ID = @rid`, { rid: r.RUN_ID });
    } catch (e) {
      console.warn(`[aks-nat-model] prune ${r.RUN_ID}: ${e.message}`);
    }
  }
}

/* ── HOW A DEFINITION DESCRIBES ITSELF ───────────────────────────────────────
   ONE implementation, for the same reason resolveRequest is one: /shapes labels
   the dropdown from this and /preview-count labels the run card from it, and two
   copies would eventually print one grain's name over another's numbers.

   A BASE TYPE IS DESCRIBED IN ITS OWN TERMS. It has no band, no preset level and
   not the plane's columns, so every plane-shaped lookup below is wrong for it —
   and `NAT_BANDS[null].label` does not return undefined, it THROWS. That took out
   the whole of /shapes when base types first landed; the fix was applied there and
   NOT here, so selecting a base type 500'd /preview-count instead, which is the
   same bug wearing a different endpoint. Hence one function, called from both. */
function describeDef(def, grain) {
  if (def.source === 'base') {
    /* grainOf would drop this grain outright: that registry knows the plane's
       columns, not ST_* / PR_* / B_*. */
    const cols = (grain || []).map(BaseGrain.resolveCol).filter(Boolean);
    const drv = BaseGrain.REF_BY_SLOT[def.driver]
             || BaseGrain.REF_BY_SLOT[BaseGrain.DEFAULT_DRIVER];
    return {
      grain: cols.map(c => c.id),
      bandLabel: `Store base · ${drv[2]}`,
      levelLabel: cols.map(c => c.label).join(' × ') || '(nothing selected)',
      rowsHint: null,
      /* 'derived' on the plane means "no STATE, so not a signed-off model". The
         base allocates down from the state whatever the grain, so the sheet is
         the model at every grain — but a grain without STATE still cannot be
         read back as a per-state model, which is what the flag warns about. */
      derived: !cols.some(c => c.id === 'B_STATE'),
      changesGrain: true,
    };
  }
  return {
    grain,
    bandLabel:  (D.NAT_BANDS[def.band] || {}).label || def.band || null,
    /* The preset's name when there is one, otherwise the columns themselves.
       A hand-picked grain has no preset id and must still be readable. */
    levelLabel: (def.levelId && D.NAT_LEVELS[def.levelId])
      ? D.NAT_LEVELS[def.levelId].label : D.grainLabel(grain),
    rowsHint: (def.levelId && D.NAT_LEVELS[def.levelId]) ? D.NAT_LEVELS[def.levelId].rows : null,
    /* Properties of the GRAIN, not of the definition, so a hand-picked column
       set is treated exactly like a preset with the same columns. */
    derived:      D.isDerivedGrain(grain),
    changesGrain: !D.isNativeGrain(grain),
  };
}

/* ── GET /shapes ─────────────────────────────────────────────────────────────
   The page's entire vocabulary: the two axes, the built-in types, the
   user-defined ones, the reference blocks, and which columns are empty by design.
   Served rather than hardcoded in the UI so the form cannot offer a combination
   this file has no SQL for.
   ------------------------------------------------------------------------- */
router.get('/shapes', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const [defs, measureRefs] = await Promise.all([storedDefs(), MRefs.ensureRefs()]);
  const decorate = (d) => {
    const grain = d.source === 'base' ? (d.grain || []) : D.grainOf(d.levelId, d.grain);
    return { ...d, ...describeDef(d, grain) };
  };

  res.json({
    /* THE BAND LIST IS NO LONGER STATIC. The three built-ins ship in code because
       saved definitions and logged runs name them; everything after them is a row
       in NAT_MODEL_BAND (db-scripts/370), created from this page. `user` is what
       lets the chip row offer a delete on one and not on the other. */
    bands: Object.entries(D.NAT_BANDS).map(([id, b]) => ({
      id, label: b.label, note: b.note, ssnIn: b.ssnIn,
      dimType: b.dimType, user: !!b.user,
    })),
    /* What a new band can be built FROM, discovered from the dimension rather than
       listed — with the unusable ones carrying the reason, so "why can I not pick
       that source" is answered on the form. */
    bandBases: Bands.lastLoad().bases,
    /* THE GRAIN COLUMNS — the free-form half of the choice. Grouped by side so
       the page can present Store and Product separately. */
    /* THE REFUSED COLUMNS SHIP TOO, greyed rather than hidden. A store-master
       column that is simply absent from the picker reads as a bug in the page;
       one that is there saying "differs inside 15 of 30 states" tells the planner
       what the data would have to look like for it to work. */
    grainCols: [
      ...D.GRAIN_COLS.map(c => {
        /* A discovered column carries the SHAPE of the model it would make, not
           just its name: "2 groups, biggest 28 of 29" is the difference between a
           dimension and a label that happens to be one value per key. */
        const probed = c.dynamic
          ? MasterDims.lastProbe().dims.find(d => d.id === c.id)
          : null;
        return {
          id: c.id, side: c.side, label: c.label, note: c.note || null,
          fromMaster: !!c.dynamic, blocked: false,
          groups: probed ? probed.groups : null,
          why: probed
            ? (probed.groups === 1
                ? 'one value everywhere'
                : `${probed.groups} groups, biggest ${probed.biggestGroup}/${probed.keys}`)
            : null,
        };
      }),
      ...MasterDims.lastProbe().dims.filter(d => !d.clean).map(d => ({
        id: d.id, side: d.side, label: d.label, note: d.note,
        fromMaster: true, blocked: true, reason: d.reason,
        why: d.reason === 'empty'
          ? `empty on every row of the ${d.side} master`
          : `varies inside ${d.ambiguous} of ${d.keys} ${d.keyLabel}s`,
      })),
    ],
    /* ── THE TWO SOURCES A TYPE CAN READ (db-scripts/371) ────────────────────
       Served rather than hardcoded in the page, and each says what it costs: the
       plane is the signed-off aggregate with bands and month blocks; the base is
       the store-grain view the plane was built FROM, where any master column is a
       legal grain because nothing has to be split. */
    sources: [
      /* THE PLANE IS NO LONGER OFFERED. It is an aggregate of the base below, and
         every refusal the picker used to make was an artefact of reading it: a
         store attribute that varies inside a state cannot key one of its rows.
         Read at STATE x MAJ_CAT the base reproduces it exactly — REFERENCE
         14,542.95 against 14,542.95, allocation 14,500.00 against 14,500.00, zero
         keys differing — so nothing is lost by dropping it and the greyed chips go
         with it. The plane's code stays in natModelDefs.js: definitions saved
         against it still resolve, and it is what the Verification page compares. */
      { id: 'base', label: 'Store base', table: 'V_GND_PLAN_BASE',
        grainNote: 'One row per store x floor x maj-cat x month, so ANY store or '
          + 'product master column can key a row. Read at STATE x MAJ_CAT it '
          + 'reproduces the plane exactly. No bands; pick which reference drives '
          + 'the allocation instead.',
        hasBands: false, hasMonthBlocks: false },
    ],
    /* The base source's own grain columns: its key columns, plus every master
       column the probe found — INCLUDING the ones the plane refuses, because at
       store grain there is nothing for them to split. */
    baseGrainCols: [
      ...BaseGrain.BASE_COLS.map(c => ({
        id: c.id, side: c.side, label: c.label, fromMaster: false, blocked: false,
        note: null,
      })),
      ...MasterDims.lastProbe().dims
        .filter(d => d.reason !== 'empty')
        .map(d => ({
          id: d.id, side: d.side, label: d.label, fromMaster: true, blocked: false,
          why: d.groups === 1 ? 'one value everywhere'
             : `${d.groups} values`,
          note: `From the ${d.side} master. At store grain this keys a row directly `
              + '— no split, because every store carries its own reference fix.',
        })),
    ],
    /* Which reference can drive the allocation on the base source. The plane's
       band answers "which numbers"; this is the same question there. */
    baseDrivers: BaseGrain.REF_COLS.map(([slot, , label]) => ({
      slot, label, isDefault: slot === BaseGrain.DEFAULT_DRIVER,
    })),
    /* The probe itself, per side, so the page can say where each row of chips came
       from — "6 of 42 store-master columns" is the answer to "why isn't mine here". */
    masterDims: (() => {
      const p = MasterDims.lastProbe();
      const bySide = {};
      for (const src of MasterDims.SOURCES) {
        const mine = p.dims.filter(d => d.side === src.side);
        bySide[src.side] = {
          table: src.table.split('.').pop(), key: src.key,
          total: mine.length, usable: mine.filter(d => d.clean).length,
        };
      }
      return { checkedAt: p.at, error: p.error, ...bySide };
    })(),
    /* Presets, kept as shortcuts over common column sets. A preset IS a grain;
       nothing special happens for one. */
    levels: Object.entries(D.NAT_LEVELS).map(([id, l]) => ({
      id, label: l.label, grain: l.grain, withState: l.withState, rows: l.rows,
      derived: D.isDerivedGrain(l.grain),
      /* The plane's own grain is the only one where every workbook column
         survives; the page says so, because "where did my columns go" is the
         question a coarser grain provokes. */
      native: D.isNativeGrain(l.grain),
    })),
    defs: [...D.BUILTIN_DEFS, ...defs].map(decorate),
    refBlocks: D.REF_BLOCKS.map(b => ({
      slot: b.slot, label: b.label, consumed: b.consumed, source: b.source,
    })),
    /* The MONTH measure blocks (db-scripts/348). Opt-in, and they carry nothing
       until that build has run for the period — which the page says.

       NO LONGER OFFERED BY THE STUDIO. Measure references replaced them; this
       stays served so a definition saved against a block can still describe
       itself, and so the old path remains inspectable from the API. */
    monthBlocks: D.MONTH_BLOCKS.map(b => ({
      slot: b.slot, label: b.label, note: b.note, legacy: true,
      columns: b.cols.map(([alias]) => alias),
    })),
    /* ── MEASURE REFERENCES (db-scripts/372) ──────────────────────────────────
       A named set of months and the four measures averaged over it. Served with
       the sources so the create form cannot offer one the service has no data
       for — BGT is absent for that reason, not by oversight. */
    measureRefs: measureRefs.map(r => ({
      refId: r.refId, refName: r.refName, refPrefix: r.refPrefix,
      source: r.source, note: r.note, entries: r.entries,
      months: r.months, monthsLabel: r.monthsLabel,
      createdBy: r.createdBy, createdAt: r.createdAt,
      /* WHICH columns it will add, under this reference's own stem — from the
         source's own set, not a fixed four. Shown on the chip so the sheet's
         width is predictable before the run rather than after it. */
      /* WITH the store count, because every model type in this studio is a base
         type and the base emits it. Without it the chip printed one column fewer
         than the sheet has. */
      columns: D.measureRefAllCols(r.source, { storeCount: true })
        .map(s => `${r.refPrefix}_${s}`),
      /* The AUTO-FIX block this reference also carries, SEPARATE from its
         measures so the chip can show the two apart — they answer different
         questions and they sit in different places on the sheet. Empty for a
         source that cannot reach AUTO_FIX (no stock means no fix to re-cut), and
         an empty list is the honest way to say the algo does not run on it. */
      algoColumns: D.measureRefAlgoCols(r.source, ['ST_COUNT'])
        .map(s => `${r.refPrefix}_${s}`),
    })),
    /* The algo list. Each entry says what it MEASURES, so the create form can
       show that BGT is one column and REFERENCE is a fix rather than letting a
       planner find out from the sheet. `from` is the table it reads. */
    measureRefSources: D.MEASURE_REF_SOURCES.map(s => ({
      id: s.id, label: s.label, note: s.note, from: s.from,
      /* ── ONE CHIP PER QUESTION, NOT ONE PER TABLE ───────────────────────────
         `family` is what the page shows as a single choice and `window` is how
         each member of it is asked for — ACT and DATE are plain actuals over
         months or over dates. `hidden` keeps a retired source resolvable for
         references already saved against it while taking it off the picker. All
         three are served rather than hardcoded in the page, so the grouping lives
         beside the sources it groups. */
      family: s.family || s.id,
      window: s.window || null,
      hidden: !!s.hidden,
      /* A block the base only carries as a daily average. Served so the chip can
         say so — the sheet puts it beside month totals, and nothing else on the
         row would tell a reader the scales differ. */
      perDay: !!s.perDay,
      /* Which years the picker should SHOW against this source, relative to the
         year it reads. Served rather than hardcoded in the page, so the rule lives
         beside the source it describes. */
      yearShift: s.yearShift || 0,
      measures: D.measureRefAllCols(s.id)
        .map(suffix => ({ suffix, label: D.MEASURE_REF_MEASURES[suffix] })),
    })),
    measureRefMeasures: Object.entries(D.MEASURE_REF_MEASURES)
      .map(([suffix, label]) => ({ suffix, label })),
    ssnDomain: D.SSN_DOMAIN,
    nullByDesign: D.NULL_BY_DESIGN,
    xlsxMaxRows: XLSX_MAX_ROWS,
    runKeep: NAT_RUN_KEEP,
  });
}));

/* ── POST /shapes ────────────────────────────────────────────────────────────
   Create a model type. Shared config: whoever creates one changes the dropdown
   everyone sees, which is the behaviour that was chosen deliberately.

   BAND, LEVEL AND SSN ARE ALL VALIDATED AGAINST THIS FILE'S OWN REGISTRIES, and
   FILTERS is stored as JSON rather than as a SQL fragment. This table is writable
   by any user with page access, so a stored SQL fragment would be an injection
   surface reachable from the UI.
   ------------------------------------------------------------------------- */
router.post('/shapes', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const defName = String(b.def_name || '').replace(/\s+/g, ' ').trim();
  if (!defName) return res.status(400).json({ error: 'A name is required.' });

  /* ── A BASE-SOURCE TYPE IS VALIDATED SOMEWHERE ELSE ENTIRELY ───────────────
     It has no band (371 dropped that NOT NULL so it can say so honestly), and its
     grain names master columns the plane's registry has never heard of. So the
     two paths part here rather than sharing a validator that would have to keep
     asking which kind it was looking at. */
  const source = String(b.source || 'plane').toLowerCase() === 'base' ? 'base' : 'plane';
  if (source === 'base') {
    const asked = Array.isArray(b.grain) ? b.grain.map(x => String(x).trim().toUpperCase()) : [];
    const bad = asked.filter(x => !BaseGrain.resolveCol(x));
    if (!asked.length || bad.length) {
      return res.status(400).json({
        error: bad.length
          ? `Not grain columns on the store base: ${bad.join(', ')}. Expected the base keys `
            + `(${BaseGrain.BASE_COLS.map(c => c.id).join(', ')}) or a master column as `
            + 'ST_<column> / PR_<column>.'
          : 'A grain is required — pick at least one column.',
      });
    }
    const driver = BaseGrain.REF_BY_SLOT[String(b.driver || '').toUpperCase()]
      ? String(b.driver).toUpperCase() : BaseGrain.DEFAULT_DRIVER;
    const ssnB = Array.isArray(b.ssn)
      ? b.ssn.map(x => String(x).trim().toUpperCase()).filter(x => D.SSN_DOMAIN.includes(x)) : [];
    const slotsB = Array.isArray(b.ref_slots)
      ? b.ref_slots.map(x => String(x).toUpperCase()).filter(x => BaseGrain.REF_BY_SLOT[x]) : [];
    const idB = newDefId();

    /* ── A BASE TYPE KEEPS ITS REFERENCES AND ITS MONTHS TOO ─────────────────
       IT DID NOT, AND THAT WAS A HOLE RATHER THAN A DECISION. This branch
       returns before the plane branch's reference handling, so a base model type
       was saved with no MEASURE_REFS at all: the references ticked when it was
       created were dropped on save, and reopening it offered none. Measured on
       the live table, every base definition has MEASURE_REFS null. Since every
       model type in this studio is a base type, the "a type carries its default
       references" feature had no effect for anyone.

       Both are written under the same capability guards the plane branch uses, so
       an unapplied db-scripts/372 or /384 costs the defaults and never the save. */
    const knownB = new Set((await MRefs.ensureRefs())
      .map(r => String(r.refId).toUpperCase()));
    const refsB = [...new Set((Array.isArray(b.measure_refs) ? b.measure_refs : [])
      .map(x => String(x || '').trim().toUpperCase()).filter(x => knownB.has(x)))];
    const withRefsB = await defHasMeasureRefs();
    const withMonthsB = await defHasMonths();
    const fyYearB = String(b.fy_year || b.fyYear || '').trim().slice(0, 10) || null;
    const fyMonthsB = [...new Set((Array.isArray(b.fy_months) ? b.fy_months
      : String(b.fy_months || '').split(/[|,]/))
      .map(x => String(x || '').trim().toUpperCase())
      .filter(x => D.isFyMonth(x)))];

    await sf.query(
      `INSERT INTO ${T_DEF}
         (DEF_ID, DEF_NAME, NOTE, BAND, LEVEL_ID, GRAIN, FILTERS, REF_SLOTS,
          MONTH_BLOCKS, ${withRefsB ? 'MEASURE_REFS, ' : ''}${withMonthsB ? 'FY_YEAR, FY_MONTHS, ' : ''}SOURCE, DRIVER, IS_ACTIVE, CREATED_BY)
       SELECT @id, @name, @note, NULL, NULL, PARSE_JSON(@grain), PARSE_JSON(@filters),
              PARSE_JSON(@slots), PARSE_JSON('[]'), ${withRefsB ? 'PARSE_JSON(@mrefs), ' : ''}${withMonthsB ? '@fyy, PARSE_JSON(@fym), ' : ''}'base', @driver, TRUE, @by`,
      {
        ...(withRefsB ? { mrefs: JSON.stringify(refsB) } : {}),
        ...(withMonthsB ? { fyy: fyYearB, fym: JSON.stringify(fyMonthsB) } : {}),
        id: idB, name: defName.slice(0, 200),
        note: String(b.note || '').trim().slice(0, 1000) || null,
        grain: JSON.stringify(asked),
        filters: JSON.stringify(ssnB.length ? { ssn: ssnB } : {}),
        slots: JSON.stringify(slotsB.length ? slotsB : BaseGrain.REF_COLS.map(r => r[0])),
        driver, by: (req.user && req.user.username) || 'system',
      });
    return res.status(201).json({
      defId: idB, defName, source: 'base', grain: asked, driver,
      measureRefIds: withRefsB ? refsB : [],
      fyYear: withMonthsB ? fyYearB : null,
      fyMonths: withMonthsB ? fyMonthsB : [],
    });
  }

  if (!D.NAT_BANDS[b.band]) {
    return res.status(400).json({
      error: `Unknown band ${b.band}. Expected one of ${Object.keys(D.NAT_BANDS).join(', ')}. `
           + 'A new band needs allocation SQL and a data source, not a definition — '
           + 'see db-scripts/346.',
    });
  }
  /* Either a preset id or an explicit column set. `grain` wins when both are
     sent, because it is the more specific statement of intent. */
  const grain = D.grainOf(b.level_id, b.grain);
  if (!grain.length) {
    return res.status(400).json({
      error: 'A grain is required: pass grain as a list of columns '
           + `(${D.GRAIN_ORDER.join(', ')}), or level_id as one of `
           + `${Object.keys(D.NAT_LEVELS).join(', ')}.`,
    });
  }
  const unknown = (Array.isArray(b.grain) ? b.grain : [])
    .map(x => String(x).trim().toUpperCase())
    .filter(x => !D.GRAIN_BY_ID[x]);
  if (unknown.length) {
    return res.status(400).json({
      error: `Not grain columns: ${unknown.join(', ')}. The plane can be keyed on `
           + `${D.GRAIN_ORDER.join(', ')} — the plane's own columns plus whichever `
           + 'store-master columns hold a single value per state (GET /shapes lists '
           + 'the rest with the reason each was refused). There is no store hierarchy '
           + 'below STATE: RDC / HUB / store were aggregated away when the plane was '
           + 'built, and the allocation is defined at STATE x MAJ_CAT (db-scripts/347).',
    });
  }

  const ssn = Array.isArray(b.ssn)
    ? b.ssn.map(x => String(x).trim().toUpperCase()).filter(x => D.SSN_DOMAIN.includes(x))
    : [];
  const bad = Array.isArray(b.ssn)
    ? b.ssn.map(x => String(x).trim().toUpperCase()).filter(x => !D.SSN_DOMAIN.includes(x))
    : [];
  if (bad.length) {
    return res.status(400).json({
      error: `Not seasons: ${bad.join(', ')}. The domain is ${D.SSN_DOMAIN.join(', ')} `
           + '(nine values at MAJ_CAT grain, not the six of db-scripts/19).',
    });
  }

  const refSlots = (Array.isArray(b.ref_slots) ? b.ref_slots : [])
    .map(String).filter(x => D.REF_BY_SLOT[x]);
  /* Month blocks a definition carries by default. Whitelisted the same way, so a
     stored definition can only ever name a block this build knows how to join. */
  const monthBlocks = (Array.isArray(b.month_blocks) ? b.month_blocks : [])
    .map(String).filter(x => D.MONTH_BY_SLOT[x]);
  /* Measure references this type carries by default. Filtered against the live
     list for the same reason the blocks are whitelisted: a definition must not be
     able to name a reference that does not exist, or the type would save cleanly
     and then emit one block fewer than its own description claims. */
  const knownRefIds = new Set((await MRefs.ensureRefs())
    .map(r => String(r.refId).toUpperCase()));
  const measureRefIds = [...new Set((Array.isArray(b.measure_refs) ? b.measure_refs : [])
    .map(x => String(x || '').trim().toUpperCase()).filter(x => knownRefIds.has(x)))];

  /* SAME GUARD AS THE READ. Writing a column db-scripts/372 has not added yet
     would fail the INSERT and refuse to save a model type at all — a migration
     that has not been run must cost the default references and nothing more. */
  const withRefs = await defHasMeasureRefs();
  /* SAME GUARD AGAIN, for db-scripts/384. Whitelisted through isFyMonth rather
     than trusted: these tokens seed a month picker and are compared against a
     reference's own months, and an unrecognised one would simply never match,
     leaving a shortlist that is silently empty. */
  const withMonths = await defHasMonths();
  const defFyYear = String(b.fy_year || b.fyYear || '').trim().slice(0, 10) || null;
  const defFyMonths = [...new Set((Array.isArray(b.fy_months) ? b.fy_months
    : String(b.fy_months || '').split(/[|,]/))
    .map(x => String(x || '').trim().toUpperCase())
    .filter(x => D.isFyMonth(x)))];
  const defId = newDefId();
  await sf.query(
    `INSERT INTO ${T_DEF}
       (DEF_ID, DEF_NAME, NOTE, BAND, LEVEL_ID, GRAIN, FILTERS, REF_SLOTS,
        MONTH_BLOCKS, ${withRefs ? 'MEASURE_REFS, ' : ''}${withMonths ? 'FY_YEAR, FY_MONTHS, ' : ''}SOURCE, IS_ACTIVE, CREATED_BY)
     SELECT @id, @name, @note, @band, @lvl, PARSE_JSON(@grain),
            PARSE_JSON(@filters), PARSE_JSON(@slots), PARSE_JSON(@months),
            ${withRefs ? 'PARSE_JSON(@mrefs), ' : ''}${withMonths ? '@fyy, PARSE_JSON(@fym), ' : ''}'plane', TRUE, @by`,
    {
      ...(withRefs ? { mrefs: JSON.stringify(measureRefIds) } : {}),
      ...(withMonths ? { fyy: defFyYear, fym: JSON.stringify(defFyMonths) } : {}),
      id: defId, name: defName.slice(0, 200),
      note: String(b.note || '').trim().slice(0, 1000) || null,
      band: b.band,
      /* Both stored. LEVEL_ID only when the grain genuinely matches a preset, so
         the label stays the preset's name; GRAIN always, so nothing has to
         re-derive the column set. */
      lvl: Object.keys(D.NAT_LEVELS).find(k =>
        JSON.stringify(D.NAT_LEVELS[k].grain) === JSON.stringify(grain)) || null,
      grain: JSON.stringify(grain),
      filters: JSON.stringify(ssn.length ? { ssn } : {}),
      slots: JSON.stringify(refSlots),
      months: JSON.stringify(monthBlocks),
      by: (req.user && req.user.username) || 'system',
    });

  res.json({
    defId, defName, band: b.band, grain,
    filters: ssn.length ? { ssn } : null, refSlots, monthBlocks, measureRefIds,
    fyYear: withMonths ? defFyYear : null,
    fyMonths: withMonths ? defFyMonths : [],
    bandLabel: D.NAT_BANDS[b.band].label,
    levelLabel: D.grainLabel(grain),
    derived: D.isDerivedGrain(grain),
  });
}));

/* ── DELETE /shapes/:defId ───────────────────────────────────────────────────
   DEACTIVATES. Saved runs carry DEF_ID, so hard-deleting would leave them naming
   something that no longer exists. The built-in four cannot be touched at all —
   removing 'STATE' would break every run that names it.
   ------------------------------------------------------------------------- */
router.delete('/shapes/:defId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { defId } = req.params;
  if (D.BUILTIN_DEFS.some(d => d.defId === defId)) {
    return res.status(400).json({
      error: `${defId} is a built-in model type and cannot be removed. Saved runs name it.`,
    });
  }
  const n = await sf.query(
    `UPDATE ${T_DEF} SET IS_ACTIVE = FALSE, UPDATED_BY = @by, UPDATED_AT = CURRENT_TIMESTAMP()
      WHERE DEF_ID = @id AND IS_ACTIVE`,
    { id: defId, by: (req.user && req.user.username) || 'system' });
  const used = await sf.scalar(
    `SELECT COUNT(*) FROM ${T_RUN_LOG} WHERE DEF_ID = @id`, { id: defId });
  res.json({
    defId, deactivated: true,
    /* Said plainly: the definition is gone from the dropdown but the runs it
       produced are still there and still openable. */
    runsRetained: Number(used || 0),
  });
}));

/* ── PATCH /shapes/:defId ─────────────────────────────────────────────────────
   SAVE THIS SETUP ONTO THIS TYPE. The studio had no such verb: a setup could be
   created as a NEW type or discarded, so a planner adjusting the months or the
   references of an existing type had to make another type beside it, and the
   dropdown filled with near-duplicates. Fixture Core has had the other shape all
   along — one configuration per plan month, saved in place — and this is the
   same idea for a model type.

   IT WRITES THE SETUP, NOT THE SHAPE. FY_YEAR, FY_MONTHS and MEASURE_REFS only.
   BAND, LEVEL_ID, GRAIN, SOURCE and DRIVER are what the type IS — every saved run
   names it, and quietly redefining them under a name that is already on a dozen
   runs would make those runs unreadable. Changing those is what creating a new
   type is for, and the response says so rather than silently ignoring them.

   BUILT-INS ARE REFUSED, for the reason the delete route refuses them: they are
   not rows in this table, so there is nothing to update and a success would be a
   lie.

   THE MIGRATIONS ARE OPTIONAL HERE TOO. With db-scripts/372 or /384 unapplied the
   columns they add are left out of the SET rather than failing the save — the
   same contract the INSERT paths follow. A save then keeps what it can. */
router.patch('/shapes/:defId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { defId } = req.params;
  const b = req.body || {};
  if (D.BUILTIN_DEFS.some(d => d.defId === defId)) {
    return res.status(400).json({
      error: `${defId} is a built-in model type — its setup cannot be saved onto it. `
           + 'Create a model type of your own to keep months and references.',
    });
  }

  const withRefs = await defHasMeasureRefs();
  const withMonths = await defHasMonths();
  const withFix = await defHasAutoFix();

  const knownRefIds = new Set((await MRefs.ensureRefs())
    .map(r => String(r.refId).toUpperCase()));
  /* Filtered against the live list, exactly as the create path filters: an id
     for a reference someone has since deleted must not be stored, or the type
     would keep pointing at a block the run then reports as missing. */
  const refIds = [...new Set((Array.isArray(b.measure_refs) ? b.measure_refs : [])
    .map(x => String(x || '').trim().toUpperCase()).filter(x => knownRefIds.has(x)))];
  const fyYear = String(b.fy_year || b.fyYear || '').trim().slice(0, 10) || null;
  const fyMonths = [...new Set((Array.isArray(b.fy_months) ? b.fy_months
    : String(b.fy_months || '').split(/[|,]/))
    .map(x => String(x || '').trim().toUpperCase())
    .filter(x => D.isFyMonth(x)))];
  /* Through the same validator the read uses, so a matrix that would be dropped
     on the way out is refused on the way in rather than stored and then
     silently ignored. */
  const autoFix = normaliseAutoFix(b.auto_model_fix || b.autoModelFix);

  const sets = ['UPDATED_BY = @by', 'UPDATED_AT = CURRENT_TIMESTAMP()'];
  const binds = { id: defId, by: (req.user && req.user.username) || 'system' };
  if (withRefs)  { sets.push('MEASURE_REFS = PARSE_JSON(@mrefs)'); binds.mrefs = JSON.stringify(refIds); }
  if (withMonths) {
    sets.push('FY_YEAR = @fyy', 'FY_MONTHS = PARSE_JSON(@fym)');
    binds.fyy = fyYear;
    binds.fym = JSON.stringify(fyMonths);
  }
  /* THE AUTO-FIX MATRIX (db-scripts/385). Written on every save, including when
     it is empty: a planner who clears the matrix and saves means it, and skipping
     the write when there is nothing to write would leave yesterday's rules on the
     type with the page showing none. NULL is the value, not the absence of one.

     SENT AS A STRING AND PARSED, like every other VARIANT here — a bound object
     would arrive as a quoted blob and read back as a string. */
  if (withFix) {
    sets.push('AUTO_MODEL_FIX = PARSE_JSON(@afix)');
    binds.afix = autoFix ? JSON.stringify(autoFix) : null;
  }

  await sf.query(
    `UPDATE ${T_DEF} SET ${sets.join(', ')} WHERE DEF_ID = @id AND IS_ACTIVE`, binds);

  /* Read back rather than echoed, so the caller sees what the table now holds —
     including the fields an unapplied migration silently dropped. */
  const after = (await storedDefs()).find(d => d.defId === defId);
  if (!after) {
    return res.status(404).json({ error: 'No such model type, or it has been removed.' });
  }
  res.json({
    defId,
    defName: after.defName,
    measureRefIds: after.measureRefIds,
    fyYear: after.fyYear,
    fyMonths: after.fyMonths,
    autoModelFix: after.autoModelFix,
    /* Named, not silent: a caller that sent a grain or a band gets told why it
       did not take effect. */
    ignored: ['band', 'level_id', 'grain', 'source', 'driver']
      .filter(k => b[k] !== undefined),
    stored: { measureRefs: withRefs, months: withMonths, autoModelFix: withFix },
  });
}));

/* ── POST /bands ─────────────────────────────────────────────────────────────
   Define a band: a NAME over (a DIM_TYPE the dimension carries, an optional
   season set). That is all a band is — SLV_NAT_MODEL_DIM holds two DIM_TYPEs, so
   the three shipped bands were two sources and a season filter all along.

   A NEW SOURCE IS STILL NOT SOMETHING THIS CAN MAKE. The validator refuses a base
   the service has no projection for, and says why, because the alternative is a
   band that saves cleanly and then produces an empty sheet.
   ------------------------------------------------------------------------- */
router.post('/bands', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { bases } = Bands.lastLoad();
  const v = Bands.validate(req.body || {}, bases);
  if (!v.ok) return res.status(400).json({ error: v.error });

  const bandId = await Bands.createBand(v.row, (req.user && req.user.username) || 'system');
  const b = D.NAT_BANDS[bandId.toUpperCase()] || null;
  res.status(201).json({
    bandId,
    band: b ? { id: bandId.toUpperCase(), label: b.label, note: b.note,
                ssnIn: b.ssnIn, dimType: b.dimType, user: true } : null,
  });
}));

/* ── DELETE /bands/:bandId ───────────────────────────────────────────────────
   Deactivated, never deleted: a run logged against a band keeps its name, and a
   hard delete would leave old runs naming nothing. The built-ins are refused for
   the same reason model types are — saved definitions reference them.
   ------------------------------------------------------------------------- */
router.delete('/bands/:bandId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const bandId = String(req.params.bandId || '').toUpperCase();
  const b = D.NAT_BANDS[bandId];
  if (!b) return res.status(404).json({ error: `Unknown band ${bandId}.` });
  if (!b.user) {
    return res.status(400).json({
      error: `${bandId} is a built-in band and cannot be removed. Saved model types name it.`,
    });
  }
  /* A band in use by a definition is REFUSED rather than cascaded. Deactivating it
     would leave those types resolving to a band that is no longer served, and
     storedDefs would then hide them — a definition disappearing because someone
     tidied a band is exactly the surprise this refuses to cause. */
  const defs = await storedDefs();
  const inUse = defs.filter(d => String(d.band).toUpperCase() === bandId);
  if (inUse.length) {
    return res.status(409).json({
      error: `${b.label} is used by ${inUse.length} model type(s): `
           + `${inUse.map(d => d.defName).join(', ')}. Remove those first.`,
    });
  }
  const gone = await Bands.deactivateBand(bandId);
  if (!gone) {
    /* The UPDATE matched no row, so the band is still being served. Reporting
       success here would have the page remove a chip that comes straight back on
       the next load. */
    return res.status(500).json({
      error: `${b.label} could not be removed — no row matched ${bandId} in ${Bands.T_BAND}.`,
    });
  }
  res.json({ bandId, deactivated: true });
}));

/* ── GET /week-window?end=YYYY-MM-DD&weeks=N ─────────────────────────────────
   WHICH WEEKS AN END DATE ACTUALLY MEANS.

   LW, LW4 and LYSP_WK are picked with a date, and a date is not a range: "the 4
   complete weeks ending on or before 14-Sep-2026" is a rule, not something a
   planner can read off the form. This answers it with the weeks themselves —
   their fiscal numbers and their real start and end dates — so the reference can
   be checked BEFORE it is saved and starts naming columns on every sheet.

   THE SAME PREDICATE AS THE RUN, deliberately duplicated in one place only:
     WK_END_DT <= end  AND  WK_END_DT > end - 7 x weeks
   That is measureRefCteWeek in natModelBaseGrain.js, and if the two ever drift
   the page would promise a window the model does not read. A half-open window of
   exactly 7N days holds exactly N week-ends whatever weekday the date falls on,
   which is why a mid-week date needs no special case.

   It also reports how many weeks were FOUND. Fewer than asked for means the
   weekly table has no rows there — a window over a gap returns an average of
   nothing, and that is worth seeing while the date can still be changed.
   ------------------------------------------------------------------------- */
router.get('/week-window', requirePermission(PERM), asyncHandler(async (req, res) => {
  const end = D.normEndDate((req.query || {}).end);
  const weeks = Math.min(53, Math.max(1, parseInt((req.query || {}).weeks, 10) || 1));
  if (!end) return res.status(400).json({ error: 'end must be a real date, YYYY-MM-DD' });

  try {
    const rows = await sf.query(`
      SELECT FY_YEAR, FY_WEEK,
             TO_CHAR(MIN(WK_START_DT), 'YYYY-MM-DD') AS WK_START,
             TO_CHAR(MIN(WK_END_DT),   'YYYY-MM-DD') AS WK_END
        FROM ${sf.SCHEMA.SILVER}.SLV_FCT_WK_REF
       WHERE WK_END_DT <= TO_DATE(@end)
         AND WK_END_DT >  DATEADD(day, -${7 * weeks}, TO_DATE(@end))
       GROUP BY FY_YEAR, FY_WEEK
       ORDER BY WK_END`, { end });

    res.json({
      end,
      weeks,
      found: rows.length,
      from: rows.length ? rows[0].WK_START : null,
      to:   rows.length ? rows[rows.length - 1].WK_END : null,
      rows: rows.map(r => ({
        fy: r.FY_YEAR, week: Number(r.FY_WEEK), start: r.WK_START, end: r.WK_END,
      })),
    });
  } catch (err) {
    console.error(`[aks-nat-model/week-window] ${err.message}`);
    res.status(500).json({ error: 'week window lookup failed', detail: err.message });
  }
}));

/* ── POST /measure-refs ──────────────────────────────────────────────────────
   Create a measure reference: a named set of months whose sale, margin and stock
   are averaged and carried beside the model. Shared, like bands and types —
   whoever creates one changes the chip row everyone sees.

   THE MONTHS ARE VALIDATED AGAINST A WHITELIST, never sanitised, because they end
   up in a WHERE clause and this table is writable from the page. The prefix is
   computed here and frozen: it names four columns on every sheet the reference
   appears in. See natModelMeasureRefs.js.
   ------------------------------------------------------------------------- */
router.post('/measure-refs', requirePermission(PERM), asyncHandler(async (req, res) => {
  const refs = await MRefs.ensureRefs();
  const v = MRefs.validate(req.body || {}, refs);
  if (!v.ok) return res.status(400).json({ error: v.error });

  const refId = await MRefs.createRef(v.row, (req.user && req.user.username) || 'system');
  const saved = (await MRefs.ensureRefs())
    .find(r => String(r.refId).toUpperCase() === String(refId).toUpperCase()) || null;
  res.status(201).json({
    refId,
    measureRef: saved ? {
      refId: saved.refId, refName: saved.refName, refPrefix: saved.refPrefix,
      source: saved.source, note: saved.note, entries: saved.entries,
      months: saved.months, monthsLabel: saved.monthsLabel,
      /* Same pair the list endpoint serves, so a reference just created renders
         on the chip exactly as it will after the next refresh. */
      columns: D.measureRefAllCols(saved.source, { storeCount: true })
        .map(s => `${saved.refPrefix}_${s}`),
      algoColumns: D.measureRefAlgoCols(saved.source, ['ST_COUNT'])
        .map(s => `${saved.refPrefix}_${s}`),
    } : null,
  });
}));

/* ── DELETE /measure-refs/:refId ─────────────────────────────────────────────
   Deactivated, never deleted: a logged run carries this reference's column names
   and its months in SCOPE_JSON, and a hard delete would leave a saved sheet with
   four columns whose header names nothing.

   A REFERENCE IN USE BY A DEFINITION IS REFUSED rather than cascaded — the same
   call the band delete makes, for the same reason. Silently removing it would
   change what those types produce on their next run, with nothing to point at.
   ------------------------------------------------------------------------- */
router.delete('/measure-refs/:refId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const refId = String(req.params.refId || '').toUpperCase();
  const refs = await MRefs.ensureRefs();
  const ref = refs.find(r => String(r.refId).toUpperCase() === refId);
  if (!ref) return res.status(404).json({ error: `Unknown measure reference ${refId}.` });

  const defs = await storedDefs();
  const inUse = defs.filter(d => (d.measureRefIds || []).includes(refId));
  if (inUse.length) {
    return res.status(409).json({
      error: `${ref.refName} is used by ${inUse.length} model type(s): `
           + `${inUse.map(d => d.defName).join(', ')}. Remove it from those first.`,
    });
  }

  const gone = await MRefs.deactivateRef(refId);
  if (!gone) {
    /* The UPDATE matched no row, so the reference is still served. Reporting
       success would have the page remove a chip that comes straight back. */
    return res.status(500).json({
      error: `${ref.refName} could not be removed — no row matched ${refId} in ${MRefs.T_REF}.`,
    });
  }
  res.json({ refId, deactivated: true });
}));

/* ── GET /columns ────────────────────────────────────────────────────────────
   Every column the sheet can emit, with its formula, its source and the grain
   rule that decides whether it appears. Rendered by the Info page and read for
   the Studio's header tooltips — ONE registry, so a formula is documented once
   rather than once per surface.

   `grain` (optional, pipe- or comma-joined) marks which columns a particular
   grain would actually emit, which is the difference between a reference list
   and an answer to "where did my columns go".
   ------------------------------------------------------------------------- */
router.get('/columns', requirePermission(PERM), asyncHandler(async (req, res) => {
  const band = D.NAT_BANDS[String(req.query.band || '').toUpperCase()] ? String(req.query.band).toUpperCase() : 'STATE';
  const grain = D.grainOf(req.query.level_id, req.query.grain
    ? String(req.query.grain).split(/[|,]/) : null);

  /* What THIS grain emits, straight from the emitter rather than re-derived —
     the page cannot then disagree with the sheet. */
  let emitted = [];
  if (grain.length) {
    try {
      emitted = D.modelColumns({ band, grain, refSlots: D.REF_BLOCKS.map(b => b.slot) })
        .map(([alias]) => alias);
    } catch (_) { emitted = []; }
  }
  const emittedSet = new Set(emitted);

  /* ── THE BASE SOURCE DOCUMENTS ITSELF ─────────────────────────────────────
     natModelColumnDocs.js describes the PLANE — its bands, its workbook columns,
     its empty-by-design slots. None of that is what the Studio produces any more.
     A base sheet's columns depend entirely on the grain and the blocks asked for,
     so they are GENERATED by the same function the grid's formula cards use,
     rather than kept as a second hand-written list that could disagree with the
     query. Ask for source=base and this page describes the sheet you would get. */
  if (String(req.query.source || '').toLowerCase() === 'base') {
    const asked = req.query.grain ? String(req.query.grain).split(/[|,]/) : [];
    const bGrain = asked.map(x => String(x).trim().toUpperCase())
      .filter(x => BaseGrain.resolveCol(x));
    const driver = BaseGrain.REF_BY_SLOT[String(req.query.driver || '').toUpperCase()]
      ? String(req.query.driver).toUpperCase() : BaseGrain.DEFAULT_DRIVER;
    const slots = BaseGrain.REF_COLS.map(r => r[0]);
    let shape = null;
    if (req.query.period) {
      try { shape = await BaseGrain.periodShape(normPeriod(req.query.period)); } catch (_) {}
    }
    /* The algo's docs are per REFERENCE, so the page has to say which references
       it is asking about. Same tick and same id list the run takes. */
    const dAlgo = ['1', 'true', 'yes', 'on'].includes(String(req.query.algo || '').toLowerCase());
    const dRefIds = String(req.query.measure_refs || '').split(/[|,]/)
      .map(x => x.trim()).filter(Boolean);
    const dRefs = dAlgo && dRefIds.length
      ? MRefs.resolveIds(dRefIds, await MRefs.ensureRefs()) : [];
    const docs = BaseGrain.baseDocs({
      grain: bGrain, slots, driver, shape,
      months: shape ? shape.months : ['the months the period covers'],
      measureRefs: dRefs, algo: dAlgo,
    });
    /* THE GRAIN THE SHEET WOULD ACTUALLY HAVE, not the one that was asked for.
       withRevDerived adds REV_DIV and REV_SUB_DIV when the hierarchy determines
       them, and baseDocs documents them — so reporting the asked-for grain here
       put nine documented key columns under a label naming seven. */
    const dGrain = BaseGrain.withRevDerived(
      bGrain.map(BaseGrain.resolveCol).filter(Boolean));
    return res.json({
      source: 'base',
      groups: BASE_DOC_GROUPS,
      invariants: BASE_INVARIANTS,
      band: null, grain: dGrain.map(c => c.id),
      grainLabel: dGrain.length ? dGrain.map(c => c.label).join(' × ') : null,
      driver,
      columns: Object.entries(docs).map(([alias, d]) => ({
        alias, label: alias, group: d.group,
        what: d.note, formula: d.formula,
        /* Per column where baseDocs knows it; the model's own derivations are
           computed in the sheet SQL, everything else is read off the base. */
        source: d.source || (['COVERAGE', 'DECIDED', 'AUTO-FIX'].includes(d.group)
          ? 'Computed in the sheet' : BaseGrain.T_BASE_NAME),
        nullByDesign: false,
        /* Everything documented here IS emitted: a base sheet carries exactly the
           grain asked for plus every block. There is no "where did my column go"
           on this source, which is the question the plane's version existed to
           answer. */
        emittedHere: true,
      })),
      emittedCount: Object.keys(docs).length,
    });
  }

  res.json({
    groups: DOCS.GROUPS,
    invariants: DOCS.INVARIANTS,
    band, grain,
    grainLabel: grain.length ? D.grainLabel(grain) : null,
    columns: Object.entries(DOCS.COLUMN_DOCS).map(([alias, d]) => ({
      alias, ...d,
      nullByDesign: !!d.nullByDesign,
      /* null when no grain was asked about, so the page can show the full
         reference list without implying every column is always present. */
      emittedHere: grain.length ? emittedSet.has(alias) : null,
    })),
    emittedCount: emitted.length,
  });
}));

/* ── WHAT THE BASE SOURCE'S COLUMN GROUPS MEAN ───────────────────────────────
   The plane's groups (HIERARCHY, NAT, EMPTY) describe workbook shape the
   store-grain base does not have. These are what a base sheet is made of.

   SAME SHAPE AS natModelColumnDocs.GROUPS — [{ id, label, note }] — because the
   Info page renders both through the same code. Returning a keyed object instead
   broke that page outright: `(data.groups || []).map is not a function`. */
const BASE_DOC_GROUPS = [
  { id: 'GRAIN',     label: 'Grain keys',
    note: 'The columns the sheet is keyed on, from the store master, the product '
        + 'master or the base itself. You choose these; everything else follows.' },
  /* ── THIS IS WHERE THE STUDIO'S PROSE WENT ─────────────────────────────────
     Where a reference reads from, what a block carries and which stock locations
     are in it used to be a six-line paragraph under the reference picker. That is
     reference material: read once on a page someone opens to press Run, and
     scrolled past for ever after. Here it sits beside the columns it describes,
     against the grain that produces them, which is the form in which it is
     actually useful. */
  { id: 'REFERENCE', label: 'Reference blocks',
    note: 'One contribution fix per block. Exactly one of them DRIVES the allocation; '
        + 'the rest are carried for comparison and change no number. Each reference '
        + 'averages over its OWN months, at whatever grain the sheet uses. REFERENCE is '
        + 'the plan base\'s own column — on the budget base, the budget\'s SALE V in ₹. '
        + 'ACT and the date window read SLV_ST_MJ_VERTICLE_DAY_18M; LYSP and LYSM read '
        + 'the month reference table SLV_FCT_MTH_REF; LW, LW4 and LYSP_WK read the week '
        + 'reference table SLV_FCT_WK_REF; BGT reads SLV_SALE_BGT plus the saved '
        + 'initial display Q. All are per store, so all group the same way. LY_SSN and '
        + 'STW still read the plan base, which carries 0 for them on the budget base. '
        + 'A block carries what its source has: a budget has no margin or stock and the '
        + 'reference fix has no measures behind it, so those blocks are narrower '
        + 'rather than padded with empty columns. A month with no data drops out of the '
        + 'average rather than counting as zero.' },
  { id: 'COVERAGE',  label: 'What each row covers',
    note: 'Stores, states and maj-cats behind the row — what tells you whether a '
        + 'number is one store or three hundred.' },
  { id: 'ALGO',      label: 'Algorithm columns',
    note: 'Columns computed by the model itself. The state-budget allocation (MODEL_FIX) '
        + 'was removed — AUTO_MODEL_FIX and its CONT_PCT are under Decided by the planner.' },
  { id: 'AUTO-FIX',  label: 'AUTO-FIX algo',
    note: 'A reference re-cut by how hard each block works its space: the block per '
        + 'trading store, turned into margin per square foot per day, indexed against '
        + 'the peer group, and applied to the fix. THIRTEEN COLUMNS PER REFERENCE, '
        + 'ending in AUTO_FIX, AUTO_FIX_CONT_PCT and REV_FIX, and they sit directly '
        + 'behind that reference\'s own measures so each block reads in one place. '
        + 'The peer group is every store-side grain column on the sheet; the '
        + 'contribution group adds REV_DIV. Base-source only — every column in it '
        + 'divides by a store count, and the plane aggregated the stores away.' },
  /* Documented here rather than explained on the Studio, for the reason the
     REFERENCE group above gives. */
  { id: 'DECIDED',   label: 'Decided by the planner',
    note: 'AUTO_MODEL_FIX. The algo gives every reference its own REV_FIX; WHICH one '
        + 'a store group is planned on, and it differs by season, is a judgement the '
        + 'data cannot make. Set per (store combination, season) in the Studio, it '
        + 'carries MAX of the references ticked there — each taken at its own '
        + 'percentage, applied BEFORE the comparison, because the weight is what '
        + 'decides which reference wins. A row no rule covers is BLANK rather than '
        + 'zero: not decided is not the same as allocated nothing.' },
];
/* Each reference block also contributes a group of its own — SALE Q, SALE V, GM V
   and STOCK Q, the measures it was computed from. Generated so a new block brings
   its own group rather than needing one added here. */
for (const [slot, , label] of BaseGrain.REF_COLS) {
  if (!BaseGrain.measuresOf(slot).length) continue;    // REFERENCE has no measures
  BASE_DOC_GROUPS.push({ id: label, label: `${label} — what it was computed from`,
    note: 'Sale quantity, sale value, gross margin and stock behind this block, at the '
        + 'same store x maj-cat x month grain, so they aggregate exactly as the fix does.' });
}

/* The properties that hold on every base sheet, whatever the grain. Same shape as
   the plane's INVARIANTS — [{ id, claim, tol, why }] — and every one was measured
   rather than asserted. */
const BASE_INVARIANTS = [
  { id: 'matches-plane', claim: 'At STATE x MAJ_CAT this source = SLV_SP_STATE_MAJCAT_MODEL',
    tol: '0.01',
    why: 'REFERENCE 14,542.95 against 14,542.95, with ZERO of 12,847 keys differing. The '
       + 'plane is an aggregate of this base, so reading the base at the plane grain has '
       + 'to reproduce it.' },
  { id: 'cont-pct', claim: 'SUM(CONT_PCT) = 1 within each store group, over rows with an AUTO_MODEL_FIX',
    tol: '1e-6',
    why: 'CONT_PCT is AUTO_MODEL_FIX over its store group\'s total (the store-side grain '
       + 'columns, e.g. WINTER GROUP); a blank row has a blank share and is not in the total.' },
  { id: 'no-split', claim: 'No store attribute is ever split between groups',
    tol: 'exact',
    why: 'The base is one row per store x floor x maj-cat x month, so PUJA STAT, WINTER '
       + 'GROUP, CLUSTER, RDC and HUB are ordinary columns. The plane refused them '
       + 'because it had already aggregated stores away — 6 of 30 states hold both PUJA '
       + 'and NON-PUJA stores, 15 hold more than one winter group.' },
  { id: 'masterless-stores', claim: 'Stores with no store-master row are excluded',
    tol: 'exact',
    why: '22 ST_CDs in the base have no row in SLV_DIM_STORE. They carry zero on every '
       + 'reference and every measure across all 24 months — 231,689 rows, not one of '
       + 'them a number — so excluding them removes rows and never value.' },
  { id: 'state-spelling', claim: 'Every state resolves through SLV_STATE_ALIAS',
    tol: 'exact',
    why: 'MAHARASHTRA to MAHARASTRA, WEST BENGAL / WB / W B / W.B. to W.B. Joining raw '
       + 'matched the totals while putting 348 of 13,733 keys on the wrong row — the '
       + 'differences cancelling out, which is the worst kind of wrong.' },
];

/* ── GET /measure-months ─────────────────────────────────────────────────────
   What the measure-month picker offers. Read from what EXISTS rather than
   generated from the calendar: offering a month with no rows would produce a
   sheet of NULLs and read as a fault rather than as an unbuilt month. Each row
   says which side it has — the sale/GM view is a view over a table the warehouse
   maintains, while the stock side needs db-scripts/348 built per month.
   ------------------------------------------------------------------------- */
router.get('/measure-months', requirePermission(PERM), asyncHandler(async (_req, res) => {
  let rows = [];
  try {
    /* ── AVAILABLE MEANS "CARRIES NUMBERS", NOT "HAS ROWS" ────────────────
       VW_MJ_MONTH_AVAILABLE counts ROWS, and that is not the same question.
       Measured: all twelve months of 2025-2026 have rows in VW_MJ_MONTH_SALE_GM
       and every measure on them is NULL. The picker called those months available,
       a planner pointed three references at them, and the sheet came back with
       four blank columns per reference and nothing saying why.

       So availability is measured from the VALUES. A month with rows but no
       numbers is still listed — hiding it would only move the confusion — but it
       is marked empty, and the page greys it with the reason. */
    rows = await sf.query(
      `SELECT a.FY_YEAR, a.FY_MONTH, a.SALE_ROWS, a.STK_ROWS, a.STK_N_DAYS,
              g.SAL_Q, g.STK_Q
         FROM ${sf.SCHEMA.SILVER}.VW_MJ_MONTH_AVAILABLE a
         LEFT JOIN (SELECT FY_YEAR, FY_MONTH,
                           SUM(SAL_Q) AS SAL_Q, SUM(STK_Q) AS STK_Q
                      FROM ${sf.SCHEMA.SILVER}.VW_MJ_MONTH_SALE_GM
                     GROUP BY 1, 2) g
                ON g.FY_YEAR = a.FY_YEAR AND g.FY_MONTH = a.FY_MONTH`);
  } catch (e) {
    /* db-scripts/348 not applied yet. Reported as "no months" rather than as a
       failure — the rest of the page works, and the month blocks simply have
       nothing to offer. */
    console.warn(`[aks-nat-model] VW_MJ_MONTH_AVAILABLE unreadable (db-scripts/348 applied?): ${e.message}`);
    return res.json({ months: [], available: false });
  }
  const order = D.FY_MONTH_ORDER;

  /* ── THE ALGO BLOCKS LIVE SOMEWHERE ELSE, SO THEY HAVE THEIR OWN CALENDAR ───
     ACT and LYSP read db-scripts/348's actuals views. The algo blocks — LYSP_MONTH,
     LW, STW, BGT, REFERENCE and the rest — are COLUMNS ON THE PLAN BASE, keyed on
     the PLAN's own (FY_YEAR, FY_MONTH). The two are not the same calendar and
     measuring them proves it: the base carries 12 months of 2026-2027 while the
     actuals view has 6.

     Offering one list for both was wrong in both directions. It hid half the valid
     months from an algo reference, and it offered an algo reference a month the
     base has nothing for. */
  let baseMonths = [];
  try {
    baseMonths = await sf.query(`
      SELECT FY_YEAR, FY_MONTH, COUNT(*) AS N_ROWS
        FROM ${BaseGrain.T_BASE}
       GROUP BY 1, 2`);
  } catch (e) {
    console.warn(`[aks-nat-model] ${BaseGrain.T_BASE_NAME} month list unreadable: ${e.message}`);
  }

  /* ── AVAILABILITY IS PER COLUMN FAMILY, NOT PER MONTH ──────────────────────
     ACT, LYSP and LYSM sit on the same row of SLV_FCT_MTH_REF and are filled to
     DIFFERENT DEPTHS, because they are different facts: ACT stops at the last
     month that has happened, while LYSP and LYSM are last year's and are complete
     the moment the year is loaded.

     Measured on 2026-27: ACT carries six months, APR to SEP. LYSP and LYSM carry
     all twelve — OCT alone holds 9.59m sale Q on LYSP and 8.52m on LYSM.

     Judging every source by ACT therefore GREYED OUT SIX MONTHS OF DATA THAT IS
     THERE: a planner wanting last October could see it in the warehouse and not
     pick it. So each family is measured on its own column and the picker asks
     about the one it is offering.

     FY_YEAR is '2026-27' here and '2026-2027' in the picker, and MONTH_NAME is
     'Apr' against FY_MONTH's 'APR' — both normalised on the way out, because the
     two spellings are the reason a naive join would report everything missing. */
  const fam = {};
  try {
    const f = await sf.query(`
      SELECT FY_YEAR, MONTH_NAME,
             SUM(ACT_SALE_Q)  AS ACT_Q,
             SUM(LYSP_SALE_Q) AS LYSP_Q,
             SUM(LYSM_SALE_Q) AS LYSM_Q
        FROM ${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF
       GROUP BY 1, 2`);
    for (const r of f) {
      const y = String(r.FY_YEAR || '');
      const m = y.match(/^(\d{4})-(\d{2})$/);
      const longFy = m ? `${m[1]}-${m[2] < '50' ? '20' : '19'}${m[2]}` : y;
      fam[`${longFy}|${String(r.MONTH_NAME || '').toUpperCase()}`] = {
        ACT:  Number(r.ACT_Q  || 0) > 0,
        LYSP: Number(r.LYSP_Q || 0) > 0,
        LYSM: Number(r.LYSM_Q || 0) > 0,
      };
    }
  } catch (e) {
    /* Without it every source falls back to the ACT judgement, which is what it
       did before — narrower than it needs to be, never wrong. */
    console.warn(`[aks-nat-model] SLV_FCT_MTH_REF availability unreadable: ${e.message}`);
  }

  /* ── AND THE MONTHS THE DAY TABLE HAS, WHICH IS THE ONES ACT CAN ANSWER ────
     ACT reads SLV_ST_MJ_VERTICLE_DAY_18M now (natModelDefs, T_DAY_18M), so the
     months it can be pointed at are that table's, not the rollup's.

     THE TWO DISAGREE, AND THAT IS THE WHOLE REASON THIS QUERY EXISTS. MEASURED
     2026-09-21: VW_MJ_MONTH_AVAILABLE lists all twelve months of 2025-2026 and
     VW_MJ_MONTH_SALE_GM has SAL_Q NULL on every one, so the picker greyed out a
     year the day table holds 3.4m rows and 8.8m sale Q for. A planner could read
     APR 2025 on the Verticle Day page and not be able to point a reference at it.

     GROUPED IN SQL AND MAPPED TO THE FISCAL LABEL HERE, because the fiscal year
     is a naming convention rather than a fact about the row — the same
     convention fyMonthSpan inverts when the reference is read back. */
  const dayFam = {};
  const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                      'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  try {
    const dm = await sf.query(`
      SELECT TO_CHAR(DT, 'YYYY-MM') AS YM,
             COUNT(*)               AS N_ROWS,
             COUNT(DISTINCT DT)     AS N_DAYS,
             SUM(SALE_Q)            AS SAL_Q,
             SUM(STK_Q)             AS STK_Q
        FROM ${D.T_DAY_18M}
       GROUP BY 1`);
    for (const r of dm) {
      const [ys, ms] = String(r.YM || '').split('-');
      const y = Number(ys);
      const mo = Number(ms);
      if (!Number.isFinite(y) || !Number.isFinite(mo) || mo < 1 || mo > 12) continue;
      dayFam[`${mo >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`}|${MONTH_ABBR[mo - 1]}`] = {
        hasSale:  Number(r.SAL_Q || 0) > 0,
        hasStock: Number(r.STK_Q || 0) > 0,
        saleRows: Number(r.N_ROWS || 0),
        days:     Number(r.N_DAYS || 0),
      };
    }
  } catch (e) {
    /* The snapshot has never been loaded, or the page's Fetch is mid-flight in a
       transaction. ACT then offers what the rollup offers, which is what it
       offered before this table existed. */
    console.warn(`[aks-nat-model] ${D.T_DAY_18M} month list unreadable: ${e.message}`);
  }

  /* WHAT THE DAY TABLE ADDS, AND WHAT IT IS NOT ALLOWED TO TAKE AWAY. It can only
     turn ACT on for a month, never off: LYSP and LYSM still read SLV_FCT_MTH_REF
     and hold twelve months where the day table holds none of them, and judging
     those two by this table would grey out figures that are there.

     `has` IS LEFT NULL WHERE IT WAS NULL. The page falls back to hasSale for
     every family when `has` is absent, so inventing {ACT: true} on a row that had
     no family answer would newly assert LYSP: false rather than leaving the
     question open. */
  const dayKey = (fyYear, fyMonth) => `${fyYear}|${fyMonth}`;
  const withDay = (m) => {
    const v = dayFam[dayKey(m.fyYear, m.fyMonth)];
    if (!v || !v.hasSale) return m;
    return { ...m,
      hasSale:   true,
      hasStock:  m.hasStock || v.hasStock,
      emptyRows: false,
      has:       m.has ? { ...m.has, ACT: true } : null };
  };
  /* A month ONLY the day table has. Its LYSP/LYSM are stated false rather than
     left open, because the reference table demonstrably does not carry it. */
  const dayOnly = Object.entries(dayFam)
    .filter(([k, v]) => v.hasSale
      && !rows.some(r => dayKey(r.FY_YEAR, String(r.FY_MONTH || '').toUpperCase()) === k)
      && !fam[k])
    .map(([k, v]) => {
      const [fyYear, fyMonth] = k.split('|');
      return { fyYear, fyMonth, label: `${fyMonth} · ${fyYear}`,
               saleRows: v.saleRows, stkRows: 0, stkDays: v.days, saleQ: null,
               hasSale: true, hasStock: v.hasStock, emptyRows: false,
               has: { ACT: true, LYSP: false, LYSM: false } };
    });

  /* ── THE BUDGET HAS ITS OWN CALENDAR, SO BGT GETS ITS OWN LIST ────────────
     BGT reads SLV_SALE_BGT (natModelDefs, T_SALE_BGT), not the actuals, so the
     months it can be pointed at are the budget's. Judging it by the actuals
     calendar offered APR..SEP 2026 — five months the budget has no row for — and
     hid OCT 2026..AUG 2027, including the whole of 2027-2028, which it does.

     Keyed on MONTH_DATE and mapped to the fiscal label here, the same way the day
     table is above, rather than on its short '2026-27' / 'Sep' spellings. */
  let bgtMonths = [];
  try {
    const bm = await sf.query(`
      SELECT TO_CHAR(MONTH_DATE, 'YYYY-MM') AS YM,
             COUNT(*)                        AS N_ROWS,
             SUM(SALE_Q)                     AS SAL_Q
        FROM ${D.T_SALE_BGT}
       GROUP BY 1`);
    bgtMonths = bm
      .map((r) => {
        const [ys, ms] = String(r.YM || '').split('-');
        const y = Number(ys);
        const mo = Number(ms);
        if (!Number.isFinite(y) || !Number.isFinite(mo) || mo < 1 || mo > 12) return null;
        const fyYear = mo >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
        const fyMonth = MONTH_ABBR[mo - 1];
        const hasSale = Number(r.SAL_Q || 0) > 0;
        return { fyYear, fyMonth, label: `${fyMonth} · ${fyYear}`,
                 rows: Number(r.N_ROWS || 0), hasSale,
                 emptyRows: Number(r.N_ROWS || 0) > 0 && !hasSale };
      })
      .filter(Boolean)
      .sort((a, b) => String(b.fyYear).localeCompare(String(a.fyYear))
        || order.indexOf(a.fyMonth) - order.indexOf(b.fyMonth));
  } catch (e) {
    console.warn(`[aks-nat-model] ${D.T_SALE_BGT} month list unreadable: ${e.message}`);
  }

  res.json({
    available: true,
    /* What a BGT reference can point at: the uploaded budget's own months. */
    bgtMonths,
    /* What an ALGO-block reference can point at: the plan base's own months. */
    baseMonths: baseMonths
      .map(r => ({
        fyYear: r.FY_YEAR, fyMonth: String(r.FY_MONTH || '').toUpperCase(),
        label: `${String(r.FY_MONTH || '').toUpperCase()} · ${r.FY_YEAR}`,
        rows: Number(r.N_ROWS || 0),
      }))
      .sort((a, b) => (a.fyYear === b.fyYear
        ? order.indexOf(a.fyMonth) - order.indexOf(b.fyMonth)
        : String(b.fyYear).localeCompare(String(a.fyYear)))),
    months: rows
      .map(r => ({
        fyYear: r.FY_YEAR, fyMonth: String(r.FY_MONTH || '').toUpperCase(),
        label: `${String(r.FY_MONTH || '').toUpperCase()} · ${r.FY_YEAR}`,
        saleRows: Number(r.SALE_ROWS || 0),
        stkRows: Number(r.STK_ROWS || 0),
        stkDays: Number(r.STK_N_DAYS || 0),
        saleQ: r.SAL_Q === null || r.SAL_Q === undefined ? null : Number(r.SAL_Q),
        /* Judged on the VALUES, not the row count — see the query above. */
        hasSale: Number(r.SAL_Q || 0) > 0,
        /* The stock side is the half that needs building, so the page can say
           "sale only" instead of showing six empty columns. */
        hasStock: Number(r.STK_Q || 0) > 0,
        /* Rows exist but hold nothing: the state that produced four blank columns
           on a sheet with no explanation. Named so the picker can say it. */
        emptyRows: Number(r.SALE_ROWS || 0) > 0 && !(Number(r.SAL_Q || 0) > 0),
        /* Per family, so a LYSP reference is judged on LYSP. Absent when the
           reference table could not be read, and the page then falls back to
           hasSale — the behaviour it had before. */
        has: fam[`${r.FY_YEAR}|${String(r.FY_MONTH || '').toUpperCase()}`] || null,
      }))
      /* ── AND THE MONTHS ONLY THE REFERENCE TABLE HAS ────────────────────────
         VW_MJ_MONTH_AVAILABLE is built from the ACTUALS, so it lists six months
         of 2026-27 and stops. LYSP and LYSM have all twelve on the same rows —
         marking the six was not enough when the other six were not in the list
         to mark. They are added here with hasSale false, which is true of ACT and
         is exactly what `has` then qualifies per family. */
      .concat(Object.entries(fam)
        .filter(([k, v]) => (v.LYSP || v.LYSM || v.ACT)
          && !rows.some(r => `${r.FY_YEAR}|${String(r.FY_MONTH || '').toUpperCase()}` === k))
        .map(([k, v]) => {
          const [fyYear, fyMonth] = k.split('|');
          return {
            fyYear, fyMonth, label: `${fyMonth} · ${fyYear}`,
            saleRows: 0, stkRows: 0, stkDays: 0, saleQ: null,
            hasSale: !!v.ACT, hasStock: false, emptyRows: false, has: v,
          };
        }))
      .concat(dayOnly)
      .map(withDay)
      // Newest fiscal year first, then FISCAL month order within it.
      .sort((a, b) => String(b.fyYear).localeCompare(String(a.fyYear))
        || order.indexOf(a.fyMonth) - order.indexOf(b.fyMonth)),
  });
}));

/* ── GET /periods ────────────────────────────────────────────────────────────
   The period picker, plus whether the plane is actually built for each one —
   which is what lets the page say "build first" instead of running and
   returning an empty sheet.
   ------------------------------------------------------------------------- */
router.get('/periods', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const rows = await sf.query(
    `SELECT d.PERIOD, d.FY_YEAR, d.PERIOD_LABEL, d.FY_MONTHS, d.NAT_DIV_MODEL,
            COUNT(m.PERIOD)            AS PLANE_ROWS,
            COUNT(DISTINCT m.STATE)    AS PLANE_STATES,
            MAX(m.BUILT_AT)            AS PLANE_BUILT_AT
       FROM ${T_PERIODS} d
       LEFT JOIN ${T_PLANE} m ON m.PERIOD = d.PERIOD
      WHERE d.IS_ACTIVE
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY d.FY_YEAR DESC, d.PERIOD`);
  res.json({
    periods: rows.map(r => ({
      period: r.PERIOD, fyYear: r.FY_YEAR, label: r.PERIOD_LABEL,
      fyMonths: r.FY_MONTHS, natDivModel: Number(r.NAT_DIV_MODEL || 0),
      planeRows: Number(r.PLANE_ROWS || 0),
      planeStates: Number(r.PLANE_STATES || 0),
      planeBuiltAt: isoDate(r.PLANE_BUILT_AT) || r.PLANE_BUILT_AT || null,
      isBuilt: Number(r.PLANE_ROWS || 0) > 0,
    })),
  });
}));

/* Resolve a request into a definition. Accepts a def id (built-in or stored) or
   an explicit band + level pair, so the create form can preview a combination it
   has not saved yet. ONE implementation, shared by /preview-count and /run —
   two would eventually disagree about what a request meant. */
async function resolveRequest(src) {
  const defs = await storedDefs();
  const def = D.resolveDef({
    defId:   src.def_id || src.defId || src.dim_type || null,
    band:    src.band || null,
    levelId: src.level_id || src.levelId || null,
    /* A column set may arrive as an array (JSON body) or pipe-joined (query
       string), so both are accepted before normalisation. */
    grain:   Array.isArray(src.grain) ? src.grain
           : (src.grain ? String(src.grain).split(/[|,]/) : null),
    filters: null,
  }, defs);
  if (!def) return null;
  /* The definition's own reference blocks are the DEFAULT; an explicit list on
     the request wins, because the run card lets a planner tick differently for
     one run without editing the shared definition.

     NOTHING IS FORCED. The two consumed blocks used to be re-added here whatever
     the caller sent; they are not any more, because the inputs they restate are
     always emitted under their algorithm names anyway (see natModelDefs.js's
     REF_BLOCKS header). An explicitly EMPTY list therefore means no reference
     blocks, which is a request this can now honour. */
  const explicit = src.ref_slots ?? src.refSlots;
  const asked = splitSlots(explicit);
  const refSlots = (explicit === undefined || explicit === null)
    ? [...new Set(def.refSlots || [])]
    : [...new Set(asked)];

  /* Month blocks, same rule: an explicit list wins, otherwise the definition's. */
  const mExplicit = src.month_blocks ?? src.monthBlocks;
  const mAsked = (Array.isArray(mExplicit) ? mExplicit
    : String(mExplicit || '').split(/[|,]/)).map(x => String(x).trim())
    .filter(x => D.MONTH_BY_SLOT[x]);
  const monthBlocks = (mExplicit === undefined || mExplicit === null)
    ? [...new Set(def.monthBlocks || [])]
    : [...new Set(mAsked)];

  /* THE MEASURE MONTH. Explicit wins; otherwise it defaults to the LAST month of
     the run's period, which is what a planner means by "this period" when they
     have not said otherwise. Resolved HERE so /preview-count and /run cannot
     disagree about which month a sheet is showing.

     Only looked up when a month block is actually ticked — otherwise this would
     be a warehouse round trip on every keystroke of the row-count estimate. */
  let measureFyYear  = String(src.measure_fy_year  || src.measureFyYear  || '').trim() || null;
  let measureFyMonth = String(src.measure_fy_month || src.measureFyMonth || '').trim().toUpperCase() || null;
  if (monthBlocks.length && (!measureFyYear || !D.isFyMonth(measureFyMonth))) {
    const rows = await sf.query(
      `SELECT FY_YEAR, FY_MONTHS FROM ${T_PERIODS} WHERE PERIOD = @period AND IS_ACTIVE`,
      { period: normPeriod(src.period) });
    if (rows.length) {
      const months = String(rows[0].FY_MONTHS || '').split(',')
        .map(x => x.trim().toUpperCase()).filter(D.isFyMonth);
      /* Last in FISCAL order, not last in the CSV — the CSV's order is not
         guaranteed, and APR..MAR is not alphabetical either. */
      const last = D.FY_MONTH_ORDER.filter(x => months.includes(x)).pop();
      if (last) { measureFyYear = String(rows[0].FY_YEAR); measureFyMonth = last; }
    }
  }

  /* MEASURE REFERENCES, same rule again: an explicit list wins, otherwise the
     definition's default. An explicitly EMPTY list therefore means "no reference
     blocks on this run", which is a request worth being able to make.

     RESOLVED AGAINST THE LIVE LIST, so an id naming a reference someone has since
     removed drops out here rather than reaching the query builder. The sheet is
     one block short and the run still produces; the run card reports what was
     actually carried, so the gap is visible. */
  const rExplicit = src.measure_refs ?? src.measureRefs;
  const rAsked = (Array.isArray(rExplicit) ? rExplicit
    : String(rExplicit || '').split(/[|,]/)).map(x => String(x).trim()).filter(Boolean);
  const wantedRefIds = (rExplicit === undefined || rExplicit === null)
    ? (def.measureRefIds || [])
    : rAsked;
  /* The base source has no reference blocks — they join the plane's month views
     at (STATE, MAJ_CAT), and the base is a different query over a different
     table. Reported as dropped by buildForDef rather than half-applied. */
  const measureRefs = wantedRefIds.length
    ? MRefs.resolveIds(wantedRefIds, await MRefs.ensureRefs())
    : [];

  /* THE TICKED MONTHS THEMSELVES, not just the period label they resolved to.
     A base sheet needs only (fiscal year, months, budget) and reads nothing from
     the plane, so it can run over a month set nobody seeded — see adhocShape.
     Carried here so /preview-count and /run compose it the same way. */
  const fyYear = String(src.fy_year || src.fyYear || '').trim();
  const months = (Array.isArray(src.months) ? src.months
    : String(src.months || '').split(/[|,]/))
    .map(x => String(x).trim().toUpperCase()).filter(D.isFyMonth);

  /* ── THE AUTO-FIX ALGO: A RUN'S OWN TICK ────────────────────────────────────
     Not stored on the definition, and that is deliberate for now. Every other
     option here has a definition-level default because it describes what a model
     TYPE is; the algo is a question asked OF a sheet — "re-cut these references
     by their margin density" — and a planner asks it of one run at a time.

     Keeping it off the definition also means no migration: NAT_MODEL_DEF gains no
     column, every saved type keeps running unchanged, and the run records the
     choice in SCOPE_JSON where the rest of a run's shape already lives. If a
     default is wanted later it is an ALTER plus a line here, the way
     db-scripts/372 added MEASURE_REFS.

     ABSENT MEANS OFF, and only an explicit truthy value turns it on — so every
     caller that predates this, including a saved run being re-run, produces the
     same sheet it always did. */
  const aRaw = src.algo ?? src.auto_fix ?? src.autoFix;
  const algo = aRaw === true || aRaw === 1
            || ['1', 'true', 'yes', 'on'].includes(String(aRaw ?? '').toLowerCase());

  /* ── THE AUTO_MODEL_FIX RULES ───────────────────────────────────────────────
     Normalised here, because everything past this point treats it as data that
     has already been checked: the query builder binds the values but never
     validates their SHAPE, and a rule object from the wire could be anything.

     STRUCTURE ONLY. Store keys are resolved against the base registry so an
     unknown column cannot reach the SQL; seasons are whitelisted in
     autoModelFixExpr against SSN_DOMAIN; the combination VALUES are free text by
     nature — they are whatever the store master holds — and are bound, never
     interpolated. */
  const amfRaw = src.auto_model_fix ?? src.autoModelFix ?? null;
  let autoModelFix = null;
  if (amfRaw && typeof amfRaw === 'object') {
    const keys = (Array.isArray(amfRaw.keys) ? amfRaw.keys : [])
      .map(x => String(x).trim().toUpperCase())
      .filter(k => { const c = BaseGrain.resolveCol(k); return c && c.side === 'store'; });
    const rules = (Array.isArray(amfRaw.rules) ? amfRaw.rules : []).map(r => ({
      combos: (Array.isArray(r && r.combos) ? r.combos : [])
        .filter(c => Array.isArray(c) && c.length === keys.length)
        .map(c => c.map(v => (v === null || v === undefined ? null : String(v)))),
      /* ── A TICK IS A REFERENCE AND A WEIGHT ─────────────────────────────────
         Accepted as {ref, pct} or as a bare prefix string, because rules recorded
         before weights existed are the second shape and a saved run must replay
         as the sheet it was. A bare string means 100%, which multiplies by one.

         THE PERCENTAGE IS CLAMPED, not just parsed. It reaches a multiply inside
         a GREATEST, so a NaN would make the whole row NULL and a wild value would
         silently dominate every MAX it appears in. Anything unreadable falls back
         to 100 — the weight that changes nothing. */
      bySsn: Object.fromEntries(Object.entries((r && r.bySsn) || {})
        .map(([s, p]) => [String(s).trim().toUpperCase(),
          (Array.isArray(p) ? p : []).map((x) => {
            const ref = String((x && typeof x === 'object' ? x.ref : x) || '').trim().toUpperCase();
            const raw = Number(x && typeof x === 'object' ? x.pct : 100);
            const pct = Number.isFinite(raw) ? Math.min(1000, Math.max(0, raw)) : 100;
            return { ref, pct };
          }).filter(x => x.ref)])
        .filter(([, p]) => p.length)),
    })).filter(r => r.combos.length && Object.keys(r.bySsn).length);
    if (keys.length && rules.length) autoModelFix = { keys, rules };
  }

  return { def, refSlots, monthBlocks, measureFyYear, measureFyMonth, measureRefs,
           fyYear, months, algo, autoModelFix };
}

function splitSlots(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[|,]/);
  return list.map(x => String(x).trim()).filter(x => D.REF_BY_SLOT[x]);
}

/* ── ONE PLACE THAT TURNS A DEFINITION INTO SQL ──────────────────────────────
   Two sources, two builders, and every caller goes through here so the preview
   and the run cannot disagree about what a type means.

     'plane'  natModelDefs.modelSql over SLV_SP_STATE_MAJCAT_MODEL — a band plus a
              grain, bound on PERIOD.
     'base'   natModelBaseGrain.baseModelSql over GOLD.V_GND_PLAN_BASE — a free
              grain over both masters, bound on the period's FY_YEAR and months,
              which is why the period is RESOLVED here rather than interpolated.

   Both return { sql, cols, binds, grain }, which is the shape the CTAS and the
   preview already expect, so nothing downstream needs to know which ran. */
async function buildForDef({ def, period, refSlots, monthBlocks, measureFyYear, measureFyMonth,
                            measureRefs, fyYear, months, algo, autoModelFix }) {
  if (def.source === 'base') {
    /* DEFINED IF IT EXISTS, COMPOSED IF IT DOES NOT. A seeded period wins, so an
       existing run keeps its exact months and budget; a month set nobody seeded
       is composed from what was ticked, because this sheet needs only the year,
       the months and the budget and writes nothing keyed on the period. */
    const shape = await BaseGrain.periodShape(period)
               || await BaseGrain.adhocShape(fyYear, months);
    if (!shape) {
      throw new Error(
        `Cannot resolve ${period || 'the period'} — no period definition, and no `
        + `fiscal year with an active period to take the budget from. Pick a fiscal `
        + `year and at least one month.`);
    }
    const built = BaseGrain.baseModelSql({
      grain: def.grain, shape, refSlots, measureRefs,
      driver: def.driver, filters: def.filters, algo, autoModelFix,
    });
    /* Month blocks and the measure month belong to the plane's joined views,
       which key on (STATE, MAJ_CAT); the base is a different query over a
       different table at store grain, so they are reported as dropped rather
       than silently ignored.

       MEASURE REFERENCES ARE NOT DROPPED HERE ANY MORE, and that was a real
       mistake: the algo blocks a reference reads live in the base's OWN view, so
       a base sheet is the natural place for them — and every model type the team
       has defined is a base type, so building the feature plane-only made it
       invisible. baseModelSql reports which ones its grain could serve. */
    return { ...built, monthBlocks: [], measureFyYear: null, measureFyMonth: null,
             source: 'base' };
  }
  return {
    ...D.modelSql({
      measureRefs,
      band: def.band, levelId: def.levelId, grain: def.grain,
      refSlots, monthBlocks, period, filters: def.filters,
      measureFyYear, measureFyMonth }),
    source: 'plane',
    /* ── THE ALGO IS BASE-ONLY, AND REPORTED AS DROPPED RATHER THAN IGNORED ───
       Every column in it divides by ST_COUNT — the stores that actually traded
       inside the reference's window — and counting stores needs store grain. The
       plane is one row per (PERIOD, STATE, MAJ_CAT, SSN); the stores were
       aggregated away before it existed, so there is nothing to count and no
       constant that stands in for it. Same reason month blocks are dropped here:
       said plainly, so a run card cannot promise a block this source has no way
       to produce. */
    algo: false, algoCols: [], autoModelFix: false,
  };
}

/* ── GET /preview-count ──────────────────────────────────────────────────────
   What a Run would produce, before producing it: the row count and the ACTUAL
   emitted width for the chosen shape and reference ticks.
   ------------------------------------------------------------------------- */
router.get('/preview-count', requirePermission(PERM), asyncHandler(async (req, res) => {
  const period = normPeriod(req.query.period);
  const resolved = await resolveRequest(req.query);
  if (!resolved) {
    return res.status(400).json({
      error: 'Unknown model type. Pass def_id, or band + level_id.',
    });
  }
  const { def, refSlots, monthBlocks, measureFyYear, measureFyMonth, measureRefs,
          fyYear, months, algo, autoModelFix } = resolved;

  const r = await buildForDef({ def, period, refSlots, monthBlocks, measureFyYear, measureFyMonth,
                                measureRefs, fyYear, months, algo, autoModelFix });
  const { sql, cols, binds, grain } = r;
  /* A COUNT over the same query is honest here BUT NOT free of the same trap
     articlePlan.js documents: Snowflake prunes select-list expressions a count
     does not need, so this counts ROWS correctly and proves nothing about the
     measures. It is used for sizing only. */
  const rows = await sf.scalar(`SELECT COUNT(*) FROM (${sql})`, binds);
  const planeRows = await sf.scalar(
    `SELECT COUNT(*) FROM ${T_PLANE} WHERE PERIOD = @period`, { period });

  /* The BUILT grain, not the definition's: buildForDef is what decides which
     columns actually keyed the query, and the card must describe the sheet it is
     about to produce rather than the one that was asked for. */
  const desc = describeDef(def, grain);

  res.json({
    period,
    defId: def.defId, defName: def.defName,
    band: def.band, levelId: def.levelId, grain: desc.grain,
    bandLabel: desc.bandLabel,
    levelLabel: desc.levelLabel,
    rows: Number(rows || 0),
    planeRows: Number(planeRows || 0),
    isBuilt: Number(planeRows || 0) > 0,
    columns: cols.length,
    /* modelSql's own answer, not the request's: it DROPS month blocks when there
       is no month to bind, and the page must show what will actually be emitted. */
    refSlots, monthBlocks: r.monthBlocks,
    measureFyYear: r.measureFyYear, measureFyMonth: r.measureFyMonth,
    /* Again modelSql's own answer: a reference that failed normalisation, or that
       the base source drops whole, must not still be named on the run card. */
    measureRefs: (r.measureRefs || []).map(x => ({
      refId: x.refId, refName: x.refName, refPrefix: x.refPrefix,
      source: x.source, months: D.measureRefMonths(x), monthsLabel: D.measureRefLabel(x),
    })),
    derived: desc.derived,
    changesGrain: desc.changesGrain,
    /* The builder's answer again, not the request's: the algo is base-only and
       emits nothing for a reference whose source cannot reach AUTO_FIX, so the
       card counts what will be on the sheet. */
    algo: !!r.algo,
    algoCols: (r.algoCols || []).length,
    /* The builder's answer, so a rule set this grain cannot key on — no SSN, or a
       store column that was not picked — shows as off rather than as configured. */
    autoModelFix: !!r.autoModelFix,
    suggestedFormat: Number(rows || 0) > XLSX_MAX_ROWS ? 'csv' : 'xlsx',
  });
}));

/* ── POST /run ───────────────────────────────────────────────────────────────
   Start a run. Returns immediately with a runId; the work happens in
   setImmediate and is polled.

   IT DOES NOT BUILD THE PLANE. If the plane is empty for the period this 409s
   with the endpoint to call, because building belongs to ml-engine and giving
   this table a second writer is how two copies of the allocation logic start
   disagreeing. See the file header.
   ------------------------------------------------------------------------- */
router.post('/run', requirePermission(PERM), asyncHandler(async (req, res) => {
  const body   = req.body || {};
  const period = normPeriod(body.period);

  if (!period) return res.status(400).json({ error: 'A period is required.' });
  const resolved = await resolveRequest(body);
  if (!resolved) {
    return res.status(400).json({
      error: 'Unknown model type. Pass def_id (a built-in or a saved definition), '
           + 'or band + level_id.',
    });
  }
  const { def, refSlots, monthBlocks, measureFyYear, measureFyMonth, measureRefs,
          fyYear, months, algo, autoModelFix } = resolved;

  /* ── BOTH GATES ARE THE PLANE'S, AND ONLY THE PLANE'S ──────────────────────
     They used to run before anything looked at the source, which made a base
     sheet wait for a plane it never reads and refuse a month set it does not
     need. A base run touches SLV_SP_STATE_MAJCAT_MODEL nowhere: it reads
     GOLD.V_GND_PLAN_BASE and uses the period for a WHERE clause and a budget.

     THE PLANE PATH STILL REFUSES BOTH, and must. A period there is the DELETE
     scope of the build, so running against an unbuilt one gives an empty sheet
     and inventing one would split the plane between two scope keys. */
  if (def.source !== 'base') {
    const defined = await sf.scalar(
      `SELECT COUNT(*) FROM ${T_PERIODS} WHERE PERIOD = @period AND IS_ACTIVE`, { period });
    if (!Number(defined || 0)) {
      return res.status(422).json({
        error: `${period} is not an active period in SLV_STATE_SSN_PERIOD_DEF. `
             + 'Seed it (db-scripts/325 or 328) before building or running.',
      });
    }

    const planeRows = await sf.scalar(
      `SELECT COUNT(*) FROM ${T_PLANE} WHERE PERIOD = @period`, { period });
    if (!Number(planeRows || 0)) {
      return res.status(409).json({
        error: `The STATE x MAJ_CAT plane has no rows for ${period}. Build it first — `
             + 'POST /api/aks-state-ssn/majcat/build — then run. Note that build needs the '
             + 'STATE-SSN plane for the same period, because the maj-cat plane renormalises '
             + 'onto its per-season fix.',
        needsBuild: true, period,
      });
    }
  }

  // Trimmed and capped rather than rejected: a name is a label, and losing the
  // run to protect the label would be the wrong trade.
  const runName = (String(body.run_name || '').replace(/\s+/g, ' ').trim() || null);

  const runId = newRunId();
  const table = runTableName(runId);
  const built = await buildForDef({ def, period, refSlots, monthBlocks, measureFyYear, measureFyMonth,
                                measureRefs, fyYear, months, algo, autoModelFix });
  const { sql, cols, binds, grain } = built;
  const aliases = cols.map(([alias]) => alias);

  runJobs.set(runId, { status: 'running', stage: 'starting', rows: 0, error: null });

  await sf.query(
    `INSERT INTO ${T_RUN_LOG}
       (RUN_ID, RUN_NAME, CREATED_BY, STATUS, DIM_TYPE, PERIOD,
        REF_SLOTS, SCOPE, COLS, COL_COUNT, RESULT_TABLE,
        DEF_ID, DEF_NAME, LEVEL_ID, GRAIN, MONTH_BLOCKS,
        MEASURE_FY_YEAR, MEASURE_FY_MONTH, SOURCE)
     SELECT @rid, @name, @by, 'running', @dt, @period,
            PARSE_JSON(@slots), PARSE_JSON(@scope), PARSE_JSON(@cols), @cc, @tbl,
            @defid, @defname, @lvl, PARSE_JSON(@grain), PARSE_JSON(@months),
            @mfy, @mmonth, @src`,
    {
      rid: runId, name: runName?.slice(0, 200) || null,
      by: (req.user && req.user.username) || 'system',
      /* DIM_TYPE carries the BAND. It kept its name from db-scripts/345 so the
         existing rows stay meaningful; LEVEL_ID is the new axis, and without it a
         STATE run at MAJ_CAT level and one at DIV level would be
         indistinguishable in the log despite meaning different things. */
      /* NULL for a base run, which has no band. The column was named DIM_TYPE in
         db-scripts/345 and keeps that name so existing rows stay meaningful. */
      dt: def.band || null, period,
      /* WHICH SOURCE PRODUCED THIS SHEET. Two runs of "PUJA x MAJ_CAT" from the
         two sources are different sheets, and without this the history cannot
         tell them apart. */
      src: built.source || def.source || 'plane',
      defid: def.defId || null,
      defname: def.defName || null,
      lvl: def.levelId || null,
      /* The column set, always. LEVEL_ID is NULL for a hand-picked grain, and
         without this two runs at different grains would be indistinguishable
         apart from their row counts. */
      grain: JSON.stringify(grain),
      months: JSON.stringify(built.monthBlocks),
      /* NULL when no month block was carried, so a run cannot claim a measure
         month it never read. */
      mfy: built.measureFyYear, mmonth: built.measureFyMonth,
      slots: JSON.stringify(refSlots),
      scope: JSON.stringify({
        period, def_id: def.defId, def_name: def.defName,
        band: def.band, level_id: def.levelId, grain,
        filters: def.filters || null, ref_slots: refSlots,
        month_blocks: built.monthBlocks,
        measure_fy_year: built.measureFyYear,
        measure_fy_month: built.measureFyMonth, run_name: runName,
        /* THE MONTHS, NOT JUST THE IDS. A reference is shared and editable, so
           recording only its id would leave a logged run unable to say which
           months its own columns were averaged over the moment someone corrects
           the reference. The id is kept beside them to trace it back. */
        measure_refs: (built.measureRefs || []).map(x => ({
          ref_id: x.refId, ref_name: x.refName, ref_prefix: x.refPrefix,
          source: x.source, entries: x.entries,
        })),
        /* THE COLUMNS, NOT JUST THE FLAG. Re-running a logged run has to be able
           to say what the algo actually emitted, and that depends on the grain
           and on each reference's source — neither recoverable from `true`. */
        algo: !!built.algo,
        algo_cols: built.algoCols || [],
        /* The RULES, not just the flag — a logged run has to be able to say which
           references it chose between, for which bands, in which season. */
        auto_model_fix: autoModelFix || null,
        /* ── THE TICKED MONTHS, SO A RE-RUN IS A RE-RUN ────────────────────────
           PERIOD alone is not enough to rebuild a base sheet. adhocShape lets a
           run cover a month set nobody seeded as a period, and those runs record
           a period label that resolves to nothing — so replaying from the label
           would either fail or quietly read different months. Recorded here
           beside everything else the run read. */
        fy_year: fyYear || null,
        months: months || [],
      }),
      cols: JSON.stringify(aliases), cc: aliases.length, tbl: table,
    });

  res.json({
    runId, runName, period,
    defId: def.defId, defName: def.defName,
    band: def.band, levelId: def.levelId, grain,
    columns: aliases.length, refSlots, monthBlocks: built.monthBlocks,
    measureFyYear: built.measureFyYear, measureFyMonth: built.measureFyMonth,
    measureRefs: (built.measureRefs || []).map(x => ({
      refId: x.refId, refName: x.refName, refPrefix: x.refPrefix,
      source: x.source, monthsLabel: D.measureRefLabel(x),
    })),
    derived: D.isDerivedGrain(grain),
    algo: !!built.algo,
    algoCols: (built.algoCols || []).length,
    autoModelFix: !!built.autoModelFix,
  });

  setImmediate(async () => {
    const job = runJobs.get(runId);
    const t0 = Date.now();
    try {
      job.stage = 'materialising';
      await sf.query(
        `CREATE OR REPLACE TABLE ${RESULT_SCHEMA}."${table}" AS ${sql}`, binds, { warehouse: LOAD_WH });

      job.stage = 'counting';
      const n = await sf.scalar(`SELECT COUNT(*) FROM ${RESULT_SCHEMA}."${table}"`);
      const builtAt = await sf.scalar(
        `SELECT MAX(BUILT_AT) FROM ${T_PLANE} WHERE PERIOD = @period`, { period });

      await sf.query(
        `UPDATE ${T_RUN_LOG}
            SET STATUS = 'done', ROW_COUNT = @n, DURATION_MS = @ms, PLANE_BUILT_AT = @built
          WHERE RUN_ID = @rid`,
        { n: Number(n || 0), ms: Date.now() - t0, built: builtAt || null, rid: runId });

      job.status = 'done'; job.stage = 'done'; job.rows = Number(n || 0);
      pruneRunTables().catch(e => console.warn(`[aks-nat-model] prune: ${e.message}`));
      console.log(`[aks-nat-model] run ${runId} `
        + `(${def.band}/${grain.join('+')}/${period}) -> ${n} rows`);
    } catch (e) {
      job.status = 'failed'; job.stage = 'failed'; job.error = e.message;
      await sf.query(
        `UPDATE ${T_RUN_LOG}
            SET STATUS = 'failed', ERROR = @err, RESULT_TABLE = NULL, DURATION_MS = @ms
          WHERE RUN_ID = @rid`,
        { err: String(e.message).slice(0, 4000), ms: Date.now() - t0, rid: runId })
        .catch(() => {});
      console.error(`[aks-nat-model] run ${runId} FAILED: ${e.message}`);
    }
    setTimeout(() => runJobs.delete(runId), 60 * 60 * 1000);
  });
}));

/* ── GET /run/status/:runId ───────────────────────────────────────────────── */
router.get('/run/status/:runId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { runId } = req.params;
  if (!isRunId(runId)) return res.status(400).json({ error: 'Bad run id.' });

  // Memory first for the stage, then the log table so a restart mid-run still
  // answers rather than 404ing a run that is genuinely recorded.
  const job = runJobs.get(runId);
  if (job) return res.json({ runId, ...job });

  const loaded = await loadRun(runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row } = loaded;
  res.json({
    runId, status: String(row.STATUS), stage: String(row.STATUS),
    rows: Number(row.ROW_COUNT || 0), error: row.ERROR || null,
  });
}));

/* ── GET /runs ───────────────────────────────────────────────────────────────
   The saved-runs list. `openable` is false for a pruned run — the row stays so
   the name is not lost, and the page greys it rather than hiding it.
   ------------------------------------------------------------------------- */
router.get('/runs', requirePermission(PERM), asyncHandler(async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 25, 200);
  const rows = await sf.query(
    `SELECT RUN_ID, RUN_NAME, DIM_TYPE, PERIOD, STATUS, CREATED_AT, CREATED_BY,
            ROW_COUNT, COL_COUNT, REF_SLOTS, RESULT_TABLE, DURATION_MS, ERROR,
            PLANE_BUILT_AT, DEF_ID, DEF_NAME, LEVEL_ID, GRAIN, SCOPE,
            /* Read for the run card (runDetail). SCOPE carries these too on a
               modern row, but a row written before a field joined SCOPE still has
               the column — so the column is the better answer where both exist. */
            SOURCE, MONTH_BLOCKS, MEASURE_FY_YEAR, MEASURE_FY_MONTH
       FROM ${T_RUN_LOG} ORDER BY CREATED_AT DESC LIMIT ${limit}`);
  res.json({
    runs: rows.map(r => {
      let slots = [];
      try { slots = typeof r.REF_SLOTS === 'string' ? JSON.parse(r.REF_SLOTS) : (r.REF_SLOTS || []); }
      catch (_) { slots = []; }
      return {
        runId: r.RUN_ID,
        runName: r.RUN_NAME || null,
        displayName: r.RUN_NAME || `${r.DEF_NAME || r.DIM_TYPE} · ${r.PERIOD}`,
        band: r.DIM_TYPE, levelId: r.LEVEL_ID || null,
        defId: r.DEF_ID || null, defName: r.DEF_NAME || null,
        levelLabel: D.NAT_LEVELS[r.LEVEL_ID]
          ? D.NAT_LEVELS[r.LEVEL_ID].label
          : (() => {
              try {
                const g = typeof r.GRAIN === 'string' ? JSON.parse(r.GRAIN) : r.GRAIN;
                if (!g || !g.length) return null;
                /* Base grains resolve through the base's registry — see the note
                   in runDetail. Without this a base run reads "(nothing
                   selected)" in the saved-runs list despite having a grain. */
                return String(r.SOURCE || '').toLowerCase() === 'base'
                  ? g.map(id => (BaseGrain.resolveCol(id) || {}).label || id).join(' × ')
                  : D.grainLabel(D.normaliseGrain(g));
              } catch (_) { return null; }
            })(),
        period: r.PERIOD, status: String(r.STATUS),
        createdAt: r.CREATED_AT, createdBy: r.CREATED_BY,
        rows: Number(r.ROW_COUNT || 0), columns: Number(r.COL_COUNT || 0),
        refSlots: slots, durationMs: Number(r.DURATION_MS || 0),
        error: r.ERROR || null, planeBuiltAt: r.PLANE_BUILT_AT || null,
        openable: String(r.STATUS) === 'done' && !!r.RESULT_TABLE,
        /* ── WHAT IT WOULD TAKE TO RUN THIS AGAIN ────────────────────────────
           A body ready to POST straight back to /run. Served from the run's own
           SCOPE rather than rebuilt from the definition, because the two are not
           the same thing: a run may have ticked different references, or a
           different month set, than the shared type says — that is the whole
           point of the per-run ticks — and replaying the TYPE would silently
           produce a different sheet under the same name.

           NULL when the scope cannot be replayed, and the button is disabled
           rather than hidden, so an old run says why instead of looking broken.

           IT RE-RUNS, IT DOES NOT OVERWRITE. /run always mints a new RUN_ID, so
           the original row and its result table are untouched. */
        rerun: rerunBody(r),
        /* Everything the run card shows when it is opened — see runDetail. */
        detail: runDetail(r),
      };
    }),
  });
}));

/* WHAT A LOGGED RUN WAS, for the ⓘ on the saved-runs list.
   ------------------------------------------------------------------------
   THE SAVED-RUNS LIST SHOWED A NAME, A TYPE AND A COUNT, and none of the three
   answers the question that actually gets asked of an old run: which references
   were in it, over which months, under which rules. The Re-run button already
   replays all of that, so the information was in the row the whole time — it was
   simply never surfaced.

   READ FROM SCOPE, NOT REBUILT FROM THE DEFINITION. The two are not the same
   thing: a run may have ticked different references or a different month set than
   the shared type says, which is the point of the per-run ticks, and describing
   the type would put a confident wrong answer on a run that did something else.
   This is the same argument rerunBody makes, and both read the same field so a
   card and a replay cannot disagree.

   THE REFERENCE MONTHS ARE THE RUN'S OWN. SCOPE stores each reference whole —
   name, prefix, entries — precisely so a card can say what its columns were
   averaged over after someone has edited or deleted that reference. Resolving
   the id against today's list would report months the sheet never used.

   NULL-SAFE THROUGHOUT: rows written before any given field existed simply omit
   it, and a card that says "not recorded" is worth more than one that cannot
   open. */
function runDetail(row) {
  let s = row.SCOPE;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch (_) { s = null; } }
  if (!s || typeof s !== 'object') s = {};
  const parse = (v) => {
    try { return typeof v === 'string' ? JSON.parse(v) : (v || null); }
    catch (_) { return null; }
  };
  const grain = s.grain || parse(row.GRAIN) || [];
  const monthBlocks = Array.isArray(s.month_blocks) ? s.month_blocks
    : (parse(row.MONTH_BLOCKS) || []);

  /* The MONTHS the sheet covered. A named period resolves its own, so an ad-hoc
     month set is the only case SCOPE records explicitly — reported when present
     and left out rather than guessed at when not. */
  const months = Array.isArray(s.months) ? s.months : [];

  const refs = (Array.isArray(s.measure_refs) ? s.measure_refs : [])
    .filter(x => x && typeof x === 'object')
    .map(x => ({
      refId: x.ref_id || null,
      refName: x.ref_name || x.ref_prefix || '(unnamed)',
      refPrefix: x.ref_prefix || null,
      source: x.source || null,
      /* Rendered from the run's OWN entries through the same formatter the
         picker uses, so the card and the chip read identically. */
      monthsLabel: (() => {
        try { return D.measureRefLabel({ source: x.source, entries: x.entries || [] }); }
        catch (_) { return null; }
      })(),
    }));

  const amf = s.auto_model_fix || null;
  return {
    source: String(row.SOURCE || s.source || 'plane').toLowerCase(),
    band: row.DIM_TYPE || s.band || null,
    levelId: row.LEVEL_ID || s.level_id || null,
    grain,
    /* A BASE GRAIN IS NOT A PLANE GRAIN. normaliseGrain drops what it does not
       recognise, and it recognises none of the base's B_* columns — so every base
       run labelled itself "(nothing selected)" while naming four real columns.
       The base has its own registry, and the preview route already resolves
       through it; this is the same call. */
    grainLabel: (() => {
      try {
        if (!grain.length) return null;
        return String(row.SOURCE || '').toLowerCase() === 'base'
          ? grain.map(id => (BaseGrain.resolveCol(id) || {}).label || id).join(' × ')
          : D.grainLabel(D.normaliseGrain(grain));
      } catch (_) { return null; }
    })(),
    period: s.period || row.PERIOD || null,
    fyYear: s.fy_year || null,
    months,
    measureFyYear: s.measure_fy_year || row.MEASURE_FY_YEAR || null,
    measureFyMonth: s.measure_fy_month || row.MEASURE_FY_MONTH || null,
    refs,
    monthBlocks,
    refSlots: Array.isArray(s.ref_slots) ? s.ref_slots : (parse(row.REF_SLOTS) || []),
    filters: s.filters || null,
    algo: !!s.algo,
    algoCols: Array.isArray(s.algo_cols) ? s.algo_cols.length : 0,
    /* The RULES, summarised: how many, and over which store columns. The whole
       rule set is on the row for anyone who needs it, but a card wants the shape
       rather than the contents. */
    autoModelFix: amf ? {
      keys: Array.isArray(amf.keys) ? amf.keys : [],
      rules: Array.isArray(amf.rules) ? amf.rules.length : 0,
    } : null,
  };
}

/* The scope of a logged run, turned back into a /run request body.
   ------------------------------------------------------------------------
   MEASURE REFERENCES ARE STORED AS OBJECTS AND WANTED AS IDS. SCOPE keeps the
   whole reference — name, prefix, months — because a logged run has to be able
   to say what its columns were averaged over even after someone edits or removes
   the reference. resolveRunScope wants ids. Mapping here rather than teaching the
   resolver a second shape keeps one contract on the way in.

   A reference deleted since the run drops out at resolve time and the sheet comes
   back one block short, which the run card reports — better than refusing to
   re-run at all. */
function rerunBody(row) {
  let s = row.SCOPE;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch (_) { return null; } }
  if (!s || typeof s !== 'object') return null;
  if (!s.period && !row.PERIOD) return null;

  const refIds = Array.isArray(s.measure_refs)
    ? s.measure_refs.map(x => (x && typeof x === 'object') ? x.ref_id : x).filter(Boolean)
    : [];
  return {
    period:      s.period || row.PERIOD,
    def_id:      s.def_id || row.DEF_ID || undefined,
    band:        s.def_id ? undefined : (s.band || row.DIM_TYPE || undefined),
    level_id:    s.def_id ? undefined : (s.level_id || row.LEVEL_ID || undefined),
    run_name:    s.run_name || row.RUN_NAME || null,
    ref_slots:   Array.isArray(s.ref_slots) ? s.ref_slots : [],
    month_blocks: Array.isArray(s.month_blocks) ? s.month_blocks : [],
    measure_refs: refIds,
    measure_fy_year:  s.measure_fy_year  || undefined,
    measure_fy_month: s.measure_fy_month || undefined,
    /* Absent on runs logged before the algo existed, and absent means off — so an
       old run replays as the sheet it was, not as a wider one. */
    algo: !!s.algo,
    /* Replayed whole, so re-running reproduces the same choice of reference per
       band and season — not just the same columns. */
    auto_model_fix: s.auto_model_fix || null,
    /* Only for a month set nobody seeded; a named period resolves without them. */
    fy_year: s.fy_year || undefined,
    months:  Array.isArray(s.months) ? s.months : undefined,
  };
}

/* ── GET /store-combos ───────────────────────────────────────────────────────
   The distinct combinations of one or more STORE columns, for the AUTO_MODEL_FIX
   rule builder: pick winter band and puja status and this is the eight or ten
   pairs that actually exist, rather than the cross product of two lists most of
   which no store is in.

   FROM THE STORE MASTER, not from the plan base. The base is seven million rows
   and the answer is a property of the stores; SLV_DIM_STORE is 666. Counted, so
   the picker can say how many stores stand behind a combination — a pair with one
   store is usually a data problem rather than a planning group.

   THE SAME EXPRESSIONS THE GRAIN USES, through resolveCol, so a combination
   listed here matches the rows the sheet will key on — including the
   '(no store-master row)' and '(blank)' labels those expressions produce.
   ------------------------------------------------------------------------- */
router.get('/store-combos', requirePermission(PERM), asyncHandler(async (req, res) => {
  const asked = String(req.query.keys || '').split(/[|,]/)
    .map(x => x.trim().toUpperCase()).filter(Boolean);
  const cols = asked.map(BaseGrain.resolveCol).filter(Boolean)
    .filter(c => c.side === 'store');
  if (!cols.length) {
    return res.status(400).json({ error: 'Pass one or more store columns as keys=ST_A|ST_B.' });
  }
  /* resolveCol's store expressions are written against `s` — the store master —
     EXCEPT B_STATE, whose STATE_EXPR reads `al.STATE_CANON` from SLV_STATE_ALIAS.
     Without the alias join, picking STATE failed with "invalid identifier
     'AL.STATE_CANON'" (operator, 15-Oct-2026). Joined only when an expression
     needs it, with the same ON clause every other STATE_EXPR query uses. */
  const sel = cols.map((c, i) => `${c.expr} AS ${sf.q(`K${i}`)}`).join(',\n           ');
  const needsAlias = cols.some(c => /\bal\./.test(c.expr));
  const rows = await sf.query(
    `SELECT ${sel}, COUNT(*) AS N_STORES
       FROM ${BaseGrain.T_STORE} s
       ${needsAlias ? `LEFT JOIN ${BaseGrain.T_ALIAS} al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))` : ''}
      GROUP BY ${cols.map((_, i) => i + 1).join(', ')}
      ORDER BY ${cols.map((_, i) => i + 1).join(', ')}`);
  res.json({
    keys: cols.map(c => ({ id: c.id, label: c.label })),
    combos: rows.map(r => ({
      values: cols.map((_, i) => r[`K${i}`]),
      stores: Number(r.N_STORES || 0),
    })),
  });
}));

/* ── GET /run/:runId/report ───────────────────────────────────────────────────
   THE REPORT VIEW'S SHAPE AND ITS TOTALS, in one call.

   TOTALS CANNOT COME FROM THE PREVIEW. That returns a PAGE — a hundred rows of
   four thousand — so summing what the page holds would put a confident number at
   the foot of the report that is wrong by whatever is on the other pages. This
   aggregates the stored result table, so a total is the whole sheet's.

   ONLY THE COLUMNS THAT SUM ARE SUMMED. A ratio, a percentage and a distinct
   count each get nothing rather than a number nobody should read — which is
   exactly the set of cells the planner's own workbook leaves empty in its SUM
   row. See REPORT_SPEC in natModelDefs.js.
   ------------------------------------------------------------------------- */
router.get('/run/:runId/report', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done' || !row.RESULT_TABLE) {
    return res.status(409).json({ error: 'Run has no stored result. Run again.' });
  }

  /* The reference prefixes this sheet carries, longest-first inside
     reportColumn. Read from the run's own scope so a sheet opened from history
     is classified by the references IT used. */
  const { prefixes, refName } = runRefs(row);

  const columns = cols.map(alias => {
    const c = D.reportColumn(alias, prefixes);
    return {
      key: alias, suffix: c.suffix, group: c.group,
      /* The BAND — the merged row above the headers in the workbook. The
         reference's NAME, not its prefix: the prefix is already in every header
         under it, and the name is what a planner called the comparison. */
      band: c.ref ? (refName[c.ref] || c.ref) : null,
      bandKey: c.ref || null,
      scale: c.scale || null,
      format: c.format || 'num',
      total: !!c.total,
      /* WHETHER IT OPENS TICKED. The planner's own workbook column-hiding, turned
         into a default — see REPORT_DEFAULT_* in natModelDefs.js. Every other
         column is still served and still one tick away; this decides what the
         report READS as before anyone touches it. */
      on: D.reportDefaultOn(alias, c),
    };
  });

  /* One aggregate over the whole table, only over what sums. */
  const summable = columns.filter(c => c.total).map(c => c.key);
  let totals = {};
  if (summable.length) {
    const sel = summable.map(k => `SUM(${sf.q(k)}) AS ${sf.q(k)}`).join(',\n           ');
    const r = await sf.queryOne(
      `SELECT ${sel} FROM ${RESULT_SCHEMA}."${runTableName(row.RUN_ID)}"`);
    totals = r || {};
  }

  res.json({
    runId: row.RUN_ID,
    rows: Number(row.ROW_COUNT || 0),
    groups: D.REPORT_GROUPS,
    columns,
    totals,
  });
}));

/* ── GET /run/:runId/preview ──────────────────────────────────────────────────
   Rows come back as ARRAYS in COLS order, not objects. ~50 repeated keys per row
   would be most of the payload, and the order has to be the run's own anyway.
   ------------------------------------------------------------------------- */
router.get('/run/:runId/preview', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols, refSlots } = loaded;

  if (String(row.STATUS) === 'running') {
    return res.status(409).json({ error: 'Run is still going. Poll status.' });
  }
  if (String(row.STATUS) === 'failed') {
    return res.status(409).json({ error: row.ERROR || 'Run failed.' });
  }
  if (!row.RESULT_TABLE) {
    return res.status(410).json({
      error: `This run's result table has been pruned — only the newest ${NAT_RUN_KEEP} `
           + 'are kept on disk. Run again to rebuild it.',
    });
  }

  /* The grain the sheet was keyed on. Older rows predate db-scripts/347 and have
     none, so LEVEL_ID is the fallback — a run must stay readable either way. */
  const runSource = String(row.SOURCE || 'plane').toLowerCase() === 'base' ? 'base' : 'plane';
  let runGrain = [];
  try {
    const raw = typeof row.GRAIN === 'string' ? JSON.parse(row.GRAIN) : row.GRAIN;
    /* A base run's grain names master columns; grainOf validates against the
       plane's registry and would drop every one of them. */
    runGrain = runSource === 'base'
      ? (raw || []).map(x => String(x).toUpperCase()).filter(x => BaseGrain.resolveCol(x))
      : D.grainOf(row.LEVEL_ID, raw);
  } catch (_) { runGrain = runSource === 'base' ? [] : D.grainOf(row.LEVEL_ID, null); }

  /* ── WHAT EVERY COLUMN IS, AND HOW EACH CELL WAS COMPUTED ──────────────────
     The grid shows a formula card on the header and, on a cell, the same formula
     with THAT ROW's values substituted in. Generated from the same structures
     that built the query rather than kept as a second list, so a formula cannot
     describe a sheet the query did not produce. */
  let colDocs = null;
  if (runSource === 'base') {
    const slots = BaseGrain.REF_COLS.map(r => r[0]).filter(x => cols.includes(x));
    const driver = (await storedDefs()).find(d => d.defId === row.DEF_ID)?.driver
                || BaseGrain.DEFAULT_DRIVER;
    let shape = null;
    try { shape = await BaseGrain.periodShape(row.PERIOD); } catch (_) { /* period gone */ }
    colDocs = BaseGrain.baseDocs({
      grain: runGrain, slots, driver, shape,
      months: shape ? shape.months : [],
    });
  }

  const limit  = Math.min(parseInt(req.query.limit, 10) || 100, PREVIEW_MAX);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const table  = runTableName(row.RUN_ID);
  const data   = await sf.query(
    `SELECT * FROM ${RESULT_SCHEMA}."${table}" LIMIT ${limit} OFFSET ${offset}`);

  res.json({
    runId: row.RUN_ID, runName: row.RUN_NAME || null,
    defId: row.DEF_ID || null, defName: row.DEF_NAME || null,
    band: row.DIM_TYPE, levelId: row.LEVEL_ID || null, grain: runGrain,
    bandLabel:  D.NAT_BANDS[row.DIM_TYPE] ? D.NAT_BANDS[row.DIM_TYPE].label : (row.DIM_TYPE || null),
    /* ── EACH SOURCE LABELS ITS OWN GRAIN ──────────────────────────────────────
       D.grainLabel reads the PLANE's registry and does `GRAIN_BY_ID[c].label`
       with no guard, so a base grain — B_*, ST_*, PR_*, REV_* — threw
       "Cannot read properties of undefined (reading 'label')" and took the whole
       preview down with it. A base run has no LEVEL_ID either, so nothing
       short-circuited it: opening any base sheet hit this.

       describeDef already resolves a base grain through BaseGrain's own registry.
       Using it here keeps one answer for what a grain is called. */
    levelLabel: D.NAT_LEVELS[row.LEVEL_ID]
      ? D.NAT_LEVELS[row.LEVEL_ID].label
      : (runGrain.length
          ? (runSource === 'base'
              ? runGrain.map(id => (BaseGrain.resolveCol(id) || {}).label || id).join(' × ')
              : D.grainLabel(runGrain))
          : null),
    period: row.PERIOD,
    columns: cols, refSlots,
    total: Number(row.ROW_COUNT || 0),
    rows: data.map(r => cols.map(c => isoDate(r[c] ?? null))),
    /* The full list, filtered to what THIS sheet actually emitted — a coarser
       level drops them, and marking a header that is not there would be noise. */
    /* Which month the measure columns belong to. Without it SAL_V is a number
       with no period attached — and the run's own period is the WRONG answer
       whenever a different measure month was bound, which is the whole point of
       keying those views on the month. */
    measureFyYear: row.MEASURE_FY_YEAR || null,
    measureFyMonth: row.MEASURE_FY_MONTH || null,
    nullByDesign: D.NULL_BY_DESIGN.filter(a => cols.includes(a)),
    source: runSource,
    /* ── THE LEVELS THIS SHEET CAN BE REPORTED AT ──────────────────────────────
       Its own product hierarchy, coarse to fine. Each becomes one sheet in an
       .xlsx export, re-run at that grain. Served from the RUN's grain rather than
       the form's, so exporting a sheet opened from history offers the levels that
       sheet actually has. Plane runs get none — see writeLevelWorkbook. */
    levels: runSource === 'base' ? BaseGrain.levelsOf(runGrain) : [],
    /* Per-column { formula, note, group }. Null for a plane run, which is
       documented by natModelColumnDocs.js on the client instead. */
    colDocs,
    derived: runGrain.length ? D.isDerivedGrain(runGrain) : D.isDerived(row.LEVEL_ID),
  });
}));

/* ── Export ticket ───────────────────────────────────────────────────────────
   A 300MB file has to reach disk without passing through the JS heap, which
   needs a real browser navigation — and a navigation cannot carry an
   Authorization header. Rather than teach requireAuth about ?token= (which would
   put session JWTs into URLs, history and access logs across the whole API),
   this mints a two-minute, one-run, no-permission ticket on an authenticated
   call. Losing it costs one file, not a session. Same contract as
   articlePlan.js — deliberately a JWT under the same secret, not a bespoke HMAC.
   ------------------------------------------------------------------------- */
const EXPORT_TICKET_TTL_SEC = 120;
const EXPORT_TICKET_TYP     = 'nat-export-dl';

function mintExportTicket(runId, user) {
  return require('jsonwebtoken').sign(
    { typ: EXPORT_TICKET_TYP, rid: runId, u: user || null },
    JWT_SECRET, { expiresIn: EXPORT_TICKET_TTL_SEC });
}

function verifyExportTicket(ticket, runId) {
  const t = require('jsonwebtoken').verify(String(ticket || ''), JWT_SECRET);
  if (t.typ !== EXPORT_TICKET_TYP) throw new Error('wrong ticket type');
  if (String(t.rid) !== String(runId)) throw new Error('ticket is for another run');
  return t;
}

router.post('/run/:runId/export-ticket', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done' || !row.RESULT_TABLE) {
    return res.status(409).json({ error: 'Run has no stored result. Run again.' });
  }
  res.json({
    ticket: mintExportTicket(row.RUN_ID, (req.user && req.user.username) || null),
    rows: Number(row.ROW_COUNT || 0), columns: cols.length,
    expiresInSeconds: EXPORT_TICKET_TTL_SEC,
  });
}));

/* The authenticated twin of the ticketed download in natModelRunExportFile.js.
   A header-authenticated caller (a script, or the API used directly) lands here;
   a browser navigation lands there. Both share writeExport so the two cannot
   produce different files. */
router.get('/run/:runId/export', requirePermission(PERM), asyncHandler(async (req, res) => {
  const loaded = await loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  await writeExport(res, loaded, req.query.format, req.query.levels);
}));

/* ── DELETE /run/:runId ─────────────────────────────────────────────────────
   Drops the result table AND the log row — this is a planner discarding a run
   they named, not the retention sweep, which keeps the row on purpose.
   ------------------------------------------------------------------------- */
router.delete('/run/:runId', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { runId } = req.params;
  if (!isRunId(runId)) return res.status(400).json({ error: 'Bad run id.' });
  const loaded = await loadRun(runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  if (loaded.row.RESULT_TABLE) {
    await sf.query(`DROP TABLE IF EXISTS ${RESULT_SCHEMA}."${runTableName(runId)}"`);
  }
  await sf.query(`DELETE FROM ${T_RUN_LOG} WHERE RUN_ID = @rid`, { rid: runId });
  res.json({ runId, deleted: true });
}));

/* ── The shared writer ──────────────────────────────────────────────────────
   THE COLUMN ORDER COMES FROM THE RUN LOG, never from SELECT * — that is the
   order the workbook expects and Snowflake gives no guarantee that a CTAS
   preserved it.
   ------------------------------------------------------------------------- */
/* ── ONE SHEET PER LEVEL ─────────────────────────────────────────────────────
   Each sheet is the model RE-RUN at that level's grain, never a roll-up of the
   detail sheet — see grainForLevel in natModelBaseGrain.js for why summing is not
   an option (N_MAJ_CAT is a distinct count; half the columns are ratios).

   BASE RUNS ONLY. The plane has its own grain registry and its levels are presets
   rather than a free column list, so a level here would mean something different
   there. Asked for on a plane run, it exports the single sheet it always did.

   THE DETAIL SHEET IS THE STORED ONE. Only the coarser levels are recomputed, so
   the finest sheet in the workbook is byte-for-byte the run that was logged —
   a level export cannot quietly disagree with the grid it came from.
   ------------------------------------------------------------------------- */
/* ── THE WORKBOOK'S LOOK, AFTER FIXTURE CORE ─────────────────────────────────
   Fixture Core's download is the format planners already read: row 1 a merged
   band over each block, row 2 the headers, both frozen. The NAT sheet follows it:

     BAND    each reference's columns sit under that reference's NAME (the
             planner's word for the comparison — the prefix is already in every
             header); the sheet's own columns sit under their group's label.
     COLOUR  the report page's group tones (REPORT_GROUPS), so the file and the
             grid tell the same story: grain → reference → derived → algo → fix.
     FOCUS   AUTO_MODEL_FIX, FINAL_MODEL_ROUNDOFF and CONT_PCT are the model's
             answer, so their headers are solid — the first thing the eye finds.

   exceljs, not the `xlsx` package: the community build of `xlsx` writes neither
   fills nor fonts, which is why the file used to come out plain. Streamed, so a
   150k-row sheet is not held as a whole workbook in memory. */
const TONE_ARGB = {           // [band row, header row] — Tailwind 200 / 100
  slate:   ['FFE2E8F0', 'FFF1F5F9'],
  indigo:  ['FFC7D2FE', 'FFE0E7FF'],
  sky:     ['FFBAE6FD', 'FFE0F2FE'],
  teal:    ['FF99F6E4', 'FFCCFBF1'],
  amber:   ['FFFDE68A', 'FFFEF3C7'],
  violet:  ['FFDDD6FE', 'FFEDE9FE'],
  emerald: ['FFA7F3D0', 'FFD1FAE5'],
};
const FOCUS_COLS = new Set(['AUTO_MODEL_FIX', 'FINAL_MODEL_ROUNDOFF', 'CONT_PCT']);
const FOCUS_ARGB = 'FF4338CA';   // indigo-700, white text

/** The run's references, from its own scope: prefixes and prefix → name. */
function runRefs(row) {
  let scope = row.SCOPE;
  if (typeof scope === 'string') { try { scope = JSON.parse(scope); } catch (_) { scope = null; } }
  const refs = Array.isArray(scope && scope.measure_refs) ? scope.measure_refs : [];
  return {
    prefixes: refs.map(r => r && r.ref_prefix).filter(Boolean),
    refName: Object.fromEntries(refs.filter(r => r && r.ref_prefix)
      .map(r => [r.ref_prefix, r.ref_name || r.ref_prefix])),
  };
}

/** Adds a sheet with the banded, coloured two-row header and returns a row sink. */
function addBandedSheet(wb, name, allCols, refs) {
  const cols = visibleCols(allCols);
  const groups = Object.fromEntries(D.REPORT_GROUPS.map(g => [g.id, g]));
  const meta = cols.map((alias) => {
    const c = D.reportColumn(alias, refs.prefixes);
    const tone = TONE_ARGB[(groups[c.group] || {}).tone] || TONE_ARGB.slate;
    return {
      alias, tone, pct: c.format === 'pct',
      /* UNDER A REFERENCE BAND THE HEADER IS THE METRIC ALONE. The band already
         names the reference, so LYSM_AVG_DEC_25_SAL_Q_AVG reads as SAL_Q_AVG
         beneath "LYSM AVG DEC-25" — the Fixture Core layout. Repeats across
         references are fine: the band row is what tells them apart. */
      header: c.ref ? c.suffix : alias,
      bandKey: c.ref ? `ref:${c.ref}` : `grp:${c.group}`,
      band: c.ref ? (refs.refName[c.ref] || c.ref)
                  : String((groups[c.group] || {}).label || c.group || '').toUpperCase(),
      /* A reference band is one colour across its span, whatever its columns'
         groups: the band says WHICH reference, the header says WHAT kind. */
      bandArgb: c.ref ? TONE_ARGB.sky[0] : tone[0],
    };
  });

  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = meta.map(m => ({
    width: Math.min(Math.max(m.header.length + 2, 12), 40),
    ...(m.pct ? { style: { numFmt: '0.00%' } } : {}),
  }));

  const border = { top: { style: 'thin' }, left: { style: 'thin' },
                   bottom: { style: 'thin' }, right: { style: 'thin' } };
  const align  = { horizontal: 'center', vertical: 'middle', wrapText: true };
  const style  = (cell, argb, white) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    cell.font = { bold: true, ...(white ? { color: { argb: 'FFFFFFFF' } } : {}) };
    cell.alignment = align;
    cell.border = border;
  };

  /* Row 1: one band per CONTIGUOUS run — a group split by another block gets
     its label twice rather than a merge that would swallow the block between. */
  const spans = [];
  meta.forEach((m, i) => {
    const last = spans[spans.length - 1];
    if (last && last.key === m.bandKey) last.to = i;
    else spans.push({ key: m.bandKey, from: i, to: i, label: m.band, argb: m.bandArgb });
  });
  const bandRow = ws.addRow(meta.map(() => null));
  bandRow.height = 26;
  for (const s of spans) {
    bandRow.getCell(s.from + 1).value = s.label;
    for (let i = s.from; i <= s.to; i++) style(bandRow.getCell(i + 1), s.argb, false);
  }
  /* Merged BEFORE the commit — a streamed row cannot be touched once written. */
  for (const s of spans) if (s.to > s.from) ws.mergeCells(1, s.from + 1, 1, s.to + 1);
  bandRow.commit();

  const head = ws.addRow(meta.map(m => m.header));
  head.height = 42;
  meta.forEach((m, i) => {
    const focus = FOCUS_COLS.has(m.alias);
    style(head.getCell(i + 1), focus ? FOCUS_ARGB : m.tone[1], focus);
  });
  head.commit();

  return {
    add: (r) => ws.addRow(cols.map(c => isoDate(r[c] ?? null))).commit(),
    done: () => ws.commit(),
  };
}

function xlsxHeaders(res, fname) {
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}.xlsx"`);
}

async function writeLevelWorkbook(res, loaded, levelIds, fname) {
  const { row, cols } = loaded;
  const body = rerunBody(row);
  const resolved = body && await resolveRequest(body);
  if (!resolved) {
    return res.status(409).json({
      error: 'This run has no replayable scope, so its levels cannot be rebuilt. Run again.',
    });
  }
  const { def, refSlots, measureRefs, algo, fyYear, months, autoModelFix } = resolved;
  const shape = await BaseGrain.periodShape(normPeriod(body.period))
             || await BaseGrain.adhocShape(fyYear, months);
  if (!shape) {
    return res.status(409).json({ error: `Cannot resolve ${body.period} to a fiscal year and months.` });
  }

  const full = BaseGrain.withRevDerived(
    (def.grain || []).map(BaseGrain.resolveCol).filter(Boolean));
  const finest = full.filter(c => c.side === 'product' && !/^PR_/.test(c.id)).pop();

  const used = new Set();
  let total = 0;

  /* ── EVERY LEVEL'S QUERY IS STARTED AT ONCE ───────────────────────────────
     Each coarser level is a full re-run of the model (~70 s for WINTER MODLE
     NOV-26 at REV DIV, measured 2026-09-24). Awaited one after another, three
     levels kept the browser waiting several minutes for the first byte — past
     the point Chrome gives up on a response. Started together they overlap, and
     the sheets are still appended below in the order asked for. */
  /* ── EVERY CHECK FIRST, THEN THE DOWNLOAD STARTS, THEN THE SHEETS ARE BUILT ──
     The coarser levels are full re-runs of the model — ~35 s for the three
     levels of WINTER MODLE NOV-26 on AKS_WH_XS (measured 2026-09-25), longer
     when that warehouse is shared. Sent only once they were done, the browser
     sat on a spinning tab with nothing to show for it, which reads as "Export
     does nothing". So the headers go out BEFORE the queries: Chrome's download
     bar shows the file at once and fills it in when the sheets are ready.

     THE PRICE is that a failure after this point cannot be a JSON error — the
     status line is already sent. So everything that can refuse is checked here,
     up front, and a warehouse failure later aborts the transfer (the download
     shows Failed) rather than handing over a truncated workbook as if whole.

     THE ROW LIMIT CAN BE CHECKED ON THE STORED RUN. A coarser level groups by a
     subset of the finest grain, so no level sheet has more rows than the run. */
  const plan = [];
  for (const id of levelIds) {
    const isFinest = !!(finest && id === finest.id);
    const grain = isFinest ? full : BaseGrain.grainForLevel(full, id);
    if (!grain) continue;
    const label = (BaseGrain.resolveCol(id) || {}).label || id;
    /* Excel refuses > 31 chars and the characters below, and silently renames a
       duplicate — which would hide a level rather than report it. */
    let name = String(label).replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || id.slice(0, 31);
    for (let n = 2; used.has(name.toUpperCase()); n++) {
      name = `${name.slice(0, 31 - String(n).length - 1)} ${n}`;
    }
    used.add(name.toUpperCase());
    plan.push({ id, isFinest, grain, name });
  }
  if (!plan.length) {
    return res.status(400).json({ error: 'None of the levels asked for are in this run\'s grain.' });
  }
  const runRows = Number(row.ROW_COUNT || 0);
  if (runRows > XLSX_MAX_ROWS) {
    return res.status(413).json({
      error: `This run is ${runRows.toLocaleString('en-IN')} rows, over the .xlsx limit of `
           + `${XLSX_MAX_ROWS.toLocaleString('en-IN')}. Export it as CSV.`,
    });
  }

  xlsxHeaders(res, fname);
  res.flushHeaders();
  const t0 = Date.now();

  /* ── EVERY LEVEL'S QUERY IS STARTED AT ONCE ───────────────────────────────
     Awaited one after another, three levels kept the browser waiting several
     minutes. Started together they overlap, and the sheets are still appended
     below in the order asked for. */
  let sheets;
  try {
    sheets = await Promise.all(plan.map(async (p) => {
      if (p.isFinest) {
        /* The logged run itself — read back rather than rebuilt. */
        const rows = await sf.query(`SELECT * FROM ${RESULT_SCHEMA}."${runTableName(row.RUN_ID)}"`);
        return { ...p, sheetCols: cols, rows };
      }
      const built = BaseGrain.baseModelSql({
        grain: p.grain.map(c => c.id), shape, refSlots, measureRefs,
        driver: def.driver, filters: def.filters, algo, autoModelFix,
      });
      const rows = await sf.query(built.sql, built.binds, { warehouse: LOAD_WH });
      return { ...p, sheetCols: built.cols.map(c => c[0]), rows };
    }));
  } catch (e) {
    console.error(`[aks-nat-model] run ${row.RUN_ID} level export failed: ${e.message}`);
    res.destroy(e);
    return undefined;
  }
  /* The planner gave up (closed the tab, cancelled the download): nothing to write to. */
  if (res.destroyed) return undefined;

  const ExcelJS = require('exceljs');
  const refs = runRefs(row);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  for (const sh of sheets) {
    total += sh.rows.length;
    const sheet = addBandedSheet(wb, sh.name, sh.sheetCols, refs);
    for (const r of sh.rows) sheet.add(r);
    sheet.done();
  }
  await wb.commit();
  console.log(`[aks-nat-model] run ${row.RUN_ID} xlsx ${sheets.length} level sheets, `
            + `${total} rows total in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return undefined;
}

async function writeExport(res, loaded, formatRaw, levelsRaw) {
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done' || !row.RESULT_TABLE) {
    return res.status(409).json({ error: 'Run has no stored result. Run again.' });
  }

  const format = String(formatRaw || 'csv').toLowerCase();
  const table  = runTableName(row.RUN_ID);
  const src    = `SELECT * FROM ${RESULT_SCHEMA}."${table}"`;
  const total  = Number(row.ROW_COUNT || 0);

  /* The planner's name, in the filename. Sanitised to what a filesystem and a
     Content-Disposition header both tolerate; falls back to the type when the
     run was left unnamed, which is why an unnamed run still downloads sensibly. */
  const slug = String(row.RUN_NAME || row.DEF_NAME || row.DIM_TYPE || 'NAT')
    .replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, '_').slice(0, 60) || 'NAT';
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fname = `NAT_MODEL_${slug}_${stamp}_${String(row.RUN_ID).slice(0, 6)}`;

  /* ── LEVELS: ONE SHEET EACH ────────────────────────────────────────────────
     Only for .xlsx, because a CSV has one sheet by definition — asking for
     levels on a CSV would have to either pick one silently or concatenate them
     under one header, and neither is a file anyone wants. The CSV path below is
     unchanged, so a level export falls back to the detail sheet there. */
  const levelIds = (Array.isArray(levelsRaw) ? levelsRaw : String(levelsRaw || '').split(/[|,]/))
    .map(x => String(x).trim().toUpperCase()).filter(Boolean);
  const isBase = String(row.SOURCE || 'plane').toLowerCase() === 'base';
  if (format === 'xlsx' && levelIds.length && isBase) {
    return writeLevelWorkbook(res, loaded, levelIds, fname);
  }

  if (format === 'xlsx') {
    if (total > XLSX_MAX_ROWS) {
      return res.status(413).json({
        error: `${total.toLocaleString('en-IN')} rows exceeds the .xlsx limit of `
             + `${XLSX_MAX_ROWS.toLocaleString('en-IN')}. An .xlsx has to be built entirely in `
             + `memory (${cols.length} columns x this many rows). Use CSV — it is streamed and `
             + 'has no limit.',
        rows: total, xlsxMaxRows: XLSX_MAX_ROWS,
      });
    }
    const ExcelJS = require('exceljs');
    xlsxHeaders(res, fname);
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
    const sheet = addBandedSheet(wb, 'NAT MODEL', cols, runRefs(row));
    await sf.stream(src, {}, (r) => { sheet.add(r); });
    sheet.done();
    await wb.commit();
    return undefined;
  }

  const cell = v => {
    if (v === null || v === undefined) return '';
    const t = String(isoDate(v));
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}.csv"`);
  // UTF-8 BOM so Excel opens it in the right encoding on a double-click.
  res.write('﻿' + cols.join(',') + '\r\n');
  let n = 0;
  await sf.stream(src, {}, r => {
    n++;
    /* Respect backpressure: sf.stream pauses the cursor when onRow returns a
       promise, so a slow client cannot make this buffer the whole result. */
    if (!res.write(cols.map(c => cell(r[c])).join(',') + '\r\n')) {
      return new Promise(resolve => res.once('drain', resolve));
    }
    return undefined;
  });
  res.end();
  console.log(`[aks-nat-model] run ${row.RUN_ID} CSV streamed ${n} rows`);
  return undefined;
}

module.exports = router;

/* Exported for natModelRunExportFile.js (the pre-auth ticketed download) and for
   the SQL-shape tests, which assert the column blocks without a warehouse. */
module.exports.loadRun            = loadRun;
/* Exported for the migration-tolerance check: storedDefs must keep returning the
   saved types when a column a later db-script adds is not there yet. */
module.exports.storedDefs         = storedDefs;
/* The labelling both /shapes and /preview-count go through. Exported because the
   base branch is exactly the kind of thing that regresses silently — a plane
   lookup put back over a def that has no band throws only for the one type of
   definition nobody tests by hand. */
module.exports.describeDef        = describeDef;
module.exports.runTableName       = runTableName;
module.exports.verifyExportTicket = verifyExportTicket;
module.exports.writeExport        = writeExport;
/* Re-exported from natModelDefs so the shape tests and any caller have one
   import to reach for; the definitions themselves live in that file. */
module.exports.modelColumns       = D.modelColumns;
module.exports.modelSql           = D.modelSql;
module.exports.NAT_BANDS          = D.NAT_BANDS;
module.exports.NAT_LEVELS         = D.NAT_LEVELS;
module.exports.GRAIN_COLS         = D.GRAIN_COLS;
module.exports.normaliseGrain     = D.normaliseGrain;
module.exports.grainOf            = D.grainOf;
module.exports.grainLabel         = D.grainLabel;
module.exports.BUILTIN_DEFS       = D.BUILTIN_DEFS;
module.exports.REF_BLOCKS         = D.REF_BLOCKS;
module.exports.CONSUMED_SLOTS     = D.CONSUMED_SLOTS;
module.exports.NULL_BY_DESIGN     = D.NULL_BY_DESIGN;
module.exports.resolveDef         = D.resolveDef;
module.exports.XLSX_MAX_ROWS      = XLSX_MAX_ROWS;
module.exports.isoDate            = isoDate;
module.exports.normPeriod         = normPeriod;
module.exports.rerunBody          = rerunBody;
