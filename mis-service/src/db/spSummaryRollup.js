'use strict';
/* ============================================================================
   spSummaryRollup.js — keep dbo.SPACE_PLAN_SUMMARY_ROLLUP in step with the saves
   ----------------------------------------------------------------------------
   SP Summary used to read the accepted per-save tables directly. Measured on this
   database 2026-09-11 that meant 2,822,960 rows and 3,939 MB scanned per request —
   twelve heaps of 152-169 columns, no indexes, to sum ONE column — and 8-20 s
   responses. This module lands the twelve columns the page needs into one narrow
   columnstore table (~170x less data). See db-scripts/352_sp_summary_rollup.sql for
   the measurements and the reasoning.

   THE ROLLUP IS A COPY, NEVER A SECOND CALCULATION. Rows are projected verbatim from
   the month's LATEST ACCEPTED per-save table at the same grain — no re-derivation, no
   rounding, no filtering. So "the rollup disagrees with the plan" can only mean it is
   stale, which one rebuild fixes; it can never mean the two computed different things.

   REFRESH IS PER MONTH. A month is deleted and re-inserted whole, so an accept
   refreshes only the month accepted rather than re-landing 2.8M rows. That is what
   makes it cheap enough to run inside the accept request.
   ============================================================================ */

const sql = require('mssql');
const { getPool } = require('./connection');
const { SUMMARY_MEASURE, SUMMARY_DETAIL_COLS, SUMMARY_DIMS,
        summaryDimCol, SUMMARY_EXCLUDE } = require('./spSummaryShared');

const ROLLUP = 'SPACE_PLAN_SUMMARY_ROLLUP';
const DIM_VALUES = 'SPACE_PLAN_SUMMARY_DIM_VALUES';

/* A version stamp, bumped on every rebuild.
   The months grid is three COUNT(DISTINCT)s over 2.8M rows — 533 ms of the ~1.2 s
   scan, measured — for a payload that only changes when the rollup changes, which is
   on accept. The route caches it against this number rather than re-counting on every
   page load. In-process and deliberately so: it is a memo of a derived read, not
   state, so a restart simply recomputes it and two workers each keep their own. */
let version = 1;
const rollupVersion = () => version;

// Identical to SP_TABLE_RE in routes/spacePlan.js. A per-save name is engine-generated,
// never typed, but it is interpolated into SQL here so it is checked rather than trusted.
const SP_TABLE_RE = /^SPACE_PLAN_[0-9A-Za-z_]+$/;

/** The latest ACCEPTED save per PLAN_MONTH that carries the measure.
 *
 *  The SAME resolution the summary endpoints use, deliberately: if this picked a
 *  different save than the page would, the rollup would be a quietly different answer
 *  rather than a faster one. */
async function acceptedSaves(pool, planMonth = null) {
  const req = pool.request().input('col', sql.NVarChar, SUMMARY_MEASURE);
  if (planMonth) req.input('pm', sql.NVarChar, String(planMonth));
  const r = await req.query(`
    SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID,
           CONVERT(varchar(10), l.PLAN_DT, 120) AS PLAN_DT
    FROM (
      SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, PLAN_DT,
             ROW_NUMBER() OVER (PARTITION BY UPPER(LTRIM(RTRIM(PLAN_MONTH)))
                                ORDER BY SAVED_AT DESC, ID DESC) AS RN
      FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
      WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
        AND ISNULL(UPPER(LTRIM(RTRIM(STATUS))), 'ACCEPTED') = 'ACCEPTED'
        ${planMonth ? 'AND UPPER(LTRIM(RTRIM(PLAN_MONTH))) = UPPER(LTRIM(RTRIM(@pm)))' : ''}
    ) l
    WHERE l.RN = 1
      AND EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS c
                  WHERE c.TABLE_SCHEMA = 'dbo' AND c.TABLE_NAME = l.TABLE_NAME
                    AND c.COLUMN_NAME = @col)
    ORDER BY l.PLAN_DT`);
  return r.recordset.filter(x => SP_TABLE_RE.test(String(x.TABLE_NAME)));
}

/** Which of the summary's columns the rollup ACTUALLY has.
 *
 *  A NEW DIMENSION IS TWO DEPLOYS, NOT ONE: the code that groups by it ships whenever
 *  it ships, and the ALTER that adds it to the rollup runs whenever someone runs the
 *  db-script. Between the two, a route that assumes the column exists answers
 *  "Invalid column name 'REV_SUB_DIV'" — which is what happened when REV_DIV and
 *  REV_SUB_DIV were added: the detail drill 500d on every request until db-script 353
 *  was applied. A page must not break because a migration is pending; it should offer
 *  one level fewer and say why.
 *
 *  So this is the authority on what is groupable RIGHT NOW. Cached against the rollup
 *  version, which a rebuild bumps — and a rebuild is exactly what follows the ALTER, so
 *  a newly added column becomes available without a restart.
 */
let colsCache = { version: 0, cols: null };
async function rollupColumns(pool) {
  const v = version;
  if (colsCache.cols && colsCache.version === v) return colsCache.cols;
  const r = await pool.request().query(`
    SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = '${ROLLUP}'`);
  const cols = new Set(r.recordset.map(x => String(x.COLUMN_NAME).toUpperCase()));
  colsCache = { version: v, cols };
  return cols;
}

/** Is the rollup table there? Callers degrade to the slow path rather than 500 when
 *  db-script 352 has not been applied yet. */
async function rollupExists(pool) {
  const r = await pool.request().query(
    `SELECT OBJECT_ID('dbo.${ROLLUP}', 'U') AS ID`);
  return !!r.recordset[0]?.ID;
}

/**
 * Rebuild the rollup — one month, or every month.
 *
 * Per month: DELETE that PLAN_MONTH, then INSERT it back from its accepted table. Not
 * wrapped in a transaction on purpose: a columnstore INSERT of ~235k rows inside one
 * would hold a long write, and the failure mode without it is a single month briefly
 * empty (its figures read 0 and a rebuild fixes it) rather than a blocked page. The
 * DELETE and INSERT are adjacent, so that window is milliseconds.
 *
 * A month whose accepted save has no usable table is DELETED and left out — that is
 * correct, not a gap: it means nothing is accepted for that month any more.
 */
async function rebuild(planMonth = null) {
  const pool = await getPool();
  if (!(await rollupExists(pool))) {
    throw new Error(`dbo.${ROLLUP} does not exist — apply db-scripts/352_sp_summary_rollup.sql`);
  }
  const saves = await acceptedSaves(pool, planMonth);
  /* Only the dimension columns the rollup HAS. Landing a column the table lacks would
     fail the whole rebuild, which is the one operation that recovers from a pending
     migration — so a rebuild run before db-script 353 fills the nine older dims and
     leaves the two new ones for the rebuild after it. */
  const have = await rollupColumns(pool);
  const cols = SUMMARY_DETAIL_COLS.filter(c => have.has(c.toUpperCase()));
  const missing = SUMMARY_DETAIL_COLS.filter(c => !have.has(c.toUpperCase()));
  if (missing.length) {
    console.warn(`[sp/summary-rollup] dbo.${ROLLUP} has no ${missing.join(', ')}`
      + ' - apply db-scripts/353_sp_summary_rev_dims.sql, then rebuild again');
  }
  /* THE ONE PLACE THE PHYSICAL NAMES ARE TRANSLATED. Two of the dimensions are spelled
     "REV DIV" and "REV SUB-DIV" on the per-save tables, which cannot be dim keys — a
     key travels in the URL and is a property name in the JSON. Aliasing them to the key
     HERE means every query downstream, and the detail rows the page renders, see one
     spelling. See SUMMARY_DIM_COL in spSummaryShared.js. */
  const srcCols = cols.map(c => `[${summaryDimCol(c)}] AS [${c}]`).join(', ');
  const dstCols = cols.map(c => `[${c}]`).join(', ');
  const out = [];

  // Scoped delete when a month is named; a full rebuild clears everything first so a
  // month that is no longer accepted cannot survive as a stale row.
  if (planMonth) {
    await pool.request().input('pm', sql.NVarChar, String(planMonth))
      .query(`DELETE FROM dbo.${ROLLUP}
              WHERE UPPER(LTRIM(RTRIM(PLAN_MONTH))) = UPPER(LTRIM(RTRIM(@pm)))`);
  } else {
    await pool.request().query(`TRUNCATE TABLE dbo.${ROLLUP}`);
  }

  for (const s of saves) {
    const t0 = Date.now();
    const r = await pool.request()
      .input('pm', sql.NVarChar, s.PLAN_MONTH)
      .input('dt', sql.NVarChar, s.PLAN_DT)
      .input('sid', sql.BigInt, s.SAVE_ID)
      .input('tbl', sql.NVarChar, s.TABLE_NAME)
      .query(`
        INSERT INTO dbo.${ROLLUP}
          (PLAN_MONTH, PLAN_DT, SAVE_ID, SOURCE_TABLE, ${dstCols}, VALUE)
        SELECT @pm, TRY_CONVERT(date, @dt), @sid, @tbl, ${srcCols},
               CAST([${SUMMARY_MEASURE}] AS FLOAT)
        FROM dbo.[${s.TABLE_NAME}] WITH (NOLOCK)`);
    out.push({
      plan_month: s.PLAN_MONTH, save_id: s.SAVE_ID, source_table: s.TABLE_NAME,
      rows: r.rowsAffected?.[0] ?? 0, ms: Date.now() - t0,
    });
  }

  /* THE FILTER'S VALUE LISTS, LANDED IN THE SAME CALL. Opening a filter dropdown used
     to GROUP BY over the whole rollup — 2.1-4.2 s measured, to list 28 states — and the
     values only ever change when the rollup does, which is right now. Refreshed WHOLE
     even for a single-month rebuild, because a value's existence is a property of the
     rollup as a whole: a month dropping the last row carrying a value has to remove it,
     and a per-month delta cannot see that. It is one pass per dim over a 9 MB
     columnstore, next to an insert of 2.8M rows.

     Not fatal if it fails: the distinct route falls back to the live GROUP BY, so a
     missing or stale table costs latency and never correctness. */
  const dimValues = await rebuildDimValues(pool, have);

  version += 1;                       // invalidate anything memoised against it
  const total = out.reduce((a, b) => a + b.rows, 0);
  console.log(`[sp/summary-rollup] rebuilt ${out.length} month(s), ${total.toLocaleString()} rows`
    + (planMonth ? ` (scoped to ${planMonth})` : ' (full)'));
  return { months: out.length, rows: total, detail: out, scoped: planMonth || null,
           dim_values: dimValues };
}

/**
 * Re-land dbo.SPACE_PLAN_SUMMARY_DIM_VALUES from the rollup.
 *
 * One arm per dim in a single statement, so it is one round trip rather than eleven.
 * Blank instead of NULL, matching the ISNULL(...,'') every summary query applies — a
 * blank member is a value a planner can select, not an unreachable one.
 *
 * Returns null, rather than throwing, when the table is not there: db-script 354 may
 * not be applied yet, and an accept must not fail over a cache.
 */
async function rebuildDimValues(pool, have) {
  const dims = Object.keys(SUMMARY_DIMS);
  try {
    if (!have) have = await rollupColumns(pool);
    const exists = await pool.request().query(
      `SELECT OBJECT_ID('dbo.${DIM_VALUES}', 'U') AS ID`);
    if (!exists.recordset[0]?.ID) return null;

    /* THE SAME EXCLUSION THE PAGE APPLIES. A filter dropdown that offered FL = 'NA'
       would let a planner select a value the grid then refuses to show — an empty grid
       and no way to see why. The rows are still in the rollup and still counted there;
       they are just never offered and never read. See SUMMARY_EXCLUDE. */
    const excl = Object.entries(SUMMARY_EXCLUDE).map(([dim, vals]) =>
      `AND ISNULL([${dim}], '') NOT IN (${vals.map(v => `'${String(v).replace(/'/g, "''")}'`).join(', ')})`
    ).join(' ');

    const arms = dims.filter(d => have.has(d.toUpperCase())).map(d => `
      SELECT '${d}' AS DIM, ISNULL([${d}], '') AS VAL, COUNT_BIG(*) AS N_ROWS
      FROM dbo.${ROLLUP} WITH (NOLOCK)
      WHERE 1=1 ${excl}
      GROUP BY ISNULL([${d}], '')`).join('\n      UNION ALL');

    // DELETE then INSERT, not MERGE: the table is a few thousand rows and entirely
    // derived, so replacing it wholesale is both simpler and cheaper than reconciling
    // it, and it cannot leave a value behind that no longer exists.
    await pool.request().query(`DELETE FROM dbo.${DIM_VALUES}`);
    const r = await pool.request().query(`
      INSERT INTO dbo.${DIM_VALUES} (DIM, VAL, N_ROWS)
      ${arms}`);
    const n = r.rowsAffected?.[0] ?? 0;
    console.log(`[sp/summary-rollup] dim values: ${n} across ${dims.length} dimension(s)`);
    return { values: n, dims: dims.length };
  } catch (err) {
    // Logged, never thrown: this is a cache, and the route reads through without it.
    console.error(`[sp/summary-rollup] dim values refresh failed: ${err.message}`);
    return null;
  }
}

/**
 * Rebuild without letting a failure take the caller down.
 *
 * Used by the accept route: the status change has already committed, and failing the
 * response would tell a planner their accept did not work when it did. A stale rollup
 * is the lesser problem, it is logged, and the rebuild endpoint recovers it.
 */
async function rebuildQuietly(planMonth = null, context = '') {
  try {
    return await rebuild(planMonth);
  } catch (err) {
    console.error(`[sp/summary-rollup] rebuild failed${context ? ` (${context})` : ''}: ${err.message}`);
    return null;
  }
}

module.exports = { rebuild, rebuildQuietly, rollupExists, rollupVersion,
                   rollupColumns, rebuildDimValues, ROLLUP, DIM_VALUES };
