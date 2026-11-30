'use strict';
/* ============================================================================
   akash/gridSalePlan.js — Sale Plan > Monthly Plan > Grid Sale Plan > Sale Plan
   ----------------------------------------------------------------------------
   The LIVE month sale plan broken down the grid hierarchy, one level at a time.
   Level 1 (25-Nov-2026): Store x MAJ_CAT  ->  RNG SEG (range segment E / P / SP / V).

   SOURCE PLAN  AKS_GOLD.GLD_MONTH_PLAN_APPROVED — the live plan: one row per
                Store x MAJ_CAT x month (the newest approval of each month).
   MEASURES     WITH_STR_FINAL_Q / WITH_STR_FINAL_V (W/ STR Final) — user decision.
   SHARE        the Grid Cont% inputs (Grid Sale Plan > Grid Cont%):
                  1. Store SEG Cont%  AKS_SILVER.SLV_MTF_ST_CONT_SEG_W  (ST_CD x MAJ_CAT)
                  2. else RDC SEG Cont% AKS_SILVER.SLV_MTF_CONT_SEG_W   (RDC x MAJ_CAT x SSN),
                     the store's RDC from SLV_TRF_STORE_MASTER (the TRF-IN engine's mapping)
                  3. else NONE — the row is kept whole and flagged, never dropped or guessed.
                A source is used only when its shares for that store x category x month
                add to more than 0: a group switched off at store level (all 0%) would
                otherwise zero the plan, so it falls through to the RDC mix.
   MONTHS       both Cont% tables are wide (M0..M11 from FIRST_MONTH_DATE). A plan month
                inside that 12-month window uses its own slot. One OUTSIDE it (e.g. Oct-2026
                when the file starts Nov-2026) uses the SAME CALENDAR MONTH's slot (Oct ->
                M11), so the whole live plan splits (user, 25-Nov-2026: HA10 x KI_SIPPER
                showed Oct-2026 blank with both Cont% files loaded). CONT_MONTH records the
                Cont% month actually used, so a mapped month is visible on the row.

   OUTPUT  AKS_GOLD.GLD_MONTH_PLAN_GRID_RNG_SEG, rebuilt whole by Generate. Every row keeps
   BASE_* (the untouched Store x MAJ figure) next to the split, plus SEG_ROWS and a
   SPLIT_CHECK so the page can prove the split re-sums to the MAJ total:
     OK       the segments of this Store x MAJ x month add back to the base, within 0.05% of
              it (min ±0.01). The uploaded shares are rounded — they sum to 0.9999..1.0001 —
              so a fixed tolerance flagged every large store x category for a rounding cent.
     DIFF     they do not (shares not summing to 100%)
     NO CONT  no share at all; the base is carried unsplit
   Only shares > 0 produce a row: a 0% segment would be a row of zeros.

   Further levels (below RNG SEG) get their own table built on this one, so each level
   can be checked against its parent before the next is added.
   ========================================================================== */

const express = require('express');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const sf = require('../../db/snowflake');
const { streamTableXlsx } = require('../../utils/streamTableXlsx');
const { streamPivotXlsx } = require('../../utils/streamPivotXlsx');

const router = express.Router();
router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';

const SLV = sf.SCHEMA.SILVER;
const GLD = sf.SCHEMA.GOLD;
/* ── One engine per grid level (26-Nov-2026) ─────────────────────────────────
   RNG SEG and FAB MVGR-1 run the same split — the live Store x MAJ plan x that level's
   store Cont% (RDC fallback) — so everything below is mounted once per level from LEVELS.
   Each level has its own working / _SAVED / _LIVE tables and routes (/grid-sale/<path>/...);
   the save log, approval and journal (AKS_OPS.GRID_PLAN_*) are shared, keyed by LEVEL.
   FAB MVGR-1 splits straight from Store x MAJ (user, 26-Nov-2026): its Cont% sums to 100%
   per Store x MAJ, with no RNG SEG detail, so it is a sibling of RNG SEG, not a child. */
const LEVELS = [
  { key: 'RNG_SEG', path: 'rng-seg', label: 'RNG SEG',    col: 'RNG_SEG', out: 'GLD_MONTH_PLAN_GRID_RNG_SEG',
    stCont: 'SLV_MTF_ST_CONT_SEG_W',  rdcCont: 'SLV_MTF_CONT_SEG_W' },
  { key: 'MVGR1',   path: 'mvgr1',   label: 'FAB MVGR-1', col: 'MVGR1',   out: 'GLD_MONTH_PLAN_GRID_MVGR1',
    stCont: 'SLV_MTF_ST_CONT_MVGR_W', rdcCont: 'SLV_MTF_CONT_MVGR_W' },
  /* The other grid levels (user, 26-Nov-2026): the same split, UI and Save / Approve / Live flow, on
     each level's TRF-IN Monthly Contribution % (suffix as Bulk Uploads: FAB MVGR-2 = YRN, SIZE = SZ).
     COLOUR and VND have no Store Cont% upload (10-Nov-2026), so they split by RDC Cont% only - the
     same fallback every level uses for a store without its own Cont%. */
  { key: 'MVGR2',   path: 'mvgr2',   label: 'FAB MVGR-2', col: 'MVGR2',   out: 'GLD_MONTH_PLAN_GRID_MVGR2',
    stCont: 'SLV_MTF_ST_CONT_YRN_W',  rdcCont: 'SLV_MTF_CONT_YRN_W' },
  { key: 'SZ',      path: 'size',    label: 'SIZE',       col: 'SZ',      out: 'GLD_MONTH_PLAN_GRID_SZ',
    stCont: 'SLV_MTF_ST_CONT_SZ_W',   rdcCont: 'SLV_MTF_CONT_SZ_W' },
  { key: 'FIT',     path: 'fit',     label: 'FIT',        col: 'FIT',     out: 'GLD_MONTH_PLAN_GRID_FIT',
    stCont: 'SLV_MTF_ST_CONT_FIT_W',  rdcCont: 'SLV_MTF_CONT_FIT_W' },
  { key: 'CLR',     path: 'colour',  label: 'COLOUR',     col: 'CLR',     out: 'GLD_MONTH_PLAN_GRID_CLR',
    stCont: 'SLV_MTF_ST_CONT_CLR_W',  rdcCont: 'SLV_MTF_CONT_CLR_W' },
  { key: 'VND',     path: 'vnd',     label: 'VND',        col: 'VND',     out: 'GLD_MONTH_PLAN_GRID_VND',
    stCont: 'SLV_MTF_ST_CONT_VND_W',  rdcCont: 'SLV_MTF_CONT_VND_W' },
];

/* ── Two plans on the same engine (user, 26-Nov-2026) ───────────────────────────
   sale  the live Store x MAJ sale plan (GLD_MONTH_PLAN_APPROVED, W/ STR Final Q / V)
   disp  the MAJ display plan: Master Data > Store BGT Fix (AKS_SILVER.SLV_STORE_BGT_FIX,
         BGT_DISP_Q / BGT_DISP_V per Store x MAJ x month)
   Each is split by the same Grid Cont% with the same logic, sessions, approval and Live, into its
   own tables (disp: GLD_MONTH_PLAN_GRID_DISP_<LEVEL>_SAVED / _LIVE) under its own routes
   (/grid-disp/<level>/...) and LEVEL key (DISP_<LEVEL>) on the shared AKS_OPS.GRID_PLAN_* tables.
   `base` is one row per Store x MAJ x month with the columns the split needs:
     FY, FY_MONTH, MONTH_YEAR ('Nov-2026'), MONTH_DATE, SESSION_ID, ST_CD, ST_NM, STATE, MAJ_CAT,
     DIV_CAT, SUB_DIV, SSN, BQ / BV (the MAJ figure), SRC_AT (when that MAJ row was approved / uploaded).
   SRC_AT is stored as MAJ_APPROVED_AT, so a session knows which MAJ data it split: `stamp` gives
   the current per-month MIN / MAX of it, and a month whose MAJ data moved since warns on Approve.
   Store BGT Fix has no store / category attributes, so they come from the live sale plan (same
   Store x MAJ x month, else the store's / category's own). */
const DISP_FY_Y = 'IFF(MONTH(f.MONTH_DATE) >= 4, YEAR(f.MONTH_DATE), YEAR(f.MONTH_DATE) - 1)';
const KINDS = {
  sale: {
    key: 'sale', route: 'grid-sale', label: 'Sale Plan', file: 'GRID_SALE_PLAN',
    out: L => L.out, level: L => L.key,
    cols: { bq: 'BASE_WITH_STR_FINAL_Q', bv: 'BASE_WITH_STR_FINAL_V', q: 'WITH_STR_FINAL_Q', v: 'WITH_STR_FINAL_V' },
    labels: { bq: 'BGT MAJ SALE QTY', q: 'BGT SALE QTY', bv: 'BGT MAJ SALE VAL', v: 'BGT SALE VAL' },
    base: `SELECT p.FY, p.FY_MONTH, p.MONTH_YEAR, TO_DATE(p.MONTH_YEAR, 'MON-YYYY') AS MONTH_DATE, p.SESSION_ID,
                  p.ST_CD, p.ST_NM, p.STATE, p.MAJ_CAT, p.DIV_CAT, p.SUB_DIV, p.SSN,
                  p.WITH_STR_FINAL_Q AS BQ, p.WITH_STR_FINAL_V AS BV,  -- base = the live Store x MAJ figure
                  p.APPROVED_AT AS SRC_AT                              -- which MAJ approval it was split from
             FROM ${GLD}.GLD_MONTH_PLAN_APPROVED p`,
    // months a picked Month-Year must be in: Live in the Monthly Sale Plan
    monthsSql: `SELECT DISTINCT p.MONTH_YEAR AS V FROM ${GLD}.GLD_MONTH_PLAN_APPROVED p
          JOIN ${sf.SCHEMA.OPS}.MONTH_PLAN_APPROVAL a ON TRIM(a.FY) = TRIM(p.FY) AND a.FY_MONTH = p.FY_MONTH`,
    notIn: 'Not Live in the Monthly Sale Plan',
    stamp: `SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MID, MIN(APPROVED_AT) AS A_MIN, MAX(APPROVED_AT) AS A_MAX
              FROM ${GLD}.GLD_MONTH_PLAN_APPROVED GROUP BY 1`,
    gone: 'MAJ month is no longer approved',
    moved: 'MAJ plan re-approved ',
  },
  disp: {
    key: 'disp', route: 'grid-disp', label: 'Disp Plan', file: 'GRID_DISP_PLAN',
    out: L => `GLD_MONTH_PLAN_GRID_DISP_${L.key}`, level: L => `DISP_${L.key}`,
    cols: { bq: 'BASE_DISP_Q', bv: 'BASE_DISP_V', q: 'DISP_Q', v: 'DISP_V' },
    labels: { bq: 'BGT MAJ DISP QTY', q: 'BGT DISP QTY', bv: 'BGT MAJ DISP VAL', v: 'BGT DISP VAL' },
    base: `SELECT ${DISP_FY_Y} || '-' || LPAD(MOD(${DISP_FY_Y} + 1, 100), 2, '0') AS FY,
                  MONTH(f.MONTH_DATE) AS FY_MONTH, TO_VARCHAR(f.MONTH_DATE, 'Mon-YYYY') AS MONTH_YEAR, f.MONTH_DATE,
                  NULL::VARCHAR(60) AS SESSION_ID,
                  f.ST_CD, COALESCE(p.ST_NM, st.ST_NM) AS ST_NM, COALESCE(p.STATE, st.STATE) AS STATE, f.MAJ_CAT,
                  COALESCE(p.DIV_CAT, mj.DIV_CAT) AS DIV_CAT, COALESCE(p.SUB_DIV, mj.SUB_DIV) AS SUB_DIV, COALESCE(p.SSN, mj.SSN) AS SSN,
                  f.BGT_DISP_Q AS BQ, f.BGT_DISP_V AS BV,               -- base = Store BGT Fix DISP Q / DISP V
                  COALESCE(f.UPDATED_AT, f.CREATED_AT)::TIMESTAMP_TZ AS SRC_AT   -- when that MAJ disp was uploaded
             FROM ${SLV}.SLV_STORE_BGT_FIX f
             LEFT JOIN ${GLD}.GLD_MONTH_PLAN_APPROVED p
               ON p.ST_CD = f.ST_CD AND p.MAJ_CAT = f.MAJ_CAT AND TO_DATE(p.MONTH_YEAR, 'MON-YYYY') = f.MONTH_DATE
             LEFT JOIN (SELECT ST_CD, MAX(ST_NM) AS ST_NM, MAX(STATE) AS STATE FROM ${GLD}.GLD_MONTH_PLAN_APPROVED GROUP BY 1) st
               ON st.ST_CD = f.ST_CD
             LEFT JOIN (SELECT MAJ_CAT, MAX(DIV_CAT) AS DIV_CAT, MAX(SUB_DIV) AS SUB_DIV, MAX(SSN) AS SSN
                          FROM ${GLD}.GLD_MONTH_PLAN_APPROVED GROUP BY 1) mj
               ON mj.MAJ_CAT = f.MAJ_CAT`,
    monthsSql: `SELECT DISTINCT TO_VARCHAR(MONTH_DATE, 'Mon-YYYY') AS V FROM ${SLV}.SLV_STORE_BGT_FIX`,
    notIn: 'Not in Store BGT Fix (MAJ disp)',
    stamp: `SELECT TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) AS MID,
                   MIN(COALESCE(UPDATED_AT, CREATED_AT)::TIMESTAMP_TZ) AS A_MIN, MAX(COALESCE(UPDATED_AT, CREATED_AT)::TIMESTAMP_TZ) AS A_MAX
              FROM ${SLV}.SLV_STORE_BGT_FIX GROUP BY 1`,
    gone: 'month is no longer in Store BGT Fix',
    moved: 'Store BGT Fix (MAJ disp) re-uploaded ',
  },
};

function mountLevel(L, K = KINDS.sale) {
  const V = L.col;   // the grid value column of this level (RNG_SEG / MVGR1 / MVGR2 / SZ / FIT / CLR / VND)
  const OUT = K.out(L);
  const { bq: BQC, bv: BVC, q: SQC, v: SVC } = K.cols;   // the plan's MAJ / split measure columns
  const P_VIEW = requirePermission('aks_pm_explore:view');      // same as the Grid Sale Plan tab
  const P_GEN  = requirePermission('aks_pm_sublevel:manage');   // writes a table, like Sub-Level Generate
  
  // IST wall-clock, the module's convention (GENERATED_AT was Pacific time before 25-Nov-2026)
  const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
  const MONTHS = 'ARRAY_CONSTRUCT(c.M0,c.M1,c.M2,c.M3,c.M4,c.M5,c.M6,c.M7,c.M8,c.M9,c.M10,c.M11)';
  // the slot for a plan month: its own inside the 12-month window, else the same calendar month
  const SLOT = 'MOD(MOD(DATEDIFF(month, c.FIRST_MONTH_DATE, k.MONTH_DATE), 12) + 12, 12)';
  /* The breakdown SELECT. `scope` narrows the LIVE plan rows (AND ... on alias p) for a Generate of
     picked Stores / MAJ CATs / States; '' = the whole plan. */
  const buildSelect = (scope = '', extra = '') => `
  WITH a AS (
    SELECT p.FY, p.FY_MONTH, p.MONTH_YEAR, p.MONTH_DATE, p.SESSION_ID,
           p.ST_CD, p.ST_NM, p.STATE, s.RDC_CD, p.MAJ_CAT, p.DIV_CAT, p.SUB_DIV, p.SSN,
           p.BQ, p.BV, p.SRC_AT AS MAJ_APPROVED_AT   -- the plan's MAJ figure, and which MAJ data it was split from
      FROM (${K.base}) p
      LEFT JOIN ${SLV}.SLV_TRF_STORE_MASTER s ON s.ST_CD = p.ST_CD
     WHERE 1 = 1 ${scope}
  ),
  k AS (SELECT DISTINCT ST_CD, MAJ_CAT, SSN, RDC_CD, MONTH_DATE FROM a),
  stv AS (
    SELECT k.ST_CD, k.MAJ_CAT, k.MONTH_DATE, c.SUB_VALUE,
           ${MONTHS}[${SLOT}]::NUMBER(18,10) AS PCT,
           DATEADD(month, ${SLOT}, c.FIRST_MONTH_DATE) AS CONT_MONTH
      FROM k JOIN ${SLV}.${L.stCont} c ON c.ST_CD = k.ST_CD AND c.MAJ_CAT = k.MAJ_CAT
  ),
  stg AS (SELECT ST_CD, MAJ_CAT, MONTH_DATE, SUM(PCT) AS S FROM stv GROUP BY 1, 2, 3),
  rdv AS (
    SELECT k.ST_CD, k.MAJ_CAT, k.MONTH_DATE, c.SUB_VALUE,
           ${MONTHS}[${SLOT}]::NUMBER(18,10) AS PCT,
           DATEADD(month, ${SLOT}, c.FIRST_MONTH_DATE) AS CONT_MONTH
      FROM k JOIN ${SLV}.${L.rdcCont} c
        ON c.RDC_CD = k.RDC_CD AND c.MAJ_CAT = k.MAJ_CAT AND c.SSN = k.SSN
  ),
  rdg AS (SELECT ST_CD, MAJ_CAT, MONTH_DATE, SUM(PCT) AS S FROM rdv GROUP BY 1, 2, 3),
  src AS (
    SELECT a.*, CASE WHEN stg.S > 0 THEN 'STORE' WHEN rdg.S > 0 THEN 'RDC' ELSE 'NONE' END AS CONT_SRC
      FROM a
      LEFT JOIN stg ON stg.ST_CD = a.ST_CD AND stg.MAJ_CAT = a.MAJ_CAT AND stg.MONTH_DATE = a.MONTH_DATE
      LEFT JOIN rdg ON rdg.ST_CD = a.ST_CD AND rdg.MAJ_CAT = a.MAJ_CAT AND rdg.MONTH_DATE = a.MONTH_DATE
  ),
  res AS (
    SELECT src.*, COALESCE(sv.SUB_VALUE, rv.SUB_VALUE) AS ${V}, COALESCE(sv.PCT, rv.PCT) AS CONT_PCT,
           COALESCE(sv.CONT_MONTH, rv.CONT_MONTH) AS CONT_MONTH_DATE
      FROM src
      LEFT JOIN stv sv ON src.CONT_SRC = 'STORE' AND sv.ST_CD = src.ST_CD AND sv.MAJ_CAT = src.MAJ_CAT
                      AND sv.MONTH_DATE = src.MONTH_DATE AND sv.PCT > 0
      LEFT JOIN rdv rv ON src.CONT_SRC = 'RDC' AND rv.ST_CD = src.ST_CD AND rv.MAJ_CAT = src.MAJ_CAT
                      AND rv.MONTH_DATE = src.MONTH_DATE AND rv.PCT > 0
  ),
  fin AS (
    SELECT res.*,
           res.BQ * res.CONT_PCT AS SPLIT_Q,
           res.BV * res.CONT_PCT AS SPLIT_V,
           COUNT(*) OVER (PARTITION BY res.ST_CD, res.MAJ_CAT, res.MONTH_DATE) AS SEG_ROWS,
           SUM(res.BQ * res.CONT_PCT) OVER (PARTITION BY res.ST_CD, res.MAJ_CAT, res.MONTH_DATE) AS GRP_Q
      FROM res
  )
  SELECT FY, FY_MONTH, MONTH_YEAR, MONTH_DATE, SESSION_ID,
         ST_CD, ST_NM, STATE, RDC_CD, MAJ_CAT, DIV_CAT, SUB_DIV, SSN, MAJ_APPROVED_AT,
         '${L.label}'::VARCHAR(30) AS GRID_LEVEL, ${V}, CONT_SRC::VARCHAR(20) AS CONT_SRC, CONT_PCT,
         TO_VARCHAR(CONT_MONTH_DATE, 'Mon-YYYY') AS CONT_MONTH,
         BQ AS ${BQC}, BV AS ${BVC},
         SPLIT_Q AS ${SQC}, SPLIT_V AS ${SVC},
         SEG_ROWS,
         (CASE WHEN CONT_SRC = 'NONE' THEN 'NO CONT'
              WHEN ABS(IFNULL(GRP_Q, 0) - IFNULL(BQ, 0)) <= GREATEST(0.01, 0.0005 * ABS(IFNULL(BQ, 0))) THEN 'OK'
              ELSE 'DIFF' END)::VARCHAR(20) AS SPLIT_CHECK,
         @by::VARCHAR(120) AS GENERATED_BY, ${NOW_IST} AS GENERATED_AT${extra}
    FROM fin`;
  // buildSelect's output columns, in order (a session INSERT and its carried rows use this list)
  const SEL_COLS = ['FY', 'FY_MONTH', 'MONTH_YEAR', 'MONTH_DATE', 'SESSION_ID', 'ST_CD', 'ST_NM', 'STATE', 'RDC_CD',
    'MAJ_CAT', 'DIV_CAT', 'SUB_DIV', 'SSN', 'MAJ_APPROVED_AT', 'GRID_LEVEL', V, 'CONT_SRC', 'CONT_PCT', 'CONT_MONTH',
    BQC, BVC, SQC, SVC, 'SEG_ROWS', 'SPLIT_CHECK',
    'GENERATED_BY', 'GENERATED_AT'];
  
  /* ── Selection (user, 25-Nov-2026): Store / MAJ CAT / State dropdowns ──────────
     The same three columns sit on the live plan and on the breakdown, so one picked set
     scopes the Generate, the reconciliation card and the grid alike. */
  // months (user, 25-Nov-2026): Month-Year picker on the Run card, values as the plan holds them ('Oct-2026')
  const SCOPE_COLS = { stores: 'ST_CD', majCats: 'MAJ_CAT', states: 'STATE', months: 'MONTH_YEAR' };
  // The Month-Years the RDC Grid Cont% table holds: FIRST_MONTH_DATE + k for each non-empty Mk.
  const contMonthsSql = () => `
    SELECT TO_VARCHAR(D, 'Mon-YYYY') AS V, D FROM (
      SELECT DISTINCT DATEADD(month, g.K, c.FIRST_MONTH_DATE) AS D
        FROM ${SLV}.${L.rdcCont} c
        CROSS JOIN (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 AS K FROM TABLE(GENERATOR(ROWCOUNT => 12))) g
       WHERE c.FIRST_MONTH_DATE IS NOT NULL AND ${MONTHS}[g.K] IS NOT NULL)`;
  const MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  // 'Oct-2026' -> 202610 (null if it does not parse)
  const midOfMonthYear = v => {
    const m = /^([A-Za-z]{3})-(\d{4})$/.exec(String(v || '').trim());
    const i = m ? MON3.indexOf(m[1].toUpperCase()) : -1;
    return i >= 0 ? Number(m[2]) * 100 + i + 1 : null;
  };
  function scopeOf(sel = {}, alias = '') {
    const binds = {}; const parts = [];
    Object.entries(SCOPE_COLS).forEach(([k, col], i) => {
      const vals = Array.isArray(sel[k]) ? sel[k].filter(v => v != null && v !== '').slice(0, 5000) : [];
      if (!vals.length) return;
      const names = vals.map((v, j) => { binds[`sc${i}_${j}`] = String(v); return `@sc${i}_${j}`; });
      parts.push(`${alias}${col} IN (${names.join(', ')})`);
    });
    return { and: parts.length ? `AND ${parts.join(' AND ')}` : '', binds, any: parts.length > 0 };
  }
  // the selection as it arrives on a GET (?stores=a,b&majCats=..&states=..)
  const selFromQuery = q => Object.fromEntries(Object.keys(SCOPE_COLS).map(k =>
    [k, String(q[k] || '').split(',').map(x => x.trim()).filter(Boolean)]));
  
  /* ── Generate: inside Snowflake, run as a background job ──
     Nothing picked -> the whole table is rebuilt (CREATE OR REPLACE ... AS).
     Something picked -> only those rows are replaced: DELETE the picked Store / MAJ CAT / State
     rows, INSERT them fresh, in ONE transaction, so the rest of the table is untouched. A scoped
     run needs the table to exist in the current shape; otherwise it asks for a full Generate. */
  const jobs = new Map();   // id -> { status, startedAt, finishedAt, error, by, scope }
  router.post(`/${K.route}/${L.path}/generate`, P_GEN, asyncHandler(async (req, res) => {
    const running = [...jobs.values()].find(j => j.status === 'running');
    if (running) return res.status(409).json({ error: 'A Generate is already running — wait for it to finish.' });
    const sel = { ...(req.body || {}) };
    // Picked months must be in the RDC Grid Cont% table (the Month-Year picker's list) AND Live in
    // the Monthly Sale Plan - the breakdown splits live plan rows, so a non-Live month has none.
    if (Array.isArray(sel.months) && sel.months.length) {
      const inCont = new Set((await sf.query(contMonthsSql())).map(r => String(r.V)));
      const noCont = sel.months.filter(m => !inCont.has(String(m)));
      if (noCont.length) return res.status(400).json({ error: `Not in ${L.rdcCont} (RDC Grid Cont%): ${noCont.join(', ')}` });
      const live = new Set((await sf.query(K.monthsSql)).map(r => String(r.V)));
      const notLive = sel.months.filter(m => !live.has(String(m)));
      if (notLive.length) return res.status(400).json({ error: `${K.notIn}: ${notLive.join(', ')}` });
    }
    /* Only the months the RDC Grid Cont% table holds are ever computed (user, 26-Nov-2026): a Live plan
       month outside it (e.g. Oct-2026 when the table starts Nov-2026) used to be split with the same
       calendar month's Cont% (Oct-2027). No Month-Year picked -> every month of the Cont% table. */
    const userScope = Object.fromEntries(Object.keys(SCOPE_COLS).map(k => [k, (sel[k] || []).length]));
    if (!(Array.isArray(sel.months) && sel.months.length)) {
      const contMonths = (await sf.query(`${contMonthsSql()} ORDER BY D`)).map(r => String(r.V));
      if (!contMonths.length) return res.status(400).json({ error: `${L.rdcCont} (RDC Grid Cont%) holds no month — upload it first.` });
      sel.months = contMonths;
    }
    const sc = scopeOf(sel, 'p.');
    if (await sf.tableExists(GLD, `${OUT}_SAVED`)) {
      const cols = (await sf.columnsOf(GLD, `${OUT}_SAVED`)).map(c => c.COLUMN_NAME);
      if (!cols.includes('CONT_MONTH') || !cols.includes('MAJ_APPROVED_AT')) {
        return res.status(400).json({ error: `${OUT}_SAVED is from an older version (no CONT_MONTH / MAJ_APPROVED_AT).` });
      }
    }
    const id = `${K.key}-${L.path}-${Date.now()}`;
    const job = { id, status: 'running', startedAt: new Date().toISOString(), by: actor(req), scope: userScope };
    jobs.set(id, job);
    (async () => {
      try {
        /* No working table (user, 26-Nov-2026): every Execute is written straight into ${OUT}_SAVED
           as a new numbered session, and Execution shows the newest session.
           Nothing picked -> the session is every Cont% month of the live plan (sel.months set above).
           Picked -> only the picked rows are computed; every other row of the session's months is
           CARRIED from the newest session that holds that month, so a session is always whole per
           month (approving a month replaces that whole month on Live). Picked Month-Years limit the
           session to those months. */
        await ensureTables();
        const gsid = `gs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const binds = { by: job.by, gsid, lvl: LEVEL, ...sc.binds };
        let carry = '';
        if (sc.any) {
          const keep = scopeOf(sel, 's.');
          const mo = (sel.months || []).length ? scopeOf({ months: sel.months }, 's.') : { and: '', binds: {} };
          Object.assign(binds, keep.binds, mo.binds);
          carry = `
  UNION ALL
  SELECT ${SEL_COLS.map(c => `s.${sf.q(c)}`).join(', ')}, @gsid
    FROM ${T_SAVED} s
    JOIN (SELECT f.value:m::NUMBER AS MID, MAX_BY(l.SESSION_ID, l.ID) AS SID
            FROM ${T_LOG} l, LATERAL FLATTEN(input => l.MONTH_INFO) f
           WHERE l.LEVEL = @lvl GROUP BY 1) x
      ON s.GRID_SESSION_ID = x.SID AND ${MID_OF('s.MONTH_DATE')} = x.MID
   WHERE NOT COALESCE((${keep.and.replace(/^AND /, '')}), FALSE) ${mo.and}`;
        }
        const list = [...SEL_COLS, 'GRID_SESSION_ID'].map(c => sf.q(c)).join(', ');
        const picked = Object.entries(job.scope).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
        const note = `Execute (${picked ? `picked: ${picked}` : 'whole plan'})`;
        await sf.transaction(async (run) => {
          await run(`INSERT INTO ${T_SAVED} (${list})
            ${buildSelect(sc.and, ', @gsid::VARCHAR(60) AS GRID_SESSION_ID')}${carry}`, binds);
          await run(LOG_SQL, { gsid, lvl: LEVEL, note, by: job.by });
        }, { timeout: 3600 });
        const log = await sf.queryOne(`SELECT ID, ROW_COUNT FROM ${T_LOG} WHERE SESSION_ID = @gsid`, { gsid });
        job.saved = { gsid, sessionNo: Number(log?.ID), rows: Number(log?.ROW_COUNT || 0) };
        job.phase = 'done';
        job.status = 'completed';
      } catch (e) {
        job.status = 'failed'; job.error = e.message || String(e);
        console.error(`[${K.route} ${L.path}] generate failed:`, job.error);
      } finally {
        job.finishedAt = new Date().toISOString();
      }
    })();
    res.json({ jobId: id });
  }));
  router.get(`/${K.route}/${L.path}/status/:id`, P_VIEW, asyncHandler(async (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j) return res.status(404).json({ error: 'Unknown job' });
    res.json(j);
  }));
  
  /* ── Summary: what was generated, and does it reconcile with the live plan? ── */
  router.get(`/${K.route}/${L.path}/summary`, P_VIEW, asyncHandler(async (req, res) => {
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    const sc = scopeOf(selFromQuery(req.query), '');
    const W = sc.any ? `WHERE 1 = 1 ${sc.and}` : '';
    const WS = `WHERE 1 = 1 ${sc.and}${s.cond ? ` AND ${s.cond}` : ''}`;
    const live = await sf.queryOne(
      `SELECT COUNT(*) AS ROWS_, SUM(BQ) AS Q, SUM(BV) AS V, MAX(SRC_AT)::VARCHAR AS APPROVED_AT
         FROM (${K.base}) p ${W}`, sc.binds);
    if (!(await srcExists(s))) return res.json({ generated: false, live, src: s.src });
    const b = { ...sc.binds, ...s.binds };
    const [meta, bySrc] = await Promise.all([
      sf.queryOne(`SELECT COUNT(*) AS ROWS_, MAX(GENERATED_AT)::VARCHAR AS GENERATED_AT, MAX_BY(GENERATED_BY, GENERATED_AT) AS GENERATED_BY
                     FROM ${s.table} ${WS}`, b),
      sf.query(`SELECT CONT_SRC, SPLIT_CHECK, COUNT(*) AS ROWS_,
                       COUNT(DISTINCT ST_CD, MAJ_CAT, MONTH_DATE) AS ST_MAJ_M,
                       SUM(${BQC} / SEG_ROWS) AS BASE_Q, SUM(${BVC} / SEG_ROWS) AS BASE_V,
                       SUM(${SQC}) AS SPLIT_Q, SUM(${SVC}) AS SPLIT_V
                  FROM ${s.table} ${WS} GROUP BY 1, 2 ORDER BY 1, 2`, b),
    ]);
    // A Saved / Live source with no rows (Live before any month is approved) reads as not generated.
    res.json({ generated: s.src === 'exec' || Number(meta?.ROWS_ || 0) > 0, live, meta, bySrc, src: s.src });
  }));
  
  /* ── Rows: paged, searchable, column filters, Σ subtotal (page 1) ── */
  const COLS = ['FY', 'MONTH_YEAR', 'ST_CD', 'ST_NM', 'STATE', 'RDC_CD', 'MAJ_CAT', 'DIV_CAT', 'SUB_DIV', 'SSN',
    V, 'CONT_SRC', 'CONT_MONTH', 'CONT_PCT', BQC, BVC, SQC, SVC, 'SPLIT_CHECK'];
  const FILTERABLE = new Set(['FY', 'MONTH_YEAR', 'ST_CD', 'ST_NM', 'STATE', 'RDC_CD', 'MAJ_CAT', 'DIV_CAT', 'SUB_DIV',
    'SSN', V, 'CONT_SRC', 'CONT_MONTH', 'SPLIT_CHECK']);
  const SEARCHABLE = ['ST_CD', 'ST_NM', 'MAJ_CAT', V];
  
  function whereOf(q, skipCol, src = null) {
    const binds = { ...(src?.binds || {}) }; const parts = src?.cond ? [src.cond] : [];
    let f = {};
    try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
    Object.entries(f).forEach(([col, vals], i) => {
      if (col === skipCol || !FILTERABLE.has(col) || !Array.isArray(vals) || !vals.length) return;
      const names = vals.slice(0, 1000).map((v, j) => { binds[`f${i}_${j}`] = String(v); return `@f${i}_${j}`; });
      const hasBlank = vals.some(v => v === '' || v == null);
      parts.push(hasBlank ? `(${sf.q(col)}::VARCHAR IN (${names.join(', ')}) OR ${sf.q(col)} IS NULL)`
                          : `${sf.q(col)}::VARCHAR IN (${names.join(', ')})`);
    });
    const s = String(q.search || '').trim();
    if (s) { binds.s = `%${s}%`; parts.push(`(${SEARCHABLE.map(c => `${sf.q(c)}::VARCHAR ILIKE @s`).join(' OR ')})`); }
    return { where: parts.length ? `WHERE ${parts.join(' AND ')}` : '', binds };
  }
  
  // Default: a store x MAJ's months run down together (Oct, Nov, ...), its segments inside each month.
  function rowsOrderBy(q) {
    const sortCol = COLS.includes(q.sort) ? q.sort : null;
    const dir = String(q.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    return sortCol ? `ORDER BY ${sf.q(sortCol === 'MONTH_YEAR' ? 'MONTH_DATE' : sortCol)} ${dir}, ST_CD, MAJ_CAT, MONTH_DATE, ${V}`
                   : `ORDER BY ST_CD, MAJ_CAT, MONTH_DATE, ${V} NULLS LAST`;
  }
  
  router.get(`/${K.route}/${L.path}`, P_VIEW, asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    if (!(await srcExists(s))) return res.json({ data: [], total: 0, page, limit, totals: null });
    const { where, binds } = whereOf(req.query, null, s);
    const orderBy = rowsOrderBy(req.query);
    const wantTotals = String(req.query.totals || '') === '1';
    const [total, totals, data] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${s.table} ${where}`, binds).then(Number),
      wantTotals
        ? sf.queryOne(`SELECT SUM(${BQC} / SEG_ROWS) AS ${BQC}, SUM(${BVC} / SEG_ROWS) AS ${BVC},
                              SUM(${SQC}) AS ${SQC}, SUM(${SVC}) AS ${SVC}
                         FROM ${s.table} ${where}`, binds).catch(() => null)
        : Promise.resolve(undefined),
      sf.query(`SELECT ${COLS.map(c => sf.q(c)).join(', ')} FROM ${s.table} ${where} ${orderBy}
                LIMIT ${limit} OFFSET ${(page - 1) * limit}`, binds),
    ]);
    res.json({ data, total, page, limit, ...(totals !== undefined ? { totals } : {}) });
  }));
  
  /* ── Export XLSX of the rows grid (user, 25-Nov-2026): every row the grid's filters / search
     match, in its sort, with the columns the user has on screen in their on-screen order
     (?cols=K1,K2,..; default all). Streamed — a sheet continues on "(2)" past 1M rows. */
  const EXPORT_LABEL = {
    FY: 'FY', MONTH_YEAR: 'MONTH', ST_CD: 'STORE', ST_NM: 'STORE NAME', STATE: 'STATE', RDC_CD: 'RDC',
    MAJ_CAT: 'MAJ CAT', DIV_CAT: 'DIV', SUB_DIV: 'SUB DIV', SSN: 'SSN', [V]: L.label,
    CONT_SRC: 'CONT% FROM', CONT_MONTH: 'CONT MONTH', CONT_PCT: 'CONT %',
    // headers as the user's sheet (26-Nov-2026): BGT MAJ SALE QTY / BGT SALE QTY / BGT MAJ SALE VAL / BGT SALE VAL
    [BQC]: K.labels.bq, [SQC]: K.labels.q, [BVC]: K.labels.bv, [SVC]: K.labels.v,   // disp: BGT MAJ DISP QTY / BGT DISP QTY / ...
    SPLIT_CHECK: 'CHECK',
  };
  const EXPORT_NUM = new Set(['CONT_PCT', BQC, SQC, BVC, SVC]);
  router.get(`/${K.route}/${L.path}/export`, P_VIEW, asyncHandler(async (req, res) => {
    const asked = String(req.query.cols || '').split(',').map(x => x.trim()).filter(c => COLS.includes(c));
    const cols = asked.length ? [...new Set(asked)] : COLS;
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    const { where, binds } = whereOf(req.query, null, s);
    const day = new Date().toISOString().slice(0, 10);
    const tag = s.src === 'exec' ? '' : `_${s.src.toUpperCase()}`;
    await streamTableXlsx(res, {
      sql: `SELECT ${cols.map(c => sf.q(c)).join(', ')} FROM ${s.table} ${where} ${rowsOrderBy(req.query)}`,
      binds,
      headers: cols.map(c => EXPORT_LABEL[c] || c),
      mapRow: r => cols.map(c => {
        const v = r[c];
        if (c === V && (v == null || v === '')) return '(not split)';
        if (v == null || v === '') return null;
        if (EXPORT_NUM.has(c)) { const n = Number(v); return c === 'CONT_PCT' ? n * 100 : n; }   // CONT % as 15.00, not 0.15
        return v;
      }),
      sheetName: L.label,
      filename: `${K.file}_${L.key}${tag}_${day}.xlsx`,
    });
  }));
  
  /* ── Pivot (user, 25-Nov-2026) — the TRF & Purchase Saved Plans pivot, same contract as
     transferInMonth.js /long/:table/pivot so components/MtfPivotView draws it unchanged:
       ?groupCols=ST_CD,MAJ_CAT  ?measures=SEG_Q,MAJ_Q  ?monthIds=202610,202611  ?colFilters={col:[..]}
       -> { rows: [{ <dims>, M<id>__<measure>, TOTAL__<measure> }], total, totals, months }
     Measures are additive at ANY grouping:
       SEG_Q / SEG_V  the split figure; a month with no share counts its whole MAJ figure, so a
                      column still adds up to the live plan
       MAJ_Q / MAJ_V  the Store x MAJ figure counted ONCE (BASE / SEG_ROWS on each segment row) */
  const PIV_DIMS = {
    ST_CD: 'STORE', ST_NM: 'STORE NAME', STATE: 'STATE', RDC_CD: 'RDC', MAJ_CAT: 'MAJ CAT',
    DIV_CAT: 'DIV', SUB_DIV: 'SUB DIV', SSN: 'SSN', [V]: L.label, CONT_SRC: 'CONT% FROM', SPLIT_CHECK: 'CHECK',
  };
  const PIV_METS = {
    SEG_Q: { label: K.labels.q, expr: `IFF(CONT_SRC = 'NONE', ${BQC}, ${SQC})` },
    SEG_V: { label: K.labels.v, expr: `IFF(CONT_SRC = 'NONE', ${BVC}, ${SVC})` },
    MAJ_Q: { label: K.labels.bq, expr: `${BQC} / SEG_ROWS` },
    MAJ_V: { label: K.labels.bv, expr: `${BVC} / SEG_ROWS` },
  };
  const PIV_SRC = s => `(SELECT t.*, TO_NUMBER(TO_CHAR(t.MONTH_DATE, 'YYYYMM')) AS MONTH_ID FROM ${s.table} t${s.cond ? ` WHERE ${s.cond}` : ''})`;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthLabel = mid => `${MON[(mid % 100) - 1]}-${Math.floor(mid / 100)}`;
  
  // {col:[values]} on pivot dims only — anything else (e.g. a Detail-grid MONTH filter) is ignored
  function pivFilters(json, binds, skip) {
    let f = {};
    try { f = json ? JSON.parse(json) : {}; } catch { f = {}; }
    const out = [];
    Object.entries(f).forEach(([col, vals], i) => {
      if (col === skip || !PIV_DIMS[col] || !Array.isArray(vals) || !vals.length) return;
      const names = vals.slice(0, 1000).map((v, j) => { binds[`pf${i}_${j}`] = String(v); return `@pf${i}_${j}`; });
      const blank = vals.some(v => v === '' || v == null);
      out.push(blank ? `(${sf.q(col)}::VARCHAR IN (${names.join(', ')}) OR ${sf.q(col)} IS NULL)`
                     : `${sf.q(col)}::VARCHAR IN (${names.join(', ')})`);
    });
    return out;
  }
  
  function buildPivot(q) {
    const s = srcOf(q);
    if (s.error) return { error: s.error };
    const dims = [...new Set(String(q.groupCols || '').split(',').map(x => x.trim()).filter(Boolean))];
    if (!dims.length || dims.some(d => !PIV_DIMS[d])) return { error: dims.length ? 'Not groupable.' : 'Pick at least one row column.' };
    const mets = [...new Set(String(q.measures || '').split(',').map(x => x.trim()).filter(Boolean))];
    if (!mets.length || mets.some(m => !PIV_METS[m])) return { error: mets.length ? 'Not a measure.' : 'Pick at least one value.' };
    const months = [...new Set(String(q.monthIds || '').split(',').map(x => parseInt(x, 10))
      .filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))].sort((x, y) => x - y);
    if (!months.length) return { error: 'Pick at least one month.' };
    if (months.length > 36) return { error: 'Pick 36 months or fewer.' };
    const binds = { ...s.binds };
    const where = `WHERE "MONTH_ID" IN (${months.join(', ')})${pivFilters(q.colFilters, binds).map(x => ` AND ${x}`).join('')}`;
    const cells = [
      ...months.flatMap(mid => mets.map(m => `SUM(IFF("MONTH_ID" = ${mid}, ${PIV_METS[m].expr}, NULL)) AS ${sf.q(`M${mid}__${m}`)}`)),
      ...mets.map(m => `SUM(${PIV_METS[m].expr}) AS ${sf.q(`TOTAL__${m}`)}`),
    ];
    const cellKeys = new Set([...months.map(mid => `M${mid}`), 'TOTAL'].flatMap(p => mets.map(m => `${p}__${m}`)));
    const sortBy = String(q.sortBy || '');
    const dir = String(q.sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const tie = dims.map(d => `${sf.q(d)} ASC NULLS LAST`);
    const orderBy = (dims.includes(sortBy) || cellKeys.has(sortBy)) ? [`${sf.q(sortBy)} ${dir} NULLS LAST`, ...tie].join(', ') : tie.join(', ');
    const body = `SELECT ${[...dims.map(d => sf.q(d)), ...cells].join(', ')} FROM ${PIV_SRC(s)} ${where}
                   GROUP BY ${dims.map(d => sf.q(d)).join(', ')} ORDER BY ${orderBy}`;
    return { dims, mets, months, binds, body, totalsSql: `SELECT ${cells.join(', ')} FROM ${PIV_SRC(s)} ${where}`, src: s.src };
  }
  
  router.get(`/${K.route}/${L.path}/pivot-meta`, P_VIEW, asyncHandler(async (req, res) => {
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    const rows = (await srcExists(s))
      ? await sf.query(`SELECT DISTINCT TO_NUMBER(TO_CHAR(MONTH_DATE, 'YYYYMM')) AS MID FROM ${s.table}
                         ${s.cond ? `WHERE ${s.cond}` : ''} ORDER BY MID`, s.binds)
      : [];
    res.json({
      dims: Object.entries(PIV_DIMS).map(([key, label]) => ({ key, label })),
      measures: Object.entries(PIV_METS).map(([key, m]) => ({ key, label: m.label })),
      months: rows.map(r => Number(r.MID)).map(mid => ({ monthId: mid, label: monthLabel(mid) })),
    });
  }));
  
  router.get(`/${K.route}/${L.path}/pivot`, P_VIEW, asyncHandler(async (req, res) => {
    const b = buildPivot(req.query);
    if (b.error) return res.status(400).json({ error: b.error });
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(1000, Math.max(1, parseInt(req.query.pageSize, 10) || 100));
    const [rows, tot] = await Promise.all([
      sf.query(`${b.body.replace(/^SELECT /, 'SELECT COUNT(*) OVER () AS "_TOTAL_ROWS", ')}
                LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, b.binds),
      sf.query(b.totalsSql, b.binds),
    ]);
    res.json({
      rows: rows.map(r => { const o = { ...r }; delete o._TOTAL_ROWS; return o; }),
      total: rows.length ? Number(rows[0]._TOTAL_ROWS) : 0, page, pageSize, totals: tot[0] || null,
      dims: b.dims, measures: b.mets,
      months: b.months.map(mid => ({ key: `M${mid}`, monthId: mid, label: monthLabel(mid) })),
    });
  }));
  
  // Export XLSX of the pivot as set up on screen (rows, values, months, filters, sort).
  router.get(`/${K.route}/${L.path}/pivot-export`, P_VIEW, asyncHandler(async (req, res) => {
    const b = buildPivot(req.query);
    if (b.error) return res.status(400).json({ error: b.error });
    const periods = [...b.months.map(mid => `M${mid}`), 'TOTAL'];
    await streamPivotXlsx(res, {
      sql: b.body, binds: b.binds,
      dimKeys: b.dims, metricKeys: b.mets, periods,
      periodLabel: p => (p === 'TOTAL' ? 'Total' : monthLabel(Number(p.slice(1)))),
      labelOf: k => PIV_DIMS[k] || PIV_METS[k]?.label || String(k).replace(/_/g, ' '),
      sheetName: 'Pivot',
      filename: `${K.file}_${L.key}${b.src === 'exec' ? '' : `_${b.src.toUpperCase()}`}_PIVOT_${b.dims.join('-')}.xlsx`,
    });
  }));
  
  // A pivot header's filter list: one row column's values under the other filters.
  router.get(`/${K.route}/${L.path}/pivot-distinct`, P_VIEW, asyncHandler(async (req, res) => {
    const col = String(req.query.col || '');
    if (!PIV_DIMS[col]) return res.status(400).json({ error: `Bad column: ${col}` });
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    const binds = { ...s.binds };
    const wh = pivFilters(req.query.colFilters, binds, col);
    if (s.cond) wh.push(s.cond);
    const rows = await sf.query(
      `SELECT DISTINCT ${sf.q(col)}::VARCHAR AS V FROM ${s.table}
        WHERE ${sf.q(col)} IS NOT NULL${wh.map(x => ` AND ${x}`).join('')} ORDER BY V LIMIT 2000`, binds);
    res.json(rows.map(r => r.V));
  }));
  
  /* Values for the Store / MAJ CAT / State dropdowns, from the LIVE plan, cascading: each list
     holds only what the OTHER two picks leave. Stores come with their names. */
  router.get(`/${K.route}/${L.path}/options`, P_VIEW, asyncHandler(async (req, res) => {
    const key = Object.keys(SCOPE_COLS).find(k => k === req.query.of);
    if (!key) return res.status(400).json({ error: 'of must be stores | majCats | states | months' });
    const col = SCOPE_COLS[key];
    const sel = selFromQuery(req.query); delete sel[key];
    /* Month-Year (user, 26-Nov-2026): the months of this level's RDC Grid Cont% table
       (${L.rdcCont}: FIRST_MONTH_DATE + slot of each non-empty M0..M11), shown as Month-Year only
       ("Nov-2026"). Generate still rejects a picked month that is not Live in the Monthly Sale Plan. */
    if (key === 'months') {
      const rows = await sf.query(`${contMonthsSql()} ORDER BY D`);
      return res.json({ values: rows.map(r => ({ value: String(r.V), label: String(r.V) })) });   // just 'Nov-2026' (user, 26-Nov-2026)
    }
    const sc = scopeOf(sel, '');
    const label = key === 'stores' ? ', MAX(ST_NM) AS L' : '';
    const rows = await sf.query(
      `SELECT ${col} AS V${label} FROM (${K.base}) p
        WHERE ${col} IS NOT NULL ${sc.and} GROUP BY 1
        ORDER BY ${key === 'months' ? "MIN(TO_DATE(MONTH_YEAR, 'MON-YYYY'))" : '1'} LIMIT 5000`, sc.binds);
    res.json({ values: rows.map(r => ({ value: String(r.V), label: r.L ? `${r.V} — ${r.L}` : String(r.V) })) });
  }));
  
  router.get(`/${K.route}/${L.path}/distinct`, P_VIEW, asyncHandler(async (req, res) => {
    const col = req.query.col;
    if (!FILTERABLE.has(col)) return res.status(400).json({ error: `Bad column: ${col}` });
    const s = srcOf(req.query);
    if (s.error) return res.status(400).json({ error: s.error });
    if (!(await srcExists(s))) return res.json({ values: [] });
    const { where, binds } = whereOf(req.query, col, s);   // cascading: the OTHER filters apply
    const order = col === 'MONTH_YEAR' ? 'ORDER BY MIN(MONTH_DATE)' : 'ORDER BY 1';
    const rows = await sf.query(
      `SELECT ${sf.q(col)}::VARCHAR AS V FROM ${s.table} ${where} GROUP BY 1 ${order} LIMIT 2000`, binds);
    res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))) });
  }));
  
  /* ============================================================================
     SAVE → APPROVE → LIVE (user, 25-Nov-2026) — the Monthly Sale Plan's flow, per grid level
     ----------------------------------------------------------------------------
       1. Execution  Generate rebuilds the working table GLD_MONTH_PLAN_GRID_RNG_SEG (above).
       2. Save       POST /grid-sale/rng-seg/save { months:[YYYYMM], note } copies the picked
                     months of the working table into GLD_MONTH_PLAN_GRID_RNG_SEG_SAVED under a
                     new GRID_SESSION_ID, listed in AKS_OPS.GRID_PLAN_SAVE_LOG (ID = "#n").
       3. Approve    POST /grid-sale/rng-seg/approval { gsid, months, note, confirm } copies
                     those months of the session into GLD_MONTH_PLAN_GRID_RNG_SEG_LIVE —
                     approving a month again REPLACES its rows (DELETE + INSERT, one
                     transaction), un-approving removes them. AKS_OPS.GRID_PLAN_APPROVAL says
                     which session each (LEVEL, MONTH_ID) is live from.
       4. History    every approve / un-approve / session delete goes to
                     AKS_OPS.GRID_PLAN_APPROVAL_LOG, read by the Approval history drawer.
  
     LEVEL ('RNG_SEG' today) is on the log, approval and journal so the next grid levels
     (FAB MVGR-1 … VND) share them; each level keeps its own _SAVED / _LIVE tables.
  
     MAJ CHANGED (user: warn, allow override). The breakdown is the live MAJ plan split, and
     every row keeps MAJ_APPROVED_AT — when its Store × MAJ month was approved. If that month
     of the MAJ plan has been re-approved (or un-approved) since, the session's split is out
     of date for it. Approve answers 409 with those months unless { confirm: true }, and the
     approval + journal record that it was approved over the warning.
     Tables are created on first use (same DDL as db-scripts/585), so deploy order does not matter.
     ========================================================================== */
  const OPS = sf.SCHEMA.OPS;
  const LEVEL = K.level(L);   // sale: RNG_SEG ... / disp: DISP_RNG_SEG ...
  const T_SAVED = `${GLD}.${OUT}_SAVED`;
  const T_LIVE  = `${GLD}.${OUT}_LIVE`;
  const T_LOG   = `${OPS}.GRID_PLAN_SAVE_LOG`;
  const T_APPR  = `${OPS}.GRID_PLAN_APPROVAL`;
  const T_JRNL  = `${OPS}.GRID_PLAN_APPROVAL_LOG`;
  const APPR_PERM = 'aks_pm_saved:approve';             // same people as the Month Plan approval (user)
  const P_APPR = requirePermission(APPR_PERM);
  const MID_OF = col => `TO_NUMBER(TO_CHAR(${col}, 'YYYYMM'))`;
  const toMids = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(','))
    .map(x => parseInt(x, 10)).filter(n => n >= 190001 && n <= 299912 && n % 100 >= 1 && n % 100 <= 12))].sort((a, b) => a - b);
  const fyOfMid = mid => { const y = Math.floor(mid / 100), m = mid % 100; const y0 = m >= 4 ? y : y - 1; return `${y0}-${String((y0 + 1) % 100).padStart(2, '0')}`; };
  const isoNtz = v => (v == null ? null : String(v).replace(' ', 'T'));
  const hasPerm = (req, p) => !!req.user?.permissions?.includes(p);
  
  /* Which table a read uses: ?src=exec (default, the newest session) | saved&gsid= | live */
  function srcOf(q) {
    const src = String(q.src || 'exec');
    if (src === 'saved') {
      const gsid = String(q.gsid || '').trim();
      if (!gsid) return { error: 'gsid (saved session) required' };
      return { src, table: T_SAVED, cond: 'GRID_SESSION_ID = @gsid', binds: { gsid } };
    }
    if (src === 'live') return { src, table: T_LIVE, cond: '', binds: {} };
    /* Execution = the newest saved session of this level (user, 26-Nov-2026 - there is no working
       table), showing the rows its Execute computed: every row of one Execute shares its GENERATED_AT,
       carried rows keep their older one. ?all=1 shows the whole newest session. */
    const latest = `(SELECT SESSION_ID FROM ${T_LOG} WHERE LEVEL = @lvl ORDER BY ID DESC LIMIT 1)`;
    if (String(q.all || '') === '1') return { src: 'exec', table: T_SAVED, cond: `GRID_SESSION_ID = ${latest}`, binds: { lvl: LEVEL } };
    return { src: 'exec', table: T_SAVED, binds: { lvl: LEVEL },
      cond: `GRID_SESSION_ID = ${latest} AND GENERATED_AT = (SELECT MAX(GENERATED_AT) FROM ${T_SAVED} WHERE GRID_SESSION_ID = ${latest})` };
  }
  const _exists = new Map();   // table -> true once seen (a table here is never dropped by the app)
  async function srcExists(s) {
    if (_exists.get(s.table)) return true;
    const [, schema, name] = s.table.split('.');
    const ok = await sf.tableExists(schema, name);
    if (ok) _exists.set(s.table, true);
    return ok;
  }
  
  // A column type as DDL, from INFORMATION_SCHEMA.COLUMNS
  function ddlType(c) {
    const t = String(c.DATA_TYPE).toUpperCase();
    if (t === 'TEXT') return c.CHARACTER_MAXIMUM_LENGTH ? `VARCHAR(${c.CHARACTER_MAXIMUM_LENGTH})` : 'VARCHAR';
    if (t === 'NUMBER') return `NUMBER(${c.NUMERIC_PRECISION ?? 38},${c.NUMERIC_SCALE ?? 0})`;
    return t;
  }
  // Add to `to` any column of `from` it lacks, so a column the Generate gains later is kept.
  async function syncCols(from, to) {
    const [, fs, ft] = from.split('.'); const [, ts, tt] = to.split('.');
    const have = new Set((await sf.columnsOf(ts, tt)).map(c => c.COLUMN_NAME));
    for (const c of await sf.columnsOf(fs, ft)) {
      if (!have.has(c.COLUMN_NAME)) await sf.query(`ALTER TABLE ${to} ADD COLUMN IF NOT EXISTS ${sf.q(c.COLUMN_NAME)} ${ddlType(c)}`);
    }
  }
  async function commonCols(a, b, skip = []) {
    const [, as, at] = a.split('.'); const [, bs, bt] = b.split('.');
    const bset = new Set((await sf.columnsOf(bs, bt)).map(c => c.COLUMN_NAME));
    return (await sf.columnsOf(as, at)).map(c => c.COLUMN_NAME).filter(c => bset.has(c) && !skip.includes(c));
  }
  
  const WIDE = { GENERATED_BY: 120, GRID_LEVEL: 30, CONT_SRC: 20, SPLIT_CHECK: 20, CONT_MONTH: 20 };
  async function widenCols(table) {
    const [, schema, name] = table.split('.');
    for (const c of await sf.columnsOf(schema, name)) {
      const want = WIDE[c.COLUMN_NAME];
      if (want && String(c.DATA_TYPE).toUpperCase() === 'TEXT' && Number(c.CHARACTER_MAXIMUM_LENGTH) < want) {
        await sf.query(`ALTER TABLE ${table} ALTER COLUMN ${sf.q(c.COLUMN_NAME)} SET DATA TYPE VARCHAR(${want})`);
      }
    }
  }
  let _ready = 0;   // time of the last successful ensure
  async function ensureTables() {
    if (Date.now() - _ready < 10 * 60 * 1000) return;
    await sf.query(`CREATE TABLE IF NOT EXISTS ${T_LOG} (
      ID NUMBER IDENTITY(1,1), SESSION_ID VARCHAR(60) NOT NULL, LEVEL VARCHAR(20) NOT NULL,
      MONTHS VARCHAR(400), ROW_COUNT NUMBER(19,0), NOTE VARCHAR(500),
      SAVED_BY VARCHAR(120), SAVED_AT TIMESTAMP_NTZ, GENERATED_AT TIMESTAMP_NTZ, GENERATED_BY VARCHAR(120),
      MONTH_INFO VARIANT)
      COMMENT = 'Grid Sale Plan saved sessions (one per Save, per LEVEL). MONTH_INFO = per month rows / not-split / MAJ approval it was split from. db-scripts/585.'`);
    await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
      LEVEL VARCHAR(20) NOT NULL, MONTH_ID NUMBER(6,0) NOT NULL, SESSION_ID VARCHAR(60) NOT NULL,
      NOTE VARCHAR(500), APPROVED_BY VARCHAR(120), APPROVED_AT TIMESTAMP_NTZ,
      MAJ_CHANGED BOOLEAN, MAJ_APPROVED_MIN TIMESTAMP_TZ, MAJ_APPROVED_MAX TIMESTAMP_TZ, LIVE_ROWS NUMBER(19,0),
      SRC_LOG_ID NUMBER(19,0), SRC_SAVED_AT TIMESTAMP_NTZ, SRC_SAVED_BY VARCHAR(120), SRC_ROW_COUNT NUMBER(19,0),
      SRC_DELETED_AT TIMESTAMP_NTZ, SRC_DELETED_BY VARCHAR(120))
      COMMENT = 'Grid Sale Plan: which saved session is LIVE for one (LEVEL, MONTH_ID). One row per pair; approving again replaces it. db-scripts/585.'`);
    await sf.query(`CREATE TABLE IF NOT EXISTS ${T_JRNL} (
      LOG_ID NUMBER IDENTITY(1,1), ACTION VARCHAR(20) NOT NULL, LEVEL VARCHAR(20) NOT NULL, MONTH_ID NUMBER(6,0) NOT NULL,
      SESSION_ID VARCHAR(60), SESSION_NO NUMBER(19,0), PREV_SESSION_ID VARCHAR(60), PREV_SESSION_NO NUMBER(19,0),
      NOTE VARCHAR(1000), BY_USER VARCHAR(120), AT TIMESTAMP_NTZ)
      COMMENT = 'Grid Sale Plan approval journal: APPROVE / UNAPPROVE / DELETE_SESSION per (LEVEL, MONTH_ID), IST. db-scripts/585.'`);
    // _SAVED holds every Execute as a session (no working table, 26-Nov-2026); first use creates it empty
    // in the breakdown's own shape, then _LIVE like it.
    if (!(await sf.tableExists(GLD, `${OUT}_SAVED`))) {
      await sf.query(`CREATE TABLE IF NOT EXISTS ${T_SAVED} CLUSTER BY (GRID_SESSION_ID, MONTH_DATE) AS
        ${buildSelect('AND 1 = 0', ', NULL::VARCHAR(60) AS GRID_SESSION_ID')}`, { by: '' }, { timeout: 600 });
    }
    await sf.query(`ALTER TABLE ${T_SAVED} ADD COLUMN IF NOT EXISTS GRID_SESSION_ID VARCHAR(60)`);
    await sf.query(`CREATE TABLE IF NOT EXISTS ${T_LIVE} LIKE ${T_SAVED}`);
    await syncCols(T_SAVED, T_LIVE);
    await sf.query(`ALTER TABLE ${T_LIVE} ADD COLUMN IF NOT EXISTS APPROVED_BY VARCHAR(120)`);
    await sf.query(`ALTER TABLE ${T_LIVE} ADD COLUMN IF NOT EXISTS APPROVED_AT TIMESTAMP_NTZ`);
    for (const t of [T_SAVED, T_LIVE]) await widenCols(t);
    _ready = Date.now();
  }
  
  /* Months of a session whose MAJ plan moved since it was generated:
     [{ SESSION_ID, MID, REASON }] — REASON null = still current. */
  async function majChanges(gsid = null) {
    const rows = await sf.query(`
      WITH s AS (
        SELECT l.SESSION_ID, f.value:m::NUMBER AS MID,
               TRY_TO_TIMESTAMP_TZ(f.value:maj_min::VARCHAR) AS MN, TRY_TO_TIMESTAMP_TZ(f.value:maj_max::VARCHAR) AS MX
          FROM ${T_LOG} l, LATERAL FLATTEN(input => l.MONTH_INFO) f
         WHERE l.LEVEL = @lvl ${gsid ? 'AND l.SESSION_ID = @gsid' : ''}),
      m AS (${K.stamp})
      SELECT s.SESSION_ID, s.MID,
             CASE WHEN m.MID IS NULL THEN '${K.gone}'
                  WHEN s.MN IS NULL THEN NULL
                  WHEN s.MN <> m.A_MIN OR s.MX <> m.A_MAX
                    THEN '${K.moved}' || TO_VARCHAR(CONVERT_TIMEZONE('Asia/Kolkata', m.A_MAX), 'DD-Mon HH24:MI')
                         || ' — after this breakdown was generated'
             END AS REASON
        FROM s LEFT JOIN m ON m.MID = s.MID`, { lvl: LEVEL, ...(gsid ? { gsid } : {}) });
    return rows.map(r => ({ SESSION_ID: r.SESSION_ID, MID: Number(r.MID), REASON: r.REASON || null }));
  }
  
  /* ── 2. Session log ── one row per Execute (its session), from the rows just inserted into _SAVED.
     There is no manual Save any more (26-Nov-2026): Execute itself writes the session. */
  const LOG_SQL = `INSERT INTO ${T_LOG} (SESSION_ID, LEVEL, MONTHS, ROW_COUNT, NOTE, SAVED_BY, SAVED_AT, GENERATED_AT, GENERATED_BY, MONTH_INFO)
        SELECT @gsid, @lvl, LISTAGG(MID, ',') WITHIN GROUP (ORDER BY MID), SUM(N), @note, @by, ${NOW_IST}, MAX(G), MAX_BY(GB, G),
               ARRAY_AGG(OBJECT_CONSTRUCT('m', MID, 'rows', N, 'not_split', NS,
                 'maj_min', MN::VARCHAR, 'maj_max', MX::VARCHAR, 'gen_at', G::VARCHAR)) WITHIN GROUP (ORDER BY MID)
          FROM (SELECT ${MID_OF('MONTH_DATE')} AS MID, COUNT(*) AS N, COUNT_IF(SPLIT_CHECK <> 'OK') AS NS,
                       MIN(MAJ_APPROVED_AT) AS MN, MAX(MAJ_APPROVED_AT) AS MX,
                       MAX(GENERATED_AT) AS G, MAX_BY(GENERATED_BY, GENERATED_AT) AS GB
                  FROM ${T_SAVED} WHERE GRID_SESSION_ID = @gsid GROUP BY 1)`;

  /* ── Saved sessions list (newest first), each month with its approval + MAJ-changed flag ── */
  router.get(`/${K.route}/${L.path}/sessions`, P_VIEW, asyncHandler(async (req, res) => {
    await ensureTables();
    const [logs, appr, changes] = await Promise.all([
      sf.query(`SELECT ID, SESSION_ID, MONTHS, ROW_COUNT, NOTE, SAVED_BY, SAVED_AT::VARCHAR AS SAVED_AT,
                       GENERATED_AT::VARCHAR AS GENERATED_AT, GENERATED_BY, MONTH_INFO
                  FROM ${T_LOG} WHERE LEVEL = @lvl ORDER BY ID DESC`, { lvl: LEVEL }),
      sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${T_APPR} WHERE LEVEL = @lvl`, { lvl: LEVEL }),
      majChanges(),
    ]);
    const liveFrom = new Map(appr.map(a => [Number(a.MONTH_ID), a.SESSION_ID]));
    const chg = new Map(changes.map(c => [`${c.SESSION_ID}|${c.MID}`, c.REASON]));
    const sessions = logs.map(l => {
      let info = l.MONTH_INFO;
      if (typeof info === 'string') { try { info = JSON.parse(info); } catch { info = []; } }
      const months = (info || []).map(x => {
        const mid = Number(x.m);
        return { monthId: mid, label: monthLabel(mid), rows: Number(x.rows || 0), notSplit: Number(x.not_split || 0),
                 majChanged: chg.get(`${l.SESSION_ID}|${mid}`) || null,
                 liveFromThis: liveFrom.get(mid) === l.SESSION_ID, liveFrom: liveFrom.get(mid) || null };
      });
      return { ID: Number(l.ID), SESSION_ID: l.SESSION_ID, ROW_COUNT: Number(l.ROW_COUNT || 0), NOTE: l.NOTE,
               SAVED_BY: l.SAVED_BY, SAVED_AT: isoNtz(l.SAVED_AT), GENERATED_AT: isoNtz(l.GENERATED_AT),
               GENERATED_BY: l.GENERATED_BY, months, approvedN: months.filter(m => m.liveFromThis).length };
    });
    res.json({ sessions, canApprove: hasPerm(req, APPR_PERM) });
  }));
  
  /* ── Current approval per month (Live month strip / Saved chips) ── */
  async function currentApproval() {
    const rows = await sf.query(`
      SELECT a.MONTH_ID, a.SESSION_ID, a.NOTE, a.APPROVED_BY, a.APPROVED_AT::VARCHAR AS APPROVED_AT, a.MAJ_CHANGED,
             a.LIVE_ROWS, COALESCE(l.ID, a.SRC_LOG_ID) AS SESSION_NO,
             COALESCE(l.SAVED_AT, a.SRC_SAVED_AT)::VARCHAR AS SESSION_SAVED_AT, COALESCE(l.SAVED_BY, a.SRC_SAVED_BY) AS SESSION_SAVED_BY,
             a.SRC_DELETED_AT::VARCHAR AS SRC_DELETED_AT, a.SRC_DELETED_BY,
             IFF(l.SESSION_ID IS NULL, TRUE, FALSE) AS SESSION_MISSING,
             CASE WHEN m.MID IS NULL THEN '${K.gone}'
                  WHEN a.MAJ_APPROVED_MIN IS NULL THEN NULL
                  WHEN a.MAJ_APPROVED_MIN <> m.A_MIN OR a.MAJ_APPROVED_MAX <> m.A_MAX
                    THEN '${K.moved}' || TO_VARCHAR(CONVERT_TIMEZONE('Asia/Kolkata', m.A_MAX), 'DD-Mon HH24:MI') || ' — after this month went live'
             END AS MAJ_CHANGED_NOW
        FROM ${T_APPR} a
        LEFT JOIN ${T_LOG} l ON l.SESSION_ID = a.SESSION_ID
        LEFT JOIN (${K.stamp}) m ON m.MID = a.MONTH_ID
       WHERE a.LEVEL = @lvl ORDER BY a.MONTH_ID`, { lvl: LEVEL });
    return rows.map(r => {
      const mid = Number(r.MONTH_ID);
      return { MONTH_ID: mid, label: monthLabel(mid), FY: fyOfMid(mid), FY_MONTH: mid % 100,
               SESSION_ID: r.SESSION_ID, SESSION_NO: r.SESSION_NO == null ? null : Number(r.SESSION_NO), NOTE: r.NOTE,
               APPROVED_BY: r.APPROVED_BY, APPROVED_AT: isoNtz(r.APPROVED_AT),
               SESSION_SAVED_AT: isoNtz(r.SESSION_SAVED_AT), SESSION_SAVED_BY: r.SESSION_SAVED_BY,
               SRC_DELETED_AT: isoNtz(r.SRC_DELETED_AT), SRC_DELETED_BY: r.SRC_DELETED_BY,
               SESSION_MISSING: r.SESSION_MISSING === true || String(r.SESSION_MISSING).toLowerCase() === 'true',
               HAS_ROWS: Number(r.LIVE_ROWS || 0) > 0, LIVE_ROWS: Number(r.LIVE_ROWS || 0),
               APPROVED_OVER_WARNING: r.MAJ_CHANGED === true || String(r.MAJ_CHANGED).toLowerCase() === 'true',
               MAJ_CHANGED_NOW: r.MAJ_CHANGED_NOW || null };
    });
  }
  router.get(`/${K.route}/${L.path}/approval`, P_VIEW, asyncHandler(async (req, res) => {
    await ensureTables();
    res.json({ approval: await currentApproval(), canApprove: hasPerm(req, APPR_PERM) });
  }));
  
  /* ── 3. Approve months of a session into Live ── */
  router.post(`/${K.route}/${L.path}/approval`, P_APPR, asyncHandler(async (req, res) => {
    await ensureTables();
    const gsid = String(req.body?.gsid || '').trim();
    const months = toMids(req.body?.months);
    const note = String(req.body?.note || '').slice(0, 500) || null;
    const by = actor(req);
    if (!gsid) return res.status(400).json({ error: 'gsid required' });
    if (!months.length) return res.status(400).json({ error: 'Pick at least one month.' });
    const log = await sf.queryOne(`SELECT ID, MONTHS FROM ${T_LOG} WHERE SESSION_ID = @gsid AND LEVEL = @lvl`, { gsid, lvl: LEVEL });
    if (!log) return res.status(404).json({ error: 'Saved session not found' });
    const owned = new Set(toMids(log.MONTHS));
    const alien = months.filter(m => !owned.has(m));
    if (alien.length) return res.status(400).json({ error: `Session #${log.ID} does not hold ${alien.map(monthLabel).join(', ')}.` });
  
    const changed = (await majChanges(gsid)).filter(c => c.REASON && months.includes(c.MID));
    if (changed.length && req.body?.confirm !== true) {
      return res.status(409).json({
        error: `The ${K.key === 'disp' ? 'MAJ disp (Store BGT Fix)' : 'MAJ plan'} changed after this breakdown was generated for ${changed.map(c => monthLabel(c.MID)).join(', ')}.`,
        majChanged: changed.map(c => ({ monthId: c.MID, label: monthLabel(c.MID), reason: c.REASON })),
      });
    }
    const warned = new Set(changed.map(c => c.MID));
    const prior = new Map((await sf.query(`
        SELECT a.MONTH_ID, a.SESSION_ID, COALESCE(l.ID, a.SRC_LOG_ID) AS NO FROM ${T_APPR} a
          LEFT JOIN ${T_LOG} l ON l.SESSION_ID = a.SESSION_ID
         WHERE a.LEVEL = @lvl AND a.MONTH_ID IN (${months.join(',')})`, { lvl: LEVEL }))
      .map(r => [Number(r.MONTH_ID), { sid: r.SESSION_ID, no: r.NO == null ? null : Number(r.NO) }]));
  
    const copy = await commonCols(T_SAVED, T_LIVE, ['APPROVED_BY', 'APPROVED_AT']);
    const list = copy.map(c => sf.q(c)).join(', ');
    const inM = months.join(',');
    const binds = { gsid, lvl: LEVEL, by, note };
    const copied = await sf.transaction(async (run) => {
      await run(`DELETE FROM ${T_LIVE} WHERE ${MID_OF('MONTH_DATE')} IN (${inM})`);
      await run(`INSERT INTO ${T_LIVE} (${list}, APPROVED_BY, APPROVED_AT)
                 SELECT ${list}, @by, ${NOW_IST} FROM ${T_SAVED}
                  WHERE GRID_SESSION_ID = @gsid AND ${MID_OF('MONTH_DATE')} IN (${inM})`, { gsid, by });
      await run(`MERGE INTO ${T_APPR} t
        USING (SELECT f.value:m::NUMBER AS MID, f.value:rows::NUMBER AS N,
                      TRY_TO_TIMESTAMP_TZ(f.value:maj_min::VARCHAR) AS MN, TRY_TO_TIMESTAMP_TZ(f.value:maj_max::VARCHAR) AS MX,
                      l.ID, l.SAVED_AT, l.SAVED_BY, l.ROW_COUNT
                 FROM ${T_LOG} l, LATERAL FLATTEN(input => l.MONTH_INFO) f
                WHERE l.SESSION_ID = @gsid AND f.value:m::NUMBER IN (${inM})) s
           ON t.LEVEL = @lvl AND t.MONTH_ID = s.MID
        WHEN MATCHED THEN UPDATE SET
          t.SESSION_ID = @gsid, t.NOTE = @note, t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST},
          t.MAJ_CHANGED = s.MID IN (${[...warned, 0].join(',')}), t.MAJ_APPROVED_MIN = s.MN, t.MAJ_APPROVED_MAX = s.MX, t.LIVE_ROWS = s.N,
          t.SRC_LOG_ID = s.ID, t.SRC_SAVED_AT = s.SAVED_AT, t.SRC_SAVED_BY = s.SAVED_BY, t.SRC_ROW_COUNT = s.ROW_COUNT,
          t.SRC_DELETED_AT = NULL, t.SRC_DELETED_BY = NULL
        WHEN NOT MATCHED THEN INSERT (LEVEL, MONTH_ID, SESSION_ID, NOTE, APPROVED_BY, APPROVED_AT, MAJ_CHANGED,
            MAJ_APPROVED_MIN, MAJ_APPROVED_MAX, LIVE_ROWS, SRC_LOG_ID, SRC_SAVED_AT, SRC_SAVED_BY, SRC_ROW_COUNT)
          VALUES (@lvl, s.MID, @gsid, @note, @by, ${NOW_IST}, s.MID IN (${[...warned, 0].join(',')}),
            s.MN, s.MX, s.N, s.ID, s.SAVED_AT, s.SAVED_BY, s.ROW_COUNT)`, binds);
      // journal: one row per month
      const jb = { lvl: LEVEL, gsid, no: Number(log.ID), by };
      const vals = months.map((m, i) => {
        const p = prior.get(m);
        const parts = [];
        if (warned.has(m)) parts.push(`approved although ${changed.find(c => c.MID === m).REASON}`);
        if (note) parts.push(note);
        jb[`ps${i}`] = p?.sid || null; jb[`pn${i}`] = p?.no ?? null; jb[`nt${i}`] = parts.join(' · ') || null;
        return `('APPROVE', @lvl, ${m}, @gsid, @no, @ps${i}, @pn${i}, @nt${i}, @by, ${NOW_IST})`;
      });
      await run(`INSERT INTO ${T_JRNL} (ACTION, LEVEL, MONTH_ID, SESSION_ID, SESSION_NO, PREV_SESSION_ID, PREV_SESSION_NO, NOTE, BY_USER, AT)
                 VALUES ${vals.join(', ')}`, jb);
      return true;
    }, { timeout: 3600 });
    const dup = await sf.query(`SELECT MONTH_ID FROM ${T_APPR} WHERE LEVEL = @lvl GROUP BY 1 HAVING COUNT(*) > 1`, { lvl: LEVEL });
    if (dup.length) console.error(`[${K.route} ${L.path}] duplicate approval rows for months`, dup.map(d => d.MONTH_ID).join(','));
    res.json({ ok: copied, approved: months.length, months, sessionNo: Number(log.ID), approvedOverWarning: [...warned] });
  }));
  
  /* Un-approve: the months leave Live (rows removed), the journal keeps which session they were from */
  router.delete(`/${K.route}/${L.path}/approval`, P_APPR, asyncHandler(async (req, res) => {
    await ensureTables();
    const months = toMids(req.body?.months);
    if (!months.length) return res.status(400).json({ error: 'Pick at least one month.' });
    const by = actor(req);
    const inM = months.join(',');
    const gone = await sf.query(`
        SELECT a.MONTH_ID, a.SESSION_ID, COALESCE(l.ID, a.SRC_LOG_ID) AS NO FROM ${T_APPR} a
          LEFT JOIN ${T_LOG} l ON l.SESSION_ID = a.SESSION_ID
         WHERE a.LEVEL = @lvl AND a.MONTH_ID IN (${inM})`, { lvl: LEVEL });
    if (!gone.length) return res.json({ ok: true, removed: 0 });
    await sf.transaction(async (run) => {
      await run(`DELETE FROM ${T_LIVE} WHERE ${MID_OF('MONTH_DATE')} IN (${inM})`);
      await run(`DELETE FROM ${T_APPR} WHERE LEVEL = @lvl AND MONTH_ID IN (${inM})`, { lvl: LEVEL });
      const jb = { lvl: LEVEL, by };
      const vals = gone.map((g, i) => {
        jb[`s${i}`] = g.SESSION_ID; jb[`n${i}`] = g.NO == null ? null : Number(g.NO);
        return `('UNAPPROVE', @lvl, ${Number(g.MONTH_ID)}, NULL, NULL, @s${i}, @n${i}, 'month approval removed — it left Live', @by, ${NOW_IST})`;
      });
      await run(`INSERT INTO ${T_JRNL} (ACTION, LEVEL, MONTH_ID, SESSION_ID, SESSION_NO, PREV_SESSION_ID, PREV_SESSION_NO, NOTE, BY_USER, AT)
                 VALUES ${vals.join(', ')}`, jb);
    });
    res.json({ ok: true, removed: gone.length });
  }));
  
  /* ── 4. Approval history, in the shape components/ApprovalHistoryPanel reads ── */
  router.get(`/${K.route}/${L.path}/approval-history`, P_VIEW, asyncHandler(async (req, res) => {
    await ensureTables();
    const [events, current] = await Promise.all([
      sf.query(`
        SELECT j.LOG_ID, j.ACTION, j.MONTH_ID, j.SESSION_ID, j.SESSION_NO, j.PREV_SESSION_ID, j.PREV_SESSION_NO,
               j.NOTE, j.BY_USER, j.AT::VARCHAR AS AT,
               IFF(l.SESSION_ID IS NULL, TRUE, FALSE) AS SESSION_MISSING
          FROM ${T_JRNL} j
          LEFT JOIN ${T_LOG} l ON l.SESSION_ID = COALESCE(j.SESSION_ID, j.PREV_SESSION_ID)
         WHERE j.LEVEL = @lvl ORDER BY j.MONTH_ID, j.AT, j.LOG_ID LIMIT 5000`, { lvl: LEVEL }),
      currentApproval(),
    ]);
    const ACT = { APPROVE: 'APPROVE_MONTH', UNAPPROVE: 'UNAPPROVE_MONTH', DELETE_SESSION: 'DELETE_SESSION' };
    res.json({
      current,
      events: events.map(e => {
        const mid = Number(e.MONTH_ID);
        const own = e.ACTION === 'APPROVE';
        return { LOG_ID: Number(e.LOG_ID), FY: fyOfMid(mid), FY_MONTH: mid % 100, ACTION: ACT[e.ACTION] || e.ACTION,
                 SESSION_ID: own ? e.SESSION_ID : (e.SESSION_ID || e.PREV_SESSION_ID),
                 SESSION_NO: own ? e.SESSION_NO : (e.SESSION_NO ?? e.PREV_SESSION_NO),
                 PREV_SESSION_ID: e.PREV_SESSION_ID, NOTE: e.NOTE || '', ACTED_BY: e.BY_USER, ACTED_AT: isoNtz(e.AT),
                 SESSION_MISSING: e.SESSION_MISSING === true || String(e.SESSION_MISSING).toLowerCase() === 'true' };
      }),
      truncated: events.length >= 5000,
    });
  }));
  
  /* ── Delete a saved session. One that is the Live source of a month is refused (409) unless
     ?confirm=1 by someone who may approve; the Live rows then STAY (the month keeps its plan)
     and the approval records the source as deleted. ── */
  router.delete(`/${K.route}/${L.path}/sessions/:gsid`, P_GEN, asyncHandler(async (req, res) => {
    await ensureTables();
    const gsid = String(req.params.gsid || '').trim();
    const by = actor(req);
    const log = await sf.queryOne(`SELECT ID FROM ${T_LOG} WHERE SESSION_ID = @gsid AND LEVEL = @lvl`, { gsid, lvl: LEVEL });
    if (!log) return res.status(404).json({ error: 'Saved session not found' });
    const live = (await sf.query(`SELECT MONTH_ID FROM ${T_APPR} WHERE LEVEL = @lvl AND SESSION_ID = @gsid ORDER BY 1`, { gsid, lvl: LEVEL }))
      .map(r => Number(r.MONTH_ID));
    if (live.length && String(req.query.confirm || '') !== '1') {
      return res.status(409).json({ error: `Session #${log.ID} is Live for ${live.map(monthLabel).join(', ')}.`, liveMonths: live,
        canConfirm: hasPerm(req, APPR_PERM) });
    }
    if (live.length && !hasPerm(req, APPR_PERM)) {
      return res.status(403).json({ error: `Session #${log.ID} is Live — only someone who can approve may delete it.` });
    }
    await sf.transaction(async (run) => {
      await run(`DELETE FROM ${T_SAVED} WHERE GRID_SESSION_ID = @gsid`, { gsid });
      await run(`DELETE FROM ${T_LOG} WHERE SESSION_ID = @gsid`, { gsid });
      if (live.length) {
        await run(`UPDATE ${T_APPR} SET SRC_DELETED_AT = ${NOW_IST}, SRC_DELETED_BY = @by WHERE LEVEL = @lvl AND SESSION_ID = @gsid`,
          { gsid, by, lvl: LEVEL });
        const vals = live.map(m => `('DELETE_SESSION', @lvl, ${m}, @gsid, @no, NULL, NULL, 'source session deleted while approved — Live rows kept', @by, ${NOW_IST})`);
        await run(`INSERT INTO ${T_JRNL} (ACTION, LEVEL, MONTH_ID, SESSION_ID, SESSION_NO, PREV_SESSION_ID, PREV_SESSION_NO, NOTE, BY_USER, AT)
                   VALUES ${vals.join(', ')}`, { lvl: LEVEL, gsid, no: Number(log.ID), by });
      }
    }, { timeout: 1800 });
    res.json({ ok: true, deleted: Number(log.ID), liveMonthsKept: live });
  }));
}
LEVELS.forEach(L => { mountLevel(L, KINDS.sale); mountLevel(L, KINDS.disp); });

module.exports = router;
