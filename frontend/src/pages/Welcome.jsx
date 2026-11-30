import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Search, Lock, CornerDownLeft, Compass, LayoutGrid, Sparkles, ArrowRight } from 'lucide-react';
import PlannerBot from '../components/home/PlannerBot';
import HeroSilk from '../components/home/HeroSilk';
import FestivalLayer from '../components/home/FestivalLayer';
import TodayBar from '../components/home/TodayBar';
import Confetti from '../components/home/Confetti';
import StoreClock from '../components/home/StoreClock';
import CollectionCard, { PageRow, FOCUS } from '../components/home/CollectionCard';
import { Favourites, RecentlyViewed, SectionHead } from '../components/home/Shortlist';
import V2Mark from '../components/brand/V2Mark';
import GlassModal from '../components/hud/GlassModal';
import PinStar from '../components/PinStar';
import { useAuth } from '../contexts/useAuth';
import { useJobs } from '../contexts/useJobs';
import { GROUPS } from '../config/navTree';
import { gateOk, kids, pagesUnder, accessiblePages, searchPages } from '../lib/navPages';
import { readRecent } from '../lib/recentPages';
import { usePins } from '../lib/pins';
import { currentFestival } from '../lib/festivals';
import { useMotionPrefs } from '../lib/motionPrefs';
import * as sfx from '../lib/sfx';
import '../components/home/storefloor.css';

/* Home — the landing page for every role, styled like a fashion storefront home page.
 *
 * Nothing here is hand-listed: departments (modules), search, favourites (pins) and recently viewed
 * (recents) are all derived from the nav tree filtered by the user's permissions, so a
 * planner, a viewer and an admin each see exactly their own map of the portal, and a page
 * added to the menu shows up here automatically. The look continues the sign-in
 * page's V2 Retail brand look; styles live in components/home/storefloor.css. */

/** Department tiles: one per top-level section. A big section (Snowflake) is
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

/** Counts a number up from 0 on first render (instant when motion is off). */
function useCountUp(target, motionOK, ms = 900) {
  const [v, setV] = useState(motionOK ? 0 : target);
  useEffect(() => {
    if (!motionOK) { setV(target); return undefined; }
    let raf = 0;
    const t0 = performance.now();
    const tick = t => {
      const k = Math.min(1, (t - t0) / ms);
      setV(Math.round(target * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms, motionOK]);
  return v;
}

/** A small figure under the banner clock: number over a Jost caps label. */
function Figure({ label, value }) {
  return (
    <div className="hm-fig flex-1 px-3 first:pl-0">
      <p className="hm-num font-display text-2xl font-light leading-none text-content">{value}</p>
      <p className="mt-1 font-hud text-[10px] font-medium uppercase tracking-[0.2em] text-content-muted">{label}</p>
    </div>
  );
}

export default function Welcome() {
  const { user, hasPermission } = useAuth();
  const navigate = useNavigate();
  const { pins } = usePins();
  const { jobs } = useJobs();
  const { motionOK } = useMotionPrefs();
  const { soundOn } = sfx.useSound();

  const workspaces = useMemo(() => buildWorkspaces(hasPermission), [hasPermission]);
  const allPages = useMemo(() => accessiblePages(hasPermission), [hasPermission]);

  // Pinned (favourites), then recent ones not already pinned (recently viewed).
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
  const lastMore = useRef(null);            // keeps the list on screen while the dialog closes
  if (more) lastMore.current = more;
  const moreList = more || lastMore.current;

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

  // Soft tick when a department is opened — only if the viewer has sound on.
  const onLaunch = () => { if (soundOn) { sfx.unlock(); sfx.uiClick(); } };

  const modCount = useCountUp(workspaces.length, motionOK);
  const pageCount = useCountUp(allPages.size, motionOK, 1200);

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

  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const name = user?.full_name?.split(' ')[0] || user?.username || 'there';
  const showResults = focused && q.trim();


  return (
    <div className={`hm-root w-full max-w-[2000px] mx-auto flex flex-col gap-6 pb-6 ${motionOK ? 'hm-motion' : ''}`}>

      {/* ── Campaign banner ── */}
      {/* Not overflow-hidden itself: the search dropdown must spill out over the content
          below. Only the decorative layer is clipped to the rounded box. */}
      <section className="hm-hero hm-rise relative z-30 shrink-0" aria-labelledby="hm-greeting">
        <div className="hm-hero-decor">
          <HeroSilk />
          {fest && (
            <>
              <div className={`absolute inset-x-0 top-0 h-1 bg-gradient-to-r ${fest.gradient}`} />
              <div className="absolute inset-x-0 top-0 h-20 opacity-60"><FestivalLayer fest={fest} /></div>
            </>
          )}
        </div>

        <div className="relative grid gap-6 px-5 py-6 md:px-8 md:py-8 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-end xl:gap-10">
          <div className="min-w-0">
            <p className="hm-rise flex flex-wrap items-center gap-2 font-hud text-[11px] font-medium uppercase tracking-[0.32em] text-content-secondary" style={{ '--d': '80ms' }}>
              <V2Mark size={16} title="" />
              <span className="text-brand">V2 MIS</span>
              <span aria-hidden="true" className="text-neon-cyan">·</span>
              <span>{fest ? fest.greet : 'Value & Variety'}</span>
            </p>

            <div className="hm-rise mt-4 flex items-center gap-4" style={{ '--d': '140ms' }}>
              <div className="hm-bot shrink-0 p-1.5">
                <PlannerBot greeting={greeting} hello={fest?.greet} mood={botMood} onBurst={burst} announce={announce} />
              </div>
              <div className="min-w-0">
                <h1 id="hm-greeting" className="hm-hello text-[1.75rem] leading-[1.1] text-content sm:text-4xl md:text-5xl">
                  {greeting}, <span className="fx-editorial">{name}</span>
                </h1>
                <p className="mt-2 text-sm text-content-secondary md:text-[15px]">Pick a department, or search for any page you can open.</p>
              </div>
            </div>

            {/* Search */}
            <div className="hm-rise relative mt-6 max-w-2xl" style={{ '--d': '200ms' }}>
              <label htmlFor="hm-search" className="sr-only">What are you looking for today?</label>
              <div className="hm-search relative flex h-14 items-center rounded-full">
                <Search size={19} strokeWidth={1.75} aria-hidden="true" className="pointer-events-none absolute left-5 text-content-secondary" />
                <input
                  id="hm-search"
                  ref={inputRef}
                  value={q}
                  onChange={e => setQ(e.target.value)}
                  onKeyDown={onSearchKey}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  placeholder="Search reports, stores, pages…"
                  autoComplete="off"
                  aria-controls="hm-search-results"
                  aria-expanded={!!showResults}
                  className="h-full w-full rounded-full bg-transparent pl-12 pr-14 text-base text-content placeholder:text-content-muted focus:outline-none sm:pr-44"
                />
                <span className="pointer-events-none absolute right-2 flex items-center gap-2" title="Press / here, or Ctrl+K on any page">
                  <span className="hidden items-center gap-1 font-hud text-xs text-content-muted sm:flex">
                    <kbd className="rounded-sm border border-line-strong px-1.5 font-mono">/</kbd>
                    <span>or</span>
                    <kbd className="rounded-sm border border-line-strong px-1.5 font-mono">Ctrl K</kbd>
                  </span>
                  <span className="hm-search-go" aria-hidden="true"><ArrowRight size={17} /></span>
                </span>
              </div>
              <p className="mt-2 pl-5 font-hud text-[11px] uppercase tracking-[0.18em] text-content-muted">
                {allPages.size} pages you can open
              </p>

              {showResults && (
                <div id="hm-search-results" onMouseDown={e => e.preventDefault()}
                  className="hm-results absolute z-40 top-[3.75rem] w-full max-h-[60vh] overflow-y-auto py-1.5 animate-pop-in">
                  {results.length === 0 ? (
                    <p className="px-4 py-3 text-sm text-content-muted">No page matches “{q}”.</p>
                  ) : results.map((p, i) => {
                    const Icon = p.icon || Compass;
                    return (
                      <div key={p.to} onMouseEnter={() => setActive(i)}
                        className={`group/row flex items-center gap-2.5 border-l-2 px-4 py-2 transition-colors duration-100 ${i === active ? 'border-brand bg-brand-soft/70' : 'border-transparent'}`}>
                        <Link to={p.to} className={`flex min-w-0 flex-1 items-center gap-3 rounded-sm ${FOCUS}`}>
                          <Icon size={15} aria-hidden="true" className="shrink-0 text-brand" />
                          <div className="min-w-0 flex-1 leading-tight">
                            <p className="truncate text-sm font-semibold text-content">{p.label}</p>
                            {p.trail.length > 0 && <p className="truncate font-hud text-[10px] uppercase tracking-[0.16em] text-content-muted">{p.trail.join(' › ')}</p>}
                          </div>
                        </Link>
                        <PinStar path={p.to} size={12} onPinned={pinBurst} />
                        {i === active && <CornerDownLeft size={12} aria-hidden="true" className="shrink-0 text-content-muted" />}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Clock + counters */}
          <div className="hm-rise flex flex-col gap-4" style={{ '--d': '260ms' }}>
            <StoreClock />
            <hr className="hm-rule" />
            <div className="flex">
              <Figure label="Departments" value={modCount} />
              <Figure label="Pages" value={pageCount} />
              <Figure label="Pinned" value={quick.pinned.length} />
            </div>
          </div>
        </div>
      </section>

      {/* ── Today at a glance: week · data feed · month-end · events · jobs · last upload ── */}
      <section className="hm-rise" style={{ '--d': '120ms' }} aria-labelledby="hm-today">
        <SectionHead id="hm-today" icon={Sparkles} title="Today at a glance" />
        <TodayBar />
      </section>

      {workspaces.length === 0 ? (
        /* ── No permissions at all ── */
        <div className="hm-panel hm-rise flex flex-col items-center justify-center gap-2 py-10 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-danger/10">
            <Lock size={16} aria-hidden="true" className="text-danger" />
          </div>
          <h2 className="hud-title">No modules assigned yet</h2>
          <p className="max-w-sm text-sm text-content-muted">Your account is active but has no page permissions. Ask your administrator to assign a role.</p>
        </div>
      ) : (
        <>
          {/* ── Shortlist (favourites) ── */}
          <Favourites pages={quick.pinned} onPinned={pinBurst} />

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
            {/* ── Departments ── */}
            <section aria-labelledby="hm-departments" className="min-w-0">
              <SectionHead id="hm-departments" icon={LayoutGrid} title="Departments" aside="shop by collection"
                meta={`${workspaces.length} module${workspaces.length === 1 ? '' : 's'} · ${allPages.size} pages`} />
              <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                {workspaces.map((w, idx) => (
                  <CollectionCard key={w.key} w={w} idx={idx} onMore={setMore} onPinned={pinBurst} onLaunch={onLaunch} />
                ))}
              </ul>
            </section>

            {/* ── Recently viewed ── */}
            <div className="min-w-0 lg:sticky lg:top-4">
              <RecentlyViewed pages={quick.recent} onPinned={pinBurst} />
            </div>
          </div>
        </>
      )}

      {/* "+N more" — the department's full page list */}
      <GlassModal open={!!more} onClose={() => setMore(null)} size="xl"
        title={moreList ? `${moreList.eyebrow ? `${moreList.eyebrow} › ` : ''}${moreList.label}` : ''}
        description={moreList ? `${moreList.pages.length} pages · ☆ to pin` : ''}>
        {moreList && (
          <ul className="max-h-[60vh] overflow-y-auto" style={{ columnWidth: 220, columnGap: 16 }}>
            {moreList.pages.map(p => (
              <PageRow key={p.to} p={p} eyebrow={moreList.eyebrow} onPinned={pinBurst} className="break-inside-avoid" />
            ))}
          </ul>
        )}
      </GlassModal>
      <Confetti ref={confettiRef} />
    </div>
  );
}
