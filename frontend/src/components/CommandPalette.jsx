import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, Compass, CornerDownLeft, Star, Clock } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { accessiblePages, searchPages } from '../lib/navPages';
import { readRecent } from '../lib/recentPages';
import { usePins } from '../lib/pins';
import PinStar from './PinStar';
import { useMotionPrefs } from '../lib/motionPrefs';

/* Keyboard hint chip (HUD style). */
const KBD = 'inline-flex items-center rounded border border-line bg-card px-1.5 py-px font-mono text-[10px] normal-case tracking-normal text-content-secondary shadow-[inset_0_-1px_0_rgb(var(--c-border-strong)/0.8)]';

/* Global "jump to any page" palette — Ctrl+K / ⌘K from anywhere in the app.
 * Mounted once in the app shell. Other code can open it with
 *   window.dispatchEvent(new Event('open-command-palette'))
 * Empty query → your pinned pages, then recent ones; typing → search over
 * every page you are allowed to open (same list the sidebar shows). */

export function openCommandPalette() { window.dispatchEvent(new Event('open-command-palette')); }

export default function CommandPalette() {
  const { user, hasPermission } = useAuth();
  const navigate = useNavigate();
  const { pins } = usePins();
  const { motionOK } = useMotionPrefs();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    const onKey = e => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(o => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('open-command-palette', onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('open-command-palette', onOpen); };
  }, []);

  useEffect(() => {
    if (open) { setQ(''); setActive(0); requestAnimationFrame(() => inputRef.current?.focus()); }
  }, [open]);

  const pages = useMemo(() => (user ? accessiblePages(hasPermission) : new Map()), [user, hasPermission]);

  const sections = useMemo(() => {
    if (!open) return [];
    if (q.trim()) return [{ title: null, icon: null, items: searchPages(pages, q, 12) }];
    const pinned = pins.filter(p => pages.has(p)).map(p => pages.get(p));
    const recent = readRecent().map(r => r.path).filter(p => pages.has(p) && !pins.includes(p)).slice(0, 8).map(p => pages.get(p));
    return [
      pinned.length && { title: 'Pinned', icon: Star, items: pinned },
      recent.length && { title: 'Recent', icon: Clock, items: recent },
    ].filter(Boolean);
  }, [open, q, pages, pins]);
  const flat = sections.flatMap(s => s.items);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open || !user) return null;

  const go = p => { setOpen(false); navigate(p.to); };
  const onKey = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, flat.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && flat[active]) go(flat[active]);
    else if (e.key === 'Escape') setOpen(false);
  };

  let idx = -1;
  return (
    <div className={`app-overlay fixed inset-0 z-palette flex items-start justify-center pt-[12vh] px-4 bg-[rgb(22_18_16/0.42)] backdrop-blur-[3px] dark:bg-black/60 ${motionOK ? 'cmdk-fade' : ''}`}
         onMouseDown={() => setOpen(false)}>
      <div onMouseDown={e => e.stopPropagation()}
           className={`${motionOK ? 'cmdk-pop' : ''} relative w-full max-w-xl overflow-hidden rounded-xl border border-line bg-card shadow-glow-3`}>
        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-[#E31E25]" />
        <div className="flex items-center justify-between gap-2 px-5 pt-3">
          <span className="flex items-baseline gap-1.5"><span className="font-display text-[10px] font-semibold uppercase tracking-[0.24em] text-brand">Command</span><span className="fx-editorial text-[12px] text-content-secondary">find any page</span></span>
          <span className="font-hud text-[10px] font-medium uppercase tracking-[0.16em] text-content-muted">{pages.size} pages</span>
        </div>
        <div className="flex items-center gap-2.5 px-5">
          <Search size={16} className="text-brand shrink-0" />
          <input ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey}
            placeholder={`Jump to any of your ${pages.size} pages…`}
            className="flex-1 h-12 bg-transparent outline-none text-[14px] text-content placeholder:text-content-muted" />
          <kbd className={KBD}>Esc</kbd>
        </div>
        <hr className="hud-divider" />
        <div ref={listRef} className="max-h-[55vh] overflow-y-auto py-1">
          {flat.length === 0 && (
            <p className="px-4 py-6 text-center text-[12px] text-content-muted">
              {q.trim() ? `No page matches “${q}”.` : 'Start typing to search. Pin pages with ☆ to keep them here.'}
            </p>
          )}
          {sections.map(sec => (
            <div key={sec.title || 'results'}>
              {sec.title && (
                <p className="flex items-center gap-1.5 px-5 pt-2.5 pb-1 font-hud text-[10px] font-medium uppercase tracking-[0.2em] text-content-muted">
                  <sec.icon size={10} /> {sec.title}
                </p>
              )}
              {sec.items.map(p => {
                idx += 1;
                const i = idx;
                const Icon = p.icon || Compass;
                const on = i === active;
                return (
                  <div key={p.to} data-idx={i} onMouseEnter={() => setActive(i)} onClick={() => go(p)}
                    className={`group/row relative flex items-center gap-2.5 px-5 py-1.5 cursor-pointer border-l-2 transition-colors duration-fast ${on ? 'border-[#E31E25] bg-brand-soft/70' : 'border-transparent'}`}>
                    <Icon size={14} className={`shrink-0 ${on ? 'text-brand' : 'text-content-muted'}`} />
                    <div className="min-w-0 flex-1 leading-tight">
                      <p className={`text-[13px] font-medium truncate ${on ? 'text-brand' : 'text-content'}`}>{p.label}</p>
                      {p.trail.length > 0 && <p className="text-[11px] text-content-muted truncate">{p.trail.join(' › ')}</p>}
                    </div>
                    <PinStar path={p.to} size={12} />
                    {on && <CornerDownLeft size={12} className="text-brand shrink-0" />}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3 px-5 py-2 border-t border-line bg-subtle font-hud text-[10.5px] font-medium uppercase tracking-[0.12em] text-content-muted">
          <span className="flex items-center gap-1"><kbd className={KBD}>↑↓</kbd> move</span>
          <span className="flex items-center gap-1"><kbd className={KBD}>↵</kbd> open</span>
          <span>☆ pin</span>
          <span className="ml-auto flex items-center gap-1"><kbd className={KBD}>Ctrl K</kbd> anywhere</span>
        </div>
      </div>
    </div>
  );
}
