'use strict';
/* ============================================================================
   aksOpsLog.js — AKASH SIR MODULE : writes to AKS_OPS
   ----------------------------------------------------------------------------
   One place that writes UPLOAD_LOG / PROMOTE_LOG / SYNC_LOG, so the invariant
   from plan sheet 07 §8 rule 6 is enforced in ONE function instead of being
   re-remembered at every call site:

     An upload/sync is SUCCESS only after the Bronze->Silver promote AND its
     data-quality assertions pass.

   A green log row that means "Bronze loaded, Silver stale" is the worst state
   to be misled by, because every subsequent plan run looks fine and is wrong.

   Deliberately non-throwing: a failure to WRITE a log row must never fail the
   user's upload. Logging errors are surfaced on the console and swallowed.
   ============================================================================ */

const os = require('os');
const { randomUUID } = require('crypto');
const sf = require('./snowflake');

const HOST = os.hostname();
const OPS  = sf.SCHEMA.OPS;

const newId = () => randomUUID().replace(/-/g, '').slice(0, 32);

// Every write is best-effort: wrap so a logging problem cannot break a load.
async function safe(label, fn) {
  try { return await fn(); }
  catch (err) { console.warn(`[aks-ops] ${label} failed: ${err.message}`); return null; }
}

// ── UPLOAD_LOG ──────────────────────────────────────────────────────────────
async function uploadStart({ logicalTable, module, fileName, fileBytes, sheetName, uploadedBy }) {
  const loadId = newId();
  await safe('uploadStart', () => sf.query(`
    INSERT INTO ${OPS}.UPLOAD_LOG
      (LOAD_ID, LOGICAL_TABLE, MODULE, FILE_NAME, FILE_BYTES, SHEET_NAME, STATUS, UPLOADED_BY)
    SELECT @loadId, @tbl, @mod, @file, @bytes, @sheet, 'RUNNING', @by`,
    { loadId, tbl: logicalTable, mod: module || null, file: fileName || null,
      bytes: fileBytes ?? null, sheet: sheetName || null, by: uploadedBy || null }));
  return loadId;
}

async function uploadFinish(loadId, { status, rowsParsed, rowsLoaded, promoteId, error, startedMs }) {
  await safe('uploadFinish', () => sf.query(`
    UPDATE ${OPS}.UPLOAD_LOG
       SET STATUS = @status, ROWS_PARSED = @parsed, ROWS_LOADED = @loaded,
           PROMOTE_ID = @pid, FINISHED_AT = CURRENT_TIMESTAMP(),
           DURATION_MS = @ms, ERROR_MSG = @err
     WHERE LOAD_ID = @loadId`,
    { status, parsed: rowsParsed ?? null, loaded: rowsLoaded ?? null,
      pid: promoteId || null, ms: startedMs ? Date.now() - startedMs : null,
      err: error ? String(error).slice(0, 4000) : null, loadId }));
}

// ── PROMOTE_LOG ─────────────────────────────────────────────────────────────
async function promoteLog(report, { triggeredBy, loadId, operator, status, error }) {
  const promoteId = newId();
  const assertions = report && report.assertions ? report.assertions : [];
  const assertStatus = assertions.length
    ? (assertions.every(a => a.ok) ? 'PASS' : 'FAIL')
    : null;
  await safe('promoteLog', () => sf.query(`
    INSERT INTO ${OPS}.PROMOTE_LOG
      (PROMOTE_ID, LOGICAL_TABLE, BRONZE_OBJECT, SILVER_OBJECT, MODE, LOAD_ID,
       SCOPE_JSON, TRIGGERED_BY, SOURCE_ROWS, SILVER_ROWS, REPLACED_SCOPES,
       ASSERT_STATUS, ASSERTIONS, STATUS, FINISHED_AT, DURATION_MS, OPERATOR, ERROR_MSG)
    SELECT @pid, @tbl, @bronze, @silver, @mode, @loadId,
           TRY_PARSE_JSON(@scope), @trig, @src, @slv, @scopes,
           @astatus, TRY_PARSE_JSON(@asserts), @status, CURRENT_TIMESTAMP(), @ms, @op, @err`,
    {
      pid: promoteId,
      tbl:    report?.table  || null,
      bronze: report?.bronze || null,
      silver: report?.silver || null,
      mode:   report?.mode   || null,
      loadId: loadId || null,
      scope:  JSON.stringify(report?.scope || {}),
      trig:   triggeredBy || null,
      src:    report?.sourceRows ?? null,
      slv:    report?.silverRowsAfter ?? null,
      scopes: report?.replacedScopes ?? null,
      astatus: assertStatus,
      asserts: JSON.stringify(assertions),
      status: status || (assertStatus === 'FAIL' ? 'FAILED' : 'SUCCESS'),
      ms:     report?.ms ?? null,
      op:     operator || null,
      err:    error ? String(error).slice(0, 4000) : null,
    }));
  return promoteId;
}

// ── SYNC_LOG ────────────────────────────────────────────────────────────────
// Replaces the six identically-shaped *_SYNC_LOG tables behind a SYNC_TYPE
// column (plan sheet 06). The one deliberate shape change in the mirror.
async function syncStart({ syncType, fy, scope, triggeredBy }) {
  const syncId = newId();
  await safe('syncStart', () => sf.query(`
    INSERT INTO ${OPS}.SYNC_LOG (SYNC_ID, SYNC_TYPE, FY, SCOPE_JSON, STATUS, TRIGGERED_BY, HOST_NAME)
    SELECT @id, @type, @fy, TRY_PARSE_JSON(@scope), 'RUNNING', @by, @host`,
    { id: syncId, type: syncType, fy: fy || null,
      scope: JSON.stringify(scope || {}), by: triggeredBy || null, host: HOST }));
  return syncId;
}

async function syncFinish(syncId, { status, sourceRows, rowsSynced, promoteId, error, startedMs }) {
  await safe('syncFinish', () => sf.query(`
    UPDATE ${OPS}.SYNC_LOG
       SET STATUS = @status, SOURCE_ROWS = @src, ROWS_SYNCED = @rows,
           PROMOTE_ID = @pid, COMPLETED_AT = CURRENT_TIMESTAMP(),
           DURATION_MS = @ms, ERROR_MSG = @err
     WHERE SYNC_ID = @id`,
    { status, src: sourceRows ?? null, rows: rowsSynced ?? null, pid: promoteId || null,
      ms: startedMs ? Date.now() - startedMs : null,
      err: error ? String(error).slice(0, 4000) : null, id: syncId }));
}

/**
 * Reap rows stranded in RUNNING by a mid-load service restart.
 *
 * The MSSQL app has exactly this reaper (reapStuckSyncLogs in
 * db/connection.js): a row left RUNNING blocks that sync forever, because the
 * start endpoint guards on "is one already RUNNING?". Scoped to THIS host, so a
 * restart here cannot reap a live run on the production server — the two share
 * one database and that mistake has been made before.
 */
async function reapStuck() {
  for (const [tbl, col] of [['UPLOAD_LOG', 'FINISHED_AT'], ['SYNC_LOG', 'COMPLETED_AT'],
                            ['PROMOTE_LOG', 'FINISHED_AT']]) {
    const hostFilter = tbl === 'SYNC_LOG' ? 'AND HOST_NAME = @host' : '';
    await safe(`reap ${tbl}`, async () => {
      const r = await sf.query(`
        UPDATE ${OPS}.${tbl}
           SET STATUS = 'FAILED', ${col} = CURRENT_TIMESTAMP(),
               ERROR_MSG = 'Interrupted by service restart'
         WHERE STATUS = 'RUNNING' ${hostFilter}`,
        hostFilter ? { host: HOST } : {});
      const n = Number(r?.[0]?.['number of rows updated'] ?? 0);
      if (n > 0) console.log(`[aks-ops] reaped ${n} stuck row(s) in ${tbl}`);
    });
  }
}

/* ── READ: when each logical table was last loaded ───────────────────────────
   The uploader panels could not answer "when was this table last loaded?", and no
   per-row column can be made to answer it either: the plain reference tables
   (Month Calendar, Bin Capacity, Density, every *_STK snapshot) have no
   UPDATED_AT column, and the entire weekly TRF family has none anywhere in Bronze
   or Silver (verified against INFORMATION_SCHEMA, 2026-08-19).

   PROMOTE_LOG, not UPLOAD_LOG, is the source. Rule 6 makes every write to Silver
   pass through a promote, so this one table covers a file upload, a "Sync from
   Snowflake", an /import-prdata run and a manual re-promote alike — whereas
   UPLOAD_LOG knows only about file uploads, and a synced table would have read as
   "never loaded". The file name is the one useful field that lives only in
   UPLOAD_LOG, so it is joined back on LOAD_ID when the load had one.

   TIMEZONE, the trap this function exists to contain: FINISHED_AT is
   TIMESTAMP_NTZ written by CURRENT_TIMESTAMP(), i.e. wall-clock time in the
   SESSION timezone — America/Los_Angeles on this account, so a 15:44 IST load is
   stored as 03:12. Anything that renders that string raw is half a day out.
   Casting NTZ -> LTZ attaches whatever the session zone actually is (so this
   keeps working if it is ever pinned to Asia/Kolkata), CONVERT_TIMEZONE
   normalises to UTC, and the browser formats it in the viewer's own zone. No
   timezone is hardcoded in this path.

   Non-throwing, like everything else here: a decoration line must never be able
   to break the uploader it decorates. On any error the caller gets {}. */
async function lastLoads(logicalTables = []) {
  const list = [...new Set((logicalTables || []).map(t => String(t || '').trim().toUpperCase()))]
    .filter(Boolean);
  if (!list.length) return {};

  const params = {};
  const names = list.map((t, i) => { params[`t${i}`] = t; return `@t${i}`; });

  const rows = await safe('lastLoads', () => sf.query(`
    WITH p AS (
      SELECT LOGICAL_TABLE, LOAD_ID, TRIGGERED_BY, OPERATOR, SILVER_ROWS, FINISHED_AT
        FROM ${OPS}.PROMOTE_LOG
       WHERE STATUS = 'SUCCESS'
         AND FINISHED_AT IS NOT NULL
         AND LOGICAL_TABLE IN (${names.join(', ')})
      QUALIFY ROW_NUMBER() OVER (PARTITION BY LOGICAL_TABLE ORDER BY FINISHED_AT DESC) = 1
    )
    SELECT p.LOGICAL_TABLE, p.TRIGGERED_BY, p.OPERATOR, p.SILVER_ROWS, u.FILE_NAME,
           TO_VARCHAR(CONVERT_TIMEZONE('UTC', p.FINISHED_AT::TIMESTAMP_LTZ),
                      'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS FINISHED_UTC
      FROM p
      LEFT JOIN ${OPS}.UPLOAD_LOG u ON u.LOAD_ID = p.LOAD_ID`,
    params));

  const out = {};
  for (const r of rows || []) {
    out[r.LOGICAL_TABLE] = {
      at:   r.FINISHED_UTC || null,
      file: r.FILE_NAME || null,
      via:  r.TRIGGERED_BY || null,
      rows: r.SILVER_ROWS == null ? null : Number(r.SILVER_ROWS),
      by:   r.OPERATOR || null,
    };
  }
  return out;
}

module.exports = {
  newId, uploadStart, uploadFinish, promoteLog, syncStart, syncFinish, reapStuck,
  lastLoads,
};
