/**
 * Pages the user opened recently, newest first — kept per browser in
 * localStorage so Home can offer "Continue where you left off".
 *
 * Only paths are stored; Home maps them back to labels through the nav tree
 * and drops anything the user can no longer open, so a revoked permission
 * never resurfaces here.
 */
const KEY = 'recent-pages';
const MAX = 12;

export function recordVisit(path) {
  if (!path || path === '/' || path === '/login') return;
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]').filter(p => p.path !== path);
    list.unshift({ path, at: Date.now() });
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
  } catch { /* storage blocked — recents are a convenience only */ }
}

export function readRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
