/* ============================================================================
   CEO Command Center (/sf-mis-ceo) - mounted at /api/saleplan/ceo.

   A thin, permissioned pass-through to ml-engine /sf-ceo/* (app/routes/sf_ceo.py), which reads the
   nightly MIS_CEO_* snapshot of db-scripts/529. Its own file, so saleplan.js is untouched; mounted
   under /api/saleplan so the api-gateway's existing /api/saleplan proxy carries it with no gateway
   change. Plan: docs/CEO_COMMAND_CENTER_PLAN.md.

   Permission sfwg_mis_ceo (db-scripts/529_rbac_mis_ceo.sql): view for every read, manage for
   Rebuild. mlHttp, not fetch: a forced Rebuild runs ~2 minutes and a cold read can queue behind it;
   fetch's 300 s headers cap must never be the thing that decides either.
   ============================================================================ */
const express = require('express');
const asyncHandler = require('express-async-handler');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { getJson, postJson } = require('../utils/mlHttp');

const router = express.Router();
router.use(requireAuth);

const ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';
const READ_MS = 5 * 60 * 1000;
const REBUILD_MS = 30 * 60 * 1000;

// Only the parameters the page sends travel on - ml-engine validates them again.
const PARAMS = ['asof', 'win', 'cmp', 'cohort', 'zone', 'reg', 'state', 'area', 'store',
  'seg', 'div', 'sub', 'mj', 'samples', 'by', 'tile', 'level', 'limit', 'status',
  // Phase D (any level): style / variant, more store axes, product attributes, paging / search
  'gen', 'art', 'rdc', 'zone_retail', 'oldnew', 'color', 'size', 'fabric', 'fit', 'vendor', 'mrp_band',
  'season', 'range_seg', 'yarn', 'level2', 'sort', 'desc', 'offset', 'q'];

function qs(query) {
  const p = new URLSearchParams();
  for (const k of PARAMS) {
    const v = query[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') p.set(k, String(v).trim());
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function relay(res, call, what) {
  let r;
  try {
    r = await call();
  } catch (e) {
    return res.status(502).json({ error: `ml-engine ${what} unreachable: ${e.message}` });
  }
  const text = r.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!r.ok) {
    const msg = (data && (data.detail || data.error)) || String(text).slice(0, 300) || `HTTP ${r.status}`;
    return res.status(r.status).json({ error: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  if (data === null) return res.status(502).json({ error: `ml-engine ${what} answered with a body that is not JSON` });
  return res.json(data);
}

const view = requirePermission('sfwg_mis_ceo:view');

// The Ask assistant (text / voice / Excel templates) - its own file, same auth and permission.
router.use('/chat', require('./ceoChat'));
// P4: My Reports, Excel exports, board pack - its own file; permissions inside.
router.use(require('./ceoExport'));

// P3 Action Tracker. Reading is view; raising or moving an action is manage - the same right the page's
// Save buttons (ConfigActionBar) check. The user is stamped here from the session, never from the body.
const manage = requirePermission('sfwg_mis_ceo:manage');
router.post('/actions', manage, asyncHandler(async (req, res) =>
  relay(res, () => postJson(`${ML()}/sf-ceo/actions`, { ...(req.body || {}), user: req.user?.username || 'unknown' },
    { totalMs: READ_MS }), '/sf-ceo/actions')));
router.post('/actions/:id/update', manage, asyncHandler(async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/.test(id)) return res.status(400).json({ error: 'Invalid action id' });
  return relay(res, () => postJson(`${ML()}/sf-ceo/actions/${id}/update`,
    { ...(req.body || {}), user: req.user?.username || 'unknown' }, { totalMs: READ_MS }), '/sf-ceo/actions/update');
}));

for (const ep of ['pulse', 'options', 'kpis', 'yesterday', 'tieout', 'drill', 'why', 'rows', 'insights', 'actions', 'deep', 'filter-options']) {
  router.get(`/${ep}`, view, asyncHandler(async (req, res) =>
    relay(res, () => getJson(`${ML()}/sf-ceo/${ep}${qs(req.query)}`, { totalMs: READ_MS }), `/sf-ceo/${ep}`)));
}

// Article Card (Phase D). Digits only.
router.get('/article/:art', view, asyncHandler(async (req, res) => {
  const art = String(req.params.art || '');
  if (!/^\d{6,20}$/.test(art)) return res.status(400).json({ error: 'Invalid article number' });
  return relay(res, () => getJson(`${ML()}/sf-ceo/article/${art}${qs(req.query)}`, { totalMs: READ_MS }), '/sf-ceo/article');
}));

// Store Card. The code is validated again by ml-engine; here it only has to be a safe path segment.
router.get('/store/:stCd', view, asyncHandler(async (req, res) => {
  const st = String(req.params.stCd || '');
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(st)) return res.status(400).json({ error: 'Invalid store code' });
  return relay(res, () => getJson(`${ML()}/sf-ceo/store/${encodeURIComponent(st)}${qs(req.query)}`,
    { totalMs: READ_MS }), '/sf-ceo/store');
}));

router.post('/rebuild', requirePermission('sfwg_mis_ceo:manage'), asyncHandler(async (req, res) =>
  relay(res, () => postJson(`${ML()}/sf-ceo/rebuild`,
    { asof: req.body?.asof || null, user: req.user?.username || 'unknown' }, { totalMs: REBUILD_MS }),
  '/sf-ceo/rebuild')));

module.exports = router;
