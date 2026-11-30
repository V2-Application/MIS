'use strict';
/* ============================================================================
   dumpStore.js — the Dump Scheduler's own tables, which live in SNOWFLAKE
   ----------------------------------------------------------------------------
   DUMP_SCHEDULE, DUMP_SCHEDULE_RUN and DUMP_MAIL_LOG moved out of SQL Server
   (DEMANFORCASTING) into V2RETAIL.APP_OPS (10-Nov-2026), so the scheduler runs
   with no DB_SERVER at all. The SQL Server copies are left in place, frozen,
   as the rollback point; nothing in the app reads them any more.

   Created and filled by scripts/migrate-dump-scheduler-to-snowflake.js.

   Same shape as authStore.js, with one difference: rows keep Snowflake's
   UPPERCASE keys, because the scheduler code and the page already read
   row.ID / row.LAST_STATUS exactly as the mssql recordset gave them.

     - NO OUTPUT INSERTED / IDENTITY: ids come from a sequence (nextId), drawn
       first and inserted explicitly.
     - BIT -> BOOLEAN: ENABLED / RUN_ONCE come back as true / false, as mssql
       gave them; write TRUE / FALSE (or a JS boolean bind).
     - DATETIME -> TIMESTAMP_LTZ: absolute instants. Relative times (heartbeat
       staleness, 90-day prune) stay in SQL against CURRENT_TIMESTAMP().
   ============================================================================ */

const sf = require('./snowflake');

const SCHEMA = process.env.DUMP_SF_SCHEMA || `${sf.CFG.database}.APP_OPS`;

const T = {
  SCHEDULE: `${SCHEMA}.DUMP_SCHEDULE`,
  RUN:      `${SCHEMA}.DUMP_SCHEDULE_RUN`,
  MAIL:     `${SCHEMA}.DUMP_MAIL_LOG`,
};

const SEQ = {
  SCHEDULE: `${SCHEMA}.SEQ_DUMP_SCHEDULE`,
  RUN:      `${SCHEMA}.SEQ_DUMP_SCHEDULE_RUN`,
  MAIL:     `${SCHEMA}.SEQ_DUMP_MAIL_LOG`,
};

/* The driver's timestamp is a Date whose toJSON prints in the session format
   ("2026-10-26 15:30:00.000 +0530"), which browsers do not all parse. A plain
   Date serialises to ISO, which is what the mssql driver gave. */
function fixRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Date ? new Date(v.getTime()) : v;
  return out;
}

/** Rows affected by an INSERT / UPDATE / DELETE result. */
function affected(rows) {
  const r = rows && rows[0];
  if (!r) return 0;
  return Number(r['number of rows inserted'] ?? r['number of rows updated'] ?? r['number of rows deleted'] ?? 0);
}

/** SELECT -> rows (UPPERCASE keys). */
async function query(sqlText, params = {}) {
  return (await sf.query(sqlText, params)).map(fixRow);
}

/** SELECT -> first row or null. */
async function one(sqlText, params = {}) {
  const rows = await query(sqlText, params);
  return rows[0] || null;
}

/** INSERT / UPDATE / DELETE -> number of rows affected. */
async function exec(sqlText, params = {}) {
  return affected(await sf.query(sqlText, params));
}

/** Draw the next id from a sequence (SEQ.*). */
async function nextId(seq) {
  return Number(await sf.scalar(`SELECT ${seq}.NEXTVAL AS ID`));
}

/** Run fn inside one Snowflake transaction; fn gets { query, exec } bound to it. */
function transaction(fn) {
  return sf.transaction(run => fn({
    query: async (s, p) => (await run(s, p)).map(fixRow),
    exec:  async (s, p) => affected(await run(s, p)),
  }));
}

module.exports = { SCHEMA, T, SEQ, query, one, exec, nextId, transaction };
