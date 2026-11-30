require('dotenv').config();
const express     = require('express');
const cors        = require('cors');
const morgan      = require('morgan');
const rateLimit   = require('express-rate-limit');
const os          = require('os');
const path        = require('path');
const { spawn }   = require('child_process');
const { createProxyMiddleware } = require('http-proxy-middleware');

// ── Service definitions ────────────────────────────────────
// Derive BASE_DIR from this file's location so the start/stop endpoints
// always spawn services from the same installation, regardless of machine.
// api-gateway/src/index.js → ../../ = root of the repo
const BASE_DIR = process.env.BASE_DIR || path.join(__dirname, '..', '..');
const SVC_DEFS = {
  // NODE_OPTIONS raises the V8 heap to 8GB so heavy monthly SEG/sub-level loads don't OOM-crash
  // (default ~4GB). nodemon still auto-reloads on file changes.
  planning_service: { name: 'MIS Service',      dir: path.join(BASE_DIR, 'mis-service'),      cmd: 'set NODE_OPTIONS=--max-old-space-size=8192 && npm run dev', port: 3101 },
  api_gateway:      { name: 'API Gateway',      dir: path.join(BASE_DIR, 'api-gateway'),      cmd: 'npm run dev',                                  port: 3100 },
  // 8088, matching ml-engine/.env PORT and the ML_ENGINE_URL planning-service reads. This entry is
  // what /services/start and /services/stop act on, so an 8089 here did real damage in both
  // directions: start spawned a SECOND engine on a port nothing talks to, and stop killed
  // whatever owned 8089 - the stray - leaving the real engine on 8088 running. That is how the
  // :8089 instance of 10-Sep-2026 was born and why it survived every restart for eleven days,
  // holding logs/ml-engine.log open the whole time so the real engine could not write to it.
  ml_engine:        { name: 'ML Engine',         dir: path.join(BASE_DIR, 'ml-engine'),        cmd: 'uvicorn app.main:app --reload --port 8188',    port: 8188 },
  // preview (serves frontend/dist), not dev. Same reason ML Engine above says 8088:
  // this entry is what the start button actually runs, so a `dev` here would quietly
  // put the HMR dev server back and resume reloading everyone's tabs on each deploy.
  frontend:         { name: 'Frontend',          dir: path.join(BASE_DIR, 'frontend'),         cmd: 'npm run preview',                              port: 5174 },
};

const app  = express();
const PORT = process.env.PORT || 3100;

const PLANNING_URL  = process.env.PLANNING_SERVICE_URL || 'http://localhost:3101';

app.use(cors());
app.use(morgan('combined'));
// NOTE: express.json() intentionally NOT applied globally — all routes are proxied,
// and parsing the body here would consume the stream before http-proxy-middleware can forward it.

// Rate limit (applied only to non-proxy health route)
const limiter = rateLimit({ windowMs: 60_000, max: 500 });
app.use(limiter);

// Health
app.get('/health', (req, res) => res.json({ status: 'ok', service: 'api-gateway' }));

// System Info — IPs, hostname, ports, uptime.
// ADMINS ONLY (30-Sep-2026): it answered anyone through https://dfs.v2retail.net and
// gave out the host name, LAN IPs and every service port. Same rule as start/stop
// below (requireAdmin, a function declaration, so it is hoisted to here).
app.get('/sysinfo', requireAdmin, (req, res) => {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const iface of Object.values(nets)) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
    }
  }
  res.json({
    hostname: os.hostname(),
    ips,
    platform: os.platform(),
    uptime_seconds: Math.floor(os.uptime()),
    services: {
      frontend:         { port: 5174, url: `http://localhost:5174` },
      api_gateway:      { port: 3100, url: `http://localhost:3100` },
      planning_service: { port: 3101, url: `http://localhost:3101` },
      ml_engine:        { port: 8188, url: `http://localhost:8188` },
    },
  });
});

// ── Service Start / Stop ───────────────────────────────────
/* ADMINS ONLY. These two routes start and kill the app's own processes, and they
   used to answer anyone who could reach the gateway — the public site included
   (found 30-Sep, /sysinfo answered through dfs.v2retail.net without a login).
   The rule is the one the Service Manager page is gated on: permission admin:view.

   THE TOKEN IS CHECKED HERE, NOT BY ASKING PLANNING-SERVICE. Start is needed most
   when planning-service is down or wedged, and a check that depends on it would
   lock the admin out at exactly that moment. The access token is an HS256 JWT that
   already carries `permissions`; its secret is planning-service's JWT_SECRET, read
   from this process's env or from planning-service/.env in the same install. Only
   when neither has it does the gate fall back to asking planning-service. */
const crypto = require('crypto');
let _jwtSecret;
function jwtSecret() {
  if (_jwtSecret !== undefined) return _jwtSecret;
  _jwtSecret = process.env.JWT_SECRET || null;
  if (!_jwtSecret) {
    try {
      const fs = require('fs');
      const env = require('dotenv').parse(fs.readFileSync(path.join(BASE_DIR, 'planning-service', '.env')));
      _jwtSecret = env.JWT_SECRET || null;
    } catch (_) { _jwtSecret = null; }
  }
  return _jwtSecret;
}
/** Payload of a valid, unexpired HS256 token, else null. */
function verifyHs256(token, secret) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (header.alg !== 'HS256') return null;
    const want = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
    const got  = Buffer.from(parts[2], 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch (_) { return null; }
}

async function requireAdmin(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
  const secret = jwtSecret();
  if (secret) {
    const payload = verifyHs256(auth.slice(7), secret);
    if (!payload) return res.status(401).json({ error: 'Session expired — reload the page and sign in again' });
    if (!Array.isArray(payload.permissions) || !payload.permissions.includes('admin:view')) {
      return res.status(403).json({ error: 'Admin permission required' });
    }
    return next();
  }
  try {
    const r = await fetch(`${PLANNING_URL}/api/auth/me`, {
      headers: { authorization: auth }, signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401) return res.status(401).json({ error: 'Session expired — reload the page and sign in again' });
    if (!r.ok) return res.status(403).json({ error: 'Not authorised' });
    const me = await r.json();
    if (!Array.isArray(me.permissions) || !me.permissions.includes('admin:view')) {
      return res.status(403).json({ error: 'Admin permission required' });
    }
    return next();
  } catch (err) {
    return res.status(502).json({ error: `Could not verify the login: ${err.message}` });
  }
}

app.post('/services/start/:key', requireAdmin, express.json(), (req, res) => {
  const svc = SVC_DEFS[req.params.key];
  if (!svc) return res.status(404).json({ error: 'Unknown service' });
  try {
    // Open a new cmd window; use empty title "" to avoid Windows treating the title as a path
    const child = spawn(
      'cmd.exe',
      ['/c', `start "" cmd /k "cd /d ${svc.dir} && ${svc.cmd}"`],
      { detached: true, stdio: 'ignore', shell: false }
    );
    child.unref();
    res.json({ ok: true, message: `Starting ${svc.name}…` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/services/stop/:key', requireAdmin, express.json(), (req, res) => {
  const svc = SVC_DEFS[req.params.key];
  if (!svc) return res.status(404).json({ error: 'Unknown service' });
  try {
    const psCmd = `$pids=(Get-NetTCPConnection -LocalPort ${svc.port} -ErrorAction SilentlyContinue).OwningProcess|Sort-Object -Unique;foreach($p in $pids){Stop-Process -Id $p -Force -ErrorAction SilentlyContinue}`;
    const child = spawn('powershell', ['-NoProfile', '-Command', psCmd], { detached: true, stdio: 'ignore' });
    child.unref();
    res.json({ ok: true, message: `Stopping ${svc.name} (port ${svc.port})…` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Proxy options — 600s timeout to handle large file uploads + slow linked-server queries
const planningProxy = { target: PLANNING_URL, changeOrigin: true, proxyTimeout: 3_600_000, timeout: 3_600_000,
  on: { error: (err, req, res) => { if (!res.headersSent) res.status(502).json({ error: 'MIS service unavailable' }); } } };

// ── Proxy Routes ──────────────────────────────────────────
// MIS app (split from the Sale Plan app on 30-Nov-2026). Only the prefixes the MIS pages call are
// passed through; an unlisted prefix returns 404, so a new one must be added here AND the gateway
// restarted.
app.use('/api/auth',    createProxyMiddleware({ ...planningProxy, on: { error: (err, req, res) => { if (!res.headersSent) res.status(502).json({ error: 'Auth service unavailable' }); } } }));
app.use('/api/admin',   createProxyMiddleware({ ...planningProxy, on: { error: (err, req, res) => { if (!res.headersSent) res.status(502).json({ error: 'Admin service unavailable' }); } } }));
app.use('/api/upload',         createProxyMiddleware(planningProxy));   // Home stats, store master counts
app.use('/api/saleplan',       createProxyMiddleware(planningProxy));   // MIS /sf-* reports, Command Center (/ceo), job tray
app.use('/api/dump-scheduler', createProxyMiddleware(planningProxy));
app.use('/api/aks-upload',     createProxyMiddleware(planningProxy));   // MIS Store Master ('mis-store-master' slug)
app.use('/api/aks-plan360',    createProxyMiddleware(planningProxy));   // Plan Live 360
app.use('/api/aks-plan-store-live', createProxyMiddleware(planningProxy)); // Plan Store Live
app.use('/api/mis-disp-vs-sale', createProxyMiddleware(planningProxy)); // Disp vs Sale
app.use('/api/prefs',          createProxyMiddleware(planningProxy));
app.use('/api/home',           createProxyMiddleware(planningProxy));   // Home Today bar (was missing from the old gateway)
app.use('/api/docs',           createProxyMiddleware(planningProxy));
// ── /api/ml is CLOSED (30-Sep-2026) ───────────────────────────
// This line used to forward /api/ml/* to the ML engine, and the ML engine has no
// login. Through vite preview and the Cloudflare tunnel that made
// https://dfs.v2retail.net/api/ml/ answer from the internet, and its /aks/compute/*
// routes write AKS_GOLD. Nothing in the app used it: the frontend calls the planning
// service, and the planning service calls the engine directly on localhost:8088.
// Refused with a reason rather than a bare 404, so anyone who did depend on it
// finds out why in one request.
app.use('/api/ml', (req, res) => res.status(403).json({
  error: 'The ML engine is internal to forecasthub. Call the planning-service API (/api/aks-*) instead.',
}));

app.listen(PORT, () => {
  console.log(`API Gateway running on port ${PORT}`);
  console.log(`  → MIS Service : ${PLANNING_URL}`);
});
