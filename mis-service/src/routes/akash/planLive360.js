'use strict';
/* ============================================================================
   planLive360.js — Plan Live 360
   ----------------------------------------------------------------------------
   Mounted at /api/aks-plan360. Serves the one page that reads all four monthly
   plans together: Sale, Space, Transfer In (store grain) and Purchase (RDC
   grain). Every object it reads is created by db-scripts/355_plan_live_360.sql
   and nothing here writes.

   WHY A SEPARATE FILE, NOT MORE OF salePlan.js
     salePlan.js is 8,000+ lines and 105 endpoints for ONE plan. This surface
     spans four, so filing it under any one of them would be wrong, and a fifth
     module keeps the blast radius of a change here to this page.

   WHAT THIS MODULE DELIBERATELY DOES NOT DO
     It does not re-derive, re-scale or reconcile anything. All of that lives in
     the views — the unit normalisation (MTF quantities are stored in thousands),
     the key spine, the NULL-not-zero rule, the session-drift detection. A
     handler that quietly applied its own arithmetic would mean the page and
     anyone reading the view in Snowflake saw different numbers, which is the
     exact failure this whole surface exists to prevent.

   THE READER MUST BE ABLE TO SEE WHICH PLAN ANSWERED
     /months carries the per-source health AND the lineage row. That is not
     decoration: as of writing, the sale columns show a plan saved 03 Sep while
     Transfer In and Purchase were computed from one saved 24 Aug, because the
     newer session wrote no day-wise rows. A combined grid that cannot say so is
     worse than four separate pages, because the mismatch looks like arithmetic.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }      = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM_VIEW   = 'aks_plan360:view';
const PERM_EXPORT = 'aks_plan360:export';

const G   = sf.SCHEMA.GOLD;
const OPS = sf.SCHEMA.OPS;

/* The VIEWS are the definition (db-scripts/355). The TABLES are what the page
   reads (db-scripts/357). That split is not an optimisation detail — it is why
   this page is usable at all. Measured on one month of the store view:
   COUNT(*) 5,085 ms; 500 rows with ORDER BY and OFFSET 120,000 5,447 ms; and
   500 rows with NO sort and NO offset still 4,261 ms. The last number is the
   one that matters: the cost is rebuilding a three-way join and a UNION spine
   over ~5M rows on every request, not paging it. */
const V_STORE  = `${G}.VW_PLAN_LIVE_360`;
const V_RDC    = `${G}.VW_PLAN_LIVE_360_RDC`;
const V_HEALTH = `${G}.VW_PLAN_LIVE_360_HEALTH`;
const V_LINE   = `${G}.VW_PLAN_LIVE_360_LINEAGE`;

const T_STORE  = `${G}.PLAN_LIVE_360_MAT`;
const T_RDC    = `${G}.PLAN_LIVE_360_RDC_MAT`;
const T_HEALTH = `${G}.PLAN_LIVE_360_HEALTH_MAT`;
const T_LINE   = `${G}.PLAN_LIVE_360_LINEAGE_MAT`;
const T_STATE  = `${OPS}.PLAN_LIVE_360_STATE`;

/* ── Staleness ──────────────────────────────────────────────────────────────
   The high-water mark of each of the four sources. Anything that changes a
   plan moves one of these: saving a month plan writes MONTH_PLAN_SAVE_LOG,
   accepting a space plan writes SP_SAVE_LOG, and the two monthly engines stamp
   CREATED_AT on the rows they write.

   It costs 125 ms — against 3.5 s for the health view and 4-5 s for one page
   of the grid — which is what makes it affordable to ask "is this snapshot
   still current?" on every single page load.

   Deliberately NOT a row count. A re-run that replaces a month with the same
   number of rows would leave a count unchanged while every value differed. */
const SIGNATURE_SQL = `
  SELECT COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID))
                   FROM ${OPS}.MONTH_PLAN_SAVE_LOG), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID))
                   FROM ${OPS}.SP_SAVE_LOG), '-')         || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(CREATED_AT)) FROM ${G}.MTF_IN_PLAN), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(CREATED_AT)) FROM ${G}.MTF_PP_PLAN), '-') AS SIG`;

/* Same escaping helper as the sale-plan routes, for the same reason: values are
   interpolated into IN-lists, and every one of them goes through this. Column
   names are never interpolated — they are looked up in the whitelists below. */
const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const inList = vals => vals.map(v => `'${esc(v)}'`).join(',');

/* ── Export concurrency ─────────────────────────────────────────────────────
   Same gate and same number as salePlan.js. The constraint is this host's Node
   heap, and this page's export is another large one competing for it.        */
let _exportActive = 0;
const MAX_EXPORTS = 2;
function busy(res) {
  if (_exportActive >= MAX_EXPORTS) {
    res.status(503).json({
      error: 'Server busy with other exports. Please retry in a moment.',
      retry_after_ms: 10000,
    });
    return true;
  }
  return false;
}

/* ── Column contracts ───────────────────────────────────────────────────────
   One spec per grain, and it drives everything: the projected SELECT, the sort
   whitelist, the filter whitelist and the Excel header row. Defining it once is
   what stops the export and the grid drifting apart — a column added to the
   grid and forgotten in the export is the classic bug on pages like this.

   `t` is the cell type, which is all the frontend and ExcelJS need to know:
     s  string     q  quantity (raw units)   v  value (rupees)
     n  plain number (days, counts)          b  boolean coverage flag
     d  timestamp
   ------------------------------------------------------------------------- */
const STORE_COLS = [
  { k: 'MONTH_LABEL',         h: 'Month',            t: 's', w: 11, grp: 'IDENTITY' },
  { k: 'ST_CD',               h: 'Store',            t: 's', w: 10, grp: 'IDENTITY' },
  { k: 'ST_NM',               h: 'Store Name',       t: 's', w: 20, grp: 'IDENTITY' },
  { k: 'RDC_CD',              h: 'RDC',              t: 's', w:  8, grp: 'IDENTITY' },
  { k: 'MAJ_CAT',             h: 'Category',         t: 's', w: 26, grp: 'IDENTITY' },
  { k: 'SSN',                 h: 'Season',           t: 's', w: 10, grp: 'IDENTITY' },

  { k: 'SALE_W_Q',            h: 'Sale Qty (W/STR)', t: 'q', w: 15, grp: 'SALE' },
  { k: 'SALE_W_V',            h: 'Sale Val (W/STR)', t: 'v', w: 15, grp: 'SALE' },
  { k: 'SALE_WO_Q',           h: 'Sale Qty (WO STR)',t: 'q', w: 15, grp: 'SALE' },
  { k: 'SALE_WO_V',           h: 'Sale Val (WO STR)',t: 'v', w: 15, grp: 'SALE' },

  { k: 'SPACE_DISP_Q',        h: 'Initial Disp Qty', t: 'q', w: 15, grp: 'SPACE' },

  { k: 'TRF_SALE_Q',          h: 'TRF Sale Qty',     t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_COVER_SALE_Q',    h: 'Cover Sale Qty',   t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_OP_STK',          h: 'Opening Stock',    t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_DISP_CL_Q',       h: 'Bgt Disp Cl Qty',  t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_IN_STK_Q',        h: 'Transfer In Qty',  t: 'q', w: 15, grp: 'TRF' },
  { k: 'TRF_CL_STK',          h: 'Closing Stock',    t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_SHORT_Q',         h: 'Short Qty',        t: 'q', w: 12, grp: 'TRF' },
  { k: 'TRF_EXCESS_Q',        h: 'Excess Qty',       t: 'q', w: 12, grp: 'TRF' },
  { k: 'TRF_COVER_DAY',       h: 'Cover Days',       t: 'n', w: 11, grp: 'TRF' },

  { k: 'HAS_SALE',            h: 'Has Sale',         t: 'b', w:  9, grp: 'COVERAGE' },
  { k: 'HAS_SPACE',           h: 'Has Space',        t: 'b', w:  9, grp: 'COVERAGE' },
  { k: 'HAS_TRF',             h: 'Has TRF',          t: 'b', w:  9, grp: 'COVERAGE' },
];

const RDC_COLS = [
  { k: 'MONTH_LABEL',         h: 'Month',            t: 's', w: 11, grp: 'IDENTITY' },
  { k: 'RDC_CD',              h: 'RDC',              t: 's', w:  8, grp: 'IDENTITY' },
  { k: 'RDC_NM',              h: 'RDC Name',         t: 's', w: 14, grp: 'IDENTITY' },
  { k: 'MAJ_CAT',             h: 'Category',         t: 's', w: 26, grp: 'IDENTITY' },
  { k: 'SSN_LIST',            h: 'Season',           t: 's', w: 12, grp: 'IDENTITY' },
  { k: 'STORES',              h: 'Stores',           t: 'n', w:  9, grp: 'IDENTITY' },

  { k: 'SALE_W_Q',            h: 'Sale Qty (W/STR)', t: 'q', w: 15, grp: 'SALE' },
  { k: 'SALE_W_V',            h: 'Sale Val (W/STR)', t: 'v', w: 15, grp: 'SALE' },
  { k: 'SPACE_DISP_Q',        h: 'Initial Disp Qty', t: 'q', w: 15, grp: 'SPACE' },

  { k: 'TRF_IN_STK_Q',        h: 'Transfer In Qty',  t: 'q', w: 15, grp: 'TRF' },
  { k: 'TRF_DISP_CL_Q',       h: 'Bgt Disp Cl Qty',  t: 'q', w: 14, grp: 'TRF' },
  { k: 'TRF_CL_STK',          h: 'Closing Stock',    t: 'q', w: 14, grp: 'TRF' },

  { k: 'PP_BGT_PUR_Q',        h: 'Purchase Qty',     t: 'q', w: 15, grp: 'PURCHASE' },
  { k: 'PP_POS_PO_RAISED',    h: 'PO Raised (+)',    t: 'q', w: 14, grp: 'PURCHASE' },
  { k: 'PP_NEG_PO_RAISED',    h: 'PO Raised (-)',    t: 'q', w: 14, grp: 'PURCHASE' },
  { k: 'PP_DC_STK_Q',         h: 'DC Stock',         t: 'q', w: 14, grp: 'PURCHASE' },
  { k: 'PP_DC_CL_STK_Q',      h: 'DC Closing Stock', t: 'q', w: 15, grp: 'PURCHASE' },
  { k: 'PP_TTL_TRF_OUT_Q',    h: 'PP Trf Out Qty',   t: 'q', w: 15, grp: 'PURCHASE' },
  { k: 'PP_DC_SHORT_Q',       h: 'DC Short',         t: 'q', w: 12, grp: 'PURCHASE' },
  { k: 'PP_DC_EXCESS_Q',      h: 'DC Excess',        t: 'q', w: 12, grp: 'PURCHASE' },

  /* The one genuine cross-plan check on the page. Zero is the healthy answer:
     the purchase engine builds its transfer-out demand by aggregating the very
     rows the TRF column sums, so a non-zero here means the two ran off
     different data. */
  { k: 'TRF_VS_PP_OUT_DIFF',  h: 'TRF vs PP Diff',   t: 'q', w: 14, grp: 'CHECK' },
  { k: 'HAS_STORE_PLANS',     h: 'Has Store Plans',  t: 'b', w: 12, grp: 'CHECK' },
  { k: 'HAS_PURCHASE',        h: 'Has Purchase',     t: 'b', w: 11, grp: 'CHECK' },
];

/* Per-grain configuration. `filterable` is what the header filter menu may ask
   for; `gaps` are the named exception filters. Both are closed sets — an
   unknown value is a 400, never an interpolated string. */
const GRAINS = {
  store: {
    view: T_STORE,          // the SNAPSHOT — see the T_/V_ note above
    src:  V_STORE,          // the view it is rebuilt from
    cols: STORE_COLS,
    filterable: ['ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN'],
    defaultOrder: 'ST_CD ASC, MAJ_CAT ASC',
    gaps: {
      no_trf:      'NOT HAS_TRF',
      no_space:    'NOT HAS_SPACE',
      no_sale:     'NOT HAS_SALE',
      sale_no_trf: 'HAS_SALE AND NOT HAS_TRF',
      complete:    'HAS_SALE AND HAS_SPACE AND HAS_TRF',
    },
    sheet: 'Plan 360 Store',
    file:  'PlanLive360_Store',
  },
  rdc: {
    view: T_RDC,
    src:  V_RDC,
    cols: RDC_COLS,
    filterable: ['RDC_CD', 'RDC_NM', 'MAJ_CAT'],
    defaultOrder: 'RDC_CD ASC, MAJ_CAT ASC',
    gaps: {
      no_purchase: 'NOT HAS_PURCHASE',
      no_store:    'NOT HAS_STORE_PLANS',
      /* IS DISTINCT FROM, not <>: a NULL diff means one side is absent, which
         is a coverage gap and already has its own filter — not a mismatch. */
      pp_mismatch: 'TRF_VS_PP_OUT_DIFF IS NOT NULL AND TRF_VS_PP_OUT_DIFF <> 0',
    },
    sheet: 'Plan 360 RDC',
    file:  'PlanLive360_RDC',
  },
};

function grainOf(req, res) {
  const g = String(req.query.grain || 'store').toLowerCase();
  if (!GRAINS[g]) {
    res.status(400).json({ error: `Unknown grain '${g}'. Expected 'store' or 'rdc'.` });
    return null;
  }
  return GRAINS[g];
}

/* ── WHERE builder ──────────────────────────────────────────────────────────
   month_id is required on every grid call and is parsed as an integer, so it
   cannot carry SQL. Everything else is optional and whitelist-gated.

   `skipCol` exists for the header filter menu: when the menu for MAJ_CAT is
   open it must list every category still reachable under the OTHER filters,
   including the ones currently unticked. Applying MAJ_CAT's own filter there
   would collapse the list to what is already selected.
   ------------------------------------------------------------------------- */
function buildWhere(q, cfg, { skipCol = null } = {}) {
  const parts = [];

  const monthId = parseInt(q.month_id, 10);
  if (!isNaN(monthId)) parts.push(`MONTH_ID = ${monthId}`);

  for (const col of cfg.filterable) {
    if (col === skipCol) continue;
    const v = q[col.toLowerCase()];
    if (v) parts.push(`${col} = '${esc(v)}'`);
  }

  /* col_filters: {"MAJ_CAT":["A","B"]} from the Excel-style header menu.
     Malformed JSON is ignored rather than fatal — the same choice the sale-plan
     routes make, because a filter the browser mangled should not blank a grid
     the user is looking at. */
  if (q.col_filters) {
    try {
      const cf = JSON.parse(q.col_filters);
      for (const [rawCol, vals] of Object.entries(cf)) {
        const col = String(rawCol).toUpperCase();
        if (!cfg.filterable.includes(col)) continue;
        if (col === skipCol) continue;
        if (!Array.isArray(vals) || !vals.length) continue;
        parts.push(`${col} IN (${inList(vals)})`);
      }
    } catch { /* ignored on purpose — see above */ }
  }

  if (q.gap) {
    const clause = cfg.gaps[String(q.gap).toLowerCase()];
    if (clause) parts.push(`(${clause})`);
  }

  return parts.length ? parts.join(' AND ') : '1 = 1';
}

function orderByOf(q, cfg) {
  const key = q.sort_col ? String(q.sort_col).toUpperCase() : null;
  const dir = q.sort_dir === 'desc' ? 'DESC' : 'ASC';
  const known = cfg.cols.some(c => c.k === key);
  if (!key || !known) return cfg.defaultOrder;
  /* NULLS LAST on every sort. Half these columns are NULL by design wherever a
     plan has no row, and a descending sort that opens on a screen of blanks
     reads as a broken page. */
  return `${key} ${dir} NULLS LAST`;
}

const selectList = cfg => ['MONTH_ID', ...cfg.cols.map(c => c.k)].join(', ');

/* ── GET /months ────────────────────────────────────────────────────────────
   Everything the page needs before it can draw a grid: which months exist, how
   healthy each source is in each month, and whether the four plans are even
   talking about the same sale plan. One call, two small queries.

   ROW_COUNT vs NON_ZERO_ROWS is the reason this endpoint is not just a list of
   month numbers. A source can be fully loaded and entirely zero — the space
   plan has been, for two months at a time — and row counts alone report that
   as healthy.
   ------------------------------------------------------------------------- */
router.get('/months', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const [health, lineage, state, sig] = await Promise.all([
    sf.query(`
      SELECT MONTH_ID, SOURCE, ROW_COUNT, NON_ZERO_ROWS, STORES, CATEGORIES,
             PROVENANCE_LABEL, LAST_WRITTEN
      FROM ${T_HEALTH}
      ORDER BY MONTH_ID, SOURCE`),
    sf.queryOne(`SELECT * FROM ${T_LINE}`),
    sf.queryOne(`SELECT * FROM ${T_STATE} WHERE ID = 1`),
    sf.scalar(SIGNATURE_SQL),
  ]);

  const byMonth = new Map();
  for (const r of health) {
    const id = Number(r.MONTH_ID);
    if (!byMonth.has(id)) byMonth.set(id, { month_id: id, label: monthLabel(id), sources: {} });
    byMonth.get(id).sources[r.SOURCE] = {
      rows:         Number(r.ROW_COUNT),
      non_zero:     Number(r.NON_ZERO_ROWS),
      stores:       r.STORES === null ? null : Number(r.STORES),
      categories:   Number(r.CATEGORIES),
      provenance:   r.PROVENANCE_LABEL,
      last_written: r.LAST_WRITTEN,
    };
  }

  const months = [...byMonth.values()].sort((a, b) => a.month_id - b.month_id);

  /* `stale` is the honest half of calling this page "Live": the snapshot is
     whatever the last refresh built, and the four plans have their own clocks.
     Never refreshed reads as stale too, so a page that has never been built
     says so instead of drawing an empty grid. */
  const built = state && state.STATUS === 'DONE';
  res.json({
    months,
    lineage: lineage || null,
    snapshot: {
      status:       state?.STATUS || 'NEVER',
      refreshed_at: state?.REFRESHED_AT || null,
      refreshed_by: state?.REFRESHED_BY || null,
      duration_ms:  state?.DURATION_MS == null ? null : Number(state.DURATION_MS),
      rows_store:   state?.ROWS_STORE  == null ? null : Number(state.ROWS_STORE),
      rows_rdc:     state?.ROWS_RDC    == null ? null : Number(state.ROWS_RDC),
      error:        state?.ERROR_MSG || null,
      stale:        !built || state.SIGNATURE !== sig,
    },
  });
}));

/* ── POST /refresh ──────────────────────────────────────────────────────────
   Rebuild all four snapshots from the views.

   INSERT OVERWRITE, not CREATE OR REPLACE. It is atomic — readers see the old
   contents until the new ones commit, never an empty table mid-rebuild — and
   it keeps the table object, so the GRANTs and the clustering key from
   db-scripts/357 survive. CREATE OR REPLACE would drop both on every refresh
   and need them re-applied, which is a permission outage waiting for the one
   rebuild that half-fails.

   Not automatic, and not triggered by page load. A rebuild is real warehouse
   time; every app warehouse is Small and AKS_WH_L is capped at one cluster, so
   an auto-refresh would let one person opening a tab queue work behind
   everyone else. The page reports staleness and offers the button.

   Single-flight. Two people pressing Refresh on a stale page is the expected
   case, not an edge case, and the second press should join the first rather
   than double the warehouse bill.
   ------------------------------------------------------------------------- */
let _refreshing = null;

async function runRefresh(username) {
  const t0 = Date.now();
  const sig = await sf.scalar(SIGNATURE_SQL);

  // Binds in this codebase are NAMED (@name) and params is an object — see
  // bindNamed() in db/snowflake.js. Positional '?' is silently not a bind.
  await sf.query(
    `UPDATE ${T_STATE} SET STATUS = 'RUNNING', REFRESHED_BY = @who, ERROR_MSG = NULL WHERE ID = 1`,
    { who: username || 'unknown' });

  try {
    /* Sequential, not parallel: the RDC view reads the store view, so building
       them at once would compute the store side twice on a Small warehouse. */
    await sf.query(`INSERT OVERWRITE INTO ${T_STORE}  SELECT * FROM ${V_STORE}`);
    await sf.query(`INSERT OVERWRITE INTO ${T_RDC}    SELECT * FROM ${V_RDC}`);
    await sf.query(`INSERT OVERWRITE INTO ${T_HEALTH} SELECT * FROM ${V_HEALTH}`);
    await sf.query(`INSERT OVERWRITE INTO ${T_LINE}   SELECT * FROM ${V_LINE}`);

    const [nStore, nRdc] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${T_STORE}`),
      sf.scalar(`SELECT COUNT(*) FROM ${T_RDC}`),
    ]);

    /* The signature is written LAST and is the one captured BEFORE the rebuild
       started. If a plan was saved while we were building, the stored
       signature will not match the live one on the next page load and the page
       correctly reports stale again — rather than stamping the snapshot with a
       signature describing data it does not contain. */
    const ms = Date.now() - t0;
    await sf.query(`
      UPDATE ${T_STATE}
         SET SIGNATURE = @sig, REFRESHED_AT = SYSDATE(), DURATION_MS = @ms,
             ROWS_STORE = @ns, ROWS_RDC = @nr, STATUS = 'DONE', ERROR_MSG = NULL
       WHERE ID = 1`, { sig, ms, ns: Number(nStore), nr: Number(nRdc) });

    console.log(`[aks plan360 refresh] ${nStore} store + ${nRdc} rdc rows in ${ms}ms by ${username}`);
    return { rows_store: Number(nStore), rows_rdc: Number(nRdc), duration_ms: ms };
  } catch (err) {
    await sf.query(
      `UPDATE ${T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @msg WHERE ID = 1`,
      { msg: String(err.message).slice(0, 2000) }).catch(() => {});
    throw err;
  }
}

router.post('/refresh', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  if (_refreshing) {
    // Join the run already in flight rather than starting a second one.
    const out = await _refreshing;
    return res.json({ ...out, joined: true });
  }
  _refreshing = runRefresh(req.user?.username).finally(() => { _refreshing = null; });
  try {
    const out = await _refreshing;
    res.json({ ...out, joined: false });
  } catch (err) {
    console.error('[aks plan360 refresh] failed:', err.message);
    res.status(500).json({ error: 'Refresh failed: ' + err.message });
  }
}));

function monthLabel(monthId) {
  const NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const y = Math.floor(monthId / 100);
  const m = monthId % 100;
  return `${NAMES[m - 1] || m}-${y}`;
}

/* ── GET /rows ──────────────────────────────────────────────────────────────
   The grid. Page + total, the same contract the Month Plan Live grid uses, so
   the frontend paging component carries over unchanged.

   The COUNT runs with the identical WHERE. It is a second query rather than a
   window function because a windowed count over 343k rows would be computed
   for every page; this one is answered from metadata and the same filters.
   ------------------------------------------------------------------------- */
router.get('/rows', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const cfg = grainOf(req, res); if (!cfg) return;
  if (!req.query.month_id) return res.status(400).json({ error: 'month_id required' });

  const limit  = Math.min(Math.max(1, Number(req.query.limit) || 500), 2000);
  const page   = Math.max(1, Number(req.query.page) || 1);
  const offset = (page - 1) * limit;
  const where  = buildWhere(req.query, cfg);
  const order  = orderByOf(req.query, cfg);

  /* In parallel, not sequentially. They are independent queries against the
     same snapshot and the pool holds several connections, so running them back
     to back just added one round trip to every page flip. */
  const [total, data] = await Promise.all([
    sf.scalar(`SELECT COUNT(*) FROM ${cfg.view} WHERE ${where}`).then(Number),
    sf.query(`
      SELECT ROW_NUMBER() OVER (ORDER BY ${order}) + ${offset} AS ID,
             ${selectList(cfg)}
      FROM ${cfg.view}
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ${limit} OFFSET ${offset}`),
  ]);

  res.json({ total, page, limit, data });
}));

/* ── GET /summary ───────────────────────────────────────────────────────────
   Per-plan totals for the month under the CURRENT filters, plus the coverage
   counts. The coverage counts are the point: "83,692 store-categories have a
   sale plan and no transfer-in" is the sentence management actually wants, and
   it is not visible anywhere in a paged grid.
   ------------------------------------------------------------------------- */
router.get('/summary', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const cfg = grainOf(req, res); if (!cfg) return;
  if (!req.query.month_id) return res.status(400).json({ error: 'month_id required' });
  const where = buildWhere(req.query, cfg);

  const measures = cfg.cols.filter(c => c.t === 'q' || c.t === 'v');
  const sums = measures.map(c => `SUM(${c.k}) AS ${c.k}`).join(', ');
  const flags = cfg.cols.filter(c => c.t === 'b')
    .map(c => `COUNT_IF(${c.k}) AS N_${c.k}, COUNT_IF(NOT ${c.k}) AS N_NOT_${c.k}`)
    .join(', ');

  const row = await sf.queryOne(`
    SELECT COUNT(*) AS ROWS_TOTAL, ${sums}, ${flags}
    FROM ${cfg.view} WHERE ${where}`);

  res.json(row || {});
}));

/* ── GET /col-values ────────────────────────────────────────────────────────
   Distinct values for one column, for the Excel-style header filter menu.
   Unknown column is a 400 that NAMES the allowed set — a silent 500 from a
   query that never compiled is how the purchase grid's ST_CD menu failed.
   ------------------------------------------------------------------------- */
router.get('/col-values', requirePermission(PERM_VIEW), asyncHandler(async (req, res) => {
  const cfg = grainOf(req, res); if (!cfg) return;
  const col = String(req.query.col || '').toUpperCase();
  if (!cfg.filterable.includes(col)) {
    return res.status(400).json({
      error: `Column '${col}' is not filterable at this grain.`,
      allowed: cfg.filterable,
    });
  }
  const where = buildWhere(req.query, cfg, { skipCol: col });
  const rows = await sf.query(`
    SELECT DISTINCT ${col} AS V FROM ${cfg.view}
    WHERE ${where} AND ${col} IS NOT NULL
    ORDER BY 1 LIMIT 5000`);
  res.json({ col, values: rows.map(r => r.V) });
}));

/* ── GET /export ────────────────────────────────────────────────────────────
   Streamed .xlsx of the filtered grid, via ExcelJS's WorkbookWriter fed by
   sf.stream — rows go from Snowflake into the ZIP without ever being held in
   an array. At 343k rows and ~25 columns, buffering this would put the service
   back in the OOM territory the streamed sale-plan export was written to escape.

   NULL is written as an empty cell, not 0. That is the same rule the grid
   renders and the view stores: a plan with no row for a key has said nothing,
   and an exported zero would be read as a plan of zero.
   ------------------------------------------------------------------------- */
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

router.get('/export', requirePermission(PERM_EXPORT), asyncHandler(async (req, res) => {
  const cfg = grainOf(req, res); if (!cfg) return;
  if (!req.query.month_id) return res.status(400).json({ error: 'month_id required' });
  if (busy(res)) return;
  _exportActive++;
  try {
    const ExcelJS = require('exceljs');
    const where = buildWhere(req.query, cfg);
    const order = orderByOf(req.query, cfg);
    const label = monthLabel(parseInt(req.query.month_id, 10));

    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${cfg.file}_${label}.xlsx"`);

    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
    const ws = wb.addWorksheet(cfg.sheet);
    ws.columns = cfg.cols.map(c => ({
      header: c.h, key: c.k, width: c.w,
      style: {
        numFmt: c.t === 'v' ? '#,##0.00' : c.t === 'q' ? '#,##0.00' : c.t === 'n' ? '#,##0.00' : '@',
        alignment: { vertical: 'middle', horizontal: (c.t === 's' || c.t === 'b') ? 'left' : 'right' },
      },
    }));
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    const boolKeys = new Set(cfg.cols.filter(c => c.t === 'b').map(c => c.k));
    const t0 = Date.now();
    const n = await sf.stream(
      `SELECT ${selectList(cfg)} FROM ${cfg.view} WHERE ${where} ORDER BY ${order}`,
      {},
      row => {
        const out = {};
        for (const c of cfg.cols) {
          const v = row[c.k];
          out[c.k] = boolKeys.has(c.k)
            ? (v ? 'Yes' : 'No')
            : (v === null || v === undefined ? null : v);   // NULL stays empty
        }
        ws.addRow(out).commit();
      });

    await ws.commit();
    await wb.commit();
    console.log(`[aks plan360 export] grain=${req.query.grain || 'store'} ${n} rows in ${Date.now() - t0}ms`);
  } catch (err) {
    console.error('[aks plan360 export] error:', err.message);
    // Once the ZIP has started streaming the status line is gone; the client
    // gets a truncated file and the cause is in the log. Same trade-off as the
    // sale-plan exports.
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
  } finally { _exportActive--; }
}));

module.exports = router;
