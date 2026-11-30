import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, ArrowRight, Clock, Lock, CornerDownLeft, Compass, X, Star } from 'lucide-react';
import PlannerBot from '../components/home/PlannerBot';
import HeroScenery from '../components/home/HeroScenery';
import FestivalLayer from '../components/home/FestivalLayer';
import TodayBar from '../components/home/TodayBar';
import Confetti from '../components/home/Confetti';
import PinStar from '../components/PinStar';
import { useAuth } from '../contexts/useAuth';
import { useJobs } from '../contexts/useJobs';
import { GROUPS } from '../config/navTree';
import { gateOk, kids, pagesUnder, accessiblePages, searchPages } from '../lib/navPages';
import { readRecent } from '../lib/recentPages';
import { usePins } from '../lib/pins';
import { currentFestival } from '../lib/festivals';

/* Home — the landing page for every role.
 *
 * Nothing here is hand-listed: workspaces, search, pins and recents are all
 * derived from the nav tree filtered by the user's permissions, so a planner, a
 * viewer and an admin each see exactly their own map of the portal, and a page
 * added to the menu shows up here automatically. */

/** Workspace tiles: one per top-level section. A big section (Snowflake) is
 *  opened up one level — each sub-folder becomes its own tile, and any loose
 *  pages directly under the section share one tile — so it isn't one giant card. */
const SPLIT_ABOVE = 20;
function buildWorkspaces(has) {
  const ws = [];
  for (const g of GROUPS) {
    if (!g.label || !gateOk(g, has)) continue;
    const items = kids(g);
    const all = pagesUnder(items, has, [g.label]);
    if (!all.length) continue;
    const folders = items.filter(i => kids(i).length && !i.to);
    if (all.length > SPLIT_ABOVE && folders.length > 1) {
      const loose = pagesUnder(items.filter(i => !folders.includes(i)), has, [g.label]);
      if (loose.length) ws.push({ key: g.label, eyebrow: null, label: g.label, icon: g.icon, pages: loose });
      for (const sub of folders) {
        if (!gateOk(sub, has)) continue;
        const pages = pagesUnder(kids(sub), has, [g.label, sub.label]);
        if (pages.length) ws.push({ key: `${g.label}/${sub.label}`, eyebrow: g.label, label: sub.label, icon: sub.icon || g.icon, pages });
      }
    } else {
      ws.push({ key: g.label, eyebrow: null, label: g.label, icon: g.icon, pages: all });
    }
  }
  return ws;
}

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const TINTS = [
  'bg-indigo-50 text-indigo-600', 'bg-emerald-50 text-emerald-600', 'bg-amber-50 text-amber-600',
  'bg-sky-50 text-sky-600',       'bg-rose-50 text-rose-600',       'bg-violet-50 text-violet-600',
  'bg-teal-50 text-teal-600',     'bg-orange-50 text-orange-600',
];

/** Live size of an element (ResizeObserver). */
function useSize(ref) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => {
      const { width, height } = e.contentRect;
      setSize(s => (Math.round(s.w) === Math.round(width) && Math.round(s.h) === Math.round(height)) ? s : { w: width, h: height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/* ── Compact, fit-to-screen layout ────────────────────────────────
   Cards are only as tall as their content. The page still never scrolls on a
   desktop/laptop: the column count comes from the width available, and the
   number of links each card lists is capped by the height left under the
   hero — the rest sit behind "+N more". */
const GAP = 8;           // gap-2
const MIN_CARD_W = 180;
const PREF_CARD_W = 220;
const LINK_H = 18;       // one page link at 8pt
const CARD_CHROME = 46;  // card header + list padding + borders
const MAX_LINKS = 8;     // compact: never list more than this per card
const MIN_CARD_H = CARD_CHROME + 3 * LINK_H;
const FIT_MIN_W = 640;   // below this (phones) the page simply stacks and scrolls
const RECENT_MIN_W = 200; // narrowest a pinned/recent card may get
const ROW_SAFETY = 6;    // px kept free per row so the last row never touches the edge

function gridShape(n, w, h) {
  const maxCols  = Math.max(1, Math.floor((w + GAP) / (MIN_CARD_W + GAP)));
  const prefCols = Math.max(1, Math.floor((w + GAP) / (PREF_CARD_W + GAP)));
  const maxRows  = Math.max(1, Math.floor((h + GAP) / (MIN_CARD_H + GAP)));
  const cols = Math.max(1, Math.min(maxCols, n, Math.max(Math.ceil(n / maxRows), prefCols)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const perRow = (h - (rows - 1) * GAP) / rows - ROW_SAFETY;
  const cap = Math.max(1, Math.min(MAX_LINKS, Math.floor((perRow - CARD_CHROME) / LINK_H)));
  return { cols, cap };
}

/** 3D tilt toward the cursor, with a moving glare (.home-tilt in index.css).
 *  Writes straight to the element's style — no React re-render per mouse move. */
function tiltHandlers(max = 6) {
  return {
    onMouseMove: e => {
      const el = e.currentTarget;
      const r = el.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width;
      const py = (e.clientY - r.top) / r.height;
      el.style.setProperty('--rx', `${(0.5 - py) * max}deg`);
      el.style.setProperty('--ry', `${(px - 0.5) * max}deg`);
      el.style.setProperty('--gx', `${px * 100}%`);
      el.style.setProperty('--gy', `${py * 100}%`);
    },
    onMouseLeave: e => {
      const el = e.currentTarget;
      el.style.setProperty('--rx', '0deg');
      el.style.setProperty('--ry', '0deg');
    },
  };
}

/** Counts a number up from 0 on first render. */
function useCountUp(target, ms = 900) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setV(target); return undefined; }
    let raf = 0;
    const t0 = performance.now();
    const tick = t => {
      const k = Math.min(1, (t - t0) / ms);
      setV(Math.round(target * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

/** One page row inside a card / the "+N more" panel, with its ☆ pin toggle. */
function PageRow({ p, eyebrow, height, onPinned, className = '' }) {
  return (
    <div className={`group/row flex items-center rounded hover:bg-gray-50 ${className}`} style={height ? { height } : undefined}>
      <Link to={p.to} className="flex-1 min-w-0 flex items-center px-1.5 text-gray-600 hover:text-gray-900 hover:pl-2.5 transition-all duration-150">
        <span className="truncate">
          {p.label}
          {p.trail.length > (eyebrow ? 2 : 1) && <span className="text-gray-400"> · {p.trail[p.trail.length - 1]}</span>}
        </span>
      </Link>
      <PinStar path={p.to} size={10} onPinned={onPinned} className="mr-0.5" />
    </div>
  );
}

function WorkspaceCard({ w, idx, cap, onMore, onPinned }) {
  const Icon = w.icon || Compass;
  const overflow = w.pages.length > cap;
  const shown = overflow ? w.pages.slice(0, Math.max(0, cap - 1)) : w.pages;
  return (
    <div style={{ '--d': `${200 + Math.min(idx, 12) * 40}ms` }} {...tiltHandlers()}
      className="home-rise home-tilt flex flex-col bg-white rounded-xl border border-gray-200 hover:border-indigo-200 hover:shadow-lg overflow-hidden">
      <Link to={w.pages[0].to} className="group flex items-center gap-2 px-2.5 py-1.5 shrink-0">
        <div className={`home-icon home-icon-pop w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${TINTS[idx % TINTS.length]}`}>
          <Icon size={12} />
        </div>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="font-bold text-gray-900 truncate">
            {w.eyebrow && <span className="font-semibold text-gray-400">{w.eyebrow} › </span>}{w.label}
          </p>
          <p className="text-gray-400">{w.pages.length} page{w.pages.length > 1 ? 's' : ''}</p>
        </div>
        <ArrowRight size={12} className="text-gray-300 group-hover:text-indigo-500 group-hover:translate-x-0.5 transition shrink-0" />
      </Link>
      <div className="border-t border-gray-100 px-1 py-0.5">
        {shown.map(p => <PageRow key={p.to} p={p} eyebrow={w.eyebrow} height={LINK_H} onPinned={onPinned} />)}
        {overflow && (
          <button type="button" onClick={() => onMore(w)} style={{ height: LINK_H }}
            className="w-full flex items-center px-1.5 rounded font-semibold text-indigo-600 hover:bg-indigo-50 transition-colors">
            +{w.pages.length - shown.length} more
          </button>
        )}
      </div>
    </div>
  );
}

export default function Welcome() {
  const { user, hasPermission } = useAuth();
  const navigate = useNavigate();
  const { pins } = usePins();
  const { jobs } = useJobs();

  const workspaces = useMemo(() => buildWorkspaces(hasPermission), [hasPermission]);
  const allPages = useMemo(() => accessiblePages(hasPermission), [hasPermission]);

  // Pinned first (★), then recent ones not already pinned — one row.
  const quick = useMemo(() => {
    const pinned = pins.filter(p => allPages.has(p)).map(p => ({ ...allPages.get(p), pinned: true }));
    const recent = readRecent().filter(r => allPages.has(r.path) && !pins.includes(r.path)).slice(0, 8)
      .map(r => ({ ...allPages.get(r.path), at: r.at }));
    return { pinned, recent, all: [...pinned, ...recent] };
  }, [allPages, pins]);

  const fest = useMemo(() => currentFestival(), []);

  // ── Jump-to search ────────────────────────────────────────────
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef(null);
  const results = useMemo(() => searchPages(allPages, q, 8), [q, allPages]);
  useEffect(() => setActive(0), [q]);

  // "+N more" panel
  const [more, setMore] = useState(null);

  useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') setMore(null);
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

  // ── Fit-to-screen grid ────────────────────────────────────────
  const gridRef = useRef(null);
  const gridSize = useSize(gridRef);
  const fit = gridSize.w >= FIT_MIN_W;
  const shape = gridShape(workspaces.length, gridSize.w, gridSize.h);
  const cap = fit ? shape.cap : 5;
  const gridStyle = fit
    ? { gridTemplateColumns: `repeat(${shape.cols}, minmax(0, 1fr))`, alignContent: 'start', alignItems: 'start' }
    : { gridTemplateColumns: 'minmax(0, 1fr)' };

  // Pinned/recent row: exactly as many cards as the width holds — one row, never wrapped.
  const quickRef = useRef(null);
  const quickW = useSize(quickRef).w;
  const quickCols = quickW
    ? Math.max(1, Math.min(quick.all.length, Math.floor((quickW + GAP) / (RECENT_MIN_W + GAP))))
    : Math.min(quick.all.length, 4);

  const modCount = useCountUp(workspaces.length);
  const pageCount = useCountUp(allPages.size, 1200);

  // Bot mood follows the search box.
  const botMood = !q.trim() ? 'idle' : results.length ? 'found' : 'none';

  // ── Confetti ─────────────────────────────────────────────────
  const confettiRef = useRef(null);
  const burst = (x, y, n, p) => confettiRef.current?.burst(x, y, n, p);
  const pinBurst = e => burst(e.clientX, e.clientY, 14, 4);
  // One welcome burst per login session.
  useEffect(() => {
    let seen = false;
    try { seen = sessionStorage.getItem('home-welcomed') === '1'; sessionStorage.setItem('home-welcomed', '1'); } catch { /* ignore */ }
    if (seen) return undefined;
    const t = setTimeout(() => burst(window.innerWidth * 0.35, 90, fest ? 120 : 70, 10), 700);
    return () => clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Celebrate background jobs that finish while Home is open ──
  const [announce, setAnnounce] = useState(null);
  const lastJobStatus = useRef(null);
  useEffect(() => {
    const prev = lastJobStatus.current;
    const next = new Map((jobs || []).map(j => [`${j.kind}:${j.id}`, j]));
    lastJobStatus.current = next;
    if (!prev) return;                              // first snapshot: nothing "just" finished
    for (const [key, j] of next) {
      const before = prev.get(key)?.status;
      if (!before || !['running', 'queued', 'starting'].includes(before)) continue;
      if (j.status === 'done') {
        setAnnounce({ key: `${key}:done`, text: `${j.label} #${j.id} finished! 🎉` });
        burst(window.innerWidth / 2, 120, 110, 11);
      } else if (j.status === 'error') {
        setAnnounce({ key: `${key}:err`, text: `Uh-oh, ${j.label} #${j.id} failed 😟` });
      }
    }
  }, [jobs]); // eslint-disable-line react-hooks/exhaustive-deps

  const onHeroMove = e => {
    const r = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
    e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
  };

  const now = new Date();
  const hour = now.getHours();
  const night = hour >= 18 || hour < 6;
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const name = user?.full_name?.split(' ')[0] || user?.username || 'there';
  const dateStr = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const gradient = fest?.gradient || 'from-indigo-600 via-violet-600 to-indigo-700';

  return (
    <div className="home-calibri w-full max-w-[2000px] mx-auto flex flex-col gap-2 md:flex-1 md:min-h-0 md:overflow-hidden">

      {/* ── Hero — one compact strip ── */}
      {/* Not overflow-hidden itself: the search dropdown must spill out over the
          content below. Only the decorative layer is clipped to the rounded box. */}
      <section onMouseMove={onHeroMove}
        className={`home-rise home-hero relative z-30 shrink-0 rounded-xl bg-gradient-to-br ${gradient} text-white shadow-md`}>
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
          <div className="home-glow1 absolute -top-24 -right-16 w-72 h-72 rounded-full bg-white/10 blur-2xl" />
          <div className="home-glow2 absolute -bottom-32 left-1/3 w-80 h-80 rounded-full bg-violet-400/20 blur-3xl" />
          <div className="absolute inset-0 opacity-[0.07]"
               style={{ backgroundImage: 'radial-gradient(circle, #fff 1px, transparent 1px)', backgroundSize: '18px 18px' }} />
          <HeroScenery night={night} />
          <FestivalLayer fest={fest} />
          {/* spotlight that follows the cursor (--mx/--my set by onHeroMove) */}
          <div className="home-spot absolute inset-0" />
        </div>

        <div className="relative px-4 py-1.5 flex flex-col md:flex-row md:items-center gap-3">
          <div className="min-w-0 md:flex-1 flex items-center gap-3">
            <PlannerBot greeting={greeting} hello={fest?.greet} mood={botMood} onBurst={burst} announce={announce} />
            <div className="min-w-0 leading-tight">
              <h1 className="home-title font-bold tracking-tight truncate">{greeting}, {name} <span className="home-wave" aria-hidden>👋</span></h1>
              <p className="text-indigo-100 truncate">
                {fest && <b className="text-white">{fest.greet} · </b>}{dateStr} · What would you like to plan today?
              </p>
            </div>
          </div>

          {/* Search */}
          <div className="relative w-full md:max-w-md md:flex-1">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={inputRef}
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={onSearchKey}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={`Jump to any of your ${allPages.size} pages…`}
              className="w-full h-8 pl-9 pr-24 rounded-lg bg-white text-gray-800 placeholder-gray-400 shadow-md outline-none ring-0 focus:ring-4 focus:ring-white/30 focus:shadow-xl transition-shadow duration-200"
            />
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1 text-gray-400" title="Press / here, or Ctrl+K on any page">
              <kbd className="font-mono border border-gray-200 rounded px-1.5">/</kbd>
              <span>or</span>
              <kbd className="font-mono border border-gray-200 rounded px-1.5">Ctrl K</kbd>
            </span>

            {focused && q.trim() && (
              <div onMouseDown={e => e.preventDefault()} className="home-pop absolute z-40 top-full mt-1.5 w-full max-h-[60vh] overflow-y-auto bg-white rounded-lg shadow-2xl ring-1 ring-black/5 border border-gray-200 py-1">
                {results.length === 0 ? (
                  <p className="px-3 py-2.5 text-gray-400">No page matches “{q}”.</p>
                ) : results.map((p, i) => {
                  const Icon = p.icon || Compass;
                  return (
                    <div key={p.to} onMouseEnter={() => setActive(i)}
                      className={`group/row flex items-center gap-2.5 px-3 py-1.5 transition-colors duration-100 ${i === active ? 'bg-indigo-50' : ''}`}>
                      <Link to={p.to} className="flex-1 min-w-0 flex items-center gap-2.5">
                        <Icon size={13} className="text-indigo-500 shrink-0" />
                        <div className="min-w-0 flex-1 leading-tight">
                          <p className="font-semibold text-gray-800 truncate">{p.label}</p>
                          {p.trail.length > 0 && <p className="text-gray-400 truncate">{p.trail.join(' › ')}</p>}
                        </div>
                      </Link>
                      <PinStar path={p.to} size={11} onPinned={pinBurst} />
                      {i === active && <CornerDownLeft size={11} className="text-gray-400 shrink-0" />}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ── Today: week · month-end · jobs · last upload ── */}
      <TodayBar />

      {workspaces.length === 0 ? (
        /* ── No permissions at all ── */
        <div className="home-rise bg-white rounded-xl border border-gray-200 py-10 flex flex-col items-center justify-center text-center gap-1.5">
          <div className="w-9 h-9 bg-red-50 rounded-full flex items-center justify-center">
            <Lock size={15} className="text-red-400" />
          </div>
          <h2 className="font-bold text-gray-800">No modules assigned yet</h2>
          <p className="text-gray-400 max-w-sm">Your account is active but has no page permissions. Ask your administrator to assign a role.</p>
        </div>
      ) : (
        <>
          {/* ── My pages (pinned ★) + continue where you left off — one row ── */}
          {quick.all.length > 0 && (
            <section className="home-rise shrink-0" style={{ '--d': '80ms' }}>
              <h2 className="flex items-center gap-1.5 font-semibold uppercase tracking-wider text-gray-500 mb-1">
                {quick.pinned.length > 0
                  ? <><Star size={11} className="text-amber-400" fill="currentColor" /> My pages <span className="text-gray-300">·</span> <Clock size={11} /> Recent</>
                  : <><Clock size={11} /> Continue where you left off <span className="normal-case tracking-normal font-normal text-gray-400">· hover a page and click ☆ to pin it here</span></>}
              </h2>
              <div ref={quickRef} className="grid gap-2 py-0.5" style={{ gridTemplateColumns: `repeat(${quickCols}, minmax(0, 1fr))` }}>
                {quick.all.slice(0, quickCols).map((p, i) => {
                  const Icon = p.icon || Compass;
                  return (
                    <div key={p.to} style={{ '--d': `${120 + i * 50}ms` }} {...tiltHandlers(8)}
                      className={`home-rise home-tilt group group/row flex items-center gap-2 rounded-lg border px-2.5 py-1.5 hover:shadow-md ${p.pinned ? 'bg-amber-50/60 border-amber-200 hover:border-amber-300' : 'bg-white border-gray-200 hover:border-indigo-300'}`}>
                      <Link to={p.to} className="flex-1 min-w-0 flex items-center gap-2">
                        <div className={`home-icon home-icon-pop w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${p.pinned ? 'bg-amber-100 text-amber-600' : 'bg-indigo-50 text-indigo-600'}`}>
                          <Icon size={12} />
                        </div>
                        <div className="min-w-0 flex-1 leading-tight">
                          <p className="font-semibold text-gray-800 truncate">{p.label}</p>
                          <p className="text-gray-400 truncate">{p.trail[p.trail.length - 1] || 'Portal'}{p.at ? ` · ${timeAgo(p.at)}` : ' · pinned'}</p>
                        </div>
                      </Link>
                      <PinStar path={p.to} size={11} onPinned={pinBurst} />
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── Workspaces — sized to the remaining height ── */}
          <section className="home-rise relative flex flex-col md:flex-1 md:min-h-0" style={{ '--d': '160ms' }}>
            <div className="flex items-baseline justify-between mb-1 shrink-0">
              <h2 className="font-semibold uppercase tracking-wider text-gray-500">Your workspaces</h2>
              <span className="text-gray-400"><b className="text-indigo-500">{modCount}</b> modules · <b className="text-indigo-500">{pageCount}</b> pages</span>
            </div>
            <div ref={gridRef} className="grid gap-2 md:flex-1 md:min-h-0" style={gridStyle}>
              {workspaces.map((w, idx) => (
                <WorkspaceCard key={w.key} w={w} idx={idx} cap={cap} onMore={setMore} onPinned={pinBurst} />
              ))}
            </div>

            {/* "+N more" — the module's full page list, laid over the grid */}
            {more && (
              <div className="absolute inset-0 z-20 flex" onClick={() => setMore(null)}>
                <div onClick={e => e.stopPropagation()}
                     className="home-pop flex-1 flex flex-col min-h-0 bg-white rounded-xl border border-gray-200 shadow-2xl overflow-hidden">
                  <div className="flex items-center gap-2 px-3 py-1.5 border-b border-gray-100 shrink-0">
                    {more.eyebrow && <span className="font-semibold text-gray-400">{more.eyebrow} ›</span>}
                    <span className="font-bold text-gray-900">{more.label}</span>
                    <span className="text-gray-400">{more.pages.length} pages · ☆ to pin</span>
                    <button type="button" onClick={() => setMore(null)} title="Close (Esc)"
                      className="ml-auto w-6 h-6 rounded-md flex items-center justify-center text-gray-400 hover:bg-gray-100 hover:text-gray-700 transition-colors">
                      <X size={13} />
                    </button>
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto p-2" style={{ columnWidth: 200, columnGap: 12 }}>
                    {more.pages.map((p, j) => (
                      <div key={p.to} className="home-rise break-inside-avoid" style={{ '--d': `${Math.min(j, 40) * 12}ms` }}>
                        <PageRow p={p} eyebrow={more.eyebrow} height={20} onPinned={pinBurst} className="hover:bg-indigo-50" />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>
        </>
      )}
      <Confetti ref={confettiRef} />
    </div>
  );
}
