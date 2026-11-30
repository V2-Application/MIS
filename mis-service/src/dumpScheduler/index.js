'use strict';
// Dump Scheduler — engine.
// Owns the in-process node-cron tasks (one per enabled DUMP_SCHEDULE row) and the run executor.
// Schedules live in the DB (so they survive restarts) and are (re)registered live on every CRUD
// op, so no service restart is needed.
//
// Unlike the retired generic Sync Scheduler, this drives ONLY file dumps — the SF D-Report / D-Gap
// dump, its month-grain D-Monthly / D-Monthly Gap sibling (see MONTH_VIEWS), plus the Store Floor
// Segment / REV-Division / REV-Subdivision roll-ups (see
// STORE_PLAN_VIEWS) — and it does so IN-PROCESS via routes/saleplan.js's `dumps` API rather than
// POSTing over unauthenticated loopback. That means the dump routes can stay behind requireAuth,
// there is no HTTP timeout to tune, and Stop is immediate.

const fs = require('fs');
const os = require('os');
const path = require('path');
const cron = require('node-cron');
const { parseExpression } = require('cron-parser');
// The scheduler's own tables (DUMP_SCHEDULE / _RUN / DUMP_MAIL_LOG) live in Snowflake APP_OPS
// (db/dumpStore.js, 10-Nov-2026) — no SQL Server needed to load, run or log a schedule.
const D = require('../db/dumpStore');
const authDb = require('../db/authStore');
// Turns a bare errno / undici "fetch failed" / FastAPI "Internal Server Error" into a sentence
// before it is written to DUMP_SCHEDULE_RUN.ERROR_MSG, which is the only place anyone reads it.
const { explainError } = require('../utils/errText');
const { createTransporter, mailConfigured, mailFrom } = require('../utils/mailer');
const { dumps } = require('../routes/saleplan');
// MIS / planning split (30-Nov-2026): both apps share DUMP_SCHEDULE, so each registers, runs and
// reaps only the kinds it owns, and SCHEDULER_ENABLED=0 keeps this instance's crons off entirely.
const { ownsViewKind, ownedKindSql, SCHEDULER_ENABLED, APP_MODULE } = require('../config/appModule');
// Per-schedule mutex, transient-error retry and the fail-closed overlap guard (30-Nov-2026).
const { createScheduleMutex, withRetry, checkOverlap } = require('./runGuard');
/* The month-wise KPI load is a schedulable JOB rather than a dump — it runs the two loader
   procedures instead of writing files. Its module exposes the SAME { start, status } contract as
   `dumps`, so everything below dispatches on the kind and then treats them identically. */
const { kpiLoad } = require('../routes/sfGandolaUpload');
const KPI_LOAD_VIEW = 'month_kpi_load';
/* The article-grain twin (db-scripts/269) — same starter, different table slug. */
const ART_KPI_LOAD_VIEW = 'month_art_kpi_load';
const KPI_LOAD_VIEWS = new Set([KPI_LOAD_VIEW, ART_KPI_LOAD_VIEW]);
/* Which Gandola table each kind loads. Kept as data rather than an if/else so adding a third
   proc-loaded table is one line here and one in the route's VIEW_KINDS. */
const KPI_LOAD_TABLE = { [KPI_LOAD_VIEW]: 'month_kpi_data', [ART_KPI_LOAD_VIEW]: 'month_art_kpi_data' };
/* Stall budget for the KPI load. Its only progress signal is "procedures finished" (1 of 2, then
   2 of 2), so the budget has to cover ONE Snowflake CALL returning — the main proc is minutes per
   month and an ALL-months run is 12x that. 90 min is wedged, not slow. Per-schedule TIMEOUT_MIN
   still overrides it, exactly as it does for a dump. */
const KPI_LOAD_STALL_MIN = 90;
/* The ARTICLE load needs its own, much larger budget — NOT because it is "slow" but because of
   what the progress signal is. `files` counts PROCEDURES FINISHED (1 of 2, then 2 of 2), so the
   budget has to cover ONE Snowflake CALL returning, start to finish, with nothing reported in
   between. Measured on FY 2026-2027 / AUG, all stores, Small warehouse: 761 s for the 8-family
   CALL (it builds a 952-MILLION-row daily store x article fact, 5.8 min of that, then aggregates
   it against the eight windows) + 69 s for the 4-family one, writing 48.4M rows. So ~13 min of
   silence is NORMAL, and a month with more assortment or a busier warehouse is a multiple of it.
   90 minutes would reap a healthy load as wedged and leave the table half-written.
   4 hours — ~18x the measured run — is "something is actually broken", not "this month is big". A per-schedule TIMEOUT_MIN
   still overrides it, exactly as it does for a dump. */
const ART_KPI_LOAD_STALL_MIN = 240;
const KPI_STALL_MIN_BY_VIEW = { month_kpi_load: KPI_LOAD_STALL_MIN,
                                month_art_kpi_load: ART_KPI_LOAD_STALL_MIN };

// ── Instance identity ─────────────────────────────────────────────────────────
// PROD and a developer's localhost point at the SAME DEMANFORCASTING database, so DUMP_SCHEDULE_RUN
// is shared by two live processes. Every run row is therefore stamped with the host that is actually
// executing it, and every "this process owns it" decision (restart reaping, the live in-memory
// overlay, Stop) is scoped to that stamp. Without it, starting the service locally reaped the
// production server's in-flight dumps as "Interrupted by service restart" — which is what the
// FAILED rows in Recent Activity were.
//
// Default is the OS hostname (PROD box vs laptop already differ). DUMP_INSTANCE_NAME overrides it
// with a friendlier label — e.g. DUMP_INSTANCE_NAME=PROD-192.168.149.30 — and is the right knob when
// two boxes could ever share a hostname.
const INSTANCE = String(process.env.DUMP_INSTANCE_NAME || '').trim().slice(0, 150)
  || String(os.hostname() || '').trim().slice(0, 150)
  || 'unknown';

const POLL_MS = 3000;                                        // completion poll interval
// STALL budget: how long the dump may make NO progress before we call it wedged. This is NOT a cap
// on total runtime — a store-level full-year dump legitimately runs for hours (see pollDump). The
// per-schedule TIMEOUT_MIN overrides it, and time spent QUEUED behind another dump is not charged
// against it at all (see pollDump). Note it stops WAITING; it does not kill the dump.
// It must comfortably exceed the slowest single step, which is the initial Snowflake COPY-unload
// (query + per-group download) before the first file appears.
const MAX_WAIT_MIN = Math.max(1, Number(process.env.DUMP_SCHED_MAX_WAIT_MIN) || 60);
const PROGRESS_DB_MS = 20_000;                               // how often a live run refreshes its file count
// How often a live run touches HEARTBEAT_AT. Unlike the progress publish above this is
// UNCONDITIONAL — it must keep ticking through the 5-15 min Snowflake unload, when no counter moves —
// because it is the only way the OTHER server can tell "prod is genuinely working on this" from
// "prod died and left a RUNNING row behind". A run whose heartbeat is older than HEARTBEAT_STALE_MIN
// is shown as stale. Staleness is always evaluated in SQL (DATEADD against GETDATE()), never in JS:
// HEARTBEAT_AT is a DATETIME written by GETDATE(), and comparing it to Date.now() would be off by
// the driver's UTC handling.
const HEARTBEAT_MS = 20_000;
const HEARTBEAT_STALE_MIN = 5;
// Pause between inserting our RUN row and checking for a peer's - long enough for a peer's INSERT
// that started a moment before ours to commit (see the cross-instance guard in runSchedule).
const GUARD_SETTLE_MS = 3_000;
const DEFAULT_TZ = process.env.TZ || 'Asia/Kolkata';

const tasks = new Map();          // scheduleId -> cron task
const activeJobs = new Map();     // scheduleId -> dump jobId (for a scoped Stop)
const runMutex = createScheduleMutex();   // scheduleId -> the run in flight in THIS process (see runSchedule)

/* Retry for the scheduler's OWN bookkeeping statements only (see runGuard.js for why each one is
   safe to send twice). A statement that still fails after the retries is logged - never silently
   swallowed - and the caller decides whether the run can carry on without it. */
const bk = (label, fn) => withRetry(fn, { label });
const bkSoft = (label, fn) => bk(label, fn)
  .catch(e => { console.warn(`[dump-sched] ${label}: not written - ${String(e && e.message || e).split('\n')[0]}`); });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── View kinds ────────────────────────────────────────────────────────────────
// THREE families, distinguished only by which starter + option shape they use:
//
//  1. 'plan' / 'gap' — the WEEK-grain D-Report / D-Gap dump: dumps.start + toDumpOpts
//     (_runReportDump; levels × formats × week-split × parallel, upstream /sf-gandola).
//  2. 'monthly_plan' / 'monthly_gap' — the MONTH-grain D-Monthly / D-Monthly Gap dump. The SAME
//     dump engine and the same starter; only the period axis differs (`months` + monthSplit,
//     upstream /sf-monthly). Listed in MONTH_VIEWS, and deliberately NOT in STORE_PLAN_VIEWS.
//  3. everything in STORE_PLAN_VIEWS — a store-hierarchy roll-up dump: dumps.startStorePlan +
//     toStorePlanOpts (_runStorePlanDump): ONE file per format for the whole period range, read from
//     the level's generated table (or its latest saved snapshot with source:'live'). Values are
//     _STORE_PLAN_LEVELS keys in routes/saleplan.js. Most are week-period; the three in
//     MONTH_PERIOD_STORE_PLAN_VIEWS are month-period (the axis is a property of the LEVEL, not of
//     this family — see _storePlanPeriodOf in routes/saleplan.js).
//
// In all three cases the value is also the VIEW_KIND stored in DUMP_SCHEDULE.
const STORE_PLAN_VIEWS = {
  flr_segment:         'flr_segment',
  month_plan:          'month_plan',
  flr_rev_division:    'flr_rev_division',
  flr_rev_subdivision: 'flr_rev_subdivision',
  // MONTH-grain twins of the three Store Floor roll-ups. Same store-plan starter and the same ONE
  // file per format, but their period axis is MONTHS — see MONTH_PERIOD_STORE_PLAN_VIEWS below.
  // month_plan is NOT one of them: it is the week→month roll-up, so it genuinely requests weeks.
  month_flr_segment:         'month_flr_segment',
  month_flr_rev_division:    'month_flr_rev_division',
  month_flr_rev_subdivision: 'month_flr_rev_subdivision',
  // D-Monthly Sub-Level Plan. The ONLY view whose level is not fixed by the view name: the schedule
  // picks one of the eight sub-levels (config.sublevel), and toStorePlanOpts resolves it to the
  // `month_sublevel_<slug>` level. The value here is a placeholder that only has to be truthy — it
  // is what routes this view to startStorePlan rather than start.
  month_sublevel:            'month_sublevel',
};
// The view above whose level is composed from config.sublevel (see toStorePlanOpts).
const MONTH_SUBLEVEL_VIEW = 'month_sublevel';
// Report-style views whose period axis is MONTHS (see family 2 above).
const MONTH_VIEWS = new Set(['monthly_plan', 'monthly_gap']);
// STORE-PLAN views whose period axis is MONTHS. Their CONFIG_JSON carries `months` (see validate()
// in ../routes/dumpScheduler.js) and _STORE_PLAN_LEVELS marks them `period:'month'`, so toStorePlanOpts
// must post `months` — /sf-month-flr-* answers HTTP 400 for a week number.
const MONTH_PERIOD_STORE_PLAN_VIEWS = new Set([
  'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision', MONTH_SUBLEVEL_VIEW,
]);

// ── Config → dump options ─────────────────────────────────────────────────────
// CONFIG_JSON holds { fy, weeks:[…] | months:[…], levels:[…], formats:[…], weekSplit, parallel,
// base, filters }. The dump API takes comma lists for levels/formats and accepts the period array
// as-is. Exactly one period key is present (routes/dumpScheduler.js validate()): `months` for the
// D-Monthly views, `weeks` for the weekly ones.
function toDumpOpts(viewKind, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  const monthly = MONTH_VIEWS.has(viewKind);
  return {
    fy: cfg.fy,
    // Grain-correct period ONLY. Monthly sends `months` and NEVER `weeks`: /sf-monthly validates
    // every month name and answers HTTP 400 for a week number, so it must not be able to leak in.
    // `kind` is what tells _startReportDumpInternal which of the two to read (and which upstream
    // router / template / filename stem to use) — see _MONTHLY_DUMP_OPTS in routes/saleplan.js.
    ...(monthly
      ? { months: cfg.months, monthSplit: !!cfg.weekSplit, kind: 'monthly' }   // _parseMonthsArg handles array | "APR,MAY"
      : { weeks: cfg.weeks, weekSplit: !!cfg.weekSplit }),                     // _parseWeeksArg handles array | "1-52"
    base: cfg.base,
    parallel: cfg.parallel || undefined,
    levels: list(cfg.levels).join(','),
    formats: list(cfg.formats).join(','),
    filters: cfg.filters && Object.keys(cfg.filters).length ? cfg.filters : null,
    // 'gap' selects the gap COLUMN SET, at whichever grain `kind` selected.
    view: (viewKind === 'gap' || viewKind === 'monthly_gap') ? 'gap' : 'plan',
  };
}

// Same, for the store-hierarchy roll-up dumps (both week- and month-period ones). Deliberately drops levels / parallel / weekSplit —
// _runStorePlanDump has no level split, no build pool and no week loop, so passing them would only
// suggest they do something. `view` is always 'plan' (these roll-ups have no gap column set).
// `source` — 'table' (the default) dumps the roll-up's GENERATED table, so an unattended dump copies
// out what Generate already computed instead of re-aggregating the whole range every night; 'live'
// keeps the old re-aggregate-on-read behaviour. The FY/weeks must have been generated first.
function toStorePlanOpts(viewKind, config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);
  return {
    // Sub-Level is the one view that carries its level in the CONFIG (which of the eight sub-levels
    // to dump); every other view's level IS its name. An empty/unknown slug produces a level key that
    // _startStorePlanDumpInternal rejects as BAD_REQUEST — validate() requires it at save time.
    level: viewKind === MONTH_SUBLEVEL_VIEW
      ? `month_sublevel_${String(cfg.sublevel || '').trim().toLowerCase()}`
      : STORE_PLAN_VIEWS[viewKind],
    fy: cfg.fy,
    // Grain-correct period ONLY, exactly as toDumpOpts does for the monthly report kinds: the
    // month-grain roll-ups send `months` and NEVER `weeks`, because /sf-month-flr-* validates every
    // month name and answers HTTP 400 for a week number. _startStorePlanDumpInternal picks the parser
    // from the LEVEL (_storePlanPeriodOf), so the key it reads is the one named here.
    ...(MONTH_PERIOD_STORE_PLAN_VIEWS.has(viewKind)
      ? { months: cfg.months }                                    // _parseMonthsArg handles array | "APR,MAY"
      : { weeks: Array.isArray(cfg.weeks) ? cfg.weeks : cfg.weeks }), // _parseWeeksArg handles array | "1-52"
    base: cfg.base,
    formats: list(cfg.formats).join(','),
    filters: cfg.filters && Object.keys(cfg.filters).length ? cfg.filters : null,
    view: 'plan',
    source: cfg.source === 'live' ? 'live' : 'table',
    // Output layout for levels that can split (the sub-levels): 'month' (default) one file per FY+month,
    // 'workbooks' equal Excel-sized parts, 'sheets' one file with extra sheets. Ignored by every other
    // level, which always writes its single whole-range file.
    ...(cfg.split ? { split: cfg.split } : {}),
    // One file per value of this column (RDC / Cluster / Store / …); absent = no level split.
    ...(cfg.levelSplit ? { levelSplit: cfg.levelSplit } : {}),
  };
}

// ── Poll the in-process dump job until it settles ─────────────────────────────
// Returns { files, timing }. Throws on failure or a STALL.
// A 'completed' dump that wrote ZERO files while recording errors is treated as FAILED — otherwise
// a build that silently produced nothing would log "DONE, 0 files" with a blank error.
//
// maxWaitMs is a STALL budget, not a total runtime budget: the clock resets every time the dump
// makes progress (another file written / group done / skipped / STAGED by an in-flight unload).
// j.staged is in the sum because the D-Report unload writes NO output files for 5-15 min per level
// while it downloads Snowflake CSVs into staging — files/done/skipped are all frozen, so a healthy
// but slow unload used to trip the stall budget. It used to be a total cap, which
// meant a legitimately long dump — a 666-store × 37-week level takes hours — was recorded FAILED
// "Timed out after 60 min" while it was still happily writing files, AND runSchedule's `finally`
// dropped its activeJobs entry, so the UI's Stop button could no longer reach it. Progress-based
// stalling keeps the run truthful and keeps it stoppable, while still catching a genuinely wedged
// dump.
//
// QUEUE TIME IS EXCLUDED from that budget. The dump API caps concurrency (DUMP_MAX_CONCURRENCY), so
// an extra dump sits in 'queued' until a slot frees. A queued dump makes no progress BY DEFINITION —
// it has not begun — so charging the wait against the stall budget marked it FAILED "Dump stalled"
// without a single row ever being read. With STOCK-STORE at ~55 min and STOCK-MAJCAT at ~58 min vs a
// 60 min default budget, that killed essentially everything queued behind them. So while
// j.status === 'queued' we reset the clock every poll and skip the progress check entirely; the
// budget only starts counting once the job owns a slot and is genuinely expected to move.
// `onProgress` is called whenever the counter moves, so the caller can surface live progress.
// `onStart` fires ONCE, un-throttled, on the first poll that sees the job running (i.e. it acquired
// its slot) — the caller uses it to flip its QUEUED run row to RUNNING promptly.
async function pollDump(jobId, maxWaitMs, onProgress, onStart, statusOf = dumps.status) {
  let last = -1;
  let lastMovedAt = Date.now();
  let started = false;
  for (;;) {
    await sleep(POLL_MS);
    const j = statusOf(jobId);
    if (!j) throw new Error('Dump job expired before completion');
    /* TWO SUCCESS WORDS, and the scheduler has to know both.
       Report / store-plan / KPI-load jobs end at 'completed'; the two MIS jobs
       (_runMisDump, _runMisLoad in routes/saleplan.js) end at 'done', which is
       also what the MIS Reports page polls for — so neither vocabulary can be
       renamed without breaking the other caller.
       Missing 'done' here did not fail loudly: the poll simply never recognised
       the finish, held the run at RUNNING for a full hour, and then reported
       "Dump job expired before completion" when the finished job aged out of the
       registry — a red row for work that had succeeded. Measured 2026-08-31: the
       day-wise load's two procs took 25s and the run was marked FAILED at 60m29s. */
    if (j.status === 'completed' || j.status === 'done') {
      /* Per-item warnings from a partly-successful dump. Explained INDIVIDUALLY, not as one joined
         string: each entry is its own failure ("store 1234: fetch failed"), and classifying the
         join would attach one lead-in to the whole list. */
      const errs = (j.errors || []).map(explainError).join(' | ') || (j.error ? explainError(j.error) : '');
      if (!j.files && errs) throw new Error(errs.slice(0, 3000));
      return { files: j.files || 0, timing: j.timing || null, warn: errs ? errs.slice(0, 3000) : null };
    }
    if (j.status === 'failed') {
      throw new Error(j.error || (j.errors || []).join(' | ') || 'Dump failed');
    }
    // Waiting for a concurrency slot — hold the stall clock and check nothing. (Terminal states are
    // handled above, so a job that settles while we think it is queued still resolves correctly.)
    if (j.status === 'queued') { lastMovedAt = Date.now(); continue; }
    if (!started) {                      // queued → running (or started immediately): announce once
      started = true;
      lastMovedAt = Date.now();          // the budget measures RUN time, not time since we began polling
      if (onStart) { try { onStart(j); } catch (_) { /* reporting must never kill the poll */ } }
    }
    const progress = (j.files || 0) + (j.done || 0) + (j.skipped || 0) + (j.staged || 0);
    if (progress !== last) {
      last = progress;
      lastMovedAt = Date.now();
      if (onProgress) { try { onProgress(j); } catch (_) { /* reporting must never kill the poll */ } }
    } else if (Date.now() - lastMovedAt > maxWaitMs) {
      throw new Error(`Dump stalled — no progress for ${Math.round(maxWaitMs / 60000)} min `
        + `(${j.files || 0} file(s) written${j.current ? `, last: ${j.current}` : ''})`);
    }
  }
}

// ── Failure mail ──────────────────────────────────────────────────────────────
// A FAILED run emails the person who CREATED the schedule (DUMP_SCHEDULE.CREATED_BY → AUTH_USERS.email).
// The run row is still the record; this is only the nudge, because nobody watches Recent Activity at
// 09:00. CREATED_BY rather than OWNER_USERNAME because that is who asked for it — the owner is the
// fallback only when the creator has no account or no email on file (legacy rows with a blank
// CREATED_BY, or an administrator-created job handed to someone else).
//
// Fire-and-forget and fully guarded: a mail problem must never touch the run's own status, and a box
// with no SMTP configured (a laptop sharing the prod DB) stays silent — otherwise both instances would
// mail for the same shared schedule. SKIPPED is deliberately NOT mailed: it means the work is already
// being done elsewhere.
//
// Every failure mail is CC'd to DUMP_FAIL_MAIL_CC (comma list; default the MIS lead) so one person sees
// every failure on every server. The default lives in code, not only in .env, because all the hosts
// that fire these schedules (MIS01, DESKTOP-P2NIL32, DFS, …) must CC without each .env being edited.
// Set it to '-' to switch the CC off. A job with no creator/owner email goes to the CC list alone, so
// its failure is not silently dropped.
const FAIL_MAIL_CC = (() => {
  const raw = process.env.DUMP_FAIL_MAIL_CC == null ? 'nikhil.vig@v2kart.com' : process.env.DUMP_FAIL_MAIL_CC;
  return raw.trim() === '-' ? [] : raw.split(',').map(s => s.trim()).filter(Boolean);
})();
const escHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Every attempt is written to DUMP_MAIL_LOG (db-scripts/409) — sent or not, and why — so a missing
// mail is diagnosable from the database whichever host ran the job. The log write is itself guarded:
// losing a log row is survivable, throwing out of a run's catch block is not.
/* `_pool` is a leftover of the SQL Server signature (the smoke test still passes one); unused. */
async function logMail(_pool, { runId, scheduleId, label, status, to = null, cc = null, subject = null, err = null, ms = null }) {
  try {
    const id = await D.nextId(D.SEQ.MAIL);
    await D.exec(`INSERT INTO ${D.T.MAIL} (ID, RUN_ID, SCHEDULE_ID, SCHEDULE_NAME, STATUS, MAIL_TO, MAIL_CC, SUBJECT, ERROR_MSG, HOST_NAME, DURATION_MS)
              VALUES (@id, @rid, @sid, @nm, @st, @to, @cc, @sub, @err, @host, @ms)`, {
      id,
      rid: runId == null ? null : runId,
      sid: scheduleId == null ? null : scheduleId,
      nm: String(label || '').slice(0, 200),
      st: status,
      to: to ? String(to).slice(0, 500) : null,
      cc: cc && cc.length ? cc.join(', ').slice(0, 1000) : null,
      sub: subject ? String(subject).slice(0, 400) : null,
      err: err || null,
      host: INSTANCE,
      ms: ms == null ? null : ms,
    });
  } catch (e) { console.warn(`[dump-sched] ${label}: mail log not written — ${e.message}`); }
}

async function notifyFailure(pool, { scheduleId, runId, label, viewKind, trigger, user, origin, why }) {
  const logBase = { runId, scheduleId, label };
  if (!mailConfigured()) {
    await logMail(pool, { ...logBase, status: 'NOT_CONFIGURED', err: `SMTP_USER/SMTP_PASS not set on ${INSTANCE}` });
    return;
  }
  const subject = `Dump failed: ${label}`;
  let toAddr = null, cc = [];
  const t0 = Date.now();
  try {
    // Two reads (schedule, then AUTH_USERS): creator first, owner as the fallback.
    const s = (await D.one(`
      SELECT TRIM(CREATED_BY) AS CREATED_BY, TRIM(OWNER_USERNAME) AS OWNER_USERNAME
        FROM ${D.T.SCHEDULE} WHERE ID = @sid`, { sid: scheduleId })) || {};
    const names = [s.CREATED_BY, s.OWNER_USERNAME].filter(Boolean).map(n => n.toLowerCase());
    let to = null;
    if (names.length) {
      const users = await authDb.query(
        `SELECT email, full_name, username FROM ${authDb.T.USERS}
          WHERE LOWER(username) IN (@n0, @n1) AND COALESCE(email, '') <> '' AND is_active = TRUE`,
        { n0: names[0], n1: names[1] || names[0] });
      to = names.map(n => users.find(u => u.username.toLowerCase() === n)).find(Boolean) || null;
    }
    if (!to) {
      if (!FAIL_MAIL_CC.length) {
        console.warn(`[dump-sched] ${label}: FAILED but no creator/owner email on file — no mail sent`);
        await logMail(pool, { ...logBase, status: 'NO_RECIPIENT', subject, err: 'No creator/owner email on file and DUMP_FAIL_MAIL_CC is off' });
        return;
      }
      console.warn(`[dump-sched] ${label}: FAILED and no creator/owner email on file — mailing the CC list only`);
    }
    // Never CC the recipient to themselves.
    cc = FAIL_MAIL_CC.filter(a => !to || a.toLowerCase() !== String(to.email).toLowerCase());
    toAddr = to ? to.email : cc.shift();

    // Manual runs know the URL the browser used; a cron fire only has APP_URL, if set.
    const appBase = origin ? `http://${origin}` : String(process.env.APP_URL || '').replace(/\/+$/, '');
    const link = appBase ? `${appBase}/sf-dump-scheduler` : '';
    const when = new Date().toLocaleString('en-IN', { timeZone: DEFAULT_TZ });
    const row = (k, v) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;white-space:nowrap">${k}</td><td style="padding:4px 0">${v}</td></tr>`;
    const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111827;max-width:640px">
  <p>Hi ${escHtml(to ? (to.full_name || to.username) : 'team')},</p>
  <p>Your scheduled dump <b>${escHtml(label)}</b> <span style="color:#dc2626;font-weight:600">FAILED</span>.</p>
  <table style="border-collapse:collapse;font-size:13px">
    ${row('Job', escHtml(label))}
    ${row('Type', escHtml(viewKind))}
    ${row('Trigger', escHtml(trigger) + (user ? ` (run by ${escHtml(user)})` : ''))}
    ${row('Server', escHtml(INSTANCE))}
    ${row('Time', escHtml(when))}
    ${row('Run ID', escHtml(runId))}
  </table>
  <p style="margin-top:14px;margin-bottom:4px;color:#6b7280">Error</p>
  <pre style="white-space:pre-wrap;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px;font-size:12px;margin:0">${escHtml(String(why || '').slice(0, 4000))}</pre>
  ${link ? `<p style="margin-top:16px"><a href="${escHtml(link)}">Open the Dump Scheduler</a></p>` : ''}
  <p style="color:#9ca3af;font-size:12px;margin-top:20px">Sent automatically by the Demand Forecasting System ${to ? 'because you created this schedule' : 'because this schedule has no creator email on file'}.</p>
</div>`;
    await createTransporter().sendMail({
      from: mailFrom(),
      to: toAddr,
      ...(cc.length ? { cc } : {}),
      subject,
      html,
    });
    console.log(`[dump-sched] ${label}: failure mail sent to ${toAddr}${cc.length ? ` (cc ${cc.join(', ')})` : ''}`);
    await logMail(pool, { ...logBase, status: 'SENT', to: toAddr, cc, subject, ms: Date.now() - t0 });
  } catch (e) {
    // The code (EAUTH / ETIMEDOUT / EENVELOPE) and the SMTP reply are what tell "password expired"
    // from "O365 throttled us", so they are kept alongside the message.
    const err = [e.code, e.responseCode, e.message, e.response].filter(Boolean).join(' | ').slice(0, 4000);
    console.warn(`[dump-sched] ${label}: failure mail not sent — ${err}`);
    await logMail(pool, { ...logBase, status: 'FAILED', to: toAddr, cc, subject, err, ms: Date.now() - t0 });
  }
}

// ── Execute one run (scheduled or manual). Records a DUMP_SCHEDULE_RUN row. ────
// `origin` — the Host header of the browser that pressed Run now (MANUAL runs only). HOST_NAME says
// which SERVER did the work; ORIGIN_HOST says which URL asked for it, so a manual run fired from
// localhost against the prod DB is readable as exactly that.
// `user` — the login name of whoever pressed Run now (MANUAL runs only, db-scripts/339). A cron fire
// has no person behind it and leaves TRIGGERED_BY NULL; the run log falls back to the schedule's
// CURRENT owner there, which stays truthful when an administrator reassigns the schedule.
//
// ONE RUN PER SCHEDULE PER PROCESS (runMutex). The cross-host guard below ignores this host's own
// rows, and only the report-dump kinds have an in-memory duplicate lock (_dumpLocks in
// routes/saleplan.js), so without this a second Run now - or Run now landing on a cron fire - ran a
// non-dump kind (a load, the morning chain, ...) twice at once here. The second caller gets a
// SKIPPED run row saying so, which is what a report-dump DUP already produced.
//
// NEVER REJECTS. Both callers fire and forget (routes/dumpScheduler.js run-now, the cron callback
// below) and this process has no unhandledRejection handler, so a throw here - e.g. Snowflake down
// when the RUN row is inserted - used to be an unhandled rejection, which on Node 22 ends the
// process. It now resolves { status: 'FAILED', error } and logs.
async function runSchedule(scheduleId, opts = {}) {
  const label = opts.name || `schedule ${scheduleId}`;
  const holder = runMutex.tryAcquire(scheduleId, { trigger: opts.trigger || 'SCHEDULED' });
  if (holder) {
    const msg = `Already running on this server (${INSTANCE}) since `
      + `${new Date(holder.since).toISOString()} (${holder.trigger}) - skipped so the same schedule does not run twice at once`;
    console.log(`[dump-sched] ${label}: skipped (${msg})`);
    await recordSkippedRun(scheduleId, opts, msg);
    return { status: 'SKIPPED' };
  }
  try {
    return await runScheduleOnce(scheduleId, opts);
  } catch (e) {
    const why = explainError(e);
    console.error(`[dump-sched] ${label}: could not start - ${why}`);
    return { status: 'FAILED', error: why };
  } finally {
    runMutex.release(scheduleId);
  }
}

// A RUN row for a run the mutex turned away, so a second click is visible in Recent Activity. The
// parent schedule is not touched: the run in flight owns its displayed status. Best-effort.
async function recordSkippedRun(scheduleId, { trigger = 'SCHEDULED', origin = null, user = null } = {}, msg) {
  try {
    const id = await bk('skipped run id', () => D.nextId(D.SEQ.RUN));
    await D.exec(`INSERT INTO ${D.T.RUN} (ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, STARTED_AT, COMPLETED_AT, DURATION_MS, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT, TRIGGERED_BY, ERROR_MSG)
              VALUES (@id, @sid, @tr, 'SKIPPED', CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 0, @host, @orig, CURRENT_TIMESTAMP(), @user, @err)`, {
      id, sid: scheduleId, tr: trigger, host: INSTANCE,
      orig: origin ? String(origin).slice(0, 150) : null,
      user: user ? String(user).trim().slice(0, 100) : null,
      err: msg,
    });
  } catch (e) { console.warn(`[dump-sched] schedule ${scheduleId}: skipped-run row not written - ${String(e.message).split('\n')[0]}`); }
}

async function runScheduleOnce(scheduleId, { trigger = 'SCHEDULED', viewKind = 'plan', config = null, timeoutMin = null, name = '', origin = null, user = null } = {}) {
  const maxWaitMs = timeoutMin && timeoutMin > 0 ? timeoutMin * 60 * 1000 : MAX_WAIT_MIN * 60 * 1000;
  const label = name || `schedule ${scheduleId}`;

  const pool = null;   // the SQL Server pool is gone; kept only for notifyFailure's old signature
  const t0 = Date.now();
  let jobId = null;    // declared up here: the heartbeat below reads it
  // Born QUEUED, not RUNNING: the dump API caps concurrency, so a fired schedule may wait behind
  // another dump for the better part of an hour. Claiming RUNNING for that whole wait made a queued
  // run indistinguishable from a wedged one (0 files, no timing) and it is simply not true.
  // The id is drawn from the sequence first (Snowflake has no OUTPUT INSERTED).
  // Both statements are retried on a transient error. NEXTVAL: a retry only burns a number. The
  // INSERT: an "ack lost" error may hide a row that DID land, so before each retry the row is read
  // back by its id and the retry is skipped when it is already there - never two rows for one run.
  const runId = await bk(`${label}: run id`, () => D.nextId(D.SEQ.RUN));
  await withRetry(() => D.exec(`INSERT INTO ${D.T.RUN} (ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, STARTED_AT, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT, TRIGGERED_BY)
            VALUES (@id, @sid, @tr, 'QUEUED', CURRENT_TIMESTAMP(), @host, @orig, CURRENT_TIMESTAMP(), @user)`, {
    id: runId, sid: scheduleId, tr: trigger, host: INSTANCE,
    orig: origin ? String(origin).slice(0, 150) : null,
    user: user ? String(user).trim().slice(0, 100) : null,
  }), {
    label: `${label}: run row ${runId}`,
    beforeRetry: async () => !!(await D.one(`SELECT ID FROM ${D.T.RUN} WHERE ID=@id`, { id: runId }).catch(() => null)),
  });

  // "I am still alive" ticker, running for the whole life of this run — queue wait included, since a
  // queued run is just as much this process's responsibility as a running one. The other server reads
  // it to decide whether a foreign RUNNING row is real work or the residue of a process that died
  // (it may not reap its own orphans for days, if it never comes back).
  /* The heartbeat also reads the row back: when someone stopped this run from the OTHER server
     (routes/dumpScheduler.js closes the row, since it cannot reach this process's memory), the
     row is no longer RUNNING/QUEUED and the job is cancelled here, at most HEARTBEAT_MS later. */
  const beat = setInterval(() => {
    D.exec(`UPDATE ${D.T.RUN} SET HEARTBEAT_AT=CURRENT_TIMESTAMP() WHERE ID=@id`, { id: runId })
      .then(() => D.one(`SELECT STATUS FROM ${D.T.RUN} WHERE ID=@id`, { id: runId }))
      .then(r => {
        const st = r?.STATUS;
        if (st && st !== 'RUNNING' && st !== 'QUEUED' && jobId) {
          console.log(`[dump-sched] ${label}: stopped from another server - cancelling ${jobId}`);
          try { dumps.cancel(jobId); } catch (_) { /* already settled */ }
        }
      })
      .catch(() => {});
  }, HEARTBEAT_MS);
  if (beat.unref) beat.unref();          // never hold the event loop open on shutdown

  // ── Cross-instance duplicate guard ──
  // dumps.start()'s own DUP check reads an in-memory signature, so it cannot see the other server.
  // Both instances register cron tasks from the same DUMP_SCHEDULE table, so at 06:30 Monday a
  // developer's running localhost fires every schedule the production box fires — two processes
  // writing the same files into the same folder.
  //
  // INSERT-THEN-CHECK, deliberately: a check before the insert leaves a race where two simultaneous
  // fires both see an empty table and both proceed. Once our row exists, both instances can see each
  // other, and "an OLDER live row from another host wins" resolves it the same way from both sides —
  // exactly one survives, whichever inserted first.
  //
  // Only a FRESH heartbeat blocks us. A dead process's row must not block this schedule forever (it
  // reaps its own orphans only when it boots again), and a NULL heartbeat — a not-yet-updated build
  // on the other server — is treated as non-blocking so this can be deployed one side at a time.
  //
  // "OLDER" IS STARTED_AT, NOT ID. The ID comes from a Snowflake sequence, and a sequence hands each
  // session its own block of numbers - so IDs are NOT in time order across servers. On 24-Nov-2026
  // DataCenter inserted first but drew 13983, DFS inserted 0.14 s later and drew 13894: DataCenter's
  // "ID < mine" check ran before DFS's row existed, DFS's could never match 13983, and BOTH ran
  // (ST-MJ-GEN-CLR twice; the 05:20 day-wise load three times, tripling 23-Nov stock). STARTED_AT is
  // stamped by Snowflake's one clock, with HOST_NAME breaking an exact tie, so both sides agree on the
  // winner. GUARD_SETTLE_MS lets a peer's INSERT that began just before ours commit before we look -
  // without it, a peer that started first but committed after our check would also proceed.
  //
  // FAIL-CLOSED (30-Nov-2026). This query used to end in `.catch(() => null)`, so a Snowflake hiccup
  // read as "no conflict" and BOTH hosts ran. Transient errors are now retried (runGuard.withRetry);
  // if the check still cannot answer, this run does NOT start and is closed FAILED with the reason.
  // FAILED rather than SKIPPED on purpose: SKIPPED means "another server is doing it" and is not
  // mailed, but here nobody knows that - the work may simply not happen, so the creator gets the
  // usual failure mail. Run now UX is unchanged in the normal case: the route already answered
  // { started: true } before this point, and the run log shows the FAILED row like any other.
  await new Promise(r => setTimeout(r, GUARD_SETTLE_MS));
  const guard = await checkOverlap(() => D.one(`SELECT r.STATUS, r.HOST_NAME
               FROM ${D.T.RUN} r
               JOIN ${D.T.RUN} me ON me.ID = @rid
             WHERE r.SCHEDULE_ID=@sid AND r.ID <> @rid AND r.STATUS IN ('RUNNING','QUEUED')
               AND r.HOST_NAME IS NOT NULL AND r.HOST_NAME <> @host
               AND r.HEARTBEAT_AT > DATEADD(MINUTE, -${HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
               AND (r.STARTED_AT < me.STARTED_AT
                    OR (r.STARTED_AT = me.STARTED_AT AND r.HOST_NAME < @host))
             ORDER BY r.STARTED_AT, r.HOST_NAME LIMIT 1`, { sid: scheduleId, rid: runId, host: INSTANCE }),
    { label: `${label}: overlap check` });
  if (guard.error) {
    clearInterval(beat);
    const why = `Not started: the check for the same schedule running on another server failed `
      + `(${explainError(guard.error)}) - skipped rather than risk two servers writing the same files`;
    console.error(`[dump-sched] ${label}: ${why}`);
    await bkSoft(`${label}: run ${runId} FAILED`, () => D.exec(`UPDATE ${D.T.RUN}
                 SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=@dur, ERROR_MSG=@err
               WHERE ID=@id AND STATUS IN ('RUNNING','QUEUED')`, { id: runId, dur: Date.now() - t0, err: why.slice(0, 4000) }));
    await bkSoft(`${label}: schedule status`, () => D.exec(`UPDATE ${D.T.SCHEDULE}
                 SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS='FAILED', LAST_RUN_ID=@rid, LAST_HOST=@host
               WHERE ID=@sid AND (LAST_RUN_ID IS NULL OR LAST_RUN_ID <= @rid)`, { sid: scheduleId, rid: runId, host: INSTANCE }));
    notifyFailure(pool, { scheduleId, runId, label, viewKind, trigger, user, origin, why });   // not awaited; never throws
    return { status: 'FAILED', error: why };
  }
  const conflict = guard.conflict;
  if (conflict) {
    clearInterval(beat);
    const msg = `Already ${String(conflict.STATUS).toLowerCase()} on ${conflict.HOST_NAME} — skipped to avoid two servers writing the same files`;
    console.log(`[dump-sched] ${label}: skipped (${msg})`);
    // The RUN row only. DUMP_SCHEDULE is deliberately left alone: the other host's run owns the
    // schedule's displayed status, and stamping SKIPPED over its RUNNING would be a lie.
    await bkSoft(`${label}: run ${runId} SKIPPED`, () => D.exec(`UPDATE ${D.T.RUN}
                 SET STATUS='SKIPPED', COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=0, ERROR_MSG=@err
               WHERE ID=@id`, { id: runId, err: msg }));
    return { status: 'SKIPPED' };
  }

  // Reflect QUEUED on the parent schedule immediately so the UI shows live status and starts
  // polling (matters most for manual "Run now") — it just says "waiting", not "working".
  // LAST_HOST rides along so the schedules table can say WHERE a busy schedule is busy.
  await bkSoft(`${label}: schedule QUEUED`, () => D.exec(`UPDATE ${D.T.SCHEDULE}
            SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS='QUEUED', LAST_RUN_ID=@rid, LAST_HOST=@host
            WHERE ID=@sid`, { sid: scheduleId, rid: runId, host: INSTANCE }));

  // Both statements are retried on a transient error (each is safe to apply twice: the CASE keeps
  // the first ERROR_MSG, the schedule update is guarded on LAST_RUN_ID). A hiccup here used to be
  // swallowed and leave the row RUNNING until the next restart's reap.
  const finish = async (status, files, errMsg, timing, jobId) => {
    await bkSoft(`${label}: run ${runId} ${status}`, () => D.exec(`UPDATE ${D.T.RUN}
              SET STATUS=@st, COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=@dur, ROWS_SYNCED=@files,
                  TIMING_INFO=@tim, JOB_ID=@job,
                  -- Stopped from the other server: keep its "Stopped by ..." message.
                  ERROR_MSG=CASE WHEN STATUS IN ('RUNNING','QUEUED') THEN @err ELSE ERROR_MSG END
              WHERE ID=@id`, {
      id: runId, st: status, dur: Date.now() - t0, files: files == null ? null : files,
      tim: timing ? String(timing).slice(0, 200) : null, job: jobId || null, err: errMsg || null,
    }));
    // Guarded on LAST_RUN_ID exactly as markRunning is: with two servers on one database, the other
    // one may have claimed this schedule with a NEWER run while ours was finishing. The newest run
    // owns the displayed status, so we must not overwrite it with our terminal state.
    await bkSoft(`${label}: schedule ${status}`, () => D.exec(`UPDATE ${D.T.SCHEDULE}
              SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS=@st, LAST_RUN_ID=@rid, LAST_HOST=@host
              WHERE ID=@sid AND (LAST_RUN_ID IS NULL OR LAST_RUN_ID <= @rid)`,
      { sid: scheduleId, st: status, rid: runId, host: INSTANCE }));
  };

  // The schedule's optional "File name" (config.fileName), else its Name: what every file this run
  // writes is called (see _fileHead in routes/saleplan.js). Stamped right after the starter returns.
  const fileName = String((config && config.fileName) || name || '').trim();
  const startedAt = Date.now();
  try {
    /* RE-RUN SAFETY (for a person deciding whether to press Run now again after a FAILED row - the
       engine itself NEVER retries a job, see runGuard.js):
         safe     - every file dump (plan/gap, monthly_*, store-plan roll-ups, mis_report, inv_report,
                    bin_wise, day_trend, tna, var_po_*, scm_report, alloc_gap, stmj_gap,
                    wk_purchase_plan, gandola_report): files are rewritten / resume-aware, though a
                    re-run writes them again; mis_health_check (read-only);
                    aks_day_ref_load (a MERGE over the window, see morningChain.js)
         check first - the loader procs (aks_open_stock_load, vert_inv_build, month_kpi_load / month_art_kpi_load,
                    mis_day_load, mis_month_stock_load, aks_day_var_ref_load, mis_var_po_load,
                    mis_cc_rebuild): idempotent only if the proc replaces its window - the
                    24-Nov-2026 tripled day-wise stock came from concurrent runs, not a re-run
         not safe - aks_auto_sale_daily and aks_ajay_pipeline (generate -> approve -> Auto PR
                    create downstream documents); anything that mails its output.
       When in doubt treat a kind as "check first". */
    // Both starters share the same contract (return { jobId }, throw .code 'BAD_REQUEST'|'DUP') and
    // the same job store, so everything below this line is identical for either dump kind.
    // The report-style branch covers plan/gap AND monthly_plan/monthly_gap — toDumpOpts emits the
    // month period + kind:'monthly' for the latter, so no separate dispatch is needed here.
    // A MIS report dump goes through dumps.startMis - the same _dumpJobs registry as the two
    // below, so status, cancel and the stall watchdog need no special case for it.
    ({ jobId } = viewKind === 'mis_day_load'
      // Not a dump: runs the two day-wise loader procs. Shares _dumpJobs like the MIS dump does.
      ? dumps.startMisLoad(config)
      : viewKind === 'mis_health_check'
      // Not a dump and not a load: scores the day-wise facts and THROWS when they are short, so
      // this schedule's own run row is the alert. Nothing else here needs a special case for it.
      ? dumps.startMisHealth(config)
      : viewKind === 'mis_month_stock_load'
      // Not a dump: rebuilds Day Wise Trend's month-wise stock for the running month + monthsBack.
      ? dumps.startMonthStockLoad({ monthsBack: config.monthsBack })
      : viewKind === 'aks_day_var_ref_load'
      // Not a dump: Day Variant Art Ref Data (SP_AKS_DAY_VAR_REF_LOAD), yesterday back daysBack days.
      ? dumps.startDayVarRefLoad({ daysBack: config.daysBack, runType: config.runType })
      // The 03:10-04:00 morning chain (dumpScheduler/morningChain.js). Not dumps; no files.
      : viewKind === 'aks_open_stock_load'
      ? dumps.startOpenStockLoad({ waitMinutes: config.waitMinutes })
      : viewKind === 'aks_day_ref_load'
      ? dumps.startDayRefLoad({ daysBack: config.daysBack })
      : viewKind === 'aks_auto_sale_daily'
      ? dumps.startAutoSaleDaily({ waitMinutes: config.waitMinutes })
      : viewKind === 'aks_ajay_pipeline'
      // Not a dump: Auto Sale Plan (Ajay) pipeline - MAJ CAT, the grid levels, Gen-Art Colour, generate only.
      ? dumps.startAjayPipeline({ monthCount: config.monthCount, levels: config.levels })
      : viewKind === 'mis_cc_rebuild'
      // Not a dump: the MIS Command Center's daily build (snapshot + store x variant), retrying
      // while the day's loads have not landed.
      ? dumps.startCcRebuild({ waitMinutes: config.waitMinutes, force: config.force })
      : viewKind === 'mis_var_po_load'
      // Not a dump: the PO Variant Article PO + GRC procs over a rolling `monthsBack` window.
      ? dumps.startVarPoLoad({ months: config.monthsBack ?? config.months })
      : viewKind === 'mis_report'
      /* Two or more reports = ONE workbook laid out by config.sheets (tab order, tab name and
         Raw / Format per report; older configs carry slugs + one format). One report (or a
         schedule saved before multi-select, which carries only `slug`) is the single-file dump. */
      ? (((Array.isArray(config.sheets) && config.sheets.length > 1)
          || (Array.isArray(config.slugs) && config.slugs.length > 1))
          ? dumps.startMisBook(config)
          // levelValues (DIV: LADIES, MENS ...) are the dump's filters: folded into the definition
          // before the split is planned, so only the picked values get files.
          : dumps.startMis({ ...config, slug: config.slug || (config.slugs || [])[0],
                             filters: config.levelValues || null }))
      : viewKind === 'vert_inv_build'
      // Not a dump: rebuilds one as-of date of the Vertical Inventory (Article) slice, no files.
      ? dumps.startVertInvBuild(config)
      : viewKind === 'inv_report'
      /* A saved Inventory Report. `config` carries a DATE RULE ('latest' / 'yesterday') that picks the
         AS-OF day at THIS firing - an inventory report is a snapshot, never a range. Two or more
         reports = ONE workbook laid out by config.sheets, every tab at the same as-of day. */
      ? (((Array.isArray(config.sheets) && config.sheets.length > 1)
          || (Array.isArray(config.slugs) && config.slugs.length > 1))
          ? dumps.startInvBook(config)
          : dumps.startInv({ ...config, slug: config.slug || (config.slugs || [])[0] }))
      : viewKind === 'bin_wise'
      /* The Bin Wise snapshot. `config` is passed through whole and carries NO date - startBin
         leaves it absent so the dump's own probe resolves MAX(PUR_DATE) at this moment, which is
         what makes a nightly bin dump follow the extract instead of freezing on one day. */
      ? dumps.startBin(config)
      : viewKind === 'day_trend'
      /* The Day Wise Sale & Stock Trend workbook. `config` is passed through whole and carries NO
         dates - only `days`, the width of the window. The end of it is resolved by the runner's own
         /params probe at THIS moment, which is what makes a nightly trend follow the loads instead
         of re-writing the same thirty columns for ever. */
      ? dumps.startDayTrend(config)
      : viewKind === 'tna'
      /* The SRM Time-and-Action extract. `config` is passed through whole and carries NO dates at
         all - not even a width. The extract is a snapshot of what is pending, replaced wholesale
         each load, so "now" is the whole table; the runner stamps the files with the extract's own
         load date so two firings between two loads cannot file the same numbers twice. */
      ? dumps.startTna(config)
      : viewKind === 'var_po_pend'
      /* A saved Variant Article PO Pending report. `config` carries NO date: the report's own To
         rule (blank = IST today) is resolved by ml-engine at THIS firing, so CM and the twelve
         delivery-month blocks after it move with the calendar. */
      ? dumps.startVarPoPend(config)
      : viewKind === 'var_po_report'
      // A saved PO Variant report - same config and the same runner as the PO Pending one above.
      ? dumps.startVarPoReport(config)
      : viewKind === 'scm_report'
      /* One of the seven SCM views (db-scripts/387). `config` is passed through whole and carries
         NO dates of any kind: each report's anchor - the latest run, a trailing window ending at
         the view's own MAX(date), or nothing at all - is resolved by ml-engine on this read. A
         stored anchor would be wrong for all three kinds, and differently wrong for each. */
      ? dumps.startScm(config)
      : viewKind === 'alloc_gap'
      /* The 27 allocation GAP workbooks. `config` is passed through whole and normally carries
         NO session: the runner asks ml-engine which ARS run is latest at THIS firing, which is
         what makes a nightly schedule follow the allocation runs rather than re-cutting one
         frozen session for ever. A pinned session is for re-cutting an old run deliberately. */
      ? dumps.startAllocGap(config)
      : viewKind === 'stmj_gap'
      // The ST-MJ GAP dashboard workbook - latest stock day at THIS firing; no dates stored.
      ? dumps.startStMjGap(config)
      : viewKind === 'wk_purchase_plan'
      /* The weekly Purchase Plan, read out of AKS_GOLD. `config` is passed through whole because
         the route already normalised it to exactly the fields the chosen week rule uses: a rolling
         schedule carries `ahead` and NO week list, so the current week is resolved here, on this
         firing, rather than frozen into the schedule when it was created. */
      ? dumps.startPurchasePlan(config)
      : viewKind === 'gandola_report'
      /* Space Plan > Gandola Report (SP Live). `config` is the generic report shape the route
         validated: FY + months, at most one Level, the formats, filters, weekSplit = month-wise. */
      ? dumps.startGandola(config)
      : KPI_LOAD_VIEWS.has(viewKind)
      // Not a dump: no base/levels/formats to translate — just the FY and which calendar month.
      // 'CURRENT' is resolved by the starter at THIS moment, so a daily schedule follows the month.
      ? kpiLoad.start({ fy: config.fy, month: config.calMonth || 'CURRENT',
                        table: KPI_LOAD_TABLE[viewKind] })
      : STORE_PLAN_VIEWS[viewKind]
        ? dumps.startStorePlan(toStorePlanOpts(viewKind, config))
        : dumps.start(toDumpOpts(viewKind, config)));
    // Synchronous with the start above: every starter defers its runner behind a promise, so no
    // file has been named yet. A KPI load (other registry) or a DUP hand-back is simply left alone.
    if (fileName && !KPI_LOAD_VIEWS.has(viewKind)) dumps.setFileName(jobId, fileName, startedAt);
    activeJobs.set(scheduleId, jobId);

    // Publish files-so-far while the dump runs (throttled). Without this a multi-hour run shows a
    // blank Files column until it finishes, which is exactly when you most want to see it moving.
    let lastPub = 0;
    const publish = (j) => {
      if (Date.now() - lastPub < PROGRESS_DB_MS) return;
      lastPub = Date.now();
      D.exec(`UPDATE ${D.T.RUN} SET ROWS_SYNCED=@files, TIMING_INFO=@tim, JOB_ID=@job WHERE ID=@id`,
        { id: runId, files: j.files || 0, tim: j.timing ? String(j.timing).slice(0, 200) : null, job: jobId })
        .catch(() => {});
    };

    // QUEUED → RUNNING, exactly once, the instant the job acquires its concurrency slot.
    // Deliberately NOT folded into `publish`: that is throttled by PROGRESS_DB_MS and only fires on
    // progress, and a dump's first 5-15 min are a Snowflake unload that writes no files — the row
    // would still read QUEUED long after work began, which is the confusion we set out to remove.
    // Guarded on LAST_RUN_ID so a later run that already claimed the schedule is never clobbered.
    const markRunning = () => {
      D.exec(`UPDATE ${D.T.RUN} SET STATUS='RUNNING', JOB_ID=@job WHERE ID=@id`, { id: runId, job: jobId })
        .catch(() => {});
      D.exec(`UPDATE ${D.T.SCHEDULE} SET LAST_STATUS='RUNNING' WHERE ID=@sid AND LAST_RUN_ID=@rid`,
        { sid: scheduleId, rid: runId })
        .catch(() => {});
    };

    const _isKpi = KPI_LOAD_VIEWS.has(viewKind);
    const result = await pollDump(
      jobId,
      _isKpi && timeoutMin == null
        ? (KPI_STALL_MIN_BY_VIEW[viewKind] || KPI_LOAD_STALL_MIN) * 60000
        : maxWaitMs,
      publish, markRunning,
      _isKpi ? kpiLoad.status : dumps.status);
    console.log(`[dump-sched] ${label}: DONE in ${Date.now() - t0}ms files=${result.files}${result.timing ? ` (${result.timing})` : ''}`);
    await finish('DONE', result.files, result.warn, result.timing, jobId);
    return { status: 'DONE', files: result.files };
  } catch (e) {
    // A duplicate level/format signature is not a failure — the identical dump is already running.
    if (e.code === 'DUP') {
      console.log(`[dump-sched] ${label}: skipped (${e.message})`);
      await finish('SKIPPED', null, e.message, null, null);
      return { status: 'SKIPPED' };
    }
    /* THE LAST CHANCE TO SAY SOMETHING USEFUL. This row IS the alert — nobody watches the console —
       so a message of "fetch failed" or "Internal Server Error" makes a failed nightly dump
       indistinguishable from any other. Call sites name their own failures (see _misPost in
       routes/saleplan.js), but an unconverted one, a driver string or a raw errno still arrives
       here bare; explainError classifies those without ever dropping the original text. */
    const why = explainError(e);
    console.error(`[dump-sched] ${label}: FAILED — ${why}`);
    /* A run we give up on must also STOP. The stall watchdog (pollDump) only throws, and the dump
       itself carried on: on 26-Nov-2026 ST-MJ-VAR-ART was marked "Dump stalled" at 500 min with 0
       files, yet its exports kept running on AKS_WH_L for hours more - a FAILED row still paying
       for work nobody would get. Cancel is a no-op for a job that already settled. */
    if (jobId && !KPI_LOAD_VIEWS.has(viewKind)) {
      try { if (dumps.cancel(jobId)) console.log(`[dump-sched] ${label}: cancelled ${jobId} after failure`); }
      catch (_) { /* already settled */ }
    }
    await finish('FAILED', null, why,
                 (KPI_LOAD_VIEWS.has(viewKind) ? kpiLoad.status : dumps.status)(jobId)?.timing || null, jobId);
    notifyFailure(pool, { scheduleId, runId, label, viewKind, trigger, user, origin, why });   // not awaited
    return { status: 'FAILED', error: why };
  } finally {
    clearInterval(beat);
    activeJobs.delete(scheduleId);
  }
}

// Stop the dump currently running for a schedule. Files already written are kept; re-running skips
// them (the dump is resume-aware), so a Stop never causes duplicates.
function stopSchedule(scheduleId) {
  const jobId = activeJobs.get(Number(scheduleId));
  if (!jobId) return false;
  return dumps.cancel(jobId);
}

// ── Cron task lifecycle ───────────────────────────────────────────────────────
function unregister(scheduleId) {
  const task = tasks.get(scheduleId);
  if (task) { try { task.stop(); } catch (_) {} tasks.delete(scheduleId); }
}

// Disable + unregister a schedule (a one-time trigger fired, or the schedule reached its expiry).
// Best-effort; never throws into a cron callback.
async function autoDisable(scheduleId, reason) {
  unregister(scheduleId);
  try {
    await D.exec(`UPDATE ${D.T.SCHEDULE} SET ENABLED=FALSE, UPDATED_AT=CURRENT_TIMESTAMP() WHERE ID=@id`,
      { id: scheduleId });
    console.log(`[dump-sched] schedule ${scheduleId} auto-disabled (${reason})`);
  } catch (e) { console.warn(`[dump-sched] auto-disable ${scheduleId}:`, e.message); }
}

/* True when this instance may fire `schedule` on its cron: RUN_HOST blank = any server. */
function runsHere(schedule) {
  const pin = String(schedule?.RUN_HOST || '').trim().toLowerCase();
  return !pin || pin === INSTANCE.toLowerCase();
}

// row: { ID, NAME, VIEW_KIND, CRON_EXPR, TIMEZONE, ENABLED, CONFIG_JSON, START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, RUN_HOST }
function register(schedule) {
  unregister(schedule.ID);
  if (!schedule.ENABLED) return;
  if (!SCHEDULER_ENABLED || !ownsViewKind(schedule.VIEW_KIND)) return;
  // RUN_HOST (db-scripts/567): pinned to one server - every other instance leaves its cron alone.
  // Compared case-insensitively against INSTANCE, the same name stamped on DUMP_SCHEDULE_RUN.HOST_NAME.
  if (!runsHere(schedule)) return;
  if (!cron.validate(schedule.CRON_EXPR)) {
    console.error(`[dump-sched] invalid cron for schedule ${schedule.ID}: ${schedule.CRON_EXPR}`);
    return;
  }
  let config = null;
  try { config = schedule.CONFIG_JSON ? JSON.parse(schedule.CONFIG_JSON) : null; } catch (_) {}
  const startAt = schedule.START_AT ? new Date(schedule.START_AT) : null;
  const endAt = schedule.END_AT ? new Date(schedule.END_AT) : null;
  const timeoutMin = schedule.TIMEOUT_MIN || null;

  // Already past expiry — don't even register.
  if (endAt && Date.now() > endAt.getTime()) { autoDisable(schedule.ID, 'expired'); return; }

  try {
    const task = cron.schedule(
      schedule.CRON_EXPR,
      () => {
        const now = Date.now();
        if (startAt && now < startAt.getTime()) return;                       // not yet valid
        if (endAt && now > endAt.getTime()) { autoDisable(schedule.ID, 'expired'); return; }
        runSchedule(schedule.ID, {
          trigger: 'SCHEDULED', viewKind: schedule.VIEW_KIND, config, timeoutMin, name: schedule.NAME,
        }).then(() => { if (schedule.RUN_ONCE) autoDisable(schedule.ID, 'one-time'); });
      },
      { timezone: schedule.TIMEZONE || DEFAULT_TZ },
    );
    tasks.set(schedule.ID, task);
  } catch (e) {
    // Bad cron/timezone — never let it abort boot or a CRUD request.
    console.error(`[dump-sched] failed to register schedule ${schedule.ID}: ${e.message}`);
  }
}

// Compute the next N fire times for a cron expression (validation + UI preview).
// Honours an optional validity window: fires before startAt / after endAt are excluded.
function nextRuns(cronExpr, tz = DEFAULT_TZ, n = 5, { startAt = null, endAt = null } = {}) {
  const opts = { tz };
  if (startAt) { const s = new Date(startAt); if (!isNaN(s) && s > new Date()) opts.currentDate = s; }
  if (endAt) { const e = new Date(endAt); if (!isNaN(e)) opts.endDate = e; }
  const it = parseExpression(cronExpr, opts);
  const out = [];
  for (let i = 0; i < n; i++) {
    try { out.push(it.next().toISOString()); }
    catch (_) { break; }   // cron-parser throws past endDate
  }
  return out;
}

// Dump progress lives in an in-memory Map, so a run still marked RUNNING *or QUEUED* at boot was
// interrupted by a restart — but ONLY if THIS process was the one running it. Also prunes history so
// the table stays bounded.
//
// SCOPED TO HOST_NAME=@host. The database is shared by the production server and any developer's
// localhost, so the old unscoped reap was cross-instance friendly fire: starting the service on a
// laptop instantly marked every dump the production box was 40 minutes into as
// FAILED / "Interrupted by service restart", while the dump itself carried on writing files with
// nothing left watching it. Each instance now reaps only its own orphans; another host's live rows
// are left exactly as they are. HOST_NAME IS NULL is included because those are pre-migration rows,
// which by definition predate every currently running process.
//
// QUEUED must be in the net: the waiter queue is in-memory too, so a restart annihilates it just as
// thoroughly as a running job. Reaping only RUNNING would leave the row QUEUED forever — nothing
// alive to advance it, the UI polling a status that can never change, and the schedule looking busy
// so the next fire reads as a duplicate.
//
// The parent-schedule update is keyed off the run IDs we actually reaped (not LAST_STATUS), so a
// schedule whose latest run belongs to the OTHER host keeps its true RUNNING/QUEUED badge.
async function reapOrphanRuns() {
  try {
    /* No OUTPUT…INTO in Snowflake: pick the ids first, then update exactly those, in one
       transaction so a run that starts in between is never caught by the second statement. */
    const n = await D.transaction(async (tx) => {
      const ids = (await tx.query(`SELECT ID FROM ${D.T.RUN}
         WHERE STATUS IN ('RUNNING','QUEUED') AND (HOST_NAME = @host OR HOST_NAME IS NULL)
           AND SCHEDULE_ID IN (SELECT ID FROM ${D.T.SCHEDULE} WHERE ${ownedKindSql()})`,
        { host: INSTANCE })).map(r => Number(r.ID));
      if (!ids.length) return 0;
      const list = ids.join(', ');   // numbers from our own SELECT — safe to inline
      await tx.exec(`UPDATE ${D.T.RUN}
          SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(),
              ERROR_MSG='Interrupted by service restart on ' || @host
        WHERE ID IN (${list})`, { host: INSTANCE });
      await tx.exec(`UPDATE ${D.T.SCHEDULE} SET LAST_STATUS='FAILED' WHERE LAST_RUN_ID IN (${list})`);
      return ids.length;
    });
    if (n > 0) console.log(`[dump-sched] reaped ${n} interrupted run(s) for ${INSTANCE}`);
  } catch (e) { console.warn('[dump-sched] reap orphans:', e.message); }

  try {
    const n = await D.exec(
      `DELETE FROM ${D.T.RUN} WHERE STARTED_AT < DATEADD(DAY, -90, CURRENT_TIMESTAMP())`);
    if (n > 0) console.log(`[dump-sched] pruned ${n} run(s) older than 90 days`);
  } catch (e) { console.warn('[dump-sched] prune runs:', e.message); }

  // The failure-mail log (db-scripts/409) keeps the same 90 days as the runs it describes.
  try {
    await D.exec(`DELETE FROM ${D.T.MAIL} WHERE CREATED_AT < DATEADD(DAY, -90, CURRENT_TIMESTAMP())`);
  } catch (e) { console.warn('[dump-sched] prune mail log:', e.message); }
}

// On-disk twin of reapOrphanRuns. ml-engine COPY-unloads each D-Report dump into
// <DUMP_UNLOAD_DIR || os.tmpdir()>/sf_gandola_unload/<job_id>/<level> (see sf_gandola.py
// _ensure_unload_dir) and Node deletes that per-job dir once it has built the .xlsx files. A crash
// or a kill mid-unload leaves nobody to delete it, so the dirs pile up — 17 orphans / 26.8 GB were
// measured on a volume with 17 GB free. Sweep them at boot.
//
// ALL of them, unconditionally — no age cutoff. _dumpJobs is empty at boot, so by definition every
// staging dir on disk is orphaned.
//
// This one stays UNSCOPED by host, and correctly so: staging lives under %TEMP% (or DUMP_UNLOAD_DIR),
// which is local to the machine, so "every dump_* dir on MY disk at MY boot" really is my own
// garbage — unlike DUMP_SCHEDULE_RUN, which is shared with the other server and therefore reaped
// per-host. The one configuration that would break it is pointing DUMP_UNLOAD_DIR at a share that
// two servers both stage into; don't, or a boot here will delete an in-flight unload there.
// An age cutoff is actively WRONG here, and cost us: with a 12 h rule, a dir orphaned by a restart
// minutes earlier survived, so each restart stranded another ~10 GB. Two restarts on 2026-07-28
// filled C: and a MAJCAT dump died 58 min in with `ENOSPC: no space left on device`.
// Best-effort only — a failed sweep must never block boot.
//
// BOTH staging roots are swept: ml-engine keeps the D-Monthly unload in its own root
// (sf_monthly.py _ensure_unload_dir → <DUMP_UNLOAD_DIR>/monthly, or %TEMP%/sf_monthly_unload) so a
// month dump can never land in a week dump's directory. That also means the weekly sweep alone would
// never reach it — the 'monthly' subdir does not match the dump_* filter, and %TEMP%/sf_monthly_unload
// is a different tree entirely — leaving monthly orphans to accumulate exactly as the weekly ones did.
function sweepStaleStaging() {
  for (const base of [
    process.env.DUMP_UNLOAD_DIR || path.join(os.tmpdir(), 'sf_gandola_unload'),
    process.env.DUMP_UNLOAD_DIR
      ? path.join(process.env.DUMP_UNLOAD_DIR, 'monthly')
      : path.join(os.tmpdir(), 'sf_monthly_unload'),
  ]) sweepStagingRoot(base);
}
function sweepStagingRoot(base) {
  try {
    if (!fs.existsSync(base)) return;                      // nothing staged yet — normal, stay quiet
    let n = 0;
    let bytes = 0;
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      // Directories named dump_* ONLY. The base dir itself is never removed, and anything else a
      // human or another tool parked in there is left alone.
      if (!ent.isDirectory() || !ent.name.startsWith('dump_')) continue;
      const p = path.join(base, ent.name);
      try {
        bytes += dirSize(p);
        fs.rmSync(p, { recursive: true, force: true });
        n++;
      } catch (_) { /* vanished / locked — skip it, the next boot will retry */ }
    }
    if (n > 0) {
      console.log(`[dump-sched] swept ${n} orphaned staging dir(s) (${(bytes / 1e9).toFixed(1)} GB) from ${base}`);
    }
  } catch (e) { console.warn(`[dump-sched] sweep staging (${base}):`, e.message); }
}

// Recursive byte total, for the sweep's reclaimed-space line only. Errors count as 0 rather than
// aborting a delete we have already decided on.
function dirSize(p) {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      const c = path.join(p, ent.name);
      if (ent.isDirectory()) total += dirSize(c);
      else { try { total += fs.statSync(c).size; } catch (_) {} }
    }
  } catch (_) {}
  return total;
}

// MISSED RUNS ARE NOT CAUGHT UP. node-cron only fires while the process is up; a fire that falls in
// a restart window (or while this host is down) is simply lost - there is no "last fired" bookmark
// and nothing at boot compares CRON_EXPR with LAST_RUN_AT. Deliberately not built here: this app runs
// with DUMP_SCHEDULER_ENABLED=0 permanently (README, "MIS stays in Sale Plan too"), so Sale Plan
// fires every cron and this instance only executes Run now. Catch-up, if ever wanted, belongs in the
// app that owns the crons, and must respect the RE-RUN SAFETY notes in runScheduleOnce.
async function initDumpScheduler() {
  // Crons off (DUMP_SCHEDULER_ENABLED=0): the other app still owns these schedules, so leave its runs
  // and staging alone - reaping or sweeping here could kill a dump it is writing right now.
  if (SCHEDULER_ENABLED) {
    await reapOrphanRuns();
    sweepStaleStaging();
  }   // sync + self-contained try/catch: cannot throw or delay registration
  const rows = await D.query(
    `SELECT ID, NAME, VIEW_KIND, CRON_EXPR, TIMEZONE, ENABLED, CONFIG_JSON, START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, RUN_HOST
     FROM ${D.T.SCHEDULE} WHERE ENABLED = TRUE`);
  for (const s of rows) register(s);
  console.log(`[dump-sched] ${APP_MODULE} app: ${tasks.size} of ${rows.length} enabled schedule(s) registered as host "${INSTANCE}"`
    + (SCHEDULER_ENABLED ? '' : ' (DUMP_SCHEDULER_ENABLED=0 - crons off, Run now still works)'));
}

// True when this process is the one that started `row` — i.e. its in-memory job is reachable here.
// Legacy rows (HOST_NAME NULL) are treated as ours so nothing regresses on a not-yet-migrated DB.
function ownsRun(row) {
  return !row?.HOST_NAME || row.HOST_NAME === INSTANCE;
}

module.exports = {
  initDumpScheduler, register, unregister, runSchedule, stopSchedule, nextRuns,
  instanceId: INSTANCE, ownsRun, HEARTBEAT_STALE_MIN,
  notifyFailure,   // exported for the smoke test only; the engine calls it from runSchedule
};
