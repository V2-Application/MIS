'use strict';
/* ============================================================================
   authStore.js — the auth / RBAC tables, which live in SNOWFLAKE
   ----------------------------------------------------------------------------
   AUTH_USERS, AUTH_ROLES, AUTH_PERMISSIONS, AUTH_ROLE_PERMISSIONS,
   AUTH_USER_ROLES, AUTH_REFRESH_TOKENS, AUTH_PASSWORD_RESET_TOKENS and
   AUTH_AUDIT_LOG moved out of SQL Server (DEMANFORCASTING) into
   V2RETAIL.APP_AUTH. The SQL Server copies are left in place, frozen, as the
   rollback point; nothing in the app reads them any more.

   Created and filled by scripts/migrate-auth-to-snowflake.js.

   Three things differ from the mssql originals and are handled HERE so the
   route code reads the same as before:

     1. KEYS.  Snowflake returns UPPERCASE column names. Every row is handed
        back with lower-case keys, so row.password_hash / row.full_name work
        exactly as they did on a mssql recordset.

     2. NO OUTPUT INSERTED / IDENTITY.  Each table's id comes from a sequence.
        Code that needs the new id draws it first (nextId) and inserts it
        explicitly; ad-hoc SQL scripts can still omit id and get the default.

     3. NO UNIQUE CONSTRAINTS.  Snowflake standard tables do not enforce them.
        Uniqueness of username / email / role name / (module, action) is kept by
        writing inserts as INSERT ... SELECT ... WHERE NOT EXISTS and checking
        the inserted row count. DML on one table is serialised by Snowflake, so
        two such statements cannot both pass the check.

   Timestamps are TIMESTAMP_LTZ, i.e. absolute instants, so the session zone
   (America/Los_Angeles on this account, whatever the adapter asks for) changes
   only how they print, never what they compare as. Relative times are computed
   in SQL (DATEADD(..., CURRENT_TIMESTAMP())), never bound from the app clock.
   ============================================================================ */

const sf = require('./snowflake');

const SCHEMA = process.env.AUTH_SF_SCHEMA || `${sf.CFG.database}.APP_AUTH`;

const T = {
  USERS:        `${SCHEMA}.AUTH_USERS`,
  ROLES:        `${SCHEMA}.AUTH_ROLES`,
  PERMISSIONS:  `${SCHEMA}.AUTH_PERMISSIONS`,
  ROLE_PERMS:   `${SCHEMA}.AUTH_ROLE_PERMISSIONS`,
  USER_ROLES:   `${SCHEMA}.AUTH_USER_ROLES`,
  REFRESH:      `${SCHEMA}.AUTH_REFRESH_TOKENS`,
  RESET:        `${SCHEMA}.AUTH_PASSWORD_RESET_TOKENS`,
  AUDIT:        `${SCHEMA}.AUTH_AUDIT_LOG`,
};

const SEQ = {
  USERS:       `${SCHEMA}.SEQ_AUTH_USERS`,
  ROLES:       `${SCHEMA}.SEQ_AUTH_ROLES`,
  PERMISSIONS: `${SCHEMA}.SEQ_AUTH_PERMISSIONS`,
  REFRESH:     `${SCHEMA}.SEQ_AUTH_REFRESH_TOKENS`,
  RESET:       `${SCHEMA}.SEQ_AUTH_PASSWORD_RESET_TOKENS`,
  AUDIT:       `${SCHEMA}.SEQ_AUTH_AUDIT_LOG`,
};

function lowerRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    // The driver's timestamp is a Date with a toJSON that prints in the session
    // format ("2026-10-26 15:30:00.000 +0530"), which browsers do not all parse.
    // A plain Date serialises to ISO, which is what the mssql driver gave.
    out[k.toLowerCase()] = v instanceof Date ? new Date(v.getTime()) : v;
  }
  return out;
}

/** Rows affected by an INSERT / UPDATE / DELETE result. */
function affected(rows) {
  const r = rows && rows[0];
  if (!r) return 0;
  return Number(r['number of rows inserted'] ?? r['number of rows updated'] ?? r['number of rows deleted'] ?? 0);
}

/** SELECT → rows with lower-case keys. */
async function query(sqlText, params = {}) {
  return (await sf.query(sqlText, params)).map(lowerRow);
}

/** SELECT → first row or null. */
async function one(sqlText, params = {}) {
  const rows = await query(sqlText, params);
  return rows[0] || null;
}

/** INSERT / UPDATE / DELETE → number of rows affected. */
async function exec(sqlText, params = {}) {
  return affected(await sf.query(sqlText, params));
}

/** Draw the next id from a sequence (SEQ.*). */
async function nextId(seq) {
  return Number(await sf.scalar(`SELECT ${seq}.NEXTVAL AS ID`));
}

/**
 * Run fn inside one Snowflake transaction. fn receives { query, exec } bound to
 * the transaction's connection, with the same return shapes as above.
 */
function transaction(fn) {
  return sf.transaction(run => fn({
    query: async (s, p) => (await run(s, p)).map(lowerRow),
    exec:  async (s, p) => affected(await run(s, p)),
  }));
}

module.exports = { SCHEMA, T, SEQ, query, one, exec, nextId, transaction };
