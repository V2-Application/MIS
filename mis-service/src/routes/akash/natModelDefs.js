'use strict';
/* ============================================================================
   akash/natModelDefs.js — the NAT model VOCABULARY: bands, grain columns, and
   the SQL a (band, grain) pair turns into.
   ----------------------------------------------------------------------------
   Split out of natModelRun.js when the four hardcoded model types became
   user-definable (db-scripts/346). The run/export machinery is transport; this
   file is the model, and keeping them apart is what makes the SQL testable
   without a warehouse or an HTTP layer.

   ══ A MODEL TYPE IS TWO INDEPENDENT CHOICES ══

     BAND   which numbers        STATE | STATE_PUJA | WINTER
     GRAIN  what one ROW IS      any subset of the six grain columns

   The four types that shipped were four points on that grid:

       shipped     band         grain
       STATE       STATE        STATE + MAJ_CAT
       STATE_PUJA  STATE_PUJA   STATE + MAJ_CAT
       WINTER      WINTER       STATE + MAJ_CAT
       NATIONAL    STATE        MAJ_CAT            <- same band, STATE aggregated away

   NATIONAL was never a different model from STATE. GRAIN began as an enum of 8
   presets and is now a free COLUMN SET, because "group by SEG and SSN" is a
   perfectly reasonable question that no preset covered. The presets survive as
   named shortcuts, and stored definitions may name either.

   ══ THERE IS NO STORE HIERARCHY BELOW STATE, AND THAT IS NOT AN OMISSION ══
   The plane is (PERIOD, STATE, MAJ_CAT, SSN). RDC, HUB and ST_CD exist on
   GOLD.V_GND_PLAN_BASE and SLV_DIM_STORE at STORE grain, and were aggregated away
   when db-scripts/326 built this plane. More importantly the ALLOCATION is
   DEFINED at STATE x MAJ_CAT: BGT_AUTO_FINAL_FIX renormalises each maj-cat's
   reference fix onto its (STATE, SSN) budget. Grouping is free; going BELOW the
   grain the allocation was computed at is not a regroup, it is a second
   allocation, and nothing here would make it up. So STATE is the whole store
   side, and a request for store-level grain is a different piece of work.

   ══ WHAT A DEFINITION CANNOT DO ══
   Compose, not invent. A new BAND means new allocation arithmetic and a data
   source: SLV_NAT_MODEL_DIM holds exactly DIM_TYPE 'STATE' and 'STATE_PUJA',
   WINTER is a COLUMN on the STATE rows, and FLAT is not stored at all
   (db-scripts/333).
   ========================================================================== */

const sf = require('../../db/snowflake');

const T_PLANE   = `${sf.SCHEMA.SILVER}.SLV_SP_STATE_MAJCAT_MODEL`;
const T_NAT_DIM = `${sf.SCHEMA.SILVER}.SLV_NAT_MODEL_DIM`;
/* The masters are NOT named here. A discovered dimension carries its own table
   and key, because which master a column came from is a property of the column —
   see setDiscoveredDims and natModelMasterDims.js. */
/* The MONTH MEASURE sources (db-scripts/348), both keyed
   (PERIOD, STATE, MAJ_CAT) — one row per plane row, so they cannot fan out. */
const T_SALE_GM  = `${sf.SCHEMA.SILVER}.VW_MJ_MONTH_SALE_GM`;
const T_STK_LGORT = `${sf.SCHEMA.SILVER}.VW_MJ_STK_LGORT_MONTH_WIDE`;

/* ── THE DAY-GRAIN ACTUALS, and why the months window reads them ─────────────
   SLV_ST_MJ_VERTICLE_DAY_18M — one row per (DT, ST_CD, MAJ_CAT) over a rolling
   eighteen months, loaded by the Verticle Day 18M page. It is the SAME feed the
   date-range block already reads; what changed is that the MONTHS window of the
   same chip reads it too.

   BECAUSE THE ROLLUP DOES NOT COVER THE YEAR. MEASURED 2026-09-21:
   VW_MJ_MONTH_SALE_GM holds rows for all twelve months of 2025-2026 and SAL_Q
   NULL on every one of them, so the picker greyed out APR-NOV 2025 and a planner
   could see the trade in the warehouse and not be able to point a reference at
   it. The day table carries all eighteen months WITH numbers — 2025-04 alone
   holds 69,884 rows and 47,591 sale Q.

   ONE FEED FOR ONE CHIP. Actuals-by-months and Actuals-by-dates are the same
   question over two windows, and they now answer off the same rows rather than
   off two feeds that disagree: the same APR 2026 reads 5.67m sale Q through the
   rollup and 10.86m through the day table. One chip returning two different
   Aprils depending on which window was ticked is the kind of difference that
   gets found in a meeting rather than in a test. */
const T_DAY_18M = `${sf.SCHEMA.SILVER}.SLV_ST_MJ_VERTICLE_DAY_18M`;

/* ── THE ALGO SOURCE, at store grain ─────────────────────────────────────────
   The plan base the six reference blocks are computed in, carrying each one's
   own sale, margin and stock beside its contribution fix — and the budget
   quantity. Keyed (FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT), so reading it at the
   plane's (STATE, MAJ_CAT) means rolling stores up through the store master and
   the state-alias table, exactly as natModelBaseGrain.js does.

   SPELLED 'GOLD', NOT 'AKS_GOLD'. It is the shared plan base rather than one of
   this module's own tables, which is why it does not come off sf.SCHEMA. */
const T_GND_BASE    = 'GOLD.V_GND_PLAN_BASE';
const T_DIM_STORE   = `${sf.SCHEMA.SILVER}.SLV_DIM_STORE`;
const T_STATE_ALIAS = `${sf.SCHEMA.SILVER}.SLV_STATE_ALIAS`;
/* The uploaded Product Master only — no SAP MIS rows. See the note on T_PRODUCT
   in natModelBaseGrain.js. */
const T_DIM_PRODUCT = `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`;

/* ── THE BUDGET, AND THE DISPLAY QUANTITY THAT GOES WITH IT ──────────────────
   SLV_SALE_BGT is the uploaded sale budget — ST_CD x MAJ_CAT x FY_YEAR x
   FY_MONTH, measured UNIQUE on those four with zero duplicate groups, and dense
   at 666 stores x 474 maj-cats = 315,684 rows a month. It is the SAME table
   Space Plan's BGT reference reads (aks_space_plan_compute.py `_bgt_source_sql`),
   which is the whole reason the BGT block moved onto it: the budget carries a
   VALUE as well as a quantity, and the two now come off one row instead of a
   quantity here and a value somewhere else.

   WHAT IT REPLACED, AND THAT THIS CHANGES A NUMBER. The block used to read
   V_GND_PLAN_BASE.BGT_SALE_QTY, which is NOT the same figure — measured on the
   months they share, Sep-2026 is 11,105,621 here against 20,647,201 there, and
   Nov-2026 is 16,203,609 against 23,255,140. The base view's column is an
   engine-derived budget-driven quantity; this is the budget as uploaded. A sheet
   re-run over those months will not tie back to one run before this change, and
   that is the intended correction rather than a regression.

   ITS COVERAGE IS NARROWER AND THAT IS VISIBLE. Measured: FY 2026-27 holds
   Sep-2026..Mar-2027 and FY 2027-28 holds Apr-2027..Aug-2027 — twelve
   consecutive months, Sep-2026 to Aug-2027, and nothing before. Apr-2026 has a
   BGT_SALE_QTY on the base view and NO budget row at all, so a reference over it
   now reads empty where it used to read 24.1m. Empty is the honest answer: the
   budget for that month was never loaded.

   TWO SPELLINGS, WHICH IS WHY NEITHER IS MATCHED ON. Its FY_YEAR is short
   ('2026-27') and its FY_MONTH is title case ('Apr'), where V_GND_PLAN_BASE uses
   '2026-2027' and 'APR'. Rather than convert between three conventions, both
   feeds are filtered on a CALENDAR MONTH DATE built in JS from the reference's
   own (fiscal year, month) — see bgtMonthDates. The budget already carries
   MONTH_DATE; the display side gets one parsed out of its label. */
const T_SALE_BGT    = `${sf.SCHEMA.SILVER}.SLV_SALE_BGT`;
const T_SP_DISP_Q   = `${sf.SCHEMA.GOLD}.VW_SP_INITIAL_DISP_Q`;

/* SLV_SALE_BGT holds Q in THOUSANDS and V in LAKHS — the `*1000` / `*100000` in
   every Space Plan caller is the proof. Scaled to units and rupees here so the
   block reads in the same denomination as every other month source on the sheet
   rather than in the budget upload's own. */
const BGT_Q_SCALE = 1000;
const BGT_V_SCALE = 100000;

/* ── THE BUDGET'S MARGIN IS A FLAT RATE, NOT A COMPUTED ONE ──────────────────
   GM V = Sale V x 30%, as specified by the planners. It is deliberately NOT
   (ASP - ACP) x Q: the budget is stated as a sale, the margin against it is
   planned at a flat rate, and deriving it from the product master's prices would
   make a budget line move whenever a master price was restated.

   ONE CONSTANT, because it is a rate and rates change. Every column that reads
   the budget's margin — GM V, GM%, GP PSF and the whole AUTO-FIX block, all of
   which pick it up through their own `needs` gates — changes with this number
   and with nothing else. */
const BGT_GM_PCT = 0.30;

/* ── BANDS: which numbers ────────────────────────────────────────────────── */
const NAT_BANDS = {
  STATE: {
    label: 'STATE — FOR NON POOJA',
    dimType: 'STATE',
    ssnIn: null,
    note: 'The FOR NON POOJA band. DIM_KEY is the state; each state totals 500.',
  },
  STATE_PUJA: {
    label: 'PUJA / NON-PUJA',
    dimType: 'STATE_PUJA',
    ssnIn: null,
    note: 'Both DIM_KEY bands side by side with their difference. Both total 500 '
        + 'per state — the puja band is a redistribution, not a second budget.',
  },
  WINTER: {
    /* NOT a DIM_TYPE. WINTER_BAND is a column on the STATE rows: each state
       carries 0.0 plus exactly one of {0.1, 0.2, 0.4}, so "the winter model" is a
       GROUPING OF STATES rather than a separate set of numbers. */
    label: 'WINTER bands',
    dimType: 'STATE',
    ssnIn: ['W', 'MW', 'PW', 'HW', 'LW'],
    /* The one band that emits WINTER_BAND beside the fix. Set here rather than
       inferred from `ssnIn`, so defining a SUMMER band does not quietly inherit a
       winter column — see projectionCols. */
    withWinterBand: true,
    note: 'The STATE band plus STATE GRP W CONT%, restricted to the winter seasons. '
        + 'WINTER is a column on every row, not a band of its own.',
  },
};

/* ── USER-DEFINED BANDS, REGISTERED AT RUNTIME ───────────────────────────────
   The three above ship in code and cannot be deleted: a saved definition and
   every logged run name one, and removing 'STATE' would break both. Everything
   else comes from AKS_OPS.NAT_MODEL_BAND (db-scripts/370).

   A USER BAND IS A NAME OVER (AN EXISTING DIM_TYPE, AN OPTIONAL SEASON SET), and
   that is the whole of it. SLV_NAT_MODEL_DIM holds exactly two DIM_TYPEs, so the
   three shipped bands were never three sources — they were two sources and a
   season filter, WINTER being STATE restricted to the winter seasons. Composing
   that is safe; inventing a third source is not, and a row in that table cannot.

   MUTATED IN PLACE for the same reason the grain registry is: natModelRun.js
   holds a live reference to NAT_BANDS and reads it in a dozen places. */
let USER_BAND_IDS = [];
function setUserBands(bands) {
  for (const id of USER_BAND_IDS) delete NAT_BANDS[id];
  USER_BAND_IDS = [];
  for (const b of bands || []) {
    const id = String(b.id || '').toUpperCase();
    const dimType = String(b.dimType || '').toUpperCase();
    /* Never shadow a built-in — a stored definition naming STATE must keep
       meaning the shipped STATE — and never accept a source this file has no
       projection for, which is what stops a row in that table from inventing one. */
    if (!id || !/^[A-Z0-9_]+$/.test(id) || NAT_BANDS[id]) continue;
    if (dimType !== 'STATE' && dimType !== 'STATE_PUJA') continue;
    const ssnIn = Array.isArray(b.ssnIn)
      ? b.ssnIn.map(s => String(s).trim().toUpperCase()).filter(s => SSN_DOMAIN.includes(s))
      : null;
    NAT_BANDS[id] = {
      label: b.label || id,
      dimType,
      ssnIn: ssnIn && ssnIn.length ? ssnIn : null,
      note: b.note || null,
      user: true,
    };
    USER_BAND_IDS.push(id);
  }
  return USER_BAND_IDS.slice();
}
const userBandIds = () => USER_BAND_IDS.slice();

/* ── GRAIN COLUMNS: what one row is ──────────────────────────────────────────
   The six columns of the plane a row can be keyed on. `side` drives the UI's
   Store / Product grouping.

   REV_DIV and REV_SUB_DIV ARE DELIBERATELY ABSENT. db-scripts/332 measured them
   NULL on every row — the two candidate joins covered 28.7% and 38.6% of
   maj-cats and were rejected — and a column that is NULL everywhere cannot be
   grouped by. Offering it would produce one row labelled null.

   ORDER MATTERS and is the workbook's: store first, then product coarse to fine.
   It is the emission order, the GROUP BY order and the ORDER BY order, so the
   sheet reads the way a planner reads a hierarchy. */
const GRAIN_COLS = [
  /* THE WINTER GROUP IS A ROLL-UP OF WHOLE STATES, which is the only reason it can
     be a grain column at all. The store master carries a per-STORE WINTER_GROUP
     (W>60% / W>40% / W>30% / W>20% / W<=20%) and it is NOT usable here: measured
     against SLV_DIM_STORE, 15 of 30 states hold stores in more than one of those
     groups, so grouping by it would have to SPLIT a state's 500 between two groups
     in a proportion nothing in the model states. That is a second allocation.

     The model's own winter grouping has no such problem. On SLV_NAT_MODEL_DIM each
     state carries 0.0 on some rows plus exactly one of {0.1, 0.2, 0.4} — measured:
     7 states at 0.1, 10 at 0.2, 5 at 0.4, 22 of 22 accounted for — so MAX over the
     state IS the state's group, and grouping by it moves whole states. */
  { id: 'WINTER_GRP',  side: 'store',   label: 'Winter group', expr: 'wg.WINTER_GRP',
    note: 'STATE GRP W CONT% — states rolled up into their winter band (0.1 / 0.2 / 0.4). '
        + 'A whole-state roll-up, not the store master\'s per-store WINTER_GROUP, which '
        + 'disagrees inside 15 of 30 states. States the NAT dimension has not been loaded '
        + 'for group under a blank band.' },
  { id: 'STATE',       side: 'store',   label: 'STATE',    expr: 'm.STATE',
    note: 'The whole store side. RDC / HUB / store were aggregated away by db-scripts/326 '
        + 'and the allocation is defined at STATE — see this file\'s header.' },
  { id: 'SEG',         side: 'product', label: 'SEG',      expr: 'm.SEG' },
  { id: 'DIV',         side: 'product', label: 'DIV',      expr: 'm.DIV' },
  { id: 'NEW_SUB_DIV', side: 'product', label: 'SUB-DIV',  expr: 'm.NEW_SUB_DIV',
    note: 'The plane stores the sub-division as NEW_SUB_DIV. SUB_DIV is computed by the '
        + 'build view but is NOT a column on the table, so it cannot be grouped on.' },
  { id: 'MAJ_CAT',     side: 'product', label: 'MAJ_CAT',  expr: 'm.MAJ_CAT' },
  { id: 'SSN',         side: 'product', label: 'Season (SSN)', expr: 'm.SSN',
    note: 'Every maj-cat carries exactly one season (spec 7.1), so selecting MAJ_CAT '
        + 'implies SSN and it is added for you. On its own it groups by season.' },
];
const GRAIN_BY_ID = Object.fromEntries(GRAIN_COLS.map(c => [c.id, c]));
const GRAIN_ORDER = GRAIN_COLS.map(c => c.id);

/* ── MASTER COLUMNS, REGISTERED AT RUNTIME ───────────────────────────────────
   The columns above are the PLANE's own and are fixed. BOTH SIDES also accept
   dimensions discovered from the masters — SLV_DIM_STORE keyed on STATE,
   SLV_DIM_PRODUCT keyed on MAJ_CAT — so a column a planner adds to either master
   becomes a model dimension without an edit here. See natModelMasterDims.js for
   the discovery and for the one test a column has to pass: a single value per
   that side's key.

   MUTATED IN PLACE, DELIBERATELY. GRAIN_COLS / GRAIN_BY_ID / GRAIN_ORDER are
   imported by natModelRun.js and read as live references in a dozen places — the
   /shapes payload, the run validator's error text, the emission order. Rebinding
   them here would leave every importer holding the old array. So the arrays are
   spliced and the map is keyed in place, and everything that already reads them
   sees the current set with no change of its own.

   THIS FILE STAYS SYNCHRONOUS AND WAREHOUSE-FREE, which is what makes the SQL
   testable without a connection. Discovery is somebody else's async problem; this
   is only the registry it writes into. */
let DYN_IDS = [];
const sdAlias = (id) => `sd_${id.toLowerCase()}`;

function setDiscoveredDims(dims) {
  for (const id of DYN_IDS) {
    delete GRAIN_BY_ID[id];
    const i = GRAIN_ORDER.indexOf(id);            if (i >= 0) GRAIN_ORDER.splice(i, 1);
    const j = GRAIN_COLS.findIndex(c => c.id === id); if (j >= 0) GRAIN_COLS.splice(j, 1);
  }
  DYN_IDS = [];

  let at = 0;
  for (const d of dims || []) {
    const id   = String(d.id || '').toUpperCase();
    const col  = String(d.column || '').toUpperCase();
    const keyC = String(d.keyColumn || '').toUpperCase();
    const tbl  = String(d.table || '');
    const side = d.side === 'product' ? 'product' : 'store';
    /* Never shadow a plane column, and never take anything but an identifier:
       every one of these goes into SQL, and this list comes from outside this
       file. A malformed entry is DROPPED rather than sanitised — a dimension
       nobody can trace back to a column is worse than a missing chip. */
    if (!id || !col || GRAIN_BY_ID[id]) continue;
    if (!/^[A-Z0-9_]+$/.test(col) || !/^[A-Z0-9_]+$/.test(keyC) || !/^[A-Z0-9_.$]+$/.test(tbl)) continue;
    const entry = {
      id, side, label: d.label || col, note: d.note || null,
      dynamic: true, column: col, keyColumn: keyC, table: tbl,
      expr: `${sdAlias(id)}.V`,
    };
    /* WHERE EACH SIDE'S DISCOVERED COLUMNS SIT.

       STORE ones go at the HEAD: one value per state makes a dimension a grouping
       OF states, coarser than STATE, so it reads before it the way the workbook
       reads a hierarchy.

       PRODUCT ones go at the TAIL, after SSN. A book-fold category is an ATTRIBUTE
       of a maj-cat, not a level above it — it cuts across SEG and DIV rather than
       containing them — so placing it inside the hierarchy would imply a
       containment that is not there. Emission, GROUP BY and ORDER BY all follow
       this order, so the sheet reads hierarchy first, attribute second. */
    if (side === 'product') {
      GRAIN_COLS.push(entry);
      GRAIN_ORDER.push(id);
    } else {
      GRAIN_COLS.splice(at, 0, entry);
      GRAIN_ORDER.splice(at, 0, id);
      at += 1;
    }
    GRAIN_BY_ID[id] = entry;
    DYN_IDS.push(id);
  }
  return DYN_IDS.slice();
}
const discoveredDimIds = () => DYN_IDS.slice();

/* Validate, de-duplicate and order a requested grain.

   SSN IS IMPLIED BY MAJ_CAT. Every maj-cat carries exactly one season, so
   grouping by MAJ_CAT already partitions by season; leaving SSN out would make
   STATE_SSN_MODEL_FIX unresolvable (it is keyed on (STATE, SSN)) for no gain, and
   the NAT dimension joins on SSN. Added rather than rejected, because a planner
   ticking MAJ_CAT means "per maj-cat" and should not have to know this. */
function normaliseGrain(cols) {
  const asked = new Set((Array.isArray(cols) ? cols : [])
    .map(c => String(c).trim().toUpperCase())
    .filter(c => GRAIN_BY_ID[c]));
  if (asked.has('MAJ_CAT')) asked.add('SSN');
  return GRAIN_ORDER.filter(c => asked.has(c));
}

/* ── PRESETS ─────────────────────────────────────────────────────────────────
   Named shortcuts over common column sets, kept because they are what the four
   built-ins reference and what stored definitions written before the free-form
   picker will name. A preset IS a grain; nothing special happens for one. */
const NAT_LEVELS = {
  state_majcat: { label: 'STATE × MAJ_CAT', grain: ['STATE', 'MAJ_CAT'], rows: '~13,000' },
  state_subdiv: { label: 'STATE × SUB-DIV', grain: ['STATE', 'NEW_SUB_DIV'], rows: '~1,600' },
  state_div:    { label: 'STATE × DIV',     grain: ['STATE', 'DIV'], rows: '~130' },
  state_seg:    { label: 'STATE × SEG',     grain: ['STATE', 'SEG'], rows: '~60' },
  state_ssn:    { label: 'STATE × Season',  grain: ['STATE', 'SSN'], rows: '~174' },
  nat_majcat:   { label: 'MAJ_CAT (national)', grain: ['MAJ_CAT'], rows: '~900' },
  nat_subdiv:   { label: 'SUB-DIV (national)', grain: ['NEW_SUB_DIV'], rows: '~57' },
  nat_div:      { label: 'DIV (national)',     grain: ['DIV'], rows: '~5' },
  nat_seg:      { label: 'SEG (national)',     grain: ['SEG'], rows: '~3' },
};
// Normalised once, so a preset and a hand-picked identical set behave identically.
for (const k of Object.keys(NAT_LEVELS)) {
  NAT_LEVELS[k].grain = normaliseGrain(NAT_LEVELS[k].grain);
  NAT_LEVELS[k].withState = NAT_LEVELS[k].grain.includes('STATE');
}

const grainOf = (levelId, grain) => {
  const g = normaliseGrain(grain);
  if (g.length) return g;
  const lv = NAT_LEVELS[levelId];
  return lv ? lv.grain.slice() : [];
};

/* NEVER THROWS ON A COLUMN IT DOES NOT KNOW. This registry is the PLANE's, and a
   base-source grain is spelled in another vocabulary entirely (B_*, ST_*, PR_*,
   REV_*). The unguarded `GRAIN_BY_ID[c].label` turned every one of those into
   "Cannot read properties of undefined (reading 'label')" — a TypeError that
   surfaced to the planner as an error toast with no hint of which column or which
   registry was at fault. Falling back to the id labels the grain honestly and
   keeps a label from taking down the response that carries it. */
const grainLabel = (grain) => ((grain && grain.length)
  ? grain.map(c => (GRAIN_BY_ID[c] || {}).label || c).join(' × ')
  : '(nothing selected)');

/* ── The predicates the emission rules hang off ───────────────────────────────
   Each is a property of the GRAIN, not of a preset, so a hand-picked column set
   gets exactly the same treatment as a named one. */
const has = (g, c) => g.includes(c);
/* The plane's OWN grain. Only here does every workbook column survive. */
const isNativeGrain = (g) => has(g, 'STATE') && has(g, 'MAJ_CAT');
/* Any grain that aggregates STATE away is a REPORT rather than a signed-off
   model: the workbook has no national column (db-scripts/333). */
const isDerivedGrain = (g) => g.length > 0 && !has(g, 'STATE');
/* Maj-cat attributes are constant per maj-cat — 332 measured the product master
   as identical across all 22 states — so MAX is the value whenever MAJ_CAT keys
   the row, with or without STATE. */
const keepsMajCatAttrs = (g) => has(g, 'MAJ_CAT');
/* STATE_SSN_MODEL_FIX is keyed (STATE, SSN). With both in the grain MAX is the
   identity; without them there is NO correct aggregate — see modelColumns. */
const keepsBudget = (g) => has(g, 'STATE') && has(g, 'SSN');
/* DIV_MODEL_CONT_PCT is constant within (STATE, DIV), so MAX is the identity
   once both key the row. */
const keepsDivCont = (g) => has(g, 'STATE') && has(g, 'DIV');

/* Backwards-compatible wrappers: natModelRun and the tests still ask about a
   preset id in places, and the run log stores one. */
const isNative  = (lv) => !!lv && isNativeGrain(lv.grain || []);
const isDerived = (levelId) => !!NAT_LEVELS[levelId] && isDerivedGrain(NAT_LEVELS[levelId].grain);

const SSN_DOMAIN = ['A', 'S', 'W', 'MW', 'PW', 'OC', 'SSNL', 'HW', 'LW'];

/* FISCAL month order. The year starts in April, so this is not calendar order
   and cannot be derived from a Date. Used to validate a bound measure month and
   to pick a period's LAST month as the default. */
const FY_MONTH_ORDER = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP',
                        'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
const isFyMonth = (m) => FY_MONTH_ORDER.includes(String(m || '').trim().toUpperCase());

/* ── The four built-ins ──────────────────────────────────────────────────────
   NOT rows in NAT_MODEL_DEF. Seeding them would make them deletable, and a
   planner removing 'STATE' would break every saved run that names it. */
const BUILTIN_DEFS = [
  { defId: 'STATE',      defName: 'STATE model',        band: 'STATE',      levelId: 'state_majcat' },
  { defId: 'STATE_PUJA', defName: 'PUJA / NON-PUJA',    band: 'STATE_PUJA', levelId: 'state_majcat' },
  { defId: 'WINTER',     defName: 'WINTER bands',       band: 'WINTER',     levelId: 'state_majcat' },
  { defId: 'NATIONAL',   defName: 'NATIONAL (derived)', band: 'STATE',      levelId: 'nat_majcat' },
].map(d => ({
  ...d, builtin: true,
  grain: NAT_LEVELS[d.levelId].grain.slice(),
  note: NAT_BANDS[d.band].note,
}));

/* ── Reference blocks ────────────────────────────────────────────────────────
   ONE COLUMN PER BLOCK, NOT 32. db-scripts/327 DROPPED the landed reference
   tables and V_GND_PLAN_BASE carries the live equivalents as one
   *_AUTO_CONTRIBUTION_FIX column each.

   `consumed` IS A LABEL, NOT A LOCK, and it used to be both. The first two blocks
   are the inputs the allocation actually consumes, so they were force-added to
   every sheet on the grounds that "a sheet without the inputs the maths used
   cannot be checked against its own output".

   THAT REASONING WAS WRONG. Those inputs are ALWAYS emitted anyway, under their
   algorithm names: BGT_AUTO_INT_FIX and BGT_AUTO_INT_FIX_2 are additive measures
   and appear at every grain. Worse, both pairs come off the SAME expression in
   db-scripts/332's build view and differ only in declared precision —
   CAST(AUTO_D AS NUMBER(18,10)) for the algo column against NUMBER(18,6) for the
   reference one. So forcing them added two duplicate columns at LOWER precision
   and removed a choice for nothing.

   They now default ON for every built-in, because a planner reading across the
   blocks wants the set complete, and 330's guarantee is that the blocks are
   CARRIED. But they can be unticked, and unticking loses no information. */
const REF_BLOCKS = [
  { slot: 'REF_REFERENCE_FIX',  consumed: true,  label: 'REFERENCE_FIX',  source: 'REFERENCE_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_LYSP_MONTH_FIX', consumed: true,  label: 'LYSP_MONTH_FIX', source: 'LYSP_MONTH_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_LYSP_WK_FIX',    consumed: false, label: 'LYSP_WK',        source: 'LYSP_WK_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_LY_SSN_FIX',     consumed: false, label: 'LY_SSN',         source: 'LY_SSN_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_STW_FIX',        consumed: false, label: 'STW',            source: 'STW_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_LW_FIX',         consumed: false, label: 'LW',             source: 'LW_AUTO_CONTRIBUTION_FIX' },
  { slot: 'REF_LW4_FIX',        consumed: false, label: 'LW4',            source: 'LW4_AUTO_CONTRIBUTION_FIX' },
];
const REF_BY_SLOT = Object.fromEntries(REF_BLOCKS.map(b => [b.slot, b]));
const ALL_SLOTS = REF_BLOCKS.map(b => b.slot);
/* Still exported, and still meaningful: these two ARE the allocation's inputs and
   the UI labels them so. It is no longer a list of things a caller cannot refuse. */
const CONSUMED_SLOTS = REF_BLOCKS.filter(b => b.consumed).map(b => b.slot);

/* The built-ins carry every block by default. Assigned here rather than in the
   literal above because REF_BLOCKS is declared after it, and a default that
   silently resolved to undefined would emit no reference blocks at all. */
for (const d of BUILTIN_DEFS) d.refSlots = ALL_SLOTS.slice();
/* Month blocks are OPT-IN. Defaulting them on would join two views into every run
   that never asked for them, and db-scripts/348 has to be built per period before
   they carry anything. */
for (const d of BUILTIN_DEFS) d.monthBlocks = [];

/* ── MONTH MEASURE BLOCKS ────────────────────────────────────────────────────
   Sale quantity, sale value, gross margin and stock — for the PERIOD, at
   (STATE, MAJ_CAT). db-scripts/348 builds both sources.

   KEPT SEPARATE FROM REF_BLOCKS on purpose. A reference block is one column off
   the plane itself; a month block is a GROUP of columns off a joined view. Folding
   them into one registry would have meant reworking the reference path that 189
   band-x-grain combinations already cover, to no benefit.

   `agg` is the aggregate used when the grain is coarser than the plane's. SUM for
   the measures — sale, GM and a daily stock position are all additive across
   maj-cats and states. MAX for the DAY COUNTS, which are a property of the feed
   rather than a quantity: adding 30 days to 30 days would report 60.

   WHY THERE IS NO PER-LGORT SALES SPLIT. db-scripts/265 measured it: 29% of a
   day's billed value carries a BLANK LGORT and belongs to none of the three, and
   LGORT 0017 has no sales lines at all against Rs 1.11bn of stock. So a split
   would not sum to total sales and 0017 would read zero. Stock is split; sale and
   GM are not. */
const MONTH_BLOCKS = [
  {
    slot: 'MONTH_SALE_GM', label: 'Month SALE / GM', alias: 'sg', table: T_SALE_GM,
    note: 'Period totals from the KPI table\'s MTD tag. On a COMPLETED month MTD is the '
        + 'whole month; on the current one it is month-to-date, and DATA_DAYS says which.',
    cols: [
      ['SAL_Q',     'sg.SAL_Q',     'SUM'],
      ['SAL_V',     'sg.SAL_V',     'SUM'],
      ['GM_V',      'sg.GM_V',      'SUM'],
      ['STK_Q',     'sg.STK_Q',     'SUM'],
      ['STK_V',     'sg.STK_V',     'SUM'],
      ['SAL_DAYS',  'sg.SAL_DAYS',  'MAX'],
      ['DATA_DAYS', 'sg.DATA_DAYS', 'MAX'],
    ],
  },
  {
    slot: 'MONTH_STK_LGORT', label: 'Month STOCK by location', alias: 'sl', table: T_STK_LGORT,
    note: 'Monthly average daily position across storage locations 0001 + 0006 + 0017, as a '
        + 'total and split three ways. STOCK ONLY — a per-location sales split does not '
        + 'reconcile. 0017 is excluded from every other KPI, so this is stock nothing else counts.',
    cols: [
      /* THE TOTAL COMES FIRST, because it is the one a planner reads. The three
         locations are stock in three places, not three kinds of stock, and the
         question asked of this block is "how much stock is behind this row" —
         which is their sum. The split stays beside it: 0017 is invisible to every
         other KPI in the warehouse, so being able to see it apart is the whole
         reason db-scripts/348 was written.

         NVL, NOT A BARE +. A missing location is 0 stock, not unknown stock, and
         `a + NULL` in Snowflake is NULL — one unbuilt location would otherwise
         blank the total for every row. */
      ['STK_Q_TOTAL',  'NVL(sl.STK_Q_0001,0) + NVL(sl.STK_Q_0006,0) + NVL(sl.STK_Q_0017,0)', 'SUM'],
      ['STK_V_TOTAL',  'NVL(sl.STK_V_0001,0) + NVL(sl.STK_V_0006,0) + NVL(sl.STK_V_0017,0)', 'SUM'],
      ['STK_Q_0001',   'sl.STK_Q_0001',   'SUM'],
      ['STK_V_0001',   'sl.STK_V_0001',   'SUM'],
      ['STK_Q_0006',   'sl.STK_Q_0006',   'SUM'],
      ['STK_V_0006',   'sl.STK_V_0006',   'SUM'],
      ['STK_Q_0017',   'sl.STK_Q_0017',   'SUM'],
      ['STK_V_0017',   'sl.STK_V_0017',   'SUM'],
      ['STK_N_DAYS',   'sl.STK_N_DAYS',   'MAX'],
      ['STK_N_STORES', 'sl.STK_N_STORES', 'MAX'],
    ],
  },
];
const MONTH_BY_SLOT = Object.fromEntries(MONTH_BLOCKS.map(b => [b.slot, b]));
const MONTH_SLOTS = MONTH_BLOCKS.map(b => b.slot);

/* ── MEASURE REFERENCES ──────────────────────────────────────────────────────
   A NAMED SET OF MONTHS, and the four measures averaged over it — the Fixture
   Core reference, brought here because that is the comparison a planner already
   knows how to read. Storage and the rest of the reasoning: db-scripts/372.

   ONE BLOCK OF FOUR COLUMNS PER SELECTED REFERENCE, prefixed with the
   reference's own frozen stem, so two references never collide and a sheet can
   carry this year beside last year beside a season.

   WHAT REPLACED WHAT. The single bound measure month above still works and is
   still honoured for definitions saved against it — a saved definition that
   stops running is worse than a picker that is no longer offered — but the
   studio no longer offers it. A single month is a reference with one month in
   it, so there is one mechanism rather than two.

   SOURCE IS A LABEL, NOT A ROUTE, and it is worth being blunt about that. In
   Fixture Core, LYSP and ACT are different tables. Here there is one source for
   both — VW_MJ_MONTH_SALE_GM is actuals, and last year's same period IS last
   year's actuals — so a LYSP reference is an ACT reference pointed at the
   earlier fiscal year and the generated SQL is identical. SOURCE records what
   the planner meant, so a column block reads as "last year" rather than as four
   unexplained numbers, and so a genuine budget source has a place to be named
   when one lands at this grain. BGT IS NOW ONE OF THEM: it reads SLV_SALE_BGT,
   the uploaded budget, and not the actuals views — see T_SALE_BGT. It was
   deliberately absent while the only budget within reach was a quantity on the
   plan base (db-scripts/372); the note is kept because that reasoning is why the
   block looked the way it did for as long as it did. */
/* Every measure a reference can emit, and what to call it. The set a given
   source actually carries is a property of the DATA — see below. */
const MEASURE_REF_MEASURES = {
  SAL_Q_AVG: 'Sale Q',
  SAL_V_AVG: 'Sale V',
  GM_V_AVG:  'GM V',
  STK_Q_AVG: 'Stock Q',
  STK_V_AVG: 'Stock V',
  FIX_AVG:   'Fix',
  GM_PCT:    'GM %',
  FIX:       'Fix',
  REV_AREA:  'Rev Area',
  GP_PSF:    'GP PSF',
  FIX_CONT_PCT:  'Fix Cont%',
  SALE_CONT_PCT: 'Sale Cont%',
  /* Produced by the BASE sheet rather than by a source — see
     measureRefHasStoreCount. Labelled here so anything reading this map for a
     column the base emits gets a name instead of undefined. */
  ST_COUNT:      'Store count',
};

/* ────── ROW-LEVEL DERIVED: FIX AND REV AREA ──────
   Fixture Core derives a fixture count from stock and a revenue area from that,
   and both are computed on the STORE x MAJ-CAT row before anything is summed.
   They have to be: density is a property of the maj-cat and APF of the store, so
   dividing a group total by either would divide by whichever value the group
   happened to carry.

   GATED ON MAJ_CAT_ST, as Fixture Core gates it — a maj-cat that is not ACT
   or T-ACT gets no fixture. Measured, the product master holds only those two
   statuses today (460 and 14), so the gate changes nothing now and keeps its
   meaning the day a third appears.

   ONLY WHERE THERE IS STOCK. REFERENCE carries none, so it does not grow a
   fixture count out of nothing. BGT DOES carry stock now — Space Plan's accepted
   INITIAL DISP-Q — so it grows one, which is the point: a budget with a display
   quantity behind it can be asked how much space that quantity wants. */

/* ── COLUMNS A REFERENCE DERIVES FROM ITS OWN ────────────────────────────────
   Fixture Core emits derived columns beside each reference's raw metrics, and
   this is the first of them. It is computed in the reference's OWN subquery,
   which is already grouped to the sheet's grain — so it is the ratio of the two
   totals on that row, never an average of ratios.

   THAT DISTINCTION IS THE WHOLE REASON IT IS NOT A PLAIN COLUMN. Summing a
   percentage across maj-cats would add percentages together; averaging them
   would weight a Rs 200 row the same as a Rs 2 crore one. Dividing the summed
   margin by the summed sale is the only form that survives regrouping.

   DIV0, because a group with no sale is a real state of this data — a maj-cat
   stocked and not sold in the month — and it should read 0, not error.

   `needs` lists the measures the formula reads. A source that does not carry
   them does not get the column: REFERENCE has no sale and should not sprout a
   GM% that is 0 on every row. BGT now satisfies every gate here — it carries
   sale, value and a margin — so it picks up GM%, GP PSF and the AUTO-FIX block
   through this mechanism and nowhere else. Its margin is a FLAT RATE off Sale V
   (BGT_GM_PCT), so a BGT GM% reads 30% on every row by construction; that is the
   budget's own assumption made visible, not a computed result. */
/* ────── SHEET-LEVEL DERIVED: THE CONTRIBUTION SHARES ──────
   Fixture Core takes these over the STORE x FLOOR, because that is the unit it
   plans. A NAT sheet has no floor and its grain is whatever was picked, so the
   denominator here is THE WHOLE SHEET — the same scope CONT_PCT already uses,
   so the two read together and both add to 1 down the column.

   THEY CANNOT LIVE IN THE REFERENCE SUBQUERY. A share needs the total over
   every row of the finished sheet, and the subquery only knows its own group.
   So they are window functions in the final SELECT, after the join. */
const MEASURE_REF_SHEET = [
  { suffix: 'FIX_CONT_PCT',  needs: 'FIX' },
  { suffix: 'SALE_CONT_PCT', needs: 'SAL_V_AVG' },
];

/** The sheet-level shares a source can support, given what its block carries. */
function measureRefSheet(source) {
  const have = new Set(measureRefCols(source));
  return MEASURE_REF_SHEET.filter(d => have.has(d.needs));
}

/* ── THE AUTO-FIX ALGO ───────────────────────────────────────────────────────
   Authored in Excel on a NAT MODEL export and brought here so a run produces it
   instead of a planner rebuilding it by hand every time. The source sheet is
   NAT_MODEL_WINTER-POOJANON-POOJA_MODEL_20260915_7afa21, columns Z..AL.

   WHAT IT ANSWERS. A reference block says what a maj-cat SOLD. It does not say
   whether that maj-cat earned the space it was given. The algo divides the block
   by the stores that actually traded it, turns that into margin per square foot
   per day, indexes it against the peer group's own margin per square foot, and
   re-cuts the fixture count by that index. A maj-cat earning twice its group's
   margin density asks for twice the fix it currently holds.

       AVG_*        the block per store that traded      (block / ST_COUNT)
       *_I_PSF      that store's margin (or sale) per sq ft per day
       SEG_*_I_PSF  the same ratio for the whole peer group
       *_I_PCT      the row against its group            (1.0 = at group)
       AUTO_FIX     AVG_FIX re-cut by the margin index
       REV_FIX      the revised fix — AUTO_FIX today, a place to diverge later

   ══ IT RUNS ON EVERY REFERENCE, NOT ON ONE ══
   The workbook computed it for REF_1 alone because thirteen columns filled by
   hand is as far as anyone would go. There is nothing REF_1 about the arithmetic
   — every reference carries the same five inputs — so each selected reference
   gets its own block under its own prefix, and comparing "what would AUTO-FIX be
   on last year's season instead" stops being a second export.

   ══ THE PEER GROUP IS THE SHEET'S OWN STORE SIDE ══
   The workbook wrote SUMIFS(..., WINTER_GROUP, PUJA_STAT) because those were the
   two store columns it was grouped by. Hard-coding those names here would bind
   the algo to one sheet's shape, so the partition is EVERY STORE-SIDE GRAIN
   COLUMN — which on that sheet is exactly those two, and on any other sheet is
   whatever store attributes the planner grouped by. AUTO_FIX_CONT_PCT adds
   REV_DIV, again following the workbook, so a share is read within a division.

   ══ TWO FORMULAS ARE NOT COPIED, BECAUSE THEY WERE WRONG ══
   Both were uniform down all 4,430 rows, so both were one bad seed filled down
   rather than anything intended:

     SALE_I_PCT      the sheet computed AD/AE — GM_I_PSF over SEG_GM_I_PSF, byte
                     for byte the GM index again. The sale index was never
                     computed and SALE_I_PSF / SEG_SALE_I_PSF fed nothing. Here it
                     is the sale pair, which is what the column name says.
     AUTO_FIX_CONT_PCT
                     the sheet's SUMIFS took its criteria from row n+1 — row 6
                     matched on F7/G7/C7, and the last row matched an empty row,
                     so every row was divided by a different group's total than
                     its own and the column did not add to 1. Here the partition
                     is the row's own group.

   Confirmed with the planner before implementing; the numbers in those two
   columns will not tie back to the workbook, and every other column will. */

/* The sheet's own per-day divisor. The reference block is a MONTH average, and
   the algo reads a day, so it divides by a month's days. Written as a constant
   because it cancels out of *_I_PCT entirely — both sides carry it — and only
   ever changes what the two *_I_PSF columns are denominated in. */
const ALGO_DAYS = 30;

/* PARTITION SCOPES, resolved by the caller against the sheet's actual grain.
   'seg'  the peer group: every store-side grain column.
   'cont' that group within a division: the store side plus REV_DIV. */
const MEASURE_REF_ALGO = [
  /* ── per store that traded ────────────────────────────────────────────────
     ST_COUNT counts stores whose sale was ABOVE ZERO in the reference's own
     window, so this is the block over the stores that actually traded it rather
     than over the whole estate. DIV0 because a maj-cat no store sold has a
     legitimate zero here and must not error the sheet. */
  [
    { suffix: 'AVG_FIX',         needs: ['FIX', 'ST_COUNT'],
      expr: (q) => `DIV0(${q('FIX')}, ${q('ST_COUNT')})` },
    { suffix: 'AVG_AREA_PER_ST', needs: ['REV_AREA', 'ST_COUNT'],
      expr: (q) => `DIV0(${q('REV_AREA')}, ${q('ST_COUNT')})` },
    { suffix: 'AVG_SALE_V',      needs: ['SAL_V_AVG', 'ST_COUNT'],
      expr: (q) => `DIV0(${q('SAL_V_AVG')}, ${q('ST_COUNT')})` },
    { suffix: 'AVG_GM_V',        needs: ['GM_V_AVG', 'ST_COUNT'],
      expr: (q) => `DIV0(${q('GM_V_AVG')}, ${q('ST_COUNT')})` },
  ],
  /* ── intensity, per row and for the peer group ────────────────────────────
     GREATEST(1, ...) ON THE ROW AND NOT ON THE GROUP, which is the workbook's
     own asymmetry and is kept. It floors a row holding less than one square foot
     so a rounding-sized area cannot divide a real margin into a number with no
     meaning; the group's area is a sum over many rows and needs no such floor.
     The two therefore differ only where a row is under a square foot. */
  [
    { suffix: 'GM_I_PSF',       needs: ['AVG_GM_V', 'AVG_AREA_PER_ST'],
      expr: (q) => `DIV0(${q('AVG_GM_V')} / ${ALGO_DAYS}, GREATEST(1, ${q('AVG_AREA_PER_ST')}))` },
    { suffix: 'SEG_GM_I_PSF',   needs: ['AVG_GM_V', 'AVG_AREA_PER_ST'], over: 'seg',
      expr: (q, w) => `DIV0(${w(q('AVG_GM_V'))} / ${ALGO_DAYS}, ${w(q('AVG_AREA_PER_ST'))})` },
    { suffix: 'SALE_I_PSF',     needs: ['AVG_SALE_V', 'AVG_AREA_PER_ST'],
      expr: (q) => `DIV0(${q('AVG_SALE_V')} / ${ALGO_DAYS}, GREATEST(1, ${q('AVG_AREA_PER_ST')}))` },
    { suffix: 'SEG_SALE_I_PSF', needs: ['AVG_SALE_V', 'AVG_AREA_PER_ST'], over: 'seg',
      expr: (q, w) => `DIV0(${w(q('AVG_SALE_V'))} / ${ALGO_DAYS}, ${w(q('AVG_AREA_PER_ST'))})` },
  ],
  /* ── the row against its group ────────────────────────────────────────────
     1.0 is "exactly the group's density". SALE_I_PCT reads the SALE pair — see
     the header; the workbook read the GM pair here and that is the one formula
     in this block that is not a transcription. */
  [
    { suffix: 'GM_I_PCT',   needs: ['GM_I_PSF', 'SEG_GM_I_PSF'],
      expr: (q) => `DIV0(${q('GM_I_PSF')}, ${q('SEG_GM_I_PSF')})` },
    { suffix: 'SALE_I_PCT', needs: ['SALE_I_PSF', 'SEG_SALE_I_PSF'],
      expr: (q) => `DIV0(${q('SALE_I_PSF')}, ${q('SEG_SALE_I_PSF')})` },
  ],
  /* ── the fix the margin index asks for ────────────────────────────────────
     GREATEST(..., 0) because a negative margin gives a negative index, and a
     negative fixture count is not a plan. It floors at zero rather than at the
     current fix: "this earns nothing, give it nothing" is a real answer. */
  [
    { suffix: 'AUTO_FIX', needs: ['AVG_FIX', 'GM_I_PCT'],
      expr: (q) => `GREATEST(${q('AVG_FIX')} * ${q('GM_I_PCT')}, 0)` },
  ],
  /* ── its share, and the revised fix ───────────────────────────────────────
     REV_FIX is AUTO_FIX today. It is emitted as its own column because the
     workbook has it as its own column: it is the one a planner overrides, and a
     column that exists to be edited should not arrive as a copy of another. */
  [
    { suffix: 'AUTO_FIX_CONT_PCT', needs: ['AUTO_FIX'], over: 'cont',
      expr: (q, w) => `DIV0(${q('AUTO_FIX')}, ${w(q('AUTO_FIX'))})` },
    { suffix: 'REV_FIX', needs: ['AUTO_FIX'],
      expr: (q) => q('AUTO_FIX') },
  ],
];

/* ── WHAT A SOURCE CAN ACTUALLY RUN ──────────────────────────────────────────
   Resolved TRANSITIVELY, layer by layer, because a later column reads an earlier
   one: drop AVG_GM_V for want of a margin and GM_I_PSF, GM_I_PCT and AUTO_FIX
   have to go with it, and with them the whole block. A source that carries no
   margin therefore emits nothing here rather than a column of zeros wearing the
   name of an allocation.

   `extra` is what the CALLER can supply beyond the block's own columns —
   ST_COUNT in practice, which only the store-grain base can count. On a source
   or a sheet without it the algo is absent, which is the honest answer: every
   column in it is per-store. */
function measureRefAlgo(source, extra = []) {
  const have = new Set([...measureRefCols(source),
                        ...measureRefDerived(source).map(d => d.suffix),
                        ...extra]);
  const out = [];
  for (const layer of MEASURE_REF_ALGO) {
    const ok = layer.filter(d => d.needs.every(n => have.has(n)));
    /* Added AFTER the layer is filtered, never during: a column must not be able
       to satisfy its own layer-mate's `needs`, because within one SELECT it is
       not visible yet. The layers ARE the dependency order. */
    for (const d of ok) have.add(d.suffix);
    if (ok.length) out.push(ok);
  }
  /* ── ALL OF IT OR NONE OF IT ────────────────────────────────────────────────
     The block exists to produce AUTO_FIX. A source that cannot reach it still
     satisfies the first layer — LYSP_WK carries sale and margin but no stock, so
     no FIX and no REV_AREA — and would emit AVG_SALE_V and AVG_GM_V on their own:
     two columns that feed nothing, under a heading promising an allocation.
     Better to say the algo does not run on this source. */
  if (!have.has('AUTO_FIX')) return [];
  return out;
}

/** Flat, in emission order — for widths, previews and column lists. */
const measureRefAlgoCols = (source, extra = []) =>
  measureRefAlgo(source, extra).flat().map(d => d.suffix);

/* ── HOW A COLUMN READS ON A REPORT ──────────────────────────────────────────
   A planner's workbook does three things to these columns that a raw grid does
   not, and all three are properties of WHAT THE COLUMN IS rather than of any one
   sheet — so they belong here, beside the definitions, and not in the page.

     group   what the column DOES. Drives the colour: the measures a reference
             carries, the ratios derived from them, the algo's inputs, the index
             it computes, and the fix it lands on. Reading left to right, the
             colour is the pipeline.
     scale   what a TOTAL is divided by. Quantities read in thousands and values
             in lakhs — the divisors in the planner's own SUM row (/10^3, /10^5).
             A total, never a cell: one row's sale is read as it is.
     total   whether summing DOWN the column means anything. A ratio does not
             sum, a percentage does not sum, and a distinct count does not sum —
             so those get no total rather than a number nobody should read.
             This is exactly which cells carry a formula in the workbook.
     format  'pct' for the shares and indices, 'num' otherwise.

   NOT A STYLE SHEET. Everything here is derived from the same suffixes that
   build the SQL, so a column added to MEASURE_REF_ALGO is classified the moment
   it exists rather than being forgotten until someone notices a white column. */
const REPORT_SPEC = {
  /* The reference's own measures — what it actually traded. */
  SAL_Q_AVG:  { group: 'measure', scale: 1e3, total: true },
  SAL_V_AVG:  { group: 'measure', scale: 1e5, total: true },
  GM_V_AVG:   { group: 'measure', scale: 1e5, total: true },
  STK_Q_AVG:  { group: 'measure', scale: 1e3, total: true },
  STK_V_AVG:  { group: 'measure', scale: 1e5, total: true },
  FIX:        { group: 'measure', scale: 1,   total: true },
  REV_AREA:   { group: 'measure', scale: 1e5, total: true },
  ST_COUNT:   { group: 'measure', scale: 1,   total: true },
  /* Ratios of the row's own totals. They do not sum. */
  GM_PCT:        { group: 'ratio', format: 'pct' },
  GP_PSF:        { group: 'ratio' },
  FIX_CONT_PCT:  { group: 'ratio', format: 'pct' },
  SALE_CONT_PCT: { group: 'ratio', format: 'pct' },
  /* The algo, in the three stages it runs in. */
  AVG_FIX:          { group: 'algo_in', scale: 1,   total: true },
  AVG_AREA_PER_ST:  { group: 'algo_in', scale: 1e5, total: true },
  AVG_SALE_V:       { group: 'algo_in', scale: 1e5, total: true },
  AVG_GM_V:         { group: 'algo_in', scale: 1e5, total: true },
  GM_I_PSF:         { group: 'algo_ix' },
  SEG_GM_I_PSF:     { group: 'algo_ix' },
  SALE_I_PSF:       { group: 'algo_ix' },
  SEG_SALE_I_PSF:   { group: 'algo_ix' },
  GM_I_PCT:         { group: 'algo_ix', format: 'pct' },
  SALE_I_PCT:       { group: 'algo_ix', format: 'pct' },
  /* What the algo is for. */
  AUTO_FIX:          { group: 'algo_out', scale: 1, total: true },
  AUTO_FIX_CONT_PCT: { group: 'algo_out', format: 'pct' },
  REV_FIX:           { group: 'algo_out', scale: 1, total: true },
};

/* The model's own columns, which belong to no reference. */
const REPORT_MODEL = {
  REF_REFERENCE_FIX: { group: 'model', scale: 1, total: true },
  N_STORES:  { group: 'model', scale: 1, total: true },
  /* A DISTINCT COUNT. Summing it counts one maj-cat once per row it appears in,
     which is the same trap that makes a level sheet a re-run and not a roll-up. */
  N_MAJ_CAT: { group: 'model' },
  /* Replaced MODEL_FIX (the state-budget allocation, removed 2026-09-24). */
  AUTO_MODEL_FIX: { group: 'model', scale: 1, total: true },
  /* Four empty planner columns after WINTER GROUP (natModelBaseGrain BLANK_COLS). */
  DIV_FIX:    { group: 'model' },
  SUBDIV_FIX: { group: 'model' },
  MIN:        { group: 'model' },
  MAX:        { group: 'model' },
  /* AUTO_MODEL_FIX on the round-step ladder — see natModelBaseGrain. */
  FINAL_MODEL_ROUNDOFF: { group: 'model', scale: 1, total: true },
  CONT_PCT:  { group: 'model', format: 'pct' },
};

/* ── WHAT THE REPORT OPENS WITH ──────────────────────────────────────────────
   Taken from the planner's own workbook — the columns left VISIBLE after the
   rest were hidden in Excel, which is the report they actually read. Everything
   else is one tick away in the column menu; nothing is dropped, only folded.

   ══ SIX PER REFERENCE, AND THE SAME SIX ══
   The workbook had three different sets, one per block: six columns on REF_1,
   sixteen on REF_3, thirteen on REF_2. That is what hiding columns while
   scrolling leaves behind, not three deliberate views — and a banded report whose
   first band is six wide and whose second is sixteen cannot be read across, which
   is the one thing three reference blocks are there for. So the leftmost block's
   set applies to all of them.

   The six are a pipeline in themselves, which is why they are the ones that
   survived: what it sold, the fix it holds per trading store, how densely it
   sells, how it indexes against its peers, what share that gives it, and what it
   becomes. */
const REPORT_DEFAULT_MODEL = [
  /* B_SEG and B_SUB_DIV are hidden in the workbook: REV_DIV and REV_SUB_DIV are
     what the planner reports on, and the raw pair beside them is the detail the
     revised columns exist to replace. */
  'B_DIV', 'REV_DIV', 'REV_SUB_DIV', 'B_MAJ_CAT',
  'ST_WINTER_GROUP', 'DIV_FIX', 'SUBDIV_FIX', 'MIN', 'MAX', 'ST_PUJA_STAT', 'PR_DENSITY_7FT',
  /* REF_REFERENCE_FIX, N_STORES and N_MAJ_CAT are NOT here — inputs and coverage,
     what a planner checks when a number looks wrong, not what they read a report
     for. AUTO_MODEL_FIX (which replaced MODEL_FIX) and its CONT_PCT are the model's
     answer, so the report opens with both.

     NOTHING IS DROPPED FROM THE SHEET. Every one of them is still computed, still
     emitted, still exported and still in the grid above — this list decides only
     what the report OPENS with. */
  'AUTO_MODEL_FIX', 'FINAL_MODEL_ROUNDOFF', 'CONT_PCT',
];
const REPORT_DEFAULT_SUFFIXES = [
  'SAL_V_AVG', 'AVG_FIX', 'SALE_I_PSF', 'GM_I_PCT', 'AUTO_FIX_CONT_PCT', 'REV_FIX',
];

/** Does this emitted column open ticked? `c` is a reportColumn() result. */
const reportDefaultOn = (alias, c) => (c.ref
  ? REPORT_DEFAULT_SUFFIXES.includes(c.suffix)
  : REPORT_DEFAULT_MODEL.includes(alias));

/* Colour and label per group, so the page does not invent its own vocabulary. */
const REPORT_GROUPS = [
  { id: 'grain',    label: 'Grain',           tone: 'slate',
    note: 'The columns the sheet is keyed on.' },
  { id: 'model',    label: 'Model',           tone: 'indigo',
    note: 'The allocation itself — each state\'s budget split across this grain.' },
  { id: 'measure',  label: 'Reference',       tone: 'sky',
    note: 'What the reference actually traded over its own months.' },
  { id: 'ratio',    label: 'Derived',         tone: 'teal',
    note: 'Ratios of the row\'s own totals — margin %, GP per sq ft, and the shares.' },
  { id: 'algo_in',  label: 'Algo · per store', tone: 'amber',
    note: 'The block divided by the stores that actually traded it.' },
  { id: 'algo_ix',  label: 'Algo · index',    tone: 'violet',
    note: 'Margin and sale density, and this row against its peer group. 1.0 is at group.' },
  { id: 'algo_out', label: 'Algo · fix',      tone: 'emerald',
    note: 'The fix the margin index asks for, its share of the group, and the revised fix.' },
];

/** Classify ONE emitted column by name, given the reference prefixes in play. */
function reportColumn(alias, prefixes = []) {
  if (REPORT_MODEL[alias]) return { ...REPORT_MODEL[alias], suffix: alias, ref: null };
  /* LONGEST PREFIX FIRST. Two references can share a stem — REF_1 and REF_1_ACT
     — and the shorter one would claim the longer one's columns and read its
     suffix as '_ACT_...', which matches nothing and lands the column unclassified. */
  for (const p of [...prefixes].sort((a, b) => b.length - a.length)) {
    if (alias.startsWith(`${p}_`)) {
      const suffix = alias.slice(p.length + 1);
      const spec = REPORT_SPEC[suffix];
      return spec ? { ...spec, suffix, ref: p } : { group: 'measure', suffix, ref: p };
    }
  }
  return { group: 'grain', suffix: alias, ref: null };
}

function measureRefRowCols(source) {
  const spec = MEASURE_REF_BY_ID[source] || MEASURE_REF_BY_ID.ACT;
  const list = spec.cols || MEASURE_REF_COLS;
  const stk = list.find(c => c[0] === 'STK_Q_AVG');
  if (!stk) return [];
  const gate = "IFF(p.MAJ_CAT_ST IN ('ACT','T-ACT'), 1, 0)";
  const fix  = `DIV0(${stk[1]}, p.DENSITY_7FT) * ${gate}`;
  return [
    ['FIX',      fix],
    ['REV_AREA', `(${fix}) * NVL(s.APF, 0)`],
  ];
}

const MEASURE_REF_DERIVED = [
  { suffix: 'GM_PCT', needs: ['GM_V_AVG', 'SAL_V_AVG'],
    expr: (q) => `DIV0(${q('GM_V_AVG')}, ${q('SAL_V_AVG')})` },
  /* Gross profit per square foot: the margin this block earned over the area
     its fixtures occupy. A ratio of the two totals on the row, for the same
     reason GM% is. */
  { suffix: 'GP_PSF', needs: ['GM_V_AVG', 'REV_AREA'],
    expr: (q) => `DIV0(${q('GM_V_AVG')}, ${q('REV_AREA')})` },
];

/** The derived columns a source can actually support, given what it carries. */
function measureRefDerived(source) {
  const have = new Set(measureRefCols(source));
  return MEASURE_REF_DERIVED.filter(d => d.needs.every(n => have.has(n)));
}

/* ── THE TWO PLACES A REFERENCE'S NUMBERS CAN COME FROM ──────────────────────
   'month'  db-scripts/348's views, keyed (FY_YEAR, FY_MONTH, STATE, MAJ_CAT).
            Actuals. Already at the plane's grain, so the join is direct.
   'base'   GOLD.V_GND_PLAN_BASE, keyed (FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT).
            This is where the ALGO blocks live — each of the six carries its own
            AVG_SALE_Q / AVG_SALE_V / AVG_GM_V / AVG_STK_Q beside its
            contribution fix, which is exactly the four measures a reference
            wants. Store grain, so it is rolled up to STATE.

   The four measures off an algo block, from the block's own prefix. Written as a
   function because the six differ only by that prefix, and listing twenty-four
   column names by hand is twenty-four chances to mistype one. */
const baseAlgoCols = (p) => [
  ['SAL_Q_AVG', `b.${p}_AVG_SALE_Q`],
  ['SAL_V_AVG', `b.${p}_AVG_SALE_V`],
  ['GM_V_AVG',  `b.${p}_AVG_GM_V`],
  ['STK_Q_AVG', `b.${p}_AVG_STK_Q`],
  ['STK_V_AVG', `b.${p}_AVG_STK_V`],
];

/* ── THE WEEK BLOCKS ARE NOT MONTHLY, AND ASKING THEM FOR A MONTH WAS WRONG ───
   LW, LW4 and LYSP_WK are defined by a WEEK ENDING somewhere, not by a calendar
   month, and the plan base's copies of them are pre-computed against whatever
   month that sheet was built for — which is why LYSP_WK read zero on every row
   of 2026-2027 there. SLV_FCT_WK_REF holds the real thing at
   (FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT) with the week's own start and end dates,
   both this year's actuals and last year's same week, 106 weeks of it.

   SO THESE THREE TAKE AN END DATE. The count of weeks is the algo's own meaning
   and not a second question to ask: LW is the week, LW4 is four of them, LYSP_WK
   is the same one week read from last year's columns. */
/* NO STOCK ON THE LYSP SIDE, and that is the data rather than an omission here.
   SLV_FCT_WK_REF declares LYSP_AVG_STK_Q AND LYSP_AVG_STK_V and has never
   populated either — measured, NULL on all 9,817,044 rows, against 9,817,044
   non-null on the actuals stock-value column beside them. So the LYSP week block
   emits three columns and says so on its chip, rather than two more that would be
   empty on every row of every sheet. */
/* ── ACT / LYSP COME FROM THE MONTH REF TABLE, NOT THE KPI ROLL-UP ───────────
   They used to read BRONZE.MONTH_WISE_ST_MJ_FIX_KPI_DATA, and that table
   under-reports: measured on L_KURTI_ST for Aug 2026 it returns Rs 11.14 Cr
   against Rs 20.29 Cr of billed sale net of returns in
   GOLD.MART_SALE_STORE_MAJCAT_DAILY — 45% short, on the SAME 447 stores, with
   quantity short by the same proportion. Whole billing lines are missing from it,
   not a price or tax difference.

   AKS_SILVER.SLV_FCT_MTH_REF is the month-grain sibling of the week table the LW
   algos already read: (FY_YEAR, MONTH_NAME, ST_CD, MAJ_CAT) carrying ACT, LYSP
   and LYSM side by side, each with sale, margin AND stock. Store grain, so it
   groups by whatever a sheet's grain is, and last year's figures sit on the same
   row as this year's rather than needing the year shifted by hand.

   ITS FY IS SPELLED '2026-27', NOT '2026-2027', and FY_MONTH is the CALENDAR
   month number despite the name — so the month is matched on MONTH_NAME, which
   is unambiguous, and the year is converted where it is bound. */
const mthRefCols = (p) => [
  ['SAL_Q_AVG', `x.${p}_SALE_Q`],
  ['SAL_V_AVG', `x.${p}_SALE_V`],
  ['GM_V_AVG',  `x.${p}_GM_VAL`],
  ['STK_Q_AVG', `x.${p}_AVG_STK_Q`],
  ['STK_V_AVG', `x.${p}_AVG_STK_V`],
];

/* ── THE DAY TABLE, AND WHY IT NEEDS NO FAMILY ───────────────────────────────
   SLV_ST_MJ_VERTICLE_DAY_18M is one row per (DT, ST_CD, MAJ_CAT) over a rolling
   eighteen months, carrying plain actuals: sale Q, sale V, margin, and the
   store's closing stock Q and V. Loaded by the Verticle Day 18M page from
   V2RETAIL.SILVER.VW_ST_MJ_VERTICLE_DAY_18M.

   NO ACT_/LYSP_/LYSM_ PREFIXES, AND THAT IS THE WHOLE POINT. The month and week
   tables carry three families side by side because a month row cannot be moved:
   "last year's September" has to be a different COLUMN on the same row. A day
   row can be moved — last year's same period IS the actuals over last year's
   dates — so LYSP, LYSM, LWK, LW4, STW and LYSP_MONTH are all the same five
   columns read over a different window. Which comparison a block is, is the
   NAME the planner gives it, not a family to pick.

   IT EXISTS HERE BECAUSE "45 DAYS" IS NOT A MONTH LIST. A month reference can
   answer SEP+OCT; it cannot answer the 45 days to the 15th, and rounding that to
   two whole months is a different question with a different answer — the two
   differ by however much trade sits in the fortnight nobody asked about.

   AVERAGED THE SAME WAY EVERY OTHER SOURCE IS. refParts sums the inner query and
   averages the outer, so a day block is the mean of the DAYS in the window, where
   a month block is the mean of the MONTHS. Both say "per period"; the period is
   what the source is named after. */
const dayRefCols = () => [
  ['SAL_Q_AVG', 'x.SALE_Q'],
  ['SAL_V_AVG', 'x.SALE_V'],
  ['GM_V_AVG',  'x.GM_V'],
  ['STK_Q_AVG', 'x.STK_Q'],
  ['STK_V_AVG', 'x.STK_V'],
];
/* ── A FISCAL MONTH AS A PAIR OF DATES ───────────────────────────────────────
   The day table has no FY_YEAR and no FY_MONTH — it has DT — so a reference that
   names APR of 2026-2027 has to become a date span before it can filter on it.

   COMPUTED HERE RATHER THAN IN SQL, and that is a pruning decision rather than a
   style one: `DT BETWEEN '2026-04-01' AND '2026-04-30'` lets Snowflake skip the
   micro-partitions the month is not in, where a FY_YEAR derived inside the query
   would have to be evaluated over all thirty million rows before anything could
   be discarded.

   APRIL STARTS THE YEAR, so APR-DEC sit in the first calendar year of the label
   and JAN-MAR in the second: FY 2025-2026 runs 2025-04-01 to 2026-03-31. The last
   day comes from Date.UTC(y, m, 0) — the day before the first of the next month —
   which is 29 in the February of a leap year and 28 otherwise, rather than a
   28/30/31 table that is wrong one year in four. */
const FY_MONTH_CAL = { APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9,
                       OCT: 10, NOV: 11, DEC: 12, JAN: 1, FEB: 2, MAR: 3 };
const fyMonthSpan = (fyYear, month) => {
  const m = FY_MONTH_CAL[String(month || '').trim().toUpperCase()];
  const y0 = Number(String(fyYear || '').trim().slice(0, 4));
  if (!m || !Number.isFinite(y0)) return null;
  const y = m >= 4 ? y0 : y0 + 1;
  const p = (n) => String(n).padStart(2, '0');
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${y}-${p(m)}-01`, `${y}-${p(m)}-${p(last)}`];
};

/* '2026-2027' -> '2026-27'. Left alone when it is already short, so a value that
   arrives in either spelling binds correctly. */
const shortFy = (fy) => {
  const s = String(fy || '').trim();
  const m = s.match(/^(\d{4})-(\d{4})$/);
  return m ? `${m[1]}-${m[2].slice(2)}` : s;
};

const weekAlgoCols = (kind) => (kind === 'LYSP'
  ? [['SAL_Q_AVG', 'w.LYSP_SALE_Q'], ['SAL_V_AVG', 'w.LYSP_SALE_V'],
     ['GM_V_AVG',  'w.LYSP_GM_VAL']]
  : [['SAL_Q_AVG', 'w.ACT_SALE_Q'],  ['SAL_V_AVG', 'w.ACT_SALE_V'],
     ['GM_V_AVG',  'w.GM_VAL'],      ['STK_Q_AVG', 'w.AVG_STK_Q'],
     ['STK_V_AVG', 'w.AVG_STK_V']]);

/* ── EVERY SOURCE EMITS ONLY WHAT IT HAS ─────────────────────────────────────
   REFERENCE_AUTO_CONTRIBUTION_FIX is a derived column with no measures behind it
   at all, so its block is one column wide. It is not padded out to four: a block
   that is narrower says what it is, where three empty columns would read as a
   fault and invite someone to go looking for the missing feed.

   BGT IS THE WIDEST BLOCK ON THE SHEET, at five, and used to be the narrowest at
   one. It emitted a quantity alone for as long as the only budget within reach
   was V_GND_PLAN_BASE.BGT_SALE_QTY. Reading the uploaded budget instead brings a
   value with it, and Space Plan's INITIAL DISP-Q brings a display quantity, so
   four of the five are now sourced and only GM V is derived. */
/* ── EVERY BLOCK IS A MONTH FIGURE ──────────────────────────────────────────
   Summed within a month, then averaged across the months a reference names. No
   per-day division: a reference over JUL reads July, and one over JUL+AUG reads
   the average of the two months.

   THE SOURCES ARE NOT ALL IN THE SAME UNIT, and that is worth knowing when two
   blocks sit side by side. ACT and LYSP come off SLV_FCT_MTH_REF as month
   totals; the plan-base algo blocks (LYSP_MONTH, LY_SSN, STW) are stored as
   AVG_* and are already daily — measured, LYSP_MONTH_AVG_SALE_Q is 0.035 of the
   month total. So an ACT block reads roughly 30x its LYSP_MONTH neighbour. That
   is the source data speaking, not a bug here. */
/* ── ONE ACTUALS BLOCK, TWO WINDOWS, AND A NAME ──────────────────────────────
   `family` groups the sources a planner should see as ONE choice, and `window`
   says how each one is asked for. ACT and DATE are the same question — plain
   actuals — over whole months or over a date range, so the page shows one chip
   and a months/dates toggle rather than two comparisons that are not comparisons.

   `hidden` retires a source from the PICKER without removing it from the
   registry. LYSP, LYSM, LYSP_MONTH, LYSP_WK, LY_SSN, STW, LW and LW4 are all
   plain actuals over a window someone already named — last year's months, last
   year's week, the season to date. Naming them here made the page ask twice: the
   chip picked a window AND the fiscal year picked a window, and the two could
   disagree (they did — see the DATE source). Now the WINDOW is the months or the
   dates you pick and the NAME is what you call it: type LYSP, LYSM, LWK, LW4, STW.

   STILL RESOLVABLE, BECAUSE REFERENCES ARE SAVED ROWS. A reference stored under
   LYSP keeps reading the LYSP_ family exactly as it did — hiding a source must
   not silently re-point a sheet that already exists. Only the picker changes. */
/* ── THE BUDGET BLOCK'S FIVE COLUMNS ────────────────────────────────────────
   Written against the two aliases every builder of this source binds: `u` the
   normalised union of the budget and the display quantity, and `p` the product
   master the ACP comes off — the same `p` natModelBaseGrain's grain keys already
   resolve against. Each expression is what gets SUMmed inside a month, like every
   other source's — so these are month figures averaged across the months picked,
   and nothing here needs its own averaging rule.

   BOTH VALUE COLUMNS ARE THE BUDGET'S OWN, NOT A PRICE TIMES A QUANTITY. Sale V
   is the uploaded value; only GM V is derived, and only by the flat rate.

   STOCK V IS MULTIPLIED ROW BY ROW, NOT AFTER THE SUM. ACP is a property of the
   MAJ_CAT — SLV_DIM_PRODUCT is exactly maj-cat grain, measured 474 rows over 474
   distinct maj-cats with ACP filled on every one — so inside one (state, maj-cat,
   month) group it is a single value and the two forms agree. Written per row
   anyway, because the moment a band regroups this to DIV the summed-then-
   multiplied form would multiply a division's quantity by whichever maj-cat's ACP
   the group happened to carry. The same rule FIX and REV_AREA already follow. */
const BGT_COLS = [
  ['SAL_Q_AVG', `u.SALE_Q * ${BGT_Q_SCALE}`],
  ['SAL_V_AVG', `u.SALE_V * ${BGT_V_SCALE}`],
  ['GM_V_AVG',  `u.SALE_V * ${BGT_V_SCALE} * ${BGT_GM_PCT}`],
  ['STK_Q_AVG', 'u.DISP_Q'],
  ['STK_V_AVG', 'u.DISP_Q * p.ACP'],
];

/* The reference's (fiscal year, month name) entries as CALENDAR first-of-month
   dates — 'SEP' on FY 2026-2027 is 2026-09-01. fyMonthSpan already knows the
   fiscal calendar and which side of April a month falls on; only its first
   element is wanted here.

   WHY DATES AND NOT THE MONTH NAMES. The three feeds spell a month three ways
   (see T_SALE_BGT) and one of them does not carry a fiscal year at all. A
   calendar date is the one key all three can be reduced to, and reducing them in
   SQL rather than matching strings means a month cannot be read as the wrong one
   — the failure mode the budget adapter in aks_space_plan_compute.py calls out,
   where a calendar 9 silently reads as fiscal 9 = December. */
function bgtMonthDates(ref) {
  const out = [];
  for (const e of (ref.entries || [])) {
    for (const mth of (e.months || [])) {
      const span = fyMonthSpan(e.fyYear, mth);
      if (span && !out.includes(span[0])) out.push(span[0]);
    }
  }
  return out;
}

/* ── ONE ROW SET FROM TWO FEEDS, UNIONED AND NOT JOINED ──────────────────────
   The budget is store x maj-cat x month; INITIAL DISP-Q is store x maj-cat x
   PLAN_MONTH with no floor. Joining them would be the obvious shape and is the
   wrong one: a pair present in one feed and not the other would drop or
   duplicate, and the two have different store coverage (the budget is dense at
   666 stores, the display view runs 454-514 depending on the month). UNION ALL
   keeps every row of both, and because SUM ignores NULLs a month with a budget
   and no accepted plan sums its budget and leaves Stock Q NULL — which AVG then
   skips, so a missing plan month is not a month of zero display.

   THE DISPLAY MONTH IS PARSED OUT OF THE LABEL, because PLAN_MONTH is free text
   a planner types: measured, the view carries 'SEP-26' and 'AUG-27' but also
   'OCT-26_NEW'. The regexp takes the leading MON-YY and ignores any suffix, so a
   re-plan saved under a new name still lands on its own month. A label that does
   not start with MON-YY parses to NULL and is filtered out by the month list
   rather than being guessed at.

   AND THEN THE NEWEST SAVE WINS. Taking the leading MON-YY means OCT-26 and
   OCT-26_NEW both resolve to 2026-10-01, so October would otherwise be counted
   TWICE — they are two accepted saves of one month, 37.63m and 37.48m display
   quantity, not two months. ROW_NUMBER on SAVED_AT keeps the newest per (month,
   store, maj-cat), which is the same rule the view itself applies within a single
   label and the reason it exposes SAVED_AT at all. */
const BGT_DISP_MONTH = `TO_DATE('01-' || REGEXP_SUBSTR(PLAN_MONTH, '^[A-Za-z]{3}-[0-9]{2}'), 'DD-MON-YY')`;

const bgtUnionSql = () => `(
                 SELECT ST_CD, MAJ_CAT, MONTH_DATE,
                        SALE_Q, SALE_V, CAST(NULL AS FLOAT) AS DISP_Q
                   FROM ${T_SALE_BGT}
                  UNION ALL
                 SELECT ST_CD, MAJ_CAT, ${BGT_DISP_MONTH},
                        CAST(NULL AS FLOAT), CAST(NULL AS FLOAT), INITIAL_DISP_Q
                   FROM ${T_SP_DISP_Q}
                 QUALIFY ROW_NUMBER() OVER (
                           PARTITION BY ${BGT_DISP_MONTH}, ST_CD, MAJ_CAT
                           ORDER BY SAVED_AT DESC NULLS LAST, SAVE_ID DESC) = 1
               )`;

/* The month filter both feeds share. Bound, not interpolated: these are dates
   this module computed, but they reach SQL as values like any other bind.

   AN EMPTY LIST IS 'NO MONTHS', NOT 'ALL MONTHS'. A reference whose fiscal year
   or month names did not resolve would otherwise drop its WHERE entirely and
   average the whole budget — a plausible number with nothing to say it is wrong. */
function bgtMonthWhere(a, ref, binds, alias = 'u') {
  const dates = bgtMonthDates(ref);
  if (!dates.length) return 'FALSE';
  const list = dates.map((d, j) => {
    const bind = `${a}_bm${j}`;
    binds[bind] = d;
    return `TO_DATE(@${bind})`;
  }).join(', ');
  return `${alias}.MONTH_DATE IN (${list})`;
}

const MEASURE_REF_SOURCES = [
  /* `reads` NAMES THE FEED; `from` STILL NAMES THE ENTRY SHAPE. ACT is picked by
     a fiscal year and months exactly as it always was — normMeasureRef, the chip
     label, measureRefMonths and the whole frontend key off `from`, and moving it
     to 'day' would have swapped this chip's month list for a pair of date boxes.
     Only measureRefSubquery and the month picker look at `reads`. */
  { id: 'ACT',  label: 'Actuals',  from: 'month', reads: 'DAY18M', cols: mthRefCols('ACT'),
    family: 'ACT', window: 'months',
    note: 'Sale, margin and stock as they happened, read from the 18-month day '
        + 'table — sale and margin as MONTH TOTALS, stock as the average stock '
        + 'held, then averaged across the months picked. Which comparison this '
        + 'is, is the NAME you give it — pick last '
        + 'year\'s months and call it LYSP.' },
  /* ── NO YEAR SHIFT ANY MORE, AND THAT IS THE TABLE'S DOING ─────────────────
     Against the old KPI source, LYSP meant "the same actuals, one year back", so
     the picker offered the plan year and stored the year READ — a label rule the
     SQL knew nothing about.

     SLV_FCT_MTH_REF carries LYSP_* on the SAME ROW as ACT_*: the 2026-27 August
     row holds both this August and last August. So the year bound is simply the
     plan year, and shifting it as well would read a year further back and quietly
     answer the wrong question under a confident heading. */
  /* ── THE PICKER NAMES THE FIGURES, THE VALUE IS THE ROW READ ───────────────
     `yearShift: -1` moves the LABEL only: the option reads "2025-2026 · reads
     2026-2027" and binds 2026-2027, a year the table has. Nothing downstream
     shifts — measureRefSubquery binds the value as given — so this cannot produce
     the empty columns that labelling AND storing a shifted year would.

     MINUS ONE, AND THE DATA SETTLES IT. SLV_FCT_DAY_REF carries LYSP_DATE beside
     CAL_DATE, and on the 2026-27 rows it runs Apr 2025 to Oct 2025: the LYSP
     column of row Y holds year Y-1. So a block bound to 2026-27 IS 2025-26, and
     labelling it 2025-2026 is the one label that cannot disagree with the numbers
     under it.

     IT WAS +1 FOR A DAY. That named the PLAN year instead — "2027-2028 · reads
     2026-2027" for the same block — which reads well right up to the moment
     someone checks a figure against last year's sheet and finds it is not the
     year on the option. The label now names what the column contains. */
  { id: 'LYSP', label: 'LYSP', from: 'month', cols: mthRefCols('LYSP'), yearShift: -1, hidden: true,
    note: 'Last year same period. The option names the year the FIGURES are from '
        + 'and shows the row it reads.' },

  /* ── LYSM — THE SAME ROW AGAIN, ONE COLUMN SET ACROSS ──────────────────────
     SLV_FCT_MTH_REF carries LYSM_* beside ACT_* and LYSP_*, with the identical
     five measures, so this needs no new table, no join and no year shift: the
     2026-27 August row holds this August, last year's same PERIOD and last year's
     same MONTH side by side. Measured: 2,024,719 rows for 2026-27 and 592,687 for
     2025-26, LYSM populated on every one of them.

     WHAT IT IS FOR, AND WHY IT IS NOT LYSP. LYSP answers "the same stretch of
     last year"; LYSM answers "the same calendar month". They part company exactly
     where the retail calendar does — a period that straddles a week shift, or a
     festival that moved — which is when a planner most wants both in front of
     them rather than one chosen for them.

     IT IS NOT LYSP_MONTH EITHER. That one reads the plan base's per-DAY averages
     under a month name, which is why it had to be pointed at this table to mean
     what it says. This is last year's month as a month total, first-hand. */
  { id: 'LYSM', label: 'LYSM', from: 'month', cols: mthRefCols('LYSM'), yearShift: -1, hidden: true,
    note: 'Last year same MONTH, as month totals. LYSP is the same PERIOD; the two '
        + 'differ wherever the retail calendar shifted. The option names the year '
        + 'the FIGURES are from.' },

  /* ── MEASURED PER DAY ON THE BASE, SO IT READS THE MONTH TABLE INSTEAD ─────
     The plan base carries this block as <PREFIX>_AVG_* and those are DAILY
     averages, not month figures: measured on L_KURTI_ST for AUG 2026 the base
     gives 7,905 sale Q against a month total of 213,695 — and it lands on the KPI
     table's own AVG_SAL_Q of 7,963, which is what it is a copy of.

     THERE IS NO SCALER THAT FIXES IT. The ratio of month total to base average
     runs 17.5x in SEP to 28.6x in MAY, because the average divides by days WITH
     DATA per store x maj-cat rather than by the calendar. Multiplying by 30 would
     be wrong by up to 40%, and wrong differently every month.

     So it reads SLV_FCT_MTH_REF's LYSP_* columns — month totals at
     (FY_YEAR, MONTH_NAME, ST_CD, MAJ_CAT), the numbers this block is named after,
     at the grain the name implies. */
  /* -1 for the same reason LYSP is, and it has to be the SAME reason: this reads
     mthRefCols('LYSP') — literally the same columns off the same table — so its
     figures are the bound row's year minus one. Leaving it unshifted while LYSP
     moved would put identical numbers on the sheet under two different years
     depending only on which chip produced them. */
  { id: 'LYSP_MONTH', label: 'LYSP_MONTH', from: 'month', cols: mthRefCols('LYSP'), yearShift: -1, hidden: true,
    note: 'Last year same month — sale, margin and stock as MONTH totals, averaged '
        + 'across the months picked. Reads the month reference table rather than the '
        + 'plan base\'s per-day copy of it.' },
  { id: 'LYSP_WK',    label: 'LYSP_WK',    from: 'week', weeks: 1, cols: weekAlgoCols('LYSP'), hidden: true,
    note: 'Last year\'s SAME WEEK — the week your end date falls in, read from last '
        + 'year\'s columns. Takes an end date rather than months.' },
  /* ── STILL PER DAY, AND SAID SO RATHER THAN SCALED ────────────────────────
     These two exist only on the plan base, as the same <PREFIX>_AVG_* daily
     averages LYSP_MONTH was moved off. No month-grain source carries a season or
     a season-to-week total, so there is nothing to read them from and no constant
     to scale them by — see the ratio measurement above. They are labelled per-day
     rather than quietly placed beside month figures they cannot be compared with. */
  { id: 'LY_SSN',     label: 'LY_SSN',     from: 'base', cols: baseAlgoCols('LY_SSN'), hidden: true,
    perDay: true,
    note: 'Last year\'s season block — its own sale, margin and stock, as a PER-DAY '
        + 'average. The plan base carries it no other way and no month-grain source '
        + 'holds a season total, so it cannot be put on a month footing. Do not read '
        + 'it against a month figure.' },
  { id: 'STW',        label: 'STW',        from: 'base', cols: baseAlgoCols('STW'), hidden: true,
    perDay: true,
    note: 'The season-to-week block\'s own sale, margin and stock, as a PER-DAY '
        + 'average — same reason as LY_SSN. Do not read it against a month figure.' },
  /* ── ONE DATE-RANGE BLOCK, NAMED BY THE PLANNER ───────────────────────────
     A start and an end date instead of a fiscal year and months, so a window of
     any length — 30 days, 45 days, a festival fortnight — is one reference, read
     off SLV_ST_MJ_VERTICLE_DAY_18M at day grain.

     IT REPLACED ACT · dates / LYSP · dates / LYSM · dates, WHICH WERE THE SAME
     BLOCK THREE TIMES. Those read the ACT_/LYSP_/LYSM_ column families of the old
     day table, and a family plus a date range asks the same question twice and
     lets the two disagree: the one reference that existed under LYSP · dates was
     "POOJA PERIOD (20-09-2025 to 10-10-2025)" — last year's dates AND the
     last-year family, so it read 2024. Here the dates are the whole answer and
     the NAME says what the block is: type LYSP, LYSM, ACT, LWK, LW4, STW.

     THE WINDOW IS INCLUSIVE OF BOTH ENDS, which is what a planner means by "1st
     to the 15th" and is why the count is (end - start + 1) rather than the
     difference. */
  { id: 'DATE', label: 'Actuals', from: 'day', cols: dayRefCols(),
    family: 'ACT', window: 'dates',
    note: 'Actuals over a date RANGE — pick a first and last day and the block '
        + 'TOTALS the days between them: 45 days means the trade over those 45 '
        + 'days, not a day in them. Stock is the average level held, because '
        + 'stock is a level and cannot be added up. This one source covers LYSP, LYSM, '
        + 'LWK, LW4 and STW: they are the same figures over a different window, '
        + 'so the WINDOW is the dates and the name you type is what it means.' },

  { id: 'LW',         label: 'LW',         from: 'week', weeks: 1, cols: weekAlgoCols('ACT'), hidden: true,
    note: 'THE week your end date falls in — actuals. Takes an end date rather than months.' },
  { id: 'LW4',        label: 'LW4',        from: 'week', weeks: 4, cols: weekAlgoCols('ACT'), hidden: true,
    note: 'The FOUR complete weeks ending on or before your end date — actuals, averaged '
        + 'across the four. Takes an end date rather than months.' },

  /* ── NO SHIFT, AND THAT IS THE SAME RULE LYSP FOLLOWS ─────────────────────
     Every option names the year its FIGURES are from. For LYSP that means -1,
     because the LYSP column of row Y holds year Y-1. For a BUDGET it means zero:
     the budget on a 2026-27 plan row IS the 2026-27 budget — a budget is stated
     against the period it is for, not against the one before it.

     It was briefly +1, alongside LYSP, on the reading that both are "picked by
     plan year". They are not the same thing: LYSP's figures are last year's and
     its plan year is the row's, while a budget's figures and its year are the
     same year. Shifting it labelled the 2026-27 budget as 2027-2028. */
  { id: 'BGT', label: 'BGT', from: 'salebgt',
    cols: BGT_COLS,
    note: 'The BUDGET, averaged over the months picked — Sale Q and Sale V as '
        + 'uploaded, GM V at a flat 30% of Sale V, and Stock Q from Space Plan\'s '
        + 'accepted INITIAL DISP-Q with Stock V at that quantity times ACP. '
        + 'Picked by PLAN year like LYSP: the option says which plan rows it reads, '
        + 'and that is the year bound into the query. COVERS SEP-2026 TO AUG-2027 '
        + 'only — that is every month the budget has been loaded for, and a month '
        + 'outside it reads empty rather than falling back to another feed.' },
  /* Hidden from the New-reference picker — not asked for there. References
     already saved against it still resolve and run, same as LYSP/LYSM. */
  { id: 'REFERENCE', label: 'REFERENCE', from: 'base', hidden: true,
    cols: [['FIX_AVG', 'b.REFERENCE_AUTO_CONTRIBUTION_FIX']],
    note: 'The reference contribution fix itself, averaged over the months picked. '
        + 'Fix only — it is a derived column with no sale or stock behind it.' },
];
const MEASURE_REF_SOURCE_IDS = MEASURE_REF_SOURCES.map(s => s.id);
const MEASURE_REF_BY_ID = Object.fromEntries(MEASURE_REF_SOURCES.map(s => [s.id, s]));

/* ── WHAT A RETIRED SOURCE ID BECOMES ────────────────────────────────────────
   Three date-range sources collapsed into DATE, and references saved under the
   old ids are still on the table. Mapped rather than dropped: the fallback for
   an unknown source is ACT, which wants MONTHS, so an untranslated ACT_DAY row
   would fail the months check and vanish from the sheet with nothing said.

   THE DATES SURVIVE AND THE FAMILY DOES NOT, which is the correction rather than
   a loss — see the source note. Same map on both sides, so what the reader
   accepts and what the writer accepts cannot drift apart. */
const MEASURE_REF_SOURCE_ALIAS = { ACT_DAY: 'DATE', LYSP_DAY: 'DATE', LYSM_DAY: 'DATE' };
const resolveRefSource = (raw) => {
  const s = String(raw || '').trim().toUpperCase();
  return MEASURE_REF_SOURCE_ALIAS[s] || s;
};

/* The four an actuals reference emits. `expr` is written against the two aliases
   the month subquery binds: `sg` the sale / GM view, `sl` the stock split.

   WHY STOCK IS A CASE AND THE OTHER THREE ARE NOT. Inside one stock row a NULL
   location is zero stock, so the three locations are NVL'd and summed. But a
   month with NO stock row at all is not zero stock — it is a month the stock
   feed did not cover — and NVL-ing that to 0 would drag the average down by a
   month that should simply not be in it. So the sum is wrapped in a CASE that
   leaves the whole month NULL when the row is absent, and AVG skips it. The
   stock average therefore has its own denominator, which is the honest answer
   and not an oversight. */
const MEASURE_REF_COLS = [
  ['SAL_Q_AVG', 'AVG(sg.SAL_Q)'],
  ['SAL_V_AVG', 'AVG(sg.SAL_V)'],
  ['GM_V_AVG',  'AVG(sg.GM_V)'],
  ['STK_Q_AVG',
    'AVG(CASE WHEN sl.MAJ_CAT IS NOT NULL '
    + 'THEN NVL(sl.STK_Q_0001,0) + NVL(sl.STK_Q_0006,0) + NVL(sl.STK_Q_0017,0) END)'],
  /* Same CASE, same reason: a month the stock feed did not cover leaves the whole
     value NULL so AVG skips it, rather than NVL-ing it to zero and dragging the
     average down with a month that should not be in it. */
  ['STK_V_AVG',
    'AVG(CASE WHEN sl.MAJ_CAT IS NOT NULL '
    + 'THEN NVL(sl.STK_V_0001,0) + NVL(sl.STK_V_0006,0) + NVL(sl.STK_V_0017,0) END)'],
];

/** Which measure suffixes a source emits, in reading order. */
function measureRefCols(source) {
  const s = MEASURE_REF_BY_ID[source] || MEASURE_REF_BY_ID.ACT;
  /* A SOURCE'S OWN LIST WINS WHENEVER IT HAS ONE. This used to check `from` for
     the string 'base', which quietly left the week sources on the four-column
     actuals list — so LYSP_WK advertised a Stock Q it does not carry, and the
     chip promised a column the sheet would never emit. ACT and LYSP are the only
     sources with no list of their own. */
  return [...(s.cols || MEASURE_REF_COLS), ...measureRefRowCols(source)]
    .map(([suffix]) => suffix);
}

/** Every suffix a source's block emits — the raw measures and then what it
 *  derives from them, in that order, which is the order they appear on a sheet. */
/* ── ST_COUNT IS THE BASE SHEET'S, NOT THE REGISTRY'S ────────────────────────
   Counting the stores that actually traded needs STORE GRAIN, so the column is
   produced by natModelBaseGrain's storeCountSale and has never been in this
   list. Harmless while nothing counted the list; not harmless now that a chip
   prints the number, because the chip said 24 where the sheet emits 25.

   The test is the same one storeCountSale applies: a source with no sale cannot
   answer "how many stores sold this", so it gets no count. */
const measureRefHasStoreCount = (source) => {
  const have = new Set(measureRefCols(source));
  return have.has('SAL_Q_AVG') || have.has('SAL_V_AVG');
};

/** Every suffix a source's block emits, in the order a sheet shows them.
 *  `storeCount` adds ST_COUNT where the base would; `algo` adds the AUTO-FIX
 *  block. Both default OFF, because a width that promises columns the run will
 *  not emit is worse than one that under-counts. */
function measureRefAllCols(source, { storeCount = false, algo = false } = {}) {
  const sc = storeCount && measureRefHasStoreCount(source);
  return [...measureRefCols(source),
          ...measureRefDerived(source).map(d => d.suffix),
          /* BEFORE the sheet-level shares, which is where refParts puts it. */
          ...(sc ? ['ST_COUNT'] : []),
          ...measureRefSheet(source).map(d => d.suffix),
          ...(algo ? measureRefAlgoCols(source, sc ? ['ST_COUNT'] : []) : [])];
}

/* A COLUMN-NAME STEM, so the rules are SQL's and not a label's. */
const REF_PREFIX_RE = /^[A-Z][A-Z0-9_]{0,15}$/;
const FY_YEAR_RE    = /^\d{4}-\d{4}$/;

/* Name in, column stem out. Used when a reference is created; the result is then
   FROZEN on the row, because a prefix that follows a rename would rename four
   columns on every sheet the reference has ever appeared on. */
function refPrefixFrom(name, taken = []) {
  let base = String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '').slice(0, 16).replace(/_+$/, '');
  if (!base || !/^[A-Z]/.test(base)) base = `REF_${base}`.slice(0, 16).replace(/_+$/, '');
  if (!REF_PREFIX_RE.test(base)) base = 'REF';
  const used = new Set(taken.map(x => String(x).toUpperCase()));
  if (!used.has(base)) return base;
  /* Uniquified by suffix rather than by refusing the name: two planners may
     honestly call a reference the same thing, and losing the second to protect a
     column name would be the wrong trade. */
  for (let n = 2; n < 1000; n++) {
    const s = `${base.slice(0, 16 - String(n).length - 1)}_${n}`;
    if (!used.has(s)) return s;
  }
  return `REF_${Date.now().toString(36).toUpperCase()}`.slice(0, 16);
}

/* ── VALIDATION IS THE SECURITY BOUNDARY HERE ────────────────────────────────
   ENTRIES arrives from the UI and ends up in a WHERE clause. Months are matched
   against the twelve fiscal month names and fiscal years against ^\d{4}-\d{4}$,
   so what reaches the query is drawn from a fixed set rather than sanitised —
   the same contract the SSN filter holds, and for the same reason. Anything that
   does not match is DROPPED, and an entry left with no months is dropped whole:
   a reference that silently reads a month nobody asked for would be worse than
   one that reads fewer. */
function normMeasureRefEntries(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const e of list) {
    const fyYear = String((e && (e.fyYear ?? e.fy_year ?? e.fy)) || '').trim();
    if (!FY_YEAR_RE.test(fyYear)) continue;
    const months = [...new Set((Array.isArray(e && e.months) ? e.months : [])
      .map(m => String(m || '').trim().toUpperCase())
      .filter(isFyMonth))];
    if (!months.length) continue;
    /* Fiscal order, not the order they were clicked — the label reads APR..MAR. */
    out.push({ fyYear, months: FY_MONTH_ORDER.filter(m => months.includes(m)) });
  }
  return out;
}

/* A stored row into the shape the SQL builder wants, or null when it no longer
   holds together. Called on every read, so a row written before a rule existed
   cannot reach the query builder. */
/* An ISO date and nothing else. Parsed rather than pattern-matched alone, so
   '2026-02-31' is rejected instead of reaching a query as a date that is not one. */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const normEndDate = (v) => {
  const s = String(v || '').trim().slice(0, 10);
  if (!ISO_DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s) ? s : null;
};
const isWeekSource = (id) => (MEASURE_REF_BY_ID[id] || {}).from === 'week';
const isDaySource  = (id) => (MEASURE_REF_BY_ID[id] || {}).from === 'day';

function normMeasureRef(r) {
  if (!r) return null;
  const refPrefix = String(r.refPrefix || r.REF_PREFIX || '').trim().toUpperCase();
  if (!REF_PREFIX_RE.test(refPrefix)) return null;
  const raw = resolveRefSource(r.source || r.SOURCE || 'ACT');
  const source = MEASURE_REF_SOURCE_IDS.includes(raw) ? raw : 'ACT';

  /* TWO SHAPES OF ENTRY, DECIDED BY THE ALGO. A week algo is anchored on a date
     and counts its own weeks back from it; everything else names a fiscal year
     and months. Validated apart so neither can reach a query wearing the other's
     shape — a week reference carrying months would silently read nothing. */
  let entries;
  if (isDaySource(source)) {
    /* ── A WINDOW, AND BOTH ENDS OF IT ──────────────────────────────────────
       Rejected outright when either end is missing or unparseable, for the same
       reason the week shape is: a half-specified window would reach the query as
       an open-ended range and quietly average a different span from the one on
       the chip.

       ORDERED ON THE WAY IN, so a range typed end-first is the range meant rather
       than an empty one. BETWEEN with the arguments reversed matches no row, and
       a block of zeros is the least readable way to report a typo. */
    const e0 = (Array.isArray(r.entries) && r.entries[0]) || r.entries || {};
    const a = normEndDate(e0.startDate || e0.start_date || r.startDate || r.START_DATE);
    const b = normEndDate(e0.endDate   || e0.end_date   || r.endDate   || r.END_DATE);
    if (!a || !b) return null;
    entries = a <= b ? [{ startDate: a, endDate: b }] : [{ startDate: b, endDate: a }];
  } else if (isWeekSource(source)) {
    const end = normEndDate(
      (Array.isArray(r.entries) && r.entries[0] && (r.entries[0].endDate || r.entries[0].end_date))
      || r.endDate || r.END_DATE
      || (typeof (r.entries || r.ENTRIES) === 'object' && !Array.isArray(r.entries)
          ? (r.entries || {}).endDate : null));
    if (!end) return null;
    entries = [{ endDate: end }];
  } else {
    entries = normMeasureRefEntries(r.entries || r.ENTRIES);
    if (!entries.length) return null;
  }

  return {
    refId:   String(r.refId || r.REF_ID || ''),
    refName: String(r.refName || r.REF_NAME || refPrefix),
    refPrefix,
    source,
    note:    r.note || r.NOTE || null,
    entries,
  };
}

/* How many periods the block averages over — weeks for a week algo, months
   otherwise. It is what the chip shows, so it has to mean the same thing. */
/* Both ends counted, so 1st to 15th is fifteen days and not fourteen. */
const dayWindowLen = (e) => {
  if (!e || !e.startDate || !e.endDate) return 0;
  const a = Date.parse(`${e.startDate}T00:00:00Z`);
  const b = Date.parse(`${e.endDate}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000) + 1;
};

const measureRefMonths = (ref) => {
  if (isDaySource(ref.source)) return dayWindowLen((ref.entries || [])[0]);
  if (isWeekSource(ref.source)) return (MEASURE_REF_BY_ID[ref.source] || {}).weeks || 1;
  return (ref.entries || []).reduce((n, e) => n + (e.months || []).length, 0);
};
const measureRefLabel = (ref) => {
  if (isDaySource(ref.source)) {
    const e = (ref.entries || [])[0] || {};
    const n = dayWindowLen(e);
    return `${n} day${n === 1 ? '' : 's'} · ${e.startDate || '?'} → ${e.endDate || '?'}`;
  }
  if (isWeekSource(ref.source)) {
    const n = (MEASURE_REF_BY_ID[ref.source] || {}).weeks || 1;
    return `${n} week${n === 1 ? '' : 's'} to ${((ref.entries || [])[0] || {}).endDate || '?'}`;
  }
  return (ref.entries || []).map(e => `${e.fyYear} ${e.months.join('/')}`).join(' + ');
};

/* ── THE NUMBER A REFERENCE NAMES ITSELF BY ──────────────────────────────────
   A planner names references REF_1, REF_2, REF_3 and expects the blocks to read
   in that order. They did not: resolveIds preserves the order of the ID LIST it
   is given — the tick order, or whatever order the ids happen to sit in on the
   definition — so a sheet came out REF_4, REF_3, REF_1, REF_2 and the workbook's
   positional formulas read the wrong block.

   SORTED ON THE LEADING NUMBER, not on the name. Sorting by name alphabetically
   would put REF_10 between REF_1 and REF_2, and would also mean renaming a
   reference MOVED its columns — the trap the Fixture Core comparison list has a
   comment about. The number is what the planner is counting by.

   NO NUMBER MEANS NO OPINION. A reference called 'LYSP SEP-OCT' returns
   Infinity, sorts after the numbered ones and keeps its position among the other
   unnumbered ones, because Array.prototype.sort is stable. So a definition whose
   references are not numbered at all comes out in exactly the order it did
   before this existed. */
const refSeqNo = (r) => {
  const m = String((r && (r.refPrefix || r.refName)) || '').match(/(\d+)/);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};

/* ── THE SAME ORDER, APPLIED TO A COLUMN LIST THAT IS ALREADY WRITTEN ────────
   modelSql now builds the blocks in numbered order, but a run STORES its column
   list (NAT_MODEL_RUN.COLS) and the sheet and the export both read it back. Every
   run made before that fix therefore still opens REF_4, REF_3, REF_2, REF_1 — the
   order is baked into the row, and re-running is the only thing that would rewrite
   it.

   SO THE READ ORDERS THEM TOO. The reference columns are moved into numbered
   order IN THE POSITIONS THEY ALREADY OCCUPY: the grain columns, AUTO_MODEL_FIX,
   CONT_PCT and the rest do not move, and a list with fewer than two blocks is
   returned untouched. Rows are projected as cols.map(c => row[c]) at every call
   site, so re-ordering the list re-orders the data with it and a cell cannot end
   up under the wrong header.

   IT IS NOT A SUBSTITUTE FOR THE BUILD-TIME SORT. That one also fixes the join
   aliases and the SQL, which this cannot see. This exists so a sheet a planner
   already has comes out in sequence without being re-run. */
function orderRefBlocks(cols) {
  const list = Array.isArray(cols) ? cols : [];
  const at = [];
  const byPrefix = new Map();
  for (let i = 0; i < list.length; i++) {
    const m = String(list[i]).match(/^(REF_(\d+))_/);
    if (!m) continue;
    at.push(i);
    if (!byPrefix.has(m[1])) byPrefix.set(m[1], { n: Number(m[2]), cols: [] });
    byPrefix.get(m[1]).cols.push(list[i]);
  }
  /* One block cannot be out of order with itself, and zero means this is not a
     sheet with references on it. Returned as given rather than rebuilt. */
  if (byPrefix.size < 2) return list;
  const flat = [...byPrefix.values()]
    .sort((a, b) => a.n - b.n)
    .reduce((acc, g) => acc.concat(g.cols), []);
  const out = list.slice();
  at.forEach((pos, k) => { out[pos] = flat[k]; });
  return out;
}

/* One reference, one LEFT-JOINable subquery at (STATE, MAJ_CAT).

   IT MUST AGGREGATE BEFORE IT JOINS. Joining the month views directly would
   multiply the plane by the number of months — the exact failure the single-month
   join avoided by binding one month. Grouping to one row per (STATE, MAJ_CAT)
   inside the subquery restores the 1:1 property that makes it safe to hang
   measures off an aggregate at all.

   THE SALE VIEW IS THE SPINE. It carries three of the four measures and the
   stock split is LEFT JOINed onto it, so a (state, maj-cat) with stock but no
   sale row in a month contributes nothing for that month. That is the same
   direction db-scripts/348 built the two views in, and the alternative — a full
   outer join — would invent rows the KPI table does not have.

   AVERAGED OVER THE MONTHS THAT HAVE DATA, not over the months asked for. Two
   months where one is unbuilt gives that month's own figure, not half of it.
   Fixture Core's seasonAvg divides by the same denominator, so a reference here
   reads the way the same reference reads there. VW_NAT_MODEL_MEASURE_REF_COVERAGE
   (db-scripts/372) is what shows the missing month, since the number itself
   cannot. */
function measureRefSubquery(ref, idx) {
  const a = `mr${idx}`;
  const src = MEASURE_REF_BY_ID[ref.source] || MEASURE_REF_BY_ID.ACT;
  const binds = {};
  /* The (fiscal year, months) filter, written against whichever alias holds the
     month. Months are interpolated because they come from FY_MONTH_ORDER and
     nowhere else — the same whitelist-not-sanitise contract as the SSN filter
     below; the fiscal year is bound. */
  const where = (alias) => ref.entries.map((e, j) => {
    const bind = `${a}_fy${j}`;
    binds[bind] = e.fyYear;
    const inList = e.months.map(m => `'${m}'`).join(', ');
    return `(${alias}.FY_YEAR = @${bind} AND ${alias}.FY_MONTH IN (${inList}))`;
  }).join('\n                   OR ');

  /* ── WHICH FEED ANSWERS THIS BLOCK ──────────────────────────────────
     `where` is a FUNCTION and not a string, and that is what makes the day paths
     safe: a date-range reference carries entries of {startDate, endDate} and no
     `months` at all, so building the month predicate eagerly threw a TypeError
     before either day branch could be reached — measured, both DATE and the week
     algos 500'd on save-and-run. Called only on the branch that needs it, each
     shape now meets only the predicate built for its own entries. */
  let sql;
  if (src.from === 'salebgt')      sql = saleBgtSubquery(a, src, ref, binds);
  else if (src.from === 'base')    sql = baseAlgoSubquery(a, src, where('b'));
  else if (src.from === 'day')     sql = dayRangeActualsSubquery(a, ref, binds);
  else if (src.reads === 'DAY18M') sql = dayMonthActualsSubquery(a, ref, binds);
  else                             sql = monthActualsSubquery(a, where('sg'));
  return { alias: a, sql, binds };
}

/* ACT / LYSP — db-scripts/348's views, already at (STATE, MAJ_CAT). */
function monthActualsSubquery(a, where) {
  const cols = MEASURE_REF_COLS
    .map(([alias, expr]) => `${expr} AS ${sf.q(alias)}`).join(',\n                    ');
  return `
    LEFT JOIN (SELECT sg.STATE, sg.MAJ_CAT,
                    ${cols}
                 FROM ${T_SALE_GM} sg
                 LEFT JOIN ${T_STK_LGORT} sl
                        ON sl.FY_YEAR  = sg.FY_YEAR
                       AND sl.FY_MONTH = sg.FY_MONTH
                       AND sl.STATE    = sg.STATE
                       AND sl.MAJ_CAT  = sg.MAJ_CAT
                WHERE ${where}
                GROUP BY sg.STATE, sg.MAJ_CAT) ${a}
           ON ${a}.STATE = m.STATE AND ${a}.MAJ_CAT = m.MAJ_CAT`;
}

/* ── ACT — THE DAY TABLE, GROUPED INTO THE MONTHS THE REFERENCE NAMES ────────
   Each (fiscal year, month) becomes an inclusive DT span and the spans are ORed.
   A reference naming SEP+OCT across two years is two entries and four spans;
   they are one predicate because the block is one average.

   THE GUARD IS NOT DEFENSIVE NOISE. An entries list whose months all failed to
   resolve would leave the predicate empty, and `WHERE ()` is a syntax error
   where `WHERE TRUE` would quietly average the whole eighteen months under the
   planner's own heading. The picker cannot produce it — its months come off
   FY_MONTH_ORDER — but a row written by hand into NAT_MODEL_MEASURE_REF can, and
   a span that matches nothing is the one outcome that reads as what it is. */
function dayMonthActualsSubquery(a, ref, binds) {
  const spans = [];
  for (const e of ref.entries || []) {
    for (const mo of e.months || []) {
      const span = fyMonthSpan(e.fyYear, mo);
      if (span) spans.push(span);
    }
  }
  if (!spans.length) spans.push(['1900-01-01', '1900-01-01']);
  return dayGrainSubquery(a, dayPredicate(a, spans, binds), true);
}

/* ── DATE — THE SAME TABLE OVER ONE WINDOW ─────────────────────────────
   normMeasureRef has already ordered the two ends and rejected a half-specified
   window, so there is exactly one span here and it is the right way round. */
function dayRangeActualsSubquery(a, ref, binds) {
  const e = (ref.entries || [])[0] || {};
  const span = [e.startDate || '1900-01-01', e.endDate || '1900-01-01'];
  return dayGrainSubquery(a, dayPredicate(a, [span], binds), false);
}

/* TO_DATE around the bind rather than a bare string comparison: the driver sends
   these as VARCHAR, and leaving Snowflake to coerce them against a DATE column is
   the kind of implicit cast that works until the session's DATE_INPUT_FORMAT is
   not the one it was written under. */
function dayPredicate(a, spans, binds) {
  return spans.map(([from, to], j) => {
    binds[`${a}_s${j}`] = from;
    binds[`${a}_e${j}`] = to;
    return `(d.DT >= TO_DATE(@${a}_s${j}) AND d.DT <= TO_DATE(@${a}_e${j}))`;
  }).join('\n                                      OR ');
}

/* ── THE DAY TABLE AT THE PLANE'S GRAIN ───────────────────────────────
   THREE STAGES, AND SALE AND STOCK PART COMPANY IN THE MIDDLE ONE. Sale, value
   and margin are FLOWS: a month's figure is the sum of its days. Closing stock is
   a LEVEL, and summing a level over thirty days answers nothing — a store holding
   a steady 100 units would report 3,000. So the month SUMS the flows and AVERAGES
   the stock, which is what AVG_STK_Q means on every other block.

   L1 rolls stores up into the plane's state; L2 makes the month, or is a
   pass-through for a date window where the period IS the day; L3 averages the
   periods. That outer AVG is what makes two months an average of two rather than
   a total of two, and it skips a period with no rows rather than dividing by it —
   the same denominator every other source here uses.

   THE STATE ROLL-UP IS THE PLANE'S OWN, NVL(al.STATE_CANON, UPPER(TRIM(STATE)))
   against SLV_STATE_ALIAS, exactly as baseAlgoSubquery and natModelBaseGrain.js
   do it. MEASURED 2026-09-21: 420 of the day table's 421 stores resolve through
   SLV_DIM_STORE into 26 of the plane's 29 states, and 436 of the plane's 443
   maj-cats are present in it. LEFT JOINed throughout, so a store missing from the
   master keeps its own spelling instead of dropping its numbers out of the block. */
function dayGrainSubquery(a, pred, byMonth) {
  const day = `SELECT NVL(al.STATE_CANON, UPPER(TRIM(s.STATE))) AS STATE,
                                     UPPER(TRIM(d.MAJ_CAT))                    AS MAJ_CAT,
                                     DATE_TRUNC('MONTH', d.DT)                 AS YM,
                                     d.DT                                      AS DT,
                                     SUM(d.SALE_Q) AS D_SAL_Q,
                                     SUM(d.SALE_V) AS D_SAL_V,
                                     SUM(d.GM_V)   AS D_GM_V,
                                     SUM(d.STK_Q)  AS D_STK_Q,
                                     SUM(d.STK_V)  AS D_STK_V
                                FROM ${T_DAY_18M} d
                                LEFT JOIN ${T_DIM_STORE} s
                                       ON s.ST_CD = d.ST_CD
                                LEFT JOIN ${T_STATE_ALIAS} al
                                       ON al.IS_ACTIVE
                                      AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                               WHERE ${pred}
                               GROUP BY 1, 2, 3, 4`;

  const period = byMonth
    ? `SELECT STATE, MAJ_CAT,
                             SUM(D_SAL_Q) AS P_SAL_Q,
                             SUM(D_SAL_V) AS P_SAL_V,
                             SUM(D_GM_V)  AS P_GM_V,
                             AVG(D_STK_Q) AS P_STK_Q,
                             AVG(D_STK_V) AS P_STK_V
                        FROM (${day})
                       GROUP BY STATE, MAJ_CAT, YM`
    : `SELECT STATE, MAJ_CAT,
                             D_SAL_Q AS P_SAL_Q, D_SAL_V AS P_SAL_V, D_GM_V AS P_GM_V,
                             D_STK_Q AS P_STK_Q, D_STK_V AS P_STK_V
                        FROM (${day})`;

  /* ── A WINDOW IS A TOTAL; A MONTH LIST IS A MEAN ──────────────────────────
     BY MONTHS, the outer AVG is the point: two months asked for gives the typical
     month, not the two added together. P_* is already a month by then.

     BY DATES IT IS NOT. P_* is one row per DAY, so averaging answered "a day in
     that window" — a 40-day POOJA PERIOD came back as one day's trade, about a
     fortieth of what the planner asked for. "45 days" means the trade over those
     45 days. So the FLOWS — sale Q, sale V, margin — are SUMMED across the window.

     STOCK STAYS AN AVERAGE in both modes, because stock is a LEVEL and not a
     flow: adding a closing balance over 40 days would report a store steadily
     holding 100 units as 4,000. That asymmetry is the same one the month branch
     applies one stage earlier, and it is why the two cannot share one aggregate. */
  const outer = [['SAL_Q_AVG', 'P_SAL_Q', true], ['SAL_V_AVG', 'P_SAL_V', true],
                 ['GM_V_AVG', 'P_GM_V', true],
                 ['STK_Q_AVG', 'P_STK_Q', false], ['STK_V_AVG', 'P_STK_V', false]]
    .map(([alias, col, isFlow]) =>
      `${(!byMonth && isFlow) ? 'SUM' : 'AVG'}(${col}) AS ${sf.q(alias)}`)
    .join(',\n                    ');

  return `
    LEFT JOIN (SELECT STATE, MAJ_CAT,
                    ${outer}
                 FROM (${period})
                GROUP BY STATE, MAJ_CAT) ${a}
           ON ${a}.STATE = m.STATE AND ${a}.MAJ_CAT = m.MAJ_CAT`;
}

/* ── AN ALGO BLOCK — GOLD.V_GND_PLAN_BASE, at STORE grain ────────────────────
   TWO STAGES, AND THE ORDER IS THE WHOLE POINT. The inner query sums stores
   WITHIN a month; the outer averages those monthly totals ACROSS months. Doing
   it the other way — averaging each store's months and then summing stores —
   would give a different number the moment two stores cover different months,
   and the one a planner means by "JUL and AUG averaged" is a month's total first.

   THE STATE ROLL-UP IS THE PLANE'S OWN. NVL(al.STATE_CANON, UPPER(TRIM(state)))
   against SLV_STATE_ALIAS, the same expression natModelBaseGrain.js and
   db-scripts/348 both use — a raw equality does not match all 29 of the plane's
   states, and a reference that silently dropped a state would read as a data gap
   rather than a join bug. MAJ_CAT is upper-trimmed for the same reason.

   LEFT JOINED TO THE MASTER, not inner: a store with no master row keeps its own
   spelling instead of dropping its numbers out of the block entirely. */
function baseAlgoSubquery(a, src, where) {
  const inner = src.cols
    .map(([alias, expr]) => `SUM(${expr}) AS ${sf.q(`M_${alias}`)}`).join(',\n                              ');
  const outer = src.cols
    .map(([alias]) => `AVG(${sf.q(`M_${alias}`)}) AS ${sf.q(alias)}`).join(',\n                           ');
  return `
    LEFT JOIN (SELECT STATE, MAJ_CAT,
                      ${outer}
                 FROM (SELECT NVL(al.STATE_CANON, UPPER(TRIM(s.STATE))) AS STATE,
                              UPPER(TRIM(b.MAJ_CAT))                    AS MAJ_CAT,
                              b.FY_YEAR, b.FY_MONTH,
                              ${inner}
                         FROM ${T_GND_BASE} b
                         LEFT JOIN ${T_DIM_STORE} s
                                ON s.ST_CD = b.ST_CD
                         LEFT JOIN ${T_STATE_ALIAS} al
                                ON al.IS_ACTIVE
                               AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                        WHERE ${where}
                        GROUP BY 1, 2, 3, 4)
                GROUP BY STATE, MAJ_CAT) ${a}
           ON ${a}.STATE = m.STATE AND ${a}.MAJ_CAT = m.MAJ_CAT`;
}

/* ── THE BUDGET BLOCK — SLV_SALE_BGT + INITIAL DISP-Q, at STORE grain ────────
   THE SAME TWO STAGES baseAlgoSubquery uses and for the same reason: the inner
   query sums stores WITHIN a month, the outer averages those monthly totals
   ACROSS months. A budget for JUL and AUG reads a month, not half of two.

   THE STATE ROLL-UP IS THE PLANE'S OWN, character for character what
   baseAlgoSubquery and natModelBaseGrain.js do — NVL(al.STATE_CANON, ...) against
   SLV_STATE_ALIAS, because a raw equality does not match all 29 of the plane's
   states and a silently dropped state reads as a data gap rather than a join bug.

   THE PRODUCT MASTER IS JOINED FOR ONE COLUMN, ACP, and joined LEFT on MAJ_CAT.
   It is maj-cat grain (474 rows, 474 maj-cats) so it cannot fan the union out.
   LEFT rather than INNER so a maj-cat missing from the master keeps its budget
   and its display quantity and loses only Stock V — dropping the row would lose
   real budget to gain a price.

   GROUPED ON THE MONTH DATE, which the union has already reduced both feeds to,
   so there is no FY_YEAR/FY_MONTH here at all — see bgtUnionSql. */
function saleBgtSubquery(a, src, ref, binds) {
  /* THE ROW-DERIVED PAIR IS EMITTED HERE AND NOT ONLY LISTED ELSEWHERE.
     measureRefCols — which is what modelColumns names the sheet's columns from —
     appends FIX and REV_AREA to any source carrying stock, so a subquery that
     emitted src.cols alone produced a sheet selecting MR0.FIX from a derived
     table that had no such column: 'invalid identifier MR0.FIX', at compile time,
     on every BGT sheet. Measured before this line existed.

     THEIR EXPRESSIONS NEED `p` AND `s`, the product and store masters, which this
     subquery joins anyway — FIX is the display quantity over the maj-cat's
     density, gated on its status, and REV_AREA is that times the store's APF. So
     including them costs nothing here and keeps the emitted set identical to the
     named set, which is the invariant that was broken.

     NOTE FOR baseAlgoSubquery, WHICH HAS THE SAME HOLE: LY_SSN and STW are
     `from: 'base'` and also carry stock, so measureRefCols appends FIX/REV_AREA
     to them too and that subquery does not emit it either. It is NOT fixed here
     because it joins no product master, so the expressions have nothing to
     resolve against — adding one is a separate change with its own grain
     question, not a line in this function. */
  const cols = [...src.cols, ...measureRefRowCols(ref.source)];
  const inner = cols
    .map(([alias, expr]) => `SUM(${expr}) AS ${sf.q(`M_${alias}`)}`).join(',\n                              ');
  const outer = cols
    .map(([alias]) => `AVG(${sf.q(`M_${alias}`)}) AS ${sf.q(alias)}`).join(',\n                           ');
  return `
    LEFT JOIN (SELECT STATE, MAJ_CAT,
                      ${outer}
                 FROM (SELECT NVL(al.STATE_CANON, UPPER(TRIM(s.STATE))) AS STATE,
                              UPPER(TRIM(u.MAJ_CAT))                    AS MAJ_CAT,
                              u.MONTH_DATE,
                              ${inner}
                         FROM ${bgtUnionSql()} u
                         LEFT JOIN ${T_DIM_STORE} s
                                ON s.ST_CD = u.ST_CD
                         LEFT JOIN ${T_STATE_ALIAS} al
                                ON al.IS_ACTIVE
                               AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                         LEFT JOIN ${T_DIM_PRODUCT} p
                                ON UPPER(TRIM(p.MAJ_CAT)) = UPPER(TRIM(u.MAJ_CAT))
                        WHERE ${bgtMonthWhere(a, ref, binds)}
                        GROUP BY 1, 2, 3)
                GROUP BY STATE, MAJ_CAT) ${a}
           ON ${a}.STATE = m.STATE AND ${a}.MAJ_CAT = m.MAJ_CAT`;
}

/* MAJ-CAT ATTRIBUTES. Properties of a maj-cat, so they need MAJ_CAT in the grain. */
const MAJCAT_ATTR_COLS = [
  ['AVG_DNSTY_7FT',  'm.AVG_DNSTY_7FT'],
  ['ASP',            'm.ASP'],
  ['ACP',            'm.ACP'],
  ['MAJ_CAT_STATUS', 'm.MAJ_CAT_STATUS'],
];

/* NULL ON EVERY ROW, BY DESIGN — db-scripts/332 measured each one. Carried at the
   plane's own grain because they are part of the workbook's shape and a planner
   should see the slot exists and is unfilled; dropped elsewhere, because
   MAX(NULL) is a column of nothing dressed as an aggregate. */
const NULL_BY_DESIGN_COLS = [
  ['REV_DIV', 'm.REV_DIV'], ['REV_SUB_DIV', 'm.REV_SUB_DIV'],
  ['W_CONT_PCT', 'm.W_CONT_PCT'], ['STATE_GRP_W_CONT_PCT', 'm.STATE_GRP_W_CONT_PCT'],
  ['APF', 'm.APF'], ['PER_PC_AREA', 'm.PER_PC_AREA'], ['STK_PSF', 'm.STK_PSF'],
  ['MIN_PSF_ACH_PCT', 'm.MIN_PSF_ACH_PCT'], ['DIV_MODEL_FIX', 'm.DIV_MODEL_FIX'],
  ['SUB_DIV_BTM_UP', 'm.SUB_DIV_BTM_UP'], ['SUB_DIV_PCT_IN_DIV', 'm.SUB_DIV_PCT_IN_DIV'],
  ['NEW_MIN', 'm.NEW_MIN'], ['NEW_MAX', 'm.NEW_MAX'],
  ['POOJA_CATEGORY_BM', 'm.POOJA_CATEGORY_BM'], ['BM_VETT', 'm.BM_VETT'],
  ['RMN_FIX', 'm.RMN_FIX'], ['FINAL_VETT', 'm.FINAL_VETT'], ['INT_FIX', 'm.INT_FIX'],
  ['ALGO_1', 'm.ALGO_1'], ['FINAL_MODEL_FIX', 'm.FINAL_MODEL_FIX'],
  ['FINAL_MODEL_FIX_CONT_PCT', 'm.FINAL_MODEL_FIX_CONT_PCT'],
];
const NULL_BY_DESIGN = NULL_BY_DESIGN_COLS.map(([a]) => a);

/* COL_39 and CHECK_SUB_DIV exist on the plane and are never emitted. COL_39 is
   unnamed in the workbook and CHECK_SUB_DIV measured empty on all 20,394 source
   rows. A column nobody can name is worse than an absent one. */

/* THE ADDITIVE MEASURES — the only ones that survive any regrouping. A DIV's fix
   genuinely is the sum of its maj-cats' fixes. */
const ADDITIVE_FIX_COLS = [
  ['BGT_AUTO_INT_FIX',     'm.BGT_AUTO_INT_FIX'],
  ['BGT_AUTO_FINAL_FIX',   'm.BGT_AUTO_FINAL_FIX'],
  ['BGT_AUTO_INT_FIX_2',   'm.BGT_AUTO_INT_FIX_2'],
  ['BGT_AUTO_FINAL_FIX_2', 'm.BGT_AUTO_FINAL_FIX_2'],
];

/* ── The band's projection ───────────────────────────────────────────────────
   LEFT JOINed, always. SLV_NAT_MODEL_DIM is CLI-loaded per period and may not
   cover the period being run: an INNER join would silently empty the sheet, a
   LEFT join leaves NAT_* NULL and the row counts still reconcile. */
function projectionCols(band, agg) {
  const S = (e) => (agg ? `SUM(NVL(${e}, 0))` : e);
  const b = NAT_BANDS[band] || NAT_BANDS.STATE;

  /* DISPATCHED ON THE SOURCE, NOT ON THE BAND'S NAME. There are exactly two
     DIM_TYPEs in SLV_NAT_MODEL_DIM — STATE (19,998 rows, 22 keys) and STATE_PUJA
     (39,996 rows, 44 keys) — so a band's projection is decided by which of those
     two it reads. A user-defined band named anything at all lands on the same two
     branches, which is what makes naming one safe. */
  if (b.dimType === 'STATE_PUJA') {
    return [
      ['NAT_NON_PUJA_FIX', S('np.NAT_MODEL')],
      ['NAT_PUJA_FIX',     S('pj.NAT_MODEL')],
      ['NAT_PUJA_DIFF',    agg
        ? 'SUM(NVL(pj.NAT_MODEL, 0)) - SUM(NVL(np.NAT_MODEL, 0))'
        : 'NVL(pj.NAT_MODEL, 0) - NVL(np.NAT_MODEL, 0)'],
    ];
  }

  /* THE WINTER BAND'S EXTRA COLUMN IS KEPT FOR THE BUILT-IN AND NOT INHERITED.
     `withWinterBand` is set on the shipped WINTER band only. Emitting it for every
     season-restricted band would put a winter grouping beside a summer model, and
     emitting it for every STATE band would silently widen sheets that have been
     running for months. A user-defined band that wants it picks the "Winter group"
     GRAIN column instead, which says the same thing and says it as a key. */
  if (b.withWinterBand) {
    return [
      ['NAT_STATE_FIX', S('n.NAT_MODEL')],
      /* MAX, never SUM: WINTER_BAND is a per-state LABEL and adding 0.2 to 0.2
         would invent a 0.4 band that does not exist. */
      ['WINTER_BAND', agg ? 'MAX(n.WINTER_BAND)' : 'n.WINTER_BAND'],
    ];
  }

  return agg
    ? [['NAT_STATE_FIX', 'SUM(NVL(n.NAT_MODEL, 0))']]
    : [
        ['NAT_STATE_FIX',       'n.NAT_MODEL'],
        ['NAT_MIN_FIX',         'n.MIN_FIX'],
        ['NAT_MAX_FIX',         'n.MAX_FIX'],
        ['NAT_FINAL_MODEL_FIX', 'n.FINAL_MODEL_FIX'],
      ];
}

/* ── The one function every column list comes from ───────────────────────────
   Mirrors articlePlan.js:exportColumns(). The CTAS select list, the grid header,
   the CSV header, the .xlsx header and the reported column count all derive from
   here, so they cannot drift. Returns [alias, sqlExpr, meta?] triples. */
function modelColumns({ band, levelId, grain, refSlots, monthBlocks, measureRefs }) {
  const g = grainOf(levelId, grain);
  const native = isNativeGrain(g);
  const agg = !native;

  /* Exactly what was asked for. Nothing is re-added: see the REF_BLOCKS header
     for why forcing the two consumed blocks was wrong. */
  const wanted = new Set(refSlots || []);
  const refs = REF_BLOCKS.filter(b => wanted.has(b.slot)).map(b => [
    b.slot,
    agg ? `SUM(NVL(m.${b.slot}, 0))` : `m.${b.slot}`,
    { refBlock: b.label, consumed: b.consumed },
  ]);

  const cols = [];

  // ── keys: exactly the chosen grain, in the canonical order ──
  for (const id of g) cols.push([id, GRAIN_BY_ID[id].expr]);
  cols.push(['PERIOD', 'm.PERIOD']);

  /* Counts of what was aggregated away. Without these a coarse row gives no
     sense of how much it covers, and "why is DIV so big" has no answer.

     N_STATES IS NOT EMITTED. It was the state-side twin of N_MAJ_CAT and was
     dropped on request: the sheets that carry it are read per maj-cat, where the
     state count is the same number on every row and reads as noise beside the
     measures. The plane still knows it — it is COUNT(DISTINCT m.STATE) away —
     but nothing asks the sheet for it. N_MAJ_CAT stays, because a DIV row really
     does cover a different number of maj-cats than its neighbour. */
  if (!has(g, 'MAJ_CAT')) cols.push(['N_MAJ_CAT', 'COUNT(DISTINCT m.MAJ_CAT)']);

  if (native) {
    cols.push(['STATE_MAJCAT_KEY', 'm.STATE_MAJCAT_KEY']);
  }

  /* Maj-cat attributes: constant per maj-cat, so MAX is the value. */
  if (keepsMajCatAttrs(g)) {
    cols.push(...MAJCAT_ATTR_COLS.map(([a, e]) => [a, agg ? `MAX(${e})` : e]));
  }

  /* The workbook's empty slots, at the plane's own grain only. */
  if (native) {
    cols.push(...NULL_BY_DESIGN_COLS.map(([a, e]) => [a, e, { nullByDesign: true }]));
  }

  /* THE BUDGET this grain allocates within, keyed (STATE, SSN).

     ABSENT UNLESS BOTH KEY THE ROW, and that is the important rule here. It is
     held on all 927 maj-cat rows of a (STATE, SSN) pair, so SUMming it across
     maj-cats yields ~174,896 for one state instead of 500 — the trap spec 7.5
     and 8.6 both warn about. With STATE and SSN in the grain, MAX is the
     identity and it is correct. Without them there is no simple right answer
     (the honest one sums over DISTINCT pairs, which is not a SUM), and a
     plausible wrong number is worse than an absent column. BGT_AUTO_FINAL_FIX is
     the additive measure and still totals 500 per state at every grain. */
  if (keepsBudget(g)) {
    cols.push(['STATE_SSN_MODEL_FIX', agg ? 'MAX(m.STATE_SSN_MODEL_FIX)' : 'm.STATE_SSN_MODEL_FIX']);
  }

  /* The plane's own DIV share: constant within (STATE, DIV), so MAX is the
     identity once both key the row and it is meaningless otherwise. */
  if (keepsDivCont(g)) {
    cols.push(['DIV_MODEL_CONT_PCT', agg ? 'MAX(m.DIV_MODEL_CONT_PCT)' : 'm.DIV_MODEL_CONT_PCT']);
  }

  cols.push(...ADDITIVE_FIX_COLS.map(([a, e]) => [a, agg ? `SUM(NVL(${e}, 0))` : e]));

  /* THE RATIO, RECOMPUTED AT THIS GRAIN rather than aggregated. Summing
     DIV_MODEL_CONT_PCT over rows multiplies it by the maj-cat count, and MAX is
     right at STATE x DIV but wrong at STATE x SEG. Computed from the output
     instead: the row's allocated fix over its state's total, or over the whole
     period once STATE is aggregated away. Correct at every grain by
     construction, and named LEVEL_CONT_PCT so it is never mistaken for the
     plane's own column. */
  const fixExpr = agg ? 'SUM(NVL(m.BGT_AUTO_FINAL_FIX, 0))' : 'NVL(m.BGT_AUTO_FINAL_FIX, 0)';
  /* The share is taken WITHIN THE FINEST STORE-SIDE KEY the row has: its state, or
     — once states are rolled up — whatever group they were rolled into, so the
     column still answers "how much of this group" rather than silently becoming a
     national share. Written off `side` rather than off a list of column names, so
     a store dimension discovered tomorrow gets the same treatment unasked. */
  const storeKey = has(g, 'STATE')
    ? 'm.STATE'
    : (g.map(id => GRAIN_BY_ID[id]).find(c => c && c.side === 'store') || {}).expr;
  const partition = storeKey ? `PARTITION BY ${storeKey}` : '';
  cols.push(['LEVEL_CONT_PCT', `DIV0(${fixExpr}, SUM(${fixExpr}) OVER (${partition}))`]);

  cols.push(...refs);

  /* Month measures, in registry order. LEFT joined, so a period db-scripts/348
     has not been built for leaves them NULL rather than emptying the sheet.

     THE OLD PATH, kept for definitions saved against it. The studio offers
     measure references instead — see MEASURE_REF_COLS. */
  for (const b of MONTH_BLOCKS) {
    if (!(monthBlocks || []).includes(b.slot)) continue;
    for (const [alias, expr, how] of b.cols) {
      cols.push([alias, agg ? `${how}(${expr})` : expr, { monthBlock: b.label }]);
    }
  }

  /* One four-column block per selected reference, in the order they were picked,
     so the sheet reads in the order the planner built it.

     SUM WHEN THE GRAIN IS COARSER, and the order of operations is the point: the
     subquery averages ACROSS MONTHS first, at (STATE, MAJ_CAT), and only then
     does the outer query add maj-cats together. Sum-of-averages rather than
     average-of-sums — identical whenever the maj-cats share a month coverage,
     and when they do not, each maj-cat is averaged over its own available months
     instead of being penalised for another's gap. That is also what Fixture Core
     does, which is the point of carrying the name over. */
  for (const ref of (measureRefs || [])) {
    /* WHAT THIS SOURCE ACTUALLY CARRIES, not a fixed four. BGT is a budget
       quantity and REFERENCE is a bare fix; padding either out to four columns
       would put three empty ones on every row and send a reader looking for a
       feed that does not exist. */
    for (const suffix of measureRefCols(ref.source)) {
      const alias = `${ref.refPrefix}_${suffix}`;
      const e = `${sf.q(ref.mrAlias)}.${sf.q(suffix)}`;
      cols.push([alias, agg ? `SUM(${e})` : e,
        { measureRef: ref.refName, measureRefId: ref.refId,
          measureRefSource: ref.source, measure: MEASURE_REF_MEASURES[suffix] }]);
    }
  }

  cols.push(...projectionCols(band, agg));
  cols.push(['PLANE_BUILT_AT', agg ? 'MAX(m.BUILT_AT)' : 'm.BUILT_AT']);

  return cols;
}

/* ── The wide SELECT ─────────────────────────────────────────────────────────
   `period` is BOUND, never interpolated. The SSN restriction is built from a
   whitelist against SSN_DOMAIN, so a stored definition cannot carry SQL into
   this query — NAT_MODEL_DEF is writable from the UI. */
function modelSql({ band, levelId, grain, refSlots, monthBlocks, period, filters,
                    measureFyYear, measureFyMonth, measureRefs }) {
  const b = NAT_BANDS[band];
  if (!b) throw new Error(`Unknown band ${band}`);
  const g = grainOf(levelId, grain);
  if (!g.length) throw new Error('A grain is required — pick at least one column.');

  let wantedMonths = (monthBlocks || []).filter(x => MONTH_BY_SLOT[x]);
  /* A month block with no month to read is dropped rather than joined on NULL —
     a NULL never equals anything, so the join would silently emit a column of
     nothing and look like missing data rather than a missing parameter. */
  const mFy = String(measureFyYear || '').trim();
  const mMonth = String(measureFyMonth || '').trim().toUpperCase();
  if (!mFy || !isFyMonth(mMonth)) wantedMonths = [];

  /* Re-normalised HERE rather than trusted from the caller, and then given the
     subquery alias its columns are read through. A reference that no longer
     holds together — a month renamed, a fiscal year malformed, a row written
     before a rule existed — is dropped, so the sheet is short a block rather
     than carrying one built from a half-understood row.

     PREFIXES ARE MADE UNIQUE AGAIN at this last step even though the table holds
     them unique, because two references can reach this function from different
     places: one stored on the definition and one ticked for the run. Two blocks
     under one prefix would emit duplicate column names and Snowflake would take
     whichever it saw last. */
  const seenPrefix = new Set();
  const refsUsed = (measureRefs || [])
    .map(normMeasureRef)
    .filter(Boolean)
    .filter(r => !seenPrefix.has(r.refPrefix) && seenPrefix.add(r.refPrefix))
    /* IN THE ORDER THEY ARE NUMBERED — see refSeqNo. Sorted HERE, before the mr
       aliases are handed out, so the alias, the SQL join order, the column order
       and the export all come off one list and cannot disagree about which block
       is REF_1. Sorting later, at the column stage, would have left mr0 pointing
       at whichever reference happened to be ticked first. */
    .sort((a, b) => refSeqNo(a) - refSeqNo(b))
    .map((r, i) => ({ ...r, mrAlias: `mr${i}` }));

  const cols = modelColumns({
    band, levelId, grain: g, refSlots, monthBlocks: wantedMonths, measureRefs: refsUsed });
  const select = cols.map(([alias, expr]) => `${expr} AS ${sf.q(alias)}`).join(',\n         ');

  const natJoin = `
    LEFT JOIN ${T_NAT_DIM} n
           ON n.PERIOD = m.PERIOD AND n.DIM_TYPE = 'STATE'
          AND n.STATE = m.STATE AND n.MAJ_CAT = m.MAJ_CAT AND n.SSN = m.SSN`;

  /* STATE_PUJA keys its bands by DIM_KEY, not by STATE — '<STATE>-PUJA' and
     '<STATE>-NON PUJA'. That convention is SLV_SP_NAT_MODEL's; 333 kept it. */
  const pujaJoin = `
    LEFT JOIN ${T_NAT_DIM} np
           ON np.PERIOD = m.PERIOD AND np.DIM_TYPE = 'STATE_PUJA'
          AND np.DIM_KEY = m.STATE || '-NON PUJA'
          AND np.MAJ_CAT = m.MAJ_CAT AND np.SSN = m.SSN
    LEFT JOIN ${T_NAT_DIM} pj
           ON pj.PERIOD = m.PERIOD AND pj.DIM_TYPE = 'STATE_PUJA'
          AND pj.DIM_KEY = m.STATE || '-PUJA'
          AND pj.MAJ_CAT = m.MAJ_CAT AND pj.SSN = m.SSN`;

  let joins = band === 'STATE_PUJA' ? pujaJoin : natJoin;

  /* THE WINTER GROUP, ONE ROW PER (PERIOD, STATE). Grouped in the subquery rather
     than read off `n` directly: the dimension carries WINTER_BAND per ROW — 0.0 on
     the rows that do not participate plus the state's own band on the ones that do
     — so `n.WINTER_BAND` as a key would cut every state in two, a 0.0 bucket and a
     real one. MAX over the state is the state's band, so this groups whole states.

     ADDED FOR ANY BAND, including STATE_PUJA, which joins `np`/`pj` and has no `n`.
     The winter group is a property of the state, not of the band being read. */
  if (has(g, 'WINTER_GRP')) {
    joins += `
    LEFT JOIN (SELECT PERIOD, STATE, MAX(WINTER_BAND) AS WINTER_GRP
                 FROM ${T_NAT_DIM}
                WHERE DIM_TYPE = 'STATE'
                GROUP BY PERIOD, STATE) wg
           ON wg.PERIOD = m.PERIOD AND wg.STATE = m.STATE`;
  }

  /* ── A DISCOVERED DIMENSION: one row per key, joined on that key ───────────
     MAX() IS THE VALUE, NOT A CHOICE BETWEEN VALUES. A column only reaches the
     registry after natModelMasterDims.js has proved it holds a single value per
     STATE (store master) or per MAJ_CAT (product master), so the aggregate
     collapses duplicate master rows and nothing else. If that test ever passed
     wrongly, MAX would silently pick a winner — which is why the test is a hard
     gate there rather than a warning here.

     JOINED ON UPPER(TRIM(key)): the plane's states come from V_GND_PLAN_BASE with
     spellings resolved through SLV_STATE_ALIAS while the master's are raw, and
     the same caution costs nothing on maj-cat. All 29 of the plane's states match
     the store master this way; a raw equality does not.

     ONE ROW PER KEY IS WHAT KEEPS THIS SAFE. The subquery groups by the key, so
     the join cannot multiply the plane — the property that makes it safe to add a
     dimension to an aggregate at all. */
  for (const id of g) {
    const c = GRAIN_BY_ID[id];
    if (!c || !c.dynamic) continue;
    const a = sdAlias(id);
    joins += `
    LEFT JOIN (SELECT UPPER(TRIM(${sf.q(c.keyColumn)})) AS K, MAX(${sf.q(c.column)}) AS V
                 FROM ${c.table}
                WHERE ${sf.q(c.keyColumn)} IS NOT NULL AND TRIM(${sf.q(c.keyColumn)}) <> ''
                GROUP BY UPPER(TRIM(${sf.q(c.keyColumn)}))) ${a}
           ON ${a}.K = UPPER(TRIM(m.${sf.q(c.keyColumn)}))`;
  }

  /* One join per ticked month block, on (PERIOD, STATE, MAJ_CAT). Both views hold
     exactly one row per that key and the plane holds one SSN per maj-cat, so the
     join is 1:1 and cannot multiply the plane — which is the property that makes
     it safe to add measures to an aggregate. */
  /* THE MEASURE MONTH IS BOUND, NOT THE PERIOD. That is what lets a planner run
     the SEP model and look at AUG sale beside it — see db-scripts/348's header.
     Both views are keyed (FY_YEAR, FY_MONTH, STATE, MAJ_CAT), one row per that
     key, and the plane holds one SSN per maj-cat, so each join is 1:1 and cannot
     multiply the plane. That is the property which makes it safe to add measures
     to an aggregate. */
  for (const b of MONTH_BLOCKS) {
    if (!wantedMonths.includes(b.slot)) continue;
    joins += `
    LEFT JOIN ${b.table} ${b.alias}
           ON ${b.alias}.FY_YEAR = @m_fy
          AND ${b.alias}.FY_MONTH = @m_month
          AND ${b.alias}.STATE = m.STATE
          AND ${b.alias}.MAJ_CAT = m.MAJ_CAT`;
  }

  /* One PRE-AGGREGATED subquery per measure reference. Unlike the month blocks
     above, a reference reads several months, so it cannot be joined directly —
     it would multiply the plane by its month count. measureRefSubquery groups to
     one row per (STATE, MAJ_CAT) first, which restores the 1:1 join. */
  const refBinds = {};
  for (let i = 0; i < refsUsed.length; i++) {
    const q = measureRefSubquery(refsUsed[i], i);
    joins += q.sql;
    Object.assign(refBinds, q.binds);
  }

  const where = ['m.PERIOD = @period'];
  // The band's own restriction, then the definition's, ANDed. Both whitelisted.
  for (const set of [b.ssnIn, filters && filters.ssn].filter(Boolean)) {
    const safe = set.map(String).map(x => x.trim().toUpperCase()).filter(x => SSN_DOMAIN.includes(x));
    if (safe.length) where.push(`m.SSN IN (${safe.map(x => `'${x}'`).join(', ')})`);
  }

  const keyExprs = g.map(id => GRAIN_BY_ID[id].expr);
  const native = isNativeGrain(g);
  const groupBy = native ? '' : `\n     GROUP BY ${keyExprs.concat('m.PERIOD').join(', ')}`;
  const orderBy = `\n     ORDER BY ${keyExprs.join(', ')}`;

  const sql = `SELECT ${select}
      FROM ${T_PLANE} m${joins}
     WHERE ${where.join('\n       AND ')}${groupBy}${orderBy}`;

  const binds = { period, ...refBinds };
  if (wantedMonths.length) { binds.m_fy = mFy; binds.m_month = mMonth; }

  return {
    sql, cols, binds, grain: g, monthBlocks: wantedMonths,
    measureFyYear: wantedMonths.length ? mFy : null,
    measureFyMonth: wantedMonths.length ? mMonth : null,
    /* What was actually carried, not what was asked for — the caller labels the
       run card from this, and a reference dropped for failing normalisation must
       not still be named on the sheet's header. `mrAlias` is an implementation
       detail of the SQL and is not part of the answer. */
    measureRefs: refsUsed.map(({ mrAlias, ...r }) => r),
  };
}

/* Normalise whatever a caller sent into a band + grain + filters, from either a
   built-in id, a stored definition, or an explicit combination. One place, so the
   run endpoint and the count endpoint cannot disagree about what a request meant. */
function resolveDef(input, storedDefs = []) {
  const all = [...BUILTIN_DEFS, ...storedDefs];
  if (input && input.defId) {
    const d = all.find(x => String(x.defId) === String(input.defId));
    if (d) return {
      ...d,
      /* A BASE-SOURCE GRAIN IS NOT NORMALISED HERE. grainOf validates against this
         file's registry, which knows the PLANE's columns; a base grain names
         master columns (ST_*, PR_*) and base keys (B_*) that live in
         natModelBaseGrain.js. Running it through grainOf would silently drop every
         one of them and run the definition at a grain it does not claim. */
      grain: d.source === 'base' ? (d.grain || []).slice() : grainOf(d.levelId, d.grain),
      monthBlocks: (d.monthBlocks || []).filter(x => MONTH_BY_SLOT[x]),
    };
  }
  // An explicit band plus either a preset or a column set — used by API callers
  // and by the create form's live preview before anything is saved.
  if (input && input.band && NAT_BANDS[input.band]) {
    const g = grainOf(input.levelId, input.grain);
    if (!g.length) return null;
    return {
      defId: null, defName: null, builtin: false,
      band: input.band,
      levelId: input.levelId && NAT_LEVELS[input.levelId] ? input.levelId : null,
      grain: g,
      monthBlocks: (input.monthBlocks || []).filter(x => MONTH_BY_SLOT[x]),
      filters: input.filters || null,
      note: NAT_BANDS[input.band].note,
    };
  }
  return null;
}

module.exports = {
  T_PLANE, T_NAT_DIM,
  /* Shared with natModelBaseGrain so the two builders cannot disagree about what
     the budget IS — only about what they group it by. */
  T_SALE_BGT, T_SP_DISP_Q, BGT_COLS, BGT_GM_PCT, BGT_Q_SCALE, BGT_V_SCALE,
  bgtUnionSql, bgtMonthWhere, bgtMonthDates,
  NAT_BANDS, NAT_LEVELS, GRAIN_COLS, GRAIN_BY_ID, GRAIN_ORDER, SSN_DOMAIN,
  setDiscoveredDims, discoveredDimIds,
  setUserBands, userBandIds,
  FY_MONTH_ORDER, isFyMonth,
  BUILTIN_DEFS, REF_BLOCKS, REF_BY_SLOT, CONSUMED_SLOTS, ALL_SLOTS,
  MONTH_BLOCKS, MONTH_BY_SLOT, MONTH_SLOTS, T_SALE_GM, T_STK_LGORT, T_DAY_18M,
  MEASURE_REF_SOURCES, MEASURE_REF_SOURCE_IDS, MEASURE_REF_COLS,
  MEASURE_REF_MEASURES, MEASURE_REF_BY_ID, measureRefCols,
  MEASURE_REF_DERIVED, measureRefDerived, measureRefAllCols, measureRefRowCols, MEASURE_REF_SHEET, measureRefSheet,
  MEASURE_REF_ALGO, measureRefAlgo, measureRefAlgoCols, ALGO_DAYS, measureRefHasStoreCount,
  REPORT_SPEC, REPORT_MODEL, REPORT_GROUPS, reportColumn,
  REPORT_DEFAULT_MODEL, REPORT_DEFAULT_SUFFIXES, reportDefaultOn,
  REF_PREFIX_RE, FY_YEAR_RE, refPrefixFrom,
  normMeasureRef, normMeasureRefEntries, measureRefMonths, measureRefLabel,
  orderRefBlocks,
  // exported so a reference's own subquery can be exercised without a whole sheet
  measureRefSubquery,
  normEndDate, isWeekSource, isDaySource, dayWindowLen,
  fyMonthSpan,
  MEASURE_REF_SOURCE_ALIAS, resolveRefSource,
  shortFy,
  NULL_BY_DESIGN,
  normaliseGrain, grainOf, grainLabel,
  isNativeGrain, isDerivedGrain, isNative, isDerived,
  keepsMajCatAttrs, keepsBudget, keepsDivCont,
  modelColumns, modelSql, resolveDef,
};
