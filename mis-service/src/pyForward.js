'use strict';
/* ============================================================================
   pyForward.js — forward the /api prefixes already moved to Python (ml-engine)
   ----------------------------------------------------------------------------
   The Node -> Python merge (02-Dec-2026) moves mis-service one module at a time. Until it is
   finished this service stays the front door on :3101: CORS, CSP, rate limits and the request
   log still run here, and a request for a moved prefix is then streamed, unchanged, to the
   same path on the ml-engine. Python re-verifies the token itself, so this is plumbing, not a
   security boundary. Streaming (not buffering) keeps uploads and downloads working at any size.

   When the last module moves, Python takes :3101 and this file goes with the rest of Node.
   ============================================================================ */
const http = require('http');

// Order does not matter: every prefix is matched on a segment boundary.
const PY_API_PREFIXES = [
  '/api/prefs/table', '/api/prefs/col-presets', '/api/prefs/view',
  '/api/home', '/api/upload',
  // stage 2
  '/api/mis-fest-split', '/api/mis-disp-vs-sale', '/api/aks-plan-store-live',
  '/api/aks-plan360',                 // Plan Live 360 + RxL Summary
  // stage 3b: exports, ARS allocation reads, gap reports, template downloads
  '/api/saleplan/sf-bin-export', '/api/saleplan/sf-prod-master-export', '/api/saleplan/sf-vert-inv-art-export',
  '/api/saleplan/sf-inv-report-export', '/api/saleplan/sf-alloc-export', '/api/saleplan/sf-var-kpi-export',
  '/api/saleplan/sf-mis-export', '/api/saleplan/sf-mis-gen-export', '/api/saleplan/sf-mis-trend-export',
  '/api/saleplan/sf-day-trend-export', '/api/saleplan/sf-var-po-export', '/api/saleplan/sf-var-po-pend-export',
  '/api/saleplan/sf-tna-export', '/api/saleplan/sf-scm-export', '/api/saleplan/sf-mis-lineage-export',
  '/api/saleplan/sf-mis-majcat-month-export',
  '/api/saleplan/sf-alloc-result', '/api/saleplan/sf-alloc-totals', '/api/saleplan/sf-alloc-summary',
  '/api/saleplan/sf-alloc-values', '/api/saleplan/sf-alloc-col-values',
  '/api/saleplan/sf-alloc-gap-params', '/api/saleplan/sf-alloc-gap-counts', '/api/saleplan/sf-alloc-gap-preview',
  '/api/saleplan/sf-alloc-gap-export', '/api/saleplan/sf-stmj-gap-summary', '/api/saleplan/sf-stmj-gap-rows',
  '/api/saleplan/sf-stmj-gap-export',
  'GET /api/saleplan/sf-mis-template', 'GET /api/saleplan/sf-inv-template',
  // stage 3a: the /api/saleplan pass-throughs to the report engines
  '/api/saleplan/sf-gandola-params',
  '/api/saleplan/sf-bin-params',
  '/api/saleplan/sf-bin-result',
  '/api/saleplan/sf-bin-values',
  '/api/saleplan/sf-prod-master-params',
  '/api/saleplan/sf-prod-master-result',
  '/api/saleplan/sf-vert-inv-art-params',
  '/api/saleplan/sf-vert-inv-art-result',
  '/api/saleplan/sf-vert-inv-art-build',
  '/api/saleplan/sf-inv-dash-params',
  '/api/saleplan/sf-inv-dash-data',
  '/api/saleplan/sf-inv-dash-build',
  '/api/saleplan/sf-inv-report-catalogue',
  '/api/saleplan/sf-inv-reports',
  '/api/saleplan/sf-vert-inv-art-values',
  '/api/saleplan/sf-inv-report-values',
  '/api/saleplan/sf-inv-report-col-values',
  '/api/saleplan/sf-inv-report-run',
  '/api/saleplan/sf-day-trend-params',
  '/api/saleplan/sf-day-trend-result',
  '/api/saleplan/sf-day-trend-values',
  '/api/saleplan/sf-day-trend-reports',
  '/api/saleplan/sf-var-po-params',
  '/api/saleplan/sf-var-po-result',
  '/api/saleplan/sf-var-po-values',
  '/api/saleplan/sf-var-po-load',
  '/api/saleplan/sf-var-po-reports',
  '/api/saleplan/sf-var-po-pend-params',
  '/api/saleplan/sf-var-po-pend-result',
  '/api/saleplan/sf-var-po-pend-values',
  '/api/saleplan/sf-var-po-pend-reports',
  '/api/saleplan/sf-tna-reports',
  '/api/saleplan/sf-tna-params',
  '/api/saleplan/sf-tna-result',
  '/api/saleplan/sf-tna-values',
  '/api/saleplan/sf-scm-reports',
  '/api/saleplan/sf-scm-params',
  '/api/saleplan/sf-scm-result',
  '/api/saleplan/sf-scm-values',
  '/api/saleplan/sf-scm-custom/preview',
  '/api/saleplan/sf-scm-custom',
  '/api/saleplan/sf-alloc-params',
  '/api/saleplan/sf-mis-lineage',
  '/api/saleplan/sf-mis-lineage-drop-orphans',
  '/api/saleplan/sf-mis-monitor-overview',
  '/api/saleplan/sf-mis-monitor-coverage',
  '/api/saleplan/sf-mis-monitor-range-health',
  '/api/saleplan/sf-mis-monitor-gaps',
  '/api/saleplan/sf-mis-monitor-runs',
  '/api/saleplan/sf-mis-monitor-health',
  '/api/saleplan/sf-mis-monitor-cache-clear',
  '/api/saleplan/sf-mis-monitor-load-gap',
  '/api/saleplan/sf-var-kpi-params',
  '/api/saleplan/sf-var-kpi-result',
  '/api/saleplan/sf-var-kpi-totals',
  '/api/saleplan/sf-var-kpi-summary',
  '/api/saleplan/sf-var-kpi-load',
  '/api/saleplan/sf-var-kpi-store-load',
  '/api/saleplan/sf-mis-catalogue',
  '/api/saleplan/sf-mis-reports',
  '/api/saleplan/sf-mis-values',
  '/api/saleplan/sf-mis-master-values',
  '/api/saleplan/sf-mis-run',
  '/api/saleplan/sf-mis-trend-catalogue',
  '/api/saleplan/sf-mis-trend-run',
  '/api/saleplan/sf-mis-trend-values',
  '/api/saleplan/sf-mis-majcat-month-data',
  '/api/saleplan/sf-gandola-report-split-levels',
];

const target = () => new URL(process.env.ML_ENGINE_URL || 'http://localhost:8188');

// Hop-by-hop headers are connection-specific and must not be forwarded (RFC 7230 §6.1).
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

/* An entry is a path prefix, or 'METHOD /prefix' when only that method has moved (the template
   downloads moved before the uploads on the same path). */
function isPyPath(p, method = 'GET') {
  return PY_API_PREFIXES.some((x) => {
    const sp = x.indexOf(' ');
    if (sp > 0) {
      if (x.slice(0, sp) !== method) return false;
      x = x.slice(sp + 1);
    }
    return p === x || p.startsWith(x + '/');
  });
}

function pyForward(req, res, next) {
  // PY_FORWARD=0 serves everything still present in Node: used only to compare Node and Python.
  if (process.env.PY_FORWARD === '0' || !isPyPath(req.path, req.method)) return next();
  const t = target();
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
  // The real client, as Express resolved it (it trusts X-Forwarded-For from loopback only).
  headers['x-forwarded-for'] = req.ip;
  /* express.json / urlencoded run earlier (ahead of the rate limits, which must stay ahead of
     this), so a JSON or form body has already been read off the socket. Re-send what they
     parsed; anything they did not claim (multipart uploads, raw bodies) is still on the
     stream and is piped as-is below. */
  let parsedBody = null;
  if (req._body) {
    const ct = String(req.headers['content-type'] || '');
    parsedBody = Buffer.from(ct.includes('application/x-www-form-urlencoded')
      ? new URLSearchParams(req.body).toString()
      : JSON.stringify(req.body ?? null));
    headers['content-length'] = String(parsedBody.length);
  }
  const up = http.request({
    hostname: t.hostname, port: t.port || 80, method: req.method, path: req.originalUrl, headers,
    timeout: 30 * 60 * 1000,
  }, (pr) => {
    const out = {};
    for (const [k, v] of Object.entries(pr.headers)) if (!HOP.has(k)) out[k] = v;
    res.writeHead(pr.statusCode, out);
    pr.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('ml-engine did not answer in time')));
  up.on('error', (e) => {
    if (res.headersSent) { res.destroy(e); return; }
    res.status(502).json({ error: `The MIS engine is not reachable (${e.code || e.message}). It may be restarting - try again in a minute.` });
  });
  if (parsedBody) up.end(parsedBody);
  else req.pipe(up);
}

module.exports = { pyForward, PY_API_PREFIXES, isPyPath };
