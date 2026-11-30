/* ── A service login acting for a real user (F3, 30-Sep-2026) ─────────────────
   PST (Option Grid Insight) shows forecasthub's sale plan and space plan and lets a
   planner vet the plan. PST holds no planning logic and no copy of the data: its
   edge function "pst-forecasthub" calls this API. forecasthub had no service
   accounts and no delegation, so without this every PST edit would be written
   as whoever the service logged in as, and every permission check would be that
   service's, not the planner's.

   THE RULE
   A token whose roles include PST_PROXY is not a person. It must say who it is
   acting for (X-Acting-User: <email>), and the request then runs AS THAT PERSON:
     - a person with an active forecasthub account gets their OWN permissions,
       capped by the PST_PROXY role's permissions (the "ceiling", db-scripts/420).
       Holding admin:manage here does not make it reachable through PST.
     - an email with no active account gets the ceiling's :view permissions only,
       and may only READ (GET/HEAD), plus the writes in PROXY_READER_WRITES, which
       change no plan (the RxL refresh). Editing needs a forecasthub account.
   Acting users carry no roles: nothing reached through PST may depend on a role name.
   req.user.username becomes the person's username, and every audit column in the
   plan routes (VET_BY, REVIEWED_BY, APPROVED_BY, saved_by, CREATED_BY...) already
   reads that field, so the journal names the planner with no other change.

   WHAT IT MAY WRITE
   Only the calls in PROXY_WRITES below (vet, review, publish, make live, the RxL
   refresh). The permission names alone are not a safe fence: salePlan.js guards
   real writes (save-log delete, session end, job cancel, month-plan save) with
   aks_pm_saved:view, which the ceiling must hold for reads. So every non-GET is
   checked against an exact method + path list, and anything else is refused.

   WHERE IT MAY GO
   Only /api/aks-saleplan/, /api/aks-spaceplan/ and /api/aks-plan360/ (the RxL
   summary). Above all it must NOT reach
   /api/auth/*: /api/auth/me would return the acting person's FULL permissions,
   and the gateway's admin guard trusts /me, so an acting admin email could stop
   services. The PST edge function has its own, narrower allow-list; this is the
   server-side floor under it.

   requireAuth RUNS SEVERAL TIMES PER REQUEST
   Five routers share /api/aks-saleplan and each opens with router.use(requireAuth),
   so one request can pass through it five times. The resolved person is kept on
   req._acting and reused, so there is one lookup and one audit row per call. */

const PROXY_ROLE = 'PST_PROXY';
const PROXY_PATH_PREFIXES = ['/api/aks-saleplan/', '/api/aks-spaceplan/', '/api/aks-plan360/'];
const TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;

/* The only writes the PST proxy may make, as METHOD + exact path (query stripped).
   An exact string match fails closed on every variant Express would still route
   (trailing slash, other case). Add a line here only together with a PST feature
   that needs it. */
const PROXY_WRITES = new Set([
  'POST /api/aks-saleplan/month-plan-vet',            // enter a vet (dry_run preview too)
  'DELETE /api/aks-saleplan/month-plan-vet',          // remove a vet
  'POST /api/aks-saleplan/month-plan-vet-review',     // accept / reject a session
  'POST /api/aks-saleplan/month-plan-vet-publish',    // publish an accepted session
  'POST /api/aks-saleplan/month-plan-approval',       // make a month live
  'DELETE /api/aks-saleplan/month-plan-approval',     // take a month off live
  'POST /api/aks-plan360/rxl-refresh',                // rebuild the RxL summary snapshot
]);
/* The writes in PROXY_WRITES that change no plan, so a PST reader without a
   forecasthub account may make them too. The RxL refresh rebuilds a derived
   snapshot from saves that already exist; it builds nothing when its inputs are
   unchanged (rxlSummary.js). Most PST users have no forecasthub account, and
   without this the page's Refresh button would refuse them all. */
const PROXY_READER_WRITES = new Set([
  'POST /api/aks-plan360/rxl-refresh',
]);
const READ_METHODS = new Set(['GET', 'HEAD']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isProxyToken(user) {
  return !!user && Array.isArray(user.roles) && user.roles.includes(PROXY_ROLE);
}

/** Lower-cased, trimmed email, or null when it is not one. AUTH_USERS.email is NVARCHAR(100). */
function normEmail(v) {
  const e = String(v == null ? '' : v).trim().toLowerCase();
  if (!e || e.length > 100 || !EMAIL_RE.test(e)) return null;
  return e;
}

function buildActingUser({ proxyUser, email, found }) {
  const ceiling = Array.isArray(proxyUser.permissions) ? proxyUser.permissions : [];
  const base = { via: 'pst-proxy', proxy_id: proxyUser.id, email };
  if (found) {
    const cap = new Set(ceiling);
    return { ...base, id: found.id, username: found.username, full_name: found.full_name,
             permissions: (found.permissions || []).filter(p => cap.has(p)),
             roles: [] };
  }
  return { ...base, id: null, username: `pst:${email}`, full_name: email,
           permissions: ceiling.filter(p => p.endsWith(':view')), roles: [] };
}

/* Caches found accounts only, so the map is bounded by real users, not by whatever
   email a caller sends; and capped anyway. A miss (no account) is looked up again. */
function makeResolver({ lookup, now = Date.now, ttlMs = TTL_MS, max = CACHE_MAX }) {
  const cache = new Map();
  return async function resolve(email) {
    const hit = cache.get(email);
    if (hit && now() - hit.at <= ttlMs) return hit.found;
    const found = await lookup(email);
    if (found) {
      if (cache.size >= max) cache.clear();
      cache.set(email, { found, at: now() });
    } else {
      cache.delete(email);
    }
    return found;
  };
}

function makeActingUserStep({ resolve, audit }) {
  return async function actingUserStep(req, res, next) {
    const url = req.originalUrl || req.url || '';
    if (!PROXY_PATH_PREFIXES.some(p => url.startsWith(p))) {
      return res.status(403).json({ error: 'The PST proxy may only call the sale-plan, space-plan and Plan 360 APIs' });
    }
    const email = normEmail(req.headers['x-acting-user']);
    if (!email) {
      return res.status(403).json({ error: 'X-Acting-User (the planner\'s email) is required for the PST proxy' });
    }
    let found;
    try {
      found = await resolve(email);
    } catch (e) {
      return res.status(503).json({ error: `Could not resolve the acting user: ${e.message}` });
    }
    const proxyUser = req.user;
    // The service account must never stand in for a person, or an edit is tied to nobody.
    if (found && (found.id === proxyUser.id || (found.roles || []).includes(PROXY_ROLE))) {
      return res.status(403).json({ error: 'X-Acting-User must name a person, not the PST service login' });
    }
    const method = String(req.method || 'GET').toUpperCase();
    if (!READ_METHODS.has(method)) {
      const call = `${method} ${url.split('?')[0]}`;
      if (!found && !PROXY_READER_WRITES.has(call)) {
        return res.status(403).json({ error: 'Read-only: this email has no active forecasthub account' });
      }
      if (!PROXY_WRITES.has(call)) {
        return res.status(403).json({ error: 'The PST proxy may not make this change' });
      }
    }
    req.user = buildActingUser({ proxyUser, email, found });
    req._acting = req.user;
    if (!found) console.log(`[pst-proxy] ${email} has no active forecasthub account; read-only`);
    if (!READ_METHODS.has(method)) {
      // 'attempt': written before the route's own permission check has run.
      audit({ userId: req.user.id, username: req.user.username, action: 'PST_PROXY_WRITE',
              resource: url.slice(0, 255), status: 'attempt',
              ip: (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim(),
              details: JSON.stringify({ via: 'pst-proxy', email, method: req.method }) });
    }
    return next();
  };
}

/* Real lookup. Required lazily: routes/auth.js requires middleware/auth.js, which
   requires this file, so a top-level require of routes/auth here would be circular. */
async function lookupByEmail(email) {
  const db = require('../db/authStore');
  const { getUserPermissions, getUserRoles } = require('../routes/auth');
  const rows = await db.query(
    `SELECT id, username, full_name FROM ${db.T.USERS}
     WHERE LOWER(email) = @e AND is_active = TRUE`, { e: email });
  if (rows.length !== 1) return null;
  const u = rows[0];
  const [permissions, roles] = await Promise.all([getUserPermissions(u.id), getUserRoles(u.id)]);
  return { ...u, permissions, roles };
}

/* Fire-and-forget: a failed audit insert must never fail the planner's edit. */
function auditActing(entry) {
  Promise.resolve().then(async () => {
    const { audit } = require('../routes/auth');
    await audit(entry);
  }).catch(e => console.error('[pst-proxy audit]', e.message));
}

module.exports = {
  PROXY_ROLE, PROXY_PATH_PREFIXES, PROXY_WRITES, isProxyToken, normEmail, buildActingUser,
  makeResolver, makeActingUserStep, lookupByEmail, auditActing,
  step: makeActingUserStep({ resolve: makeResolver({ lookup: lookupByEmail }), audit: auditActing }),
};
