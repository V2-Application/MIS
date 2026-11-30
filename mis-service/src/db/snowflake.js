'use strict';
/* ============================================================================
   snowflake.js — AKASH SIR MODULE : the Snowflake data-access adapter
   ----------------------------------------------------------------------------
   Every /api/aks-* route goes through here instead of ../db/connection (mssql).
   The existing MSSQL modules are untouched.

   This file exists so the ported route code can stay readable and diffable
   against the MSSQL original. Four things are solved here ONCE so no call site
   has to think about them (see plan sheet 08):

     1. NAMED BINDS.  mssql uses request.input('fy', v) + "@fy" in the SQL.
        Snowflake takes positional binds. query() accepts the SAME named-param
        object and rewrites @name -> ? in order, so a ported query differs from
        its MSSQL original by as little as possible.

     2. UPPERCASE KEYS.  Snowflake upper-cases unquoted identifiers, so rows
        come back as { MAJ_CAT: ... }. Frontend/Python code reading row.Maj_Cat
        would silently get undefined and render a blank cell rather than throw.
        Rows are returned with keys exactly as Snowflake gives them (UPPERCASE)
        AND, when asked, a case-insensitive accessor is available. Normalising
        HERE is what keeps 300 call sites from each getting it wrong.

     3. BULK LOAD.  Row-by-row INSERT through the driver is the single easiest
        way to make Snowflake feel broken: per-statement latency is ~100-300ms
        versus ~1-5ms on local SQL Server, so a 1,000-row loop goes from 3
        seconds to 5 minutes. bulkLoad() stages a CSV and COPY INTOs it.

     4. POOLING.  snowflake-sdk connections are expensive to open. A small pool
        is kept warm and handed out per request.

   Plan reference: docs/AKASH_SIR_MODULE_Snowflake_Migration_Plan.xlsx
                   sheet 07 (medallion), sheet 08 (conversion rules).
   ============================================================================ */

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const zlib = require('zlib');
const { randomUUID, createPrivateKey } = require('crypto');

const { SfPool } = require('../utils/sfPool');

let snowflake = null;
try { snowflake = require('snowflake-sdk'); } catch (_) { /* surfaced on first use */ }

// ── Configuration ───────────────────────────────────────────────────────────
// SF_* env vars are already set for the existing Snowflake modules. The AKS_*
// overrides let this module point somewhere else (e.g. a dev clone) without
// disturbing the D-Weekly / Transfer In stack that shares the same account.
const CFG = {
  account:   process.env.AKS_SF_ACCOUNT   || process.env.SF_ACCOUNT,
  username:  process.env.AKS_SF_USER      || process.env.SF_USER,
  password:  process.env.AKS_SF_PASSWORD  || process.env.SF_PASSWORD,
  // Key-pair auth. Snowflake enforces MFA on users typed PERSON *or NULL*, which
  // on 2026-09-23 killed every scheduled job on this stack at once: a driver has
  // no way to answer a TOTP prompt. Key-pair is exempt, because holding the key
  // IS the second factor. Set SF_PRIVATE_KEY_PATH and it wins over the password.
  privateKeyPath: process.env.AKS_SF_PRIVATE_KEY_PATH || process.env.SF_PRIVATE_KEY_PATH,
  privateKeyPass: process.env.AKS_SF_PRIVATE_KEY_PASSPHRASE
                  || process.env.SF_PRIVATE_KEY_PASSPHRASE,
  database:  process.env.AKS_SF_DATABASE  || process.env.SF_DATABASE || 'V2RETAIL',
  // Deliberately NOT SF_SCHEMA — that is GOLD (another team's schema, read by
  // the live Transfer In module). This module owns AKS_*; see plan sheet 07 §2.
  schema:    process.env.AKS_SF_SCHEMA    || 'AKS_SILVER',
  warehouse: process.env.AKS_SF_WAREHOUSE || 'AKS_WH_XS',
  role:      process.env.AKS_SF_ROLE      || undefined,
};

// Schema names are referenced as constants rather than typed as literals in 400
// query strings, so a rename is one edit here.
const SCHEMA = {
  BRONZE: `${CFG.database}.AKS_BRONZE`,
  SILVER: `${CFG.database}.AKS_SILVER`,
  GOLD:   `${CFG.database}.AKS_GOLD`,
  OPS:    `${CFG.database}.AKS_OPS`,
};

const STAGE = {
  UPLOAD:    `@${SCHEMA.BRONZE}.STG_AKS_UPLOAD`,
  MIGRATION: `@${SCHEMA.BRONZE}.STG_AKS_MIGRATION`,
  UNLOAD:    `@${SCHEMA.GOLD}.STG_AKS_UNLOAD`,
};

const POOL_MAX      = Number(process.env.AKS_SF_POOL_MAX || 6);
const CONNECT_RETRY = 3;

// ── Connection pools ────────────────────────────────────────────────────────
// snowflake-sdk ships its own pool, but it is callback-based and its checkout
// semantics differ across versions. A small explicit pool is easier to reason
// about and lets us validate a connection before handing it out — a Snowflake
// connection can be dropped server-side after a long idle period and the SDK
// does not always notice until the next statement fails. (utils/sfPool.js)
//
// POOLS (30-Nov-2026). Statements can run up to 30 minutes, and the old single
// pool queued waiters forever: six long exports held every connection and every
// dropdown on every page hung behind them. Two changes:
//
//   1. ACQUIRE TIMEOUT. A caller that cannot get a connection within
//      AKS_SF_ACQUIRE_TIMEOUT_MS (default 120 s) is rejected with a clear
//      "Snowflake is busy" error (code AKS_SF_ACQUIRE_TIMEOUT) instead of hanging.
//
//   2. A SEPARATE LONG POOL, strictly OPT-IN: pass { long: true } in the opts of
//      query / queryOne / scalar / batch / transaction / stream / unload (or in the
//      bulkLoad spec). Such work runs on its own AKS_SF_LONG_POOL_MAX (default 2)
//      connections, so it can never occupy the interactive pool. It is opt-in by an
//      explicit flag rather than inferred from opts.timeout on purpose: a caller's
//      timeout is a ceiling, not a duration (UI reads pass timeout: 600), and routing
//      on it would silently move existing calls onto a 2-connection pool. Without
//      { long: true } every call behaves exactly as before, apart from the timeout.
//      The long pool waits longer by default (AKS_SF_LONG_ACQUIRE_TIMEOUT_MS,
//      default 30 min = the longest statement), because queuing is normal there.
const ACQUIRE_TIMEOUT_MS      = Number(process.env.AKS_SF_ACQUIRE_TIMEOUT_MS ?? 120000);
const LONG_POOL_MAX           = Number(process.env.AKS_SF_LONG_POOL_MAX || 2);
const LONG_ACQUIRE_TIMEOUT_MS = Number(process.env.AKS_SF_LONG_ACQUIRE_TIMEOUT_MS ?? 30 * 60 * 1000);

const mainPool = new SfPool({
  name: 'interactive', max: POOL_MAX, acquireTimeoutMs: ACQUIRE_TIMEOUT_MS,
  open: () => openConnection(), destroy: c => destroy(c),
});
const longPool = new SfPool({
  name: 'long-running', max: LONG_POOL_MAX, acquireTimeoutMs: LONG_ACQUIRE_TIMEOUT_MS,
  open: () => openConnection(), destroy: c => destroy(c),
});
const poolFor = opts => (opts && opts.long === true ? longPool : mainPool);

function assertDriver() {
  if (!snowflake) {
    throw new Error(
      'snowflake-sdk is not installed in planning-service. Run: npm i snowflake-sdk');
  }
}

function assertConfig() {
  // A password is no longer required — a private key is the other way to satisfy
  // this, and the only one this account still accepts for a batch user.
  const missing = ['account', 'username'].filter(k => !CFG[k]);
  if (missing.length) {
    throw new Error(
      `Snowflake config incomplete — missing ${missing.map(m => 'SF_' + m.toUpperCase()).join(', ')}. ` +
      'Set SF_ACCOUNT / SF_USER (or the AKS_SF_* overrides) in planning-service/.env');
  }
  if (!CFG.privateKeyPath && !CFG.password) {
    throw new Error(
      'Snowflake has no usable credential — set SF_PRIVATE_KEY_PATH to the .p8 key ' +
      "(preferred; password auth is refused by this account's MFA policy) " +
      'or SF_PASSWORD as a fallback.');
  }
}

/**
 * The private key as an unencrypted PKCS#8 PEM string, cached.
 *
 * Read through node's crypto rather than handed to the SDK as `privateKeyPath`,
 * so an encrypted and an unencrypted .p8 take the same path and a bad passphrase
 * fails HERE with a readable message — not inside the driver on the first query
 * of a 6:30 AM batch.
 */
let _pemCache = null;
function privateKeyPem() {
  if (_pemCache) return _pemCache;
  let raw;
  try {
    raw = fs.readFileSync(CFG.privateKeyPath);
  } catch (e) {
    throw new Error(
      `Snowflake key-pair auth is configured but the key file could not be read: ` +
      `${CFG.privateKeyPath} (${e.code || e.message}). ` +
      'Point SF_PRIVATE_KEY_PATH at the .p8 file, or unset it to fall back to password auth.');
  }
  try {
    const key = createPrivateKey(
      CFG.privateKeyPass ? { key: raw, passphrase: CFG.privateKeyPass } : raw);
    _pemCache = key.export({ type: 'pkcs8', format: 'pem' });
  } catch (e) {
    throw new Error(
      `Could not parse ${CFG.privateKeyPath} as a PKCS#8 private key: ${e.message}. ` +
      'An encrypted .p8 needs SF_PRIVATE_KEY_PASSPHRASE; a -nocrypt key must NOT have one.');
  }
  return _pemCache;
}

/** Whichever credential is configured — key-pair wins. */
function authOptions() {
  if (CFG.privateKeyPath) {
    return { authenticator: 'SNOWFLAKE_JWT', privateKey: privateKeyPem() };
  }
  return { password: CFG.password };
}

function rawConnect() {
  return new Promise((resolve, reject) => {
    const conn = snowflake.createConnection({
      account:   CFG.account,
      username:  CFG.username,
      ...authOptions(),
      database:  CFG.database,
      schema:    CFG.schema,
      warehouse: CFG.warehouse,
      ...(CFG.role ? { role: CFG.role } : {}),
      clientSessionKeepAlive: true,
      // The session default. Individual TIMESTAMP columns still carry their own
      // type; this only affects untyped literals. Pinned so a change to the
      // account default cannot shift date-bucketed aggregates (plan sheet 08).
      timezone: 'Asia/Kolkata',
    });
    conn.connect(err => (err ? reject(err) : resolve(conn)));
  });
}

async function openConnection() {
  assertDriver();
  assertConfig();
  let lastErr;
  for (let attempt = 1; attempt <= CONNECT_RETRY; attempt++) {
    try {
      return await rawConnect();
    } catch (err) {
      lastErr = err;
      if (attempt < CONNECT_RETRY) {
        await new Promise(r => setTimeout(r, 400 * attempt));
      }
    }
  }
  throw new Error(`Snowflake connect failed after ${CONNECT_RETRY} attempts: ${lastErr.message}`);
}

/** A connection from the pool the opts select (see POOLS above). */
function acquire(opts) {
  return poolFor(opts).acquire();
}

/** Back to the pool it came from (each connection remembers its pool). */
function release(conn, broken = false) {
  (conn._aksPool || mainPool).release(conn, broken);
}

function destroy(conn) {
  try { conn.destroy(() => {}); } catch (_) { /* already gone */ }
}

/* STATEMENT TIMEOUTS ARE SESSION STATE, and sessions are pooled. query({timeout})
   used to ALTER SESSION and never undo it, so the next borrower of that connection
   ran under someone else's limit: a 300 s cap meant for a UI count could land on an
   engine statement that needs an hour. Each connection now remembers what it was set
   to; a caller that asks for no timeout gets the session default back first. The
   UNSET costs a round trip only on a connection that actually carries a leftover. */
async function syncTimeout(conn, want) {
  const target = want ? Number(want) : null;
  const current = conn._aksStmtTimeout || null;
  if (target === current) return;
  if (target) {
    await execRaw(conn, `ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = ${target}`, []);
  } else {
    await execRaw(conn, 'ALTER SESSION UNSET STATEMENT_TIMEOUT_IN_SECONDS', []);
  }
  conn._aksStmtTimeout = target;
}

// ── Named-bind rewriting ────────────────────────────────────────────────────
// "WHERE FY = @fy AND ST_CD IN (@a, @b)" + { fy, a, b }
//   -> "WHERE FY = ? AND ST_CD IN (?, ?)" + [fy, a, b]
//
// Deliberately conservative:
//   * skips @@name (T-SQL system variables — should not survive the port, but
//     if one does, better to fail loudly on an unknown token than bind it),
//   * skips anything inside a single-quoted literal or a -- / /* */ comment,
//     so an email address or a comment mentioning @fy is left alone.
// An unknown @name is an error, not a silent NULL — a typo'd bind name that
// quietly became NULL would produce wrong rows, not an exception.
function bindNamed(sql, params) {
  if (!params || typeof params !== 'object') return { sql, binds: [] };

  const binds   = [];
  const known   = new Map(Object.entries(params).map(([k, v]) => [k.toLowerCase(), v]));
  const used    = new Set();
  let   out     = '';
  let   i       = 0;
  const n       = sql.length;

  while (i < n) {
    const ch = sql[i];

    // ── single-quoted literal ──
    if (ch === "'") {
      const start = i++;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }  // escaped ''
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      out += sql.slice(start, i);
      continue;
    }
    // ── double-quoted identifier ──
    if (ch === '"') {
      const start = i++;
      while (i < n && sql[i] !== '"') i++;
      i++;
      out += sql.slice(start, i);
      continue;
    }
    // ── line comment ──
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i;
      while (i < n && sql[i] !== '\n') i++;
      out += sql.slice(start, i);
      continue;
    }
    // ── block comment ──
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += sql.slice(start, Math.min(i, n));
      continue;
    }
    // ── @name ──
    if (ch === '@') {
      if (sql[i + 1] === '@') { out += '@@'; i += 2; continue; }
      const m = /^@([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i));
      if (m) {
        const key = m[1].toLowerCase();
        if (!known.has(key)) {
          throw new Error(
            `Snowflake bind error: SQL references @${m[1]} but no such parameter was supplied. ` +
            `Supplied: ${[...known.keys()].join(', ') || '(none)'}`);
        }
        binds.push(known.get(key));
        used.add(key);
        out += '?';
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }

  // An unused parameter is usually a leftover from the MSSQL original after a
  // WHERE clause was rewritten. Harmless at runtime, but it hides drift, so
  // surface it in the log rather than silently accepting it.
  for (const key of known.keys()) {
    if (!used.has(key)) {
      console.warn(`[aks-sf] parameter "${key}" supplied but not referenced in the SQL`);
    }
  }
  return { sql: out, binds };
}

// ── Row shaping ─────────────────────────────────────────────────────────────
// Snowflake returns UPPERCASE keys. Ported code that reads row.MAJ_CAT works
// unchanged; code carried over from a mixed-case MSSQL result would not. This
// attaches a case-insensitive proxy so BOTH work, without copying the row.
//
// Only applied when { ci: true } is passed, because a Proxy per row is real
// overhead on a 500k-row read and most ported code already uses UPPERCASE.
function ciRow(row) {
  const lookup = new Map(Object.keys(row).map(k => [k.toLowerCase(), k]));
  return new Proxy(row, {
    get(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        const real = lookup.get(prop.toLowerCase());
        if (real !== undefined) return target[real];
      }
      return target[prop];
    },
    has(target, prop) {
      return (prop in target) ||
             (typeof prop === 'string' && lookup.has(prop.toLowerCase()));
    },
  });
}

// ── Core: query ─────────────────────────────────────────────────────────────
/**
 * Run a statement and return all rows.
 *
 * @param {string} sql        SQL, optionally with @named binds.
 * @param {object} [params]   Named bind values, mssql-style.
 * @param {object} [opts]
 * @param {boolean} [opts.ci]         wrap rows for case-insensitive access
 * @param {string}  [opts.warehouse]  run on a different warehouse (e.g. AKS_WH_L)
 * @param {number}  [opts.timeout]    statement timeout in seconds
 * @param {boolean} [opts.long]       run on the separate long-running pool (see POOLS)
 * @returns {Promise<Array<object>>}
 */
async function query(sql, params = {}, opts = {}) {
  const { sql: text, binds } = bindNamed(sql, params);
  const conn = await acquire(opts);
  let broken = false;
  try {
    if (opts.warehouse) {
      await execRaw(conn, `USE WAREHOUSE ${opts.warehouse}`, []);
    }
    await syncTimeout(conn, opts.timeout);
    const rows = await execRaw(conn, text, binds);
    return opts.ci ? rows.map(ciRow) : rows;
  } catch (err) {
    broken = isFatal(err);
    throw enrich(err, text);
  } finally {
    if (opts.warehouse && !broken) {
      // Put the connection back the way we found it, or the next borrower
      // inherits a LARGE warehouse for a dropdown query.
      try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    }
    release(conn, broken);
  }
}

/** Run a statement, return the first row (or null). */
async function queryOne(sql, params = {}, opts = {}) {
  const rows = await query(sql, params, opts);
  return rows.length ? rows[0] : null;
}

/** Run a statement, return the first column of the first row (or null). */
async function scalar(sql, params = {}, opts = {}) {
  const row = await queryOne(sql, params, opts);
  if (!row) return null;
  const keys = Object.keys(row);
  return keys.length ? row[keys[0]] : null;
}

/**
 * Run several statements on ONE connection, in order.
 * Use this where the MSSQL original relied on session state or a transaction.
 * NOTE: DDL auto-commits in Snowflake, so a block mixing DDL and DML is NOT
 * atomic — do the DDL first and make it idempotent (plan sheet 08).
 */
async function batch(statements, opts = {}) {
  const conn = await acquire(opts);
  let broken = false;
  const results = [];
  /* multiPrefix: send the first N statements as ONE multi-statement request instead of
     N round-trips, then continue serially. For a batch whose leading statements are
     pure side effect (CREATE TEMPORARY TABLE / UPDATE) and whose results are discarded,
     this is latency-free correctness: same statements, same order, same session.

     WHY IT MATTERS. On this account a round-trip is ~453 ms while the work is often
     single-digit ms — measured on AKS_WH_L, an UPDATE touching 32,000 rows cost 606 ms
     against 600 ms for one touching NO rows. So a long batch is priced by its statement
     COUNT, not its data. The CO Options "All Months" Run issues 200 statements.

     It stays on THIS connection deliberately. Every statement in that prefix creates a
     session-scoped TEMPORARY TABLE, and the tail SELECT has to see them — a helper that
     acquired its own connection would build the tables somewhere the tail cannot look.

     Results for the grouped statements come back as empty arrays, one per statement, so
     positional indexing into the return value is unchanged. Snowflake's driver hands
     back only the last statement's rows for a multi-statement request anyway, which is
     why the prefix must be side-effect-only. */
  const prefix = Math.min(Math.max(0, Number(opts.multiPrefix) || 0), statements.length);
  try {
    await syncTimeout(conn, opts.timeout);
    if (opts.warehouse) await execRaw(conn, `USE WAREHOUSE ${opts.warehouse}`, []);
    if (prefix > 1) {
      /* ONLY BIND-FREE STATEMENTS CAN BE GROUPED. bindNamed emits positional `?`, and
         SYSTEM$MULTISTMT does not distribute those across the statements of a request —
         it fails with "Bind variable ? not set" regardless of how the bind array is
         ordered. So a statement carrying binds runs on its own and merely splits the
         run; the bind-free statements around it still group.

         Not a real limitation for the case that matters: the 143 statements of the
         unrolled month chain all carry `params: {}`, and they are ~122 s of the ~184 s
         an All-Months CO Options Run spends here. */
      let group = [];
      const flush = async () => {
        if (!group.length) return;
        if (group.length === 1) {
          const b = bindNamed(group[0].sql, group[0].params);
          results.push(await execRaw(conn, b.sql, b.binds));
        } else {
          // Trailing semicolons would join into an empty statement, which Snowflake
          // counts and then rejects for not matching MULTI_STATEMENT_COUNT.
          const texts = group.map(g => String(bindNamed(g.sql, g.params).sql)
            .trim().replace(/;\s*$/, ''));
          await execMulti(conn, texts.join(';\n'), [], texts.length);
          for (let i = 0; i < texts.length; i++) results.push([]);
        }
        group = [];
      };
      for (const st of statements.slice(0, prefix)) {
        const { sql, params } = typeof st === 'string' ? { sql: st, params: {} } : st;
        const b = bindNamed(sql, params);
        if (b.binds && b.binds.length) {
          await flush();
          results.push(await execRaw(conn, b.sql, b.binds));
        } else {
          group.push({ sql, params });
        }
      }
      await flush();
    }
    for (const st of statements.slice(prefix > 1 ? prefix : 0)) {
      const { sql, params } = typeof st === 'string' ? { sql: st, params: {} } : st;
      const { sql: text, binds } = bindNamed(sql, params);
      results.push(await execRaw(conn, text, binds));
    }
    return results;
  } catch (err) {
    broken = isFatal(err);
    throw err;
  } finally {
    if (opts.warehouse && !broken) {
      try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    }
    release(conn, broken);
  }
}

/**
 * Run statements inside an explicit transaction.
 * DML only — see the DDL caveat on batch().
 */
async function transaction(fn, opts = {}) {
  const conn = await acquire(opts);
  let broken = false;
  let open   = false;
  try {
    await syncTimeout(conn, opts.timeout);
    if (opts.warehouse) await execRaw(conn, `USE WAREHOUSE ${opts.warehouse}`, []);
    await execRaw(conn, 'BEGIN', []);
    open = true;
    const scoped = (sql, params = {}) => {
      const { sql: text, binds } = bindNamed(sql, params);
      return execRaw(conn, text, binds);
    };
    const out = await fn(scoped);
    await execRaw(conn, 'COMMIT', []);
    open = false;
    return out;
  } catch (err) {
    if (open) {
      try { await execRaw(conn, 'ROLLBACK', []); } catch (_) { broken = true; }
    }
    broken = broken || isFatal(err);
    throw err;
  } finally {
    if (opts.warehouse && !broken) {
      try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    }
    release(conn, broken);
  }
}

/**
 * Stream a large result set row-by-row without materialising it.
 * Use for exports and reconciliation, where the row count can be millions and
 * an array would exhaust the heap (this service has been OOM-killed before by
 * holding a whole wide result in memory).
 *
 * @param {function(object): (void|Promise<void>)} onRow
 * @returns {Promise<number>} rows consumed
 */
async function stream(sql, params = {}, onRow, opts = {}) {
  const { sql: text, binds } = bindNamed(sql, params);
  const conn = await acquire(opts);
  let broken = false;
  try {
    await syncTimeout(conn, opts.timeout);
    if (opts.warehouse) await execRaw(conn, `USE WAREHOUSE ${opts.warehouse}`, []);
    return await new Promise((resolve, reject) => {
      let count = 0;
      let rs = null;
      let settled = false;
      /* A consumer that throws or rejects (e.g. the HTTP client went away mid-export) STOPS the
         row stream: it used to be left paused, still holding its fetched chunks, while the
         connection went back to the pool. */
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try { if (rs && typeof rs.destroy === 'function') rs.destroy(); } catch (_) { /* gone */ }
        reject(e);
      };
      const stmt = conn.execute({
        sqlText: text,
        binds,
        streamResult: true,
        complete: (err) => {
          if (err) return fail(enrich(err, text));
          rs = stmt.streamRows();
          // Result column names + types ('text', 'fixed', 'date', ...) before the first row, for
          // writers that treat text and numbers differently (blank text -> 'NA').
          if (opts.onColumns) {
            try { opts.onColumns(stmt.getColumns().map(c => ({ name: c.getName(), type: c.getType() }))); }
            catch (_) { /* metadata is best-effort; the rows still stream */ }
          }
          rs.on('error', fail);
          rs.on('data', row => {
            if (settled) return;
            count++;
            let maybe;
            try { maybe = onRow(opts.ci ? ciRow(row) : row); } catch (e) { return fail(e); }
            // Support async consumers with backpressure.
            if (maybe && typeof maybe.then === 'function') {
              rs.pause();
              maybe.then(() => { if (!settled) rs.resume(); }, fail);
            }
          });
          rs.on('end', () => { if (!settled) { settled = true; resolve(count); } });
        },
      });
    });
  } catch (err) {
    broken = isFatal(err);
    throw err;
  } finally {
    if (opts.warehouse && !broken) {
      try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    }
    release(conn, broken);
  }
}

// ── Bulk load: stage + COPY INTO ────────────────────────────────────────────
/**
 * Load rows into a table via a staged gzipped CSV.
 *
 * This is the ONLY sanctioned write path for more than a handful of rows.
 * An explicit column list is always emitted, because column-order drift is the
 * failure mode that produces plausible wrong numbers rather than an error
 * (plan sheet 12 §1).
 *
 * @param {object}   spec
 * @param {string}   spec.table     fully qualified target, e.g. SCHEMA.BRONZE + '.BRZ_ST_MASTER'
 * @param {string[]} spec.columns   target column names, in the order values are supplied
 * @param {Array<Array>|AsyncIterable<Array>} spec.rows  arrays of values matching `columns`
 * @param {string}   [spec.stage]   stage to land the file in (default upload stage)
 * @param {boolean}  [spec.truncate] TRUNCATE the target before loading
 * @param {string}   [spec.deleteWhere] DELETE FROM target WHERE <this> before loading
 *                                      (replace-by-scope; mutually exclusive with truncate)
 * @param {object}   [spec.deleteParams] binds for deleteWhere
 * @param {boolean}  [spec.long]  run on the separate long-running pool (see POOLS)
 * @returns {Promise<{rowsWritten:number, rowsLoaded:number, file:string}>}
 */
async function bulkLoad(spec) {
  const {
    table, columns, rows,
    stage = STAGE.UPLOAD,
    truncate = false,
    deleteWhere = null,
    deleteParams = {},
    warehouse = null,   // resolved AFTER staging, from the real file size -- see below
  } = spec;

  if (!table)             throw new Error('bulkLoad: table is required');
  if (!columns || !columns.length) throw new Error('bulkLoad: columns is required');
  if (truncate && deleteWhere)     throw new Error('bulkLoad: pass truncate OR deleteWhere, not both');

  const token   = `${sanitizeName(table)}_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const tmpFile = path.join(os.tmpdir(), `aks_${token}.csv.gz`);

  // ── 1. write the gzipped CSV ──
  let rowsWritten = 0;
  await new Promise((resolve, reject) => {
    const gzip = zlib.createGzip();
    const out  = fs.createWriteStream(tmpFile);
    gzip.pipe(out);
    out.on('error', reject);
    gzip.on('error', reject);
    out.on('finish', resolve);

    /* Lines are written in BATCHES, and the loop waits on 'drain'. One
       gzip.write per row was the slow part of a big upload: measured
       2026-09-23, the 546,786-row LYSP Master file spent 65s here (17.8s
       offline) against 3.4s batched -- and with no backpressure every row was
       buffered in memory until gzip caught up. */
    const BATCH = 5000;
    const flush = async (lines) => {
      if (!gzip.write(lines.join('\n') + '\n')) await new Promise(r => gzip.once('drain', r));
    };
    (async () => {
      // Header row so SKIP_HEADER=1 in FF_AKS_CSV is satisfied and the file is
      // human-readable if a load fails and someone downloads it to look.
      gzip.write(columns.map(csvCell).join(',') + '\n');
      let batch = [];
      for await (const row of rows) {
        batch.push(row.map(csvCell).join(','));
        rowsWritten++;
        if (batch.length >= BATCH) { await flush(batch); batch = []; }
      }
      if (batch.length) await flush(batch);
      gzip.end();
    })().catch(reject);
  });

  if (rowsWritten === 0) {
    fs.promises.unlink(tmpFile).catch(() => {});
    // Still honour the clear-out: an upload of an empty file for a scope is a
    // legitimate "there is nothing for this scope" instruction.
    const wh0 = warehouse || process.env.AKS_SF_LOAD_WAREHOUSE || CFG.warehouse;
    if (truncate)         await query(`TRUNCATE TABLE ${table}`, {}, { warehouse: wh0, long: spec.long === true });
    else if (deleteWhere) await query(`DELETE FROM ${table} WHERE ${deleteWhere}`, deleteParams, { warehouse: wh0, long: spec.long === true });
    return { rowsWritten: 0, rowsLoaded: 0, file: null };
  }

  /* ── 1b. pick the warehouse from the STAGED SIZE ──────────────────────────
     A master-data upload is kilobytes and its COPY is about one second of work.
     Sending it to AKS_WH_L (the engine warehouse) meant it queued behind whatever
     compute run was in flight: measured 2026-09-01, a 493-row / 27 KB Product
     Master COPY took 97s of which 96s was QUEUE, while AKS_WH_XS sat at
     running=0, queued=0. The same file loads in ~1s when the queue is empty, and
     a 3,508,488-row load finished in 35s -- so size was never the problem.

     AKS_WH_XS's own comment already states the intended split: "interactive UI
     reads" on XS, "heavy engine runs deliberately route to AKS_WH_L". A 27 KB
     COPY is not a heavy engine run. Big loads still go to AKS_WH_L, where the
     extra compute actually earns its queue.

     AKS_SF_LOAD_WAREHOUSE still pins one warehouse for every load if set. */
  const SMALL_LOAD_BYTES = Number(process.env.AKS_SF_SMALL_LOAD_BYTES || 8 * 1024 * 1024);
  let stagedBytes = 0;
  try { stagedBytes = (await fs.promises.stat(tmpFile)).size; } catch (_) { /* fall through to L */ }
  const wh = warehouse
    || process.env.AKS_SF_LOAD_WAREHOUSE
    || (stagedBytes > 0 && stagedBytes <= SMALL_LOAD_BYTES ? CFG.warehouse : 'AKS_WH_L');

  // ── 2. PUT + COPY INTO on ONE connection ──
  // PUT is connection-scoped: the file lands in that session's view of the
  // stage, so the COPY must run on the same connection.
  const conn = await acquire(spec);
  let broken = false;
  try {
    await syncTimeout(conn, null);
    await execRaw(conn, `USE WAREHOUSE ${wh}`, []);

    const putPath = tmpFile.replace(/\\/g, '/');
    await execRaw(conn,
      `PUT 'file://${putPath}' ${stage}/${token}/ AUTO_COMPRESS = FALSE OVERWRITE = TRUE`, []);

    if (truncate) {
      await execRaw(conn, `TRUNCATE TABLE ${table}`, []);
    } else if (deleteWhere) {
      const { sql, binds } = bindNamed(`DELETE FROM ${table} WHERE ${deleteWhere}`, deleteParams);
      await execRaw(conn, sql, binds);
    }

    const copyRes = await execRaw(conn, `
      COPY INTO ${table} (${columns.join(', ')})
      FROM ${stage}/${token}/
      FILE_FORMAT = (FORMAT_NAME = ${SCHEMA.BRONZE}.FF_AKS_CSV)
      ON_ERROR = ABORT_STATEMENT
      PURGE = TRUE`, []);

    // COPY returns one row per file: file, status, rows_parsed, rows_loaded, ...
    const rowsLoaded = copyRes.reduce(
      (sum, r) => sum + Number(r.rows_loaded ?? r.ROWS_LOADED ?? 0), 0);

    // ON_ERROR=ABORT_STATEMENT means a mismatch should have thrown, but a
    // silent short load is exactly the kind of thing that must not pass.
    if (rowsLoaded !== rowsWritten) {
      throw new Error(
        `bulkLoad row-count mismatch on ${table}: wrote ${rowsWritten} rows to the stage but ` +
        `COPY INTO loaded ${rowsLoaded}. The load has been left in place for inspection — ` +
        `do NOT treat this as a successful upload.`);
    }

    return { rowsWritten, rowsLoaded, file: `${stage}/${token}/`, warehouse: wh, stagedBytes };
  } catch (err) {
    broken = isFatal(err);
    throw enrich(err, `COPY INTO ${table}`);
  } finally {
    try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    release(conn, broken);
    fs.promises.unlink(tmpFile).catch(() => {});
  }
}

/**
 * Unload a query to the stage and return the staged path, for export paths.
 * Mirrors the pattern already proven in the D-Report dump path, including the
 * per-key directory that fixed the basename-collision bug found there
 * (COPY ... PARTITION BY basenames are unique only per directory, and GET
 * flattens — so each key gets its own directory).
 */
async function unload(sql, params = {}, opts = {}) {
  const token = `unload_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const dest  = `${STAGE.UNLOAD}/${token}/`;
  const { sql: text, binds } = bindNamed(sql, params);
  const conn = await acquire(opts);
  let broken = false;
  try {
    await syncTimeout(conn, opts.timeout);
    await execRaw(conn, `USE WAREHOUSE ${opts.warehouse || 'AKS_WH_XL'}`, []);
    const res = await execRaw(conn, `
      COPY INTO ${dest}
      FROM (${text})
      FILE_FORMAT = (TYPE = CSV FIELD_OPTIONALLY_ENCLOSED_BY = '"' COMPRESSION = GZIP)
      HEADER = TRUE
      MAX_FILE_SIZE = ${Number(opts.maxFileSize || 250_000_000)}
      OVERWRITE = TRUE`, binds);
    const rowsUnloaded = res.reduce(
      (s, r) => s + Number(r.rows_unloaded ?? r.ROWS_UNLOADED ?? 0), 0);
    return { stagePath: dest, rowsUnloaded };
  } catch (err) {
    broken = isFatal(err);
    throw enrich(err, 'COPY INTO @stage');
  } finally {
    try { await execRaw(conn, `USE WAREHOUSE ${CFG.warehouse}`, []); } catch (_) { broken = true; }
    release(conn, broken);
  }
}

// ── Introspection helpers ───────────────────────────────────────────────────
/** Does a table exist? Used by the self-healing DDL checks. */
async function tableExists(schema, table) {
  const n = await scalar(`
    SELECT COUNT(*) AS N
    FROM ${CFG.database}.INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t`,
    { s: bareSchema(schema), t: table.toUpperCase() });
  return Number(n) > 0;
}

/** Column list for a table, in ordinal order. */
async function columnsOf(schema, table) {
  return query(`
    SELECT COLUMN_NAME, DATA_TYPE, NUMERIC_PRECISION, NUMERIC_SCALE,
           CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, ORDINAL_POSITION
    FROM ${CFG.database}.INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t
    ORDER BY ORDINAL_POSITION`,
    { s: bareSchema(schema), t: table.toUpperCase() });
}

/**
 * Additive column self-heal, the Snowflake equivalent of the
 * "IF NOT EXISTS (SELECT 1 FROM sys.columns) ALTER TABLE ADD" pattern that
 * planning-service/src/db/connection.js runs at boot (~60 occurrences).
 * That pattern is genuinely useful and is kept.
 *
 * AT MOST ONCE PER 10 MINUTES per (table, columns). A column this adds does not go
 * away, so re-checking it on every request only re-confirms the same answer; the
 * 10-minute window still re-heals a table that was recreated without it.
 * Measured 29-Sep: the Fixture Core save-jobs poll ran this on every call, and its
 * INFORMATION_SCHEMA.COLUMNS lookup (~1 s, never result-cached) was 40-48% of all
 * AKS_WH_XS time — 19,501 lookups in one day to confirm the same column exists.
 * A failed check is not remembered, so the next call retries it.
 */
const ENSURED_TTL_MS = 10 * 60 * 1000;
const _ensuredColumns = new Map();   // key -> time of the last successful check
async function ensureColumns(schema, table, cols) {
  const key = `${bareSchema(schema)}.${String(table).toUpperCase()}:` +
    cols.map(c => String(c.name).toUpperCase()).sort().join(',');
  const at = _ensuredColumns.get(key);
  if (at && Date.now() - at < ENSURED_TTL_MS) return [];
  const have = new Set((await columnsOf(schema, table)).map(c => c.COLUMN_NAME.toUpperCase()));
  const added = [];
  for (const { name, type } of cols) {
    if (have.has(name.toUpperCase())) continue;
    await query(`ALTER TABLE ${schema}.${table} ADD COLUMN IF NOT EXISTS ${name} ${type}`);
    added.push(name);
  }
  _ensuredColumns.set(key, Date.now());
  return added;
}

/** Connectivity + configuration probe. Safe: read-only. */
async function ping() {
  const row = await queryOne(`
    SELECT CURRENT_ACCOUNT()   AS ACCOUNT,
           CURRENT_DATABASE()  AS DATABASE,
           CURRENT_SCHEMA()    AS SCHEMA,
           CURRENT_WAREHOUSE() AS WAREHOUSE,
           CURRENT_ROLE()      AS ROLE,
           CURRENT_VERSION()   AS VERSION`);
  const schemas = await query(`
    SELECT SCHEMA_NAME
    FROM ${CFG.database}.INFORMATION_SCHEMA.SCHEMATA
    WHERE SCHEMA_NAME LIKE 'AKS\\_%'
    ORDER BY SCHEMA_NAME`);
  return { ...row, AKS_SCHEMAS: schemas.map(s => s.SCHEMA_NAME) };
}

async function close() {
  mainPool.close();
  longPool.close();
}

// ── Internals ───────────────────────────────────────────────────────────────
/* Multi-statement execute. MULTI_STATEMENT_COUNT must be given or Snowflake rejects a
   sqlText holding more than one statement. The driver hands back only the LAST
   statement's rows on the `complete` callback, which is why the per-statement results
   batch() returns are not reproduced here — the multiPrefix caller uses the grouped
   statements for their side effects (CREATE TABLE / UPDATE), never to read a middle
   statement's rows. A caller that needs rows keeps that statement out of the prefix. */
function execMulti(conn, sqlText, binds, count) {
  return new Promise((resolve, reject) => {
    conn.execute({
      sqlText,
      parameters: { MULTI_STATEMENT_COUNT: count },
      ...(binds && binds.length ? { binds } : {}),
      complete: (err, stmt, rows) => (err ? reject(err) : resolve(rows || [])),
    });
  });
}

function execRaw(conn, sqlText, binds) {
  return new Promise((resolve, reject) => {
    conn.execute({
      sqlText,
      ...(binds && binds.length ? { binds } : {}),
      complete: (err, stmt, rows) => (err ? reject(err) : resolve(rows || [])),
    });
  });
}

// Connection-level failures mean the connection must not go back in the pool.
// A plain SQL error (bad column, constraint) leaves the connection healthy.
function isFatal(err) {
  const m = String(err && err.message || '').toLowerCase();
  // A statement that hit STATEMENT_TIMEOUT_IN_SECONDS was cancelled by the server and
  // leaves its session healthy. The generic 'timeout' match below used to throw such
  // connections away, and each one cost a fresh ~1 s login on the next request.
  if (String(err && err.code) === '630' || String(err && err.code) === '000630' ||
      m.includes('statement or warehouse timeout')) return false;
  return m.includes('socket') || m.includes('connection') || m.includes('terminated') ||
         m.includes('network') || m.includes('econnreset') || m.includes('timeout');
}

// Snowflake errors carry a query id (sfqid) that is the only practical way to
// find the statement in QUERY_HISTORY. Losing it turns a five-minute
// investigation into an afternoon — the existing D-Report dump path learned
// this the hard way when a 500 swallowed the real Snowflake error.
function enrich(err, sqlText) {
  const e = err instanceof Error ? err : new Error(String(err));
  const parts = [];
  if (err && err.sfqid) parts.push(`sfqid=${err.sfqid}`);
  if (err && err.code)  parts.push(`code=${err.code}`);
  const snippet = String(sqlText || '').replace(/\s+/g, ' ').slice(0, 220);
  e.message = `${e.message}${parts.length ? ` [${parts.join(' ')}]` : ''}\n  SQL: ${snippet}`;
  e.sfqid = err && err.sfqid;
  return e;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  // DO NOT use toISOString() here. It converts to UTC first, and the mssql driver
  // hands back a DATE as local midnight. With the session pinned to Asia/Kolkata
  // (UTC+5:30), local midnight on 2026-04-01 becomes 18:30 on 2026-03-31 in UTC,
  // and loading that into a Snowflake DATE truncates to the WRONG DAY.
  //
  // Measured, not theorised: dbo.STG_ST_CALENDAR 2026-04-01 landed as 2026-03-31,
  // and two distinct source dates collapsed onto one. It shifted every date in
  // AKS_SILVER by -1 day, which in turn made the monthly plan read the PREVIOUS
  // month's display quantity (144 instead of 576) and inflated SALE_WITH_STR_Q by
  // exactly 31/30 by mis-counting days in the month.
  //
  // Formatting from LOCAL components keeps the calendar day the source meant.
  if (v instanceof Date) {
    const p = (n, w = 2) => String(n).padStart(w, '0');
    const d = `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
    // A pure date (local midnight, no sub-day part) is emitted date-only so a
    // DATE column cannot pick up a spurious time component.
    if (!v.getHours() && !v.getMinutes() && !v.getSeconds() && !v.getMilliseconds()) return d;
    return `${d} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}.${p(v.getMilliseconds(), 3)}`;
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  const s = String(v);
  // Quote when the value contains a delimiter, a quote or any newline.
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sanitizeName(s) {
  return String(s).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60);
}

// Snowflake reserved words that cannot appear as a bare identifier.
// Deliberately short: this is the list that actually breaks DDL/DML, not the
// full ANSI keyword list. Words like CLUSTER, STATUS and AREA are NOT reserved
// and are used as column names in this schema — verified against the account.
const RESERVED = new Set([
  'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST',
  'CHECK', 'COLUMN', 'CONNECT', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT',
  'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'DELETE',
  'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END', 'EXISTS', 'FALSE', 'FOLLOWING',
  'FOR', 'FROM', 'FULL', 'GRANT', 'GROUP', 'HAVING', 'ILIKE', 'IN', 'INCREMENT',
  'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'LATERAL', 'LEFT',
  'LIKE', 'LOCALTIME', 'LOCALTIMESTAMP', 'MINUS', 'NATURAL', 'NOT', 'NULL',
  'OF', 'ON', 'OR', 'ORDER', 'QUALIFY', 'REGEXP', 'REVOKE', 'RIGHT', 'RLIKE',
  'ROW', 'ROWS', 'SAMPLE', 'SELECT', 'SET', 'SOME', 'START', 'TABLE',
  'TABLESAMPLE', 'THEN', 'TO', 'TRIGGER', 'TRUE', 'TRY_CAST', 'UNION', 'UNIQUE',
  'UPDATE', 'USING', 'VALUES', 'WHEN', 'WHENEVER', 'WHERE', 'WINDOW', 'WITH',
]);

/**
 * Quote an identifier only when it CANNOT be used bare.
 *
 * Snowflake upper-cases unquoted identifiers, and a quoted identifier becomes
 * case-sensitive forever — so quoting everything creates a schema where every
 * later query must also quote, and one that forgets fails. The rule is
 * therefore: leave it bare unless it is impossible.
 *
 * It IS impossible for names this schema really contains — STG_ST_CALENDAR has
 * a column literally called `LYSM DATE`, with a space. That cannot be written
 * bare, so it is quoted (preserving the exact source name, because R-1 schema
 * parity compares names to the source).
 */
function q(name) {
  const n = String(name);
  const bare = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(n) && !RESERVED.has(n.toUpperCase());
  return bare ? n.toUpperCase() : `"${n.replace(/"/g, '""')}"`;
}

/** True when a name has to be quoted — used to report them at generate time. */
function needsQuoting(name) {
  return q(name) !== String(name).toUpperCase();
}

// Accept either 'V2RETAIL.AKS_BRONZE' or 'AKS_BRONZE'.
function bareSchema(schema) {
  const parts = String(schema).split('.');
  return parts[parts.length - 1].toUpperCase();
}

module.exports = {
  // core
  query, queryOne, scalar, batch, transaction, stream,
  // bulk
  bulkLoad, unload,
  // introspection
  tableExists, columnsOf, ensureColumns, ping,
  // lifecycle
  close,
  // constants
  SCHEMA, STAGE, CFG,
  // auth — the routes that build their own snowflake-sdk connection spread this
  // instead of repeating username/password, so key-pair reaches all of them.
  authOptions,
  // identifiers
  q, needsQuoting,
  // exported for unit tests
  _bindNamed: bindNamed,
  _csvCell: csvCell,
  _pools: { main: mainPool, long: longPool, poolFor },
};
