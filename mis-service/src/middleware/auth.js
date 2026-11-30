const jwt = require('jsonwebtoken');
const acting = require('./actingUser');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is not set');
  process.exit(1);
}
/* Strength check (VAPT, 30-Nov-2026). Every access token and refresh cookie is an HMAC with this
   secret, so a short or guessable one lets anyone mint a token with any permissions. 32 chars is
   the floor; generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))" */
if (JWT_SECRET.length < 32 || /^(changeme|secret|password|jwt)/i.test(JWT_SECRET)) {
  console.error('FATAL: JWT_SECRET is too weak - use at least 32 random characters');
  process.exit(1);
}

/**
 * Middleware: verify Bearer JWT. Attaches req.user on success.
 *
 * A PST_PROXY token (the PST edge function's service login) is then replaced by
 * the person it acts for; see middleware/actingUser.js. Every other token is
 * untouched.
 *
 * The try covers jwt.verify only; next() and the acting-user step run after it.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = header.slice(7);
  try {
    req.user = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
  if (!acting.isProxyToken(req.user)) return next();
  if (req._acting) { req.user = req._acting; return next(); }
  return acting.step(req, res, next);
}

module.exports = { requireAuth, JWT_SECRET };
