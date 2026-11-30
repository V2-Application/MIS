'use strict';
/* ============================================================================
   akash/natModelMeasureRefs.js — MEASURE REFERENCES: load, validate, register
   ----------------------------------------------------------------------------
   A measure reference is A NAMED SET OF MONTHS, and the four measures averaged
   over it:

       Sale Q      Sale V      GM V      Stock Q (0001 + 0006 + 0017)

   It is the Fixture Core reference brought to the NAT model, because that is the
   comparison a planner already knows how to read: pick the months once, name
   them, and every sheet from then on can carry that block beside the model.
   Storage and the full reasoning are in db-scripts/372; the SQL that turns one
   into columns is measureRefSubquery in natModelDefs.js.

   ══ WHAT THIS REPLACED ══
   The studio used to bind ONE measure month and tick which blocks of raw monthly
   columns to carry. That answered "show me AUG beside the SEP model" and nothing
   else — two months meant two runs, and a season could not be expressed at all.
   The old path still RESOLVES, because definitions were saved against it and a
   saved definition that stops running is worse than a picker that is no longer
   offered. It is simply not offered any more.

   ══ SOURCE LABELS, IT DOES NOT ROUTE ══
   In Fixture Core, LYSP and ACT are different tables. Here they are not: there is
   one month source at this grain — db-scripts/348's VW_MJ_MONTH_SALE_GM, which is
   actuals — and last year's same period IS last year's actuals. So a LYSP
   reference is an ACT reference pointed at the earlier fiscal year, and the two
   generate identical SQL.

   Keeping the label is still worth it. It records what the planner MEANT, so a
   block reads as "last year" rather than as four unexplained numbers, and the day
   a real budget or forecast source lands at (STATE, MAJ_CAT, FY_MONTH) there is
   already a place to name it. BGT is deliberately not offered: the only budget at
   maj-cat month grain carries Sale Q and Sale V and neither margin nor stock, and
   sits at store grain — so a BGT reference would look like the others and be half
   a reference. See db-scripts/372.

   ══ THE PREFIX IS FROZEN, AND THAT IS THE ONE RULE HERE WITH TEETH ══
   REF_PREFIX becomes part of four COLUMN NAMES on every sheet the reference
   appears in. A prefix that followed a rename would rename those columns and
   break every saved export and every formula pointing at them. So it is computed
   once at creation, uniquified against the prefixes already in use, and then
   never touched — renaming a reference changes its label and nothing else.
   ========================================================================== */

const crypto = require('crypto');
const sf = require('../../db/snowflake');
const D  = require('./natModelDefs');

const T_REF = `${sf.SCHEMA.OPS}.NAT_MODEL_MEASURE_REF`;

const TTL_MS = 5 * 60 * 1000;
let cache = { at: 0, refs: null, error: null };
let inflight = null;

/* UPPERCASE for the reason natModelBands.js records: the API upper-cases ids on
   the way out, Snowflake string comparison does not fold case, and a lowercase id
   round-tripped as uppercase matched NO ROW on the way back — a delete that
   reported success and deactivated nothing. */
const newRefId = () => 'M' + crypto.randomBytes(6).toString('hex').toUpperCase();

/** Active references, newest first, normalised into the shape the SQL wants. */
async function loadRefs() {
  try {
    const rows = await sf.query(`
      SELECT REF_ID, REF_NAME, REF_PREFIX, SOURCE, ENTRIES, NOTE, CREATED_BY, CREATED_AT
        FROM ${T_REF}
       WHERE IS_ACTIVE
       ORDER BY CREATED_AT DESC`);
    return rows.map(r => {
      let entries = r.ENTRIES;
      if (typeof entries === 'string') {
        try { entries = JSON.parse(entries); } catch (_) { entries = []; }
      }
      /* NORMALISED ON EVERY READ, not trusted from the row. A reference written
         before a rule existed, or hand-edited in the warehouse, must not reach the
         query builder — normMeasureRef drops it and the list is simply short one
         entry. */
      const norm = D.normMeasureRef({
        refId: r.REF_ID, refName: r.REF_NAME, refPrefix: r.REF_PREFIX,
        source: r.SOURCE, entries, note: r.NOTE,
      });
      if (!norm) {
        console.warn(`[aks-nat-model] measure ref ${r.REF_ID} (${r.REF_NAME}) `
                   + 'hidden: prefix or months no longer resolve');
        return null;
      }
      return {
        ...norm,
        months: D.measureRefMonths(norm),
        monthsLabel: D.measureRefLabel(norm),
        createdBy: r.CREATED_BY,
        createdAt: r.CREATED_AT,
      };
    }).filter(Boolean);
  } catch (e) {
    /* db-scripts/372 not applied yet. Reported as "no references" rather than as
       a failure: everything else on the page still works, which is exactly the
       state this module shipped into. */
    console.warn(`[aks-nat-model] ${T_REF} unreadable (db-scripts/372 applied?): ${e.message}`);
    return [];
  }
}

/** Refresh the cache. Safe to call on every request. */
async function ensureRefs({ force = false } = {}) {
  if (cache.refs && !force && (Date.now() - cache.at) < TTL_MS) return cache.refs;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const refs = await loadRefs();
      cache = { at: Date.now(), refs, error: null };
      return refs;
    } catch (e) {
      cache = { at: Date.now(), refs: cache.refs || [], error: e.message };
      console.warn(`[aks-nat-model] measure-ref refresh failed: ${e.message}`);
      return cache.refs || [];
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function lastLoad() {
  return { refs: cache.refs || [], at: cache.at || null, error: cache.error || null };
}

/** Resolve a list of ids to the stored references, in the order they were asked
 *  for — the emission order of the blocks is the order the planner picked them.
 *  An id that resolves to nothing is dropped, so a deleted reference leaves the
 *  sheet one block short rather than failing the run. */
function resolveIds(ids, refs) {
  const by = new Map((refs || []).map(r => [String(r.refId).toUpperCase(), r]));
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(ids) ? ids : [])) {
    const id = String(raw || '').trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const r = by.get(id);
    if (r) out.push(r);
  }
  return out;
}

/** Validate a create request. Returns { ok: false, error } or { ok: true, row }. */
function validate(body, refs) {
  const name = String(body.ref_name || '').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: 'A reference needs a name — it is what the chip shows.' };
  if (name.length > 200) return { ok: false, error: 'Reference name is limited to 200 characters.' };

  /* Through the same alias map the reader uses — a page still holding the retired
     ACT_DAY / LYSP_DAY / LYSM_DAY ids saves as DATE rather than being refused by
     a list those ids are no longer on. */
  const source = D.resolveRefSource(body.source || 'ACT');
  if (!D.MEASURE_REF_SOURCE_IDS.includes(source)) {
    return { ok: false,
      error: `Unknown source ${source || '(none)'}. Expected one of `
           + `${D.MEASURE_REF_SOURCE_IDS.join(', ')}. A budget source needs sale, margin and `
           + 'stock at (STATE, MAJ_CAT, month) before it can be a reference — see '
           + 'db-scripts/372.' };
  }

  /* ── TWO SHAPES, AND THE ALGO DECIDES WHICH ─────────────────────────────────
     A WEEK algo — LW, LW4, LYSP_WK — is anchored on an END DATE and counts its
     own weeks back from it; the week count is the algo's meaning, not a second
     question. Everything else names a fiscal year and months.

     Validated apart so neither can be saved wearing the other's shape. A week
     reference carrying months would pass a months-only check and then read
     nothing at run time, which is the failure this refuses in the open.

     Whitelisted rather than sanitised either way: months against the twelve
     fiscal names, fiscal years against ^\d{4}-\d{4}$, and the end date parsed as
     a real calendar date so 2026-02-31 is refused rather than reaching a query. */
  const spec = D.MEASURE_REF_BY_ID[source] || {};
  let entries;
  if (spec.from === 'day') {
    /* ── A WINDOW, AND BOTH ENDS OF IT ──────────────────────────────────────
       THIS BRANCH IS WHY A SAVE ROUTE SHOULD NOT HOLD A SECOND VALIDATOR. The
       day sources were taught to normMeasureRef, which every READ goes through,
       and this — the only WRITE — still knew two shapes. So a date range saved
       cleanly through the reader and was refused here with a message demanding
       months, which is the one thing a date range does not have.

       Ordered on the way in, for the reason the reader gives: BETWEEN with its
       arguments reversed matches no row, and a block of zeros is the least
       readable way to report a typo. */
    const e0 = (Array.isArray(body.entries) && body.entries[0]) || body.entries || {};
    const a = D.normEndDate(e0.startDate || e0.start_date || body.start_date || body.startDate);
    const b = D.normEndDate(e0.endDate   || e0.end_date   || body.end_date   || body.endDate);
    if (!a || !b) {
      return { ok: false,
        error: `${source} reads a date RANGE — give it a first and a last day `
             + '(YYYY-MM-DD), not months.' };
    }
    entries = a <= b ? [{ startDate: a, endDate: b }] : [{ startDate: b, endDate: a }];
  } else if (spec.from === 'week') {
    const end = D.normEndDate(
      (Array.isArray(body.entries) && body.entries[0] && body.entries[0].endDate)
      || body.end_date || body.endDate);
    if (!end) {
      const n = spec.weeks || 1;
      return { ok: false,
        error: `${source} is a weekly algo — give it an end date (YYYY-MM-DD), not months. `
             + `It reads the ${n} complete week${n === 1 ? '' : 's'} ending on or before `
             + 'that date.' };
    }
    entries = [{ endDate: end }];
  } else {
    entries = D.normMeasureRefEntries(body.entries);
    if (!entries.length) {
      return { ok: false,
        error: 'Pick at least one month. Each entry needs a fiscal year like 2026-2027 and '
             + 'months from APR…MAR.' };
    }
  }

  /* Uniquified against what is ALREADY IN USE, because the prefix names columns.
     Two references under one prefix would emit duplicate column names and the
     warehouse would keep whichever it saw last. */
  const taken = (refs || []).map(r => r.refPrefix);
  const refPrefix = D.refPrefixFrom(name, taken);
  if (!D.REF_PREFIX_RE.test(refPrefix)) {
    return { ok: false,
      error: 'Could not build a column prefix from that name — it needs at least one '
           + 'letter or digit.' };
  }

  return { ok: true, row: {
    refId: newRefId(),
    name,
    refPrefix,
    source,
    entries,
    note: String(body.note || '').trim().slice(0, 1000) || null,
  } };
}

async function createRef(row, createdBy) {
  try {
    await sf.query(`
      INSERT INTO ${T_REF} (REF_ID, REF_NAME, REF_PREFIX, SOURCE, ENTRIES, NOTE, CREATED_BY)
      SELECT @id, @name, @prefix, @source, PARSE_JSON(@entries), @note, @by`,
      {
        id: row.refId, name: row.name, prefix: row.refPrefix, source: row.source,
        entries: JSON.stringify(row.entries), note: row.note, by: createdBy || null,
      });
  } catch (e) {
    /* THE MISSING TABLE IS THE LIKELY CAUSE AND THE WAREHOUSE DOES NOT SAY SO
       USEFULLY. `loadRefs` can answer "no references" when the script has not been
       run, but a CREATE cannot — the planner asked for something that genuinely
       cannot happen yet, so it has to fail, and it should fail saying which script
       to run rather than echoing an identifier error at someone who has no reason
       to connect the two. */
    if (/does not exist|not authorized|invalid identifier|unknown table/i.test(e.message || '')) {
      const err = new Error(
        `The measure-reference table is not there yet — apply db-scripts/372 `
        + `(${T_REF}) and try again. Everything else on the page works without it.`);
      err.status = 409;
      throw err;
    }
    throw e;
  }
  await ensureRefs({ force: true });
  return row.refId;
}

/** Soft delete, for the reason the bands module gives: a run logged against a
 *  reference keeps its column names, and a hard DELETE would leave a saved sheet
 *  carrying four columns whose header names nothing. */
async function deactivateRef(refId) {
  const id = String(refId || '').toUpperCase();
  await sf.query(
    `UPDATE ${T_REF} SET IS_ACTIVE = FALSE, UPDATED_AT = CURRENT_TIMESTAMP()
      WHERE UPPER(REF_ID) = @id`,
    { id });
  const refs = await ensureRefs({ force: true });
  /* THE LIST IS THE RECEIPT. If the row did not match, the reference is still
     there after the refresh, and reporting "removed" would be a lie the page
     would then repeat. */
  return !refs.some(r => String(r.refId).toUpperCase() === id);
}

module.exports = {
  ensureRefs, lastLoad, loadRefs, resolveIds, validate, createRef, deactivateRef,
  T_REF, newRefId,
};
