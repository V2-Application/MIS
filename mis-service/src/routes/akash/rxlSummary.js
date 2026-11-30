'use strict';
/* ============================================================================
   rxlSummary.js — RxL Sales Summary (read side for PST /pst/rxl)
   ----------------------------------------------------------------------------
   Mounted at /api/aks-plan360, after planLive360.js. Serves one snapshot table,
   AKS_GOLD.RXL_SUMMARY_MAT, that puts sale plan, auto sale, D-Monthly display and
   fixtures, space plan and ALC gandola side by side at month x store x category.
   The SQL and all arithmetic are in rxlSummarySql.js (pure, unit-tested); this
   file only runs it.

     GET  /rxl-months   snapshot state, staleness, per-month lineage, the levels,
                        measures (with the L3M / L6M window labels) and gap
                        measures the page may ask for
     POST /rxl-refresh  rebuild the snapshot (202, runs in the background)
     GET  /rxl-summary  one opened row: its children per month + range total
     GET  /rxl-gaps     one level ranked by one gap measure

   Every route needs aks_plan360:view, the Plan 360 permission: this is the same
   kind of cross-module read, and PST reaches it through the pst-proxy account
   (middleware/actingUser.js), whose ceiling holds exactly that permission.

   WHY THE REFRESH ANSWERS 202
   A full rebuild is ~4.4M rows (30-Sep: 28 s on V2_WH), run on the load
   warehouse. PST calls this through the Cloudflare tunnel, which cuts a request
   at ~100 s, so the call returns at once and the page polls /rxl-months. When
   nothing the snapshot reads has changed it answers 200 { unchanged: true }
   and builds nothing.

   WHY BUILD-AND-SWAP, NOT INSERT OVERWRITE
   Plan 360 keeps its table and INSERT OVERWRITEs it so hand-applied GRANTs
   survive. This table is read by this service only, and its columns come from
   code (MAT_COLS): a new column must not need a hand-run ALTER before the next
   refresh works. So each refresh builds a fresh table from MAT_COLS and swaps it
   in atomically; readers see the old snapshot until the swap. Until that first
   refresh after a deploy, ensureTables adds the new MAT_COLS columns to the
   stored table (NULL), so the old snapshot stays readable and is only marked
   stale.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const X = require('./rxlSummarySql');

router.use(requireAuth);

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM_VIEW = 'aks_plan360:view';
const T_NEXT = `${X.T_MAT}_NEXT`;
/* The rebuild's warehouse: the service's load warehouse (aksPromote.js), so a
   4.4M-row build never queues the page reads on the app's XS warehouse. */
const REFRESH_WAREHOUSE = process.env.AKS_RXL_WAREHOUSE || process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const REFRESH_TIMEOUT_S = 1800;
/* A rebuild with unchanged inputs is refused, except `force` after this long
   (store-master edits are not in the signature; see SIGNATURE_SQL). */
const FORCE_AFTER_MS = 60 * 60 * 1000;

/* A column the code reads that the stored table does not have. ensureTables adds
   every MAT_COLS column the table lacks, so this is left only for a table that
   could not be altered; the next refresh replaces it. */
const OLD_SHAPE = err => /invalid identifier/i.test(String(err && err.message));
function sendOldShape(res) {
  return res.status(409).json({
    error: 'The summary was built by an older version of this page. Refresh it to read it again.',
    refresh_needed: true,
  });
}
/* Readers get Snowflake's message, not the SQL snowflake.js appends to it. */
const publicError = msg => (msg ? String(msg).split('\n  SQL:')[0].slice(0, 300) : null);

/* Both tables exist before anything reads them, so a fresh database answers
   "never refreshed" instead of a Snowflake "object does not exist". Memoised per
   process; a failure clears the memo so the next request retries. */
let _ensured = null;
function ensureTables() {
  if (!_ensured) {
    _ensured = (async () => {
      await sf.query(X.STATE_DDL);
      await sf.query(X.matDdl(X.T_MAT));
      await sf.query(`MERGE INTO ${X.T_STATE} s USING (SELECT 1 AS ID) v ON s.ID = v.ID
                      WHEN NOT MATCHED THEN INSERT (ID, STATUS) VALUES (1, 'NEVER')`);
    })().catch(err => { _ensured = null; throw err; });
  }
  return _ensured.then(healMatColumns);
}

/* A snapshot built by an older version lacks the columns added since. Adding
   them (NULL on every stored row) keeps it readable after a deploy: the page
   shows its months with the new measures blank, and the build version in the
   signature marks it stale until a refresh. Without this the page showed
   nothing at all until a refresh succeeded.
   Not fatal: if the ALTER fails the reads answer 409 refresh_needed as before,
   and the add is tried again after HEAL_RETRY_MS. */
const HEAL_RETRY_MS = 10 * 60 * 1000;
let _healing = null;
let _healFailedAt = 0;
function healMatColumns() {
  if (_healing) return _healing;
  if (Date.now() - _healFailedAt < HEAL_RETRY_MS) return Promise.resolve();
  _healing = sf.ensureColumns(X.GOLD, X.MAT_NAME, X.matColumns())
    .then(added => {
      if (added && added.length) console.log(`[rxl] added ${added.length} column(s) to ${X.T_MAT}: ${added.join(', ')}`);
    }, err => {
      console.warn(`[rxl] could not add the new columns to ${X.T_MAT}: ${err.message}`);
      _healFailedAt = Date.now();
      _healing = null;
    });
  return _healing;
}

/* The staleness signature (see SIGNATURE_SQL): the base read and the day-ref
   read, in parallel. The base part never touches the day ref table. If the day
   ref cannot be read, `strict` (the refresh) stops with a message naming it;
   otherwise (page loads) the trend part becomes '-', `trendError` says why, and
   the page is told the snapshot is stale instead of getting a 500. */
async function readSignature({ strict = false } = {}) {
  const [base, trend] = await Promise.all([
    sf.queryOne(X.SIGNATURE_SQL),
    sf.scalar(X.TREND_SIG_SQL).then(v => ({ v }), err => ({ err })),
  ]);
  if (trend.err && strict) {
    throw new Error(`The trailing-actuals source ${X.T_DAY_REF} cannot be read, so the summary was not rebuilt `
      + `(the previous snapshot is still shown). Snowflake said: ${publicError(trend.err.message)}`);
  }
  return {
    sig: X.composeSignature(base?.SIG, trend.err ? null : trend.v),
    istToday: base?.IST_TODAY || null,
    trendError: trend.err ? publicError(trend.err.message) : null,
  };
}

function monthLabel(id) {
  const NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${NAMES[(id % 100) - 1] || id % 100}-${Math.floor(id / 100)}`;
}

const num = v => (v === null || v === undefined ? null : Number(v));
/* REFRESHED_AT / STARTED_AT come from SYSDATE(), which is UTC, stored without a
   zone. Sent as ISO with 'Z' so a browser in India does not read "16:04" as
   16:04 IST (it was 21:34 IST). */
const utcIso = v => {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString();
  const t = Date.parse(`${String(v).trim().replace(' ', 'T')}Z`);
  return Number.isFinite(t) ? new Date(t).toISOString() : String(v);
};

/* ── Refresh ────────────────────────────────────────────────────────────────
   Single-flight in this process (there is one planning-service). The state row
   says RUNNING while a build is in flight; a RUNNING row with no build in this
   process was cut off by a restart, and /rxl-months reports it as INTERRUPTED.
   ------------------------------------------------------------------------- */
let _refreshing = null;

async function runRefresh(username) {
  const t0 = Date.now();
  try {
    /* Captured BEFORE the build: a save that lands mid-build leaves the stored
       signature behind the live one, so the page correctly says stale again.
       Strict: a day ref table that cannot be read stops the refresh here, with
       a message naming it, before anything is built. */
    const { sig, istToday } = await readSignature({ strict: true });
    await sf.query(
      `UPDATE ${X.T_STATE} SET STATUS = 'RUNNING', REFRESHED_BY = @who, STARTED_AT = SYSDATE(), ERROR_MSG = NULL
        WHERE ID = 1`, { who: String(username || 'unknown').slice(0, 200) });
    const saves = await sf.query(X.SP_SAVES_SQL);
    /* The trailing windows are fixed here, on Snowflake's India date (the one the
       signature was read with), and stored on the rows (TR_*). */
    const trend = X.trendWindows(istToday || new Date());
    const base = X.buildBaseSql({ spSaves: saves, trend });
    const opts = { warehouse: REFRESH_WAREHOUSE, timeout: REFRESH_TIMEOUT_S };
    await sf.query(X.matDdl(T_NEXT, { replace: true }), {}, opts);
    await sf.query(X.buildInsertSql(T_NEXT, base), {}, opts);
    const rows = Number(await sf.scalar(`SELECT COUNT(*) FROM ${T_NEXT}`));
    await sf.query(`ALTER TABLE ${X.T_MAT} SWAP WITH ${T_NEXT}`);
    await sf.query(`DROP TABLE IF EXISTS ${T_NEXT}`).catch(() => {});
    const ms = Date.now() - t0;
    await sf.query(`
      UPDATE ${X.T_STATE}
         SET STATUS = 'DONE', SIGNATURE = @sig, REFRESHED_AT = SYSDATE(), DURATION_MS = @ms,
             ROWS_MAT = @rows, ERROR_MSG = NULL
       WHERE ID = 1`, { sig, ms, rows });
    console.log(`[rxl refresh] ${rows} rows, ${saves.length} space-plan month(s), `
      + `L3M ${trend.l3m.label}, L6M ${trend.l6m.label}, ${ms} ms, by ${username}`);
    return { rows, duration_ms: ms, sp_months: saves.map(s => s.PLAN_MONTH), trend };
  } catch (err) {
    /* The live table is untouched until the SWAP, so a failed build leaves the
       previous snapshot in place; the half-built copy is dropped. */
    await sf.query(`DROP TABLE IF EXISTS ${T_NEXT}`).catch(() => {});
    await sf.query(`UPDATE ${X.T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @msg WHERE ID = 1`,
      { msg: String(err.message).slice(0, 2000) }).catch(() => {});
    throw err;
  }
}

router.post('/rxl-refresh', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  await ensureTables();
  if (_refreshing) return res.status(202).json({ status: 'RUNNING', joined: true });
  /* Every viewer may refresh, so a rebuild with nothing new to read is refused:
     it would only bill the warehouse. */
  const [state, sg] = await Promise.all([
    sf.queryOne(`SELECT STATUS, SIGNATURE, REFRESHED_AT, ROWS_MAT FROM ${X.T_STATE} WHERE ID = 1`),
    readSignature(),
  ]);
  /* A day ref that cannot be read is never "unchanged": the refresh runs and
     stops at once with the reason, which the page then shows. */
  const current = state?.STATUS === 'DONE' && num(state.ROWS_MAT) > 0 && state.SIGNATURE === sg.sig
    && !sg.trendError;
  const age = state?.REFRESHED_AT ? Date.now() - new Date(state.REFRESHED_AT).getTime() : Infinity;
  if (current && !(req.body?.force === true && age > FORCE_AFTER_MS)) {
    return res.json({ status: 'DONE', unchanged: true, refreshed_at: utcIso(state.REFRESHED_AT) });
  }
  // Checked again: another request may have started a build while this one read the state.
  if (_refreshing) return res.status(202).json({ status: 'RUNNING', joined: true });
  _refreshing = runRefresh(req.user?.username)
    .catch(err => { console.error('[rxl refresh] failed:', err.message); })
    .finally(() => { _refreshing = null; });
  res.status(202).json({ status: 'RUNNING', joined: false });
}));

/* ── GET /rxl-months ────────────────────────────────────────────────────────
   What the page needs before it draws anything: is there a snapshot, is it
   current, which save of each module answered each month, and the vocabulary
   (levels, gap measures) it may ask for.
   ------------------------------------------------------------------------- */
router.get('/rxl-months', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  await ensureTables();
  const [state, sg, lineage] = await Promise.all([
    sf.queryOne(`SELECT * FROM ${X.T_STATE} WHERE ID = 1`),
    // Never throws for the day ref table: its part falls back to '-' (stale).
    readSignature(),
    // A table that could not be altered lists no months; the snapshot block still says what to do.
    sf.query(X.LINEAGE_SQL).catch(err => { if (OLD_SHAPE(err)) return null; throw err; }),
  ]);
  let status = state?.STATUS || 'NEVER';
  if (status === 'RUNNING' && !_refreshing) status = 'INTERRUPTED';
  const hasData = num(state?.ROWS_MAT) > 0;
  /* The windows are the same on every month row; the first row that has them.
     A snapshot built before the trend columns has none (its rows read NULL). */
  const trend = X.trendInfo((lineage || []).find(r => r.TR_TO));
  res.json({
    snapshot: {
      status,
      refreshing: !!_refreshing,
      refreshed_at: utcIso(state?.REFRESHED_AT),
      refreshed_by: state?.REFRESHED_BY || null,
      started_at: utcIso(state?.STARTED_AT),
      duration_ms: num(state?.DURATION_MS),
      rows: num(state?.ROWS_MAT),
      error: publicError(state?.ERROR_MSG),
      stale: !hasData || state.SIGNATURE !== sg.sig || lineage === null || !!sg.trendError,
      refresh_needed: lineage === null,
      // Set when the trailing-actuals source cannot be read: a refresh would stop on it.
      trend_source_error: sg.trendError,
    },
    months: (lineage || []).map(r => ({
      month_id: Number(r.MONTH_ID),
      label: monthLabel(Number(r.MONTH_ID)),
      rows: num(r.ROWS_TOTAL),
      stores: num(r.STORES),
      sale:  { session_id: r.SALE_SESSION_ID, status: r.SALE_SESSION_STATUS, sessions: num(r.SALE_SESSIONS), rows: num(r.HAS_SALE) },
      auto:  { run_id: r.AUTO_RUN_ID, rows: num(r.HAS_AUTO) },
      dm:    { sessions: num(r.DM_SESSIONS), saved_from: r.DM_SAVED_FROM, saved_to: r.DM_SAVED_AT, rows: num(r.HAS_DM) },
      space: { save_id: num(r.SP_SAVE_ID), status: r.SP_STATUS || null, rows: num(r.HAS_SP) },
      alc:   { run_id: num(r.ALC_RUN_ID), runs: num(r.ALC_RUNS), rows: num(r.HAS_ALC) },
    })),
    levels: Object.entries(X.LEVELS).map(([key, L]) => ({ key, label: L.label, floor_safe: L.floorSafe })),
    /* Trailing actual SSSG windows of this snapshot: L3M = Jul-Sep 26, with the
       last day that had actual sale (both sides stop there). */
    trend,
    measures: X.MEASURES.map(m => ({
      ...m,
      window_label: m.window ? (trend?.[m.window]?.label || null) : null,
    })),
    gap_measures: Object.entries(X.GAP_MEASURES).map(([key, G]) => ({ key, label: G.label })),
  });
}));

/* ── GET /rxl-summary ───────────────────────────────────────────────────────
   ?path=STATE,ST_CD,FLR,MAJ_CAT&parent=STATE:BIHAR&months=202610,202611&q=
   Returns the children of the opened row (the level after `parent` in `path`),
   each with per-month measures and the range total, plus the parent's totals.
   ------------------------------------------------------------------------- */
router.get('/rxl-summary', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const read = X.parseRead(req.query);
  if (read.error) return res.status(400).json({ error: read.error });
  await ensureTables();
  const lv = X.buildLevelSql(read);
  const pr = X.buildParentSql(read);
  let children, parent;
  try {
    [children, parent] = await Promise.all([sf.query(lv.sql, lv.binds), sf.query(pr.sql, pr.binds)]);
  } catch (err) {
    if (OLD_SHAPE(err)) return sendOldShape(res);
    throw err;
  }
  res.json(X.shapeLevel(read, children, parent));
}));

/* ── GET /rxl-gaps ──────────────────────────────────────────────────────────
   ?level=ST_CD&measure=auto_vs_model&months=202610&parent=STATE:BIHAR&limit=20
   ------------------------------------------------------------------------- */
router.get('/rxl-gaps', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const g = X.buildGapSql(req.query);
  if (g.error) return res.status(400).json({ error: g.error });
  await ensureTables();
  let rows;
  try {
    rows = await sf.query(g.sql, g.binds);
  } catch (err) {
    if (OLD_SHAPE(err)) return sendOldShape(res);
    throw err;
  }
  res.json({
    level: g.level, measure: g.measure, label: g.label, limit: g.limit,
    rows: rows.map(r => ({
      key: r.K === null || r.K === undefined ? 'NA' : String(r.K), name: r.NAME || null,
      gap: num(r.GAP), pct: num(r.PCT),
      plan_v: num(r.PLAN_V), bgt_v: num(r.BGT_V), ly_v: num(r.LY_V),
      auto_fix: num(r.AUTO_FIX), model_fix: num(r.MODEL_FIX), bgt_fix: num(r.BGT_FIX),
      planned_fix: num(r.PLANNED_FIX), disp_q: num(r.DISP_Q), sale_pd_q: num(r.SALE_PD_Q),
    })),
  });
}));

module.exports = router;
