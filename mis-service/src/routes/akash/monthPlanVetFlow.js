'use strict';
/* ============================================================================
   akash/monthPlanVetFlow.js — Month Plan LIVE vetting: recheck workflow
   ----------------------------------------------------------------------------
   A vetting saved on Month Plan Live (POST /month-plan-vet-cont with
   src=approved, in salePlan.js) is a ROUND assigned to one approver for
   recheck (db-scripts/537). This router serves the rest of the workflow:

     GET  /month-plan-vet-flow/approvers   who can be picked as rechecker
     GET  /month-plan-vet-flow/mine        rounds waiting on the caller
     GET  /month-plan-vet-flow/status?fy=  rounds of an FY + their trail
                                           (month chips and vetted-cell hover)
     POST /month-plan-vet-flow/approve     the rechecker approves a round

   Its own router (not salePlan.js) because salePlan.js asserts its endpoint
   count at load. Every route needs aks_pm_saved:approve: vetting, recheck and
   approve are all approver work.
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const vetFlow = require('../../utils/vetContFlow');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const guard = [requireAuth, requirePermission('aks_pm_saved:approve')];

const ROUND       = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_ROUND`;
const ROUND_MONTH = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_ROUND_MONTH`;
const EVENT       = `${sf.SCHEMA.OPS}.MONTH_PLAN_VET_CONT_EVENT`;
const APPROVAL    = `${sf.SCHEMA.OPS}.MONTH_PLAN_APPROVAL`;

const up = rows => (rows || []).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toUpperCase(), v])));

// Months of the given rounds, as { session_id, fy, m } lists by ROUND_ID.
async function monthsOf(ids) {
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const rows = up(await sf.query(`
    SELECT ROUND_ID, SESSION_ID, FY, FY_MONTH FROM ${ROUND_MONTH}
     WHERE ROUND_ID IN (${ids.map(lit).join(',')})`));
  for (const r of rows) {
    const id = String(r.ROUND_ID);
    if (!out.has(id)) out.set(id, []);
    out.get(id).push({ session_id: String(r.SESSION_ID).trim(), fy: r.FY, m: Number(r.FY_MONTH) });
  }
  return out;
}
// ROUND_IDs are ours (vc-<ms>-<base36>), but quote them properly anyway.
const lit = v => `'${String(v).slice(0, 60).replace(/'/g, "''")}'`;

router.get('/month-plan-vet-flow/approvers', ...guard, asyncHandler(async (req, res) => {
  const me = req.user?.username;
  res.json((await vetFlow.listApprovers()).filter(u => u.username !== me));
}));

router.get('/month-plan-vet-flow/mine', ...guard, asyncHandler(async (req, res) => {
  const rounds = up(await sf.query(`
    SELECT ROUND_ID, FY, VETTED_BY, CREATED_AT, ASSIGNED_AT
      FROM ${ROUND} WHERE STATUS = '${vetFlow.PENDING}' AND ASSIGNED_TO = @me
     ORDER BY ASSIGNED_AT DESC`, { me: req.user?.username || '' }));
  const months = await monthsOf(rounds.map(r => String(r.ROUND_ID)));
  const names = new Map();
  for (const r of rounds) if (!names.has(r.VETTED_BY)) names.set(r.VETTED_BY, await vetFlow.nameOf(r.VETTED_BY));
  res.json(rounds.map(r => ({ ...r, VETTED_BY_NAME: names.get(r.VETTED_BY), months: months.get(String(r.ROUND_ID)) || [] })));
}));

/* Every PENDING / APPROVED round touching the FY, with its trail. A month whose
   approval is newer than the round is marked stale: the grid already shows
   live there (VW_MONTH_PLAN_APPROVED_VET), so the chip must say "Not vetted". */
router.get('/month-plan-vet-flow/status', ...guard, asyncHandler(async (req, res) => {
  const fy = String(req.query.fy || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}$/.test(fy)) return res.status(400).json({ error: 'fy (YYYY-YY) required' });
  const rows = up(await sf.query(`
    SELECT f.ROUND_ID, f.STATUS, f.VETTED_BY, f.CREATED_AT, f.ASSIGNED_TO, f.ASSIGNED_TO_NAME,
           f.APPROVED_BY, f.APPROVED_AT, m.SESSION_ID, m.FY_MONTH,
           IFF(a.APPROVED_AT > f.CREATED_AT OR TRIM(a.SESSION_ID) <> TRIM(m.SESSION_ID) OR a.SESSION_ID IS NULL,
               TRUE, FALSE) AS STALE
      FROM ${ROUND} f
      JOIN ${ROUND_MONTH} m ON m.ROUND_ID = f.ROUND_ID
      LEFT JOIN ${APPROVAL} a ON TRIM(a.FY) = TRIM(m.FY) AND a.FY_MONTH = m.FY_MONTH
     WHERE TRIM(m.FY) = @fy AND f.STATUS IN ('${vetFlow.PENDING}', '${vetFlow.APPROVED}')`, { fy }));
  const byId = new Map();
  for (const r of rows) {
    const id = String(r.ROUND_ID);
    if (!byId.has(id)) {
      byId.set(id, { ROUND_ID: id, STATUS: r.STATUS, VETTED_BY: r.VETTED_BY, CREATED_AT: r.CREATED_AT,
                     ASSIGNED_TO: r.ASSIGNED_TO, ASSIGNED_TO_NAME: r.ASSIGNED_TO_NAME,
                     APPROVED_BY: r.APPROVED_BY, APPROVED_AT: r.APPROVED_AT, months: [], events: [] });
    }
    byId.get(id).months.push({ session_id: String(r.SESSION_ID).trim(), m: Number(r.FY_MONTH), stale: !!r.STALE });
  }
  const ids = [...byId.keys()];
  if (ids.length) {
    const ev = up(await sf.query(`
      SELECT ROUND_ID, ACTION, ACTED_BY, ACTED_BY_NAME, ASSIGNED_TO, ASSIGNED_TO_NAME, ACTED_AT
        FROM ${EVENT} WHERE ROUND_ID IN (${ids.map(lit).join(',')})
       ORDER BY ACTED_AT, EVENT_ID`));
    for (const e of ev) byId.get(String(e.ROUND_ID))?.events.push(e);
  }
  res.json([...byId.values()]);
}));

router.post('/month-plan-vet-flow/approve', ...guard, asyncHandler(async (req, res) => {
  const roundId = String(req.body?.round_id || '').slice(0, 60);
  const user = req.user?.username || 'unknown';
  if (!roundId) return res.status(400).json({ error: 'round_id required' });
  // LIVE_MONTHS = the round's months whose plan was NOT approved again since
  // the round (its vetting still shows). 0 = nothing left to approve.
  const round = up(await sf.query(`
    SELECT f.*,
           (SELECT COUNT(*) FROM ${ROUND_MONTH} m
              JOIN ${APPROVAL} a ON TRIM(a.FY) = TRIM(m.FY) AND a.FY_MONTH = m.FY_MONTH
             WHERE m.ROUND_ID = f.ROUND_ID AND TRIM(a.SESSION_ID) = TRIM(m.SESSION_ID)
               AND a.APPROVED_AT <= f.CREATED_AT) AS LIVE_MONTHS
      FROM ${ROUND} f WHERE f.ROUND_ID = @r`, { r: roundId }))[0];
  const d = vetFlow.decideApprove({ user, round });
  if (d.error) return res.status(round ? 409 : 404).json({ error: d.error });
  const byName = await vetFlow.nameOf(user);
  await sf.query(`UPDATE ${ROUND} SET STATUS = '${vetFlow.APPROVED}', APPROVED_BY = @by,
                         APPROVED_AT = CURRENT_TIMESTAMP(), UPDATED_AT = CURRENT_TIMESTAMP()
                   WHERE ROUND_ID = @r AND STATUS = '${vetFlow.PENDING}'`, { r: roundId, by: user });
  await sf.query(`INSERT INTO ${EVENT} (ROUND_ID, ACTION, ACTED_BY, ACTED_BY_NAME)
                  SELECT @r, 'APPROVE', @by, @byName`, { r: roundId, by: user, byName });
  // the shared vetting journal, one line per session
  const { vetLog } = require('./salePlan')._vetCont;
  const months = (await monthsOf([roundId])).get(roundId) || [];
  const bySid = new Map();
  for (const x of months) { if (!bySid.has(x.session_id)) bySid.set(x.session_id, { fy: x.fy, ms: [] }); bySid.get(x.session_id).ms.push(x.m); }
  for (const [sid, b] of bySid) {
    await vetLog({ sessionId: sid, fy: b.fy, action: 'VET_CONT_APPROVE', note: `${roundId} months ${b.ms.join(',')}`, by: user });
  }
  res.json({ ok: true, round_id: roundId, status: vetFlow.APPROVED, approved_by: user, approved_by_name: byName });
}));

module.exports = router;
