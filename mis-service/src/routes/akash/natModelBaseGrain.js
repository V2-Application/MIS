'use strict';
/* ============================================================================
   akash/natModelBaseGrain.js — THE MODEL AT ANY GRAIN, OFF THE STORE-GRAIN BASE
   ----------------------------------------------------------------------------
   WHY THIS EXISTS. natModelDefs.js reads SLV_SP_STATE_MAJCAT_MODEL, which is one
   row per (PERIOD, STATE, MAJ_CAT, SSN). That plane is an AGGREGATE, and reading
   it is what forced every refusal in natModelMasterDims.js: a store attribute
   like PUJA_STAT varies inside a state, so keying a row on it would have to split
   a state's 500 in a proportion nothing states.

   GOLD.V_GND_PLAN_BASE is the thing the plane was aggregated FROM:

       7,080,912 rows   ST_CD x FLR x MAJ_CAT x FY_YEAR x FY_MONTH  (measured:
                        distinct key combinations = row count, exactly)
       671 stores · 8 floors · 443 maj-cats · 24 months

   and it carries all seven reference blocks as *_AUTO_CONTRIBUTION_FIX columns AT
   STORE GRAIN. So on this source a store attribute is just a column on the row,
   and NOTHING has to be split. Measured on SEP 2026-2027: PUJA 376 stores REF
   2,752 / NON-PUJA 268 stores REF 2,497 — no rule invented.

   IT IS THE SAME MODEL, NOT A NEW ONE. Summed at STATE x MAJ_CAT over the months
   the period covers, this source reproduces the plane's own reference columns
   exactly: REFERENCE 14,542.95 against 14,542.95, LYSP_MONTH 6,280.02 against
   6,280.02.

   ══ THE ALGO AT A FREE GRAIN: THE STATE ALWAYS HOLDS THE BUDGET ══
   NAT_DIV_MODEL is defined PER STATE — 500 for this period, and a column on the
   period definition rather than a constant — so the state is the only level with
   a budget to divide. The allocation therefore happens at STATE x GRAIN and is
   then summed to GRAIN: the grain decides how state allocations are REPORTED, not
   what they are divided by. Every grain still totals 29 x 500.

   THE ALTERNATIVE WAS TRIED AND IT COLLAPSES. Making the grain's own store column
   the budget holder works while something finer sits inside it, and falls apart
   the moment that column IS the grain: PUJA STAT alone returned PUJA 500 and
   NON-PUJA 500, each "100% of itself" — correct arithmetic carrying no
   information. Allocating down from the state instead gives PUJA 8,906.91 and
   NON-PUJA 5,593.09, because Bihar's 500 is split by Bihar's own 89 puja and 4
   non-puja stores.

   ══ STATE SPELLING IS RESOLVED, NOT ASSUMED ══
   The plane resolves the store master's spellings through SLV_STATE_ALIAS (18
   rows: MAHARASHTRA -> MAHARASTRA, WEST BENGAL / WB / W B / W.B. -> W.B, ...).
   Joining raw matched the totals but put 348 of 13,733 keys on the wrong row, the
   differences cancelling out in the total — the worst kind of wrong. Every state
   expression here goes through the alias.
   ========================================================================== */

const sf = require('../../db/snowflake');
/* One-directional: natModelDefs owns the measure-reference registry and requires
   nothing from here, so reading it costs no cycle. Only the registry is used —
   the plane's SQL builders are not called from this file. */
const D = require('./natModelDefs');

/* T_BASE — the sheet's row source — is defined below T_PRODUCT, because without
   the Gandola plan it is built from the masters. */
const T_STORE   = `${sf.SCHEMA.SILVER}.SLV_DIM_STORE`;
/* ── THE PRODUCT MASTER THE NAT MODEL READS ──────────────────────────────────
   SLV_DIM_PRODUCT — the uploaded Product Master (AKASH SIR MODULE > Master Data >
   Product Master), and nothing else. On request 2026-09-24 the SAP MIS master is
   NOT used: the NAT Model read VW_DIM_PRODUCT_NAT (db-script 383), which added the
   ~29 maj-cats only VW_PRODUCT_MASTER has, with no density. The view still exists
   but nothing here reads it. A maj-cat missing from the Product Master now has no
   SEG / DIV / SUB_DIV / SSN / density on this sheet — add it to the Product Master
   upload to plan it. */
const T_PRODUCT = `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`;
/* PRODUCT MASTER ONLY (2026-09-24, on request): every read joins the Product Master
   with an INNER join, so a maj-cat that is not in the Product Master upload has no
   row on the sheet and no value in any reference block -- it used to stay as a row
   with a blank SEG / DIV / SSN. Add the maj-cat to the Product Master to bring it
   back. false restores the LEFT JOIN (keep every maj-cat the data has). */
const PRODUCT_MASTER_ONLY = true;
const PRODUCT_JOIN = PRODUCT_MASTER_ONLY ? 'JOIN' : 'LEFT JOIN';

/* FOUR PLANNER COLUMNS, EMPTY BY DESIGN (2026-09-24, on request). Placed right after
   ST_WINTER_GROUP (after the grain columns when the grain has no winter group). They
   are placeholders the planner fills in — nothing computes them yet — so every cell
   is NULL. */
const BLANK_COLS = ['DIV_FIX', 'SUBDIV_FIX', 'MIN', 'MAX'];
const BLANK_AFTER = 'ST_WINTER_GROUP';

/* ── MIN / MAX FROM THE SPACE PLAN'S NAT MODEL (2026-09-25, on request) ────────
   MIN and MAX are no longer blank: they are MIN_FIX / MAX_FIX off SLV_SP_NAT_MODEL,
   matched on MONTH x MAJ_CAT x GROUP. That table keys each PERIOD on ONE kind of
   group (measured 2026-09-25, unique on PERIOD x DIM_KEY x MAJ_CAT):
     WINTER       NOV, DEC, JAN      DIM_KEY = winter group        'W>20%'
     WINTER_PUJA  OCT                DIM_KEY = group-puja          'W>20%-NON PUJA'
     STATE        FEB..JUN, JUL-SEP  DIM_KEY = state               'GUJRAT'
     FLAT         JUL, AUG, SEP      DIM_KEY = 'ALL'
   So the row's key is picked by the period's own DIM_TYPE, and a row matches at most
   one MIN/MAX — the join cannot fan a row out. A grain without MAJ_CAT, or without
   the group column its period is keyed on, gets a blank rather than a guess.

   THE MONTH is the row's MONTH when the grain has it; otherwise the run's month, or
   FIRST-LAST for a multi-month run (the table's own 'DEC-JAN' spelling). */
const T_SP_NAT = `${sf.SCHEMA.SILVER}.SLV_SP_NAT_MODEL`;
const MINMAX_COLS = { MIN: 'MIN_FIX', MAX: 'MAX_FIX' };

function minMaxJoin(keys, months) {
  const has = (id) => keys.some(k => k.id === id);
  if (!has('B_MAJ_CAT')) return null;
  const col = (id) => `amf.${sf.q(id)}`;
  const ms = months.map(m => String(m).toUpperCase().replace(/[^A-Z]/g, ''));
  const period = has('B_FY_MONTH') ? `UPPER(${col('B_FY_MONTH')})`
    : `'${ms.length === 1 ? ms[0] : `${ms[0]}-${ms[ms.length - 1]}`}'`;
  const winter = has('ST_WINTER_GROUP') ? `UPPER(TRIM(${col('ST_WINTER_GROUP')}))` : 'NULL';
  /* The store master says NON-PUJA; the space plan says NON PUJA. */
  const puja = has('ST_PUJA_STAT') ? `REPLACE(UPPER(TRIM(${col('ST_PUJA_STAT')})), '-', ' ')` : 'NULL';
  const state = has('ST_STATE') ? `UPPER(TRIM(${col('ST_STATE')}))` : 'NULL';
  return `
      LEFT JOIN ${T_SP_NAT} mm
        ON UPPER(mm.PERIOD) = ${period}
       AND mm.MAJ_CAT = ${col('B_MAJ_CAT')}
       AND UPPER(TRIM(mm.DIM_KEY)) = CASE UPPER(mm.DIM_TYPE)
             WHEN 'WINTER'      THEN ${winter}
             WHEN 'WINTER_PUJA' THEN ${winter} || '-' || ${puja}
             WHEN 'STATE'       THEN ${state}
             WHEN 'FLAT'        THEN 'ALL' END`;
}
const T_ALIAS   = `${sf.SCHEMA.SILVER}.SLV_STATE_ALIAS`;
const T_PERIODS = `${sf.SCHEMA.SILVER}.SLV_STATE_SSN_PERIOD_DEF`;

/* ── THE ROW SOURCE: BUDGET x STORE MASTER x PRODUCT MASTER, NOT THE GANDOLA PLAN ─
   The sheet used to start from GOLD.V_GND_PLAN_BASE, the Auto Gandola upload, so a
   maj-cat nobody had uploaded a fixture plan for had no row at all — IBW_B_SUIT,
   with budget from Oct and ₹47.8 lakh of Sep-2026 sales, and 63 more.

   IT NOW STARTS FROM THE BUDGET. SLV_SALE_BGT is ST_CD x MAJ_CAT x month for every
   store and maj-cat (measured 2026-09-24: 3,788,208 rows, unique on those three,
   1,664,584 of them non-zero), so:
     rows     every store x maj-cat x month the budget has a sale Q or V for
     store    ST_NM and the state from SLV_DIM_STORE (the state through the alias,
              exactly as before)
     product  SEG / DIV / SUB_DIV / SSN from SLV_DIM_PRODUCT, one row per maj-cat
     month    FY_YEAR '2026-2027' and FY_MONTH 'OCT', off MONTH_DATE, the plan base's
              own spelling — so the period's month list binds unchanged

   SAME COLUMN NAMES AS THE PLAN BASE, so NOTHING DOWNSTREAM CHANGES: the
   allocation, the references, the algo and AUTO_MODEL_FIX run exactly as they did.
   What each plan-base column now holds:
     REFERENCE_AUTO_CONTRIBUTION_FIX  the budget's SALE V in ₹ — the DEFAULT DRIVER,
                                      so each state's NAT_DIV_MODEL is split by its
                                      budget share
     the six algo prefixes (LYSP_MONTH, LYSP_WK, LY_SSN, STW, LW, LW4)
                                      0 — they were pre-computed INTO the Gandola
                                      upload and exist nowhere else. Use the ACT /
                                      LYSP / LYSM / DATE / LW / LW4 / BGT references,
                                      which read their own tables.
     FLR                              NULL — the budget has no floor.

   USE_GANDOLA_BASE = true puts the old source back, untouched. */
const USE_GANDOLA_BASE = false;
const T_GANDOLA_BASE = 'GOLD.V_GND_PLAN_BASE';
const BASE_ALGO_PREFIXES = ['LYSP_MONTH', 'LYSP_WK', 'LY_SSN', 'STW', 'LW', 'LW4'];
const BASE_ALGO_SUFFIXES = ['AUTO_CONTRIBUTION_FIX', 'AVG_SALE_Q', 'AVG_SALE_V', 'AVG_GM_V',
                            'AVG_STK_Q', 'AVG_STK_V'];
const bgtBaseSql = () => `(
      SELECT u.ST_CD, s.ST_NM, CAST(NULL AS VARCHAR) AS FLR,
             p.SEG, p.DIV, p.SUB_DIV, UPPER(TRIM(u.MAJ_CAT)) AS MAJ_CAT, p.SSN,
             IFF(MONTH(u.MONTH_DATE) >= 4,
                 YEAR(u.MONTH_DATE) || '-' || (YEAR(u.MONTH_DATE) + 1),
                 (YEAR(u.MONTH_DATE) - 1) || '-' || YEAR(u.MONTH_DATE)) AS FY_YEAR,
             UPPER(TO_CHAR(u.MONTH_DATE, 'MON')) AS FY_MONTH,
             NVL(u.SALE_V, 0) * ${D.BGT_V_SCALE} AS REFERENCE_AUTO_CONTRIBUTION_FIX,
             ${BASE_ALGO_PREFIXES.flatMap(pf => BASE_ALGO_SUFFIXES.map(sx => `0 AS ${pf}_${sx}`))
               .join(', ')}
        FROM ${D.T_SALE_BGT} u
        LEFT JOIN ${T_STORE} s ON s.ST_CD = u.ST_CD
        ${PRODUCT_JOIN} ${T_PRODUCT} p ON UPPER(TRIM(p.MAJ_CAT)) = UPPER(TRIM(u.MAJ_CAT))
       WHERE NVL(u.SALE_Q, 0) <> 0 OR NVL(u.SALE_V, 0) <> 0)`;
const T_BASE = USE_GANDOLA_BASE ? T_GANDOLA_BASE : bgtBaseSql();
/* What Column Info and log lines print — the subquery itself is unreadable there. */
const T_BASE_NAME = USE_GANDOLA_BASE ? T_GANDOLA_BASE
  : `${D.T_SALE_BGT} + SLV_DIM_STORE + SLV_DIM_PRODUCT`;

/* The canonical state of a store, spelled the way the model spells it. NVL, not
   an inner join: a store whose spelling has no alias row keeps its own spelling
   rather than dropping out of the sheet. */
const STATE_EXPR = 'NVL(al.STATE_CANON, UPPER(TRIM(s.STATE)))';

/* ── REV_DIV: THE REVISED DIVISION, DERIVED AND NOT READ ─────────────────────
   SLV_DIM_PRODUCT HAS NO SUCH COLUMN. natModelColumnDocs.js records the plane's
   REV_DIV as null by design — db-scripts/332 measured two candidate sources at
   28.7% and 38.6% coverage and rejected both — so on the plane it is an empty
   slot. That is still the right call for a column read from a master.

   It is NOT the right call here, because this one is DERIVED rather than read,
   and the derivation is total: APP keeps its own division (KIDS / LADIES / MENS
   are already divisions), and GM's ten divisions collapse to the segment. Every
   row gets a value, none of them guessed. Verified against the planner's sheet:
   4,430 rows, 13 (SEG, DIV) pairs, every one agreeing.

   ══ ONE DIFFERENCE FROM spacePlan.js, AND IT IS DELIBERATE ══
   spacePlan.js:2256 and ml-engine's attach_derived_columns keep DIV='LS' as its
   own revised division; this folds it into GM with the rest. That is what the
   NAT workbook does — all 510 LS rows carry REV_DIV='GM' — and this column
   exists to serve the NAT algo's contribution groups, which are the workbook's.
   The two rules are not interchangeable: with the LS exception those 510 rows
   form their own AUTO_FIX_CONT_PCT denominator instead of joining GM's.
   Flip LS_IS_ITS_OWN_DIV to align with Space Plan and Fixture Core. */
const LS_IS_ITS_OWN_DIV = false;
/* ONE SHAPE, TWO COLUMNS. The canonical pair differ only in what they fall
   through to — the division or the sub-division — and are otherwise the same
   CASE. Written once so the two cannot drift, and so flipping the LS rule moves
   both, which it must: a REV_SUB_DIV that kept LS while REV_DIV folded it would
   put a row under two different revised divisions at two levels. */
const revExpr = (seg, div, leaf) =>
  `CASE WHEN UPPER(TRIM(NVL(${seg}, ''))) <> 'GM' THEN ${leaf}`
  + (LS_IS_ITS_OWN_DIV ? `\n            WHEN UPPER(TRIM(NVL(${div}, ''))) = 'LS' THEN ${div}` : '')
  + `\n            ELSE 'GM' END`;
const revDivExpr    = (seg, div)      => revExpr(seg, div, div);
const revSubDivExpr = (seg, div, sub) => revExpr(seg, div, sub);

/* ── THE REFERENCE BLOCKS, at store grain ────────────────────────────────────
   The same seven natModelDefs.js serves off the plane, under the same slot names,
   so a sheet built here and a sheet built there label the same number the same
   way. Additive, which is the property that makes any grain legal. */
const REF_COLS = [
  ['REF_REFERENCE_FIX',  'REFERENCE_AUTO_CONTRIBUTION_FIX',   'REFERENCE_FIX'],
  ['REF_LYSP_MONTH_FIX', 'LYSP_MONTH_AUTO_CONTRIBUTION_FIX',  'LYSP_MONTH_FIX'],
  ['REF_LYSP_WK_FIX',    'LYSP_WK_AUTO_CONTRIBUTION_FIX',     'LYSP_WK'],
  ['REF_LY_SSN_FIX',     'LY_SSN_AUTO_CONTRIBUTION_FIX',      'LY_SSN'],
  ['REF_STW_FIX',        'STW_AUTO_CONTRIBUTION_FIX',         'STW'],
  ['REF_LW_FIX',         'LW_AUTO_CONTRIBUTION_FIX',          'LW'],
  ['REF_LW4_FIX',        'LW4_AUTO_CONTRIBUTION_FIX',         'LW4'],
];
const REF_BY_SLOT = Object.fromEntries(REF_COLS.map(r => [r[0], r]));

/* ── WHAT EACH BLOCK WAS COMPUTED FROM ───────────────────────────────────────
   A contribution fix on its own is a number to be argued with; the sale and stock
   it came out of are what make it checkable. The base carries them per block:
   SALE Q, SALE V, GM V and STOCK Q, at the same store x maj-cat x month grain, so
   they aggregate exactly as the fix does.

   REFERENCE HAS NO MEASURES, and that is a property of the data, not an omission
   here. The six period blocks each carry a full <PREFIX>_AVG_* set;
   REFERENCE_AUTO_CONTRIBUTION_FIX is a derived column with no measures behind it
   in this view. So its block emits the fix alone rather than four empty columns.

   SUMMED, INCLUDING ACROSS MONTHS. Across stores that is plainly right — a group's
   sale is its stores' sale. Across the months a period covers it is a period
   total of values the source names AVG_*, so read SALE Q for JUL-SEP as the sum of
   three monthly averages, not as one. The fix columns are summed the same way and
   always have been. */
const BLOCK_MEASURES = [
  ['SALE_Q', 'AVG_SALE_Q'],
  ['SALE_V', 'AVG_SALE_V'],
  ['GM_V',   'AVG_GM_V'],
  ['STK_Q',  'AVG_STK_Q'],
];
const BLOCK_PREFIX = {
  REF_LYSP_MONTH_FIX: 'LYSP_MONTH',
  REF_LYSP_WK_FIX:    'LYSP_WK',
  REF_LY_SSN_FIX:     'LY_SSN',
  REF_STW_FIX:        'STW',
  REF_LW_FIX:         'LW',
  REF_LW4_FIX:        'LW4',
};
/** [alias, baseColumn] for every measure a block carries. Empty for REFERENCE. */
function measuresOf(slot) {
  const p = BLOCK_PREFIX[slot];
  if (!p) return [];
  const label = REF_BY_SLOT[slot][2];
  return BLOCK_MEASURES.map(([suffix, col]) => [`${label}_${suffix}`, `${p}_${col}`]);
}

/* The driver: which reference the allocation is computed FROM. REFERENCE_FIX is
   what the plane's own BGT_AUTO_FINAL_FIX consumes, so it is the default; the
   others are offered because "what would this look like on last year's season
   instead" is the question the blocks exist to answer. */
const DEFAULT_DRIVER = 'REF_REFERENCE_FIX';

/* ── GRAIN COLUMNS ───────────────────────────────────────────────────────────
   Three origins, and the id prefix says which: the base's own key columns, the
   store master (joined on ST_CD), the product master (joined on MAJ_CAT). `side`
   is kept for labelling and for the picker's Store / Product rows — it no longer
   decides a budget, because the state always holds that. */
const BASE_COLS = [
  { id: 'B_STATE',    side: 'store',   label: 'STATE',        expr: STATE_EXPR },
  { id: 'B_ST_CD',    side: 'store',   label: 'STORE',        expr: 'b.ST_CD' },
  { id: 'B_ST_NM',    side: 'store',   label: 'STORE NAME',   expr: 'b.ST_NM' },
  { id: 'B_FLR',      side: 'store',   label: 'FLOOR',        expr: 'b.FLR' },
  { id: 'B_SEG',      side: 'product', label: 'SEG',          expr: 'b.SEG' },
  { id: 'B_DIV',      side: 'product', label: 'DIV',          expr: 'b.DIV' },
  /* Derived, not read — see revDivExpr. Sits between DIV and SUB-DIV because
     that is where it belongs in the hierarchy and where the workbook puts it. */
  { id: 'REV_DIV',    side: 'product', label: 'REV DIV',      expr: revDivExpr('b.SEG', 'b.DIV'),
    note: 'The revised division: APP keeps its own (KIDS / LADIES / MENS), GM collapses to '
        + 'one GM bucket. Derived here rather than read — the product master has no such '
        + 'column. AUTO_FIX_CONT_PCT reads a share within this.' },
  /* ── REV_SUB_DIV: THE SAME RULE, ONE LEVEL DOWN ───────────────────────────
     APP falls through to SUB_DIV instead of DIV; the GM side is identical, which
     is why GM's revised sub-division and revised division read the same. NOT a
     synonym for SUB_DIV, and not a synonym for REV_DIV.

     MEASURED, AND WORTH KNOWING: in BRONZE.BUDGET_ST_FLR_DIV_FIX_VETTING_FIX_VETTING
     — the only table in the warehouse holding a REV_SUB_DIV anyone maintains —
     REV_SUB_DIV and NEW_SUB_DIV are identical on 8,692 of 8,692 rows. So at this
     grain the workbook's two sub-division columns carry one value, and this is
     that value derived rather than joined from a source covering 38.6% of it. */
  { id: 'REV_SUB_DIV', side: 'product', label: 'REV SUB-DIV',
    expr: revSubDivExpr('b.SEG', 'b.DIV', 'b.SUB_DIV'),
    note: 'The revised sub-division: APP keeps its own SUB_DIV, GM collapses to one GM '
        + 'bucket — the same rule as REV_DIV one level down. Derived, not read.' },
  { id: 'B_SUB_DIV',  side: 'product', label: 'SUB-DIV',      expr: 'b.SUB_DIV' },
  { id: 'B_MAJ_CAT',  side: 'product', label: 'MAJ_CAT',      expr: 'b.MAJ_CAT' },
  { id: 'B_SSN',      side: 'product', label: 'Season (SSN)', expr: 'b.SSN' },
  { id: 'B_FY_MONTH', side: 'time',    label: 'MONTH',        expr: 'b.FY_MONTH' },
];
const BASE_BY_ID = Object.fromEntries(BASE_COLS.map(c => [c.id, c]));

const isIdent = (s) => /^[A-Z0-9_]+$/.test(String(s || ''));

/** Resolve one grain id to { id, side, label, expr }, or null. */
function resolveCol(id) {
  const key = String(id || '').toUpperCase();
  if (BASE_BY_ID[key]) return BASE_BY_ID[key];
  /* ST_ / PR_ ids are master columns. They are validated as IDENTIFIERS and
     interpolated as quoted names — never as free text, which is the same contract
     natModelDefs.js holds for the discovered dimensions it registers. */
  /* ── A MISSING MASTER ROW IS LABELLED, NOT LEFT BLANK ─────────────────────
     22 store codes in the base have NO row in SLV_DIM_STORE, so every store-master
     column comes back NULL for them and they formed a third, unexplained group on
     every sheet — a blank beside PUJA and NON-PUJA that read as a bug. They carry
     zero reference, so they change no number; they just have to say what they are.

     THE TWO KINDS OF NULL ARE KEPT APART, because they need different things done
     to them: '(no store-master row)' is a store the master has never heard of, and
     '(blank)' is a store it knows with nothing in that column. TO_VARCHAR because
     a grain key may be numeric — APF, ASP — and NVL would not mix the types. */
  if (key.startsWith('ST_') && isIdent(key.slice(3))) {
    const col = key.slice(3);
    return { id: key, side: 'store', label: col.replace(/_/g, ' '),
      expr: `IFF(s.ST_CD IS NULL, '(no store-master row)', `
          + `NVL(TO_VARCHAR(s.${sf.q(col)}), '(blank)'))` };
  }
  if (key.startsWith('PR_') && isIdent(key.slice(3))) {
    const col = key.slice(3);
    return { id: key, side: 'product', label: col.replace(/_/g, ' '),
      expr: `IFF(p.MAJ_CAT IS NULL, '(no product-master row)', `
          + `NVL(TO_VARCHAR(p.${sf.q(col)}), '(blank)'))` };
  }
  return null;
}

/** The first store-side column in a grain, if any. NOT the budget holder — the
 *  state is, always — but the picker uses it to say what a sheet is keyed on. */
function leadingStoreCol(cols) {
  return cols.find(c => c.side === 'store') || null;
}

/** The months a period covers, and the budget it carries. */
async function periodShape(period) {
  const r = await sf.queryOne(
    `SELECT FY_YEAR, FY_MONTHS, NAT_DIV_MODEL FROM ${T_PERIODS} WHERE PERIOD = @p`,
    { p: period });
  if (!r) return null;
  return {
    fyYear: r.FY_YEAR,
    months: String(r.FY_MONTHS || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean),
    budget: Number(r.NAT_DIV_MODEL || 0),
    defined: true,
  };
}

/* ── A SHAPE FOR MONTHS NOBODY SEEDED ────────────────────────────────────────
   THE BASE SHEET NEEDS THREE THINGS FROM A PERIOD and reads none of them from
   the plane: the fiscal year, the months, and the budget each state divides. The
   first two are what the planner just ticked. Only the budget has to come from
   somewhere, and it is a property of the YEAR rather than of the month set —
   measured across every row of SLV_STATE_SSN_PERIOD_DEF, NAT_DIV_MODEL has
   exactly ONE distinct value, 500. So it is read from any active period of the
   same fiscal year instead of being invented here; if the year has no periods at
   all, there is nothing to read and the caller is told rather than guessing.

   WHY THIS IS SAFE HERE AND WOULD NOT BE ON THE PLANE. A period on the plane is
   a DELETE scope — build writes rows keyed by it — so inventing one would create
   a second scope key beside a real one and split the plane, which is why the
   plane path still refuses. A base sheet writes nothing and deletes nothing; the
   period is a WHERE clause and a label. Composing one costs nothing and is what
   lets a planner ask for JUL+AUG without seeding a row first. */
async function adhocShape(fyYear, months) {
  const fy = String(fyYear || '').trim();
  const ms = (Array.isArray(months) ? months : [])
    .map(m => String(m || '').trim().toUpperCase().replace(/[^A-Z]/g, ''))
    .filter(Boolean);
  if (!fy || !ms.length) return null;
  const r = await sf.queryOne(
    `SELECT MAX(NAT_DIV_MODEL) AS BUDGET FROM ${T_PERIODS}
      WHERE FY_YEAR = @fy AND IS_ACTIVE`, { fy });
  const budget = Number((r && r.BUDGET) || 0);
  if (!budget) return null;
  return { fyYear: fy, months: ms, budget, defined: false };
}

/**
 * Build the sheet SQL for a free grain over the store-grain base.
 * `period` is looked up, never interpolated; every column id is resolved against
 * the registry above and emitted as a quoted identifier.
 */
/* ── A MEASURE REFERENCE ON A BASE SHEET ─────────────────────────────────────
   One CTE per reference, grouped by THE SHEET'S OWN GRAIN. That is what makes
   this work at any grain at all: the algo blocks live in this very view at store
   grain, so they can be grouped by a store attribute, a product attribute or
   both — exactly like every other column here.

   EVERY SOURCE CAN APPEAR HERE. The algo blocks are per STORE and read this same
   view; ACT and LYSP read the KPI table below, which is also per store. What
   decides whether a block survives is the GRAIN, not the source — a column the
   join cannot reach drops the block rather than grouping it by something close
   enough.

   TWO STAGES, same as the plane's version: sum stores WITHIN a month, then
   average those monthly totals ACROSS months. */
/* ── ACT / LYSP AT STORE GRAIN ───────────────────────────────────────────────
   THE ACTUALS ARE NOT A STATE-LEVEL FACT, and an earlier revision of this file
   claimed they were. db-scripts/348's VW_MJ_MONTH_SALE_GM is keyed on STATE, so
   reading THAT view meant a base sheet could not carry ACT or LYSP without
   splitting a state's numbers across winter groups — which is a split nothing in
   the model defines, and the block was dropped rather than invented.

   BUT THAT VIEW IS AN AGGREGATE. It is built FROM
   BRONZE.MONTH_WISE_ST_MJ_FIX_KPI_DATA, which is keyed (ST_CD, MAJ_CAT, month)
   — store grain, the same grain everything else here reads. So there was never
   anything to split: the row-level actuals were one join away the whole time.
   Reading the source instead of its roll-up is what lets ACT and LYSP group by a
   winter band, a puja status or any other master column, exactly like the algo
   blocks do.

   ONE REAL DIFFERENCE, AND IT IS THE STOCK. The three-location split only exists
   pre-aggregated to STATE (SLV_MJ_STK_LGORT_MONTH has no ST_CD), so stock here is
   the KPI table's own TOT_STK_Q — locations 0001 + 0006, without 0017. The plane's
   ACT block carries all three. Same measure, narrower basis, said out loud rather
   than left for someone to find by subtracting two sheets.

   QTY-DAYS, NOT A LEVEL: TOT_STK_Q sums the daily position over the month, so it
   is divided by DATA_DAYS to get a daily average — the identical transform
   db-scripts/348 applies. */
const T_MTH_REF = `${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF`;
/* The month is matched on MONTH_NAME. FY_MONTH on this table is the CALENDAR
   month number despite the name — 1=Jan through 12=Dec — so keying on it would
   read March for a fiscal first month. */
const MTH_MONTH = 'UPPER(TRIM(x.MONTH_NAME))';
/* Where each base grain id comes from once the month ref table is the spine.
   The masters supply everything the plan base did except FLR, which has no
   master equivalent. */
const MTH_GRAIN_EXPR = {
  B_STATE:   STATE_EXPR,
  B_ST_CD:   'x.ST_CD',
  B_ST_NM:   's.ST_NM',
  B_SEG:     'p.SEG',
  B_DIV:     'p.DIV',
  /* Same derivation, spelled against the product master — the reference CTEs
     join p rather than b, and a grain key that resolved differently on the two
     sides would join nothing. */
  REV_DIV:     revDivExpr('p.SEG', 'p.DIV'),
  REV_SUB_DIV: revSubDivExpr('p.SEG', 'p.DIV', 'p.SUB_DIV'),
  B_SUB_DIV: 'p.SUB_DIV',
  B_MAJ_CAT: 'x.MAJ_CAT',
  /* The PLAN's season, the master's only as a fallback — see planSsnJoin. */
  B_SSN:     'NVL(ps.SSN, p.SSN)',
};
/* ── THE SEASON A REFERENCE IS KEYED ON COMES FROM THE PLAN ──────────────────
   A sheet row's SSN is the PLAN's: it comes off GOLD.V_GND_PLAN_BASE, which is
   what says which season a maj-cat is being planned in this month. Every
   reference CTE, though, took its SSN from the MERCHANDISING MASTER — and when
   the two disagree the join finds nothing and the block reads 0 on a row that
   exists, for a category both sides know.

   MEASURED 2026-09-22 on REF_1's 40-day window: 118 maj-cats worth ₹3.91 Cr were
   being zeroed this way. MW_WNDCHTR_JKT_FS is the clearest case — the master
   calls it PW (peak winter), the October plan calls it W, so ₹0.53 Cr of last
   year's windcheater sales had nowhere to land.

   SO THE REFERENCE NOW READS THE PLAN'S SEASON and falls back to the master's
   only where the plan has no row for that maj-cat — which is the case where
   nothing could match anyway, so the fallback changes no number and keeps the
   old behaviour visible rather than turning it into a NULL.

   SAFE FROM FAN-OUT, and that is the property that had to hold before this could
   be done at all: a join that multiplied the fact rows would inflate every
   measure. MEASURED for OCT 2026-27, NEITHER side plans a maj-cat in more than
   one season — 0 of 443 in the plan base, 0 of 474 in the master — so the
   subquery is one row per maj-cat and the join is 1:1. It is written as a
   DISTINCT subquery rather than a bare join so that stays true even if the plan
   later carries a maj-cat twice in a month.

   SCOPED TO THE PERIOD BEING RUN, with the same @fy bind and the same month list
   the sheet itself filters on: the season a category is planned in is a property
   of the month, not of the category. */
/* Reads CTE_PS, which hoistSharedSources defines ONCE at the top of the sheet's
   query for the same @fy and month list — see there for why it is not inline.
   `months` is kept in the signature so every caller stays as it was. */
// eslint-disable-next-line no-unused-vars
const planSsnJoin = (factMajCat, months) => `
                LEFT JOIN ${CTE_PS} ps
                       ON ps.MC = UPPER(TRIM(${factMajCat}))`;

/* ── THE THREE SHARED SOURCES, COMPUTED ONCE PER SHEET ───────────────────────
   MEASURED 2026-09-24 on WINTER MODLE NOV-26 at the REV DIV level (three
   references, algo on): 298 s, of which the Gandola plan base's 7,080,912 rows
   were DISTINCT-aggregated 28 TIMES — 63% of execution — and VW_DIM_PRODUCT_NAT
   rebuilt 14 times. Each reference inlined its own copy of the base (for the
   plan season) and of the product view, and the product view itself reads the
   plan base for its season. On an X-Small warehouse that crossed Snowflake's
   300 s statement timeout, so the per-level Excel export was cancelled and the
   browser sat on "loading" with no file.

   Named CTEs referenced many times are computed once, so the sheet's SQL is
   rewritten to read NM_P / NM_B / NM_PS instead of the views. Nothing about WHAT
   is read changes — same tables, same joins, same filters — only how often. */
const CTE_P  = 'NM_P';
const CTE_B  = 'NM_B';
const CTE_PS = 'NM_PS';
function hoistSharedSources(sqlText, months) {
  const body = sqlText.split(T_BASE).join(CTE_B).split(T_PRODUCT).join(CTE_P);
  const baseDef = T_BASE.split(T_PRODUCT).join(CTE_P);
  const baseCte = /^\s*\(/.test(baseDef) ? baseDef : `(SELECT * FROM ${baseDef})`;
  const prelude = `WITH ${CTE_P} AS (SELECT * FROM ${T_PRODUCT}),
    ${CTE_B} AS ${baseCte},
    ${CTE_PS} AS (SELECT DISTINCT UPPER(TRIM(MAJ_CAT)) AS MC, SSN
                    FROM ${CTE_B}
                   WHERE FY_YEAR = @fy AND FY_MONTH IN (${months})),
    `;
  return body.replace(/^\s*WITH\s+/, `\n    ${prelude}`);
}

const mthKeyExpr = (k) =>
  MTH_GRAIN_EXPR[k.id] || (/^(ST|PR)_/.test(k.id) ? k.expr : null);

/* ── THE SAME MAP FOR THE BUDGET, WHOSE FACT CARRIES FOUR COLUMNS ────────────
   SLV_SALE_BGT is ST_CD x MAJ_CAT x month and NOTHING else — no SEG, no DIV, no
   SUB_DIV, no SSN, no floor. So every product-side grain key resolves against
   the product master `p` and every store-side one against `s`, exactly as the
   month views' map does; only the two the fact itself carries come off `u`.

   SPELLED SEPARATELY RATHER THAN DERIVED FROM MTH_GRAIN_EXPR. The two differ by
   one alias today and a shared map would have to be rewritten by string
   substitution — which would silently follow any future divergence into the
   wrong column. Ten explicit lines cannot drift the way that would.

   B_FLR AND B_FY_MONTH ARE ABSENT, DELIBERATELY. There is no floor anywhere in
   the budget or in INITIAL DISP-Q, and the month is a date here rather than a
   fiscal name. bgtKeyExpr returns null for both, which drops the BLOCK rather
   than grouping a budget by something close enough — the same rule the month
   views follow for FLR. */
const BGT_GRAIN_EXPR = {
  B_STATE:   STATE_EXPR,
  B_ST_CD:   'u.ST_CD',
  B_ST_NM:   's.ST_NM',
  B_SEG:     'p.SEG',
  B_DIV:     'p.DIV',
  REV_DIV:     revDivExpr('p.SEG', 'p.DIV'),
  REV_SUB_DIV: revSubDivExpr('p.SEG', 'p.DIV', 'p.SUB_DIV'),
  B_SUB_DIV: 'p.SUB_DIV',
  B_MAJ_CAT: 'u.MAJ_CAT',
  B_SSN:     'NVL(ps.SSN, p.SSN)',
};
const bgtKeyExpr = (k) =>
  BGT_GRAIN_EXPR[k.id] || (/^(ST|PR)_/.test(k.id) ? k.expr : null);

/* ── THE BUDGET BLOCK AT AN ARBITRARY GRAIN ──────────────────────────────────
   Same two stages as every other reference CTE here: sum within a month, average
   across the months picked. The month filter and the union itself come from
   natModelDefs so this builder and the STATE x MAJ_CAT one cannot disagree about
   what the budget IS — only about what they group it by.

   STORES THE MASTER HAS NEVER HEARD OF ARE EXCLUDED, `s.ST_CD IS NOT NULL`, the
   same gate the base CTE applies: a store attribute cannot be resolved for a
   store with no master row, and letting it through groups real budget under a
   NULL state. */
function measureRefCteBgt(ref, idx, keys, spec, ssn, planMonths) {
  const a = `mr${idx}`;
  const exprs = keys.map(bgtKeyExpr);
  if (exprs.some(e => !e)) return null;

  const binds = {};
  const { inner, outer, cols, sheet, have } = refParts(ref, a, spec, 'u.ST_CD');
  const keySel = keys.map((k, i) => `${exprs[i]} AS ${sf.q(k.id)}`).join(',\n                     ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  /* THE SEASON LIST AS VALUES, NOT THE READY-MADE FRAGMENT. The caller's
     `extraWhere` is spelled `b.SSN IN (...)` for the base-sourced block; the
     budget has no SSN of its own and takes it off the product master, so the
     predicate is rebuilt here against `p` exactly as the month CTE does. */
  const ssnWhere = (ssn && ssn.length)
    ? `\n                 AND p.SSN IN (${ssn.map(x => `'${x}'`).join(', ')})` : '';

  const from = `FROM ${D.bgtUnionSql()} u
                LEFT JOIN ${T_STORE}   s  ON s.ST_CD = u.ST_CD
                LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                ${PRODUCT_JOIN} ${T_PRODUCT} p  ON UPPER(TRIM(p.MAJ_CAT)) = UPPER(TRIM(u.MAJ_CAT))${planSsnJoin('u.MAJ_CAT', planMonths)}
               WHERE ${D.bgtMonthWhere(a, ref, binds)}
                 AND s.ST_CD IS NOT NULL${ssnWhere}`;
  const cte = `${a} AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${outer}
        FROM (SELECT ${keySel},
                     u.MONTH_DATE,
                     ${inner}
                ${from}
               GROUP BY ${keyIdx}, ${keys.length + 1})
       GROUP BY ${keyIdx}
    )`;
  const stc = storeGroupCount(a, keys, bgtKeyExpr, spec, 'u.ST_CD', from);

  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');
  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

/* ── ONE REFERENCE'S OUTPUT: ITS MEASURES, THEN WHAT IT DERIVES ──────────────
   Both come out of the reference's own subquery, which is already grouped to
   the sheet's grain — so a derived ratio is the ratio of THAT ROW'S totals,
   never an average of ratios. Summing a percentage would add percentages
   together; averaging them would weight a small row like a large one. */
const INNER_SEP = ',' + String.fromCharCode(10) + ' '.repeat(21);
/* ── HOW MANY STORES ACTUALLY TRADED IN THIS REFERENCE ───────────────────────
   A reference averages sale over its months, and an average says nothing about
   how many stores stand behind it: 20 lakh across 400 stores and across 12 is the
   same number meaning two different things. ST_COUNT is that denominator —
   DISTINCT stores whose sale was ABOVE ZERO inside the reference's own window.

   COUNTED OVER THE WHOLE WINDOW, NOT PER MONTH AND ADDED. A store trading in both
   JUL and AUG is one store, so per-month counts cannot be summed. The inner query
   collects each month's store codes as a set and the outer unions them — the same
   ARRAY_UNION_AGG the maj-cat count uses, exact rather than approximate.

   ABOVE ZERO, NOT NON-NULL: the reference tables carry rows for store x maj-cat
   pairs that simply did not sell, and counting those reports the catalogue rather
   than the trade.

   ── PER STORE COMBINATION, NEVER PER MAJ-CAT ──
   The count is keyed on the STORE-SIDE grain columns only (winter group, puja
   status, state ...). Product columns — MAJ_CAT, DIV, SSN — are NOT part of it,
   even when they are on the grain: every maj-cat row of W>60% x PUJA carries the
   same count, the stores of that group that traded at all. With no store column
   on the grain there is one count for the whole sheet.

   THE TEST IS THE STORE'S TOTAL SALE VALUE over the whole window — every maj-cat
   (inside the season filter) and every reference month summed — and it must be
   above zero. So a store that sold one maj-cat counts, a store that sold nothing
   does not, and a store whose returns outweigh its sales does not either. Sale V
   rather than Q, falling back to Q only for a source that carries no value.

   ITS OWN CTE, `<alias>_st`, beside the reference's: the measures stay at the full
   grain and only the count is re-grouped. storeGroupCount builds it from the same
   FROM / WHERE the reference reads, so the two cannot count different rows. */
function storeCountSale(spec) {
  /* REFERENCE carries a fix and no sale, so "stores that sold" is not a question
     it can answer. It gets no count rather than a misleading zero. */
  return (spec.cols || []).find(([c]) => c === 'SAL_V_AVG')
      || (spec.cols || []).find(([c]) => c === 'SAL_Q_AVG')
      || null;
}

/** The `<a>_st` CTE and its join, or null when the source has no sale.
 *  `keyExpr` resolves a grain key the way the reference's own builder does;
 *  `from` is everything from FROM to the end of WHERE, as that builder spells it. */
function storeGroupCount(a, keys, keyExpr, spec, storeCol, from) {
  const sale = storeCountSale(spec);
  if (!sale) return null;
  const st = `${a}_st`;
  const sk = keys.filter(k => k.side === 'store');
  const kq = sk.map(k => sf.q(k.id));
  const inner = [...sk.map(k => `${keyExpr(k)} AS ${sf.q(k.id)}`),
                 `${storeCol} AS ${sf.q('_ST')}`,
                 `SUM(${sale[1]}) AS ${sf.q('_SV')}`].join(',\n                     ');
  const cte = `${st} AS (
      SELECT ${[...kq, `COUNT(*) AS ${sf.q('ST_COUNT')}`].join(', ')}
        FROM (SELECT ${inner}
                ${from}
               GROUP BY ${[...sk.map((_, i) => i + 1), sk.length + 1].join(', ')})
       WHERE ${sf.q('_SV')} > 0${sk.length ? `
       GROUP BY ${sk.map((_, i) => i + 1).join(', ')}` : ''}
    )`;
  /* No store key: COUNT(*) without a GROUP BY is always exactly one row, so a
     CROSS JOIN puts the sheet-wide count on every row and cannot fan out. */
  const join = sk.length
    ? `\n      LEFT JOIN ${st} ON ${kq.map(q => `EQUAL_NULL(${st}.${q}, f.${q})`).join('\n                  AND ')}`
    : `\n      CROSS JOIN ${st}`;
  return { cte, join };
}

/* A block column as the sheet reads it: ST_COUNT off the store-count CTE, every
   other suffix off the reference's own. */
const refColExpr = (alias, c) => (c === 'ST_COUNT'
  ? `NVL(${alias}_st.${sf.q('ST_COUNT')}, 0)`
  : `NVL(${alias}.${sf.q(c)}, 0)`);

function refParts(ref, alias, spec, storeCol) {
  const m = (suffix) => `AVG(${sf.q(`M_${suffix}`)})`;
  /* FIX and REV_AREA are summed like any measure, but their EXPRESSIONS divide
     by density and multiply by APF on the store x maj-cat row itself, which is
     why they are built here and summed in the inner query. */
  const raw = [...spec.cols, ...D.measureRefRowCols(ref.source)];
  const derived = D.measureRefDerived(ref.source);
  /* ST_COUNT is not built here: it comes from the `<alias>_st` CTE (see
     storeGroupCount), which each builder emits beside this one. */
  const sc = !!(storeCol && storeCountSale(spec));
  const inner = raw.map(([c, expr]) => `SUM(${expr}) AS ${sf.q(`M_${c}`)}`).join(INNER_SEP);
  const outer = [
    ...raw.map(([c]) => `${m(c)} AS ${sf.q(c)}`),
    ...derived.map(d => `${d.expr(m)} AS ${sf.q(d.suffix)}`),
  ].join(`,\n                  `);
  /* ── NO BLANK CELLS: A MISSED JOIN READS 0 ────────────────────────────────
     The reference CTE is LEFT JOINed, so a (grain, reference) pair the reference
     has nothing for came back NULL and printed as an empty cell — indistinguishable
     from a column that failed to build.

     WRAPPED HERE, AT THE OUTPUT, AND NOWHERE EARLIER. The averaging inside the CTE
     still SKIPS a month it has no row for rather than counting it as zero: a
     two-month reference missing one month reports the month it has, not half of
     it. Filling in the inner query would change that denominator and quietly
     halve the number. This only decides what an absent ROW prints as. */
  const cols = [...raw.map(([c]) => c), ...derived.map(d => d.suffix),
                ...(sc ? ['ST_COUNT'] : [])]
    .map(c => [`${ref.refPrefix}_${c}`, refColExpr(alias, c)]);
  /* Shares of the FINISHED sheet, so they are windows over the joined result
     rather than anything a subquery could know: a share needs the total over
     every row, and the subquery only sees its own group. */
  const sheet = D.measureRefSheet(ref.source).map(d => [
    `${ref.refPrefix}_${d.suffix}`,
    /* DIV0 already covers a zero total; NVL covers the row that never joined. */
    `NVL(DIV0(${alias}.${sf.q(d.needs)}, SUM(${alias}.${sf.q(d.needs)}) OVER ()), 0)`,
  ]);
  /* WHAT THIS BLOCK ACTUALLY EMITTED, as bare suffixes. The algo is layered on
     top of these columns and has to know which of them exist: ST_COUNT is absent
     whenever the source carries no sale to count traders by, and without it the
     whole algo is off. Reported from what was built rather than re-derived from
     the source, so the two cannot disagree. */
  const have = [...raw.map(([c]) => c), ...derived.map(d => d.suffix),
                ...(sc ? ['ST_COUNT'] : [])];
  return { inner, outer, cols, sheet, have };
}
function measureRefCteMth(ref, idx, keys, spec, ssn, planMonths) {
  const a = `mr${idx}`;
  const exprs = keys.map(mthKeyExpr);
  /* A grain the KPI join cannot reach — FLR today — drops the block rather than
     grouping it by something close enough. */
  if (exprs.some(e => !e)) return null;

  const binds = {};
  const months = ref.entries.map((e, j) => {
    const bind = `${a}_fy${j}`;
    binds[bind] = D.shortFy(e.fyYear);
    const inList = e.months.map(m => `'${m}'`).join(', ');
    return `(x.FY_YEAR = @${bind} AND ${MTH_MONTH} IN (${inList}))`;
  }).join('\n                 OR ');

  const { inner, outer, cols, sheet, have } = refParts(ref, a, spec, 'x.ST_CD');
  const keySel = keys.map((k, i) => `${exprs[i]} AS ${sf.q(k.id)}`).join(',\n                     ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  const ssnWhere = (ssn && ssn.length)
    ? `\n                 AND p.SSN IN (${ssn.map(x => `'${x}'`).join(', ')})` : '';

  const from = `FROM ${T_MTH_REF} x
                LEFT JOIN ${T_STORE}   s  ON s.ST_CD = x.ST_CD
                LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = x.MAJ_CAT${planSsnJoin('x.MAJ_CAT', planMonths)}
               WHERE (${months})
                 AND s.ST_CD IS NOT NULL${ssnWhere}`;
  const cte = `${a} AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${outer}
        FROM (SELECT ${keySel},
                     x.FY_YEAR, ${MTH_MONTH} AS FY_MONTH,
                     ${inner}
                ${from}
               GROUP BY ${keyIdx}, ${keys.length + 1}, ${keys.length + 2})
       GROUP BY ${keyIdx}
    )`;
  const stc = storeGroupCount(a, keys, mthKeyExpr, spec, 'x.ST_CD', from);

  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');
  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

/* ── A WEEK BLOCK — SLV_FCT_WK_REF, at STORE x MAJ_CAT x WEEK ────────────────
   LW, LW4 and LYSP_WK are anchored on a DATE, not a month, and the week count is
   the algo's own meaning rather than a second thing to ask for. So the reference
   carries one end date and this takes the N complete weeks ending on or before
   it: WK_END_DT <= @end, back 7*N days.

   COMPLETE WEEKS ONLY, and that is the honest reading of "the last four weeks".
   An end date mid-week would otherwise fold in a part-week and average it against
   three whole ones, which reads low and says nothing about why.

   LYSP_WK IS THE SAME WEEK, DIFFERENT COLUMNS. This table carries last year's
   figures for each week beside this year's, so LYSP_WK is not a different window
   — it is LW read from the LYSP_* columns. That is also why it works at all here
   when the plan base's copy of it is zero on every 2026-2027 row. */
const T_WK_REF = `${sf.SCHEMA.SILVER}.SLV_FCT_WK_REF`;
/* The same masters the KPI join uses; the week fact is keyed the same way. */
const WK_GRAIN_EXPR = { ...MTH_GRAIN_EXPR, B_ST_CD: 'w.ST_CD', B_MAJ_CAT: 'w.MAJ_CAT' };
const wkKeyExpr = (k) =>
  WK_GRAIN_EXPR[k.id] || (/^(ST|PR)_/.test(k.id) ? k.expr : null);

function measureRefCteWeek(ref, idx, keys, spec, ssn, planMonths) {
  const a = `mr${idx}`;
  const exprs = keys.map(wkKeyExpr);
  if (exprs.some(e => !e)) return null;
  const end = ((ref.entries || [])[0] || {}).endDate;
  if (!end) return null;

  const weeks = spec.weeks || 1;
  const binds = { [`${a}_end`]: end };
  const { inner, outer, cols, sheet, have } = refParts(ref, a, spec, 'w.ST_CD');
  const keySel = keys.map((k, i) => `${exprs[i]} AS ${sf.q(k.id)}`).join(',\n                     ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  const ssnWhere = (ssn && ssn.length)
    ? `\n                 AND p.SSN IN (${ssn.map(x => `'${x}'`).join(', ')})` : '';

  const from = `FROM ${T_WK_REF} w
                LEFT JOIN ${T_STORE}   s  ON s.ST_CD = w.ST_CD
                LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = w.MAJ_CAT${planSsnJoin('w.MAJ_CAT', planMonths)}
               WHERE w.WK_END_DT <= TO_DATE(@${a}_end)
                 AND w.WK_END_DT >  DATEADD(day, -${7 * weeks}, TO_DATE(@${a}_end))
                 AND s.ST_CD IS NOT NULL${ssnWhere}`;
  const cte = `${a} AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${outer}
        FROM (SELECT ${keySel},
                     w.FY_YEAR, w.FY_WEEK,
                     ${inner}
                ${from}
               GROUP BY ${keyIdx}, ${keys.length + 1}, ${keys.length + 2})
       GROUP BY ${keyIdx}
    )`;
  const stc = storeGroupCount(a, keys, wkKeyExpr, spec, 'w.ST_CD', from);

  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');
  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

/* ── A DATE-RANGE BLOCK — SLV_ST_MJ_VERTICLE_DAY_18M, at STORE x MAJ_CAT x DAY
   The day-grain sibling of the month table, so this is measureRefCteMth with one
   difference: the window is a pair of dates rather than a set of months, and the
   inner GROUP BY keys on DT instead of (FY_YEAR, FY_MONTH). refParts then
   averages those daily totals, so the block is a per-DAY figure where a month
   block is per-month.

   PLAIN ACTUALS, ONE SET OF COLUMNS. This table has no ACT_/LYSP_/LYSM_ split —
   a day can be moved where a month row cannot, so last year's same period is
   this same block read over last year's dates. What the block MEANS is the name
   the planner typed; see the DATE source in natModelDefs.

   THE WINDOW IS A TOTAL, NOT A DAY. refParts averages every measure, which over
   an inner query grouped on DT answers "a day in that window" — a 40-day POOJA
   PERIOD came out around a fortieth of the trade it names, and the export showed
   64.77 where the forty days hold 2,590. The flows are SUMMED across the window
   here; the levels stay averaged (REF_FLOW_SUFFIXES). A month LIST still averages
   its months, which is a different question and lives in measureRefCteDay18m.

   IT IS THE SNAPSHOT, NOT THE VIEW. AKS_SILVER.SLV_ST_MJ_VERTICLE_DAY_18M is
   loaded by the Verticle Day 18M page from V2RETAIL.SILVER's view, which resolves
   its eighteen months at READ time. Reading the view directly would mean a run
   and a re-run of the same model could cover different days; reading the snapshot
   means the sheet moves when someone loads it, and Load history says when.

   BOTH ENDS INCLUSIVE, which is what "the 1st to the 15th" means. The dates are
   ordered by normMeasureRef before they arrive, so a range typed end-first cannot
   reach here reversed and silently match nothing.

   BOUND, NOT INTERPOLATED — they come from a date input, and normEndDate has
   already refused anything that is not a real ISO day. */
/* ── WHICH MEASURES ADD UP AND WHICH DO NOT ─────────────────────────────────
   Sale, value and margin are FLOWS: over a window of days they ADD, so "45 days"
   means the trade across those 45 days.

   Everything else here is a LEVEL. Closing stock over 40 days summed would report
   a store steadily holding 100 units as 4,000, and FIX is stock divided by density
   with REV AREA that times area, so both inherit it. Levels are AVERAGED.

   ONE LIST, read by both day-grain builders, so the window block and the month
   block cannot disagree about which of their columns is which. */
const REF_FLOW_SUFFIXES = new Set(['SAL_Q_AVG', 'SAL_V_AVG', 'GM_V_AVG']);

const T_DAY_REF = `${sf.SCHEMA.SILVER}.SLV_ST_MJ_VERTICLE_DAY_18M`;

function measureRefCteDay(ref, idx, keys, spec, ssn, planMonths) {
  const a = `mr${idx}`;
  const exprs = keys.map(mthKeyExpr);      // same masters, same key expressions
  if (exprs.some(e => !e)) return null;
  const e0 = (ref.entries || [])[0] || {};
  if (!e0.startDate || !e0.endDate) return null;

  const binds = { [`${a}_from`]: e0.startDate, [`${a}_to`]: e0.endDate };
  /* cols / sheet / have do not depend on HOW the measures are aggregated, so they
     stay with refParts and are defined in one place. The two aggregate lists are
     built here because refParts emits a single AVG for everything. */
  const { cols, sheet, have } = refParts(ref, a, spec, 'x.ST_CD');
  const raw = [...spec.cols, ...D.measureRefRowCols(ref.source)];
  const derived = D.measureRefDerived(ref.source);
  /* The aggregate each suffix gets, used for the measures AND for the derived
     columns that read them — so GM% and GP PSF are built from the same numbers
     the block publishes rather than from a second rule. */
  const agg = (c) => `${REF_FLOW_SUFFIXES.has(c) ? 'SUM' : 'AVG'}(${sf.q(`D_${c}`)})`;
  const inner = raw.map(([c, expr]) => `SUM(${expr}) AS ${sf.q(`D_${c}`)}`).join(INNER_SEP);
  const outer = [
    ...raw.map(([c]) => `${agg(c)} AS ${sf.q(c)}`),
    ...derived.map(d => `${d.expr(agg)} AS ${sf.q(d.suffix)}`),
  ].join(',\n                  ');
  const keySel = keys.map((k, i) => `${exprs[i]} AS ${sf.q(k.id)}`).join(',\n                     ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  const ssnWhere = (ssn && ssn.length)
    ? `\n                 AND p.SSN IN (${ssn.map(x => `'${x}'`).join(', ')})` : '';

  const from = `FROM ${T_DAY_REF} x
                LEFT JOIN ${T_STORE}   s  ON s.ST_CD = x.ST_CD
                LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = x.MAJ_CAT${planSsnJoin('x.MAJ_CAT', planMonths)}
               WHERE x.DT BETWEEN TO_DATE(@${a}_from) AND TO_DATE(@${a}_to)
                 AND s.ST_CD IS NOT NULL${ssnWhere}`;
  const cte = `${a} AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${outer}
        FROM (SELECT ${keySel},
                     x.DT,
                     ${inner}
                ${from}
               GROUP BY ${keyIdx}, ${keys.length + 1})
       GROUP BY ${keyIdx}
    )`;
  const stc = storeGroupCount(a, keys, mthKeyExpr, spec, 'x.ST_CD', from);

  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');
  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

/* ── ACT ON A BASE SHEET — THE DAY TABLE, GROUPED INTO MONTHS ────────────────
   THE MONTH TABLE DOES NOT COVER THE YEAR. MEASURED 2026-09-22,
   SLV_FCT_MTH_REF holds only four months of 2025-26 — JAN, FEB, DEC, MAR — so an
   ACT reference naming SEP+OCT of 2025-2026 matched NOTHING and every column of
   the block printed 0, with ST_COUNT 0 beside it. Nothing failed; there was
   simply no row to average, which is the hardest kind of empty to read.

   THE PLANE BUILDER WAS ALREADY FIXED AND THIS ONE WAS NOT, which made it worse
   than a plain gap: the same reference returned 4,071,455 on a plane sheet and 0
   on a base sheet. One feed, both builders, is the whole point of this function.

   ── THREE STAGES, BECAUSE A MONTH IS NOT A DAY AND STOCK IS NOT A FLOW ───────
   L1  per (grain, DAY)   — the day, at this sheet's own grain
   L2  per (grain, MONTH) — flows SUMMED across the days, levels AVERAGED
   L3  per (grain)        — the months averaged

   measureRefCteDay cannot be reused for this: it groups its inner query on DT and
   averages, which is right for a date WINDOW and wrong for a month list. And
   refParts cannot build it, because it emits one SUM and one AVG and this needs a
   middle stage where the two measures part company.

   SALE, VALUE AND MARGIN ARE FLOWS: a month is the sum of its days, then months
   are averaged, so two months give the typical month — the same footing as every
   other month block on the sheet.

   STOCK, FIX AND REV AREA ARE LEVELS. Closing stock summed over thirty days would
   report a store steadily holding 100 units as 3,000, and FIX and REV AREA are
   stock divided by density and multiplied by area, so they inherit that exactly.
   All three are AVERAGED within the month.

   ST_COUNT IS A SET ALL THE WAY UP. A store trading in both JUL and AUG is one
   store, so the counts cannot be added: each stage unions the store codes and only
   the last one measures the set. Built by storeGroupCount like every other
   block: the same day rows, grouped by the store columns only. */
function measureRefCteDay18m(ref, idx, keys, spec, ssn, planMonths) {
  const a = `mr${idx}`;
  const exprs = keys.map(mthKeyExpr);      // same masters, same key expressions
  if (exprs.some(e => !e)) return null;

  /* SPANS, NOT MONTH NAMES. The day table has DT and no FY_MONTH, so each fiscal
     month becomes an inclusive pair of dates — and `DT BETWEEN` lets Snowflake
     skip the micro-partitions the month is not in, which on thirty million rows
     is the difference between a filter and a scan. */
  const spans = [];
  for (const e of (ref.entries || [])) {
    for (const mo of (e.months || [])) {
      const span = D.fyMonthSpan(e.fyYear, mo);
      if (span) spans.push(span);
    }
  }
  /* No resolvable month means no window. The block is DROPPED rather than given
     a predicate that matches nothing, so the sheet is one block short and says so
     instead of carrying a column of zeros that reads like an answer. */
  if (!spans.length) return null;

  const binds = {};
  const pred = spans.map(([from, to], j) => {
    binds[`${a}_s${j}`] = from;
    binds[`${a}_e${j}`] = to;
    return `(x.DT >= TO_DATE(@${a}_s${j}) AND x.DT <= TO_DATE(@${a}_e${j}))`;
  }).join('\n                     OR ');

  /* THE DAY TABLE'S OWN COLUMNS, WHICH ARE THE DATE SOURCE'S. ACT's column list
     names x.ACT_SALE_Q and friends — the month table's spelling — and none of
     them exists here. DATE is the source already written against this table, so
     its list, its row columns (FIX / REV AREA off x.STK_Q) and its derived ones
     are reused rather than a second list being kept in step by hand. */
  const daySpec = D.MEASURE_REF_BY_ID.DATE;
  const raw = [...daySpec.cols, ...D.measureRefRowCols('DATE')];
  const derived = D.measureRefDerived('DATE');
  const sc = !!storeCountSale(daySpec);

  const m = (suffix) => `AVG(${sf.q(`M_${suffix}`)})`;
  const l1 = raw.map(([c, expr]) => `SUM(${expr}) AS ${sf.q(`D_${c}`)}`).join(INNER_SEP);
  const l2 = raw.map(([c]) =>
    `${REF_FLOW_SUFFIXES.has(c) ? 'SUM' : 'AVG'}(${sf.q(`D_${c}`)}) AS ${sf.q(`M_${c}`)}`).join(INNER_SEP);
  const l3 = [
    ...raw.map(([c]) => `${m(c)} AS ${sf.q(c)}`),
    ...derived.map(d => `${d.expr(m)} AS ${sf.q(d.suffix)}`),
  ].join(',\n                  ');

  const keySel = keys.map((k, i) => `${exprs[i]} AS ${sf.q(k.id)}`).join(',\n                     ');
  const keyList = keys.map(k => sf.q(k.id)).join(', ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  const ssnWhere = (ssn && ssn.length)
    ? `\n                 AND p.SSN IN (${ssn.map(x => `'${x}'`).join(', ')})` : '';

  const from = `FROM ${T_DAY_REF} x
                        LEFT JOIN ${T_STORE}   s  ON s.ST_CD = x.ST_CD
                        LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                        ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = x.MAJ_CAT${planSsnJoin('x.MAJ_CAT', planMonths)}
                       WHERE (${pred})
                         AND s.ST_CD IS NOT NULL${ssnWhere}`;
  const cte = `${a} AS (
      SELECT ${keyList},
             ${l3}
        FROM (SELECT ${keyList}, ${sf.q('YM')},
                     ${l2}
                FROM (SELECT ${keySel},
                             DATE_TRUNC('MONTH', x.DT) AS ${sf.q('YM')},
                             x.DT,
                             ${l1}
                        ${from}
                       GROUP BY ${keyIdx}, ${keys.length + 1}, ${keys.length + 2})
               GROUP BY ${keyIdx}, ${keys.length + 1})
       GROUP BY ${keyIdx}
    )`;

  /* The output contract is refParts' — same suffixes, same NVL-at-the-edge rule,
     same share windows — so the caller cannot tell which builder ran. */
  const cols = [...raw.map(([c]) => c), ...derived.map(d => d.suffix),
                ...(sc ? ['ST_COUNT'] : [])]
    .map(c => [`${ref.refPrefix}_${c}`, refColExpr(a, c)]);
  const sheet = D.measureRefSheet('DATE').map(d => [
    `${ref.refPrefix}_${d.suffix}`,
    `NVL(DIV0(${a}.${sf.q(d.needs)}, SUM(${a}.${sf.q(d.needs)}) OVER ()), 0)`,
  ]);
  const have = [...raw.map(([c]) => c), ...derived.map(d => d.suffix),
                ...(sc ? ['ST_COUNT'] : [])];
  const stc = storeGroupCount(a, keys, mthKeyExpr, daySpec, 'x.ST_CD', from);

  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');
  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

function measureRefCte(ref, idx, keys, extraWhere, ssn, planMonths) {
  const spec = D.MEASURE_REF_BY_ID[ref.source];
  if (!spec) return null;
  if (spec.from === 'day')     return measureRefCteDay(ref, idx, keys, spec, ssn, planMonths);
  /* BEFORE the `month` branch, and deliberately: ACT is still from:'month' — it is
     picked by a fiscal year and months and its entries have that shape — but the
     rows it reads are the day table's. `reads` names the feed, `from` the shape. */
  if (spec.reads === 'DAY18M') return measureRefCteDay18m(ref, idx, keys, spec, ssn, planMonths);
  if (spec.from === 'week')    return measureRefCteWeek(ref, idx, keys, spec, ssn, planMonths);
  if (spec.from === 'month')   return measureRefCteMth(ref, idx, keys, spec, ssn, planMonths);
  if (spec.from === 'salebgt') return measureRefCteBgt(ref, idx, keys, spec, ssn, planMonths);

  const a = `mr${idx}`;
  const binds = {};
  const months = ref.entries.map((e, j) => {
    const bind = `${a}_fy${j}`;
    binds[bind] = e.fyYear;
    const inList = e.months.map(m => `'${m}'`).join(', ');
    return `(b.FY_YEAR = @${bind} AND b.FY_MONTH IN (${inList}))`;
  }).join('\n                 OR ');

  const { inner, outer, cols, sheet, have } = refParts(ref, a, spec, 'b.ST_CD');
  const keySel = keys.map(k => k.sel).join(',\n                     ');
  const keyIdx = keys.map((_, i) => i + 1).join(', ');
  const monthIdx = `${keys.length + 1}, ${keys.length + 2}`;

  const from = `FROM ${T_BASE} b
                LEFT JOIN ${T_STORE}   s  ON s.ST_CD = b.ST_CD
                LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
                ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = b.MAJ_CAT
               WHERE (${months})
                 AND s.ST_CD IS NOT NULL${extraWhere}`;
  const cte = `${a} AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${outer}
        FROM (SELECT ${keySel},
                     b.FY_YEAR, b.FY_MONTH,
                     ${inner}
                ${from}
               GROUP BY ${keyIdx}, ${monthIdx})
       GROUP BY ${keyIdx}
    )`;
  const stc = storeGroupCount(a, keys, k => k.expr, spec, 'b.ST_CD', from);

  /* EQUAL_NULL, not '=': a grain key can legitimately be NULL — a maj-cat with no
     product-master row, say — and '=' never matches NULL, so the reference block
     would come back empty for exactly the rows a planner is most likely to ask
     about. */
  const on = keys.map(k => `EQUAL_NULL(${a}.${sf.q(k.id)}, f.${sf.q(k.id)})`).join('\n                  AND ');

  return { alias: a, cte: stc ? `${cte},\n    ${stc.cte}` : cte,
           join: `\n      LEFT JOIN ${a} ON ${on}${stc ? stc.join : ''}`, cols, sheet, have, binds,
           prefix: ref.refPrefix, source: ref.source };
}

/* ── THE AUTO-FIX ALGO, TURNED INTO SELECT LAYERS ────────────────────────────
   The spec lives in natModelDefs.MEASURE_REF_ALGO, which is a list of LAYERS —
   see its header for what the arithmetic means and which two workbook formulas
   are deliberately not copied.

   IT HAS TO BE LAYERS AND NOT ONE SELECT, for two reasons that are both SQL's:
   a column cannot read an alias declared beside it in the same SELECT, and a
   window cannot be nested inside another window. AUTO_FIX_CONT_PCT is a window
   over AUTO_FIX, which comes from GM_I_PCT, which comes from a window over
   AVG_GM_V — three levels that have to be three SELECTs.

   EVERY REFERENCE IS BUILT IN THE SAME LAYER, so N references cost the same five
   SELECTs as one rather than 5N.

   ── THE PEER GROUP ──
   `seg` partitions by every STORE-SIDE grain column, `cont` by those plus
   REV_DIV. On a sheet grouped the workbook's way that is (WINTER_GROUP,
   PUJA_STAT) and (WINTER_GROUP, PUJA_STAT, REV_DIV) exactly.

   AN EMPTY PARTITION IS THE WHOLE SHEET, and that is correct rather than a
   fallback: with no store column in the grain there is one peer group, and
   indexing every row against the sheet's own density is what the algo then
   means. OVER () is how SQL spells it. */
function algoLayers(refCtes, keys) {
  const storeKeys = keys.filter(k => k.side === 'store').map(k => sf.q(k.id));
  const hasRevDiv = keys.some(k => k.id === 'REV_DIV');
  const over = {
    seg:  storeKeys.length ? `PARTITION BY ${storeKeys.join(', ')}` : '',
    cont: [...storeKeys, ...(hasRevDiv ? [sf.q('REV_DIV')] : [])].length
      ? `PARTITION BY ${[...storeKeys, ...(hasRevDiv ? [sf.q('REV_DIV')] : [])].join(', ')}`
      : '',
  };

  /* Each reference's layer list, and the columns it will add. Built once so the
     per-layer loop below can zip them together. */
  const per = refCtes
    .map(r => ({ prefix: r.prefix, layers: D.measureRefAlgo(r.source, r.have) }))
    .filter(x => x.layers.length);
  if (!per.length) return { layers: [], cols: [] };

  const depth = Math.max(...per.map(x => x.layers.length));
  const layers = [];
  for (let i = 0; i < depth; i++) {
    const sel = [];
    for (const { prefix, layers: ls } of per) {
      for (const d of (ls[i] || [])) {
        /* Both helpers resolve a BARE SUFFIX to this reference's own column, so
           the spec never spells a prefix and cannot cross-wire two references. */
        const q = (suffix) => sf.q(`${prefix}_${suffix}`);
        const w = (expr) => `SUM(${expr}) OVER (${over[d.over || 'seg']})`;
        sel.push(`${d.expr(q, w)} AS ${sf.q(`${prefix}_${d.suffix}`)}`);
      }
    }
    if (sel.length) layers.push(sel);
  }

  /* ── THE SHEET'S ORDER IS NOT THE SQL'S, AND ONLY ONE OF THEM IS FORCED ─────
     The layers have to be emitted in dependency order, which interleaves the
     references: every AVG_*, then every *_I_PSF, and so on. A planner reading
     left to right would meet REF_1's averages, then REF_3's, then back to REF_1
     for the ratios — two blocks shuffled into each other.

     cols_out is a SEPARATE statement of order (writeExport reads it from the run
     log rather than trusting SELECT *), so it is free to group each reference's
     columns together the way the workbook does. The SQL stays layered; the sheet
     reads one block at a time.

     KEYED BY PREFIX so the caller can slot each reference's algo columns in
     directly BEHIND that reference's own measures — see cols_out. */
  const byRef = new Map(per.map(({ prefix, layers: ls }) =>
    [prefix, ls.flat().map(d => [`${prefix}_${d.suffix}`, d.suffix])]));
  const cols = [...byRef.values()].flat();
  return { layers, cols, byRef };
}

/* ── COLUMNS A GRAIN ALREADY IMPLIES ─────────────────────────────────────────
   Each of these is DETERMINED by columns the grain already has — one value of it
   per combination of them — so adding it to a GROUP BY cannot split a group and
   leaving it out only loses a column the sheet was entitled to. They are added
   rather than asked for.

     REV_DIV      from SEG and DIV.
     REV_SUB_DIV  from SEG, DIV and SUB_DIV.
     SSN          from MAJ_CAT. Every maj-cat carries exactly one season, which is
                  the rule natModelDefs.normaliseGrain has always applied on the
                  plane — "selecting MAJ_CAT implies SSN and it is added for you".
                  The base never did, so the same definition described a sheet with
                  a season on one source and without it on the other.

   Measured on the planner's own sheet: 4,430 rows before and 4,430 after, every
   added column 100% filled. Requiring someone to tick a column that is a function
   of what they already ticked is asking them to do the model's bookkeeping, and
   every type saved before these existed would need editing to get a hierarchy it
   already describes.

   PICKING THEM EXPLICITLY STILL WORKS — they stay in BASE_COLS, and `seen` below
   means a sheet that names one does not get it twice.

   NOT ADDED WHEN THEIR INPUTS ARE ABSENT, and that is what keeps this honest. A
   grain of MAJ_CAT alone does not determine a revised division; a grain of DIV
   alone does not determine a season. Inventing either would need an aggregate
   over values that disagree, so such a sheet simply does not get the column.

   ── ON A COARSER LEVEL SHEET, SSN IS NO LONGER IMPLIED — IT IS CARRIED ──
   grainForLevel drops MAJ_CAT, so nothing there determines the season any more.
   SSN survives anyway, because by then it is a dimension the sheet was built with
   rather than something inferred: see FREE_PRODUCT_DIMS. That is the one place
   where it legitimately splits rows, and it is the reason to want it. */
const IMPLIED_GRAIN = [
  { id: 'REV_DIV',     after: 'B_DIV',     needs: ['B_SEG', 'B_DIV'] },
  { id: 'REV_SUB_DIV', after: 'B_SUB_DIV', needs: ['B_SEG', 'B_DIV', 'B_SUB_DIV'] },
  { id: 'B_SSN',       after: 'B_MAJ_CAT', needs: ['B_MAJ_CAT'] },
];

function withRevDerived(cols) {
  const seen = new Set(cols.map(c => c.id));
  let out = cols;
  for (const d of IMPLIED_GRAIN) {
    if (seen.has(d.id) || !d.needs.every(n => seen.has(n))) continue;
    const at = out.findIndex(c => c.id === d.after);
    if (at < 0) continue;
    /* Immediately behind the column it revises, so the sheet reads SEG, DIV,
       REV DIV, SUB-DIV, REV SUB-DIV — the hierarchy in order, which is where the
       workbook puts them too. */
    out = [...out.slice(0, at + 1), resolveCol(d.id), ...out.slice(at + 1)];
    seen.add(d.id);
  }
  return out;
}

/* ── EXPORT LEVELS: THE SAME MODEL, REPORTED COARSER ─────────────────────────
   A planner reads the sheet at MAJ_CAT and reports it at REV_DIV. Those are not
   two sheets to reconcile, they are the same allocation summed differently —
   "the grain decides how state allocations are REPORTED, not what they are
   divided by", as this file's header puts it. So a level is just a shorter
   grain, and each one is a REAL RUN at that grain rather than a roll-up of the
   detail sheet.

   IT HAS TO BE A RE-RUN AND NOT A SUM, and that is not a preference:
     N_MAJ_CAT is a DISTINCT COUNT — summing it counts the same maj-cat once per
       row it appeared in.
     GM_PCT, GP_PSF, CONT_PCT, FIX_CONT_PCT, GM_I_PCT, AUTO_FIX_CONT_PCT are
       ratios and window shares. Adding percentages adds percentages.
     The algo's peer group changes with the grain, so SEG_GM_I_PSF is a different
       number at REV_DIV than at MAJ_CAT — correctly so.
   Re-running costs one query per level and gets every one of those right.

   ── WHAT SURVIVES A LEVEL ──
   THE STORE SIDE ALWAYS DOES. Only the PRODUCT hierarchy rolls up, so a coarse
   sheet still splits by winter band and puja status — which is what makes it
   readable against AUTO_FIX_CONT_PCT, whose groups are (store side, REV_DIV).

   PRODUCT-MASTER ATTRIBUTES SURVIVE ONLY WITH MAJ_CAT. PR_DENSITY_7FT and its
   kind are joined on MAJ_CAT, so above that level one revised division holds many
   densities and there is no single value to show. They drop rather than pick one.

   ══ A LEVEL KEEPS ONLY WHAT IT DETERMINES, AND THIS IS THE WHOLE POINT ══
   The first version kept every product column up to the level's POSITION, which
   looked right and rolled nothing up. REV_DIV folds GM's ten divisions into one
   bucket — and a sheet keyed on (SEG, DIV, REV_DIV) puts DIV straight back in the
   key, splitting that bucket into the ten rows it exists to merge. Measured: the
   "REV DIV" sheet came out at 130 rows, which is 13 divisions x 5 winter bands x
   2 puja, exactly the DIV-level sheet wearing a REV_DIV heading.

   So a level keeps a product column only when the LEVEL DETERMINES IT — one value
   of the column per value of the level. Then adding it cannot split a group, and
   dropping it cannot lose one.

     REV_DIV      determines SEG (GM -> GM, KIDS/LADIES/MENS -> APP) and nothing
                  finer. DIV and SUB_DIV go.
     REV_SUB_DIV  determines SEG and REV_DIV. It does NOT determine DIV: on the GM
                  side it is the single value 'GM', which sits over all ten. DIV
                  and SUB_DIV go here too.
     MAJ_CAT      determines everything, so the finest sheet keeps the lot —
                  including SSN and the maj-cat attributes.

   Written out rather than inferred from the data, because a mapping that changes
   with whatever rows a period happens to hold is a sheet whose columns move. */
const LEVEL_KEEPS = {
  B_SEG:       ['B_SEG'],
  REV_DIV:     ['B_SEG', 'REV_DIV'],
  B_DIV:       ['B_SEG', 'REV_DIV', 'B_DIV'],
  REV_SUB_DIV: ['B_SEG', 'REV_DIV', 'REV_SUB_DIV'],
  B_SUB_DIV:   ['B_SEG', 'REV_DIV', 'B_DIV', 'REV_SUB_DIV', 'B_SUB_DIV'],
  B_MAJ_CAT:   null,        // the finest: everything the grain asked for
};

/* ── SSN IS A DIMENSION, NOT A RUNG ──────────────────────────────────────────
   It sits on the product side, but it is not part of SEG -> DIV -> SUB_DIV ->
   MAJ_CAT: it CUTS that hierarchy rather than extending it. Every maj-cat carries
   exactly one season, so at MAJ_CAT level it splits nothing — and above that it
   splits deliberately, which is the whole reason to ask for it. "What does KIDS
   get for WINTER against KIDS for SUMMER" is a question about a revised division,
   not about a finer one.

   SO IT SURVIVES EVERY LEVEL, the way the store side does. The hierarchy rolls
   up around it.

   IT IS NOT AUTO-ADDED, and that is the other half. Unlike REV_DIV it is NOT
   determined by the columns beside it, so adding it on its own initiative would
   multiply the rows of every sheet already saved. It is kept when the planner
   picked it, and absent when they did not. */
const FREE_PRODUCT_DIMS = new Set(['B_SSN']);

function grainForLevel(cols, levelId) {
  const at = cols.findIndex(c => c.id === levelId);
  if (at < 0 || cols[at].side !== 'product') return null;

  /* A level this table has no entry for — a master column someone grouped by —
     falls back to the positional rule. It is the honest default for a hierarchy
     nothing here describes, and the named levels no longer rely on it. */
  const keep = Object.prototype.hasOwnProperty.call(LEVEL_KEEPS, levelId)
    ? LEVEL_KEEPS[levelId]
    : cols.filter((c, i) => c.side === 'product' && !/^PR_/.test(c.id) && i <= at).map(c => c.id);

  const out = [];
  let keepsMajCat = false;
  cols.forEach((c) => {
    if (c.side !== 'product') { out.push(c); return; }   // store / time: always
    if (FREE_PRODUCT_DIMS.has(c.id)) { out.push(c); return; }  // cuts the hierarchy, survives it
    if (/^PR_/.test(c.id)) return;                        // attribute: decided below
    if (keep === null || keep.includes(c.id)) {
      out.push(c);
      if (c.id === 'B_MAJ_CAT') keepsMajCat = true;
    }
  });
  if (keepsMajCat) for (const c of cols) if (/^PR_/.test(c.id)) out.push(c);
  return out.length ? out : null;
}

/** The product HIERARCHY columns of a grain — the levels a sheet can be reported
 *  at. Master attributes are excluded because they describe a maj-cat rather than
 *  group one, and SSN because it cuts the hierarchy instead of extending it: a
 *  "Season level" sheet would be the same rows under a heading that claims to be
 *  a roll-up. SSN rides along on every level instead — see FREE_PRODUCT_DIMS. */
const levelsOf = (grain) => (Array.isArray(grain) ? grain : [])
  .map(resolveCol).filter(Boolean)
  .filter(c => c.side === 'product' && !/^PR_/.test(c.id) && !FREE_PRODUCT_DIMS.has(c.id))
  .map(c => ({ id: c.id, label: c.label }));

/* ── AUTO_MODEL_FIX — THE PLANNER'S OWN CHOICE OF REFERENCE, PER SEASON ──────
   The algo gives every reference its own REV_FIX. Which of them a maj-cat should
   actually be planned on is a judgement, and it is not the same judgement
   everywhere: a winter-heavy puja store reads last year's season, a low-winter
   non-puja store reads recent actuals, and both change by season. Nothing in the
   data decides that, so this column is where the planner says it.

       AUTO_MODEL_FIX = MAX(REV_FIX of the references ticked for this row)

   ── THE SHAPE OF A RULE ──
   One set of STORE columns for the whole configuration — whatever the planner
   groups stores by, typically winter band and puja status — then rules over it:

       keys  : ['ST_WINTER_GROUP', 'ST_PUJA_STAT']
       rules : [{ combos: [['W>60%','PUJA'], ['W>40%','PUJA']],
                  bySsn: { A: ['REF_1_…','REF_3_…'], W: ['REF_1_…'] } }]

   A rule names the combinations it covers and, per season, which references to
   take the MAX of. Several rules, so one band can read one reference and another
   band another — which is the whole reason this is not a single matrix.

   ── UNMATCHED ROWS ARE BLANK, NOT ZERO ──
   A CASE with no ELSE. A row no rule covers has not been decided yet, and a blank
   says so; a zero is indistinguishable from a maj-cat genuinely allocated
   nothing, which is a real and different answer.

   ── IT NEEDS THE COLUMNS IT KEYS ON ──
   Returns null unless every store key AND B_SSN are in the grain, and unless the
   algo actually ran for the references named — REV_FIX does not exist otherwise.
   A rule that cannot be evaluated emits no column rather than a wrong one.

   ── THE VALUES ARE BOUND, NEVER INTERPOLATED ──
   Combination values and season names arrive from the UI. Seasons are checked
   against SSN_DOMAIN and everything else is a bind, so what reaches the query is
   data. Same contract as the SSN filter and the band restriction. */
function autoModelFixExpr(cfg, keys, algByRef) {
  if (!cfg || !Array.isArray(cfg.rules) || !cfg.rules.length) return null;
  const keyIds = (Array.isArray(cfg.keys) ? cfg.keys : []).map(x => String(x).toUpperCase());
  if (!keyIds.length) return null;

  const grainIds = new Set(keys.map(k => k.id));
  if (!grainIds.has('B_SSN')) return null;
  if (!keyIds.every(k => grainIds.has(k))) return null;

  const binds = {};
  const whens = [];
  let n = 0;
  cfg.rules.forEach((rule, ri) => {
    const combos = (Array.isArray(rule.combos) ? rule.combos : [])
      .filter(c => Array.isArray(c) && c.length === keyIds.length);
    if (!combos.length) return;
    const comboSql = combos.map((c, ci) => `(${c.map((v, k) => {
      const b = `amf_k${ri}_${ci}_${k}`;
      binds[b] = (v === null || v === undefined) ? null : String(v);
      return `EQUAL_NULL(${sf.q(keyIds[k])}, @${b})`;
    }).join(' AND ')})`).join('\n                    OR ');

    for (const [ssnRaw, prefixes] of Object.entries(rule.bySsn || {})) {
      const ssn = String(ssnRaw).trim().toUpperCase();
      if (!D.SSN_DOMAIN.includes(ssn)) continue;
      /* ── EACH REFERENCE CARRIES ITS OWN WEIGHT ──────────────────────────────
         A planner does not always want a reference at face value: last year's
         season may be worth taking at 90% and recent actuals at 110%. So the tick
         carries a percentage and the MAX is over the WEIGHTED figures —

             MAX(REF_1_REV_FIX x 1.10, REF_3_REV_FIX x 0.90)

         which is a different answer from weighting the winner afterwards, and the
         one that is meant: the weight is part of what each reference is worth, so
         it has to be applied BEFORE they are compared.

         100 is the default and multiplies by exactly 1, so a rule nobody weights
         behaves as it did before this existed.

         NVL because GREATEST returns NULL if any argument is, and a reference
         that never joined a row is a zero there rather than an unknown. */
      const cols = (Array.isArray(prefixes) ? prefixes : [])
        .filter(p => p && algByRef.has(p.ref))
        .map((p, pi) => {
          const col = `NVL(${sf.q(`${p.ref}_REV_FIX`)}, 0)`;
          if (Number(p.pct) === 100) return col;
          const wb = `amf_w${n}_${pi}`;
          binds[wb] = Number(p.pct) / 100;
          return `(${col} * @${wb})`;
        });
      if (!cols.length) continue;
      const sb = `amf_s${n++}`;
      binds[sb] = ssn;
      const val = cols.length === 1 ? cols[0] : `GREATEST(${cols.join(', ')})`;
      whens.push(`WHEN (${comboSql})\n               AND EQUAL_NULL(${sf.q('B_SSN')}, @${sb}) THEN ${val}`);
    }
  });
  if (!whens.length) return null;
  return { sql: `CASE ${whens.join('\n          ')} END`, binds };
}

/* ── FINAL_MODEL_ROUNDOFF — AUTO_MODEL_FIX AS A PLANNABLE FIXTURE COUNT ───────
   Fixture Core's round-step ladder (space_plan_compute.py _roff_step) with one
   rung changed on request: below 0.125 rounds to the nearest 0.0625 instead of
   jumping to MIN_FIX. FLOOR(v / step + 0.5) * step is the same half-up rounding
   _roff_step uses, so a value on a rung boundary lands where Fixture Core's does.
   NULL stays NULL — a row no rule covers has nothing to round. */
const FINAL_MODEL_ROUNDOFF_TXT = '0 -> 0; < 0.125 -> nearest 0.0625; < 0.25 -> nearest 0.125; '
  + '< 0.5 -> nearest 0.25; < 3 -> nearest 0.5; >= 3 -> nearest 1';
const finalModelRoundoffSql = (v) => `CASE
             WHEN ${v} IS NULL  THEN NULL
             WHEN ${v} = 0      THEN 0
             WHEN ${v} < 0.125  THEN FLOOR(${v} / 0.0625 + 0.5) * 0.0625
             WHEN ${v} < 0.25   THEN FLOOR(${v} / 0.125  + 0.5) * 0.125
             WHEN ${v} < 0.5    THEN FLOOR(${v} / 0.25   + 0.5) * 0.25
             WHEN ${v} < 3      THEN FLOOR(${v} / 0.5    + 0.5) * 0.5
             ELSE FLOOR(${v} + 0.5) END`;

function baseModelSql({ grain, shape, refSlots, driver, filters, measureRefs, algo, autoModelFix }) {
  const asked = (Array.isArray(grain) ? grain : []).map(resolveCol).filter(Boolean);
  if (!asked.length) throw new Error('A grain is required — pick at least one column.');
  const cols = withRevDerived(asked);
  if (!shape || !shape.months.length) throw new Error('The period covers no months.');

  /* AN EMPTY LIST MEANS NONE; ONLY AN ABSENT ONE MEANS ALL. It used to mean all,
     which made "carry no reference blocks" impossible to ask for — the studio
     stopped offering the tick boxes and the sheet went on emitting all seven.
     `null`/`undefined` still defaults to the full set, so an API caller that says
     nothing gets what it always got. */
  const wanted = (refSlots == null ? REF_COLS.map(r => r[0]) : refSlots)
    .filter(s => REF_BY_SLOT[s]);
  const drv = REF_BY_SLOT[driver] ? driver : DEFAULT_DRIVER;
  /* ── NO REFERENCE FIX COLUMN — REMOVED ON REQUEST 2026-09-24 ───────────────
     The driver used to be forced onto the sheet because MODEL_FIX was allocated
     from it. MODEL_FIX is gone (AUTO_MODEL_FIX replaced it), so REF_REFERENCE_FIX
     no longer feeds any number here and is not emitted, even when asked for. The
     other reference blocks still come through when ticked. */
  const DROPPED_SLOTS = new Set(['REF_REFERENCE_FIX']);
  const slots = [...new Set(wanted)].filter(s => !DROPPED_SLOTS.has(s));

  const keys = cols.map((c, i) => ({ ...c, alias: c.id, sel: `${c.expr} AS ${sf.q(c.id)}`, ord: i }));

  const months = shape.months.map(m => `'${String(m).toUpperCase().replace(/[^A-Z]/g, '')}'`).join(', ');
  /* ── STORES THE MASTER HAS NEVER HEARD OF ARE EXCLUDED ────────────────────
     22 ST_CDs in the base have no row in SLV_DIM_STORE, so every store attribute
     is NULL for them and they formed a third group on every sheet — a blank
     beside PUJA and NON-PUJA, and a maj-cat row attached to no store.

     DROPPED, NOT LABELLED, and the check that makes this safe is that they carry
     ZERO on every reference and every measure in all 24 months the base holds —
     231,689 rows, not one of them a number. So this removes rows, never value: the
     totals are identical with and without them. If the store master is fixed and
     those stores start carrying data, they rejoin the sheet on their own, because
     the exclusion is the missing master row and nothing else. */
  const where = [
    `b.FY_YEAR = @fy`,
    `b.FY_MONTH IN (${months})`,
    `s.ST_CD IS NOT NULL`,
  ];
  /* A season filter is whitelisted the same way the band's is — it is the one
     filter a definition can carry, and it never arrives as SQL. */
  if (filters && Array.isArray(filters.ssn) && filters.ssn.length) {
    const safe = filters.ssn.map(x => String(x).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean);
    if (safe.length) where.push(`b.SSN IN (${safe.map(x => `'${x}'`).join(', ')})`);
  }

  /* Each block emits its fix and then the measures it was computed from, in that
     order, so a reader moves left to right from what the algo used to why. */
  const blockCols = [];
  for (const s of slots) {
    blockCols.push([s, REF_BY_SLOT[s][1]]);
    for (const m of measuresOf(s)) blockCols.push(m);
  }
  const refSelect = blockCols.map(([alias, col]) =>
    `SUM(NVL(b.${col}, 0)) AS ${sf.q(alias)}`).join(',\n             ');

  /* ── NO BUDGET ALLOCATION ─────────────────────────────────────────────────
     The sheet used to carry MODEL_FIX: each state's NAT_DIV_MODEL budget split
     across the grain by the driver's share. REMOVED ON REQUEST 2026-09-24 —
     AUTO_MODEL_FIX (the planner's rule-based choice of reference, below) takes its
     place and its name, and CONT_PCT is now that column's share of the sheet.
     `g` still groups per state first: N_STORES and N_MAJ_CAT are counted per state
     and summed/unioned up, which is unchanged. */
  const stateAlias = sf.q('_STATE');

  const gKeys = keys.map((k, i) => i + 2).join(', ');   // 1 is _STATE in the inner CTE
  const fKeys = keys.map((_, i) => i + 1).join(', ');

  /* The season filter applies to a reference too: the sheet is restricted to
     those seasons, so a comparison block that was not would be comparing a
     different population and would not reconcile against the rows beside it. */
  const ssnWhere = where.filter(w => w.startsWith('b.SSN IN'))
    .map(w => `\n                 AND ${w}`).join('');
  /* The same season list the sheet is filtered by, as values rather than as SQL:
     the KPI-sourced block spells the column p.SSN and the base-sourced one spells
     it b.SSN, so a ready-made fragment cannot serve both. */
  const ssnList = (filters && Array.isArray(filters.ssn))
    ? filters.ssn.map(x => String(x).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean)
    : [];
  const refCtes = [];
  const refBinds = {};
  const refsUsed = [];
  let refIdx = 0;
  for (const ref of (measureRefs || [])) {
    const built = measureRefCte(ref, refIdx, keys, ssnWhere, ssnList, months);
    /* A reference this GRAIN cannot serve is skipped, not approximated — see
       measureRefCte. Recorded from what was actually built rather than from the
       source list, so the run card cannot name a block that is not on the sheet. */
    if (!built) continue;
    refCtes.push(built);
    refsUsed.push(ref);
    Object.assign(refBinds, built.binds);
    refIdx++;
  }

  /* OFF UNLESS ASKED FOR. The algo adds thirteen columns PER REFERENCE, so
     turning it on by default would widen every sheet anyone has ever saved
     without them asking. `algo` is the run's own tick — see natModelRun.js. */
  const alg = algo ? algoLayers(refCtes, keys) : { layers: [], cols: [], byRef: new Map() };
  const algAlias = (i) => `alg${i}`;

  /* AFTER the algo, because it reads REV_FIX — the last thing the algo produces.
     Its own layer for the same reason the algo has layers: a column cannot read
     an alias declared beside it. */
  const amf = autoModelFixExpr(autoModelFix, keys, alg.byRef || new Map());
  const lastAlg = alg.layers.length ? algAlias(alg.layers.length - 1) : 'r';
  const stGroupKeys = keys.filter(k => k.side === 'store');
  const stGroupPartition = stGroupKeys.length
    ? `PARTITION BY ${stGroupKeys.map(k => sf.q(k.id)).join(', ')}` : '';

  /* ── PLAN BASE + BUDGET-ONLY ROWS ─────────────────────────────────────────
     The sheet's rows are the plan base's, and every reference is LEFT JOINed
     onto them — so a maj-cat the budget carries and the Gandola upload does not
     had its budget dropped at the join. MEASURED 2026-09-24: SLV_SALE_BGT holds
     474 maj-cats, the base 443; IBW_B_SUIT alone is 811,221 budget units with no
     plan row, M_HW_SWEATER_FS 735,678, M_LW_TEES_FS 640,385.

     So a grain combination a BGT block carries and `f` does not is ADDED, with
     every plan column 0 and ROW_SRC 'BGT ONLY'. The plan rows are untouched.
     What does move is anything computed over the finished sheet — a block's
     Cont% shares, the algo's peer-group sums, and AUTO_MODEL_FIX's CONT_PCT now
     include these rows.

     ONLY KEYS WITH A NUMBER. The budget is dense — every store x maj-cat, about
     two thirds of them zero — so a key is added only where the block has sale or
     display, never for a zero row.

     AT A COARSER GRAIN THIS ADDS NOTHING, and needs to: grouped by DIV, the
     missing maj-cat's budget already lands on its division's plan row. It only
     matters where the grain keeps MAJ_CAT (or anything else the plan lacks). */
  /* ── EVERY REFERENCE, NOT ONLY THE BUDGET ──
     A maj-cat missing from the Gandola upload is missing whatever the reference:
     IBW_B_SUIT has no plan row in any year, yet ₹47.8 lakh of Sep-2026 actuals
     and budget from Oct. So any block with a sale or stock number adds the key.
     'BGT ONLY' when the budget carries it, 'REF ONLY' when only actuals /
     last-year blocks do. REFERENCE (fix only) cannot add a row — it is read off
     the plan base itself. */
  const NUM_COLS = ['SAL_Q_AVG', 'SAL_V_AVG', 'STK_Q_AVG'];
  const addCtes = refCtes
    .map(r => ({ r, num: NUM_COLS.filter(c => (r.have || []).includes(c)),
                 bgt: (D.MEASURE_REF_BY_ID[r.source] || {}).from === 'salebgt' }))
    .filter(x => x.num.length);
  const keyList = keys.map(k => sf.q(k.id)).join(', ');
  const fCols = [...keys.map(k => sf.q(k.id)),
                 ...blockCols.map(([alias]) => sf.q(alias)),
                 'N_STORES', 'N_MAJ_CAT'];
  const rowSrc = sf.q('ROW_SRC');
  const mmJoin = minMaxJoin(keys, shape.months);
  const fxCte = !addCtes.length ? `
    , fx AS (SELECT f.*, 'PLAN' AS ${rowSrc} FROM f)` : `
    , bk0 AS (
      ${addCtes.map(({ r, num, bgt }) => `SELECT ${keyList}, ${bgt ? 1 : 0} AS ${sf.q('_BGT')} FROM ${r.alias}
       WHERE ${num.map(c => `NVL(${sf.q(c)}, 0) <> 0`).join(' OR ')}`).join('\n      UNION ALL\n      ')}
    ), bk AS (
      SELECT ${keyList}, MAX(${sf.q('_BGT')}) AS ${sf.q('_BGT')} FROM bk0 GROUP BY ${keyList}
    ), fx AS (
      SELECT ${fCols.join(', ')}, 'PLAN' AS ${rowSrc} FROM f
      UNION ALL
      SELECT ${keys.map(k => `bk.${sf.q(k.id)}`).join(', ')},
             ${blockCols.map(() => '0, ').join('')}0, 0, IFF(bk.${sf.q('_BGT')} = 1, 'BGT ONLY', 'REF ONLY')
        FROM bk
       WHERE NOT EXISTS (SELECT 1 FROM f
                          WHERE ${keys.map(k => `EQUAL_NULL(f.${sf.q(k.id)}, bk.${sf.q(k.id)})`).join('\n                            AND ')})
    )`;

  const sql = `
    WITH g AS (
      SELECT ${STATE_EXPR} AS ${stateAlias},
             ${keys.map(k => k.sel).join(',\n             ')},
             ${refSelect ? `${refSelect},` : '/* no reference-fix blocks */'}
             COUNT(DISTINCT b.ST_CD) AS N_STORES,
             /* Maj-cats cannot be SUMmed across states — the same maj-cat appears
                in every state — so the set is carried up and unioned once. */
             ARRAY_UNIQUE_AGG(b.MAJ_CAT) AS MAJ_CATS
        FROM ${T_BASE} b
        LEFT JOIN ${T_STORE}   s  ON s.ST_CD = b.ST_CD
        LEFT JOIN ${T_ALIAS}   al ON al.IS_ACTIVE AND UPPER(TRIM(al.STATE_RAW)) = UPPER(TRIM(s.STATE))
        ${PRODUCT_JOIN} ${T_PRODUCT} p  ON p.MAJ_CAT = b.MAJ_CAT
       WHERE ${where.join('\n         AND ')}
       GROUP BY 1, ${gKeys}
    ), f AS (
      SELECT ${keys.map(k => sf.q(k.id)).join(', ')},
             ${blockCols.map(([alias]) => `SUM(${sf.q(alias)}) AS ${sf.q(alias)},`).join('\n             ')}
             SUM(N_STORES)                        AS N_STORES,
             ARRAY_SIZE(ARRAY_UNION_AGG(MAJ_CATS)) AS N_MAJ_CAT
        FROM g
       GROUP BY ${fKeys}
    )${refCtes.map(r => `,\n    ${r.cte}`).join('')}${fxCte}
    /* THE SHEET IS FINISHED BEFORE THE REFERENCES ARE JOINED. f is already one
       row per grain combination, so each reference CTE -- also one row per
       combination -- joins 1:1 and cannot change the row count or any number
       above it. Joining before the GROUP BY would have meant aggregating the
       reference too, and a comparison block that moves when the grain moves is
       not a comparison. */
    , r AS (
      SELECT f.*${refCtes.map(r => [...r.cols, ...r.sheet].map(([alias, expr]) =>
               `,\n             ${expr} AS ${sf.q(alias)}`).join('')).join('')}
        FROM fx f${refCtes.map(r => r.join).join('')}
    )${alg.layers.map((sel, i) => `
    /* AUTO-FIX algo, layer ${i + 1} of ${alg.layers.length}. */
    , ${algAlias(i)} AS (
      SELECT ${i === 0 ? 'r' : algAlias(i - 1)}.*,
             ${sel.join(',\n             ')}
        FROM ${i === 0 ? 'r' : algAlias(i - 1)}
    )`).join('')}
    /* AUTO_MODEL_FIX in the place MODEL_FIX had, always emitted: blank on every row
       when no rule is set (or the grain cannot key the rules), so the column is
       there to be decided rather than missing. CONT_PCT is its share of the sheet;
       a blank row is neither counted nor given a share. */
    /* CONT_PCT is the row's share WITHIN ITS STORE GROUP — the store-side grain
       columns (e.g. ST_WINTER_GROUP), the same peer group the AUTO-FIX algo uses —
       so it adds to 1 inside each group. No store column in the grain: the whole
       sheet is one group. */
    , amf AS (
      SELECT ${lastAlg}.*,
             ${amf ? amf.sql : 'CAST(NULL AS FLOAT)'} AS ${sf.q('AUTO_MODEL_FIX')}
        FROM ${lastAlg}
    )
    SELECT amf.*,
           ${finalModelRoundoffSql(sf.q('AUTO_MODEL_FIX'))} AS ${sf.q('FINAL_MODEL_ROUNDOFF')},
           DIV0(${sf.q('AUTO_MODEL_FIX')}, SUM(${sf.q('AUTO_MODEL_FIX')}) OVER (${stGroupPartition})) AS CONT_PCT,
           ${BLANK_COLS.map(c => (mmJoin && MINMAX_COLS[c]
             ? `CAST(mm.${MINMAX_COLS[c]} AS FLOAT) AS ${sf.q(c)}`
             : `CAST(NULL AS FLOAT) AS ${sf.q(c)}`)).join(', ')}
      FROM amf${mmJoin || ''}
     ORDER BY ${fKeys}`;

  /* The grain columns, with the four blank planner columns spliced in after the
     winter group — or after the last grain column when there is no winter group. */
  const keyCols = keys.map(k => [k.alias, k.expr]);
  const blankAt = keyCols.findIndex(([a]) => a === BLANK_AFTER);
  keyCols.splice(blankAt >= 0 ? blankAt + 1 : keyCols.length, 0,
    ...BLANK_COLS.map(c => [c, MINMAX_COLS[c] ? `SLV_SP_NAT_MODEL.${MINMAX_COLS[c]} by month x maj-cat x group` : 'blank — for the planner to fill in']));

  const cols_out = [
    ...keyCols,
    ...blockCols.map(([alias, col]) => [alias, `SUM(${col})`]),
    ['N_STORES', 'SUM of distinct stores per state'],
    /* N_STATES is deliberately absent — see natModelDefs.js's modelColumns. */
    ['N_MAJ_CAT', 'distinct maj-cats covered'],
    ['AUTO_MODEL_FIX',
      'MAX of the REV_FIX of the references chosen for this row\'s store combination and season'],
    ['FINAL_MODEL_ROUNDOFF', 'AUTO_MODEL_FIX on the round-step ladder'],
    ['CONT_PCT', 'AUTO_MODEL_FIX over its store group\'s total'],
    ['ROW_SRC', "PLAN (a plan-base row), BGT ONLY / REF ONLY (reference data with no plan row)"],
    /* ── ONE REFERENCE AT A TIME, MEASURES THEN ITS OWN ALGO ─────────────────
       REF_1's twelve columns, then REF_1's thirteen algo columns, then REF_2's
       twelve, and so on — which is the workbook's own layout (its REF_1 block
       runs N..Y and its algo Z..AL, before REF_2 starts at AM).

       THE ALGO BELONGS TO ITS REFERENCE, so it reads beside it. Emitting all the
       measures first and all the algo afterwards put AUTO_FIX four hundred
       columns away from the ST_COUNT it divides by, and made a three-reference
       sheet six blocks to scroll between instead of three to read in place. */
    ...refCtes.flatMap(r => [
      ...[...r.cols, ...r.sheet].map(([alias]) =>
        [alias, 'measure reference, averaged over its own months']),
      ...(alg.byRef.get(r.prefix) || []).map(([alias, suffix]) =>
        [alias, `AUTO-FIX algo: ${suffix}`]),
    ]),
  ];

  return {
    /* Shared sources hoisted into CTEs computed once — see hoistSharedSources. */
    sql: hoistSharedSources(sql, months),
    binds: { fy: shape.fyYear, ...refBinds, ...(amf ? amf.binds : {}) },
    /* What was actually carried. A source this grain cannot serve is absent here
       as well as from the sheet, so the run card cannot name a block that is not
       on it. */
    measureRefs: refsUsed,
    cols: cols_out,
    grain: keys.map(k => k.id),
    /* What the sheet actually carried, so the docs describe THIS sheet rather than
       what was asked for: slots may have been filtered, and the driver is always
       emitted whether or not it was ticked. */
    slots,
    months: shape.months,
    /* Always the state: it is where NAT_DIV_MODEL is defined, so it is the only
       level with a budget to divide. Reported so a sheet can say so. */
    budgetKey: 'STATE',
    budget: shape.budget,
    driver: drv,
    /* WHAT THE ALGO ACTUALLY DID, not what was ticked. It is off by default, and
       when on it still emits nothing for a reference whose source cannot reach
       AUTO_FIX — so `algo: true` with no columns is a real and reportable state,
       and the run card says so rather than naming a block that is not there. */
    algo: !!algo,
    algoCols: alg.cols.map(([alias]) => alias),
    /* Reported from what was BUILT, so a configuration this grain cannot key on
       — no SSN, or a store column that was not picked — is visibly absent rather
       than silently ignored. */
    autoModelFix: !!amf,
  };
}

/* ── WHAT EVERY COLUMN IS, AND HOW EACH CELL GOT ITS NUMBER ──────────────────
   Returned per alias as { formula, note, group }. The grid shows `formula` on the
   header AND on each cell — on a cell it substitutes that row's own values into
   the formula first, which is why every formula below is written in terms of
   OTHER COLUMNS OF THE SAME ROW wherever it can be. "SUM(LW_AUTO_CONTRIBUTION_FIX)
   over N_STORES stores" becomes "…over 378 stores" when you hover it.

   GENERATED FROM THE SAME STRUCTURES THAT BUILD THE SQL — REF_COLS, measuresOf(),
   the grain registry — rather than written out a second time. A hand-kept list
   would drift from the query the moment a block was added, and a formula that
   lies is worse than no formula. */
/* ── WHAT EACH ALGO COLUMN IS ────────────────────────────────────────────────
   Keyed by bare suffix and prefixed per reference by the caller, so thirteen
   entries document however many blocks are on the sheet. Written in terms of
   OTHER COLUMNS OF THE SAME ROW wherever possible, because the grid substitutes
   this row's values into `formula` when you hover a cell. */
const ALGO_DOCS = {
  AVG_FIX: { label: 'per-store fix',
    formula: 'FIX / ST_COUNT',
    note: 'The block\'s fixture count over the stores that actually traded. ST_COUNT '
        + 'counts, per STORE COMBINATION (the store-side grain columns only — never '
        + 'MAJ_CAT or any other product column), the stores whose total sale value over '
        + 'the reference\'s own window was above zero. Every maj-cat row of a store group '
        + 'carries the same count, so this is a fix per trading store of the group.' },
  AVG_AREA_PER_ST: { label: 'per-store area',
    formula: 'REV_AREA / ST_COUNT',
    note: 'Square feet this block occupies in a store that carries it. The denominator of '
        + 'both intensity columns.' },
  AVG_SALE_V: { label: 'per-store sale',
    formula: 'SAL_V_AVG / ST_COUNT',
    note: 'Sale value per trading store, over the reference\'s months.' },
  AVG_GM_V: { label: 'per-store margin',
    formula: 'GM_V_AVG / ST_COUNT',
    note: 'Gross margin per trading store, over the reference\'s months.' },
  GM_I_PSF: { label: 'GM per sq ft / day',
    formula: `(AVG_GM_V / ${D.ALGO_DAYS}) / GREATEST(1, AVG_AREA_PER_ST)`,
    note: 'Margin density: what a square foot of this block earns in a day. GREATEST(1, ...) '
        + 'floors the area so a row holding less than a square foot cannot divide a real '
        + 'margin into a meaningless number. The peer group\'s version is not floored — it '
        + 'sums many rows and never needs it.' },
  SEG_GM_I_PSF: { label: 'peer-group GM per sq ft / day',
    formula: `(SUM(AVG_GM_V) / ${D.ALGO_DAYS}) / SUM(AVG_AREA_PER_ST) over the peer group`,
    note: 'The same density for the whole peer group — every store-side grain column on this '
        + 'sheet. Totals first, then the ratio: an average of ratios would weight a tiny row '
        + 'like a large one.' },
  SALE_I_PSF: { label: 'sale per sq ft / day',
    formula: `(AVG_SALE_V / ${D.ALGO_DAYS}) / GREATEST(1, AVG_AREA_PER_ST)`,
    note: 'Sale density, the sale-side mirror of GM_I_PSF.' },
  SEG_SALE_I_PSF: { label: 'peer-group sale per sq ft / day',
    formula: `(SUM(AVG_SALE_V) / ${D.ALGO_DAYS}) / SUM(AVG_AREA_PER_ST) over the peer group`,
    note: 'Sale density for the peer group.' },
  GM_I_PCT: { label: 'GM index',
    formula: 'GM_I_PSF / SEG_GM_I_PSF',
    note: 'THIS ROW AGAINST ITS PEERS. 1.0 is exactly the group\'s margin density; 2.0 earns '
        + 'twice what its group earns from the same square foot. It is what re-cuts the fix.' },
  SALE_I_PCT: { label: 'sale index',
    formula: 'SALE_I_PSF / SEG_SALE_I_PSF',
    note: 'The sale-side index. CARRIED, NOT CONSUMED — AUTO_FIX is cut on margin, not on '
        + 'sale. It is here because a row that indexes high on sale and low on margin is '
        + 'the one worth arguing about.' },
  AUTO_FIX: { label: 'AUTO-FIX',
    formula: 'GREATEST(AVG_FIX x GM_I_PCT, 0)',
    note: 'THE ALLOCATION. The per-store fix re-cut by how hard this block works its space. '
        + 'Floored at zero, not at the current fix: a block earning negative margin gives a '
        + 'negative index, and "give it nothing" is a real answer where "give it less than '
        + 'nothing" is not.' },
  AUTO_FIX_CONT_PCT: { label: 'AUTO-FIX CONT%',
    formula: 'AUTO_FIX / SUM(AUTO_FIX) over the peer group within REV_DIV',
    note: 'This row\'s share of its own contribution group, so the column adds to 1 within '
        + 'each one. The group is every store-side grain column plus REV_DIV.' },
  REV_FIX: { label: 'REV-FIX',
    formula: 'AUTO_FIX',
    note: 'The revised fix — the number a planner overrides. Equal to AUTO_FIX until someone '
        + 'changes it, and its own column for exactly that reason.' },
};

function baseDocs({ grain, slots, driver, shape, months, measureRefs, algo }) {
  const docs = {};
  const mths = (months || (shape && shape.months) || []).join(', ');
  const budget = shape ? shape.budget : 500;

  /* THE SAME LIST THE QUERY KEYS ON, derived columns included — documenting the
     asked-for grain would leave REV_DIV and REV_SUB_DIV on the sheet with no
     formula card, which is the one thing this function exists to prevent. */
  const grainCols = withRevDerived((grain || []).map(resolveCol).filter(Boolean));
  for (const c of grainCols) {
    const id = c.id;
    /* A WHOLE SENTENCE, not a fragment pushed into "Read from ___". The derived
       columns needed to say they are NOT read from anywhere, and slotting that
       into the same template produced "Read from DERIVED from SEG and DIV" on
       every REV_DIV and REV_SUB_DIV card. */
    const origin = (id === 'REV_DIV' || id === 'REV_SUB_DIV')
      ? 'Derived from SEG and DIV rather than read — no master carries it, so the '
        + 'formula above is the whole of it.'
      : id.startsWith('ST_') ? `Read from SLV_DIM_STORE.${id.slice(3)}, joined on ST_CD.`
      : id.startsWith('PR_') ? `Read from SLV_DIM_PRODUCT.${id.slice(3)}, joined on MAJ_CAT.`
      : id === 'B_STATE'     ? 'The store\'s own state, spelled through SLV_STATE_ALIAS.'
      : id === 'B_SSN'       ? (USE_GANDOLA_BASE ? `Read from ${T_BASE_NAME} (SSN).`
                                                 : 'Read from SLV_DIM_PRODUCT.SSN, joined on MAJ_CAT.')
                             + ' Every maj-cat carries exactly one season, so MAJ_CAT implies it '
                             + 'and it is added for you.'
      : `Read from ${T_BASE_NAME} (${id.slice(2)}).`;
    docs[id] = {
      group: 'GRAIN',
      formula: c.expr,
      source: (id === 'REV_DIV' || id === 'REV_SUB_DIV') ? 'Derived'
        : id.startsWith('ST_') ? 'SLV_DIM_STORE'
        : id.startsWith('PR_') || id === 'B_SSN' && !USE_GANDOLA_BASE ? 'SLV_DIM_PRODUCT'
        : id === 'B_STATE' ? 'SLV_DIM_STORE + SLV_STATE_ALIAS' : T_BASE_NAME,
      note: `A key column: the sheet is grouped by exactly these. ${origin} `
          + 'Stores with no row in the store master are excluded from every sheet — they '
          + 'carry zero on every reference in all 24 months, so no number changes.',
    };
  }

  for (const s of slots || []) {
    const block = REF_BY_SLOT[s];
    if (!block) continue;
    const isDriver = s === driver;
    /* On the budget base only REFERENCE carries a value: the six algo prefixes were
       pre-computed into the Gandola upload and are written as 0 (see bgtBaseSql). */
    const holds = USE_GANDOLA_BASE ? ''
      : s === 'REF_REFERENCE_FIX'
        ? ' On the budget base this is the budget\'s SALE V in ₹ (SLV_SALE_BGT.SALE_V x '
          + `${D.BGT_V_SCALE.toLocaleString('en-IN')}).`
        : ' 0 on every row of the budget base — it existed only in the Gandola upload. '
          + 'Use the ACT / LYSP / LW / LW4 / BGT references, which read their own tables.';
    docs[s] = {
      group: 'REFERENCE',
      formula: `SUM(${block[1]}) over N_STORES stores x ${mths}`,
      source: T_BASE_NAME,
      note: (isDriver
        ? 'THE DRIVER of this sheet: the allocation splits each state\'s budget in '
          + 'proportion to this column. Every other reference block is carried for '
          + 'comparison and changes no number.'
        : 'One reference block, carried for comparison. Switch the driver to allocate '
          + 'on it instead.') + holds,
    };
    for (const [alias, col] of measuresOf(s)) {
      docs[alias] = {
        group: block[2],
        formula: `SUM(${col}) over N_STORES stores x ${mths}`,
        note: `What ${block[2]} was computed from. Summed across stores and across the `
            + 'months the period covers, so a period figure is the sum of its months.',
      };
    }
  }

  docs.N_STORES  = { group: 'COVERAGE', formula: 'COUNT(DISTINCT ST_CD) per state, summed',
    note: 'How many stores stand behind this row. Summed across states rather than '
        + 'counted once, because a store belongs to exactly one state.' };
  /* No N_STATES doc, because there is no N_STATES column — see baseModelSql. */
  docs.N_MAJ_CAT = { group: 'COVERAGE', formula: 'COUNT(DISTINCT MAJ_CAT)',
    note: 'How many maj-cats this row covers. Unioned across states, not summed — the '
        + 'same maj-cat appears in every state.' };
  docs.ROW_SRC = { group: 'COVERAGE', formula: "'PLAN', 'BGT ONLY' or 'REF ONLY'",
    source: 'Computed',
    note: USE_GANDOLA_BASE
      ? 'PLAN: the row comes from the plan base. BGT ONLY / REF ONLY: the plan base (the '
        + 'Gandola upload) has no row for this combination, but the budget (BGT ONLY) or '
        + 'another reference with sale or stock (REF ONLY) does, so it was added to show '
        + 'those numbers — every plan column on it is 0. Add the maj-cat to the Gandola '
        + 'upload to give it a real plan row.'
      : 'PLAN: the sale budget has a sale Q or V for this store x maj-cat x month, so the '
        + 'row is part of the plan base. BGT ONLY: only the BGT reference carries it (an '
        + 'initial display Q with no budget sale). REF ONLY: only another reference has '
        + 'sale or stock for it. Either way every plan column is 0 — the row is there to '
        + 'show those numbers. Budget the maj-cat to give it a real plan row.' };

  for (const c of BLANK_COLS) {
    if (MINMAX_COLS[c]) {
      docs[c] = { group: 'DECIDED', formula: `SLV_SP_NAT_MODEL.${MINMAX_COLS[c]}`,
        source: 'AKS_SILVER.SLV_SP_NAT_MODEL',
        note: `${c} fix from the Space Plan NAT model, matched on MONTH x MAJ_CAT x the group `
            + 'its period is keyed on (winter group for NOV-JAN, winter group + puja for OCT, '
            + 'state for FEB-JUN, ALL for JUL-SEP). Blank when the grain lacks MAJ_CAT or that '
            + 'group column, or the table has no row for it.' };
      continue;
    }
    docs[c] = { group: 'DECIDED', formula: 'blank',
      note: `${c.replace('_', ' ')} — an empty column for the planner to fill in. Nothing `
          + 'computes it yet; every cell is blank. It sits right after WINTER GROUP.' };
  }

  /* Always documented: the column is always on the sheet now (it replaced
     MODEL_FIX), blank until the algo runs and a rule covers the row. */
  docs.AUTO_MODEL_FIX = {
    group: 'DECIDED',
    formula: 'MAX(<reference>_REV_FIX x its percentage) over the references ticked '
           + 'for this row\'s store combination and season',
    note: 'THE MODEL\'S FIX — it replaced MODEL_FIX (the state-budget allocation), which is '
        + 'no longer computed. Every reference has its own REV_FIX; which one a store group '
        + 'is planned on — and it differs by season — is a judgement the data cannot make. '
        + 'Configured in the Studio under the references, per (store combination, season), '
        + 'each reference taken at its own percentage. The percentage is applied BEFORE the '
        + 'MAX compares them, because the weight is what decides which one wins. A row no '
        + 'rule covers is BLANK, not zero: "not decided" and "allocated nothing" are '
        + 'different answers. Blank on every row when the algo is off or no rule is set.',
  };

  docs.FINAL_MODEL_ROUNDOFF = {
    group: 'DECIDED',
    formula: FINAL_MODEL_ROUNDOFF_TXT,
    note: 'AUTO_MODEL_FIX rounded to a plannable fixture count, on the same step ladder '
        + 'Fixture Core uses for FINAL ALGO FIX (ROFF) except the lowest rung: below 0.125 '
        + 'rounds to the nearest 0.0625 rather than to MIN_FIX. Halves round up. Blank '
        + 'where AUTO_MODEL_FIX is blank.',
  };

  const stGroup = grainCols.filter(c => c.side === 'store');
  const stGroupLabel = stGroup.length ? stGroup.map(c => c.label).join(' × ') : 'the whole sheet';
  docs.CONT_PCT = {
    group: 'DECIDED',
    formula: `AUTO_MODEL_FIX / SUM(AUTO_MODEL_FIX) within the same ${stGroupLabel}`,
    note: 'This row\'s share of its STORE GROUP\'s AUTO_MODEL_FIX — the store-side grain '
        + `columns (${stGroupLabel}), the same peer group the AUTO-FIX algo uses — so it adds `
        + 'to 1 inside each group. With no store column in the grain the whole sheet is one '
        + 'group. A row with a blank AUTO_MODEL_FIX has a blank share and is not in the total.',
  };

  /* ── THE AUTO-FIX BLOCK, ONE SET PER REFERENCE ─────────────────────────────
     Only for references whose source can actually reach AUTO_FIX, and only when
     the algo was asked for — a doc entry for a column the run will not emit is
     the "where did my column go" question this file exists to avoid. */
  if (algo) {
    const store = grainCols.filter(c => c.side === 'store');
    const peer = store.length ? store.map(c => c.label).join(' × ') : 'the whole sheet';
    for (const ref of (measureRefs || [])) {
      const suffixes = D.measureRefAlgoCols(ref.source, ['ST_COUNT']);
      for (const s of suffixes) {
        const d = ALGO_DOCS[s];
        if (!d) continue;
        docs[`${ref.refPrefix}_${s}`] = {
          group: 'AUTO-FIX',
          formula: d.formula.replace(/\b(FIX|REV_AREA|SAL_V_AVG|GM_V_AVG|ST_COUNT|AVG_[A-Z_]+|GM_I_PSF|SEG_GM_I_PSF|SALE_I_PSF|SEG_SALE_I_PSF|GM_I_PCT|AUTO_FIX)\b/g,
            m => `${ref.refPrefix}_${m}`),
          note: `${d.note} Computed on the ${ref.refName} reference; the peer group is `
              + `${peer}.`,
        };
      }
    }
  }
  return docs;
}

module.exports = {
  baseModelSql, periodShape, adhocShape, resolveCol, leadingStoreCol, measuresOf, BLOCK_MEASURES, baseDocs,
  BASE_COLS, REF_COLS, REF_BY_SLOT, DEFAULT_DRIVER,
  grainForLevel, levelsOf, withRevDerived,
  T_BASE, T_BASE_NAME, T_STORE, T_PRODUCT, T_ALIAS, STATE_EXPR,
};
