'use strict';
/* ============================================================================
   utils/vetContFlow.js — Month Plan LIVE contribution vetting: the round rules
   ----------------------------------------------------------------------------
   A vetting saved on Month Plan Live is a ROUND (db-scripts/537): one vetter,
   one assigned rechecker (holding aks_pm_saved:approve), who may save changes
   and then approves. These are the pure decisions both routers share, plus the
   approver lookup on the SQL Server auth DB (auth/RBAC is not in Snowflake).
   ========================================================================== */

const PENDING = 'PENDING_RECHECK';
const APPROVED = 'APPROVED';
const SUPERSEDED = 'SUPERSEDED';
// A NEW round is claimed as SAVING before the (slow) split and bulk load, so a
// second Save of the same months is refused instead of racing it. The view
// ignores SAVING; a SAVING claim older than SAVING_TTL_MIN is treated as dead.
const SAVING = 'SAVING';
const SAVING_TTL_MIN = 30;

// Vetted Q at constant ASP: Q moves by the same factor as V (decision
// 03-Nov-2026). A row with no plan value keeps its plan Q.
function vetQ(planQ, planV, vetV) {
  const q = Number(planQ) || 0, v = Number(planV), w = Number(vetV);
  if (!Number.isFinite(v) || v === 0 || !Number.isFinite(w)) return q;
  return q * w / v;
}

/* What a Save on these months means, given the live rounds that already cover
   any of them (status <> SUPERSEDED):
     no PENDING round          -> NEW round; needs an assignee who is not you;
                                  APPROVED rounds it overlaps get SUPERSEDED
     one PENDING round, yours  -> RECHECK of that round
     any other PENDING round   -> refused, naming who it waits on */
function decideSave({ user, assignedTo, overlapping }) {
  const saving = (overlapping || []).filter(r => r.STATUS === SAVING);
  if (saving.length) {
    const who = [...new Set(saving.map(r => r.VETTED_BY_NAME || r.VETTED_BY))].join(', ');
    return { error: `This vetting is being saved by ${who} right now — try again in a few minutes` };
  }
  const pend = (overlapping || []).filter(r => r.STATUS === PENDING);
  if (pend.length) {
    if (pend.length === 1 && pend[0].ASSIGNED_TO === user) {
      return { mode: 'RECHECK', roundId: pend[0].ROUND_ID, supersede: [] };
    }
    const who = [...new Set(pend.map(r => r.ASSIGNED_TO_NAME || r.ASSIGNED_TO))].join(', ');
    return { error: `These months are awaiting recheck by ${who}` };
  }
  if (!assignedTo) return { error: 'Pick who should recheck this vetting' };
  if (assignedTo === user) return { error: 'You cannot assign the recheck to yourself' };
  return {
    mode: 'NEW',
    supersede: (overlapping || []).filter(r => r.STATUS === APPROVED).map(r => r.ROUND_ID),
  };
}

function decideApprove({ user, round }) {
  if (!round) return { error: 'Vetting round not found' };
  if (round.STATUS !== PENDING) return { error: `This vetting is ${String(round.STATUS || '').toLowerCase()}, not awaiting recheck` };
  if (round.ASSIGNED_TO !== user) return { error: 'Only the assigned rechecker can approve this vetting' };
  if (round.LIVE_MONTHS != null && Number(round.LIVE_MONTHS) === 0) {
    return { error: 'The plan for these months was approved again since this vetting — vet it again on Month Plan Live' };
  }
  return { ok: true };
}

/* Months of an APPROVED round the new round leaves out. The split couples the
   months of one round, so re-vetting part of it is refused rather than
   silently dropping the rest of the approved vetting.
   rows = [{ ROUND_ID, STATUS, SESSION_ID, FY_MONTH }] (one per round-month),
   keys = Set of 'session#month' the new Save covers. */
function uncoveredMonths(rows, keys) {
  const out = new Set();
  for (const r of rows || []) {
    if (r.STATUS !== APPROVED) continue;
    if (!keys.has(`${String(r.SESSION_ID).trim()}#${Number(r.FY_MONTH)}`)) out.add(Number(r.FY_MONTH));
  }
  return [...out].sort((a, b) => a - b);
}

// The old Saved-page save (no src) must not overwrite months a Live round owns.
const rawSaveBlocked = overlapping => (overlapping || []).length > 0;

const newRoundId = () => `vc-${Date.now()}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`;

// Active users holding aks_pm_saved:approve through a role. @username narrows
// it to one user (the server-side check of an assignee).
const approverSql = `
  SELECT DISTINCT u.username, COALESCE(NULLIF(LTRIM(RTRIM(u.full_name)), ''), u.username) AS full_name
    FROM AUTH_USERS u
    JOIN AUTH_USER_ROLES ur       ON ur.user_id = u.id
    JOIN AUTH_ROLE_PERMISSIONS rp ON rp.role_id = ur.role_id
    JOIN AUTH_PERMISSIONS p       ON p.id = rp.permission_id
   WHERE p.module = 'aks_pm_saved' AND p.action = 'approve' AND u.is_active = 1
     AND (@username IS NULL OR u.username = @username)
   ORDER BY full_name`;

async function listApprovers(username = null) {
  const { getPool, sql } = require('../db/connection');
  const pool = await getPool();
  const r = await pool.request().input('username', sql.NVarChar(100), username).query(approverSql);
  return r.recordset;
}

// Display name of one user; the username when the auth DB has none.
async function nameOf(username) {
  if (!username) return null;
  try {
    const { getPool, sql } = require('../db/connection');
    const pool = await getPool();
    const r = await pool.request().input('u', sql.NVarChar(100), username)
      .query(`SELECT TOP 1 COALESCE(NULLIF(LTRIM(RTRIM(full_name)), ''), username) AS n FROM AUTH_USERS WHERE username = @u`);
    return r.recordset[0]?.n || username;
  } catch { return username; }
}

module.exports = {
  PENDING, APPROVED, SUPERSEDED, SAVING, SAVING_TTL_MIN,
  vetQ, decideSave, decideApprove, uncoveredMonths, rawSaveBlocked,
  newRoundId, approverSql, listApprovers, nameOf,
};
