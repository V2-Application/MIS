/**
 * Copies the auth / RBAC tables from SQL Server (DEMANFORCASTING) to Snowflake
 * (V2RETAIL.APP_AUTH), creating the schema, sequences and tables as it goes.
 * The app reads them from there through src/db/authStore.js.
 *
 * Run at cutover, with the app stopped so nobody changes a password mid-copy:
 *
 *   node scripts/migrate-auth-to-snowflake.js            # dry run: counts only
 *   node scripts/migrate-auth-to-snowflake.js --yes      # create + copy + verify
 *
 * It is a FULL REPLACE: every APP_AUTH table is recreated from the SQL Server
 * rows. Once the app is live on Snowflake, users and passwords change THERE, so
 * a re-run would throw those changes away. It refuses if APP_AUTH.AUTH_USERS
 * already has rows unless --force is also passed.
 *
 * SQL Server is only read. Its AUTH_* tables stay as the rollback point.
 *
 * Ids are copied as-is, so role/permission ids in old db-scripts and the user
 * ids in AUTH_AUDIT_LOG keep meaning the same thing. Each sequence starts one
 * past the highest copied id.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { getPool } = require('../src/db/connection');
const sf = require('../src/db/snowflake');
const { SCHEMA, T, SEQ } = require('../src/db/authStore');

const YES   = process.argv.includes('--yes');
const FORCE = process.argv.includes('--force');

// Column order here is the copy order; `src` is the SQL Server table.
const TABLES = [
  { key: 'USERS', src: 'AUTH_USERS', seq: SEQ.USERS, ddl: `
      id                   NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.USERS}.NEXTVAL,
      username             VARCHAR(50)   NOT NULL,
      email                VARCHAR(100),
      full_name            VARCHAR(100)  NOT NULL,
      password_hash        VARCHAR(255)  NOT NULL,
      is_active            BOOLEAN       NOT NULL DEFAULT TRUE,
      failed_attempts      NUMBER(38,0)  NOT NULL DEFAULT 0,
      locked_until         TIMESTAMP_LTZ,
      last_login           TIMESTAMP_LTZ,
      last_ip              VARCHAR(45),
      must_change_password BOOLEAN       NOT NULL DEFAULT FALSE,
      created_at           TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      updated_at           TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (id), UNIQUE (username), UNIQUE (email)` },
  { key: 'ROLES', src: 'AUTH_ROLES', seq: SEQ.ROLES, ddl: `
      id          NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.ROLES}.NEXTVAL,
      name        VARCHAR(50)   NOT NULL,
      description VARCHAR(255),
      is_system   BOOLEAN       NOT NULL DEFAULT FALSE,
      created_at  TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (id), UNIQUE (name)` },
  { key: 'PERMISSIONS', src: 'AUTH_PERMISSIONS', seq: SEQ.PERMISSIONS, ddl: `
      id          NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.PERMISSIONS}.NEXTVAL,
      module      VARCHAR(50)   NOT NULL,
      action      VARCHAR(50)   NOT NULL,
      description VARCHAR(255),
      PRIMARY KEY (id), UNIQUE (module, action)` },
  { key: 'ROLE_PERMS', src: 'AUTH_ROLE_PERMISSIONS', ddl: `
      role_id       NUMBER(38,0) NOT NULL,
      permission_id NUMBER(38,0) NOT NULL,
      PRIMARY KEY (role_id, permission_id)` },
  { key: 'USER_ROLES', src: 'AUTH_USER_ROLES', ddl: `
      user_id NUMBER(38,0) NOT NULL,
      role_id NUMBER(38,0) NOT NULL,
      PRIMARY KEY (user_id, role_id)` },
  { key: 'REFRESH', src: 'AUTH_REFRESH_TOKENS', seq: SEQ.REFRESH, ddl: `
      id          NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.REFRESH}.NEXTVAL,
      user_id     NUMBER(38,0)  NOT NULL,
      token_hash  VARCHAR(255)  NOT NULL,
      ip_address  VARCHAR(45),
      user_agent  VARCHAR(500),
      expires_at  TIMESTAMP_LTZ NOT NULL,
      revoked_at  TIMESTAMP_LTZ,
      created_at  TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (id), UNIQUE (token_hash)` },
  { key: 'RESET', src: 'AUTH_PASSWORD_RESET_TOKENS', seq: SEQ.RESET, optional: true, ddl: `
      id          NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.RESET}.NEXTVAL,
      user_id     NUMBER(38,0)  NOT NULL,
      token_hash  VARCHAR(255)  NOT NULL,
      expires_at  TIMESTAMP_LTZ NOT NULL,
      used_at     TIMESTAMP_LTZ,
      ip_address  VARCHAR(45),
      created_at  TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (id), UNIQUE (token_hash)` },
  { key: 'AUDIT', src: 'AUTH_AUDIT_LOG', seq: SEQ.AUDIT, ddl: `
      id         NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.AUDIT}.NEXTVAL,
      user_id    NUMBER(38,0),
      username   VARCHAR(50),
      action     VARCHAR(100)  NOT NULL,
      resource   VARCHAR(255),
      ip_address VARCHAR(45),
      status     VARCHAR(20)   NOT NULL,
      details    VARCHAR,
      created_at TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (id)` },
];

// Column names in DDL order, lower-case: the lines that start with an identifier.
const columnsOf = (ddl) => ddl.split('\n')
  .map(l => l.trim())
  .filter(l => /^[a-z_]+\s/.test(l))
  .map(l => l.split(/\s+/)[0]);

async function main() {
  const pool = await getPool();

  // ── 1. read SQL Server, and refuse on any column this script does not know ──
  const src = {};
  for (const t of TABLES) {
    const cols = (await pool.request()
      .input('t', t.src)
      .query(`SELECT LOWER(COLUMN_NAME) AS c FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_NAME = @t ORDER BY ORDINAL_POSITION`)).recordset.map(r => r.c);
    if (!cols.length) {
      if (t.optional) { src[t.key] = []; console.log(`${t.src}: not present in SQL Server — created empty`); continue; }
      throw new Error(`${t.src} not found in SQL Server`);
    }
    const want  = columnsOf(t.ddl);
    const extra = cols.filter(c => !want.includes(c));
    if (extra.length) {
      throw new Error(`${t.src} has column(s) this script does not copy: ${extra.join(', ')}. ` +
                      'Add them to the DDL in this script first.');
    }
    const select = want.filter(c => cols.includes(c));
    src[t.key] = (await pool.request()
      .query(`SELECT ${select.map(c => `[${c}]`).join(', ')} FROM ${t.src}`)).recordset;
    console.log(`${t.src}: ${src[t.key].length} row(s) in SQL Server`);
  }

  if (!YES) {
    console.log('\nDry run. Re-run with --yes to create V2RETAIL.APP_AUTH and copy.');
    process.exit(0);
  }

  // ── 2. guard against wiping a live Snowflake copy ──
  if (await sf.tableExists(SCHEMA, 'AUTH_USERS')) {
    const n = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${T.USERS}`));
    if (n > 0 && !FORCE) {
      throw new Error(`${T.USERS} already has ${n} row(s). If the app is already running on ` +
                      'Snowflake, re-copying would undo every user/password change since. ' +
                      'Pass --force only if you are sure.');
    }
  }

  // ── 3. schema, sequences, tables ──
  await sf.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  for (const t of TABLES) {
    if (t.seq) {
      const maxId = src[t.key].reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
      await sf.query(`CREATE OR REPLACE SEQUENCE ${t.seq} START = ${maxId + 1} INCREMENT = 1`);
    }
    await sf.query(`CREATE OR REPLACE TABLE ${T[t.key]} (${t.ddl})`);
  }

  // ── 4. copy ──
  for (const t of TABLES) {
    const rows = src[t.key];
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);
    // Timestamps go in as ISO-8601 UTC ("...Z"). bulkLoad's CSV writer prints a
    // Date as naive local wall-clock text, and the Snowflake session reads naive
    // text in ITS zone — America/Los_Angeles on this account, not IST — which
    // would shift every timestamp by 12h30m. An explicit offset cannot be misread.
    const { rowsLoaded } = await sf.bulkLoad({
      table: T[t.key], columns: cols,
      rows: rows.map(r => cols.map(c => (r[c] instanceof Date ? r[c].toISOString() : r[c]))),
    });
    console.log(`${T[t.key]}: loaded ${rowsLoaded}`);
  }

  // ── 5. verify ──
  let bad = 0;
  for (const t of TABLES) {
    const n = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${T[t.key]}`));
    const ok = n === src[t.key].length;
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${t.src}: SQL Server ${src[t.key].length}, Snowflake ${n}`);
  }
  // Spot-check that timestamps survived the trip unshifted.
  const u = src.USERS.find(r => r.last_login);
  if (u) {
    const sfRow = await sf.queryOne(`SELECT last_login FROM ${T.USERS} WHERE id = @id`, { id: u.id });
    const a = new Date(u.last_login).getTime(), b = new Date(sfRow.LAST_LOGIN).getTime();
    const ok = Math.abs(a - b) < 1000;
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} last_login of user ${u.id}: ${new Date(a).toISOString()} vs ${new Date(b).toISOString()}`);
  }

  if (bad) throw new Error(`${bad} check(s) failed — do NOT start the app on Snowflake auth`);
  console.log('\nDone. Auth now lives in ' + SCHEMA + '.');
  process.exit(0);
}

main().catch(err => { console.error('migration failed:', err.message); process.exit(1); });
