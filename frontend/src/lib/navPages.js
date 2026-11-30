/* The pages a user can open, derived from the nav tree + their permissions.
 * Shared by Home (workspaces, search) and the global Ctrl+K command palette,
 * so both always agree with the sidebar about what a user may reach. */
import { GROUPS } from '../config/navTree';

export const gateOk = (node, has) =>
  (!node.perm || has(node.perm)) && (!node.anyPerm || node.anyPerm.some(p => has(p)));
export const kids = n => n.items || n.children || n.subChildren || [];

/** Every page under `nodes` the user can open, with its breadcrumb trail. */
export function pagesUnder(nodes, has, trail = []) {
  const out = [];
  for (const n of nodes) {
    if (!gateOk(n, has)) continue;
    if (n.to && n.to !== '/') out.push({ to: n.to, label: n.label, icon: n.icon, trail });
    const k = kids(n);
    if (k.length) out.push(...pagesUnder(k, has, n.label ? [...trail, n.label] : trail));
  }
  return out;
}

/** path → page, first occurrence wins (a page can sit in two menus). */
export function accessiblePages(has) {
  const seen = new Map();
  for (const p of pagesUnder(GROUPS, has)) if (!seen.has(p.to)) seen.set(p.to, p);
  return seen;
}

/** All tokens must match label or breadcrumb; label-prefix matches first. */
export function searchPages(pages, q, limit = 8) {
  const toks = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  return [...pages.values()]
    .filter(p => { const hay = `${p.label} ${p.trail.join(' ')}`.toLowerCase(); return toks.every(t => hay.includes(t)); })
    .sort((a, b) => (b.label.toLowerCase().startsWith(toks[0]) ? 1 : 0) - (a.label.toLowerCase().startsWith(toks[0]) ? 1 : 0))
    .slice(0, limit);
}
