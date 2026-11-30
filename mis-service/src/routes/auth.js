const express      = require('express');
// Refresh-token cookie name. Cookies are per HOST, not per port, so the MIS app (split from the
// Sale Plan app, 30-Nov-2026) uses its own name - otherwise signing in to one app on the same server
// would overwrite the other's refresh cookie and sign the user out of it.
const RT_COOKIE = process.env.RT_COOKIE_NAME || 'mis_rt';
const bcrypt       = require('bcrypt');
const jwt          = require('jsonwebtoken');
const crypto       = require('crypto');
const { createTransporter, mailFrom } = require('../utils/mailer');
const asyncHandler = require('express-async-handler');
// Auth / RBAC tables live in Snowflake (V2RETAIL.APP_AUTH) — see db/authStore.js.
const db = require('../db/authStore');
const { T } = db;
const { requireAuth, JWT_SECRET } = require('../middleware/auth');
// One implementation of "is this origin us?", shared with the CORS layer in src/index.js.
const { normalizeOrigin, isResetLinkOrigin } = require('../config/appOrigins');

const router = express.Router();

const REFRESH_SECRET      = process.env.REFRESH_SECRET || JWT_SECRET;
const ACCESS_EXPIRY       = '8h';
const REFRESH_EXPIRY_MS   = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_FAILED          = 5;
const LOCKOUT_MS          = 15 * 60 * 1000;           // 15 min
const BCRYPT_ROUNDS       = 12;

// ── Helpers ──────────────────────────────────────────────────

async function getUserPermissions(userId) {
  const rows = await db.query(
    `SELECT DISTINCT p.module || ':' || p.action AS perm
     FROM ${T.USER_ROLES} ur
     JOIN ${T.ROLE_PERMS} rp ON ur.role_id = rp.role_id
     JOIN ${T.PERMISSIONS} p ON rp.permission_id = p.id
     WHERE ur.user_id = @uid`, { uid: userId });
  return rows.map(x => x.perm);
}

/**
 * Every (module, action) pair that EXISTS in the catalogue — not what this user
 * holds, which getUserPermissions returns.
 *
 * The front-end gates a page's Export / Run / Delete buttons on
 * `<module>:<action>`, and a plain hasPermission() check cannot tell "you were
 * not granted this" from "this permission has not been created yet". Without
 * the difference, every export button in the app would disappear on any
 * deployment where the catalogue is a migration behind the code. Publishing the
 * catalogue lets the front-end fail OPEN for an action nobody has defined and
 * enforce strictly for one that exists.
 *
 * Small on the wire — ~170 modules, a few actions each — and it rides along with
 * the login/refresh response rather than costing another request.
 */
/**
 * The caller's ROLE NAMES.
 *
 * Permissions answer "may you do this kind of thing"; roles answer "which of
 * these particular records are yours". The Dump Scheduler needs the second:
 * a schedule can name the roles allowed to see and run it, so a Planogram
 * planner's nightly dump does not appear in a Sale Planner's list. Nothing
 * else in the app had needed roles at request time, so they were never in the
 * token.
 */
async function getUserRoles(userId) {
  const rows = await db.query(
    `SELECT r.name FROM ${T.USER_ROLES} ur
     JOIN ${T.ROLES} r ON r.id = ur.role_id
     WHERE ur.user_id = @uid
     ORDER BY r.name`, { uid: userId });
  return rows.map(x => x.name);
}

// The catalogue only changes when a db-script adds permission rows, and it rides
// along with every refresh, so it is cached briefly rather than costing a
// Snowflake round trip on every page load.
const CATALOG_TTL_MS = 60 * 1000;
let _catalog = null, _catalogAt = 0;
async function getPermissionCatalog() {
  if (_catalog && Date.now() - _catalogAt < CATALOG_TTL_MS) return _catalog;
  const rows = await db.query(
    `SELECT module, action FROM ${T.PERMISSIONS} ORDER BY module, action`);
  const out = {};
  for (const { module, action } of rows) (out[module] ||= []).push(action);
  _catalog = out; _catalogAt = Date.now();
  return out;
}

/** Permissions + roles + catalogue in parallel — three Snowflake round trips cost one. */
async function loadAccess(userId) {
  const [permissions, roles, catalog] = await Promise.all([
    getUserPermissions(userId), getUserRoles(userId), getPermissionCatalog(),
  ]);
  return { permissions, roles, catalog };
}

/* ── Refresh cookie bound to JWT_SECRET (16-Nov-2026) ─────────────────────
   The refresh token is a random value whose SHA-256 sits in AUTH_REFRESH_TOKENS;
   it never involved JWT_SECRET, so changing the secret only killed the 8 h access
   token and /refresh quietly signed a new one with the NEW secret — nobody was
   logged out. The cookie now carries an HMAC of that random value made with
   JWT_SECRET ("<raw>.<hmac>"). Change the secret and every cookie's HMAC stops
   matching: /refresh answers RT_INVALID and the page goes to /login.
   The DB still stores the hash of <raw> only, so revoking / logout are unchanged.
   A cookie from before this change has no HMAC and is refused once, on deploy. */
const rtSig = raw => crypto.createHmac('sha256', JWT_SECRET).update(raw).digest('hex');
const rtCookieValue = raw => `${raw}.${rtSig(raw)}`;
/** the <raw> part of a refresh cookie whose HMAC matches the CURRENT secret, else null */
function rtVerified(cookie) {
  const v = String(cookie || '');
  const i = v.lastIndexOf('.');
  if (i <= 0) return null;
  const raw = v.slice(0, i);
  const got = Buffer.from(v.slice(i + 1), 'hex');
  const want = Buffer.from(rtSig(raw), 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? raw : null;
}

async function issueTokens(user, permissions, ip, ua, roles) {
  const accessPayload = {
    id: user.id, username: user.username,
    email: user.email, full_name: user.full_name,
    permissions,
    roles: roles || [],
  };
  const accessToken = jwt.sign(accessPayload, JWT_SECRET, { expiresIn: ACCESS_EXPIRY });

  const rawRefresh  = crypto.randomBytes(48).toString('hex');
  const refreshHash = crypto.createHash('sha256').update(rawRefresh).digest('hex');

  await db.exec(
    `INSERT INTO ${T.REFRESH} (user_id, token_hash, ip_address, user_agent, expires_at)
     SELECT @uid, @hash, @ip, @ua, DATEADD(millisecond, @ms, CURRENT_TIMESTAMP())`,
    { uid: user.id, hash: refreshHash, ip: ip ? String(ip).slice(0, 45) : null, ua: (ua || '').slice(0, 500) || null, ms: REFRESH_EXPIRY_MS });

  return { accessToken, refreshToken: rtCookieValue(rawRefresh) };
}

/* Did the browser reach us over https? The refresh cookie is marked Secure when it did (VAPT,
   30-Nov-2026) - before, only NODE_ENV=production did that, and .env never sets it, so the cookie
   went out without Secure even through Cloudflare. Cloudflare / a TLS proxy sets X-Forwarded-Proto.
   Plain-http LAN access keeps a non-Secure cookie: a Secure one is never sent back over http, and
   /refresh would stop working there. */
function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfp === 'https') return true;
  return /^https:\/\//i.test(String(req.headers.origin || ''));
}

function setRefreshCookie(res, token) {
  res.cookie(RT_COOKIE, token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production' || isHttpsRequest(res.req),   // see isHttpsRequest
    sameSite: 'lax',
    maxAge:   REFRESH_EXPIRY_MS,
    path:     '/api/auth',
  });
}

// Lengths are clipped to the column sizes: the old typed mssql inputs truncated
// silently, Snowflake rejects an over-long value instead, and a failed audit row
// must not hide the action.
async function audit({ userId, username, action, resource, ip, status, details }) {
  try {
    await db.exec(
      `INSERT INTO ${T.AUDIT} (user_id, username, action, resource, ip_address, status, details)
       SELECT @uid, @uname, @action, @resource, @ip, @status, @details`,
      { uid: userId || null, uname: username ? String(username).slice(0, 50) : null,
        action: String(action).slice(0, 100), resource: resource ? String(resource).slice(0, 255) : null,
        ip: ip ? String(ip).slice(0, 45) : null, status: String(status).slice(0, 20), details: details || null });
  } catch (e) { console.error('[audit]', e.message); }
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

// ── Reset-link origin & input validation ──────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* normalizeOrigin / isPrivateHost / isCompanyHost used to be defined here, and the CORS layer in
   src/index.js had its own separate copy of the same idea. That is exactly how the reset link and
   the sign-in page came to disagree about dfs.v2retail.net — see config/appOrigins.js. One
   implementation now, imported by both. */

/**
 * Public hosts we will vouch for: this service's own host, APP_URL, the
 * allow-list, and every entry of ALLOWED_ORIGINS.
 *
 * ALLOWED_ORIGINS is already the deployment's own statement of "these are the
 * addresses this app is served on" (it feeds CORS). Reusing it means a new
 * front-end host — dfs.v2retail.net, a fresh LAN IP — is trusted for reset
 * links the moment it is allowed to talk to the API, instead of silently
 * falling back to APP_URL because a second list was not updated.
 */
function trustedResetHosts(req) {
  const set = new Set();
  const add = (v) => { const n = normalizeOrigin(v); if (n) set.add(n.hostname); };
  String(process.env.APP_URL_ALLOWED_HOSTS || '').split(',').forEach(add);
  String(process.env.ALLOWED_ORIGINS || '').split(',').forEach(add);
  add(process.env.APP_URL);
  /* NOT the request's own Host / X-Forwarded-Host / hostname any more (VAPT, 30-Nov-2026): they
     are whatever the caller typed, so trusting them let a forged request vouch for its own
     attacker-controlled host. The env lists above are the deployment's statement of its hosts. */
  return set;
}

/**
 * Where the reset link should point.
 *
 * The link has to open in the same place the person is browsing from, and that
 * place moves: localhost while developing, the LAN address (192.168.x.x:5173)
 * inside the office, a public hostname through Cloudflare. One fixed APP_URL
 * cannot be all three — pinned to a forecast domain this deployment does not
 * serve, it mailed out links nobody could open. So the browser's own origin
 * wins, and APP_URL is only the fallback for a caller that has none (a script,
 * a curl). Note the service's own `host` header is no use on its own here: the
 * browser talks to :5173 and the API answers on :3000.
 *
 * The link is mailed, so the origin is worth guarding — outside a browser an
 * Origin header can say anything, and the mail lands with the account owner.
 * Private/loopback addresses are self-evidently ours; a PUBLIC host is accepted
 * only when it is this service's own host, APP_URL's host, or named in
 * APP_URL_ALLOWED_HOSTS (comma-separated).
 */
function resolveAppOrigin(req) {
  const trusted = trustedResetHosts(req);
  const candidates = [
    req.body && req.body.origin,     // sent explicitly by the login page
    req.headers['origin'],
    req.headers['referer'],
  ];
  for (const c of candidates) {
    const n = normalizeOrigin(c);
    if (!n) continue;
    /* isOwnOrigin is the DYNAMIC half and the one that matters: any https host under a company
       domain is ours without anybody listing it, so a new subdomain mails correct links on the day
       it goes up (private/LAN addresses pass on any scheme). It is deliberately the ORIGIN test,
       not the hostname one - a public company host must be https here, because the thing being
       protected is a link that travels by email. `trusted` (this deployment's own host + the env
       lists) stays as the way to vouch for a host outside both. */
    // isResetLinkOrigin, not isOwnOrigin: a private origin must be THIS machine, not any LAN host.
    if (isResetLinkOrigin(n.origin) || trusted.has(n.hostname)) return n.origin;
    console.warn(`[forgot-password] ignoring untrusted origin "${n.origin}" — it is not under a company domain (COMPANY_DOMAINS); add "${n.hostname}" to APP_URL_ALLOWED_HOSTS to allow it anyway`);
  }
  const fromEnv = normalizeOrigin(process.env.APP_URL);
  if (fromEnv) return fromEnv.origin;
  // Last resort: the Host header, but only when it passes the same test; never X-Forwarded-Host.
  const viaHost = normalizeOrigin(`${req.protocol || 'http'}://${req.headers['host'] || ''}`);
  if (viaHost && (isResetLinkOrigin(viaHost.origin) || trusted.has(viaHost.hostname))) return viaHost.origin;
  return 'http://localhost:5174';
}

/** ni****@v2kart.com — enough for the owner to recognise, not enough to harvest. */
function maskEmail(email) {
  const [lp, domain] = String(email).split('@');
  if (!domain) return '***';
  const head = lp.slice(0, Math.min(2, lp.length));
  return `${head}${'*'.repeat(Math.max(lp.length - head.length, 1))}@${domain}`;
}

// ── Email helper ──────────────────────────────────────────────
// The transport (and why its timeouts are what they are) lives in utils/mailer.js, shared with the
// Dump Scheduler's failure mail.

async function sendResetEmail(toEmail, name, resetLink) {
  const transporter = createTransporter();
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Password Reset</title>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 16px;">
    <tr><td align="center">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
        <!-- Header -->
        <tr>
          <td style="background:#1e40af;padding:24px 32px;text-align:center;">
            <p style="margin:0;color:#ffffff;font-size:18px;font-weight:700;letter-spacing:0.5px;">Demand Forecasting System</p>
            <p style="margin:4px 0 0;color:#bfdbfe;font-size:12px;">V2 Retail · Internal Portal</p>
          </td>
        </tr>
        <!-- Body -->
        <tr>
          <td style="padding:32px 32px 24px;">
            <p style="margin:0 0 8px;font-size:14px;color:#111827;font-weight:600;">Hi ${name},</p>
            <p style="margin:0 0 20px;font-size:13px;color:#4b5563;line-height:1.6;">
              We received a request to reset your password. Click the button below to set a new password.
              This link is valid for <strong>1 hour</strong>.
            </p>
            <div style="text-align:center;margin:24px 0;">
              <a href="${resetLink}"
                 style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;
                        padding:12px 32px;border-radius:8px;font-size:14px;font-weight:600;
                        letter-spacing:0.3px;">
                Reset My Password
              </a>
            </div>
            <p style="margin:20px 0 0;font-size:12px;color:#6b7280;line-height:1.5;">
              If you didn't request this, you can safely ignore this email.
              Your password will not change unless you click the link above.
            </p>
            <p style="margin:8px 0 0;font-size:11px;color:#9ca3af;word-break:break-all;">
              Or paste this link in your browser:<br>
              <a href="${resetLink}" style="color:#2563eb;">${resetLink}</a>
            </p>
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:16px 32px;text-align:center;">
            <p style="margin:0;font-size:11px;color:#9ca3af;">
              V2 Retail · Demand Forecasting Team · Internal use only
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await transporter.sendMail({
    from:    mailFrom(),
    to:      toEmail,
    subject: 'Reset Your Password – Demand Forecasting System',
    html,
  });
}

// ── POST /api/auth/login ─────────────────────────────────────
router.post('/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  const ip = clientIp(req);
  const ua = req.headers['user-agent'] || '';

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const user = await db.one(
    `SELECT id, username, email, full_name, password_hash, is_active,
            failed_attempts, locked_until, must_change_password
     FROM ${T.USERS}
     WHERE LOWER(username) = @u`, { u: username.trim().toLowerCase() });

  // Constant-time non-disclosure: always compare even if user not found
  if (!user) {
    await bcrypt.compare(password, '$2b$12$invalidhashpaddingtomatchtime00000000000000000000000000');
    await audit({ username, action: 'LOGIN', ip, status: 'failed', details: 'Unknown user' });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  if (!user.is_active) {
    await audit({ userId: user.id, username: user.username, action: 'LOGIN', ip, status: 'blocked', details: 'Inactive' });
    return res.status(401).json({ error: 'Account is inactive. Contact your administrator.' });
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const mins = Math.ceil((new Date(user.locked_until) - Date.now()) / 60000);
    await audit({ userId: user.id, username: user.username, action: 'LOGIN', ip, status: 'blocked', details: 'Locked' });
    return res.status(429).json({ error: `Account locked. Try again in ${mins} minute(s).` });
  }

  const valid = await bcrypt.compare(password, user.password_hash);

  if (!valid) {
    const attempts = Number(user.failed_attempts) + 1;
    const lock     = attempts >= MAX_FAILED;
    await db.exec(
      `UPDATE ${T.USERS}
       SET failed_attempts = @att,
           locked_until = ${lock ? `DATEADD(millisecond, ${LOCKOUT_MS}, CURRENT_TIMESTAMP())` : 'NULL'}
       WHERE id = @id`, { id: user.id, att: attempts });
    await audit({ userId: user.id, username: user.username, action: 'LOGIN', ip, status: 'failed', details: `Attempt ${attempts}` });
    const msg = lock ? 'Too many failed attempts. Account locked for 15 minutes.' : 'Invalid credentials';
    return res.status(lock ? 429 : 401).json({ error: msg });
  }

  // Success — reset counters, and load access alongside it
  const [, { permissions, roles, catalog }] = await Promise.all([
    db.exec(
      `UPDATE ${T.USERS} SET failed_attempts = 0, locked_until = NULL,
              last_login = CURRENT_TIMESTAMP(), last_ip = @ip WHERE id = @id`,
      { id: user.id, ip: ip ? ip.slice(0, 45) : null }),
    loadAccess(user.id),
  ]);
  const { accessToken, refreshToken } = await issueTokens(user, permissions, ip, ua, roles);

  await audit({ userId: user.id, username: user.username, action: 'LOGIN', ip, status: 'success' });

  setRefreshCookie(res, refreshToken);
  res.json({
    access_token: accessToken,
    user: {
      id: user.id, username: user.username,
      email: user.email, full_name: user.full_name,
      must_change_password: !!user.must_change_password,
      permissions,
      roles,
    },
    permission_catalog: catalog,
  });
}));

// ── POST /api/auth/refresh ────────────────────────────────────
router.post('/refresh', asyncHandler(async (req, res) => {
  const cookie = req.cookies?.[RT_COOKIE];
  if (!cookie) return res.status(401).json({ error: 'No refresh token', code: 'NO_RT' });
  // Signed with a different JWT_SECRET (or an old unsigned cookie) -> log in again.
  const raw = rtVerified(cookie);
  if (!raw) {
    res.clearCookie(RT_COOKIE, { path: '/api/auth' });
    return res.status(401).json({ error: 'Session expired. Please log in again.', code: 'RT_INVALID' });
  }

  const hash = crypto.createHash('sha256').update(raw).digest('hex');

  // READ the token without revoking it. This avoids the race condition where
  // two rapid page-refreshes (or F5 presses) both arrive before the first
  // Set-Cookie response is stored — previously the first request would revoke
  // the token and the second would get 401 and send the user back to /login.
  // We only rotate (revoke + reissue) when the token is within its last 24 h.
  // Token and user are read in one statement: each Snowflake round trip is
  // ~100-300ms and this runs on every page load.
  const userRec = await db.one(
    `SELECT t.user_id, t.expires_at,
            u.id, u.username, u.email, u.full_name, u.is_active, u.must_change_password
     FROM ${T.REFRESH} t
     LEFT JOIN ${T.USERS} u ON u.id = t.user_id
     WHERE t.token_hash = @hash
       AND t.revoked_at IS NULL
       AND t.expires_at > CURRENT_TIMESTAMP()`, { hash });

  if (!userRec) {
    res.clearCookie(RT_COOKIE, { path: '/api/auth' });
    return res.status(401).json({ error: 'Session expired. Please log in again.', code: 'RT_INVALID' });
  }

  const tokenExpiresAt = userRec.expires_at;
  if (!userRec.id || !userRec.is_active) {
    return res.status(401).json({ error: 'Account is inactive.', code: 'USER_INACTIVE' });
  }

  const user = { id: userRec.id, username: userRec.username, email: userRec.email, full_name: userRec.full_name };
  const { permissions, roles, catalog } = await loadAccess(user.id);

  const remainingMs = new Date(tokenExpiresAt).getTime() - Date.now();
  const ROTATE_THRESHOLD_MS = 24 * 60 * 60 * 1000; // rotate only in last 24 h

  if (remainingMs < ROTATE_THRESHOLD_MS) {
    // Token is near expiry — rotate it (revoke old, issue fresh one)
    await db.exec(
      `UPDATE ${T.REFRESH} SET revoked_at = CURRENT_TIMESTAMP()
       WHERE token_hash = @hash AND revoked_at IS NULL`, { hash });

    const { accessToken, refreshToken } = await issueTokens(
      user, permissions, clientIp(req), req.headers['user-agent'] || '', roles
    );
    setRefreshCookie(res, refreshToken);
    return res.json({
      access_token: accessToken,
      user: {
        id: user.id, username: user.username, email: user.email, full_name: user.full_name,
        must_change_password: !!userRec.must_change_password,
        permissions,
        roles,
      },
      permission_catalog: catalog,
    });
  }

  // Token still has plenty of life — issue a new access token and renew the
  // cookie's maxAge without touching the refresh token row in the DB.
  const accessToken = jwt.sign(
    { id: user.id, username: user.username, email: user.email, full_name: user.full_name, permissions, roles },
    JWT_SECRET,
    { expiresIn: ACCESS_EXPIRY }
  );

  res.cookie(RT_COOKIE, cookie, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === 'production' || isHttpsRequest(res.req),   // see isHttpsRequest
    sameSite: 'lax',
    maxAge:   remainingMs,
    path:     '/api/auth',
  });

  res.json({
    access_token: accessToken,
    user: {
      id: user.id, username: user.username, email: user.email, full_name: user.full_name,
      must_change_password: !!userRec.must_change_password,
      permissions,
      roles,
    },
    permission_catalog: catalog,
  });
}));

// ── POST /api/auth/logout ─────────────────────────────────────
router.post('/logout', requireAuth, asyncHandler(async (req, res) => {
  const cookie = req.cookies?.[RT_COOKIE];
  const raw = cookie ? String(cookie).split('.')[0] : null;
  if (raw) {
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    await db.exec(`UPDATE ${T.REFRESH} SET revoked_at = CURRENT_TIMESTAMP() WHERE token_hash = @hash`, { hash });
    await audit({ userId: req.user.id, username: req.user.username, action: 'LOGOUT', ip: clientIp(req), status: 'success' });
  }
  res.clearCookie(RT_COOKIE, { path: '/api/auth' });
  res.json({ message: 'Logged out' });
}));

// ── GET /api/auth/me ──────────────────────────────────────────
router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const [me, { permissions, roles, catalog }] = await Promise.all([
    db.one(`SELECT id, username, email, full_name, last_login, created_at, must_change_password
            FROM ${T.USERS} WHERE id = @id AND is_active = TRUE`, { id: req.user.id }),
    loadAccess(req.user.id),
  ]);
  if (!me) return res.status(404).json({ error: 'User not found' });
  res.json({ ...me, permissions, roles, permission_catalog: catalog });
}));

// ── POST /api/auth/change-password ───────────────────────────
router.post('/change-password', requireAuth, asyncHandler(async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Both current and new password are required' });
  }
  if (new_password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (!/[A-Z]/.test(new_password) || !/[0-9]/.test(new_password)) {
    return res.status(400).json({ error: 'Password must contain at least one uppercase letter and one number' });
  }

  const cur = await db.one(`SELECT password_hash FROM ${T.USERS} WHERE id = @id`, { id: req.user.id });

  if (!cur || !(await bcrypt.compare(current_password, cur.password_hash))) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const newHash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);
  await db.exec(
    `UPDATE ${T.USERS} SET password_hash = @hash, must_change_password = FALSE, updated_at = CURRENT_TIMESTAMP()
     WHERE id = @id`, { id: req.user.id, hash: newHash });

  await audit({ userId: req.user.id, username: req.user.username, action: 'CHANGE_PASSWORD', ip: clientIp(req), status: 'success' });
  res.json({ message: 'Password changed successfully' });
}));

// ── POST /api/auth/forgot-password ───────────────────────────
/**
 * Validates the account BEFORE any mail goes out.
 *
 * This used to answer "if that account exists, a reset link has been sent" to
 * everything, the textbook anti-enumeration reply. On an internal-only system
 * that trade lands the wrong way round: an operator who fat-fingers their
 * username sits waiting for a mail that was never sent, with nothing on screen
 * to say so. So an unknown username/email is now a plain 4xx and the SMTP call
 * is never reached.
 */
router.post('/forgot-password', asyncHandler(async (req, res) => {
  const identifier = typeof (req.body || {}).username === 'string' ? req.body.username.trim() : '';
  const looksLikeEmail = identifier.includes('@');

  if (!identifier)          return res.status(400).json({ error: 'Username or email is required' });
  if (identifier.length > 100) return res.status(400).json({ error: 'Username or email is too long' });
  if (looksLikeEmail && !EMAIL_RE.test(identifier)) {
    return res.status(400).json({ error: 'Enter a valid email address (e.g. name@company.com)' });
  }

  /* CAUGHT, and named. Every statement in here used to be unguarded, so a transient
     database blip fell through to the global handler and reached the person as the
     word "Internal server error" - which says nothing about which of the four stages
     of this route failed, and the handler logs only err.message, so there was nothing
     left to diagnose afterwards either. Observed 2026-09-05: a reset that hung and
     then showed exactly that, with SMTP and all three service hops verified healthy
     minutes later. Naming the stage costs nothing and turns the next occurrence into
     a report instead of a mystery. */
  let user;
  try {
    // is_active is SELECTed, not filtered, so a disabled account gets told it is
    // disabled instead of looking like a typo.
    user = await db.one(
      `SELECT id, username, email, full_name, is_active
       FROM ${T.USERS}
       WHERE LOWER(username) = @u OR LOWER(COALESCE(email, '')) = @u`, { u: identifier.toLowerCase() });
  } catch (dbErr) {
    console.error('[forgot-password] account lookup failed:', dbErr);
    return res.status(503).json({
      // The driver's text stays in the server log only (VAPT: no internal error detail to clients).
      error: 'Could not reach the account database - please try again.',
    });
  }

  if (!user) {
    await audit({ username: identifier.slice(0, 50), action: 'FORGOT_PASSWORD', ip: clientIp(req),
                        status: 'failed', details: 'no such account — no email sent' });
    return res.status(404).json({
      error: looksLikeEmail
        ? 'This email address is not registered. No reset email was sent.'
        : 'No account found with that username. No reset email was sent.',
    });
  }

  if (!user.is_active) {
    await audit({ userId: user.id, username: user.username, action: 'FORGOT_PASSWORD', ip: clientIp(req),
                        status: 'failed', details: 'account inactive — no email sent' });
    return res.status(403).json({ error: 'This account is disabled. Contact your administrator.' });
  }

  if (!user.email) {
    await audit({ userId: user.id, username: user.username, action: 'FORGOT_PASSWORD', ip: clientIp(req),
                        status: 'failed', details: 'no email on file — no email sent' });
    return res.status(400).json({ error: 'No email address is registered for this account. Contact your administrator.' });
  }

  // Generate token (64 hex chars)
  const rawToken  = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  // Caught for the same reason as the lookup above - and separately from it, because
  // "we could not find your account" and "we could not store your reset token" are
  // different failures with different fixes.
  try {
    // Invalidate any existing unused tokens for this user, and store the new one
    // (valid 1 hour) — one transaction, one connection.
    await db.transaction(async (tx) => {
      await tx.exec(
        `UPDATE ${T.RESET} SET used_at = CURRENT_TIMESTAMP()
         WHERE user_id = @uid AND used_at IS NULL`, { uid: user.id });
      await tx.exec(
        `INSERT INTO ${T.RESET} (user_id, token_hash, expires_at, ip_address)
         SELECT @uid, @hash, DATEADD(hour, 1, CURRENT_TIMESTAMP()), @ip`,
        { uid: user.id, hash: tokenHash, ip: clientIp(req).slice(0, 45) || null });
    });
  } catch (tokErr) {
    console.error('[forgot-password] token write failed:', tokErr);
    return res.status(503).json({
      error: `Could not store the reset token - please try again. (${tokErr.message})`,
    });
  }

  const appUrl    = resolveAppOrigin(req);
  const resetLink = `${appUrl}/reset-password?token=${rawToken}`;

  try {
    await sendResetEmail(user.email, user.full_name || user.username, resetLink);
  } catch (smtpErr) {
    // Full error, not just .message: the code (ETIMEDOUT / EAUTH / EENVELOPE) and the
    // SMTP command it died on are what separate "Office 365 is throttling us" from
    // "the password is wrong", and .message alone carries neither.
    console.error('[forgot-password] SMTP error:', smtpErr);
    return res.status(500).json({ error: `Failed to send reset email: ${smtpErr.message}` });
  }
  await audit({ userId: user.id, username: user.username, action: 'FORGOT_PASSWORD', ip: clientIp(req),
                      status: 'success', details: `link origin ${appUrl}` });

  res.json({
    message: `A password reset link has been sent to ${maskEmail(user.email)}. It expires in 1 hour.`,
    email:   maskEmail(user.email),
  });
}));

// ── POST /api/auth/reset-password ────────────────────────────
router.post('/reset-password', asyncHandler(async (req, res) => {
  const { token, new_password } = req.body || {};
  if (!token || !new_password) {
    return res.status(400).json({ error: 'Token and new password are required' });
  }
  if (new_password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (!/[A-Z]/.test(new_password) || !/[0-9]/.test(new_password)) {
    return res.status(400).json({ error: 'Password must contain at least one uppercase letter and one number' });
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  // The old SQL Server check compared an IST-stamped expiry with GETUTCDATE(),
  // which kept links alive 5h30m past their hour. Both sides are now the same
  // clock, so a link really expires after 1 hour.
  const rec = await db.one(
    `SELECT rt.id, rt.user_id, u.username, u.is_active
     FROM ${T.RESET} rt
     JOIN ${T.USERS} u ON rt.user_id = u.id
     WHERE rt.token_hash = @hash
       AND rt.used_at IS NULL
       AND rt.expires_at > CURRENT_TIMESTAMP()`, { hash: tokenHash });

  if (!rec || !rec.is_active) {
    return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
  }

  const newHash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);

  // Update password + clear lockout/must_change, mark the token used, and revoke
  // every refresh token — together, so a half-applied reset cannot leave the old
  // sessions alive or the link reusable.
  await db.transaction(async (tx) => {
    await tx.exec(
      `UPDATE ${T.USERS}
       SET password_hash = @hash, must_change_password = FALSE,
           failed_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP()
       WHERE id = @uid`, { uid: rec.user_id, hash: newHash });
    await tx.exec(`UPDATE ${T.RESET} SET used_at = CURRENT_TIMESTAMP() WHERE id = @id`, { id: rec.id });
    await tx.exec(
      `UPDATE ${T.REFRESH} SET revoked_at = CURRENT_TIMESTAMP()
       WHERE user_id = @uid AND revoked_at IS NULL`, { uid: rec.user_id });
  });

  await audit({ userId: rec.user_id, username: rec.username, action: 'RESET_PASSWORD', ip: clientIp(req), status: 'success' });

  res.json({ message: 'Password reset successfully. You can now log in with your new password.' });
}));

module.exports = { router, getUserPermissions, getUserRoles, getPermissionCatalog, audit };
