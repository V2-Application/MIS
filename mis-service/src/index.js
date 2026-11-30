process.env.TZ = 'Asia/Kolkata';
require('dotenv').config();

const express      = require('express');
const cors         = require('cors');
const { isOwnOrigin } = require('./config/appOrigins');
const morgan       = require('morgan');
const helmet       = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit    = require('express-rate-limit');

const uploadRoutes       = require('./routes/upload');
const saleplanRoutes     = require('./routes/saleplan');
const dumpSchedulerRoutes     = require('./routes/dumpScheduler');
const ceoRoutes               = require('./routes/ceo');
// ── AKASH SIR MODULE (Snowflake mirror) ──
const aksFoundationRoutes     = require('./routes/akash/foundation');
const aksMasterDataRoutes     = require('./routes/akash/masterData');
// Store x MAJ_CAT reference matrix, read by Auto Sale New (the AKS Auto Sale Plan
// that used to live here was removed 2026-09-26). Mounted on the EXISTING
// /api/aks-saleplan prefix, in its own file so salePlan.js's EXPECTED_ENDPOINTS
// assertion keeps tracking the Sale Plan port and nothing else.
// Sub-Level Plan — the Monthly Sale Plan and Monthly Space Plan distributed across
// one of the eight ST_MAJ_CAT_<SUB>_CONT dimensions. TWO routers from one file, each
// mounted on its own module prefix behind its own permission.
// Grid Sale Plan > Sale Plan: the live month plan broken down the grid hierarchy (RNG SEG first).
// Contribution % (Any Grid) — the Snowflake port of the ST/NAT MAJ SIZE workbook.
// Mounted on the EXISTING /api/aks-saleplan prefix (already gateway-proxied and
// rate-limited) rather than a new one, and in its own file so salePlan.js's
// EXPECTED_ENDPOINTS assertion keeps tracking the Sale Plan port and nothing else.
// Contribution % (ARS) — the port of the ARS Contribution % module; a separate
// algorithm and tables from the one above (routes/akash/arsCont.js, /ars-cont/*).
const aksPlanLive360Routes    = require('./routes/akash/planLive360');
const aksPlanStoreLiveRoutes  = require('./routes/akash/planStoreLive');
const misDispVsSaleRoutes     = require('./routes/akash/dispVsSale');
const aksRxlSummaryRoutes     = require('./routes/akash/rxlSummary');
const { initDumpScheduler }   = require('./dumpScheduler');
const { startMlEngine }       = require('./mlEngineLauncher');
const { ensurePstProxyAccount } = require('./db/pstProxyAccount');
const { router: authRoutes } = require('./routes/auth');
const adminRoutes        = require('./routes/admin');
const tablePrefsRoutes   = require('./routes/tablePrefs');
const homeRoutes         = require('./routes/home');
const sharedViewRoutes   = require('./routes/sharedViews');   // admin-saved grid / pivot views (db-scripts/544)
const docsRoutes         = require('./routes/docs');

const app  = express();
const PORT = process.env.PORT || 3001;

/* The browser reaches this service through a proxy on THIS machine (Vite, and cloudflared in
   front of it), so the TCP peer is always 127.0.0.1. Trusting X-Forwarded-For / -Proto from
   loopback only makes req.ip the real client (rate limits, audit rows) and req.secure honest,
   while a remote caller still cannot spoof either header. (VAPT, 30-Nov-2026) */
app.set('trust proxy', 'loopback');

// ── Security headers (VAPT) ───────────────────────────────────
/* CSP on the API's own responses (30-Nov-2026; it was off). This service answers JSON and file
   downloads only - the SPA is served by the frontend - so nothing here needs to run script or load
   anything: 'none' everywhere, never framed, and `sandbox` so an HTML document served inline
   (routes/docs.js ?inline=1) runs in an opaque origin instead of ours. */
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"],
                  formAction: ["'none'"], sandbox: [] },
  },
  crossOriginEmbedderPolicy:  false,
}));

/* ── CORS — any company host, any local-network IP, plus whatever ALLOWED_ORIGINS names ──
   The company-domain and private-address tests come from config/appOrigins.js, which the mailed
   reset link uses too. They were separate implementations, and the drift was not theoretical: CORS
   accepted https://dfs.v2retail.net while the reset link did not recognise it, so people who signed
   in there were mailed a link to a host that deployment does not serve. Sharing the rule is what
   makes that class of mismatch impossible rather than merely fixed once. */
const ALLOWED = (process.env.ALLOWED_ORIGINS || 'http://localhost:5174')
  .split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({
  origin:       (origin, cb) => (!origin || isOwnOrigin(origin) || ALLOWED.includes(origin) ? cb(null, true) : cb(new Error('CORS blocked'))),
  credentials:  true,
  methods:      ['GET','POST','PUT','DELETE','OPTIONS'],
  allowedHeaders:['Content-Type','Authorization'],
}));

app.use(morgan('dev'));
app.use(cookieParser());
/* 50 MB, down from 1 GB (VAPT: a 1 GB JSON body is parsed whole into memory, so a handful of
   requests could exhaust the heap). File uploads are multipart and go through multer with their
   own limits, so they are not affected by this. */
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ── Rate limiting ─────────────────────────────────────────────
// AKASH SIR MODULE — same limits as the modules each prefix mirrors.
/* PER USER, not per IP (12-Oct-2026). Every browser reaches this service through
   the api-gateway, so req.ip is the gateway's for EVERYONE and an IP limit is one
   200/min bucket shared by the whole company. The TRF / Purchase Saved pages
   (grid pages, a value list per column filter, pivot pages, session lists) went
   past it, and whatever asked next got a 429 — the pivot's empty Values picker.
   Keyed on the caller's bearer token (a hash of it, never the token), falling
   back to the IP for a request without one. */
const { ipKeyGenerator } = require('express-rate-limit');
const perUserKey = (req) => {
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ')
    ? `u:${require('crypto').createHash('sha256').update(auth).digest('hex').slice(0, 32)}`
    : ipKeyGenerator(req.ip || '');
};

/* These limiters were never applied before (rateLimit was imported and perUserKey defined, but no
   app.use used them). VAPT, 30-Nov-2026.
   - Sign-in: keyed on the USERNAME tried, not the IP, so it still bites when every request arrives
     from the same proxy address, and one person's typos never throttle a colleague.
   - Forgot / reset password: per client IP AND per identifier - stops mail-bombing one inbox and
     sweeping many accounts.
   - Everything else under /api: a generous per-user ceiling. The grid pages fire a burst of value
     lists and page loads; 1000/min is far above that and only stops runaway scripts. */
const tooMany = (msg) => (req, res) => res.status(429).json({ error: msg });
const identOf = (req) => String((req.body && (req.body.username || req.body.identifier || req.body.email)) || '')
  .trim().toLowerCase().slice(0, 100);
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `login:${identOf(req) || ipKeyGenerator(req.ip || '')}`,
  handler: tooMany('Too many sign-in attempts for this account. Wait 15 minutes and try again.'),
});
const resetIpLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `rip:${ipKeyGenerator(req.ip || '')}`,
  handler: tooMany('Too many password-reset requests. Wait 15 minutes and try again.'),
});
const resetIdentLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `rid:${identOf(req) || ipKeyGenerator(req.ip || '')}`,
  handler: tooMany('Too many password-reset requests for this account. Wait 15 minutes and try again.'),
});
const apiLimiter = rateLimit({
  windowMs: 60_000, limit: 1000, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: perUserKey,
  handler: tooMany('Too many requests - slow down and try again in a minute.'),
});
app.post('/api/auth/login', loginLimiter);
app.post(['/api/auth/forgot-password', '/api/auth/reset-password'], resetIpLimiter, resetIdentLimiter);
app.use('/api', apiLimiter);

// ── Health (public) ───────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', service: 'mis-service' }));

// ── Routes ────────────────────────────────────────────────────
app.use('/api/auth',    authRoutes);
app.use('/api/admin',   adminRoutes);
/* /api/upload: SIGN-IN REQUIRED, and only the two routes the MIS app calls (VAPT, 30-Nov-2026).
   routes/upload.js is Sale Plan's 145-route uploader and has no requireAuth anywhere: before this,
   anyone who could reach the service could TRUNCATE ST_MASTER (DELETE /store-master), drop tables
   (DELETE /new-table/:name) or upload 200 MB files without logging in. The MIS Store Master page
   uses /api/aks-upload, not this router. Every other path answers 404, like /api/saleplan below. */
{
  const { requireAuth } = require('./middleware/auth');
  const MIS_UPLOAD_ROUTES = new Set(['GET /stats', 'POST /preview']);
  app.use('/api/upload', requireAuth, (req, res, next) => (
    MIS_UPLOAD_ROUTES.has(`${req.method} ${req.path}`)
      ? next()
      : res.status(404).json({ error: `/api/upload${req.path} is not served by the MIS app.` })
  ), uploadRoutes);
}
// CEO Command Center (db-scripts/529) - under /api/saleplan so the gateway's existing proxy carries
// it; ahead of the saleplan routers so the more specific prefix answers first.
app.use('/api/saleplan/ceo', ceoRoutes);
/* saleplan.js still holds the planning endpoints too (it was one 21k-line file before the MIS /
   planning split, 30-Nov-2026). This app answers only the MIS families below - everything else
   under /api/saleplan is a planning endpoint and gets a 404 that says where it lives. The in-process
   `dumps` API the Dump Scheduler calls is a function call, not a route, so this does not touch it. */
const MIS_SALEPLAN_PREFIXES = [
  '/sf-mis', '/sf-inv', '/sf-vert-inv', '/sf-bin', '/sf-day-trend', '/sf-tna', '/sf-var-po',
  '/sf-var-kpi', '/sf-scm', '/sf-alloc', '/sf-stmj', '/sf-prod-master',
  // Read by the Dump Scheduler page's shared form code.
  '/sf-gandola-params', '/sf-gandola-report-dump', '/sf-gandola-report-split-levels',
  '/ceo', '/jobs', '/report-dump-fys',
];
app.use('/api/saleplan', (req, res, next) => (
  MIS_SALEPLAN_PREFIXES.some(p => req.path === p || req.path.startsWith(p + '-') || req.path.startsWith(p + '/'))
    ? next()
    : res.status(404).json({ error: `/api/saleplan${req.path} is a Planning endpoint - it is not served by the MIS app.` })
));
app.use('/api/saleplan',saleplanRoutes);
app.use('/api/dump-scheduler', dumpSchedulerRoutes);
// VIEWER PLUS role: view / export / download only on every /api/aks-* route (no run,
// save, edit, approve, upload, delete). Ahead of every Akash router. db-scripts/593.
{
  const { aksReadOnlyGuard } = require('./middleware/aksReadOnly');
  app.use((req, res, next) => (req.path.startsWith('/api/aks-') ? aksReadOnlyGuard(req, res, next) : next()));
}
// ── AKASH SIR MODULE ──
// P0 ships the foundation endpoints (ping / promote registry / schema-check).
// The per-module routers (masterData, salePlan, spacePlan, transferIn,
// transferInMonth, purchasePlan, optPr) mount on their own prefixes here as
// each phase lands — see the plan's sheet 05 for the file-by-file mapping.
// Master Data > RDC / Store Stock Variant Article — snapshots of two MIS views.
// First on the prefix so no '/:slug' pattern in the routers below can shadow it.
app.use('/api/aks-upload',     aksFoundationRoutes);
app.use('/api/aks-upload',     aksMasterDataRoutes);       // P1 Master Data (62 endpoints)
// BEFORE every /api/aks-saleplan router (each one requireAuth's): the ticketed Gen-Art Colour download
// BEFORE aksSpacePlanRoutes: these five paths are new, but mounting the specific
// router first keeps them out of reach of any '/:master' pattern in the general one.
// TICKETED saved-plan download FIRST — spacePlan.js opens with router.use(requireAuth),
// which would 401 a browser link download before its handler ran. Answers only when
// ?ticket= is present; otherwise next() falls through to the authenticated route.
// "Open in Excel" links — MOUNTED AHEAD of aksOptPrRoutes, and the order is load-bearing:
// that router opens with router.use(requireAuth), which runs for every request entering it,
// and the GET here is fetched by Excel itself (no token) — it is authorised by its one-time
// link alone. Under /api/aks-opt-pr because the api-gateway already forwards that prefix;
// a new top-level prefix would need a gateway change AND a gateway restart.
// P6 Article Planning — hierarchy + preflight only. The article MASTER is served
// by aksMasterDataRoutes as slug `article-master`; the plan COMPUTE does not
// exist yet (logic unspecified — see the file header).
// TICKETED DOWNLOAD FIRST, and the order is load-bearing. articlePlan.js opens with
// router.use(requireAuth), which Express runs for every request ENTERING that router
// whether or not a route matches — so a ticketed download exempted inside it is still
// 401'd before the handler runs. Same trap as spacePlanExportFile.js. This router
// answers only when ?ticket= is present and calls next() otherwise, so
// header-authenticated callers still fall through to the route below.
// STATE-SSN / STATE-MAJCAT contribution planes on Snowflake (db-scripts 319-323).
// The Snowflake TWIN of the SQL Server plane that saleplan.js serves at
// /api/state-ssn-model-* — different tables, different permission, not yet
// reconciled against it. See the router's header.
// NAT Model Studio — named runs over the STATE x MAJ_CAT plane, materialised per
// run and exported wide (db-scripts/345). The export-file router MUST come first:
// natModelRun.js opens with router.use(requireAuth), which fires for every
// request entering the router whether a route matches or not, so a ticketed
// browser navigation would be 401'd before the handler ran. Third time this trap
// has been paid for here — see aksArticleExportFileRoutes above.
// The Verticle Day snapshot (db-scripts/380) also mounts on this prefix and MUST
// come before natModelRun for the same reason the export-file router does:
// natModelRun.js's router.use() chain -- requireAuth plus a master-dimension
// probe against the warehouse -- runs for EVERY request entering that router,
// matched or not, so mounting it first would make each /verticle-day call pay
// for a registry refresh it never reads.
// Month Sale & Stock - live ST x MAJ_CAT x SSN per month from VBRP + ET_STOCK_DATA. Before natModelRun for the same reason.
app.use('/api/aks-plan360',    aksPlanLive360Routes);     // Plan Live 360 - Sale/Space/TRF/Purchase on one key (db-scripts/355)
app.use('/api/mis-disp-vs-sale', misDispVsSaleRoutes); // MIS Disp vs Sale - BGT vs auto display / sale gap per store x MAJ_CAT x month (db-scripts/509)
app.use('/api/aks-plan-store-live', aksPlanStoreLiveRoutes); // Plan Store Live - live sale / fixture core / TRF / purchase per store x MAJ_CAT x month (db-scripts/505)
// RxL Sales Summary (PST /pst/rxl): its own snapshot, same prefix and permission (db-scripts/421).
// After planLive360: both routers run requireAuth; the second pass reuses req._acting.
app.use('/api/aks-plan360',    aksRxlSummaryRoutes);
app.use('/api/prefs/table', tablePrefsRoutes);
app.use('/api/prefs/col-presets', require('./routes/colPresets'));  // was never mounted before the split - the MIS pages call it
app.use('/api/home',        homeRoutes);   // Home Today bar: data freshness + events (db-scripts/547)
app.use('/api/prefs/view',  sharedViewRoutes);
app.use('/api/docs',        docsRoutes);

/* ── Error handler — never leak stack traces, but always say WHAT failed ───────
   This used to answer every 500 with the literal string "Internal server error". It kept stack
   traces out, which is right, but it also threw away the one sentence that mattered: the page (and
   the Dump Scheduler's run log, which records whatever a call throws) could not tell a dropped
   Snowflake link from a suspended warehouse from a genuine bug.

   So the STACK still never leaves the process — only err.message does, classified by
   utils/errText.js into a plain-language sentence and passed through its secret redaction first
   (an ODBC login failure can echo the connection string back at you). `detail` carries the same
   text because different pages read one field or the other. */
const { explainError } = require('./utils/errText');

app.use((err, req, res, next) => {
  console.error('[errorv2]', req.method, req.path, err.status||500, err.message, err.type||'');
  if (err.message?.includes('CORS')) return res.status(403).json({ error: 'Forbidden' });
  if (err.status === 413) return res.status(413).json({ error: 'Payload too large' });
  const status = err.status || 500;
  const why = status < 500 ? (err.message || 'Request rejected') : explainError(err);
  res.status(status).json({ error: why, detail: why });
});

const server = app.listen(PORT, () => {
  console.log(`MIS Service running on port ${PORT}`);
  // The Python ml-engine the MIS reports run on: started (hidden) here so the app is just
  // frontend + this service. Reused if already up; see mlEngineLauncher.js.
  startMlEngine().catch(err => console.error('[ml-engine] launcher failed:', err.message));
  // Load persisted dump schedules and start their cron tasks (best-effort — a DB hiccup here must
  // not crash the service; schedules reload on the next restart).
  initDumpScheduler().catch(err => console.error('[dump-sched] init failed:', err.message));
  // Daily Auto Sale Generate at 03:20 IST (then Auto PR), after the 03:10 Open Stock and 03:15 Day Ref loads. Off unless AUTO_SALE_NEW_DAILY=1.
  // Auto Sale Plan (Ajay): BGT SALE V fetched from Day Wise Plan Live at 06:30 IST, before the Auto Sale run.
  // On unless AUTO_SALE_AJAY_BGT_FETCH=0; a day the scheduler already fetched is skipped (shared Snowflake).
  // PST's service login (F3): insert-only, so a failure here never blocks the service.
  ensurePstProxyAccount().catch(err => console.error('[pst-proxy] ensure failed:', err.message));
});
/* Socket IDLE timeout. It bounds a request that sends nothing while the server works,
   which is exactly what a long compute looks like: no bytes flow until the response.
   At 10 min it cut the CO Option PR "All Categories x All Months" Run dead — measured
   777,666 ms (13 min) on Snowflake for 13.9 M chain rows — and because the socket was
   destroyed rather than answered, the browser got no body and could only say "Compute
   failed". Raised to 30 min, which covers that Run with headroom.

   This is a BOUND, not a fix. A Run that legitimately takes 13 minutes should be a
   background job (the /generate-seg-qty jobId + status pattern in
   routes/akash/transferInMonth.js), not a held-open HTTP request — and the runtime
   itself is dominated by statement COUNT, not data: 210 statements at a measured ~600 ms
   of fixed per-statement cost each. Fix either and this ceiling stops mattering. */
server.setTimeout(1_800_000); // 30 min — see above; large Excel exports need 2–3 min
module.exports = app;
