/* Dump Scheduler hardening tests (30-Nov-2026). Run: node --test test/dumpScheduler.test.js
   Unit-level: NO database, NO dump. Every DB / dump / mail module the engine requires is replaced
   in require.cache with an in-memory stub BEFORE src/dumpScheduler is loaded, so nothing here can
   reach Snowflake, SQL Server, ml-engine or SMTP. */
const test   = require('node:test');
const assert = require('node:assert');
const path   = require('path');

const {
  createScheduleMutex, isTransientError, withRetry, checkOverlap,
} = require('../src/dumpScheduler/runGuard');

const noSleep = async () => {};
const quiet = () => {};

// ── Mutex ─────────────────────────────────────────────────────────────────────
test('mutex: second acquire of the same schedule is refused until released', () => {
  const m = createScheduleMutex();
  assert.equal(m.tryAcquire(7, { trigger: 'MANUAL' }), null);
  const holder = m.tryAcquire('7');                     // route passes a number, cron a row ID
  assert.ok(holder, 'same id (string vs number) must be refused');
  assert.equal(holder.trigger, 'MANUAL');
  assert.equal(m.tryAcquire(8), null, 'a different schedule is independent');
  m.release(7);
  assert.equal(m.isHeld(7), false);
  assert.equal(m.tryAcquire(7), null);
});

// ── Transient classifier ──────────────────────────────────────────────────────
test('classifier: network / session-expiry / timeout errors are transient', () => {
  const t = [
    Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } }),
    new Error('Authentication token has expired.  The user must authenticate again. [sfqid=x code=390114]\n  SQL: SELECT 1'),
    Object.assign(new Error('expired'), { code: 390114 }),
    new Error('Session no longer exists.  New login required to access the service.'),
    new Error('Statement reached its statement or warehouse timeout of 300 second(s) and was canceled. [code=000630]'),
    new Error('Snowflake connect failed after 3 attempts: Network error'),
    new Error('socket hang up'),
  ];
  for (const e of t) assert.equal(isTransientError(e), true, e.message);
});

test('classifier: SQL / logic / unknown errors are NOT transient', () => {
  const p = [
    new Error("SQL compilation error: invalid identifier 'FOO' [code=000904]"),
    new Error('Insufficient privileges to operate on table [code=003001]'),
    new Error('fetch failed'),                          // no cause code: may follow real work
    new Error('Internal Server Error'),
    Object.assign(new Error('dup'), { code: 'DUP' }),
    new Error('Dump stalled - no progress for 60 min'),
    null, undefined,
  ];
  for (const e of p) assert.equal(isTransientError(e), false, String(e && e.message));
});

// ── Retry ─────────────────────────────────────────────────────────────────────
test('retry: transient errors are retried with bounded exponential backoff + jitter, each logged', async () => {
  const delays = [], logs = [];
  let n = 0;
  const out = await withRetry(async () => {
    if (++n < 3) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    return 'ok';
  }, { attempts: 4, baseMs: 100, maxMs: 150, random: () => 1, sleepFn: async ms => delays.push(ms), log: m => logs.push(m) });
  assert.equal(out, 'ok');
  assert.equal(n, 3);
  assert.deepEqual(delays, [100, 150], 'doubles, capped at maxMs');
  assert.equal(logs.length, 2);
  assert.match(logs[0], /try 1\/4/);
});

test('retry: gives up after `attempts` and rethrows the last error', async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); },
    { attempts: 3, sleepFn: noSleep, log: quiet }), /x/);
  assert.equal(n, 3);
});

test('retry: a non-transient error is never retried', async () => {
  let n = 0;
  await assert.rejects(withRetry(async () => { n++; throw new Error('SQL compilation error'); },
    { sleepFn: noSleep, log: quiet }), /compilation/);
  assert.equal(n, 1);
});

test('retry: beforeRetry true (the failed try actually landed) stops without re-sending', async () => {
  let n = 0;
  await withRetry(async () => { n++; throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); },
    { sleepFn: noSleep, log: quiet, beforeRetry: async () => true });
  assert.equal(n, 1);
});

// ── Fail-closed overlap guard ─────────────────────────────────────────────────
test('overlap guard: no conflict -> proceed; conflict -> do not proceed', async () => {
  assert.deepEqual(await checkOverlap(async () => null), { proceed: true });
  const r = await checkOverlap(async () => ({ STATUS: 'RUNNING', HOST_NAME: 'OTHER' }));
  assert.equal(r.proceed, false);
  assert.equal(r.conflict.HOST_NAME, 'OTHER');
});

test('overlap guard: FAILS CLOSED when the check query errors', async () => {
  const r = await checkOverlap(async () => { throw new Error('SQL compilation error'); }, { sleepFn: noSleep, log: quiet });
  assert.equal(r.proceed, false);
  assert.match(r.error.message, /compilation/);
});

test('overlap guard: a transient blip is retried before failing closed', async () => {
  let n = 0;
  const r = await checkOverlap(async () => {
    if (++n === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
    return null;
  }, { sleepFn: noSleep, log: quiet });
  assert.deepEqual(r, { proceed: true });
  assert.equal(n, 2);
});

// ── runSchedule end to end, against stubs ─────────────────────────────────────
const SRC = path.join(__dirname, '..', 'src');
function stubModule(rel, exports) {
  const file = require.resolve(path.join(SRC, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const db = { calls: [], guard: async () => null, nextId: null, seq: 100 };
const dumpsStub = { started: [], status: () => ({ status: 'done', files: 1 }) };
stubModule('db/dumpStore', {
  T: { SCHEDULE: 'T_SCHEDULE', RUN: 'T_RUN', MAIL: 'T_MAIL' },
  SEQ: { SCHEDULE: 'S_SCHEDULE', RUN: 'S_RUN', MAIL: 'S_MAIL' },
  nextId: async (seq) => (db.nextId ? db.nextId(seq) : ++db.seq),
  exec: async (sql, p) => { db.calls.push({ sql, p }); return 1; },
  one: async (sql, p) => (/JOIN T_RUN me/.test(sql) ? db.guard() : null),
  query: async () => [],
  transaction: async () => 0,
});
stubModule('db/authStore', { T: { USERS: 'USERS' }, query: async () => [] });
stubModule('utils/mailer', { mailConfigured: () => false, createTransporter: () => { throw new Error('no mail in tests'); }, mailFrom: () => '' });
stubModule('routes/sfGandolaUpload', { kpiLoad: { start: () => ({ jobId: 'k1' }), status: () => ({ status: 'completed', files: 2 }) } });
const startStub = (kind) => () => { dumpsStub.started.push(kind); return { jobId: `job_${kind}_${dumpsStub.started.length}` }; };
stubModule('routes/saleplan', {
  dumps: new Proxy({}, {
    get: (_, k) => k === 'status' ? (id) => dumpsStub.status(id)
      : k === 'cancel' ? () => false
      : k === 'setFileName' ? () => {}
      : startStub(k),
  }),
});
const engine = require('../src/dumpScheduler');
const statusesWritten = () => db.calls.map(c => (c.sql.match(/STATUS='(\w+)'/) || [])[1]).filter(Boolean);
const reset = () => { db.calls = []; db.guard = async () => null; db.nextId = null; dumpsStub.started = []; };

test('runSchedule: guard query error -> run does NOT start and is closed FAILED', async () => {
  reset();
  db.guard = async () => { throw new Error('SQL compilation error: object does not exist'); };
  const r = await engine.runSchedule(901, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T1' });
  assert.equal(r.status, 'FAILED');
  assert.match(r.error, /check for the same schedule running on another server failed/);
  assert.deepEqual(dumpsStub.started, [], 'no job may be started');
  assert.ok(statusesWritten().includes('FAILED'));
});

test('runSchedule: same schedule twice at once on one host -> second is SKIPPED, job starts once', async () => {
  reset();
  const [a, b] = await Promise.all([
    engine.runSchedule(902, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T2' }),
    engine.runSchedule(902, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T2' }),
  ]);
  assert.equal(a.status, 'DONE');
  assert.equal(b.status, 'SKIPPED');
  assert.deepEqual(dumpsStub.started, ['startMisLoad']);
  assert.ok(db.calls.some(c => /'SKIPPED'/.test(c.sql) && /Already running on this server/.test(c.p.err)),
    'the turned-away run is recorded');
  // released afterwards: a later run goes through
  const c = await engine.runSchedule(902, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T2' });
  assert.equal(c.status, 'DONE');
});

test('runSchedule: never rejects - a DB failure before the run row resolves FAILED', async () => {
  reset();
  db.nextId = async () => { throw new Error('SQL access control error'); };
  const r = await engine.runSchedule(903, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T3' });
  assert.equal(r.status, 'FAILED');
  assert.deepEqual(dumpsStub.started, []);
  // and the mutex was released
  db.nextId = null;
  const r2 = await engine.runSchedule(903, { trigger: 'MANUAL', viewKind: 'mis_day_load', config: {}, name: 'T3' });
  assert.equal(r2.status, 'DONE');
});
