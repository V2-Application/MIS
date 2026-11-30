'use strict';
/* ============================================================================
   akash/natModelBands.js — USER-DEFINED BANDS: load, validate, register
   ----------------------------------------------------------------------------
   A model type is a (band, grain) pair. db-scripts/346 made the type definable
   and 347 made the grain a free column set; the BAND stayed hardcoded at the
   three the workbook shipped with. This module makes it definable too, so the
   chip row stops being static and a planner can name their own.

   ══ WHAT A BAND CAN AND CANNOT BE ══
   SLV_NAT_MODEL_DIM holds exactly two DIM_TYPEs, measured:

       STATE        19,998 rows, 22 keys     the FOR NON POOJA numbers
       STATE_PUJA   39,996 rows, 44 keys     <STATE>-PUJA / <STATE>-NON PUJA

   So the three shipped bands were never three SOURCES — they were two sources
   and a season filter, WINTER being STATE restricted to the winter seasons
   (db-scripts/333 carries WINTER as a COLUMN, not a DIM_TYPE). A user band is
   therefore a NAME over (one of those DIM_TYPEs, an optional season set). It
   COMPOSES numbers that are already loaded.

   IT CANNOT INVENT A SOURCE. A genuinely new DIM_TYPE means new allocation
   arithmetic and a load into that table; no row here can conjure one, and the
   registry in natModelDefs.js refuses a base it has no projection for. That
   refusal is the guardrail, not a warning in a comment.

   THE BASES ARE DISCOVERED, NOT LISTED. What the form offers as "which numbers"
   comes from SELECT DISTINCT DIM_TYPE on the dimension itself, so the day a third
   one is loaded it appears — and until natModelDefs.js grows a projection for it,
   it is offered as unusable with the reason attached rather than silently missing.
   ========================================================================== */

const crypto = require('crypto');
const sf = require('../../db/snowflake');
const D  = require('./natModelDefs');

const T_BAND    = `${sf.SCHEMA.OPS}.NAT_MODEL_BAND`;
const T_NAT_DIM = D.T_NAT_DIM;

/* The two this file's SQL can actually project. Kept here rather than imported so
   the failure mode is a clear "not supported yet" on the form instead of a broken
   sheet — natModelDefs.js enforces the same list when it registers. */
const PROJECTABLE = new Set(['STATE', 'STATE_PUJA']);

const TTL_MS = 5 * 60 * 1000;
let cache = { at: 0, bands: null, bases: null, error: null };
let inflight = null;

/* UPPERCASE, because the registry upper-cases every band id and Snowflake string
   comparison does not fold case. A lowercase id round-tripped through the API as
   uppercase and then matched NO ROW on the way back — a delete that reported
   success and deactivated nothing. Generated uppercase here AND matched
   case-insensitively below, so rows written before this still resolve. */
const newBandId = () => 'B' + crypto.randomBytes(6).toString('hex').toUpperCase();

/** What DIM_TYPEs the dimension actually carries, and whether each can be used. */
async function discoverBases() {
  const rows = await sf.query(`
    SELECT DIM_TYPE,
           COUNT(*)                  AS DIM_ROWS,
           COUNT(DISTINCT DIM_KEY)   AS KEYS,
           COUNT(DISTINCT PERIOD)    AS PERIODS
      FROM ${T_NAT_DIM}
     GROUP BY 1
     ORDER BY 1`);
  return rows.map(r => {
    const id = String(r.DIM_TYPE || '').toUpperCase();
    const usable = PROJECTABLE.has(id);
    return {
      id, usable,
      rows: Number(r.DIM_ROWS || 0),
      keys: Number(r.KEYS || 0),
      periods: Number(r.PERIODS || 0),
      note: usable
        ? (id === 'STATE_PUJA'
            ? 'Both DIM_KEY bands side by side with their difference — <STATE>-PUJA and '
              + '<STATE>-NON PUJA, each totalling 500 per state.'
            : 'One fix per state. The FOR NON POOJA numbers.')
        : `Loaded, but the service has no projection for ${id} yet — a new source needs `
          + 'allocation SQL, not a band definition.',
    };
  });
}

async function loadBands() {
  try {
    const rows = await sf.query(`
      SELECT BAND_ID, BAND_NAME, NOTE, BASE_DIM_TYPE, SSN_IN, CREATED_BY, CREATED_AT
        FROM ${T_BAND}
       WHERE IS_ACTIVE
       ORDER BY CREATED_AT DESC`);
    return rows.map(r => {
      let ssn = r.SSN_IN;
      if (typeof ssn === 'string') { try { ssn = JSON.parse(ssn); } catch (_) { ssn = null; } }
      return {
        id: String(r.BAND_ID || '').toUpperCase(),
        label: r.BAND_NAME,
        note: r.NOTE || null,
        dimType: String(r.BASE_DIM_TYPE || '').toUpperCase(),
        ssnIn: Array.isArray(ssn) ? ssn.map(s => String(s).toUpperCase()) : null,
        createdBy: r.CREATED_BY,
        createdAt: r.CREATED_AT,
      };
    });
  } catch (e) {
    /* db-scripts/370 not applied yet. Reported as "no user bands" rather than as a
       failure — the three built-ins still work, which is the state this shipped in. */
    console.warn(`[aks-nat-model] ${T_BAND} unreadable (db-scripts/370 applied?): ${e.message}`);
    return [];
  }
}

/** Refresh both, then register the bands. Safe on every request. */
async function ensureBands({ force = false } = {}) {
  if (cache.bands && !force && (Date.now() - cache.at) < TTL_MS) return cache.bands;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const [bands, bases] = await Promise.all([loadBands(), discoverBases()]);
      D.setUserBands(bands);
      cache = { at: Date.now(), bands, bases, error: null };
      return bands;
    } catch (e) {
      cache = { at: Date.now(), bands: cache.bands || [], bases: cache.bases || [], error: e.message };
      console.warn(`[aks-nat-model] band refresh failed: ${e.message}`);
      return cache.bands;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function lastLoad() {
  return { bands: cache.bands || [], bases: cache.bases || [], at: cache.at || null, error: cache.error || null };
}

/** Validate a create request. Returns { ok, error } or { ok: true, row }. */
function validate(body, bases) {
  const name = String(body.band_name || '').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: 'A band needs a name — it is what the chip shows.' };
  if (name.length > 200) return { ok: false, error: 'Band name is limited to 200 characters.' };

  const base = String(body.base_dim_type || '').trim().toUpperCase();
  const known = (bases || []).find(b => b.id === base);
  if (!known) {
    return { ok: false,
      error: `Unknown source ${base || '(none)'}. The dimension carries `
           + `${(bases || []).map(b => b.id).join(', ') || 'nothing'} for this warehouse.` };
  }
  if (!known.usable) {
    return { ok: false,
      error: `${base} is loaded but has no projection in the service yet. A new source needs `
           + 'allocation SQL and a data source — that is a load, not a band definition '
           + '(db-scripts/370).' };
  }

  /* Whitelisted against the season domain, never interpolated — the same contract
     NAT_MODEL_DEF.FILTERS has, and for the same reason: this table is writable
     from the page by anyone with access. */
  const ssn = Array.isArray(body.ssn_in)
    ? [...new Set(body.ssn_in.map(s => String(s).trim().toUpperCase()))]
        .filter(s => D.SSN_DOMAIN.includes(s))
    : [];

  return { ok: true, row: {
    bandId: newBandId(),
    name,
    note: String(body.note || '').trim().slice(0, 1000) || null,
    base,
    ssn: ssn.length ? ssn : null,
  } };
}

async function createBand(row, createdBy) {
  await sf.query(`
    INSERT INTO ${T_BAND} (BAND_ID, BAND_NAME, NOTE, BASE_DIM_TYPE, SSN_IN, CREATED_BY)
    SELECT @id, @name, @note, @base, ${row.ssn ? 'PARSE_JSON(@ssn)' : 'NULL'}, @by`,
    {
      id: row.bandId, name: row.name, note: row.note, base: row.base,
      ...(row.ssn ? { ssn: JSON.stringify(row.ssn) } : {}),
      by: createdBy || null,
    });
  await ensureBands({ force: true });
  return row.bandId;
}

/** Soft delete: the band stops being offered, and a run logged against it keeps
 *  its name. A hard DELETE would leave old runs naming nothing. */
async function deactivateBand(bandId) {
  const id = String(bandId || '').toUpperCase();
  await sf.query(
    `UPDATE ${T_BAND} SET IS_ACTIVE = FALSE, UPDATED_AT = CURRENT_TIMESTAMP()
      WHERE UPPER(BAND_ID) = @id`,
    { id });
  await ensureBands({ force: true });
  /* THE REGISTRY IS THE RECEIPT. If the row did not match, the band is still
     registered after the refresh, and saying "removed" then would be a lie the
     page would repeat. Caller turns this into the response. */
  return !D.NAT_BANDS[id];
}

module.exports = {
  ensureBands, lastLoad, validate, createBand, deactivateBand, discoverBases,
  T_BAND, PROJECTABLE, newBandId,
};
