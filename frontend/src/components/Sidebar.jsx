import React, { useState, useEffect, useRef, useMemo, useContext, createContext, useCallback } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import v2Logo from '../assets/v2-logo.png';
import {
  LayoutDashboard, Store, Package,
  BarChart3, History, BookOpen, DatabaseZap, RefreshCw,
  CalendarDays, CalendarClock, CalendarRange, Building2, TableProperties, Calculator, Server,
  ChevronDown, ChevronLeft, ChevronRight, TrendingUp, Layers, Settings, Settings2, Warehouse, Layout,
  ShieldCheck, Users, LogOut, User, X, KeyRound, Eye, EyeOff,
  UploadCloud, FileSpreadsheet, Database, ArrowRightLeft, Gauge, Plus, ListChecks, FileText, Zap,
  GitCompareArrows, Boxes, Play, Table2, DollarSign, LayoutGrid, LineChart, Activity, ClipboardList,
  ShoppingCart, PackageOpen, Bookmark,
} from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { changePassword, getTablePrefs, saveTablePrefs, listSfMisReports, listSfInvReports,
         listSfDayTrendReports, listSfTnaReports, listSfVarPoReports,
         listSfVarPoPendReports } from '../services/api';
import toast from 'react-hot-toast';

// The nav tree moved to config/navTree.jsx so that Admin → Role Management can
// build its permission matrix from the SAME tree the menu renders, instead of
// keeping a second hand-written copy that silently fell ~60 modules behind.
import { GROUPS } from '../config/navTree';
import { usePins } from '../lib/pins';
import { accessiblePages } from '../lib/navPages';
import PinStar from './PinStar';
import { Star } from 'lucide-react';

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

function useGroupsWithMis(hasPermission) {
  const mis0 = useMisReports(hasPermission);
  const inv = useInvReports(hasPermission);
  const dt = useDayTrendReports(hasPermission);
  const tna = useTnaReports(hasPermission);
  const po = useVarPoReports(hasPermission);
  const pend = useVarPoPendReports(hasPermission);
  const mis = useMemo(() => [...mis0, ...inv, ...dt, ...tna, ...po, ...pend], [mis0, inv, dt, tna, po, pend]);
  return useMemo(() => {
    if (!mis.length) return GROUPS;
    return GROUPS.map(g => ({
      ...g,
      items: (g.items || []).map(it =>
        // A folder of their own at the end of MIS, not loose links after the sub-groups.
        it.label === 'MIS' && it.children
          ? { ...it, children: [...it.children,
                                { label: 'Saved Reports', icon: Bookmark, defaultOpen: false, children: mis }] }
          : it),
    }));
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
        borderTop: dragOverIdx === idx ? '2px solid rgba(59,130,246,0.7)' : '2px solid transparent',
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
const ROW_PAD = 4;   // px before depth 0
const TWISTY  = 13;  // chevron column; leaves pay it so their icons line up
const rowPad  = depth => ({ paddingLeft: ROW_PAD + depth * INDENT });
const leafPad = depth => ({ paddingLeft: ROW_PAD + depth * INDENT + TWISTY });

function Twisty({ open }) {
  return (
    <ChevronDown size={TWISTY}
      className={`shrink-0 text-slate-400 dark:text-slate-600 transition-transform duration-150 ${open ? '' : '-rotate-90'}`} />
  );
}

/* `end` (opt-in, from navTree): active on its own path only, not on paths under it (Auto Sale Plan (Ajay) › Execution) */
function SubNavLink({ to, label, icon: Icon, end = false, depth = 0 }) {
  return (
    <NavLink to={to} end={end} title={label} style={leafPad(depth)}
      className={({ isActive }) =>
        isActive
          ? 'flex items-center gap-1.5 pr-2 py-[3px] text-[12px] font-medium transition-colors duration-100 bg-blue-50 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300'
          : 'flex items-center gap-1.5 pr-2 py-[3px] text-[12px] font-medium transition-colors duration-100 text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:text-slate-500 dark:hover:text-slate-300 dark:hover:bg-white/[0.04]'
      }
    >
      <Icon size={12} className='shrink-0' />
      <span className='truncate'>{label}</span>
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
      <NavLink to={first.to} title={label}
        className={() => `flex items-center justify-center h-8 rounded-lg transition-all duration-150 ${isActive ? 'text-slate-800 bg-slate-100 dark:text-slate-200 dark:bg-white/[0.06]' : 'text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:hover:text-slate-300 dark:hover:bg-white/[0.04]'}`}
      >
        <Icon size={13} />
      </NavLink>
    ) : null;
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} title={label} style={rowPad(depth)}
        className={isActive
          ? 'w-full flex items-center gap-1.5 pr-2 py-[3px] text-[12px] font-semibold transition-colors duration-100 text-slate-800 dark:text-slate-200'
          : 'w-full flex items-center gap-1.5 pr-2 py-[3px] text-[12px] font-semibold transition-colors duration-100 text-slate-500 hover:text-slate-800 hover:bg-slate-100 dark:hover:text-slate-300 dark:hover:bg-white/[0.04]'}
      >
        <Twisty open={open} />
        <Icon size={12} className='shrink-0' />
        <span className='flex-1 text-left truncate'>{label}</span>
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
      <div className={`flex items-center justify-center h-8 rounded-lg ${isChildActive ? 'bg-slate-100 text-slate-800 dark:bg-white/[0.06] dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'}`} title={label}>
        <Icon size={15} />
      </div>
    );
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} title={label} style={rowPad(depth)}
        className={isChildActive
          ? 'w-full flex items-center gap-1.5 pr-2 py-[3px] text-[12.5px] font-semibold transition-colors duration-100 text-slate-800 dark:text-slate-100'
          : 'w-full flex items-center gap-1.5 pr-2 py-[3px] text-[12.5px] font-semibold transition-colors duration-100 text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.04]'}
      >
        <Twisty open={open} />
        <Icon size={13} className='shrink-0' />
        <span className='flex-1 text-left truncate'>{label}</span>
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
      <NavLink to={to} end={end} title={label}
        className={({ isActive }) =>
          isActive
            ? 'flex items-center justify-center h-8 rounded-lg transition-all duration-150 bg-blue-600 text-white shadow-sm shadow-blue-900/50'
            : 'flex items-center justify-center h-8 rounded-lg transition-all duration-150 text-slate-500 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.05]'
        }
      >
        <Icon size={15} />
      </NavLink>
    );
  }
  return (
    <NavLink to={to} end={end} title={label} style={leafPad(depth)}
      className={({ isActive }) =>
        isActive
          ? 'flex items-center gap-1.5 pr-2 py-[3px] text-[12.5px] font-medium transition-colors duration-100 bg-blue-600 text-white'
          : 'flex items-center gap-1.5 pr-2 py-[3px] text-[12.5px] font-medium transition-colors duration-100 text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.05]'
      }
    >
      <Icon size={13} className='shrink-0' />
      <span className='truncate'>{label}</span>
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
  const GIcon = group.icon;

  if (collapsed) {
    return (
      <div className='space-y-0.5'>
        <div className='flex justify-center py-0.5'><div className='w-5 h-px bg-slate-200 dark:bg-slate-800' /></div>
        {orderedItems.map((item, i) => {
          if (!isItemVisible(item, hasPermission)) return null;
          return <NavItem key={item.to || item.label || i} {...item} hasPermission={hasPermission} collapsed={true} parentScope={group.label} />;
        })}
      </div>
    );
  }

  return (
    <div>
      <button onClick={() => setOpen(v => !v)} className='w-full flex items-center gap-2 px-1.5 py-1 mb-0.5 group'>
        <div className='flex items-center gap-1.5 flex-1 min-w-0'>
          <GIcon size={11} className={isActive ? 'shrink-0 text-blue-600 dark:text-blue-400 group-hover:text-slate-600 dark:group-hover:text-slate-500 transition-colors' : 'shrink-0 text-slate-400 dark:text-slate-600 group-hover:text-slate-600 dark:group-hover:text-slate-500 transition-colors'} />
          <span className={isActive ? 'text-[10px] font-bold uppercase tracking-[0.14em] truncate transition-colors text-slate-500 dark:text-slate-400' : 'text-[10px] font-bold uppercase tracking-[0.14em] truncate transition-colors text-slate-500 dark:text-slate-600 group-hover:text-slate-700 dark:group-hover:text-slate-500'}>
            {group.label}
          </span>
        </div>
        <ChevronDown size={10} className={open ? 'shrink-0 transition-transform duration-200 text-slate-400 dark:text-slate-700 group-hover:text-slate-600 dark:group-hover:text-slate-500' : 'shrink-0 transition-transform duration-200 text-slate-400 dark:text-slate-700 group-hover:text-slate-600 dark:group-hover:text-slate-500 -rotate-90'} />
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

  return (
    <div className='sidebar-modal fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4'>
      <div className='w-full max-w-xs bg-white dark:bg-[#0f1117] border border-slate-200 dark:border-white/[0.10] rounded-xl shadow-2xl overflow-hidden'>
        <div className='flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-white/[0.07]'>
          <div className='flex items-center gap-2'>
            <KeyRound size={13} className='text-blue-600 dark:text-blue-400' />
            <span className='text-xs font-semibold text-slate-900 dark:text-white'>Change Password</span>
          </div>
          <button onClick={onClose} className='p-1 text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 rounded transition'>
            <X size={13} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className='p-4 space-y-3'>
          {error && (
            <div className='px-3 py-2 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-[11px]'>
              {error}
            </div>
          )}
          <div>
            <label className='block text-[10.5px] font-medium text-slate-600 dark:text-slate-400 mb-1'>Current Password</label>
            <div className='relative'>
              <input type={showCur ? 'text' : 'password'} required
                className='w-full bg-slate-50 dark:bg-white/[0.06] border border-slate-300 dark:border-white/[0.10] rounded-lg pl-3 pr-8 py-1.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition'
                placeholder='Current password'
                value={current} onChange={e => setCurrent(e.target.value)} />
              <button type='button' tabIndex={-1}
                className='absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 transition'
                onClick={() => setShowCur(v => !v)}>
                {showCur ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          </div>
          <div>
            <label className='block text-[10.5px] font-medium text-slate-600 dark:text-slate-400 mb-1'>New Password</label>
            <div className='relative'>
              <input type={showNew ? 'text' : 'password'} required minLength={8}
                className='w-full bg-slate-50 dark:bg-white/[0.06] border border-slate-300 dark:border-white/[0.10] rounded-lg pl-3 pr-8 py-1.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition'
                placeholder='Min 8 chars, 1 uppercase, 1 number'
                value={next} onChange={e => setNext(e.target.value)} />
              <button type='button' tabIndex={-1}
                className='absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 transition'
                onClick={() => setShowNew(v => !v)}>
                {showNew ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </div>
          </div>
          <div>
            <label className='block text-[10.5px] font-medium text-slate-600 dark:text-slate-400 mb-1'>Confirm Password</label>
            <input type='password' required
              className='w-full bg-slate-50 dark:bg-white/[0.06] border border-slate-300 dark:border-white/[0.10] rounded-lg px-3 py-1.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-600 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition'
              placeholder='Repeat new password'
              value={confirm} onChange={e => setConfirm(e.target.value)} />
          </div>
          <div className='flex gap-2 pt-1'>
            <button type='button' onClick={onClose}
              className='flex-1 py-1.5 rounded-lg text-[11px] font-medium border border-slate-300 dark:border-white/[0.10] text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.04] transition'>
              Cancel
            </button>
            <button type='submit' disabled={saving}
              className='flex-1 py-1.5 rounded-lg text-[11px] font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white transition'>
              {saving ? 'Saving…' : 'Update'}
            </button>
          </div>
        </form>
      </div>
    </div>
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
      <div className='space-y-1 pt-1 border-t border-line'>
        {items.map(p => {
          const Icon = p.icon || Star;
          return (
            <NavLink key={p.to} to={p.to} title={`★ ${p.label}`}
              className={({ isActive }) => `flex items-center justify-center h-8 rounded-lg transition-all duration-150 ${isActive
                ? 'bg-amber-500 text-white' : 'text-amber-500 hover:bg-amber-50 dark:hover:bg-white/[0.05]'}`}>
              <Icon size={15} />
            </NavLink>
          );
        })}
      </div>
    );
  }
  return (
    <div>
      <button type='button' onClick={() => setOpen(o => !o)}
        className='w-full flex items-center gap-1.5 px-4 py-1 text-[11px] tracking-[0.12em] uppercase text-amber-600 dark:text-amber-400 hover:bg-slate-100 dark:hover:bg-white/[0.05]'>
        <Star size={12} className='fill-amber-400 text-amber-500 shrink-0' />
        <span className='flex-1 text-left'>My pages</span>
        <span className='text-[10px] text-content-secondary normal-case tracking-normal'>{items.length}</span>
        <ChevronRight size={12} className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && items.map(p => {
        const Icon = p.icon || Star;
        return (
          <div key={p.to} className='group/row relative'>
            <NavLink to={p.to} title={[...p.trail, p.label].join(' › ')} style={leafPad(1)}
              className={({ isActive }) => `flex items-center gap-1.5 pr-7 py-[3px] text-[12.5px] font-medium transition-colors duration-100 ${isActive
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-white/[0.05]'}`}>
              <Icon size={13} className='shrink-0' />
              <span className='truncate'>{p.label}</span>
            </NavLink>
            <PinStar path={p.to} size={11} className='absolute right-2 top-1/2 -translate-y-1/2' />
          </div>
        );
      })}
    </div>
  );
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
      <aside style={width ? { width } : undefined} className={`sidebar-calibri ${!width ? (collapsed ? 'w-14' : 'w-56') : ''} h-full bg-card dark:bg-subtle flex flex-col shadow-lg border-r border-line overflow-hidden transition-[width,background-color,border-color] duration-200`}>
        {/* Logo panel — the sidebar sits outside .app-main, so the dark remap in
            index.css cannot reach it. It has to carry design tokens directly. */}
        <div className={`bg-card dark:bg-subtle ${collapsed ? 'px-2 pt-2 pb-2' : 'px-3 pt-3 pb-2.5'} border-b border-line shrink-0 flex items-center ${collapsed ? 'justify-center' : 'justify-between'}`}>
          {collapsed ? (
            <img src={v2Logo} alt='V2' className='h-7 w-auto object-contain' />
          ) : (
            <div className='flex-1 min-w-0'>
              <img src={v2Logo} alt='V2 Retail' className='h-8 w-auto object-contain' />
              <p className='text-[9px] text-content-muted leading-tight mt-1 font-medium tracking-wide'>MIS Portal</p>
            </div>
          )}
          <div className={`flex items-center ${collapsed ? '' : 'gap-1'}`}>
            {onClose && !collapsed && (
              <button onClick={onClose} className='md:hidden p-1 text-content-muted hover:text-content rounded transition'>
                <X size={14} />
              </button>
            )}
            {onToggle && (
              <button onClick={onToggle} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                className={`hidden lg:flex p-1 text-content-muted hover:text-content rounded transition ${collapsed ? 'mt-1' : 'ml-1'}`}>
                {collapsed ? <ChevronRight size={13} /> : <ChevronLeft size={13} />}
              </button>
            )}
          </div>
        </div>

        <nav style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }} className={`flex-1 py-3 overflow-y-auto [&::-webkit-scrollbar]:hidden ${collapsed ? 'px-1.5 space-y-1' : 'px-0 space-y-2.5'}`}>
          <div>
            {groups[0].items.filter(item => !item.perm || hp(item.perm)).map(item => (
              <NavItem key={item.to} {...item} hasPermission={hp} collapsed={collapsed} />
            ))}
          </div>
          <PinnedSection hasPermission={hasPermission || hp} collapsed={collapsed} />
          <SidebarGroupList groups={groups.slice(1)} hasPermission={hp} collapsed={collapsed} />
        </nav>

        {user && !collapsed && (
          <div className='px-3 py-3 border-t border-line space-y-1.5'>
            <div className='flex items-center gap-2 px-1'>
              <div className='w-7 h-7 rounded-full bg-blue-600/20 border border-blue-500/30 flex items-center justify-center shrink-0'>
                <User size={13} className='text-blue-600 dark:text-blue-400' />
              </div>
              <div className='min-w-0 flex-1'>
                <p className='text-[11px] font-medium text-content-body truncate'>{user.full_name || user.username}</p>
                <p className='text-[9px] text-content-secondary truncate'>{user.username}</p>
              </div>
            </div>
            <button onClick={() => setShowChangePw(true)} className='w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] text-content-secondary hover:text-content hover:bg-raised transition-all duration-150'>
              <KeyRound size={11} className='shrink-0' />
              <span>Change password</span>
            </button>
            <button onClick={logout} className='w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] text-slate-600 hover:text-red-600 hover:bg-red-50 dark:text-slate-500 dark:hover:text-red-400 dark:hover:bg-red-500/10 transition-all duration-150'>
              <LogOut size={11} className='shrink-0' />
              <span>Sign out</span>
            </button>
          </div>
        )}
        {user && collapsed && (
          <div className='px-1.5 py-2 border-t border-line flex flex-col items-center gap-1.5'>
            <div className='w-7 h-7 rounded-full bg-blue-600/20 border border-blue-500/30 flex items-center justify-center' title={user.full_name || user.username}>
              <User size={13} className='text-blue-600 dark:text-blue-400' />
            </div>
            <button onClick={logout} title='Sign out'
              className='p-1.5 text-slate-600 hover:text-red-600 hover:bg-red-50 dark:text-slate-500 dark:hover:text-red-400 dark:hover:bg-red-500/10 rounded-lg transition'>
              <LogOut size={12} />
            </button>
          </div>
        )}
        {showChangePw && <ChangePasswordModal onClose={() => setShowChangePw(false)} />}
        {!collapsed && (
          <div className='px-4 py-2 border-t border-line flex items-center justify-between'>
            <span className='text-[9.5px] text-content-secondary font-mono'>v1.0.0</span>
            <div className='w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-sm shadow-emerald-500/50' title='Services online' />
          </div>
        )}
      </aside>
    </SidebarOrderContext.Provider>
  );
}
