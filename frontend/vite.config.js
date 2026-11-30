import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxyRoutes = {
  '/api': {
    target: 'http://localhost:3100',
    changeOrigin: true,
    proxyTimeout: 3_600_000,
    timeout: 3_600_000,
  },
  '/sysinfo':  { target: 'http://localhost:3100', changeOrigin: true },
  '/health':   { target: 'http://localhost:3100', changeOrigin: true },
  '/services': { target: 'http://localhost:3100', changeOrigin: true },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    host: true,
    proxy: proxyRoutes,
    /* HMR (live auto-reload) is OFF by default.

       This dev server is what people actually USE — locally on :5173 and, through
       Cloudflare, on dfs.v2retail.net (deploy.ps1 starts the frontend with
       `npm run dev`). Vite holds a websocket to every open tab, so every save of a
       frontend source file pushed an update into those tabs while someone was mid-task.

       It is rarely a clean hot-swap. Modules like services/api.js, config/navTree.jsx
       and config/permissionTree.js export constants and functions rather than React
       components, so react-refresh cannot treat them as a refresh boundary: the update
       is invalidated and bubbles up to App.jsx, which remounts. Every page below it
       loses its state — a half-filled Role Management permission matrix snaps back to
       the last saved values, as does any other in-progress form.

       With hmr:false the tab no longer listens: nothing changes under you, and you pick
       up new code with an ordinary browser refresh. Set VITE_HMR=1 to get live reload
       back for a session where you want it. */
    hmr: process.env.VITE_HMR === '1' || process.env.VITE_HMR === 'true',
    // Production (dfs.v2retail.net) serves this DEV server through Cloudflare — see
    // deploy.ps1, which starts the frontend with `npm run dev`. Without an explicit
    // directive the raw ES modules under /src/* were being handed out with
    // `Cache-Control: max-age=14400`, so after a deploy a browser could hold a 4-hour-old
    // api.js while fetching a fresh page module. That is a HARD failure, not a stale
    // render: the pair no longer agrees, e.g.
    //   "The requested module '/src/services/api.js' does not provide an export named
    //    'countSfMonthSubLevelPlan'" (SfSubLevelPlan.jsx:10)
    // even though both sides shipped in the SAME commit. no-store keeps unhashed dev
    // modules out of every cache; a real build (hashed filenames) would not need this.
    headers: { 'Cache-Control': 'no-store' },
  },
  preview: {
    port: 5174,
    host: true,     // same network exposure for production preview
    /* Which Host headers this server will answer to. DERIVED, not a baked hostname: a
       leading dot is Vite's "this domain and any subdomain", so dfs.v2retail.net,
       forecasthub.v2retail.com and whatever goes up next all work with no edit here.
       VITE_ALLOWED_HOSTS overrides it for a deployment on another domain. */
    allowedHosts: (process.env.VITE_ALLOWED_HOSTS || '.v2retail.net,.v2retail.com')
      .split(',').map(h => h.trim()).filter(Boolean),
    proxy: proxyRoutes,
  },
});
