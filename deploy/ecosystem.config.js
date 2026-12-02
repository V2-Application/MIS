/* PM2 process list for one MIS environment - the two processes from README.md "Start", run in the
   background and restarted if they crash. Since 02-Dec-2026 the backend is ONE Python process (the
   ml-engine, with the web API merged in); there is no Node service any more.

   MIS_ENV picks the environment (set by deploy/deploy.ps1; default prod):
     prod  -> PM2 names mis-service / mis-frontend          frontend port 5174
     dev   -> PM2 names mis-dev-service / mis-dev-frontend  frontend port 5175
   The PM2 name "mis-service" is kept so an existing PM2 setup restarts in place. The service port
   comes from that folder's ml-engine\.env (PORT, default 3101), and the frontend proxies /api to it.
   MIS_FRONTEND_PORT overrides the frontend port.

   By hand (from the app folder):
     prod:  pm2 start deploy\ecosystem.config.js
     dev:   $env:MIS_ENV='dev'; pm2 start deploy\ecosystem.config.js
     pm2 ls     pm2 logs mis-service     pm2 restart mis-dev-service */
const fs   = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENGINE = path.join(ROOT, 'ml-engine');
const ENV  = process.env.MIS_ENV === 'dev' ? 'dev' : 'prod';
const PREFIX = ENV === 'dev' ? 'mis-dev' : 'mis';
const FRONTEND_PORT = Number(process.env.MIS_FRONTEND_PORT) || (ENV === 'dev' ? 5175 : 5174);

function servicePort() {
  try {
    const m = fs.readFileSync(path.join(ENGINE, '.env'), 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (m) return Number(m[1]);
  } catch (_) { /* no .env yet */ }
  return 3101;
}

module.exports = {
  apps: [
    {
      name: `${PREFIX}-service`,
      cwd: ENGINE,                                    // app/main.py loads ml-engine/.env by path
      script: path.join(ENGINE, 'venv', 'Scripts', 'python.exe'),
      interpreter: 'none',
      // ONE process, no --workers: running dumps, the Dump Scheduler and its run guard live in memory.
      // --no-proxy-headers: the frontend proxy on this machine sends the browser's address in
      // X-Forwarded-For; uvicorn would otherwise make that the peer and app/local_only.py would refuse
      // every LAN user. The app reads X-Forwarded-For itself (audit rows, rate limits).
      args: `-m uvicorn app.main:app --host 127.0.0.1 --port ${servicePort()} --timeout-keep-alive 75 --no-proxy-headers`,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      kill_timeout: 10000,
      time: true,
    },
    {
      name: `${PREFIX}-frontend`,
      cwd: path.join(ROOT, 'frontend'),
      // `vite preview` = the serving half of `npm run serve`. The build is done by the deploy.
      script: 'node_modules/vite/bin/vite.js',
      args: `preview --port ${FRONTEND_PORT} --strictPort`,
      env: { VITE_BACKEND_URL: `http://localhost:${servicePort()}` },   // read by vite.config.js
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      time: true,
    },
  ],
};
