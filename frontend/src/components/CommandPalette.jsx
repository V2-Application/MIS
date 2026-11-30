import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, Compass, CornerDownLeft, Star, Clock } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { accessiblePages, searchPages } from '../lib/navPages';
import { readRecent } from '../lib/recentPages';
import { usePins } from '../lib/pins';
import PinStar from './PinStar';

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
    <div className="app-overlay fixed inset-0 z-[80] flex items-start justify-center pt-[12vh] px-4 bg-black/40 backdrop-blur-[2px] cmdk-fade"
         onMouseDown={() => setOpen(false)}>
      <div onMouseDown={e => e.stopPropagation()}
           className="cmdk-pop w-full max-w-xl bg-white rounded-xl shadow-2xl border border-gray-200 overflow-hidden">
        <div className="flex items-center gap-2.5 px-3.5 border-b border-gray-100">
          <Search size={15} className="text-gray-400 shrink-0" />
          <input ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey}
            placeholder={`Jump to any of your ${pages.size} pages…`}
            className="flex-1 h-11 bg-transparent outline-none text-[13px] text-gray-800 placeholder-gray-400" />
          <kbd className="text-[10px] font-mono text-gray-400 border border-gray-200 rounded px-1.5 py-0.5">Esc</kbd>
        </div>
        <div ref={listRef} className="max-h-[55vh] overflow-y-auto py-1">
          {flat.length === 0 && (
            <p className="px-4 py-6 text-center text-[12px] text-gray-400">
              {q.trim() ? `No page matches “${q}”.` : 'Start typing to search. Pin pages with ☆ to keep them here.'}
            </p>
          )}
          {sections.map(sec => (
            <div key={sec.title || 'results'}>
              {sec.title && (
                <p className="flex items-center gap-1.5 px-4 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
                  <sec.icon size={10} /> {sec.title}
                </p>
              )}
              {sec.items.map(p => {
                idx += 1;
                const i = idx;
                const Icon = p.icon || Compass;
                return (
                  <div key={p.to} data-idx={i} onMouseEnter={() => setActive(i)} onClick={() => go(p)}
                    className={`group/row flex items-center gap-2.5 px-4 py-1.5 cursor-pointer ${i === active ? 'bg-indigo-50' : ''}`}>
                    <Icon size={14} className="text-indigo-500 shrink-0" />
                    <div className="min-w-0 flex-1 leading-tight">
                      <p className="text-[13px] font-medium text-gray-800 truncate">{p.label}</p>
                      {p.trail.length > 0 && <p className="text-[11px] text-gray-400 truncate">{p.trail.join(' › ')}</p>}
                    </div>
                    <PinStar path={p.to} size={12} />
                    {i === active && <CornerDownLeft size={12} className="text-gray-400 shrink-0" />}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3 px-4 py-1.5 border-t border-gray-100 text-[10px] text-gray-400">
          <span><kbd className="font-mono">↑↓</kbd> move</span>
          <span><kbd className="font-mono">↵</kbd> open</span>
          <span>☆ pin</span>
          <span className="ml-auto"><kbd className="font-mono">Ctrl K</kbd> anywhere</span>
        </div>
      </div>
    </div>
  );
}
