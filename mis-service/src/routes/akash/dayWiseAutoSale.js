'use strict';
/* ============================================================================
   dayWiseAutoSale.js — Day Wise Auto Sale (Execution / Saved / Live)
   ----------------------------------------------------------------------------
   Mounted at /api/aks-dw-auto-sale. One row per Store x MAJ_CAT x Day of a month
   (user, 23-Nov-2026):

     SRC = 'ACT'  days up to the Auto Sale run's AS-OF date: the actual sale that
                  day (BRONZE.DAY_WISE_ST_VAR_SALE summed to store x MAJ_CAT).
                  Over those days it equals Auto Sale's MTD_Q / MTD_V.
     SRC = 'AUTO' the days after AS-OF: Auto Sale Live's remaining sale
                  (TTL_REM_SALE_Q, TTL_REM_SALE_V x 1 lakh) cut into days by
                    REM_CONT = day-wise FINAL_DAY_CONTRI / Σ FINAL_DAY_CONTRI of the remaining days
                  so the remaining days add up to 100%. No day-wise contribution for
                  the key (or all 0) -> an even split over the remaining days.
     FINAL_CONT   SALE_V / the store x MAJ_CAT month's SALE_V: ACT + AUTO days, 100% a month.

   Sources, per month:
     Auto Sale Live (AKS_GOLD.VW_AUTO_SALE_LIVE) - the APPROVED auto sale run; its AS_OF
       (AKS_OPS.AUTO_SALE_NEW_RUN) splits ACT from AUTO. A month not approved there cannot run.
     Day Wise Plan Live (GLD_MONTH_PLAN_DAY_WISE_LIVE), else the newest saved day-wise session
       (GLD_MONTH_PLAN_DAY_WISE) - the day contribution and the day BGT shown alongside.

   Saved / Live follow Auto Sale's model: every DONE run is saved; DW_AUTO_SALE_APPROVAL
   names one run per month; VW_DW_AUTO_SALE_LIVE returns approved months only.
   Values are in rupees.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const P_VIEW   = requirePermission('aks_dw_auto_sale:view');   // own module since db-scripts/573 (26-Nov-2026)
const P_MANAGE = requirePermission('aks_dw_auto_sale:manage');

const DB = 'V2RETAIL';
const T_AUTO     = `${DB}.AKS_GOLD.VW_AUTO_SALE_LIVE`;
const T_AUTO_RUN = `${DB}.AKS_OPS.AUTO_SALE_NEW_RUN`;
const T_DW_LIVE  = `${DB}.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE`;
const T_DW_SAVED = `${DB}.AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE`;
const T_ACT      = `${DB}.BRONZE.DAY_WISE_ST_VAR_SALE`;
const T_RUN      = `${DB}.AKS_OPS.DW_AUTO_SALE_RUN`;
const T_OUT      = `${DB}.AKS_GOLD.DW_AUTO_SALE_PLAN`;
const T_APPR     = `${DB}.AKS_OPS.DW_AUTO_SALE_APPROVAL`;
const T_APPR_LOG = `${DB}.AKS_OPS.DW_AUTO_SALE_APPROVAL_LOG`;
const V_LIVE     = `${DB}.AKS_GOLD.VW_DW_AUTO_SALE_LIVE`;
const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
const LAKH = 100000;
const KEEP_UNAPPROVED = 5;   // newest unapproved runs kept per month; older ones are pruned

const esc = (s, len = 150) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const actor = req => req.user?.username || req.user?.email || 'unknown';
const qid = c => `"${c}"`;

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
/* 'NOV-2026' -> { auto: 'NOV-2026', dw: 'Nov-2026', start: '2026-11-01', end: '2026-11-30', id: 202611 } */
function monthInfo(m) {
  const k = String(m || '').trim().toUpperCase();
  const mm = /^([A-Z]{3})-(\d{4})$/.exec(k);
  const i = mm ? MON.indexOf(mm[1]) : -1;
  if (i < 0) return null;
  const y = Number(mm[2]);
  const pad = n => String(n).padStart(2, '0');
  const last = new Date(Date.UTC(y, i + 1, 0)).getUTCDate();
  return { auto: k, dw: `${mm[1][0]}${mm[1].slice(1).toLowerCase()}-${y}`,
    start: `${y}-${pad(i + 1)}-01`, end: `${y}-${pad(i + 1)}-${pad(last)}`, days: last, id: y * 100 + i + 1 };
}

/* ── tables ── */
const OUT_COLS = [
  ['RUN_ID', 'NUMBER'], ['MONTH_YEAR', 'VARCHAR(20)'], ['MONTH_ID', 'NUMBER'], ['CAL_DATE', 'DATE'], ['DAY_NAME', 'VARCHAR(10)'],
  ['ST_CD', 'VARCHAR(20)'], ['ST_NM', 'VARCHAR(200)'], ['SEG', 'VARCHAR(50)'], ['DIV', 'VARCHAR(50)'], ['SUB_DIV', 'VARCHAR(100)'],
  ['MAJ_CAT', 'VARCHAR(100)'], ['SSN', 'VARCHAR(20)'], ['SRC', 'VARCHAR(4)'], ['AS_OF', 'DATE'],
  ['BGT_DAY_CONT', 'FLOAT'], ['BGT_SALE_Q', 'FLOAT'], ['BGT_SALE_V', 'FLOAT'],
  ['ACT_SALE_Q', 'FLOAT'], ['ACT_SALE_V', 'FLOAT'],
  ['AUTO_MTH_Q', 'FLOAT'], ['AUTO_MTH_V', 'FLOAT'], ['AUTO_REM_Q', 'FLOAT'], ['AUTO_REM_V', 'FLOAT'],
  ['REM_CONT', 'FLOAT'], ['SALE_Q', 'FLOAT'], ['SALE_V', 'FLOAT'], ['FINAL_CONT', 'FLOAT'],
  ['CREATED_AT', 'TIMESTAMP_NTZ'],
];

let _ensured = null;
const ensureTables = () => (_ensured ||= (async () => {
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
    RUN_ID NUMBER NOT NULL, STATUS VARCHAR(20) NOT NULL, MONTH_YEAR VARCHAR(20), AS_OF DATE,
    AUTO_RUN_ID NUMBER, DW_TABLE VARCHAR(200), DW_SESSION VARCHAR(100), ROWS_SAVED NUMBER, ACT_V FLOAT, BGT_V FLOAT,
    STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), ERROR_MSG VARCHAR(4000))`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (${OUT_COLS.map(([n, t]) => `${n} ${t}`).join(', ')})
    CLUSTER BY (RUN_ID, MONTH_ID)`);
  // 'BGT' became 'AUTO' (user, 23-Nov-2026): widen SRC and rename the rows of earlier runs
  await sf.query(`ALTER TABLE ${T_OUT} ALTER COLUMN SRC SET DATA TYPE VARCHAR(4)`).catch(() => {});
  await sf.query(`UPDATE ${T_OUT} SET SRC = 'AUTO' WHERE SRC = 'BGT'`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
    MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL, APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (
    ACTION VARCHAR(20), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER, PREV_RUN_ID NUMBER, BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE OR REPLACE VIEW ${V_LIVE}
    COMMENT = 'Day Wise Auto Sale Live: the APPROVED run per month only (AKS_OPS.DW_AUTO_SALE_APPROVAL). Store x MAJ_CAT x day; SRC ACT = actual sale up to the Auto Sale AS-OF, AUTO = Auto Sale remaining sale x REM_CONT. Rupees. See routes/akash/dayWiseAutoSale.js.'
    AS SELECT p.*, a.APPROVED_BY, a.APPROVED_AT
       FROM ${T_OUT} p JOIN ${T_APPR} a ON a.RUN_ID = p.RUN_ID AND a.MONTH_YEAR = p.MONTH_YEAR`);
  for (const role of ['AKS_APP', 'AKS_ANALYST', 'DATA_PLATFORM_ADMIN']) {
    await sf.query(`GRANT SELECT ON VIEW ${V_LIVE} TO ROLE ${role}`).catch(() => {});
  }
})().catch((e) => { _ensured = null; throw e; }));

/* ── sources of a month ── */
async function resolveSources(month) {
  const mi = monthInfo(month);
  if (!mi) { const e = new Error(`Bad month: ${month}`); e.status = 400; throw e; }
  const [auto, live, saved] = await Promise.all([
    sf.queryOne(`SELECT TO_VARCHAR(MAX(a.RUN_ID)) AS RUN_ID, TO_VARCHAR(MAX(r.AS_OF), 'YYYY-MM-DD') AS AS_OF,
                        COUNT(*) AS N, TO_VARCHAR(MAX(a.APPROVED_AT), 'YYYY-MM-DD HH24:MI') AS APPROVED_AT
                 FROM ${T_AUTO} a LEFT JOIN ${T_AUTO_RUN} r ON r.RUN_ID = a.RUN_ID
                 WHERE a.MONTH_YEAR = @m`, { m: mi.auto }),
    sf.queryOne(`SELECT MAX(SESSION_ID) AS S FROM ${T_DW_LIVE} WHERE MONTH_YEAR = @m`, { m: mi.dw }),
    sf.queryOne(`SELECT SESSION_ID AS S, TO_VARCHAR(MAX(UPDATE_DT), 'YYYY-MM-DD HH24:MI') AS AT FROM ${T_DW_SAVED}
                 WHERE MONTH_YEAR = @m GROUP BY 1
                 QUALIFY ROW_NUMBER() OVER (ORDER BY MAX(UPDATE_DT) DESC) = 1`, { m: mi.dw }),
  ]);
  const dw = live?.S ? { dwTable: T_DW_LIVE, dwSession: live.S, dwSource: 'Day Wise Plan Live' }
    : saved?.S ? { dwTable: T_DW_SAVED, dwSession: saved.S, dwSource: `saved day-wise session ${saved.AT}` }
      : { dwTable: null, dwSession: null, dwSource: 'no day-wise plan — even split' };
  return {
    month: mi.auto, mi,
    autoRunId: auto?.RUN_ID || null, asOf: auto?.AS_OF || null, autoKeys: Number(auto?.N || 0), autoApprovedAt: auto?.APPROVED_AT || null,
    ...dw,
  };
}

/* The build. Store x MAJ_CAT keys are Auto Sale Live's; every day of the month for each. */
function buildSelect({ runId, mi, autoRunId, asOf, dwTable, dwSession }) {
  // as-of before the month -> every day AUTO; past the month end -> every day ACT
  const cut = asOf || '1900-01-01';
  const dwCte = dwTable ? `
  SELECT TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, CAL_DATE,
         SUM(GREATEST(COALESCE(FINAL_DAY_CONTRI, 0), 0)) AS C, SUM(WITH_STR_FINAL_Q) AS BQ, SUM(WITH_STR_FINAL_V) AS BV
  FROM ${dwTable}
  WHERE SESSION_ID = '${esc(dwSession, 100)}' AND MONTH_YEAR = '${mi.dw}'
  GROUP BY 1, 2, 3` : `
  SELECT NULL::VARCHAR AS ST_CD, NULL::VARCHAR AS MAJ_CAT, NULL::DATE AS CAL_DATE, 0::FLOAT AS C, NULL::FLOAT AS BQ, NULL::FLOAT AS BV
  WHERE FALSE`;
  return `
WITH AU AS (
  SELECT TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         MAX(ST_NM) AS ST_NM, MAX(SEG) AS SEG, MAX(DIV) AS DIV, MAX(SUB_DIV) AS SUB_DIV, MAX(SSN) AS SSN,
         SUM(TTL_REM_SALE_Q) AS REM_Q, SUM(TTL_REM_SALE_V) * ${LAKH} AS REM_V,
         SUM(TTL_MONTH_SALE_Q) AS MTH_Q, SUM(TTL_MONTH_SALE_V) * ${LAKH} AS MTH_V
  FROM ${T_AUTO}
  WHERE MONTH_YEAR = '${mi.auto}' AND RUN_ID = ${Number(autoRunId)}
  GROUP BY 1, 2
), CAL AS (
  SELECT DATEADD('day', ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1, '${mi.start}'::DATE) AS CAL_DATE
  FROM TABLE(GENERATOR(ROWCOUNT => ${mi.days}))
), DW AS (${dwCte}
), A AS (
  SELECT TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, DT, SUM(SALE_Q) AS Q, SUM(SALE_V) AS V
  FROM ${T_ACT}
  WHERE DT BETWEEN '${mi.start}'::DATE AND LEAST('${mi.end}'::DATE, '${cut}'::DATE)
  GROUP BY 1, 2, 3
), B AS (
  SELECT AU.*, CAL.CAL_DATE,
         IFF(CAL.CAL_DATE <= '${cut}'::DATE, 'ACT', 'AUTO') AS SRC,
         COALESCE(DW.C, 0) AS C, DW.BQ, DW.BV, A.Q AS AQ, A.V AS AV
  FROM AU CROSS JOIN CAL
  LEFT JOIN DW ON DW.ST_CD = AU.ST_CD AND DW.MAJ_CAT = AU.MAJ_CAT AND DW.CAL_DATE = CAL.CAL_DATE
  LEFT JOIN A  ON A.ST_CD  = AU.ST_CD AND A.MAJ_CAT  = AU.MAJ_CAT AND A.DT = CAL.CAL_DATE
), R AS (
  SELECT B.*,
         SUM(IFF(SRC = 'AUTO', C, 0)) OVER (PARTITION BY ST_CD, MAJ_CAT) AS RC_SUM,
         SUM(C) OVER (PARTITION BY ST_CD, MAJ_CAT) AS C_SUM,
         COUNT_IF(SRC = 'AUTO') OVER (PARTITION BY ST_CD, MAJ_CAT) AS REM_N
  FROM B
), S AS (
  SELECT R.*,
         IFF(SRC = 'AUTO', IFF(RC_SUM > 0, C / RC_SUM, 1 / NULLIF(REM_N, 0)), NULL) AS REM_CONT
  FROM R
), T AS (
  SELECT S.*,
         IFF(SRC = 'ACT', COALESCE(AQ, 0), COALESCE(REM_Q, 0) * REM_CONT) AS SALE_Q,
         IFF(SRC = 'ACT', COALESCE(AV, 0), COALESCE(REM_V, 0) * REM_CONT) AS SALE_V
  FROM S
)
SELECT ${Number(runId)} AS RUN_ID, '${mi.auto}' AS MONTH_YEAR, ${mi.id} AS MONTH_ID, CAL_DATE, UPPER(DAYNAME(CAL_DATE)) AS DAY_NAME,
       ST_CD, ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT, SSN, SRC, ${asOf ? `'${asOf}'::DATE` : 'NULL::DATE'} AS AS_OF,
       C / NULLIF(C_SUM, 0) AS BGT_DAY_CONT, BQ AS BGT_SALE_Q, BV AS BGT_SALE_V,
       IFF(SRC = 'ACT', COALESCE(AQ, 0), NULL) AS ACT_SALE_Q, IFF(SRC = 'ACT', COALESCE(AV, 0), NULL) AS ACT_SALE_V,
       MTH_Q AS AUTO_MTH_Q, MTH_V AS AUTO_MTH_V, REM_Q AS AUTO_REM_Q, REM_V AS AUTO_REM_V,
       REM_CONT, SALE_Q, SALE_V,
       SALE_V / NULLIF(SUM(SALE_V) OVER (PARTITION BY ST_CD, MAJ_CAT), 0) AS FINAL_CONT,
       ${NOW_IST} AS CREATED_AT
FROM T`;
}

/* ── generate ── */
const running = new Map();   // month -> promise (one run per month at a time)
async function generate(month, by) {
  await ensureTables();
  const src = await resolveSources(month);
  if (!src.autoRunId) {
    const e = new Error(`${src.month} is not approved in Auto Sale Live — approve an Auto Sale run for it first.`); e.status = 409; throw e;
  }
  const runId = Date.now();
  await sf.query(`INSERT INTO ${T_RUN} (RUN_ID, STATUS, MONTH_YEAR, AS_OF, AUTO_RUN_ID, DW_TABLE, DW_SESSION, STARTED_AT, STARTED_BY)
    SELECT ${runId}, 'RUNNING', @m, ${src.asOf ? `'${src.asOf}'::DATE` : 'NULL'}, ${Number(src.autoRunId)}, @t, @s, ${NOW_IST}, @by`,
  { m: src.month, t: src.dwTable || '', s: src.dwSession || '', by });
  try {
    await sf.query(`INSERT INTO ${T_OUT} (${OUT_COLS.map(c => c[0]).join(', ')}) ${buildSelect({ runId, ...src })}`,
      {}, { warehouse: WH, timeout: 3600 });
    const t = await sf.queryOne(`SELECT COUNT(*) AS N, SUM(IFF(SRC = 'ACT', SALE_V, 0)) AS ACT_V, SUM(IFF(SRC = 'AUTO', SALE_V, 0)) AS BGT_V
      FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
    await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', COMPLETED_AT = ${NOW_IST}, ROWS_SAVED = ${Number(t?.N || 0)},
      ACT_V = ${Number(t?.ACT_V || 0)}, BGT_V = ${Number(t?.BGT_V || 0)} WHERE RUN_ID = ${runId}`);
    await prune(src.month).catch(e => console.error('[dw-auto-sale] prune:', e.message));
    return { ok: true, runId: String(runId), month: src.month, rows: Number(t?.N || 0), asOf: src.asOf,
      autoRunId: src.autoRunId, dwSource: src.dwSource };
  } catch (e) {
    await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', COMPLETED_AT = ${NOW_IST}, ERROR_MSG = @e WHERE RUN_ID = ${runId}`,
      { e: String(e.message).slice(0, 3900) }).catch(() => {});
    await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`).catch(() => {});
    throw e;
  }
}

/* keep the approved run and the newest KEEP_UNAPPROVED others of a month */
async function prune(month) {
  const old = await sf.query(`SELECT RUN_ID FROM ${T_RUN} r
    WHERE MONTH_YEAR = @m AND STATUS <> 'RUNNING'
      AND NOT EXISTS (SELECT 1 FROM ${T_APPR} a WHERE a.RUN_ID = r.RUN_ID)
    QUALIFY ROW_NUMBER() OVER (ORDER BY RUN_ID DESC) > ${KEEP_UNAPPROVED}`, { m: month });
  if (!old.length) return;
  const ids = old.map(r => Number(r.RUN_ID)).join(', ');
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID IN (${ids})`);
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID IN (${ids})`);
}

/* GET /months — the months Auto Sale Live has, with the run / as-of, the day-contribution source and
   what is saved / live. Grouped queries only: the saved day-wise session is resolved at Generate. */
router.get('/months', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const [auto, dwLive, appr, runs] = await Promise.all([
    sf.query(`SELECT a.MONTH_YEAR, TO_VARCHAR(MAX(a.RUN_ID)) AS RUN_ID, TO_VARCHAR(MAX(r.AS_OF), 'YYYY-MM-DD') AS AS_OF,
                     COUNT(*) AS N, TO_VARCHAR(MAX(a.APPROVED_AT), 'YYYY-MM-DD HH24:MI') AS APPROVED_AT
              FROM ${T_AUTO} a LEFT JOIN ${T_AUTO_RUN} r ON r.RUN_ID = a.RUN_ID GROUP BY 1`),
    sf.query(`SELECT DISTINCT UPPER(MONTH_YEAR) AS M FROM ${T_DW_LIVE}`),
    sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR}`),
    sf.query(`SELECT MONTH_YEAR, COUNT(*) AS N, TO_VARCHAR(MAX(RUN_ID)) AS LAST_RUN FROM ${T_RUN} WHERE STATUS = 'DONE' GROUP BY 1`),
  ]);
  const live = new Set(dwLive.map(r => r.M));
  const months = auto.map((a) => {
    const mi = monthInfo(a.MONTH_YEAR);
    if (!mi) return null;
    const rr = runs.find(x => x.MONTH_YEAR === mi.auto);
    return {
      month: mi.auto, monthId: mi.id, asOf: a.AS_OF || null, autoRunId: a.RUN_ID || null, autoKeys: Number(a.N || 0),
      autoApprovedAt: a.APPROVED_AT || null,
      dwSource: live.has(mi.auto) ? 'Day Wise Plan Live' : 'newest saved day-wise session',
      liveRunId: appr.find(x => x.MONTH_YEAR === mi.auto)?.RUN_ID || null,
      savedRuns: Number(rr?.N || 0), lastRunId: rr?.LAST_RUN || null,
    };
  }).filter(Boolean);
  res.json({ months: months.sort((a, b) => a.monthId - b.monthId) });
}));

/* POST /generate { month } */
router.post('/generate', P_MANAGE, asyncHandler(async (req, res) => {
  const mi = monthInfo(req.body?.month);
  if (!mi) return res.status(400).json({ error: 'month is required (e.g. NOV-2026).' });
  if (running.has(mi.auto)) return res.status(409).json({ error: `${mi.auto} is already running.` });
  const p = generate(mi.auto, actor(req)).finally(() => running.delete(mi.auto));
  running.set(mi.auto, p);
  try { res.json(await p); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

/* GET /runs — every saved run, newest first, with the month it is live for */
router.get('/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const m = monthInfo(req.query.month);
  const rows = await sf.query(`SELECT TO_VARCHAR(r.RUN_ID) AS RUN_ID, r.STATUS, r.MONTH_YEAR, TO_VARCHAR(r.AS_OF, 'YYYY-MM-DD') AS AS_OF,
      TO_VARCHAR(r.AUTO_RUN_ID) AS AUTO_RUN_ID, r.DW_TABLE, r.DW_SESSION, r.ROWS_SAVED, r.ACT_V, r.BGT_V,
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, TO_VARCHAR(r.COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT,
      r.STARTED_BY, r.ERROR_MSG,
      IFF(a.RUN_ID IS NULL, FALSE, TRUE) AS IS_LIVE, a.APPROVED_BY, TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT
    FROM ${T_RUN} r LEFT JOIN ${T_APPR} a ON a.RUN_ID = r.RUN_ID AND a.MONTH_YEAR = r.MONTH_YEAR
    ${m ? `WHERE r.MONTH_YEAR = '${m.auto}'` : ''}
    ORDER BY r.RUN_ID DESC LIMIT 200`);
  res.json({ runs: rows.map(r => ({ ...r, ROWS_SAVED: Number(r.ROWS_SAVED || 0),
    ACT_V: r.ACT_V == null ? null : Number(r.ACT_V), BGT_V: r.BGT_V == null ? null : Number(r.BGT_V) })) });
}));

/* POST /approval { runId } — its month goes Live from this run */
router.post('/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.body?.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'runId is required.' });
  const run = await sf.queryOne(`SELECT MONTH_YEAR, STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  if (run.STATUS !== 'DONE') return res.status(409).json({ error: `Run is ${run.STATUS}.` });
  const by = actor(req);
  const prev = await sf.queryOne(`SELECT RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR = @m`, { m: run.MONTH_YEAR });
  await sf.query(`DELETE FROM ${T_APPR} WHERE MONTH_YEAR = @m`, { m: run.MONTH_YEAR });
  await sf.query(`INSERT INTO ${T_APPR} (MONTH_YEAR, RUN_ID, APPROVED_BY, APPROVED_AT) SELECT @m, ${runId}, @by, ${NOW_IST}`,
    { m: run.MONTH_YEAR, by });
  await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
    SELECT 'APPROVE', @m, ${runId}, ${prev ? Number(prev.RUN_ID) : 'NULL'}, @by, ${NOW_IST}`, { m: run.MONTH_YEAR, by });
  res.json({ ok: true, month: run.MONTH_YEAR, runId: String(runId) });
}));

/* DELETE /approval { month } — the month leaves Live */
router.delete('/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const mi = monthInfo(req.body?.month || req.query.month);
  if (!mi) return res.status(400).json({ error: 'month is required.' });
  const prev = await sf.queryOne(`SELECT RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR = @m`, { m: mi.auto });
  await sf.query(`DELETE FROM ${T_APPR} WHERE MONTH_YEAR = @m`, { m: mi.auto });
  if (prev) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
      SELECT 'UNAPPROVE', @m, NULL, ${Number(prev.RUN_ID)}, @by, ${NOW_IST}`, { m: mi.auto, by: actor(req) });
  }
  res.json({ ok: true, removed: prev ? 1 : 0 });
}));

/* GET /approval-log — the approve / unapprove journal, newest first (Approval history
   drawer, 25-Nov-2026). ?all=1 returns up to 5000 rows, else the newest 200. */
router.get('/approval-log', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT l.ACTION, l.MONTH_YEAR, TO_VARCHAR(l.RUN_ID) AS RUN_ID, TO_VARCHAR(l.PREV_RUN_ID) AS PREV_RUN_ID,
      NULL AS NOTE, l.BY_USER, TO_VARCHAR(l.AT, 'YYYY-MM-DD HH24:MI') AS AT,
      TO_VARCHAR(l.AT, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS AT_TS,
      -- the run each row names (approve: RUN_ID, unapprove: PREV_RUN_ID): when it ran, and whether it still exists
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY, IFF(r.RUN_ID IS NULL, FALSE, TRUE) AS RUN_EXISTS,
      TO_VARCHAR(p.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS PREV_RUN_AT, IFF(p.RUN_ID IS NULL, FALSE, TRUE) AS PREV_RUN_EXISTS
    FROM ${T_APPR_LOG} l
    LEFT JOIN ${T_RUN} r ON r.RUN_ID = COALESCE(l.RUN_ID, l.PREV_RUN_ID)
    LEFT JOIN ${T_RUN} p ON p.RUN_ID = l.PREV_RUN_ID
    ORDER BY l.AT DESC LIMIT ${String(req.query.all || '') === '1' ? 5000 : 200}`);
  res.json({ log: rows });
}));

/* DELETE /runs/:runId — refused while it is live */
router.delete('/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const used = await sf.queryOne(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used) return res.status(409).json({ error: `Live for ${used.MONTH_YEAR} — unapprove it first.` });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ── grid ── */
/* The grid: a BGT SALE band (the day-wise plan's budget for the day, user 24-Nov-2026) beside the
   AUTO SALE band (ACT / AUTO mark, SALE Q, SALE V). ACT_* and AUTO_* stay in the table, not shown. */
const COLS = ['MONTH_YEAR', 'CAL_DATE', 'DAY_NAME', 'ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
  'BGT_SALE_Q', 'BGT_SALE_V', 'SRC', 'SALE_Q', 'SALE_V', 'REM_CONT', 'FINAL_CONT', 'AS_OF'];
const DATES = new Set(['CAL_DATE', 'AS_OF']);
const DEC = { BGT_SALE_Q: 2, BGT_SALE_V: 2, REM_CONT: 6, SALE_Q: 2, SALE_V: 2, FINAL_CONT: 6 };
const NUM = new Set(Object.keys(DEC));
const SUMMED = ['BGT_SALE_Q', 'BGT_SALE_V', 'SALE_Q', 'SALE_V'];
const shown = c => (DATES.has(c) ? `TO_VARCHAR(${qid(c)}, 'YYYY-MM-DD')`
  : DEC[c] != null ? `ROUND(${qid(c)}, ${DEC[c]})` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${shown(c)}::FLOAT)` : `TO_VARCHAR(${shown(c)})`);

/* ?runId=… reads one saved run; ?live=1 reads the Live view (months picked by ?months=) */
function scopeOf(q) {
  if (String(q.live || '') === '1') {
    const ms = String(q.months || '').split(',').map(x => monthInfo(x)).filter(Boolean).map(x => `'${x.auto}'`);
    return { table: V_LIVE, parts: [ms.length ? `MONTH_YEAR IN (${ms.join(', ')})` : 'FALSE'] };
  }
  const runId = Number(q.runId);
  return { table: T_OUT, parts: [Number.isFinite(runId) && runId > 0 ? `RUN_ID = ${runId}` : 'FALSE'] };
}
function where(q, skipCol) {
  const { table, parts } = scopeOf(q);
  const s = String(q.search || '').trim();
  if (s) { const l = `'%${esc(s, 100)}%'`; parts.push(`(ST_CD ILIKE ${l} OR ST_NM ILIKE ${l} OR MAJ_CAT ILIKE ${l})`); }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (col === skipCol || !COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return { table, w: `WHERE ${parts.join(' AND ')}` };
}
const orderBy = q => {
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return COLS.includes(q.sort) ? `${qid(q.sort)} ${dir} NULLS LAST, ST_CD, MAJ_CAT, CAL_DATE` : 'ST_CD, MAJ_CAT, CAL_DATE';
};

router.get('/rows', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const q = req.query;
  const { table, w } = where(q);
  const limit = Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const [rows, sub] = await Promise.all([
    sf.query(`SELECT ${COLS.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${table} ${w}
              ORDER BY ${orderBy(q)} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N, COUNT(DISTINCT ST_CD) AS STORES, COUNT(DISTINCT ST_CD || '|' || MAJ_CAT) AS KEYS,
                        COUNT_IF(SRC = 'ACT') AS ACT_ROWS, COUNT_IF(SRC = 'AUTO') AS AUTO_ROWS, SUM(IFF(SRC = 'ACT', SALE_V, 0)) AS ACT_V,
                        ${SUMMED.map(c => `SUM(${c}) AS ${c}`).join(', ')}
                 FROM ${table} ${w}`, {}, { timeout: 600 }),
  ]);
  const subtotals = { ST_CD: `${Number(sub?.STORES || 0).toLocaleString('en-IN')} stores` };
  for (const c of SUMMED) if (sub?.[c] != null) subtotals[c] = Math.round(Number(sub[c]) * 100) / 100;
  res.json({ data: rows, total: Number(sub?.N || 0), page, limit, columns: COLS, subtotals,
    summary: { keys: Number(sub?.KEYS || 0), actRows: Number(sub?.ACT_ROWS || 0), autoRows: Number(sub?.AUTO_ROWS || 0),
      saleV: Number(sub?.SALE_V || 0), saleQ: Number(sub?.SALE_Q || 0),
      bgtV: Number(sub?.BGT_SALE_V || 0), bgtQ: Number(sub?.BGT_SALE_Q || 0) } });
}));

router.get('/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const col = req.query.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  const { table, w } = where(req.query, col);   // the column's own filter does not apply (Excel's AutoFilter)
  const s = String(req.query.q || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${table} ${w}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 2000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 2000 });
}));

/* GET /export?format=xlsx|csv — the grid's scope, filters, sort and shown columns */
const XLSX_ROW_CAP = 1048575;
router.get('/export', P_VIEW, asyncHandler(async (req, res) => {
  const q = req.query;
  const csv = String(q.format || 'xlsx').toLowerCase() === 'csv';
  const asked = String(q.cols || '').split(',').map(c => c.trim()).filter(c => COLS.includes(c));
  const keys = asked.length ? asked : COLS;
  let labels = {};
  try { labels = JSON.parse(String(q.labels || '{}')) || {}; } catch { labels = {}; }
  const labelOf = c => String(labels[c] ?? c).slice(0, 120);
  const { table, w } = where(q);
  if (!csv) {
    const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${table} ${w}`))?.N || 0);
    if (n > XLSX_ROW_CAP) return res.status(413).json({ error: `${n.toLocaleString('en-IN')} rows is past Excel's row limit — use CSV, or filter.` });
  }
  const sql = `SELECT ${keys.map(c => `${shown(c)} AS ${qid(c)}`).join(', ')} FROM ${table} ${w} ORDER BY ${orderBy(q)}`;
  const cell = (c, v) => (v == null || v === '' ? '' : NUM.has(c) ? Number(v) : v);
  const base = `day_wise_auto_sale_${String(q.live === '1' ? `live_${q.months || ''}` : `run_${q.runId || ''}`).replace(/[^A-Z0-9-]+/gi, '_')}`;
  try {
    if (csv) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
      const qt = v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      res.write('﻿' + keys.map(c => qt(labelOf(c))).join(',') + '\n');
      await sf.stream(sql, {}, (row) => {
        if (res.destroyed) { const e = new Error('abandoned'); e.code = 'EXPORT_ABANDONED'; throw e; }
        if (!res.write(keys.map(c => qt(cell(c, row[c]))).join(',') + '\n')) return new Promise(r => res.once('drain', r));
        return undefined;
      }, { timeout: 1800 });
      res.end();
    } else {
      const ExcelJS = require('exceljs');
      const { xlsxBackpressure } = require('../../utils/xlsxBackpressure');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false, useSharedStrings: false, zip: { zlib: { level: 1 } } });
      const ws = wb.addWorksheet('Day Wise Auto Sale', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = keys.map(c => ({ header: labelOf(c), key: c, width: 14 }));
      ws.getRow(1).commit();
      const { gate } = xlsxBackpressure(res);
      await sf.stream(sql, {}, (row) => { ws.addRow(keys.map(c => cell(c, row[c]))).commit(); return gate(); }, { timeout: 1800 });
      await ws.commit();
      await wb.commit();
    }
  } catch (err) {
    if (err && (err.code === 'EXPORT_ABANDONED' || err.message === 'abandoned')) return;
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.destroy(err);
  }
}));

module.exports = router;
module.exports._test = { monthInfo, resolveSources, buildSelect, generate, ensureTables, where, orderBy, COLS };
