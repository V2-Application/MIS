'use strict';
/* ============================================================================
   akash/stateSsnModel.js — AKASH SIR MODULE : the STATE-SSN / STATE-MAJCAT
   seasonal contribution planes, on Snowflake.
   ----------------------------------------------------------------------------
   Mounted at /api/aks-state-ssn. Proxies to the Snowflake half of ml-engine:

     /aks/state-ssn-model/*      db-scripts/319, 320, 321  (PERIOD x STATE x SSN)
     /aks/state-majcat-model/*   db-scripts/323            (PERIOD x STATE x MAJ_CAT)

   THIS IS NOT THE PLANE THE SIDEBAR'S "STATE-SSN Model" ENTRY POINTS AT.
   That entry is the SQL Server implementation — perm `state_ssn_model:view`,
   route /state-ssn-model, proxied out of routes/saleplan.js to ml-engine's
   /state-ssn-model/* (pyodbc -> DEMANFORCASTING). This file is its Snowflake
   twin and reads V2RETAIL.AKS_*. The two are NOT yet reconciled row for row;
   until they are, a number from here and a number from there may differ and
   nothing in either UI would say so. That is why this module carries its own
   coarse permission (db-scripts/322) rather than riding on the existing one.

   Every ml-engine call goes through aksMlEngine, never a bare fetch — the /aks
   segment is appended and re-asserted there. A bare fetch to ML_ENGINE_URL
   would reach /state-ssn-model/* on the SAME process and port and answer 200
   with SQL Server numbers under a Snowflake heading. See that file's header.

   THERE IS NO UPLOAD SURFACE. Both planes derive from GOLD.V_GND_PLAN_BASE
   through SQL build views (db-scripts/325 and 326), so a "load" is
   POST /<plane>/build with a period — no multipart, no spool directory, no temp
   file to clean up. The multer machinery that used to sit here went with the
   Excel importers.
   ========================================================================== */

const express = require('express');

const router = express.Router();

const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { aksMlPost, aksMlGet } = require('./aksMlEngine');

// ONE coarse permission for the whole module, matching db-scripts/322 and the
// aks_* rule that 204 / 263 follow. Split :view from :upload when the model
// grows an export button, not before.
const PERM = 'aks_state_ssn:view';

router.use(requireAuth);

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// PERIOD is the DELETE scope on the engine side — reloading Q3 must not wipe Q2 —
// so it is normalised to the same shape the SQL Server importer uses rather than
// forwarded raw. An unnormalised 'jul-sep 2026' would land as a SECOND period
// alongside 'JUL-SEP 2026' and silently double the plane.
const normPeriod = (v) => String(v || '').toUpperCase()
  .replace(/[^A-Z0-9 \-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);

/* ── The two planes ──────────────────────────────────────────────────────────
   Identical proxy surface; they differ only in the ml-engine prefix and in
   whether /season-rollup exists (maj-cat only — it is the check that each
   (STATE, SSN) group's maj-cat rows sum back to the state-ssn fix they were
   renormalised onto).
   ------------------------------------------------------------------------- */
function registerPlane(slug, mlPrefix, { seasonRollup = false } = {}) {
  // BUILD. There is no upload any more: both planes derive from
  // GOLD.V_GND_PLAN_BASE through the SQL build views (db-scripts/325 and 326),
  // so a "load" is a period-scoped DELETE + INSERT ... SELECT and the request
  // carries a period rather than a file.
  //
  // The multipart /import and /import-path endpoints this replaced are GONE.
  // They spooled a workbook to a temp file and posted its path to ml-engine,
  // which no longer has an importer to receive it.
  router.post(`/${slug}/build`, requirePermission(PERM), asyncHandler(async (req, res) => {
    // 10 min rather than the importer's 30: no parsing, no staging, no COPY INTO.
    // The maj-cat build is one INSERT ... SELECT of ~13k rows plus its sweep.
    await aksMlPost(res, `/${mlPrefix}/build`, {
      period: normPeriod(req.body?.period),
      operator: req.user?.username || 'system',
      triggered_by: req.body?.triggered_by || 'manual',
    }, { timeoutMs: 10 * 60 * 1000 });
  }));

  // Re-run the invariant sweep against a period already loaded. This is the one
  // that answers "did the recomputed columns reproduce the workbook" — its
  // R_* checks carry `checked=<n> max_gap=<value>` in DETAIL whether they pass
  // or fail, so a green panel still shows the measured gap.
  router.post(`/${slug}/validate`, requirePermission(PERM), asyncHandler(async (req, res) => {
    await aksMlPost(res, `/${mlPrefix}/validate`,
      { period: normPeriod(req.body?.period) }, { timeoutMs: 5 * 60 * 1000 });
  }));

  router.get(`/${slug}/periods`, requirePermission(PERM), asyncHandler(async (_req, res) => {
    await aksMlGet(res, `/${mlPrefix}/periods`, { timeoutMs: 60_000 });
  }));

  router.get(`/${slug}/rows`, requirePermission(PERM), asyncHandler(async (req, res) => {
    const q = new URLSearchParams();
    q.set('period', normPeriod(req.query.period));
    if (req.query.state) q.set('state', String(req.query.state));
    await aksMlGet(res, `/${mlPrefix}/rows?${q}`, { timeoutMs: 5 * 60 * 1000 });
  }));

  if (seasonRollup) {
    router.get(`/${slug}/season-rollup`, requirePermission(PERM), asyncHandler(async (req, res) => {
      const q = new URLSearchParams();
      q.set('period', normPeriod(req.query.period));
      await aksMlGet(res, `/${mlPrefix}/season-rollup?${q}`, { timeoutMs: 5 * 60 * 1000 });
    }));
  }
}

registerPlane('ssn',    'state-ssn-model');
registerPlane('majcat', 'state-majcat-model', { seasonRollup: true });

// Load history — AKS_OPS.STATE_SSN_LOAD_RUN, the durable record of every load,
// following the MIS_LOAD_RUN pattern. Only the state-ssn plane exposes it; both
// planes write to the same table, so `period` filters rather than a second route.
/* ── MANUAL W CONT% ──────────────────────────────────────────────────────────
   The one model input with no warehouse source. It lives in the editable Silver
   table AKS_SILVER.SLV_STATE_SSN_MANUAL_OVERRIDE and is served only for the
   STATE-SSN plane — the maj-cat plane inherits it through the per-season fix it
   allocates within, so there is nothing to override separately there.
   Writing an override does NOT rebuild: POST /state-ssn-model/build applies it.
   ------------------------------------------------------------------------- */
router.get('/state-ssn-model/overrides', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = new URLSearchParams({ period: normPeriod(req.query.period) }).toString();
  await aksMlGet(res, `/state-ssn-model/overrides?${q}`, { timeoutMs: 60_000 });
}));

router.post('/state-ssn-model/overrides', requirePermission(PERM), asyncHandler(async (req, res) => {
  await aksMlPost(res, '/state-ssn-model/overrides', {
    period: normPeriod(req.body?.period),
    rows: Array.isArray(req.body?.rows) ? req.body.rows : [],
    replace_period: !!req.body?.replace_period,
    operator: req.user?.username || 'system',
  }, { timeoutMs: 5 * 60 * 1000 });
}));

/* ── REFERENCE BLOCKS ────────────────────────────────────────────────────────
   The workbook's REF-n blocks, rebuilt from the warehouse (db-scripts/331).
   Read-only and display-only: nothing in the model computes from them, which is
   why there is no build and no write surface here. `state` is worth passing —
   the unfiltered read is 29 states x 6 blocks x 6 seasons. */
router.get('/state-ssn-model/reference', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = new URLSearchParams();
  q.set('period', normPeriod(req.query.period));
  if (req.query.state)    q.set('state', String(req.query.state));
  if (req.query.ref_code) q.set('ref_code', String(req.query.ref_code));
  await aksMlGet(res, `/state-ssn-model/reference?${q}`, { timeoutMs: 5 * 60 * 1000 });
}));

/* NATIONAL MAJ_CAT MODEL, as its four model views (db-scripts/333).
   Reads its OWN table, SLV_NAT_MODEL_DIM - never SLV_SP_NAT_MODEL, which is a
   different vintage and belongs to another workstream. Read-only: the model is
   authored in a workbook and loaded by app/nat_model_loader.py, not edited here. */
['national', 'state', 'puja', 'winter'].forEach((view) => {
  router.get(`/nat-model/${view}`, requirePermission(PERM), asyncHandler(async (req, res) => {
    const q = new URLSearchParams();
    q.set('period', normPeriod(req.query.period));
    if (req.query.state)     q.set('state', String(req.query.state));
    if (req.query.only_diff) q.set('only_diff', 'true');
    if (req.query.limit)     q.set('limit', String(parseInt(req.query.limit, 10) || 5000));
    await aksMlGet(res, `/nat-model/${view}?${q}`, { timeoutMs: 5 * 60 * 1000 });
  }));
});

router.get('/nat-model/periods', requirePermission(PERM), asyncHandler(async (_req, res) => {
  await aksMlGet(res, '/nat-model/periods', { timeoutMs: 60_000 });
}));

router.get('/runs', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = new URLSearchParams();
  if (req.query.period) q.set('period', normPeriod(req.query.period));
  q.set('limit', String(Math.min(parseInt(req.query.limit, 10) || 50, 500)));
  await aksMlGet(res, `/state-ssn-model/runs?${q}`, { timeoutMs: 60_000 });
}));

module.exports = router;
