'use strict';
/* ============================================================================
   akash/varStockSnap.js — AKASH SIR MODULE : Master Data
                           RDC STOCK VARIANT ARTICLE / STORE STOCK VARIANT ARTICLE
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET  /var-stock/:kind/status     columns, saved dates, build state
     GET  /var-stock/:kind/dates      the days the stock feed holds (pickable as-of dates)
     GET  /var-stock/:kind/options    tick-list values for the Filters panel, for one date
     POST /var-stock/:kind/values     one column's distinct values (the header menu's tick-list)
     POST /var-stock/:kind/build      build the copy for one date (background)
     POST /var-stock/:kind/rows       one page of the grid (+ group by, header conditions, totals)
     POST /var-stock/:kind/export     the whole selection as CSV (streamed)

   :kind is 'rdc' or 'store'.

   ── WHY A STORED COPY, NOT THE VIEW ─────────────────────────────────────────
   The sources are two MIS reports the MIS builder auto-publishes as views
   (SILVER.VW_MIS_RDC_VAR_ARTICLE_PLANNING, SILVER.VW_MIS_STORE_WISE_VAR_ARTICLE).
   A view re-runs the whole report on every read: 27 s (RDC) and 85 s (store)
   for 200 rows, measured 28-Sep-2026. So each chosen date is built once into an
   AKS_SILVER table and the grid reads the copy (2-5 s).

   ── ONE COPY PER AS-OF DATE ─────────────────────────────────────────────────
   The views are pinned to the PREVIOUS MONTH-END (the MIS view anchor), so the
   first copy — built 28-Sep — was stock as at 31-Aug, which nothing on the page
   said. Since 29-Sep the person PICKS the date. The report is run for that one
   day through ml-engine POST /sf-mis-report/dated-sql, which is build_sql with
   From = To = the date and the view's own shape (wide, DT dropped, saved
   conditions applied), so a dated copy has exactly the view's columns.

   All dates live in ONE table per kind, keyed by AS_OF_DT (first in the physical
   order, so a read of one date prunes to that date's micro-partitions). A build
   CTASes the date into <table>_BUILD, then DELETE + INSERT of that date in one
   transaction, so a reader sees the old copy of the date or the new one, never
   half. A report edit that adds a column adds it to the table; older dates read
   NULL there. Per-date metadata is in SLV_MD_VAR_ART_STK_META.

   KEEP_DATES copies per kind; building one more drops the copy built longest
   ago (never the one just built — "oldest as-of date" would delete a
   deliberately built old date the moment it finished).

   Stock only exists where the day-wise stock feed has it: 30-Sep-2025 and a
   rolling few weeks (DAY_WISE_ST_VAR_STOCK keeps ~10 days of history plus
   month-ends). A date outside that list is refused, because the copy would be
   sale-only with every stock column empty.

   COLUMNS ARE READ FROM THE TABLE, never listed here.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { postJson } = require('../../utils/mlHttp');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const S = sf.SCHEMA.SILVER;
// The build is one heavy CTAS; keep it off the UI warehouse (AKS_WH_XS), as the
// ref loads do. See memory: AKS_WH_L is Small by policy, multi-cluster.
const BUILD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
const STOCK_FACT = 'V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK';
const META_TBL = 'SLV_MD_VAR_ART_STK_META';
const DATE_COL = 'AS_OF_DT';
const KEEP_DATES = 10;

const KINDS = {
  rdc: {
    label:   'RDC Stock Variant Article',
    slug:    'rdc-var-article-planning',
    view:    'V2RETAIL.SILVER.VW_MIS_RDC_VAR_ARTICLE_PLANNING',
    table:   'SLV_MD_RDC_VAR_ART_STK',
    module:  'aks_md_rdc_var',
    file:    'RDC_STOCK_VARIANT_ARTICLE',
    orderBy: ['RDC_CD', 'MAJ_CAT', 'ARTICLE_NUMBER'],
    filters: ['RDC_CD', 'RDC_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
    search:  ['ARTICLE_NUMBER', 'ARTICLE_DESC', 'MC_CODE'],
  },
  store: {
    label:   'Store Stock Variant Article',
    slug:    'store-wise-var-article',
    view:    'V2RETAIL.SILVER.VW_MIS_STORE_WISE_VAR_ARTICLE',
    table:   'SLV_MD_ST_VAR_ART_STK',
    module:  'aks_md_st_var',
    file:    'STORE_STOCK_VARIANT_ARTICLE',
    orderBy: ['ST_CD', 'MAJ_CAT', 'ARTICLE_NUMBER'],
    filters: ['ST_CD', 'ST_NM', 'REG', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'MRP', 'REG_SEG',
              'MERGE_VENDOR_NAME', 'NEW_SIZE_DESC'],
    search:  ['ARTICLE_NUMBER', 'ARTICLE_DESC', 'GEN_ART_NUMBER', 'GEN_ART_DESC'],
  },
};

// A tick-list longer than this is not drawn as a list — the search box answers it.
const MAX_OPTIONS = 5000;
// The header menu's list. Past this the menu's Contains / Begins with answer it.
const MAX_VALUES = 3000;
// The engine-wide cap on an "is any of" pick (lib/misConds MAX_IN_VALUES).
const MAX_IN_VALUES = 500;
// Excel's own row ceiling; a file past it cannot be opened anyway.
const EXPORT_MAX_ROWS = 1_048_000;
const PAGE_MAX = 2000;
const ID_COLS = /(ARTICLE_NUMBER|ART_NUMBER|VENDOR_CODE|_CD|_CODE)$/;
// The group-by count column. Not a column of either report, so it cannot collide.
const COUNT_COL = 'ROW_COUNT';

// kind -> { asOf, startedAt, by } while a build runs; lastError survives until the next build.
const building  = {};
const lastError = {};
// kind -> { key, options } — Filters-panel lists, recomputed only when that date's copy changes.
const optCache  = {};
// The stock feed's dates, shared by both kinds; re-read every few minutes.
let stockDates = { at: 0, list: null };
const STOCK_DATES_TTL = 10 * 60 * 1000;
let metaReady = false;
const migrated = {};   // kind -> the migration promise

const q     = v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const ident = c => `"${String(c).replace(/"/g, '')}"`;
const FQ    = k => `${S}.${KINDS[k].table}`;
const META  = `${S}.${META_TBL}`;
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const isMeasure = c => c.numeric && !ID_COLS.test(c.name);

function kindOf(req, res) {
  const k = String(req.params.kind || '').toLowerCase();
  if (!KINDS[k]) { res.status(404).json({ error: `unknown kind '${req.params.kind}' (rdc | store)` }); return null; }
  return k;
}
// Permission is per kind, so the two tabs can be granted separately.
const perm = action => (req, res, next) => {
  const k = String(req.params.kind || '').toLowerCase();
  if (!KINDS[k]) return res.status(404).json({ error: `unknown kind '${req.params.kind}'` });
  return requirePermission(`${KINDS[k].module}:${action}`)(req, res, next);
};

// ── metadata + the one-time migration of the undated copy ─────────────────────

async function ensureMeta() {
  if (metaReady) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${META} (
      KIND VARCHAR, AS_OF_DT DATE, ROW_COUNT NUMBER, STORES NUMBER,
      BUILT_AT VARCHAR, BUILT_BY VARCHAR, BUILD_SECS NUMBER, SOURCE VARCHAR)`);
  metaReady = true;
}

/* The pre-29-Sep copy had no date column. It was the view, and the view reads the month-end before
   the day it ran, so the date is recovered from when it was built rather than guessed.
   A copy + SWAP, not ADD COLUMN: Snowflake refuses a DATE default on ADD COLUMN (002263 / 002023),
   and the copy puts AS_OF_DT first, where the read pruning wants it. No ORDER BY — the rows are
   already in key order and a constant column does not change it. */
function ensureDated(k) {
  // One in flight per kind: two page opens at once must not both copy the table.
  if (!migrated[k]) migrated[k] = migrate(k).catch((e) => { delete migrated[k]; throw e; });
  return migrated[k];
}
async function migrate(k) {
  await ensureMeta();
  const K = KINDS[k];
  if (!(await sf.tableExists(S, K.table))) return;
  const cols = await sf.columnsOf(S, K.table);
  if (cols.some(c => c.COLUMN_NAME === DATE_COL)) return;

  const t = (await sf.query(`SELECT ROW_COUNT, COMMENT, LAST_ALTERED
      FROM ${sf.CFG.database}.INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = @t`, { t: K.table }))[0] || {};
  let meta = {};
  try { meta = JSON.parse(t.COMMENT || '{}'); } catch (_) { meta = {}; }
  const built = new Date(meta.builtAt || t.LAST_ALTERED || Date.now());
  // IST day of the build, then the last day of the month before it.
  const ist = new Date(built.getTime() + 330 * 60000);
  const anchor = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 0)).toISOString().slice(0, 10);

  const tmp = `${FQ(k)}_MIGRATE`;
  await sf.query(`CREATE OR REPLACE TABLE ${tmp} AS SELECT '${anchor}'::DATE AS ${DATE_COL}, * FROM ${FQ(k)}`,
                 {}, { warehouse: BUILD_WH, timeout: 1800 });
  await sf.query(`ALTER TABLE ${tmp} SWAP WITH ${FQ(k)}`);
  await sf.query(`DROP TABLE IF EXISTS ${tmp}`);
  await sf.query(`DELETE FROM ${META} WHERE KIND = @k AND AS_OF_DT = @d`, { k, d: anchor });
  await sf.query(`INSERT INTO ${META} (KIND, AS_OF_DT, ROW_COUNT, STORES, BUILT_AT, BUILT_BY, BUILD_SECS, SOURCE)
      SELECT @k, @d::DATE, @n, NULL, @at, @by, @s, @src`,
    { k, d: anchor, n: Number(t.ROW_COUNT || 0), at: built.toISOString(),
      by: meta.builtBy || 'unknown', s: Number(meta.buildSecs || 0), src: K.view });
  console.log(`[var-stock] ${k}: undated copy labelled as of ${anchor}`);
}

async function savedDates(k) {
  await ensureMeta();
  const rows = await sf.query(`SELECT TO_VARCHAR(AS_OF_DT, 'YYYY-MM-DD') AS D, ROW_COUNT, STORES,
                                      BUILT_AT, BUILT_BY, BUILD_SECS
                                 FROM ${META} WHERE KIND = @k ORDER BY AS_OF_DT DESC`, { k });
  return rows.map(r => ({ asOf: r.D, rows: Number(r.ROW_COUNT || 0),
                          stores: r.STORES === null ? null : Number(r.STORES),
                          builtAt: r.BUILT_AT, builtBy: r.BUILT_BY, buildSecs: Number(r.BUILD_SECS || 0) }));
}

async function tableCols(k) {
  const cols = await sf.columnsOf(S, KINDS[k].table);
  return cols.filter(c => c.COLUMN_NAME !== DATE_COL)
    .map(c => ({ name: c.COLUMN_NAME, type: c.DATA_TYPE,
                 numeric: /^(NUMBER|FLOAT|DECIMAL|INT|DOUBLE|REAL|NUMERIC)/i.test(c.DATA_TYPE) }));
}

async function loadStockDates() {
  if (stockDates.list && Date.now() - stockDates.at < STOCK_DATES_TTL) return stockDates.list;
  const rows = await sf.query(`SELECT TO_VARCHAR(DT, 'YYYY-MM-DD') AS D, APPROX_COUNT_DISTINCT(ST_CD) AS S
                                 FROM ${STOCK_FACT} GROUP BY DT ORDER BY DT DESC`, {}, { timeout: 300 });
  stockDates = { at: Date.now(), list: rows.map(r => ({ dt: r.D, stores: Number(r.S || 0) })) };
  return stockDates.list;
}

// ── build ─────────────────────────────────────────────────────────────────────

async function runBuild(k, asOf, user) {
  const K = KINDS[k];
  const target = FQ(k);
  const tmp    = `${target}_BUILD`;
  const t0 = Date.now();
  building[k] = { asOf, startedAt: new Date().toISOString(), by: user };
  delete lastError[k];
  try {
    await ensureDated(k);
    const r = await postJson(`${ML_ENGINE}/sf-mis-report/dated-sql`, { slug: K.slug, as_of: asOf },
                             { totalMs: 5 * 60 * 1000 });
    const body = JSON.parse(r.text() || '{}');
    if (!r.ok || !body.sql) throw new Error(body.detail || body.error || `ml-engine answered ${r.status}`);

    const order = [DATE_COL, ...K.orderBy.filter(c => body.columns.includes(c))].map(ident).join(', ');
    await sf.query(`CREATE OR REPLACE TABLE ${tmp} AS
                    SELECT '${asOf}'::DATE AS ${DATE_COL}, * FROM (${body.sql}) ORDER BY ${order}`,
                   {}, { warehouse: BUILD_WH, timeout: 3600 });
    const n = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${tmp}`));
    const stores = (await loadStockDates()).find(d => d.dt === asOf)?.stores ?? null;

    if (!(await sf.tableExists(S, K.table))) {
      await sf.query(`ALTER TABLE ${tmp} RENAME TO ${target}`);
      await sf.query(`DELETE FROM ${META} WHERE KIND = @k AND AS_OF_DT = @d`, { k, d: asOf });
    } else {
      // A column the report gained since the table was made is added to it; older dates read NULL.
      const have = new Set((await sf.columnsOf(S, K.table)).map(c => c.COLUMN_NAME));
      const desc = await sf.query(`DESC TABLE ${tmp}`);
      const newCols = desc.map(d => ({ name: d.name || d.NAME, type: d.type || d.TYPE }));
      for (const c of newCols.filter(c => !have.has(c.name))) {
        await sf.query(`ALTER TABLE ${target} ADD COLUMN ${ident(c.name)} ${c.type}`);
      }
      const list = newCols.map(c => ident(c.name)).join(', ');
      await sf.transaction(async (x) => {
        await x(`DELETE FROM ${target} WHERE ${DATE_COL} = '${asOf}'::DATE`);
        await x(`INSERT INTO ${target} (${list}) SELECT ${list} FROM ${tmp}`);
        await x(`DELETE FROM ${META} WHERE KIND = ${q(k)} AND AS_OF_DT = '${asOf}'::DATE`);
      }, { warehouse: BUILD_WH });
      await sf.query(`DROP TABLE IF EXISTS ${tmp}`);
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    await sf.query(`INSERT INTO ${META} (KIND, AS_OF_DT, ROW_COUNT, STORES, BUILT_AT, BUILT_BY, BUILD_SECS, SOURCE)
        SELECT @k, @d::DATE, @n, @st, @at, @by, @s, @src`,
      { k, d: asOf, n, st: stores, at: new Date().toISOString(), by: user, s: secs, src: `${K.slug} @ ${asOf}` });

    // Keep KEEP_DATES copies: drop the ones built longest ago, never the one just built.
    const saved = await savedDates(k);
    const drop = saved.filter(s => s.asOf !== asOf)
      .sort((a, b) => String(b.builtAt).localeCompare(String(a.builtAt)))
      .slice(KEEP_DATES - 1).map(s => s.asOf);
    if (drop.length) {
      const lits = drop.map(d => `'${d}'::DATE`).join(', ');
      await sf.query(`DELETE FROM ${target} WHERE ${DATE_COL} IN (${lits})`, {}, { warehouse: BUILD_WH, timeout: 1800 });
      await sf.query(`DELETE FROM ${META} WHERE KIND = @k AND AS_OF_DT IN (${lits})`, { k });
      console.log(`[var-stock] ${k}: dropped copies of ${drop.join(', ')} (keep ${KEEP_DATES})`);
    }
    delete optCache[k];
    console.log(`[var-stock] ${k} ${asOf} built in ${secs}s by ${user} (${n} rows)`);
  } catch (e) {
    lastError[k] = { at: new Date().toISOString(), asOf, message: e.message || String(e) };
    console.error(`[var-stock] ${k} ${asOf} build failed:`, e.message || e);
    try { await sf.query(`DROP TABLE IF EXISTS ${tmp}`); } catch (_) { /* best effort */ }
  } finally {
    delete building[k];
  }
}

// ── the query shape: WHERE, header conditions, group by ──────────────────────

const likeEsc = s => String(s).replace(/[!%_]/g, m => `!${m}`);

/* One header condition -> SQL, or null when it carries nothing usable. `e` is the column as the
   query names it — the raw column, or SUM(...) when it is a measure of a grouped run. The vocabulary
   is lib/misConds.js, the same one the MIS report grid sends. */
function condSql(e, numeric, f) {
  const op = String(f.op || '').toLowerCase();
  const txt = `TO_VARCHAR(${e})`;
  const num = v => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  if (op === 'blank')    return numeric ? `${e} IS NULL` : `NVL(TRIM(${txt}), '') = ''`;
  if (op === 'nonblank') return numeric ? `${e} IS NOT NULL` : `NVL(TRIM(${txt}), '') <> ''`;
  if (op === 'in' || op === 'not_in') {
    const vals = (Array.isArray(f.vals) ? f.vals : []).map(String).filter(v => v !== '').slice(0, MAX_IN_VALUES);
    if (!vals.length) return null;
    const cl = `${txt} IN (${vals.map(q).join(', ')})`;
    // NOT through COALESCE, so a NULL cell is KEPT by "is none of" rather than silently dropped.
    return op === 'in' ? cl : `(NOT COALESCE(${cl}, FALSE))`;
  }
  const v1 = String(f.v1 ?? '').trim();
  if (op === 'between') {
    const a = num(f.v1), b = num(f.v2);
    return a === null || b === null ? null : `${e} BETWEEN ${Math.min(a, b)} AND ${Math.max(a, b)}`;
  }
  const CMP = { gt: '>', gte: '>=', lt: '<', lte: '<=' };
  if (CMP[op]) { const a = num(v1); return a === null ? null : `${e} ${CMP[op]} ${a}`; }
  if (op === 'eq' || op === 'ne') {
    if (v1 === '') return null;
    const cl = numeric && num(v1) !== null ? `${e} = ${num(v1)}` : `${txt} = ${q(v1)}`;
    return op === 'eq' ? cl : `(NOT COALESCE(${cl}, FALSE))`;
  }
  if (v1 === '') return null;
  const LIKE = { contains: `%${likeEsc(v1)}%`, not_contains: `%${likeEsc(v1)}%`,
                 starts: `${likeEsc(v1)}%`, ends: `%${likeEsc(v1)}` };
  if (LIKE[op]) {
    const cl = `${txt} ILIKE ${q(LIKE[op])} ESCAPE '!'`;
    return op === 'not_contains' ? `(NOT COALESCE(${cl}, FALSE))` : cl;
  }
  // A pattern is the person's own: % and _ are wildcards on purpose, so nothing is escaped.
  if (op === 'like')     return `${txt} ILIKE ${q(v1)}`;
  if (op === 'not_like') return `(NOT COALESCE(${txt} ILIKE ${q(v1)}, FALSE))`;
  return null;
}

/* Everything one request asks for, validated against the table's own columns.
   Group mode: the output is the picked text columns + a row count + every SHOWN measure summed.
   A header condition on one of those sums is a HAVING — the number on screen is the sum, so that is
   what "> 100" has to mean. Every other condition narrows the rows before they are grouped. */
function shapeOf(k, body, all) {
  const K = KINDS[k];
  const byName = new Map(all.map(c => [c.name, c]));
  const asOf = String(body.asOf || '');
  if (!isDate(asOf)) { const e = new Error('Pick a date first.'); e.status = 400; throw e; }

  const where = [`${DATE_COL} = '${asOf}'::DATE`];
  for (const [c, vals] of Object.entries(body.filters || {})) {
    const cu = String(c).toUpperCase();
    if (!K.filters.includes(cu) || !byName.has(cu)) continue;
    const clean = (Array.isArray(vals) ? vals : []).map(String).filter(v => v !== '');
    if (!clean.length) continue;
    const lits  = clean.filter(v => v !== '(blank)');
    const parts = [];
    if (lits.length) parts.push(`TO_VARCHAR(${ident(cu)}) IN (${lits.map(q).join(', ')})`);
    if (clean.includes('(blank)')) parts.push(`NVL(TRIM(TO_VARCHAR(${ident(cu)})), '') = ''`);
    where.push(`(${parts.join(' OR ')})`);
  }
  const s = String(body.search || '').trim();
  if (s) {
    const cols = K.search.filter(c => byName.has(c));
    if (cols.length) {
      const like = q(`%${likeEsc(s)}%`);
      where.push(`(${cols.map(c => `TO_VARCHAR(${ident(c)}) ILIKE ${like} ESCAPE '!'`).join(' OR ')})`);
    }
  }

  let shown = all;
  if (Array.isArray(body.columns) && body.columns.length) {
    const want = new Set(body.columns.map(c => String(c).toUpperCase()));
    const pick = all.filter(c => want.has(c.name));
    if (pick.length) shown = pick;
  }
  const groupBy = [...new Set((Array.isArray(body.groupBy) ? body.groupBy : []).map(c => String(c).toUpperCase()))]
    .filter(c => byName.has(c) && !isMeasure(byName.get(c)));
  const grouped = groupBy.length > 0;

  let outCols, measures;
  if (grouped) {
    measures = shown.filter(isMeasure);
    outCols = [...groupBy.map(c => byName.get(c)),
               { name: COUNT_COL, type: 'NUMBER', numeric: true }, ...measures];
  } else {
    measures = shown.filter(isMeasure);
    outCols = shown;
  }

  const having = [];
  for (const f of (Array.isArray(body.conds) ? body.conds : [])) {
    const cu = String(f && f.col || '').toUpperCase();
    if (grouped && cu === COUNT_COL) {
      const cl = condSql('COUNT(*)', true, f); if (cl) having.push(cl);
      continue;
    }
    const c = byName.get(cu);
    if (!c) continue;
    if (grouped && isMeasure(c) && measures.some(m => m.name === cu)) {
      const cl = condSql(`SUM(${ident(cu)})`, true, f); if (cl) having.push(cl);
    } else {
      const cl = condSql(ident(cu), c.numeric, f); if (cl) where.push(cl);
    }
  }

  const wSql = ` WHERE ${where.join(' AND ')}`;
  let inner;
  if (grouped) {
    const g = groupBy.map(ident).join(', ');
    const sel = [g, `COUNT(*) AS ${ident(COUNT_COL)}`,
                 ...measures.map(m => `SUM(${ident(m.name)}) AS ${ident(m.name)}`)].join(', ');
    inner = `SELECT ${sel} FROM ${FQ(k)}${wSql} GROUP BY ${g}${having.length ? ` HAVING ${having.join(' AND ')}` : ''}`;
  } else {
    inner = `SELECT ${outCols.map(c => ident(c.name)).join(', ')} FROM ${FQ(k)}${wSql}`;
  }

  // ORDER: the picked column, then the natural keys. NULLS LAST both ways: Snowflake puts NULLs
  // first on DESC, which opens a "biggest first" sort on a page of blanks.
  const outSet = new Set(outCols.map(c => c.name));
  const keys = grouped ? groupBy : K.orderBy.filter(c => outSet.has(c));
  const sc  = String(body.sortCol || '').toUpperCase();
  const dir = String(body.sortDir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const ord = [];
  if (sc && outSet.has(sc)) ord.push(`${ident(sc)} ${dir} NULLS LAST`);
  keys.filter(c => c !== sc).forEach(c => ord.push(ident(c)));
  const order = ord.length ? ` ORDER BY ${ord.join(', ')}` : '';

  return { asOf, inner, outCols, measures, grouped, order };
}

// ── routes ──────────────────────────────────────────────────────────────────

router.get('/var-stock/:kind/status', requireAuth, perm('view'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const K = KINDS[k];
  await ensureDated(k);
  const exists = await sf.tableExists(S, K.table);
  const cols = exists ? await tableCols(k) : [];
  const colSet = new Set(cols.map(c => c.name));
  res.json({
    kind: k, label: K.label, source: K.view, slug: K.slug, table: FQ(k),
    exists, saved: exists ? await savedDates(k) : [],
    building: building[k] || null, lastError: lastError[k] || null,
    columns: cols,
    filterCols: K.filters.filter(c => colSet.has(c)),
    searchCols: K.search.filter(c => colSet.has(c)),
    exportMaxRows: EXPORT_MAX_ROWS, keepDates: KEEP_DATES,
  });
}));

router.get('/var-stock/:kind/dates', requireAuth, perm('view'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  res.json({ dates: await loadStockDates() });
}));

router.get('/var-stock/:kind/options', requireAuth, perm('view'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const asOf = String(req.query.asOf || '');
  if (!isDate(asOf)) return res.status(400).json({ error: 'asOf (YYYY-MM-DD) is required' });
  const meta = (await savedDates(k)).find(s => s.asOf === asOf);
  if (!meta) return res.json({ options: {} });
  const key = `${asOf}|${meta.builtAt}`;
  if (optCache[k] && optCache[k].key === key) return res.json({ options: optCache[k].options, cached: true });

  const colSet = new Set((await tableCols(k)).map(c => c.name));
  const fcols = KINDS[k].filters.filter(c => colSet.has(c));
  if (!fcols.length) return res.json({ options: {} });
  // One pass for every list — N separate DISTINCTs would be N scans of the copy.
  const sel = fcols.map(c =>
    `ARRAY_SLICE(ARRAY_SORT(ARRAY_AGG(DISTINCT NULLIF(TRIM(TO_VARCHAR(${ident(c)})), ''))), 0, ${MAX_OPTIONS + 1}) AS ${ident(c)}`
  ).join(', ');
  const row = (await sf.query(`SELECT ${sel} FROM ${FQ(k)} WHERE ${DATE_COL} = '${asOf}'::DATE`, {}, { timeout: 600 }))[0] || {};
  const options = {};
  for (const c of fcols) {
    let v = row[c];
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { v = []; } }
    v = (Array.isArray(v) ? v : []).filter(x => x !== null && x !== undefined).map(String);
    options[c] = v.length > MAX_OPTIONS ? null : v;
  }
  optCache[k] = { key, options };
  res.json({ options, cached: false });
}));

/* The header menu's tick-list: one column's values on this date, narrowed by the Filters panel and
   the search box but deliberately NOT by the header conditions — a list that hid what you had just
   unticked would leave no way to tick it back on (the MIS grid's rule, ColumnMenu.jsx). */
router.post('/var-stock/:kind/values', requireAuth, perm('view'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const body = req.body || {};
  const all = await tableCols(k);
  const col = String(body.column || '').toUpperCase();
  if (!all.some(c => c.name === col)) return res.status(400).json({ error: `unknown column '${body.column}'` });
  const { inner } = shapeOf(k, { ...body, conds: [], groupBy: [], columns: [col] }, all);
  const rows = await sf.query(`SELECT DISTINCT TO_VARCHAR(${ident(col)}) AS V FROM (${inner})
                                ORDER BY 1 NULLS LAST LIMIT ${MAX_VALUES + 1}`, {}, { timeout: 300 });
  const values = rows.map(r => (r.V === null || r.V === undefined ? '' : String(r.V)));
  res.json({ values: values.slice(0, MAX_VALUES), truncated: values.length > MAX_VALUES });
}));

router.post('/var-stock/:kind/build', requireAuth, perm('manage'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const user = (req.user && req.user.username) || 'system';
  const asOf = String((req.body || {}).asOf || '');
  if (!isDate(asOf)) return res.status(400).json({ error: 'Pick a date to build.' });
  const d = (await loadStockDates()).find(x => x.dt === asOf);
  if (!d) {
    return res.status(400).json({
      error: `The stock feed has nothing for ${asOf} — the copy would have every stock column empty. Pick one of the listed dates.` });
  }
  if (building[k]) return res.status(409).json({ error: `A build for ${building[k].asOf} is already running`, building: building[k] });
  // Not awaited: the build runs minutes; the page polls /status.
  runBuild(k, asOf, user);
  res.status(202).json({ started: true, building: building[k] });
}));

router.post('/var-stock/:kind/rows', requireAuth, perm('view'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const body = req.body || {};
  const all = await tableCols(k);
  if (!all.length) return res.status(409).json({ error: 'Nothing built yet — pick a date and Load it.' });
  const page  = Math.max(1, parseInt(body.page, 10) || 1);
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(body.limit, 10) || 200));
  const { inner, outCols, order, grouped } = shapeOf(k, body, all);

  // Count + totals of the shown measures over the WHOLE selection, in one statement.
  const nums = outCols.filter(c => c.numeric && !ID_COLS.test(c.name));
  const aggSel = ['COUNT(*) AS "__N"', ...nums.map(c => `SUM(${ident(c.name)}) AS ${ident(c.name)}`)].join(', ');
  const [agg, rows] = await Promise.all([
    sf.query(`SELECT ${aggSel} FROM (${inner})`, {}, { timeout: 600 }),
    sf.query(`SELECT * FROM (${inner})${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
  ]);
  const a = agg[0] || {};
  const totals = {};
  for (const c of nums) totals[c.name] = a[c.name] === null || a[c.name] === undefined ? null : Number(a[c.name]);
  res.json({
    columns: outCols, grouped, total: Number(a.__N || 0), page, limit, totals,
    rows: rows.map(r => outCols.map(c => r[c.name])),
  });
}));

router.post('/var-stock/:kind/export', requireAuth, perm('export'), asyncHandler(async (req, res) => {
  const k = kindOf(req, res); if (!k) return;
  const body = req.body || {};
  const all = await tableCols(k);
  if (!all.length) return res.status(409).json({ error: 'Nothing built yet — pick a date and Load it.' });
  const { asOf, inner, outCols: cols, order, grouped } = shapeOf(k, body, all);

  const n = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM (${inner})`, {}, { timeout: 600 }));
  if (n > EXPORT_MAX_ROWS) {
    return res.status(413).json({
      error: `${n.toLocaleString('en-IN')} rows match — more than an Excel sheet holds (${EXPORT_MAX_ROWS.toLocaleString('en-IN')}). Pick a ${k === 'store' ? 'store' : 'RDC'} or category first, or group the rows.`,
    });
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="${KINDS[k].file}${grouped ? '_GROUPED' : ''}_${asOf}.csv"`);
  // Raw column names in the header, as every MIS export does. Blank TEXT cells
  // are written 'NA' (project rule for report files); blank numbers stay empty.
  res.write('﻿' + cols.map(c => c.name).join(',') + '\r\n');
  const cell = (v, c) => {
    if (!c.numeric && (v === null || v === undefined || String(v).trim() === '')) return 'NA';
    if (v === null || v === undefined) return '';
    const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  let buf = '';
  await sf.stream(`SELECT * FROM (${inner})${order}`, {},
    row => {
      buf += cols.map(c => cell(row[c.name], c)).join(',') + '\r\n';
      if (buf.length > 1 << 20) {
        const ok = res.write(buf); buf = '';
        if (!ok) return new Promise(r => res.once('drain', r));
      }
      return undefined;
    });
  if (buf) res.write(buf);
  res.end();
}));

module.exports = router;
module.exports._runBuild = runBuild;   // for a scheduler, if one is ever wanted
