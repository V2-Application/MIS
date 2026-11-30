'use strict';
/* ============================================================================
   akash/mthStockRouter.js — the shared engine behind Planning > Open Stock >
   Store Stock (Monthly) and DC Stock (Monthly)
   ----------------------------------------------------------------------------
   The month-wise twins of Store Stock / DC Stock (stockLocRouter.js, which this
   file does not touch). One or more MONTHS are loaded together; each month is
   its CLOSING stock — the last day of the month, i.e. the next month's opening
   stock — and the running month is its latest day (MTD).

     GET  /<slug>/last      months on offer, saved loads, one load's rows (?key=)
     POST /<slug>/load      run the report for the picked months (background)
     POST /<slug>/filter    header filters / view Group by over a whole saved load
     GET  /<slug>/distinct  one header filter's values over a whole saved load
     PUT  /<slug>/s-total   save the S.TOTAL locations (shared by every viewer)
     GET  /<slug>/pivot, /pivot-values, /pivot-export(-csv)   the page's Pivot over a whole saved load

   SOURCE: BRONZE.ET_STOCK_DATA (SAP stock by plant x article x storage
   location), which has a month-end snapshot from Mar-2025 on. The day-wise
   pages read DAY_WISE_ST_VAR_STOCK, which starts 21-Aug-2026 — too short for
   month history. On 30-Sep-2026, after the article-type rule, the two agree to
   ~0.01% (HA10 0001: 122,932 vs 122,926; DH24 0001: 8,819,220 vs 8,818,023).
   What ET_STOCK_DATA does NOT have: the hub / PRD / LQB / V2R / LQ_* rows the
   day-wise table derives — so those columns are not on the monthly pages.

   ── ONE SAVED LOAD PER MONTH SET, REPLACED WHEN THAT SET IS LOADED AGAIN ──
   A load is keyed by its months ("2026-08,2026-09"), lives in its own table
   <table>_<hash of the key> (columns differ between loads) and is listed in
   <metaTbl>. Loading the same months again builds into <table>_BUILD and SWAPs
   it in. The newest MAX_SAVED loads are kept; older ones are dropped.

   Stored value columns: "Q_<YYYYMM>_<loc>" / "V_<YYYYMM>_<loc>" for every month
   and every location (TOTAL last). The page receives them sparse —
   { q: { '<YYYYMM>|<loc>': n } } with zeros left out — since an article row has
   stock in a few locations only and a 19-month load would otherwise be mostly 0s.

   cfg: { slug, tag, table, metaTbl, setTbl, dims: [name...], locs: [loc...],
          inTotal: [loc...], buildSql(opts) }
   ============================================================================ */

const express = require('express');
const zlib = require('zlib');
const crypto = require('crypto');

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { RVS_SEG_EXPR, RVS_CTE, rvsJoin } = require('./stockLocRouter');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const S = sf.SCHEMA.SILVER;
const BUILD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const MODULE = 'aks_open_stk';
const LIMITS = [1000, 5000, 20000, 50000];
const MAX_MONTHS = 19;
const MAX_SAVED = 12;
const STOCK_FACT = 'V2RETAIL.BRONZE.ET_STOCK_DATA';

const isMonth = s => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const sqlStr = v => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const sqlList = text => String(text || '').split(/[,\n]/).map(s => s.trim().toUpperCase()).filter(Boolean).map(sqlStr);
const mcode = m => m.replace('-', '');                    // '2026-09' -> '202609'
const monthsKey = months => [...new Set(months)].sort().join(',');
const keyTable = (table, key) => `${table}_${crypto.createHash('md5').update(key).digest('hex').slice(0, 10).toUpperCase()}`;
const valCol = (mq, m, loc) => `${mq}_${mcode(m)}_${loc}`;
const lastDay = m => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };

/* The request, cleaned to exactly what the SQL may use. `snaps` is filled at load time from the
   months on offer: { '2026-09': '2026-09-30', '2026-10': '2026-10-26' }. */
function cleanOpts(b, dims) {
  const want = new Set((Array.isArray(b.groupBy) ? b.groupBy : []).map(c => String(c).toUpperCase()));
  const limit = Number(b.limit);
  const months = [...new Set((Array.isArray(b.months) ? b.months : []).map(String).filter(isMonth))].sort();
  return {
    months,
    groupBy: dims.filter(n => want.has(n)),
    stores: String(b.stores || '').slice(0, 4000),
    div: String(b.div || '').slice(0, 4000),
    majCat: String(b.majCat || '').slice(0, 4000),
    limit: LIMITS.includes(limit) ? limit : 50000,
  };
}

/* The SQL every monthly report shares once the site / location rules are known:
     mo   the picked months and the snapshot date each one reads
     f    ET_STOCK_DATA on those dates, summed to month x site x article x TAG
     x    + the product master, the article-type rule and the page filters
     agg  one column per month x location, plus the grand-total row ("_G" = 1)
   spec: { siteType, siteDims: [[name, expr]], locs, inTotal, artTypes, tagExpr (over e.LGORT),
           segRule (bool: drop NT / MKT), siteJoinCols } */
function monthSql(o, spec) {
  const dims = o.groupBy;
  const prodDims = [
    ['SEG', 'pv.SEGMENT'], ['DIV', 'pv.DIVISION'], ['SUB_DIV', 'pv.SUB_DIVISION'], ['MAJ_CAT', 'pv.MAJOR_CATEGORY_DESCRIPTION'],
    ['MC_CODE', 'pv.MERCHANDISE_CATEGORY_CODE'], ['MC_DESC', 'pv.MERCHANDISE_CATEGORY_DESCRIPTION'],
    ['GEN_ART_NUMBER', 'pv.GAN'], ['GEN_ART_DESC', 'gp.GEN_ART_DESC'], ['ARTICLE_NUMBER', 'f.AN'],
    ['MRP', 'pv.MRP'], ['REG_SEG', 'pv.RANGE_SEGMENT'], ['RVS_SEG', RVS_SEG_EXPR], ['NEW_SIZE_DESC', 'pv.NEW_SIZE_DESC'],
    ['NEW_COLOR_CODE', 'pv.NEW_COLOR_CODE'], ['M_FIT', 'pv.M_FIT'], ['M_FAB_MAIN_MVGR_1', 'pv.M_FAB_MAIN_MVGR_1'],
    ['M_FAB_MAIN_MVGR_2', 'pv.M_FAB_MAIN_MVGR_2'], ['M_WEAVE_01', 'pv.M_WEAVE_01'], ['M_WEAVE_02', 'pv.M_WEAVE_02'],
    ['VENDOR_CODE', 'pv.VENDOR_CODE'], ['VENDOR_NAME', 'pv.VENDOR_NAME'],
  ];
  const dmap = Object.fromEntries([...spec.siteDims, ...prodDims]);
  const needGp = dims.includes('GEN_ART_DESC');
  const needRvs = dims.includes('RVS_SEG');
  const snaps = o.months.map(m => [mcode(m), o.snaps[m]]);
  const dates = [...new Set(snaps.map(s => s[1]))];

  const siteW = [], prodW = [];
  const st = sqlList(o.stores), mc = sqlList(o.majCat), dv = sqlList(o.div);
  if (st.length) siteW.push(`TRIM(e.WERKS) IN (${st.join(',')})`);
  if (mc.length) prodW.push(`UPPER(TRIM(pv.MAJOR_CATEGORY_DESCRIPTION)) IN (${mc.join(',')})`);
  if (dv.length) prodW.push(`UPPER(TRIM(pv.DIVISION)) IN (${dv.join(',')})`);
  if (spec.segRule) prodW.push(`(UPPER(TRIM(TO_VARCHAR(pv.SEGMENT))) NOT IN ('NT','MKT') OR pv.SEGMENT IS NULL)`);

  const q = list => list.map(sqlStr).join(',');
  const meas = [];
  for (const [mc6] of snaps) {
    for (const t of spec.locs) {
      meas.push(`ROUND(SUM(IFF(M='${mc6}' AND TAG='${t}',Q,0))) AS "Q_${mc6}_${t}"`,
        `ROUND(SUM(IFF(M='${mc6}' AND TAG='${t}',V,0))) AS "V_${mc6}_${t}"`);
    }
    meas.push(`ROUND(SUM(IFF(M='${mc6}' AND TAG IN (${q(spec.inTotal)}),Q,0))) AS "Q_${mc6}_TOTAL"`,
      `ROUND(SUM(IFF(M='${mc6}' AND TAG IN (${q(spec.inTotal)}),V,0))) AS "V_${mc6}_TOTAL"`);
  }
  const mcols = snaps.flatMap(([mc6]) => [...spec.locs, 'TOTAL'].flatMap(t => [`"Q_${mc6}_${t}"`, `"V_${mc6}_${t}"`]));
  const sortCol = `"Q_${snaps[snaps.length - 1][0]}_TOTAL"`;

  return `WITH mo (M, SD) AS (SELECT * FROM VALUES ${snaps.map(([m, d]) => `('${m}', '${d}'::DATE)`).join(', ')}),
pt AS (SELECT TRIM(ST_CD) ST_CD, ST_NM, RDC_CD, UPPER(TRIM(NVL(ST_TYP,''))) ST_TYP FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
f AS (
 SELECT mo.M, TRIM(e.WERKS) ST_CD, TRY_TO_NUMBER(e.MATNR) AN, ${spec.tagExpr} TAG, SUM(e.LABST) Q, SUM(e.LABST_DMBTR) V
 FROM ${STOCK_FACT} e
 JOIN mo ON mo.SD = e.STOCK_DATE::DATE
 JOIN pt ON pt.ST_CD = TRIM(e.WERKS) AND pt.ST_TYP = '${spec.siteType}'
 WHERE e.STOCK_DATE::DATE IN (${dates.map(d => `'${d}'::DATE`).join(', ')})${spec.lgortWhere ? `\n  AND ${spec.lgortWhere}` : ''}${siteW.length ? `\n  AND ${siteW.join('\n  AND ')}` : ''}
 GROUP BY 1, 2, 3, 4),
pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GAN, ARTICLE_TYPE, DIVISION, MAJOR_CATEGORY_DESCRIPTION, MERCHANDISE_CATEGORY_CODE, MERCHANDISE_CATEGORY_DESCRIPTION, MRP, M_FAB_MAIN_MVGR_1, M_FAB_MAIN_MVGR_2, M_FIT, M_WEAVE_01, M_WEAVE_02, VENDOR_CODE, VENDOR_NAME, NEW_COLOR_CODE, NEW_SIZE_DESC, RANGE_SEGMENT, SEGMENT, SUB_DIVISION FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` +
  (needGp ? `,
gp AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) GEN_ART_NUMBER, ARTICLE_DESCRIPTION AS GEN_ART_DESC FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) = TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` : '') +
  (needRvs ? `,
${RVS_CTE}` : '') + `,
x AS (
 SELECT ${dims.map(d => `${dmap[d]} AS ${d}`).join(', ')}, f.M, f.TAG, f.Q, f.V
 FROM f
 LEFT JOIN pt ON pt.ST_CD = f.ST_CD
 LEFT JOIN pv ON pv.AN = f.AN` + (needGp ? `
 LEFT JOIN gp ON gp.GEN_ART_NUMBER = pv.GAN` : '') +
  (needRvs ? `
 ${rvsJoin('pv.MAJOR_CATEGORY_DESCRIPTION')}` : '') + `
 WHERE f.TAG IS NOT NULL
  AND (UPPER(TRIM(TO_VARCHAR(pv.ARTICLE_TYPE))) IN (${spec.artTypes})
       OR (UPPER(TRIM(TO_VARCHAR(pv.ARTICLE_TYPE))) = '1233' AND UPPER(TRIM(TO_VARCHAR(pv.SEGMENT))) = 'GM'))` +   // 1233 Stationary, GM only: pencil boxes / stationery sets in, NT carry bags out (user, 12-Nov-2026)
  (prodW.length ? `\n  AND ${prodW.join('\n  AND ')}` : '') + `
),
agg AS (SELECT GROUPING(${dims[0]}) AS "_G", ${dims.join(', ')}, ${meas.join(', ')} FROM x GROUP BY GROUPING SETS ((${dims.join(', ')}), ()))
SELECT "_G", COUNT(*) OVER (PARTITION BY "_G") AS "_N", ${dims.map(d => `TO_VARCHAR(${d}) AS ${d}`).join(', ')}, ${mcols.join(', ')}
FROM agg ORDER BY "_G" DESC, ${sortCol} DESC NULLS LAST ${o.limit ? `LIMIT ${o.limit + 1}` : ''}`;
}

/* One stored row as the page holds it: { d: {dim: text}, q: {'<YYYYMM>|<loc>': qty}, v: {...} },
   zeros left out. `months` are the load's 'YYYY-MM' months. */
function packer(dims, months, cols) {
  const keys = months.flatMap(m => cols.map(t => [`${mcode(m)}|${t}`, valCol('Q', m, t), valCol('V', m, t)]));
  return r => {
    const q = {}, v = {};
    for (const [k, cq, cv] of keys) {
      const a = Number(r[cq] || 0), b = Number(r[cv] || 0);
      if (a) q[k] = a;
      if (b) v[k] = b;
    }
    return { d: Object.fromEntries(dims.map(d => [d, r[d] === null || r[d] === undefined ? '' : String(r[d])])), q, v };
  };
}

function makeMthStockRouter(cfg) {
  const router = express.Router();
  const META = `${S}.${cfg.metaTbl}`;
  const SET_TBL = `${S}.${cfg.setTbl}`;
  const COLS = [...cfg.locs, 'TOTAL'];
  const pickable = cfg.locs;

  let building = null;   // { opts, startedAt, by } while a load runs
  let lastError = null;
  let metaReady = false;

  const rowsCache = new Map();   // `${tbl}|${loadedAt}` -> the "saved" object as JSON
  const remember = (map, key, val) => {
    map.delete(key); map.set(key, val);
    while (map.size > 3) map.delete(map.keys().next().value);
  };

  async function ensureMeta() {
    if (metaReady) return;
    await sf.query(`CREATE TABLE IF NOT EXISTS ${META} (
        LOAD_KEY VARCHAR, TBL VARCHAR, OPTS VARCHAR, ROW_COUNT NUMBER, GROUPS NUMBER,
        LOADED_AT VARCHAR, LOADED_BY VARCHAR, LOAD_SECS NUMBER)`);
    metaReady = true;
  }

  /* The months ET_STOCK_DATA can give and the day each one reads: the last day loaded in that
     month — the month-end, or for the running month its latest day (MTD). Kept 15 minutes. */
  let monthsMemo = null;
  async function monthsOnOffer() {
    if (monthsMemo && Date.now() - monthsMemo.at < 15 * 60 * 1000) return monthsMemo.val;
    const rows = await sf.query(`SELECT TO_CHAR(DATE_TRUNC('month', STOCK_DATE), 'YYYY-MM') AS "M",
        TO_CHAR(MAX(STOCK_DATE)::DATE, 'YYYY-MM-DD') AS "SD" FROM ${STOCK_FACT} GROUP BY 1 ORDER BY 1`, {}, { timeout: 600 });
    const last = rows.length ? rows[rows.length - 1].M : null;
    const val = rows.slice(-MAX_MONTHS).map(r => ({
      m: r.M, snap: r.SD, mtd: r.M === last && r.SD !== lastDay(r.M), short: r.M !== last && r.SD !== lastDay(r.M),
    }));
    monthsMemo = { at: Date.now(), val };
    return val;
  }

  const TTL = 60 * 1000;
  let listMemo = null, sTotalMemo = null;
  const fresh = memo => memo && Date.now() - memo.at < TTL;

  async function savedList() {
    if (fresh(listMemo)) return listMemo.val;
    await ensureMeta();
    const rows = await sf.query(`SELECT LOAD_KEY, TBL, OPTS, ROW_COUNT, GROUPS, LOADED_AT, LOADED_BY, LOAD_SECS
                                   FROM ${META} ORDER BY LOADED_AT DESC`);
    const val = rows.map(r => {
      let opts = null;
      try { opts = JSON.parse(r.OPTS || 'null'); } catch (_) { opts = null; }
      return { key: r.LOAD_KEY, tbl: r.TBL, opts, rows: Number(r.ROW_COUNT || 0), groups: Number(r.GROUPS || 0),
               loadedAt: r.LOADED_AT, loadedBy: r.LOADED_BY, secs: Number(r.LOAD_SECS || 0) };
    });
    listMemo = { at: Date.now(), val };
    return val;
  }

  async function runLoad(opts, user) {
    const key = monthsKey(opts.months);
    const target = keyTable(cfg.table, key);
    const tmp = `${S}.${target}_BUILD`;
    const t0 = Date.now();
    building = { opts, startedAt: new Date().toISOString(), by: user };
    lastError = null;
    try {
      await ensureMeta();
      await sf.query(`CREATE OR REPLACE TABLE ${tmp} AS ${cfg.buildSql({ ...opts, limit: 0 })}`, {}, { warehouse: BUILD_WH, timeout: 3600 });
      const r = (await sf.query(`SELECT COUNT_IF("_G" = 0) AS N, MAX(IFF("_G" = 0, "_N", NULL)) AS G FROM ${tmp}`))[0] || {};
      if (await sf.tableExists(S, target)) {
        await sf.query(`ALTER TABLE ${tmp} SWAP WITH ${S}.${target}`);
        await sf.query(`DROP TABLE IF EXISTS ${tmp}`);
      } else {
        await sf.query(`ALTER TABLE ${tmp} RENAME TO ${S}.${target}`);
      }
      const secs = Math.round((Date.now() - t0) / 1000);
      const now = new Date().toISOString();
      await sf.transaction(async (x) => {
        await x(`DELETE FROM ${META} WHERE LOAD_KEY = ${sqlStr(key)}`);
        await x(`INSERT INTO ${META} (LOAD_KEY, TBL, OPTS, ROW_COUNT, GROUPS, LOADED_AT, LOADED_BY, LOAD_SECS)
                 SELECT ${sqlStr(key)}, ${sqlStr(target)}, ${sqlStr(JSON.stringify(opts))},
                        ${Math.min(Number(r.N || 0), opts.limit)}, ${Number(r.G || 0)}, ${sqlStr(now)}, ${sqlStr(user)}, ${secs}`);
      });
      listMemo = null;
      // keep the newest MAX_SAVED loads
      const list = await savedList();
      for (const old of list.slice(MAX_SAVED)) {
        await sf.query(`DROP TABLE IF EXISTS ${S}.${old.tbl}`);
        await sf.query(`DELETE FROM ${META} WHERE LOAD_KEY = ${sqlStr(old.key)}`);
      }
      if (list.length > MAX_SAVED) listMemo = null;
      console.log(`[${cfg.tag}] ${key} by ${opts.groupBy.join(',')} loaded in ${secs}s by ${user} (${r.N} rows)`);
    } catch (e) {
      lastError = { at: new Date().toISOString(), opts, message: e.message || String(e) };
      console.error(`[${cfg.tag}] load failed:`, e.message || e);
      try { await sf.query(`DROP TABLE IF EXISTS ${tmp}`); } catch (_) { /* best effort */ }
    } finally {
      building = null;
    }
  }

  // ── S.TOTAL: one shared pick of locations, summed per month on the page ──
  let setReady = false;
  async function ensureSettings() {
    if (setReady) return;
    await sf.query(`CREATE TABLE IF NOT EXISTS ${SET_TBL} (KEY VARCHAR, VAL VARCHAR, UPDATED_BY VARCHAR, UPDATED_AT VARCHAR)`);
    setReady = true;
  }
  async function getSTotal() {
    if (fresh(sTotalMemo)) return sTotalMemo.val;
    try {
      await ensureSettings();
      const r = (await sf.query(`SELECT VAL, UPDATED_BY, UPDATED_AT FROM ${SET_TBL} WHERE KEY = 'S_TOTAL_LOCS'`))[0];
      let val = { locs: [], by: null, at: null };
      if (r) {
        let locs = [];
        try { locs = JSON.parse(r.VAL || '[]'); } catch (_) { locs = []; }
        val = { locs: pickable.filter(l => locs.includes(l)), by: r.UPDATED_BY, at: r.UPDATED_AT };
      }
      sTotalMemo = { at: Date.now(), val };
      return val;
    } catch (e) {
      console.error(`[${cfg.tag}] S.TOTAL read failed:`, e.message || e);
      return { locs: [], by: null, at: null };
    }
  }

  function filterWhere(filters, dims, skip) {
    const parts = ['"_G" = 0'];
    for (const [col, vals] of Object.entries(filters || {})) {
      if (col === skip || !dims.includes(col) || !Array.isArray(vals) || !vals.length) continue;
      const names = vals.filter(v => v !== '' && v != null).slice(0, 5000).map(sqlStr);
      const or = [];
      if (names.length) or.push(`${col} IN (${names.join(',')})`);
      if (vals.some(v => v === '' || v == null)) or.push(`NVL(${col}, '') = ''`);
      parts.push(`(${or.join(' OR ')})`);
    }
    return parts.join(' AND ');
  }

  const savedFor = async key => (await savedList()).find(x => x.key === key) || null;

  async function sendJson(req, res, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return res.type('application/json').send(text);
    const gz = await new Promise((ok, bad) => zlib.gzip(text, { level: 6 }, (e, b) => (e ? bad(e) : ok(b))));
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    return res.send(gz);
  }

  // ── routes ────────────────────────────────────────────────────────────────

  /* POST /<slug>/filter { key, filters, sLocs, groupBy? } — the header filters (and a narrower view
     Group by) over EVERY group of a saved load: real count, real totals, top <limit> rows.
     S.TOTAL per month = sum over load rows of max(loc, 0), as '<YYYYMM>|S_TOTAL'. */
  router.post(`/${cfg.slug}/filter`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const b = req.body || {};
    const m = await savedFor(String(b.key || ''));
    if (!m) return res.status(404).json({ error: 'That load is not saved.' });
    const dims = m.opts.groupBy, months = m.opts.months;
    const w = filterWhere(b.filters, dims);
    const sLocs = pickable.filter(l => (Array.isArray(b.sLocs) ? b.sLocs : []).includes(l));
    const sums = months.flatMap(mo => COLS.flatMap(t => [`SUM("${valCol('Q', mo, t)}") AS "${valCol('Q', mo, t)}"`,
      `SUM("${valCol('V', mo, t)}") AS "${valCol('V', mo, t)}"`]));
    const sTot = sLocs.length ? months.flatMap(mo => [
      `SUM(${sLocs.map(l => `GREATEST(NVL("${valCol('Q', mo, l)}", 0), 0)`).join(' + ')}) AS "SQ_${mcode(mo)}"`,
      `SUM(${sLocs.map(l => `GREATEST(NVL("${valCol('V', mo, l)}", 0), 0)`).join(' + ')}) AS "SV_${mcode(mo)}"`]) : [];
    const tbl = `${S}.${m.tbl}`;
    const limit = Number(m.opts.limit) || 50000;
    const sortCol = `"${valCol('Q', months[months.length - 1], 'TOTAL')}"`;
    const want = new Set((Array.isArray(b.groupBy) ? b.groupBy : []).map(c => String(c).toUpperCase()));
    const gdims = dims.filter(d => want.has(d));
    const regroup = gdims.length > 0 && gdims.length < dims.length;
    const [tot, rows, grp] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS "N", ${[...sums, ...sTot].join(', ')} FROM ${tbl} WHERE ${w}`, {}, { timeout: 600 }),
      regroup
        ? sf.query(`SELECT ${gdims.join(', ')}, ${[...sums, ...sTot].join(', ')} FROM ${tbl} WHERE ${w}
            GROUP BY ${gdims.join(', ')} ORDER BY ${sortCol} DESC NULLS LAST LIMIT ${limit}`, {}, { timeout: 600 })
        : sf.query(`SELECT * FROM ${tbl} WHERE ${w} ORDER BY ${sortCol} DESC NULLS LAST LIMIT ${limit}`, {}, { timeout: 600 }),
      regroup
        ? sf.queryOne(`SELECT COUNT(*) AS "N" FROM (SELECT 1 FROM ${tbl} WHERE ${w} GROUP BY ${gdims.join(', ')})`, {}, { timeout: 600 })
        : null,
    ]);
    const withS = (p, r) => {
      if (sLocs.length) for (const mo of months) { p.q[`${mcode(mo)}|S_TOTAL`] = Number(r[`SQ_${mcode(mo)}`] || 0); p.v[`${mcode(mo)}|S_TOTAL`] = Number(r[`SV_${mcode(mo)}`] || 0); }
      return p;
    };
    const total = withS(packer(dims, months, COLS)(tot || {}), tot || {});
    const loadRows = Number((tot && tot.N) || 0);
    if (!regroup) return sendJson(req, res, { full: true, groups: loadRows, loadRows, total, rows: rows.map(packer(dims, months, COLS)) });
    const pack = packer(gdims, months, COLS);
    return sendJson(req, res, { full: true, groupBy: gdims, groups: Number((grp && grp.N) || 0), loadRows, total,
      rows: rows.map(r => withS(pack(r), r)) });
  }));

  /* ── PIVOT (04-Nov-2026) — Auto Sale Live's pivot on a saved load ──────────────────────────────
     The page's MonthPlanPivotView (components/AsnPivot.jsx): the load's months across the top, the
     picked load columns down the side, the picked measures summed per cell over EVERY group of the
     load (not the top <limit> the grid holds), header filters, sort, Grand Total, .xlsx / .csv.
       ?key=<load key> &parts=[{months:[YYYYMM…]}] &group_cols=SEG,DIV &metric_cols=Q_TOTAL,V_0001
       &col_filters={"DIV":["MENS"]} &sort_col=<dim | <YYYYMM>__<metric>> &sort_dir &page &limit
     Measures: Q_<loc> / V_<loc> for every location and TOTAL, Q_ALL / V_ALL = every location added
     up (the "loc total" column), Q_S_TOTAL / V_S_TOTAL = the saved S.TOTAL (max(loc, 0) per load row).
     Response cells are "<YYYYMM>__<metric>", the shape streamPivotExport (salePlan.js) writes. */
  const PV_LOC = Object.fromEntries(COLS.map(t => [t, t]));
  async function pvCtx(q) {
    const m = await savedFor(String(q.key || ''));
    if (!m) { const e = new Error('That load is not saved — load it again.'); e.status = 404; throw e; }
    const dims = m.opts.groupBy;
    const loadMonths = m.opts.months;
    let parts = [];
    try { parts = JSON.parse(q.parts || '[]'); } catch (_) { parts = []; }
    const want = new Set((Array.isArray(parts) ? parts : []).flatMap(p => (Array.isArray(p && p.months) ? p.months : [])).map(String));
    const months = loadMonths.filter(mo => want.has(mcode(mo)));
    if (!months.length) { const e = new Error('Pick at least one month of the load.'); e.status = 400; throw e; }
    const gd = [...new Set(String(q.group_cols || '').split(',').map(s => s.trim().toUpperCase()))].filter(d => dims.includes(d));
    if (!gd.length) { const e = new Error(`Pick at least one row column of the load: ${dims.join(', ')}`); e.status = 400; throw e; }
    const sLocs = (await getSTotal()).locs;
    const expr = (mo, k) => {
      const mq = k.slice(0, 1), t = k.slice(2);
      if (t === 'ALL') return `SUM(${pickable.map(l => `NVL("${valCol(mq, mo, l)}", 0)`).join(' + ')})`;
      if (t === 'S_TOTAL') return `SUM(${sLocs.map(l => `GREATEST(NVL("${valCol(mq, mo, l)}", 0), 0)`).join(' + ')})`;
      return `SUM(NVL("${valCol(mq, mo, PV_LOC[t])}", 0))`;
    };
    const okMetric = k => /^[QV]_/.test(k) && (PV_LOC[k.slice(2)] || k.slice(2) === 'ALL' || (k.slice(2) === 'S_TOTAL' && sLocs.length));
    const metrics = [...new Set(String(q.metric_cols || '').split(',').map(s => s.trim().toUpperCase()))].filter(okMetric);
    if (!metrics.length) { const e = new Error('Pick at least one measure.'); e.status = 400; throw e; }
    let filters = {};
    try { filters = JSON.parse(q.col_filters || '{}'); } catch (_) { filters = {}; }
    const w = filterWhere(filters, dims);
    const dimSel = gd.map(d => `NVL(TO_VARCHAR(${d}), '') AS "${d}"`);
    const meas = months.flatMap(mo => metrics.map(k => `${expr(mo, k)} AS "${mcode(mo)}__${k}"`));
    const cellKeys = months.flatMap(mo => metrics.map(k => `${mcode(mo)}__${k}`));
    const sc = String(q.sort_col || '');
    const dir = String(q.sort_dir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const order = gd.includes(sc.toUpperCase()) ? `"${sc.toUpperCase()}" ${dir}`
      : cellKeys.includes(sc) ? `"${sc}" ${dir} NULLS LAST`
      : `"${cellKeys[cellKeys.length - metrics.length]}" DESC NULLS LAST`;   // the last month's first measure
    const tbl = `${S}.${m.tbl}`;
    const groupSql = `SELECT ${[...dimSel, ...meas].join(', ')} FROM ${tbl} WHERE ${w}
      GROUP BY ${gd.map(d => `NVL(TO_VARCHAR(${d}), '')`).join(', ')}`;
    const orderBy = `ORDER BY ${order}, ${gd.map(d => `"${d}"`).join(', ')}`;
    const allSql = `SELECT * FROM (${groupSql}) ${orderBy}`;
    const snaps = m.opts.snaps || {};
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label = mo => `${MON[Number(mo.slice(5, 7)) - 1]}-${mo.slice(2, 4)}${snaps[mo] ? ` · ${snaps[mo].split('-').reverse().join('-')}` : ''}`;
    const periods = months.map(mo => ({ num: Number(mcode(mo)), label: label(mo) }));
    return { tbl, w, gd, metrics, meas, cellKeys, allSql, groupSql, orderBy, periods, months, dims, filters, key: m.key };
  }
  const pvMetricLabel = k => `${k.slice(2) === 'ALL' ? 'LOC TOTAL' : k.slice(2) === 'S_TOTAL' ? 'S.TOTAL' : k.slice(2)} ${k[0] === 'Q' ? 'Q' : '₹'}`;

  router.get(`/${cfg.slug}/pivot`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    let c;
    try { c = await pvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const [rows, tot] = await Promise.all([
      sf.query(`SELECT COUNT(*) OVER () AS "_N", p.* FROM (${c.groupSql}) p ${c.orderBy} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
      sf.queryOne(`SELECT ${c.meas.join(', ')} FROM ${c.tbl} WHERE ${c.w}`, {}, { timeout: 600 }),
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

  router.get(`/${cfg.slug}/pivot-values`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const m = await savedFor(String(req.query.key || ''));
    if (!m) return res.json([]);
    const dims = m.opts.groupBy;
    const col = String(req.query.col || '').toUpperCase();
    if (!dims.includes(col)) return res.json([]);
    let filters = {};
    try { filters = JSON.parse(req.query.col_filters || '{}'); } catch (_) { filters = {}; }
    const rows = await sf.query(`SELECT DISTINCT NVL(TO_VARCHAR(${col}), '') AS "V" FROM ${S}.${m.tbl}
        WHERE ${filterWhere(filters, dims, col)} ORDER BY 1 LIMIT 5000`, {}, { timeout: 600 });
    res.json(rows.map(r => String(r.V)));
  }));

  /* the whole pivot (every row) as .xlsx / .csv with a Grand Total row — Auto Sale's writers */
  const pvExport = csv => asyncHandler(async (req, res) => {
    let c;
    try { c = await pvCtx(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const { streamPivotExport, streamPivotCsv } = require('./salePlan').pivotStreams;
    const name = `${cfg.tag.replace(/[^A-Za-z0-9]+/g, '_')}_Pivot_${c.months.map(mcode).join('_')}`;
    await (csv ? streamPivotCsv : streamPivotExport)(res, {
      sql: c.allSql, dimKeys: c.gd, metricKeys: c.metrics, periods: c.periods.map(p => p.num),
      labelOf: k => (c.metrics.includes(k) ? pvMetricLabel(k) : k),
      periodLabel: n => (c.periods.find(p => p.num === n) || {}).label || String(n),
      sheetName: 'Pivot', filename: `${name}.${csv ? 'csv' : 'xlsx'}`,
    });
  });
  router.get(`/${cfg.slug}/pivot-export`, requireAuth, requirePermission(`${MODULE}:view`), pvExport(false));
  router.get(`/${cfg.slug}/pivot-export-csv`, requireAuth, requirePermission(`${MODULE}:view`), pvExport(true));

  router.get(`/${cfg.slug}/distinct`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const m = await savedFor(String(req.query.key || ''));
    if (!m) return res.json({ values: [], capped: false });
    const dims = m.opts.groupBy;
    const col = String(req.query.col || '');
    if (!dims.includes(col)) return res.json({ values: [], capped: false });
    let filters = {};
    try { filters = JSON.parse(req.query.filters || '{}'); } catch (_) { filters = {}; }
    const s = String(req.query.search || '').trim().slice(0, 100);
    const rows = await sf.query(`SELECT DISTINCT NVL(${col}, '') AS "V" FROM ${S}.${m.tbl}
        WHERE ${filterWhere(filters, dims, col)}${s ? ` AND ${col} ILIKE ${sqlStr(`%${s}%`)}` : ''}
        ORDER BY 1 LIMIT 501`, {}, { timeout: 600 });
    res.json({ values: rows.slice(0, 500).map(r => String(r.V)), capped: rows.length > 500 });
  }));

  /* The months on offer, the saved loads, and one load's rows: ?key=<months key>, or the newest. */
  router.get(`/${cfg.slug}/last`, requireAuth, requirePermission(`${MODULE}:view`), asyncHandler(async (req, res) => {
    const [list, sTotal, months] = await Promise.all([savedList(), getSTotal(), monthsOnOffer()]);
    const state = { building, lastError, dims: cfg.dims, locs: cfg.locs, inTotal: cfg.inTotal, limits: LIMITS, sTotal, months,
                    loads: list.map(({ tbl, opts, ...rest }) => ({ ...rest, months: opts ? opts.months : [], snaps: opts ? opts.snaps : {},
                      groupBy: opts ? opts.groupBy : [] })) };
    if (req.query.status === '1') return res.json(state);
    const want = String(req.query.key || '');
    const m = list.find(x => x.key === want) || list[0];
    const cached = m && rowsCache.has(`${m.tbl}|${m.loadedAt}`);
    if (!m || (!cached && !(await sf.tableExists(S, m.tbl)))) return res.json({ ...state, saved: null });
    const rowsKey = `${m.tbl}|${m.loadedAt}`;
    let savedJson = rowsCache.get(rowsKey);
    if (!savedJson) {
      const opts = m.opts;
      const sortCol = `"${valCol('Q', opts.months[opts.months.length - 1], 'TOTAL')}"`;
      const rows = await sf.query(`SELECT * FROM ${S}.${m.tbl} ORDER BY "_G" DESC, ${sortCol} DESC NULLS LAST LIMIT ${Number(opts.limit) + 1}`, {}, { timeout: 600 });
      const pack = packer(opts.groupBy, opts.months, COLS);
      const totRow = rows.find(r => Number(r._G) === 1);
      savedJson = JSON.stringify({
        key: m.key, opts, loadedAt: m.loadedAt, loadedBy: m.loadedBy, secs: m.secs, groups: m.groups,
        total: totRow ? pack(totRow) : null,
        rows: rows.filter(r => Number(r._G) !== 1).slice(0, opts.limit).map(pack),
      });
      remember(rowsCache, rowsKey, savedJson);
    }
    const stateJson = JSON.stringify(state);
    return sendJson(req, res, `${stateJson.slice(0, -1)},"saved":${savedJson}}`);
  }));

  router.put(`/${cfg.slug}/s-total`, requireAuth, requirePermission(`${MODULE}:manage`), asyncHandler(async (req, res) => {
    const want = new Set((Array.isArray(req.body && req.body.locs) ? req.body.locs : []).map(String));
    const locs = pickable.filter(l => want.has(l));
    const user = (req.user && req.user.username) || 'system';
    await ensureSettings();
    await sf.transaction(async (x) => {
      await x(`DELETE FROM ${SET_TBL} WHERE KEY = 'S_TOTAL_LOCS'`);
      await x(`INSERT INTO ${SET_TBL} (KEY, VAL, UPDATED_BY, UPDATED_AT)
               SELECT 'S_TOTAL_LOCS', ${sqlStr(JSON.stringify(locs))}, ${sqlStr(user)}, ${sqlStr(new Date().toISOString())}`);
    });
    sTotalMemo = null;
    res.json({ sTotal: await getSTotal() });
  }));

  router.post(`/${cfg.slug}/load`, requireAuth, requirePermission(`${MODULE}:manage`), asyncHandler(async (req, res) => {
    const opts = cleanOpts(req.body || {}, cfg.dims);
    if (!opts.months.length) return res.status(400).json({ error: 'Pick at least one month.' });
    if (opts.months.length > MAX_MONTHS) return res.status(400).json({ error: `Pick at most ${MAX_MONTHS} months.` });
    if (!opts.groupBy.length) return res.status(400).json({ error: 'Pick at least one group-by column.' });
    const offer = Object.fromEntries((await monthsOnOffer()).map(x => [x.m, x.snap]));
    const missing = opts.months.filter(mo => !offer[mo]);
    if (missing.length) return res.status(400).json({ error: `No stock loaded for ${missing.join(', ')}.` });
    opts.snaps = Object.fromEntries(opts.months.map(mo => [mo, offer[mo]]));
    if (building) return res.status(409).json({ error: 'A load is already running — wait for it to finish.', building });
    const user = (req.user && req.user.username) || 'system';
    runLoad(opts, user);   // not awaited: the page polls /last?status=1
    res.status(202).json({ started: true, building });
  }));

  return router;
}

module.exports = { makeMthStockRouter, monthSql, packer, cleanOpts, monthsKey, keyTable, LIMITS, MAX_MONTHS };
