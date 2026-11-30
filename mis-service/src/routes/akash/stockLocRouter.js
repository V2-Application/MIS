'use strict';
/* ============================================================================
   akash/stockLocRouter.js — the shared engine behind Planning > Open Stock
   ----------------------------------------------------------------------------
   Store Stock (storeStockLoc.js) and DC Stock (dcStockLoc.js) are the same page
   over different SQL: stock on one date, split by location, grouped by any
   level of the product hierarchy. Each passes a config and gets a router with

     GET  /<slug>/last      saved dates + one date's rows (?date=), build state
     POST /<slug>/load      run the report for the picked options (background)
     POST /<slug>/sync-rev-rng-seg   add REV_RNG_SEG to a saved load, in place
     PUT  /<slug>/s-total   save one sum column's locations { key?, locs } (shared by every viewer)

   ── ONE SAVED LOAD PER STOCK DATE, REPLACED WHEN THAT DATE IS LOADED AGAIN ──
   Each date's load lives in its own table, <table>_<YYYYMMDD> (group-by
   columns differ between loads, so one shared table cannot hold them), listed
   in <metaTbl>. Loading a date again builds into <table>_BUILD and SWAPs it
   in, so that date's old rows are dropped, never stacked; other dates stay.

   cfg: { slug, tag, table, metaTbl, setTbl, dims: [name...],
          cols: value columns stored as "Q_<c>"/"V_<c>" (TOTAL last),
          pickable: the columns S.TOTAL may add up,
          sums?: the user-picked sum columns, [{ key, label }] (default one S_TOTAL "S.TOTAL").
                 Each key's pick is kept in <setTbl> as <key>_LOCS (so S_TOTAL stays S_TOTAL_LOCS),
          buildSql(opts): the report SQL, "_G"/"_N" + dims + Q_/V_ columns }
   ============================================================================ */

const express = require('express');
const zlib = require('zlib');

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const S = sf.SCHEMA.SILVER;
const BUILD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const MODULE = 'aks_open_stk';
const LIMITS = [1000, 5000, 20000, 50000];

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const sqlList = text => String(text || '').split(/[,\n]/).map(s => s.trim().toUpperCase()).filter(Boolean)
  .map(s => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
const sqlStr = v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

/* RVS_SEG (user, 06-Nov-2026): the range segment an article is re-filed under — the Contribution %
   (ARS) master "Range Segment override (MAJ_CAT x MRP)", AKS_ARS_CONT.MASTER_REV_RNG_SEG, for its
   (MAJ_CAT, MRP), else its own REG_SEG. The ARS VW_MASTER_PRODUCT rule (db-scripts/521): MRP is text on
   both sides, compared as NUMBER(18,2); the latest upload wins a key loaded twice.
   Used by Store / DC Stock and both monthly pages: RVS_CTE goes in the WITH list, rvsJoin(majExpr) in
   x's FROM, both only when RVS_SEG is grouped by.
   UPPERCASED for Store / DC Stock (user, 10-Nov-2026): the master holds a few lowercase segments
   (L_CIG_PANT 'v', 'p', 'sp'), which showed as values of their own next to V / P / SP. RVS_CTE_UP is
   that; RVS_CTE stays as uploaded for the monthly pages (not to be touched). */
const RVS_SEG_EXPR = "COALESCE(NULLIF(TRIM(rrs.RNG_SEG), ''), pv.RANGE_SEGMENT)";
const RVS_SRC = `SELECT UPPER(TRIM(MAJ_CAT)) MAJ_CAT, TRY_TO_NUMBER(MRP, 18, 2) MRP_N, RNG_SEG FROM V2RETAIL.AKS_ARS_CONT.MASTER_REV_RNG_SEG QUALIFY ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(MAJ_CAT)), TRY_TO_NUMBER(MRP, 18, 2) ORDER BY UPLOAD_DATETIME DESC NULLS LAST) = 1`;
const RVS_CTE = `rrs AS (${RVS_SRC})`;   // as uploaded: the monthly pages (mthStockRouter.js) use this one
// Store / DC Stock and the REV_RNG_SEG sync: the segment UPPERCASED (see above)
const RVS_SRC_UP = RVS_SRC.replace('MRP_N, RNG_SEG FROM', 'MRP_N, UPPER(TRIM(RNG_SEG)) RNG_SEG FROM');
const RVS_CTE_UP = `rrs AS (${RVS_SRC_UP})`;
const rvsJoin = majExpr => `LEFT JOIN rrs ON rrs.MAJ_CAT = UPPER(TRIM(${majExpr})) AND rrs.MRP_N = TRY_TO_NUMBER(pv.MRP, 18, 2)`;

/* The request, cleaned to exactly what the SQL may use. Also what is saved and handed back, so the
   page reopens on the same controls the table was built with. `stores` holds the site codes (stores
   on Store Stock, DCs on DC Stock). */
function cleanOpts(b, dims) {
  const want = new Set((Array.isArray(b.groupBy) ? b.groupBy : []).map(c => String(c).toUpperCase()));
  const limit = Number(b.limit);
  return {
    date: String(b.date || ''),
    groupBy: dims.filter(n => want.has(n)),
    stores: String(b.stores || '').slice(0, 4000),
    div: String(b.div || '').slice(0, 4000),
    majCat: String(b.majCat || '').slice(0, 4000),
    limit: LIMITS.includes(limit) ? limit : 5000,
  };
}

/* NEXT AUTO LOAD (user, 19-Nov-2026): the page shows when the scheduler will make the next saved date
   by itself. The Snowflake task T_OPEN_STOCK_DAILY (db-scripts/539) runs every 15 min from 05:00 to
   09:45 IST and loads YESTERDAY (IST) for Store Stock and DC Stock, skipping a date already loaded.
   So: if yesterday is not loaded and today's window is still open, the next try is the next 15-min
   tick; otherwise it is tomorrow 05:00 IST, for today's date. TASK_HISTORY says whether the task is
   still resumed (a SCHEDULED row); if this role cannot read it, the schedule alone is shown. */
const TASK_NAME = 'T_OPEN_STOCK_DAILY';
const IST_MS = 5.5 * 3600e3;
const istDay = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const istAt = (day, hh, mm) => Date.parse(`${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`);
let taskMemo = null;   // { at, val: { paused } | null }, shared by both pages
async function taskState() {
  if (taskMemo && Date.now() - taskMemo.at < 5 * 60e3) return taskMemo.val;
  let val = null;
  try {
    const rows = await sf.query(`SELECT STATE FROM TABLE(V2RETAIL.INFORMATION_SCHEMA.TASK_HISTORY(
        TASK_NAME => '${TASK_NAME}', SCHEDULED_TIME_RANGE_START => DATEADD('day', -3, CURRENT_TIMESTAMP()), RESULT_LIMIT => 100))`);
    if (rows.length) val = { paused: !rows.some(r => r.STATE === 'SCHEDULED') };
  } catch (_) { val = null; }
  taskMemo = { at: Date.now(), val };
  return val;
}
async function nextAutoLoad(loadedDates, now = Date.now()) {
  const task = await taskState();
  const base = { task: TASK_NAME, window: '05:00-09:45 IST, every 15 min', paused: !!(task && task.paused), known: !!task };
  const today = istDay(now);
  const yday = addDays(today, -1);
  const lastTick = istAt(today, 9, 45);
  if (!loadedDates.has(yday) && now <= lastTick) {
    const tick = Math.max(istAt(today, 5, 0), Math.ceil(now / 900e3) * 900e3);
    return { ...base, at: new Date(tick).toISOString(), date: yday, until: new Date(lastTick).toISOString() };
  }
  const tomorrow = addDays(today, 1);
  return { ...base, at: new Date(istAt(tomorrow, 5, 0)).toISOString(), date: today, until: new Date(istAt(tomorrow, 9, 45)).toISOString() };
}

function makeStockLocRouter(cfg) {
  const router = express.Router();
  const META = `${S}.${cfg.metaTbl}`;
  const SET_TBL = `${S}.${cfg.setTbl}`;
  const pickable = cfg.pickable;

  // ── state ───────────────────────────────────────────────────────────────────
  let building = null;   // { opts, startedAt, by } while a load runs
  let lastError = null;  // survives until the next load
  let metaReady = false;

  const dateTable = d => `${cfg.table}_${d.replace(/-/g, '')}`;
  /* A saved table's version: its load, plus the last REV_RNG_SEG sync (which adds a column in place
     without a new load). The caches below key on it. */
  const verKey = m => `${m.tbl}|${m.loadedAt}|${(m.opts && m.opts.revRngSyncAt) || ''}`;

  // /last response caches (see the route). Small LRUs: a 50,000-row load is ~40 MB as JSON,
  // ~4 MB gzipped, so only the few dates people flip between are kept.
  const rowsCache = new Map();   // `${tbl}|${loadedAt}` -> the "saved" object as JSON
  const gzCache = new Map();     // `${tbl}|${loadedAt}|${state JSON}` -> gzipped response
  const remember = (map, key, val) => {
    map.delete(key); map.set(key, val);
    while (map.size > (map === rowsCache ? 3 : 4)) map.delete(map.keys().next().value);
  };

  /* One META row per stock date, naming the table that holds it. The first Store Stock version kept
     a single undated load in SLV_ST_STOCK_LOC_SNAP; its row is given the date it was built for and
     keeps pointing at that table until that date is loaded again. */
  async function ensureMeta() {
    if (metaReady) return;
    await sf.query(`CREATE TABLE IF NOT EXISTS ${META} (
        OPTS VARCHAR, ROW_COUNT NUMBER, GROUPS NUMBER,
        LOADED_AT VARCHAR, LOADED_BY VARCHAR, LOAD_SECS NUMBER)`);
    await sf.ensureColumns(S, cfg.metaTbl, [{ name: 'AS_OF_DT', type: 'VARCHAR' }, { name: 'TBL', type: 'VARCHAR' },
      { name: 'FULL_TBL', type: 'NUMBER' }]);
    await sf.query(`UPDATE ${META} SET AS_OF_DT = TRY_PARSE_JSON(OPTS)['date']::VARCHAR, TBL = '${cfg.table}'
                     WHERE AS_OF_DT IS NULL`);
    metaReady = true;
  }

  /* The META list and the S.TOTAL pick are read on every page open; each is a Snowflake round
     trip (~0.5-1 s). Kept for a minute, and dropped at once when this server changes them (a load
     finishing, an S.TOTAL save). The minute covers a load run from ANOTHER server instance. */
  const TTL = 60 * 1000;
  let listMemo = null;   // { at, val }
  let sTotalMemo = null; // { at, val }: every sum's pick, { <key>: { locs, by, at } }
  const fresh = memo => memo && Date.now() - memo.at < TTL;

  async function savedList() {
    if (fresh(listMemo)) return listMemo.val;
    const val = await readSavedList();
    listMemo = { at: Date.now(), val };
    return val;
  }

  async function readSavedList() {
    await ensureMeta();
    const rows = await sf.query(`SELECT AS_OF_DT, TBL, OPTS, ROW_COUNT, GROUPS, LOADED_AT, LOADED_BY, LOAD_SECS, FULL_TBL
                                   FROM ${META} ORDER BY AS_OF_DT DESC`);
    return rows.map(r => {
      let opts = null;
      try { opts = JSON.parse(r.OPTS || 'null'); } catch (_) { opts = null; }
      return { date: r.AS_OF_DT, tbl: r.TBL, opts, rows: Number(r.ROW_COUNT || 0), groups: Number(r.GROUPS || 0),
               full: Number(r.FULL_TBL || 0) === 1,
               loadedAt: r.LOADED_AT, loadedBy: r.LOADED_BY, secs: Number(r.LOAD_SECS || 0) };
    });
  }

  async function runLoad(opts, user) {
    const target = dateTable(opts.date);
    const tmp = `${S}.${target}_BUILD`;
    const t0 = Date.now();
    building = { opts, startedAt: new Date().toISOString(), by: user };
    lastError = null;
    try {
      await ensureMeta();
      /* EVERY group is kept (user, 26-Oct-2026): the page still draws only the top <limit>, but its
         header filters ask this table (/filter, /distinct), so a filter counts and sums all rows,
         not just the ones the top <limit> happened to keep. */
      await sf.query(`CREATE OR REPLACE TABLE ${tmp} AS ${cfg.buildSql({ ...opts, limit: 0 })}`, {}, { warehouse: BUILD_WH, timeout: 3600 });
      const r = (await sf.query(`SELECT COUNT_IF("_G" = 0) AS N, MAX(IFF("_G" = 0, "_N", NULL)) AS G FROM ${tmp}`))[0] || {};

      // Replace THIS DATE's load, never add to it: the new result takes the date's table and the
      // old one is dropped. Other dates are untouched.
      const prev = (await readSavedList()).find(x => x.date === opts.date);
      if (await sf.tableExists(S, target)) {
        await sf.query(`ALTER TABLE ${tmp} SWAP WITH ${S}.${target}`);
        await sf.query(`DROP TABLE IF EXISTS ${tmp}`);
      } else {
        await sf.query(`ALTER TABLE ${tmp} RENAME TO ${S}.${target}`);
      }
      if (prev && prev.tbl && prev.tbl !== target) await sf.query(`DROP TABLE IF EXISTS ${S}.${prev.tbl}`);

      const secs = Math.round((Date.now() - t0) / 1000);
      await sf.transaction(async (x) => {
        await x(`DELETE FROM ${META} WHERE AS_OF_DT = ${sqlStr(opts.date)}`);
        await x(`INSERT INTO ${META} (AS_OF_DT, TBL, OPTS, ROW_COUNT, GROUPS, LOADED_AT, LOADED_BY, LOAD_SECS, FULL_TBL)
                 SELECT ${sqlStr(opts.date)}, ${sqlStr(target)}, ${sqlStr(JSON.stringify(opts))},
                        ${Math.min(Number(r.N || 0), opts.limit)}, ${Number(r.G || 0)}, ${sqlStr(new Date().toISOString())},
                        ${sqlStr(user)}, ${secs}, 1`);
      });
      listMemo = null;   // the new date shows on the next open
      console.log(`[${cfg.tag}] ${opts.date} by ${opts.groupBy.join(',')} loaded in ${secs}s by ${user} (${r.N} rows)`);
      /* REV RNG SEG with every Load (user, 20-Nov-2026), as the daily task does: still inside the
         load (building is set), so the page shows the date once both are done. A failed sync keeps
         the load; the button can retry it. */
      if (SYNC_NEED.every(d => opts.groupBy.includes(d))) {
        try {
          await syncRevRngSeg({ date: opts.date, tbl: target, opts }, user);
        } catch (e) {
          console.error(`[${cfg.tag}] ${opts.date} REV_RNG_SEG sync after load failed:`, e.message || e);
        }
      }
    } catch (e) {
      lastError = { at: new Date().toISOString(), opts, message: e.message || String(e) };
      console.error(`[${cfg.tag}] load failed:`, e.message || e);
      try { await sf.query(`DROP TABLE IF EXISTS ${tmp}`); } catch (_) { /* best effort */ }
    } finally {
      building = null;
    }
  }

  /* ── S.TOTAL: a user-picked sum of location columns ────────────────────────
     One shared setting (not per date, not per browser): the locations the page adds up into the
     S.TOTAL column. Kept in <setTbl> so it survives restarts and every viewer sees the same
     column. The sum itself is done on the page over the loaded rows. */
  let setReady = false;
  async function ensureSettings() {
    if (setReady) return;
    await sf.query(`CREATE TABLE IF NOT EXISTS ${SET_TBL} (
        KEY VARCHAR, VAL VARCHAR, UPDATED_BY VARCHAR, UPDATED_AT VARCHAR)`);
    setReady = true;
  }
  /* The sum columns (DC Stock: MSA and GRT, 06-Nov-2026; Store Stock: the one S.TOTAL). Keys are
     server constants: they name SQL aliases and settings rows. */
  const SUMS = (cfg.sums && cfg.sums.length ? cfg.sums : [{ key: 'S_TOTAL', label: 'S.TOTAL' }])
    .filter(x => /^S_[A-Z0-9_]{1,30}$/.test(x.key));
  const SUM_KEYS = SUMS.map(x => x.key);
  const empty = () => ({ locs: [], pcts: {}, by: null, at: null });
  async function getSums() {
    if (fresh(sTotalMemo)) return sTotalMemo.val;
    try {
      await ensureSettings();
      // <key>_LOCS: the picked locations; <key>_PCTS (20-Nov-2026): { loc: % } for the ones not at 100%
      const rs = await sf.query(`SELECT KEY, VAL, UPDATED_BY, UPDATED_AT FROM ${SET_TBL}
        WHERE KEY IN (${SUM_KEYS.flatMap(k => [`'${k}_LOCS'`, `'${k}_PCTS'`]).join(',')})`);
      const val = Object.fromEntries(SUM_KEYS.map(k => [k, empty()]));
      const pctRows = {};
      for (const r of rs) {
        const key = String(r.KEY);
        if (key.endsWith('_PCTS')) {
          try { pctRows[key.replace(/_PCTS$/, '')] = JSON.parse(r.VAL || '{}'); } catch (_) { /* read as all 100% */ }
          continue;
        }
        let locs = [];
        try { locs = JSON.parse(r.VAL || '[]'); } catch (_) { locs = []; }
        val[key.replace(/_LOCS$/, '')] = { locs: pickable.filter(l => locs.includes(l)), pcts: {}, by: r.UPDATED_BY, at: r.UPDATED_AT };
      }
      for (const [k, p] of Object.entries(pctRows)) if (val[k]) val[k].pcts = cleanPcts(p, val[k].locs);
      sTotalMemo = { at: Date.now(), val };
      return val;
    } catch (e) {
      console.error(`[${cfg.tag}] S.TOTAL read failed:`, e.message || e);
      return Object.fromEntries(SUM_KEYS.map(k => [k, empty()]));   // not memoised: the next open retries
    }
  }

  // One stored row as the page holds it: { d: {dim: text}, q: {loc: qty}, v: {loc: value} }.
  const num = v => (v === null || v === undefined ? 0 : Number(v));
  const packer = dims => r => ({
    d: Object.fromEntries(dims.map(d => [d, r[d] === null || r[d] === undefined ? '' : String(r[d])])),
    q: Object.fromEntries(cfg.cols.map(t => [t, num(r[`Q_${t}`])])),
    v: Object.fromEntries(cfg.cols.map(t => [t, num(r[`V_${t}`])])),
  });

  /* The header filters as SQL over a saved table: { DIM: ['A', 'B', ''] } -> DIM IN ('A','B') OR
     DIM blank ('' is how the page shows a missing value). Unknown columns are ignored. */
  function filterWhere(filters, dims, skip) {
    const parts = ['"_G" = 0'];
    for (const [col, vals] of Object.entries(filters || {})) {
      if (col === skip || !dims.includes(col) || !Array.isArray(vals) || !vals.length) continue;
      const names = vals.filter(v => v !== '' && v != null).slice(0, 5000).map(sqlStr);
      const or = [];
      if (names.length) or.push(`${col} IN (${names.join(',')})`);
      if (vals.some(v => v === '' || v == null || v === 'NA')) or.push(`COALESCE(NULLIF(TRIM(TO_VARCHAR(${col})), ''), 'NA') = 'NA'`);
      parts.push(`(${or.join(' OR ')})`);
    }
    return parts.join(' AND ');
  }

  /* The value columns a saved table really has. A load saved before a column was added (e.g. the
     0099 split, 03-Nov-2026) lacks it, so the sums read a missing column as 0, not an error. */
  const colsCache = new Map();   // verKey(m) -> Set of column names
  async function tableCols(m) {
    const key = verKey(m);
    if (!colsCache.has(key)) {
      remember(colsCache, key, new Set((await sf.columnsOf(S, m.tbl)).map(r => r.COLUMN_NAME)));
    }
    return colsCache.get(key);
  }

  async function savedFor(date) {
    const m = (await savedList()).find(x => x.date === date);
    if (!m || !m.tbl) return null;
    return m;
  }

  // JSON, gzipped when the browser takes it (a 50,000-row answer is ~40 MB as plain JSON)
  async function sendJson(req, res, obj) {
    const body = JSON.stringify(obj);
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return res.type('application/json').send(body);
    const gz = await new Promise((ok, bad) => zlib.gzip(body, { level: 6 }, (e, b) => (e ? bad(e) : ok(b))));
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    return res.send(gz);
  }

  // ── routes ────────────────────────────────────────────────────────────────

  /* The footer's S.TOTAL (user, 11-Nov-2026): "if I list them as zeroes then they should be added
     as zeroes in the end as well ... should not subtract anything". So the total is the SUM OF THE
     ROWS' S.TOTAL — each row (a load row, or a view group when gdims is given) clipped at 0 first —
     not max(the whole sum, 0), which let a row shown as 0 still pull the total down. */
  function footSums(tbl, w, gdims, sumPick, col) {
    if (!sumPick.length) return Promise.resolve(null);
    const parts = sumPick.flatMap(([k, locs, pcts]) => [[`SQ_${k}`, locSumSql(locs, col, 'Q_', pcts)], [`SV_${k}`, locSumSql(locs, col, 'V_', pcts)]]);
    if (!gdims) {
      // a load row is already one group of the load's own Group by
      return sf.queryOne(`SELECT ${parts.map(([a, e]) => `SUM(GREATEST(${e}, 0)) AS "${a}"`).join(', ')}
        FROM ${tbl} WHERE ${w}`, {}, { timeout: 600 });
    }
    return sf.queryOne(`SELECT ${parts.map(([a]) => `SUM(GREATEST("${a}", 0)) AS "${a}"`).join(', ')}
      FROM (SELECT ${parts.map(([a, e]) => `SUM(${e}) AS "${a}"`).join(', ')}
              FROM ${tbl} WHERE ${w} GROUP BY ${gdims.join(', ')})`, {}, { timeout: 600 });
  }

  /* POST /<slug>/foot-sums { date, filters?, sums: { <key>: [locations] }, groupBy?: [dims] }
     Only the footer's S.TOTAL (see footSums) — for a page that holds just the top rows of a load
     and needs no /filter (no filter, no view Group by), so its footer still adds every row. */
  router.post(`/${cfg.slug}/foot-sums`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const m = await savedFor(String(b.date || ''));
    if (!m) return res.status(404).json({ error: 'That date is not loaded.' });
    if (!m.full) return res.json({ full: false });
    const dims = (m.opts && m.opts.groupBy) || [];
    const have = await tableCols(m);
    const col = c => (have.has(c) ? `"${c}"` : '0');
    const sumPick = askedSums(b.sums, b.pcts);
    const want = new Set((Array.isArray(b.groupBy) ? b.groupBy : []).map(c => String(c).toUpperCase()));
    const gdims = dims.filter(d => want.has(d));
    const regroup = gdims.length > 0 && gdims.length < dims.length;
    const r = (await footSums(`${S}.${m.tbl}`, filterWhere(b.filters, dims), regroup ? gdims : null, sumPick, col)) || {};
    res.json({ full: true, sums: Object.fromEntries(sumPick.map(([k]) => [k, { q: num(r[`SQ_${k}`]), v: num(r[`SV_${k}`]) }])) });
  }));

  /* POST /<slug>/filter { date, filters: { DIM: [values] }, sums: { <key>: [locations] }, groupBy?: [dims] }
     The header filters run over EVERY group of a saved load, not only the top <limit> on the page:
     the real number of matching rows, their totals (S.TOTAL = max(sum of the picked locs, 0)) and
     the top <limit> of them by total. A load saved before 26-Oct-2026 kept only its top rows:
     { full: false }, and the page filters what it has. */
  router.post(`/${cfg.slug}/filter`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const m = await savedFor(String(b.date || ''));
    if (!m) return res.status(404).json({ error: 'That date is not loaded.' });
    if (!m.full) return res.json({ full: false });
    const dims = (m.opts && m.opts.groupBy) || [];
    const w = filterWhere(b.filters, dims);
    const have = await tableCols(m);
    const col = c => (have.has(c) ? `"${c}"` : '0');
    // { sums: { <key>: [locations] } }; a page from before 06-Nov-2026 sends sLocs (= S_TOTAL)
    const sumPick = askedSums((b.sums && typeof b.sums === 'object') ? b.sums : { S_TOTAL: b.sLocs }, b.pcts);
    const sums = cfg.cols.flatMap(t => [`SUM(${col(`Q_${t}`)}) AS "Q_${t}"`, `SUM(${col(`V_${t}`)}) AS "V_${t}"`]);
    const sTot = sumPick.flatMap(([k, locs, pcts]) => [
      // S.TOTAL (11-Nov-2026): the picked locations summed as they are, negatives included; only a
      // negative end sum (of the whole group / total) becomes 0. Each location at its % (20-Nov-2026).
      `${sTotalSql(locs, col, 'Q_', pcts)} AS "SQ_${k}"`,
      `${sTotalSql(locs, col, 'V_', pcts)} AS "SV_${k}"`]);
    const putSums = (p, r) => { for (const [k] of sumPick) { p.q[k] = num(r[`SQ_${k}`]); p.v[k] = num(r[`SV_${k}`]); } };
    const tbl = `${S}.${m.tbl}`;
    const limit = Number(m.opts && m.opts.limit) || 50000;
    /* The page's view Group by (fewer columns than the load): the server sums EVERY matching row
       to those columns, so no grouped row is built from only the top <limit> load rows. */
    const want = new Set((Array.isArray(b.groupBy) ? b.groupBy : []).map(c => String(c).toUpperCase()));
    const gdims = dims.filter(d => want.has(d));
    const regroup = gdims.length > 0 && gdims.length < dims.length;
    const [tot, rows, grp, foot] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS "N", ${sums.join(', ')} FROM ${tbl} WHERE ${w}`, {}, { timeout: 600 }),
      regroup
        ? sf.query(`SELECT ${gdims.join(', ')}, ${[...sums, ...sTot].join(', ')} FROM ${tbl} WHERE ${w}
            GROUP BY ${gdims.join(', ')} ORDER BY "Q_TOTAL" DESC NULLS LAST LIMIT ${limit}`, {}, { timeout: 600 })
        : sf.query(`SELECT * FROM ${tbl} WHERE ${w} ORDER BY "Q_TOTAL" DESC NULLS LAST LIMIT ${limit}`, {}, { timeout: 600 }),
      regroup
        ? sf.queryOne(`SELECT COUNT(*) AS "N" FROM (SELECT 1 FROM ${tbl} WHERE ${w} GROUP BY ${gdims.join(', ')})`, {}, { timeout: 600 })
        : null,
      footSums(tbl, w, regroup ? gdims : null, sumPick, col),
    ]);
    const total = packer(dims)(tot || {});
    putSums(total, foot || {});
    const loadRows = Number((tot && tot.N) || 0);
    if (!regroup) return sendJson(req, res, { full: true, groups: loadRows, loadRows, total, rows: rows.map(packer(dims)) });
    // grouped rows carry their own S.TOTAL (max(sum of the picked locs over the group, 0))
    const pack = packer(gdims);
    const out = rows.map(r => {
      const p = pack(r);
      putSums(p, r);
      return p;
    });
    return sendJson(req, res, { full: true, groupBy: gdims, groups: Number((grp && grp.N) || 0), loadRows, total, rows: out });
  }));

  /* GET /<slug>/distinct?date&col&search&filters=<json> — one header filter's values over every
     group of the load, narrowed by the OTHER filters; first 500. */
  router.get(`/${cfg.slug}/distinct`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const m = await savedFor(String(req.query.date || ''));
    if (!m || !m.full) return res.json({ full: false, values: [], capped: false });
    const dims = (m.opts && m.opts.groupBy) || [];
    const col = String(req.query.col || '');
    if (!dims.includes(col)) return res.json({ full: true, values: [], capped: false });
    let filters = {};
    try { filters = JSON.parse(req.query.filters || '{}'); } catch (_) { filters = {}; }
    const s = String(req.query.search || '').trim().slice(0, 100);
    const rows = await sf.query(`SELECT DISTINCT NVL(${col}, '') AS "V" FROM ${S}.${m.tbl}
        WHERE ${filterWhere(filters, dims, col)}${s ? ` AND ${col} ILIKE ${sqlStr(`%${s}%`)}` : ''}
        ORDER BY 1 LIMIT 501`, {}, { timeout: 600 });
    res.json({ full: true, values: rows.slice(0, 500).map(r => String(r.V)), capped: rows.length > 500 });
  }));

  /* ── PIVOT (04-Nov-2026) — the Monthly pages' pivot (components/AsnPivot.jsx) on the saved dates ──
     The picked saved dates across the top (one column block each), the picked row columns down the
     side, the picked measures summed per cell over EVERY group of each date's load (not the top
     <limit> the grid holds), header filters, sort, Grand Total, .xlsx / .csv.
       ?key=<viewed date> &parts=[{months:[YYYYMMDD…]}] &group_cols=SEG,DIV &metric_cols=Q_TOTAL,V_0001
       &col_filters={"DIV":["MENS"]} &sort_col=<dim | <YYYYMMDD>__<metric>> &sort_dir &page &limit
     Measures: Q_<loc> / V_<loc> for every location and TOTAL; Q_S_TOTAL / V_S_TOTAL = the saved
     S.TOTAL (max(loc, 0) per load row). Each picked date must be a full load holding every picked
     row column. Cells are "<YYYYMMDD>__<metric>", the shape streamPivotExport (salePlan.js) writes. */
  const pvNum = d => d.replace(/-/g, '');
  const pvErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
  async function pvDates(q, gd) {
    const list = await savedList();
    let parts = [];
    try { parts = JSON.parse(q.parts || '[]'); } catch (_) { parts = []; }
    const want = new Set((Array.isArray(parts) ? parts : []).flatMap(p => (Array.isArray(p && p.months) ? p.months : [])).map(String));
    const picked = list.filter(m => m.tbl && want.has(pvNum(m.date))).sort((a, b) => a.date.localeCompare(b.date));
    if (!picked.length) throw pvErr('Pick at least one saved date.');
    const bad = picked.filter(m => !m.full || !gd.every(d => ((m.opts && m.opts.groupBy) || []).includes(d)));
    if (bad.length) {
      throw pvErr(`${bad.map(m => m.date.split('-').reverse().join('-')).join(', ')}: not loaded with `
        + `every picked row column (${gd.join(', ')}) over all its rows — untick it, or load that date again with those columns.`);
    }
    return picked;
  }
  async function pvCtx(q) {
    const base = await savedFor(String(q.key || ''));
    if (!base) throw pvErr('That date is not loaded — load it again.', 404);
    const dims = (base.opts && base.opts.groupBy) || [];
    const gd = [...new Set(String(q.group_cols || '').split(',').map(s => s.trim().toUpperCase()))].filter(d => dims.includes(d));
    if (!gd.length) throw pvErr(`Pick at least one row column of the load: ${dims.join(', ')}`);
    const picked = await pvDates(q, gd);
    const sumVal = await getSums();
    const sumLocs = k => (sumVal[k] && sumVal[k].locs) || [];
    const sumPcts = k => (sumVal[k] && sumVal[k].pcts) || {};
    const okMetric = k => /^[QV]_/.test(k) && (cfg.cols.includes(k.slice(2)) || (SUM_KEYS.includes(k.slice(2)) && sumLocs(k.slice(2)).length > 0));
    const metrics = [...new Set(String(q.metric_cols || '').split(',').map(s => s.trim().toUpperCase()))].filter(okMetric);
    if (!metrics.length) throw pvErr('Pick at least one measure.');
    let filters = {};
    try { filters = JSON.parse(q.col_filters || '{}'); } catch (_) { filters = {}; }
    filters = Object.fromEntries(Object.entries(filters || {}).filter(([c]) => gd.includes(c)));
    const w = filterWhere(filters, gd);
    const cellKeys = picked.flatMap(m => metrics.map(k => `${pvNum(m.date)}__${k}`));
    // one UNION ALL leg per date: its own cells filled, every other date's cells 0
    const legs = await Promise.all(picked.map(async m => {
      const have = await tableCols(m);
      const col = c => (have.has(c) ? `NVL("${c}", 0)` : '0');
      const expr = k => (SUM_KEYS.includes(k.slice(2))
        ? `(${sumLocs(k.slice(2)).map(l => pctSql(col(`${k[0]}_${l}`), sumPcts(k.slice(2))[l])).join(' + ')})`   // max(.., 0) on the summed cell (sAgg)
        : col(k));
      const cells = picked.flatMap(o => metrics.map(k => `${o === m ? expr(k) : '0'} AS "${pvNum(o.date)}__${k}"`));
      return `SELECT ${[...gd.map(d => `COALESCE(NULLIF(TRIM(TO_VARCHAR(${d})), ''), 'NA') AS "${d}"`), ...cells].join(', ')} FROM ${S}.${m.tbl} WHERE ${w}`;
    }));
    const unionSql = legs.join('\n UNION ALL \n');
    // S.TOTAL cells: the summed picked locations, negatives included; a negative end sum shows 0
    // rounded only here, after the sum: loads keep decimals so fractional stock adds up exactly
    const sAgg = k => (SUM_KEYS.includes(k.split('__')[1].slice(2)) ? `ROUND(GREATEST(SUM("${k}"), 0))` : `ROUND(SUM("${k}"))`);
    const groupSql = `SELECT ${[...gd.map(d => `"${d}"`), ...cellKeys.map(k => `${sAgg(k)} AS "${k}"`)].join(', ')}
      FROM (${unionSql}) GROUP BY ${gd.map(d => `"${d}"`).join(', ')}`;
    const sc = String(q.sort_col || '');
    const dir = String(q.sort_dir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const order = gd.includes(sc.toUpperCase()) ? `"${sc.toUpperCase()}" ${dir}`
      : cellKeys.includes(sc) ? `"${sc}" ${dir} NULLS LAST`
      : `"${cellKeys[cellKeys.length - metrics.length]}" DESC NULLS LAST`;   // the latest date's first measure
    const orderBy = `ORDER BY ${order}, ${gd.map(d => `"${d}"`).join(', ')}`;
    const periods = picked.map(m => ({ num: Number(pvNum(m.date)), label: m.date.split('-').reverse().join('-') }));
    return { gd, metrics, cellKeys, sAgg, unionSql, groupSql, orderBy, allSql: `SELECT * FROM (${groupSql}) ${orderBy}`, periods, picked, dims, date: base.date };
  }
  /* cfg.colLabel(code, date) renames a location the way the page does (DC Stock: PO_CM -> PO_PENDING_NOV-26),
     off the date being viewed, so the export's headers match the pivot on screen. */
  const pvMetricLabel = (k, date) => {
    const code = k.slice(2);
    const name = (SUMS.find(x => x.key === code) || {}).label || (cfg.colLabel && cfg.colLabel(code, date)) || code;
    return `${name} ${k[0] === 'Q' ? 'Q' : '₹'}`;
  };

  router.get(`/${cfg.slug}/pivot`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    let c;
    try { c = await pvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const [rows, tot] = await Promise.all([
      sf.query(`SELECT COUNT(*) OVER () AS "_N", p.* FROM (${c.groupSql}) p ${c.orderBy} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
      /* Grand Total = the rows as shown, added up (user, 12-Nov-2026): a row whose Σ is negative shows 0
         and adds 0, never subtracts. It was the Σ over the whole load (10 + -4 = 6 under rows showing
         10 and 0); now 10 + 0 = 10, the same rule as the table footer and the Excel / CSV Grand Total. */
      sf.queryOne(`SELECT ${c.cellKeys.map(k => `SUM("${k}") AS "${k}"`).join(', ')} FROM (${c.groupSql})`, {}, { timeout: 600 }),
    ]);
    let total = rows.length ? Number(rows[0]._N) : 0;
    if (!rows.length && page > 1) {
      const n = await sf.queryOne(`SELECT COUNT(*) AS "N" FROM (${c.groupSql})`, {}, { timeout: 600 });
      total = Number((n && n.N) || 0);
    }
    const totals = Object.fromEntries(c.cellKeys.map(k => [k, Number((tot && tot[k]) || 0)]));
    res.json({
      periods: c.periods, total_rows: total, totals,
      rows: rows.map(r => {
        const o = {};
        for (const d of c.gd) o[d] = r[d];
        for (const k of c.cellKeys) o[k] = Number(r[k] || 0);
        return o;
      }),
    });
  }));

  // one row column's values over every picked date's load, narrowed by the other filters
  router.get(`/${cfg.slug}/pivot-values`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const col = String(req.query.col || '').toUpperCase();
    let picked;
    try { picked = await pvDates(req.query, [col]); } catch (_) { return res.json([]); }
    let filters = {};
    try { filters = JSON.parse(req.query.col_filters || '{}'); } catch (_) { filters = {}; }
    const legs = picked.map(m => {
      const dims = (m.opts && m.opts.groupBy) || [];
      return `SELECT COALESCE(NULLIF(TRIM(TO_VARCHAR(${col})), ''), 'NA') AS "V" FROM ${S}.${m.tbl} WHERE ${filterWhere(filters, dims, col)}`;
    });
    const rows = await sf.query(`SELECT DISTINCT "V" FROM (${legs.join(' UNION ALL ')}) ORDER BY 1 LIMIT 5000`, {}, { timeout: 600 });
    res.json(rows.map(r => String(r.V)));
  }));

  // the whole pivot (every row) as .xlsx / .csv with a Grand Total row — Auto Sale's writers
  const pvExport = csv => asyncHandler(async (req, res) => {
    let c;
    try { c = await pvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const { streamPivotExport, streamPivotCsv } = require('./salePlan').pivotStreams;
    const name = `${String(cfg.tag || cfg.slug).replace(/[^A-Za-z0-9]+/g, '_')}_Pivot_${c.picked.map(m => pvNum(m.date)).join('_')}`;
    await (csv ? streamPivotCsv : streamPivotExport)(res, {
      sql: c.allSql, dimKeys: c.gd, metricKeys: c.metrics, periods: c.periods.map(p => p.num),
      labelOf: k => (c.metrics.includes(k) ? pvMetricLabel(k, c.date) : k),
      periodLabel: n => (c.periods.find(p => p.num === n) || {}).label || String(n),
      sheetName: 'Pivot', filename: `${name}.${csv ? 'csv' : 'xlsx'}`,
    });
  });
  router.get(`/${cfg.slug}/pivot-export`, requireAuth, requirePermission(`${MODULE}:view`), pvExport(false));
  router.get(`/${cfg.slug}/pivot-export-csv`, requireAuth, requirePermission(`${MODULE}:view`), pvExport(true));

  /* The saved dates, plus one date's rows: ?date=YYYY-MM-DD, or the NEWEST saved date (user,
     23-Nov-2026: the last run is the default - not whichever date was loaded most recently, which
     after a manual reload of an old date opened that old date). */
  router.get(`/${cfg.slug}/last`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const [list, sums] = await Promise.all([savedList(), getSums()]);
    const sTotal = sums.S_TOTAL || empty();
    const nextAuto = await nextAutoLoad(new Set(list.map(x => x.date))).catch(() => null);
    const state = { building, lastError, nextAuto, dims: cfg.dims, locs: cfg.cols.filter(c => c !== 'TOTAL'), limits: LIMITS, sTotal, sums, sumDefs: SUMS,
                    ...(cfg.extraState || {}),
                    dates: list.map(({ tbl, opts, ...rest }) => ({ ...rest, groupBy: opts ? opts.groupBy : [], revSyncAt: (opts && opts.revRngSyncAt) || null })) };
    // ?status=1: the dates and build state only — what the page polls while a load runs, so it does
    // not pull 50,000 rows every five seconds.
    if (req.query.status === '1') return res.json({ ...state, saved: undefined });
    const want = String(req.query.date || '');
    const m = list.find(x => x.date === want)
      || [...list].sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
    // a cached table needs no existence check: a reload of its date changes loadedAt (a new key)
    const cachedRows = m && rowsCache.has(verKey(m));
    if (!m || !m.tbl || (!cachedRows && !(await sf.tableExists(S, m.tbl)))) return res.json({ ...state, saved: null });

    /* CACHED IN MEMORY (user, 19-Oct-2026): every open re-read the whole saved table from
       Snowflake (4-8 s) and re-gzipped it, so each switch between Store Stock and DC Stock sat on
       "Opening the last load…". A saved table never changes after its load finishes — a reload of
       the date gets a new loadedAt — so its packed rows are kept per (table, loadedAt), and the
       finished (gzipped) response per (rows, state) for the common case of nothing else changing. */
    const rowsKey = verKey(m);
    let savedJson = rowsCache.get(rowsKey);
    if (!savedJson) {
      const opts = m.opts;
      // a full table holds every group: read only the total row and the top <limit>
      const top = opts && opts.limit ? `LIMIT ${Number(opts.limit) + 1}` : '';
      const rows = await sf.query(`SELECT * FROM ${S}.${m.tbl} ORDER BY "_G" DESC, "Q_TOTAL" DESC NULLS LAST ${top}`, {}, { timeout: 600 });
      const pack = packer((opts && opts.groupBy) || []);
      const totRow = rows.find(r => Number(r._G) === 1);
      savedJson = JSON.stringify({
        date: m.date, opts, loadedAt: m.loadedAt, loadedBy: m.loadedBy, secs: m.secs, groups: m.groups, full: m.full,
        total: totRow ? pack(totRow) : null,
        rows: rows.filter(r => Number(r._G) !== 1).slice(0, opts ? opts.limit : undefined).map(pack),
      });
      remember(rowsCache, rowsKey, savedJson);
    }
    const stateJson = JSON.stringify(state);
    // the saved rows spliced in as already-built JSON: { ...state, "saved": <rows> }
    const body = `${stateJson.slice(0, -1)}${stateJson.length > 2 ? ',' : ''}"saved":${savedJson}}`;
    // GZIPPED: a 50,000-row article load is ~38 MB of JSON and the app has no compression
    // middleware, so the browser sat on the download before it could even start drawing.
    // Mostly zeros and repeated keys, it shrinks ~10x.
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      const gzKey = `${rowsKey}|${stateJson}`;
      let gz = gzCache.get(gzKey);
      if (!gz) {
        gz = await new Promise((ok, bad) => zlib.gzip(body, { level: 6 }, (e, b) => (e ? bad(e) : ok(b))));
        remember(gzCache, gzKey, gz);
      }
      res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      return res.send(gz);
    }
    res.type('application/json').send(body);
  }));

  /* Save one sum column's locations: { key?: 'S_GRT' (default S_TOTAL), locs: ['0001', ...],
     pcts?: { '0001': 50 } }. Unknown names are dropped; an empty list removes the column. A location
     missing from pcts counts at 100%. */
  router.put(`/${cfg.slug}/s-total`, requireAuth, requirePermission(`${MODULE}:manage`), asyncHandler(async (req, res) => {
    const want = new Set((Array.isArray(req.body && req.body.locs) ? req.body.locs : []).map(String));
    const locs = pickable.filter(l => want.has(l));
    const pcts = cleanPcts(req.body && req.body.pcts, locs);
    const key = String((req.body && req.body.key) || 'S_TOTAL');
    if (!SUM_KEYS.includes(key)) return res.status(400).json({ error: `Unknown sum column "${key}".` });
    const user = (req.user && req.user.username) || 'system';
    const at = new Date().toISOString();
    await ensureSettings();
    await sf.transaction(async (x) => {
      await x(`DELETE FROM ${SET_TBL} WHERE KEY IN ('${key}_LOCS', '${key}_PCTS')`);
      await x(`INSERT INTO ${SET_TBL} (KEY, VAL, UPDATED_BY, UPDATED_AT)
               SELECT '${key}_LOCS', ${sqlStr(JSON.stringify(locs))}, ${sqlStr(user)}, ${sqlStr(at)}`);
      if (Object.keys(pcts).length) {
        await x(`INSERT INTO ${SET_TBL} (KEY, VAL, UPDATED_BY, UPDATED_AT)
                 SELECT '${key}_PCTS', ${sqlStr(JSON.stringify(pcts))}, ${sqlStr(user)}, ${sqlStr(at)}`);
      }
    });
    sTotalMemo = null;
    const sums = await getSums();
    res.json({ sTotal: sums.S_TOTAL || empty(), sums });
  }));

  /* POST /<slug>/sync-rev-rng-seg { date } — SYNC REV RNG SEG (user, 10-Nov-2026): adds a REV_RNG_SEG
     column, right after REG_SEG, to that date's SAVED load, in place (no re-run of the report):
     the Contribution % (ARS) master "Range Segment override (MAJ_CAT x MRP)"
     (AKS_ARS_CONT.MASTER_REV_RNG_SEG) for the row's (MAJ_CAT, MRP), else the row's own REG_SEG. Same
     match as RVS_SEG (latest upload wins, MRP compared as NUMBER(18,2)). Run again after a new master
     upload to pick it up. The load must be grouped by MAJ_CAT, MRP and REG_SEG. A new load of the
     date replaces the table, so the column goes until synced again. */
  let syncing = false;
  const SYNC_NEED = ['MAJ_CAT', 'MRP', 'REG_SEG'];
  /* The sync itself, for the button and for every Load that has MAJ_CAT, MRP and REG_SEG (user,
     20-Nov-2026: "if I load, REV RNG SEG loads too"). m is the date's META entry. */
  async function syncRevRngSeg(m, user) {
    const dims = (m.opts && m.opts.groupBy) || [];
    const tbl = `${S}.${m.tbl}`;
    await sf.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS REV_RNG_SEG VARCHAR`);
    // one pass: each (MAJ_CAT, MRP) pair in the load gets its override (or none), then every row
    // takes the override or its own REG_SEG. The total row (_G = 1) stays NULL.
    await sf.query(`UPDATE ${tbl} t SET REV_RNG_SEG = COALESCE(m.RS, t.REG_SEG)
      FROM (SELECT k.MAJ_CAT, k.MRP, TRIM(r.RNG_SEG) RS
              FROM (SELECT DISTINCT MAJ_CAT, MRP FROM ${tbl} WHERE "_G" = 0) k
              LEFT JOIN (SELECT * FROM (${RVS_SRC_UP}) WHERE NULLIF(TRIM(RNG_SEG), '') IS NOT NULL) r
                ON r.MAJ_CAT = UPPER(TRIM(k.MAJ_CAT)) AND r.MRP_N = TRY_TO_NUMBER(k.MRP, 18, 2)) m
      WHERE t."_G" = 0 AND t.MAJ_CAT = m.MAJ_CAT AND t.MRP = m.MRP`, {}, { warehouse: BUILD_WH, timeout: 1800 });
    const c = await sf.queryOne(`SELECT COUNT_IF("_G" = 0) AS "N", COUNT_IF("_G" = 0 AND REV_RNG_SEG IS DISTINCT FROM REG_SEG) AS "CHG" FROM ${tbl}`);
    const gb = dims.filter(d => d !== 'REV_RNG_SEG');
    gb.splice(gb.indexOf('REG_SEG') + 1, 0, 'REV_RNG_SEG');
    const opts = { ...m.opts, groupBy: gb, revRngSyncAt: new Date().toISOString(), revRngSyncBy: user };
    await sf.query(`UPDATE ${META} SET OPTS = ${sqlStr(JSON.stringify(opts))} WHERE AS_OF_DT = ${sqlStr(m.date)}`);
    listMemo = null;
    console.log(`[${cfg.tag}] ${m.date} REV_RNG_SEG synced by ${user}: ${c && c.CHG} of ${c && c.N} rows overridden`);
    return { rows: Number((c && c.N) || 0), changed: Number((c && c.CHG) || 0), at: opts.revRngSyncAt };
  }
  router.post(`/${cfg.slug}/sync-rev-rng-seg`, requireAuth, requirePermission(`${MODULE}:manage`), asyncHandler(async (req, res) => {
    const date = String((req.body && req.body.date) || '');
    const m = await savedFor(date);
    if (!m) return res.status(404).json({ error: 'That date is not loaded.' });
    if (building || syncing) return res.status(409).json({ error: 'A load or sync is running — wait for it to finish.' });
    const dims = (m.opts && m.opts.groupBy) || [];
    const need = SYNC_NEED.filter(d => !dims.includes(d));
    if (need.length) {
      return res.status(400).json({ error: `This load has no ${need.join(', ')} column — load ${date.split('-').reverse().join('-')} with MAJ_CAT, MRP and REG_SEG, then sync.` });
    }
    const user = (req.user && req.user.username) || 'system';
    syncing = true;
    try {
      res.json({ ok: true, ...(await syncRevRngSeg({ ...m, date }, user)) });
    } finally {
      syncing = false;
    }
  }));

  router.post(`/${cfg.slug}/load`, requireAuth, requirePermission(`${MODULE}:manage`), asyncHandler(async (req, res) => {
    const opts = cleanOpts(req.body || {}, cfg.dims);
    if (!isDate(opts.date)) return res.status(400).json({ error: 'Pick a valid stock date.' });
    if (!opts.groupBy.length) return res.status(400).json({ error: 'Pick at least one group-by column.' });
    if (building) return res.status(409).json({ error: 'A load is already running — wait for it to finish.', building });
    if (syncing) return res.status(409).json({ error: 'A REV RNG SEG sync is running — wait a moment.' });
    const user = (req.user && req.user.username) || 'system';
    // Not awaited: an article-level load runs minutes; the page polls /last.
    runLoad(opts, user);
    res.status(202).json({ started: true, building });
  }));

  /* The page's S.TOTAL for other modules (user, 11-Nov-2026: Transfer In monthly Bulk Upload >
     Store Stock "Fetch from Open Stock" must use S.TOTAL "the way Store Stock builds it, every
     time"). Same saved picks the page reads (getSums), same SQL as /filter (sTotalSql), same
     missing-column-reads-0 rule (tableCols) — so a change to any of them reaches both. */
  router.sTotal = {
    picks: async (key = SUM_KEYS[0]) => ((await getSums())[key] || empty()).locs,
    pcts: async (key = SUM_KEYS[0]) => ((await getSums())[key] || empty()).pcts,
    sql: (locs, haveCols, prefix = 'Q_', pcts = {}) =>
      sTotalSql(locs, c => (haveCols.has(c) ? `"${c}"` : '0'), prefix, pcts),
  };

  /* A request's sum columns: [[key, locs, pcts]] for each known key with at least one location.
     sums: { <key>: [locations] }, pcts: { <key>: { loc: % } } (absent = every location at 100%). */
  function askedSums(sums, pcts) {
    const s = sums && typeof sums === 'object' ? sums : {};
    const p = pcts && typeof pcts === 'object' ? pcts : {};
    return SUM_KEYS.map(k => {
      const locs = pickable.filter(l => (Array.isArray(s[k]) ? s[k] : []).includes(l));
      return [k, locs, cleanPcts(p[k], locs)];
    }).filter(([, l]) => l.length);
  }

  return router;
}

/* S.TOTAL of a group (11-Nov-2026): the picked locations summed as they are, negatives included;
   only a negative end sum becomes 0. `col` maps a column name to SQL (a missing one to 0).
   pcts (20-Nov-2026): { loc: % } — a location counts at that share of its value (50 → half). */
function sTotalSql(locs, col, prefix, pcts) {
  return `GREATEST(SUM(${locSumSql(locs, col, prefix, pcts)}), 0)`;
}
// the picked locations of one stored row added up, each at its %
function locSumSql(locs, col, prefix, pcts = {}) {
  return locs.map(l => pctSql(`NVL(${col(`${prefix}${l}`)}, 0)`, pcts[l])).join(' + ');
}
function pctSql(expr, pct) {
  return pct === undefined || pct === 100 ? expr : `(${expr} * ${pct} / 100)`;
}
/* { loc: % } kept only for the picked locations, as a number 0..1000 with at most 2 decimals;
   100 is the default, so it is left out. Anything else (text, negative, NaN) is dropped → 100%. */
function cleanPcts(raw, locs) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const l of locs) {
    if (raw[l] === undefined || raw[l] === null || raw[l] === '') continue;
    const n = Math.round(Number(raw[l]) * 100) / 100;
    if (Number.isFinite(n) && n >= 0 && n <= 1000 && n !== 100) out[l] = n;
  }
  return out;
}

/* THE PRODUCT MASTER both Open Stock pages read (user, 06-Nov-2026): the daily snapshot MIS reads, not
   the live SILVER.VW_PRODUCT_MASTER, so Store / DC Stock file an article under the same hierarchy as the
   MIS reports. One table, replaced in place by T_PRODUCT_MASTER_SNAP at 05:05 IST (db-scripts/543), so
   every read is the latest copy; same rows and columns as the view. A saved load keeps the hierarchy of
   the day it ran. */
const PROD_TBL = 'V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP';

module.exports = { makeStockLocRouter, sTotalSql, sqlList, LIMITS, RVS_SEG_EXPR, RVS_CTE, RVS_CTE_UP, RVS_SRC_UP, rvsJoin, PROD_TBL };
