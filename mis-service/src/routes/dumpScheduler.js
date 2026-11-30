'use strict';
// Dump Scheduler — API.
// CRUD over DUMP_SCHEDULE + run history, backed by the in-process cron engine (../dumpScheduler).
// Schedules unattended SF file dumps: the D-Report / D-Gap dump with the same choices as the
// D-Report page toolbar (Level, Week-wise split, Format, Parallel); the D-Monthly / D-Monthly Gap
// dump, which is the same thing at month grain (Level, Month-wise split, Format, Parallel — see
// MONTH_VIEWS); plus the Store Floor Segment / REV-Division / REV-Subdivision / Month Wise roll-ups
// and their three MONTH-grain Store Floor twins (FY, Weeks *or* Months, Format + Read-from source —
// see STORE_PLAN_VIEWS / MONTH_PERIOD_VIEWS; those default to reading the roll-up's GENERATED table,
// not a live re-aggregate).
// All routes require auth + one of the dump_sched:* permissions (db-scripts/322).
//
// Every schedule is OWNED by a user (db-scripts/324): you see your own, an
// administrator sees everybody's, and ALLOWED_ROLES shares one with a team. See
// "Who a schedule belongs to" below — the same rule scopes the list, every
// per-schedule route, and the global run feed.
//
//   GET    /api/dump-scheduler/schedules?owner=     — list schedules (+ computed NEXT_RUN);
//                                                     owner = mine | all | <username> (admin scope)
//   GET    /api/dump-scheduler/users                — owner-picker options (administrators only)
//   POST   /api/dump-scheduler/schedules            — create
//   PUT    /api/dump-scheduler/schedules/:id        — update
//   DELETE /api/dump-scheduler/schedules/:id        — delete
//   POST   /api/dump-scheduler/schedules/:id/toggle — enable/disable
//   POST   /api/dump-scheduler/schedules/:id/run-now— fire immediately (MANUAL)
//   POST   /api/dump-scheduler/schedules/:id/stop   — cancel that schedule's running dump
//   GET    /api/dump-scheduler/schedules/:id/runs   — run history
//   GET    /api/dump-scheduler/runs?limit=          — global recent activity
//   POST   /api/dump-scheduler/preview              — { cronExpr, timezone } -> next 5 run times
//
// NOTE: there are deliberately NO option-list endpoints here. FY comes from
// /api/saleplan/report-dump-fys and Level from /api/saleplan/sf-gandola-report-split-levels (the
// same dynamic source the D-Report page uses); Formats and Weeks are client-side constants.

const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const cron = require('node-cron');
// DUMP_SCHEDULE / DUMP_SCHEDULE_RUN live in Snowflake APP_OPS (db/dumpStore.js, 10-Nov-2026).
const D = require('../db/dumpStore');
const authDb = require('../db/authStore');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const engine = require('../dumpScheduler');
// In-process dump registry, for live overlay on RUNNING run rows (see withLive). Safe at module
// top despite the apparent cycle: ../dumpScheduler itself requires ../routes/saleplan first, so
// saleplan is already fully evaluated by the time this line runs.
const { dumps } = require('./saleplan');

/**
 * Every endpoint used to sit behind one permission, `data_ops:sync` — the same
 * one that opens the nine Data Ops sync pages. So "may manage dump schedules"
 * and "may fire every reference-data sync in the app" were the same right, and
 * a read-only view of the schedule list was impossible.
 *
 * Now: dump_sched:view to read, :sync to run or stop, :manage to create / edit
 * / clone / enable, :delete to remove. db-scripts/322 creates them and grants
 * all four to whoever holds data_ops:sync today, so nobody loses access.
 *
 * data_ops:sync was accepted alongside these for one release, so a front-end
 * deployed ahead of script 322 could not lock people out. That fallback is gone
 * now the script has run: it granted dump_sched:* to every role holding
 * data_ops:sync, so it protected nobody — while making a cleared Dump Scheduler
 * checkbox a no-op for those roles, which is the same trap Retail Insights had.
 */
router.use(requireAuth, requirePermission('dump_sched:view'));

const canRun    = requirePermission('dump_sched:sync');
const canManage = requirePermission('dump_sched:manage');
const canDelete = requirePermission('dump_sched:delete');

// ── Who a schedule belongs to ────────────────────────────────────────────────
// A schedule is OWNED by a user (DUMP_SCHEDULE.OWNER_USERNAME, db-scripts/324)
// and may additionally be SHARED with roles (ALLOWED_ROLES, db-scripts/322,
// a comma-separated list of role NAMES).
//
//   you own it              -> you see and operate it
//   you hold admin:manage   -> you see and operate everything
//   one of your roles is in ALLOWED_ROLES -> you see and operate it
//   otherwise               -> it is not yours, and the list does not show it
//
// Note what the owner column changed: before it, a row with an empty
// ALLOWED_ROLES was visible to EVERYONE who could open the page, which made the
// scheduler one shared list of two dozen jobs belonging to different people.
// Now unowned-and-unshared means administrators only — they are the ones who can
// assign it an owner. db-scripts/324 seeds OWNER_USERNAME from CREATED_BY so
// that flip does not take anybody's existing jobs away from them.
//
// The administrator override is deliberate in both directions: somebody has to
// be able to fix a schedule whose owner has left or whose owning role was
// deleted, and a nightly job with nobody able to see or stop it is the worst
// outcome this page can produce.
const OVERRIDE_PERM = 'admin:manage';

function parseRoles(csv) {
  return String(csv || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
}

/** Login names are compared case-insensitively — auth lowercases them at login. */
const normName = (v) => String(v || '').trim().toLowerCase();

/** The caller's own login name. */
function callerName(req) { return normName(req.user?.username); }

/** ADMIN / SUPER_ADMIN: sees and operates everybody's schedules. */
function isAdmin(req) { return !!req.user?.permissions?.includes(OVERRIDE_PERM); }

/** Is this caller the owner of the row? */
function ownsRow(req, row) {
  const owner = normName(row?.OWNER_USERNAME);
  const me = callerName(req);
  return !!owner && !!me && owner === me;
}

// ── Who else may see it: VISIBILITY (db-scripts/584, user, 25-Nov-2026) ────────
// The OWNER chooses one of four, on the schedule form:
//   private   just the owner (and administrators)
//   users     named users, each 'view' or 'edit'      (SHARED_USERS, JSON [{u, a}])
//   roles     everyone holding one of ALLOWED_ROLES   -> 'edit'
//   everyone  everybody who can open the page         -> EVERYONE_ACCESS ('view' | 'edit')
// NULL VISIBILITY (every row from before the column) reads as 'roles' when it has
// ALLOWED_ROLES and 'private' otherwise — exactly what those rows meant already.
//
// Access levels, each including the one before:
//   view   see it, its run history and its runs in Recent Activity
//   edit   + run now, stop, pause/resume, edit the job, file it in a folder
//   owner  + delete it and change who it is shared with (owner and administrators)
// Role sharing used to include delete too; it is 'edit' now, so only the owner and an
// administrator can remove a job somebody else depends on.
const VISIBILITIES = ['private', 'users', 'roles', 'everyone'];
const ACCESS_RANK = { view: 1, edit: 2, owner: 3 };
const normAccess = (v) => (String(v || '').trim().toLowerCase() === 'edit' ? 'edit' : 'view');

/** SHARED_USERS as [{ u: 'login', a: 'view'|'edit' }]; junk reads as nobody. */
function parseSharedUsers(raw) {
  if (!raw) return [];
  let list;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return []; }
  if (!Array.isArray(list)) return [];
  return list
    .map(x => ({ u: String(x?.u ?? x?.username ?? '').trim(), a: normAccess(x?.a ?? x?.access) }))
    .filter(x => x.u);
}

/** The visibility a row actually has, legacy rows included. */
function visibilityOf(row) {
  const v = String(row?.VISIBILITY || '').trim().toLowerCase();
  if (VISIBILITIES.includes(v)) return v;
  return parseRoles(row?.ALLOWED_ROLES).length ? 'roles' : 'private';
}

/** The caller's access to a schedule row: 'owner' | 'edit' | 'view' | null. */
function accessFor(req, row) {
  if (isAdmin(req)) return 'owner';
  if (ownsRow(req, row)) return 'owner';
  // No owner column at all (an old database whose ALTER never ran) falls back to
  // the pre-ownership rule — unrestricted means everyone.
  if (!cols().owner) {
    const allowed = parseRoles(row?.ALLOWED_ROLES);
    const mine = (req.user?.roles || []).map(x => String(x).toUpperCase());
    return !allowed.length || allowed.some(a => mine.includes(a)) ? 'edit' : null;
  }
  switch (cols().share ? visibilityOf(row) : (parseRoles(row?.ALLOWED_ROLES).length ? 'roles' : 'private')) {
    case 'everyone': return normAccess(row?.EVERYONE_ACCESS);
    case 'users': {
      const me = callerName(req);
      const hit = parseSharedUsers(row?.SHARED_USERS).find(x => normName(x.u) === me);
      return hit ? hit.a : null;
    }
    case 'roles': {
      const allowed = parseRoles(row?.ALLOWED_ROLES);
      const mine = (req.user?.roles || []).map(x => String(x).toUpperCase());
      return allowed.some(a => mine.includes(a)) ? 'edit' : null;
    }
    default: return null;
  }
}

/** "Shared with me": somebody else's job that a real grant (user / role / everyone) gives me —
    not the administrator override, which would list every other person's job. */
function sharedWithMe(req, row) {
  if (ownsRow(req, row)) return false;
  return !!accessFor({ user: { ...(req.user || {}), permissions: [] } }, row);
}

/** May this caller see a schedule row at all? */
function allowedFor(req, row) { return !!accessFor(req, row); }

/** Does the caller's access reach `need`? */
const hasAccess = (acc, need) => (ACCESS_RANK[acc] || 0) >= (ACCESS_RANK[need] || 1);

/**
 * The ALLOWED_ROLES value to store, from the request body.
 *
 * Kept out of validate(): that function branches per viewKind and returns from
 * a dozen places, and who may operate a schedule has nothing to do with which
 * report it dumps. An empty list is stored as NULL — "unrestricted" — rather
 * than '' so the column reads the same as every pre-existing row.
 *
 * Sharing is additive only. The old rule — you had to include one of your own
 * roles or you would lose sight of your own schedule — is gone, because
 * ownership now guarantees you can see it: a PLANNER can hand a job to MANAGER
 * alone and still find it in their own list.
 */
function normaliseAllowedRoles(req) {
  const body = req.body || {};
  const raw = Array.isArray(body.allowedRoles) ? body.allowedRoles : parseRoles(body.allowedRoles);
  const wanted = [...new Set(raw.map(x => String(x).trim().toUpperCase()).filter(Boolean))];
  if (!wanted.length) return { ok: true, value: null };
  return { ok: true, value: wanted.join(',').slice(0, 500) };
}

/**
 * Who the schedule is shared with, from the request body:
 *   { visibility, sharedUsers: [{ username, access }], everyoneAccess, allowedRoles }
 * Returns { ok, value: { vis, roles, users, everyone } } — the four columns to store.
 *
 * Only the owner (or an administrator) decides this. Somebody editing a job shared
 * with them gets back exactly the sharing it already had, whatever the body says,
 * so a 'view' grant cannot be raised to 'edit' by the person holding it.
 *
 * A body without `visibility` (a client from before db-scripts/584) keeps the old
 * meaning: allowedRoles given -> 'roles', none -> 'private'.
 *
 * Only the list that matches the chosen visibility is stored; the others are
 * cleared, so a row never carries a dormant share list that a later switch of
 * VISIBILITY would silently bring back.
 *
 * `owner` is the OWNER_USERNAME being saved — sharing a job with its own owner is
 * dropped as noise.
 */
async function normaliseSharing(req, current, isOwnerOrAdmin, owner) {
  if (current && !isOwnerOrAdmin) {
    return { ok: true, value: {
      vis: current.VISIBILITY ?? null, roles: current.ALLOWED_ROLES ?? null,
      users: current.SHARED_USERS ?? null, everyone: current.EVERYONE_ACCESS ?? null,
    } };
  }
  const body = req.body || {};
  const ar = normaliseAllowedRoles(req);
  if (!ar.ok) return ar;

  let vis = String(body.visibility ?? '').trim().toLowerCase();
  if (!vis) {
    // A client from before db-scripts/584 (e.g. a cached old bundle) sends no `visibility`. With
    // roles it means 'roles'; with none on an EDIT it keeps whatever sharing the row has, so an
    // old browser cannot quietly turn a Users/Everyone job private.
    if (ar.value) vis = 'roles';
    else if (current) {
      return { ok: true, value: {
        vis: current.VISIBILITY ?? null, roles: current.ALLOWED_ROLES ?? null,
        users: current.SHARED_USERS ?? null, everyone: current.EVERYONE_ACCESS ?? null,
      } };
    } else vis = 'private';
  }
  if (!VISIBILITIES.includes(vis)) return { ok: false, error: `Unknown visibility: ${body.visibility}` };
  // Without the db-scripts/584 columns there is nowhere to store a user / everyone share —
  // refuse loudly rather than save the job as private and say "updated".
  if ((vis === 'users' || vis === 'everyone') && !cols().share) {
    return { ok: false, status: 503,
      error: 'Sharing with users / everyone is not available on this server yet (db-scripts/584 not applied). Use Private or Roles.' };
  }

  if (vis === 'roles') {
    if (!ar.value) return { ok: false, error: 'Pick at least one role to share with, or choose Private.' };
    return { ok: true, value: { vis, roles: ar.value, users: null, everyone: null } };
  }
  if (vis === 'everyone') {
    return { ok: true, value: { vis, roles: null, users: null, everyone: normAccess(body.everyoneAccess) } };
  }
  if (vis === 'private') return { ok: true, value: { vis, roles: null, users: null, everyone: null } };

  // vis === 'users'
  const raw = Array.isArray(body.sharedUsers) ? body.sharedUsers : [];
  const ownerKey = normName(owner);
  const byName = new Map();
  for (const x of raw) {
    const u = String(x?.username ?? x?.u ?? '').trim();
    if (!u || normName(u) === ownerKey) continue;
    byName.set(normName(u), { u, a: normAccess(x?.access ?? x?.a) });   // last one wins
  }
  if (!byName.size) return { ok: false, error: 'Pick at least one user to share with, or choose Private.' };
  if (byName.size > 100) return { ok: false, error: 'A schedule can be shared with at most 100 users.' };

  // Canonical spelling from the user table, so a typo cannot grant access to a login
  // that does not exist. Auth unreachable -> store what was asked rather than refuse.
  let list = [...byName.values()];
  try {
    const known = await authDb.query(`SELECT username FROM ${authDb.T.USERS}`);
    const canon = new Map(known.map(r => [normName(r.username ?? r.USERNAME), r.username ?? r.USERNAME]));
    const missing = list.filter(x => !canon.has(normName(x.u))).map(x => x.u);
    if (missing.length) return { ok: false, error: `No such user: ${missing.join(', ')}` };
    list = list.map(x => ({ u: canon.get(normName(x.u)), a: x.a }));
  } catch (_) { /* keep as typed */ }

  const json = JSON.stringify(list);
  if (json.length > 8000) return { ok: false, error: 'Too many users in the share list.' };
  return { ok: true, value: { vis, roles: null, users: json, everyone: null } };
}

/**
 * The OWNER_USERNAME to store, from the request body.
 *
 * Only an administrator chooses. Everybody else owns what they create and keeps
 * whatever owner the row already has: a job shared with your role stays its
 * owner's, so opening it and pressing Save does not quietly take it off them.
 * An UNOWNED row stays unowned when a non-administrator saves it (db-scripts/584): only an
 * administrator assigns it, since ownership now carries delete and control of sharing.
 *
 *   body.owner absent      -> keep the current owner (edit), or the caller (create)
 *   body.owner ''          -> unassigned; administrators only, until someone sets it
 *   body.owner 'name'      -> that user (validated against AUTH_USERS)
 *
 * `current` is the existing row on an edit, absent on a create.
 */
async function normaliseOwner(req, current) {
  const me = String(req.user?.username || '').trim() || null;
  const body = req.body || {};

  // A non-administrator never changes the owner of an existing row — not even an UNOWNED one:
  // adopting it would hand an edit-shared user delete rights and control of who else sees it,
  // which only the owner and administrators have (db-scripts/584).
  if (!isAdmin(req)) return { ok: true, value: current ? (current.OWNER_USERNAME || null) : me };
  if (body.owner === undefined) return { ok: true, value: current ? (current.OWNER_USERNAME || null) : me };

  const wanted = String(body.owner || '').trim();
  if (!wanted) return { ok: true, value: null };          // deliberately unassigned

  // Resolved against the user table so a typo cannot park a schedule on a login
  // that does not exist — which would read as "unowned" to nobody's benefit and
  // be invisible to everyone but administrators. The canonical spelling is what
  // gets stored, so the Owner column reads the same as the admin screen.
  try {
    const u = await authDb.one(
      `SELECT username FROM ${authDb.T.USERS} WHERE LOWER(username) = @u LIMIT 1`, { u: wanted.toLowerCase() });
    if (!u) return { ok: false, error: `No such user: ${wanted}` };
    return { ok: true, value: u.username };
  } catch (_) {
    // Auth tables unreachable (they are in Snowflake, a separate system).
    // Store what was asked for rather than refusing the save.
    return { ok: true, value: wanted.slice(0, 100) };
  }
}

/**
 * The folder a schedule is filed under (db-scripts/514) — free text, grouped on by the page.
 * Whitespace collapsed so "Vendor  reports" and "Vendor reports " are one folder; blank = Unfiled
 * (NULL). `undefined` when the body does not carry the key at all, so a client that predates the
 * field keeps the folder a schedule already has instead of wiping it on every save.
 */
/* RUN_HOST (db-scripts/567): the one server that fires this schedule on its cron; '' = any server.
   undefined = the key was not sent, so an edit leaves the stored value alone. */
function normaliseRunHost(body) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'runHost')) return undefined;
  const h = String(body.runHost ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 150);
  return h || null;
}

function normaliseFolder(body) {
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'folder')) return undefined;
  const f = String(body.folder ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return f || null;
}

/**
 * Which optional DUMP_SCHEDULE columns exist.
 *
 * db/connection.js adds both on service start and db-scripts/322 / 324 add them
 * too, so in practice they are always there. Checked anyway, once and cached,
 * because naming a missing column in a SELECT is a hard error: if either ALTER
 * ever fails — a locked table, a read-only replica, a database restored from
 * before the change — this page would answer "Invalid column name" and stop
 * working entirely, which is a far worse outcome than losing one feature.
 *
 * ALLOWED_ROLES absent means no schedule is restricted; OWNER_USERNAME absent
 * means no schedule is owned, and allowedFor falls back to the pre-ownership
 * rule so the list does not go empty for everyone who is not an administrator.
 */
/* Snowflake APP_OPS (10-Nov-2026): the tables are created with every column
   (scripts/migrate-dump-scheduler-to-snowflake.js), so nothing is optional any
   more. The cols() / ensureCols() shape is kept so the call sites read as before. */
/* The one exception is the user-sharing trio (db-scripts/584: VISIBILITY, SHARED_USERS,
   EVERYONE_ACCESS), which postdates that migration. The first request adds them itself
   (ADD COLUMN IF NOT EXISTS, nullable, so it is a no-op once the script has run). If that fails
   (no ALTER grant), `share` stays false: the page keeps working on owner + roles alone
   instead of failing every SELECT with "invalid identifier". Retried after 10 minutes. */
const _cols = { allowedRoles: true, owner: true, triggeredBy: true, folder: true, share: false };
let _shareCheckedAt = 0;
let _sharePending = null;
/** Synchronous read — accessFor runs per row and cannot await. */
function cols() { return _cols; }
async function ensureCols() {
  if (_cols.share || Date.now() - _shareCheckedAt < 10 * 60 * 1000) return _cols;
  if (!_sharePending) {
    _sharePending = (async () => {
      const probe = () => D.one(`SELECT VISIBILITY, SHARED_USERS, EVERYONE_ACCESS FROM ${D.T.SCHEDULE} LIMIT 1`);
      try {
        // Look first: ALTER needs OWNERSHIP of the table even with IF NOT EXISTS, and a host that
        // signs in as a lesser Snowflake user must still use columns somebody else already added.
        try { await probe(); }
        catch (_) {
          await D.exec(`ALTER TABLE ${D.T.SCHEDULE} ADD COLUMN IF NOT EXISTS VISIBILITY VARCHAR(10)`);
          await D.exec(`ALTER TABLE ${D.T.SCHEDULE} ADD COLUMN IF NOT EXISTS SHARED_USERS VARCHAR(8000)`);
          await D.exec(`ALTER TABLE ${D.T.SCHEDULE} ADD COLUMN IF NOT EXISTS EVERYONE_ACCESS VARCHAR(10)`);
          await probe();
        }
        _cols.share = true;
      } catch (e) {
        console.warn('[dump-scheduler] user sharing unavailable (db-scripts/584 not applied?):', e.message);
      } finally {
        _shareCheckedAt = Date.now();
        _sharePending = null;
      }
    })();
  }
  await _sharePending;
  return _cols;
}

/** The optional columns, as a SELECT list fragment (leading comma included). */
async function optCols(prefix = '') {
  const c = await ensureCols();
  const p = prefix;
  return `${c.allowedRoles ? `, ${p}ALLOWED_ROLES` : ''}${c.owner ? `, ${p}OWNER_USERNAME` : ''}${
    c.folder ? `, ${p}FOLDER` : ''}${c.share ? `, ${p}VISIBILITY, ${p}SHARED_USERS, ${p}EVERYONE_ACCESS` : ''}`;
}

/** A row as the page receives it: plus the caller's own access, so it can grey out
    what they may not do. SHARED_USERS goes out parsed. */
function forCaller(req, row) {
  const out = { ...row, MY_ACCESS: accessFor(req, row), VISIBILITY: cols().share ? visibilityOf(row) : (
    parseRoles(row.ALLOWED_ROLES).length ? 'roles' : 'private') };
  if ('SHARED_USERS' in row) out.SHARED_USERS = parseSharedUsers(row.SHARED_USERS).map(x => ({ username: x.u, access: x.a }));
  return out;
}

/** SCHED_COLS plus whichever optional columns exist. */
async function schedCols() {
  return `${SCHED_COLS}${await optCols()}`;
}

/** Loads a schedule and refuses it if it is not the caller's to see. */
async function loadOwned(req, res, id, need = 'view') {
  const cols = `ID, NAME, VIEW_KIND${await optCols()}`;
  const row = await D.one(`SELECT ${cols} FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id });
  if (!row) { res.status(404).json({ error: 'Schedule not found' }); return null; }
  // A schedule of the other app's kind is not ours to show, edit or run (config/appModule.js).
  if (!ownsViewKind(row.VIEW_KIND)) {
    res.status(404).json({ error: `Schedule not found in the ${APP_MODULE.toUpperCase()} app` }); return null;
  }
  const acc = accessFor(req, row);
  if (!acc) {
    // 404, not 403: a schedule restricted away from you should not even confirm
    // it exists, and the UI never lists it, so a 403 could only come from a
    // guessed id.
    res.status(404).json({ error: 'Schedule not found' });
    return null;
  }
  if (!hasAccess(acc, need)) {
    // You can see it, so a 403 gives nothing away, and it says what is missing.
    res.status(403).json({ error: need === 'owner'
      ? `Only the owner of "${row.NAME}" or an administrator can do that.`
      : `"${row.NAME}" is shared with you to view only.` });
    return null;
  }
  row.MY_ACCESS = acc;
  return row;
}

const DEFAULT_TZ = process.env.TZ || 'Asia/Kolkata';
// 'plan'/'gap'                  = the D-Report / D-Gap dump (week grain).
// 'monthly_plan'/'monthly_gap'  = the Snowflake D-Monthly / D-Monthly Gap dump (month grain). Same
//   report-style dump (Level × Format × period split × Parallel), so they are NOT store-plan views.
// The rest are store-hierarchy roll-ups keyed by _STORE_PLAN_LEVELS name (see STORE_PLAN_VIEWS in
// ../dumpScheduler) — they take no Level, no Parallel and no Week-wise split.
const STORE_PLAN_VIEWS = ['flr_segment', 'flr_rev_division', 'flr_rev_subdivision', 'month_plan',
  // MONTH-grain twins of the first three (ml-engine sf_flr_rollup_month.py). Store-plan shaped —
  // ONE file per format for the whole period range — but their period axis is MONTHS, so they are
  // also listed in MONTH_PERIOD_VIEWS below. month_plan stays WEEK-period: it is the week→month
  // roll-up, so weeks are genuinely what you request and its SQL folds them into months.
  'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision',
  // D-Monthly Sub-Level Plan (ST × FLR × MAJ_CAT × <sub-level>). Store-plan shaped and month-period,
  // with ONE extra config field no other view has: `sublevel` — which of the eight dimensions to dump
  // (the level itself is `month_sublevel_<slug>`, see toStorePlanOpts in ../dumpScheduler).
  'month_sublevel'];
// The 8 sub-level slugs, from ml-engine's sf_sublevel_month.LEVELS (and _MONTH_SUBLEVEL_TAGS in
// routes/saleplan.js). Validated at save time so an unknown slug can't reach the dump.
const SUBLEVELS = ['fabric_2', 'fit', 'sz', 'vnd', 'clr', 'fab_main_mvgr_1', 'fab_main_mvgr_2', 'seg'];
// Output layout for an over-sized dump — mirrors _SPLIT_MODES in routes/saleplan.js.
const SPLIT_MODES = ['month', 'workbooks', 'sheets'];
// Optional extra split: one file per value of a column — mirrors _SUBLEVEL_SPLIT_COLS in
// routes/saleplan.js ('' / absent = off).
const LEVEL_SPLITS = ['rdc', 'cluster', 'store', 'sub_div', 'div', 'seg', 'majcat', 'status', 'flr'];
// Report-style views whose period axis is MONTHS (FY_MONTH), not weeks — see MONTH_VIEWS usage below.
const MONTH_VIEWS = ['monthly_plan', 'monthly_gap'];
// EVERY view whose period axis is months, report-style or store-plan. This — not MONTH_VIEWS — is
// what decides whether validate() stores `months` or `weeks`. MONTH_VIEWS stays exactly as it was so
// it can keep meaning "the report-style D-Monthly kinds" (it also composes VIEW_KINDS below).
/* SPACE PLAN > GANDOLA REPORT (SP Live, AKS_GOLD.GLD_SP_LIVE) - the cron'd twin of that page's exports.
   Report-shaped like D-Monthly (FY + months, a Level, formats, the same filters, month-wise split), so it
   rides the generic report validation below with three differences: its own formats, its own Level
   vocabulary (at most ONE, or none for a single file), and no cluster filter (a Space Plan row has no
   CLUSTER). Mirrors routes/akash/gandolaReport.js (dump.FORMATS / dump.LEVELS). */
const GR_VIEW = 'gandola_report';
const GR_FORMATS = ['raw', 'stock', 'sale', 'format', 'splayout'];
const GR_LEVELS = ['RDC_CD', 'STATE', 'ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];
const MONTH_PERIOD_VIEWS = [...MONTH_VIEWS,
  'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision', 'month_sublevel', GR_VIEW];
// Fiscal months in FISCAL order (APR = fiscal month 1) — same list/order as ml-engine's
// sf_monthly.FY_MONTHS and _FY_MONTHS in routes/saleplan.js. Used to validate + order cfg.months.
const FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
/* CALENDAR months (JAN..DEC) — NOT the fiscal FY_MONTHS above. The month-wise KPI loader proc
   takes a CALENDAR month name ('JUL' = July) because the KPI table's MONTH_NO is calendar-numbered.
   Keeping the two lists separate is the point: a fiscal month index reaching that proc would load
   the wrong month silently. */
const CAL_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/* Not a dump: it runs the month-wise KPI loader procedures instead of writing files. It therefore
   carries NO levels / formats / dump folder / parallel / split / filters, which is why validate()
   returns early for it rather than threading exemptions through every check below. */
const KPI_LOAD_VIEW = 'month_kpi_load';
/* Same job, ARTICLE grain (db-scripts/269). A separate view kind rather than a flag on the one
   above, because they are two independent schedules: the maj-cat load is minutes and feeds the
   plan, the article load is ~20M rows a month and feeds a report only, so they want different
   crons and one failing must not mark the other's schedule failed. Both are validated and
   dispatched by the SAME branches below — everything tests membership of KPI_LOAD_VIEWS. */
const ART_KPI_LOAD_VIEW = 'month_art_kpi_load';
const KPI_LOAD_VIEWS = new Set([KPI_LOAD_VIEW, ART_KPI_LOAD_VIEW]);
/* A saved MIS report, dumped to a folder. Its own view kind because its period axis is neither
   weeks nor months but a DATE RULE resolved at fire time, and it carries none of the level /
   format / parallel / split machinery the report-style dumps need - one report, one file.
   Validated and dispatched by its own branches, like the KPI loads above. */
const MIS_VIEW = 'mis_report';
/* Resolved on every firing, never at save time: a schedule holding fixed dates would re-dump the
   same frozen range forever. Mirrors the KPI load's calMonth 'CURRENT'. */
const MIS_DATE_RULES = ['yesterday', 'last7', 'last30', 'mtd', 'last_month'];
const MIS_FORMATS = ['raw', 'template'];
/* A saved INVENTORY report (Snowflake -> MIS -> Inventory Reports), dumped to a folder. Its own kind,
   not MIS_VIEW: it reads a different engine (/sf-inv-report) and a SNAPSHOT - its date rule picks one
   as-of day ('latest' ET reading, or IST yesterday), where an MIS report's picks a range. */
const INV_VIEW = 'inv_report';
const INV_DATE_RULES = ['latest', 'yesterday'];
/* The Vertical Inventory (Article) REBUILD on a cron - the page's Rebuild button. Writes no files,
   so like the loads it carries no folder / level / format; only which as-of date. */
const VIB_VIEW = 'vert_inv_build';
const VIB_DATE_RULES = ['latest', 'yesterday'];
/* The day-wise LOADER, on a cron - what the "Load from proc" panel does by hand. Writes no files,
   so like the KPI loads it carries no folder / level / format at all. Its own kind rather than a
   flag on MIS_VIEW: one produces files and the other refreshes the facts those files are built
   from, so they want different crons and one failing must not mark the other's schedule failed. */
const MIS_LOAD_VIEW = 'mis_day_load';
/* The MIS MODULE MONITOR's health check, on a cron. Loads nothing and writes nothing: it scores
   the last N days of both day-wise facts against their sources and FAILS THE RUN when they are
   short, so the alerting surface is the run history this scheduler already keeps rather than a
   second notification system nobody would wire up.

   Its own kind, and deliberately NOT folded into MIS_LOAD_VIEW as a post-step: a check that only
   ran after a load could never report the failure that matters most, which is the load that did
   not run at all. It has to fire on its own cron, on mornings when nothing else did.
   `days` is the trailing window, not a date rule - see the health endpoint's own reasoning for
   why yesterday alone is not enough. */
const MIS_HEALTH_VIEW = 'mis_health_check';
/* The PO Variant Article LOAD (SP_ST_VAR_PO_LOAD + SP_ST_VAR_PO_GRC_LOAD), on a cron - the page's
   "Load from proc". Writes no files; its one setting is how many months back the rolling window
   reaches (from the 1st of that month to today, resolved at fire time). Re-reading a PO is what
   refreshes its pending, so the window decides how much of the open book a run keeps current. */
const VAR_PO_LOAD_VIEW = 'mis_var_po_load';
/* Day Wise Trend's MONTH stock (BRONZE.MONTH_WISE_ST_VAR_STOCK, db-scripts/525), on a cron. Writes no
   files; its one setting is how many months before the running one each firing rebuilds (0..18,
   default 1 = this month and last). */
const MONTH_STK_LOAD_VIEW = 'mis_month_stock_load';
/* Day Variant Art Ref Data (AKS_SILVER.SLV_FCT_DAY_VAR_REF, db-scripts/542), on a cron — the page's
   "Load from proc": SP_AKS_DAY_VAR_REF_LOAD for the `daysBack` IST days ending yesterday. Writes no
   files. The Auto Sale Sub-Grid reads this table; 06:00 daily, current date - 1, is the intended use. */
const DAY_VAR_REF_LOAD_VIEW = 'aks_day_var_ref_load';
/* THE MORNING CHAIN (user, 20-Nov-2026; dumpScheduler/morningChain.js), formerly two Snowflake tasks
   and an in-process cron. No files. Open Stock and Auto Sale take `waitMinutes` (how long a firing
   keeps retrying while the data is not in); Day Ref takes `daysBack` (the window ending yesterday). */
const OPEN_STOCK_LOAD_VIEW = 'aks_open_stock_load';
const DAY_REF_LOAD_VIEW = 'aks_day_ref_load';
const AUTO_SALE_DAILY_VIEW = 'aks_auto_sale_daily';
const MORNING_CHAIN_VIEWS = [OPEN_STOCK_LOAD_VIEW, DAY_REF_LOAD_VIEW, AUTO_SALE_DAILY_VIEW];
/* Auto Sale Plan (Ajay) pipeline (routes/akash/autoSaleAjayPipeline.js, 20-Nov-2026): every Ajay level in turn -
   MAJ CAT, Size ... Colour, Gen-Art Colour - as-of yesterday, generate only (the planner approves). No files.
   Settings: monthCount (1..13, default 5) and levels (empty = all). Intended: daily 07:00, after the 06:00
   Day Variant Art Ref load and the 06:30 BGT SALE V fetch. */
const AJAY_PIPE_VIEW = 'aks_ajay_pipeline';
const AJAY_PIPE_LANES = ['MAJ', 'SZ', 'SEG', 'VND', 'YRN', 'WVE', 'FIT', 'CLR', 'GAC'];
/* The MIS Command Center daily build (category snapshot + store x variant table), on a cron. Writes no
   files; its one setting is how long a firing keeps retrying while the day's loads have not landed. */
const CC_REBUILD_VIEW = 'mis_cc_rebuild';
/* The Bin Wise snapshot (BRONZE.ET_ZPBI_ZWM_BIN_MOC), dumped to a folder - the cron'd twin of the
   page's own "Write to folder" button. Its own view kind, and NOT a saved MIS report: the bin table
   is a different grain (one row per warehouse bin, no article and no sale WINDOW), which is exactly
   why it is its own page and its own dump runner in routes/saleplan.js rather than a report
   definition.

   NO PERIOD AXIS AT ALL - not weeks, not months, and not even a date rule. It always dumps the
   LATEST snapshot, resolved on every firing by the dump's own probe. Storing a PUR_DATE would pin
   a nightly schedule to the day it was created on, and since the table currently holds exactly one
   day, that schedule would start writing empty files the moment the extract moved forward. */
/* The DAY WISE SALE & STOCK TREND workbook, written to a folder - the cron'd twin of the page's
   Excel / CSV buttons. Its own kind for the same reason Bin Wise is: the second axis is DAYS, one
   block of columns each, which no saved MIS report can express (a report is dimensions x sale
   WINDOWS, anchored on one date).

   NO STORED DATES. It carries `days`, a trailing window resolved on every firing from the latest
   loaded stock day - the same rule the bin dump's latest-snapshot probe follows. A From/To saved
   into the schedule would freeze a nightly dump on the day it was created.

   THE GRAIN, THE TAGS AND THE MEASURES ARE NOT VALIDATED AGAINST A LIST HERE, unlike the bin
   dump's six split columns, and that is deliberate rather than lax. Those six are a property of
   one table and can be mirrored safely; this vocabulary is 143 dimensions and 244 stock tags drawn
   from the store and product masters, so a copy in Node would drift the first time a master gained
   a column. Shape is checked here, names are checked by ml-engine, which owns them - and a bad
   name fails the run with its own message rather than being silently dropped.

   WHAT IS CHECKED HERE is the one rule a schedule cannot discover for itself: an ARTICLE-DEEP
   grain with nothing narrowing it is 1.52 crore rows, which ml-engine refuses. A schedule like
   that would fail every night at 2am, so it is refused at save time instead. A SPLIT counts as
   narrowing, because each file is a filtered re-run of its own value. */
const DAY_TREND_VIEW = 'day_trend';
/* Mirrors ARTICLE_DIMS in ml-engine's sf_day_trend.py - five names, stable, and the only part of
   that module's vocabulary worth copying (see the note above). */
const DAY_TREND_ARTICLE_DIMS = ['VAR_ART', 'GEN_ART_NUMBER', 'GEN_ART_DESC', 'COLOR', 'SIZE_1'];
const DAY_TREND_FORMATS = ['xlsx', 'csv'];
/* The same ceiling ml-engine's MAX_DAYS carries: every day is its own block of columns and its own
   aggregates, so the width and the work grow together. */
const DAY_TREND_MAX_DAYS = 30;   // last N days = To - N (31 day blocks at 30), ml-engine MAX_DAYS - 1
/* THE TNA REPORT, dumped to a folder. The sibling of the day-wise trend above and built the same
   way, with one difference that shapes the whole kind: it has NO PERIOD AXIS AT ALL - not weeks,
   not months, not a date rule, not even a window width. BRONZE.SRM_TNA_REPORT is a snapshot of
   what is PENDING, replaced wholesale on each load, so the whole table is "the current position"
   and a stored range would only ever narrow it to a slice that ages. A schedule that wants a slice
   says so with a filter, on any of the 30 dimensions.

   NOTHING ELSE IS MIRRORED FROM ml-engine. The grain, the measures, the 37 stages and what a stage
   block holds are validated as NAMES only - shape, not vocabulary - because the engine already
   refuses an unknown one by name, and a copy of its catalogue here would drift the first time SRM
   added a stage. There is also no save-time grain rule to enforce: unlike the day trend, the
   deepest grain this table has is 30,940 rows. */
const TNA_VIEW = 'tna';
const TNA_FORMATS = ['xlsx', 'csv'];
/* A SAVED VARIANT ARTICLE PO PENDING REPORT (/sf-mis-var-po-pend-reports), dumped to a folder - the
   cron'd twin of that page's Excel / CSV buttons. The report brings its grain, filters, conditions,
   delivery-month blocks and To rule, read at fire time; the schedule adds only where, which format
   and an optional ONE-column split (one file per value). The split column is checked as a NAME only
   - ml-engine refuses one it cannot filter on. */
const VAR_PO_PEND_VIEW = 'var_po_pend';
// The same, over a saved PO VARIANT report (/sf-mis-var-po-reports) - identical config and checks.
const VAR_PO_RPT_VIEW = 'var_po_report';
const VAR_PO_PEND_FORMATS = ['xlsx', 'csv'];
/* ANY OF THE SCM VIEWS (seven from 387, three from 391), dumped to a folder - the cron'd twin of the SCM Report page's
   Excel / CSV buttons. db-scripts/387 publishes them in V2RETAIL.SILVER and ml-engine's sf_scm.py
   reads them.

   ONE VIEW KIND WITH A `report` FIELD, not seven kinds. The seven are the same shape - a flat
   view, a tick-list of dimensions, a search box, an anchor - and differ only in a column
   catalogue, which lives in ml-engine's REPORTS map. Seven kinds would mean seven copies of this
   branch, seven runners and seven forms for one behaviour.

   NO PERIOD AXIS IN THE CONFIG AT ALL - no FY, no weeks, no months, no date rule, no window
   width. Each report's anchor is resolved by ml-engine on every read, and which kind it is belongs
   to the VIEW, not to the schedule:

     run    PRD / inbound in-transit: the LATEST run loaded. A stored run date would re-dump one
            frozen day for ever.
     date   scanning / HU clearance / Wazirpur: the report's own trailing window, ending at the
            view's MAX(date) rather than at today - which is what keeps the scanning report from
            writing empty files while BRONZE.ZWM_HU_BIN is stalled.
     none   V01 stock / picking vs pending: the current position, whole.

   THE REPORT SLUGS ARE MIRRORED HERE; the columns and filters are NOT. A slug is one of seven and
   a wrong one is always a mistake, so it is refused at save time rather than every night at 2am -
   the same reasoning as the bin dump's six split columns. The column and filter vocabularies are
   30-odd names per view drawn from the views themselves, so they are checked for SHAPE here and by
   NAME in ml-engine, which owns them; a copy here would drift the first time a view gained a
   column. Mirrors the keys of REPORTS in ml-engine/app/routes/sf_scm.py. */
const SCM_VIEW = 'scm_report';
const SCM_REPORTS = ['msa_scanning', 'hu_clearance', 'prd_report', 'in_transit',
                     'wazirpur_dispatch', 'v01_stock', 'picking_vs_pending',
                     /* db-scripts/391 */ 'dh24_bin_mvmt', 'grc_vs_putaway', 'rec4_purchase'];
/* USER-ADDED SCM reports (db-scripts/392) have slugs no list here can know - they are created from
   the SCM Report page's "Add view" editor at runtime. So a slug outside SCM_REPORTS is accepted if
   it has a slug's SHAPE, and ml-engine - which owns the catalogue - refuses an unknown one when the
   schedule fires, naming the reports that exist. The ten built-ins are still checked by name. */
const SCM_SLUG_RE = /^[a-z][a-z0-9_]{1,60}$/;
const SCM_FORMATS = ['csv', 'xlsx'];
/* THE ALLOCATION GAP WORKBOOKS — the 27 sheets the allocation team reads, filled from one ARS
   run and written to a folder. Its own view kind because nothing else here has this shape: the
   unit is a QUESTION ("display given but nothing allocated"), each question is one template with
   its own GAP formula, and a schedule picks which questions to ask rather than which slice of one
   report to take.

   NO PERIOD AXIS AND NORMALLY NO SESSION EITHER. An allocation run is one decision taken at one
   instant, so there is no range to store; and the session is resolved by ml-engine at FIRING time,
   which is what makes a nightly schedule follow the runs instead of re-cutting one frozen session
   for ever. A pinned session is allowed and is for deliberately re-cutting an old run — it is kept
   only when it is given, so a schedule cannot silently carry a stale one.

   THE REPORT KEYS ARE NOT MIRRORED HERE, deliberately, and this is the opposite call from the SCM
   branch above. There are 27 of them against SCM's seven, they are the report CATALOGUE rather
   than a fixed vocabulary, and the form reads them live from /sf-alloc-gap-params. A copy here
   would drift the first time a report was added, and the cost of not having one is small: the
   runner drops an unknown key with a named warning on the run row and builds the rest, which is
   the right behaviour for a catalogue that grows. Shape is still checked. An EMPTY list means all
   27, which is what a nightly schedule wants. */
const ALLOC_GAP_VIEW = 'alloc_gap';
/* The ST-MJ line-item GAP dashboard workbook (ml-engine sf_stmj_gap.py). A folder and whether to
   include the counted-rows sheet; no period - the runner takes the latest stock day at firing and
   waits for that day's background build if it is not ready yet. */
const STMJ_GAP_VIEW = 'stmj_gap';
const BIN_VIEW = 'bin_wise';
/* The columns a bin dump may split on. Mirrors FILTER_COLS in ml-engine's sf_bin_report.py, which
   is also the tick-list the page offers - and the restriction is the POINT, not a convenience:
   LGPLA holds 347,067 distinct bins, so a split on it means a third of a million files. The page
   cannot ask for that and neither can a schedule. Doubles as the filter vocabulary below - the two
   lists are the same six columns because a split IS a filter re-run per value. */
const BIN_SPLIT_COLS = ['WERKS', 'FLR', 'LGTYP', 'SEC', 'GND', 'AGING'];
const BIN_FORMATS = ['raw', 'template'];
/* The WEEKLY PURCHASE PLAN, dumped to a folder — the cron'd twin of the Purchase Plan page's
   Export CSV / Template buttons. Its own view kind rather than a store-plan roll-up: the grain is
   RDC x MAJ_CAT x WEEK with no store and no floor in it at all, and it is read from AKS_GOLD
   through the AKASH module's Snowflake adapter, not from the D-Report engine.

   IT DUMPS, IT DOES NOT COMPUTE. "Execute Purchase Plan Generation" is a separate, 15-minute,
   Transfer-In-dependent job; a schedule that quietly ran it before writing the files would put
   that on a nightly cron nobody asked for. A week with no rows is reported, not generated.

   THE ONE KIND WITH A CHOSEN PERIOD AXIS. Every other kind here is fixed weeks, fixed months, a
   date rule, or nothing at all. This one takes `weekRule`:

     rolling  the current fiscal week + N ahead, resolved from the week calendar ON EVERY FIRING —
              what a weekly cron wants, and the same reasoning as the MIS date rules and the bin
              dump's latest-snapshot probe: a stored week number would freeze the schedule on the
              week it was created in.
     fixed    an explicit FY + week list, for a back-fill, and honest about being frozen.

   Both are stored; validate() below keeps only the fields the chosen rule uses, so a config can
   never carry a stale week list that a rolling schedule silently ignores. */
const PP_VIEW = 'wk_purchase_plan';
/* PURCHASE_PLAN's own two dimensions — the same pair the page's Filter Output row offers, and the
   whole split vocabulary, because the week is already the period axis. Doubles as the filter
   vocabulary, since a split IS a filter re-run per value. */
const PP_SPLIT_COLS = ['RDC_CD', 'MAJ_CAT'];
const PP_FORMATS = ['csv', 'template'];
/* A quarter ahead. Beyond that a rolling schedule is dumping weeks the weekly Transfer In plan has
   not been run for, which writes files full of zeroes rather than failing. Mirrors MAX_AHEAD in
   routes/akash/purchasePlanDump.js. */
const PP_MAX_AHEAD = 12;
const { ownsViewKind, APP_MODULE } = require('../config/appModule');
const ALL_VIEW_KINDS = ['plan', 'gap', ...MONTH_VIEWS, ...STORE_PLAN_VIEWS, KPI_LOAD_VIEW,
  ART_KPI_LOAD_VIEW, MIS_VIEW, INV_VIEW, VIB_VIEW, MIS_LOAD_VIEW, MIS_HEALTH_VIEW, VAR_PO_LOAD_VIEW, MONTH_STK_LOAD_VIEW, DAY_VAR_REF_LOAD_VIEW, ...MORNING_CHAIN_VIEWS, AJAY_PIPE_VIEW, CC_REBUILD_VIEW, BIN_VIEW, PP_VIEW,
  DAY_TREND_VIEW, TNA_VIEW, VAR_PO_PEND_VIEW, VAR_PO_RPT_VIEW, SCM_VIEW, ALLOC_GAP_VIEW, STMJ_GAP_VIEW, GR_VIEW];
// Only the kinds this app owns (config/appModule.js) can be created, listed or run here: the
// schedule table is shared with the other app (MIS / planning split, 30-Nov-2026).
const VIEW_KINDS = ALL_VIEW_KINDS.filter(ownsViewKind);
// Mirrors _resolveFormats / _resolveStorePlanFormats in routes/saleplan.js — the dump rejects
// anything else. The REV roll-ups and Month Wise Plan have a formatted template variant; plain SEG
// does not. month_plan keeps its raw xlsx too (it predates the template), hence all three.
// D-Monthly plan now has BOTH month templates — mth_stock (MR-ST-MTH-WISE-STOCK-N-GND-PLAN) and
// mth_sale (MR-ST-SALE-STOCK-N-GND-PLAN) — so it matches D-Report. Only the GAP side is narrower:
// there is still no month GAP template at all, so monthly_gap stays raw-only.
const FORMATS_BY_VIEW = {
  plan: ['raw', 'stock', 'sale'],
  gap: ['raw', 'gap'],
  monthly_plan: ['raw', 'stock', 'sale'],
  monthly_gap: ['raw'],
  flr_segment: ['csv', 'xlsx'],
  flr_rev_division: ['csv', 'template'],
  flr_rev_subdivision: ['csv', 'template'],
  month_plan: ['csv', 'xlsx', 'template'],
  // Month-grain roll-ups: the two REV levels now have their own month template sheets, so they offer
  // all three (keepRawXlsx in _STORE_PLAN_LEVELS keeps 'xlsx' — and the raw pair as the default — so
  // schedules created before the template existed are untouched). Plain SEG has no sheet at any grain.
  month_flr_segment: ['csv', 'xlsx'],
  month_flr_rev_division: ['csv', 'xlsx', 'template'],
  month_flr_rev_subdivision: ['csv', 'xlsx', 'template'],
  // Sub-Level: the router has no result-export-xlsx, so there is no raw xlsx — csv + the client's
  // MR-ST-MJ-<SUB>-MTH-WISE sheet. Both are ON by default (_resolveStorePlanFormats's no-keepRawXlsx
  // template branch), since this view has no pre-template history to preserve.
  month_sublevel: ['csv', 'template'],
  [GR_VIEW]: GR_FORMATS,
};

// Optional filters each view's backend actually APPLIES — anything else is dropped at save time so
// a schedule can't carry a filter that silently does nothing.
//   plan/gap  → build_grid_filter + _cluster_clause + the separate rdcs arg in sf_gandola.py
//   monthly_* → the SAME builders in sf_monthly.py (identical filter surface, month grain)
//   roll-ups  → _base_where in sf_flr_seg.py / sf_flr_revdiv.py / sf_flr_revsubdiv.py
const ROLLUP_FILTER_KEYS = ['states', 'statuses', 'st_cds', 'segs', 'divs'];
const REPORT_FILTER_KEYS = ['rdcs', 'states', 'statuses', 'clusters', 'st_cds', 'maj_cats', 'segs', 'divs', 'sub_divs'];
const FILTER_KEYS_BY_VIEW = {
  plan: REPORT_FILTER_KEYS,
  gap: REPORT_FILTER_KEYS,
  monthly_plan: REPORT_FILTER_KEYS,
  monthly_gap: REPORT_FILTER_KEYS,
  flr_segment: ROLLUP_FILTER_KEYS,
  flr_rev_division: ROLLUP_FILTER_KEYS,
  flr_rev_subdivision: ROLLUP_FILTER_KEYS,
  month_plan: ROLLUP_FILTER_KEYS,
  // Same surface as the weekly siblings — sf_flr_rollup_month.py reuses the same _base_where builder.
  month_flr_segment: ROLLUP_FILTER_KEYS,
  month_flr_rev_division: ROLLUP_FILTER_KEYS,
  month_flr_rev_subdivision: ROLLUP_FILTER_KEYS,
  // Sub-Level reads through build_grid_filter + _cluster_clause (sf_sublevel_month._plan_read_sql),
  // i.e. the full report surface EXCEPT rdcs — RDC arrives as its own `rdcs` body arg upstream, not
  // inside `filters`, and the dump only sends `filters`. Offering it would be a filter that does nothing.
  month_sublevel: REPORT_FILTER_KEYS.filter(k => k !== 'rdcs'),
  /* Bin Wise shares NOT ONE key with the lists above - it filters on WERKS / FLR / LGTYP / SEC /
     GND / AGING (BIN_SPLIT_COLS), which live in cfg.colFilters, not cfg.filters. An explicit empty
     entry rather than absence: every read of this map falls back to the plan keys, so leaving it
     out would offer a bin schedule nine store-report filters its dump cannot apply. */
  [BIN_VIEW]: [],
  /* Same reasoning as Bin Wise: the weekly Purchase Plan narrows on RDC_CD / MAJ_CAT, which live in
     cfg.colFilters. It shares the NAME of two of the keys above but not their meaning - `rdcs` and
     `maj_cats` are wire names for the D-Report engine's filter builder, which never sees this
     table - so an explicit empty entry keeps the fallback from offering nine store filters that
     cannot be applied. */
  [PP_VIEW]: [],
  /* And again for the TNA extract: it narrows on its OWN 30 dimensions, in cfg.colFilters. Explicit
     rather than absent for the same fallback reason as the two above. */
  [TNA_VIEW]: [],
  // A PO Pending report narrows through its own saved filters.
  [VAR_PO_PEND_VIEW]: [],
  [VAR_PO_RPT_VIEW]: [],
  /* And the SCM views, which narrow on whichever tick-lists the chosen report declares - again in
     cfg.colFilters, and different per report. Explicit for the same fallback reason. */
  [SCM_VIEW]: [],
  /* And the allocation GAP workbooks, which take no filters at all — a gap report is the whole
     population of its question, and narrowing it to one RDC would answer a different question
     than the one the sheet is named for. Explicit for the same fallback reason as the four
     above: absence here would offer nine store-report filters the dump cannot apply. */
  [ALLOC_GAP_VIEW]: [],
  [STMJ_GAP_VIEW]: [],
  // An inventory report narrows through its own saved filters; nothing here would reach it.
  [INV_VIEW]: [],
  [VIB_VIEW]: [],
  // Gandola Report: the report filters minus cluster - a Space Plan row has no CLUSTER.
  [GR_VIEW]: REPORT_FILTER_KEYS.filter(k => k !== 'clusters'),
};

/* Validate + normalize a create/update payload. Returns { ok, error?, data? }.
   The optional FILE NAME rides on top of every kind's config, after validateKind has rebuilt it
   field by field (each kind whitelists its own keys, so it would otherwise be dropped). Empty =
   absent: the runner then names the files after the schedule's Name (see runSchedule). */
/* The values picked per split level ({ DIV: ['LADIES', 'MENS'] }), kept ONLY for levels still
   chosen - a list left behind by a level that was unticked would silently narrow the dump. A level
   with nothing picked is absent, which means every value. Shared by every kind with a Level. */
function pickLevelValues(levels, raw) {
  const out = {};
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  for (const l of levels) {
    const r = src[l] ?? src[Object.keys(src).find(k => k.toUpperCase() === l)];
    const vs = Array.isArray(r)
      ? [...new Set(r.map(v => String(v ?? '').trim()).filter(v => v && v.length <= 200))] : [];
    if (vs.length) out[l] = vs.slice(0, 5000);
  }
  return out;
}

function validate(body) {
  const v = validateKind(body);
  if (!v.ok) return v;
  const fileName = String(body.fileName ?? (body.config && body.config.fileName) ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 120);
  if (fileName) v.data.config = { ...(v.data.config || {}), fileName };
  return v;
}

function validateKind(body) {
  const name = String(body.name || '').trim();
  const viewKind = String(body.viewKind || 'plan').trim().toLowerCase();
  const cronExpr = String(body.cronExpr || '').trim();
  const timezone = String(body.timezone || DEFAULT_TZ).trim() || DEFAULT_TZ;
  const cfg = body.config && typeof body.config === 'object' ? body.config : {};

  if (!name) return { ok: false, error: 'Name is required' };
  if (!VIEW_KINDS.includes(viewKind)) return { ok: false, error: `View must be one of: ${VIEW_KINDS.join(', ')}` };
  if (!cron.validate(cronExpr)) return { ok: false, error: 'Invalid cron expression' };
  try { engine.nextRuns(cronExpr, timezone, 1); }
  catch (e) { return { ok: false, error: `Invalid schedule: ${e.message}` }; }

  /* ── The day-wise LOAD ────────────────────────────────────────────────────────────────────
     Returns here for the same reason the KPI loads do: it writes no files, so every check below
     about folders, levels and formats would be requiring values that do nothing. It needs two
     things - which dates, and which stores (none = all). */
  if (viewKind === MIS_LOAD_VIEW) {
    const dateRule = String(cfg.dateRule || 'yesterday').trim();
    if (!MIS_DATE_RULES.includes(dateRule)) {
      return { ok: false, error: `Date range must be one of ${MIS_DATE_RULES.join(', ')}` };
    }
    const stores = Array.isArray(cfg.stores)
      ? [...new Set(cfg.stores.map(v => String(v).trim().toUpperCase()).filter(Boolean))]
      : [];
    if (stores.some(v => !/^[A-Z0-9_-]{1,20}$/.test(v))) {
      return { ok: false, error: 'Store must be a short store code like HA10' };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { dateRule, stores },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* ── The MIS module HEALTH CHECK ──────────────────────────────────────────────────────────
     The narrowest kind in this file: it takes one number and writes nothing. Returns here for
     the same reason as the two loads above - it has no folder, level, format or period axis.  */
  /* ── The PO Variant Article LOAD ──────────────────────────────────────────────────────────
     One number, like the health check: months back (1..26 - 26 stays inside the endpoint's
     800-day cap). No folder, level or format, because it writes nothing. */
  if (viewKind === CC_REBUILD_VIEW) {
    let waitMinutes = parseInt(cfg.waitMinutes, 10);
    if (!Number.isFinite(waitMinutes)) waitMinutes = 180;
    waitMinutes = Math.max(0, Math.min(waitMinutes, 600));
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { waitMinutes, force: !!cfg.force },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (MORNING_CHAIN_VIEWS.includes(viewKind)) {
    const num = (v, dflt, lo, hi) => { const n = parseInt(v, 10); return Math.max(lo, Math.min(Number.isFinite(n) ? n : dflt, hi)); };
    const config = viewKind === DAY_REF_LOAD_VIEW
      ? { daysBack: num(cfg.daysBack, 10, 1, 31) }
      : { waitMinutes: num(cfg.waitMinutes, 30, 0, 300) };
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone, config,
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === AJAY_PIPE_VIEW) {
    let monthCount = parseInt(cfg.monthCount, 10);
    if (!Number.isFinite(monthCount)) monthCount = 5;
    monthCount = Math.max(1, Math.min(monthCount, 13));
    const levels = (Array.isArray(cfg.levels) ? cfg.levels : []).map(l => String(l).toUpperCase()).filter(l => AJAY_PIPE_LANES.includes(l));
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { monthCount, levels },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === DAY_VAR_REF_LOAD_VIEW) {
    let daysBack = parseInt(cfg.daysBack, 10);
    if (!Number.isFinite(daysBack)) daysBack = 1;
    daysBack = Math.max(1, Math.min(daysBack, 31));
    const runType = ['ACT_SALE', 'LYSP_SALE', 'LYSM_SALE'].includes(String(cfg.runType || '').toUpperCase())
      ? String(cfg.runType).toUpperCase() : 'ACT_SALE';
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { daysBack, runType },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === MONTH_STK_LOAD_VIEW) {
    let monthsBack = parseInt(cfg.monthsBack, 10);
    if (!Number.isFinite(monthsBack)) monthsBack = 1;
    monthsBack = Math.max(0, Math.min(monthsBack, 18));
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { monthsBack },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === VAR_PO_LOAD_VIEW) {
    // `monthsBack`, not `months`: the form's `months` is the month-view period ARRAY.
    let monthsBack = parseInt(cfg.monthsBack, 10);
    if (!Number.isFinite(monthsBack)) monthsBack = 12;
    monthsBack = Math.max(1, Math.min(monthsBack, 26));
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { monthsBack },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === MIS_HEALTH_VIEW) {
    let days = parseInt(cfg.days, 10);
    if (!Number.isFinite(days)) days = 7;
    // Two is the floor because the check ignores today - today is still being billed and is
    // expected to be short, so a one-day window would have nothing left to look at.
    days = Math.max(2, Math.min(days, 90));
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { days },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* ── A MIS report dump ────────────────────────────────────────────────────────────────────
     Returns here for the same reason the KPI load does: everything below is about a period axis
     of weeks or months, levels and per-level files, none of which this kind has. It needs four
     things - which report, which dates, which format, and where to write. */
  /* ── An INVENTORY report dump ─────────────────────────────────────────────────────────────
     Same four things as the MIS dump below, except the date rule picks an as-of DAY and there is no
     template format. Levels are limited to the columns the engine can re-filter a file by. */
  if (viewKind === VIB_VIEW) {
    const dateRule = String(cfg.dateRule || 'latest').trim();
    if (!VIB_DATE_RULES.includes(dateRule)) {
      return { ok: false, error: `As-of must be one of ${VIB_DATE_RULES.join(', ')}` };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { dateRule },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === INV_VIEW) {
    /* ONE report or SEVERAL, exactly as for MIS_VIEW below: several are ONE workbook
       (dumps.startInvBook) laid out by `sheets` - tab order, tab name, Raw / Format per report -
       all read at the SAME as-of day, validated by the same dumps.misBookPlan the runner uses. */
    const slugIn = Array.isArray(cfg.sheets) && cfg.sheets.length
      ? cfg.sheets.map(s => (s && s.slug) || '')
      : Array.isArray(cfg.slugs) && cfg.slugs.length ? cfg.slugs : (cfg.slug ? [cfg.slug] : []);
    const slugs = [...new Set(slugIn.map(v => String(v).trim().toLowerCase()).filter(Boolean))];
    if (!slugs.length || slugs.some(v => !/^[a-z0-9][a-z0-9-]{1,60}$/.test(v))) {
      return { ok: false, error: 'Pick a saved Inventory report' };
    }
    let sheets = null;
    if (slugIn.length > 1) {
      try {
        sheets = dumps.misBookPlan({ sheets: cfg.sheets, slugs: cfg.slugs, format: cfg.format });
      } catch (e) { return { ok: false, error: e.message }; }
    }
    const slug = slugs[0];
    const dateRule = String(cfg.dateRule || 'latest').trim();
    if (!INV_DATE_RULES.includes(dateRule)) {
      return { ok: false, error: `As-of must be one of ${INV_DATE_RULES.join(', ')}` };
    }
    const units = ['raw', 'kl'].includes(String(cfg.units || '')) ? String(cfg.units) : null;
    // raw CSV, or the report's uploaded template (falls back to CSV, noted on the run, if none).
    const format = String(cfg.format || 'raw') === 'template' ? 'template' : 'raw';
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    // Any of the report's own Group-by columns, store (SM:) and product (PM:) master included;
    // whether it still IS one is the engine's call at run time, as for the MIS dump.
    const levels = Array.isArray(cfg.levels)
      ? [...new Set(cfg.levels.map(v => String(v).trim().toUpperCase()).filter(Boolean))]
      : [];
    if (levels.some(v => !/^((SM|PM):)?[A-Z0-9_]{1,64}$/.test(v))) {
      return { ok: false, error: 'Level must be report column names' };
    }
    if (sheets && levels.length) {
      return { ok: false, error: 'Level split works on one report at a time. With several reports '
        + 'they go into one workbook, a sheet each - clear Level, or pick a single report.' };
    }
    const bookName = sheets ? String(cfg.bookName || '').trim().slice(0, 60) : '';
    const levelValues = pickLevelValues(levels, cfg.levelValues);
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { slug, slugs, dateRule, base, levels, format, ...(units ? { units } : {}),
                  ...(Object.keys(levelValues).length ? { levelValues } : {}),
                  ...(levels.length && cfg.packRows ? { packRows: true } : {}),
                  ...(sheets ? { sheets, bookName } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === MIS_VIEW) {
    /* ONE report or SEVERAL. Several are written as ONE workbook (dumps.startMisBook) laid out by
       `sheets` - [{ slug, sheet, format }], in tab order, with a tab name and Raw / Format PER
       REPORT. Validated by the SAME dumps.misBookPlan the runner uses, so a plan that saves is a
       plan that runs. `slugs` (derived) and `slug` (its first) are kept for older readers; a
       schedule saved before per-sheet options (slugs + one format) is read through the same rules.
       One report is the old single-file dump unchanged. */
    const slugIn = Array.isArray(cfg.sheets) && cfg.sheets.length
      ? cfg.sheets.map(s => (s && s.slug) || '')
      : Array.isArray(cfg.slugs) && cfg.slugs.length ? cfg.slugs : (cfg.slug ? [cfg.slug] : []);
    const slugs = [...new Set(slugIn.map(v => String(v).trim().toLowerCase()).filter(Boolean))];
    if (!slugs.length || slugs.some(v => !/^[a-z0-9][a-z0-9-]{1,60}$/.test(v))) {
      return { ok: false, error: 'Pick a saved MIS report' };
    }
    let sheets = null;
    if (slugIn.length > 1) {
      try {
        sheets = dumps.misBookPlan({ sheets: cfg.sheets, slugs: cfg.slugs, format: cfg.format });
      } catch (e) { return { ok: false, error: e.message }; }
    }
    const slug = slugs[0];
    const dateRule = String(cfg.dateRule || 'yesterday').trim();
    if (!MIS_DATE_RULES.includes(dateRule)) {
      return { ok: false, error: `Date range must be one of ${MIS_DATE_RULES.join(', ')}` };
    }
    const format = String(cfg.format || 'raw').trim();
    if (!MIS_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'raw' or 'template'" };
    }
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    /* Levels: one file per value of each chosen column, all into the same folder - the same shape
       the D-Report dump's Level produces. Names are checked for shape only; whether a column
       exists is the ENGINE's call at run time, because a report's columns change when someone
       edits it and a list frozen here would go stale. */
    const levels = Array.isArray(cfg.levels)
      ? [...new Set(cfg.levels.map(v => String(v).trim().toUpperCase()).filter(Boolean))]
      : [];
    if (levels.some(v => !/^[A-Z0-9_]{1,64}$/.test(v))) {
      return { ok: false, error: 'Level must be report column names' };
    }
    /* A level is a column of ONE report's group-by, and several reports group by different things -
       so a split has no single meaning across a workbook. Refused rather than silently dropped. */
    if (sheets && levels.length) {
      return { ok: false, error: 'Level split works on one report at a time. With several reports '
        + 'they go into one workbook, a sheet each - clear Level, or pick a single report.' };
    }
    const bookName = sheets ? String(cfg.bookName || '').trim().slice(0, 60) : '';
    /* The values picked per level (DIV: LADIES, MENS ...). Only for levels still chosen - a value
       list left behind by a level that was unticked would silently narrow the dump. A level with
       nothing picked is absent, which means every value. Passed to the dump as its filters, so the
       split plan (and packing) only ever sees these values. */
    const levelValues = pickLevelValues(levels, cfg.levelValues);
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { slug, slugs, dateRule, format, base, levels,
                  ...(Object.keys(levelValues).length ? { levelValues } : {}),
                  // Whole first-level values packed into Excel-size files instead of a file each.
                  ...(levels.length && cfg.packRows ? { packRows: true } : {}),
                  ...(sheets ? { sheets, bookName } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* ── A Bin Wise dump ─────────────────────────────────────────────────────────────────────
     Returns here with the MIS kinds, and for the same reason: everything below assumes a financial
     year and a period axis of weeks or months. This kind has neither - one snapshot, always the
     latest. It needs four things: where to write, how to split, how to deliver a split, and the
     format. Deliberately NO date: see BIN_VIEW's own note above.                                */
  /* DAY WISE TREND. Like the bin dump it has no fiscal year and no week or month axis - but it
     does have a WINDOW, because the sheet is thirty day-columns wide. `days` is that width, and
     the window's end is resolved at run time, never stored. */
  if (viewKind === DAY_TREND_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const format = String(cfg.format || 'xlsx').trim();
    if (!DAY_TREND_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'xlsx' or 'csv'" };
    }
    let days = parseInt(cfg.days, 10);
    if (!Number.isFinite(days) || days < 1) days = 30;
    /* A schedule saved at 31 under the old rule (From = To - (N-1)) already wrote 31 days: clamp it,
       don't refuse it - 30 under the new rule is the same width. */
    if (days > DAY_TREND_MAX_DAYS) days = DAY_TREND_MAX_DAYS;
    const names = (v) => (Array.isArray(v)
      ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : []);
    const groupBy = names(cfg.groupBy).map(x => x.toUpperCase());
    const stockTags = names(cfg.stockTags).map(x => x.toUpperCase());
    const measures = names(cfg.measures).map(x => x.toUpperCase());
    const levels = names(cfg.levels).map(x => x.toUpperCase());
    /* Filters in the engine's own vocabulary: { DIM: [values] }, the same shape the page sends.
       Values are kept as typed - they are data, not identifiers - and an empty list is dropped so a
       saved config cannot carry a filter that narrows nothing. */
    const rawCf = (cfg.colFilters && typeof cfg.colFilters === 'object' && !Array.isArray(cfg.colFilters))
      ? cfg.colFilters : {};
    const colFilters = {};
    for (const [k, v] of Object.entries(rawCf)) {
      const vals = Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : [];
      if (vals.length) colFilters[String(k).trim().toUpperCase()] = vals;
    }
    /* THE ONE RULE WORTH FAILING AT SAVE TIME - see DAY_TREND_VIEW's note. A split counts as
       narrowing because every file it writes carries its own value as a filter. */
    /* A saved Day Wise Trend Report (/sf-mis-day-trend-reports) brings its own grain, tags,
       measures, filters and days, read at fire time - so its grain cannot be checked here. */
    const reportSlug = /^[a-z0-9][a-z0-9-]{1,60}$/.test(String(cfg.reportSlug || '').trim().toLowerCase())
      ? String(cfg.reportSlug).trim().toLowerCase() : '';
    const deep = reportSlug ? [] : groupBy.filter(d => DAY_TREND_ARTICLE_DIMS.includes(d));
    if (deep.length && !Object.keys(colFilters).length && !levels.length) {
      return { ok: false,
               error: `Grouping by ${deep.join(', ')} is one row per article - add a filter or a `
                    + `split, or the dump is about 1.52 crore rows and will fail on every run` };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, days, format, groupBy, stockTags, measures, levels, colFilters,
                  ...(levels.length && cfg.packRows ? { packRows: true } : {}),
                  ...(reportSlug ? { reportSlug } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* THE TNA REPORT. The shortest kind here, and every line it does not have is the point: no
     financial year, no weeks, no months, no date rule and no window - see TNA_VIEW's note. What it
     takes is where to write, in what format, at what grain, with which stage blocks, and how to
     split. */
  if (viewKind === TNA_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const format = String(cfg.format || 'xlsx').trim();
    if (!TNA_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'xlsx' or 'csv'" };
    }
    const names = (v) => (Array.isArray(v)
      ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : []);
    const groupBy = names(cfg.groupBy).map(x => x.toUpperCase());
    const measures = names(cfg.measures).map(x => x.toUpperCase());
    const stages = names(cfg.stages).map(x => x.toUpperCase());
    const stageCols = names(cfg.stageCols).map(x => x.toUpperCase());
    const levels = names(cfg.levels).map(x => x.toUpperCase());
    /* Filters in the engine's own vocabulary: { DIM: [values] }, the same shape the page sends.
       Values are kept as typed - they are data, not identifiers - and an empty list is dropped so a
       saved config cannot carry a filter that narrows nothing. */
    const rawCf = (cfg.colFilters && typeof cfg.colFilters === 'object' && !Array.isArray(cfg.colFilters))
      ? cfg.colFilters : {};
    const colFilters = {};
    for (const [k, v] of Object.entries(rawCf)) {
      const vals = Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : [];
      if (vals.length) colFilters[String(k).trim().toUpperCase()] = vals;
    }
    /* A sheet of nothing but the grain is not a refusal the engine can leave to run time - it
       answers 400 - so it is caught here instead of failing on every firing. Leaving BOTH empty is
       fine: absent means "the engine's own defaults", which is a real schedule. */
    /* A saved TNA Report (/sf-mis-tna-reports) brings its own grain, measures, stages, filters,
       conditions and date window, read at fire time - so none of them is checked here. */
    const reportSlug = /^[a-z0-9][a-z0-9-]{1,60}$/.test(String(cfg.reportSlug || '').trim().toLowerCase())
      ? String(cfg.reportSlug).trim().toLowerCase() : '';
    if (!reportSlug && measures.length === 0 && stages.length > 0 && stageCols.length === 0) {
      return { ok: false,
               error: 'Picking stages with no stage columns writes the grain and nothing else - '
                    + 'add a stage column, or a measure' };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, format, groupBy, measures, stages, stageCols, levels, colFilters,
                  ...(levels.length && cfg.packRows ? { packRows: true } : {}),
                  ...(reportSlug ? { reportSlug } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* A PO PENDING or PO VARIANT REPORT. Everything about the sheet is in the saved report; see
     VAR_PO_PEND_VIEW. */
  if (viewKind === VAR_PO_PEND_VIEW || viewKind === VAR_PO_RPT_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const format = String(cfg.format || 'xlsx').trim();
    if (!VAR_PO_PEND_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'xlsx' or 'csv'" };
    }
    const reportSlug = String(cfg.reportSlug || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(reportSlug)) {
      return { ok: false, error: `Pick a saved ${viewKind === VAR_PO_RPT_VIEW ? 'PO Variant' : 'PO Pending'} report` };
    }
    const level = String(cfg.level || '').trim().toUpperCase();
    if (level && !/^[A-Z0-9_ -]{1,60}$/.test(level)) {
      return { ok: false, error: `'${level}' is not a column name` };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, format, reportSlug, ...(level ? { level } : {}),
                  ...(level && Object.keys(pickLevelValues([level], cfg.levelValues)).length
                    ? { levelValues: pickLevelValues([level], cfg.levelValues) } : {}),
                  ...(level && cfg.packRows ? { packRows: true } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* AN SCM REPORT. Shorter even than the TNA branch, because the anchor is not here at all: what
     it takes is which of the seven, where to write, in what format, which columns, how to narrow
     and how to split. See SCM_VIEW's note for why there are no dates. */
  if (viewKind === SCM_VIEW) {
    const report = String(cfg.report || '').trim().toLowerCase();
    if (!report) return { ok: false, error: 'Report is required' };
    if (!SCM_REPORTS.includes(report) && !SCM_SLUG_RE.test(report)) {
      return { ok: false, error: `Report must be one of: ${SCM_REPORTS.join(', ')}, or a `
                               + "user-added SCM report's slug" };
    }
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const format = String(cfg.format || 'csv').trim();
    if (!SCM_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'csv' or 'xlsx'" };
    }
    const names = (v) => (Array.isArray(v)
      ? [...new Set(v.map(x => String(x).trim().toUpperCase()).filter(Boolean))] : []);
    /* Columns and split levels are checked for SHAPE, not against a catalogue - the seven views
       publish 154 columns between them and a copy here would drift. An unknown name fails the run
       with ml-engine's own message naming the column, which is a better error than this file
       could write. Empty columns = the report's own defaults, which is a real schedule. */
    const columns = names(cfg.columns);
    const levels = names(cfg.levels);
    const search = String(cfg.search || '').trim().slice(0, 200);
    /* Narrowing in the report's own vocabulary: { COL: [values] }, the same shape the page sends.
       Values are kept as typed - they are data, not identifiers - and an empty list is dropped so a
       saved config cannot carry a filter that narrows nothing. A column the chosen report does not
       declare filterable is dropped by ml-engine rather than refused, so re-pointing a schedule at
       another report degrades to "no narrowing" instead of becoming unsaveable. */
    const rawCf = (cfg.colFilters && typeof cfg.colFilters === 'object' && !Array.isArray(cfg.colFilters))
      ? cfg.colFilters : {};
    const colFilters = {};
    for (const [k, v] of Object.entries(rawCf)) {
      const vals = Array.isArray(v) ? [...new Set(v.map(x => String(x).trim()).filter(Boolean))] : [];
      if (vals.length) colFilters[String(k).trim().toUpperCase()] = vals;
    }
    /* A split level that is not also being written is not an error - the slice is still taken by
       filtering on it - but a split on a column the projection drops means the files cannot be told
       apart from their contents, only from their names. Allowed, and left to the operator. */
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { report, base, format, columns, levels, search, colFilters,
                  ...(levels.length && cfg.packRows ? { packRows: true } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* THE ALLOCATION GAP WORKBOOKS. The shortest branch here, because there is almost nothing to
     decide: where to write, which of the 27 questions to ask, and — only when someone is re-cutting
     an old run — which session. No period, no format (a template IS the format), no filters. See
     ALLOC_GAP_VIEW's note above for why the report keys are not mirrored. */
  if (viewKind === STMJ_GAP_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, withRows: cfg.withRows !== false },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === ALLOC_GAP_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    /* Shape only, and de-duplicated: an empty list means all 27, which is what a nightly
       schedule wants, and an unknown key is dropped by the runner with a named warning on the run
       row rather than making the schedule unsaveable. Keys are lower-case slugs. */
    const reports = Array.isArray(cfg.reports)
      ? [...new Set(cfg.reports.map(x => String(x).trim().toLowerCase()).filter(Boolean))]
      : [];
    /* Kept ONLY when given. An empty string must not be stored as a session: the runner reads a
       falsy session as "resolve the latest at this firing", and a stored '' that later became a
       literal would freeze the schedule on whichever run happened to be current the day it was
       saved — the exact failure the rolling anchors elsewhere in this file exist to avoid. */
    const session = String(cfg.session || '').trim().slice(0, 64) || null;
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, reports, ...(session ? { session } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  if (viewKind === BIN_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const format = String(cfg.format || 'raw').trim();
    if (!BIN_FORMATS.includes(format)) {
      return { ok: false, error: "Format must be 'raw' or 'template'" };
    }
    /* Checked against the catalogue, not just for shape - unlike the MIS dump's levels, which are
       a report's own group-by columns and change when someone edits the report. These six are a
       property of the bin TABLE, so a name outside them is always a mistake, and one of the names
       outside them (LGPLA) would order 347,067 files. */
    const levels = Array.isArray(cfg.levels)
      ? [...new Set(cfg.levels.map(v => String(v).trim().toUpperCase()).filter(Boolean))]
      : [];
    const badLevel = levels.find(v => !BIN_SPLIT_COLS.includes(v));
    if (badLevel) {
      return { ok: false, error: `Split by must be one of ${BIN_SPLIT_COLS.join(', ')} (got ${badLevel})` };
    }
    /* ONE WORKBOOK OF TABS vs one file per value. Only meaningful with a split, and the dump
       ignores it without one, so it is stored as false rather than kept as a flag that does
       nothing - a reader of the saved config should not have to know that rule. */
    const sheetPer = levels.length ? !!cfg.sheetPer : false;
    /* Narrowing, in the bin table's own vocabulary: { COL: [values] }, the same shape the page
       sends. Unknown columns are DROPPED rather than rejected so an old saved config cannot become
       unsaveable, but an unknown column would silently narrow nothing, so it must not survive. */
    const rawCf = (cfg.colFilters && typeof cfg.colFilters === 'object' && !Array.isArray(cfg.colFilters))
      ? cfg.colFilters : {};
    const colFilters = {};
    for (const c of BIN_SPLIT_COLS) {
      const vals = Array.isArray(rawCf[c])
        ? [...new Set(rawCf[c].map(v => String(v).trim()).filter(Boolean))] : [];
      if (vals.length) colFilters[c] = vals;
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, format, levels, sheetPer, colFilters,
                  ...(levels.length && !sheetPer && cfg.packRows ? { packRows: true } : {}) },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* ── A weekly Purchase Plan dump ─────────────────────────────────────────────────────────
     Returns here with the bin dump, and for a related reason: it has weeks, but not necessarily a
     STORED set of them. A rolling schedule carries no FY and no week list at all - it carries a
     number of weeks AHEAD, and the weeks themselves are resolved from the calendar every time it
     fires - so the mandatory-FY check below would refuse the commonest shape of this kind.

     ONLY THE CHOSEN RULE'S FIELDS ARE STORED. A rolling config keeps no `fy`/`weeks` and a fixed
     one keeps no `ahead`, so a saved config can never carry a week list that the schedule silently
     ignores - which is the one way this kind could look like it was dumping something it was not. */
  if (viewKind === PP_VIEW) {
    const base = String(cfg.base || '').trim();
    if (!base) return { ok: false, error: 'Dump folder is required' };
    const weekRule = String(cfg.weekRule || 'rolling').trim().toLowerCase();
    if (weekRule !== 'rolling' && weekRule !== 'fixed') {
      return { ok: false, error: "Weeks must be 'rolling' or 'fixed'" };
    }
    /* Formats are a LIST, not the single string the bin and MIS dumps take: the CSV and the
       client's sheet are routinely wanted from the same run (one feeds a system, one goes to a
       person), and they are two different orderings of the same query rather than two runs. */
    const formats = Array.isArray(cfg.formats)
      ? [...new Set(cfg.formats.map(v => String(v).trim().toLowerCase()).filter(Boolean))] : [];
    const badFmt = formats.find(f => !PP_FORMATS.includes(f));
    if (badFmt) return { ok: false, error: `Format must be one of ${PP_FORMATS.join(', ')} (got ${badFmt})` };
    if (!formats.length) return { ok: false, error: 'Pick at least one format' };
    /* Checked against the catalogue like the bin levels, and for the same reason: these two are a
       property of the TABLE, so a name outside them is always a mistake rather than a report the
       author edited. */
    const levels = Array.isArray(cfg.levels)
      ? [...new Set(cfg.levels.map(v => String(v).trim().toUpperCase()).filter(Boolean))] : [];
    const badLevel = levels.find(v => !PP_SPLIT_COLS.includes(v));
    if (badLevel) {
      return { ok: false, error: `Split by must be one of ${PP_SPLIT_COLS.join(', ')} (got ${badLevel})` };
    }
    const rawCf = (cfg.colFilters && typeof cfg.colFilters === 'object' && !Array.isArray(cfg.colFilters))
      ? cfg.colFilters : {};
    const colFilters = {};
    for (const c of PP_SPLIT_COLS) {
      const vals = Array.isArray(rawCf[c])
        ? [...new Set(rawCf[c].map(v => String(v).trim()).filter(Boolean))] : [];
      if (vals.length) colFilters[c] = vals;
    }
    const weekSplit = !!cfg.weekSplit;

    const period = {};
    if (weekRule === 'fixed') {
      /* The FY STRING is stored, not the number the plan table holds. The picker offers
         '2026-2027' and re-reads this value on Edit, so storing 2026 would show an empty dropdown
         on every edit; the dump takes the leading year off it (FY_YEAR = the first year of the FY,
         db-scripts/281). */
      const fyStr = String(cfg.fy || '').trim();
      if (!/^\d{4}-\d{4}$/.test(fyStr)) {
        return { ok: false, error: "Financial Year must be 'YYYY-YYYY', e.g. 2026-2027" };
      }
      const weeks = [...new Set((Array.isArray(cfg.weeks) ? cfg.weeks : [])
        .map(w => parseInt(w, 10)).filter(w => Number.isFinite(w) && w >= 1 && w <= 53))]
        .sort((a, b) => a - b);
      if (!weeks.length) return { ok: false, error: 'Select at least one week' };
      period.fy = fyStr;
      period.weeks = weeks;
    } else {
      let ahead = parseInt(cfg.ahead, 10);
      if (!Number.isFinite(ahead)) ahead = 0;
      period.ahead = Math.max(0, Math.min(ahead, PP_MAX_AHEAD));
    }

    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { base, weekRule, ...period, formats, weekSplit, levels, colFilters },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  /* ── Dump params ──
     Everything from here down assumes a financial year, so the kinds that HAVE NO FY - the two MIS
     ones and the bin dump above - must return before this line. The KPI branch below sits after
     it only because a KPI schedule genuinely carries an FY and re-validates its shape. */
  const fy = String(cfg.fy || '').trim();
  if (!fy) return { ok: false, error: 'Financial Year is required' };

  /* ── The KPI load: a job, not a dump ──────────────────────────────────────────────────────
     Returns here because every remaining check below is about producing FILES (weeks/months,
     levels, formats, dump folder, parallel, split, filters). Requiring them for this kind would
     mean inventing values that do nothing, and a reader could not tell which fields were real.
     `calMonth` is ONE calendar month, or 'CURRENT' (resolved at FIRE time, so a daily schedule
     keeps refreshing the live month instead of freezing on the month it was created in), or 'ALL'
     for every month of the FY. Default CURRENT — that is what a daily 7am refresh wants, and it is
     1/12th of the work of ALL. */
  if (KPI_LOAD_VIEWS.has(viewKind)) {
    if (!/^\d{4}-\d{4}$/.test(fy)) {
      return { ok: false, error: "Financial Year must be 'YYYY-YYYY', e.g. 2026-2027" };
    }
    const raw = String(cfg.calMonth || 'CURRENT').trim().toUpperCase();
    const calMonth = (raw === 'CURRENT' || raw === 'ALL') ? raw
      : (CAL_MONTHS.includes(raw.slice(0, 3)) ? raw.slice(0, 3) : null);
    if (!calMonth) {
      return { ok: false, error: `Month must be CURRENT, ALL, or a calendar month (${CAL_MONTHS.join(', ')})` };
    }
    const _pd = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
    const _sa = _pd(body.startAt), _ea = _pd(body.endAt);
    if (_sa && _ea && _ea <= _sa) return { ok: false, error: 'Expire must be after Start' };
    let _tm = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
    if (_tm != null && (!Number.isFinite(_tm) || _tm <= 0)) _tm = null;
    return {
      ok: true,
      data: {
        name, viewKind, cronExpr, timezone,
        config: { fy, calMonth },
        startAt: _sa, endAt: _ea, runOnce: !!body.runOnce, timeoutMin: _tm,
        enabled: body.enabled === undefined ? true : !!body.enabled,
        description: body.description ? String(body.description).slice(0, 500) : null,
      },
    };
  }

  // Period axis. Week-grain views carry `weeks` (ints 1..53); the D-Monthly views carry `months`
  // (3-letter FISCAL months). They are stored under DIFFERENT config keys on purpose: ml-engine's
  // /sf-monthly validates every month name and answers HTTP 400 for anything else, so a week number
  // must never be able to reach it — and a monthly schedule must never be silently readable as weeks.
  // MONTH_PERIOD_VIEWS, not MONTH_VIEWS: the month-grain STORE-PLAN roll-ups are month-period too
  // (their ml-engine routers validate month names and 400 on a week number), yet they are store-plan
  // views for every other purpose. month_plan is absent from it on purpose — it takes weeks.
  const isMonth = MONTH_PERIOD_VIEWS.includes(viewKind);
  const months = isMonth
    ? FY_MONTHS.filter(m => new Set((Array.isArray(cfg.months) ? cfg.months : String(cfg.months || '').split(','))
        .map(v => String(v).trim().toUpperCase())).has(m))
    : [];
  const weeks = isMonth ? [] : [...new Set((Array.isArray(cfg.weeks) ? cfg.weeks : String(cfg.weeks || '').split(','))
    .map(w => parseInt(String(w).trim(), 10))
    .filter(w => Number.isInteger(w) && w >= 1 && w <= 53))].sort((a, b) => a - b);
  if (isMonth) {
    if (!months.length) return { ok: false, error: `At least one Month is required (${FY_MONTHS.join(', ')})` };
  } else if (!weeks.length) {
    return { ok: false, error: 'At least one Week is required' };
  }

  // Level applies to the report-style dumps only (D-Report / D-Gap / D-Monthly / D-Monthly Gap) —
  // the store-hierarchy roll-ups emit ONE file per format for the whole scope, so they carry no
  // levels at all.
  const isStorePlan = STORE_PLAN_VIEWS.includes(viewKind);
  const levels = isStorePlan ? [] : [...new Set((Array.isArray(cfg.levels) ? cfg.levels : String(cfg.levels || '').split(','))
    .map(s => String(s).trim()).filter(Boolean))];
  if (viewKind === GR_VIEW) {
    // Optional (none = one file for the whole selection), at most one, from its own vocabulary.
    const bad = levels.find(l => !GR_LEVELS.includes(l));
    if (bad) return { ok: false, error: `Gandola Report Level must be one of ${GR_LEVELS.join(', ')} (got ${bad})` };
    if (levels.length > 1) return { ok: false, error: 'Gandola Report splits by one Level at a time' };
  } else if (!isStorePlan) {
    if (!levels.length) return { ok: false, error: 'At least one Level is required' };
    // PM: (Product Master) levels are rejected by the COPY-unload path with HTTP 400, so a schedule
    // using one would fail every night. Block it at save time instead.
    const pm = levels.find(l => /^pm:/i.test(l));
    if (pm) return { ok: false, error: `Level "${pm}" (Product Master) is not supported by the dump` };
  }

  // Sub-Level view only: WHICH of the eight dimensions to dump. It stands in for the Level field the
  // report views have (the store-plan family takes no `levels`), so it is required for that view and
  // never stored for any other.
  const isSubLevel = viewKind === 'month_sublevel';
  const sublevel = isSubLevel ? String(cfg.sublevel || '').trim().toLowerCase() : undefined;
  if (isSubLevel && !SUBLEVELS.includes(sublevel)) {
    return { ok: false, error: `Sub-Level is required and must be one of: ${SUBLEVELS.join(', ')}` };
  }
  // How an over-sized dump is laid out — same three choices the Sub-Level page offers on download.
  // Stored only for the view that can act on it (_STORE_PLAN_LEVELS marks those levels perPeriod).
  const split = isSubLevel
    ? (SPLIT_MODES.includes(String(cfg.split || '').trim().toLowerCase()) ? String(cfg.split).trim().toLowerCase() : 'month')
    : undefined;
  const _lvlSplit = String(cfg.levelSplit || '').trim().toLowerCase();
  const levelSplit = isSubLevel && LEVEL_SPLITS.includes(_lvlSplit) ? _lvlSplit : undefined;

  const allowed = FORMATS_BY_VIEW[viewKind];
  const formats = [...new Set((Array.isArray(cfg.formats) ? cfg.formats : String(cfg.formats || '').split(','))
    .map(s => String(s).trim().toLowerCase()).filter(Boolean))];
  if (!formats.length) return { ok: false, error: 'At least one Format is required' };
  const badFmt = formats.find(f => !allowed.includes(f));
  if (badFmt) return { ok: false, error: `Format "${badFmt}" is not valid for the ${viewKind} view (${allowed.join(', ')})` };

  const base = String(cfg.base || '').trim();
  if (!base) return { ok: false, error: 'Dump folder is required' };

  // Parallel = xlsx-build concurrency inside the dump (NOT browser download concurrency); 1..12.
  let parallel = cfg.parallel === '' || cfg.parallel == null ? null : parseInt(cfg.parallel, 10);
  if (parallel != null && (!Number.isFinite(parallel) || parallel < 1)) parallel = null;
  if (parallel != null) parallel = Math.min(parallel, 12);

  // _runStorePlanDump has no build pool and no week loop, so force these off rather than storing
  // values that silently do nothing (e.g. after switching an existing schedule's view). The D-Monthly
  // views are NOT store-plan views — they run _runReportDump, so they keep Levels / Parallel / split.
  if (isStorePlan) parallel = null;
  // Grain-agnostic period-split flag: "Week-wise split" for the weekly views, "Month-wise split" for
  // the D-Monthly ones. Kept under ONE config key (weekSplit) because it is a plain boolean — no week
  // number is involved — and toDumpOpts forwards it as monthSplit for the monthly kinds.
  const weekSplit = isStorePlan ? false : !!cfg.weekSplit;

  // Optional filters — keep only the keys this view's backend applies, de-duped and trimmed. An
  // empty list is dropped entirely so `filters` is absent (not `{}`) when nothing is selected.
  const rawF = cfg.filters && typeof cfg.filters === 'object' ? cfg.filters : {};
  const filters = {};
  for (const k of FILTER_KEYS_BY_VIEW[viewKind] || []) {
    const vals = [...new Set((Array.isArray(rawF[k]) ? rawF[k] : String(rawF[k] ?? '').split(','))
      .map(s => String(s).trim()).filter(Boolean))];
    if (vals.length) filters[k] = vals;
  }

  // Where a roll-up dump reads from: 'table' (default) = the roll-up's GENERATED table — the FY/weeks
  // must have been generated on its page first; 'live' = re-aggregate on read (the old behaviour).
  // Meaningless for plan/gap (the D-Report has no generated roll-up table), so not stored there.
  const source = isStorePlan ? (String(cfg.source || 'table').toLowerCase() === 'live' ? 'live' : 'table') : undefined;

  // CONFIG_JSON carries EXACTLY ONE period key: `months` for the D-Monthly views, `weeks` for every
  // other view. Never both — an ambiguous config is what would let a week number reach /sf-monthly.
  const config = {
    fy, ...(isMonth ? { months } : { weeks }),
    levels, formats, base, weekSplit, parallel, filters, ...(source ? { source } : {}),
    ...(sublevel ? { sublevel } : {}),
    ...(split ? { split } : {}),
    ...(levelSplit ? { levelSplit } : {}),
  };

  // Optional Task-Scheduler-style trigger fields.
  const parseDate = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d; };
  const startAt = parseDate(body.startAt);
  const endAt = parseDate(body.endAt);
  if (startAt && endAt && endAt <= startAt) return { ok: false, error: 'Expire must be after Start' };
  const runOnce = !!body.runOnce;
  let timeoutMin = body.timeoutMin === '' || body.timeoutMin == null ? null : parseInt(body.timeoutMin, 10);
  if (timeoutMin != null && (!Number.isFinite(timeoutMin) || timeoutMin <= 0)) timeoutMin = null;

  return {
    ok: true,
    data: {
      name, viewKind, cronExpr, timezone, config, startAt, endAt, runOnce, timeoutMin,
      enabled: body.enabled === undefined ? true : !!body.enabled,
      description: body.description ? String(body.description).slice(0, 500) : null,
    },
  };
}

function withNextRun(row) {
  let nextRun = null;
  try {
    nextRun = engine.nextRuns(row.CRON_EXPR, row.TIMEZONE || DEFAULT_TZ, 1,
      { startAt: row.START_AT, endAt: row.END_AT })[0] || null;
  } catch (_) {}
  return { ...row, NEXT_RUN: nextRun };
}

/* A Date (validate's startAt / endAt) as an absolute ISO instant, bound into TO_TIMESTAMP_LTZ. */
const isoOf = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString() : null);

const SCHED_COLS = `ID, NAME, VIEW_KIND, CRON_EXPR, TIMEZONE, ENABLED, DESCRIPTION, CONFIG_JSON,
            CREATED_BY, CREATED_AT, UPDATED_AT, LAST_RUN_AT, LAST_STATUS, LAST_RUN_ID, LAST_HOST,
            START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, RUN_HOST`;
// HOST_NAME = the server that executed the run; ORIGIN_HOST = the URL that asked for it (MANUAL
// only). Both matter because PROD and localhost share this database — see db-scripts/100.
const RUN_COLS = `ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, JOB_ID, STARTED_AT, COMPLETED_AT,
            DURATION_MS, ROWS_SYNCED, TIMING_INFO, ERROR_MSG, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT`;
// TRIGGERED_BY (db-scripts/339) is selected only where it exists, for the same reason ALLOWED_ROLES
// and OWNER_USERNAME are: naming a missing column is a hard error that would take the whole page
// down, and a run log without one name in it is a far smaller loss.
const runCol = (a = '') => (cols().triggeredBy ? `, ${a}TRIGGERED_BY` : '');

// IS_STALE — a RUNNING/QUEUED row whose owner has stopped touching HEARTBEAT_AT. The other server
// cannot reap it (that would be the cross-instance friendly fire this whole change removes) and its
// owner will not until it boots again, so the UI labels it instead of pretending it is live.
// Evaluated in SQL on purpose: HEARTBEAT_AT is a GETDATE() DATETIME, and comparing it to a JS
// Date.now() would be wrong by the driver's UTC handling. A NULL heartbeat is NOT stale — those are
// pre-migration rows, and rows written by a not-yet-updated build of the other server.
const staleExpr = (a = '') =>
  `CASE WHEN ${a}STATUS IN ('RUNNING','QUEUED') AND ${a}HEARTBEAT_AT IS NOT NULL
             AND ${a}HEARTBEAT_AT < DATEADD(MINUTE, -${engine.HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
        THEN 1 ELSE 0 END AS IS_STALE`;

// ── GET /instance — who is answering this request ─────────────────────────────
// The UI compares each run's HOST_NAME against this to label rows "this server" vs the other one,
// and to explain why Stop can't reach a dump running elsewhere.
router.get('/instance', asyncHandler(async (req, res) => {
  await ensureCols();
  // The UI gates its own buttons on these rather than re-deriving them from the
  // permission list, so the two can never disagree about what "may run" means.
  const has = (p) => !!req.user?.permissions?.includes(p);
  res.json({
    host: engine.instanceId,
    timezone: DEFAULT_TZ,
    can: {
      run:    has('dump_sched:sync'),
      manage: has('dump_sched:manage'),
      delete: has('dump_sched:delete'),
      // Whether this caller may hand a schedule to roles they do not hold.
      anyRole: has('admin:manage'),
      // Whether this caller sees everybody's schedules and may set the Owner.
      // The same right, named for what the UI does with it: draw the Owner
      // column's picker and the All / Mine / per-user scope selector.
      anyOwner: has('admin:manage'),
      // Whether user / everyone sharing can be stored here (db-scripts/584 columns present).
      share:  !!cols().share,
    },
    roles: req.user?.roles || [],
    // Who the caller is, so the list can mark its own rows without the browser
    // having to decode the token.
    username: req.user?.username || null,
  });
}));

// ── GET /users — owner picker + share picker options ──────────────────────────
// Its own endpoint rather than /admin/users: that one needs admin:view and
// returns lockout state, role ids and permission counts this page has no use
// for. Login + display name only. Administrators fill the Owner picker from it;
// anybody who can create schedules (dump_sched:manage) fills the "Share with
// users" picker from it (db-scripts/584). Everyone else gets an empty list.
router.get('/users', asyncHandler(async (req, res) => {
  if (!isAdmin(req) && !req.user?.permissions?.includes('dump_sched:manage')) return res.json([]);
  try {
    res.json(await authDb.query(
      `SELECT username, full_name FROM ${authDb.T.USERS} WHERE is_active = TRUE ORDER BY username`));
  } catch (_) {
    // Auth tables unreachable — the picker falls back to free text rather than
    // failing the page.
    res.json([]);
  }
}));

// ── GET /schedules ────────────────────────────────────────────────────────────
// `owner` narrows the list for an administrator, who by definition sees
// everybody's: 'mine' for their own, a username for one person's, absent/'all'
// for the lot. It is a CONVENIENCE, never a security boundary — allowedFor below
// still decides what may be seen at all, so passing owner=someone-else as a
// non-administrator returns nothing rather than somebody else's jobs.
router.get('/schedules', asyncHandler(async (req, res) => {
  const all = await D.query(`SELECT ${await schedCols()} FROM ${D.T.SCHEDULE} ORDER BY ID DESC`);

  const scope = String(req.query.owner || '').trim().toLowerCase();
  // 'shared' = shared with me: visible, but somebody else's.
  const shared = scope === 'shared';
  const wantOwner = scope === 'mine' ? callerName(req) : (scope === 'all' || shared ? '' : scope);

  // Filtered in JS rather than SQL: the role list is a short CSV and the table
  // holds a few dozen rows, so a STRING_SPLIT join would buy nothing and would
  // have to reproduce the admin override anyway.
  const rows = all
    .filter(row => ownsViewKind(row.VIEW_KIND))
    .filter(row => allowedFor(req, row))
    .filter(row => !wantOwner || normName(row.OWNER_USERNAME) === wantOwner)
    .filter(row => !shared || sharedWithMe(req, row))
    .map(row => withNextRun(forCaller(req, row)));
  res.json(rows);
}));

// ── POST /schedules ───────────────────────────────────────────────────────────
router.post('/schedules', canManage, asyncHandler(async (req, res) => {
  await ensureCols();   // cols().share below must be settled before the INSERT is built
  const v = validate(req.body || {});
  if (!v.ok) return res.status(400).json({ error: v.error });
  const ow = await normaliseOwner(req, null);
  if (!ow.ok) return res.status(400).json({ error: ow.error });
  const sh = await normaliseSharing(req, null, true, ow.value);
  if (!sh.ok) return res.status(sh.status || 400).json({ error: sh.error });
  const ar = { value: sh.value.roles };
  const shareCols = cols().share ? ', VISIBILITY, SHARED_USERS, EVERYONE_ACCESS' : '';
  const shareVals = cols().share ? ', @vis, @su, @ea2' : '';
  const d = v.data;
  // No OUTPUT INSERTED in Snowflake: draw the id, insert it, read the row back.
  // CREATED_BY stays audit ("who made this") and is never rewritten; OWNER_USERNAME
  // is the one an administrator can hand to somebody else.
  const newId = await D.nextId(D.SEQ.SCHEDULE);
  await D.exec(`INSERT INTO ${D.T.SCHEDULE} (ID, NAME, VIEW_KIND, CRON_EXPR, TIMEZONE, ENABLED, DESCRIPTION, CONFIG_JSON, CREATED_BY, CREATED_AT,
                 START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, ALLOWED_ROLES, OWNER_USERNAME, FOLDER, RUN_HOST${shareCols})
            VALUES (@id, @nm, @vk, @cx, @tz, @en, @desc, @cfg, @by, CURRENT_TIMESTAMP(),
                    TO_TIMESTAMP_LTZ(@sa), TO_TIMESTAMP_LTZ(@ea), @once, @to, @ar, @ow, @fd, @rh${shareVals})`, {
    id: newId, nm: d.name, vk: d.viewKind, cx: d.cronExpr, tz: d.timezone, en: !!d.enabled,
    desc: d.description ?? null, cfg: JSON.stringify(d.config), by: req.user?.username || null,
    sa: isoOf(d.startAt), ea: isoOf(d.endAt), once: !!d.runOnce, to: d.timeoutMin ?? null,
    ar: ar.value ?? null, ow: ow.value ?? null, fd: normaliseFolder(req.body) ?? null,
    rh: normaliseRunHost(req.body) ?? null,
    ...(cols().share ? { vis: sh.value.vis, su: sh.value.users ?? null, ea2: sh.value.everyone ?? null } : {}),
  });
  const row = await D.one(`SELECT ${await schedCols()} FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id: newId });
  engine.register(row);
  res.status(201).json(withNextRun(forCaller(req, row)));
}));

// ── PUT /schedules/:id ────────────────────────────────────────────────────────
router.put('/schedules/:id', canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = await loadOwned(req, res, id, 'edit');
  if (!existing) return;
  const v = validate(req.body || {});
  if (!v.ok) return res.status(400).json({ error: v.error });
  // `existing` is what keeps a non-administrator from taking over a schedule
  // shared with their role: they can open and edit it, but the owner it comes
  // back with is the one it already had.
  const ow = await normaliseOwner(req, existing);
  if (!ow.ok) return res.status(400).json({ error: ow.error });
  // Sharing is the owner's call (or an administrator's); anyone else saves it unchanged.
  const sh = await normaliseSharing(req, existing, existing.MY_ACCESS === 'owner', ow.value);
  if (!sh.ok) return res.status(sh.status || 400).json({ error: sh.error });
  const ar = { value: sh.value.roles };
  const shareSet = cols().share ? ', VISIBILITY=@vis, SHARED_USERS=@su, EVERYONE_ACCESS=@ea2' : '';
  const fd = normaliseFolder(req.body);
  const rh = normaliseRunHost(req.body);
  const d = v.data;
  const n = await D.exec(`UPDATE ${D.T.SCHEDULE}
            SET NAME=@nm, VIEW_KIND=@vk, CRON_EXPR=@cx, TIMEZONE=@tz, ENABLED=@en,
                DESCRIPTION=@desc, CONFIG_JSON=@cfg, UPDATED_AT=CURRENT_TIMESTAMP(),
                START_AT=TO_TIMESTAMP_LTZ(@sa), END_AT=TO_TIMESTAMP_LTZ(@ea), RUN_ONCE=@once, TIMEOUT_MIN=@to,
                ALLOWED_ROLES=@ar, OWNER_USERNAME=@ow${shareSet}${fd !== undefined ? ', FOLDER=@fd' : ''}${rh !== undefined ? ', RUN_HOST=@rh' : ''}
            WHERE ID=@id`, {
    id, nm: d.name, vk: d.viewKind, cx: d.cronExpr, tz: d.timezone, en: !!d.enabled,
    desc: d.description ?? null, cfg: JSON.stringify(d.config),
    sa: isoOf(d.startAt), ea: isoOf(d.endAt), once: !!d.runOnce, to: d.timeoutMin ?? null,
    ar: ar.value ?? null, ow: ow.value ?? null, ...(fd !== undefined ? { fd: fd ?? null } : {}),
    ...(rh !== undefined ? { rh: rh ?? null } : {}),
    ...(cols().share ? { vis: sh.value.vis ?? null, su: sh.value.users ?? null, ea2: sh.value.everyone ?? null } : {}),
  });
  const row = n ? await D.one(`SELECT ${await schedCols()} FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id }) : null;
  if (!row) return res.status(404).json({ error: 'Schedule not found' });
  engine.register(row);          // re-registers (or unregisters if now disabled)
  res.json(withNextRun(forCaller(req, row)));
}));

// ── POST /schedules/folder — file several schedules under one folder ──────────
// Body { ids: [..], folder: 'Vendor reports' | '' }. Touches FOLDER only — never the cron or the
// config — so the engine needs no re-register. Each id goes through the same visibility rule as
// an edit; ids the caller cannot see are skipped and counted rather than failing the batch.
router.post('/schedules/folder', canManage, asyncHandler(async (req, res) => {
  const c = await ensureCols();
  if (!c.folder) {
    return res.status(503).json({ error: 'DUMP_SCHEDULE.FOLDER is missing — run db-scripts/514 or restart the service.' });
  }
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
    .map(x => parseInt(x, 10)).filter(Number.isFinite))];
  if (!ids.length) return res.status(400).json({ error: 'No schedules selected' });
  const folder = normaliseFolder({ folder: req.body?.folder ?? '' });
  const found = await D.query(
    `SELECT ID, NAME, VIEW_KIND${await optCols()} FROM ${D.T.SCHEDULE} WHERE ID IN (${ids.join(',')})`);
  const allowed = found.filter(row => ownsViewKind(row.VIEW_KIND) && hasAccess(accessFor(req, row), 'edit')).map(row => row.ID);
  if (allowed.length) {
    await D.exec(`UPDATE ${D.T.SCHEDULE} SET FOLDER=@fd, UPDATED_AT=CURRENT_TIMESTAMP()
              WHERE ID IN (${allowed.join(',')})`, { fd: folder ?? null });
  }
  res.json({ ok: true, updated: allowed.length, skipped: ids.length - allowed.length, folder });
}));

// ── DELETE /schedules/:id ─────────────────────────────────────────────────────
router.delete('/schedules/:id', canDelete, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!await loadOwned(req, res, id, 'owner')) return;
  engine.unregister(id);
  await D.exec(`DELETE FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id });
  res.json({ ok: true });
}));

// ── POST /schedules/:id/toggle ────────────────────────────────────────────────
router.post('/schedules/:id/toggle', canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!await loadOwned(req, res, id, 'edit')) return;
  const n = await D.exec(`UPDATE ${D.T.SCHEDULE} SET ENABLED = NOT ENABLED, UPDATED_AT=CURRENT_TIMESTAMP()
            WHERE ID=@id`, { id });
  const row = n ? await D.one(`SELECT ${await schedCols()} FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id }) : null;
  if (!row) return res.status(404).json({ error: 'Schedule not found' });
  engine.register(row);          // register() no-ops (and unregisters) when ENABLED is false
  res.json(withNextRun(forCaller(req, row)));
}));

// ── POST /schedules/:id/run-now — fire immediately, don't block the request ────
router.post('/schedules/:id/run-now', canRun, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!await loadOwned(req, res, id, 'edit')) return;
  const row = await D.one(`SELECT NAME, VIEW_KIND, CONFIG_JSON, TIMEOUT_MIN FROM ${D.T.SCHEDULE} WHERE ID=@id`, { id });
  if (!row) return res.status(404).json({ error: 'Schedule not found' });

  // Cross-instance duplicate guard, for the ERROR MESSAGE. The authoritative one is in
  // engine.runSchedule (it covers scheduled fires too, and resolves simultaneous fires by run ID);
  // this pre-check exists so pressing Run now against a dump the other server is already running
  // answers with a 409 the UI can toast, instead of silently filing a SKIPPED row. Only a FRESH
  // heartbeat blocks: a dead process's row must not block this schedule forever.
  const o = await D.one(`SELECT STATUS, HOST_NAME FROM ${D.T.RUN}
             WHERE SCHEDULE_ID=@id AND STATUS IN ('RUNNING','QUEUED')
               AND HOST_NAME IS NOT NULL AND HOST_NAME <> @me
               AND HEARTBEAT_AT > DATEADD(MINUTE, -${engine.HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
             ORDER BY ID DESC LIMIT 1`, { id, me: engine.instanceId });
  if (o) {
    return res.status(409).json({
      error: `"${row.NAME}" is already ${String(o.STATUS).toLowerCase()} on ${o.HOST_NAME}. `
        + `Running it here too would write the same files from two servers.`,
      host: o.HOST_NAME,
    });
  }

  let config = null;
  try { config = row.CONFIG_JSON ? JSON.parse(row.CONFIG_JSON) : null; } catch (_) {}
  // Fire and forget — a DUMP_SCHEDULE_RUN row appears immediately; the UI polls it.
  // The dump runs on THIS server whichever URL was used to reach it, so record both: HOST_NAME (set
  // by the engine) is where the work happens, ORIGIN_HOST is the address that asked for it.
  // `user` is the third leg of the same question: HOST_NAME is which server did the work,
  // ORIGIN_HOST which URL asked for it, TRIGGERED_BY which PERSON. Without it a column of
  // identical MANUAL rows cannot be read as "one person re-clicking" or "four people waiting".
  engine.runSchedule(id, {
    trigger: 'MANUAL', viewKind: row.VIEW_KIND, config,
    timeoutMin: row.TIMEOUT_MIN || null, name: row.NAME,
    origin: req.headers['x-forwarded-host'] || req.headers.host || null,
    user: req.user?.username || null,
  });
  res.json({ started: true, host: engine.instanceId });
}));

// ── POST /schedules/:id/stop — cancel THIS schedule's running dump ─────────────
// Scoped to the schedule's own job id, so stopping one never collaterally cancels another.
// Files already written are kept; a later run skips them (the dump is resume-aware).
//
// A dump can only be stopped by the server that is running it — the job lives in that process's
// memory. So when we have no local job, check whether the other server has one before saying "no
// dump is running": otherwise Stop on a prod dump viewed from localhost reads as "already finished".
router.post('/schedules/:id/stop', canRun, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!await loadOwned(req, res, id, 'edit')) return;
  if (engine.stopSchedule(id)) return res.json({ ok: true, host: engine.instanceId });

  const live = await D.one(`SELECT ID, STATUS, HOST_NAME,
            DATEDIFF(SECOND, HEARTBEAT_AT, CURRENT_TIMESTAMP()) AS HB_AGE_S
       FROM ${D.T.RUN}
      WHERE SCHEDULE_ID=@id AND STATUS IN ('RUNNING','QUEUED') ORDER BY ID DESC LIMIT 1`, { id });
  /* STOPPING A RUN THAT ANOTHER SERVER OWNS. Its job is in that process's memory, so this side
     cannot kill it directly - but it can close the RUN ROW, and the owning process checks its row
     on every heartbeat (dumpScheduler/index.js) and cancels its own job the moment the row is no
     longer RUNNING/QUEUED. Allowed for an administrator always, and for anyone who may run this
     schedule when the owner has gone silent (no heartbeat for HEARTBEAT_STALE_MIN): a dead
     laptop's QUEUED row otherwise sits there until that laptop boots again. */
  const stale = live && (live.HB_AGE_S == null || live.HB_AGE_S > engine.HEARTBEAT_STALE_MIN * 60);
  if (live && !engine.ownsRun(live) && (isAdmin(req) || stale)) {
    const who = req.user?.username || 'unknown';
    const msg = `Stopped by ${who} from ${engine.instanceId}`
      + (stale ? ` (${live.HOST_NAME} had stopped responding)` : ` (was ${live.STATUS.toLowerCase()} on ${live.HOST_NAME})`);
    await D.exec(`UPDATE ${D.T.RUN}
                 SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(), ERROR_MSG=@err,
                     DURATION_MS=DATEDIFF(MILLISECOND, STARTED_AT, CURRENT_TIMESTAMP())
               WHERE ID=@rid AND STATUS IN ('RUNNING','QUEUED')`, { rid: live.ID, err: msg });
    await D.exec(`UPDATE ${D.T.SCHEDULE} SET LAST_STATUS='FAILED'
               WHERE ID=@sid AND LAST_RUN_ID=@rid`, { sid: id, rid: live.ID });
    return res.json({ ok: true, host: live.HOST_NAME, remote: true, message: msg });
  }
  if (live && !engine.ownsRun(live)) {
    return res.status(409).json({
      error: `This dump is running on ${live.HOST_NAME}, not on ${engine.instanceId}. `
        + `Open the Dump Scheduler on ${live.HOST_NAME} to stop it.`,
      host: live.HOST_NAME,
    });
  }
  res.status(409).json({ error: 'No dump is running for this schedule' });
}));

// ── Live overlay for RUNNING rows ─────────────────────────────────────────────
// A RUNNING row's ROWS_SYNCED is only flushed to the DB every PROGRESS_DB_MS (20s), and total /
// current are never persisted at all — so a poller reading the DB alone sees "RUNNING, 0 files"
// for minutes at a time (worst during the D-Report unload, which writes no files for 5-15 min).
// The dump job itself lives in THIS process, so read it directly and merge. Additive only:
// non-RUNNING rows are returned byte-identical, and the live keys are null when there is no job
// (e.g. the row survived a restart, or the job aged out of _dumpJobs).
//
// Scoped to runs THIS instance owns (engine.ownsRun): job ids are `dump_<ms>_<seq>`, which are only
// unique within a process, so reading _dumpJobs for a row the OTHER server is running would at best
// return nothing and at worst report a completely unrelated dump's progress.
function withLive(rows) {
  return rows.map(row => {
    if (row.STATUS !== 'RUNNING' || !row.JOB_ID || !engine.ownsRun(row)) return row;
    let j = null;
    try { j = dumps.status(row.JOB_ID); } catch (_) { /* live view is best-effort, never 500 the list */ }
    return {
      ...row,
      liveFiles: j ? (j.files || 0) : null,
      // The build is resume-aware (flushFromFile skips output already on disk), so files counts ONLY
      // newly written ones. Without skipped, a re-run into a half-full folder reports 113/666 when
      // 308 files are actually there — which reads as "it restarted from zero and lost my work".
      liveSkipped: j ? (j.skipped || 0) : null,
      liveTotal: j ? (j.total || 0) : null,
      // Waiting for a concurrency slot — nothing has started, so the UI must not draw it as RUNNING.
      liveQueued: j ? j.status === 'queued' : null,
      liveQueuePos: j ? (j.queuePos || 0) : null,
      liveCurrent: j ? (j.current || null) : null,
      liveStaged: j && j.staged != null ? j.staged : null,   // only set during an unload
    };
  });
}

// ── GET /schedules/:id/runs — run history ─────────────────────────────────────
router.get('/schedules/:id/runs', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!await loadOwned(req, res, id)) return;
  await ensureCols();
  const runs = await D.query(
    `SELECT ${RUN_COLS}${runCol()}, ${staleExpr()} FROM ${D.T.RUN}
      WHERE SCHEDULE_ID=@id ORDER BY ID DESC LIMIT 50`, { id });
  res.json(withLive(runs));
}));

// ── GET /runs — recent activity across the schedules you can see ──────────────
// Scoped by the same rule as the list itself: a run tells you a job's name, when
// it fired, how long it took and why it failed, so an unscoped feed would leak
// exactly what ownership is meant to keep private.
//
// A run whose schedule has been DELETED (s.ID is NULL after the join) is shown to
// administrators only — there is no owner left to check it against, and they are
// the ones who can act on it.
//
// The limit is applied AFTER filtering, so somebody with three schedules is not
// handed three rows because the newest 50 belonged to other people. The extra
// rows read are the same few hundred the page already loaded.
//
// WHOSE RUN IS THIS. Two columns answer it, and the row carries both:
//   TRIGGERED_BY    the person who pressed Run now — MANUAL runs only (db-scripts/339)
//   OWNER_USERNAME  whose schedule fired — the only answer a cron run has
// The owner is deliberately included here even though the older code stripped it:
// every row that survives the filter below is one the caller may already see in
// the schedules table, owner column and all, so there is nothing left to leak —
// and without it a SCHEDULED run has no name against it at all.
//
// `owner` narrows the feed the same way it narrows /schedules: 'mine' for your
// own, a username for one person's, absent/'all' for everything you can see. It
// matches on the SCHEDULE's owner, not on TRIGGERED_BY, so "my jobs" means the
// same thing in both tables — including the runs somebody else fired on a job of
// yours, which is precisely what you would want to find out about.
router.get('/runs', asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const admin = isAdmin(req);
  const c = await ensureCols();
  const owned = `${c.allowedRoles ? ', s.ALLOWED_ROLES' : ''}${c.owner ? ', s.OWNER_USERNAME' : ''}${
    c.share ? ', s.VISIBILITY, s.SHARED_USERS, s.EVERYONE_ACCESS' : ''}`;

  const scope = String(req.query.owner || '').trim().toLowerCase();
  const shared = scope === 'shared';     // shared with me — somebody else's jobs I can see
  const wantOwner = scope === 'mine' ? callerName(req) : (scope === 'all' || shared ? '' : scope);

  // A narrowed feed reads deeper for the same reason a non-administrator's does: the newest 50 rows
  // are mostly other people's, and slicing them first would answer "my jobs" with two runs.
  const scan = admin && !wantOwner && !shared ? limit : Math.min(1000, limit * 20);
  const feed = await D.query(
    `SELECT r.ID, r.SCHEDULE_ID, r.TRIGGER_TYPE, r.STATUS, r.JOB_ID,
            r.STARTED_AT, r.COMPLETED_AT, r.DURATION_MS, r.ROWS_SYNCED, r.TIMING_INFO, r.ERROR_MSG,
            r.HOST_NAME, r.ORIGIN_HOST, r.HEARTBEAT_AT${runCol('r.')}, ${staleExpr('r.')},
            s.ID AS SCHEDULE_EXISTS, s.NAME AS SCHEDULE_NAME, s.VIEW_KIND${owned}
     FROM ${D.T.RUN} r
     LEFT JOIN ${D.T.SCHEDULE} s ON s.ID = r.SCHEDULE_ID
     ORDER BY r.ID DESC LIMIT ${Number(scan)}`);

  const visible = (admin
    ? feed.filter(row => ownsViewKind(row.VIEW_KIND))
    : feed.filter(row => ownsViewKind(row.VIEW_KIND)).filter(row => row.SCHEDULE_EXISTS != null && allowedFor(req, row)))
    // A run whose schedule is gone has no owner to match, so it drops out of a
    // narrowed feed rather than being handed to whoever asked for their own.
    .filter(row => !wantOwner || normName(row.OWNER_USERNAME) === wantOwner)
    .filter(row => !shared || (row.SCHEDULE_EXISTS != null && sharedWithMe(req, row)))
    .slice(0, limit);
  // ALLOWED_ROLES was joined in only to make the visibility decision — it is the
  // sharing rule, not an answer to "whose run is this", and the log has no column
  // for it.
  res.json(withLive(visible.map(({ SCHEDULE_EXISTS, ALLOWED_ROLES, VISIBILITY, SHARED_USERS, EVERYONE_ACCESS, ...row }) => row)));
}));

// ── POST /preview — next N run times for a cron expression ────────────────────
router.post('/preview', (req, res) => {
  const { cronExpr, timezone, startAt, endAt } = req.body || {};
  if (!cronExpr || !cron.validate(String(cronExpr)))
    return res.status(400).json({ error: 'Invalid cron expression' });
  try {
    res.json({ next: engine.nextRuns(String(cronExpr), timezone || DEFAULT_TZ, 5, { startAt, endAt }) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;
