'use strict';
/* ============================================================================
   akash/masterDataSync.js — AKASH SIR MODULE : DataV2 syncs (phase P1.3)
   ----------------------------------------------------------------------------
   Mirrors the six DataV2 sync endpoints in upload.js.

   WHY THE IMPLEMENTATION SHAPE HAS TO CHANGE (and the behaviour must not)
   The live sync is a single cross-database MERGE:

       MERGE dbo.AUTO_DISPLAY_PLAN_REF_DATA AS target
       USING (SELECT ... FROM DataV2.dbo.AUTO_DISPLAY_PLAN_REF_DATA) AS source ...

   A Snowflake statement cannot reach a SQL Server database, so that one
   statement necessarily becomes three steps:

       stream from DataV2 (ODBC)  ->  COPY INTO AKS_BRONZE  ->  promote to SILVER

   This is decision D4 in the plan, resolved as "land it in Bronze": a module
   advertised as running on Snowflake that still needs a live SQL Server
   connection *to compute* is only half migrated. Reading the SOURCE over ODBC is
   unavoidable — DataV2 is a SQL Server database — but nothing downstream of the
   landing touches SQL Server again.

   WHAT IS PRESERVED EXACTLY
     * Source de-duplication. The live MERGE picks one row per target key with
       ROW_NUMBER() OVER (PARTITION BY <key> ORDER BY UPDATE_DT DESC) because
       DataV2 genuinely has duplicates. Dropping that would multiply rows.
     * The same NULL/blank source filters (ST_CD/MAJ_CAT not null and not '').
     * The "a sync is already running" 409 guard.
     * Fire-and-forget: POST returns immediately with a log id, the work
       continues in the background, and the page polls -status.
     * Response shapes: { message, logId, fy, fy_week } and the status array.

   WHAT CHANGES, DELIBERATELY
     * STATUS is written SUCCESS only after the promote AND its assertions pass
       (plan sheet 07 §8 rule 6). In the live app the MERGE *is* the write, so
       DONE meant done. Here a green row must never mean "Bronze loaded, Silver
       stale" — that is the single most misleading state this design can produce.
     * One AKS_OPS.SYNC_LOG with a SYNC_TYPE column replaces the six
       identically-shaped *_SYNC_LOG tables (plan sheet 06).
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sql     = require('mssql');
const { getPool } = require('../../db/connection');   // DataV2 / DEMANFORCASTING source
const sf      = require('../../db/snowflake');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ============================================================================
   SYNC CONFIG
   ----------------------------------------------------------------------------
   slug        URL segment, identical to the live route
   type        SYNC_LOG.SYNC_TYPE value
   logical     aksPromote REGISTRY key
   src         source object in DataV2.dbo
   dedupeKey   PARTITION BY columns — MUST match the live MERGE's ON clause, or
               duplicates multiply instead of collapsing
   dedupeOrder ORDER BY inside the de-dup window (live: UPDATE_DT DESC)
   fyCol       the column an FY filter applies to (null = whole table)
   notNull     columns that must be non-null AND non-blank in the source
   weekCol     optional second filter (weekly ref data supports one week)
   ============================================================================ */
// DataV2 is the source for the reference feeds; the master tables the portal
// also maintains locally are read from the app database. Configurable so a
// different source database needs no code change.
const SRC_DB = process.env.AKS_SYNC_SOURCE_DB || 'DataV2';

// The app's own database. A sync whose config sets `srcDb: APP_DB` reads the table
// the portal itself maintains, rather than the upstream DataV2 feed — which is what
// the display syncs below need: their grids show the app table, so mirroring anything
// else would copy a different row count than the page reports.
const APP_DB = process.env.DB_DATABASE || 'DEMANFORCASTING';

/** Source database for one sync — its own `srcDb`, else the DataV2 default. */
const dbOf = c => c.srcDb || SRC_DB;

const SYNCS = {
  'sync-ref-data': {
    type: 'wk_ref', logical: 'AUTO_DISPLAY_PLAN_REF_DATA',
    src: 'AUTO_DISPLAY_PLAN_REF_DATA',
    dedupeKey: ['FY_YEAR', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
    dedupeOrder: 'UPDATE_DT DESC',
    fyCol: 'FY_YEAR', weekCol: 'FY_WEEK',
    notNull: ['ST_CD', 'MAJ_CAT'], notNullNum: ['FY_WEEK'],
    perm: 'aks_md_wkref:view', label: 'Weekly Ref Data',
  },
  'sync-month-ref-data': {
    type: 'mth_ref', logical: 'AUTO_DISP_PLAN_MONTH_WISE_REF_DATA',
    src: 'AUTO_DISP_PLAN_MONTH_WISE_REF_DATA',
    dedupeKey: ['FY_YEAR', 'FY_MONTH', 'ST_CD', 'MAJ_CAT'],
    dedupeOrder: 'UPDATE_DT DESC',
    fyCol: 'FY_YEAR',
    notNull: ['ST_CD', 'MAJ_CAT'], notNullNum: ['FY_MONTH'],
    perm: 'aks_md_mref:view', label: 'Month Ref Data',
  },
  'sync-day-ref-data': {
    type: 'day_ref', logical: 'AUTO_DISP_PLAN_DAY_WISE_REF_DATA',
    // Mixed-case source object name — real, and it matters on Snowflake.
    src: 'AUTO_DISP_PLAN_Day_WISE_REF_DATA',
    dedupeKey: ['ST_CD', 'MAJ_CAT', 'CAL_DATE'],
    dedupeOrder: 'UPDATE_DT DESC',
    fyCol: 'FY_YEAR',
    notNull: ['ST_CD', 'MAJ_CAT'],
    perm: 'aks_md_dref:view', label: 'Day Ref Data',
  },
  'sync-store-master': {
    type: 'store_master', logical: 'ST_MASTER',
    // Verified: DataV2 has no ST_MASTER. The live sync MERGEs dbo.ST_MASTER
    // FROM DataV2.dbo.PLANNING_STORE_PLANT_MASTER (upload.js ~2792).
    src: 'PLANNING_STORE_PLANT_MASTER',
    dedupeKey: ['ST_CD'], dedupeOrder: 'ST_CD',
    fyCol: null,
    notNull: ['ST_CD'],
    perm: 'aks_md_store:view', label: 'Store Master',
  },
  /* No 'sync-calendar' (db-script 264). It promoted DataV2's STG_ST_CALENDAR into the logical
     STG_ST_CALENDAR -> AKS_SILVER.SLV_DIM_CALENDAR, which is now a VIEW over
     SLV_LYSP_MASTER_PLANNING, the single store calendar. Snowflake rejects MERGE through a view,
     so this sync could only fail. The one calendar is maintained by upload at /aks/lysp-master. */
  'sync-store-week-disp': {
    type: 'store_week_disp', logical: 'STORE_WEEK_DISP',
    // Reads the APP table, which is what the Store Week Display grid shows. The live
    // upload MERGEs [DataV2].[dbo].[VW_STORE_WEEK_DISP] INTO this table, so the view is
    // one step UPSTREAM: mirroring it copied a different population than the page
    // reported (measured 2026-08-12: app table 13,364,003 rows, Silver 10,165,600).
    srcDb: APP_DB, src: 'STORE_WEEK_DISP',
    // MAJCAT here, not MAJ_CAT — the real source column name.
    dedupeKey: ['ST_CD', 'MAJCAT', 'FY_YEAR', 'FY_WEEK'], dedupeOrder: 'FY_WEEK DESC',
    fyCol: 'FY_YEAR',
    notNull: ['ST_CD', 'MAJCAT'],
    perm: 'aks_md_wdisp:view', label: 'Store Week Display',
  },
  /* ── Space Plan reference mirrors ────────────────────────────────────────────
     SP Masters showed these as "0 rows · empty" on the mirror. Their promote specs
     already existed (aksRegistry.spaceplan.js) — what was missing was any way to GET
     the rows across, since these tables have no portal uploader. All read the app
     database, and dedupeKey matches each promote key exactly.
     SPACE_PLAN_STORE_CAT is deliberately absent: its SQL Server source holds 0 rows,
     so the empty mirror is already correct.
     ------------------------------------------------------------------------- */
  'sync-sp-min-max': {
    type: 'sp_min_max', logical: 'SPACE_PLAN_MIN_MAX',
    srcDb: APP_DB, src: 'SPACE_PLAN_MIN_MAX',
    dedupeKey: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'], dedupeOrder: 'MAJ_CAT',
    fyCol: null,
    perm: 'aks_sp_masters:view', label: 'SP Min-Max',
  },
  'sync-sp-model-status': {
    type: 'sp_model_status', logical: 'SPACE_STORE_MODEL_STATUS',
    srcDb: APP_DB, src: 'SPACE_STORE_MODEL_STATUS',
    // REPLACE_SCOPE(PERIOD), so PERIOD must be present on every row — the spec asserts
    // maxNullPct PERIOD 0, and a blank one would make the scope replace delete nothing.
    dedupeKey: ['ST_CD', 'PERIOD'], dedupeOrder: 'ST_CD',
    fyCol: null,
    notNull: ['ST_CD', 'PERIOD'],
    perm: 'aks_sp_masters:view', label: 'SP Model Status',
  },
  'sync-sp-majcat-fix': {
    type: 'sp_majcat_fix', logical: 'SPACE_PLAN_ST_MAJCAT_FIX',
    srcDb: APP_DB, src: 'SPACE_PLAN_ST_MAJCAT_FIX',
    // 4.09M rows — the streaming load is why this goes through the same path as the
    // display syncs rather than a one-shot SELECT.
    dedupeKey: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'], dedupeOrder: 'ST_CD',
    fyCol: null,
    // MONTH_YEAR is the REPLACE_SCOPE column; the promote asserts it is never null.
    notNull: ['ST_CD', 'MAJ_CAT', 'MONTH_YEAR'],
    perm: 'aks_sp_masters:view', label: 'SP ST-MAJ CAT Fix',
  },
  'sync-sp-flr-subdivision': {
    type: 'sp_flr_subdiv', logical: 'ST_FLR_SUBDIVISION',
    srcDb: APP_DB, src: 'ST_FLR_SUBDIVISION',
    // MONTH_DATE IS PART OF THE KEY. The layout became month-wise on 2026-08-19
    // (db-scripts 264 / 267): the source went from 22,295 rows to 532,217, one set per
    // month. dedupeKey is a PARTITION BY that keeps row 1 of each partition, so without
    // MONTH_DATE this would have collapsed all 18 months into a single arbitrary row per
    // store x floor x sub-division — silently throwing away seventeen months and leaving
    // the mirror looking plausibly populated.
    // It also matches the source's own uniqueness: dbo.ST_FLR_SUBDIVISION's key is now
    // UX_STFS_KEY_MONTH (ST_CD, FINAL_FLR, DIV, SUB_DIV, MONTH_DATE) — the old PRIMARY KEY
    // had to be dropped because month-wise rows violated it.
    dedupeKey: ['ST_CD', 'FINAL_FLR', 'DIV', 'SUB_DIV', 'MONTH_DATE'], dedupeOrder: 'ST_CD',
    fyCol: null,
    perm: 'aks_sp_masters:view', label: 'SP Floor Layout',
  },
  // MONTH display. The twin of the week sync above and the reason it exists: Silver had
  // 0 rows because nothing but a portal upload could fill it. Same app-table source, and
  // the month grain (MONTH_YEAR) rather than FY_YEAR/FY_WEEK.
  'sync-store-month-disp': {
    type: 'store_month_disp', logical: 'STORE_MONTH_DISP',
    srcDb: APP_DB, src: 'STORE_MONTH_DISP',
    // Matches the promote key exactly (aksPromote: ST_CD + MAJCAT + MONTH_YEAR); a
    // narrower PARTITION BY here would collapse rows the promote expects to keep.
    dedupeKey: ['ST_CD', 'MAJCAT', 'MONTH_YEAR'], dedupeOrder: 'UPDATED_AT DESC',
    // No FY column on this table — the whole table syncs, and REPLACE_SCOPE then
    // replaces each MONTH_YEAR the load carries.
    fyCol: null,
    notNull: ['ST_CD', 'MAJCAT', 'MONTH_YEAR'],
    perm: 'aks_md_mdisp:view', label: 'Store Month Display',
  },
};

function cfg(slug) {
  const c = SYNCS[slug];
  if (!c) { const e = new Error(`Unknown sync "${slug}"`); e.status = 404; throw e; }
  return { slug, ...c, spec: promote.spec(c.logical) };
}

/* ── Which columns to carry ──────────────────────────────────────────────────
   Intersection of the DataV2 source and the Bronze target, so a new column on
   either side is picked up (or ignored) without editing a hand-typed list —
   which is how the live MERGE statements drifted from each other.
   ------------------------------------------------------------------------- */
async function resolveColumns(c) {
  const pool = await getPool();
  const srcCols = (await pool.request().query(`
    SELECT COLUMN_NAME FROM ${dbOf(c)}.INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = '${c.src.replace(/'/g, "''")}'`)).recordset
    .map(r => r.COLUMN_NAME);
  if (!srcCols.length) {
    throw new Error(`Source ${dbOf(c)}.dbo.${c.src} not found or has no columns`);
  }
  const bronze = (await sf.columnsOf(sf.SCHEMA.BRONZE, c.spec.bronze)).map(x => x.COLUMN_NAME);
  const bronzeSet = new Set(bronze.map(x => x.toUpperCase()));
  const META = new Set(['LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY']);

  const carry = srcCols.filter(x => bronzeSet.has(x.toUpperCase()) && !META.has(x.toUpperCase()));
  const missingKeys = c.spec.key.filter(k => !carry.some(x => x.toUpperCase() === k.toUpperCase()));
  if (missingKeys.length) {
    throw new Error(
      `Sync ${c.slug}: source is missing key column(s) ${missingKeys.join(', ')} — ` +
      `without them the promote cannot be asserted, so the sync is refused.`);
  }
  return carry;
}

/* ── T-SQL identifier quoting ────────────────────────────────────────────────
   Source columns are NOT all safe bare identifiers. STG_ST_CALENDAR really has a
   column called `LYSM DATE` — with a space — so emitting it bare makes SQL Server
   read it as column LYSM aliased DATE and fail with "Invalid column name 'LYSM'".
   Bracket-quote anything that is not a plain identifier. (Snowflake needs the
   same treatment from the other side; that is sf.q().)
   ------------------------------------------------------------------------- */
const tq = (name) => (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(String(name))
  ? String(name)
  : `[${String(name).replace(/]/g, ']]')}]`);

/* ── Source SELECT, preserving the live de-duplication ─────────────────────── */
function buildSourceSql(c, carry, { fy, week }) {
  const where = [];
  if (c.fyCol && fy) where.push(`${tq(c.fyCol)} = @fy`);
  if (c.weekCol && week) where.push(`${tq(c.weekCol)} = @week`);
  for (const col of (c.notNull || [])) where.push(`${tq(col)} IS NOT NULL AND ${tq(col)} <> ''`);
  for (const col of (c.notNullNum || [])) where.push(`${tq(col)} IS NOT NULL`);

  const cols = carry.map(tq).join(', ');
  // ROW_NUMBER de-dup is not an optimisation — DataV2 really has duplicate rows
  // per target key, and the live MERGE requires at most one.
  return `
    SELECT ${cols}
    FROM (
      SELECT ${cols},
             ROW_NUMBER() OVER (
               PARTITION BY ${c.dedupeKey.map(tq).join(', ')}
               ORDER BY ${c.dedupeOrder.split(',').map(t => {
                 const m = t.trim().match(/^(.+?)(\s+(?:ASC|DESC))?$/i);
                 return tq(m[1].trim()) + (m[2] || '');
               }).join(', ')}
             ) AS _rn
      FROM ${dbOf(c)}.dbo.[${c.src}] WITH (NOLOCK)
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ) _src
    WHERE _rn = 1`;
}

/* ── The sync itself ────────────────────────────────────────────────────────
   Streams the source so a multi-million-row FY does not have to fit in memory —
   this service has been OOM-killed before by holding a wide result set.
   ------------------------------------------------------------------------- */
async function runSync(c, { fy, week, user }) {
  const started = Date.now();
  const syncId  = await ops.syncStart({
    syncType: c.type, fy: fy || null,
    scope: { fy: fy || null, week: week || null }, triggeredBy: user,
  });
  const loadId = ops.newId();

  try {
    const carry = await resolveColumns(c);
    const srcSql = buildSourceSql(c, carry, { fy, week });
    const pool = await getPool();

    // ── stream DataV2 straight into the staged CSV ──
    // NOT buffered into an array. The real volumes here make that fatal:
    // DataV2.dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA holds ~80 MILLION rows and the
    // weekly feed ~12 million. Materialising a whole FY as JS arrays would
    // exhaust the heap and take the service down — this process has been
    // OOM-killed by exactly that mistake before.
    //
    // The mssql driver is event-based, so it is bridged to an async iterator
    // with a bounded queue: when the queue fills, the source request is paused
    // until bulkLoad has drained it. That is real backpressure, so peak memory
    // is QUEUE_MAX rows regardless of how large the FY is.
    const QUEUE_MAX = 20_000;
    const now = new Date();
    let sourceRows = 0;

    const rowStream = (() => {
      const queue = [];
      let done = false, failed = null, paused = false;
      let wake = null;
      const signal = () => { if (wake) { const w = wake; wake = null; w(); } };

      const request = pool.request();
      request.stream = true;
      if (c.fyCol && fy)     request.input('fy', sql.NVarChar(20), String(fy));
      if (c.weekCol && week) request.input('week', sql.Int, parseInt(week, 10));

      request.on('row', row => {
        sourceRows++;
        queue.push([
          ...carry.map(col => normalise(row[col])),
          loadId, now, `${dbOf(c)}:${c.src}`, user || 'sync',
        ]);
        if (queue.length >= QUEUE_MAX && !paused) { paused = true; request.pause(); }
        signal();
      });
      request.on('error', err => { failed = err; done = true; signal(); });
      request.on('done',  ()  => { done = true; signal(); });
      request.query(srcSql);

      return (async function* () {
        for (;;) {
          if (failed) throw failed;
          if (queue.length) {
            yield queue.shift();
            if (paused && queue.length < QUEUE_MAX / 2) { paused = false; request.resume(); }
            continue;
          }
          if (done) return;
          await new Promise(r => { wake = r; });
        }
      })();
    })();

    // ── COPY INTO Bronze (consumes the stream) ──
    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: [...carry, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'].map(sf.q),
      rows: rowStream,
    });

    if (load.rowsLoaded === 0) {
      // Not an error: "this FY has no rows in the source" is a legitimate answer,
      // and the live sync reports 0 rows rather than failing.
      await ops.syncFinish(syncId, {
        status: 'SUCCESS', sourceRows: 0, rowsSynced: 0, startedMs: started,
      });
      return { syncId, sourceRows: 0, rowsSynced: 0, promoted: null };
    }

    // ── promote, and only then report SUCCESS ──
    // loadedCols = `carry`, i.e. source ∩ Bronze. The ERP source is NARROWER than Bronze —
    // PLANNING_STORE_PLANT_MASTER carries no BK_FLD_STATUS / IS_DIMAPUR_MODEL / APF / CLUSTER /
    // ASP — so without this the MERGE would set those five to NULL for all 666 stores, and
    // BRONZE.ST_MASTER (a view over Silver) would take D-Weekly's book-fold plans with it.
    let report, promoteId;
    try {
      report = await promote.promote(c.logical, { loadId, by: user, loadedCols: carry });
      promoteId = await ops.promoteLog(report, { triggeredBy: 'sync', loadId, operator: user });
    } catch (perr) {
      promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
        triggeredBy: 'sync', loadId, operator: user, status: 'FAILED', error: perr.message,
      });
      throw new Error(
        `Bronze loaded ${load.rowsLoaded} row(s) but the Silver promote FAILED, so this sync is ` +
        `NOT complete: ${perr.message}`);
    }

    await ops.syncFinish(syncId, {
      status: 'SUCCESS', sourceRows, rowsSynced: load.rowsLoaded, promoteId, startedMs: started,
    });
    console.log(`[aks-${c.slug}] syncId=${syncId} DONE in ${Date.now() - started}ms ` +
                `src=${sourceRows} loaded=${load.rowsLoaded} silver=${report.silverRowsAfter}`);
    return { syncId, sourceRows, rowsSynced: load.rowsLoaded, promoted: report };
  } catch (err) {
    console.error(`[aks-${c.slug}] failed: ${err.message}`);
    await ops.syncFinish(syncId, { status: 'FAILED', error: err.message, startedMs: started });
    throw err;
  }
}

// SQL Server gives '' for an empty string; Snowflake would keep it as a value
// that never matches IS NULL. Normalise at the boundary (plan sheet 08).
function normalise(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') { const t = v.trim(); return t === '' ? null : t; }
  return v;
}

/* ── Routes, generated per sync ───────────────────────────────────────────── */
for (const [slug, conf] of Object.entries(SYNCS)) {

  // POST /:slug — start. Returns immediately; the work continues in background.
  router.post(`/${slug}`, requirePermission(conf.perm), asyncHandler(async (req, res) => {
    const c = cfg(slug);
    const fy = req.body && (req.body.fy ?? req.body.FY);
    const week = req.body && (req.body.fy_week ?? req.body.week);
    if (c.fyCol && !fy) return res.status(400).json({ error: 'fy is required' });

    // Same 409 guard as the live endpoint: a second concurrent sync of the same
    // type would race the first one's REPLACE_SCOPE delete.
    const running = Number(await sf.scalar(`
      SELECT COUNT(*) FROM ${sf.SCHEMA.OPS}.SYNC_LOG
      WHERE SYNC_TYPE = @t AND STATUS = 'RUNNING'`, { t: c.type }));
    if (running > 0) {
      return res.status(409).json({ error: 'A sync is already running — check status first' });
    }

    const user = (req.user && req.user.username) || null;
    // Respond first, matching the live fire-and-forget contract.
    res.json({ message: 'Sync started', logId: null, fy: fy || null, fy_week: week ? parseInt(week, 10) : null });
    setImmediate(() => { runSync(c, { fy, week, user }).catch(() => { /* logged + recorded in SYNC_LOG */ }); });
  }));

  // GET /:slug-status — last 10 runs, same field names as the live endpoint.
  router.get(`/${slug}-status`, requirePermission(conf.perm), asyncHandler(async (req, res) => {
    const c = cfg(slug);
    const rows = await sf.query(`
      SELECT SYNC_ID AS ID, FY, SCOPE_JSON:week::NUMBER AS FY_WEEK, STATUS,
             ROWS_SYNCED, SOURCE_ROWS, ERROR_MSG, STARTED_AT, COMPLETED_AT, DURATION_MS
      FROM ${sf.SCHEMA.OPS}.SYNC_LOG
      WHERE SYNC_TYPE = @t
      ORDER BY STARTED_AT DESC
      LIMIT 10`, { t: c.type });
    res.json(rows);
  }));

  // GET /:slug-count — target row count + last synced, for the page header.
  router.get(`/${slug}-count`, requirePermission(conf.perm), asyncHandler(async (req, res) => {
    const c = cfg(slug);
    const row = await sf.queryOne(`
      SELECT COUNT(*) AS TOTAL_ROWS FROM ${sf.SCHEMA.SILVER}.${c.spec.silver}`);
    const last = await sf.queryOne(`
      SELECT MAX(COMPLETED_AT) AS LAST_SYNCED FROM ${sf.SCHEMA.OPS}.SYNC_LOG
      WHERE SYNC_TYPE = @t AND STATUS = 'SUCCESS'`, { t: c.type });
    res.json({ total_rows: Number(row?.TOTAL_ROWS ?? 0), last_synced: last?.LAST_SYNCED ?? null });
  }));

  // GET /:slug-fys — distinct FYs available in the SOURCE, so the page's picker
  // offers what can actually be synced rather than what is already loaded.
  if (conf.fyCol) {
    router.get(`/${slug}-fys`, requirePermission(conf.perm), asyncHandler(async (req, res) => {
      const c = cfg(slug);
      const pool = await getPool();
      const r = await pool.request().query(`
        SELECT DISTINCT ${tq(c.fyCol)} AS FY
        FROM ${dbOf(c)}.dbo.[${c.src}] WITH (NOLOCK)
        WHERE ${tq(c.fyCol)} IS NOT NULL AND ${tq(c.fyCol)} <> ''
        ORDER BY ${tq(c.fyCol)} DESC`);
      res.json(r.recordset.map(x => x.FY));
    }));
  }

  // GET /:slug-weeks?fy=X — weekly ref data only.
  if (conf.weekCol) {
    router.get(`/${slug}-weeks`, requirePermission(conf.perm), asyncHandler(async (req, res) => {
      const c = cfg(slug);
      if (!req.query.fy) return res.status(400).json({ error: 'fy is required' });
      const pool = await getPool();
      const r = await pool.request()
        .input('fy', sql.NVarChar(20), String(req.query.fy))
        .query(`
          SELECT DISTINCT ${tq(c.weekCol)} AS WK
          FROM ${dbOf(c)}.dbo.[${c.src}] WITH (NOLOCK)
          WHERE ${tq(c.fyCol)} = @fy AND ${tq(c.weekCol)} IS NOT NULL
          ORDER BY ${tq(c.weekCol)}`);
      res.json(r.recordset.map(x => x.WK));
    }));
  }
}

// GET /sync-list — every sync, its target and current state. One call for a
// dashboard instead of six polls.
router.get('/sync-list', asyncHandler(async (req, res) => {
  const out = [];
  for (const [slug, conf] of Object.entries(SYNCS)) {
    const c = cfg(slug);
    let rows = null, last = null, status = null;
    try {
      rows = Number(await sf.scalar(`SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${c.spec.silver}`));
      const r = await sf.queryOne(`
        SELECT STATUS, COMPLETED_AT FROM ${sf.SCHEMA.OPS}.SYNC_LOG
        WHERE SYNC_TYPE = @t ORDER BY STARTED_AT DESC LIMIT 1`, { t: c.type });
      status = r?.STATUS ?? null;
      last = r?.COMPLETED_AT ?? null;
    } catch (_) { /* report nulls rather than failing the whole list */ }
    out.push({
      key: slug, label: conf.label, syncType: conf.type,
      source: `${dbOf(conf)}.dbo.${conf.src}`,
      bronze: `AKS_BRONZE.${c.spec.bronze}`, silver: `AKS_SILVER.${c.spec.silver}`,
      mode: c.spec.mode, fyScoped: !!conf.fyCol,
      silverRows: rows, lastStatus: status, lastCompletedAt: last,
    });
  }
  res.json({ count: out.length, syncs: out });
}));

module.exports = router;
module.exports.SYNCS = SYNCS;
// Exported so the sync can be driven directly from a script or a test without
// going through HTTP auth — the migration's historical load (P1.6) needs exactly
// that, and so does verifying a sync before wiring the page to it.
module.exports.runSync = runSync;
module.exports.cfg = cfg;
module.exports._buildSourceSql = buildSourceSql;
