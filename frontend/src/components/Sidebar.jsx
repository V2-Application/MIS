import React, { useState, useEffect, useRef, useMemo, useContext, createContext, useCallback } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import {
  LayoutDashboard, Store, Package,
  BarChart3, History, BookOpen, DatabaseZap, RefreshCw,
  CalendarDays, CalendarClock, CalendarRange, Building2, TableProperties, Calculator, Server,
  ChevronDown, TrendingUp, Layers, Settings, Settings2, Warehouse, Layout,
  ShieldCheck, Users, X, KeyRound, Eye, EyeOff,
  UploadCloud, FileSpreadsheet, Database, ArrowRightLeft, Gauge, Plus, ListChecks, FileText, Zap,
  GitCompareArrows, Boxes, Play, Table2, DollarSign, LayoutGrid, LineChart, Activity, ClipboardList,
  ShoppingCart, PackageOpen, Bookmark, Truck,
} from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { changePassword, getTablePrefs, saveTablePrefs, listSfMisReports, listSfInvReports,
         listSfDayTrendReports, listSfTnaReports, listSfVarPoReports,
         listSfVarPoPendReports, listSfAllocReports } from '../services/api';
import toast from 'react-hot-toast';

// The nav tree moved to config/navTree.jsx so that Admin → Role Management can
// build its permission matrix from the SAME tree the menu renders, instead of
// keeping a second hand-written copy that silently fell ~60 modules behind.
import { GROUPS } from '../config/navTree';
import { usePins } from '../lib/pins';
import { accessiblePages } from '../lib/navPages';
import PinStar from './PinStar';
import { Star, Search, Power } from 'lucide-react';
import { createPortal } from 'react-dom';
// App shell (30-Nov-2026): presentation only - styles, rail header, tooltips, nav sounds.
import './shell/shell.css';
import RailHeader from './shell/RailHeader';
import Tooltip from './hud/Tooltip';
import { navClick } from './shell/shellSound';
import { openCommandPalette } from './CommandPalette';

// ── Recursive visibility check ───────────────────────────────
// Returns true only if this item (or any descendant) is accessible
function isItemVisible(item, hasPermission) {
  if (item.perm && !hasPermission(item.perm)) return false;
  // Leaf accessible if the user holds ANY of the listed perms (e.g. consolidated config page).
  if (item.anyPerm) return item.anyPerm.some(p => hasPermission(p));
  if (item.subChildren) return item.subChildren.some(c => isItemVisible(c, hasPermission));
  if (item.children)    return item.children.some(c => isItemVisible(c, hasPermission));
  return true; // leaf with no perm restriction
}

// ── Drag-to-reorder context ───────────────────────────────────
/* Saved MIS reports, as sidebar entries.
 *
 * Fetched once per mount. A failure is swallowed on purpose: a report list that will not load is
 * not a reason to break the navigation for every other module, and the Reports page says so
 * properly when someone goes looking.
 */
function useMisReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfMisReports(me)
      .then(({ data }) => {
        if (!alive) return;
        // Only the ones flagged for the sidebar. A report built to be dumped on a schedule, or a
        // draft, should not take a permanent slot in everyone's navigation.
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis/${r.slug}`, label: r.name, icon: BarChart3,
          perm: 'sfwg_mis_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* GROUPS with the saved reports spliced into the MIS group. Cloned rather than mutated: GROUPS is
   module state shared across renders, and pushing into it would append the same reports again on
   every re-render. */
/* Saved INVENTORY reports, the same way: listed after the MIS reports, under their own perm. */
function useInvReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_inv_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfInvReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis-inv-reports/${r.slug}`, label: r.name, icon: Warehouse,
          perm: 'sfwg_mis_inv_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* Saved DAY WISE TREND reports, the same way: listed after the inventory reports, under their own perm. */
function useDayTrendReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_day_trend_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfDayTrendReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis-day-trend-reports/${r.slug}`, label: r.name, icon: CalendarRange,
          perm: 'sfwg_mis_day_trend_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* Saved TNA reports, the same way again: listed last, under their own perm. */
function useTnaReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_tna_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfTnaReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis-tna-reports/${r.slug}`, label: r.name, icon: ClipboardList,
          perm: 'sfwg_mis_tna_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* Saved PO variant reports, the same way again: listed last, under their own perm. */
function useVarPoReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_var_po_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfVarPoReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis-var-po-reports/${r.slug}`, label: r.name, icon: ShoppingCart,
          perm: 'sfwg_mis_var_po_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* Saved PO pending reports - their own tab, their own perm, listed after the PO variant ones. */
function useVarPoPendReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_var_po_pend_reports:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfVarPoPendReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-mis-var-po-pend-reports/${r.slug}`, label: r.name, icon: PackageOpen,
          perm: 'sfwg_mis_var_po_pend_reports:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

/* Saved allocation reports - under the Allocation page's own perm, listed last. */
function useAllocReports(hasPermission) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (!hasPermission('sfwg_mis_alloc:view')) return;
    let alive = true;
    let me = 'unknown';
    try { me = JSON.parse(localStorage.getItem('user') || '{}')?.username || 'unknown'; } catch { /* default */ }
    listSfAllocReports(me)
      .then(({ data }) => {
        if (!alive) return;
        setItems((data.reports || []).filter(r => r.showInSidebar !== false).map(r => ({
          to: `/sf-alloc-reports/${r.slug}`, label: r.name, icon: Truck, perm: 'sfwg_mis_alloc:view',
        })));
      })
      .catch(() => { /* navigation must survive a report list that will not load */ });
    return () => { alive = false; };
  }, [hasPermission]);
  return items;
}

function useGroupsWithMis(hasPermission) {
  const mis0 = useMisReports(hasPermission);
  const inv = useInvReports(hasPermission);
  const dt = useDayTrendReports(hasPermission);
  const tna = useTnaReports(hasPermission);
  const po = useVarPoReports(hasPermission);
  const pend = useVarPoPendReports(hasPermission);
  const alc = useAllocReports(hasPermission);
  const mis = useMemo(() => [...mis0, ...inv, ...dt, ...tna, ...po, ...pend, ...alc],
    [mis0, inv, dt, tna, po, pend, alc]);
  return useMemo(() => {
    if (!mis.length) return GROUPS;
    // A folder of their own after the MIS sections, just above Dump Scheduler (the MIS pages sit at
    // the top level of the menu since 02-Dec-2026, so there is no 'MIS' folder to put it in).
    const saved = { label: 'Saved Reports', icon: Bookmark, defaultOpen: false, children: mis };
    return GROUPS.map(g => {
      const items = g.items || [];
      const at = items.findIndex(it => it.to === '/sf-dump-scheduler');
      if (at < 0) return g;
      return { ...g, items: [...items.slice(0, at), saved, ...items.slice(at)] };
    });
  }, [mis]);
}

const SidebarOrderContext = createContext({ orderMap: {}, onReorder: () => {}, collapsed: false });

// Reusable hook: applies saved order + returns drag props for each index
function useDraggableOrder(scopeKey, items, keyFn) {
  const { orderMap, onReorder, collapsed } = useContext(SidebarOrderContext);
  const [dragOverIdx, setDragOverIdx] = useState(null);
  const dragFrom   = useRef(null);
  const dragTo     = useRef(null);
  const orderedRef = useRef([]);

  const orderedItems = useMemo(() => {
    const saved = orderMap[scopeKey];
    if (!saved?.length) return items;
    const map = {};
    items.forEach(item => { map[keyFn(item)] = item; });
    const result   = saved.map(k => map[k]).filter(Boolean);
    const savedSet = new Set(saved);
    // An item the user has never ordered (a module added after they last dragged) goes just
    // before the next item that follows it in navTree, not to the bottom — so a module placed
    // "above MIS" in the tree shows above MIS for everybody, including users with a saved order.
    items.forEach((item, i) => {
      if (savedSet.has(keyFn(item))) return;
      const next = items.slice(i + 1).find(it => savedSet.has(keyFn(it)));
      const at = next ? result.indexOf(next) : -1;
      if (at >= 0) result.splice(at, 0, item); else result.push(item);
    });
    return result;
  // keyFn intentionally omitted — always same semantic function
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, orderMap, scopeKey]);

  orderedRef.current = orderedItems;

  const getDragProps = (idx) => {
    if (collapsed) return {};

    const commitReorder = (from, to) => {
      if (from == null || to == null || from === to) return;
      const next = [...orderedRef.current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      onReorder(scopeKey, next.map(keyFn));
    };

    return {
      draggable: true,
      'data-drag-idx': idx,
      'data-drag-scope': scopeKey,
      // ── Mouse handlers ──────────────────────────────────────
      onDragStart: (e) => { e.stopPropagation(); dragFrom.current = idx; },
      onDragOver:  (e) => { e.preventDefault(); e.stopPropagation(); dragTo.current = idx; setDragOverIdx(idx); },
      onDrop: (e) => {
        e.preventDefault(); e.stopPropagation();
        const from = dragFrom.current, to = dragTo.current;
        dragFrom.current = null; dragTo.current = null; setDragOverIdx(null);
        commitReorder(from, to);
      },
      onDragEnd: (e) => { e.stopPropagation(); dragFrom.current = null; dragTo.current = null; setDragOverIdx(null); },
      // ── Touch handlers (mobile/tablet) ──────────────────────
      onTouchStart: (e) => { e.stopPropagation(); dragFrom.current = idx; },
      onTouchMove: (e) => {
        e.stopPropagation();
        const touch = e.touches[0];
        const target = document.elementFromPoint(touch.clientX, touch.clientY);
        // Walk up from the touched element to find one in THIS scope
        let el = target;
        while (el) {
          if (el.dataset?.dragScope === scopeKey) {
            const toIdx = parseInt(el.dataset.dragIdx);
            if (!isNaN(toIdx)) { dragTo.current = toIdx; setDragOverIdx(toIdx); }
            break;
          }
          el = el.parentElement;
        }
      },
      onTouchEnd: (e) => {
        e.stopPropagation();
        const from = dragFrom.current, to = dragTo.current;
        dragFrom.current = null; dragTo.current = null; setDragOverIdx(null);
        commitReorder(from, to);
      },
      style: {
        borderTop: dragOverIdx === idx ? '2px solid rgb(var(--c-brand) / 0.6)' : '2px solid transparent',
        touchAction: 'none',
      },
    };
  };

  return { orderedItems, getDragProps };
}

// ─────────────────────────────────────────────────────────────

// Does this nav node — or anything under it, at ANY depth — match the current path?
// ONE recursive definition, shared by the section auto-open (useGroupActive) and by each group's
// own auto-open (ParentNavItem). Both used to hand-roll the walk and both stopped after three
// levels, which was fine while every route sat within three levels of its section. Nesting AKASH
// SIR MODULE under Snowflake adds a level, so /aks/week-plan-explore is now four deep and the old
// walk would have left the section collapsed on a deep link.
// hasPermission is optional: pass it to ignore branches the user cannot see (what ParentNavItem
// wants); omit it to match on route shape alone (what the section-level check always did).
function itemMatchesPath(item, pathname, hasPermission) {
  if (hasPermission && item.perm && !hasPermission(item.perm)) return false;
  // Segment-aware: /sf-mis-var-po must not claim /sf-mis-var-po-pend-reports, or every folder
  // holding a route that is a string prefix of the open one springs open too.
  if (item.to) return item.end ? pathname === item.to
    : pathname === item.to || pathname.startsWith(item.to.endsWith('/') ? item.to : `${item.to}/`);
  const kids = [...(item.children || []), ...(item.subChildren || [])];
  return kids.some(c => itemMatchesPath(c, pathname, hasPermission));
}

function useGroupActive(group) {
  const location = useLocation();
  return group.items.some(item => itemMatchesPath(item, location.pathname));
}

// ── Row geometry: a file tree, not a stack of nested boxes ───
// Every row is a flush, full-width strip and pays exactly ONE indent unit per
// level, applied as inline padding on the row itself. The old layout wrapped
// each level in an `ml-4 pl-2.5 border-l` box, so a four-deep leaf lost ~90px
// of a 224px sidebar to guide rails before its label began. Same hierarchy,
// a third of the gutter — the twisty column carries the nesting cue instead.
const INDENT  = 10;  // px per depth level
const ROW_PAD = 6;   // px before depth 0 (room for the active accent stripe)
const TWISTY  = 13;  // chevron column; leaves pay it so their icons line up
const rowPad  = depth => ({ paddingLeft: ROW_PAD + depth * INDENT });
const leafPad = depth => ({ paddingLeft: ROW_PAD + depth * INDENT + TWISTY });

// Row classes (components/shell/shell.css): fashion-menu rows - plain icon + Inter label,
// soft ivory hover, red text + slim red bar + red tint when selected.
const rowCls  = (isActive, trail = false) => `ck-row ${isActive ? 'is-active' : trail ? 'is-trail' : ''}`;
const ichipCls = (isActive, trail = false) => `ck-ichip ${isActive ? 'is-active' : trail ? 'is-trail' : ''}`;
const LABEL = 'ck-label truncate';

function Twisty({ open }) {
  return (
    <ChevronDown size={TWISTY}
      className={`ck-twisty ${open ? '' : '-rotate-90'}`} />
  );
}

/* `end` (opt-in, from navTree): active on its own path only, not on paths under it (Auto Sale Plan (Ajay) › Execution) */
function SubNavLink({ to, label, icon: Icon, end = false, depth = 0 }) {
  return (
    <NavLink to={to} end={end} title={label} style={leafPad(depth)}
      className={({ isActive }) => rowCls(isActive)}
    >
      <span className='ck-chip ck-chip--sm'><Icon size={13} strokeWidth={1.75} /></span>
      <span className={LABEL}>{label}</span>
    </NavLink>
  );
}

// Level 3: subChildren list (e.g. "Weekly Plan" → individual pages)
function SubGroupNavItem({ label, icon: Icon, subChildren, hasPermission, collapsed = false, parentScope, depth = 0 }) {
  const scopeKey = parentScope ? `${parentScope}/${label}` : label;
  const { orderedItems, getDragProps } = useDraggableOrder(scopeKey, subChildren, sc => sc.to);

  const location = useLocation();
  const isActive = orderedItems.some(c => (!c.perm || hasPermission(c.perm)) && location.pathname.startsWith(c.to));
  const [open, setOpen] = useState(isActive);

  const visible = orderedItems.filter(c => !c.perm || hasPermission(c.perm));
  if (visible.length === 0) return null;

  if (collapsed) {
    const first = visible[0];
    return first ? (
      <Tooltip content={label} placement='right'>
        <NavLink to={first.to} aria-label={label}
          className={() => ichipCls(false, isActive)}
        >
          <Icon size={16} strokeWidth={1.75} />
        </NavLink>
      </Tooltip>
    ) : null;
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} title={label} style={rowPad(depth)} aria-expanded={open}
        className={rowCls(false, isActive)}
      >
        <Twisty open={open} />
        <span className='ck-chip ck-chip--sm'><Icon size={13} strokeWidth={1.75} /></span>
        <span className={`flex-1 text-left ${LABEL}`}>{label}</span>
      </button>
      {open && (
        <div>
          {orderedItems.map((child, i) => {
            if (child.perm && !hasPermission(child.perm)) return null;
            /* `anyPerm` means "any ONE of these is enough" and was honoured by
               isItemVisible but not here, so a leaf declared that way — the
               existing Store Hierarchy Saved entry, and Live Data below — showed
               in this menu regardless of rights. The route guard still blocked
               the page, so this was a dead entry rather than a leak, but a menu
               that offers what it cannot open is its own bug. */
            if (child.anyPerm && !child.anyPerm.some(p => hasPermission(p))) return null;
            return (
              <div key={child.to} {...getDragProps(i)} className='cursor-grab active:cursor-grabbing'>
                <SubNavLink {...child} depth={depth + 1} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Level 2: children list (e.g. "Sale Plan" → Weekly Plan, Monthly Plan, Plan Info)
function ParentNavItem({ label, icon: Icon, children, hasPermission, collapsed = false, parentScope, depth = 0 }) {
  const scopeKey = parentScope ? `${parentScope}/${label}` : label;
  const { orderedItems, getDragProps } = useDraggableOrder(scopeKey, children, child => child.label || child.to);

  const location = useLocation();
  // Depth-independent (see itemMatchesPath): a group nested three levels down, as the AKASH
  // SIR MODULE pages now are, still opens its whole ancestor chain on a deep link.
  const isChildActive = orderedItems.some(c => itemMatchesPath(c, location.pathname, hasPermission));
  const [open, setOpen] = useState(isChildActive);

  const hasVisible = orderedItems.some(c => isItemVisible(c, hasPermission));
  if (!hasVisible) return null;

  if (collapsed) {
    return (
      <Tooltip content={label} placement='right'>
        <div className={ichipCls(false, isChildActive)} aria-label={label}>
          <Icon size={16} strokeWidth={1.75} />
        </div>
      </Tooltip>
    );
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} title={label} style={rowPad(depth)} aria-expanded={open}
        className={rowCls(false, isChildActive)}
      >
        <Twisty open={open} />
        <span className='ck-chip'><Icon size={15} strokeWidth={1.75} /></span>
        <span className={`flex-1 text-left ${LABEL}`}>{label}</span>
      </button>
      {open && (
        <div>
          {orderedItems.map((child, i) => {
            if (!isItemVisible(child, hasPermission)) return null;
            return (
              <div key={child.to || child.label || i} {...getDragProps(i)} className='cursor-grab active:cursor-grabbing'>
                {child.children
                  ? <ParentNavItem {...child} hasPermission={hasPermission} parentScope={scopeKey} depth={depth + 1} />
                  : child.subChildren
                  ? <SubGroupNavItem {...child} hasPermission={hasPermission} parentScope={scopeKey} depth={depth + 1} />
                  : <SubNavLink {...child} depth={depth + 1} />
                }
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Level 1 leaf / parent dispatcher
function NavItem({ to, label, icon: Icon, end, children, perm, hasPermission, collapsed = false, parentScope, depth = 0 }) {
  if (perm && !hasPermission(perm)) return null;
  if (children) return <ParentNavItem label={label} icon={Icon} children={children} hasPermission={hasPermission} collapsed={collapsed} parentScope={parentScope} depth={depth} />;
  if (collapsed) {
    return (
      <Tooltip content={label} placement='right'>
        <NavLink to={to} end={end} aria-label={label}
          className={({ isActive }) => ichipCls(isActive)}
        >
          <Icon size={16} strokeWidth={1.75} />
        </NavLink>
      </Tooltip>
    );
  }
  return (
    <NavLink to={to} end={end} title={label} style={leafPad(depth)}
      className={({ isActive }) => rowCls(isActive)}
    >
      <span className='ck-chip'><Icon size={15} strokeWidth={1.75} /></span>
      <span className={LABEL}>{label}</span>
    </NavLink>
  );
}

// Level 0: a labeled group section (e.g. "Planning", "Master Data")
function SectionGroup({ group, hasPermission, collapsed = false }) {
  const isActive = useGroupActive(group);
  const [open, setOpen] = useState((group.defaultOpen ?? true) || isActive);
  const { orderedItems, getDragProps } = useDraggableOrder(
    group.label || '__home__',
    group.items,
    item => item.label || item.to
  );

  if (group.perm && !hasPermission(group.perm)) return null;
  const hasVisible = orderedItems.some(item => isItemVisible(item, hasPermission));
  if (!hasVisible) return null;

  if (collapsed) {
    return (
      <div className='space-y-1'>
        <div className='ck-tick' aria-hidden='true' />
        {orderedItems.map((item, i) => {
          if (!isItemVisible(item, hasPermission)) return null;
          return <NavItem key={item.to || item.label || i} {...item} hasPermission={hasPermission} collapsed={true} parentScope={group.label} />;
        })}
      </div>
    );
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} aria-expanded={open} className={`ck-group ${isActive ? 'is-live' : ''}`}>
        <span className='ck-group-label'>{group.label}</span>
        <ChevronDown size={12} aria-hidden='true' className={`ck-group-chev ${open ? '' : '-rotate-90'}`} />
      </button>
      {open && (
        <div>
          {orderedItems.map((item, i) => {
            if (!isItemVisible(item, hasPermission)) return null;
            return (
              <div key={item.to || item.label || i} {...getDragProps(i)} className='cursor-grab active:cursor-grabbing'>
                <NavItem {...item} hasPermission={hasPermission} parentScope={group.label} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// Root-level group list — lives inside context so it can use the hook
function SidebarGroupList({ groups, hasPermission, collapsed }) {
  const { orderedItems, getDragProps } = useDraggableOrder('__root__', groups, g => g.label);
  return (
    <>
      {orderedItems.map((group, i) => (
        <div key={group.label || i} {...getDragProps(i)} className={!collapsed ? 'cursor-grab active:cursor-grabbing' : undefined}>
          <SectionGroup group={group} hasPermission={hasPermission} collapsed={collapsed} />
        </div>
      ))}
    </>
  );
}

function ChangePasswordModal({ onClose }) {
  const [current,  setCurrent]  = useState('');
  const [next,     setNext]     = useState('');
  const [confirm,  setConfirm]  = useState('');
  const [showCur,  setShowCur]  = useState(false);
  const [showNew,  setShowNew]  = useState(false);
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (next !== confirm) { setError('Passwords do not match'); return; }
    if (next.length < 8)  { setError('Password must be at least 8 characters'); return; }
    if (!/[A-Z]/.test(next) || !/[0-9]/.test(next)) {
      setError('Must contain at least one uppercase letter and one number');
      return;
    }
    setSaving(true); setError('');
    try {
      await changePassword(current, next);
      toast.success('Password changed successfully');
      onClose();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to change password');
    } finally {
      setSaving(false);
    }
  };

  // Portalled to <body> so no ancestor (transform / filter) can become the containing block of
  // this fixed overlay and squeeze it into the column's width.
  return createPortal(
    <div className='sidebar-modal fixed inset-0 z-[80] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4'>
      <div className='w-full max-w-xs bg-card border border-line rounded-lg shadow-glow-3 overflow-hidden'>
        <div aria-hidden='true' className='h-[3px] bg-brand' />
        <div className='flex items-center justify-between px-4 py-3 border-b border-line'>
          <div className='flex items-center gap-2'>
            <KeyRound size={13} className='text-neon-cyan' />
            <span className='font-display text-[11px] font-medium uppercase tracking-[0.22em] text-content'>Change password</span>
          </div>
          <button onClick={onClose} className='p-1 text-content-muted hover:text-content hover:bg-raised rounded transition'>
            <X size={13} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className='p-4 space-y-3'>
          {error && (
            <div className='px-3 py-2 bg-brand-soft border border-brand/20 rounded-md text-brand text-[11px]'>
              {error}
            </div>
          )}
          <div>
            <label className='block font-display text-[10px] font-medium uppercase tracking-[0.18em] text-content-secondary mb-1.5'>Current Password</label>
            <div className='relative'>
              <input type={showCur ? 'text' : 'password'} required
                className='w-full bg-base border border-line rounded-md pl-3 pr-8 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-neon-cyan focus:ring-2 focus:ring-neon-cyan/20 transition'
                placeholder='Current password'
                value={current} onChange={e => setCurrent(e.target.value)} />
              <button type='button' tabIndex={-1}
                className='absolute right-2.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content transition'
                onClick={() => setShowCur(v => !v)}>
                {showCur ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          </div>
          <div>
            <label className='block font-display text-[10px] font-medium uppercase tracking-[0.18em] text-content-secondary mb-1.5'>New Password</label>
            <div className='relative'>
              <input type={showNew ? 'text' : 'password'} required minLength={8}
                className='w-full bg-base border border-line rounded-md pl-3 pr-8 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-neon-cyan focus:ring-2 focus:ring-neon-cyan/20 transition'
                placeholder='Min 8 chars, 1 uppercase, 1 number'
                value={next} onChange={e => setNext(e.target.value)} />
              <button type='button' tabIndex={-1}
                className='absolute right-2.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content transition'
                onClick={() => setShowNew(v => !v)}>
                {showNew ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          </div>
          <div>
            <label className='block font-display text-[10px] font-medium uppercase tracking-[0.18em] text-content-secondary mb-1.5'>Confirm Password</label>
            <input type='password' required
              className='w-full bg-base border border-line rounded-md px-3 py-2 text-xs text-content placeholder:text-content-muted focus:outline-none focus:border-neon-cyan focus:ring-2 focus:ring-neon-cyan/20 transition'
              placeholder='Repeat new password'
              value={confirm} onChange={e => setConfirm(e.target.value)} />
          </div>
          <div className='flex gap-2 pt-1'>
            <button type='button' onClick={onClose}
              className='flex-1 py-2 rounded-md font-display text-[10.5px] font-medium uppercase tracking-[0.18em] border border-line text-content-secondary hover:text-content hover:bg-raised transition'>
              Cancel
            </button>
            <button type='submit' disabled={saving}
              className='flex-1 py-2 rounded-md font-display text-[10.5px] font-medium uppercase tracking-[0.18em] bg-brand hover:bg-brand-hover disabled:opacity-60 text-white transition'>
              {saving ? 'Saving…' : 'Update'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}


// ── "My pages": the user's Home pins, reachable from every page ─────────────
// Same per-user list as Home and Ctrl+K (lib/pins.js). Only pages the user can
// still open are shown, so a pin on a page whose permission was later removed
// simply disappears. Hidden entirely when nothing is pinned.
function PinnedSection({ hasPermission, collapsed }) {
  const { pins } = usePins();
  const [open, setOpen] = useState(true);
  const pages = useMemo(() => accessiblePages(hasPermission), [hasPermission]);
  const items = pins.map(p => pages.get(p)).filter(Boolean);
  if (!items.length) return null;

  if (collapsed) {
    return (
      <div className='space-y-1'>
        <div className='ck-tick' aria-hidden='true' />
        {items.map(p => {
          const Icon = p.icon || Star;
          return (
            <Tooltip key={p.to} content={`★ ${p.label}`} placement='right'>
              <NavLink to={p.to} aria-label={`Favourite: ${p.label}`}
                className={({ isActive }) => `ck-ichip ck-ichip--fav ${isActive ? 'is-active' : ''}`}>
                <Icon size={16} strokeWidth={1.75} />
              </NavLink>
            </Tooltip>
          );
        })}
      </div>
    );
  }
  return (
    <div>
      <button type='button' onClick={() => setOpen(o => !o)} aria-expanded={open} className='ck-group ck-fav-head'>
        <Star size={11} className='shrink-0 fill-current' aria-hidden='true' />
        <span className='ck-group-label'>Favourites</span>
        <span className='ck-count' title={`${items.length} pinned`}>{items.length}</span>
        <ChevronDown size={12} aria-hidden='true' className={`ck-group-chev ${open ? '' : '-rotate-90'}`} />
      </button>
      {open && items.map(p => {
        const Icon = p.icon || Star;
        return (
          <div key={p.to} className='group/row relative'>
            <NavLink to={p.to} title={[...p.trail, p.label].join(' › ')} style={{ ...leafPad(0), paddingRight: 28 }}
              className={({ isActive }) => rowCls(isActive)}>
              <span className='ck-chip'><Icon size={15} strokeWidth={1.75} /></span>
              <span className={LABEL}>{p.label}</span>
            </NavLink>
            <PinStar path={p.to} size={11} className='absolute right-2 top-1/2 -translate-y-1/2' />
          </div>
        );
      })}
    </div>
  );
}

// Two-letter badge for the team-member card ("Nikhil Vig" -> "NV", "admin" -> "AD").
function initials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2)).toUpperCase();
}

export default function Sidebar({ onClose, collapsed = false, onToggle, width }) {
  const { user, logout, hasPermission } = useAuth();
  const [showChangePw, setShowChangePw] = useState(false);
  const hp = (perm) => {
    if (!user) return false;
    if (hasPermission) return hasPermission(perm);
    return user.permissions?.includes(perm) ?? false;
  };
  // GROUPS plus whatever MIS reports have been saved. hp is redefined each render, so the hook
  // takes the stable hasPermission from context rather than hp itself - otherwise its effect would
  // re-run on every render and refetch the list forever.
  const groups = useGroupsWithMis(hasPermission || (() => false));

  // ── Per-user order map (keyed by scope path) ──────────────
  const [orderMap, setOrderMap] = useState({});

  useEffect(() => {
    getTablePrefs('sidebar_nav_order')
      .then(res => {
        try {
          const parsed = JSON.parse(res.data?.col_order || 'null');
          if (!parsed) return;
          // Migrate old format: was a flat array of root-level group labels
          if (Array.isArray(parsed)) {
            setOrderMap({ __root__: parsed });
          } else if (typeof parsed === 'object') {
            setOrderMap(parsed);
          }
        } catch (_) {}
      })
      .catch(() => {});
  }, []);

  const handleReorder = useCallback((scopeKey, newKeys) => {
    setOrderMap(prev => {
      const next = { ...prev, [scopeKey]: newKeys };
      saveTablePrefs('sidebar_nav_order', { col_order: JSON.stringify(next) }).catch(() => {});
      return next;
    });
  }, []);

  return (
    <SidebarOrderContext.Provider value={{ orderMap, onReorder: handleReorder, collapsed }}>
      <aside style={width ? { width } : undefined} className={`ck-rail ${!width ? (collapsed ? 'w-14' : 'w-56') : ''} h-full flex flex-col overflow-hidden transition-[width] duration-200`}>
        {/* Navigation column (components/shell/shell.css). It sits outside .app-main, so the
            dark remap in index.css cannot reach it: it paints with the theme tokens directly. */}
        <RailHeader collapsed={collapsed} onClose={onClose} onToggle={onToggle} />

        {/* Search field: opens the existing Ctrl+K page search (CommandPalette). */}
        <div className={`shrink-0 ${collapsed ? 'px-1.5 pb-1' : 'px-3 pb-1'}`}>
          {collapsed ? (
            <Tooltip content='Search pages (Ctrl+K)' placement='right'>
              <button type='button' onClick={openCommandPalette} aria-label='Search pages' className='ck-cmd ck-cmd--icon'>
                <Search size={15} strokeWidth={1.75} />
              </button>
            </Tooltip>
          ) : (
            <button type='button' onClick={openCommandPalette} aria-label='Search pages (Ctrl+K)' className='ck-cmd'>
              <Search size={13} strokeWidth={1.75} aria-hidden='true' className='shrink-0' />
              <span className='flex-1 truncate text-left'>Search pages</span>
              <kbd>Ctrl K</kbd>
            </button>
          )}
        </div>

        {/* onClick: a quiet tick when a nav link is activated, only if the viewer turned
            interface sounds on (shell/shellSound.js). Presentation only - never blocks the link. */}
        <nav aria-label='Main navigation'
          onClick={e => { if (e.target.closest?.('a[href]')) navClick(); }}
          style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
          className={`flex-1 py-2 overflow-y-auto overflow-x-hidden [&::-webkit-scrollbar]:hidden ${collapsed ? 'px-1.5 space-y-1' : 'px-0 space-y-1'}`}>
          <div className={collapsed ? 'space-y-1' : 'space-y-px'}>
            {groups[0].items.filter(item => !item.perm || hp(item.perm)).map(item => (
              <NavItem key={item.to} {...item} hasPermission={hp} collapsed={collapsed} />
            ))}
          </div>
          <PinnedSection hasPermission={hasPermission || hp} collapsed={collapsed} />
          <SidebarGroupList groups={groups.slice(1)} hasPermission={hp} collapsed={collapsed} />
        </nav>

        {/* Profile card: who is signed in, change password, sign out. */}
        {user && !collapsed && (
          <div className='shrink-0 px-4 pt-3 pb-2 border-t border-line'>
            <div className='flex items-center gap-2.5'>
              <span className='ck-avatar' aria-hidden='true'>{initials(user.full_name || user.username)}</span>
              <div className='min-w-0 flex-1 leading-tight'>
                <p className='ck-person truncate'>{user.full_name || user.username}</p>
                <p className='ck-person-sub truncate'>@{user.username}</p>
              </div>
            </div>
            <div className='mt-2 flex items-center gap-4 pl-[42px]'>
              <button type='button' onClick={() => setShowChangePw(true)} className='ck-link' title='Change password'>
                Password
              </button>
              <button type='button' onClick={logout} className='ck-link is-danger' title='Sign out'>
                Sign out
              </button>
            </div>
          </div>
        )}
        {user && collapsed && (
          <div className='shrink-0 px-1.5 py-2.5 border-t border-line flex flex-col items-center gap-1.5'>
            <Tooltip content={user.full_name || user.username} placement='right'>
              <span className='ck-avatar ck-avatar--sm' aria-label={user.full_name || user.username}>
                {initials(user.full_name || user.username)}
              </span>
            </Tooltip>
            <Tooltip content='Sign out' placement='right'>
              <button type='button' onClick={logout} aria-label='Sign out' className='ck-ctl hover:!text-brand'>
                <Power size={13} strokeWidth={1.75} />
              </button>
            </Tooltip>
          </div>
        )}
        {showChangePw && <ChangePasswordModal onClose={() => setShowChangePw(false)} />}
        {!collapsed && (
          <div className='shrink-0 px-4 pb-2.5'>
            <span className='ck-foot'>V2 Retail Ltd. · v1.0.0</span>
          </div>
        )}
      </aside>
    </SidebarOrderContext.Provider>
  );
}
