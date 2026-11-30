'use strict';
/* ============================================================================
   rxlSummarySql.js — the SQL and the arithmetic behind the RxL Summary
   ----------------------------------------------------------------------------
   Pure functions only: no database, no Express. rxlSummary.js runs what these
   build; test_rxl_summary.js checks them without a warehouse.

   THE SNAPSHOT, ONE ROW PER  MONTH_ID x ST_CD x MAJ_CAT
   It puts the numbers that four modules already compute side by side, so a
   planner can see where sales and display disagree. Nothing is re-derived:
     sale      VW_MONTH_PLAN_LIVE (plan) + GLD_MONTH_PLAN_APPROVED of the same
               session (LY = LYSP_SALE_V, budget = BGT_SALE_AVG_VAL, STAT), the
               definitions the Month Plan Vetting grid uses (full=1)
     auto      VW_AUTO_SALE_LIVE (Auto Sale New, the live run)
     display   D-Monthly, BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO, the latest
               saved row per (FY, month, store, category) — the rule the
               D-Monthly screens use (sf_monthly._saved_latest_src):
               auto fix = FINAL_FIX_ROUNDOFF, model = FINAL_ST_MODEL_FIX,
               LYSP fix = LY_SSN_F_ST_FIX, display stock = DISPLAY_STK,
               STR = DISPLAY_STK / SALE_QTY_PD (the engine's own MIN_STR),
               budget fix / display from ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET
     space     the Space Plan save per month: latest ACCEPTED, else the latest
               WITH-FLOOR save, flagged PENDING. Planned fixtures = FINAL FIX
               WITH INC (PUR); floor balance = FLR BLNC PUR (SP Report's
               "installed - planned", a floor fact, kept once per floor)
     gandola   ALC FIX: the latest DONE Allocation Gandola run covering the
               store, in the month of its RUN_DATE
     store     region and state from CRM_BRONZE.STORE_MASTER (state from the sale
               plan first); zone is carried but not offered as a level
     trend     trailing ACTUAL sale, AKS_SILVER.SLV_FCT_DAY_REF (the day ref data
               Auto Sale New reads its actuals from): ACT_SALE_V this year against
               LYSP_SALE_V on the same day rows, i.e. each store's own LY same
               period, the definition behind the month plan's LYSP_SALE_V (and so
               behind LY_V here). See TRAILING SSSG below.

   THE FLOOR comes from the space plan, then D-Monthly, then ALC. The two
   engines place about a quarter of categories on different floors (OCT-26,
   30-Sep), and the space plan is the signed-off layout for the month.

   FLOOR FACTS (floor balance) sit on one row per month x store x floor, so a sum
   over any set of whole floors counts each floor once. They are meaningless for
   a group that splits a floor (a division, a category), and the reader nulls
   them there (FLOOR_SAFE below).

   Every ratio is computed from sums at the level being read, never averaged.

   OVER A RANGE OF MONTHS, sales and counts add up (FLOWS). Fixtures, display,
   floor balance and the per-day rates are levels, not flows (STOCKS): three
   months of 10 fixtures is 10 fixtures, not 30. A stock's range value is its
   average over the months that have it. A source with no data stays null, never
   0, so a store with no space-plan save does not read as "planned 0".

   TRAILING SSSG (L3M / L6M) is measured, not planned: actual sale of comparable
   stores over the last 3 (6) CLOSED calendar months before the refresh date
   (IST), against the same stores' LY same period, minus 1.
     comparable  the store sold (sale > 0, all categories together) in EVERY
                 month of the window, this year AND last year. Store level, so
                 a category the store did not sell does not drop the store.
     like for    both sides stop at the same day, TR_ACT_TO: the last day whose
     like        store coverage is near complete (stores with actual sale that
                 day >= 90% of the median of the 14 days before). The loader
                 runs a day behind and fills a day in passes, so a half-loaded
                 last day is left out rather than read as a whole day against a
                 whole LY day. 1-28 Sep is compared with LY's 1-28 Sep.
     scope       stores and categories of the month plan (GLD_MONTH_PLAN_APPROVED),
                 the same universe as LY_V and SSSG; the comparable test itself
                 counts every category. A store carries trend only in the months
                 whose plan has it, so a store the modules lack in a month does
                 not appear there as a row with a blank plan.
   The four ACT_L*_V columns hold per store x category sums (comparable stores
   only, 0 for the rest) and do not depend on MONTH_ID: the same value sits on
   every month row of that store x category where the store is in the month's
   plan, and the spine carries the pair in each such month so a store holds the
   same set in every month it is planned. Over a range of months they are
   therefore TAKEN ONCE, as the average over the months that have them (TRENDS
   below) - equal to any single month for a group whose members do not change
   month to month (store, category), and the month-weighted mix for one that
   does (a floor, or a state whose plan gains a store). Never added up.
   So that a missing LY (or actual) month can never leave L3M / L6M blank
   without a word, every row also carries how many stores were comparable per
   window (TR_L3M_STORES, TR_L6M_STORES) and the window months that had no
   actual (TR_NO_ACT_MONTHS) or no LY (TR_NO_LY_MONTHS) at all.

   HIERARCHY VALUES are trimmed when the snapshot is built (store, category,
   state, floor, segment, division, sub-division): the reader matches a parent
   value exactly, and the month-plan vet grid, which PST joins this to, trims.
   Every source is grouped on the trimmed key, so a padded and an unpadded
   spelling of one code add up into one row instead of making two.
   ============================================================================ */

const GOLD   = 'V2RETAIL.AKS_GOLD';
const OPS    = 'V2RETAIL.AKS_OPS';
const SILVER = 'V2RETAIL.AKS_SILVER';

const MAT_NAME  = 'RXL_SUMMARY_MAT';
const T_MAT     = `${GOLD}.${MAT_NAME}`;
const T_STATE   = `${OPS}.RXL_SUMMARY_STATE`;
/* Daily ST_CD x MAJ_CAT: ACT_SALE_V (this year) and LYSP_SALE_V (the store's LY
   same period) on one row, from BRONZE.SAP_VBRP FKART_ANA 'FP' net value
   (SP_AKS_DAY_REF_LOAD, db-scripts/371). Clustered on (CAL_DATE, ST_CD). */
const T_DAY_REF = `${SILVER}.SLV_FCT_DAY_REF`;

/* Levels a path may use. `col` is the snapshot column; nothing else is ever
   interpolated as an identifier. `floorSafe` = a group at this level holds whole
   floors, so floor balance means something there.
   No ZONE level for now (Akash, 30-Sep): V2 has two zones and both store masters
   leave 241 of 666 plan stores as 'NA'. The column stays on the snapshot. */
const LEVELS = {
  REGION:  { col: 'REGION',  label: 'Region',       floorSafe: true },
  STATE:   { col: 'STATE',   label: 'State',        floorSafe: true },
  ST_CD:   { col: 'ST_CD',   label: 'Store',        floorSafe: true, name: 'ST_NM' },
  FLR:     { col: 'FLR',     label: 'Floor',        floorSafe: true },
  SEG:     { col: 'SEG',     label: 'Segment',      floorSafe: false },
  DIV:     { col: 'DIV',     label: 'Division',     floorSafe: false },
  SUB_DIV: { col: 'SUB_DIV', label: 'Sub-division', floorSafe: false },
  MAJ_CAT: { col: 'MAJ_CAT', label: 'Major category', floorSafe: false },
};

const PARENT_SPLIT_RE = new RegExp(`\\|(?=(?:${Object.keys(LEVELS).join('|')}):)`, 'i');

/* The additive columns of the snapshot. Every derived measure is built from these.
   Within one month all of them add up across stores and categories. Across months
   FLOWS add up and STOCKS are averaged (see the header). The N_* counts are
   category-months over a range. */
const FLOWS = [
  'PLAN_V', 'PLAN_Q', 'LY_V', 'LY_Q', 'BGT_V', 'BGT_Q', 'OLD_PLAN_V', 'OLD_LY_V', 'OLD_BGT_V',
  'AUTO_V', 'AUTO_Q',
  'N_GAP_MODEL', 'N_GAP_BGT', 'N_GAP_LYSP', 'N_FLR_MOVED', 'N_ROWS',
];
const STOCKS = [
  'DISP_Q', 'DISP_V', 'SALE_PD_Q', 'BGT_DISP_Q', 'SP_DISP_Q',
  'AUTO_FIX', 'MODEL_FIX', 'LYSP_FIX', 'BGT_FIX', 'PLANNED_FIX', 'GANDOLA_FIX',
  'FLR_BAL_PLANNED', 'FLR_PLANNED_FIX',
  'REF_SALE_PD_V', 'REF_GM_PD_V', 'REF_AREA',
];
/* Trailing actuals: one fixed window, repeated on every month row. Over a range
   they are taken once (averaged over the months that have them, like STOCKS),
   never added: three months of "L3M" is still one L3M. */
const TRENDS = ['ACT_L3M_V', 'ACT_L3M_LY_V', 'ACT_L6M_V', 'ACT_L6M_LY_V'];
const SUMS = [...FLOWS, ...STOCKS, ...TRENDS];

const GAP_BAND = 0.3;            // forecasthub's GAP REVIEW rule (sf_monthly.py _gap_rem)
const STR_LOW = 15, STR_HIGH = 90;

const MONTH_ABBR = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const DECODE_MON = `'JAN',1,'FEB',2,'MAR',3,'APR',4,'MAY',5,'JUN',6,'JUL',7,'AUG',8,'SEP',9,'OCT',10,'NOV',11,'DEC',12`;

/* Per-save tables are named by the engine; checked before they reach DDL, with
   the same pattern spInitialDispQ.js and spacePlan.js use. */
const SP_TABLE_RE = /^SPACE_PLAN_[0-9A-Za-z_]+$/;
/* 'OCT-26' -> 202610. Anything else (e.g. 'OCT-26_NEW', a scratch label) is not a
   month and is left out. */
const PLAN_MONTH_RE = /^([A-Z]{3})-(\d{2})$/;

function planMonthToId(pm) {
  const m = PLAN_MONTH_RE.exec(String(pm || '').trim().toUpperCase());
  if (!m || !MONTH_ABBR[m[1]]) return null;
  return (2000 + Number(m[2])) * 100 + MONTH_ABBR[m[1]];
}

function isMonthId(n) {
  const v = Number(n);
  return Number.isInteger(v) && v >= 202001 && v <= 209912 && v % 100 >= 1 && v % 100 <= 12;
}

/* ── Trailing windows ─────────────────────────────────────────────────────────
   The last 3 and 6 CLOSED calendar months before `now`, in India time: on
   1-Oct-2026 (IST) L3M = Jul-Sep 26 and L6M = Apr-Sep 26, whatever the server's
   clock zone. Dates are 'YYYY-MM-DD' strings, ids YYYYMM. */
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad2 = v => String(v).padStart(2, '0');
const monthAdd = (id, k) => {
  const i = Math.floor(id / 100) * 12 + (id % 100 - 1) + k;
  return Math.floor(i / 12) * 100 + (i % 12) + 1;
};
const monthFirst = id => `${Math.floor(id / 100)}-${pad2(id % 100)}-01`;
const monthLast = id => {
  const d = new Date(Date.UTC(Math.floor(id / 100), id % 100, 0));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
};
const dateId = s => Number(String(s).slice(0, 4)) * 100 + Number(String(s).slice(5, 7));

/** 'Jul-Sep 26'; across a year end 'Nov 26-Jan 27'; one month 'Sep 26'. */
function trendLabel(fromId, toId) {
  const m = id => MON3[(id % 100) - 1];
  const y = id => pad2(Math.floor(id / 100) % 100);
  if (fromId === toId) return `${m(toId)} ${y(toId)}`;
  if (Math.floor(fromId / 100) === Math.floor(toId / 100)) return `${m(fromId)}-${m(toId)} ${y(toId)}`;
  return `${m(fromId)} ${y(fromId)}-${m(toId)} ${y(toId)}`;
}

/* `now` is either the India date itself as 'YYYY-MM-DD' (the refresh passes
   Snowflake's, read in the same query as the signature, so the windows and the
   signature can never disagree about the month) or an instant, converted here. */
function trendWindows(now = new Date()) {
  let asOf;
  if (typeof now === 'string' && DATE_RE.test(now)) {
    asOf = now;
  } else {
    const ist = new Date(new Date(now).getTime() + 330 * 60000);   // IST = UTC+5:30, no DST
    asOf = `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
  }
  const cur = dateId(asOf);
  if (!isMonthId(cur)) throw new Error(`trendWindows: not a date: ${now}`);
  const toId = monthAdd(cur, -1);
  const win = n => {
    const fromId = monthAdd(cur, -n);
    return { months: n, from: monthFirst(fromId), to: monthLast(toId), from_id: fromId, to_id: toId,
             label: trendLabel(fromId, toId) };
  };
  return { as_of: asOf, to: monthLast(toId), l3m: win(3), l6m: win(6) };
}

/* 'YYYYMM,YYYYMM' (TR_NO_*_MONTHS) -> [YYYYMM, ...]; anything else is dropped. */
const monthList = v => (v === null || v === undefined ? [] : String(v).split(',')
  .map(s => Number(s.trim())).filter(isMonthId));

/**
 * What /rxl-months says about the windows the snapshot was built on, from one
 * LINEAGE_SQL row (TR_* dates as 'YYYY-MM-DD'). `partial` = the source had
 * complete actual sale only up to act_to, so both sides stop there.
 * `status` says why a window's SSSG may be blank, so it is never blank silently:
 *   no_actuals            the source had no complete day of actual sale at all
 *   no_comparable_stores  it had, but no store sold in every month of the window
 *                         in both years (months_without_ly / _actuals say which
 *                         month was missing, e.g. an LY month never loaded)
 *   ok                    comparable_stores > 0
 *   unknown               built before the counts were stored (refresh it)
 */
function trendInfo(row) {
  if (!row || !row.TR_TO || !row.TR_L3M_FROM || !row.TR_L6M_FROM) return null;
  const to = String(row.TR_TO).slice(0, 10);
  const actTo = row.TR_ACT_TO ? String(row.TR_ACT_TO).slice(0, 10) : null;
  const noAct = monthList(row.TR_NO_ACT_MONTHS);
  const noLy = monthList(row.TR_NO_LY_MONTHS);
  const win = (from, stores) => {
    const f = String(from).slice(0, 10);
    const inWin = ids => ids.filter(id => id >= dateId(f) && id <= dateId(to));
    const comparable = stores === null || stores === undefined ? null : Number(stores);
    let status = 'ok';
    if (actTo === null) status = 'no_actuals';
    else if (comparable === null) status = 'unknown';
    else if (comparable === 0) status = 'no_comparable_stores';
    return {
      from: f, to, act_to: actTo, partial: actTo !== null && actTo < to,
      label: trendLabel(dateId(f), dateId(to)),
      comparable_stores: comparable,
      months_without_actuals: inWin(noAct),
      months_without_ly: inWin(noLy),
      status,
    };
  };
  return {
    l3m: win(row.TR_L3M_FROM, row.L3M_STORES),
    l6m: win(row.TR_L6M_FROM, row.L6M_STORES),
    no_actuals: actTo === null,
  };
}

/** One UNION ALL arm per month: the chosen space-plan save, at store x category. */
function spArmSql(save) {
  const tbl = String(save.TABLE_NAME || '');
  const monthId = planMonthToId(save.PLAN_MONTH);
  const saveId = Number(save.SAVE_ID);
  if (!SP_TABLE_RE.test(tbl) || !monthId || !Number.isInteger(saveId)) return null;
  const status = String(save.STATUS || 'ACCEPTED').toUpperCase() === 'ACCEPTED' ? 'ACCEPTED' : 'PENDING';
  return `SELECT ${monthId} AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         MAX(NULLIF(NULLIF(TRIM(TO_VARCHAR(FL)), ''), 'NA')) AS FLR,
         SUM(NVL("FINAL FIX WITH INC (PUR)", 0)) AS PLANNED_FIX,
         SUM(NVL("FINAL DISP QTY", 0))           AS SP_DISP_Q,
         /* A row on floor 'NA' carries a balance of 0 that belongs to no floor; the
            category then takes D-Monthly's floor, and its 0 would outrank that
            floor's real (negative) balance in the MAX below (HA10 OCT-26 floor 1:
            -0.875 read as 0). So only rows with a real floor give a balance. */
         MAX(IFF(NULLIF(NULLIF(TRIM(TO_VARCHAR(FL)), ''), 'NA') IS NULL, NULL, "FLR BLNC PUR")) AS SP_FLR_BAL,
         ${saveId} AS SP_SAVE_ID, '${status}' AS SP_STATUS
  FROM ${GOLD}."${tbl}"
  GROUP BY TRIM(ST_CD), TRIM(MAJ_CAT)`;
}

const EMPTY_SP = `SELECT CAST(NULL AS NUMBER) AS MONTH_ID, CAST(NULL AS VARCHAR) AS ST_CD,
         CAST(NULL AS VARCHAR) AS MAJ_CAT, CAST(NULL AS VARCHAR) AS FLR,
         CAST(NULL AS FLOAT) AS PLANNED_FIX, CAST(NULL AS FLOAT) AS SP_DISP_Q, CAST(NULL AS FLOAT) AS SP_FLR_BAL,
         CAST(NULL AS NUMBER) AS SP_SAVE_ID, CAST(NULL AS VARCHAR) AS SP_STATUS
  WHERE FALSE`;

/* The cut day: the last day whose store coverage is near complete, i.e. the
   stores with actual sale that day are at least CUT_COVERAGE of the median of
   the CUT_LOOKBACK days before it (days with no actual sale at all are not part
   of that median). The loader runs a day behind and fills a day in passes, so
   the newest day can hold part of the stores; reading it would set part of a
   day's sale against a whole LY day. The newest day that passes is the cut;
   a day before it that failed (a holiday) does not move it.
   `from` / `to` are SQL date expressions (literals for the build, IST month
   arithmetic for the signature), `days` / `cap` the two CTE names. */
const CUT_LOOKBACK = 14;
const CUT_COVERAGE = 0.9;
function cutDayCtes({ dayRef = T_DAY_REF, from, to, days = 'tr_days', cap = 'tr_cap' }) {
  return `${days} AS (
  SELECT CAL_DATE, COUNT(DISTINCT IFF(ACT_SALE_V <> 0, ST_CD, NULL)) AS N
  FROM ${dayRef}
  WHERE CAL_DATE BETWEEN DATEADD(day, -${CUT_LOOKBACK}, ${from}) AND ${to}
  GROUP BY 1
),
${cap} AS (
  SELECT MAX(CAL_DATE) AS ACT_TO FROM (
    SELECT a.CAL_DATE
    FROM ${days} a
    LEFT JOIN ${days} b
      ON b.N > 0 AND b.CAL_DATE BETWEEN DATEADD(day, -${CUT_LOOKBACK}, a.CAL_DATE) AND DATEADD(day, -1, a.CAL_DATE)
    WHERE a.CAL_DATE BETWEEN ${from} AND ${to} AND a.N > 0
    GROUP BY a.CAL_DATE, a.N
    HAVING MEDIAN(b.N) IS NULL OR a.N >= ${CUT_COVERAGE} * MEDIAN(b.N)
  )
)`;
}

/**
 * The trailing-actuals CTEs: tr_days, tr_cap, tr_day, tr_store, tr, tr_meta (no
 * WITH, no trailing comma). `trend` from trendWindows; `dayRef` a relation with
 * CAL_DATE, ST_CD, MAJ_CAT, ACT_SALE_V, LYSP_SALE_V (the day ref table; a test
 * can pass another); `stIn` the optional quoted store list; `planStores` /
 * `planCats` relations of the stores and categories the snapshot carries trend
 * on (the month plan's, trimmed).
 */
function trendCtes({ trend, dayRef = T_DAY_REF, stIn = null,
                     planStores = 'SELECT ST_CD FROM mpr', planCats = 'SELECT MAJ_CAT FROM mpr' }) {
  const t = trend || {};
  const ok = t.l3m && t.l6m && [t.l3m.from, t.l6m.from, t.to].every(d => DATE_RE.test(String(d)))
    && isMonthId(t.l3m.from_id) && isMonthId(t.l6m.from_id);
  if (!ok) throw new Error('trendCtes: trend windows must come from trendWindows()');
  const w3 = Number(t.l3m.from_id);
  const n3 = Number(t.l3m.months) || 3, n6 = Number(t.l6m.months) || 6;
  const range = `CAL_DATE BETWEEN '${t.l6m.from}'::DATE AND '${t.to}'::DATE`;
  const windowMonths = Array.from({ length: n6 }, (_, i) => `(${monthAdd(Number(t.l6m.from_id), i)})`).join(', ');
  return `${cutDayCtes({ dayRef, from: `'${t.l6m.from}'::DATE`, to: `'${t.to}'::DATE` })},
tr_day AS (
  /* Sale V only (SALE, never TAX). LY = LYSP_SALE_V on the same day row: the
     store's own LY same period, the month plan's definition of LY. Both sides
     stop at the cut day; no complete day at all (ACT_TO NULL) reads no rows, so
     every trend column is NULL: no data, not 0. Plan stores only. */
  SELECT TRIM(d.ST_CD) AS ST_CD, TRIM(d.MAJ_CAT) AS MAJ_CAT, YEAR(d.CAL_DATE) * 100 + MONTH(d.CAL_DATE) AS M,
         SUM(NVL(d.ACT_SALE_V, 0)) AS A, SUM(NVL(d.LYSP_SALE_V, 0)) AS L
  FROM ${dayRef} d
  WHERE d.${range} AND d.CAL_DATE <= (SELECT ACT_TO FROM tr_cap)
    AND TRIM(d.ST_CD) IN (${planStores})${stIn ? ` AND TRIM(d.ST_CD) IN (${stIn})` : ''}
  GROUP BY 1, 2, 3
),
tr_store AS (
  /* Comparable per window: the store sold (> 0, all categories together) in
     every month of the window this year AND last year. */
  SELECT ST_CD,
         IFF(COUNT(DISTINCT IFF(M >= ${w3} AND A > 0 AND L > 0, M, NULL)) = ${n3}, 1, 0) AS C3,
         IFF(COUNT(DISTINCT IFF(A > 0 AND L > 0, M, NULL)) = ${n6}, 1, 0) AS C6
  FROM (SELECT ST_CD, M, SUM(A) AS A, SUM(L) AS L FROM tr_day GROUP BY 1, 2)
  GROUP BY 1
),
tr AS (
  /* Per store x category: comparable stores' sums, 0 for the rest. */
  SELECT t.ST_CD, t.MAJ_CAT,
         SUM(IFF(s.C3 = 1 AND t.M >= ${w3}, t.A, 0)) AS ACT_L3M_V,
         SUM(IFF(s.C3 = 1 AND t.M >= ${w3}, t.L, 0)) AS ACT_L3M_LY_V,
         SUM(IFF(s.C6 = 1, t.A, 0))                AS ACT_L6M_V,
         SUM(IFF(s.C6 = 1, t.L, 0))                AS ACT_L6M_LY_V
  FROM tr_day t
  JOIN tr_store s ON s.ST_CD = t.ST_CD
  WHERE t.MAJ_CAT IN (${planCats})
  GROUP BY 1, 2
),
tr_meta AS (
  /* One row: how many stores were comparable per window, and the window months
     with no actual or no LY at all (e.g. an LY month the loader never filled),
     so a blank L3M / L6M always comes with its reason. */
  SELECT c.L3M_STORES, c.L6M_STORES, g.NO_ACT_MONTHS, g.NO_LY_MONTHS
  FROM (SELECT COUNT_IF(C3 = 1) AS L3M_STORES, COUNT_IF(C6 = 1) AS L6M_STORES FROM tr_store) c
  CROSS JOIN (
    SELECT NULLIF(LISTAGG(IFF(NVL(s.A, 0) <= 0, TO_VARCHAR(w.M), NULL), ',') WITHIN GROUP (ORDER BY w.M), '') AS NO_ACT_MONTHS,
           NULLIF(LISTAGG(IFF(NVL(s.L, 0) <= 0, TO_VARCHAR(w.M), NULL), ',') WITHIN GROUP (ORDER BY w.M), '') AS NO_LY_MONTHS
    FROM (SELECT column1 AS M FROM VALUES ${windowMonths}) w
    LEFT JOIN (SELECT M, SUM(A) AS A, SUM(L) AS L FROM tr_day GROUP BY 1) s ON s.M = w.M
  ) g
)`;
}

/* ALC: the latest DONE run per store and run month. `alcRuns` is the SQL of a
   relation with RUN_ID, MONTH_ID, DONE_AT; the route passes the ALC_RUN one, the
   test harness can pass another. */
const ALC_RUNS_SQL = `SELECT RUN_ID, YEAR(RUN_DATE) * 100 + MONTH(RUN_DATE) AS MONTH_ID,
         COALESCE(COMPLETED_AT, STARTED_AT) AS DONE_AT
  FROM ${OPS}.ALC_RUN
  WHERE STATUS = 'DONE' AND NOT COALESCE(IS_PARITY_RUN, FALSE)   -- parity runs check the engine, they are not a plan`;

/**
 * The snapshot SELECT. `spSaves`: rows {PLAN_MONTH, TABLE_NAME, SAVE_ID, STATUS}.
 * `stores`: optional list of store codes (tests and spot checks only).
 * `trend`: the trailing windows (trendWindows at refresh time). `dayRef`: the
 * day ref relation (the table; a harness may pass another).
 */
function buildBaseSql({ spSaves = [], alcRuns = ALC_RUNS_SQL, stores = null, trend = trendWindows(),
                        dayRef = T_DAY_REF } = {}) {
  const arms = spSaves.map(spArmSql).filter(Boolean);
  const spBody = arms.length ? arms.join('\n  UNION ALL\n  ') : EMPTY_SP;
  const stIn = stores && stores.length
    ? stores.map(s => `'${String(s).replace(/[^A-Za-z0-9_]/g, '')}'`).join(',') : null;
  // `col` is the store expression the source is filtered on (trimmed where the source is raw).
  const f = col => (stIn ? ` AND ${col} IN (${stIn})` : '');
  // A hierarchy label, trimmed; blank is no label, so the next source answers.
  const lab = col => `NULLIF(TRIM(${col}), '')`;

  return `WITH
horizon AS (
  /* The plan horizon: months the live sale plan or the live auto sale covers. */
  SELECT DISTINCT YEAR(TO_DATE(MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID
  FROM ${GOLD}.VW_MONTH_PLAN_LIVE
  UNION
  SELECT DISTINCT YEAR(MONTH_DATE) * 100 + MONTH(MONTH_DATE) FROM ${GOLD}.VW_AUTO_SALE_LIVE
),
mpl AS (
  SELECT YEAR(TO_DATE(l.MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(l.MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID,
         TRIM(l.ST_CD) AS ST_CD, TRIM(l.MAJ_CAT) AS MAJ_CAT,
         SUM(l.WITH_STR_FINAL_V) AS PLAN_V, SUM(l.WITH_STR_FINAL_Q) AS PLAN_Q,
         MAX(l.SESSION_ID) AS SALE_SESSION_ID, MAX(l.SESSION_STATUS) AS SALE_SESSION_STATUS
  FROM ${GOLD}.VW_MONTH_PLAN_LIVE l
  WHERE 1 = 1${f('TRIM(l.ST_CD)')}
  GROUP BY 1, 2, 3
),
mpr AS (
  /* Same session and month as the live plan: GLD_MONTH_PLAN_APPROVED is the table
     VW_MONTH_PLAN_LIVE reads, carrying the LY / budget / store-status columns. */
  SELECT YEAR(TO_DATE(r.MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(r.MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID,
         TRIM(r.ST_CD) AS ST_CD, TRIM(r.MAJ_CAT) AS MAJ_CAT,
         SUM(r.LYSP_SALE_V) AS LY_V, SUM(r.LYSP_SALE_Q) AS LY_Q,
         SUM(r.BGT_SALE_AVG_VAL) AS BGT_V, SUM(r.BGT_SALE_AVG_QTY) AS BGT_Q,
         MAX(r.STAT) AS STAT, MAX(${lab('r.STATE')}) AS STATE,
         MAX(${lab('r.SEG')}) AS SEG, MAX(${lab('r.DIV_CAT')}) AS DIV, MAX(${lab('r.SUB_DIV')}) AS SUB_DIV
  FROM ${GOLD}.GLD_MONTH_PLAN_APPROVED r
  WHERE 1 = 1${f('TRIM(r.ST_CD)')}
  GROUP BY 1, 2, 3
),
plan_st AS (
  /* The stores of each month's plan: a store carries trailing actuals only in
     the months whose plan has it. */
  SELECT MONTH_ID, ST_CD FROM mpr GROUP BY 1, 2
),
cat_map AS (
  /* Hierarchy of a plan category: the fallback for any row no module labels, so
     one store x category does not sit under 'NA' in one month and under its
     segment in the next. */
  SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV) AS DIV, MAX(SUB_DIV) AS SUB_DIV FROM mpr GROUP BY 1
),
${trendCtes({ trend, dayRef, stIn })},
aut AS (
  SELECT YEAR(a.MONTH_DATE) * 100 + MONTH(a.MONTH_DATE) AS MONTH_ID, TRIM(a.ST_CD) AS ST_CD, TRIM(a.MAJ_CAT) AS MAJ_CAT,
         SUM(a.AUTO_V) AS AUTO_V, SUM(a.AUTO_Q) AS AUTO_Q,
         MAX(${lab('a.SEG')}) AS SEG, MAX(${lab('a.DIV')}) AS DIV, MAX(${lab('a.SUB_DIV')}) AS SUB_DIV,
         MAX(a.RUN_ID) AS AUTO_RUN_ID
  FROM ${GOLD}.VW_AUTO_SALE_LIVE a
  WHERE 1 = 1${f('TRIM(a.ST_CD)')}
  GROUP BY 1, 2, 3
),
dm_raw AS (
  SELECT d.*,
         TO_NUMBER(IFF(d.FY_MONTH IN ('JAN', 'FEB', 'MAR'), RIGHT(d.FY_YEAR, 4), LEFT(d.FY_YEAR, 4))) * 100
           + DECODE(d.FY_MONTH, ${DECODE_MON}) AS MONTH_ID
  FROM V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO d
  WHERE d.FY_YEAR IN (SELECT DISTINCT TO_VARCHAR(IFF(MOD(MONTH_ID, 100) <= 3, FLOOR(MONTH_ID / 100) - 1, FLOOR(MONTH_ID / 100)))
                        || '-' || TO_VARCHAR(IFF(MOD(MONTH_ID, 100) <= 3, FLOOR(MONTH_ID / 100), FLOOR(MONTH_ID / 100) + 1))
                      FROM horizon)${f('TRIM(d.ST_CD)')}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY d.FY_YEAR, d.FY_MONTH, TRIM(d.ST_CD), TRIM(d.MAJ_CAT)
                             ORDER BY d.SAVED_AT DESC, d.SESSION_ID DESC) = 1
),
dm AS (
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         NULLIF(NULLIF(TRIM(TO_VARCHAR(FLR)), ''), 'NA') AS FLR,
         ${lab('SEG')} AS SEG, ${lab('DIV')} AS DIV, ${lab('SUB_DIV')} AS SUB_DIV,
         NVL(FINAL_FIX_ROUNDOFF, 0) AS AUTO_FIX,
         NVL(FINAL_ST_MODEL_FIX, 0) AS MODEL_FIX,
         NVL(LY_SSN_F_ST_FIX, 0)    AS LYSP_FIX,
         NVL(DISPLAY_STK, 0)        AS DISP_Q,
         /* Display value = display stock x the category's average stock price over
            the last six months (stock value / stock qty on the same row). */
         NVL(DISPLAY_STK, 0) * NVL(L6M_AVG_STK_V / NULLIF(L6M_AVG_STK_Q, 0), 0) AS DISP_V,
         NVL(SALE_QTY_PD, 0)          AS SALE_PD_Q,
         NVL(LYSP_MONTH_AVG_SALE_V, 0) AS REF_SALE_PD_V,
         NVL(LYSP_MONTH_AVG_GM_V, 0)   AS REF_GM_PD_V,
         NVL(LYSP_MONTH_AREA, 0)       AS REF_AREA,
         SESSION_ID AS DM_SESSION_ID, SAVED_AT AS DM_SAVED_AT
  FROM dm_raw
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM horizon)
),
dbg AS (
  SELECT TO_NUMBER(IFF(UPPER(TRIM(b.FY_MONTH)) IN ('JAN', 'FEB', 'MAR'), '20' || RIGHT(TRIM(b.FY), 2), LEFT(TRIM(b.FY), 4))) * 100
           + DECODE(UPPER(TRIM(b.FY_MONTH)), ${DECODE_MON}) AS MONTH_ID,
         TRIM(b.ST_CD) AS ST_CD, TRIM(b.MAJ_CAT) AS MAJ_CAT,
         SUM(NVL(b.BGT_FIX, 0)) AS BGT_FIX, SUM(NVL(b.BGT_DISP_Q, 0)) AS BGT_DISP_Q
  FROM V2RETAIL.BRONZE.ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET b
  WHERE 1 = 1${stIn ? ` AND TRIM(b.ST_CD) IN (${stIn})` : ''}
  GROUP BY 1, 2, 3
),
sp AS (
  SELECT * FROM (
  ${spBody}
  ) WHERE 1 = 1${f('ST_CD')}
),
alc_runs AS (
  ${alcRuns}
),
alc_pick AS (
  /* Runs cover one or more RDCs, so "latest" is chosen per store. */
  SELECT a.ST_CD, r.MONTH_ID, r.RUN_ID
  FROM (SELECT RUN_ID, TRIM(ST_CD) AS ST_CD FROM ${GOLD}.ALC_RESULT GROUP BY 1, 2) a
  JOIN alc_runs r ON r.RUN_ID = a.RUN_ID
  WHERE 1 = 1${f('a.ST_CD')}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY a.ST_CD, r.MONTH_ID ORDER BY r.DONE_AT DESC, r.RUN_ID DESC) = 1
),
alc AS (
  SELECT p.MONTH_ID, TRIM(a.ST_CD) AS ST_CD, TRIM(a.MAJ_CAT) AS MAJ_CAT, MAX(a.FLR) AS FLR,
         MAX(${lab('a.SEG')}) AS SEG, MAX(${lab('a.DIV')}) AS DIV, MAX(${lab('a.SUB_DIV')}) AS SUB_DIV,
         SUM(NVL(a.FINAL_FIX, 0)) AS GANDOLA_FIX, MAX(a.RUN_ID) AS ALC_RUN_ID
  FROM ${GOLD}.ALC_RESULT a
  JOIN alc_pick p ON p.RUN_ID = a.RUN_ID AND p.ST_CD = TRIM(a.ST_CD)
  WHERE p.MONTH_ID IN (SELECT MONTH_ID FROM horizon)
  GROUP BY 1, 2, 3
),
spine AS (
  /* IS_SRC 1: a module has the row. IS_SRC 0: only the trailing actuals do (a
     plan category a comparable store lacks in some month). Those rows are added
     in the months whose plan has the store (plan_st), so a store holds the same
     trend set in every month it is planned and never appears as a store row
     with a blank plan; they hold nothing else, and N_ROWS 0 keeps them out of
     the category-month counts. */
  SELECT MONTH_ID, ST_CD, MAJ_CAT, MAX(IS_SRC) AS IS_SRC FROM (
    SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 AS IS_SRC FROM mpl
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM aut
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM dm
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM sp WHERE MONTH_ID IN (SELECT MONTH_ID FROM horizon)
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM alc
    UNION ALL SELECT ps.MONTH_ID, t.ST_CD, t.MAJ_CAT, 0 FROM tr t JOIN plan_st ps ON ps.ST_CD = t.ST_CD
              WHERE t.ACT_L3M_V <> 0 OR t.ACT_L3M_LY_V <> 0 OR t.ACT_L6M_V <> 0 OR t.ACT_L6M_LY_V <> 0
  ) GROUP BY 1, 2, 3
),
st AS (
  /* Zone and region: CRM store master, then the store plant master. V2 has two
     zones (EAST, NORTH); both masters carry the literal 'NA' for the rest (241 of
     666 plan stores, 30-Sep), which PST's own grids show as "(none)" too. */
  SELECT COALESCE(c.ST_CD, b.ST_CD) AS ST_CD,
         COALESCE(c.ZONE, b.ZONE) AS ZONE, c.REGION, COALESCE(c.STATE, b.STATE) AS STATE, c.ST_NM
  FROM (SELECT TRIM(STORE_CODE) AS ST_CD,
               MAX(NULLIF(NULLIF(TRIM(ZONE), ''), 'NA'))   AS ZONE,
               MAX(NULLIF(NULLIF(TRIM(REGION), ''), 'NA')) AS REGION,
               MAX(NULLIF(NULLIF(TRIM(STATE), ''), 'NA'))  AS STATE,
               MAX(NULLIF(TRIM(STORE_NAME), ''))           AS ST_NM
        FROM V2RETAIL.CRM_BRONZE.STORE_MASTER GROUP BY 1) c
  FULL JOIN (SELECT TRIM(ST_CD) AS ST_CD,
                    MAX(NULLIF(NULLIF(TRIM(ZONE), ''), 'NA'))  AS ZONE,
                    MAX(NULLIF(NULLIF(TRIM(STATE), ''), 'NA')) AS STATE
             FROM V2RETAIL.BRONZE.STORE_PLANT_MASTER GROUP BY 1) b ON b.ST_CD = c.ST_CD
),
state_map AS (
  /* The store master spells states its own way ('UTTAR PRADESH', 'W.B' vs 'WEST
     BENGAL'); the sale plan's spelling wins, so a store with no sale plan (display
     or fixtures only) lands in the same state row as its neighbours. */
  SELECT s.STATE AS M_STATE, MODE(p.STATE) AS P_STATE
  FROM (SELECT ST_CD, MAX(STATE) AS STATE FROM mpr WHERE STATE IS NOT NULL GROUP BY 1) p
  JOIN st s ON s.ST_CD = p.ST_CD
  WHERE s.STATE IS NOT NULL
  GROUP BY 1
),
joined AS (
  SELECT
    k.MONTH_ID, k.ST_CD, k.MAJ_CAT,
    COALESCE(st.ST_NM, k.ST_CD)                                          AS ST_NM,
    COALESCE(st.ZONE, 'NA')                                              AS ZONE,
    COALESCE(st.REGION, 'NA')                                            AS REGION,
    /* State and store status are STORE facts: taken once per store (and month),
       so a category the sale plan does not carry cannot split a store in two. */
    COALESCE(MAX(mpr.STATE) OVER (PARTITION BY k.ST_CD), sm.P_STATE, st.STATE, 'NA') AS STATE,
    COALESCE(MAX(mpr.STAT) OVER (PARTITION BY k.MONTH_ID, k.ST_CD), 'NA') AS STORE_STAT,
    /* The space plan's floor first: it is the layout the month is planned on, and
       it may move a category off the floor D-Monthly computed its fixtures on
       (HA10 OCT-26: 19 categories D-Monthly has on floor 0 sit on floor 1 in the
       plan). N_FLR_MOVED counts those. A floor of 'NA' or blank is no floor, so
       it falls through to the next source instead of hiding it. */
    COALESCE(sp.FLR, dm.FLR, NULLIF(NULLIF(TRIM(TO_VARCHAR(alc.FLR)), ''), 'NA'), 'NA') AS FLR,
    /* The modules' own hierarchy first; a row none of them labels takes its plan
       category's (cat_map) before 'NA', trend-only rows included, so a store x
       category never sits under 'NA' in one month and its segment in another. */
    COALESCE(dm.SEG, mpr.SEG, aut.SEG, alc.SEG, cm.SEG, 'NA')                 AS SEG,
    COALESCE(dm.DIV, mpr.DIV, aut.DIV, alc.DIV, cm.DIV, 'NA')                 AS DIV,
    COALESCE(dm.SUB_DIV, mpr.SUB_DIV, aut.SUB_DIV, alc.SUB_DIV, cm.SUB_DIV, 'NA') AS SUB_DIV,
    mpl.PLAN_V, mpl.PLAN_Q, mpr.LY_V, mpr.LY_Q, mpr.BGT_V, mpr.BGT_Q,
    aut.AUTO_V, aut.AUTO_Q,
    dm.DISP_Q, dm.DISP_V, dm.SALE_PD_Q, dbg.BGT_DISP_Q, sp.SP_DISP_Q,
    dm.AUTO_FIX, dm.MODEL_FIX, dm.LYSP_FIX, dbg.BGT_FIX, sp.PLANNED_FIX, alc.GANDOLA_FIX,
    sp.SP_FLR_BAL,
    dm.REF_SALE_PD_V, dm.REF_GM_PD_V, dm.REF_AREA,
    tr.ACT_L3M_V, tr.ACT_L3M_LY_V, tr.ACT_L6M_V, tr.ACT_L6M_LY_V,
    k.IS_SRC AS N_ROWS,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dm.MODEL_FIX, 0) - 1, 0)) > ${GAP_BAND}, 1, 0) AS N_GAP_MODEL,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dbg.BGT_FIX, 0) - 1, 0)) > ${GAP_BAND}, 1, 0) AS N_GAP_BGT,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dm.LYSP_FIX, 0) - 1, 0)) > ${GAP_BAND}, 1, 0) AS N_GAP_LYSP,
    IFF(sp.FLR IS NOT NULL AND dm.FLR IS NOT NULL AND sp.FLR <> dm.FLR, 1, 0) AS N_FLR_MOVED,
    mpl.SALE_SESSION_ID, mpl.SALE_SESSION_STATUS, aut.AUTO_RUN_ID, dm.DM_SESSION_ID, dm.DM_SAVED_AT,
    sp.SP_SAVE_ID, sp.SP_STATUS, alc.ALC_RUN_ID
  FROM spine k
  LEFT JOIN mpl ON mpl.MONTH_ID = k.MONTH_ID AND mpl.ST_CD = k.ST_CD AND mpl.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN mpr ON mpr.MONTH_ID = k.MONTH_ID AND mpr.ST_CD = k.ST_CD AND mpr.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN aut ON aut.MONTH_ID = k.MONTH_ID AND aut.ST_CD = k.ST_CD AND aut.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN dm  ON dm.MONTH_ID  = k.MONTH_ID AND dm.ST_CD  = k.ST_CD AND dm.MAJ_CAT  = k.MAJ_CAT
  LEFT JOIN dbg ON dbg.MONTH_ID = k.MONTH_ID AND dbg.ST_CD = k.ST_CD AND dbg.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN sp  ON sp.MONTH_ID  = k.MONTH_ID AND sp.ST_CD  = k.ST_CD AND sp.MAJ_CAT  = k.MAJ_CAT
  LEFT JOIN alc ON alc.MONTH_ID = k.MONTH_ID AND alc.ST_CD = k.ST_CD AND alc.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN plan_st ps ON ps.MONTH_ID = k.MONTH_ID AND ps.ST_CD = k.ST_CD
  -- Month-invariant, but only in the months whose plan has the store.
  LEFT JOIN tr  ON ps.ST_CD IS NOT NULL AND tr.ST_CD = k.ST_CD AND tr.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN cat_map cm ON cm.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN st  ON st.ST_CD = k.ST_CD
  LEFT JOIN state_map sm ON sm.M_STATE = st.STATE
  WHERE k.MONTH_ID IN (SELECT MONTH_ID FROM horizon)
)
SELECT
  MONTH_ID, ZONE, REGION, STATE, ST_CD, ST_NM, STORE_STAT, FLR, SEG, DIV, SUB_DIV, MAJ_CAT,
  PLAN_V, PLAN_Q, LY_V, LY_Q, BGT_V, BGT_Q,
  /* SSSG base: the store-month status the snapshot shows, so SSSG and the
     STORE_STAT column always agree. Budget SSSG uses the same rows. */
  IFF(STORE_STAT = 'OLD', PLAN_V, NULL) AS OLD_PLAN_V, IFF(STORE_STAT = 'OLD', LY_V, NULL) AS OLD_LY_V,
  IFF(STORE_STAT = 'OLD', BGT_V, NULL) AS OLD_BGT_V,
  AUTO_V, AUTO_Q,
  DISP_Q, DISP_V, SALE_PD_Q, BGT_DISP_Q, SP_DISP_Q,
  AUTO_FIX, MODEL_FIX, LYSP_FIX, BGT_FIX, PLANNED_FIX, GANDOLA_FIX,
  /* Floor facts, once per month x store x floor. FLR_PLANNED_FIX is the planned
     fixtures of the whole floor, so installed = FLR_BAL_PLANNED + FLR_PLANNED_FIX.
     Module rows sort first (N_ROWS DESC), so the fact stays on the row it always
     sat on; a trend-only row never carries one. */
  IFF(N_ROWS = 1 AND ROW_NUMBER() OVER (PARTITION BY MONTH_ID, ST_CD, FLR ORDER BY N_ROWS DESC, MAJ_CAT) = 1,
      MAX(SP_FLR_BAL) OVER (PARTITION BY MONTH_ID, ST_CD, FLR), NULL)             AS FLR_BAL_PLANNED,
  IFF(N_ROWS = 1 AND ROW_NUMBER() OVER (PARTITION BY MONTH_ID, ST_CD, FLR ORDER BY N_ROWS DESC, MAJ_CAT) = 1,
      SUM(NVL(PLANNED_FIX, 0)) OVER (PARTITION BY MONTH_ID, ST_CD, FLR), NULL)    AS FLR_PLANNED_FIX,
  REF_SALE_PD_V, REF_GM_PD_V, REF_AREA,
  ACT_L3M_V, ACT_L3M_LY_V, ACT_L6M_V, ACT_L6M_LY_V,
  N_GAP_MODEL, N_GAP_BGT, N_GAP_LYSP, N_FLR_MOVED, N_ROWS,
  SALE_SESSION_ID, SALE_SESSION_STATUS, AUTO_RUN_ID, DM_SESSION_ID, DM_SAVED_AT, SP_SAVE_ID, SP_STATUS, ALC_RUN_ID,
  /* The trailing windows this build read (lineage; the same on every row). */
  '${trend.l3m.from}'::DATE AS TR_L3M_FROM, '${trend.l6m.from}'::DATE AS TR_L6M_FROM,
  '${trend.to}'::DATE AS TR_TO, (SELECT ACT_TO FROM tr_cap) AS TR_ACT_TO,
  (SELECT L3M_STORES FROM tr_meta) AS TR_L3M_STORES, (SELECT L6M_STORES FROM tr_meta) AS TR_L6M_STORES,
  (SELECT NO_ACT_MONTHS FROM tr_meta) AS TR_NO_ACT_MONTHS, (SELECT NO_LY_MONTHS FROM tr_meta) AS TR_NO_LY_MONTHS
FROM joined`;
}

/* The snapshot table's columns, in the order buildBaseSql selects them. The DDL
   and the INSERT column list are both generated from this, so they cannot drift. */
const MAT_COLS = [
  ['MONTH_ID', 'NUMBER(6,0)'], ['ZONE', 'VARCHAR'], ['REGION', 'VARCHAR'], ['STATE', 'VARCHAR'],
  ['ST_CD', 'VARCHAR'], ['ST_NM', 'VARCHAR'], ['STORE_STAT', 'VARCHAR'], ['FLR', 'VARCHAR'],
  ['SEG', 'VARCHAR'], ['DIV', 'VARCHAR'], ['SUB_DIV', 'VARCHAR'], ['MAJ_CAT', 'VARCHAR'],
  ['PLAN_V', 'FLOAT'], ['PLAN_Q', 'FLOAT'], ['LY_V', 'FLOAT'], ['LY_Q', 'FLOAT'],
  ['BGT_V', 'FLOAT'], ['BGT_Q', 'FLOAT'], ['OLD_PLAN_V', 'FLOAT'], ['OLD_LY_V', 'FLOAT'], ['OLD_BGT_V', 'FLOAT'],
  ['AUTO_V', 'FLOAT'], ['AUTO_Q', 'FLOAT'],
  ['DISP_Q', 'FLOAT'], ['DISP_V', 'FLOAT'], ['SALE_PD_Q', 'FLOAT'], ['BGT_DISP_Q', 'FLOAT'], ['SP_DISP_Q', 'FLOAT'],
  ['AUTO_FIX', 'FLOAT'], ['MODEL_FIX', 'FLOAT'], ['LYSP_FIX', 'FLOAT'], ['BGT_FIX', 'FLOAT'],
  ['PLANNED_FIX', 'FLOAT'], ['GANDOLA_FIX', 'FLOAT'],
  ['FLR_BAL_PLANNED', 'FLOAT'], ['FLR_PLANNED_FIX', 'FLOAT'],
  ['REF_SALE_PD_V', 'FLOAT'], ['REF_GM_PD_V', 'FLOAT'], ['REF_AREA', 'FLOAT'],
  ['ACT_L3M_V', 'FLOAT'], ['ACT_L3M_LY_V', 'FLOAT'], ['ACT_L6M_V', 'FLOAT'], ['ACT_L6M_LY_V', 'FLOAT'],
  ['N_GAP_MODEL', 'NUMBER'], ['N_GAP_BGT', 'NUMBER'], ['N_GAP_LYSP', 'NUMBER'], ['N_FLR_MOVED', 'NUMBER'],
  ['N_ROWS', 'NUMBER'],
  ['SALE_SESSION_ID', 'VARCHAR'], ['SALE_SESSION_STATUS', 'VARCHAR'], ['AUTO_RUN_ID', 'VARCHAR'],
  ['DM_SESSION_ID', 'VARCHAR'], ['DM_SAVED_AT', 'TIMESTAMP_NTZ'], ['SP_SAVE_ID', 'NUMBER'],
  ['SP_STATUS', 'VARCHAR'], ['ALC_RUN_ID', 'NUMBER'],
  ['TR_L3M_FROM', 'DATE'], ['TR_L6M_FROM', 'DATE'], ['TR_TO', 'DATE'], ['TR_ACT_TO', 'DATE'],
  ['TR_L3M_STORES', 'NUMBER'], ['TR_L6M_STORES', 'NUMBER'], ['TR_NO_ACT_MONTHS', 'VARCHAR'], ['TR_NO_LY_MONTHS', 'VARCHAR'],
];
const MAT_COMMENT = 'RxL Summary snapshot: MONTH_ID x ST_CD x MAJ_CAT, sale plan + auto sale + '
  + 'D-Monthly display/fixtures + space plan + ALC gandola + trailing L3M/L6M actuals side by side. Rebuilt by '
  + 'POST /api/aks-plan360/rxl-refresh (planning-service routes/akash/rxlSummary.js); see db-scripts/421.';

/* No CLUSTER BY: the table is rebuilt whole on every refresh and loaded in
   (MONTH_ID, ST_CD) order, which clusters it for free. Automatic clustering on a
   table that is replaced every time would only bill for re-sorting it.
   TRANSIENT: every refresh drops the previous copy and the next refresh can
   rebuild it, so Time Travel and Fail-safe would only bill for dead copies. */
function matDdl(table, { replace = false } = {}) {
  const cols = MAT_COLS.map(([c, t]) => `  ${c} ${t}`).join(',\n');
  return `CREATE ${replace ? 'OR REPLACE TRANSIENT TABLE' : 'TRANSIENT TABLE IF NOT EXISTS'} ${table} (
${cols}
) COMMENT = '${MAT_COMMENT.replace(/'/g, "''")}'`;
}

/* The columns as sf.ensureColumns takes them. ensureTables adds any the stored
   table lacks (ALTER TABLE ... ADD COLUMN IF NOT EXISTS), so a snapshot built
   by an older version stays readable after a deploy: its new columns read NULL
   (blank measures, never 0) until the next refresh, which the build version in
   the signature asks for. From MAT_COLS, so it cannot drift from the DDL. */
const matColumns = () => MAT_COLS.map(([name, type]) => ({ name, type }));

/** Fill `table` (made by matDdl) from the base SELECT, in read-key order. */
function buildInsertSql(table, baseSql) {
  const cols = MAT_COLS.map(([c]) => c).join(', ');
  return `INSERT INTO ${table} (${cols})
SELECT ${cols} FROM (
${baseSql}
) ORDER BY MONTH_ID, ST_CD, MAJ_CAT`;
}

const STATE_DDL = `CREATE TABLE IF NOT EXISTS ${T_STATE} (
  ID NUMBER PRIMARY KEY, STATUS VARCHAR, SIGNATURE VARCHAR, REFRESHED_AT TIMESTAMP_NTZ,
  REFRESHED_BY VARCHAR, DURATION_MS NUMBER, ROWS_MAT NUMBER, ERROR_MSG VARCHAR, STARTED_AT TIMESTAMP_NTZ
)`;

/* ── Reading ───────────────────────────────────────────────────────────────── */

/**
 * Parse and validate the read parameters shared by /rxl-summary and /rxl-gaps.
 * Returns { error } or { path, parent, level, months, search }.
 *   path    comma list of LEVELS keys, 1..8, no repeats
 *   parent  'KEY:value|KEY:value', each KEY one of the first levels of path, in order
 *   months  comma list of YYYYMM (1..24)
 */
function parseRead(q, { needPath = true } = {}) {
  const path = String(q.path || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (needPath) {
    if (!path.length || path.length > 8) return { error: 'path must list 1 to 8 levels' };
    if (new Set(path).size !== path.length) return { error: 'path repeats a level' };
    const bad = path.find(p => !LEVELS[p]);
    if (bad) return { error: `unknown level ${bad}; allowed: ${Object.keys(LEVELS).join(', ')}` };
  }
  const parent = [];
  const rawParent = String(q.parent || '').trim();
  if (rawParent) {
    // Split only where a level key follows, so a value that itself holds '|' stays whole.
    for (const part of rawParent.split(PARENT_SPLIT_RE)) {
      const i = part.indexOf(':');
      if (i < 1) return { error: `bad parent item ${part}` };
      const key = part.slice(0, i).trim().toUpperCase();
      const value = part.slice(i + 1);
      if (!LEVELS[key]) return { error: `unknown parent level ${key}` };
      if (value.length > 100) return { error: 'parent value too long' };
      parent.push({ key, value });
    }
  }
  if (needPath) {
    if (parent.length >= path.length) return { error: 'this row has no deeper level in the path' };
    for (let i = 0; i < parent.length; i++) {
      if (parent[i].key !== path[i]) return { error: `parent must follow the path: expected ${path[i]} at position ${i + 1}` };
    }
  }
  const months = String(q.months || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!months.length || months.length > 24) return { error: 'months must list 1 to 24 YYYYMM values' };
  if (months.some(m => !isMonthId(m))) return { error: 'months must be YYYYMM' };
  const search = String(q.q || '').trim().slice(0, 60);
  const level = needPath ? path[parent.length] : null;
  return { path, parent, level, months: months.map(Number), search };
}

/* WHERE clause + named binds for the month list, the parent filters and the
   search. Values are binds; identifiers come only from LEVELS. */
function whereOf({ parent, months, search, level }) {
  const parts = [`MONTH_ID IN (${months.map(Number).join(',')})`];
  const binds = {};
  parent.forEach((p, i) => {
    parts.push(`${LEVELS[p.key].col} = @p${i}`);
    binds[`p${i}`] = p.value;
  });
  if (search && level) {
    const L = LEVELS[level];
    const cols = [L.col, L.name].filter(Boolean);
    // Snowflake's ILIKE has no default escape character: without ESCAPE, '\_' matches nothing.
    parts.push(`(${cols.map(c => `${c} ILIKE @q ESCAPE '\\\\'`).join(' OR ')})`);
    binds.q = `%${search.replace(/[\\%_]/g, m => '\\' + m)}%`;
  }
  return { where: parts.join(' AND '), binds };
}

const sumList = () => SUMS.map(c => `SUM(${c}) AS ${c}`).join(', ');

/** Rows of the next level under one parent, per month. */
function buildLevelSql(read) {
  const L = LEVELS[read.level];
  const { where, binds } = whereOf(read);
  const nameSel = L.name ? `, MAX(${L.name}) AS NAME` : ', NULL AS NAME';
  return {
    sql: `SELECT ${L.col} AS K${nameSel}, MONTH_ID, ${sumList()}
          FROM ${T_MAT} WHERE ${where}
          GROUP BY ${L.col}, MONTH_ID`,
    binds,
  };
}

/** The parent's own totals per month (the row the children add up to). */
function buildParentSql(read) {
  const { where, binds } = whereOf({ ...read, search: '' });
  return {
    sql: `SELECT MONTH_ID, ${sumList()} FROM ${T_MAT} WHERE ${where} GROUP BY MONTH_ID`,
    binds,
  };
}

const n = v => (v === null || v === undefined || v === '' ? 0 : Number(v));
/* null = the source has no data here. It stays null through every measure that
   needs it, so a missing save never reads as 0. */
const val = v => (v === null || v === undefined || v === '' ? null : Number(v));
const ratio = (a, b) => (val(a) === null || !val(b) ? null : val(a) / val(b));
const growth = (a, b) => { const r = ratio(a, b); return r === null ? null : r - 1; };
const minus = (a, b) => (val(a) === null || val(b) === null ? null : val(a) - val(b));

/**
 * Derived measures from one bucket of sums. `parent` = the parent's bucket for the
 * same month (shares), `floorSafe` = floor balance may be shown.
 */
function derive(s, parent, floorSafe) {
  const out = {};
  for (const c of SUMS) out[c.toLowerCase()] = val(s[c]);
  out.plan_vs_ly  = growth(s.PLAN_V, s.LY_V);
  out.plan_q_vs_ly = growth(s.PLAN_Q, s.LY_Q);
  out.plan_vs_bgt = growth(s.PLAN_V, s.BGT_V);
  out.auto_vs_plan = growth(s.AUTO_V, s.PLAN_V);
  out.sssg        = growth(s.OLD_PLAN_V, s.OLD_LY_V);
  out.bgt_sssg    = growth(s.OLD_BGT_V, s.OLD_LY_V);
  out.sssg_l3m    = growth(s.ACT_L3M_V, s.ACT_L3M_LY_V);
  out.sssg_l6m    = growth(s.ACT_L6M_V, s.ACT_L6M_LY_V);
  out.str_days    = ratio(s.DISP_Q, s.SALE_PD_Q);
  out.gp_psf      = ratio(s.REF_GM_PD_V, s.REF_AREA);
  out.planned_minus_auto = minus(s.PLANNED_FIX, s.AUTO_FIX);
  const autoOn = n(s.AUTO_FIX) > 0;
  out.auto_vs_model   = autoOn ? growth(s.AUTO_FIX, s.MODEL_FIX) : null;
  out.auto_vs_bgt_fix = autoOn ? growth(s.AUTO_FIX, s.BGT_FIX) : null;
  out.auto_vs_lysp    = autoOn ? growth(s.AUTO_FIX, s.LYSP_FIX) : null;
  const band = v => v !== null && Math.abs(v) > GAP_BAND;
  out.gap_review = {
    model: band(out.auto_vs_model), bgt: band(out.auto_vs_bgt_fix), lysp: band(out.auto_vs_lysp),
  };
  if (floorSafe) {
    // No space-plan save -> no balance, no installed count (not "installed 0").
    const installed = val(s.FLR_BAL_PLANNED) === null ? null : val(s.FLR_BAL_PLANNED) + n(s.FLR_PLANNED_FIX);
    out.flr_bal_planned = val(s.FLR_BAL_PLANNED);
    out.flr_installed   = installed;
    out.flr_bal_auto    = minus(installed, s.AUTO_FIX);
  } else {
    out.flr_bal_planned = null; out.flr_installed = null; out.flr_bal_auto = null;
  }
  delete out.flr_planned_fix;
  if (parent) {
    out.fix_share  = ratio(s.AUTO_FIX, parent.AUTO_FIX);
    out.sale_share = ratio(s.PLAN_V, parent.PLAN_V);
    out.share_gap_pts = out.fix_share === null || out.sale_share === null
      ? null : (out.fix_share - out.sale_share) * 100;
  } else {
    out.fix_share = null; out.sale_share = null; out.share_gap_pts = null;
  }
  return out;
}

/**
 * Month buckets -> the range bucket: FLOWS add up, STOCKS and TRENDS are
 * averaged over the months that have them (a trend is one fixed window repeated
 * on every month, so this takes it once). A column no month has stays null.
 * buildGapSql applies the same rule in SQL (SUM / AVG over month rows).
 */
function rangeTotal(monthRows) {
  const out = {};
  for (const c of FLOWS) {
    const vs = monthRows.map(r => val(r[c])).filter(v => v !== null);
    out[c] = vs.length ? vs.reduce((a, b) => a + b, 0) : null;
  }
  for (const c of [...STOCKS, ...TRENDS]) {
    const vs = monthRows.map(r => val(r[c])).filter(v => v !== null);
    out[c] = vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
  }
  return out;
}

/** True when every level from the root down to `level` keeps whole floors. */
function floorSafeUpTo(path, depthIndex) {
  return path.slice(0, depthIndex + 1).every(k => LEVELS[k].floorSafe);
}

/**
 * Shape the response for one opened row: children rows with per-month and
 * range-total derived measures, and the parent's totals.
 */
function shapeLevel(read, childRows, parentRows) {
  const depth = read.parent.length;
  const safeChild  = floorSafeUpTo(read.path, depth);
  const safeParent = depth === 0 ? true : floorSafeUpTo(read.path, depth - 1);
  const pByMonth = new Map(parentRows.map(r => [Number(r.MONTH_ID), r]));
  const pTotal = rangeTotal(parentRows);

  const byKey = new Map();
  for (const r of childRows) {
    const k = r.K === null || r.K === undefined ? 'NA' : String(r.K);
    if (!byKey.has(k)) byKey.set(k, { key: k, name: r.NAME || null, rows: [] });
    byKey.get(k).rows.push(r);
  }
  const hasChildren = depth + 1 < read.path.length;
  const rows = [...byKey.values()].map(g => {
    const m = {};
    for (const r of g.rows) {
      const id = Number(r.MONTH_ID);
      m[id] = derive(r, pByMonth.get(id), safeChild);
    }
    return {
      key: g.key, name: g.name, level: read.level, has_children: hasChildren,
      m, t: derive(rangeTotal(g.rows), pTotal, safeChild),
    };
  });
  rows.sort((a, b) => (n(b.t.plan_v) - n(a.t.plan_v)) || a.key.localeCompare(b.key));

  const pm = {};
  for (const r of parentRows) pm[Number(r.MONTH_ID)] = derive(r, null, safeParent);
  return {
    level: read.level,
    level_label: LEVELS[read.level].label,
    path: read.path,
    parent: read.parent,
    months: read.months,
    range_rule: 'Over several months sales and counts add up; fixtures, display, floor balance and per-day '
      + 'rates are the average of the months that have them. Trailing actuals (L3M / L6M) are one fixed '
      + 'window, the same in every month, so they are taken once (that same average), never added.',
    rows,
    parent_total: { m: pm, t: derive(pTotal, null, safeParent) },
  };
}

/* ── Biggest gaps ─────────────────────────────────────────────────────────────
   One level, ranked by one gap, with the parent's filters. The ORDER BY and the
   returned GAP both come from this table, never from the request.
   `gap`, `pct`, `keep` and `order` read the range bucket per key (columns named
   as in SUMS, flows summed and stocks averaged over the months, as rangeTotal).
   Window totals (display_ahead_of_sales) are taken over every key BEFORE `keep`
   drops any, so a share here is the same share /rxl-summary shows. */
const GAP_MEASURES = {
  sales_short_of_budget: {
    label: 'Sales plan short of budget (Rs)',
    gap: 'PLAN_V - BGT_V', pct: 'PLAN_V / NULLIF(BGT_V, 0) - 1', order: 'GAP ASC',
    keep: 'BGT_V > 0',
  },
  display_ahead_of_sales: {
    label: 'Display ahead of sales (fixture share - sale share, pts)',
    gap: '(AUTO_FIX / NULLIF(SUM(AUTO_FIX) OVER (), 0) - PLAN_V / NULLIF(SUM(PLAN_V) OVER (), 0)) * 100',
    pct: 'NULL', order: 'GAP DESC NULLS LAST', keep: 'AUTO_FIX > 0',
  },
  auto_vs_model: {
    label: 'Auto vs model fixtures',
    gap: 'AUTO_FIX - MODEL_FIX', pct: 'AUTO_FIX / NULLIF(MODEL_FIX, 0) - 1',
    order: 'ABS(GAP) DESC NULLS LAST', keep: 'AUTO_FIX > 0',
  },
  auto_vs_budget_fix: {
    label: 'Auto vs budget fixtures',
    gap: 'AUTO_FIX - BGT_FIX', pct: 'AUTO_FIX / NULLIF(BGT_FIX, 0) - 1',
    order: 'ABS(GAP) DESC NULLS LAST', keep: 'AUTO_FIX > 0',
  },
  planned_vs_auto: {
    label: 'Planned vs auto fixtures',
    gap: 'PLANNED_FIX - AUTO_FIX', pct: 'PLANNED_FIX / NULLIF(AUTO_FIX, 0) - 1',
    order: 'ABS(GAP) DESC NULLS LAST',
    // Both sides must exist: a store with no space-plan save is not "planned 0".
    keep: 'PLANNED_FIX IS NOT NULL AND AUTO_FIX IS NOT NULL AND (PLANNED_FIX > 0 OR AUTO_FIX > 0)',
  },
  str_out_of_band: {
    label: `Display cover outside ${STR_LOW}-${STR_HIGH} days`,
    gap: 'DISP_Q / NULLIF(SALE_PD_Q, 0)', pct: 'NULL',
    order: `GREATEST(GAP - ${STR_HIGH}, ${STR_LOW} - GAP) DESC NULLS LAST`,
    keep: `SALE_PD_Q > 0 AND (GAP > ${STR_HIGH} OR GAP < ${STR_LOW})`,
  },
  plan_vs_ly: {
    label: 'Sales plan vs LY (Rs)',
    gap: 'PLAN_V - LY_V', pct: 'PLAN_V / NULLIF(LY_V, 0) - 1', order: 'GAP ASC',
    keep: 'LY_V > 0',
  },
  floor_moved: {
    label: 'Categories the space plan put on another floor than D-Monthly',
    gap: 'N_FLR_MOVED', pct: 'N_FLR_MOVED / NULLIF(N_ROWS, 0)',
    order: 'GAP DESC', keep: 'N_FLR_MOVED > 0',
  },
};

const GAP_OUT = ['PLAN_V', 'BGT_V', 'LY_V', 'AUTO_FIX', 'MODEL_FIX', 'BGT_FIX', 'PLANNED_FIX', 'DISP_Q', 'SALE_PD_Q'];

function buildGapSql(q) {
  const level = String(q.level || '').trim().toUpperCase();
  if (!Object.hasOwn(LEVELS, level)) return { error: `unknown level ${level}` };
  const measure = String(q.measure || '');
  // hasOwn: 'constructor' or '__proto__' must not pass as a measure.
  if (!Object.hasOwn(GAP_MEASURES, measure)) {
    return { error: `unknown measure; allowed: ${Object.keys(GAP_MEASURES).join(', ')}` };
  }
  const G = GAP_MEASURES[measure];
  const read = parseRead(q, { needPath: false });
  if (read.error) return read;
  if (read.parent.some(p => p.key === level)) return { error: 'level is already fixed by parent' };
  const limit = Math.min(Math.max(1, Math.floor(Number(q.limit)) || 20), 100);
  const L = LEVELS[level];
  const { where, binds } = whereOf({ ...read, level, search: '' });
  const nameSel = L.name ? `MAX(${L.name})` : 'NULL';
  return {
    level, measure, label: G.label, limit,
    sql: `WITH m AS (
            SELECT ${L.col} AS K, ${nameSel} AS NAME, MONTH_ID, ${sumList()}
            FROM ${T_MAT} WHERE ${where}
            GROUP BY ${L.col}, MONTH_ID
          ), r AS (
            SELECT K, MAX(NAME) AS NAME,
                   ${FLOWS.map(c => `SUM(${c}) AS ${c}`).join(', ')},
                   ${[...STOCKS, ...TRENDS].map(c => `AVG(${c}) AS ${c}`).join(', ')}
            FROM m GROUP BY K
          ), g AS (
            SELECT r.*, ${G.gap} AS GAP, ${G.pct} AS PCT FROM r
          )
          SELECT K, NAME, GAP, PCT, ${GAP_OUT.join(', ')}
          FROM g WHERE ${G.keep}
          ORDER BY ${G.order}, K
          LIMIT ${limit}`,
    binds,
  };
}

/* Per-month provenance, read off the snapshot: which save of each module
   answered. Cheap (one GROUP BY over the clustered table). */
const LINEAGE_SQL = `SELECT MONTH_ID,
    COUNT(*) AS ROWS_TOTAL, COUNT(DISTINCT ST_CD) AS STORES,
    MAX(SALE_SESSION_ID) AS SALE_SESSION_ID, MAX(SALE_SESSION_STATUS) AS SALE_SESSION_STATUS,
    COUNT(DISTINCT SALE_SESSION_ID) AS SALE_SESSIONS,
    MAX(AUTO_RUN_ID) AS AUTO_RUN_ID,
    COUNT(DISTINCT DM_SESSION_ID) AS DM_SESSIONS, MAX(DM_SAVED_AT) AS DM_SAVED_AT, MIN(DM_SAVED_AT) AS DM_SAVED_FROM,
    MAX(SP_SAVE_ID) AS SP_SAVE_ID, MAX(SP_STATUS) AS SP_STATUS,
    COUNT(DISTINCT ALC_RUN_ID) AS ALC_RUNS, MAX(ALC_RUN_ID) AS ALC_RUN_ID,
    SUM(IFF(PLAN_V IS NULL, 0, 1)) AS HAS_SALE, SUM(IFF(AUTO_FIX IS NULL, 0, 1)) AS HAS_DM,
    SUM(IFF(PLANNED_FIX IS NULL, 0, 1)) AS HAS_SP, SUM(IFF(GANDOLA_FIX IS NULL, 0, 1)) AS HAS_ALC,
    SUM(IFF(AUTO_V IS NULL, 0, 1)) AS HAS_AUTO,
    /* The trailing windows and what the build found in them, the same on every
       row: comparable stores per window (0 = the source had actual sale but no
       store passed, e.g. an LY month never loaded; see TR_NO_LY_MONTHS), and
       the window months with no actual or no LY at all. */
    TO_VARCHAR(MAX(TR_L3M_FROM), 'YYYY-MM-DD') AS TR_L3M_FROM, TO_VARCHAR(MAX(TR_L6M_FROM), 'YYYY-MM-DD') AS TR_L6M_FROM,
    TO_VARCHAR(MAX(TR_TO), 'YYYY-MM-DD') AS TR_TO, TO_VARCHAR(MAX(TR_ACT_TO), 'YYYY-MM-DD') AS TR_ACT_TO,
    MAX(TR_L3M_STORES) AS L3M_STORES, MAX(TR_L6M_STORES) AS L6M_STORES,
    MAX(TR_NO_ACT_MONTHS) AS TR_NO_ACT_MONTHS, MAX(TR_NO_LY_MONTHS) AS TR_NO_LY_MONTHS
  FROM ${T_MAT} GROUP BY MONTH_ID ORDER BY MONTH_ID`;

/* What changes the snapshot's inputs, cheap enough to check on every page load.
   SYSTEM$LAST_CHANGE_COMMIT_TIME is Snowflake's own last-DML token for a table (for
   a view, its tables'), so edits made IN PLACE count too: making a month live
   (MONTH_PLAN_APPROVAL behind VW_MONTH_PLAN_LIVE), a space-plan accept / reject /
   revert (SP_SAVE_LOG.STATUS), a session review status. A save-log high-water mark
   would miss all of them. ALC keeps its high-water mark: parity runs write
   ALC_RUN / ALC_RESULT every few minutes and are not a plan.
   Left out on purpose: the store masters (a nightly sync rewrites them whether or
   not a region changed, which would mark the snapshot stale every day).
   The day ref table is not in the commit-time list either: it is reloaded for
   the CURRENT month, which the trailing windows never read. What they read is
   covered by the IST month (in SIGNATURE_SQL: a new month moves both windows)
   and TREND_SIG_SQL, the cut day of the last closed month by the build's own
   rule (cutDayCtes), so a late load that completes a day moves it. A restated
   older month is not caught; `force` rebuilds.
   TWO QUERIES, on purpose. SIGNATURE_SQL never touches the day ref table, so if
   that table cannot be read (grants lost, table recreated) /rxl-months still
   answers: the route puts '-' in place of the trend part and says stale, and a
   refresh stops with a message naming the table. composeSignature joins them.
   SIGNATURE_SQL also returns Snowflake's own India date (IST_TODAY), which the
   refresh gives trendWindows, so the windows follow the same clock as the
   signature, never the app server's. */
const SIGNATURE_SOURCES = [
  `${GOLD}.VW_MONTH_PLAN_LIVE`, `${GOLD}.GLD_MONTH_PLAN_APPROVED`, `${OPS}.MONTH_PLAN_SAVE_LOG`,
  `${GOLD}.VW_AUTO_SALE_LIVE`,
  'V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO', 'V2RETAIL.BRONZE.ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET',
  `${OPS}.SP_SAVE_LOG`,
];
/* Bump when the build's logic changes: it is part of the signature, so the page
   says "stale" and a refresh rebuilds with the new code instead of answering
   "nothing has changed". */
const BUILD_VERSION = '2026-10-01.2';
const IST_TODAY = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE";
const IST_MONTH = `DATE_TRUNC('month', ${IST_TODAY})`;
const SIGNATURE_SQL = `
  SELECT '${BUILD_VERSION}' || '|' || ${SIGNATURE_SOURCES.map(t => `COALESCE(TO_VARCHAR(SYSTEM$LAST_CHANGE_COMMIT_TIME('${t}')), '-')`).join(" || '|' ||\n         ")} || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(COMPLETED_AT)) FROM ${OPS}.ALC_RUN WHERE STATUS = 'DONE' AND NOT COALESCE(IS_PARITY_RUN, FALSE)), '-') || '|' ||
         TO_VARCHAR(${IST_MONTH}, 'YYYYMM') AS SIG,
         TO_VARCHAR(${IST_TODAY}, 'YYYY-MM-DD') AS IST_TODAY`;
/* The cut day of the last closed month (IST), or '-' when it has none. */
const TREND_SIG_SQL = `WITH ${cutDayCtes({
  from: `DATEADD(month, -1, ${IST_MONTH})`, to: `DATEADD(day, -1, ${IST_MONTH})`, days: 'sg_days', cap: 'sg_cap',
})}
SELECT COALESCE(TO_VARCHAR(ACT_TO, 'YYYY-MM-DD'), '-') AS TREND_SIG FROM sg_cap`;
/** SIG of SIGNATURE_SQL + TREND_SIG of TREND_SIG_SQL; '-' when the trend part could not be read. */
const composeSignature = (base, trendSig) => `${base}|${trendSig === null || trendSig === undefined ? '-' : trendSig}`;

/* ── Measures ─────────────────────────────────────────────────────────────────
   The derived measures derive() returns, for the page's column picker. `unit`:
   pct (a growth or share, as a fraction), pts, days, rs_psf, fix (fixtures).
   `window` names the trailing window whose label /rxl-months adds. `range` is
   how a month range is read. Every ratio is taken from sums at the level read. */
const MEASURES = [
  { key: 'plan_vs_ly', label: 'Plan vs LY', unit: 'pct', range: 'sum',
    hint: 'Sale plan value / LY same-period sale - 1. All stores, new stores included.' },
  { key: 'plan_q_vs_ly', label: 'Plan qty vs LY', unit: 'pct', range: 'sum',
    hint: 'Sale plan quantity / LY same-period quantity - 1. All stores.' },
  { key: 'plan_vs_bgt', label: 'Plan vs budget', unit: 'pct', range: 'sum',
    hint: 'Sale plan value / budget - 1.' },
  { key: 'auto_vs_plan', label: 'Auto vs plan', unit: 'pct', range: 'sum',
    hint: 'Auto sale (live run) / sale plan - 1.' },
  { key: 'sssg', label: 'SSSG plan', unit: 'pct', range: 'sum',
    hint: 'Comparable stores only (STAT OLD for the month): plan / LY - 1.' },
  { key: 'bgt_sssg', label: 'SSSG budget', unit: 'pct', range: 'sum',
    hint: 'Comparable stores only (STAT OLD for the month): budget / LY - 1.' },
  { key: 'sssg_l3m', label: 'SSSG L3M actual', unit: 'pct', range: 'once', window: 'l3m',
    hint: 'Actual sale of stores that sold in every one of the last 3 closed months and in the same '
      + 'months last year, / the same stores\' LY same period - 1. The same in every month column.' },
  { key: 'sssg_l6m', label: 'SSSG L6M actual', unit: 'pct', range: 'once', window: 'l6m',
    hint: 'As L3M, over the last 6 closed months (a store must have sold in all six, both years).' },
  { key: 'str_days', label: 'Display cover (days)', unit: 'days', range: 'avg',
    hint: 'Display stock / sale per day (D-Monthly).' },
  { key: 'gp_psf', label: 'GP PSF', unit: 'rs_psf', range: 'avg',
    hint: 'LYSP GM per day / area (D-Monthly reference).' },
  { key: 'planned_minus_auto', label: 'Planned - auto fixtures', unit: 'fix', range: 'avg',
    hint: 'Space plan planned fixtures - D-Monthly auto fixtures.' },
  { key: 'auto_vs_model', label: 'Auto vs model fixtures', unit: 'pct', range: 'avg',
    hint: 'Auto fixtures / model fixtures - 1. Flagged past +/-30%.' },
  { key: 'auto_vs_bgt_fix', label: 'Auto vs budget fixtures', unit: 'pct', range: 'avg',
    hint: 'Auto fixtures / budget fixtures - 1. Flagged past +/-30%.' },
  { key: 'auto_vs_lysp', label: 'Auto vs LYSP fixtures', unit: 'pct', range: 'avg',
    hint: 'Auto fixtures / LY same-period fixtures - 1. Flagged past +/-30%.' },
  { key: 'fix_share', label: 'Fixture share', unit: 'pct', range: 'avg',
    hint: 'Share of the parent row\'s auto fixtures.' },
  { key: 'sale_share', label: 'Sale share', unit: 'pct', range: 'sum',
    hint: 'Share of the parent row\'s sale plan.' },
  { key: 'share_gap_pts', label: 'Display ahead of sales (pts)', unit: 'pts', range: 'avg',
    hint: 'Fixture share - sale share, in points.' },
  { key: 'flr_bal_planned', label: 'Floor balance (planned)', unit: 'fix', range: 'avg',
    hint: 'Installed - planned fixtures (space plan), whole floors only.' },
  { key: 'flr_installed', label: 'Installed fixtures', unit: 'fix', range: 'avg',
    hint: 'Floor balance + planned fixtures on the floor, whole floors only.' },
  { key: 'flr_bal_auto', label: 'Floor balance (auto)', unit: 'fix', range: 'avg',
    hint: 'Installed - auto fixtures, whole floors only.' },
];

/* The space-plan save per month: latest ACCEPTED, else latest (PENDING), WITH
   FLOOR saves only, and only tables that carry the planned-fixture column. */
const SP_SAVES_SQL = `
  SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID, COALESCE(UPPER(TRIM(l.STATUS)), 'ACCEPTED') AS STATUS
  FROM (
    SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, STATUS,
           ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))
                              ORDER BY IFF(COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED', 0, 1),
                                       SAVED_AT DESC, ID DESC) AS RN
    FROM ${OPS}.SP_SAVE_LOG
    WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
      AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') IN ('ACCEPTED', 'PENDING')
      AND COALESCE(TRY_PARSE_JSON(FILTER_JSON):with_floor::BOOLEAN, TRUE) = TRUE
  ) l
  JOIN V2RETAIL.INFORMATION_SCHEMA.COLUMNS c
    ON c.TABLE_SCHEMA = 'AKS_GOLD' AND c.TABLE_NAME = l.TABLE_NAME AND c.COLUMN_NAME = 'FINAL FIX WITH INC (PUR)'
  WHERE l.RN = 1
  ORDER BY l.PLAN_MONTH`;

module.exports = {
  GOLD, MAT_NAME, T_MAT, T_STATE, T_DAY_REF, LEVELS, SUMS, GAP_BAND, GAP_MEASURES, MAT_COLS, STATE_DDL, MEASURES,
  matDdl, matColumns, buildInsertSql,
  LINEAGE_SQL, SIGNATURE_SQL, TREND_SIG_SQL, composeSignature, SP_SAVES_SQL, ALC_RUNS_SQL, BUILD_VERSION,
  planMonthToId, isMonthId, spArmSql, buildBaseSql, parseRead, whereOf,
  FLOWS, STOCKS, TRENDS,
  trendWindows, trendLabel, trendInfo, trendCtes, cutDayCtes, CUT_LOOKBACK, CUT_COVERAGE,
  buildLevelSql, buildParentSql, derive, rangeTotal, floorSafeUpTo, shapeLevel, buildGapSql,
};
