/**
 * Copies the Dump Scheduler's own tables from SQL Server (DEMANFORCASTING) to
 * Snowflake (V2RETAIL.APP_OPS, or DUMP_SF_SCHEMA), creating the schema,
 * sequences and tables as it goes. The app reads them from there through
 * src/db/dumpStore.js (10-Nov-2026), so the scheduler no longer needs DB_SERVER.
 *
 *   DUMP_SCHEDULE      the schedules (cron, config, owner, folder …)
 *   DUMP_SCHEDULE_RUN  the run history (90 days, pruned at boot)
 *   DUMP_MAIL_LOG      one row per failure-mail attempt
 *
 * Run at cutover, with the app stopped so no run row is written mid-copy:
 *
 *   node scripts/migrate-dump-scheduler-to-snowflake.js            # dry run: counts only
 *   node scripts/migrate-dump-scheduler-to-snowflake.js --yes      # create + copy + verify
 *
 * It is a FULL REPLACE: every APP_OPS dump table is recreated from the SQL
 * Server rows. Once the app runs on Snowflake, schedules are edited THERE, so a
 * re-run would throw those edits away. It refuses if DUMP_SCHEDULE or
 * DUMP_SCHEDULE_RUN already has rows unless --force is also passed.
 *
 * SQL Server is only read (plain mssql, NOT src/db/connection — that one runs the
 * startup migrations). Its DUMP_* tables stay as the rollback point.
 *
 * Ids are copied as-is, so LAST_RUN_ID, the run log's SCHEDULE_ID and the mail
 * log's RUN_ID keep pointing at the same rows. Each sequence starts one past
 * the highest copied id.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const mssql = require('mssql');
const sf = require('../src/db/snowflake');
const { SCHEMA, T, SEQ } = require('../src/db/dumpStore');

const YES   = process.argv.includes('--yes');
const FORCE = process.argv.includes('--force');

// Column order here is the copy order; `src` is the SQL Server table. Types follow the
// SQL Server ones: NVARCHAR(n) -> VARCHAR(n), NVARCHAR(MAX) -> VARCHAR, BIT -> BOOLEAN,
// INT -> NUMBER(38,0), DATETIME -> TIMESTAMP_LTZ (absolute instants).
const TABLES = [
  { key: 'SCHEDULE', src: 'DUMP_SCHEDULE', seq: SEQ.SCHEDULE, ddl: `
      ID             NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.SCHEDULE}.NEXTVAL,
      NAME           VARCHAR(150)  NOT NULL,
      VIEW_KIND      VARCHAR(40)   NOT NULL DEFAULT 'plan',
      CRON_EXPR      VARCHAR(120)  NOT NULL,
      TIMEZONE       VARCHAR(64)   NOT NULL DEFAULT 'Asia/Kolkata',
      ENABLED        BOOLEAN       NOT NULL DEFAULT TRUE,
      DESCRIPTION    VARCHAR(500),
      CONFIG_JSON    VARCHAR,
      CREATED_BY     VARCHAR(100),
      CREATED_AT     TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      UPDATED_AT     TIMESTAMP_LTZ,
      LAST_RUN_AT    TIMESTAMP_LTZ,
      LAST_STATUS    VARCHAR(20),
      LAST_RUN_ID    NUMBER(38,0),
      START_AT       TIMESTAMP_LTZ,
      END_AT         TIMESTAMP_LTZ,
      RUN_ONCE       BOOLEAN       NOT NULL DEFAULT FALSE,
      TIMEOUT_MIN    NUMBER(38,0),
      LAST_HOST      VARCHAR(150),
      ALLOWED_ROLES  VARCHAR(500),
      OWNER_USERNAME VARCHAR(100),
      FOLDER         VARCHAR(100),
      PRIMARY KEY (ID)` },
  { key: 'RUN', src: 'DUMP_SCHEDULE_RUN', seq: SEQ.RUN, ddl: `
      ID             NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.RUN}.NEXTVAL,
      SCHEDULE_ID    NUMBER(38,0),
      TRIGGER_TYPE   VARCHAR(20)   NOT NULL DEFAULT 'SCHEDULED',
      STATUS         VARCHAR(20)   NOT NULL DEFAULT 'RUNNING',
      JOB_ID         VARCHAR(80),
      STARTED_AT     TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      COMPLETED_AT   TIMESTAMP_LTZ,
      DURATION_MS    NUMBER(38,0),
      ROWS_SYNCED    NUMBER(38,0),
      TIMING_INFO    VARCHAR(200),
      ERROR_MSG      VARCHAR,
      HOST_NAME      VARCHAR(150),
      ORIGIN_HOST    VARCHAR(150),
      HEARTBEAT_AT   TIMESTAMP_LTZ,
      TRIGGERED_BY   VARCHAR(100),
      PRIMARY KEY (ID)` },
  { key: 'MAIL', src: 'DUMP_MAIL_LOG', seq: SEQ.MAIL, optional: true, ddl: `
      ID             NUMBER(38,0)  NOT NULL DEFAULT ${SEQ.MAIL}.NEXTVAL,
      RUN_ID         NUMBER(38,0),
      SCHEDULE_ID    NUMBER(38,0),
      SCHEDULE_NAME  VARCHAR(200),
      STATUS         VARCHAR(20)   NOT NULL,
      MAIL_TO        VARCHAR(500),
      MAIL_CC        VARCHAR(1000),
      SUBJECT        VARCHAR(400),
      ERROR_MSG      VARCHAR,
      HOST_NAME      VARCHAR(150),
      DURATION_MS    NUMBER(38,0),
      CREATED_AT     TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
      PRIMARY KEY (ID)` },
];

// Column names in DDL order: the lines that start with an identifier (not the PRIMARY KEY line).
const columnsOf = (ddl) => ddl.split('\n')
  .map(l => l.trim())
  .filter(l => /^[A-Z_]+\s/.test(l) && !l.startsWith('PRIMARY KEY'))
  .map(l => l.split(/\s+/)[0]);

async function main() {
  // useUTC:false exactly as src/db/connection.js: DATETIME is the server's local wall clock, so a
  // Date built in this (IST) process is the right instant and toISOString() below is exact.
  const pool = await mssql.connect({
    server: process.env.DB_SERVER, database: process.env.DB_DATABASE,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    requestTimeout: 600000,
    options: { trustServerCertificate: process.env.DB_TRUST_CERT === 'true', enableArithAbort: true, useUTC: false },
  });

  // ── 1. read SQL Server, and refuse on any column this script does not know ──
  const src = {};
  for (const t of TABLES) {
    const cols = (await pool.request()
      .input('t', t.src)
      .query(`SELECT UPPER(COLUMN_NAME) AS c FROM INFORMATION_SCHEMA.COLUMNS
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
      .query(`SELECT ${select.map(c => `[${c}] AS [${c}]`).join(', ')} FROM dbo.${t.src}`)).recordset;
    console.log(`${t.src}: ${src[t.key].length} row(s) in SQL Server`);
  }
  await pool.close();

  if (!YES) {
    console.log(`\nDry run. Re-run with --yes to create ${SCHEMA} and copy.`);
    process.exit(0);
  }

  // ── 2. guard against wiping a live Snowflake copy ──
  for (const [key, name] of [['SCHEDULE', 'DUMP_SCHEDULE'], ['RUN', 'DUMP_SCHEDULE_RUN']]) {
    if (await sf.tableExists(SCHEMA, name)) {
      const n = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${T[key]}`));
      if (n > 0 && !FORCE) {
        throw new Error(`${T[key]} already has ${n} row(s). If the app is already running on ` +
                        'Snowflake, re-copying would undo every schedule change and run since. ' +
                        'Pass --force only if you are sure.');
      }
    }
  }

  // ── 3. schema, sequences, tables ──
  await sf.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
  for (const t of TABLES) {
    const maxId = src[t.key].reduce((m, r) => Math.max(m, Number(r.ID) || 0), 0);
    await sf.query(`CREATE OR REPLACE SEQUENCE ${t.seq} START = ${maxId + 1} INCREMENT = 1`);
    await sf.query(`CREATE OR REPLACE TABLE ${T[t.key]} (${t.ddl})`);
  }

  // ── 4. copy ──
  for (const t of TABLES) {
    const rows = src[t.key];
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);
    // Timestamps go in as ISO-8601 UTC ("...Z"): bulkLoad's CSV writer prints a Date as naive
    // wall-clock text, which the Snowflake session (America/Los_Angeles on this account) would
    // misread by 12h30m. An explicit offset cannot be misread. BIT arrives as true / false.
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
  const en = src.SCHEDULE.filter(r => r.ENABLED === true || r.ENABLED === 1).length;
  const sfEn = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${T.SCHEDULE} WHERE ENABLED = TRUE`));
  if (en !== sfEn) bad++;
  console.log(`${en === sfEn ? 'OK  ' : 'FAIL'} enabled schedules: SQL Server ${en}, Snowflake ${sfEn}`);
  // Spot-check that timestamps survived the trip unshifted.
  const s = src.SCHEDULE.find(r => r.LAST_RUN_AT);
  if (s) {
    const sfRow = await sf.queryOne(`SELECT LAST_RUN_AT FROM ${T.SCHEDULE} WHERE ID = @id`, { id: s.ID });
    const a = new Date(s.LAST_RUN_AT).getTime(), b = new Date(sfRow.LAST_RUN_AT).getTime();
    const ok = Math.abs(a - b) < 1000;
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} LAST_RUN_AT of schedule ${s.ID}: ${new Date(a).toISOString()} vs ${new Date(b).toISOString()}`);
  }

  if (bad) throw new Error(`${bad} check(s) failed — do NOT start the app on the Snowflake dump scheduler`);
  console.log('\nDone. The Dump Scheduler tables now live in ' + SCHEMA + '.');
  process.exit(0);
}

main().catch(err => { console.error('migration failed:', err.message); process.exit(1); });
