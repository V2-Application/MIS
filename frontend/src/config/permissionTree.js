/**
 * Turns the live navigation tree into the row list that Admin → Role Management
 * renders as its permission matrix.
 *
 * Why this exists: the matrix used to be a hand-written PERM_TREE constant next
 * to the page. Every new module had to be added twice — once to the sidebar,
 * once to that constant — and the second edit was the one people forgot. The
 * result was a matrix missing every aks_*, sfwg_*, data_ops and state_ssn
 * module: ~60 permissions that existed in AUTH_PERMISSIONS and were granted to
 * roles, with no cell in the grid to see or change them.
 *
 * Deriving the rows from config/navTree.jsx fixes that in both directions:
 *   • a module the menu gates always has a row, at its real depth, under its
 *     real parent, with the menu's own label; and
 *   • a module in the database that the menu never gates is surfaced in an
 *     explicit "not in the navigation" group instead of silently vanishing.
 */
import { GROUPS } from './navTree';
import LABEL_OVERRIDES from './moduleLabels.json';
import ROUTE_PERMS from './routePerms.json';

/** module -> the route paths whose <ProtectedRoute> gates on it. */
const ROUTES_BY_MODULE = (() => {
  const map = new Map();
  for (const [routePath, perms] of Object.entries(ROUTE_PERMS.routes || {})) {
    for (const p of perms) {
      const mod = p.split(':')[0];
      if (!map.has(mod)) map.set(mod, []);
      map.get(mod).push(routePath);
    }
  }
  return map;
})();

/** Modules gated by a hasPermission() call inside a page rather than by a route. */
const INLINE_MODULES = new Set((ROUTE_PERMS.inlineGated || []).map(p => p.split(':')[0]));

/** Column order. Anything the database has beyond this is appended as-is. */
export const ACTION_ORDER = ['view', 'export', 'sync', 'manage', 'edit', 'delete', 'upload', 'run', 'approve', 'autoapprove'];

export const ACTION_LABELS = {
  view: 'View', export: 'Export', sync: 'Sync', manage: 'Manage', edit: 'Edit', delete: 'Delete',
  upload: 'Upload', run: 'Run', approve: 'Approve', autoapprove: 'Auto-approve',
};

/**
 * What each action means, for the column header tooltips. A CELL's tooltip is more exact: it is
 * the permission's own description, which names the buttons on that page it switches
 * (ml-engine/scripts/rbac_page_actions.py keeps those descriptions).
 */
export const ACTION_HELP = {
  view:   'Open the page and read its data. Without this the menu entry is hidden and the URL is refused.',
  export: 'Excel / CSV / PDF downloads, workbooks and template downloads on the page.',
  sync:   'Rebuild or reload server data from the page: Rebuild, Sync, Refresh from SAP, Re-count, Load.',
  manage: 'Create and save: New report, Duplicate, Preview, Save, Share, configuration.',
  edit:   'Change something that already exists: edit a saved report or view, rename, update a status.',
  delete: 'Delete saved reports, views, records, roles, users or schedules.',
  upload: 'Upload a file: templates, master workbooks, attachments.',
  run:    'Run on the server: Write to folder dumps, asking Command Center a question.',
  approve:     'Approve submitted changes.',
  autoapprove: 'Changes are approved automatically.',
};

/**
 * Modules that are not a page. `admin` used to gate the three Admin pages; each page now has its
 * own module (admin_users / admin_roles / admin_sessions) and `admin:manage` is left as the global
 * override the server reads in several places (any schedule's owner, Home events fallback).
 */
const GLOBAL_MODULES = {
  admin: 'Admin override — act on any owner’s schedules',
};

const label = (mod, fromNav) => LABEL_OVERRIDES[mod] || fromNav || mod;

/** Leaf labels too generic to identify a module on their own. */
const GENERIC = /^(configuration|plan|report|gap|saved|plan info|info|info & formulas|bulk upload|live data|saved plans|saved results|summary|review & export|execution|monitor|reports|bin wise|dependencies)$/i;

function navLabel(node, parentLabel) {
  const own = node.label || (node.to === '/' ? 'Home' : node.to) || '';
  return (GENERIC.test(own) && parentLabel) ? `${parentLabel} — ${own}` : own;
}

/**
 * Walks the nav tree into an ordered, depth-tagged row list.
 *
 * One row per module, placed where the module is gated MOST prominently — the
 * shallowest occurrence, earliest wins on a tie. Two passes are needed for
 * that: the first finds each module's best placement, the second lays the rows
 * out in tree order and emits a module only at its winning spot.
 *
 * A single pass that kept the first occurrence put `data_ops` on the "Dump
 * Scheduler" row nested inside the Snowflake section — because Snowflake comes
 * before Data Ops in the tree and its Dump Scheduler entry is gated on
 * data_ops:sync — and the real Data Ops SECTION then had no row at all. Nine
 * sync pages and the whole section vanished from the matrix, while the one row
 * that remained was labelled after a page in a different section.
 *
 * A module listed only inside an `anyPerm` (its nav row is named after somebody
 * else's permission) still gets a row, marked `viaAnyPerm`, so it is
 * configurable. `alsoAt` records every OTHER place the module applies, so it is
 * visible that Data Ops also gates the Dump Scheduler.
 */
export function navRows() {
  // ── pass 1: where does each module belong, and where else does it apply? ──
  const best = new Map();   // module -> { depth, seq, label, kind, trail, viaAnyPerm }
  const applies = new Map(); // module -> [{ trail, to }]
  let seq = 0;

  const consider = (module, opts) => {
    const at = applies.get(module) || [];
    at.push({ trail: opts.trail, to: opts.to || null });
    applies.set(module, at);

    const prev = best.get(module);
    const mine = { ...opts, seq: seq++ };
    // A real `perm` beats an anyPerm passenger regardless of depth: the node
    // that names the module describes it, a passenger only rides along.
    const better = !prev
      || (prev.viaAnyPerm && !mine.viaAnyPerm)
      || (prev.viaAnyPerm === mine.viaAnyPerm && mine.depth < prev.depth);
    if (better) best.set(module, mine);
  };

  const scan = (nodes, depth, trail, parentLabel) => {
    for (const node of nodes) {
      const kids = node.items || node.children || node.subChildren || null;
      const myLabel = navLabel(node, parentLabel);
      const myTrail = [...trail, myLabel].filter(Boolean);
      const kind = kids ? (depth === 0 ? 'section' : 'group') : 'page';
      if (node.perm) {
        const [module] = node.perm.split(':');
        consider(module, { label: label(module, myLabel), depth, kind, trail: myTrail, to: node.to, viaAnyPerm: false });
      }
      // A leaf gated by exactly ONE anyPerm is simply that permission's page: it
      // takes the node's own label and depth. Nesting it produced a heading and a
      // row with the same words twice over ('Dump Scheduler' / 'Dump Scheduler').
      const solo = !kids && (node.anyPerm || []).length === 1 && !node.perm;
      for (const p of node.anyPerm || []) {
        const [module] = p.split(':');
        // Trail is the node's own, not node+module: a passenger rides this menu
        // row, so 'Snowflake › Dump Scheduler' is where it applies. Appending the
        // code made every 'also applies at' line read '… › data_ops'.
        consider(module, {
          label: label(module, solo ? myLabel : null),
          depth: solo ? depth : depth + 1,
          kind: 'page', trail: myTrail, to: node.to, viaAnyPerm: !solo,
        });
      }
      if (kids) scan(kids, depth + 1, myTrail, myLabel);
    }
  };
  scan(GROUPS, 0, [], null);

  // ── pass 2: lay the rows out in tree order ────────────────────────────────
  const rows = [];
  const placed = new Set();
  let cursor = 0;

  const emit = (module, opts) => {
    const winner = best.get(module);
    const here = cursor++;
    // Only the winning occurrence produces the row.
    if (placed.has(module) || !winner || winner.seq !== here) return null;
    placed.add(module);
    // "Also applies at" is only worth saying for a DIFFERENT part of the menu.
    // Every page under the Data Ops section is gated on data_ops, so listing
    // all nine of them on the Data Ops row restates what the indentation
    // already shows; the one worth knowing is Snowflake › Dump Scheduler.
    const winnerTrail = winner.trail.join(' › ');
    const others = (applies.get(module) || [])
      .map(a => a.trail.join(' › '))
      .filter(t => t !== winnerTrail && !t.startsWith(winnerTrail + ' › '));
    const row = {
      module,
      label: winner.label,
      depth: winner.depth,
      kind: winner.kind,
      trail: winner.trail,
      routes: [...new Set((applies.get(module) || []).map(a => a.to).filter(Boolean))],
      viaAnyPerm: winner.viaAnyPerm,
      alsoAt: [...new Set(others)],
    };
    rows.push(row);
    return row;
  };

  const walk = (nodes, depth, trail, parentLabel) => {
    for (const node of nodes) {
      const kids = node.items || node.children || node.subChildren || null;
      const myLabel = navLabel(node, parentLabel);
      const myTrail = [...trail, myLabel].filter(Boolean);
      const kind = kids ? (depth === 0 ? 'section' : 'group') : 'page';

      const passengers = node.anyPerm || [];

      if (node.perm) {
        const [module] = node.perm.split(':');
        const row = emit(module, { label: label(module, myLabel), depth, kind, trail: myTrail, to: node.to, viaAnyPerm: false });
        const winnerTrail = best.get(module)?.trail.join(' › ') || '';
        const under = winnerTrail && myTrail.join(' › ').startsWith(winnerTrail + ' › ');
        if (!row && myLabel && !under) {
          // This menu entry is gated on a module whose row lives elsewhere in
          // the menu. Leave a reference so the entry is still findable here —
          // searching the matrix for "Dump Scheduler" has to reach something,
          // even though its switches are on the Data Ops row. Suppressed when
          // the row is simply this entry's own parent, where the indentation
          // already says it.
          rows.push({
            module: null, label: myLabel, depth, kind: 'alias',
            aliasOf: module, aliasLabel: best.get(module)?.label || module,
            trail: myTrail, routes: node.to ? [node.to] : [],
          });
        }
      } else if (myLabel) {
        // A node with no permission of its own is one of three things:
        //   • a pure container ("Sale Plan") — a heading;
        //   • a page gated by anyPerm ("Configuration", which opens for
        //     whichever of five config permissions you hold) — also a heading,
        //     or its passengers float at a depth with no parent;
        //   • a leaf page with NO gate at all (Jobs, Documentation), which is
        //     worth showing as such: it is open to every signed-in user and
        //     there is no cell an administrator could switch off.
        const ungated = !passengers.length && !kids && !!node.to;
        // A leaf with exactly one anyPerm needs no heading — the permission's own
        // row below carries this label (see the `solo` branch in scan()).
        const solo = !kids && passengers.length === 1;
        if (!solo) {
          rows.push({
            module: null, label: myLabel, depth,
            kind: ungated ? 'open' : 'heading',
            trail: myTrail,
            routes: node.to ? [node.to] : [],
            anyOf: passengers.length ? passengers : undefined,
          });
        }
      }

      for (const p of passengers) {
        const [module] = p.split(':');
        // depth+1: an anyPerm passenger sits UNDER the row it keeps visible
        // rather than pretending to be its sibling.
        const soloHere = !kids && passengers.length === 1 && !node.perm;
        emit(module, {
          label: label(module, soloHere ? myLabel : null),
          depth: soloHere ? depth : depth + 1,
          kind: 'page', trail: myTrail, to: node.to, viaAnyPerm: !soloHere,
        });
      }

      if (kids) walk(kids, depth + 1, myTrail, myLabel);
    }
  };

  walk(GROUPS, 0, [], null);
  return rows;
}

/**
 * The full matrix model.
 *
 * @param perms  rows from GET /api/admin/permissions ({ id, module, action, description })
 * @returns { rows, actions, byModule, stats }
 *   rows    — ordered display rows; a row is either a heading (module null) or
 *             a module row carrying `cells` keyed by action
 *   actions — the column list, ACTION_ORDER first
 */
export function buildPermissionMatrix(perms = []) {
  const byModule = new Map();
  for (const p of perms) {
    if (!byModule.has(p.module)) byModule.set(p.module, {});
    byModule.get(p.module)[p.action] = p;
  }

  const actions = [
    ...ACTION_ORDER.filter(a => perms.some(p => p.action === a)),
    ...[...new Set(perms.map(p => p.action))].filter(a => !ACTION_ORDER.includes(a)).sort(),
  ];
  // Keep every standard column visible even on an empty catalogue, so the grid
  // does not change shape between an unmigrated and a migrated database.
  const columns = actions.length ? actions : ACTION_ORDER.slice(0, 5);

  const rows = navRows();
  const inNav = new Set(rows.filter(r => r.module).map(r => r.module));

  // Modules the database knows about that the MENU never gates. Two very
  // different things end up here and they used to be lumped together:
  //   • hidden pages — a real route exists and can be opened by URL, there is
  //     just no menu entry (the nine parked OPT PR screens, New Algo Week Plan,
  //     the TRF sub-level pages). These still need configuring.
  //   • genuinely unused rows — coarse section rollups from the original RBAC
  //     design (planning:view, trfin:view) and retired pages. They hold live
  //     grants but nothing in the app reads them.
  //   • checked inside a page — planning_monthly:export and planning_weekly:*
  //     gate Export and Delete on the saved-plan pages in the page's own code,
  //     not through its route. Those looked "unused" until the generator started
  //     reading such checks, which is how they came to be mislabelled as legacy.
  const offMenu = [...byModule.keys()].filter(m => !inNav.has(m) && !GLOBAL_MODULES[m]).sort();
  const hidden  = offMenu.filter(m => ROUTES_BY_MODULE.has(m));
  const inline  = offMenu.filter(m => !ROUTES_BY_MODULE.has(m) && INLINE_MODULES.has(m));
  const unused  = offMenu.filter(m => !ROUTES_BY_MODULE.has(m) && !INLINE_MODULES.has(m));

  const out = [];
  for (const r of rows) {
    if (!r.module) { out.push({ ...r, cells: {} }); continue; }
    const cells = byModule.get(r.module) || {};
    const routes = r.routes && r.routes.length ? r.routes : (ROUTES_BY_MODULE.get(r.module) || []);
    out.push({ ...r, routes, cells, inCatalogue: !!byModule.get(r.module) });
  }

  const appendGroup = (heading, mods, flag) => {
    if (!mods.length) return;
    out.push({ module: null, label: heading, depth: 0, kind: 'heading', [flag]: true, routes: [], cells: {} });
    for (const m of mods) {
      out.push({
        module: m,
        label: label(m, null),
        depth: 1,
        kind: 'page',
        [flag]: true,
        trail: [heading, label(m, null)],
        routes: ROUTES_BY_MODULE.get(m) || [],
        cells: byModule.get(m) || {},
        inCatalogue: true,
      });
    }
  };
  // Switches that belong to no page: read by the server across several screens.
  const globals = Object.keys(GLOBAL_MODULES).filter(m => byModule.has(m));
  if (globals.length) {
    out.push({ module: null, label: 'Global switches (not a page)', depth: 0, kind: 'heading', routes: [], cells: {} });
    for (const m of globals) {
      out.push({ module: m, label: GLOBAL_MODULES[m], depth: 1, kind: 'page', trail: ['Global', m],
                 routes: [], cells: byModule.get(m) || {}, inCatalogue: true });
    }
  }
  appendGroup('Pages with a route but no menu entry', hidden, 'hidden');
  appendGroup('Checked inside a page (not by the menu or route)', inline, 'inline');
  appendGroup('Unused permissions (nothing checks these)', unused, 'stray');

  return {
    rows: out,
    columns,
    byModule,
    stats: {
      navModules: inNav.size,
      catalogueModules: byModule.size,
      catalogueRows: perms.length,
      hidden: hidden.length,
      inline: inline.length,
      strays: unused.length,
      // A module the menu gates that has no catalogue row at all is a dead
      // gate: hasPermission() can never be true, so the entry is invisible to
      // everyone, SUPER_ADMIN included.
      deadGates: [...inNav].filter(m => !byModule.has(m)).sort(),
    },
  };
}
