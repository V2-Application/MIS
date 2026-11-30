/**
 * VIEWER PLUS — read-only guard for the AKASH SIR MODULE (every /api/aks-* route).
 *
 * A user holding the VIEWER PLUS role can open every Akash page, export and download,
 * but cannot run, generate, save, edit, approve, upload or delete anything there.
 *
 * Why a guard and not just permissions: most Akash write routes (generate, delete a
 * run, save rows...) only check <module>:view, so a role with only :view perms could
 * still press Run. This blocks every non-GET request on /api/aks-* for those users,
 * except the POSTs that only read or produce a file (exports, downloads, previews).
 *
 * SUPER_ADMIN / ADMIN are never blocked, even if VIEWER PLUS is also on their account.
 * Anyone else with VIEWER PLUS is read-only in Akash even if they hold other roles.
 *
 * The token is verified here only to read its roles; a missing or bad token is left
 * for the route's own requireAuth to answer.
 */
const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('./auth');

const ROLE = 'VIEWER PLUS';
const EXEMPT = ['SUPER_ADMIN', 'ADMIN'];

/* POSTs / DELETEs that only read data or build a file for the user to download. */
const EXPORT_RX = /(export|download|xlsx|csv)/i;
const READ_RX = [
  /-agg$/,                          // month / week plan + ref-data explore aggregations (the page view)
  /preview$/,                       // cont-preview, datav2-preview, dyn-preview
  /summary$/,                       // opt-pr-summary, co-opt-pr-minqty-summary
  /\/opt-pr-raw$/,
  /\/cont-result$/,
  /\/datav2-result$/,
  /\/gandola-report\/(result|template|template-all|template-part|part-csv)$/,
  /\/var-stock\/[^/]+\/(rows|values)$/,
  /\/(growth|verticle-day)\/fetch$/,
  /\/month-plan-day-wise-live-averages$/,
  /\/auto-pipeline\/validate$/,
];
// An "export" path that also saves/deletes/approves is still blocked. "saved-export"
// (downloading a saved plan) is stripped first so it stays allowed.
const BLOCK_IN_EXPORT_RX = /(save|delete|approv|upload|commit)/i;

function isReadOnlyUser(user) {
  const roles = (user && user.roles) || [];
  return roles.includes(ROLE) && !roles.some(r => EXEMPT.includes(r));
}

function isAllowedWrite(path) {
  if (EXPORT_RX.test(path) && !BLOCK_IN_EXPORT_RX.test(path.replace(/saved-export/gi, ''))) return true;
  return READ_RX.some(rx => rx.test(path));
}

function aksReadOnlyGuard(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return next();
  let user;
  try { user = jwt.verify(header.slice(7), JWT_SECRET); } catch { return next(); }
  if (!isReadOnlyUser(user)) return next();
  const path = req.originalUrl.split('?')[0];
  if (isAllowedWrite(path)) return next();
  return res.status(403).json({
    error: 'View-only access (VIEWER PLUS): you can view, export and download in the Akash module, but not run, save or edit.',
    code: 'AKS_READ_ONLY',
  });
}

module.exports = { aksReadOnlyGuard, isAllowedWrite, isReadOnlyUser, ROLE };
