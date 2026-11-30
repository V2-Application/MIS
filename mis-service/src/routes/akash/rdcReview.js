'use strict';
/* ============================================================================
   akash/rdcReview.js — Sale Plan > Monthly Plan > RDC Category Review
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET /rdc-review/snaps      every loaded snapshot { SNAP_ID, META } newest
                                first, plus { DS_ID: LOADED_AT } for every dataset
     GET /rdc-review/data/:ds   one dataset as CSV text (gzip when accepted);
                                ?v=<LOADED_AT> from /snaps keys the memo
     POST /rdc-review/refresh   build today's snapshot (ml-engine app/rdc_review/job.py,
                                ~15-25 min in the background); aks_rdc_review:manage
     GET  /rdc-review/refresh   its progress { state, step, done, total, log }

   The page (frontend/public/aks-rdc-review) is the RDC Category Review
   dashboard: a snapshot report that does its maths in the browser, so the
   server only hands over the exports scripts/rdc_review_load.py stored in
   AKS_GOLD.RDC_REVIEW_SNAP / RDC_REVIEW_DATA (db-scripts/529). Read-only.
   ============================================================================ */

const express = require('express');
const zlib = require('zlib');
const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { aksMlPost, aksMlGet } = require('./aksMlEngine');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const router = express.Router();

const SNAP = 'V2RETAIL.AKS_GOLD.RDC_REVIEW_SNAP';
const DATA = 'V2RETAIL.AKS_GOLD.RDC_REVIEW_DATA';
const PERM = 'aks_rdc_review:view';
const DS_ID = /^[A-Za-z0-9_]{1,100}$/;

// ds -> { v, csv, gz }. A snapshot is ~60 MB of CSV and changes only on a reload,
// so each dataset is read from Snowflake once per LOADED_AT and served from here.
const memo = new Map();
const MEMO_MAX = 40;
// ds -> pending read, so the page's parallel requests (and the warm-up below) share one Snowflake query
const inflight = new Map();

async function readDs(ds) {
  if (inflight.has(ds)) return inflight.get(ds);
  const p = (async () => {
    const rows = await sf.query(`
      SELECT CSV, TO_VARCHAR(LOADED_AT, 'YYYYMMDDHH24MISS') AS V
        FROM ${DATA} WHERE DS_ID = @ds ORDER BY PART`, { ds }, { timeout: 300 });
    if (!rows.length) return null;
    const csv = rows.map(r => r.CSV).join('');
    const hit = { v: rows[0].V, csv, gz: zlib.gzipSync(csv) };
    memo.delete(ds);
    memo.set(ds, hit);
    while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
    return hit;
  })();
  inflight.set(ds, p);
  try { return await p; } finally { inflight.delete(ds); }
}

// The snapshot list is two Snowflake round trips on every page open; it only changes on a load or a
// refresh, so it is kept briefly (and dropped by the refresh POST).
const SNAPS_TTL_MS = 60_000;
let snapsCache = null;   // { at, body }
// what the page reads on its first view (Category review, company level): fetched ahead of the browser
const WARM = ['hier', 'art_app', 'art_rest', 'stcnt', 'po'];

router.get('/rdc-review/snaps', requireAuth, requirePermission(PERM), asyncHandler(async (_req, res) => {
  if (!snapsCache || Date.now() - snapsCache.at > SNAPS_TTL_MS) {
    const [snaps, sets] = await Promise.all([
      sf.query(`SELECT SNAP_ID, META FROM ${SNAP} ORDER BY SNAP_ID DESC`),
      sf.query(`SELECT DS_ID, TO_VARCHAR(MAX(LOADED_AT), 'YYYYMMDDHH24MISS') AS V FROM ${DATA} GROUP BY DS_ID`),
    ]);
    snapsCache = {
      at: Date.now(),
      body: {
        snaps: snaps.map(r => ({ SNAP_ID: r.SNAP_ID, META: typeof r.META === 'string' ? JSON.parse(r.META) : r.META })),
        datasets: Object.fromEntries(sets.map(r => [r.DS_ID, r.V])),
      },
    };
  }
  const body = snapsCache.body;
  res.json(body);
  // warm the newest snapshot's first-view datasets so they are in memory by the time the frame asks
  const id = body.snaps[0] && body.snaps[0].SNAP_ID;
  if (id) {
    for (const base of WARM) {
      const ds = base + '__' + id, v = body.datasets[ds], hit = memo.get(ds);
      if (v && !(hit && hit.v === v)) readDs(ds).catch(() => { /* the page's own request reports it */ });
    }
  }
}));

router.get('/rdc-review/data/:ds', requireAuth, requirePermission(PERM), asyncHandler(async (req, res) => {
  const ds = String(req.params.ds || '');
  if (!DS_ID.test(ds)) return res.status(400).json({ error: 'bad dataset id' });
  const v = String(req.query.v || '');
  let hit = memo.get(ds);
  if (!hit || !v || hit.v !== v) {
    hit = await readDs(ds);
    if (!hit) return res.status(404).json({ error: `dataset ${ds} is not loaded` });
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  // ?v= is the dataset's LOADED_AT, so a matching URL never changes: let the browser keep it
  res.set('Cache-Control', v && v === hit.v ? 'private, max-age=604800, immutable' : 'private, max-age=0');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.set('Content-Encoding', 'gzip');
    res.set('Vary', 'Accept-Encoding');
    return res.send(hit.gz);
  }
  res.send(hit.csv);
}));

// Refresh: ml-engine runs the export and stores the snapshot; the page polls the GET
// and reloads the snapshot list when it reports done.
router.post('/rdc-review/refresh', requireAuth, requirePermission('aks_rdc_review:manage'), asyncHandler(async (req, res) => {
  memo.clear();
  snapsCache = null;
  const by = String((req.user && (req.user.username || req.user.email || req.user.name)) || 'portal').slice(0, 100);
  return aksMlPost(res, '/rdc-review/refresh', { by }, { timeoutMs: 60_000 });
}));

router.get('/rdc-review/refresh', requireAuth, requirePermission(PERM), asyncHandler(async (_req, res) => {
  snapsCache = null;   // polled only around a refresh: the reload that follows must see the new snapshot
  return aksMlGet(res, '/rdc-review/status', { timeoutMs: 20_000 });
}));

module.exports = router;
