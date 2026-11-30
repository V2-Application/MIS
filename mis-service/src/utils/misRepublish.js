'use strict';
/* Republish the MIS report builder's SILVER views after a plan month is approved / unapproved.

   The builder's month blocks (Plan Store Live, Disp vs Sale, Auto Sale Live, the Auto Sale
   sub-grids, Auto Sale Gen-Clr) read their views on a DYNAMIC month axis, but a published SILVER
   view's columns are fixed at CREATE - so a newly approved month would reach the grid and the
   exports and never the view. ml-engine's /sf-mis-report/publish-live rebuilds every report that
   carries one of those blocks. Fire-and-forget: it must never fail the approval itself. */
const { postJson } = require('./mlHttp');

const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';

function republishMisViews(tag) {
  postJson(`${ML_ENGINE}/sf-mis-report/publish-live`, {}, { totalMs: 10 * 60 * 1000 })
    .then(r => console.log(`[${tag}] MIS views republished:`, JSON.stringify(r).slice(0, 500)))
    .catch(e => console.warn(`[${tag}] MIS view republish failed:`, e.message));
}

module.exports = { republishMisViews };
