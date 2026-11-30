'use strict';
/* ============================================================================
   dispVsSale.js — MIS → Disp vs Sale (gap report)
   ----------------------------------------------------------------------------
   Mounted at /api/mis-disp-vs-sale. Two gaps per Store x MAJ_CAT x month, both
   read live (no snapshot), only for the months Auto Sale Live has:

     DISPLAY  BGT DISP  = approved Transfer In session (AKS_OPS.MTF_MONTH_APPROVAL)
                          MTF_IN_PLAN_SAVED.BGT_DISP_CL_Q x 1000 (stored in thousands)
              AUTO DISP = <REF>_AUTO_FIX x FINAL_DENSITY from AKS_GOLD.VW_AUTO_SALE_LIVE
                          REF = L30 (default) / MTD / L7 — the auto fix exists per
                          reference window, the page picks one (user, 21-Oct-2026)
              DISP GAP  = BGT DISP - AUTO DISP
     SALE     BGT SALE  = BGT_SALE_Q / BGT_SALE_V (lakhs) of the same Auto Sale Live row
              AUTO SALE = FINAL_Q / FINAL_V (Rs -> lakhs): the month's auto sale
                          (AUTO_SALE_Q_PD = FINAL_Q / days in the review template)
              SALE GAP  = BGT SALE - AUTO SALE

     FIXTURE  ST INSTALLED FIX (SLV_SP_STORE_FLOOR, store level), MODEL / LYSP FIX
              (newest D-Monthly save) — sources confirmed by the user, 21-Oct-2026
              CURR FIX = Plan Store Live GANDOLA = the SP Masters Fix upload (user, 19-Nov-2026;
              was the D-Monthly FINAL_FIX_ROUNDOFF) — same in AKS_GOLD.VW_MIS_DISP_VS_SALE, db-scripts/557
              MODEL FIX = SP Masters ST-MAJ CAT Store Model upload where uploaded, else D-Monthly (user, 23-Nov-2026, db-scripts/565)
              GAPS: CURR - MODEL, CURR - AUTO (the picked reference), CURR - LYSP
     DISPLAY Q CURR DISP = DISPLAY_STK (= CURR FIX x the save's FINAL_DENSITY), MODEL DISP = MODEL_STK_QTY,
              LYSP DISP = LYSP_MONTH_F_ST_FIX x FINAL_DENSITY, all of the newest D-Monthly save
              (user, 21-Oct-2026); GAPS: CURR - MODEL, CURR - AUTO DISP, CURR - LYSP
     Every gap also as a signed % of the side it is measured against.

   NA rules: no FINAL_DENSITY (no Space Plan row) = AUTO DISP unknown -> NULL, and
   so is its gap. Density but no auto fix = no 0001 stock -> INT_FIX 0 -> AUTO DISP
   0, not NA. A sale gap needs both sides. Aggregated levels sum the row gaps, so
   a level's gap only covers rows where both sides are known.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { sendJsonWithStreamedArray } = require('../../utils/jsonStream');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM = 'sfwg_mis_disp_sale:view';   // db-scripts/509
const G   = 'V2RETAIL.AKS_GOLD';
const OPS = 'V2RETAIL.AKS_OPS';
const V_AUTO = `${G}.VW_AUTO_SALE_LIVE`;

const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const REFS = ['L30', 'MTD', 'L7'];
const refOf = q => (REFS.includes(String(q.ref || '').toUpperCase()) ? String(q.ref).toUpperCase() : 'L30');

/* The row grain, Store x MAJ_CAT, and the levels the page rolls it up to. */
const LEVELS = {
  SM:  ['MONTH_ID', 'MONTH_YEAR', 'ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'],
  ST:  ['MONTH_ID', 'MONTH_YEAR', 'ST_CD', 'ST_NM'],
  MC:  ['MONTH_ID', 'MONTH_YEAR', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
  DIV: ['MONTH_ID', 'MONTH_YEAR', 'SEG', 'DIV'],
};
const levelOf = q => (LEVELS[String(q.level || '').toUpperCase()] ? String(q.level).toUpperCase() : 'SM');

const DECODE_MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
  .map((m, i) => `'${m}', ${i + 1}`).join(', ');

/* Store x MAJ_CAT rows over the keys of Auto Sale, TRF IN and the D-Monthly save; attributes from
   Auto Sale first. Fixtures (user, 21-Oct-2026): ST INSTALLED FIX = SLV_SP_STORE_FLOOR.INSTALLED_FIX
   summed over floors (store level, no MAJ_CAT / month); MODEL / CURR / LYSP FIX = FINAL_ST_MODEL_FIX /
   FINAL_FIX_ROUNDOFF / LYSP_MONTH_F_ST_FIX of the newest D-Monthly save per month x store x MAJ_CAT
   (BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO, one row per key per save; RxL Summary's rule). */
function baseSql(ref) {
  return `
WITH A AS (
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, MONTH_YEAR,
         TRIM(ST_CD) AS ST_CD, ST_NM, SEG, DIV, SUB_DIV, TRIM(MAJ_CAT) AS MAJ_CAT, SSN,
         FINAL_DENSITY, ${ref}_AUTO_FIX AS AUTO_FIX,
         BGT_SALE_Q, BGT_SALE_V, FINAL_Q AS AUTO_SALE_Q, FINAL_V / 100000 AS AUTO_SALE_V
  FROM ${V_AUTO}
), M AS (SELECT DISTINCT MONTH_ID FROM A
), T AS (
  SELECT s.MONTH_ID, TRIM(s.ST_CD) AS ST_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, MAX(s.ST_NM) AS ST_NM, MAX(s.SSN) AS SSN,
         SUM(s.BGT_DISP_CL_Q) * 1000 AS BGT_DISP_Q
  FROM ${G}.MTF_IN_PLAN_SAVED s
  JOIN ${OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  WHERE s.MONTH_ID IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), D AS (
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, SEG, DIV, SUB_DIV,
         FINAL_ST_MODEL_FIX AS MODEL_FIX, FINAL_FIX_ROUNDOFF AS CURR_FIX, LYSP_MONTH_F_ST_FIX AS LYSP_FIX,
         DISPLAY_STK AS CURR_DISP_Q, MODEL_STK_QTY AS MODEL_DISP_Q, LYSP_MONTH_F_ST_FIX * FINAL_DENSITY AS LYSP_DISP_Q
  FROM (SELECT d.*, TO_NUMBER(IFF(d.FY_MONTH IN ('JAN', 'FEB', 'MAR'), RIGHT(d.FY_YEAR, 4), LEFT(d.FY_YEAR, 4))) * 100
                 + DECODE(d.FY_MONTH, ${DECODE_MON}) AS MONTH_ID
        FROM V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO d)
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM M)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY MONTH_ID, TRIM(ST_CD), TRIM(MAJ_CAT) ORDER BY SAVED_AT DESC, SESSION_ID DESC) = 1
), P AS (
  /* CURR FIX = Plan Store Live GANDOLA (SP Masters Fix upload; Fixture Core where none) - user, 19-Nov-2026 */
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, SUM(GANDOLA) AS CURR_FIX
  FROM ${G}.VW_PLAN_STORE_LIVE
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), O AS (
  /* MODEL FIX (ST-MDL) = Master Data > Store BGT Fix ST_MODEL_FIX, no fallback - user, 30-Nov-2026,
     db-scripts/594 (was the SP Masters Store Model upload, D-Monthly where none). Same as VW_MIS_DISP_VS_SALE. */
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID,
         TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, MAX(ST_MODEL_FIX) AS MODEL_FIX
  FROM V2RETAIL.AKS_SILVER.SLV_STORE_BGT_FIX
  WHERE ST_MODEL_FIX IS NOT NULL
    AND TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), I AS (
  SELECT TRIM(ST_CD) AS ST_CD, SUM(INSTALLED_FIX) AS ST_INSTALLED_FIX
  FROM V2RETAIL.AKS_SILVER.SLV_SP_STORE_FLOOR GROUP BY 1
), SN AS (
  SELECT TRIM(ST_CD) AS ST_CD, ST_NM FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
), K AS (
  SELECT MONTH_ID, ST_CD, MAJ_CAT FROM A
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM T
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM D
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM P WHERE NVL(CURR_FIX, 0) <> 0
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM O
), R AS (
  SELECT K.MONTH_ID,
         UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(K.MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH_YEAR,
         K.ST_CD,   -- a D-Monthly-only row has no name of its own: the store's name from its other rows
         COALESCE(A.ST_NM, T.ST_NM, MAX(COALESCE(A.ST_NM, T.ST_NM)) OVER (PARTITION BY K.ST_CD), SN.ST_NM) AS ST_NM,
         COALESCE(A.SEG, D.SEG) AS SEG, COALESCE(A.DIV, D.DIV) AS DIV, COALESCE(A.SUB_DIV, D.SUB_DIV) AS SUB_DIV,
         K.MAJ_CAT, COALESCE(A.SSN, T.SSN) AS SSN,
         I.ST_INSTALLED_FIX, O.MODEL_FIX, P.CURR_FIX, D.LYSP_FIX,
         D.CURR_DISP_Q, D.MODEL_DISP_Q, D.LYSP_DISP_Q,
         A.FINAL_DENSITY,
         IFF(A.FINAL_DENSITY IS NULL, NULL, COALESCE(A.AUTO_FIX, 0)) AS AUTO_FIX,
         IFF(A.FINAL_DENSITY IS NULL, NULL, COALESCE(A.AUTO_FIX, 0) * A.FINAL_DENSITY) AS AUTO_DISP_Q,
         T.BGT_DISP_Q,
         A.BGT_SALE_Q, A.AUTO_SALE_Q, A.BGT_SALE_V, A.AUTO_SALE_V
  FROM K
  LEFT JOIN A ON A.MONTH_ID = K.MONTH_ID AND A.ST_CD = K.ST_CD AND A.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN T ON T.MONTH_ID = K.MONTH_ID AND T.ST_CD = K.ST_CD AND T.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN D ON D.MONTH_ID = K.MONTH_ID AND D.ST_CD = K.ST_CD AND D.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN P ON P.MONTH_ID = K.MONTH_ID AND P.ST_CD = K.ST_CD AND P.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN O ON O.MONTH_ID = K.MONTH_ID AND O.ST_CD = K.ST_CD AND O.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN I ON I.ST_CD = K.ST_CD
  LEFT JOIN SN ON SN.ST_CD = K.ST_CD
)
SELECT R.*,
       IFF(AUTO_DISP_Q IS NULL, NULL, COALESCE(BGT_DISP_Q, 0) - AUTO_DISP_Q) AS DISP_GAP_Q,
       BGT_SALE_Q - AUTO_SALE_Q AS SALE_GAP_Q,
       /* a missing side counts 0 (no LYSP row = no fixture last year), so a rolled-up gap is exactly
          the shown CURR total minus the shown MODEL / AUTO / LYSP total; NA only when both are missing */
       IFF(CURR_FIX IS NULL AND MODEL_FIX IS NULL, NULL, NVL(CURR_FIX, 0) - NVL(MODEL_FIX, 0)) AS CURR_MODEL_GAP,
       IFF(CURR_FIX IS NULL AND AUTO_FIX IS NULL,  NULL, NVL(CURR_FIX, 0) - NVL(AUTO_FIX, 0))  AS CURR_AUTO_GAP,
       IFF(CURR_FIX IS NULL AND LYSP_FIX IS NULL,  NULL, NVL(CURR_FIX, 0) - NVL(LYSP_FIX, 0))  AS CURR_LYSP_GAP,
       IFF(CURR_DISP_Q IS NULL AND MODEL_DISP_Q IS NULL, NULL, NVL(CURR_DISP_Q, 0) - NVL(MODEL_DISP_Q, 0)) AS CURR_MODEL_DISP_GAP,
       IFF(CURR_DISP_Q IS NULL AND AUTO_DISP_Q IS NULL,  NULL, NVL(CURR_DISP_Q, 0) - NVL(AUTO_DISP_Q, 0))  AS CURR_AUTO_DISP_GAP,
       IFF(CURR_DISP_Q IS NULL AND LYSP_DISP_Q IS NULL,  NULL, NVL(CURR_DISP_Q, 0) - NVL(LYSP_DISP_Q, 0))  AS CURR_LYSP_DISP_GAP,
       BGT_SALE_V - AUTO_SALE_V AS SALE_GAP_V
FROM R`;
}

const FIX_COLS = ['MODEL_FIX', 'CURR_FIX', 'LYSP_FIX'];
const FIX_GAPS = ['CURR_MODEL_GAP', 'CURR_AUTO_GAP', 'CURR_LYSP_GAP'];
const DISP_COLS = ['CURR_DISP_Q', 'MODEL_DISP_Q', 'LYSP_DISP_Q'];
const DISP_GAPS = ['CURR_MODEL_DISP_GAP', 'CURR_AUTO_DISP_GAP', 'CURR_LYSP_DISP_GAP'];
const SUM_COLS = [...FIX_COLS, 'AUTO_FIX', ...FIX_GAPS, ...DISP_COLS, ...DISP_GAPS, 'AUTO_DISP_Q', 'BGT_DISP_Q', 'DISP_GAP_Q',
  'BGT_SALE_Q', 'AUTO_SALE_Q', 'SALE_GAP_Q', 'BGT_SALE_V', 'AUTO_SALE_V', 'SALE_GAP_V'];
/* Every gap as a signed % of the side it is measured against (+ = above, - = below), computed
   after the roll-up: display / sale against the auto side, current fixture against model / auto / LYSP. */
const PCT = {
  CURR_MODEL_GAP_PCT: ['CURR_MODEL_GAP', 'MODEL_FIX'],
  CURR_AUTO_GAP_PCT:  ['CURR_AUTO_GAP', 'AUTO_FIX'],
  CURR_LYSP_GAP_PCT:  ['CURR_LYSP_GAP', 'LYSP_FIX'],
  CURR_MODEL_DISP_GAP_PCT: ['CURR_MODEL_DISP_GAP', 'MODEL_DISP_Q'],
  CURR_AUTO_DISP_GAP_PCT:  ['CURR_AUTO_DISP_GAP', 'AUTO_DISP_Q'],
  CURR_LYSP_DISP_GAP_PCT:  ['CURR_LYSP_DISP_GAP', 'LYSP_DISP_Q'],
  DISP_GAP_PCT:   ['DISP_GAP_Q', 'AUTO_DISP_Q'],
  SALE_GAP_Q_PCT: ['SALE_GAP_Q', 'AUTO_SALE_Q'],
  SALE_GAP_V_PCT: ['SALE_GAP_V', 'AUTO_SALE_V'],
};

/* Column order of the grid, per level: identity, display block, sale block. */
function columnsOf(level) {
  const id = LEVELS[level];
  return [...id, 'ST_INSTALLED_FIX', 'CURR_FIX', 'MODEL_FIX', 'LYSP_FIX', 'AUTO_FIX',
    'CURR_MODEL_GAP', 'CURR_MODEL_GAP_PCT', 'CURR_AUTO_GAP', 'CURR_AUTO_GAP_PCT', 'CURR_LYSP_GAP', 'CURR_LYSP_GAP_PCT',
    ...(level === 'SM' ? ['FINAL_DENSITY'] : []),
    'CURR_DISP_Q', 'MODEL_DISP_Q', 'LYSP_DISP_Q', 'AUTO_DISP_Q', 'BGT_DISP_Q',
    'CURR_MODEL_DISP_GAP', 'CURR_MODEL_DISP_GAP_PCT', 'CURR_AUTO_DISP_GAP', 'CURR_AUTO_DISP_GAP_PCT',
    'CURR_LYSP_DISP_GAP', 'CURR_LYSP_DISP_GAP_PCT', 'DISP_GAP_Q', 'DISP_GAP_PCT',
    'BGT_SALE_Q', 'AUTO_SALE_Q', 'SALE_GAP_Q', 'SALE_GAP_Q_PCT',
    'BGT_SALE_V', 'AUTO_SALE_V', 'SALE_GAP_V', 'SALE_GAP_V_PCT'];
}
const NUM = new Set(['MONTH_ID', 'FINAL_DENSITY', 'ST_INSTALLED_FIX', ...SUM_COLS, ...Object.keys(PCT)]);
const qid = c => `"${c}"`;

/* The installed fix is a store number: kept at the store levels, NA where a group spans stores
   (summing it over categories would count each store once per category). */
const instAgg = level => (level === 'SM' || level === 'ST' ? 'MAX(ST_INSTALLED_FIX)' : 'NULL::NUMBER');

/* The rolled-up SELECT for a level; at SM it is one row per input row (SUM over one row). */
function levelSql(ref, level) {
  const id = LEVELS[level];
  const pct = Object.entries(PCT).map(([c, [g, b]]) => `ROUND(${g} / NULLIF(${b}, 0) * 100, 1) AS ${c}`);
  return `
SELECT L.*, ${pct.join(', ')} FROM (
SELECT ${id.join(', ')}, ${instAgg(level)} AS ST_INSTALLED_FIX${level === 'SM' ? ', MAX(FINAL_DENSITY) AS FINAL_DENSITY' : ''},
       ${SUM_COLS.map(c => `SUM(${c}) AS ${c}`).join(', ')}
FROM (${baseSql(ref)})
GROUP BY ${id.join(', ')}) L`;
}

const shown = c => (NUM.has(c) && c !== 'MONTH_ID' && !PCT[c] ? `ROUND(${qid(c)}, 2)` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${shown(c)}::FLOAT)` : `TO_VARCHAR(${qid(c)})`);

function where(q, cols) {
  const parts = ['TRUE'];
  const ms = String(q.months || '').split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z]{3}-\d{4}$/.test(x));
  if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${m}'`).join(', ')})`);
  const s = String(q.search || '').trim();
  if (s) {
    const l = `'%${esc(s, 100)}%'`;
    const txt = ['ST_CD', 'ST_NM', 'MAJ_CAT', 'DIV', 'SUB_DIV', 'SEG'].filter(c => cols.includes(c));
    parts.push(`(${txt.map(c => `${c} ILIKE ${l}`).join(' OR ')})`);
  }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!cols.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

/* GET /meta — the Auto Sale Live months and the reference windows. */
router.get('/meta', requirePermission(PERM), asyncHandler(async (req, res) => {
  const months = await sf.query(`
    SELECT MONTH_YEAR, TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID,
           COUNT_IF(FINAL_DENSITY IS NOT NULL) AS HAS_DENSITY, COUNT_IF(BGT_SALE_Q IS NOT NULL) AS HAS_BGT
    FROM ${V_AUTO} GROUP BY 1 ORDER BY 2`);
  res.json({ refs: REFS, months: months.map(m => ({ ...m, MONTH_ID: Number(m.MONTH_ID),
    HAS_DENSITY: Number(m.HAS_DENSITY), HAS_BGT: Number(m.HAS_BGT) })) });
}));

/* GET /summary — month totals of both gaps for the chosen reference, plus the BGT
   display left out of the gap because the row has no density. */
router.get('/summary', requirePermission(PERM), asyncHandler(async (req, res) => {
  const ref = refOf(req.query);
  const w = where({ months: req.query.months }, LEVELS.SM);
  const rows = await sf.query(`
    WITH B AS (SELECT * FROM (${baseSql(ref)}) ${w})
    SELECT S.*, N.ST_INSTALLED_FIX FROM (
      SELECT MONTH_ID, MONTH_YEAR, ${SUM_COLS.map(c => `SUM(${c}) AS ${c}`).join(', ')},
             SUM(IFF(AUTO_DISP_Q IS NULL, BGT_DISP_Q, 0)) AS BGT_DISP_NO_DENSITY
      FROM B GROUP BY 1, 2) S
    LEFT JOIN (SELECT MONTH_ID, SUM(F) AS ST_INSTALLED_FIX
               FROM (SELECT MONTH_ID, ST_CD, MAX(ST_INSTALLED_FIX) AS F FROM B GROUP BY 1, 2) GROUP BY 1) N
      ON N.MONTH_ID = S.MONTH_ID
    ORDER BY S.MONTH_ID`, {}, { timeout: 600 });
  res.json({ ref, months: rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === 'MONTH_YEAR' ? v : (v == null ? null : Number(v))]))) });
}));

router.get('/rows', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = req.query;
  const ref = refOf(q); const level = levelOf(q);
  const cols = columnsOf(level);
  const w = where(q, cols);
  const all = q.all === 'true';
  const limit = all ? 2000000 : Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const ids = LEVELS[level].filter(c => c !== 'MONTH_YEAR' && !/_NM$/.test(c));
  const sort = cols.includes(q.sort) ? `${qid(q.sort)} ${dir} NULLS LAST` : ids.join(', ');
  const src = `(${levelSql(ref, level)})`;
  const rowsSql = `SELECT ${cols.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${src} ${w}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`;
  const countSql = `SELECT COUNT(*) AS N FROM ${src} ${w}`;
  const naCols = ['ST_INSTALLED_FIX', ...FIX_COLS, ...FIX_GAPS, ...DISP_COLS, ...DISP_GAPS, 'AUTO_FIX', 'AUTO_DISP_Q', 'DISP_GAP_Q', ...Object.keys(PCT), 'SALE_GAP_Q', 'SALE_GAP_V', 'FINAL_DENSITY'];
  const envelope = (rows, cnt) => ({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: cols, naCols, totals: null });
  if (all) {
    /* all=true (up to 2,000,000 rows): the same JSON, written row by row (utils/jsonStream.js)
       instead of one in-memory array + string. The COUNT still runs alongside. */
    const cntP = sf.queryOne(countSql, {}, { timeout: 600 });
    cntP.catch(() => {});   // awaited below; this only stops an early rejection being "unhandled"
    return sendJsonWithStreamedArray(res, {
      envelope: async () => envelope(null, await cntP),
      rows: onRow => sf.stream(rowsSql, {}, onRow, { timeout: 600 }),
    });
  }
  const [rows, cnt] = await Promise.all([
    sf.query(rowsSql, {}, { timeout: 600 }),
    sf.queryOne(countSql, {}, { timeout: 600 }),
  ]);
  res.json(envelope(rows, cnt));
}));

router.get('/distinct', requirePermission(PERM), asyncHandler(async (req, res) => {
  const ref = refOf(req.query); const level = levelOf(req.query);
  const cols = columnsOf(level);
  const col = req.query.col;
  if (!cols.includes(col)) return res.json({ values: [], capped: false });
  const w = where({ ...req.query, filters: null, search: null }, cols);
  const s = String(req.query.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM (${levelSql(ref, level)}) ${w}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`, {}, { timeout: 600 });
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}));

module.exports = router;
module.exports._test = { baseSql, levelSql, columnsOf };
