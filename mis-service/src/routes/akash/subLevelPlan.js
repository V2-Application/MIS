'use strict';
/* ============================================================================
   akash/subLevelPlan.js — AKASH SIR MODULE : Sub-Level Plan proxies
   ----------------------------------------------------------------------------
   Two thin routers over ml-engine's two sub-level engines:

     monthRouter  ->  /aks/month-sublevel/*   (Monthly SALE PLAN, mounted under
                      /api/aks-saleplan)
     spaceRouter  ->  /aks/sp-sublevel/*      (Monthly SPACE PLAN, mounted under
                      /api/aks-spaceplan)

   They carry NO business logic on purpose. Every figure is produced by
   ml-engine/app/routes/aks_sublevel_month.py, entirely inside Snowflake — the
   plan rows never cross this process, and a second copy of "what gets multiplied
   by CONT%" living here is exactly the drift this file refuses to start.

   WHY TWO ROUTERS AND NOT ONE MOUNTED TWICE.
   The two pages distribute DIFFERENT plans (the newest saved month-plan session
   vs. the latest ACCEPTED space-plan save) and sit behind DIFFERENT permissions.
   One router mounted on both prefixes would publish /aks-spaceplan/month-sublevel-*
   under the Space Plan permission, which is precisely the kind of quiet
   cross-module hole nobody goes looking for.

   WHY NOT IN salePlan.js / spacePlan.js.
   akash/salePlan.js asserts its endpoint count at require() time (EXPECTED_ENDPOINTS)
   so a ported route cannot silently appear or vanish. These are MIRROR-ONLY — there
   is no MSSQL Sub-Level Plan to port — so adding them there would mean moving a
   number that is supposed to track the port, not the module. Own file, own mount.

   TIMEOUTS. Generate returns a job id immediately (ml-engine runs it on a thread),
   so only the reads need real budgets: a Report View page is a Snowflake read over a
   table with 0.5-2M rows per period, and the CSV export streams the lot.
   ========================================================================== */

const express = require('express');

const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { aksMlPost, aksMlGet } = require('./aksMlEngine');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* Who the run is stamped as. ml-engine writes it into GENERATED_BY, so it has to be
   the signed-in user and not something the client can choose — a client-supplied
   `saved_by` is overwritten here, never trusted. */
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';

/**
 * Build one module's router.
 *
 * @param pfx   ml-engine prefix — 'month-sublevel' | 'sp-sublevel'
 * @param slug  route prefix on this service — the same string, so a URL reads
 *              /api/aks-saleplan/month-sublevel-generate
 * @param perm  the single permission every route on this module sits behind
 */
function build(pfx, slug, perm) {
  const router = express.Router();
  router.use(requireAuth);

  const P = requirePermission(perm);
  const ml = p => `/${pfx}${p}`;

  // ── selection bar ────────────────────────────────────────────────────────
  router.get(`/${slug}-levels`, P, asyncHandler(async (req, res) =>
    aksMlGet(res, ml('/levels'), { timeoutMs: 60_000 })));

  // What periods actually have a plan to distribute: saved FYs + sessions for the
  // sale module, ACCEPTED plan months for the space one.
  router.get(`/${slug}-params`, P, asyncHandler(async (req, res) =>
    aksMlGet(res, ml('/params'), { timeoutMs: 120_000 })));

  // Sale only — the months the chosen session actually carries. 404s on the space
  // module (ml-engine rejects it) rather than returning a misleading empty list.
  router.post(`/${slug}-months`, P, asyncHandler(async (req, res) =>
    aksMlPost(res, ml('/months'), req.body || {}, { timeoutMs: 120_000 })));

  // Values for the Optional Filters pickers, read from the Store / Product / Floor
  // MASTERS. A GET with no body because the answer depends on nothing the page has
  // selected — masters do not move when the FY or plan month does, so the page loads
  // this once per visit and never invalidates it.
  router.get(`/${slug}-filter-options`, P, asyncHandler(async (req, res) =>
    aksMlGet(res, ml('/filter-options'), { timeoutMs: 120_000 })));

  // ── live preview, before anything is written ─────────────────────────────
  router.post(`/${slug}-result`, P, asyncHandler(async (req, res) =>
    aksMlPost(res, ml('/result'), req.body || {}, { timeoutMs: 300_000 })));

  // ── generate ─────────────────────────────────────────────────────────────
  router.post(`/${slug}-generate`, P, asyncHandler(async (req, res) =>
    aksMlPost(res, ml('/generate'), { ...(req.body || {}), saved_by: actor(req) },
      { timeoutMs: 180_000 })));

  router.get(`/${slug}-generate-status/:id`, P, asyncHandler(async (req, res) =>
    aksMlGet(res, ml(`/generate-status/${encodeURIComponent(req.params.id)}`),
      { timeoutMs: 30_000 })));

  router.get(`/${slug}-generated-summary`, P, asyncHandler(async (req, res) =>
    aksMlGet(res, ml('/generated-summary'), { timeoutMs: 180_000 })));

  // ── report view — reads back what Generate wrote ─────────────────────────
  router.post(`/${slug}-plan-result`, P, asyncHandler(async (req, res) =>
    aksMlPost(res, ml('/plan-result'), req.body || {}, { timeoutMs: 300_000 })));

  router.post(`/${slug}-plan-export`, P, asyncHandler(async (req, res) =>
    aksMlPost(res, ml('/plan-result-export'), req.body || {},
      { timeoutMs: 1_800_000, fallbackName: `${slug}.csv` })));

  return router;
}

module.exports = {
  monthRouter: build('month-sublevel', 'month-sublevel', 'aks_pm_sublevel:view'),
  spaceRouter: build('sp-sublevel', 'sp-sublevel', 'aks_sp_sublevel:view'),
};
