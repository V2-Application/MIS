/* PM2 process list for the MIS server - the two processes from README.md "Start (two windows)",
   run in the background and restarted if they crash. mis-service still starts the ml-engine itself.

   Used by deploy/deploy.ps1. By hand (from the app folder):
     pm2 start deploy\ecosystem.config.js     pm2 ls     pm2 logs mis-service     pm2 restart all */
const path = require('path');

const ROOT = path.join(__dirname, '..');

module.exports = {
  apps: [
    {
      name: 'mis-service',
      cwd: path.join(ROOT, 'mis-service'),           // dotenv reads mis-service/.env from here
      script: 'src/index.js',
      node_args: '--max-old-space-size=8192',        // same as `npm start`
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      kill_timeout: 10000,
      time: true,
    },
    {
      name: 'mis-frontend',
      cwd: path.join(ROOT, 'frontend'),
      // `vite preview` = the serving half of `npm run serve`. The build is done by the deploy.
      script: 'node_modules/vite/bin/vite.js',
      args: 'preview',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      time: true,
    },
  ],
};
