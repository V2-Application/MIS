/**
 * WHERE THIS APP IS SERVED FROM — one dynamic rule, no per-deployment lists.
 *
 * Two things need to agree on "is this origin us?": CORS (src/index.js) and the
 * mailed password-reset link (routes/auth.js). They used to answer it separately,
 * from separate sources, and they disagreed:
 *
 *   CORS accepted any https://*.v2retail.net|com, so signing in at
 *   dfs.v2retail.net worked. The reset link, meanwhile, trusted only hosts named
 *   in the server's own ALLOWED_ORIGINS / APP_URL_ALLOWED_HOSTS. That deployment's
 *   .env is not in git, and its list did not name dfs.v2retail.net — so a person
 *   resetting their password AT dfs.v2retail.net was mailed a link to
 *   https://forecasthub.v2retail.com:5173 (the stale APP_URL fallback): a host
 *   this deployment does not serve, on a Vite dev port, that nobody could open.
 *
 * So the rule lives here, once, and is derived rather than listed: any host under
 * a COMPANY DOMAIN is ours, whatever subdomain someone stands up next. Adding a
 * hostname is no longer a deployment step, which is the whole point — the previous
 * design failed precisely because that step was missed on one server.
 *
 * COMPANY_DOMAINS overrides the default for a deployment on a different domain.
 * It is a SUFFIX list: "v2retail.net" matches v2retail.net and every subdomain of
 * it, at any depth, and never a lookalike like v2retail.net.evil.com.
 */
const DEFAULT_COMPANY_DOMAINS = 'v2retail.net,v2retail.com';

const companyDomains = () =>
  String(process.env.COMPANY_DOMAINS || DEFAULT_COMPANY_DOMAINS)
    .split(',').map(d => d.trim().toLowerCase().replace(/^\.+/, '')).filter(Boolean);

/** An origin/URL/host string → { origin, hostname }, or null when it is not one. */
function normalizeOrigin(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return {
      origin:   `${u.protocol}//${u.host}`,
      hostname: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
    };
  } catch { return null; }
}

/** Loopback, RFC1918, CGNAT, link-local — an address that can only be us or the LAN. */
function isPrivateHost(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  if (a === 127 || a === 10)             return true;   // loopback, 10/8
  if (a === 192 && b === 168)            return true;   // 192.168/16
  if (a === 172 && b >= 16 && b <= 31)   return true;   // 172.16/12
  if (a === 100 && b >= 64 && b <= 127)  return true;   // CGNAT 100.64/10
  if (a === 169 && b === 254)            return true;   // link-local
  return false;
}

/**
 * A host under one of the company domains — the dynamic half of the rule.
 *
 * Matched on the DOT BOUNDARY, not with `endsWith` on the bare domain: plain
 * `endsWith('v2retail.net')` would also accept `notv2retail.net`, and a hostname
 * merely CONTAINING it (`v2retail.net.evil.com`) must never pass either, which is
 * why the domain has to sit at the very END of the hostname.
 */
function isCompanyHost(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase().replace(/\.$/, '');   // one trailing dot is legal in DNS
  return companyDomains().some(d => h === d || h.endsWith(`.${d}`));
}

/**
 * Is this browser origin one of ours? Used by CORS, and by the reset link to
 * decide whether it may mail a link pointing at this origin.
 *
 * http is allowed for private/LAN addresses (that is how the office and a
 * developer reach it) but a COMPANY host must be https: a mailed link is the
 * asset being protected here, and an http link to a public host is one anybody
 * on the path can read.
 */
function isOwnOrigin(value) {
  const n = normalizeOrigin(value);
  if (!n) return false;
  if (isPrivateHost(n.hostname)) return true;
  return isCompanyHost(n.hostname) && n.origin.startsWith('https://');
}

/**
 * Is this hostname THIS machine: loopback, or one of its own network-interface addresses?
 *
 * isPrivateHost says "somewhere on the LAN", which is right for CORS but not for a mailed
 * password-reset link: any LAN host - an attacker's laptop included - is private, so a forged
 * `origin` naming the attacker's own IP would get the victim mailed a link (token and all) to
 * the attacker. Office users reach the app on THIS server's address, so requiring a private
 * origin to be one of our own addresses costs them nothing. (VAPT, Phase 1a, 30-Nov-2026.)
 */
function isThisMachine(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h)) return true;
  const os = require('os');
  return Object.values(os.networkInterfaces()).some(list =>
    (list || []).some(a => String(a.address).toLowerCase() === h));
}

/**
 * May a mailed reset link point at this origin? A company host over https, or a private
 * address that is this machine itself (see isThisMachine). Stricter than isOwnOrigin.
 */
function isResetLinkOrigin(value) {
  const n = normalizeOrigin(value);
  if (!n) return false;
  if (isPrivateHost(n.hostname)) return isThisMachine(n.hostname);
  return isCompanyHost(n.hostname) && n.origin.startsWith('https://');
}

module.exports = { normalizeOrigin, isPrivateHost, isCompanyHost, isOwnOrigin, companyDomains,
                   isThisMachine, isResetLinkOrigin };
