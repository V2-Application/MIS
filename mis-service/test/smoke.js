/* Live security smoke test (VAPT Phase 1a, 30-Nov-2026). Needs mis-service running.
   Usage:  node test/smoke.js [baseUrl]      (default http://localhost:3101)

   Read-only by design: it never calls a DELETE or a write route, so a regression in the upload
   gate cannot empty a table while being tested. The signed-in checks use a short-lived token for
   a NON-EXISTENT user id signed in-process with JWT_SECRET (nothing is written, nothing printed). */
require('dotenv').config();
const jwt = require('jsonwebtoken');

const BASE = process.argv[2] || 'http://localhost:3101';
const token = jwt.sign({ id: -1, username: 'vapt-smoke', permissions: [], roles: [] },
  process.env.JWT_SECRET, { expiresIn: '2m' });
const AUTH = { authorization: `Bearer ${token}` };

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
};
const req = (path, opts = {}) => fetch(BASE + path, opts);

(async () => {
  // 1. /api/upload: sign-in required, only GET /stats and POST /preview served.
  let r = await req('/api/upload/store-master');
  check('upload: no token -> 401', r.status === 401, r.status);
  r = await req('/api/upload/logs');
  check('upload: no token on any path -> 401', r.status === 401, r.status);
  r = await req('/api/upload/store-master', { headers: AUTH });
  check('upload: signed in, unlisted route -> 404', r.status === 404, r.status);
  r = await req('/api/upload/new-table/list', { headers: AUTH });
  check('upload: signed in, planning route -> 404', r.status === 404, r.status);
  r = await req('/api/upload/stats', { headers: AUTH });
  check('upload: signed in, GET /stats still served', r.status !== 404 && r.status !== 401, r.status);

  // 2. Security headers on API responses.
  r = await req('/health');
  const csp = r.headers.get('content-security-policy') || '';
  check('api: CSP default-src none', csp.includes("default-src 'none'"), csp.slice(0, 60));
  check('api: CSP frame-ancestors none', csp.includes("frame-ancestors 'none'"));
  check('api: nosniff', r.headers.get('x-content-type-options') === 'nosniff');

  // 3. Body limit: a 60 MB JSON body is refused before it is parsed.
  r = await req('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'x', pad: 'a'.repeat(60 * 1024 * 1024) }) });
  check('api: 60 MB JSON body -> 413', r.status === 413, r.status);

  // 4. Sign-in rate limit, keyed on the username. No password sent, so the route answers 400
  //    before it touches the database - nothing is audited, no account is locked.
  const user = `vapt-probe-${Date.now()}`;
  let last;
  for (let i = 0; i < 21; i++) {
    last = await req('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user }) });
  }
  check('auth: 21st sign-in attempt for one username -> 429', last.status === 429, last.status);
  r = await req('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: `${user}-other` }) });
  check('auth: a different username is not throttled', r.status === 400, r.status);

  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('smoke error:', e.message); process.exit(2); });
