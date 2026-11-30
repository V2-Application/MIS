'use strict';
/* ============================================================================
   planStoreLive.js — Plan Store Live
   ----------------------------------------------------------------------------
   Mounted at /api/aks-plan-store-live. One store x MAJ_CAT x month surface of
   the LIVE plans (db-scripts/505):

     Sale         AKS_GOLD.VW_MONTH_PLAN_LIVE (approved): WITH / WITHOUT STR qty, value
     Fixture core the ACCEPTED Space Plan save per month (AKS_OPS.SP_SAVE_LOG):
                  "FINAL FIX WITH INC (PUR)", "FINAL DISP QTY", summed over floors
     Transfer in  MTF_IN_PLAN_SAVED of the approved session (AKS_OPS.MTF_MONTH_APPROVAL):
                  TRF_IN_STK_Q x 1000 (stored in thousands)
     Purchase     MTF_PP_PLAN_SAVED, same approval: BGT_PUR_Q_INIT x 1000, RDC grain,
                  split to the stores by their TRF IN share (user, 19-Oct-2026)
     RDC_CD       the store's RDC from AKS_SILVER.SLV_MIS_STORE_MASTER by store code
     Auto fix     AKS_GOLD.VW_AUTO_SALE_LIVE (the approved run per month): L7 / MTD / L30 AUTO_FIX as
                  AUTO_FIX_L7D / _MTD / _L30D (db-scripts/553, user 17-Nov-2026) - for the V2Pulse MRST.
     Every Auto Sale approval re-syncs the snapshot (autoSaleNew.js approveMonths -> syncAfterAutoSale,
     user 17-Nov-2026), so it never sits stale behind the daily run.

   POST /sync rebuilds AKS_GOLD.PLAN_STORE_LIVE (INSERT OVERWRITE: atomic, keeps
   the grants); AKS_GOLD.VW_PLAN_STORE_LIVE reads it. The Fixture Core arm names
   one table per month, so the SELECT is generated here on every Sync. A plan
   with no row leaves its columns NULL, never 0 (the Plan Live 360 rule).
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { postJson } = require('../../utils/mlHttp');
const { sendJsonWithStreamedArray } = require('../../utils/jsonStream');
const fixOverride = require('../../db/spFixOverride');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PERM = 'aks_plan360:view';   // the Plan Live 360 family (db-scripts/356)
const G   = 'V2RETAIL.AKS_GOLD';
const OPS = 'V2RETAIL.AKS_OPS';
const T_LIVE  = `${G}.PLAN_STORE_LIVE`;
const V_LIVE  = `${G}.VW_PLAN_STORE_LIVE`;
const T_STATE = `${OPS}.PLAN_STORE_LIVE_STATE`;
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
/* The MIS report builder reads this view as its Plan Store Live block, whose months are DYNAMIC -
   a published SILVER view's columns are fixed at CREATE, so every Sync asks ml-engine to
   republish the reports that use it (sf_mis_report.py /publish-live). */
const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";

const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const actor = req => req.user?.username || req.user?.email || 'unknown';

/* What the snapshot was built from: moves when a month plan, an MTF month or a
   space save is approved / accepted / changed. */
const SIGNATURE_SQL = `
  SELECT COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(COUNT(*)) FROM ${OPS}.MONTH_PLAN_APPROVAL), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(COUNT(*)) FROM ${OPS}.MTF_MONTH_APPROVAL), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID)) || '#' || TO_VARCHAR(COUNT_IF(UPPER(TRIM(STATUS)) = 'ACCEPTED'))
                   FROM ${OPS}.SP_SAVE_LOG), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(SUM(RUN_ID)) FROM ${OPS}.AUTO_SALE_NEW_APPROVAL), '-') AS SIG`;

/* The accepted Fixture Core save per month: with-floor mode, newest; PLAN_MONTH 'OCT-26' only
   (variants such as 'OCT-26_NEW' are not a month). Only tables that still exist. */
async function fixtureSaves() {
  const rows = await sf.query(`
    WITH L AS (
      SELECT UPPER(TRIM(PLAN_MONTH)) AS PM, TABLE_NAME, SAVED_AT, ID
      FROM ${OPS}.SP_SAVE_LOG
      WHERE COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED'
        AND COALESCE(TRY_PARSE_JSON(FILTER_JSON):with_floor::BOOLEAN, TRUE) = TRUE
        AND REGEXP_LIKE(UPPER(TRIM(PLAN_MONTH)), '^[A-Z]{3}-[0-9]{2}$')
      QUALIFY ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH)) ORDER BY SAVED_AT DESC, ID DESC) = 1
    )
    SELECT L.PM, L.TABLE_NAME, TO_NUMBER(TO_CHAR(TO_DATE(L.PM, 'MON-YY'), 'YYYYMM')) AS MONTH_ID
    FROM L
    JOIN V2RETAIL.INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = 'AKS_GOLD' AND t.TABLE_NAME = L.TABLE_NAME
    ORDER BY 3`);
  return rows.map(r => ({ planMonth: r.PM, table: r.TABLE_NAME, monthId: Number(r.MONTH_ID) }));
}

/* The SELECT behind the snapshot, in PLAN_STORE_LIVE column order. */
function buildSelect(saves, by) {
  const fixArms = saves.length
    ? saves.map(s => `
      SELECT ${s.monthId} AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
             SUM(NVL("FINAL FIX WITH INC (PUR)", 0)) AS FIX, SUM(NVL("FINAL DISP QTY", 0)) AS DISP,
             '${esc(s.table)}' AS SP_TABLE
      FROM ${G}."${s.table.replace(/"/g, '')}"
      WHERE ST_CD IS NOT NULL AND MAJ_CAT IS NOT NULL
      GROUP BY 2, 3`).join('\n      UNION ALL')
    : `SELECT NULL::NUMBER AS MONTH_ID, NULL::VARCHAR AS ST_CD, NULL::VARCHAR AS MAJ_CAT, NULL::FLOAT AS FIX,
              NULL::FLOAT AS DISP, NULL::VARCHAR AS SP_TABLE WHERE FALSE`;
  return `
WITH SALE AS (
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, TRIM(ST_CD) AS ST_CD,
         MAX(ST_NM) AS ST_NM, TRIM(MAJ_CAT) AS MAJ_CAT,
         SUM(WITH_STR_FINAL_Q) AS WQ, SUM(WITH_STR_FINAL_V) AS WV, SUM(WO_STR_FINAL_Q) AS OQ, SUM(WO_STR_FINAL_V) AS OV,
         MAX(SESSION_ID) AS SALE_SESSION
  FROM ${G}.VW_MONTH_PLAN_LIVE
  GROUP BY 1, 2, 4
), FIX AS (${fixArms}
), TRF AS (
  SELECT s.MONTH_ID, TRIM(s.ST_CD) AS ST_CD, MAX(s.ST_NM) AS ST_NM, TRIM(s.MAJ_CAT) AS MAJ_CAT, MAX(TRIM(s.RDC_CD)) AS RDC_CD,
         SUM(s.TRF_IN_STK_Q) * 1000 AS TRF, MAX(s.SESSION_ID) AS MTF_SESSION
  FROM ${G}.MTF_IN_PLAN_SAVED s
  JOIN ${OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  GROUP BY 1, 2, 4
), TS AS (
  SELECT TRF.*,
         SUM(TRF) OVER (PARTITION BY MONTH_ID, RDC_CD, MAJ_CAT) AS RDC_TRF,
         COUNT(*) OVER (PARTITION BY MONTH_ID, RDC_CD, MAJ_CAT) AS RDC_N
  FROM TRF
), PP AS (
  SELECT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, SUM(s.BGT_PUR_Q_INIT) * 1000 AS PP
  FROM ${G}.MTF_PP_PLAN_SAVED s
  JOIN ${OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  GROUP BY 1, 2, 3
), ASL AS (
  /* Auto Sale Live AUTO FIX per reference block (db-scripts/553) */
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         SUM(L7_AUTO_FIX) AS FIX_L7, SUM(MTD_AUTO_FIX) AS FIX_MTD, SUM(L30_AUTO_FIX) AS FIX_L30
  FROM ${G}.VW_AUTO_SALE_LIVE
  GROUP BY 1, 2, 3
), K AS (
  SELECT MONTH_ID, ST_CD, MAJ_CAT FROM SALE
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM FIX
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM TRF
), SM AS (
  /* the store's own RDC (DH24 / DW01 ...) by store code (user, 19-Oct-2026): the MTF plans carry one
     combined RDC ('CO') for every store, and sale / fixture rows carry none. The purchase split
     below still runs on the plan's RDC. */
  SELECT TRIM(ST_CD) AS ST_CD, ST_NM, NULLIF(TRIM(RDC_CD), '') AS RDC_CD
  FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
)
SELECT K.MONTH_ID,
       UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(K.MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH_YEAR,
       K.ST_CD, COALESCE(S.ST_NM, M.ST_NM, T.ST_NM) AS ST_NM, M.RDC_CD, K.MAJ_CAT,
       S.WQ, S.WV, S.OQ, S.OV,
       F.FIX, F.DISP,
       T.TRF,
       IFF(P.PP IS NULL, NULL, P.PP * IFF(T.RDC_TRF > 0, T.TRF / T.RDC_TRF, 1 / T.RDC_N)) AS BGT_PUR_INIT,
       P.PP AS RDC_BGT_PUR_INIT,
       IFF(P.PP IS NULL, NULL, IFF(T.RDC_TRF > 0, T.TRF / T.RDC_TRF, 1 / T.RDC_N)) AS PUR_SHARE,
       S.ST_CD IS NOT NULL, F.ST_CD IS NOT NULL, T.ST_CD IS NOT NULL, P.PP IS NOT NULL,
       S.SALE_SESSION, F.SP_TABLE, T.MTF_SESSION,
       ${NOW_IST}, '${esc(by)}',
       A.FIX_L7, A.FIX_MTD, A.FIX_L30
FROM K
LEFT JOIN SALE S ON S.MONTH_ID = K.MONTH_ID AND S.ST_CD = K.ST_CD AND S.MAJ_CAT = K.MAJ_CAT
LEFT JOIN FIX F  ON F.MONTH_ID = K.MONTH_ID AND F.ST_CD = K.ST_CD AND F.MAJ_CAT = K.MAJ_CAT
LEFT JOIN TS T   ON T.MONTH_ID = K.MONTH_ID AND T.ST_CD = K.ST_CD AND T.MAJ_CAT = K.MAJ_CAT
LEFT JOIN PP P   ON P.MONTH_ID = T.MONTH_ID AND P.RDC_CD = T.RDC_CD AND P.MAJ_CAT = T.MAJ_CAT
LEFT JOIN ASL A  ON A.MONTH_ID = K.MONTH_ID AND A.ST_CD = K.ST_CD AND A.MAJ_CAT = K.MAJ_CAT
LEFT JOIN SM M   ON M.ST_CD = K.ST_CD`;
}

let _syncing = null;
async function runSync(by) {
  const t0 = Date.now();
  const sig = (await sf.queryOne(SIGNATURE_SQL))?.SIG || '-';
  await sf.query(`UPDATE ${T_STATE} SET STATUS = 'RUNNING', ERROR_MSG = NULL WHERE ID = 1`);
  try {
    const saves = await fixtureSaves();
    await sf.query(`INSERT OVERWRITE INTO ${T_LIVE} ${buildSelect(saves, by)}`, {}, { warehouse: WH, timeout: 1800 });
    /* SP Masters "ST-MAJ CAT Fix Override" (db/spFixOverride.js): GANDOLA / DISPLAY of rows that
       exist, re-applied so a Sync does not undo an override. */
    const override = await fixOverride.reapplyAfterSync();
    const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_LIVE}`);
    /* purchase that found no store (an RDC x MAJ_CAT x month without transfer-in rows) */
    const lost = await sf.queryOne(`
      WITH PP AS (
        SELECT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, SUM(s.BGT_PUR_Q_INIT) * 1000 AS PP
        FROM ${G}.MTF_PP_PLAN_SAVED s
        JOIN ${OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
        GROUP BY 1, 2, 3),
      TR AS (  -- the plan's RDC, not the snapshot's RDC_CD (that one is the store master's)
        SELECT DISTINCT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT
        FROM ${G}.MTF_IN_PLAN_SAVED s
        JOIN ${OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID)
      SELECT COUNT(*) AS N, SUM(PP.PP) AS Q, (SELECT SUM(PP) FROM PP) AS TOT FROM PP
      WHERE NOT EXISTS (SELECT 1 FROM TR WHERE TR.MONTH_ID = PP.MONTH_ID AND TR.RDC_CD = PP.RDC_CD AND TR.MAJ_CAT = PP.MAJ_CAT)`);
    const sources = {
      signature: sig,
      fixture: saves.map(s => ({ month: s.planMonth, table: s.table })),
      purchaseUnallocated: { keys: Number(lost?.N || 0), qty: Number(lost?.Q || 0), total: Number(lost?.TOT || 0) },
      fixOverride: { updated: override.updated, skipped: override.skipped },
    };
    const ms = Date.now() - t0;
    await sf.query(`UPDATE ${T_STATE} SET STATUS = 'DONE', SYNCED_AT = ${NOW_IST}, SYNCED_BY = @by, DURATION_MS = ${ms},
        ROWS_SAVED = ${Number(cnt?.N || 0)}, SOURCES = PARSE_JSON(@s), ERROR_MSG = NULL WHERE ID = 1`,
    { by, s: JSON.stringify(sources) });
    /* Fire-and-forget: a view that fails to republish must not fail the Sync - the snapshot is
       the record, and the grid and the exports read it live either way. */
    postJson(`${ML_ENGINE}/sf-mis-report/publish-live`, {}, { totalMs: 10 * 60 * 1000 })
      .then(r => console.log('[plan-store-live] MIS views republished:', JSON.stringify(r).slice(0, 500)))
      .catch(e => console.warn('[plan-store-live] MIS view republish failed:', e.message));
    return { ok: true, rows: Number(cnt?.N || 0), ms, sources };
  } catch (e) {
    await sf.query(`UPDATE ${T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @e WHERE ID = 1`, { e: String(e.message).slice(0, 3900) }).catch(() => {});
    throw e;
  }
}

/* After an Auto Sale approval (page, pipeline or the daily run): re-sync in the background so the AUTO_*
   fixture columns follow Auto Sale Live. Single flight with the button; a failure is logged, never thrown. */
function syncAfterAutoSale(by) {
  if (!_syncing) _syncing = runSync(by || 'auto-sale-approve').finally(() => { _syncing = null; });
  _syncing.then(r => console.log(`[plan-store-live] synced after Auto Sale approval: ${r.rows} rows`))
    .catch(e => console.error('[plan-store-live] sync after Auto Sale approval failed:', e.message));
}

/* POST /sync — rebuild the snapshot from the live plans (single flight). */
router.post('/sync', requirePermission(PERM), asyncHandler(async (req, res) => {
  if (!_syncing) _syncing = runSync(actor(req)).finally(() => { _syncing = null; });
  res.json(await _syncing);
}));

/* GET /status — the last Sync, whether the live plans changed since, rows per month. */
router.get('/status', requirePermission(PERM), asyncHandler(async (req, res) => {
  const [st, sig, months] = await Promise.all([
    sf.queryOne(`SELECT STATUS, TO_VARCHAR(SYNCED_AT, 'YYYY-MM-DD HH24:MI') AS SYNCED_AT, SYNCED_BY, DURATION_MS, ROWS_SAVED, SOURCES, ERROR_MSG
                 FROM ${T_STATE} WHERE ID = 1`),
    sf.queryOne(SIGNATURE_SQL),
    sf.query(`SELECT MONTH_ID, MONTH_YEAR, COUNT(*) AS N, COUNT_IF(HAS_SALE) AS SALE, COUNT_IF(HAS_FIX) AS FIX,
                     COUNT_IF(HAS_TRF) AS TRF, COUNT_IF(HAS_PUR) AS PUR
              FROM ${T_LIVE} GROUP BY 1, 2 ORDER BY 1`),
  ]);
  const src = typeof st?.SOURCES === 'string' ? JSON.parse(st.SOURCES) : st?.SOURCES;
  res.json({
    view: V_LIVE, table: T_LIVE,
    status: st?.STATUS || 'NEVER', syncedAt: st?.SYNCED_AT || null, syncedBy: st?.SYNCED_BY || null,
    durationMs: st?.DURATION_MS || null, rows: Number(st?.ROWS_SAVED || 0), error: st?.ERROR_MSG || null,
    sources: src || null,
    stale: !st || st.STATUS !== 'DONE' || (src?.signature || '') !== (sig?.SIG || ''),
    months: months.map(m => ({ ...m, MONTH_ID: Number(m.MONTH_ID) })),
  });
}));

/* ── grid ── reads the view, so it shows the view's names (db-scripts/506): with-STR sale =
   SALE_BGT_Q / _V, FINAL FIX WITH INC = GANDOLA, FINAL DISP = DISPLAY, TRF IN = TRANSFER_QTY,
   BGT PUR INIT = PURCHASE_QTY; no HAS_* flags, WITHOUT STR sale, PUR_SHARE, SALE_SESSION, SP_TABLE,
   RDC_BGT_PUR_INIT, MTF_SESSION. */
const COLS = ['MONTH_YEAR', 'MONTH_ID', 'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT',
  'SALE_BGT_Q', 'SALE_BGT_V', 'GANDOLA', 'DISPLAY', 'DISPLAY_V', 'ST_MODEL_FIX', 'TRANSFER_QTY', 'PURCHASE_QTY',
  'AUTO_FIX_L7D', 'AUTO_FIX_MTD', 'AUTO_FIX_L30D'];
const NUM = new Set(['MONTH_ID', 'SALE_BGT_Q', 'SALE_BGT_V', 'GANDOLA', 'DISPLAY', 'DISPLAY_V', 'ST_MODEL_FIX', 'TRANSFER_QTY', 'PURCHASE_QTY',
  'AUTO_FIX_L7D', 'AUTO_FIX_MTD', 'AUTO_FIX_L30D']);
const qid = c => `"${c}"`;
const shown = c => (NUM.has(c) && c !== 'MONTH_ID' && c !== 'PUR_SHARE' ? `ROUND(${qid(c)}, 2)` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${shown(c)}::FLOAT)` : `TO_VARCHAR(${qid(c)})`);

function where(q) {
  const parts = ['TRUE'];
  const ms = String(q.months || '').split(',').map(x => x.trim().toUpperCase()).filter(x => /^[A-Z]{3}-\d{4}$/.test(x));
  if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${m}'`).join(', ')})`);
  const s = String(q.search || '').trim();
  if (s) { const l = `'%${esc(s, 100)}%'`; parts.push(`(ST_CD ILIKE ${l} OR ST_NM ILIKE ${l} OR MAJ_CAT ILIKE ${l} OR RDC_CD ILIKE ${l})`); }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

router.get('/rows', requirePermission(PERM), asyncHandler(async (req, res) => {
  const q = req.query;
  const w = where(q);
  const all = q.all === 'true';
  const limit = all ? 2000000 : Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = COLS.includes(q.sort) ? `${qid(q.sort)} ${dir} NULLS LAST` : 'MONTH_ID, ST_CD, MAJ_CAT';
  const rowsSql = `SELECT ${COLS.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${V_LIVE} ${w}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`;
  const envelope = (rows, cnt) => ({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: COLS, naCols: [], totals: null });
  if (all) {
    /* all=true (up to 2,000,000 rows): the same JSON, written row by row (utils/jsonStream.js)
       instead of one in-memory array + string. The COUNT still runs alongside. */
    const cntP = sf.queryOne(`SELECT COUNT(*) AS N FROM ${V_LIVE} ${w}`);
    cntP.catch(() => {});   // awaited below; this only stops an early rejection being "unhandled"
    return sendJsonWithStreamedArray(res, {
      envelope: async () => envelope(null, await cntP),
      rows: onRow => sf.stream(rowsSql, {}, onRow, { timeout: 600 }),
    });
  }
  const [rows, cnt] = await Promise.all([
    sf.query(rowsSql, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${V_LIVE} ${w}`),
  ]);
  res.json(envelope(rows, cnt));
}));

router.get('/distinct', requirePermission(PERM), asyncHandler(async (req, res) => {
  const col = req.query.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  const w = where({ ...req.query, filters: null, search: null });
  const s = String(req.query.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${V_LIVE} ${w}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}));

module.exports = router;
module.exports.syncAfterAutoSale = syncAfterAutoSale;
module.exports._test = { buildSelect, fixtureSaves, runSync, SIGNATURE_SQL };
