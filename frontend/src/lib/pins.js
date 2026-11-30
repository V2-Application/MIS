import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { getTablePrefs, saveTablePrefs } from '../services/api';
import { useAuth } from '../contexts/useAuth';

/* Pinned pages ("My pages"), saved per USER on the server — the same
 * USER_TABLE_PREFS row store the sidebar uses for its order — so pins follow a
 * person to any machine. One module-level copy is shared by every component
 * that calls usePins (Home, the Ctrl+K palette), so a pin added in one shows in
 * the other at once. */

const PREF_ID = 'home_pins';
const MAX_PINS = 24;

let cache = null;       // string[] of paths
let cacheUser = null;   // whose pins `cache` holds
let loading = null;
const subs = new Set();
const notify = () => subs.forEach(f => f());

function load(userId) {
  if (cacheUser === userId && (cache || loading)) return;
  cacheUser = userId;
  cache = null;
  loading = getTablePrefs(PREF_ID)
    .then(r => { const v = r.data?.col_order; if (cacheUser === userId) cache = Array.isArray(v) ? v : []; })
    .catch(() => { if (cacheUser === userId) cache = []; })
    .finally(() => { loading = null; notify(); });
}

export function usePins() {
  const { user } = useAuth();
  const [, force] = useState(0);
  useEffect(() => {
    const f = () => force(x => x + 1);
    subs.add(f);
    if (user?.id != null) load(user.id);
    return () => { subs.delete(f); };
  }, [user?.id]);

  const pins = cacheUser === user?.id && cache ? cache : [];
  const isPinned = path => pins.includes(path);
  const toggle = path => {
    const was = pins.includes(path);
    const next = was ? pins.filter(p => p !== path) : [...pins, path].slice(-MAX_PINS);
    cache = next;
    notify();
    saveTablePrefs(PREF_ID, { col_order: next })
      .catch(() => { cache = pins; notify(); toast.error('Could not save your pin — try again'); });
    return !was;
  };
  return { pins, isPinned, toggle };
}
