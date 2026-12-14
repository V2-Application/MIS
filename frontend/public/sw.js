/* V2 Ask - service worker. Registered by src/main.jsx in PRODUCTION BUILDS ONLY (the dev server
   serves unhashed modules with no-store; caching them would pin developers to stale code).

   What it does, and deliberately no more:
   - /api and /health are NEVER touched: every answer, login and refresh goes to the network.
   - Page loads (navigations): network first, so a deploy is picked up on the next open; the last
     good index.html is the fallback, so the installed app still opens offline and shows its
     "You are offline" state with the saved conversation instead of the browser's error page.
   - /assets/* (hashed, immutable): cache first.
   - Other same-origin static files (icons, fonts, manifest): stale-while-revalidate.
   Bump VERSION to drop every old cache on the next activation.
   v2 (14-Dec-2026): while a deploy is copying files a hashed asset can be missing for a moment, and
   the server answers a missing path with index.html (200). v1 cached that HTML under the .css / .js
   name forever ("Unable to preload CSS for /assets/Welcome-….css" until the cache was cleared).
   Now an asset is cached only when its body is really that type; v2 drops every v1 cache. */
const VERSION = 'v2';

/** A real asset, not the SPA's index.html answered for a path that is not there (yet). */
function isRealAsset(res, pathname) {
  if (!res.ok) return false;
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type.includes('text/html')) return false;
  if (pathname.endsWith('.css')) return type.includes('css');
  if (pathname.endsWith('.js')) return type.includes('javascript') || type.includes('ecmascript');
  return true;
}
const SHELL = `ask-shell-${VERSION}`;
const ASSETS = `ask-assets-${VERSION}`;
const ASSET_MAX = 80;   // hashed names change every deploy: keep the newest, drop the rest
const PRECACHE = ['/m', '/manifest.webmanifest', '/pwa/icon-192.png', '/pwa/icon-512.png', '/favicon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/health')) return;
  // Videos (tutorials) stream with range requests straight from the server - never into the app cache.
  if (url.pathname.startsWith('/tutorials/')) return;
  // The app's "is there a new version?" check (MobileAsk) must see the server, never this cache.
  if (req.cache === 'no-store' || url.searchParams.has('version-check')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put('/m', copy)); }
          return res;
        })
        .catch(() => caches.match('/m').then((r) => r || Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (isRealAsset(res, url.pathname)) {
          const copy = res.clone();
          caches.open(ASSETS).then((c) => c.put(req, copy).then(() => c.keys())
            .then((keys) => Promise.all(keys.slice(0, Math.max(0, keys.length - ASSET_MAX)).map((k) => c.delete(k)))));
        }
        return res;
      })),
    );
    return;
  }

  e.respondWith(
    caches.open(SHELL).then((c) => c.match(req).then((hit) => {
      const net = fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
      return hit || net;
    })),
  );
});
