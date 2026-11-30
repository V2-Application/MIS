'use strict';
/* ============================================================================
   akash/natModelMasterDims.js — MASTER COLUMNS AS MODEL DIMENSIONS
   ----------------------------------------------------------------------------
   WHAT THIS IS FOR. A planner adds a column to the store master or the product
   master and expects to build a NAT model on it — "group my model by climate
   zone", "by book-fold category" — without anyone shipping code. The workbook's
   PUJA / NON-PUJA and WINTER were never a fixed vocabulary; they were the first
   instances of that idea. So both sides of the grain picker are DISCOVERED from
   the masters rather than listed in natModelDefs.js.

   ══ ONE TEST, TWO KEYS ══
   The NAT plane is one row per (PERIOD, STATE, MAJ_CAT, SSN) and the allocation
   is DEFINED at STATE x MAJ_CAT. A master column can key a row only if it is a
   SINGLE VALUE PER THAT SIDE'S KEY — per STATE for the store master, per MAJ_CAT
   for the product master. Then grouping by it moves whole states or whole
   maj-cats: a roll-up, and the plane's additive measures still sum to the same
   totals. Anything else would have to SPLIT an allocated fix in a proportion the
   model does not state, which is a second allocation rather than a GROUP BY.

   THE TWO SIDES FAIL DIFFERENTLY, AND THAT IS THE INTERESTING PART.

     STORE. The master is keyed on ST_CD, so its columns are per STORE and a state
     holds many stores. Most columns therefore vary INSIDE a state and are refused:
     measured over 30 states, WINTER_GROUP differs inside 15 of them, PUJA_STAT 6,
     CLUSTER 25, APF 27. Only attributes that happen to be constant across a whole
     state survive.

     PRODUCT. The master is keyed on MAJ_CAT — which IS half the plane's key — so a
     product attribute is one value per maj-cat by construction. The test is
     expected to pass, and it is run anyway: the table is MERGEd from a file
     (db-scripts/202) and a duplicate maj-cat row would break the assumption
     silently, turning MAX() from "the value" into "the bigger of two".

   SO AMBIGUOUS COLUMNS ARE OFFERED AND REFUSED, NOT HIDDEN. A column that is
   simply absent from the picker reads as a bug in the page. One that is there,
   greyed, saying "differs inside 15 of 30 states" tells the planner what the data
   would have to look like for it to work — which is the actual answer.

   THE PROBE IS THREE SMALL QUERIES PER SIDE over tables of a few hundred rows,
   cached for TTL_MS. It re-runs when a master changes shape, which is exactly
   when it should.
   ========================================================================== */

const sf = require('../../db/snowflake');
const D  = require('./natModelDefs');

/* ── WHERE THE MODEL ALREADY ANSWERS THE SAME QUESTION ───────────────────────
   A refusal that only says no is half an answer. The two columns a planner
   reaches for first — winter and puja — are things the MODEL already carries,
   worked out at a grain the allocation supports, so the refusal hands them over
   rather than leaving someone to discover them.

   THESE ARE POINTERS, NOT ARITHMETIC. Nothing here changes a number or decides a
   split; each is a sentence appended to a message. A column with no entry gets
   the generic refusal, which is why a column added tomorrow needs nothing here. */
const EQUIVALENTS = {
  WINTER_GROUP: 'The model has its own winter grouping and it IS selectable: the '
    + '"Winter group" column on this row (STATE GRP W CONT%, one band per state). It '
    + 'disagrees with this per-store column inside 15 states, and it is the one the '
    + 'workbook allocates on.',
  PUJA_STAT: 'Puja is a BAND here, not a grain: pick "PUJA / NON-PUJA" above and every '
    + 'state is reported as <STATE>-PUJA and <STATE>-NON PUJA side by side, both totalling '
    + '500. That is the split the model defines, rather than one derived from store counts.',
};

/* ── THE TWO MASTERS ─────────────────────────────────────────────────────────
   `skip` is short and every entry has a reason, because the whole point is that
   the DATA decides. Nothing is excluded for being uninteresting — only for being
   the key itself (offering it twice is noise), an identity finer than the key
   (which the test would reject anyway, with a confusing message), or load
   metadata rather than an attribute of the thing. */
const SOURCES = [
  {
    side: 'store',
    table: `${sf.SCHEMA.SILVER}.SLV_DIM_STORE`,
    key: 'STATE',
    keyLabel: 'state',
    idPrefix: 'ST_',
    // ST_CD / ST_NM and the REF_ST_* pair are STORES, below the key by definition.
    skip: new Set(['ST_CD', 'ST_NM', 'STATE', 'REF_ST_CD', 'REF_ST_NM', 'UPDATED_AT']),
    rollup: 'so grouping by it rolls whole states up and every state still totals 500',
    splitWarning: 'grouping by it would have to SPLIT a state\'s allocation between groups',
  },
  {
    side: 'product',
    table: `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`,
    key: 'MAJ_CAT',
    keyLabel: 'maj-cat',
    idPrefix: 'PR_',
    /* The hierarchy columns are already grain columns off the PLANE, and the plane
       is the authority on them — 332 wired the product master in as attributes, not
       as a second copy of the hierarchy. Offering SEG twice, once from each table,
       would be two chips that can disagree. */
    skip: new Set(['MAJ_CAT', 'SEG', 'DIV', 'SUB_DIV', 'SSN', 'CREATED_AT', 'UPDATED_AT']),
    rollup: 'so grouping by it rolls whole maj-cats up and their fixes simply sum',
    splitWarning: 'grouping by it would have to SPLIT a maj-cat\'s allocated fix between groups',
  },
];

const TTL_MS = 10 * 60 * 1000;
let cache = { at: 0, dims: null, error: null };
let inflight = null;

const isIdent = (s) => /^[A-Z0-9_]+$/.test(s);
/* The id is prefixed so a master column can never shadow a plane column: the
   store master could grow a SEG tomorrow and it would not silently become the
   product hierarchy's SEG. */
const idOf    = (src, col) => `${src.idPrefix}${col}`;
const labelOf = (col) => col.replace(/_/g, ' ');

/** Discover, probe and classify one master. Returns EVERY candidate, clean or not. */
async function probeSource(src) {
  /* RESERVED MEANS THE PLANE'S OWN COLUMNS, NOT EVERYTHING REGISTERED. This read
     GRAIN_BY_ID once, which was a time bomb: the FIRST probe registered the clean
     columns, so the SECOND probe — ten minutes later, when the cache expired —
     found them already registered, excluded them from its own candidate list,
     discovered nothing, and deregistered the lot. The picker showed six usable
     store columns and then silently showed none.

     A discovered column must be re-discoverable. Only the static plane columns are
     off limits, and `dynamic` is exactly what tells them apart. */
  const reserved = new Set(D.GRAIN_COLS.filter(c => !c.dynamic).map(c => c.id));
  const bare = src.table.split('.').slice(-2);
  const cols = (await sf.columnsOf(bare[0], bare[1]))
    .map(r => String(r.COLUMN_NAME || '').toUpperCase())
    .filter(c => isIdent(c) && !src.skip.has(c) && !reserved.has(idOf(src, c)));
  if (!cols.length) return [];

  /* ONE PASS PER KEY, then one aggregate over the keys. Written as a generated
     select list rather than a query per column: forty columns is forty table
     scans otherwise, for a question that is one scan wide. */
  const perKey = cols.map((c, i) => `COUNT(DISTINCT ${sf.q(c)}) AS N_${i}`).join(',\n           ');
  const rollup = cols.map((_, i) =>
    `SUM(IFF(N_${i} > 1, 1, 0)) AS AMB_${i}, SUM(IFF(N_${i} = 0, 1, 0)) AS NUL_${i}`).join(',\n         ');
  const shape = await sf.queryOne(`
    SELECT COUNT(*) AS KEYS,
           ${rollup}
      FROM (SELECT ${sf.q(src.key)} AS K,
                   ${perKey}
              FROM ${src.table}
             WHERE ${sf.q(src.key)} IS NOT NULL AND TRIM(${sf.q(src.key)}) <> ''
             GROUP BY 1)`);

  const spread = await sf.queryOne(`
    SELECT ${cols.map((c, i) => `COUNT(DISTINCT ${sf.q(c)}) AS D_${i}`).join(', ')}
      FROM ${src.table}`);

  const keys = Number(shape?.KEYS || 0);

  /* ── HOW THIN WOULD THE MODEL BE? ─────────────────────────────────────────
     Passing the test makes a column CORRECT to group by. It does not make it
     worth grouping by, and the two were being presented as the same thing. BIHU
     is one value per state because the festival is confined to one state — so a
     model keyed on it has two rows and one of them is Assam. A planner should see
     that on the chip rather than discover it in the sheet. Measured only for the
     columns that passed, in one round trip. */
  const passed = cols.map((c, i) => ({ c, i })).filter(({ i }) =>
    Number(spread?.[`D_${i}`] || 0) > 0 && Number(shape?.[`AMB_${i}`] || 0) === 0);
  const biggest = {};
  if (passed.length) {
    const rows = await sf.query(passed.map(({ c }) => `
      SELECT '${c}' AS COL, MAX(N) AS BIGGEST FROM (
        SELECT COUNT(DISTINCT ${sf.q(src.key)}) AS N FROM ${src.table}
         WHERE ${sf.q(src.key)} IS NOT NULL AND TRIM(${sf.q(src.key)}) <> ''
           AND ${sf.q(c)} IS NOT NULL
         GROUP BY ${sf.q(c)})`).join('\n      UNION ALL'));
    for (const r of rows) biggest[r.COL] = Number(r.BIGGEST || 0);
  }

  return cols.map((col, i) => {
    const ambiguous = Number(shape?.[`AMB_${i}`] || 0);
    const emptyIn   = Number(shape?.[`NUL_${i}`] || 0);
    const values    = Number(spread?.[`D_${i}`] || 0);
    const top       = Number(biggest[col] || 0);

    /* THREE OUTCOMES, AND THE REASON IS PART OF THE ANSWER. A column refused for
       being empty and one refused for cutting across a key need different things
       done to them — load it, versus agree a split rule — so they cannot share a
       sentence. An early version said "0 of 30 states hold more than one value"
       about a column that held nothing at all, which is true and useless. */
    let reason, note;
    if (values === 0) {
      reason = 'empty';
      note = `Every row of the ${src.side} master is empty for this column, so there is `
           + 'nothing to group by. It becomes selectable on its own once the column is loaded.';
    } else if (ambiguous > 0) {
      reason = `varies-inside-a-${src.keyLabel}`;
      note = `Not usable as a grain: ${ambiguous} of ${keys} ${src.keyLabel}s hold more than `
           + `one value, so ${src.splitWarning} — a proportion the model does not state. It `
           + 'needs a split rule to be agreed before it can key a row.'
           + (EQUIVALENTS[col] ? ` ${EQUIVALENTS[col]}` : '');
    } else {
      reason = 'ok';
      note = `From the ${src.side} master. One value per ${src.keyLabel} (${values} across `
           + `${keys} ${src.keyLabel}s), ${src.rollup}.`
           /* THE SHAPE OF THE MODEL IT WOULD MAKE, said plainly. A column that is
              correct but lopsided is the commonest way this list misleads: it looks
              like a dimension and behaves like a label. */
           + (values === 1
               ? ` Every ${src.keyLabel} carries the SAME value, so a model grouped on it `
                 + 'has exactly one row per level.'
               : top && keys && top >= keys - 2
                 ? ` Lopsided: ${top} of ${keys} ${src.keyLabel}s share one value, so this `
                   + `splits off ${keys - top} rather than grouping them.`
                 /* A CONTINUOUS MEASURE PASSES THIS TEST AND IS STILL THE WRONG
                    CHOICE. ASP is one value per maj-cat by construction, so nothing
                    refuses it — but it holds 378 distinct values across 474 maj-cats,
                    which is a price list, not a grouping. Grouping on it emits a row
                    per rupee value. Said here rather than blocked, because a rounded
                    band of it (ACC_DENSITY, 35 groups) is a perfectly good dimension
                    and no rule here can tell which is which. */
                 : values > Math.max(25, keys / 8)
                   ? ` ${values} distinct values across ${keys} ${src.keyLabel}s — close to `
                     + 'one row per ' + src.keyLabel + '. That is usually a MEASURE rather '
                     + 'than a grouping; band it first if you want it as a dimension.'
                   : '')
           + (emptyIn ? ` ${emptyIn} ${src.keyLabel}(s) hold no value and group under a blank.` : '');
    }

    return {
      id: idOf(src, col), column: col, side: src.side, label: labelOf(col),
      table: src.table, keyColumn: src.key, keyLabel: src.keyLabel,
      clean: reason === 'ok', reason, keys, states: keys, ambiguous, values, emptyIn,
      groups: values, biggestGroup: top, note,
    };
  });
}

/** Probe every master if the cache is cold or stale, then REGISTER the clean ones
 *  as grain columns. Safe to call on every request: one flight at a time, and a
 *  failure leaves the plane's own grain columns working rather than taking the
 *  page down. */
async function ensureMasterDims({ force = false } = {}) {
  const fresh = cache.dims && !force && (Date.now() - cache.at) < TTL_MS;
  if (fresh) return cache.dims;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const found = [];
      for (const src of SOURCES) found.push(...await probeSource(src));
      D.setDiscoveredDims(found.filter(d => d.clean));
      cache = { at: Date.now(), dims: found, error: null };
      return found;
    } catch (e) {
      /* Registered dims are LEFT ALONE on a failed refresh. Dropping them would
         make a saved definition that names one unrunnable because the warehouse
         blinked, which is worse than serving a slightly stale list. */
      cache = { at: Date.now(), dims: cache.dims || [], error: e.message };
      console.warn(`[aks-nat-model] master-dim discovery failed: ${e.message}`);
      return cache.dims;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The diagnostics the picker renders: clean ones and the refused ones alike. */
function lastProbe() {
  return { dims: cache.dims || [], at: cache.at || null, error: cache.error || null };
}

module.exports = { ensureMasterDims, probeSource, lastProbe, SOURCES };
