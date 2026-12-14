import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Lock, CornerDownLeft, Compass, ArrowRight, Star, History, TrendingUp, TrendingDown,
         Crown, LayoutGrid, CheckCircle2, AlertTriangle, Loader2, IndianRupee, Percent, Store, CalendarRange,
         Target, MapPin } from 'lucide-react';
import TodayBar from '../components/home/TodayBar';
import DataHealth from '../components/home/DataHealth';
import OpsToday, { RunTimePanel, useHomeOps } from '../components/home/OpsToday';
import { FOCUS } from '../components/home/CollectionCard';
import V2Mark from '../components/brand/V2Mark';
import GlassModal from '../components/hud/GlassModal';
import PinStar from '../components/PinStar';
import { useAuth } from '../contexts/useAuth';
import { GROUPS } from '../config/navTree';
import { gateOk, kids, pagesUnder, accessiblePages, searchPages } from '../lib/navPages';
import { readRecent } from '../lib/recentPages';
import { usePins } from '../lib/pins';
import { getCcPulse, getCcYesterday } from '../services/commandCenterApi';
import { getHomeFreshness } from '../services/api';
import '../components/home/storefloor.css';

/* Home — the MIS control room (14-Dec-2026, replaces the 02-Dec compact Home, the MIS Monitor page
 * and Dependencies). One screen, top to bottom:
 *   1. header: greeting, date, ONE overall light (all data fresh / N need attention), page search
 *   2. Today at a glance: week, month-end, events (TodayBar)
 *   3. Business pulse: yesterday's sale, GM%, MTD vs plan, projection, regions - Command Center
 *      snapshot, ONLY for holders of sfwg_mis_ceo:view
 *   4. Data health (every source the reports read, sale/stock per day) | Operations today (Dump
 *      Scheduler) - shown to EVERY signed-in user (owner's choice)
 *   5. Quick access: pinned, recently viewed, and every page the user can open as a compact list
 * Each panel loads on its own, so a slow source never holds up the page. */

const LIST_ROWS = 6;                 // links shown per menu section before "+N more"
const FRESH_EVERY_MS = 10 * 60 * 1000;

/** One block per menu folder that holds pages. A folder with sub-folders is opened up one level
 *  (each sub-folder its own block; its loose pages share a block under the folder's own name). The
 *  unnamed top-level groups are walked through, so MIS - which sits inside one - is not lost. */
function buildSections(has) {
  const out = [];
  const visit = (node, trail) => {
    if (!gateOk(node, has)) return;
    const items = kids(node);
    if (!items.length) return;
    if (!node.label) {                                                      // unnamed top-level group
      const loose = pagesUnder(items.filter(i => i.to), has, trail);
      if (loose.length) out.push({ key: 'general', title: 'MIS', icon: node.icon || LayoutGrid, pages: loose });
      items.filter(i => !i.to).forEach(i => visit(i, trail));
      return;
    }
    const here = [...trail, node.label];
    const folders = items.filter(i => kids(i).length && !i.to && gateOk(i, has));
    const loose = pagesUnder(items.filter(i => !folders.includes(i)), has, here);
    if (folders.length) {
      if (loose.length) out.push({ key: here.join('/'), title: node.label, eyebrow: trail.at(-1), icon: node.icon, pages: loose });
      folders.forEach(f => {
        const pages = pagesUnder(kids(f), has, [...here, f.label]);
        if (pages.length) out.push({ key: [...here, f.label].join('/'), title: f.label, eyebrow: node.label, icon: f.icon || node.icon, pages });
      });
    } else {
      const pages = pagesUnder(items, has, here);
      if (pages.length) out.push({ key: here.join('/'), title: node.label, eyebrow: trail.at(-1), icon: node.icon, pages });
    }
  };
  GROUPS.forEach(g => visit(g, []));
  return out;
}

// ── number formatting (Indian units) ─────────────────────────────────────────
const crore = v => (v == null || Number.isNaN(v) ? '–' : `₹${(v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: v >= 1e9 ? 0 : 2 })} Cr`);
const pct = (v, signed = true) => (v == null || Number.isNaN(v) ? '–'
  : `${signed && v > 0 ? '+' : ''}${(v * 100).toLocaleString('en-IN', { maximumFractionDigits: 1, minimumFractionDigits: 1 })}%`);
const fmtDay = iso => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '');

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
}

function Delta({ v, label }) {
  if (v == null || Number.isNaN(v)) return <span className="text-content-muted">{label} –</span>;
  const up = v >= 0;
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px font-semibold ${up ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger'}`}>
      <Icon size={11} aria-hidden="true" />{pct(v)} <span className="font-normal opacity-80">{label}</span>
    </span>
  );
}

/** A KPI card: small label, big number, pills under it. `hero` = the day's lead number. */
function Tile({ label, value, children, title, icon: Icon, hero = false }) {
  return (
    <div title={title}
         className={`relative min-w-0 overflow-hidden rounded-xl border px-3.5 py-3 shadow-sm transition hover:shadow-md ${
           hero ? 'border-brand/30 bg-gradient-to-br from-brand/[0.10] via-card to-card' : 'border-line bg-card'}`}>
      <span className={`absolute inset-x-0 top-0 h-[3px] ${hero ? 'bg-brand' : 'bg-gradient-to-r from-brand/50 to-transparent'}`} aria-hidden="true" />
      <p className="flex items-center gap-1.5 truncate font-hud text-[10px] font-medium uppercase tracking-[0.16em] text-content-muted">
        {Icon && <Icon size={12} aria-hidden="true" className="text-brand" />}{label}
      </p>
      <p className={`hm-num hm-big mt-1 truncate leading-tight ${hero ? 'text-brand' : 'text-content'}`}>{value}</p>
      {children && <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] leading-tight">{children}</div>}
    </div>
  );
}

/** Yesterday's business from the nightly Command Center snapshot. Renders nothing on failure. */
function BusinessPulse() {
  const [d, setD] = useState(null);
  const [state, setState] = useState('loading');
  useEffect(() => {
    let live = true;
    getCcPulse()
      .then(p => getCcYesterday({ asof: p?.latest }))
      .then(r => { if (live) { setD(r); setState('ok'); } })
      .catch(() => { if (live) setState('error'); });
    return () => { live = false; };
  }, []);
  if (state === 'error') return null;

  const day = d?.day || {};
  const month = d?.month || {};
  const best = d?.top?.[0];
  const worst = d?.bottom?.[0];
  return (
    <section aria-labelledby="hm-pulse">
      <div className="mb-2 flex items-baseline gap-3">
        <h2 id="hm-pulse" className="hud-title flex items-center gap-2 text-[0.75rem] tracking-[0.22em]">
          <Crown size={13} aria-hidden="true" className="text-neon-cyan" />Business pulse
        </h2>
        <span className="text-xs text-content-muted">{state === 'loading' ? 'loading…' : `sale day ${fmtDay(d?.asOf)}`}</span>
        <Link to="/sf-mis-command-center" className={`ml-auto inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline ${FOCUS}`}>
          Command Center <ArrowRight size={12} aria-hidden="true" />
        </Link>
      </div>
      <div className={`grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6 ${state === 'loading' ? 'animate-pulse opacity-60' : ''}`}>
        <Tile hero icon={IndianRupee} label="Net sale (day)" value={crore(day.saleV)}>
          <Delta v={day.vsLysp} label="vs LY" />
          <Delta v={day.vsLw} label="vs LW" />
        </Tile>
        <Tile icon={Percent} label="Gross margin" value={pct(day.gmPct, false)} />
        <Tile icon={Store} label="Stores trading" value={day.stores != null ? day.stores.toLocaleString('en-IN') : '–'} />
        <Tile icon={CalendarRange} label="Month to date" value={crore(month.mtdV)}>
          {month.achievement != null && <span className="text-content-muted">{pct(month.achievement, false)} of plan</span>}
        </Tile>
        <Tile icon={Target} label="Month projection" value={crore(month.projectedV)}
              title={month.projectedBasis ? `Projected on the ${month.projectedBasis.toUpperCase()} run-rate` : undefined}>
          <span className="text-content-muted">{month.daysLeft != null ? `${month.daysLeft} days left` : ''}</span>
        </Tile>
        <Tile icon={MapPin} label="Regions" value={best ? best.label : '–'}>
          {best && <Delta v={best.growth} label="best" />}
          {worst && <span className="inline-flex items-center gap-1 rounded-full bg-danger/10 px-1.5 py-px font-semibold text-danger"><TrendingDown size={11} aria-hidden="true" />{worst.label} {pct(worst.growth)}</span>}
        </Tile>
      </div>
    </section>
  );
}

function SideList({ id, icon: Icon, title, empty, pages, onPinned, showAgo, note }) {
  return (
    <section className="hm-panel p-3" aria-labelledby={id}>
      <h2 id={id} className="hud-title mb-1.5 flex items-center gap-2 text-[0.72rem] tracking-[0.2em]">
        <Icon size={13} aria-hidden="true" className="text-neon-cyan" />{title}
        {pages.length > 0 && <span className="ml-auto font-hud text-[10px] text-content-muted">{pages.length}</span>}
      </h2>
      {note && <p className="mb-1 text-[11px] leading-relaxed text-content-muted">{note}</p>}
      {pages.length === 0 ? <p className="text-xs leading-relaxed text-content-muted">{empty}</p> : (
        <ol>
          {pages.map(p => (
            <li key={p.to} className="group/row flex items-center gap-1">
              <Link to={p.to} className={`flex min-w-0 flex-1 items-baseline gap-2 rounded-sm px-1 py-[3px] hover:bg-raised ${FOCUS}`}>
                <span className="min-w-0 flex-1 truncate text-[13px] text-content">{p.label}</span>
                {showAgo && <span className="shrink-0 font-hud text-[10px] text-content-muted">{timeAgo(p.at)}</span>}
              </Link>
              <PinStar path={p.to} size={11} onPinned={onPinned} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Every page the user can open, as compact columns of links (the sidebar, flattened). */
function AllPages({ sections, total, onMore, onPinned }) {
  return (
    <section className="hm-panel min-w-0 p-3" aria-labelledby="hm-pages">
      <h2 id="hm-pages" className="hud-title mb-2 flex items-center gap-2 text-[0.72rem] tracking-[0.2em]">
        <LayoutGrid size={13} aria-hidden="true" className="text-neon-cyan" />All pages
        <span className="ml-auto font-hud text-[10px] text-content-muted">{sections.length} sections · {total} pages</span>
      </h2>
      <div style={{ columnWidth: 200, columnGap: 20 }}>
        {sections.map(s => {
          const Icon = s.icon || LayoutGrid;
          const rest = s.pages.length - LIST_ROWS;
          return (
            <div key={s.key} className="mb-2.5 break-inside-avoid">
              <p className="mb-0.5 flex items-center gap-1.5 text-[12px] font-semibold text-content">
                <Icon size={12} aria-hidden="true" className="shrink-0 text-brand" />
                <span className="truncate">{s.title}</span>
              </p>
              <ul>
                {s.pages.slice(0, LIST_ROWS).map(p => (
                  <li key={p.to} className="group/row flex items-center gap-1">
                    <Link to={p.to} className={`min-w-0 flex-1 truncate rounded-sm px-1 py-[2px] text-[12.5px] text-content-secondary hover:bg-raised hover:text-content ${FOCUS}`}>{p.label}</Link>
                    <PinStar path={p.to} size={11} onPinned={onPinned} />
                  </li>
                ))}
              </ul>
              {rest > 0 && (
                <button type="button" onClick={() => onMore(s)} className={`px-1 text-[11.5px] font-medium text-brand hover:underline ${FOCUS}`}>+{rest} more</button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The one light in the header: every source fresh, or how many are not. */
function OverallStatus({ fresh, loading }) {
  const src = fresh?.sources;
  if (loading && !src) {
    return <span className="inline-flex items-center gap-1.5 text-xs text-content-muted"><Loader2 size={13} className="animate-spin" aria-hidden="true" />Checking data…</span>;
  }
  if (!src) return null;
  const n = src.problems || 0;
  const red = (src.tally?.STALE || 0) + (src.tally?.ERROR || 0) > 0;
  const cls = !n ? 'border-success/40 bg-success/10 text-success' : red ? 'border-danger/40 bg-danger/10 text-danger' : 'border-warning/40 bg-warning/10 text-warning';
  const Icon = n ? AlertTriangle : CheckCircle2;
  return (
    <a href="#data-health" className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold ${cls} ${FOCUS}`}>
      <Icon size={14} aria-hidden="true" />
      {n ? `${n} data source${n > 1 ? 's' : ''} need attention` : `All ${src.total} data sources fresh`}
    </a>
  );
}

export default function Welcome() {
  const { user, hasPermission } = useAuth();
  const navigate = useNavigate();
  const { pins } = usePins();

  const sections = useMemo(() => buildSections(hasPermission), [hasPermission]);
  const allPages = useMemo(() => accessiblePages(hasPermission), [hasPermission]);
  const quick = useMemo(() => ({
    pinned: pins.filter(p => allPages.has(p)).map(p => allPages.get(p)),
    recent: readRecent().filter(r => allPages.has(r.path) && !pins.includes(r.path)).slice(0, 8)
      .map(r => ({ ...allPages.get(r.path), at: r.at })),
  }), [allPages, pins]);
  // Nothing pinned yet: offer the first page of each menu section (not already in Recently viewed),
  // each with its ☆, instead of an empty box.
  const suggested = useMemo(() => {
    if (quick.pinned.length) return [];
    const seen = new Set(quick.recent.map(r => r.to));
    return sections.map(sec => sec.pages.find(p => !seen.has(p.to))).filter(Boolean).slice(0, 8);
  }, [sections, quick]);

  const ops = useHomeOps();

  // ── data health (one read shared by the header light and the panel) ──
  const [fresh, setFresh] = useState(null);
  const [freshLoading, setFreshLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const loadFresh = useCallback((refresh = false) => {
    if (refresh) setRefreshing(true);
    return getHomeFreshness(refresh)
      .then(r => setFresh(r.data))
      .catch(() => {})
      .finally(() => { setFreshLoading(false); setRefreshing(false); });
  }, []);
  useEffect(() => {
    loadFresh(false);
    const t = setInterval(() => loadFresh(false), FRESH_EVERY_MS);
    return () => clearInterval(t);
  }, [loadFresh]);
  // A link to /#data-health (old Monitor bookmarks, report banners) lands on the panel once it exists.
  useEffect(() => {
    if (window.location.hash === '#data-health' && fresh) document.getElementById('data-health')?.scrollIntoView({ block: 'start' });
  }, [fresh]);

  // ── page search ───────────────────────────────────────────────
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef(null);
  const results = useMemo(() => searchPages(allPages, q, 8), [q, allPages]);
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    const onKey = e => {
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
        e.preventDefault(); inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const onSearchKey = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, results.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && results[active]) navigate(results[active].to);
    else if (e.key === 'Escape') setQ('');
  };
  const showResults = focused && q.trim();

  // "+N more"
  const [more, setMore] = useState(null);
  const lastMore = useRef(null);
  if (more) lastMore.current = more;
  const moreList = more || lastMore.current;

  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const name = user?.full_name?.split(' ')[0] || user?.username || 'there';
  const dateText = now.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

  return (
    <div className="hm-root w-full max-w-[2000px] mx-auto flex flex-col gap-4 pb-4">

      {/* ── 1. Header: greeting · overall light · search ── */}
      <section className="hm-panel relative z-30 flex flex-wrap items-center gap-x-5 gap-y-3 overflow-visible bg-gradient-to-r from-brand/[0.08] via-card to-card px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <V2Mark size={36} title="" />
          <div className="min-w-0 leading-tight">
            <h1 className="truncate text-xl font-bold text-content">{greeting}, {name}</h1>
            <p className="truncate font-hud text-[11px] uppercase tracking-[0.16em] text-content-muted">
              {dateText} · {allPages.size} pages{quick.pinned.length ? ` · ${quick.pinned.length} pinned` : ''}
            </p>
          </div>
        </div>
        <OverallStatus fresh={fresh} loading={freshLoading} />

        {/* week · month-end · events, in the header line instead of a row of their own */}
        <div className="min-w-0 flex-1 basis-[420px]" aria-label="Today at a glance"><TodayBar /></div>

        <div className="relative w-full flex-1 basis-64 xl:max-w-sm">
          <label htmlFor="hm-search" className="sr-only">Search pages</label>
          <div className="hm-search relative flex h-10 items-center rounded-full">
            <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-4 text-content-secondary" />
            <input id="hm-search" ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onSearchKey}
              onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
              placeholder="Search reports, pages…  ( / )" autoComplete="off"
              aria-controls="hm-search-results" aria-expanded={!!showResults}
              className="h-full w-full rounded-full bg-transparent pl-10 pr-4 text-sm text-content placeholder:text-content-muted focus:outline-none" />
          </div>
          {showResults && (
            <div id="hm-search-results" onMouseDown={e => e.preventDefault()}
              className="hm-results absolute z-40 top-12 w-full max-h-[60vh] overflow-y-auto py-1 animate-pop-in">
              {results.length === 0 ? (
                <p className="px-4 py-2.5 text-sm text-content-muted">No page matches “{q}”.</p>
              ) : results.map((p, i) => {
                const Icon = p.icon || Compass;
                return (
                  <div key={p.to} onMouseEnter={() => setActive(i)}
                    className={`flex items-center gap-2.5 border-l-2 px-3 py-1.5 ${i === active ? 'border-brand bg-brand-soft/70' : 'border-transparent'}`}>
                    <Link to={p.to} className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-sm ${FOCUS}`}>
                      <Icon size={14} aria-hidden="true" className="shrink-0 text-brand" />
                      <span className="min-w-0 flex-1 truncate text-sm text-content">{p.label}
                        {p.trail.length > 0 && <span className="ml-2 text-xs text-content-muted">{p.trail.join(' › ')}</span>}
                      </span>
                    </Link>
                    {i === active && <CornerDownLeft size={12} aria-hidden="true" className="shrink-0 text-content-muted" />}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* ── 3. Business pulse (Command Center readers only) ── */}
      {hasPermission('sfwg_mis_ceo:view') && <BusinessPulse />}

      {/* ── 4. Two columns: Data health + Pinned/Recent (wide) | Operations + Run time (narrow) ── */}
      {/* Below xl (laptop narrow, tablet, phone) the two column wrappers dissolve (display: contents)
          and the panels stack in reading order: data health, operations, run time, shortlist. */}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_400px] xl:items-start">
        <div className="contents xl:flex xl:min-w-0 xl:flex-col xl:gap-4 xl:self-stretch">
          <div className="order-1 min-w-0 xl:order-none"><DataHealth data={fresh} loading={freshLoading} refreshing={refreshing} onRecheck={() => loadFresh(true)} /></div>
          {sections.length > 0 && (
            <div className="order-4 grid gap-4 sm:grid-cols-2 xl:order-none xl:flex-1">
              <SideList id="hm-pinned" icon={Star} title="Pinned" pages={quick.pinned.length ? quick.pinned : suggested}
                note={quick.pinned.length ? null : 'Nothing pinned yet. Suggestions below: tap ☆ to keep a page here.'}
                empty="Tap the ☆ next to any page to keep it here." />
              <SideList id="hm-recent" icon={History} title="Recently viewed" pages={quick.recent} showAgo
                empty="Pages you open line up here, newest first." />
            </div>
          )}
        </div>
        <div className="contents xl:flex xl:min-w-0 xl:flex-col xl:gap-4">
          <div className="order-2 min-w-0 xl:order-none"><OpsToday ops={ops} /></div>
          <div className="order-3 min-w-0 xl:order-none"><RunTimePanel ops={ops} /></div>
        </div>
      </div>

      {/* ── 5. Every page, full width ── */}
      {sections.length === 0 ? (
        <div className="hm-panel flex flex-col items-center justify-center gap-2 py-8 text-center">
          <Lock size={16} aria-hidden="true" className="text-danger" />
          <h2 className="hud-title">No modules assigned yet</h2>
          <p className="max-w-sm text-sm text-content-muted">Your account is active but has no page permissions. Ask your administrator to assign a role.</p>
        </div>
      ) : (
        <AllPages sections={sections} total={allPages.size} onMore={setMore} />
      )}

      <GlassModal open={!!more} onClose={() => setMore(null)} size="xl"
        title={moreList ? `${moreList.eyebrow ? `${moreList.eyebrow} › ` : ''}${moreList.title}` : ''}
        description={moreList ? `${moreList.pages.length} pages · ☆ to pin` : ''}>
        {moreList && (
          <ul className="max-h-[60vh] overflow-y-auto" style={{ columnWidth: 220, columnGap: 16 }}>
            {moreList.pages.map(p => (
              <li key={p.to} className="flex break-inside-avoid items-center gap-1">
                <Link to={p.to} onClick={() => setMore(null)} className={`min-w-0 flex-1 truncate rounded-sm px-1 py-1 text-sm text-content-secondary hover:bg-raised hover:text-content ${FOCUS}`}>{p.label}</Link>
                <PinStar path={p.to} size={11} />
              </li>
            ))}
          </ul>
        )}
      </GlassModal>
    </div>
  );
}
