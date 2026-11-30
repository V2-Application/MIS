/* Snowflake connection pools (src/utils/sfPool.js, src/db/snowflake.js): acquire timeout and
   the separate opt-in long-running pool. No database: the driver connection is stubbed.
   Run: node --test test/pool.test.js */
const test   = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');

const { SfPool } = require('../src/utils/sfPool');

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

function stubPool(o = {}) {
  let opened = 0;
  const destroyed = [];
  const pool = new SfPool({
    name: 'test', max: 2, acquireTimeoutMs: 0, ...o,
    open: o.open || (async () => { opened++; await tick(5); return { id: opened, isUp: () => true }; }),
    destroy: c => destroyed.push(c),
  });
  return { pool, destroyed, opened: () => opened };
}

test('SfPool: a queued acquire is rejected after acquireTimeoutMs and leaves the queue', async () => {
  const { pool } = stubPool({ max: 1, acquireTimeoutMs: 50 });
  const a = await pool.acquire();
  const t0 = Date.now();
  await assert.rejects(pool.acquire(), e => e.code === 'AKS_SF_ACQUIRE_TIMEOUT' && /busy/.test(e.message));
  assert.ok(Date.now() - t0 >= 45, 'waited roughly the timeout');
  assert.equal(pool.waiters.length, 0, 'timed-out waiter removed');
  pool.release(a);
  // the released connection is idle, not handed to the departed waiter
  assert.deepEqual(pool.stats(), { name: 'test', max: 1, leased: 0, idle: 1, waiting: 0 });
  const b = await pool.acquire();
  assert.equal(b, a, 'connection reused');
});

test('SfPool: no timeout configured = waits until a release (old behaviour)', async () => {
  const { pool } = stubPool({ max: 1, acquireTimeoutMs: 0 });
  const a = await pool.acquire();
  let got = null;
  pool.acquire().then(c => { got = c; });
  await tick(30);
  assert.equal(got, null);
  pool.release(a);
  await tick(0);
  assert.equal(got, a);
  assert.equal(pool.leased, 1);
});

test('SfPool: waiters are served FIFO; a broken release is destroyed and replaced', async () => {
  const { pool, destroyed, opened } = stubPool({ max: 1, acquireTimeoutMs: 1000 });
  const a = await pool.acquire();
  const order = [];
  const p1 = pool.acquire().then(c => { order.push(1); return c; });
  const p2 = pool.acquire().then(c => { order.push(2); return c; });
  pool.release(a, true);               // broken
  const c1 = await p1;
  assert.deepEqual(destroyed, [a]);
  assert.notEqual(c1, a);
  assert.equal(opened(), 2);
  pool.release(c1);
  const c2 = await p2;
  assert.equal(c2, c1);
  assert.deepEqual(order, [1, 2]);
  pool.release(c2);
  assert.equal(pool.leased, 0);
});

test('SfPool: the slot is reserved before open, so a cold burst never exceeds max', async () => {
  const { pool, opened } = stubPool({ max: 2, acquireTimeoutMs: 1000 });
  const ps = Array.from({ length: 5 }, () => pool.acquire());
  await tick(20);
  assert.equal(opened(), 2, 'only max connections opened');
  assert.equal(pool.leased, 2);
  assert.equal(pool.waiters.length, 3);
  const [a, b] = await Promise.all(ps.slice(0, 2));
  pool.release(a); pool.release(b);
  const rest = await Promise.all(ps.slice(2, 4));
  rest.forEach(c => pool.release(c));
  pool.release(await ps[4]);
  assert.equal(opened(), 2);
  assert.deepEqual(pool.stats(), { name: 'test', max: 2, leased: 0, idle: 2, waiting: 0 });
});

test('SfPool: a failed open frees its slot and the error reaches the caller', async () => {
  let fail = true;
  const { pool } = stubPool({
    max: 1, acquireTimeoutMs: 1000,
    open: async () => { if (fail) { fail = false; throw new Error('connect failed'); } return { isUp: () => true }; },
  });
  await assert.rejects(pool.acquire(), /connect failed/);
  assert.equal(pool.leased, 0);
  const c = await pool.acquire();
  assert.ok(c);
  pool.release(c);
});

test('SfPool: an idle connection that is no longer up is destroyed, not handed out', async () => {
  const { pool, destroyed } = stubPool({ max: 2 });
  const a = await pool.acquire();
  let up = true;
  a.isUp = () => up;
  pool.release(a);
  up = false;
  const b = await pool.acquire();
  assert.notEqual(b, a);
  assert.deepEqual(destroyed, [a]);
  pool.release(b);
});

/* ── snowflake.js with a stubbed driver ─────────────────────────────────── */

function loadSnowflakeWithStub() {
  for (const k of ['SF_PRIVATE_KEY_PATH', 'AKS_SF_PRIVATE_KEY_PATH']) delete process.env[k];
  Object.assign(process.env, {
    AKS_SF_ACCOUNT: 'stub', AKS_SF_USER: 'stub', AKS_SF_PASSWORD: 'stub',
    AKS_SF_POOL_MAX: '1', AKS_SF_LONG_POOL_MAX: '1',
    AKS_SF_ACQUIRE_TIMEOUT_MS: '80', AKS_SF_LONG_ACQUIRE_TIMEOUT_MS: '80',
  });
  const driver = require('snowflake-sdk');
  const gates = new Map();      // sqlText -> Promise released by the test
  const state = { created: 0, destroyed: 0 };
  driver.createConnection = () => {
    state.created++;
    let up = true;
    return {
      connect(cb) { setImmediate(() => cb(null)); },
      isUp: () => up,
      destroy(cb) { up = false; state.destroyed++; if (cb) cb(); },
      execute({ sqlText, streamResult, complete }) {
        const rows = [{ SQL: sqlText }];
        const stmt = {
          getColumns: () => [],
          streamRows: () => Readable.from(state.streamRows || rows, { objectMode: true, highWaterMark: 2 }),
        };
        const gate = gates.get(sqlText) || Promise.resolve();
        gate.then(() => (streamResult ? complete(null, stmt) : complete(null, stmt, rows)));
        return stmt;
      },
    };
  };
  const p = require.resolve('../src/db/snowflake');
  delete require.cache[p];
  const sf = require(p);
  return { sf, gates, state };
}

test('snowflake.js: interactive pool full -> acquire timeout; { long: true } runs on its own pool', async () => {
  const { sf, gates, state } = loadSnowflakeWithStub();
  const { main, long, poolFor } = sf._pools;
  assert.equal(main.max, 1);
  assert.equal(long.max, 1);
  assert.equal(poolFor({}), main);
  assert.equal(poolFor({ timeout: 1800 }), main, 'a timeout alone does not move a call');
  assert.equal(poolFor({ long: true }), long);

  let releaseSlow;
  gates.set('SELECT SLOW', new Promise(r => { releaseSlow = r; }));
  const slow = sf.query('SELECT SLOW');                 // holds the only interactive connection
  await tick(20);

  // another interactive query cannot get a connection and is rejected, not left hanging
  await assert.rejects(sf.query('SELECT 1'), e => e.code === 'AKS_SF_ACQUIRE_TIMEOUT');

  // long-running work is not blocked by the full interactive pool
  const rows = await sf.query('SELECT LONG', {}, { long: true });
  assert.deepEqual(rows, [{ SQL: 'SELECT LONG' }]);
  assert.deepEqual(long.stats(), { name: 'long-running', max: 1, leased: 0, idle: 1, waiting: 0 });

  releaseSlow();
  assert.deepEqual(await slow, [{ SQL: 'SELECT SLOW' }]);
  assert.deepEqual(main.stats(), { name: 'interactive', max: 1, leased: 0, idle: 1, waiting: 0 });

  // each connection returns to the pool it came from
  const again = await sf.query('SELECT 2');
  assert.deepEqual(again, [{ SQL: 'SELECT 2' }]);
  assert.equal(state.created, 2, 'one connection per pool, reused');
  await sf.close();
  assert.equal(state.destroyed, 2);
  assert.equal(main.idle.length + long.idle.length, 0);
});

test('snowflake.js: stream() pauses for an async consumer and a consumer failure releases the connection', async () => {
  const { sf, state } = loadSnowflakeWithStub();
  state.streamRows = Array.from({ length: 50 }, (_, i) => ({ I: i }));
  const seen = [];
  const n = await sf.stream('SELECT S', {}, async row => { seen.push(row.I); await tick(1); });
  assert.equal(n, 50);
  assert.deepEqual(seen, state.streamRows.map(r => r.I));

  const err = new Error('response aborted by the client');
  await assert.rejects(sf.stream('SELECT S', {}, row => (row.I === 3 ? Promise.reject(err) : undefined)), e => e === err);
  assert.equal(sf._pools.main.leased, 0, 'connection released after the consumer failed');
  assert.equal(sf._pools.main.idle.length, 1, 'and kept: a consumer error is not a broken connection');
  await sf.close();
});
