import ROUTE_PERMS from '../config/routePerms.json';

/**
 * Route-aware action gating, callable from anywhere — including plain JSX
 * expressions in the middle of a page, with no hook rules to satisfy.
 *
 * Why not a hook everywhere: the buttons that need gating sit in 93 pages, many
 * of which define several components in one file. Wiring a hook into each would
 * mean deciding, per file, which component owns which button — the kind of edit
 * that goes wrong quietly. `pageCan('export')` can be dropped straight into a
 * `disabled={…}` expression instead. It stays correct as permissions change:
 * AuthProvider re-renders its whole subtree when a refresh brings back a
 * different permission set, so every gate is re-evaluated.
 *
 * The module comes from the CURRENT PATH, not from the page, because a dozen
 * page components are mounted several times under different permissions —
 * SfSubLevelPlan is `sfwg_sublevel` at /sf-sublevel-plan and `sfwg_dmsublevel`
 * at /sf-month-sublevel-plan, and the whole AKASH mirror re-renders the live
 * pages under aks_* codes. The path knows; the component does not.
 *
 * TWO FAIL-OPEN RULES, so switching gating on can never remove a capability
 * that was never actually configured:
 *   1. a path with no permission of its own gates nothing;
 *   2. an action with no row in AUTH_PERMISSIONS is not enforced — nobody can
 *      hold a permission that does not exist, so enforcing it would hide the
 *      button from everyone, SUPER_ADMIN included.
 */

let state = {
  permissions: null,   // string[] — what the signed-in user holds
  catalog: null,       // { module: action[] } — what exists at all
};

/** Called by AuthContext on every login / refresh. */
export function setPermState(next) {
  state = {
    permissions: next?.permissions || null,
    catalog: next?.catalog || state.catalog || null,
  };
}

/**
 * Route patterns with a parameter ('/sf-mis/:slug') as matchers. An exact-key lookup alone never
 * matched a real address like /sf-mis/abc, so every saved-report page fell under rule 1 and every
 * pageCan() on it said yes - the export, upload and write-to-folder switches did nothing there.
 */
const PATTERNS = Object.entries(ROUTE_PERMS.routes || {})
  .filter(([p]) => p.includes(':'))
  .map(([p, perms]) => ({
    rx: new RegExp('^' + p.split('/').map(seg => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/') + '/?$'),
    perms,
  }));

function routePermsFor(pathname) {
  const exact = ROUTE_PERMS.routes?.[pathname] ?? ROUTE_PERMS.routes?.[pathname.replace(/\/+$/, '')];
  if (exact) return exact;
  return PATTERNS.find(x => x.rx.test(pathname))?.perms || null;
}

export function modulesForPath(pathname) {
  const perms = routePermsFor(pathname || '');
  if (!perms || !perms.length) return [];
  return [...new Set(perms.map(p => p.split(':')[0]))];
}

function permissionExists(module, action) {
  if (!state.catalog) return false;
  return !!state.catalog[module]?.includes(action);
}

function holds(perm) {
  return !!state.permissions?.includes(perm);
}

/**
 * Can the current user perform `action` on the page at `pathname`
 * (defaults to the address bar)?
 *
 * @param {'view'|'export'|'sync'|'manage'|'delete'|string} action
 * @param {{ module?: string, pathname?: string }} [opts]
 *   module — override for a shared panel that is not the page's own route.
 */
export function pageCan(action, opts = {}) {
  const modules = opts.module
    ? [opts.module]
    : modulesForPath(opts.pathname || (typeof window !== 'undefined' ? window.location.pathname : ''));

  if (!modules.length) return true;                                    // rule 1
  const defined = modules.filter(m => permissionExists(m, action));
  if (!defined.length) return true;                                    // rule 2
  // A route gated by anyPerm passes if ANY of its modules allows the action,
  // matching how the route itself admits you.
  return defined.some(m => holds(`${m}:${action}`));
}

/** Tooltip for a control the user may not use. */
export function pageDenyTitle(action, opts = {}) {
  const modules = opts.module
    ? [opts.module]
    : modulesForPath(opts.pathname || (typeof window !== 'undefined' ? window.location.pathname : ''));
  const code = modules[0] ? ` (${modules[0]}:${action})` : '';
  return `You do not have permission to ${action} on this page${code}. Ask an administrator to grant it.`;
}

export default { pageCan, pageDenyTitle, setPermState, modulesForPath };
