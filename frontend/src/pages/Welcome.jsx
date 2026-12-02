import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Lock, CornerDownLeft, Compass, Sparkles, ArrowRight, Star, History,
         TrendingUp, TrendingDown, Crown, LayoutGrid } from 'lucide-react';
import TodayBar from '../components/home/TodayBar';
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
import '../components/home/storefloor.css';

/* Home — COMPACT (02-Dec-2026). One screen of useful information instead of a campaign banner:
 *   1. a one-line header: greeting, date / week, page search
 *   2. Today at a glance (week, data feed freshness, month-end, events) - TodayBar
 *   3. Business pulse - yesterday's sale vs LY / last week, GM%, stores, month projection, best and
 *      worst regions - from the Command Center snapshot, ONLY for holders of sfwg_mis_ceo:view
 *   4. every menu section as a dense card of page links, with pinned + recently viewed beside them
 * Everything is derived from the nav tree filtered by the user's permissions, so nobody sees a
 * page or a number they cannot open. */

const CARD_ROWS = 8;                 // links shown per section card before "+N more"

/** One card per menu folder that holds pages. A folder with sub-folders is opened up one level
 *  (each sub-folder its own card; its loose pages share a card under the folder's own name). The
 *  unnamed top-level groups are walked through, so MIS - which sits inside one - is not lost. */
function buildSections(has) {
  const out = [];
  const visit = (node, trail) => {
    if (!gateOk(node, has)) return;
    const items = kids(node);
    if (!items.length) return;
    if (!node.label) {                                                      // unnamed top-level group
      // Its loose pages (Command Center, Dump Scheduler ...) share one card; its folders get their own.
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
    <span className={`inline-flex items-center gap-1 ${up ? 'text-success' : 'text-danger'}`}>
      <Icon size={12} aria-hidden="true" />{pct(v)} <span className="text-content-muted">{label}</span>
    </span>
  );
}

function Tile({ label, value, children, title }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-card px-3 py-2" title={title}>
      <p className="truncate font-hud text-[10px] font-medium uppercase tracking-[0.16em] text-content-muted">{label}</p>
      <p className="hm-num mt-0.5 truncate text-lg font-semibold leading-tight text-content">{value}</p>
      {children && <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] leading-tight">{children}</div>}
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
      <div className={`grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6 ${state === 'loading' ? 'animate-pulse opacity-60' : ''}`}>
        <Tile label="Net sale (day)" value={crore(day.saleV)}>
          <Delta v={day.vsLysp} label="vs LY" />
          <Delta v={day.vsLw} label="vs LW" />
        </Tile>
        <Tile label="Gross margin" value={pct(day.gmPct, false)} />
        <Tile label="Stores trading" value={day.stores != null ? day.stores.toLocaleString('en-IN') : '–'} />
        <Tile label="Month to date" value={crore(month.mtdV)}>
          {month.achievement != null && <span className="text-content-muted">{pct(month.achievement, false)} of plan</span>}
        </Tile>
        <Tile label="Month projection" value={crore(month.projectedV)}
              title={month.projectedBasis ? `Projected on the ${month.projectedBasis.toUpperCase()} run-rate` : undefined}>
          <span className="text-content-muted">{month.daysLeft != null ? `${month.daysLeft} days left` : ''}</span>
        </Tile>
        <Tile label="Regions" value={best ? best.label : '–'}>
          {best && <Delta v={best.growth} label="best" />}
          {worst && <span className="inline-flex items-center gap-1 text-danger"><TrendingDown size={12} aria-hidden="true" />{worst.label} {pct(worst.growth)}</span>}
        </Tile>
      </div>
    </section>
  );
}

function SectionCard({ s, onMore, onPinned }) {
  const Icon = s.icon || LayoutGrid;
  const shown = s.pages.slice(0, CARD_ROWS);
  const rest = s.pages.length - shown.length;
  return (
    <li className="hm-panel flex min-w-0 flex-col p-3">
      <div className="mb-1.5 flex items-center gap-2">
        <Icon size={14} aria-hidden="true" className="shrink-0 text-brand" />
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-content">
          {s.title}{s.eyebrow && <span className="ml-1.5 font-normal text-content-muted">· {s.eyebrow}</span>}
        </h3>
        <span className="hm-num font-hud text-[10px] text-content-muted">{s.pages.length}</span>
      </div>
      <ul className="flex-1">
        {shown.map(p => (
          <li key={p.to} className="group/row flex items-center gap-1">
            <Link to={p.to} className={`min-w-0 flex-1 truncate rounded-sm px-1 py-[3px] text-[13px] text-content-secondary transition-colors hover:bg-raised hover:text-content ${FOCUS}`}>
              {p.label}
            </Link>
            <PinStar path={p.to} size={11} onPinned={onPinned} />
          </li>
        ))}
      </ul>
      {rest > 0 && (
        <button type="button" onClick={() => onMore(s)} className={`mt-1 self-start px-1 text-xs font-medium text-brand hover:underline ${FOCUS}`}>
          +{rest} more
        </button>
      )}
    </li>
  );
}

function SideList({ id, icon: Icon, title, empty, pages, onPinned, showAgo }) {
  return (
    <section className="hm-panel p-3" aria-labelledby={id}>
      <h2 id={id} className="hud-title mb-1.5 flex items-center gap-2 text-[0.72rem] tracking-[0.2em]">
        <Icon size={13} aria-hidden="true" className="text-neon-cyan" />{title}
        {pages.length > 0 && <span className="ml-auto font-hud text-[10px] text-content-muted">{pages.length}</span>}
      </h2>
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
    <div className="w-full max-w-[2000px] mx-auto flex flex-col gap-4 pb-4">

      {/* ── 1. Header: greeting · date · search ── */}
      <section className="hm-panel relative z-30 flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <V2Mark size={28} title="" />
          <div className="min-w-0 leading-tight">
            <h1 className="truncate text-lg font-semibold text-content">{greeting}, {name}</h1>
            <p className="truncate font-hud text-[11px] uppercase tracking-[0.16em] text-content-muted">
              {dateText} · {allPages.size} pages{quick.pinned.length ? ` · ${quick.pinned.length} pinned` : ''}
            </p>
          </div>
        </div>

        <div className="relative ml-auto w-full max-w-xl flex-1 basis-72">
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

      {/* ── 2. Today at a glance ── */}
      <section aria-label="Today at a glance"><TodayBar /></section>

      {/* ── 3. Business pulse (Command Center readers only) ── */}
      {hasPermission('sfwg_mis_ceo:view') && <BusinessPulse />}

      {/* ── 4. Pages + shortlist ── */}
      {sections.length === 0 ? (
        <div className="hm-panel flex flex-col items-center justify-center gap-2 py-8 text-center">
          <Lock size={16} aria-hidden="true" className="text-danger" />
          <h2 className="hud-title">No modules assigned yet</h2>
          <p className="max-w-sm text-sm text-content-muted">Your account is active but has no page permissions. Ask your administrator to assign a role.</p>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-start">
          <section aria-labelledby="hm-pages" className="min-w-0">
            <h2 id="hm-pages" className="hud-title mb-2 flex items-center gap-2 text-[0.75rem] tracking-[0.22em]">
              <Sparkles size={13} aria-hidden="true" className="text-neon-cyan" />All pages
              <span className="ml-auto font-hud text-[10px] font-medium text-content-muted">{sections.length} sections · {allPages.size} pages</span>
            </h2>
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {sections.map(s => <SectionCard key={s.key} s={s} onMore={setMore} />)}
            </ul>
          </section>
          <div className="flex min-w-0 flex-col gap-3 lg:sticky lg:top-4">
            <SideList id="hm-pinned" icon={Star} title="Pinned" pages={quick.pinned}
              empty="Tap the ☆ next to any page to keep it here." />
            <SideList id="hm-recent" icon={History} title="Recently viewed" pages={quick.recent} showAgo
              empty="Pages you open line up here, newest first." />
          </div>
        </div>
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
