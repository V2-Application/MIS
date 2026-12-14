import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';

/* HTTPS for the LAN address (03-Dec-2026): https://192.168.149.119:5174. `vite preview` serves https
   when the certificate made by deploy/tls/make-lan-cert.py exists on THIS machine
   (C:\ProgramData\V2MIS\tls, or MIS_TLS_DIR); anywhere else it stays plain http as before.
   Office PCs trust it once they trust V2-MIS-Root-CA.crt (deploy/tls/README.md). */
const TLS_DIR = process.env.MIS_TLS_DIR || 'C:\\ProgramData\\V2MIS\\tls';
const lanHttps = () => {
  const cert = path.join(TLS_DIR, 'mis-lan.crt');
  const key = path.join(TLS_DIR, 'mis-lan.key');
  try {
    return fs.existsSync(cert) && fs.existsSync(key)
      ? { cert: fs.readFileSync(cert), key: fs.readFileSync(key) }
      : undefined;
  } catch { return undefined; }     // unreadable (not elevated): plain http rather than no server
};

// Straight to the ml-engine (the whole backend since 02-Dec-2026): there is no api-gateway in the MIS app (removed 30-Nov-2026).
// When this build was made - shown as the version in the mobile Ask app's menu (import.meta.env.VITE_BUILT_AT).
process.env.VITE_BUILT_AT = process.env.VITE_BUILT_AT || new Date().toISOString();
const BACKEND = process.env.VITE_BACKEND_URL || 'http://localhost:3101';
const proxyRoutes = {
  '/api': {
    target: BACKEND,
    changeOrigin: true,
    // Pass the browser's address on as X-Forwarded-For / -Proto. The ml-engine trusts those from
    // loopback only, which gives its rate limits and audit log the real client instead of
    // 127.0.0.1 for everyone, and lets it mark the refresh cookie Secure behind https.
    xfwd: true,
    // WebSocket upgrades too: the Ask Voice Call (/api/saleplan/ceo/voice/ws, 07-Dec-2026).
    ws: true,
    proxyTimeout: 3_600_000,
    timeout: 3_600_000,
  },
  '/health':   { target: BACKEND, changeOrigin: true },
};

/* ── Production headers (VAPT, 30-Nov-2026) ───────────────────────────────────────────────
   Applied by `vite preview`, i.e. `npm run serve` - the production server. Not applied to the dev
   server, whose React-refresh preamble is an inline script a strict CSP would block.
   The app loads nothing from another origin (no CDN, no web fonts), so 'self' covers it all.
   data:/blob: images are the chart snapshots (html-to-image) and downloads. */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",   // React style={{}} props and the Tailwind build
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // microphone=(self): the Ask assistant's voice input (push to talk on /m, the mic in the desktop
  // panel) needs it - `microphone=()` switched the mic off for the whole site. This origin only;
  // no frame or other site may use it, and camera / location / payment stay off.
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
};

/** Security headers on every preview response, plus the right caching for a hashed build:
 *  /assets/* never changes under its name (cache a year), index.html must always revalidate
 *  so a deploy is picked up on the next load. */
const productionHeaders = () => ({
  name: 'mis-production-headers',
  configurePreviewServer(server) {
    server.middlewares.use((req, res, next) => {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      const path = (req.url || '').split('?')[0];
      // V2Pulse module (09-Dec-2026): ONLY the V2Pulse explorer page (/v2pulse-mis/index.html, opened by
      // /v2pulse/mis/*) may be framed, and only by this same site. Every other page keeps DENY / 'none'.
      if (path === '/v2pulse-mis/index.html') {
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Content-Security-Policy', CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
      }
      if (!path.startsWith('/api') && !path.startsWith('/health')) {
        res.setHeader('Cache-Control', path.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache');
      }
      next();
    });
  },
});

/* Fit-to-screen (src/lib/uiZoom.js): the page may be CSS-zoomed on laptops, which shrinks vh / vw.
   postcss.config.js fixes them in CSS; this fixes inline styles such as style={{ maxHeight: '62vh' }}
   by dividing by --uiz. Strings holding '[' are Tailwind class lists and are left alone (their
   arbitrary values are fixed in the CSS Tailwind generates). */
const VIEW_UNIT = /(-?\d*\.?\d+)((?:d|s|l)?v[hw])\b/g;
const inlineViewUnits = () => ({
  name: 'inline-view-units',
  enforce: 'pre',
  transform(code, id) {
    if (!/[\\/]src[\\/].*\.(jsx?|tsx?)$/.test(id) || !/\dv[hw]\b/.test(code)) return null;
    let changed = false;
    const out = code.replace(/(['"])((?:(?!\1)[^\\\n])*)\1/g, (m, q, body) => {
      if (body.includes('[') || body.includes('--uiz') || !/\d(?:d|s|l)?v[hw]\b/.test(body)) return m;
      changed = true;
      return q + body.replace(VIEW_UNIT, 'calc($1$2 / var(--uiz, 1))') + q;
    });
    return changed ? { code: out, map: null } : null;
  },
});

export default defineConfig({
  plugins: [inlineViewUnits(), react(), productionHeaders()],
  server: {
    port: 5174,
    host: true,
    proxy: proxyRoutes,
    /* HMR (live auto-reload) is OFF by default.

       Vite holds a websocket to every open tab, so every save of a frontend source file pushed
       an update into those tabs while someone was mid-task. It is rarely a clean hot-swap:
       modules like services/api.js, config/navTree.jsx and config/permissionTree.js export
       constants and functions rather than React components, so react-refresh cannot treat them
       as a refresh boundary - the update bubbles up to App.jsx, which remounts, and every page
       below it loses its state. Set VITE_HMR=1 to get live reload back for a session. */
    hmr: process.env.VITE_HMR === '1' || process.env.VITE_HMR === 'true',
    /* THE DEV SERVER IS FOR DEVELOPMENT ONLY (30-Nov-2026). Production used to be served by
       `npm run dev` through Cloudflare: unminified modules, React's dev build, one request per
       source file and no-store on all of them. Measured on the login page: Lighthouse mobile
       55 (LCP 25.5 s) against 99 (LCP 2.0 s) for the built app. Production is `npm run serve`.
       no-store stays here so a developer never runs a stale unhashed module. */
    headers: { 'Cache-Control': 'no-store' },
  },
  preview: {
    port: 5174,
    host: true,     // LAN + Cloudflare reach the production server on this port
    https: lanHttps(),
    /* Which Host headers this server will answer to. A leading dot is Vite's "this domain and any
       subdomain": production is https://v2pulse.v2retail.net. IP addresses (the LAN,
       http://192.168.149.119:5174) and localhost are always allowed by Vite. forecasthub.v2retail.com
       and the rest of v2retail.com were removed 03-Dec-2026. VITE_ALLOWED_HOSTS overrides this. */
    allowedHosts: (process.env.VITE_ALLOWED_HOSTS || '.v2retail.net')
      .split(',').map(h => h.trim()).filter(Boolean),
    proxy: proxyRoutes,
    // Explicitly empty: without it `vite preview` inherits server.headers (the dev no-store above),
    // which would override the per-path caching that productionHeaders() sets.
    headers: {},
  },
});
