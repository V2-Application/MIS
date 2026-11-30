/* Incremental JSON writer (src/utils/jsonStream.js): the streamed body must be byte-identical to
   JSON.stringify of the same response object. No server dependencies beyond node:http.
   Run: node --test test/jsonStream.test.js */
const test   = require('node:test');
const assert = require('node:assert');
const http   = require('node:http');
const { Readable } = require('node:stream');

const { splitEnvelope, JsonArrayWriter, sendJsonWithStreamedArray, elementJson } = require('../src/utils/jsonStream');

const SAMPLE_ROWS = [
  { MONTH_YEAR: 'NOV-2026', MONTH_ID: 202611, ST_CD: 'HA10', ST_NM: 'ITNGR', SALE_BGT_Q: 12.34, GANDOLA: null },
  { ST_NM: 'दिल्ली स्टोर', EMOJI: '😀 ✓', QUOTE: 'a "quoted" \\ back\nslash\t\r', CTRL: '\u0000\u001f  ', LONE: '\ud800x' },
  { N0: 0, NEG0: -0, BIG: 1e21, SMALL: 5e-7, MAX: Number.MAX_SAFE_INTEGER, NAN: NaN, INF: -Infinity, NEG: -253.11 },
  { NESTED: { a: [1, 'two', null, { b: [] }], e: {} }, ARR: [undefined, () => 1, 'x'], UNDEF: undefined, FN: () => 1, T: true, F: false },
  { DATE: new Date(Date.UTC(2026, 10, 30, 4, 51, 6)), SCRIPT: '</script><!--' },
  {},
  null,
  undefined,          // JSON.stringify writes null for these inside an array
  () => 1,
  'plain string',
  42,
];

const envelopeOf = rows => ({ data: rows, total: 4662664, page: 1, limit: 2000000,
  columns: ['MONTH_YEAR', 'ST_NM', 'ड'], naCols: [], totals: null });

/** A fake response: a Writable with a tiny highWaterMark so backpressure actually happens. */
function fakeRes() {
  const { Writable } = require('node:stream');
  const chunks = [];
  const res = new Writable({
    highWaterMark: 16,
    write(chunk, enc, cb) { chunks.push(Buffer.from(chunk)); setImmediate(cb); },
  });
  const headers = {};
  res.setHeader = (k, v) => { headers[k.toLowerCase()] = v; };
  res.getHeader = k => headers[k.toLowerCase()];
  res.body = () => Buffer.concat(chunks).toString('utf8');
  res.headers = headers;
  return res;
}

test('splitEnvelope: head + JSON.stringify(rows) + tail === JSON.stringify(envelope)', () => {
  for (const rows of [SAMPLE_ROWS, [], [{ a: 1 }]]) {
    const env = envelopeOf(rows);
    const { head, tail } = splitEnvelope({ ...env, data: null }, 'data');
    assert.equal(head + JSON.stringify(rows) + tail, JSON.stringify(env));
  }
  // key not first, and a value elsewhere that looks like the array
  const env = { a: '[]', data: [1], z: { data: [] } };
  const { head, tail } = splitEnvelope(env, 'data');
  assert.equal(head + '[1]' + tail, JSON.stringify(env));
  assert.throws(() => splitEnvelope({ x: 1 }, 'data'), /no "data" key/);
});

test('elementJson matches JSON.stringify array elements', () => {
  for (const v of SAMPLE_ROWS) assert.equal(`[${elementJson(v)}]`, JSON.stringify([v]));
});

for (const chunkBytes of [1, 7, 64, 64 * 1024]) {
  test(`JsonArrayWriter (chunkBytes=${chunkBytes}) writes exactly JSON.stringify, with backpressure`, async () => {
    const res = fakeRes();
    const w = new JsonArrayWriter(res, splitEnvelope({ ...envelopeOf(null) }, 'data'), { chunkBytes });
    let waited = 0;
    for (const r of SAMPLE_ROWS) {
      const p = w.push(r);
      if (p) { waited++; await p; }
    }
    await w.end();
    assert.equal(res.body(), JSON.stringify(envelopeOf(SAMPLE_ROWS)));
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    if (chunkBytes <= 64) assert.ok(waited > 0, 'backpressure was exercised');
  });
}

test('JsonArrayWriter: zero rows -> "data":[]', async () => {
  const res = fakeRes();
  const w = new JsonArrayWriter(res, splitEnvelope(envelopeOf(null), 'data'));
  await w.end();
  assert.equal(res.body(), JSON.stringify(envelopeOf([])));
});

test('JsonArrayWriter: many rows stay identical (10,000 generated rows)', async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    MONTH_ID: 202611, ST_CD: `S${i}`, V: i % 7 === 0 ? null : i / 3, TXT: i % 11 === 0 ? 'ा"\n' : 'x' }));
  const res = fakeRes();
  const w = new JsonArrayWriter(res, splitEnvelope(envelopeOf(null), 'data'), { chunkBytes: 4096 });
  for (const r of rows) { const p = w.push(r); if (p) await p; }
  await w.end();
  assert.equal(res.body(), JSON.stringify(envelopeOf(rows)));
});

/* ── over real HTTP, the way the routes use it ───────────────────────────── */

function serve(handler) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      handler(req, res).catch(err => {
        if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ error: err.message })); }
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
function get(srv) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: srv.address().port, path: '/' }, r => {
      const chunks = [];
      r.on('data', d => chunks.push(d));
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks).toString('utf8') }));
      r.on('error', reject);
    }).on('error', reject);
  });
}
/** A rows() source that behaves like snowflake.js stream(): pauses while onRow's promise is pending. */
const rowsFrom = (rows, failAt = -1) => onRow => new Promise((resolve, reject) => {
  const rs = Readable.from(rows.map(r => ({ r })), { objectMode: true });   // wrap: Readable cannot carry null
  let i = 0;
  rs.on('data', ({ r }) => {
    if (i++ === failAt) { rs.destroy(); return reject(new Error('socket hang up mid-result')); }
    const p = onRow(r);
    if (p && p.then) { rs.pause(); p.then(() => rs.resume(), e => { rs.destroy(); reject(e); }); }
  });
  rs.on('end', () => resolve(i));
  rs.on('error', reject);
});

test('sendJsonWithStreamedArray over HTTP: body identical to JSON.stringify', async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => SAMPLE_ROWS[i % SAMPLE_ROWS.length]);
  const srv2 = await serve((req, res) => sendJsonWithStreamedArray(res, {
    envelope: async () => { await new Promise(r => setTimeout(r, 20)); return envelopeOf(null); },
    rows: rowsFrom(rows),
    chunkBytes: 1024,
  }));
  try {
    const r = await get(srv2);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(r.body, JSON.stringify(envelopeOf(rows)));
  } finally { srv2.close(); }
});

test('sendJsonWithStreamedArray: an envelope (COUNT) failure throws before any byte is sent', async () => {
  const srv = await serve((req, res) => sendJsonWithStreamedArray(res, {
    envelope: async () => { throw new Error('count failed'); },
    rows: rowsFrom(SAMPLE_ROWS),
  }));
  try {
    const r = await get(srv);
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.body), { error: 'count failed' });
  } finally { srv.close(); }
});

test('sendJsonWithStreamedArray: a rows failure before the first row throws before any byte is sent', async () => {
  const srv = await serve((req, res) => sendJsonWithStreamedArray(res, {
    envelope: async () => envelopeOf(null),
    rows: async () => { throw new Error('SQL compilation error'); },
  }));
  try {
    const r = await get(srv);
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.body), { error: 'SQL compilation error' });
  } finally { srv.close(); }
});

test('sendJsonWithStreamedArray: a failure mid-body cuts the connection (never a body that parses)', async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ i, s: 'x'.repeat(50) }));
  const errLog = console.error; console.error = () => {};
  const srv = await serve((req, res) => sendJsonWithStreamedArray(res, {
    envelope: async () => envelopeOf(null),
    rows: rowsFrom(rows, 4000),
    chunkBytes: 1024,
  }));
  try {
    const outcome = await get(srv).then(r => ({ ok: true, r }), e => ({ ok: false, e }));
    if (outcome.ok) assert.throws(() => JSON.parse(outcome.r.body), 'truncated body must not parse');
    else assert.ok(outcome.e);
  } finally { srv.close(); console.error = errLog; }
});
