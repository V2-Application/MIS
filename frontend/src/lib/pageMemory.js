/* ── Page memory (user, 16-Nov-2026) ─────────────────────────────────────────
   A page remembers the viewer's own filters, sort and picks after they leave it,
   until they log out. Per user, in this browser (localStorage under pm:<user>:<page>);
   logout clears every pm: key (AuthContext). An admin's Save view only applies to a
   viewer who has nothing remembered yet — their own choices win.

   const mem = usePageMemory('dw:contribution');   // read once: the saved object, or null
   useRemember(mem.key, { sort, colFilters, … });  // write whenever it changes

   Reads and writes are wrapped: a private window, full storage or a corrupt value
   just means the page opens with its defaults. */
import { useEffect, useMemo, useRef } from 'react';
import { useAuth } from '../contexts/useAuth';

const PFX = 'pm:';

const read = key => {
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? JSON.parse(raw) : null;
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
};

/** The remembered state of `page` for the signed-in user: { key, saved }. `saved` is
 *  read once per mount (null when there is none), so a page can seed its useState. */
export function usePageMemory(page) {
  const { user } = useAuth();
  const who = user?.username || user?.id || 'anon';
  const key = `${PFX}${who}:${page}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const saved = useMemo(() => read(key), [key]);
  return { key, saved };
}

/** Writes `state` under `key` whenever it changes (debounced). `enabled` false holds the
 *  write back, e.g. until a page has finished restoring, so its defaults never overwrite
 *  what was remembered. */
export function useRemember(key, state, enabled = true) {
  const json = JSON.stringify(state);
  const t = useRef(null);
  useEffect(() => {
    if (!enabled || !key) return undefined;
    clearTimeout(t.current);
    t.current = setTimeout(() => {
      try { localStorage.setItem(key, json); } catch { /* not remembered */ }
    }, 250);
    return () => clearTimeout(t.current);
  }, [key, json, enabled]);
}

/** Forget every page's state (logout). */
export function clearPageMemory() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PFX)) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
  } catch { /* nothing to clear */ }
}
