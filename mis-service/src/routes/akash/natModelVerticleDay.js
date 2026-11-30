'use strict';
/* ============================================================================
   akash/natModelVerticleDay.js — NAT MODEL : THE DAY-GRAIN VERTICLE SNAPSHOT
   ----------------------------------------------------------------------------
   ONE BUTTON AND ONE TABLE. Fetch copies V2RETAIL.SILVER.VW_ST_MJ_VERTICLE_DAY_18M
   — another team's view over the day-grain sale/stock fact — into the module's
   own AKS_SILVER.SLV_ST_MJ_VERTICLE_DAY_18M, emptying it first. The grid below
   the button reads the TABLE, never the view.

   ══ WHY A SNAPSHOT AT ALL ══
   The source is a VIEW, so every read re-runs the derivation underneath it.
   MEASURED on AKS_WH_XS, 2026-09-17: a bare COUNT(*) over the view took 103
   SECONDS. This page pages through the data, filters it and offers per-column
   value lists, and each of those against the view would inherit that floor —
   a single grid page would take longer than the whole load does amortised.
   Against the table the same reads are milliseconds.

   THE SOURCE, MEASURED THE SAME DAY:
       30,231,213 rows | DT 2025-04-01 .. 2026-09-16 | 533 days
       421 stores · 1,182 maj-cats
       (DT, ST_CD, MAJ_CAT) UNIQUE — zero duplicate groups
       STK_Q / STK_V NULL on 7,126,001 rows (23.6%)

   ══ WHY TRUNCATE + INSERT, INSIDE ONE TRANSACTION ══
   TRUNCATE, not DELETE: the whole point of the button is "replace the snapshot",
   and an 18-month rolling window means yesterday's oldest day is not in today's
   source — a MERGE or an append would leave it behind forever, and the table
   would slowly stop being a copy of anything.

   TRUNCATE, not CREATE OR REPLACE ... AS SELECT: CTAS replaces the OBJECT. It
   drops the grants and the clustering key, and for the span of the statement the
   table does not exist, so a reader mid-load gets "object does not exist" rather
   than old rows.

   IN ONE TRANSACTION, because the two statements are one operation. Snowflake's
   TRUNCATE is transactional, so a reader sees either the whole previous snapshot
   or the whole new one, and an INSERT that fails half way rolls back to the
   snapshot that was already there. WITHOUT this, a failed load leaves an EMPTY
   table — the page would report "0 rows" and every downstream read would quietly
   return nothing, which is the worst available outcome for a table whose only
   job is to hold a copy.

   ══ WHY IT IS A BACKGROUND JOB AND NOT A REQUEST THAT WAITS ══
   30M rows is 48.7 MINUTES on the XS warehouse — measured end to end 2026-09-17,
   30,230,581 rows in 2,922,107 ms. The POST writes a
   RUNNING row, hands back a job id and returns; the page polls. Same shape and
   the same one-hour eviction as the Auto Sale KPI build (autoSale.js), and the
   same reason: the in-memory registry is only the poll handle, the durable
   record is the log TABLE.

   THE 409 GUARD READS THE LOG TABLE, not the in-memory map, so it survives a
   service restart. Two concurrent loads would both truncate and both insert into
   the same table, and the loser's rows would land in a table the winner had
   already emptied.

   ══ PERMISSION ══
   aks_state_ssn:view, the one coarse code every NAT Model leaf reads
   (natModelRun.js:60, db-scripts/322). The Studio's own /run endpoint already
   performs a WRITE under it, so Fetch is not a wider grant than the button next
   to it. A new :manage code would be UNSEEDED, which locks everyone out rather
   than protecting anything — see the RBAC note in db-scripts/380.
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM = requirePermission('aks_state_ssn:view');

/* ── Objects ────────────────────────────────────────────────────────────────
   SOURCE MOVED 2026-09-24 (db-scripts/398) from another team's
   V2RETAIL.SILVER.VW_ST_MJ_VERTICLE_DAY_18M to the module's own view, built
   straight off the facts: sale = BRONZE.VBRP, stock = BRONZE.ET_STOCK_DATA,
   stores = AKS_SILVER.SLV_MIS_STORE_MASTER, MAJ_CAT = SILVER.VW_PRODUCT_MASTER.
   The old view read sale from BRONZE.DAY_WISE_ST_VAR_SALE, which holds ONE store
   (HA10) in seven of the eighteen months — the snapshot carried ~Rs 1 Cr of sale
   in Apr-Jun-25 and Oct-25..Jan-26 against ~Rs 200-320 Cr real. Same eight
   columns and types, so nothing below changes. The header's measurements are the
   OLD source's; the new one is 40.95M rows / 429 stores / 1,184 maj-cats
   (2026-09-24) and a full scan of it takes ~2 minutes. */
const SRC_VIEW = `${sf.SCHEMA.SILVER}.V_AKS_ST_MJ_VERTICLE_DAY_18M`;
const T_SNAP   = `${sf.SCHEMA.SILVER}.SLV_ST_MJ_VERTICLE_DAY_18M`;
const T_LOG    = `${sf.SCHEMA.OPS}.NAT_VERTICLE_DAY_LOAD_LOG`;

/* The source's eight columns, in the view's own order (DESCRIBE VIEW,
   2026-09-17). Named explicitly rather than SELECT * so that a column ADDED
   upstream cannot break the INSERT by arriving in a position the target has no
   slot for — the load keeps working and the new column is a deliberate edit
   here plus an ALTER on the table. */
/* STK_SRC added 2026-09-24 (db-scripts/399): 'ACTUAL' = an ET_STOCK_DATA reading that
   day, 'DERIVED' = rebuilt back from the next reading minus BRONZE.MATDOC movements. */
const SRC_COLS = ['DT', 'ST_CD', 'MAJ_CAT', 'SALE_Q', 'SALE_V', 'GM_V', 'STK_Q', 'STK_V', 'STK_SRC'];
/* LOADED_AT is the module's own stamp, not the source's — see db-scripts/380. */
const GRID_COLS = [...SRC_COLS, 'LOADED_AT'];
const NUMERIC   = new Set(['SALE_Q', 'SALE_V', 'GM_V', 'STK_Q', 'STK_V']);

/* IST, stamped by the warehouse rather than by this process, so the number on
   the page does not depend on where the service happens to run. Same expression
   the rest of the module uses. */
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";

/* The load is TENS OF MINUTES of warehouse time, so the session's statement
   timeout has to be raised for it — the account default would kill the INSERT
   mid-flight and the page would report a failure that is really a clock.

   MEASURED end to end 2026-09-17 on AKS_WH_XS: 30,230,581 rows in 2,922,107 ms
   — 48.7 MINUTES. FOUR HOURS, not the one hour this first carried, because one
   hour is 1.2x the measured load and the source grows: an eighteen-month window
   that gains a store or a category takes longer, and the failure mode of a tight
   timeout is a rolled-back load that looks like a defect. Four hours is ~5x
   headroom and still bounded, so a genuinely stuck statement is not immortal.

   THE REAL FIX IS A BIGGER WAREHOUSE. This is a single INSERT ... SELECT, which
   scales almost linearly with warehouse size: on a SMALL it would be ~25 minutes,
   on a MEDIUM ~12, for the same credits — the work is the same, spread wider. The
   module runs everything on AKS_WH_XS today and changing that is an account-level
   decision, not this page's to make, so it is recorded here rather than done
   quietly. Point the load at a bigger warehouse by passing { warehouse: ... } to
   sf.transaction below; nothing else has to change. */
const LOAD_TIMEOUT_S = 4 * 3600;

/* THE LOAD RUNS ON AKS_WH_L. Since 399 the source also rebuilds day-wise stock from
   BRONZE.MATDOC (1.4B rows), and AKS_WH_XS now carries a WAREHOUSE-level
   STATEMENT_TIMEOUT of 300 s (checked 2026-09-24) — the lower of warehouse and
   session wins, so LOAD_TIMEOUT_S above cannot lift it there. AKS_WH_L is Small
   with a 7,200 s cap, the module's load warehouse (articlePlan.js LOAD_WH). */
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

const DISTINCT_CAP = 1000;
const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const nullsFor = dir => (dir === 'DESC' ? 'NULLS LAST' : 'NULLS FIRST');
const numOrNull = v => (v == null ? null : Number(v));

function parseFilters(raw) {
  let f = {};
  try { if (raw) f = JSON.parse(raw) || {}; } catch { f = {}; }
  return (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
}

/* ══════════════════════════════════════════════════════════════════════════
   THE LOAD
   ══════════════════════════════════════════════════════════════════════════ */

/* In-memory poll handles, evicted after an hour. A restart loses the handle,
   never the run — /logs reads the table. */
const jobs = new Map();
const evict = jobId => setTimeout(() => jobs.delete(jobId), 60 * 60 * 1000).unref?.();

/* ── LIVENESS IS A HEARTBEAT, NOT A STOPWATCH ───────────────────────────────
   MEASURED FAILURE, 2026-09-18: run 1789709735218 showed RUNNING for four hours
   and was never running. Snowflake's QUERY_HISTORY for 11:00-15:00 IST holds no
   TRUNCATE, no INSERT and no ALTER SESSION for this table — the load's first
   three statements were never submitted — and nothing was executing on the
   warehouse. The planning-service process had been restarted at 15:03 against a
   run started at 11:01.

   THE ROW COULD NOT CLEAR ITSELF. The load lives in this process (setImmediate +
   the `jobs` map) and only this process writes DONE or FAILED. Kill it — nodemon
   reacting to a saved file, a crash, a sleeping laptop — and the row is orphaned
   at RUNNING with nobody left to close it. The 409 guard then reads that row and
   refuses every future Fetch, so ONE killed run disabled the button for the rest
   of the day.

   Elapsed time cannot tell a dead run from a slow one: the load legitimately runs
   for 48.7 minutes, so any threshold short enough to be useful is short enough to
   shoot a live load in the head. A HEARTBEAT can: a live job stamps the row every
   minute, so "has anything touched this recently" is answerable in seconds and is
   true of a slow load and false of a dead one.

   THREE GUARDS, because they fail in different ways:
     · the boot sweep below — covers the common cause (a restart) with no wait
     · this heartbeat — covers a process that stays up while its job is wedged
     · the elapsed-time backstop — covers a job that dies between writing the
       RUNNING row and its first heartbeat, when HEARTBEAT_AT is still NULL
   ------------------------------------------------------------------------- */
const HEARTBEAT_MS    = 60 * 1000;
/* Five missed beats. Generous on purpose: a beat is one small UPDATE that can
   queue behind the load's own statement on a busy warehouse, and killing a live
   load over a late write is far worse than waiting another two minutes. */
const HEARTBEAT_DEAD_S = 5 * 60;

/** The RUN_ID of a load still in flight, or null — dead rows are closed first. */
async function runningRunId() {
  await closeDeadRuns();
  const row = await sf.queryOne(
    `SELECT RUN_ID FROM ${T_LOG} WHERE STATUS = 'RUNNING' ORDER BY RUN_ID DESC LIMIT 1`);
  return row ? Number(row.RUN_ID) : null;
}

/* A RUNNING row nothing is tending any more. NVL(HEARTBEAT_AT, STARTED_AT) is
   what makes this safe to apply to rows written before db-scripts/381 added the
   column, and to the seconds between the RUNNING insert and the first beat:
   a row with no heartbeat yet is judged on its start time against the much
   longer elapsed-time backstop instead. */
async function closeDeadRuns() {
  await sf.query(
    `UPDATE ${T_LOG}
        SET STATUS = 'FAILED',
            ERROR_MSG = NVL(ERROR_MSG,
              'Abandoned — no heartbeat for over ${Math.round(HEARTBEAT_DEAD_S / 60)} minutes. '
              || 'The service process running this load stopped; the load did not finish.'),
            COMPLETED_AT = ${NOW_IST}
      WHERE STATUS = 'RUNNING'
        AND HEARTBEAT_AT IS NOT NULL
        AND TIMESTAMPDIFF('second', HEARTBEAT_AT, ${NOW_IST}) > ${HEARTBEAT_DEAD_S}`)
    .catch(e => console.error('[aks-nat-verticle] heartbeat sweep failed:', e.message));
}

/* ── THE BOOT SWEEP ──────────────────────────────────────────────────────────
   A load cannot survive a restart, by construction: it is a setImmediate in this
   process holding one pooled connection. So on startup, every RUNNING row is by
   definition abandoned — there is no case where one is legitimately still going,
   and nothing to wait for before saying so. This is what makes the page usable
   again the moment the service comes back, rather than at the end of a timeout.

   Fire and forget, and failures are logged rather than thrown: the warehouse
   being unreachable at boot must not stop the service from starting. The worst
   case is the sweep not running, which the heartbeat then catches anyway. */
(async () => {
  try {
    const n = await sf.query(
      `UPDATE ${T_LOG}
          SET STATUS = 'FAILED',
              ERROR_MSG = NVL(ERROR_MSG,
                'Abandoned — the service restarted while this load was running. '
                || 'A load runs inside the API process and does not survive a restart.'),
              COMPLETED_AT = ${NOW_IST}
        WHERE STATUS = 'RUNNING'`);
    const rows = Number(n?.[0]?.['number of rows updated'] || 0);
    if (rows) console.log(`[aks-nat-verticle] boot sweep closed ${rows} abandoned run(s)`);
  } catch (e) {
    console.error('[aks-nat-verticle] boot sweep failed:', e.message);
  }
})();

/* A RUNNING row whose process died — a service restart mid-load, or a
   warehouse-side kill — would block every future Fetch with a 409 about a run
   that is not running. Anything older than the statement timeout cannot still be
   in flight, so it is closed as FAILED rather than believed.

   The window is the load timeout PLUS a margin, not something shorter: a load
   that is genuinely slow must never be declared dead while its INSERT is still
   writing, because the "cleanup" would clear the guard and let a second load
   start against the same table. */
/* THE BACKSTOP, and it is now only a backstop. It covers the one gap the other
   two guards leave: a run killed in the seconds between its RUNNING row and its
   first heartbeat, in a process that then never restarts. Still derived from the
   statement timeout, because that remains the bound on a load that is genuinely
   still writing — this threshold must never be short enough to kill one. */
const STALE_MS = (LOAD_TIMEOUT_S + 600) * 1000;
async function closeStaleRuns() {
  await sf.query(
    `UPDATE ${T_LOG}
        SET STATUS = 'FAILED',
            ERROR_MSG = 'Abandoned — no completion recorded; closed by the next Fetch.',
            COMPLETED_AT = ${NOW_IST}
      WHERE STATUS = 'RUNNING' AND RUN_ID < @cutoff`,
    { cutoff: Date.now() - STALE_MS });
}

router.post('/verticle-day/fetch', PERM, asyncHandler(async (req, res) => {
  await closeStaleRuns();
  const running = await runningRunId();
  if (running) {
    return res.status(409).json({
      error: `A fetch is already running (run ${running}). Wait for it to finish.`,
      runId: running,
    });
  }

  const runId = Date.now();
  const by    = actor(req);

  await sf.query(
    `INSERT INTO ${T_LOG} (RUN_ID, STATUS, SOURCE_VIEW, STARTED_AT, CREATED_BY)
     VALUES (@run, 'RUNNING', @src, ${NOW_IST}, @by)`,
    { run: runId, src: SRC_VIEW, by });

  const jobId = `aksnatverticle_${runId}`;
  jobs.set(jobId, { status: 'running', runId, rowsLoaded: 0, sourceRows: null, error: null, result: null });
  res.json({ jobId, runId, source: SRC_VIEW, target: T_SNAP });

  setImmediate(async () => {
    const job = jobs.get(jobId);
    const t0  = Date.now();
    /* THE BEAT. A separate connection from the one the transaction holds — it has
       to be, since that one is busy inside an INSERT for the better part of an
       hour — which is also what makes it a real liveness signal rather than a
       timer: it only keeps beating while this process is alive and able to reach
       Snowflake. .unref() so a beat in flight cannot hold the process open.
       A failed beat is ignored: one missed write is not a dead load, and the
       sweep allows five. */
    const beat = setInterval(() => {
      sf.query(`UPDATE ${T_LOG} SET HEARTBEAT_AT = ${NOW_IST} WHERE RUN_ID = @run`, { run: runId })
        .catch(() => {});
    }, HEARTBEAT_MS);
    beat.unref?.();
    try {
      /* Stamped once up front as well, so the row is never judged on STARTED_AT
         for a whole minute while the first interval is still pending. */
      await sf.query(`UPDATE ${T_LOG} SET HEARTBEAT_AT = ${NOW_IST} WHERE RUN_ID = @run`,
        { run: runId }).catch(() => {});
      /* TRUNCATE + INSERT as ONE transaction — see the header. The statement
         timeout is raised on this connection for the duration and unset again
         afterwards; pooled connections are reused, so leaving it raised would
         quietly apply an hour-long timeout to whatever ran next. */
      await sf.transaction(async (run) => {
        await run(`ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = ${LOAD_TIMEOUT_S}`);
        try {
          await run(`TRUNCATE TABLE ${T_SNAP}`);
          await run(`
            INSERT INTO ${T_SNAP} (${SRC_COLS.join(', ')}, LOADED_AT)
            SELECT ${SRC_COLS.join(', ')}, ${NOW_IST}
              FROM ${SRC_VIEW}`);
        } finally {
          await run('ALTER SESSION UNSET STATEMENT_TIMEOUT_IN_SECONDS').catch(() => {});
        }
      }, { warehouse: LOAD_WH });

      /* Counted AFTER the commit, off the TABLE. The insert's own reported count
         would be the same number from a source that may have moved since; this
         is what the page will actually show, and SOURCE_ROWS beside it is what
         the view held when it was read. */
      const stat = await sf.queryOne(`
        SELECT COUNT(*) AS N, MIN(DT) AS D1, MAX(DT) AS D2 FROM ${T_SNAP}`);
      const rows = Number(stat?.N || 0);
      const ms   = Date.now() - t0;

      job.status     = 'completed';
      job.rowsLoaded = rows;
      job.result     = { runId, rowsLoaded: rows, minDt: stat?.D1 || null, maxDt: stat?.D2 || null, durationMs: ms };

      await sf.query(
        `UPDATE ${T_LOG}
            SET STATUS = 'DONE', ROWS_LOADED = @rows, SOURCE_ROWS = @rows,
                MIN_DT = @d1, MAX_DT = @d2, DURATION_MS = @ms, COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = @run`,
        { rows, d1: stat?.D1 || null, d2: stat?.D2 || null, ms, run: runId });
      console.log(`[aks-nat-verticle] fetch run=${runId} DONE in ${ms}ms rows=${rows}`);
    } catch (e) {
      job.status = 'failed';
      job.error  = e.message;
      console.error('[aks-nat-verticle] fetch FAILED:', e.message);
      await sf.query(
        `UPDATE ${T_LOG}
            SET STATUS = 'FAILED', ERROR_MSG = @err, DURATION_MS = @ms, COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = @run`,
        { err: String(e.message).slice(0, 4000), ms: Date.now() - t0, run: runId }).catch(() => {});
    } finally {
      /* Stopped on BOTH paths. A beat still running after the load finished would
         keep a completed run looking alive to the sweep, and worse, would keep
         writing to a row the next run has already replaced. */
      clearInterval(beat);
    }
    evict(jobId);
  });
}));

router.get('/verticle-day/fetch/status/:jobId', PERM, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json(job);

  /* The handle is gone — evicted after an hour, or lost to a restart — but the
     run is not. Falling back to the log means a page left open over lunch
     reports "done, 30,231,213 rows" instead of "job not found", which reads as
     a failure when nothing failed. The job id carries its RUN_ID. */
  const runId = Number(String(req.params.jobId).split('_').pop());
  if (!Number.isFinite(runId)) return res.status(404).json({ error: 'Job not found' });
  const row = await sf.queryOne(
    `SELECT STATUS, ROWS_LOADED, ERROR_MSG, DURATION_MS, MIN_DT, MAX_DT
       FROM ${T_LOG} WHERE RUN_ID = @run`, { run: runId });
  if (!row) return res.status(404).json({ error: 'Job not found' });
  res.json({
    status: row.STATUS === 'DONE' ? 'completed' : row.STATUS === 'FAILED' ? 'failed' : 'running',
    runId,
    rowsLoaded: numOrNull(row.ROWS_LOADED) || 0,
    error: row.ERROR_MSG || null,
    result: row.STATUS === 'DONE'
      ? { runId, rowsLoaded: numOrNull(row.ROWS_LOADED) || 0, minDt: row.MIN_DT, maxDt: row.MAX_DT, durationMs: numOrNull(row.DURATION_MS) }
      : null,
    fromLog: true,
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   WHAT THE TABLE HOLDS
   ══════════════════════════════════════════════════════════════════════════ */

/* One read of the snapshot plus the last load's row from the log. The counts are
   over a 30M-row TABLE, where COUNT(*) is metadata and the two COUNT(DISTINCT)s
   are a cheap scan of two columns — the same three numbers off the VIEW took 103
   seconds, which is the whole argument for this page.

   IT DOES NOT TOUCH THE SOURCE VIEW. "How many rows does the source have right
   now" is a question worth two minutes of warehouse time, and nobody asked it by
   opening a page. The comparison that matters — source against target — is
   recorded per load in the log instead. */
router.get('/verticle-day/info', PERM, asyncHandler(async (_req, res) => {
  const [stat, last, running] = await Promise.all([
    sf.queryOne(`
      SELECT COUNT(*) AS TOTAL_ROWS, COUNT(DISTINCT ST_CD) AS STORE_COUNT,
             COUNT(DISTINCT MAJ_CAT) AS MAJ_CAT_COUNT,
             MIN(DT) AS MIN_DT, MAX(DT) AS MAX_DT, MAX(LOADED_AT) AS LAST_LOADED
        FROM ${T_SNAP}`, {}, { timeout: 300 }),
    sf.queryOne(`
      SELECT RUN_ID, STATUS, ROWS_LOADED, DURATION_MS, ERROR_MSG, STARTED_AT, COMPLETED_AT, CREATED_BY
        FROM ${T_LOG} ORDER BY RUN_ID DESC LIMIT 1`),
    runningRunId(),
  ]);
  res.json({
    source: SRC_VIEW,
    target: T_SNAP,
    total_rows:    Number(stat?.TOTAL_ROWS || 0),
    store_count:   Number(stat?.STORE_COUNT || 0),
    maj_cat_count: Number(stat?.MAJ_CAT_COUNT || 0),
    min_dt:        stat?.MIN_DT || null,
    max_dt:        stat?.MAX_DT || null,
    last_loaded:   stat?.LAST_LOADED || null,
    running_run_id: running,
    last_run: last ? {
      run_id:       Number(last.RUN_ID),
      status:       last.STATUS,
      rows_loaded:  numOrNull(last.ROWS_LOADED),
      duration_ms:  numOrNull(last.DURATION_MS),
      error:        last.ERROR_MSG || null,
      started_at:   last.STARTED_AT,
      completed_at: last.COMPLETED_AT,
      created_by:   last.CREATED_BY,
    } : null,
  });
}));

router.get('/verticle-day/logs', PERM, asyncHandler(async (_req, res) => {
  const rows = await sf.query(`
    SELECT RUN_ID, STATUS, ROWS_LOADED, MIN_DT, MAX_DT, DURATION_MS, ERROR_MSG,
           STARTED_AT, COMPLETED_AT, CREATED_BY
      FROM ${T_LOG} ORDER BY RUN_ID DESC LIMIT 100`);
  res.json(rows.map(r => ({
    ...r,
    RUN_ID:      Number(r.RUN_ID),
    ROWS_LOADED: numOrNull(r.ROWS_LOADED),
    DURATION_MS: numOrNull(r.DURATION_MS),
  })));
}));

/* ══════════════════════════════════════════════════════════════════════════
   THE GRID — server-side page / search / sort / column filters
   ══════════════════════════════════════════════════════════════════════════ */

/* WHY EVERY PART OF IT IS SERVER-SIDE. 30 million rows: the page holds 100 of
   them, so a client-side column filter could only ever offer the values on the
   current page and could only filter within it — the trap already paid for on
   the LYSP grid, where the FY dropdown showed two fiscal years out of the
   table's full set.

   THE COLUMN LIST IS THE ONLY WHITELIST. `sort`, the filter keys and the select
   list are all checked against GRID_COLS and then quoted; nothing a caller sends
   reaches the SQL as an identifier. Values are bound where the shape allows and
   escaped where it does not (an IN list of unknown arity), which is the same
   rule the Auto Sale grids follow. */
/* ── THE GRID'S WHERE CLAUSE, BUILT ONCE FOR BOTH READERS ────────────────────
   The page grid and the export have to agree about what the filter MEANS, and
   the only way to guarantee that is one function. Written out separately, the
   export would drift the first time a filter was added here — and an export that
   quietly disagrees with the grid it was launched from is worse than no export,
   because the number on screen is the one the operator will defend.

   THE WHITELIST AND THE ESCAPING ARE UNCHANGED, just moved: every identifier is
   checked against GRID_COLS and quoted, values are escaped where an IN list of
   unknown arity rules out a bind. */
function buildGridWhere(query) {
  const allowed = new Set(GRID_COLS);
  const search  = (query.search || '').trim();
  const filters = parseFilters(query.filters);

  const clauses = [];
  /* The date window is a first-class filter rather than one of the column
     filters: it is the one narrowing that makes a 30M-row table cheap to read,
     and the clustering key (ST_CD, DT) is built for it. Both ends optional. */
  const from = String(query.from || '').trim();
  const to   = String(query.to || '').trim();
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
  if (isDate(from)) clauses.push(`DT >= '${from}'`);
  if (isDate(to))   clauses.push(`DT <= '${to}'`);

  if (search) {
    /* Text columns only. ILIKE on a NUMBER would cast every one of 30M values to
       text before comparing, and "sale value contains 45" is not a question
       anyone is asking of this grid. */
    const like = `'%${esc(search, 150)}%'`;
    clauses.push(`(ST_CD ILIKE ${like} OR MAJ_CAT ILIKE ${like})`);
  }
  for (const [col, vals] of Object.entries(filters)) {
    if (!allowed.has(col) || !Array.isArray(vals) || vals.length === 0) continue;
    const isNum = NUMERIC.has(col);
    const names = [];
    let hasBlank = false;
    for (const v of vals) {
      if (v === '' || v == null) { hasBlank = true; continue; }
      if (isNum && !Number.isFinite(Number(v))) continue;
      names.push(isNum ? String(Number(v)) : `'${esc(v)}'`);
    }
    const parts = [];
    if (names.length) parts.push(`${qid(col)} IN (${names.join(', ')})`);
    if (hasBlank)     parts.push(isNum ? `${qid(col)} IS NULL` : `(${qid(col)} IS NULL OR ${qid(col)} = '')`);
    if (parts.length) clauses.push(`(${parts.join(' OR ')})`);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', from, to, isDate };
}

router.get('/verticle-day/data', PERM, asyncHandler(async (req, res) => {
  const allowed = new Set(GRID_COLS);
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const off   = (page - 1) * limit;

  const { where } = buildGridWhere(req.query);

  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  /* Newest day first by default — this is a rolling 18-month feed and the
     question asked of a freshly loaded snapshot is "did today arrive?". The tie
     break is the rest of the grain, so the order is total and page 2 cannot
     repeat a row from page 1. */
  const orderBy = (req.query.sort && allowed.has(req.query.sort))
    ? `ORDER BY ${qid(req.query.sort)} ${dir} ${nullsFor(dir)}, DT DESC, ST_CD, MAJ_CAT`
    : 'ORDER BY DT DESC, ST_CD, MAJ_CAT';

  const [cnt, rows] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS TOTAL FROM ${T_SNAP} ${where}`, {}, { timeout: 300 }),
    sf.query(
      `SELECT ${GRID_COLS.map(qid).join(', ')} FROM ${T_SNAP} ${where} ${orderBy} LIMIT ${limit} OFFSET ${off}`,
      {}, { timeout: 600 }),
  ]);
  res.json({ data: rows, total: Number(cnt?.TOTAL || 0), page, limit, columns: GRID_COLS });
}));

/* The header filter's value list. Capped, and the cap is REPORTED — a silently
   truncated list looks like a complete one, and MAJ_CAT has 1,182 values. */
router.get('/verticle-day/data/distinct', PERM, asyncHandler(async (req, res) => {
  const col = req.query.col;
  if (!GRID_COLS.includes(col)) return res.status(400).json({ error: `Bad column: ${col}` });
  const search = (req.query.search || '').trim();
  const parts = [`${qid(col)} IS NOT NULL`];
  if (search) parts.push(`TO_VARCHAR(${qid(col)}) ILIKE '%${esc(search, 150)}%'`);
  const rows = await sf.query(
    `SELECT DISTINCT ${qid(col)} AS V FROM ${T_SNAP} WHERE ${parts.join(' AND ')}
      ORDER BY ${qid(col)} LIMIT ${DISTINCT_CAP}`, {}, { timeout: 300 });
  res.json({
    values: rows.map(r => (r.V == null ? '' : String(r.V))),
    capped: rows.length === DISTINCT_CAP,
  });
}));
/* ══════════════════════════════════════════════════════════════════════════
   THE EXPORT — one column per DAY, one row per store x maj-cat
   ══════════════════════════════════════════════════════════════════════════ */

/* ── WHY THE EXPORT IS PIVOTED AND THE GRID IS NOT ──────────────────────────
   The grid is long because it is a grid: you page through it, and DT is just
   another column. An export is READ ACROSS — "what did this store do with this
   category, day by day" — so the days become columns. Forty days asked for is
   forty columns, which is the shape a planner already has in Excel.

   IT IS ALSO THE ONLY SHAPE THAT FITS. An .xlsx sheet holds 1,048,576 rows.
   MEASURED on the snapshot, long versus pivoted:

       40 days (2025-09-01..10-10)   1,376,648 long   ->   106,402 x 40
       30 days (2026-08-18..09-16)   4,860,989 long   ->   181,140 x 30
       90 days (2026-06-19..09-16)  12,520,287 long   ->   187,643 x 90

   Long, a single week already overflows a sheet. Pivoted, the row count is the
   store x maj-cat universe and PLATEAUS around 187k however wide the window
   gets — only the column count grows with the range. So the pivot is not a
   nicety, it is what makes a workbook possible at all, and it is why this export
   writes .xlsx like every other one in the module instead of a CSV.

   ONE MEASURE PER EXPORT, because that is what makes forty days forty columns.
   Five measures would be two hundred, and a sheet whose header repeats in blocks
   of forty is not read across, it is scrolled past. The measure is picked on the
   page and named in the filename and in the sheet tab, so a file on disk says
   which one it is without being opened.

   A DAY WITH NO ROW COMES OUT EMPTY, NOT ZERO. The column list is the CALENDAR
   range, so the count is exactly the days asked for, and a gap in the feed is
   then visible as a blank column rather than hidden by being absent — which
   matters on this table: 2026-09-19 carries stock and no sale at all, and
   Dec-2025 is missing a day outright. Same rule the grid renders and the table
   stores: NULL is "not measured", 0 is "measured as none". */

const MAX_EXPORTS     = 2;
const MAX_EXPORT_DAYS = 400;   /* 400 date columns + 3 fixed, far inside Excel's
                                  16,384 — and past a year nobody reads across. */
let _exportActive = 0;

/* The five measures this table carries. A key is looked up in this map, so
   `measure` cannot reach the SQL as anything but one of these five identifiers.

   NO numFmt HERE, AND THAT IS NOT AN OVERSIGHT. ExcelJS's STREAMING writer does
   not apply column-level styles to cells: MEASURED on a probe workbook, a
   `style: { numFmt: '#,##0.00' }` on the column definition produced a <cols>
   element with the width and NO style attribute, and every data cell read back
   as 'General'. Widths, the bold header row and frozen panes all do survive —
   only styles do not. Formatting them for real would mean setting numFmt on each
   cell as its row is written, which at ~187k rows x 41 columns is ~7.7 million
   style assignments to buy thousands separators. The values are written as real
   numbers, so they sort, sum and chart correctly and Excel renders them plainly.
   Carrying a numFmt that silently does nothing would just invite the next person
   to trust it. (planLive360.js:546 has the same dead config, unchanged here.) */
const EXPORT_MEASURES = {
  SALE_Q: { label: 'Sale Q'  },
  SALE_V: { label: 'Sale V'  },
  GM_V:   { label: 'GM V'    },
  STK_Q:  { label: 'Stock Q' },
  STK_V:  { label: 'Stock V' },
};

/* Every calendar day from..to inclusive, as YYYY-MM-DD. UTC arithmetic so a host
   in IST cannot shift a boundary day and drop or duplicate a column. */
function dayList(from, to) {
  const out = [];
  const d = new Date(from + 'T00:00:00Z');
  const end = new Date(to + 'T00:00:00Z');
  while (d <= end) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

router.get('/verticle-day/data/export', PERM, asyncHandler(async (req, res) => {
  if (_exportActive >= MAX_EXPORTS) {
    return res.status(503).json({
      error: 'Server busy with other exports. Please retry in a moment.',
      retry_after_ms: 10000,
    });
  }

  const { where, from, to, isDate } = buildGridWhere(req.query);

  /* AN UNBOUNDED EXPORT IS REFUSED, not served slowly. Without a window this
     pivots eighteen months — about 550 columns over the whole estate — which is
     never what someone clicking Export in a browser meant. The window is the one
     thing the operator is being asked for, so requiring it is the feature. */
  if (!isDate(from) || !isDate(to)) {
    return res.status(400).json({ error: 'Pick a start and end date before exporting.' });
  }
  if (from > to) {
    return res.status(400).json({ error: 'Start date ' + from + ' is after end date ' + to + '.' });
  }
  const days = dayList(from, to);
  if (days.length > MAX_EXPORT_DAYS) {
    return res.status(400).json({
      error: days.length + ' days is ' + days.length + ' columns. Narrow the window to '
           + MAX_EXPORT_DAYS + ' days or fewer.',
    });
  }

  const mKey = String(req.query.measure || 'SALE_Q').toUpperCase();
  const measure = EXPORT_MEASURES[mKey];
  if (!measure) {
    return res.status(400).json({
      error: 'Unknown measure ' + mKey + '. One of: ' + Object.keys(EXPORT_MEASURES).join(', ') + '.',
    });
  }

  _exportActive++;
  const t0 = Date.now();
  const fname = 'verticle_day_' + mKey + '_' + from + '_to_' + to + '.xlsx';
  let n = 0;
  try {
    const ExcelJS = require('exceljs');
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', 'attachment; filename="' + fname + '"');
    res.setHeader('Cache-Control', 'no-store');

    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
    /* VIEWS GO IN THE addWorksheet OPTIONS, not on ws.views afterwards. MEASURED:
       assigning ws.views after the header row is committed emits no <sheetViews>
       at all in the streaming writer, so the panes were silently never frozen.
       Passing `columns` here instead has the opposite problem — it drops <cols>
       and with it every width — so the two are set in different places on
       purpose. Store and maj-cat stay on screen while you scroll right past
       forty days; without that the sheet is unreadable at exactly the width it
       exists for. */
    const ws = wb.addWorksheet(measure.label, {
      views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }],
    });
    ws.columns = [
      { header: 'STORE',   key: 'ST_CD',   width: 10 },
      { header: 'MAJ CAT', key: 'MAJ_CAT', width: 28 },
      ...days.map(d => ({
        /* Header as a real DATE so Excel sorts, filters and groups the columns as
           dates rather than as forty strings that happen to look like them. */
        header: new Date(d + 'T00:00:00Z'), key: d, width: 12,
      })),
      /* The row total, because the first question asked of a horizontal sheet is
         "what does this store x category come to over the window". Summed in SQL
         over the WHOLE window rather than as an Excel formula across the day
         columns, so it is right even where a day column is empty. */
      { header: 'TOTAL', key: 'TOTAL', width: 14 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    /* ONE CONDITIONAL SUM PER DAY, not Snowflake's PIVOT. PIVOT would need the
       day list as a literal IN list anyway, and this way the column ALIASES are
       the dates this service generated — so the workbook header and the SQL
       projection cannot disagree about which column is which day.

       SUM, not MAX or ANY_VALUE: (DT, ST_CD, MAJ_CAT) is unique on this table
       (measured, zero duplicate groups), so the sum over one row IS that row —
       and if a future load ever broke that uniqueness, a sum stays a correct
       answer instead of silently picking one of two rows.

       The day literals are generated by dayList from two /^\d{4}-\d{2}-\d{2}$/
       strings, so nothing a caller sends reaches the SQL here; the measure is a
       key looked up in EXPORT_MEASURES and then quoted. */
    const dayCols = days
      .map(d => 'SUM(CASE WHEN DT = \'' + d + '\' THEN ' + qid(mKey) + ' END) AS ' + qid(d))
      .join(',\n             ');

    n = await sf.stream(
      'SELECT ST_CD, MAJ_CAT,\n             ' + dayCols
      + ',\n             SUM(' + qid(mKey) + ') AS ' + qid('TOTAL')
      + '\n        FROM ' + T_SNAP + ' ' + where
      + '\n       GROUP BY ST_CD, MAJ_CAT'
      + '\n       ORDER BY ST_CD, MAJ_CAT',
      {},
      row => {
        const out = { ST_CD: row.ST_CD, MAJ_CAT: row.MAJ_CAT, TOTAL: row.TOTAL ?? null };
        for (const d of days) out[d] = row[d] ?? null;   // NULL stays an empty cell
        ws.addRow(out).commit();
      },
      { timeout: 3600 });

    await ws.commit();
    await wb.commit();
    console.log('[aks-nat-verticle export] ' + mKey + ' ' + from + '..' + to + ' '
              + n + ' rows x ' + days.length + ' days in ' + (Date.now() - t0) + 'ms');
  } catch (err) {
    console.error('[aks-nat-verticle export] error:', err.message);
    /* Once the ZIP has started streaming the status line is gone: the client gets
       a truncated file and the cause is in the log. Same trade-off as the
       plan-360 and sale-plan exports, and the reason the row count is logged. */
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.end();
  } finally { _exportActive--; }
}));

module.exports = router;
