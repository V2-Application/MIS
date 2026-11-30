'use strict';
/* ============================================================================
   akash/prpo.js — Planning Reports > PRPO (purchase plan vs PO)
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET  /prpo             the newest snapshot { cur, months[12], asof, rows[], snap }
     GET  /prpo/grid?mj=    one MAJ_CAT of that snapshot split by grid
     POST /prpo/refresh     read Snowflake again and store a new snapshot

   Source algorithm: RDC Category Review > "Purchase versus PO report"
   (ml-engine app/rdc_review/purchase/pvp_export.py, grid_export.py, pur_export3.BASE).
   All figures are QTY (units):

     PLAN     approved purchase plan: AKS_GOLD.MTF_PP_PLAN_SAVED.BGT_PUR_Q_INIT x 1000 of
              the session approved in AKS_OPS.MTF_MONTH_APPROVAL, per MAJ_CAT x month
              (grids: MTF_PP_PLAN_SUB_SAVED via MTF_MONTH_SUB_APPROVAL, per level)
     PEND PO  qty still pending on RDC POs (DH24 RDC-FRK, DW01 RDC-KOL), by the month its
              delivery date (SAP ex-factory date, EKET-EINDT = EX_FAC_DT) falls in;
              delivery date before this month = OVERDUE PO
              (until 23-Nov-2026: GRC due date = delivery date + the vendor's usual offset)
     GRC      goods received at both RDCs since the 1st of this month
     OTB      1st month:   PLAN - GRC - OVERDUE PO - PEND PO
              next months: previous month's NEG OTB + PLAN - PEND PO
     POS OTB  MAX(OTB, 0)       NEG OTB  MIN(OTB, 0)
   OTB is worked out per MAJ_CAT (and per grid value of a MAJ_CAT); SEG / DIV / SUB_DIV
   and the totals are sums of their MAJ_CAT rows.
   Permission: aks_rdc_review:view (read), aks_rdc_review:manage (refresh).
   ============================================================================ */

const express = require('express');
const zlib = require('zlib');
const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const router = express.Router();
const PERM = 'aks_rdc_review:view';
const PERM_REFRESH = 'aks_rdc_review:manage';

// PO lines of both RDCs with their pending qty and month date (DUE_DT = the SAP delivery /
// ex-factory date, user 23-Nov-2026; no vendor offset).
// SOURCE (23-Nov-2026): the GOLD daily-snapshot views the MIS PO pages moved to on 5-Nov
// (Snowflake tasks 02:15 / 04:00 IST). BRONZE.ST_VAR_PO / ST_VAR_PO_GRC stopped loading on
// 5-Nov, which froze GRC at 4-Nov and PEND PO at that day's book however often PRPO refreshed.
// The PO view carries open lines only and no MC_CODE: the MC comes from the product master
// (the variant, else its generic article).
const PO_SRC = 'V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP';
const GRC_SRC = 'V2RETAIL.GOLD.VW_GRC_DAILY_SNAP';
const BASE = `
z AS (SELECT TRIM(MATKL) MATKL, MAX(SEG) SEG, MAX(DIVISION) DV, MAX(SUB_DIVISION) SD, MAX(MAJ_CAT) MJ
        FROM V2RETAIL.BRONZE.ZMC_MASTER GROUP BY 1),
po0 AS (SELECT * FROM ${PO_SRC} WHERE ST_CD IN ('DH24', 'DW01')),
pmc AS (SELECT TO_VARCHAR(ARTICLE_NUMBER) A, MAX(NULLIF(TRIM(TO_VARCHAR(MERCHANDISE_CATEGORY_CODE)), '')) MC
          FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
         WHERE TO_VARCHAR(ARTICLE_NUMBER) IN (SELECT TO_VARCHAR(ARTICLE_NUMBER) FROM po0 UNION SELECT TO_VARCHAR(GEN_ARTICLE) FROM po0)
         GROUP BY 1),
po AS (SELECT p.*, COALESCE(NULLIF(TRIM(p.MC_CODE), ''), a.MC, g.MC) MC
         FROM po0 p LEFT JOIN pmc a ON a.A = TO_VARCHAR(p.ARTICLE_NUMBER) LEFT JOIN pmc g ON g.A = TO_VARCHAR(p.GEN_ARTICLE)),
ln AS (
  SELECT p.PO_NUMBER, z.MJ, p.DELIVERY_DATE DUE_DT,
         p.ARTICLE_NUMBER, p.GEN_ARTICLE, p.VENDOR_CODE, p.VENDOR_NAME,
         NVL(p.PEND_QTY, 0) PEND_QTY, IFF(p.PO_QTY > 0, p.PO_VAL / p.PO_QTY, 0) PR
    FROM po p JOIN z ON z.MATKL = p.MC
   WHERE z.SEG IN ('APP', 'GM') AND p.DELIVERY_DATE IS NOT NULL
)`;

// pvp_export.SQL
const SQL = `
WITH ${BASE},
mj AS (SELECT MAJ_CAT, MAX(SEG) SEG, MAX(DIVISION) DV, MAX(SUB_DIVISION) SD FROM V2RETAIL.BRONZE.ZMC_MASTER GROUP BY 1),
plan AS (
  SELECT s.MAJ_CAT MJ, TO_VARCHAR(s.MONTH_ID) M, SUM(s.BGT_PUR_Q_INIT) * 1000 PLAN_Q, LISTAGG(DISTINCT s.SSN, ',') SSNS, MAX(s.SESSION_ID) SESS
    FROM V2RETAIL.AKS_GOLD.MTF_PP_PLAN_SAVED s
    JOIN V2RETAIL.AKS_OPS.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
   GROUP BY 1, 2
),
grc AS (
  SELECT z.MJ, TO_CHAR(g.GRC_DATE, 'YYYYMM') M, SUM(g.GRC_QTY) GRC_Q, SUM(g.GRC_VAL) GRC_V
    FROM ${GRC_SRC} g JOIN z ON z.MATKL = TRIM(g.MC_CODE)
   WHERE g.ST_CD IN ('DH24', 'DW01') AND g.GRC_DATE >= DATE_TRUNC('month', CURRENT_DATE())
   GROUP BY 1, 2
),
pend AS (
  SELECT MJ, IFF(DUE_DT < DATE_TRUNC('month', CURRENT_DATE()), 'OD', TO_CHAR(DUE_DT, 'YYYYMM')) M,
         SUM(PEND_QTY) PO_Q, SUM(PEND_QTY * PR) PO_V, COUNT(DISTINCT PO_NUMBER) PO_N
    FROM ln WHERE PEND_QTY > 0 GROUP BY 1, 2
),
k AS (SELECT MJ, M FROM plan UNION SELECT MJ, M FROM grc UNION SELECT MJ, M FROM pend)
SELECT k.MJ, mj.SEG, mj.DV, mj.SD, k.M, plan.SSNS, plan.SESS, plan.PLAN_Q, grc.GRC_Q, grc.GRC_V, pend.PO_Q, pend.PO_V, pend.PO_N,
       TO_CHAR(CURRENT_DATE(), 'YYYYMM') CUR, TO_CHAR(CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP()), 'YYYY-MM-DD HH24:MI') ASOF
  FROM k LEFT JOIN mj ON mj.MAJ_CAT = k.MJ
  LEFT JOIN plan ON plan.MJ = k.MJ AND plan.M = k.M
  LEFT JOIN grc ON grc.MJ = k.MJ AND grc.M = k.M
  LEFT JOIN pend ON pend.MJ = k.MJ AND pend.M = k.M`;

// grid_export.SQL: the same plan / PO / GRC split by a sub-level of the article, per MAJ_CAT.
// Plan = MTF_PP_PLAN_SUB_SAVED of the session approved per level x month (MTF_MONTH_SUB_APPROVAL);
// PO / GRC take the article's value from VW_PRODUCT_MASTER (variant first, then its generic article).
// one = true: a single MAJ_CAT (@mj, the live fallback); false: every MAJ_CAT (the snapshot).
const GRID_LEVELS = {
  SEG:  'RANGE_SEGMENT',
  SZ:   'SIZE1',
  MVGR: 'M_FAB_MAIN_MVGR_1',
  YRN:  'M_FAB_MAIN_MVGR_2',
  VND:  'MERGE_VENDOR_CODE',
  CLR:  'COLOR',
};
const GL = Object.keys(GRID_LEVELS);
const gridSql = one => `
WITH ${BASE},
pl AS (SELECT MJ, TO_VARCHAR(ARTICLE_NUMBER) A, TO_VARCHAR(GEN_ARTICLE) G, VENDOR_CODE, VENDOR_NAME,
              IFF(DUE_DT < DATE_TRUNC('month', CURRENT_DATE()), 'OD', TO_CHAR(DUE_DT, 'YYYYMM')) M,
              PEND_QTY Q, PEND_QTY * PR V
         FROM ln WHERE PEND_QTY > 0${one ? ' AND MJ = @mj' : ''}),
gr AS (SELECT z.MJ, TO_VARCHAR(g.ARTICLE_NUMBER) A, TO_VARCHAR(g.GEN_ARTICLE) G, g.VENDOR_CODE, g.VENDOR_NAME, TO_CHAR(g.GRC_DATE, 'YYYYMM') M,
              g.GRC_QTY Q, g.GRC_VAL V
         FROM ${GRC_SRC} g JOIN z ON z.MATKL = TRIM(g.MC_CODE)
        WHERE g.ST_CD IN ('DH24', 'DW01') AND z.SEG IN ('APP', 'GM')${one ? ' AND z.MJ = @mj' : ''} AND g.GRC_DATE >= DATE_TRUNC('month', CURRENT_DATE())),
arts AS (SELECT A FROM pl UNION SELECT G FROM pl UNION SELECT A FROM gr UNION SELECT G FROM gr),
m AS (SELECT TO_VARCHAR(ARTICLE_NUMBER) A,
         ${GL.map(k => `MAX(NULLIF(TRIM(TO_VARCHAR(${GRID_LEVELS[k]})), '')) ${k}`).join(', ')},
         MAX(MERGE_VENDOR_NAME) VND_NM
        FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER WHERE TO_VARCHAR(ARTICLE_NUMBER) IN (SELECT A FROM arts) GROUP BY 1),
ev AS (
  SELECT 'PO' K, x.MJ, x.M, x.Q, x.V, NVL(a.VND_NM, g.VND_NM) MVN, x.VENDOR_CODE, x.VENDOR_NAME,
         ${GL.map(k => `UPPER(NVL(a.${k}, g.${k})) ${k}`).join(', ')}
    FROM pl x LEFT JOIN m a ON a.A = x.A LEFT JOIN m g ON g.A = x.G
  UNION ALL
  SELECT 'GRC', x.MJ, x.M, x.Q, x.V, NVL(a.VND_NM, g.VND_NM), x.VENDOR_CODE, x.VENDOR_NAME,
         ${GL.map(k => `UPPER(NVL(a.${k}, g.${k}))`).join(', ')}
    FROM gr x LEFT JOIN m a ON a.A = x.A LEFT JOIN m g ON g.A = x.G
),
-- vendor grid falls back to the PO's own vendor when the master has no merge vendor
ev2 AS (SELECT K, MJ, M, Q, V, IFF(VND IS NULL, TO_VARCHAR(VENDOR_CODE), VND) VND, IFF(VND IS NULL, VENDOR_NAME, MVN) VND_NM,
               ${GL.filter(k => k !== 'VND').join(', ')} FROM ev),
u AS (SELECT K, MJ, M, Q, V, LVL, NVL(SV, '(NOT TAGGED)') SV, IFF(LVL = 'VND', VND_NM, NULL) NM
        FROM ev2 UNPIVOT INCLUDE NULLS (SV FOR LVL IN (${GL.join(', ')})))
SELECT 'ACT' SRC, LVL, MJ, SV, MAX(NM) NM, M,
       SUM(IFF(K = 'PO', Q, 0)) PO_Q, SUM(IFF(K = 'PO', V, 0)) PO_V, SUM(IFF(K = 'GRC', Q, 0)) GRC_Q, SUM(IFF(K = 'GRC', V, 0)) GRC_V, NULL PLAN_Q, NULL BGT_P
  FROM u GROUP BY LVL, MJ, SV, M
UNION ALL
SELECT 'PLAN', s.LEVEL, s.MAJ_CAT, UPPER(TRIM(TO_VARCHAR(s.SUB_VALUE))), NULL, TO_VARCHAR(s.MONTH_ID), NULL, NULL, NULL, NULL, SUM(s.BGT_PUR_Q_INIT) * 1000, NULL
  FROM V2RETAIL.AKS_GOLD.MTF_PP_PLAN_SUB_SAVED s
  JOIN V2RETAIL.AKS_OPS.MTF_MONTH_SUB_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID AND a.LEVEL = s.LEVEL
 WHERE s.LEVEL IN (${GL.map(k => `'${k}'`).join(', ')})${one ? ' AND s.MAJ_CAT = @mj' : ''}
 GROUP BY 2, 3, 4, 6
UNION ALL
-- BGT CONT %: the national (RDC = CO) sub-level contribution bulk-uploaded under Transfer In &
-- Purchase Plan > Contribution % (AKS_SILVER.SLV_MTF_CONT_<level>, a fraction; SSN rows summed)
${GL.map(k => `SELECT 'BGT', '${k}', c.MAJ_CAT, UPPER(TRIM(TO_VARCHAR(c.SUB_VALUE))), NULL, TO_CHAR(c.MONTH_DATE, 'YYYYMM'),
       NULL, NULL, NULL, NULL, NULL, SUM(c.CONT_PCT)
  FROM V2RETAIL.AKS_SILVER.SLV_MTF_CONT_${k} c
 WHERE TRIM(c.RDC_CD) = 'CO' AND c.MONTH_DATE >= DATE_TRUNC('month', CURRENT_DATE())${one ? ' AND c.MAJ_CAT = @mj' : ''}
 GROUP BY 3, 4, 6`).join(' UNION ALL ')}`;

const addMonth = (yyyymm, n) => {
  const k = Math.floor(+yyyymm / 100) * 12 + (+yyyymm % 100) - 1 + n;
  return `${Math.floor(k / 12)}${String(k % 12 + 1).padStart(2, '0')}`;
};
const num = v => (v == null ? 0 : Number(v) || 0);
const monthsFrom = cur => Array.from({ length: 12 }, (_, i) => addMonth(cur, i));
const nowCur = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`; };

// add one raw (month) row into a leaf's sums
function accum(v, r, cur, mset, last) {
  const add = (k, x) => { v[k] = (v[k] || 0) + num(x); };
  const m = r.M;
  if (m === 'OD') { add('OD_PO_Q', r.PO_Q); add('OD_PO_V', r.PO_V); return; }
  if (mset.has(m)) {
    if (r.BGT_P != null) add(`${m}_BGT_P`, r.BGT_P);
    if (r.PLAN_Q != null) { add(`${m}_PLAN_Q`, r.PLAN_Q); v[`${m}_HAS`] = 1; }
    add(`${m}_PO_Q`, r.PO_Q); add(`${m}_PO_V`, r.PO_V);
    if (m === cur) { add('CUR_GRC_Q', r.GRC_Q); add('CUR_GRC_V', r.GRC_V); }
  } else if (m && m > last) { add('LATER_PO_Q', r.PO_Q); add('LATER_PO_V', r.PO_V); }
}

/* One MAJ CAT (or one grid value of a MAJ CAT): OTB, POS OTB and NEG OTB per month, all in qty.
 *   1st month   OTB = PLAN - GRC - OVERDUE PO - PEND PO
 *   next months OTB = previous month's NEG OTB + PLAN - PEND PO
 *   POS OTB = MAX(OTB, 0)   NEG OTB = MIN(OTB, 0)
 * A month with no approved plan leaves PLAN / OTB / POS / NEG blank; the NEG carry passes through it. */
function leafRow(v, row, months, cur) {
  let carry = 0, totPlan = 0, totPo = num(v.OD_PO_Q), totPos = 0;
  months.forEach((m, i) => {
    const po = num(v[`${m}_PO_Q`]);
    row[`${m}_PO_Q`] = Math.round(po);
    row[`${m}_PO_V`] = Math.round(num(v[`${m}_PO_V`]));
    totPo += po;
    // BGT CONT % (grids only): the national contribution of this grid value, x 100
    if (v[`${m}_BGT_P`] != null) row[`${m}_BGT_PCT`] = Math.round(num(v[`${m}_BGT_P`]) * 10000) / 100;
    if (!v[`${m}_HAS`]) { row[`${m}_PLAN_Q`] = row[`${m}_OTB_Q`] = row[`${m}_POS_Q`] = row[`${m}_NEG_Q`] = null; return; }
    const plan = num(v[`${m}_PLAN_Q`]);
    const otb = i === 0 && m === cur
      ? plan - num(v.CUR_GRC_Q) - num(v.OD_PO_Q) - po
      : carry + plan - po;
    const pos = Math.max(otb, 0), neg = Math.min(otb, 0);
    carry = neg; totPlan += plan; totPos += pos;
    row[`${m}_PLAN_Q`] = Math.round(plan);
    row[`${m}_OTB_Q`] = Math.round(otb);
    row[`${m}_POS_Q`] = Math.round(pos);
    row[`${m}_NEG_Q`] = Math.round(neg);
  });
  for (const k of ['OD_PO_Q', 'OD_PO_V', 'CUR_GRC_Q', 'CUR_GRC_V', 'LATER_PO_Q', 'LATER_PO_V']) row[k] = Math.round(num(v[k]));
  row.TOT_PLAN_Q = Math.round(totPlan);
  row.TOT_PO_Q = Math.round(totPo);
  row.TOT_POS_Q = Math.round(totPos);
  row.CLOSE_NEG_Q = Math.round(carry);
  return row;
}

// parents = plain sums of their MAJ CAT rows (a parent's POS OTB is the room its MAJ CATs still
// have, its NEG OTB their over-buy; one MAJ CAT's room never nets off another's over-buy).
// Plan / OTB / POS / NEG stay blank only when no MAJ CAT under it has a plan for the month.
const TEXT = new Set(['NODE', 'LVL', 'NAME', 'SSN', 'SV']);
function addInto(acc, row) {
  for (const k in row) {
    if (TEXT.has(k)) continue;
    const x = row[k];
    if (x == null) { if (!(k in acc)) acc[k] = null; } else acc[k] = (acc[k] ?? 0) + x;
  }
}

// main report: MAJ_CAT x month rows -> nodes ALL > SEG > DIV > SUB_DIV > MAJ_CAT
function build(rows) {
  const cur = rows[0]?.CUR || nowCur();
  const months = monthsFrom(cur);
  const mset = new Set(months), last = months[11];
  const leaves = new Map(), unmapped = new Set(), sessions = new Set();
  for (const r of rows) {
    if (r.SEG !== 'APP' && r.SEG !== 'GM') { if (r.SEG == null) unmapped.add(r.MJ); continue; }
    if (r.SESS) sessions.add(r.SESS);
    const key = ['ALL', r.SEG, r.DV, r.SD, r.MJ].join('|');
    let d = leaves.get(key);
    if (!d) { d = { path: ['ALL', r.SEG, r.DV, r.SD, r.MJ], ssn: new Set(), v: Object.create(null) }; leaves.set(key, d); }
    if (r.SSNS) r.SSNS.split(',').forEach(s => d.ssn.add(s));
    accum(d.v, r, cur, mset, last);
  }
  const nodes = new Map();
  for (const [key, d] of leaves) {
    const leaf = leafRow(d.v, {}, months, cur);
    for (let i = 1; i <= 4; i++) {
      const k = d.path.slice(0, i).join('|');
      let n = nodes.get(k);
      if (!n) { n = { NODE: k, LVL: i - 1, NAME: i > 1 ? d.path[i - 1] : 'All categories', ssn: new Set(), acc: {} }; nodes.set(k, n); }
      d.ssn.forEach(s => n.ssn.add(s));
      addInto(n.acc, leaf);
    }
    nodes.set(key, { NODE: key, LVL: 4, NAME: d.path[4], ssn: d.ssn, acc: leaf });
  }
  const out = [...nodes.values()]
    .map(n => ({ NODE: n.NODE, LVL: n.LVL, NAME: n.NAME, SSN: [...n.ssn].sort().join(','), ...n.acc }))
    .sort((a, b) => a.LVL - b.LVL || a.NODE.localeCompare(b.NODE));
  return { cur, months, asof: rows[0]?.ASOF || null, rows: out, sessions: [...sessions], unmapped: [...unmapped].sort() };
}

// grid rows -> Map MJ -> { SEG: [row], SZ: [...], ... }, each row one grid value with the same columns
function buildGrids(rows, cur) {
  const months = monthsFrom(cur);
  const mset = new Set(months), last = months[11];
  const by = new Map();   // MJ -> LVL -> SV -> { name, v }
  for (const r of rows) {
    if (!GRID_LEVELS[r.LVL] || !r.MJ) continue;
    let mj = by.get(r.MJ);
    if (!mj) { mj = Object.fromEntries(GL.map(k => [k, new Map()])); by.set(r.MJ, mj); }
    const sv = r.SV == null || r.SV === '' ? '(NOT TAGGED)' : String(r.SV);
    let d = mj[r.LVL].get(sv);
    if (!d) { d = { name: null, v: Object.create(null) }; mj[r.LVL].set(sv, d); }
    if (r.NM) d.name = r.NM;
    accum(d.v, r, cur, mset, last);
  }
  const out = new Map();
  for (const [mjName, lv] of by) {
    const levels = {};
    for (const k of GL) {
      levels[k] = [...lv[k].entries()]
        .map(([sv, d]) => leafRow(d.v, { NODE: sv, SV: sv, NAME: d.name ? `${sv} · ${d.name}` : sv }, months, cur))
        .filter(r => months.some(m => r[`${m}_PLAN_Q`] != null || r[`${m}_PO_Q`] || r[`${m}_BGT_PCT`] > 0) || r.OD_PO_Q || r.CUR_GRC_Q)
        .sort((a, b) => a.SV.localeCompare(b.SV));
    }
    out.set(mjName, levels);
  }
  return { cur, months, grids: out };
}

/* ── Snapshot ────────────────────────────────────────────────────────────────
 * Refresh runs both queries once (main ~2 s, every MAJ CAT's grids ~12 s) and stores the result
 * in AKS_GOLD.PRPO_SNAP (db-scripts/557): KIND 'MAIN' = the report, KIND 'GRID' = one row per
 * MAJ CAT. Opening the page then reads the stored JSON (gzip, kept in memory) instead of
 * Snowflake maths. The MAIN row is written last, so the newest MAIN always has its grids. */
const SNAP = 'V2RETAIL.AKS_GOLD.PRPO_SNAP';
const PART = 4_000_000;   // chars per PAYLOAD row (VARCHAR max is 16 MB)
const KEEP = 2;           // snapshots kept (the newest + the one before)
const CHECK_MS = 60_000;  // how often a server looks for a snapshot another server wrote

let tableReady = null;
const ensureTable = () => (tableReady ||= sf.query(`CREATE TABLE IF NOT EXISTS ${SNAP} (
    SNAP_ID VARCHAR(20) NOT NULL, KIND VARCHAR(10) NOT NULL, MJ VARCHAR(200), PART NUMBER NOT NULL,
    PAYLOAD VARCHAR(16777216), TAKEN_AT TIMESTAMP_NTZ, TAKEN_BY VARCHAR(100))`, {}, { timeout: 60 })
  .catch(e => { tableReady = null; throw e; }));

const split = s => { const out = []; for (let i = 0; i < s.length; i += PART) out.push(s.slice(i, i + PART)); return out.length ? out : ['']; };

async function insertRows(snapId, by, recs) {   // recs: [{ kind, mj, part, payload }]
  let i = 0;
  while (i < recs.length) {
    const batch = [];
    let bytes = 0;
    while (i < recs.length && batch.length < 200 && (bytes === 0 || bytes + recs[i].payload.length < 6_000_000)) {
      bytes += recs[i].payload.length; batch.push(recs[i]); i += 1;
    }
    const params = { sid: snapId, by };
    const vals = batch.map((r, j) => {
      params[`k${j}`] = r.kind; params[`m${j}`] = r.mj; params[`p${j}`] = r.part; params[`d${j}`] = r.payload;
      return `(@k${j}, @m${j}, @p${j}, @d${j})`;
    });
    await sf.query(`INSERT INTO ${SNAP} (SNAP_ID, KIND, MJ, PART, PAYLOAD, TAKEN_AT, TAKEN_BY)
      SELECT @sid, column1, column2, column3, column4, CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ, @by
        FROM VALUES ${vals.join(', ')}`, params, { timeout: 300 });
  }
}

let snap = null;        // { id, meta, gz, checkedAt }  the newest MAIN, gzipped JSON
let building = null;    // the refresh in progress (one at a time)
const gridCache = new Map();   // `${snapId}|${mj}` -> gz

async function takeSnapshot(by) {
  await ensureTable();
  const t0 = Date.now();
  const [main, grid] = await Promise.all([
    sf.query(SQL, {}, { timeout: 600 }),
    sf.query(gridSql(false), {}, { timeout: 900 }),
  ]);
  const tq = Date.now() - t0;
  const data = build(main);
  const { grids } = buildGrids(grid, data.cur);
  const snapId = new Date(Date.now() + 5.5 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);   // IST yyyymmddhhmmss
  const meta = { snapId, takenBy: by, asof: data.asof, queryMs: tq, majCats: grids.size };
  const recs = [];
  for (const [mj, levels] of grids) split(JSON.stringify({ mj, levels })).forEach((p, part) => recs.push({ kind: 'GRID', mj, part, payload: p }));
  const t1 = Date.now();
  await insertRows(snapId, by, recs);
  meta.buildMs = Date.now() - t0;
  meta.saveMs = Date.now() - t1;
  // the MAIN row last: readers only ever see a finished snapshot
  const body = JSON.stringify({ ...data, snap: meta });
  await insertRows(snapId, by, split(body).map((p, part) => ({ kind: 'MAIN', mj: null, part, payload: p })));
  meta.buildMs = Date.now() - t0;
  await sf.query(`DELETE FROM ${SNAP} WHERE SNAP_ID NOT IN (
      SELECT SNAP_ID FROM (SELECT DISTINCT SNAP_ID FROM ${SNAP} WHERE KIND = 'MAIN') ORDER BY SNAP_ID DESC LIMIT ${KEEP})
      AND SNAP_ID <> @sid`, { sid: snapId }, { timeout: 120 }).catch(() => {});
  snap = { id: snapId, gz: zlib.gzipSync(JSON.stringify({ ...data, snap: meta })), checkedAt: Date.now() };
  gridCache.clear();
  for (const [mj, levels] of grids) gridCache.set(`${snapId}|${mj}`, zlib.gzipSync(JSON.stringify({ mj, snapId, cur: data.cur, months: data.months, asof: data.asof, levels })));
  return meta;
}

function refresh(by) {
  if (!building) building = takeSnapshot(by).finally(() => { building = null; });
  return building;
}

const readParts = async (where, params) => {
  const rows = await sf.query(`SELECT PAYLOAD FROM ${SNAP} WHERE ${where} ORDER BY PART`, params, { timeout: 120 });
  return rows.length ? rows.map(r => r.PAYLOAD).join('') : null;
};

// the newest snapshot (memory, re-checked every minute; built on first use if there is none)
async function current() {
  if (snap && Date.now() - snap.checkedAt < CHECK_MS) return snap;
  await ensureTable();
  const [r] = await sf.query(`SELECT MAX(SNAP_ID) ID FROM ${SNAP} WHERE KIND = 'MAIN'`, {}, { timeout: 60 });
  const id = r && r.ID;
  if (!id) { await refresh('auto (first open)'); return snap; }
  if (!snap || snap.id !== id) {
    const body = await readParts(`SNAP_ID = @id AND KIND = 'MAIN'`, { id });
    snap = { id, gz: zlib.gzipSync(body) };
  }
  snap.checkedAt = Date.now();
  return snap;
}

async function gridOf(mj) {
  const s = await current();
  const k = `${s.id}|${mj}`;
  if (gridCache.has(k)) return gridCache.get(k);
  const body = await readParts(`SNAP_ID = @id AND KIND = 'GRID' AND MJ = @mj`, { id: s.id, mj });
  const main = JSON.parse(zlib.gunzipSync(s.gz).toString());
  const levels = body ? JSON.parse(body).levels : Object.fromEntries(GL.map(x => [x, []]));
  const gz = zlib.gzipSync(JSON.stringify({ mj, snapId: s.id, cur: main.cur, months: main.months, asof: main.asof, levels }));
  if (gridCache.size > 300) gridCache.delete(gridCache.keys().next().value);
  gridCache.set(k, gz);
  return gz;
}

const sendGz = (req, res, gz) => {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Cache-Control', 'private, max-age=0');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.set('Content-Encoding', 'gzip'); res.set('Vary', 'Accept-Encoding');
    return res.send(gz);
  }
  return res.send(zlib.gunzipSync(gz));
};
const userOf = req => String((req.user && (req.user.username || req.user.email || req.user.name)) || 'portal').slice(0, 100);

// GET /prpo: the newest snapshot
router.get('/prpo', requireAuth, requirePermission(PERM), asyncHandler(async (req, res) => {
  sendGz(req, res, (await current()).gz);
}));

// GET /prpo/grid?mj=<MAJ_CAT>: that MAJ CAT split by range segment, size, MVGR-1 / -2, vendor, colour
router.get('/prpo/grid', requireAuth, requirePermission(PERM), asyncHandler(async (req, res) => {
  const mj = String(req.query.mj || '').trim();
  if (!mj || mj.length > 200) return res.status(400).json({ error: 'mj (major category) is required' });
  sendGz(req, res, await gridOf(mj));
}));

// POST /prpo/refresh: read Snowflake again and store a new snapshot (~20-40 s)
router.post('/prpo/refresh', requireAuth, requirePermission(PERM_REFRESH), asyncHandler(async (req, res) => {
  const meta = await refresh(userOf(req));
  res.json({ ok: true, ...meta });
}));

module.exports = router;
module.exports._build = build;   // for tests
module.exports._buildGrids = buildGrids;
module.exports._sql = SQL;
module.exports._gridSql = gridSql;
module.exports._refresh = refresh;
module.exports._gridOf = gridOf;
module.exports._current = current;
