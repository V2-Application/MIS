/* Season groups from AKS_SILVER.SLV_SEASON_GROUP (db-scripts/503).
 *
 * The product master carries HW / MW, never a plain W, so a hardcoded ['W','PW']
 * silently skipped heavy and mid winter. The groups now live in that table:
 *   seasonal    IS_SEASONAL     HW, MW, W, PW as seeded
 *   dispCapped  IS_DISP_CAPPED  seasonal + OC as seeded
 * Cached 5 minutes so a table edit lands without a restart. A failed read
 * throws: a season rule silently switched off is worse than a failed request.
 */
const sf = require('./snowflake');

const TTL_MS = 5 * 60 * 1000;
let cache = null;
let cachedAt = 0;

async function getSeasonGroups() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  const rows = await sf.query(
    `SELECT UPPER(TRIM(SSN)) AS SSN, IS_SEASONAL, IS_DISP_CAPPED
       FROM ${sf.SCHEMA.SILVER}.SLV_SEASON_GROUP
      ORDER BY SSN`);
  cache = {
    seasonal:   rows.filter(r => r.IS_SEASONAL).map(r => r.SSN),
    dispCapped: rows.filter(r => r.IS_DISP_CAPPED).map(r => r.SSN),
  };
  cachedAt = Date.now();
  return cache;
}

module.exports = { getSeasonGroups };
