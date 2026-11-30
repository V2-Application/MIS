'use strict';
/* ============================================================================
   akash/autoSaleNew.js — AKASH SIR MODULE : Auto Sale New (the MRST engine)
   ----------------------------------------------------------------------------
   Mounted under /api/aks-saleplan (same prefix as akash/autoSale.js, so no
   gateway allowlist or rate-limit edits):

     GET  /auto-sale-new/params            saved parameters (or the defaults)
     POST /auto-sale-new/params            save a new parameter set
     GET  /auto-sale-new/setup             default as-of, blocks, months + the
                                           budget session each month would use
     POST /auto-sale-new/compute           run (background job)
     GET  /auto-sale-new/status/:jobId
     GET  /auto-sale-new/runs              run history
     GET  /auto-sale-new/result            the output grid (one month)
     GET  /auto-sale-new/result/distinct
     GET  /auto-sale-new/stock-dates       the Store Stock saved dates (Configuration -> Opening stock)

   TRANSFER IN COLUMNS (24-Oct-2026, the user's Book1322.xlsx): after the sale every run works
   the Monthly Transfer In algorithm on its own auto sale - 18 columns, akash/autoSaleNewTrf.js.

   ── WHAT IT REPRODUCES ──────────────────────────────────────────────────────
   "AUTO MR-ST-MJ-SALE-&-STK-REPORT-20-SEP-2026.xlsb", sheet MRST_MAJ_CAT,
   row 18 (the algorithm row). One row per store x MAJ_CAT. Checked by hand on
   the sheet's own rows (HA10 x HF_BED SHEET: Sep 32 -> RXL 43.53, Oct 33.48,
   Nov 43.25; HB69 x LS_NAIL_PAINT NEW-2: REM 5.6/day).

   Per-day references, each with the GM-floor revision (CK / DC / DW):
     rev(q) = q                               when GM% >= 30%
            = q x MAX(30%, V / ((V-GM)/0.70))  otherwise
     L-7  (role 'main')     / MIN(block days, days since open)  -> CK   (sheet G, 13-Oct-2026)
     MTD  (role 'mtd')      / MTD days                         -> DC, CZ, CY
     L-30 (role 'fallback') / block days (30, flat)             -> DW   (sheet BQ, 13-Oct-2026)

   BASE MONTH (the as-of month: MTD actual + remaining days)
     HT  LW GR% SALES = MAX(CK,0) x age(NEW-2 .7, NEW-1 .9) x MAX(ssn floor, sub-div GR%)
     HV  BGT SALES    = BGT/day x (W,PW 50% | else 0), non-UPC, only when DC = 0
     HX  = MAX(HT, HV, 0)
     HY  = CK > 0 ? MIN(HX, 3 x CK) : MAX(30% x DW, HX)
     IC  = UPC ? BGT/day : HY
     IM  = UPC ? IC x month days : IC x REM days   (GM seg with no display -> 0)
     IO  AUTO_Q = MTD_Q + IM            IP AUTO_V = MTD_V + IM x ASP
     FL  AUTO_PD = AUTO_Q / (MTD days + REM days)   <- what projections grow from
     IU  FINAL_V = RXL = 0 ? 0 : MAX(MTD_V, AUTO_V / store AUTO_V x RXL)
     IV  FINAL_Q = display <= 0 ? MTD_Q : FINAL_V / ASP

   PROJECTION MONTH k (every one grows from the BASE month's FL, not k-1)
     GR%   = BGT/day_k / BGT/day_base - 1  (both >= 1/day, OC >= 0), else -100%
             clamped to [APP -100% | -50%, season cap_k]
     BGT   = BGT/day_k x season factor_k (k=1: NEW-1/NEW-2 take 90%)
     ALGO  = base AUTO SALE Q PD (BK) x (1 + GR%)   (was FL until 18-Nov-2026)
     STR   = display_k / 120        (k=1 only, and only when CK = 0)
     AUTO_PD = UPC ? BGT/day_k : MAX(BGT, ALGO[, STR])
     AUTO_Q  = AUTO_PD x days_k (GM seg with no display -> 0)
     FINAL_V = k=1 'scale'  : AUTO_V / store AUTO_V x RXL      (up or down)
               k>1 'capDown': AUTO_V / store AUTO_V x MIN(store, RXL)

   ── WHERE THE INPUTS COME FROM (Snowflake, AKS only) ─────────────────────────
     actuals      AKS_SILVER.SLV_FCT_DAY_REF over the three role blocks
     budget       Month Plan Live (AKS_GOLD.VW_MONTH_PLAN_LIVE session),
                  WITH_STR_FINAL_Q / _V. A month Live does not carry (Live is
                  the newest session per FY) falls back to the newest saved
                  session that has it — the run records which, per month.
     display      AKS_SILVER.SLV_STORE_MONTH_DISP (BGT_DISP_FIX, DISP_QTY)
     RXL          AKS_SILVER.SLV_STORE_RXL (lakhs)
     STAT         store master STATUS, with NEW-2 = opened within 28 days of the
                  as-of (the sheet's 18 NEW-2 stores all opened 24-Aug..20-Sep)
     season       product SSN, HW/MW mapped to W (the sheet's Q column does it)
     ASP          product ASP. The sheet swaps in an MRDC ASP for W/PW; there is
                  no Snowflake source for it (user, 2026-09-26: use ASP for now).

   ── DELIBERATE DIFFERENCES FROM THE SHEET ────────────────────────────────────
     * A month with NO RXL row: the sheet writes 0 for every row of the store.
       Default here is to leave the month uncapped (rxlMissing 'skip') — the
       RXL table carries no SEP-2026 at all today. 'zero' restores the sheet.
     * The compute always runs the whole universe: the RXL cap normalises across
       a store's categories, so a category-filtered run would scale wrongly.
       Filters apply to the result grid only.
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const TRF = require('./autoSaleNewTrf');
const { requirePermission } = require('../../middleware/rbac');
/* Approving / unapproving a month republishes the MIS report views that read VW_AUTO_SALE_LIVE. */
const { republishMisViews } = require('../../utils/misRepublish');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);
// the product master's SSN list (SSN_COLS) before any route reads or saves a card: cached 10 min, never fails
router.use('/auto-sale-new', (req, res, next) => { refreshSsnCols().then(() => next(), () => next()); });

const S = sf.SCHEMA.SILVER;
const G = sf.SCHEMA.GOLD;
const O = sf.SCHEMA.OPS;

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const T_STORE   = `${S}.VW_DIM_STORE_PLANNING`;
/* Opening date from the MIS store master (user, 16-Nov-2026): OP_DATE = SLV_MIS_STORE_MASTER.ST_OP_DT,
   falling back to the planning master's OP_DATE where MIS has no date (UPC stores, ST-CD-* placeholders).
   Same rows and columns as T_STORE otherwise; every OP_DATE use (STAT, REV STS, MTD / L-7 / REM days) reads it. */
const T_MIS_STORE = `${S}.SLV_MIS_STORE_MASTER`;
const T_STORE_OP = `(SELECT d.* EXCLUDE (OP_DATE), COALESCE(m.ST_OP_DT, d.OP_DATE) AS OP_DATE
    FROM ${T_STORE} d
    LEFT JOIN (SELECT UPPER(TRIM(ST_CD)) AS K, MAX(ST_OP_DT) AS ST_OP_DT FROM ${T_MIS_STORE} GROUP BY 1) m
      ON m.K = UPPER(TRIM(d.ST_CD)))`;
const T_PROD    = `${S}.SLV_DIM_PRODUCT`;
const T_DAYREF  = `${S}.SLV_FCT_DAY_REF`;
const T_DISP    = `${S}.SLV_STORE_MONTH_DISP`;
const T_RXL     = `${S}.SLV_STORE_RXL`;
const T_MPR     = `${G}.GLD_MONTH_PLAN_RESULT`;
// The approved month plan's own table (db-scripts/413), not VW_MONTH_PLAN_LIVE.
const T_LIVE    = `${G}.GLD_MONTH_PLAN_APPROVED`;
const T_MP_LOG  = `${O}.MONTH_PLAN_SAVE_LOG`;
const T_PARAMS  = `${O}.AUTO_SALE_NEW_PARAMS`;
const T_RUN     = `${O}.AUTO_SALE_NEW_RUN`;
const T_OUT     = `${G}.AUTO_SALE_NEW_PLAN`;
/* Fixture inputs (db-scripts/456): APF from the store master (T_STORE), FINAL
   DENSITY from the base month's newest Space Plan save (SP_SAVE_LOG names its
   table), store stock at LGORT 0001. */
const T_SP_LOG  = `${O}.SP_SAVE_LOG`;
const T_STOCK   = `${sf.SCHEMA.SILVER.split('.')[0]}.BRONZE.ET_STOCK_DATA`;
const T_ARTMC   = `${S}.V_AKS_ART_MAJCAT`;
const T_PM      = 'V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP';   // the Sub-Grid's article -> grid value: the stored copy of SILVER.VW_PRODUCT_MASTER (20-Nov-2026)
/* LW VS REM (db-scripts/458, AUTO SALE sheet BY): the store x sub-div x SSN day shape. */
const T_DWC     = `${S}.SLV_DAY_WISE_CONTRIBUTION`;
/* Saved / approved / live — the Monthly Sale Plan's model (MONTH_PLAN_SAVE_LOG +
   MONTH_PLAN_APPROVAL + VW_MONTH_PLAN_LIVE), on Auto Sale's own tables:
     every DONE run is a saved session;
     AUTO_SALE_NEW_APPROVAL names, per MONTH, the run that month is taken from;
     VW_AUTO_SALE_LIVE returns the approved months and nothing else — a month
     nobody approved is absent, with no fallback to the newest run (the same
     rule as db-scripts/362). */
const T_APPR     = `${O}.AUTO_SALE_NEW_APPROVAL`;
const T_APPR_LOG = `${O}.AUTO_SALE_NEW_APPROVAL_LOG`;
const V_LIVE     = `${G}.VW_AUTO_SALE_LIVE`;
/* Transfer In columns (autoSaleNewTrf.js): their inputs that are not the sale, and the opening stock */
const T_OPSTK    = `${G}.AUTO_SALE_NEW_OPSTK`;    // a run's rebuilt OP STOCK (Store Stock TOTAL of the picked date)
const T_STK_META = `${S}.SLV_ST_STOCK_LOC_META`;  // the Store Stock page's saved dates
const TRF_T = {
  out: T_OUT, opstk: T_OPSTK,
  disp: `${S}.SLV_MTF_REVISED_DISP_QTY`, cover: `${S}.SLV_MTF_STORE_COVER_DAYS_LONG`, store: `${S}.SLV_TRF_STORE_MASTER`,
};

const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const KEEP_RUNS = 10;   // UNAPPROVED runs kept with their rows; an approved run is never pruned
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";

const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';

/* ── Optional scope (05-Nov-2026, the pipeline's "Optional scope", as on Gen-Art Colour) ──────────────
   { states, stores, statuses, segments, divisions, subDivisions, categories } — empty = the whole estate.
   STORE keys narrow the compute itself (X0's store master): every window of buildSql is PARTITION BY ST_CD,
   so a store left in plans exactly as in a full run. PRODUCT keys are applied AFTER the compute (the run's
   rows outside them are deleted): STORE_V, BTM_UP_RXL and the store PSF sum every category of the store,
   so filtering categories first would change the kept rows. A scoped run is never approvable (approveMonths):
   Live swaps whole months and would lose every store / category outside the scope. */
const SCOPE_STORE_KEYS = ['states', 'stores', 'statuses'];
const SCOPE_PROD_KEYS = ['segments', 'divisions', 'subDivisions', 'categories'];
function normScope(sc) {
  const s = sc && typeof sc === 'object' ? sc : {};
  const out = {};
  for (const k of [...SCOPE_STORE_KEYS, ...SCOPE_PROD_KEYS]) {
    const v = [...new Set((Array.isArray(s[k]) ? s[k] : []).map(x => String(x ?? '').trim()).filter(Boolean))].slice(0, 2000);
    if (v.length) out[k] = k === 'statuses' ? v.map(x => x.toUpperCase()) : v;
  }
  return Object.keys(out).length ? out : null;
}
const scopeHasStore = s => !!s && SCOPE_STORE_KEYS.some(k => s[k]?.length);
const scopeHasProd = s => !!s && SCOPE_PROD_KEYS.some(k => s[k]?.length);
const scopeIn = arr => arr.map(v => `'${esc(v, 120)}'`).join(', ');
/* store master predicate (alias a); a blank STATUS reads as OLD, as the STAT column does */
function scopeStoreSql(s, a = 's') {
  if (!scopeHasStore(s)) return '';
  const w = [];
  if (s.stores?.length) w.push(`${a}.ST_CD IN (${scopeIn(s.stores)})`);
  if (s.states?.length) w.push(`${a}.STATE IN (${scopeIn(s.states)})`);
  if (s.statuses?.length) w.push(`COALESCE(NULLIF(UPPER(TRIM(${a}.STATUS)), ''), 'OLD') IN (${scopeIn(s.statuses)})`);
  return w.join(' AND ');
}
/* the run's output columns (SEG / DIV / SUB_DIV / MAJ_CAT) — the rows to KEEP */
function scopeProdSql(s) {
  if (!scopeHasProd(s)) return '';
  const w = [];
  if (s.segments?.length) w.push(`SEG IN (${scopeIn(s.segments)})`);
  if (s.divisions?.length) w.push(`"DIV" IN (${scopeIn(s.divisions)})`);
  if (s.subDivisions?.length) w.push(`SUB_DIV IN (${scopeIn(s.subDivisions)})`);
  if (s.categories?.length) w.push(`MAJ_CAT IN (${scopeIn(s.categories)})`);
  return w.join(' AND ');
}
/* delete a just-computed run's rows outside the product scope (NULL hierarchy = outside) */
async function applyProdScope(table, runId, scope) {
  const keep = scopeProdSql(scope);
  if (!keep) return;
  await sf.query(`DELETE FROM ${table} WHERE RUN_ID = ${Number(runId)} AND NOT COALESCE(${keep}, FALSE)`, {}, { warehouse: WH, timeout: 900 });
}
const scopeLabel = s => (s ? Object.entries(s).map(([k, v]) => `${k}: ${v.length > 3 ? `${v.length} picked` : v.join(', ')}`).join(' · ') : '');
/* refuse to approve a scoped run (both engines' approve paths) */
function assertNotScoped(scopeJson) {
  const s = typeof scopeJson === 'string' ? (() => { try { return JSON.parse(scopeJson); } catch { return null; } })() : scopeJson;
  if (s && typeof s === 'object' && Object.keys(s).length) {
    throw Object.assign(new Error(`This run is scoped (${scopeLabel(s)}) — it holds only part of the estate and cannot become Live. Run it without a scope to approve.`), { status: 400 });
  }
}

/* ── dates ──────────────────────────────────────────────────────────────── */
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = s => new Date(`${s}T00:00:00Z`);
const addD = (d, n) => new Date(d.getTime() + n * 86400000);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthLabel = d => `${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;           // 'SEP-2026'
const monthFirst = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const monthAdd = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const daysIn = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
const spanDays = (a, b) => Math.round((parse(b) - parse(a)) / 86400000) + 1;
function parseMonthLabel(s) {
  const m = /^([A-Z]{3})-(\d{4})$/.exec(String(s || '').trim().toUpperCase());
  if (!m || MON.indexOf(m[1]) < 0) return null;
  return new Date(Date.UTC(Number(m[2]), MON.indexOf(m[1]), 1));
}
function istToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}
/* The as-of is a closed day: yesterday (IST) at the latest, never today or a future date. */
const istYesterday = () => ymd(addD(parse(istToday()), -1));

/* ══════════════════════════════════════════════════════════════════════════
   PARAMETERS — the sheet's constants, FIXED in the algorithm
   ══════════════════════════════════════════════════════════════════════════
   User, 24-Oct-2026: the Parameters panel is removed and every constant below is
   hardcoded at these values (they equal what was saved that day, so runs do not
   change). normParams() forces them on every read, save and run: a posted or an
   older saved value is ignored. Only the step-2 cards stay editable and saved -
   CARD_KEYS: the REV STS x Season BGT tables, LW GR months and SSN % per month. */
const SEASONS = ['W', 'PW', 'OC', 'S', 'A'];
/* SSN COLUMNS FROM THE PRODUCT MASTER (user, 10-Nov-2026): the BGT consideration table, the LW GR
   months and the SSN % growth table have one column per SSN value the product master
   (SLV_DIM_PRODUCT) holds today, plus DEF ("other"). They were fixed at HW, MW, PW, OC, S, A, SSNL
   (14-Oct-2026); the master has since moved to W (no HW / MW at all), so the 115 W categories fell
   through to DEF and the HW / MW cells did nothing. Read every 10 minutes; until the first read
   (or if it fails) the list is SSN_FALLBACK. A saved table with HW / MW but no W gives W the HW value
   (MW if no HW); HW / MW are then dropped unless the master has them again. */
const SSN_ORDER = ['W', 'HW', 'MW', 'PW', 'OC', 'S', 'A', 'SSNL'];
const SSN_FALLBACK = ['W', 'PW', 'OC', 'S', 'A', 'SSNL'];
let SSN_COLS = SSN_FALLBACK.slice();
let ssnReadAt = 0;
async function refreshSsnCols() {
  if (Date.now() - ssnReadAt < 10 * 60 * 1000) return SSN_COLS;
  try {
    const rs = await sf.query(`SELECT DISTINCT UPPER(TRIM(SSN)) AS S FROM ${T_PROD} WHERE NULLIF(TRIM(SSN), '') IS NOT NULL`);
    const vals = rs.map(r => String(r.S)).filter(v => /^[A-Z0-9-]{1,12}$/.test(v) && v !== 'DEF');
    const rank = v => (SSN_ORDER.includes(v) ? SSN_ORDER.indexOf(v) : SSN_ORDER.length);
    if (vals.length) SSN_COLS = vals.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).slice(0, 25);
    ssnReadAt = Date.now();
  } catch (e) {
    console.error('[auto-sale-new] product SSN read failed:', e.message || e);
  }
  return SSN_COLS;
}
/** HW / MW of a table saved before the master moved to W: W takes HW (else MW) when it has no value. */
function foldHwMw(o) {
  if (o.W === undefined) {
    if (o.HW !== undefined) o.W = o.HW;
    else if (o.MW !== undefined) o.W = o.MW;
  }
  for (const c of ['HW', 'MW']) if (!SSN_COLS.includes(c)) delete o[c];
  return o;
}

const DEFAULT_PARAMS = Object.freeze({
  revGmPct: 0.30,        // at or above this GM% the quantity stands
  revValFactor: 0.70,    // (V - GM) / 0.70
  revMinFactor: 0.30,    // floor of the revision multiplier
  seasonMap: { HW: 'W', MW: 'W' },
  new2Days: 28,          // opened within N days of the as-of -> NEW-2
  new1Days: 0,           // 0 = off (the sheet has no NEW-1 store)
  ageFactor: { 'NEW-2': 0.70, 'NEW-1': 0.90 },
  /* NEW-2 age in LW GR per season (user, 16-Nov-2026): W / PW stores take 100 %; a season not listed keeps
     ageFactor['NEW-2']. Raw product SSN first, then the algorithm season (HW / MW map to W). */
  new2AgeSsn: { W: 1, PW: 1 },
  lwSeasonFloor: { W: 1, PW: 1, OC: 0.30, S: 0.30, A: 0.30, DEF: 1 },
  subDivGr: 1.0,
  baseBgtFactor: { W: 0.50, PW: 0.50, OC: 0, S: 0, A: 0, DEF: 0 },
  capMult: 3,
  l30Floor: 0.30,
  grMinApp: -1.0,
  grMinOther: -0.5,
  grMinBgtPd: 1,         // (no longer read by BGT GR% - it is on value since 17-Nov-2026, see grMinBgtVPd)
  /* BGT GR% on VALUE (user, 17-Nov-2026): the month's BGT V per day / the base month's - 1, NA unless
     both budget values per day are >= this many Rs (OC: >= 0). Edited on the Growth cap tab. */
  grMinBgtVPd: 1,
  strDays: 120,
  rxlMissing: 'skip',    // 'skip' = uncapped, 'zero' = the sheet (0)
  autoGmPct: 0.30,       // AUTO_GM_V = AUTO_V x this (sheet FW: AUTO SALE-VAL x 30%)
  minFlrPsf: 20,         // ACH% = SALE PSF / MAX(this, store APF) (OCT MONTH sheet AF)
  /* AUTO SALE sheet (13-Oct-2026) — the BGT SALE .. FINAL MONTH AVG block, base month only */
  revStsDays: 20,        // REV STS: opened within N days of the as-of -> NEW-2, else store master STATUS
  lwSsnPct: { W: 1, PW: 1, OC: 1, S: 0.60, A: 0.60, DEF: 1 },   // BZ: floor of LW VS REM per SSN
  /* FINAL GR% cap per plan month x season (user, 17-Nov-2026): { 'DEC-2026': { W: 0.2, S: 0.5, ... } }, fractions.
     A month / season not set keeps the fixed cap of its position (proj[k].grCap). */
  grCapMonths: {},
  lwSsnPctMonths: {},    // { 'NOV-2026': { W, PW, OC, S, A, DEF } }: that month's SSN %; a month not listed uses lwSsnPct
  capGm: 2,              // CC: REM qty <= L7 REV PD x this for SEG GM ...
  capOther: 5,           // ... and x this for every other SEG
  /* CA: BGT consideration, REV STS (rows) x season (columns). Both are open lists,
     edited on the page: a column may be an algorithm season (W) or a raw product
     SSN (HW, matched first); DEF = any other status / season. */
  bgtTable: Object.fromEntries(['OLD', 'NEW', 'NEW-1', 'NEW-2', 'UPC', 'DEF']
    .map(k => [k, Object.fromEntries([...SSN_FALLBACK, 'DEF'].map(c => [c, 1]))])),
  proj: [
    { grCap: { S: 0.5, A: 0.3, W: 0, PW: 0, OC: 0.3, DEF: 0.3 },
      bgtFactor: { W: 1, PW: 1, OC: 0.9, S: 0.9, A: 0.9, DEF: 0.9 },
      newBgtFactor: 0.9, strOn: true, rxl: 'scale' },
    { grCap: { S: 0.5, A: 0.5, W: 0, PW: 0, OC: 0.5, DEF: 0.5 },
      bgtFactor: { W: 1, PW: 1, OC: 0.9, S: 0.9, A: 0.9, DEF: 0.9 },
      newBgtFactor: null, strOn: false, rxl: 'capDown' },
    { grCap: { S: 0.5, A: 0.5, W: 0, PW: 0, OC: 0.5, DEF: 0.5 },
      bgtFactor: { W: 1, PW: 1, OC: 1, S: 0.9, A: 0.9, DEF: 0.9 },
      newBgtFactor: null, strOn: false, rxl: 'capDown' },
    { grCap: { S: 0.5, A: 0.5, W: 0, PW: 0, OC: 0.5, DEF: 0.5 },
      bgtFactor: { W: 1, PW: 1, OC: 1, S: 0.9, A: 0.9, DEF: 0.9 },
      newBgtFactor: null, strOn: false, rxl: 'capDown' },
  ],
  /* Opening stock (step 2 tab, 24-Oct-2026): a Store Stock saved date (YYYY-MM-DD) whose TOTAL stock is the
     base month's OP STOCK; '' = the as-of 0001 stock (STK_0001_Q) */
  opStkDate: '',
  /* DC stock (Auto PR) (step 2 tab, 03-Nov-2026): what the Auto PR that follows every Generate reads for DC / GRT
     stock - a date saved on Open Stock > DC Stock with the locations picked ('' = the MSA GRT upload) - and
     whether delivery pending (PO) counts. An EMPTY location list (the default, 13-Nov-2026) means the DC
     Stock page's own saved sum column - Σ MSA for DC STK, Σ GRT for GRT STK (autoPr.js dcPageSums) - so
     Auto PR reads exactly what that page shows unless locations are picked here. */
  autoPr: { dcStkDate: '', dcLocs: [], grtLocs: [], useDelPend: true },
});

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
function seasonTable(src, def) {
  const out = {};
  for (const k of [...SEASONS, 'DEF']) out[k] = num(src?.[k], def[k]);
  return out;
}
/** Every value re-derived from the defaults, so a saved or posted set can never
    carry a key or type the SQL builder does not expect. */
function normAutoPr(a) {
  const locs = (v, d) => {
    const l = (Array.isArray(v) ? v : []).map(x => String(x).toUpperCase().trim()).filter(x => /^[A-Z0-9_]{1,30}$/.test(x)).slice(0, 20);
    return l.length ? [...new Set(l)] : d;
  };
  const o = a && typeof a === 'object' ? a : {};
  let dcLocs = locs(o.dcLocs, []), grtLocs = locs(o.grtLocs, []);
  /* The old default, saved by every Save before 13-Nov-2026 whether or not anyone picked it: MSA + GRT
     (LQ_E01/E03 + LQ_G01/G03 only). It made Auto PR read 111.7 K GRT on 12-Nov where the DC Stock page's
     Σ GRT was 7,016 K, so that exact pair is read as "nothing picked" -> the page's sums. */
  if (dcLocs.length === 1 && dcLocs[0] === 'MSA' && grtLocs.length === 1 && grtLocs[0] === 'GRT') { dcLocs = []; grtLocs = []; }
  return { dcStkDate: isDate(o.dcStkDate) ? String(o.dcStkDate) : '', dcLocs, grtLocs, useDelPend: o.useDelPend !== false };
}
const CARD_KEYS = ['bgtTable', 'bgtTables', 'lwGrMonths', 'lwSsnPctMonths', 'grCapMonths', 'opStkDate', 'autoPr'];
let _fixed = null;
/** The fixed constants + the cards' saved values from `p`. */
function normParams(p = {}) {
  _fixed = _fixed || normAll(DEFAULT_PARAMS);
  const out = { ..._fixed };
  const n = normAll(p);
  for (const k of CARD_KEYS) out[k] = n[k];
  return out;
}
function normAll(p = {}) {
  const D = DEFAULT_PARAMS;
  const map = {};
  for (const [k, v] of Object.entries(p.seasonMap || D.seasonMap)) {
    const kk = String(k).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    const vv = String(v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    if (kk && vv) map[kk] = vv;
  }
  const projIn = Array.isArray(p.proj) && p.proj.length ? p.proj : D.proj;
  const proj = projIn.slice(0, 12).map((m, i) => {
    const d = D.proj[Math.min(i, D.proj.length - 1)];
    return {
      grCap: seasonTable(m?.grCap, d.grCap),
      bgtFactor: seasonTable(m?.bgtFactor, d.bgtFactor),
      newBgtFactor: m?.newBgtFactor === null || m?.newBgtFactor === ''
        ? null : num(m?.newBgtFactor, d.newBgtFactor),
      strOn: m?.strOn === undefined ? d.strOn : !!m.strOn,
      rxl: m?.rxl === 'scale' || m?.rxl === 'capDown' ? m.rxl : d.rxl,
    };
  });
  return {
    revGmPct: num(p.revGmPct, D.revGmPct),
    revValFactor: num(p.revValFactor, D.revValFactor) || D.revValFactor,
    revMinFactor: num(p.revMinFactor, D.revMinFactor),
    seasonMap: map,
    new2Days: Math.max(0, Math.round(num(p.new2Days, D.new2Days))),
    new1Days: Math.max(0, Math.round(num(p.new1Days, D.new1Days))),
    ageFactor: {
      'NEW-2': num(p.ageFactor?.['NEW-2'], D.ageFactor['NEW-2']),
      'NEW-1': num(p.ageFactor?.['NEW-1'], D.ageFactor['NEW-1']),
    },
    new2AgeSsn: p.new2AgeSsn && typeof p.new2AgeSsn === 'object' && !Array.isArray(p.new2AgeSsn)
      ? Object.fromEntries(Object.entries(p.new2AgeSsn)
        .map(([k, v]) => [String(k).toUpperCase().trim(), Number(v)])
        .filter(([k, v]) => k !== 'DEF' && /^[A-Z0-9-]{1,12}$/.test(k) && Number.isFinite(v) && v >= 0)
        .slice(0, 30))
      : { ...D.new2AgeSsn },
    lwSeasonFloor: seasonTable(p.lwSeasonFloor, D.lwSeasonFloor),
    subDivGr: num(p.subDivGr, D.subDivGr),
    baseBgtFactor: seasonTable(p.baseBgtFactor, D.baseBgtFactor),
    capMult: num(p.capMult, D.capMult),
    l30Floor: num(p.l30Floor, D.l30Floor),
    grMinApp: num(p.grMinApp, D.grMinApp),
    grMinOther: num(p.grMinOther, D.grMinOther),
    grMinBgtPd: num(p.grMinBgtPd, D.grMinBgtPd),
    grMinBgtVPd: num(p.grMinBgtVPd, D.grMinBgtVPd),
    strDays: num(p.strDays, D.strDays) || D.strDays,
    rxlMissing: p.rxlMissing === 'zero' ? 'zero' : 'skip',
    autoGmPct: num(p.autoGmPct, D.autoGmPct),
    minFlrPsf: num(p.minFlrPsf, D.minFlrPsf),
    revStsDays: Math.max(0, Math.round(num(p.revStsDays, D.revStsDays))),
    lwSsnPct: seasonTable(p.lwSsnPct, D.lwSsnPct),
    /* SSN % per plan month (user, 22-Oct-2026): the LW GR floor MAX(SSN %, LW VS REM) of that month;
       a blank cell takes the default lwSsnPct row */
    lwSsnPctMonths: Object.fromEntries(Object.entries(p.lwSsnPctMonths && typeof p.lwSsnPctMonths === 'object' && !Array.isArray(p.lwSsnPctMonths) ? p.lwSsnPctMonths : {})
      .map(([m, t]) => [String(m).toUpperCase(), t])
      .filter(([m, t]) => /^[A-Z]{3}-\d{4}$/.test(m) && t && typeof t === 'object' && !Array.isArray(t))
      .slice(0, 36)
      .map(([m, t]) => [m, seasonTable(t, seasonTable(p.lwSsnPct, D.lwSsnPct))])),
    grCapMonths: Object.fromEntries(Object.entries(p.grCapMonths && typeof p.grCapMonths === 'object' && !Array.isArray(p.grCapMonths) ? p.grCapMonths : {})
      .map(([m, t]) => [String(m).toUpperCase(), Object.fromEntries([...SEASONS, 'DEF']
        .filter(k => t && typeof t === 'object' && t[k] !== '' && t[k] !== null && Number.isFinite(Number(t[k])))
        .map(k => [k, Math.min(10, Math.max(-1, Number(t[k])))]))])
      .filter(([m, t]) => /^[A-Z]{3}-\d{4}$/.test(m) && Object.keys(t).length)
      .slice(0, 36)),
    capGm: num(p.capGm, D.capGm),
    capOther: num(p.capOther, D.capOther),
    bgtTable: normBgtTable(p.bgtTable, D.bgtTable),
    /* one BGT consideration table per plan month (MON-YYYY), 16-Oct-2026; a month without one keeps
       the default table (base month) or the season BGT factor (projection months) */
    bgtTables: Object.fromEntries(Object.entries(p.bgtTables && typeof p.bgtTables === 'object' && !Array.isArray(p.bgtTables) ? p.bgtTables : {})
      .map(([m, t]) => [String(m).toUpperCase(), t])
      .filter(([m, t]) => /^[A-Z]{3}-\d{4}$/.test(m) && t && typeof t === 'object' && Object.keys(t).length)
      .slice(0, 24)
      .map(([m, t]) => [m, normBgtTable(t, D.bgtTable)])),
    /* LW GR months (17-Oct-2026): per plan month whether LW GR SALE Q (BN) counts in REM BGT SALE Q
       (BS = MAX(BO, BN, BR, 0)); false = BS without it. A month not listed counts it. */
    lwGrMonths: Object.fromEntries(Object.entries(p.lwGrMonths && typeof p.lwGrMonths === 'object' && !Array.isArray(p.lwGrMonths) ? p.lwGrMonths : {})
      .map(([m, v]) => [String(m).toUpperCase(), normLwMonth(v)])
      .filter(([m]) => /^[A-Z]{3}-\d{4}$/.test(m))
      .slice(0, 36)),
    proj,
    opStkDate: isDate(p.opStkDate) ? String(p.opStkDate) : '',
    autoPr: normAutoPr(p.autoPr),
  };
}
/** The BGT consideration table: any REV STS rows and season columns (A-Z, 0-9, '-'),
    at most 30 of each; every row gets every column (a missing cell takes the row's
    DEF), and a DEF row and DEF column always exist. */
function normBgtTable(src, def) {
  const key = (k, re) => String(k).toUpperCase().replace(re, '').slice(0, 20);
  const inRows = src && typeof src === 'object' && !Array.isArray(src) && Object.keys(src).length ? src : def;
  const rows = {};
  for (const [rk, row] of Object.entries(inRows).slice(0, 30)) {
    const r = key(rk, /[^A-Z0-9-]/g);
    if (!r || !row || typeof row !== 'object') continue;
    rows[r] = {};
    for (const [ck, v] of Object.entries(row).slice(0, 30)) {
      const c = key(ck, /[^A-Z0-9]/g);
      const n = num(v, null);
      if (c && n !== null) rows[r][c] = Math.max(0, n);
    }
    foldHwMw(rows[r]);
  }
  if (!rows.DEF) rows.DEF = { DEF: 1 };
  const cols = [...new Set([...SSN_COLS, ...Object.values(rows).flatMap(r => Object.keys(r)), 'DEF'])];
  // every row gets every column, in one order: the SSN columns, any added ones, DEF last
  for (const [rk, r] of Object.entries(rows)) {
    const d = r.DEF ?? 1;
    rows[rk] = Object.fromEntries(cols.filter(c => c !== 'DEF').concat('DEF').map(c => [c, r[c] ?? d]));
  }
  return rows;
}
/** Projection month k (1-based) — months past the configured list reuse the last. */
const projCfg = (P, k) => P.proj[Math.min(k - 1, P.proj.length - 1)];
/** projCfg with month m's own FINAL GR% caps (Parameters grCapMonths, 17-Nov-2026) laid over the positional ones */
const projCfgM = (P, k, m) => {
  const C = projCfg(P, k);
  const own = P.grCapMonths?.[m];
  return own && Object.keys(own).length ? { ...C, grCap: { ...C.grCap, ...own } } : C;
};

/* ── schema bootstrap (db-scripts/410 does the same; this makes a missed run of
      it non-fatal) ── */
let _ensured = false;
async function ensureTables() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PARAMS} (
    ID NUMBER AUTOINCREMENT START 1 INCREMENT 1, PARAMS VARIANT NOT NULL,
    SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (
    RUN_ID NUMBER NOT NULL, STATUS VARCHAR(20) NOT NULL, AS_OF DATE, BASE_MONTH VARCHAR(20),
    MONTHS VARIANT, BLOCKS VARIANT, PARAMS VARIANT, BGT_SESSIONS VARIANT, ROWS_SAVED NUMBER,
    STARTED_AT TIMESTAMP_NTZ, COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), ERROR_MSG VARCHAR(4000))`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (${OUT_COLS.map(c => `${qid(c.n)} ${c.t}`).join(', ')})`);
  for (const c of [...ADDED_COLS, ...TRF.TRF_COLS]) {
    await sf.query(`ALTER TABLE ${T_OUT} ADD COLUMN IF NOT EXISTS ${qid(c.n)} ${c.t}`);
  }
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OPSTK} (${TRF.OPSTK_COLS.map(c => `${qid(c.n)} ${c.t}`).join(', ')})`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (
    MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL, NOTE VARCHAR(500),
    APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (
    ACTION VARCHAR(20), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER, PREV_RUN_ID NUMBER, NOTE VARCHAR(500),
    BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE OR REPLACE VIEW ${V_LIVE}
    COMMENT = 'Auto Sale Live: the APPROVED auto sale plan only - one run per MONTH_YEAR, named in AKS_OPS.AUTO_SALE_NEW_APPROVAL. A month nobody approved is absent (no fallback to the newest run). Raw units. See routes/akash/autoSaleNew.js.'
    AS SELECT p.*, a.APPROVED_BY, a.APPROVED_AT
       FROM ${T_OUT} p
       JOIN ${T_APPR} a ON a.RUN_ID = p.RUN_ID AND a.MONTH_YEAR = p.MONTH_YEAR`);
  _ensured = true;
}

async function loadParams() {
  await ensureTables();
  const row = await sf.queryOne(
    `SELECT PARAMS, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT FROM ${T_PARAMS} t ORDER BY t.SAVED_AT DESC NULLS LAST, t.ID DESC LIMIT 1`);
  if (!row) return { params: normParams(DEFAULT_PARAMS), saved: false };
  const raw = typeof row.PARAMS === 'string' ? JSON.parse(row.PARAMS) : row.PARAMS;
  return { params: normParams(raw), saved: true, savedBy: row.SAVED_BY, savedAt: row.SAVED_AT };
}

router.get('/auto-sale-new/params', P_VIEW, asyncHandler(async (req, res) => {
  const p = await loadParams();
  res.json({ ...p, defaults: normParams(DEFAULT_PARAMS), ssnCols: SSN_COLS });
}));

router.post('/auto-sale-new/params', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const params = normParams(req.body?.params || {});
  await sf.query(
    `INSERT INTO ${T_PARAMS} (PARAMS, SAVED_BY, SAVED_AT) SELECT PARSE_JSON(@p), @by, ${NOW_IST}`,
    { p: JSON.stringify(params), by: actor(req) });
  res.json({ ok: true, params, ssnCols: SSN_COLS });
}));

/* ══════════════════════════════════════════════════════════════════════════
   BLOCKS — the reference windows, each with the role it plays
   ══════════════════════════════════════════════════════════════════════════ */
const ROLES = ['main', 'mtd', 'fallback'];   // exactly one block each; others 'info'

function defaultBlocks(asOf) {
  const a = parse(asOf);
  const ms = monthFirst(a);
  const lm0 = monthAdd(a, -1);
  const lmEnd = addD(ms, -1);
  return [
    { label: 'L-7 DAY', frm: ymd(addD(a, -6)), to: asOf, role: 'main' },
    { label: 'MTD', frm: ymd(ms), to: asOf, role: 'mtd' },
    { label: 'L-30 DAY', frm: ymd(addD(a, -29)), to: asOf, role: 'fallback' },
    { label: 'LM', frm: ymd(lm0), to: ymd(lmEnd), role: 'info' },
  ];
}

function parseRoleBlocks(list, asOf) {
  if (!Array.isArray(list) || !list.length) list = defaultBlocks(asOf);
  const byRole = {};
  const clean = list.slice(0, 24).map((b, i) => {
    const frm = isDate(b?.frm) ? b.frm : null;
    const to = isDate(b?.to) ? b.to : null;
    const role = ROLES.includes(b?.role) ? b.role : 'info';
    const label = String(b?.label || `REF${i + 1}`).slice(0, 60);
    if (role !== 'info') {
      if (!frm || !to) throw Object.assign(new Error(`${label}: the ${role} block needs From and To.`), { status: 400 });
      if (to < frm) throw Object.assign(new Error(`${label} runs backwards (${frm} to ${to}).`), { status: 400 });
      if (byRole[role]) throw Object.assign(new Error(`Two blocks have the role "${role}" — exactly one may.`), { status: 400 });
      byRole[role] = { label, frm, to, days: spanDays(frm, to) };
    }
    return { label, frm, to, role, agg: b?.agg, basis: b?.basis, days: b?.days };
  });
  for (const r of ROLES) {
    if (!byRole[r]) throw Object.assign(new Error(`No block has the role "${r}".`), { status: 400 });
  }
  return { blocks: clean, roles: byRole };
}

/* ── budget: which session each month is read from ───────────────────────── */
async function resolveBudget(months) {
  /* One round trip for every month: the Live session where Live carries the
     month, else the newest saved session that has it. The per-month version was
     24 sequential queries and made the page sit on "Reading budgets…". */
  const list = months.map(m => `'${esc(m, 20)}'`).join(', ');
  const rows = months.length ? await sf.query(
    `WITH LV AS (
       SELECT UPPER(MONTH_YEAR) AS M, MAX(SESSION_ID) AS SESSION_ID
       FROM ${T_LIVE} WHERE UPPER(MONTH_YEAR) IN (${list}) GROUP BY 1
     ), SV AS (
       SELECT r.M, r.SESSION_ID, TO_VARCHAR(l.SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT,
              ROW_NUMBER() OVER (PARTITION BY r.M
                ORDER BY l.SAVED_AT DESC NULLS LAST, l.ID DESC NULLS LAST, r.SESSION_ID DESC) AS RN
       FROM (SELECT DISTINCT UPPER(MONTH_YEAR) AS M, SESSION_ID FROM ${T_MPR}
             WHERE UPPER(MONTH_YEAR) IN (${list})) r
       LEFT JOIN ${T_MP_LOG} l ON l.SESSION_ID = r.SESSION_ID
     )
     SELECT COALESCE(LV.M, SV.M) AS M, LV.SESSION_ID AS LIVE_SESSION,
            SV.SESSION_ID AS SAVED_SESSION, SV.SAVED_AT
     FROM LV FULL OUTER JOIN (SELECT * FROM SV WHERE RN = 1) SV ON SV.M = LV.M`) : [];
  const by = Object.fromEntries(rows.map(r => [r.M, r]));
  const out = {};
  for (const m of months) {
    const r = by[m];
    out[m] = r?.LIVE_SESSION ? { session: r.LIVE_SESSION, source: 'LIVE' }
      : r?.SAVED_SESSION ? { session: r.SAVED_SESSION, source: 'SAVED', savedAt: r.SAVED_AT }
        : { session: null, source: 'NONE' };
  }
  return out;
}

/* ── Growth / de-growth popup (user, 22-Oct-2026) ────────────────────────────
   Store x SEG x DIV x SUB-DIV x SSN, from the day-wise BUDGET (WITH_STR_FINAL_V):
     LW_AVG_BGT_V    budget over the L-7 block (role main) / its days
     REM_AVG_BGT_V   budget over the base month's remaining days (as-of + 1 .. EOM) / those days
     LW_VS_REM       REM / LW x 100: above 100 = growth, below = de-growth (the All / Growth / De-growth tabs)
   (user, 22-Oct-2026: only the hierarchy and these three columns; Q, growth / de-growth %, take % removed)
   Budget per month: Day Wise Plan Live (GLD_MONTH_PLAN_DAY_WISE_LIVE) when the month is
   approved there, else the newest saved day-wise session (GLD_MONTH_PLAN_DAY_WISE).
   The set (~70k rows) is cached 5 minutes per as-of / L-7; the take %, paging, filters
   and sort run on the cache. */
const T_DW_LIVE  = `${G}.GLD_MONTH_PLAN_DAY_WISE_LIVE`;
const T_DW_SAVED = `${G}.GLD_MONTH_PLAN_DAY_WISE`;
const GROWTH_TTL = 5 * 60 * 1000;
const growthCache = new Map();

/* the day-wise tables label months 'Oct-2026' */
const dwLabel = d => `${MON[d.getUTCMonth()][0]}${MON[d.getUTCMonth()].slice(1).toLowerCase()}-${d.getUTCFullYear()}`;

/* per month: { month, table, session, source } — Live first, else the newest saved session */
async function dayWiseSources(monthDates) {
  const labels = monthDates.map(dwLabel);
  const list = labels.map(l => `'${l}'`).join(', ');
  const [live, saved] = await Promise.all([
    sf.query(`SELECT MONTH_YEAR, MAX(SESSION_ID) AS S FROM ${T_DW_LIVE} WHERE MONTH_YEAR IN (${list}) GROUP BY 1`),
    sf.query(`SELECT MONTH_YEAR, SESSION_ID AS S, TO_VARCHAR(MAX(UPDATE_DT), 'YYYY-MM-DD HH24:MI') AS AT
                FROM ${T_DW_SAVED} WHERE MONTH_YEAR IN (${list}) GROUP BY 1, 2
              QUALIFY ROW_NUMBER() OVER (PARTITION BY MONTH_YEAR ORDER BY MAX(UPDATE_DT) DESC) = 1`),
  ]);
  return labels.map((l) => {
    const lv = live.find(r => r.MONTH_YEAR === l);
    const sv = saved.find(r => r.MONTH_YEAR === l);
    return lv ? { month: l, table: T_DW_LIVE, session: lv.S, source: 'Day Wise Plan Live' }
      : sv ? { month: l, table: T_DW_SAVED, session: sv.S, source: `saved day-wise session ${sv.AT}` }
        : { month: l, table: null, session: null, source: 'no day-wise plan' };
  });
}

/* the months the L-7 block and the as-of month's remaining days fall in */
function lwFinalMonths(asOf, lwFrom, lwTo) {
  const base = monthFirst(parse(asOf));
  const out = [base];
  for (let d = monthFirst(parse(lwFrom)); d <= monthFirst(parse(lwTo)); d = monthAdd(d, 1)) {
    if (!out.some(x => +x === +d)) out.push(d);
  }
  return out;
}

/* The run's base-month LW VS REM = FINAL LW GR/DGR, always (user, 22-Oct-2026: the switch
   is gone; the day-contri ratio is only the fallback when the month has no day-wise plan). The same numbers as the growth popup, in SQL: the day-wise budget per
   ST x SEG x SUB_DIV x SSN -> GR = REM avg / LW avg - 1 -> FINAL = MIN(MAX(1 + GR x take,
   floor), cap) with the SEG x SSN take % saved there (P.lwFinal, snapshotted at run start),
   then onto every MAJ_CAT of that store x sub-div x SSN (the day-wise rows carry MAJ_CAT).
   Returns the CTEs that stand in for LWR: LW_C = 1, REM_C = FINAL, so REM_C / LW_C = FINAL. */
function lwFinalCtes({ asOf, lwFrom, lwTo, lwFinal }) {
  const base = monthFirst(parse(asOf));
  const baseEom = ymd(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)));
  const lwDays = spanDays(lwFrom, lwTo);
  const remDays = Math.max(spanDays(asOf, baseEom) - 1, 0);
  const parts = lwFinal.sources.map(s => `
    SELECT CAL_DATE, ST_CD, MAJ_CAT, SEG, SUB_DIV, UPPER(TRIM(SSN)) AS SSN, WITH_STR_FINAL_V AS V
    FROM ${s.table} WHERE SESSION_ID = '${esc(s.session, 100)}' AND MONTH_YEAR = '${esc(s.month, 20)}'
      AND (CAL_DATE BETWEEN '${lwFrom}' AND '${lwTo}' OR (CAL_DATE > '${asOf}'::DATE AND CAL_DATE <= '${baseEom}'::DATE))`);
  const n = v => Number(v) / 100;
  /* FINAL = MIN(MAX(1 + GR x take, min), max), one cell for growth AND de-growth (user, 12-Nov-2026).
     GM: one cell for every SSN; APP: a cell per SSN. A run snapshotted before (P.lwFinal of an old
     run) has the older growth / de-growth cells {g, d, gMin, ...} - still read the old way. */
  const one = (c, t, k) => `LEAST(GREATEST(1 + f.GR * ${n(t[k])}, ${n(t[`${k}Min`] ?? c.floor ?? 0)}), ${n(t[`${k}Max`] ?? c.cap ?? 1000)})`;
  const cell = (c, t) => (t.take != null
    ? `LEAST(GREATEST(1 + f.GR * ${n(t.take)}, ${n(t.min)}), ${n(t.max)})`
    : `IFF(f.GR > 0, ${one(c, t, 'g')}, ${one(c, t, 'd')})`);
  const finSeg = c => (c.all ? cell(c, c.ssn.DEF) : `CASE f.SSN ${Object.keys(c.ssn).filter(k => k !== 'DEF')
    .map(k => `WHEN '${k}' THEN ${cell(c, c.ssn[k])}`).join(' ')}
      ELSE ${cell(c, c.ssn.DEF)} END`);
  const fin = `CASE UPPER(f.SEG) ${Object.entries(lwFinal.cfg).map(([seg, c]) => `
      WHEN '${seg}' THEN ${finSeg(c)}`).join('')}
      ELSE 1 END`;
  return `LWD AS (
  /* FINAL LW GR/DGR: the day-wise budget of the L-7 block and the remaining days */
  ${parts.join('\n  UNION ALL')}
), LWG AS (
  SELECT ST_CD, SEG, SUB_DIV, SSN,
         SUM(IFF(CAL_DATE BETWEEN '${lwFrom}' AND '${lwTo}', V, 0)) / ${lwDays} AS LW_V,
         ${remDays ? `SUM(IFF(CAL_DATE > '${asOf}'::DATE, V, 0)) / ${remDays}` : 'NULL'} AS REM_V
  FROM LWD GROUP BY ST_CD, SEG, SUB_DIV, SSN
), LWF AS (
  SELECT g.*, IFF(g.LW_V > 0 AND g.REM_V IS NOT NULL, g.REM_V / g.LW_V - 1, 0) AS GR FROM LWG g
), LWR AS (
  /* LW VS REM = FINAL LW GR/DGR (LW_C 1, REM_C FINAL) */
  SELECT d.ST_CD, d.MAJ_CAT, 1 AS LW_C, AVG(${fin}) AS REM_C
  FROM (SELECT DISTINCT ST_CD, MAJ_CAT, SEG, SUB_DIV, SSN FROM LWD) d
  JOIN LWF f ON f.ST_CD = d.ST_CD AND EQUAL_NULL(f.SEG, d.SEG) AND EQUAL_NULL(f.SUB_DIV, d.SUB_DIV) AND EQUAL_NULL(f.SSN, d.SSN)
  GROUP BY d.ST_CD, d.MAJ_CAT
)`;
}

async function growthSet(asOf, lwFrom, lwTo) {
  const key = [asOf, lwFrom, lwTo].join('|');
  const hit = growthCache.get(key);
  if (hit && Date.now() - hit.at < GROWTH_TTL) return hit;
  const base = monthFirst(parse(asOf));
  const baseEom = ymd(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)));
  const lwDays = spanDays(lwFrom, lwTo);
  const remDays = Math.max(spanDays(asOf, baseEom) - 1, 0);
  const sources = await dayWiseSources(lwFinalMonths(asOf, lwFrom, lwTo));
  const parts = sources.filter(s => s.table).map(s => `
      SELECT CAL_DATE, ST_CD, ST_NM, SEG, DIV_CAT, SUB_DIV, SSN, WITH_STR_FINAL_V AS V
      FROM ${s.table} WHERE SESSION_ID = '${esc(s.session, 100)}' AND MONTH_YEAR = '${s.month}'
        AND (CAL_DATE BETWEEN '${lwFrom}' AND '${lwTo}' OR (CAL_DATE > '${asOf}'::DATE AND CAL_DATE <= '${baseEom}'::DATE))`);
  const rows = parts.length ? await sf.query(`
    SELECT ST_CD, MAX(ST_NM) AS ST_NM, SEG, MAX(DIV_CAT) AS "DIV", SUB_DIV, UPPER(TRIM(SSN)) AS SSN,
           SUM(IFF(CAL_DATE BETWEEN '${lwFrom}' AND '${lwTo}', V, 0)) / ${lwDays} AS LW_V,
           ${remDays ? `SUM(IFF(CAL_DATE > '${asOf}'::DATE, V, 0)) / ${remDays}` : 'NULL'} AS REM_V
    FROM (${parts.join('\n      UNION ALL')}) d
    GROUP BY ST_CD, SEG, SUB_DIV, UPPER(TRIM(SSN))`) : [];
  const r2 = v => (v == null ? null : Math.round(v * 100) / 100);
  const out = rows.map((r) => {
    const lvr = r.REM_V == null || !r.LW_V ? null : Math.round((r.REM_V / r.LW_V) * 10000) / 100;
    return {
      ST_CD: r.ST_CD, ST_NM: r.ST_NM, SEG: r.SEG, DIV: r.DIV, SUB_DIV: r.SUB_DIV, SSN: r.SSN,
      LW_AVG_BGT_V: r2(r.LW_V), REM_AVG_BGT_V: r2(r.REM_V), LW_VS_REM: lvr,
    };
  });
  const set = { at: Date.now(), rows: out, sources, lwDays, remDays, baseEom };
  growthCache.set(key, set);
  for (const [k, v] of growthCache) if (Date.now() - v.at >= GROWTH_TTL) growthCache.delete(k);
  return set;
}

/* ── FINAL LW GR/DGR % (user, 22-Oct-2026; sheet "ST-RXL SUB-DIV SSN" col X of
   V 0006 DAY-WISE-ST-RXL-BGT-OCT-2026, which carries values only — the rule below
   reproduces all 66,600 rows of it, and its FINAL MTD column too):
     LW GR/DGR = REM avg / LW avg - 1 (0 when LW is 0)
     FINAL LW  = MIN(MAX(1 + LW GR/DGR x take, min), max), x 100 on screen
                 (12-Nov-2026: one min / take / max for growth and de-growth; GM one for all SSN)
   Sheet defaults: APP — A / S take growth and de-growth in full, the winter / OC /
   SSNL seasons none; floor 10 %, cap 500 %. GM — growth in full for every SSN but
   OC, de-growth none; floor 10 %, cap 200 %. Saved in AKS_OPS.AUTO_SALE_GROWTH_SSN_PCT
   (db-scripts/512), newest row wins. ── */
const T_GR_PCT = `${O}.AUTO_SALE_GROWTH_SSN_PCT`;
const grSsnCols = () => [...SSN_COLS, 'DEF'];   // the product master's SSN + DEF (see SSN_COLS)
/* SSN % (user, 12-Nov-2026): no growth / de-growth split any more - one cell {min, take, max} used for
   both, FINAL = MIN(MAX(1 + GR x take/100, min/100), max/100). GM: ONE cell for every season (all: true,
   kept in ssn.DEF and copied to every SSN); APP: a cell per season. Defaults = the user's table:
     GM 100 / 100 / 200 (min / take / max) ; APP S, A 30 / 100 / 300 ; W, PW, OC and the rest 100 / 100 / 100.
   A cfg saved in the older growth / de-growth form has no take - it falls back to these defaults. */
const grCell = (min, take, max) => ({ min, take, max });
const GR_FLAT = grCell(100, 100, 100);
const DEFAULT_GROWTH_PCT = {
  APP: { all: false, ssn: { W: GR_FLAT, HW: GR_FLAT, MW: GR_FLAT, PW: GR_FLAT, OC: GR_FLAT, S: grCell(30, 100, 300), A: grCell(30, 100, 300), SSNL: GR_FLAT, DEF: GR_FLAT } },
  GM:  { all: true, ssn: { DEF: grCell(100, 100, 200) } },
};
function normGrowthPct(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  const segs = [...new Set([...Object.keys(DEFAULT_GROWTH_PCT), ...Object.keys(src).filter(k => k !== 'ssnFloor').map(k => String(k).toUpperCase().replace(/[^A-Z0-9_]/g, '')).filter(Boolean)])].slice(0, 10);
  const clampP = (v, dv, hi) => Math.min(Math.max(num(v, dv), 0), hi);
  const normCell = (x, dx) => {
    const ok = x && typeof x === 'object' && x.take != null;   // the older {g, d} cell -> the default
    const o = { min: clampP(ok ? x.min : null, dx.min, 10000), take: clampP(ok ? x.take : null, dx.take, 1000), max: clampP(ok ? x.max : null, dx.max, 10000) };
    if (o.max < o.min) o.max = o.min;
    return o;
  };
  for (const seg of segs) {
    const d = DEFAULT_GROWTH_PCT[seg] || { all: false, ssn: {} };
    const r = src[seg] || {};
    const rs = foldHwMw({ ...(r.ssn || {}) });
    const dDef = d.ssn.DEF || GR_FLAT;
    out[seg] = { all: !!d.all, ssn: {} };
    if (d.all) {
      const one = normCell(rs.DEF, dDef);
      for (const c of grSsnCols()) out[seg].ssn[c] = { ...one };
    } else {
      for (const c of grSsnCols()) out[seg].ssn[c] = normCell(rs[c], d.ssn[c] || dDef);
    }
  }
  return out;
}
/* SEASON FLOOR % (user, 10-Nov-2026): the floor of LW GR per SSN, LW GR SALE Q = L7 x age x
   MAX(season floor, FINAL LW GR/DGR). Was the fixed lwSsnPct (W / PW / OC 100 %, S / A 60 %, other 100 %,
   the AUTO SALE sheet's BZ); now edited on the Growth / de-growth tab next to the take %, saved with it
   (CFG.ssnFloor, in %), one row for every SEG. Columns = the product master's SSN + DEF, like the take %.
   A run copies it into P.lwSsnPct (seasonFloorFrac), so the run's PARAMS record what it used. */
const DEFAULT_SSN_FLOOR = { W: 100, HW: 100, MW: 100, PW: 100, OC: 100, S: 60, A: 60, SSNL: 100, DEF: 100 };
function normSsnFloor(raw) {
  const src = foldHwMw({ ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) });
  return Object.fromEntries(grSsnCols().map(c => [c,
    Math.min(Math.max(num(src[c], DEFAULT_SSN_FLOOR[c] ?? DEFAULT_SSN_FLOOR.DEF), 0), 1000)]));
}
/** the saved season floor as P.lwSsnPct (fractions: 60 % -> 0.6) */
const seasonFloorFrac = g => Object.fromEntries(Object.entries(g.ssnFloor || normSsnFloor(null)).map(([k, v]) => [k, Number(v) / 100]));
let grPctCache = null;
async function loadGrowthPct() {
  if (grPctCache && Date.now() - grPctCache.at < 60 * 1000) return grPctCache;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_GR_PCT} (
    ID NUMBER AUTOINCREMENT START 1 INCREMENT 1, CFG VARIANT NOT NULL, SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ)`);
  const row = await sf.queryOne(`SELECT CFG, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
    FROM ${T_GR_PCT} t ORDER BY t.SAVED_AT DESC NULLS LAST, t.ID DESC LIMIT 1`);
  const raw = row ? (typeof row.CFG === 'string' ? JSON.parse(row.CFG) : row.CFG) : null;
  grPctCache = { at: Date.now(), cfg: normGrowthPct(raw), ssnFloor: normSsnFloor(raw?.ssnFloor), saved: !!row, savedBy: row?.SAVED_BY, savedAt: row?.SAVED_AT };
  return grPctCache;
}
/** FINAL LW GR/DGR % of one row (100 = no change) */
function finalLwPct(cfg, seg, ssn, lvr) {
  const c = cfg[String(seg || '').toUpperCase()];
  const gr = lvr == null ? 0 : lvr / 100 - 1;
  if (!c) return 100;
  const t = c.ssn[String(ssn || '').toUpperCase()] || c.ssn.DEF;
  const f = 1 + gr * (t.take / 100);
  return Math.round(Math.min(Math.max(f, t.min / 100), t.max / 100) * 10000) / 100;
}

router.get('/auto-sale-new/growth-pct', P_VIEW, asyncHandler(async (req, res) => {
  const g = await loadGrowthPct();
  res.json({ cfg: g.cfg, ssnFloor: g.ssnFloor, saved: g.saved, savedBy: g.savedBy, savedAt: g.savedAt,
    defaults: normGrowthPct(DEFAULT_GROWTH_PCT), defaultFloor: normSsnFloor(null), ssnCols: grSsnCols() });
}));

router.post('/auto-sale-new/growth-pct', P_MANAGE, asyncHandler(async (req, res) => {
  await loadGrowthPct();
  const cfg = normGrowthPct(req.body?.cfg);
  // the season floor rides in cfg.ssnFloor (or body.ssnFloor); a page that does not send it keeps the saved one
  const prev = await loadGrowthPct();
  const ssnFloor = normSsnFloor(req.body?.cfg?.ssnFloor || req.body?.ssnFloor || prev.ssnFloor);
  await sf.query(`INSERT INTO ${T_GR_PCT} (CFG, SAVED_BY, SAVED_AT) SELECT PARSE_JSON(@c), @by, ${NOW_IST}`,
    { c: JSON.stringify({ ...cfg, ssnFloor }), by: actor(req) });
  grPctCache = null;
  res.json({ ok: true, cfg, ssnFloor });
}));

/* Column filters of the growth grid (user, 12-Nov-2026): cf = JSON { COL: [values] | text }.
   [values] = the values ticked in the column's dropdown ("(blank)" = no value).
   text, text column: contains, ignoring case; "a, b" = either. Number column: ">100", "<=50", "=0",
   "100-200" (between), "blank"; a plain number = equal (to 2 decimals). */
const GR_BLANK = '(blank)';
const grKey = v => (v == null || v === '' ? GR_BLANK : String(v));
function growthColFilter(rows, raw) {
  let cf = {};
  try { cf = JSON.parse(raw || '{}') || {}; } catch { cf = {}; }
  const NUMS = ['LW_AVG_BGT_V', 'REM_AVG_BGT_V', 'LW_VS_REM', 'FINAL_LW_PCT'];
  const lists = Object.entries(cf).filter(([, v]) => Array.isArray(v)).map(([c, v]) => {
    const set = new Set(v.map(String));
    return r => set.has(grKey(r[c]));
  });
  const tests = Object.entries(cf).filter(([, v]) => !Array.isArray(v)).map(([c, v]) => [c, String(v ?? '').trim()]).filter(([, v]) => v).map(([c, v]) => {
    if (!NUMS.includes(c)) {
      const parts = v.toUpperCase().split(',').map(x => x.trim()).filter(Boolean);
      return r => parts.some(p => String(r[c] ?? '').toUpperCase().includes(p));
    }
    if (/^(blank|empty|-|—)$/i.test(v)) return r => r[c] == null;
    const rng = v.match(/^(-?[\d.]+)\s*(?:-|to|\.\.)\s*(-?[\d.]+)$/i);
    if (rng) { const lo = Number(rng[1]); const hi = Number(rng[2]); return r => r[c] != null && r[c] >= lo && r[c] <= hi; }
    const m = v.match(/^(>=|<=|<>|!=|>|<|=)?\s*(-?[\d.]+)$/);
    if (!m) return () => true;
    const x = Number(m[2]);
    const op = m[1] || '=';
    return (r) => {
      const y = r[c];
      if (y == null) return op === '<>' || op === '!=';
      switch (op) {
        case '>': return y > x; case '<': return y < x; case '>=': return y >= x; case '<=': return y <= x;
        case '<>': case '!=': return Math.abs(y - x) >= 0.005;
        default: return Math.abs(y - x) < 0.005;
      }
    };
  });
  const all = [...lists, ...tests];
  return all.length ? rows.filter(r => all.every(t => t(r))) : rows;
}

/* GET /auto-sale-new/growth?asOf&lwFrom&lwTo&kind=all|growth|degrowth&cf={COL:filter}
     &q=store&seg&div&subDiv&ssn&sort=COL&dir=asc|desc&page=1&size=100 (size=all: every row, for CSV) */
router.get('/auto-sale-new/growth', P_VIEW, asyncHandler(async (req, res) => {
  const { asOf, lwFrom, lwTo } = req.query;
  if (![asOf, lwFrom, lwTo].every(isDate)) return res.status(400).json({ error: 'asOf, lwFrom and lwTo (YYYY-MM-DD) are required.' });
  if (lwTo < lwFrom) return res.status(400).json({ error: `The L-7 block runs backwards (${lwFrom} to ${lwTo}).` });
  const S = await growthSet(asOf, lwFrom, lwTo);
  const r2 = v => Math.round(v * 100) / 100;
  const { cfg } = await loadGrowthPct();
  const all = S.rows.map(r => ({ ...r, FINAL_LW_PCT: finalLwPct(cfg, r.SEG, r.SSN, r.LW_VS_REM) }));
  const eq = (v, f) => !f || String(v ?? '').toUpperCase() === String(f).toUpperCase();
  const q = String(req.query.q || '').trim().toUpperCase();
  const base = growthColFilter(all.filter(r => eq(r.SEG, req.query.seg) && eq(r.DIV, req.query.div) && eq(r.SUB_DIV, req.query.subDiv) && eq(r.SSN, req.query.ssn)
    && (!q || String(r.ST_CD).toUpperCase().includes(q) || String(r.ST_NM || '').toUpperCase().includes(q))), req.query.cf);
  const sum = k => r2(base.reduce((s, r) => s + (r[k] || 0), 0));
  const summary = {
    all: base.length,
    growth: base.filter(r => r.LW_VS_REM > 100).length,
    degrowth: base.filter(r => r.LW_VS_REM != null && r.LW_VS_REM < 100).length,
    lwV: sum('LW_AVG_BGT_V'), remV: sum('REM_AVG_BGT_V'),
  };
  const kind = String(req.query.kind || 'all');
  const GR_COLS = ['ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'SSN', 'LW_AVG_BGT_V', 'REM_AVG_BGT_V', 'LW_VS_REM', 'FINAL_LW_PCT'];
  if (GR_COLS.includes(req.query.valuesOf)) {
    /* the column dropdown (user, 12-Nov-2026): its distinct values + row counts, under every other filter */
    const col = req.query.valuesOf;
    let cfo = {};
    try { cfo = JSON.parse(req.query.cf || '{}') || {}; } catch { cfo = {}; }
    delete cfo[col];
    let vr = growthColFilter(all.filter(r => eq(r.SEG, req.query.seg) && eq(r.DIV, req.query.div) && eq(r.SUB_DIV, req.query.subDiv) && eq(r.SSN, req.query.ssn)
      && (!q || String(r.ST_CD).toUpperCase().includes(q) || String(r.ST_NM || '').toUpperCase().includes(q))), JSON.stringify(cfo));
    if (kind === 'growth') vr = vr.filter(r => r.LW_VS_REM > 100);
    else if (kind === 'degrowth') vr = vr.filter(r => r.LW_VS_REM != null && r.LW_VS_REM < 100);
    const cnt = new Map();
    for (const r of vr) { const k = grKey(r[col]); cnt.set(k, (cnt.get(k) || 0) + 1); }
    const isNum = ['LW_AVG_BGT_V', 'REM_AVG_BGT_V', 'LW_VS_REM', 'FINAL_LW_PCT'].includes(col);
    const vq = String(req.query.vq || '').trim().toUpperCase();
    let values = [...cnt.entries()].map(([v, n]) => ({ v, n })).filter(x => !vq || x.v.toUpperCase().includes(vq));
    values.sort((a, b) => (a.v === GR_BLANK ? 1 : b.v === GR_BLANK ? -1
      : isNum ? Number(a.v) - Number(b.v) : a.v.localeCompare(b.v)));
    const distinctN = values.length;
    values = values.slice(0, 1000);
    return res.json({ col, values, distinct: distinctN, more: distinctN > values.length });
  }
  let rows = kind === 'growth' ? base.filter(r => r.LW_VS_REM > 100)
    : kind === 'degrowth' ? base.filter(r => r.LW_VS_REM != null && r.LW_VS_REM < 100) : base;
  const cols = ['ST_CD', 'ST_NM', 'SEG', 'DIV', 'SUB_DIV', 'SSN', 'LW_AVG_BGT_V', 'REM_AVG_BGT_V', 'LW_VS_REM', 'FINAL_LW_PCT'];
  const sort = cols.includes(req.query.sort) ? req.query.sort : null;
  if (sort) {
    const d = req.query.dir === 'desc' ? -1 : 1;
    rows = [...rows].sort((a, b) => {
      const x = a[sort]; const y = b[sort];
      if (x == null) return y == null ? 0 : 1;
      if (y == null) return -1;
      return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y))) * d;
    });
  }
  const distinct = k => [...new Set(all.map(r => r[k]).filter(v => v != null))].sort();
  const size = req.query.size === 'all' ? rows.length || 1 : Math.min(Math.max(Number(req.query.size) || 100, 10), 1000);
  const page = Math.max(Number(req.query.page) || 1, 1);
  res.json({
    asOf, baseMonth: monthLabel(monthFirst(parse(asOf))), lwFrom, lwTo, lwDays: S.lwDays, remDays: S.remDays, baseEom: S.baseEom,
    sources: S.sources.map(({ month, source }) => ({ month, source })),
    columns: cols, summary, total: rows.length,
    page, size, rows: rows.slice((page - 1) * size, page * size),
    options: { seg: distinct('SEG'), div: distinct('DIV'), subDiv: distinct('SUB_DIV'), ssn: distinct('SSN') },
  });
}));

/* GET /auto-sale-new/setup?asOf=YYYY-MM-DD&count=5 */
router.get('/auto-sale-new/setup', P_VIEW, asyncHandler(async (req, res) => {
  const mx = await sf.queryOne(
    `SELECT TO_VARCHAR(MAX(CAL_DATE), 'YYYY-MM-DD') AS MX FROM ${T_DAYREF}
      WHERE ACT_SALE_Q <> 0 AND CAL_DATE <= DATEADD(DAY, -1, '${istToday()}'::DATE)`);
  const latest = mx?.MX ? String(mx.MX).slice(0, 10) : istYesterday();
  // Default as-of = yesterday; a today / future date is pulled back to yesterday.
  const yday = istYesterday();
  const asOf = isDate(req.query.asOf) && req.query.asOf <= yday ? req.query.asOf : yday;
  const count = Math.min(12, Math.max(1, parseInt(req.query.count, 10) || 5));
  const base = monthFirst(parse(asOf));
  const months = Array.from({ length: 12 }, (_, i) => monthLabel(monthAdd(base, i)));
  const [bgt, rxl] = await Promise.all([
    resolveBudget(months),
    sf.query(`SELECT UPPER(MONTH_YEAR) AS M, COUNT(*) AS N FROM ${T_RXL} GROUP BY 1`),
  ]);
  const rxlSet = new Set(rxl.map(r => r.M));
  res.json({
    asOf, latestData: latest,
    blocks: defaultBlocks(asOf),
    months: months.map((m, i) => ({
      month: m, base: i === 0, budget: bgt[m], rxl: rxlSet.has(m), selected: i < count && !!bgt[m].session,
    })),
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   THE COMPUTE — one INSERT, base month + every projection month
   ══════════════════════════════════════════════════════════════════════════ */
const OUT_COLS = [
  { n: 'RUN_ID', t: 'NUMBER' }, { n: 'MONTH_YEAR', t: 'VARCHAR(20)' }, { n: 'MONTH_DATE', t: 'DATE' },
  { n: 'MONTH_NO', t: 'NUMBER' }, { n: 'ST_CD', t: 'VARCHAR(20)' }, { n: 'ST_NM', t: 'VARCHAR(100)' },
  { n: 'STAT', t: 'VARCHAR(20)' }, { n: 'MAJ_CAT', t: 'VARCHAR(100)' }, { n: 'SEG', t: 'VARCHAR(20)' },
  { n: 'DIV', t: 'VARCHAR(50)' }, { n: 'SUB_DIV', t: 'VARCHAR(50)' }, { n: 'SSN', t: 'VARCHAR(20)' },
  { n: 'ALGO_SSN', t: 'VARCHAR(20)' }, { n: 'ASP', t: 'NUMBER(18,4)' },
  { n: 'DISP_FIX', t: 'NUMBER(18,4)' }, { n: 'DISP_QTY', t: 'NUMBER(18,4)' },
  { n: 'BGT_Q', t: 'NUMBER(18,4)' }, { n: 'BGT_V', t: 'NUMBER(18,4)' }, { n: 'BGT_PD', t: 'NUMBER(18,6)' },
  { n: 'MTD_Q', t: 'NUMBER(18,4)' }, { n: 'MTD_V', t: 'NUMBER(18,4)' },
  { n: 'L7_REV_PD', t: 'NUMBER(18,6)' }, { n: 'L30_REV_PD', t: 'NUMBER(18,6)' }, { n: 'MTD_REV_PD', t: 'NUMBER(18,6)' },
  { n: 'REF_LW', t: 'NUMBER(18,6)' }, { n: 'REF_BGT', t: 'NUMBER(18,6)' }, { n: 'REF_ALGO', t: 'NUMBER(18,6)' },
  { n: 'REF_STR', t: 'NUMBER(18,6)' }, { n: 'GR_PCT', t: 'NUMBER(18,6)' },
  { n: 'AUTO_PD', t: 'NUMBER(18,6)' }, { n: 'AUTO_Q', t: 'NUMBER(18,4)' }, { n: 'AUTO_V', t: 'NUMBER(18,4)' },
  { n: 'RXL_L', t: 'NUMBER(18,4)' }, { n: 'STORE_AUTO_L', t: 'NUMBER(18,4)' },
  { n: 'FINAL_V', t: 'NUMBER(18,4)' }, { n: 'FINAL_Q', t: 'NUMBER(18,4)' },
  { n: 'REF_USED', t: 'VARCHAR(20)' }, { n: 'CREATED_AT', t: 'TIMESTAMP_NTZ' },
  /* Reference actuals with GM (db-scripts/453) — base month only; appended last
     so the positional INSERT and older rows (NULL) stay valid. */
  { n: 'L7_Q', t: 'NUMBER(18,4)' }, { n: 'L7_V', t: 'NUMBER(18,4)' }, { n: 'L7_GM_V', t: 'NUMBER(18,4)' },
  { n: 'L7_GM_PCT', t: 'NUMBER(18,6)' },
  { n: 'MTD_GM_V', t: 'NUMBER(18,4)' }, { n: 'MTD_GM_PCT', t: 'NUMBER(18,6)' },
  { n: 'L30_Q', t: 'NUMBER(18,4)' }, { n: 'L30_V', t: 'NUMBER(18,4)' }, { n: 'L30_GM_V', t: 'NUMBER(18,4)' },
  { n: 'L30_GM_PCT', t: 'NUMBER(18,6)' },
  { n: 'AUTO_GM_V', t: 'NUMBER(18,4)' },   // AUTO_V x autoGmPct (sheet FW / JR: AUTO SALE-VAL x 30%)
  /* Fixture columns (db-scripts/456, OCT MONTH sheet) — base month only.
     INT_FIX = STK_0001_Q / FINAL_DENSITY, AREA = INT_FIX x APF; per reference block:
     (FINAL_DENSITY = the product master's DENSITY_7FT since 20-Nov-2026; ACC_DENSITY 05..20-Nov; before: the Space Plan save)
     SALE_PSF = AVG_V_PD / AREA (Rs per sqft per day), ACH_PCT = SALE_PSF /
     MAX(minFlrPsf, the store's <B>_ST_PSF), AUTO_FIX = INT_FIX x ACH_PCT (AUTO SALE sheet
     AD-AG, 13-Oct-2026; before: REV_PD x ASP / AREA against the store APF). */
  { n: 'APF', t: 'NUMBER(18,6)' }, { n: 'FINAL_DENSITY', t: 'NUMBER(18,4)' }, { n: 'STK_0001_Q', t: 'NUMBER(18,4)' },
  { n: 'INT_FIX', t: 'NUMBER(18,6)' }, { n: 'AREA', t: 'NUMBER(18,4)' },
  ...['L7', 'MTD', 'L30'].flatMap(b => [
    { n: `${b}_AVG_V_PD`, t: 'NUMBER(18,6)' }, { n: `${b}_AVG_Q_PD`, t: 'NUMBER(18,6)' },
    { n: `${b}_SALE_PSF`, t: 'NUMBER(18,6)' }, { n: `${b}_ACH_PCT`, t: 'NUMBER(18,6)' },
    { n: `${b}_AUTO_FIX`, t: 'NUMBER(18,6)' },
  ]),
  /* AUTO SALE sheet (db-scripts/458, 13-Oct-2026) — base month only. Days and REV STS,
     then the sheet's BU..CK: budget per day, LW GR, the BGT consideration table, the
     2x / 5x cap and the FINAL month average per day. Value (_V) columns in lakhs (464). */
  { n: 'OP_DATE', t: 'DATE' }, { n: 'MTD_DAYS', t: 'NUMBER' }, { n: 'L7_DAYS', t: 'NUMBER' },
  { n: 'REM_DAYS', t: 'NUMBER' }, { n: 'MNTH_DAYS', t: 'NUMBER' }, { n: 'REV_STS', t: 'VARCHAR(20)' },
  { n: 'BGT_SALE_V', t: 'NUMBER(20,8)' }, { n: 'BGT_SALE_Q', t: 'NUMBER(18,4)' },
  { n: 'BGT_SALE_V_PD', t: 'NUMBER(20,8)' }, { n: 'BGT_SALE_Q_PD', t: 'NUMBER(18,6)' },
  { n: 'LW_VS_REM', t: 'NUMBER(18,6)' }, { n: 'LW_GR_SALE_Q', t: 'NUMBER(18,6)' },
  { n: 'BGT_FACTOR', t: 'NUMBER(18,6)' }, { n: 'BGT_SALES_Q', t: 'NUMBER(18,6)' },
  { n: 'REM_BGT_SALE_Q', t: 'NUMBER(18,6)' }, { n: 'REM_BGT_SALE_Q_CAP', t: 'NUMBER(18,6)' },
  { n: 'REM_BGT_SALE_V', t: 'NUMBER(20,8)' },
  { n: 'UPC_REM_BGT_Q', t: 'NUMBER(18,6)' }, { n: 'UPC_REM_BGT_V', t: 'NUMBER(20,8)' },
  { n: 'FINAL_REM_AVG_Q', t: 'NUMBER(18,6)' }, { n: 'FINAL_REM_AVG_V', t: 'NUMBER(20,8)' },
  { n: 'FINAL_MONTH_AVG_Q', t: 'NUMBER(18,6)' }, { n: 'FINAL_MONTH_AVG_V', t: 'NUMBER(20,8)' },
  { n: 'NEW_REF', t: 'VARCHAR(20)' },
  /* AUTO SALE sheet CL..CR (db-scripts/462, 13-Oct-2026) — base month only: month totals,
     the store's bottom-up total and the close to the store RXL. Value columns in lakhs,
     as the sheet (db-scripts/464). */
  { n: 'TTL_REM_SALE_Q', t: 'NUMBER(18,4)' }, { n: 'TTL_REM_SALE_V', t: 'NUMBER(20,8)' },
  { n: 'TTL_MONTH_SALE_Q', t: 'NUMBER(18,4)' }, { n: 'TTL_MONTH_SALE_V', t: 'NUMBER(20,8)' },
  { n: 'BTM_UP_RXL', t: 'NUMBER(20,8)' },
  { n: 'SALE_V_RXL_CAP', t: 'NUMBER(20,8)' }, { n: 'SALE_Q_RXL_CAP', t: 'NUMBER(18,4)' },
  /* AUTO SALE sheet AE (db-scripts/469, 13-Oct-2026) — base month only: the store's sale PSF of
     each reference block, SUM(<B>_AVG_V_PD) / SUM(AREA) over its categories. The block's ACH% is
     measured against it. MTD / L30 (db-scripts/471) follow the L-7 column. */
  { n: 'L7_ST_PSF', t: 'NUMBER(18,6)' }, { n: 'MTD_ST_PSF', t: 'NUMBER(18,6)' }, { n: 'L30_ST_PSF', t: 'NUMBER(18,6)' },
  /* AREA per reference block (db-scripts/475) — the same INT_FIX x APF as AREA (sheet AC, in the
     L-7 block), repeated in the MTD / L-30 blocks so each block shows the area its PSF divides by. */
  { n: 'MTD_AREA', t: 'NUMBER(18,4)' }, { n: 'L30_AREA', t: 'NUMBER(18,4)' },
  /* AUTO SALE REVIEW template BK / BL / BP / BQ / BR (db-scripts/481, 14-Oct-2026; ALGO SALES
     is 0 on the base month since 16-Oct-2026, db-scripts/484):
     AUTO SALE-Q / V PD = TTL MONTH SALE Q / V / MNTH DAYS (base month, V in lakhs);
     BGT GR% = the month's BGT V PD / the base month's - 1 (both >= grMinBgtVPd Rs, OC >= 0), else NA (NULL)
               - on VALUE since 17-Nov-2026 (user), it was BGT Q PD;
     FINAL GR% = NA ? -100% : MAX(APP -100% | -50%, MIN(BGT GR%, the month's SSN cap));
     ALGO SALES = MAX(the base month's AUTO SALE-Q PD x (1 + FINAL GR%), 0). */
  { n: 'AUTO_SALE_Q_PD', t: 'NUMBER(18,6)' }, { n: 'AUTO_SALE_V_PD', t: 'NUMBER(20,8)' },
  { n: 'BGT_GR_PCT', t: 'NUMBER(18,6)' }, { n: 'FINAL_GR_PCT', t: 'NUMBER(18,6)' }, { n: 'ALGO_SALES_Q', t: 'NUMBER(18,6)' },
];
const GR_COLS = ['BGT_GR_PCT', 'FINAL_GR_PCT', 'ALGO_SALES_Q'];   // also filled on the projection months
const SHEET_COLS = OUT_COLS.slice(OUT_COLS.findIndex(c => c.n === 'OP_DATE'));   // 460 + 462
const FIX_BLOCKS = [['L7', 'CK'], ['MTD', 'DC'], ['L30', 'DW']];   // block -> its revised per-day qty
/* Projection rows (NOV onwards) between AUTO_GM_V and the GR columns: the review template's budget
   block is filled from the month's own budget (db-scripts/485, 16-Oct-2026) - BGT SALE Q / V
   (BG..BJ, V in lakhs), the BGT factor of the month and BGT SALES Q (BO) = BGT Q PD x factor, which
   is the month's REF_BGT. The base-month chain after it (REM CAP, UPC, FINAL REM, TTL REM, BTM UP, NEW REF)
   stays empty and reads NA; FINAL MONTH AVG, TTL MONTH SALE and SALE RXL CAP get the month plan in
   projLwSql (fix A, 23-Oct-2026). */
const PROJ_MID = OUT_COLS.slice(OUT_COLS.findIndex(c => c.n === 'APF'), OUT_COLS.findIndex(c => c.n === GR_COLS[0])).map(c => c.n);
const PROJ_SHEET = (k, days) => ({
  OP_DATE: 'Y.OP_DATE', REM_DAYS: String(days), MNTH_DAYS: String(days), REV_STS: 'Y.REV_STS',
  BGT_SALE_V: `Y.BV${k} / 100000`, BGT_SALE_Q: `Y.BQ${k}`,
  BGT_SALE_V_PD: `Y.BV${k} / ${days} / 100000`, BGT_SALE_Q_PD: 'Y.BPD',
  BGT_FACTOR: 'Y.BGT_F', BGT_SALES_Q: 'Y.R_BGT',
  /* sheet BS = MAX(BO, BN, BR, 0) on the later months too (user, 16-Oct-2026, db-scripts/496): LW GR (BN)
     is not worked out there, so MAX(BGT SALES Q, ALGO SALES Q, 0). Shown only: the month's plan is AUTO_PD. */
  REM_BGT_SALE_Q: 'GREATEST(Y.R_BGT, GREATEST(COALESCE(Y.BK0, 0) * (1 + Y.GR), 0), 0)',
});
/* The reference columns are facts of the as-of (L-7 / MTD / L-30 sale and GM, APF, density, 0001
   stock, fixtures, area, PSF, ACH%, AUTO FIX, store PSF): the same for every plan month. The run
   writes them on the base row; the later months take them from it (db-scripts/494, 16-Oct-2026).
   MTD_Q / MTD_V / MTD_DAYS too (user, 16-Oct-2026): the later months show the as-of MTD; the grid
   totals count the reference sums on the earliest month in view only, so they are never added twice. */
const REF_COPY = ['MTD_Q', 'MTD_V', 'MTD_DAYS', 'L7_Q', 'L7_V', 'L7_GM_V', 'L7_GM_PCT', 'MTD_GM_V', 'MTD_GM_PCT', 'L30_Q', 'L30_V', 'L30_GM_V', 'L30_GM_PCT',
  'MTD_REV_PD', 'L7_REV_PD', 'L30_REV_PD', /* L7 / L30 too (user, 23-Oct-2026) */ 'APF', 'FINAL_DENSITY', 'STK_0001_Q', 'INT_FIX', 'AREA',
  ...FIX_BLOCKS.flatMap(([b]) => ['AVG_V_PD', 'AVG_Q_PD', 'SALE_PSF', 'ACH_PCT', 'AUTO_FIX'].map(x => `${b}_${x}`)),
  'L7_DAYS', 'L7_ST_PSF', 'MTD_ST_PSF', 'L30_ST_PSF', 'MTD_AREA', 'L30_AREA'];
/* `grid`: a Sub-Grid table (autoSaleGrid.js) - GRID_VALUE is one more key */
const refCopySql = (table, where, grid = false) => `UPDATE ${table} m
   SET ${REF_COPY.map(c => `${c} = b.${c}`).join(', ')}
  FROM (SELECT RUN_ID, ST_CD, MAJ_CAT, ${grid ? 'GRID_VALUE, ' : ''}${REF_COPY.join(', ')} FROM ${table} WHERE MONTH_NO = 0 AND ${where}) b
 WHERE m.MONTH_NO > 0 AND m.RUN_ID = b.RUN_ID AND m.ST_CD = b.ST_CD AND m.MAJ_CAT = b.MAJ_CAT${grid ? ' AND m.GRID_VALUE = b.GRID_VALUE' : ''}`;

/* LW VS REM / LW GR / BS / BK / BL on the later months (sheet BM, BN, BS, BK, BL; user, 16-Oct-2026,
   db-scripts/497), over the rows of `table` (an output table: AUTO_SALE_NEW_PLAN):
     LW VS REM = the month's average day contri / the L-7 days' average (as the base month, with the
                 month's days in place of the remaining days)
     LW GR     = MAX(base L7_REV_PD x age(REV STS) x MAX(SSN %, LW VS REM), 0)
     BS        = MAX(BGT SALES Q, LW GR, ALGO SALES Q, 0)
     BK / BL   = the month total (FINAL_Q / FINAL_V in lakhs) / the month days
     FINAL MONTH AVG Q / V, TTL MONTH SALE Q / V, SALE Q / V RXL CAP = the month plan (FINAL_Q / FINAL_V)
   `J` = a SQL JSON with lwSsnPct, ageFactor and lwGrMonths (month, or month x SSN, set false: BS without LW GR). L-7 window: as-of - 6 .. as-of of the run (lwFrom / lwTo
   override it). Shown only: the later month's plan stays AUTO_PD / FINAL_Q. */
const projLwSql = ({ table, where = 'TRUE', J, lwFrom = null, lwTo = null, grid = false, runTable = T_RUN }) => {
  const f = lwFrom ? `'${lwFrom}'::DATE` : 'DATEADD(DAY, -6, r.AS_OF)';
  const t = lwTo ? `'${lwTo}'::DATE` : 'r.AS_OF';
  /* a Sub-Grid table: GRID_VALUE is one more key; the day contri stays the category's */
  const gv = a => (grid ? `, ${a}.GRID_VALUE` : '');
  const gj = (a, b) => (grid ? ` AND ${a}.GRID_VALUE = ${b}.GRID_VALUE` : '');
  return `UPDATE ${table} m
   /* LW_GR_SALE_Q = 0 on a month / SSN where LW GR is OFF (user, 17-Nov-2026): it used to show the value
      it would have had, which read as if the plan took it */
   SET LW_VS_REM = u.LWR, LW_GR_SALE_Q = u.LWG_USE,
       REM_BGT_SALE_Q = GREATEST(COALESCE(m.BGT_SALES_Q, m.REF_BGT, 0), u.LWG_USE, COALESCE(m.ALGO_SALES_Q, 0), 0),
       /* CC on a later month: no cap - the plain MAX(BGT SALES Q, LW GR, ALGO SALES Q, 0) = BS (user,
          23-Oct-2026). The L-7 cap / L-30 floor is the current (base) month only. */
       REM_BGT_SALE_Q_CAP = GREATEST(COALESCE(m.BGT_SALES_Q, m.REF_BGT, 0), u.LWG_USE, COALESCE(m.ALGO_SALES_Q, 0), 0),
       /* CD = CC x ASP in lakhs, as on the base month (user, 29-Oct-2026: was left empty = NA) */
       REM_BGT_SALE_V = GREATEST(COALESCE(m.BGT_SALES_Q, m.REF_BGT, 0), u.LWG_USE, COALESCE(m.ALGO_SALES_Q, 0), 0)
                        * COALESCE(m.ASP, 0) / 100000,
       AUTO_SALE_Q_PD = COALESCE(m.FINAL_Q, 0) / DAY(LAST_DAY(m.MONTH_DATE)),
       AUTO_SALE_V_PD = COALESCE(m.FINAL_V, 0) / DAY(LAST_DAY(m.MONTH_DATE)) / 100000,
       /* the month's plan in the closing columns (fix A, user, 23-Oct-2026): FINAL MONTH AVG = the plan
          per day, TTL MONTH SALE and SALE RXL CAP = the plan (already RXL scaled / capped), V in lakhs.
          FINAL REM AVG / TTL REM too (user, 29-Oct-2026): a later month has no MTD, the whole month
          is remaining, so they are the plan per day / the plan. UPC / BTM UP / NEW REF stay base-month only (NA). */
       FINAL_MONTH_AVG_Q = COALESCE(m.FINAL_Q, 0) / DAY(LAST_DAY(m.MONTH_DATE)),
       FINAL_MONTH_AVG_V = COALESCE(m.FINAL_V, 0) / DAY(LAST_DAY(m.MONTH_DATE)) / 100000,
       FINAL_REM_AVG_Q = COALESCE(m.FINAL_Q, 0) / DAY(LAST_DAY(m.MONTH_DATE)),
       FINAL_REM_AVG_V = COALESCE(m.FINAL_V, 0) / DAY(LAST_DAY(m.MONTH_DATE)) / 100000,
       TTL_MONTH_SALE_Q = COALESCE(m.FINAL_Q, 0), TTL_MONTH_SALE_V = COALESCE(m.FINAL_V, 0) / 100000,
       TTL_REM_SALE_Q = COALESCE(m.FINAL_Q, 0), TTL_REM_SALE_V = COALESCE(m.FINAL_V, 0) / 100000,
       /* BTM UP RXL = the store's bottom-up total before the RXL step, in lakhs: STORE_AUTO_L on a
          later month (its TTL MONTH is already RXL scaled; user, 29-Oct-2026) */
       BTM_UP_RXL = m.STORE_AUTO_L,
       SALE_Q_RXL_CAP = COALESCE(m.FINAL_Q, 0), SALE_V_RXL_CAP = COALESCE(m.FINAL_V, 0) / 100000
  FROM (
    WITH P AS (
      SELECT p.RUN_ID, p.ST_CD, p.MAJ_CAT${gv('p')}, p.MONTH_NO, p.MONTH_DATE, p.MONTH_YEAR, p.SSN, b.L7_REV_PD, b.REV_STS, b.ALGO_SSN, ${f} AS LF, ${t} AS LT
      FROM ${table} p
      JOIN ${table} b ON b.RUN_ID = p.RUN_ID AND b.ST_CD = p.ST_CD AND b.MAJ_CAT = p.MAJ_CAT${gj('b', 'p')} AND b.MONTH_NO = 0
      JOIN ${runTable} r ON r.RUN_ID = p.RUN_ID
      WHERE p.MONTH_NO > 0 AND ${where.replace(/(^|[^.\w])RUN_ID/g, '$1p.RUN_ID')}
    ), W AS (SELECT DISTINCT RUN_ID, LF, LT FROM P),
    L AS (   -- the L-7 days' average contri, per run window
      SELECT W.RUN_ID, c.ST_CD, c.MAJ_CAT, AVG(c.SUBDIV_SSN_CONTRI) AS LC
      FROM W JOIN ${T_DWC} c ON c.CAL_DATE BETWEEN W.LF AND W.LT
      GROUP BY 1, 2, 3
    ), M AS (   -- the month's average contri
      SELECT DATE_TRUNC('MONTH', c.CAL_DATE) AS MD, c.ST_CD, c.MAJ_CAT, AVG(c.SUBDIV_SSN_CONTRI) AS MC
      FROM ${T_DWC} c
      WHERE DATE_TRUNC('MONTH', c.CAL_DATE) IN (SELECT DISTINCT DATE_TRUNC('MONTH', MONTH_DATE) FROM P)
      GROUP BY 1, 2, 3
    ), Q AS (
    SELECT P.RUN_ID, P.ST_CD, P.MAJ_CAT${gv('P')}, P.MONTH_NO, X.LWR,
           ${lwOnSql('NP.J', 'P.MONTH_YEAR', 'P.SSN', 'P.ALGO_SSN')} AS LW_ON,
           GREATEST(COALESCE(P.L7_REV_PD, 0)
                    * CASE P.REV_STS WHEN 'NEW-2' THEN COALESCE(GET(NP.J:new2AgeSsn, UPPER(P.SSN))::FLOAT, GET(NP.J:new2AgeSsn, P.ALGO_SSN)::FLOAT,   -- W / PW 100 % (16-Nov-2026)
                                                          NP.J:ageFactor:"NEW-2"::FLOAT, 0.70)
                                     WHEN 'NEW-1' THEN COALESCE(NP.J:ageFactor:"NEW-1"::FLOAT, 0.90) ELSE 1 END
                    * IFF(P.REV_STS = 'NEW-2', 1,   -- NEW-2: L7 REV PD x age only (user, 10-Nov-2026)
                      GREATEST(COALESCE(GET(NP.J:lwSsnPct, P.ALGO_SSN), NP.J:lwSsnPct:DEF,   -- SSN % per month removed (22-Oct-2026)
                                        IFF(P.ALGO_SSN IN ('S', 'A'), 0.60, 1))::FLOAT, X.LWR)), 0) AS LWG
    FROM P
    CROSS JOIN (SELECT ${J} AS J) NP
    LEFT JOIN L ON L.RUN_ID = P.RUN_ID AND L.ST_CD = P.ST_CD AND L.MAJ_CAT = P.MAJ_CAT
    LEFT JOIN M ON M.MD = DATE_TRUNC('MONTH', P.MONTH_DATE) AND M.ST_CD = P.ST_CD AND M.MAJ_CAT = P.MAJ_CAT
    CROSS JOIN LATERAL (SELECT COALESCE(M.MC / NULLIF(L.LC, 0), 0) AS LWR) X
    )
    SELECT Q.*, IFF(Q.LW_ON, Q.LWG, 0) AS LWG_USE FROM Q
  ) u
 WHERE m.MONTH_NO > 0 AND m.RUN_ID = u.RUN_ID AND m.ST_CD = u.ST_CD AND m.MAJ_CAT = u.MAJ_CAT${gj('m', 'u')} AND m.MONTH_NO = u.MONTH_NO`;
};

/* base-month only: a projection row has no value here, the grid and the export say NA */
const PROJ_NA = ['LW_VS_REM', 'LW_GR_SALE_Q', 'REM_BGT_SALE_Q', /* filled from 496, NA on older rows */ 'REM_BGT_SALE_Q_CAP', 'REM_BGT_SALE_V',
  'UPC_REM_BGT_Q', 'UPC_REM_BGT_V', 'FINAL_REM_AVG_Q', 'FINAL_REM_AVG_V', 'FINAL_MONTH_AVG_Q', 'FINAL_MONTH_AVG_V',
  'TTL_REM_SALE_Q', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_Q', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL', 'SALE_V_RXL_CAP', 'SALE_Q_RXL_CAP',
  'AUTO_SALE_Q_PD', 'AUTO_SALE_V_PD'];
const ADDED_COLS = OUT_COLS.slice(OUT_COLS.findIndex(c => c.n === 'L7_Q'));
const OUT_NAMES = OUT_COLS.map(c => c.n);

/* The AUTO SALE sheet carries every value column of its block in lakhs (CM = qty x
   ASP / 100000, CJ = (MTD_V / 10^5 + ...)): computed in Rs, written / 1e5 (db-scripts/464). */
const LAKH = e => `(${e}) / 100000`;
const lit = v => (Number.isFinite(Number(v)) ? String(Number(v)) : '0');
/** CASE over the algorithm season. */
const ssnCase = (tbl, col = 'X.ALGO_SSN') =>
  `CASE ${col} ${SEASONS.map(s => `WHEN '${s}' THEN ${lit(tbl[s])}`).join(' ')} ELSE ${lit(tbl.DEF)} END`;

/** BGT GR% floor per day (OC: 0) and FINAL GR% = NA ? -100% : MAX(APP | other floor, MIN(GR, the
    month's SSN cap)), on the row alias `a` (sheet BP / BQ). */
/** The season floor (P.lwSsnPct) of row alias `a`: the raw product SSN first, then the algorithm season,
    then DEF — every key it holds (SSNL too), not only the five algorithm seasons ssnCase knows. */
const floorCase = (tbl, a) => {
  const ks = Object.keys(tbl).filter(k => k !== 'DEF' && /^[A-Z0-9-]{1,12}$/.test(k));
  const when = ks.map(k => `WHEN '${k}' THEN ${lit(tbl[k])}`).join(' ');
  return ks.length ? `COALESCE(CASE UPPER(${a}.SSN) ${when} END, CASE ${a}.ALGO_SSN ${when} END, ${lit(tbl.DEF ?? 1)})` : lit(tbl.DEF ?? 1);
};
/* CC cap multiplier on L7 REV PD (user, 12-Nov-2026): the MAX of the SSN % pop-up (Growth / de-growth tab)
   / 100 - GM: its one cell (same every season), APP: the row's season cell (raw SSN first, then the algorithm
   season, else "other"). A SEG not in the pop-up, or a run without it, keeps capGm / capOther. */
const remCapX = (P, a) => {
  const cfg = P.lwFinal?.cfg || {};
  const segs = Object.entries(cfg).filter(([seg, c]) => /^[A-Z0-9_]{1,12}$/.test(seg) && c?.ssn?.DEF?.max != null);
  const fb = `IFF(${a}.SEG = 'GM', ${lit(P.capGm)}, ${lit(P.capOther)})`;
  if (!segs.length) return fb;
  const x = t => lit(Number(t.max) / 100);
  return `CASE UPPER(${a}.SEG) ${segs.map(([seg, c]) => {
    if (c.all) return `WHEN '${seg}' THEN ${x(c.ssn.DEF)}`;
    const ks = Object.keys(c.ssn).filter(k => k !== 'DEF' && /^[A-Z0-9-]{1,12}$/.test(k) && c.ssn[k]?.max != null);
    const when = ks.map(k => `WHEN '${k}' THEN ${x(c.ssn[k])}`).join(' ');
    return `WHEN '${seg}' THEN ${ks.length ? `COALESCE(CASE UPPER(${a}.SSN) ${when} END, CASE ${a}.ALGO_SSN ${when} END, ${x(c.ssn.DEF)})` : x(c.ssn.DEF)}`;
  }).join(' ')} ELSE ${fb} END`;
};
/* BGT GR% minimum, Rs of budget VALUE per day (17-Nov-2026; OC: 0) */
const grThr = (a, P) => `IFF(${a}.ALGO_SSN = 'OC', 0, ${lit(P.grMinBgtVPd ?? DEFAULT_PARAMS.grMinBgtVPd)})`;
const grClampP = (P, gr, a, C) => `IFF((${gr}) IS NULL, -1,
        GREATEST(IFF(${a}.SEG = 'APP', ${lit(P.grMinApp)}, ${lit(P.grMinOther)}), LEAST(${gr}, ${ssnCase(C.grCap, `${a}.ALGO_SSN`)})))`;

/** LW GR months, one month: true / false, or per SSN column { HW: true, S: false, DEF: true }
    (19-Oct-2026). All ticks the same collapse to true / false. */
const normLwMonth = (v) => {
  if (v === false || v === 'false') return false;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return true;
  const o = Object.fromEntries(Object.entries(v)
    .map(([k, x]) => [String(k).toUpperCase().trim(), x !== false && x !== 'false'])
    .filter(([k]) => /^[A-Z0-9-]{1,12}$/.test(k))
    .slice(0, 30));
  if (!('DEF' in o)) o.DEF = true;
  foldHwMw(o);
  const vals = Object.values(o);
  return vals.every(x => x) ? true : vals.every(x => !x) ? false : o;
};
/** SQL: does LW GR count in BS for this row? `J` = the parameters JSON, `m` the MON-YYYY, `ssn` the raw
    product SSN, `algo` the algorithm season. A month true / false applies to every SSN; a per-SSN month
    matches the raw SSN, then the season, then DEF; a month not listed is on. */
/* LW GR as the plan uses it on month m, from alias a's LW_GR_Q: the value where LW GR is ON for the
   month (or its SSN), else 0. Also what LW_GR_SALE_Q stores on the base month (user, 17-Nov-2026). */
const lwUsedExpr = (P, m, a) => {
  const v = P.lwGrMonths?.[m];
  if (v === undefined || v === true) return `${a}.LW_GR_Q`;
  if (v === false) return '0';
  const J = `PARSE_JSON('${JSON.stringify({ lwGrMonths: P.lwGrMonths }).replace(/'/g, "''")}')`;
  return `IFF(${lwOnSql(J, `'${m}'`, `${a}.SSN`, `${a}.ALGO_SSN`)}, ${a}.LW_GR_Q, 0)`;
};
const lwOnSql = (J, m, ssn, algo) => `COALESCE(
      IFF(IS_BOOLEAN(GET(${J}:lwGrMonths, ${m})), GET(${J}:lwGrMonths, ${m})::BOOLEAN, NULL),
      GET(GET(${J}:lwGrMonths, ${m}), UPPER(${ssn}))::BOOLEAN,
      GET(GET(${J}:lwGrMonths, ${m}), ${algo})::BOOLEAN,
      GET(GET(${J}:lwGrMonths, ${m}), 'DEF')::BOOLEAN, TRUE)`;

/** REV STS (sheet K): opened within revStsDays (<= as-of) -> NEW-2, else the store master STATUS. */
const revStsExpr = (a, P, asOf) => `CASE ${P.revStsDays > 0 ? `WHEN ${a}.OP_DATE > DATEADD(DAY, -${P.revStsDays}, '${asOf}'::DATE) AND ${a}.OP_DATE <= '${asOf}'::DATE THEN 'NEW-2'` : ''}
                 ELSE COALESCE(NULLIF(UPPER(${a}.STORE_STATUS), ''), 'OLD') END`;
/** A BGT consideration table (REV STS row x SSN column) as a CASE on alias `a`. A column matches the
    raw product SSN first (HW), then the algorithm season (W); DEF row / column catch the rest. */
const bgtCase = (t, a, rs = `${a}.REV_STS`) => {
  const row = r => {
    const ks = Object.keys(r).filter(k => k !== 'DEF');
    const when = ks.map(k => `WHEN '${k}' THEN ${lit(r[k])}`).join(' ');
    return ks.length ? `COALESCE(CASE UPPER(${a}.SSN) ${when} END, CASE ${a}.ALGO_SSN ${when} END, ${lit(r.DEF)})` : lit(r.DEF);
  };
  return `CASE ${rs} ${Object.keys(t).filter(k => k !== 'DEF').map(k => `WHEN '${k}' THEN ${row(t[k])}`).join(' ')}
    ELSE ${row(t.DEF)} END`;
};

/** The GM-floor revision of a per-day quantity, from the window's V and GM totals. */
const revExpr = (P, qpd, v, gm) => `GREATEST(CASE
      WHEN COALESCE(IFF(${v} = 0, 0, ${gm} / ${v}), 0) >= ${lit(P.revGmPct)} THEN ${qpd}
      ELSE ${qpd} * GREATEST(${lit(P.revMinFactor)},
             COALESCE(IFF((${v} - ${gm}) = 0, 0, ${v} / ((${v} - ${gm}) / ${lit(P.revValFactor)})), 0))
    END, 0)`;

/* `grid` (Auto Sale Sub-Grid, autoSaleGrid.js): the same algorithm one level down, store x MAJ_CAT x
   grid value. null = the MAJ_CAT engine, SQL unchanged. Otherwise { level, refT, refKey, saleT, dispT,
   gvSql } and the differences are the inputs only:
     reference  the grid reference cache (refT / refKey: VBRP per store x category x value x day)
     budget     saleT SALE_QTY x 1000 (thousands); value = that x the category's month-plan V / Q
     display    dispT DISP_QTY x 1000; DISP_FIX = the category's x the grid CONT_PCT
     0001 stock the as-of stock per grid value (gvSql over the product master row `pv`)
   Rows: store x category x value with any budget, display, reference sale or stock. RXL closes the
   store total over its grid rows - no tie-out to a MAJ_CAT run (user, 29-Oct-2026). */
function buildSql({ runId, asOf, months, bgt, roles, P, by, grid = null, table = T_OUT, scope = null }) {
  const storeScope = scopeStoreSql(scope, 's');   // Optional scope: the store keys narrow the compute
  const a = parse(asOf);
  const base = monthFirst(a);
  const baseEom = ymd(new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 0)));
  const R = roles;
  const scanStart = [R.main.frm, R.mtd.frm, R.fallback.frm].sort()[0];
  const scanEnd = [R.main.to, R.mtd.to, R.fallback.to].sort().slice(-1)[0];
  const mdefs = months.map((m, i) => {
    const d = parseMonthLabel(m);
    return { m, i, date: ymd(d), days: daysIn(d), sess: bgt[m]?.session || null };
  });
  const seasonMapSql = Object.entries(P.seasonMap).length
    ? `CASE UPPER(P.SSN) ${Object.entries(P.seasonMap).map(([k, v]) => `WHEN '${k}' THEN '${v}'`).join(' ')} ELSE UPPER(P.SSN) END`
    : 'UPPER(P.SSN)';
  const win = r => `CAL_DATE BETWEEN '${r.frm}' AND '${r.to}'`;
  const sumIn = (r, m) => `SUM(IFF(${win(r)}, ${m}, 0))`;
  /* Sub-grid: GV is one more key on every store x category join ('' on the MAJ_CAT engine) */
  const gk = a => (grid ? `, ${a}GV` : '');
  const gj = (a, b) => (grid ? ` AND ${a}.GV = ${b}.GV` : '');
  const gridTail = grid ? `, Y.GV, '${esc(grid.level, 20)}'` : '';

  /* Budget and display pivoted to one column per month. */
  const bgtWhere = mdefs.filter(d => d.sess)
    .map(d => `(SESSION_ID = '${esc(d.sess, 100)}' AND UPPER(MONTH_YEAR) = '${d.m}')`).join(' OR ') || 'FALSE';
  const bgtCols = mdefs.map(d => `SUM(IFF(UPPER(MONTH_YEAR) = '${d.m}', WITH_STR_FINAL_Q, 0)) AS BQ${d.i},
         SUM(IFF(UPPER(MONTH_YEAR) = '${d.m}', WITH_STR_FINAL_V, 0)) AS BV${d.i}`).join(',\n         ');
  const dispCols = mdefs.map(d => `MAX(IFF(UPPER(MONTH_YEAR) = '${d.m}', BGT_DISP_FIX, NULL)) AS DF${d.i},
         MAX(IFF(UPPER(MONTH_YEAR) = '${d.m}', DISP_QTY, NULL)) AS DQ${d.i}`).join(',\n         ');
  const rxlCols = mdefs.map(d => `MAX(IFF(UPPER(MONTH_YEAR) = '${d.m}', RXL_VALUE, NULL)) AS RX${d.i}`).join(', ');
  const monthList = mdefs.map(d => `'${d.m}'`).join(', ');

  const stat = `CASE
        WHEN UPPER(s.STATUS) = 'UPC' THEN 'UPC'
        ${P.new2Days > 0 ? `WHEN s.OP_DATE > DATEADD(DAY, -${P.new2Days}, '${asOf}'::DATE) THEN 'NEW-2'` : ''}
        ${P.new1Days > 0 ? `WHEN s.OP_DATE > DATEADD(DAY, -${P.new1Days}, '${asOf}'::DATE) THEN 'NEW-1'` : ''}
        ELSE COALESCE(NULLIF(UPPER(s.STATUS), ''), 'OLD') END`;

  /* MTD days F, REM days G — the sheet's F18 / G18. */
  const F = `LEAST(${a.getUTCDate()}, GREATEST(DATEDIFF(DAY, COALESCE(s.OP_DATE, '1900-01-01'::DATE), '${asOf}'::DATE) + 1, 0))`;
  const Gd = `GREATEST(DATEDIFF(DAY, GREATEST('${asOf}'::DATE, COALESCE(s.OP_DATE, '1900-01-01'::DATE)), '${baseEom}'::DATE), 0)`;
  const open = `GREATEST(DATEDIFF(DAY, COALESCE(s.OP_DATE, '1900-01-01'::DATE), '${asOf}'::DATE) + 1, 0)`;

  const gmPct = (gm, v) => `IFF(${v} = 0, NULL, ${gm} / ${v})`;
  const gmGate = i =>`IFF(X.SEG = 'GM' AND COALESCE(X.DQ${i}, 0) <= 0, 0, 1)`;
  /* NEW-2 age: W / PW 100 %, else ageFactor['NEW-2'] — same rule as LW GR (16-Nov-2026) */
  const age = `CASE X.STAT WHEN 'NEW-2' THEN ${floorCase({ ...P.new2AgeSsn, DEF: P.ageFactor['NEW-2'] }, 'X')} WHEN 'NEW-1' THEN ${lit(P.ageFactor['NEW-1'])} ELSE 1 END`;
  const rxlFactor = (i, mode) => {
    const missing = P.rxlMissing === 'zero' ? '0' : '1';
    const ratio = `(Y.RX${i} * 100000) / NULLIF(Y.STORE_V, 0)`;
    return mode === 'scale'
      ? `CASE WHEN Y.RX${i} IS NULL THEN ${missing} WHEN Y.RX${i} = 0 THEN 0 ELSE COALESCE(${ratio}, 0) END`
      : `CASE WHEN Y.RX${i} IS NULL THEN ${missing} WHEN Y.RX${i} = 0 THEN 0 ELSE COALESCE(LEAST(1, ${ratio}), 0) END`;
  };

  /* ── BASE month ── */
  const b0 = mdefs[0];
  /* AUTO SALE sheet X / AE per reference block: the value per day and the store's PSF
     (SUMIFS over ST_CD) */
  const avgV = b => `COALESCE(Y.${b}_V / NULLIF(Y.${b}_DAYS, 0), 0)`;
  /* Store PSF = SUM(<B>_AVG_V_PD) / SUM(AREA) over every category of the store, as the sheet AE
     (14-Oct-2026, db-scripts/480 — the AREA > 0 filter of 479 was undone at the user's request). */
  const stPsf = b => `SUM(${avgV(b)}) OVER (PARTITION BY Y.ST_CD)
    / NULLIF(SUM(Y.AREA) OVER (PARTITION BY Y.ST_CD), 0)`;
  const baseSel = `
  SELECT ${runId}, '${b0.m}', '${b0.date}'::DATE, 0,
         Y.ST_CD, Y.ST_NM, Y.STAT, Y.MAJ_CAT, Y.SEG, Y."DIV", Y.SUB_DIV, Y.SSN, Y.ALGO_SSN, Y.ASP,
         Y.DF0, Y.DQ0, Y.BQ0, Y.BV0, Y.FN,
         Y.MTD_Q, Y.MTD_V, Y.CK, Y.DW, Y.DC,
         Y.HT, Y.HV, NULL, NULL, NULL,
         Y.IC, Y.AUTO_Q, Y.AUTO_V, Y.RX0, Y.STORE_V / 100000,
         Y.FV, IFF(COALESCE(Y.DQ0, 0) <= 0, GREATEST(Y.MTD_Q, 0), COALESCE(Y.FV / NULLIF(Y.ASP, 0), 0)),
         Y.REF_USED, ${NOW_IST},
         Y.L7_Q, Y.L7_V, Y.L7_GM, ${gmPct('Y.L7_GM', 'Y.L7_V')},
         Y.MTD_GM, ${gmPct('Y.MTD_GM', 'Y.MTD_V')},
         Y.L30_Q, Y.L30_V, Y.L30_GM, ${gmPct('Y.L30_GM', 'Y.L30_V')},
         Y.AUTO_V * ${lit(P.autoGmPct)},
         Y.APF, Y.FINAL_DENSITY, Y.STK_0001_Q, Y.INT_FIX, Y.AREA,
         ${FIX_BLOCKS.map(([b]) => {
           /* AUTO SALE sheet AD / AF / AG (13-Oct-2026), every block: SALE PSF = <B>_AVG_V_PD / AREA,
              ACH% = SALE PSF / MAX(minFlrPsf, the store's <B>_ST_PSF), AUTO FIX = INT_FIX x ACH%. */
           const psf = `IFF(COALESCE(Y.AREA, 0) = 0, NULL, ${avgV(b)} / Y.AREA)`;
           const ach = `${psf} / GREATEST(${lit(P.minFlrPsf)}, COALESCE(${stPsf(b)}, 0))`;
           return `COALESCE(Y.${b}_V / NULLIF(Y.${b}_DAYS, 0), 0), COALESCE(Y.${b}_Q / NULLIF(Y.${b}_DAYS, 0), 0),
         ${psf}, ${ach}, Y.INT_FIX * ${ach}`;
         }).join(',\n         ')},
         Y.OP_DATE, Y.F_DAYS, LEAST(${R.main.days}, Y.OPEN_DAYS), Y.G_DAYS, Y.H_DAYS, Y.REV_STS,
         ${LAKH('Y.BV0')}, Y.BQ0, ${LAKH('Y.BGT_V_PD')}, Y.FN, Y.LW_VS_REM, ${lwUsedExpr(P, b0.m, 'Y')}, Y.BGT_F, Y.BGT_SALES_Q,
         Y.REM_Q, Y.REM_Q_CAP, ${LAKH('Y.REM_Q_CAP * Y.ASP')}, Y.UPC_Q, ${LAKH('Y.UPC_V')},
         Y.FIN_REM_Q, ${LAKH('Y.FIN_REM_V')}, Y.FIN_MONTH_Q, ${LAKH('Y.FIN_MONTH_V')}, Y.NEW_REF,
         Y.TTL_REM_Q, ${LAKH('Y.TTL_REM_Q * Y.ASP')}, Y.TTL_MONTH_Q, ${LAKH('Y.TTL_MONTH_V')}, ${LAKH('Y.BTM_UP_RXL')},
         ${LAKH('Y.RXL_CAP_V')}, COALESCE(Y.RXL_CAP_V / NULLIF(Y.ASP, 0), 0),
         ${FIX_BLOCKS.map(([b]) => `COALESCE(${stPsf(b)}, 0)`).join(', ')}, Y.AREA, Y.AREA,
         Y.BK1, ${LAKH('Y.BL1')}, Y.BP, Y.BQ, Y.BR_Q${gridTail}
  FROM (
    SELECT Z.*,
      CASE WHEN Z.RX0 IS NULL THEN ${P.rxlMissing === 'zero' ? '0' : 'Z.AUTO_V'}
           WHEN Z.RX0 = 0 THEN 0
           ELSE GREATEST(Z.MTD_V, COALESCE(Z.AUTO_V / NULLIF(Z.STORE_V, 0) * Z.RX0 * 100000, 0)) END AS FV
    FROM (
      SELECT W.*, SUM(W.AUTO_V) OVER (PARTITION BY W.ST_CD) AS STORE_V
      FROM (
        SELECT V.*,
          GREATEST(V.MTD_Q + V.IM, 0)                 AS AUTO_Q,
          GREATEST(V.MTD_V + V.IM * V.ASP, 0)         AS AUTO_V,
          GREATEST(V.MTD_Q + V.IM, 0) / NULLIF(V.H_DAYS, 0) AS FL
        FROM (
          SELECT U.*,
            IFF(U.STAT = 'UPC', U.IC * ${b0.days}, U.IC * U.G_DAYS * ${gmGate(0).replace(/X\./g, 'U.')}) AS IM
          FROM (
            SELECT T.*,
              IFF(T.STAT = 'UPC', T.FN,
                  IFF(T.CK > 0, LEAST(T.HX, ${lit(P.capMult)} * T.CK), GREATEST(${lit(P.l30Floor)} * T.DW, T.HX))) AS IC,
              CASE WHEN T.STAT = 'UPC' THEN 'UPC BGT'
                   WHEN T.CK > 0 AND T.HX > ${lit(P.capMult)} * T.CK THEN 'CAP 3X L7'
                   WHEN T.CK <= 0 AND ${lit(P.l30Floor)} * T.DW > T.HX THEN 'L30 FLOOR'
                   WHEN T.HX = 0 THEN 'NONE'
                   WHEN T.HV > T.HT THEN 'BGT'
                   ELSE 'LW GR' END AS REF_USED
            FROM (
              SELECT X.*,
                GREATEST(X.HT, X.HV, 0) AS HX
              FROM (
                SELECT X.*,
                  GREATEST(GREATEST(X.CK, 0) * ${age}
                           * GREATEST(${ssnCase(P.lwSeasonFloor)}, ${lit(P.subDivGr)}), 0) AS HT,
                  IFF(X.STAT = 'UPC', 0, X.FN * ${ssnCase(P.baseBgtFactor)} * IFF(X.DC > 0, 0, 1)) AS HV
                FROM NX X
              ) X
            ) T
          ) U
        ) V
      ) W
    ) Z
  ) Y`;

  /* ── PROJECTION months ── */
  const projSel = mdefs.slice(1).map((d) => {
    const k = d.i;
    const C = projCfgM(P, k, d.m);
    const bpd = `(COALESCE(X.BQ${k}, 0) / ${d.days})`;
    /* BGT GR% on VALUE (user, 17-Nov-2026): the month's BGT V per day against the base month's */
    const bvpd = `(COALESCE(X.BV${k}, 0) / ${d.days})`;
    const fnv = `(COALESCE(X.BV0, 0) / ${b0.days})`;
    const thr = grThr('X', P);
    const grRaw = `IFF(${bvpd} >= ${thr} AND ${fnv} >= ${thr} AND ${fnv} > 0, ${bvpd} / ${fnv} - 1, NULL)`;
    const gr = grClampP(P, grRaw, 'X', C);
    /* a month with its own BGT consideration table (REV STS x SSN, 16-Oct-2026) uses it; else the
       season BGT factor of Parameters (NEW-1 / NEW-2: newBgtFactor) as before */
    const bgtF = P.bgtTables[d.m]
      ? bgtCase(P.bgtTables[d.m], 'X', revStsExpr('X', P, asOf))
      : C.newBgtFactor === null
        ? ssnCase(C.bgtFactor)
        : `IFF(X.STAT IN ('NEW-1','NEW-2'), ${lit(C.newBgtFactor)}, ${ssnCase(C.bgtFactor)})`;
    const pick = C.strOn
      ? `IFF(X.CK > 0, GREATEST(X.R_BGT, X.R_ALGO, 0), GREATEST(X.R_BGT, X.R_ALGO, X.R_STR, 0))`
      : `GREATEST(X.R_BGT, X.R_ALGO, 0)`;
    const refUsed = `CASE WHEN X.STAT = 'UPC' THEN 'UPC BGT'
        WHEN X.AUTO_PD = 0 THEN 'NONE'
        WHEN X.AUTO_PD = X.R_ALGO THEN 'ALGO'
        WHEN X.AUTO_PD = X.R_BGT THEN 'BGT'
        ELSE 'STR' END`;
    return `
  SELECT ${runId}, '${d.m}', '${d.date}'::DATE, ${k},
         Y.ST_CD, Y.ST_NM, Y.STAT, Y.MAJ_CAT, Y.SEG, Y."DIV", Y.SUB_DIV, Y.SSN, Y.ALGO_SSN, Y.ASP,
         Y.DF${k}, Y.DQ${k}, Y.BQ${k}, Y.BV${k}, Y.BPD,
         NULL, NULL, NULL, NULL, NULL,
         NULL, Y.R_BGT, Y.R_ALGO, Y.R_STR, Y.GR,
         Y.AUTO_PD, Y.AUTO_Q, Y.AUTO_V, Y.RX${k}, Y.STORE_V / 100000,
         Y.FV, COALESCE(Y.FV / NULLIF(Y.ASP, 0), 0),
         Y.REF_USED, ${NOW_IST},
         NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
         Y.AUTO_V * ${lit(P.autoGmPct)},
         ${PROJ_MID.map(c => PROJ_SHEET(k, d.days)[c] || 'NULL').join(', ')},
         Y.GR_RAW, Y.GR, GREATEST(COALESCE(Y.BK0, 0) * (1 + Y.GR), 0)${gridTail}
  FROM (
    SELECT Z.*, Z.AUTO_V * (${rxlFactor(k, C.rxl).replace(/Y\./g, 'Z.')}) * ${gmGate(k).replace(/X\./g, 'Z.')} AS FV
    FROM (
      SELECT W.*, SUM(W.AUTO_V) OVER (PARTITION BY W.ST_CD) AS STORE_V
      FROM (
        SELECT X.*, ${refUsed} AS REF_USED,
          X.AUTO_PD * ${d.days} * ${gmGate(k)}               AS AUTO_Q,
          X.AUTO_PD * ${d.days} * ${gmGate(k)} * X.ASP       AS AUTO_V
        FROM (
          SELECT X.*,
            IFF(X.STAT = 'UPC', X.BPD, ${pick}) AS AUTO_PD
          FROM (
            SELECT X.*,
              ${bpd} AS BPD,
              ${grRaw} AS GR_RAW,
              ${gr} AS GR,
              ${bgtF} AS BGT_F,
              ${bpd} * ${bgtF} AS R_BGT,
              ${revStsExpr('X', P, asOf)} AS REV_STS,
              /* ALGO grows from the base month's AUTO SALE Q PD (BK, = the ALGO SALES Q column's base), not the
                 older FL (user, 18-Nov-2026: the plan took a lower ALGO than the column showed); FL if BK is missing */
              GREATEST(COALESCE(K.BK, B.FL) * (1 + ${gr}), 0) AS R_ALGO,
              COALESCE(X.DQ${k}, 0) / ${lit(P.strDays)} AS R_STR,
              K.BK AS BK0
            FROM X JOIN BASE B ON B.ST_CD = X.ST_CD AND B.MAJ_CAT = X.MAJ_CAT${gj('B', 'X')}
            LEFT JOIN BK0 K ON K.ST_CD = X.ST_CD AND K.MAJ_CAT = X.MAJ_CAT${gj('K', 'X')}
          ) X
        ) X
      ) W
    ) Z
  ) Y`;
  });

  /* ── AUTO SALE sheet block (base month; sheet column in brackets) ──
     REV STS [K]   opened within revStsDays (<= as-of) -> NEW-2, else store STATUS
     LW VS REM [BY] avg day contri of the remaining days / of the L-7 days
     LW GR [BZ]    MAX(L7_REV_PD x age(NEW-2 .7 / W, PW 1; NEW-1 .9) x MAX(SSN %, LW VS REM), 0); NEW-2: L7_REV_PD x age
     BGT [CA]      BGT Q PD x BGT consideration table (REV STS x SSN)
     REM [CB]      MAX(CA, BZ, 0)
     CAP [CC]      L7 > 0 ? MIN(CB, L7 x 2 (GM) | 5) : MAX(L30 x 30%, CB)
     UPC [CE/CF]   BGT Q / V per day for UPC, else 0
     FINAL REM [CG/CH]   UPC ? UPC : CAP (value = qty x ASP)
     FINAL MONTH [CI/CJ] UPC ? FINAL REM : (MTD + FINAL REM x REM days) / MNTH days, in Rs */
  /* NEW-2 age: the season's new2AgeSsn (W / PW 100 %), else ageFactor['NEW-2'] (16-Nov-2026) */
  const revAge = `CASE N.REV_STS WHEN 'NEW-2' THEN ${floorCase({ ...P.new2AgeSsn, DEF: P.ageFactor['NEW-2'] }, 'N')} WHEN 'NEW-1' THEN ${lit(P.ageFactor['NEW-1'])} ELSE 1 END`;
  /* a season column matches the raw product SSN first (HW), then the algorithm season (W) */
  /* the base month's own table (Parameters bgtTables, 16-Oct-2026), else the default bgtTable */
  const bgtF = bgtCase(P.bgtTables[b0.m] || P.bgtTable, 'N');
  /* CL..CR: TTL REM = UPC ? the month budget qty : FINAL REM AVG x REM days; TTL MONTH =
     MTD + TTL REM; BTM UP RXL = the store's SUM(TTL MONTH V); SALE V RXL CAP = RXL = 0 ? 0 :
     MAX(MTD_V, TTL MONTH V / BTM UP RXL x RXL); SALE Q RXL CAP = that / ASP. A store with
     no RXL row follows rxlMissing (skip = uncapped). */
  const rxlCap = `CASE WHEN T.RX0 IS NULL THEN ${P.rxlMissing === 'zero' ? '0' : 'T.TTL_MONTH_V'}
         WHEN T.RX0 = 0 THEN 0
         ELSE GREATEST(GREATEST(T.MTD_V, 0), COALESCE(T.TTL_MONTH_V / NULLIF(T.BTM_UP_RXL, 0), 0) * T.RX0 * 100000) END`;
  /* LW GR months (Parameters lwGrMonths): off for the base month = BS / NEW_REF without LW GR (the column still shows it) */
  const lwUse = lwUsedExpr(P, b0.m, 'N');
  /* N0: REV STS, LW VS REM, LW GR, the BGT consideration table and BGT SALES Q (sheet K, BM..BO) */
  const nxHead = `SELECT N.*,
          /* NEW-2 (user, 10-Nov-2026): L7 REV PD x age only - no MAX(season floor, LW VS REM) */
          GREATEST(N.CK * ${revAge} * IFF(N.REV_STS = 'NEW-2', 1, GREATEST(${floorCase(P.lwSsnPct, 'N')}, N.LW_VS_REM)), 0) AS LW_GR_Q,
          ${bgtF} AS BGT_F,
          N.FN * (${bgtF}) AS BGT_SALES_Q
        FROM (
          SELECT X.*,
            ${revStsExpr('X', P, asOf)} AS REV_STS,
            X.BV0 / ${b0.days} AS BGT_V_PD,
            COALESCE(lw.REM_C / NULLIF(lw.LW_C, 0), 0) AS LW_VS_REM
          FROM X LEFT JOIN LWR lw ON lw.ST_CD = X.ST_CD AND lw.MAJ_CAT = X.MAJ_CAT
        ) N`;
  /* From REM BGT SALE Q (sheet BS) to SALE V RXL CAP (CH), over the rows of `src`. `withAlgo`:
     BS = MAX(BGT SALES Q, LW GR, ALGO SALES, 0) (review template, 16-Oct-2026), else without ALGO. */
  const nxTail = (src, withAlgo) => `SELECT T.*, ${rxlCap} AS RXL_CAP_V
  FROM (
    SELECT T.*, SUM(T.TTL_MONTH_V) OVER (PARTITION BY T.ST_CD) AS BTM_UP_RXL
    FROM (
      SELECT T.*, GREATEST(T.MTD_Q + T.TTL_REM_Q, 0) AS TTL_MONTH_Q,
             GREATEST(T.MTD_V + T.TTL_REM_Q * T.ASP, 0) AS TTL_MONTH_V
      FROM (
        SELECT T.*, IFF(T.REV_STS = 'UPC', T.BQ0, T.FIN_REM_Q * T.G_DAYS) AS TTL_REM_Q
        FROM (
  SELECT N.*,
    IFF(N.REV_STS = 'UPC', N.UPC_Q, N.REM_Q_CAP) AS FIN_REM_Q,
    IFF(N.REV_STS = 'UPC', N.UPC_Q, N.REM_Q_CAP) * N.ASP AS FIN_REM_V,
    GREATEST(IFF(N.REV_STS = 'UPC', N.UPC_Q,
      COALESCE((N.MTD_Q + N.REM_Q_CAP * N.G_DAYS) / NULLIF(N.H_DAYS, 0), 0)), 0) AS FIN_MONTH_Q,
    IFF(N.REV_STS = 'UPC', N.UPC_Q * N.ASP,
      COALESCE((GREATEST(N.MTD_V, 0) + N.REM_Q_CAP * N.ASP * N.G_DAYS) / NULLIF(N.H_DAYS, 0), 0)) AS FIN_MONTH_V,
    CASE WHEN N.REV_STS = 'UPC' THEN 'UPC BGT'
         WHEN N.CK > 0 AND N.REM_Q > N.REM_Q_CAP THEN 'CAP ' || TO_VARCHAR(${remCapX(P, 'N')}) || 'X L7'
         WHEN N.CK <= 0 AND N.REM_Q_CAP > N.REM_Q THEN 'L30 FLOOR'
         WHEN N.REM_Q_CAP = 0 THEN 'NONE'
         WHEN N.BGT_SALES_Q >= ${lwUse} THEN 'BGT'
         ELSE 'LW GR' END AS NEW_REF
  FROM (
    SELECT N.*,
      /* CC: the L7 cap = the SSN % pop-up MAX (GM one, APP per season; user, 12-Nov-2026) */
      IFF(N.CK > 0, LEAST(N.REM_Q, N.CK * ${remCapX(P, 'N')}),
          GREATEST(N.DW * ${lit(P.l30Floor)}, N.REM_Q)) AS REM_Q_CAP,
      IFF(N.REV_STS = 'UPC', N.FN, 0) AS UPC_Q,
      IFF(N.REV_STS = 'UPC', N.BGT_V_PD, 0) AS UPC_V
    FROM (
      SELECT N.*, GREATEST(N.BGT_SALES_Q, ${lwUse}, ${withAlgo ? '0 /* ALGO SALES Q: in the MAX, 0 on the base month (16-Oct-2026: it would grow from this row’s own plan) */, ' : ''}0) AS REM_Q
      FROM (
        ${src}
      ) N
    ) N
  ) N
        ) T
      ) T
    ) T
  ) T`;
  /* The review template's BS = MAX(BO, BN, BR, 0) takes ALGO SALES; on the current (base) month
     ALGO SALES = 0 (user, 16-Oct-2026), so BS is budget / LW GR as before and there is no loop:
     BK / BL = the month plan per day (TTL MONTH / MNTH DAYS), BP / BQ the base month against itself.
     NOV onwards grow BK by their FINAL GR% (projection rows). */
  const nxSql = `SELECT G.*, 0 AS BR_Q
        FROM (
          SELECT G.*, ${grClampP(P, 'G.BP', 'G', projCfg(P, 1))} AS BQ
          FROM (
            SELECT G.*,
              COALESCE(G.TTL_MONTH_Q / NULLIF(G.H_DAYS, 0), 0) AS BK1,
              COALESCE(G.TTL_MONTH_V / NULLIF(G.H_DAYS, 0), 0) AS BL1,
              /* the base month against itself: 0%, or NA when its BGT per day is under the floor */
              IFF(COALESCE(G.BV0, 0) / ${b0.days} >= ${grThr('G', P)} AND COALESCE(G.BV0, 0) > 0, 0, NULL) AS BP
            FROM (
              ${nxTail(nxHead, true)}
            ) G
          ) G
        ) G`;

  /* Sub-grid inputs: the grid budget / display (both in thousands), each article's grid value, and the
     row universe (store x category x value with any budget, display, reference sale or 0001 stock) */
  const gvN = c => `COALESCE(NULLIF(UPPER(TRIM(${c})), ''), 'NA')`;
  const mIn = mdefs.map(d => `'${d.date}'::DATE`).join(', ');
  const gridCtes = !grid ? '' : `
), BGG AS (
  SELECT ST_CD, MAJ_CAT, ${gvN('SUB_VALUE')} AS GV,
         ${mdefs.map(d => `SUM(IFF(MONTH_DATE = '${d.date}'::DATE, SALE_QTY, 0)) * 1000 AS BQ${d.i}`).join(',\n         ')}
  FROM ${grid.saleT} WHERE MONTH_DATE IN (${mIn})
  GROUP BY 1, 2, 3
), DPG AS (
  SELECT ST_CD, MAJ_CAT, ${gvN('SUB_VALUE')} AS GV,
         ${mdefs.map(d => `MAX(IFF(MONTH_DATE = '${d.date}'::DATE, CONT_PCT, NULL)) AS DC${d.i}, MAX(IFF(MONTH_DATE = '${d.date}'::DATE, DISP_QTY, NULL)) * 1000 AS DQ${d.i}`).join(',\n         ')}
  FROM ${grid.dispT} WHERE MONTH_DATE IN (${mIn})
  GROUP BY 1, 2, 3
), PVG AS (
  SELECT LTRIM(ARTICLE_NUMBER, '0') AS MK, ${gvN(grid.gvSql)} AS GV FROM ${T_PM}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0') ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1`;
  const guCte = !grid ? '' : `, GU AS (
  SELECT ST_CD, MAJ_CAT, GV FROM D
  UNION SELECT ST_CD, MAJ_CAT, GV FROM BGG WHERE ${mdefs.map(d => `BQ${d.i} > 0`).join(' OR ')}
  UNION SELECT ST_CD, MAJ_CAT, GV FROM DPG WHERE ${mdefs.map(d => `DQ${d.i} > 0`).join(' OR ')}
  UNION SELECT ST_CD, MAJ_CAT, GV FROM STK WHERE Q > 0
)`;
  /* the BQ / BV / DF / DQ columns of X0: the category's, or the grid value's */
  const x0Bgt = m => (!grid
    ? `COALESCE(bg.BQ${m.i}, 0) AS BQ${m.i}, COALESCE(bg.BV${m.i}, 0) AS BV${m.i}, dp.DF${m.i}, dp.DQ${m.i}`
    : `COALESCE(gb.BQ${m.i}, 0) AS BQ${m.i}, COALESCE(gb.BQ${m.i} * COALESCE(bg.BV${m.i} / NULLIF(bg.BQ${m.i}, 0), P.ASP, 0), 0) AS BV${m.i}, dp.DF${m.i} * gd.DC${m.i} AS DF${m.i}, gd.DQ${m.i}`);

  const cols = [...OUT_NAMES, ...(grid ? ['GRID_VALUE', 'GRID_LEVEL'] : [])].map(qid).join(', ');
  return `
INSERT INTO ${table} (${cols})
WITH PR AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY SSN) AS RN FROM ${T_PROD}
), D AS (
  SELECT ST_CD, MAJ_CAT${gk('')},
         ${sumIn(R.main, 'ACT_SALE_Q')} AS L7_Q, ${sumIn(R.main, 'ACT_SALE_V')} AS L7_V, ${sumIn(R.main, 'ACT_GM_VAL')} AS L7_GM,
         ${sumIn(R.mtd, 'ACT_SALE_Q')} AS MTD_Q, ${sumIn(R.mtd, 'ACT_SALE_V')} AS MTD_V, ${sumIn(R.mtd, 'ACT_GM_VAL')} AS MTD_GM,
         ${sumIn(R.fallback, 'ACT_SALE_Q')} AS L30_Q, ${sumIn(R.fallback, 'ACT_SALE_V')} AS L30_V, ${sumIn(R.fallback, 'ACT_GM_VAL')} AS L30_GM
  FROM ${grid ? grid.refT : T_DAYREF}
  WHERE ${grid ? `REF_KEY = '${esc(grid.refKey, 40)}' AND ` : ''}CAL_DATE BETWEEN '${scanStart}' AND '${scanEnd}'
  GROUP BY ST_CD, MAJ_CAT${gk('')}
), BG AS (
  SELECT ST_CD, MAJ_CAT,
         ${bgtCols}
  FROM ${T_MPR} WHERE ${bgtWhere}
  GROUP BY ST_CD, MAJ_CAT
), DP AS (
  SELECT ST_CD, MAJCAT AS MAJ_CAT,
         ${dispCols}
  FROM ${T_DISP} WHERE UPPER(MONTH_YEAR) IN (${monthList})
  GROUP BY ST_CD, MAJCAT
), RX AS (
  SELECT ST_CD, ${rxlCols}
  FROM ${T_RXL} WHERE UPPER(MONTH_YEAR) IN (${monthList})
  GROUP BY ST_CD${gridCtes}
), STK AS (
  /* store stock at LGORT 0001 on the as-of date (the newest snapshot within 7 days before it) */
  SELECT k.WERKS AS ST_CD, m.MAJ_CAT${grid ? ", COALESCE(pv.GV, 'NA') AS GV" : ''}, SUM(k.LABST) AS Q
  FROM ${T_STOCK} k JOIN ${T_ARTMC} m ON LTRIM(k.MATNR, '0') = m.mat_key${grid ? "\n  LEFT JOIN PVG pv ON pv.MK = LTRIM(k.MATNR, '0')" : ''}
  WHERE k.LGORT = '0001'
    AND k.STOCK_DATE::DATE = (SELECT MAX(STOCK_DATE::DATE) FROM ${T_STOCK}
                              WHERE LGORT = '0001' AND STOCK_DATE::DATE BETWEEN DATEADD(DAY, -7, '${asOf}'::DATE) AND '${asOf}'::DATE)
  GROUP BY 1, 2${grid ? ', 3' : ''}
), ${P.lwFinal?.sources?.length
    ? lwFinalCtes({ asOf, lwFrom: R.main.frm, lwTo: R.main.to, lwFinal: P.lwFinal })
    : `LWR AS (
  /* LW VS REM: average day contri of the remaining days / of the L-7 days */
  SELECT ST_CD, MAJ_CAT,
         AVG(IFF(CAL_DATE BETWEEN '${R.main.frm}' AND '${R.main.to}', SUBDIV_SSN_CONTRI, NULL)) AS LW_C,
         AVG(IFF(CAL_DATE > '${asOf}'::DATE AND CAL_DATE <= '${baseEom}'::DATE, SUBDIV_SSN_CONTRI, NULL)) AS REM_C
  FROM ${T_DWC}
  WHERE CAL_DATE BETWEEN LEAST('${R.main.frm}'::DATE, '${asOf}'::DATE) AND '${baseEom}'::DATE
  GROUP BY ST_CD, MAJ_CAT
)`}${guCte}, X0 AS (
  SELECT s.ST_CD, s.ST_NM, ${stat} AS STAT, s.OP_DATE, s.STATUS AS STORE_STATUS,
         P.MAJ_CAT, P.SEG, P."DIV" AS "DIV", P.SUB_DIV, P.SSN, ${seasonMapSql} AS ALGO_SSN,
         COALESCE(P.ASP, 0) AS ASP,
         ${F} AS F_DAYS, ${Gd} AS G_DAYS, ${open} AS OPEN_DAYS,
         COALESCE(d.L7_Q, 0) AS L7_Q, COALESCE(d.L7_V, 0) AS L7_V, COALESCE(d.L7_GM, 0) AS L7_GM,
         COALESCE(d.MTD_Q, 0) AS MTD_Q, COALESCE(d.MTD_V, 0) AS MTD_V, COALESCE(d.MTD_GM, 0) AS MTD_GM,
         COALESCE(d.L30_Q, 0) AS L30_Q, COALESCE(d.L30_V, 0) AS L30_V, COALESCE(d.L30_GM, 0) AS L30_GM,
         /* per-day divisors — AUTO SALE sheet ALGO REV (13-Oct-2026): L-7 ÷ L-7 DAYS (G = MIN(7, days
            since opening)), MTD ÷ MTD DAYS (F), L-30 ÷ 30 flat (BP / BQ: AW / 30) */
         LEAST(${R.main.days}, ${open}) AS L7_DAYS, ${F} AS MTD_DAYS, ${R.fallback.days} AS L30_DAYS,
         TRY_TO_DOUBLE(TO_VARCHAR(s.APF)) AS APF, /* FINAL_DENSITY = the product master's DENSITY_7FT (20-Nov-2026, user: "use density 7ft everywhere in auto sale";
            05-Nov-2026 it was ACC_DENSITY, user: "final_density pick from product
            master (acc density column)" — the Space Plan save left whole categories out, e.g. the winter ones) */
         NULLIF(TRY_TO_DOUBLE(TO_VARCHAR(P.DENSITY_7FT)), 0) AS FINAL_DENSITY, COALESCE(st.Q, 0) AS STK_0001_Q,
         ${mdefs.map(m => `${x0Bgt(m)}, rx.RX${m.i}`).join(',\n         ')}${grid ? ',\n         g.GV' : ''}
  FROM ${T_STORE_OP} s
  CROSS JOIN (SELECT * FROM PR WHERE RN = 1) P${grid ? '\n  JOIN GU g ON g.ST_CD = s.ST_CD AND g.MAJ_CAT = P.MAJ_CAT' : ''}
  LEFT JOIN D  d  ON d.ST_CD  = s.ST_CD AND d.MAJ_CAT  = P.MAJ_CAT${gj('d', 'g')}
  LEFT JOIN BG bg ON bg.ST_CD = s.ST_CD AND bg.MAJ_CAT = P.MAJ_CAT
  LEFT JOIN DP dp ON dp.ST_CD = s.ST_CD AND dp.MAJ_CAT = P.MAJ_CAT
  LEFT JOIN RX rx ON rx.ST_CD = s.ST_CD
  LEFT JOIN STK st ON st.ST_CD = s.ST_CD AND st.MAJ_CAT = P.MAJ_CAT${gj('st', 'g')}${grid ? `
  LEFT JOIN BGG gb ON gb.ST_CD = s.ST_CD AND gb.MAJ_CAT = P.MAJ_CAT AND gb.GV = g.GV
  LEFT JOIN DPG gd ON gd.ST_CD = s.ST_CD AND gd.MAJ_CAT = P.MAJ_CAT AND gd.GV = g.GV` : ''}${storeScope ? `
  WHERE ${storeScope}` : ''}
), X AS (
  SELECT X0.*,
    X0.F_DAYS + X0.G_DAYS AS H_DAYS,
    X0.BQ0 / ${b0.days} AS FN,
    X0.STK_0001_Q / NULLIF(X0.FINAL_DENSITY, 0) AS INT_FIX,
    X0.STK_0001_Q / NULLIF(X0.FINAL_DENSITY, 0) * X0.APF AS AREA,
    ${revExpr(P, 'COALESCE(X0.L7_Q / NULLIF(X0.L7_DAYS, 0), 0)', 'X0.L7_V', 'X0.L7_GM')} AS CK,
    ${revExpr(P, 'COALESCE(X0.MTD_Q / NULLIF(X0.F_DAYS, 0), 0)', 'X0.MTD_V', 'X0.MTD_GM')} AS DC,
    ${revExpr(P, 'COALESCE(X0.L30_Q / NULLIF(X0.L30_DAYS, 0), 0)', 'X0.L30_V', 'X0.L30_GM')} AS DW
  FROM X0
), NX AS (
  ${nxSql}
), BK0 AS (
  /* AUTO SALE-Q PD of the base month (review template BK): what ALGO SALES grows from */
  SELECT ST_CD, MAJ_CAT${gk('')}, BK1 AS BK FROM NX
), BASE AS (
  SELECT ST_CD, MAJ_CAT${gk('')}, AUTO_Q / NULLIF(H_DAYS, 0) AS FL FROM (
    SELECT T.ST_CD, T.MAJ_CAT${gk('T.')}, T.H_DAYS,
      GREATEST(T.MTD_Q + IFF(T.STAT = 'UPC', T.IC * ${b0.days}, T.IC * T.G_DAYS * IFF(T.SEG = 'GM' AND COALESCE(T.DQ0, 0) <= 0, 0, 1)), 0) AS AUTO_Q
    FROM (
      SELECT X.*,
        IFF(X.STAT = 'UPC', X.FN,
            IFF(X.CK > 0, LEAST(GREATEST(X.HT, X.HV, 0), ${lit(P.capMult)} * X.CK),
                GREATEST(${lit(P.l30Floor)} * X.DW, GREATEST(X.HT, X.HV, 0)))) AS IC
      FROM (
        SELECT X.*,
          GREATEST(GREATEST(X.CK, 0) * ${age} * GREATEST(${ssnCase(P.lwSeasonFloor)}, ${lit(P.subDivGr)}), 0) AS HT,
          IFF(X.STAT = 'UPC', 0, X.FN * ${ssnCase(P.baseBgtFactor)} * IFF(X.DC > 0, 0, 1)) AS HV
        FROM X
      ) X
    ) T
  )
)
${[baseSel, ...projSel].join('\nUNION ALL\n')}`;
}

/* recorded on every run's PARAMS.densitySource (was the Space Plan save's table name until 05-Nov-2026) */
const DENSITY_SOURCE = 'SLV_DIM_PRODUCT.DENSITY_7FT';

/** The base month's newest Space Plan save, or null (no longer the FINAL DENSITY source — kept for callers).
    The name is checked before it reaches SQL: it comes from a table, not the user. */
async function resolveSpaceSave(monthStart) {
  const r = await sf.queryOne(`SELECT TABLE_NAME FROM ${T_SP_LOG}
      WHERE PLAN_DT = '${monthStart}'::DATE AND COALESCE(STATUS, '') NOT IN ('REJECTED', 'SUPERSEDED')
        AND TABLE_NAME IS NOT NULL ORDER BY ID DESC LIMIT 1`).catch(() => null);
  const t = r && String(r.TABLE_NAME || '');
  return t && /^[A-Z0-9_]{1,128}$/.test(t) ? t : null;
}

/* Transfer In columns of a run (autoSaleNewTrf.js): the base month's OP STOCK (when an opening stock
   date is set), then month by month. Shared by Generate and the pipeline's Transfer In retry. Throws. */
async function trfSteps({ runId, months, opStkDate, job = {} }) {
  if (opStkDate) {
    job.phase = `opening stock ${opStkDate}`;
    await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID = ${runId}`);
    await sf.query(`INSERT INTO ${T_OPSTK} (RUN_ID, STOCK_DATE, ST_CD, MAJ_CAT, Q)
        SELECT ${runId}, '${opStkDate}'::DATE, ST_CD, MAJ_CAT, Q FROM (${TRF.openStockSql(opStkDate)})`, {}, { warehouse: WH, timeout: 1800 });
    const os = await sf.queryOne(`SELECT SUM(s.Q) AS TOT, SUM(IFF(o.ST_CD IS NULL, s.Q, 0)) AS UNPLANNED
        FROM ${T_OPSTK} s
        LEFT JOIN (SELECT DISTINCT ST_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT FROM ${T_OUT} WHERE RUN_ID = ${runId} AND MONTH_NO = 0) o
          ON o.ST_CD = s.ST_CD AND o.MAJ_CAT = s.MAJ_CAT
        WHERE s.RUN_ID = ${runId}`, {}, { warehouse: WH });
    job.openStock = { date: opStkDate, total: Number(os?.TOT || 0), unplanned: Number(os?.UNPLANNED || 0) };
  }
  for (let i = 0; i < months.length; i++) {
    job.phase = `transfer-in ${months[i]}`;
    await sf.query(TRF.trfStepSql({ runId, months, i, T: TRF_T, opStk: !!opStkDate }), {}, { warehouse: WH, timeout: 1800 });
  }
}

/* Re-work the Transfer In columns of a finished run (the pipeline's retry when they failed at Generate);
   clears the run's Transfer In error on success. */
async function rerunTrf(runId) {
  const run = await sf.queryOne(`SELECT STATUS, MONTHS, PARAMS:opStkDate::STRING AS OPS FROM ${T_RUN} WHERE RUN_ID = ${Number(runId)}`);
  if (!run || !['DONE', 'HELD'].includes(run.STATUS)) throw new Error(`Auto Sale run ${runId} is not finished.`);
  const months = typeof run.MONTHS === 'string' ? JSON.parse(run.MONTHS) : run.MONTHS;
  await trfSteps({ runId: Number(runId), months, opStkDate: run.OPS || null });
  await sf.query(`UPDATE ${T_RUN} SET ERROR_MSG = NULL WHERE RUN_ID = ${Number(runId)} AND ERROR_MSG ILIKE 'Transfer In columns failed%'`);
}

/* ── jobs ── */
const jobs = new Map();
const evict = id => setTimeout(() => jobs.delete(id), 60 * 60 * 1000).unref?.();

router.post('/auto-sale-new/compute', P_MANAGE, asyncHandler(async (req, res) => {
  const r = await startCompute(req.body, actor(req));
  res.status(r.status).json(r.json);
}));

/* Start a Generate run: the button's POST /compute, and the 06:45 daily run (autoSaleNewDaily.js).
   Returns { status, json } as soon as the run is logged; the compute itself runs in the background. */
/* One start at a time (17-Nov-2026): the RUNNING check below only sees a run once its row is written, a few
   seconds in, so quick repeat clicks each started a full run. While a start is being set up, another is refused. */
let starting = false;
async function startCompute(...args) {
  if (starting) return { status: 409, json: { error: 'A run is already starting — wait for it.' } };
  starting = true;
  try { return await startComputeOnce(...args); } finally { starting = false; }
}
async function startComputeOnce(reqBody, by) {
  await ensureTables();
  const fail = (status, error) => ({ status, json: { error } });
  if (isDate(reqBody?.asOf) && reqBody.asOf > istYesterday()) {
    return fail(400, `As-of ${reqBody.asOf} is today or later — pick ${istYesterday()} or an earlier day.`);
  }
  const running = await sf.queryOne(`SELECT RUN_ID FROM ${T_RUN} WHERE STATUS = 'RUNNING'
      AND STARTED_AT > DATEADD(HOUR, -2, ${NOW_IST}) ORDER BY RUN_ID DESC LIMIT 1`);
  if (running) return fail(409, `A run is already in progress (run ${running.RUN_ID}).`);

  const body = reqBody || {};
  if (!isDate(body.asOf)) return fail(400, 'asOf (YYYY-MM-DD) is required.');
  const asOf = body.asOf;
  const baseLabel = monthLabel(monthFirst(parse(asOf)));
  let months = (Array.isArray(body.months) ? body.months : []).map(m => String(m).toUpperCase())
    .filter(m => parseMonthLabel(m));
  months = [...new Set([baseLabel, ...months])]
    .sort((x, y) => parseMonthLabel(x) - parseMonthLabel(y))
    .filter(m => parseMonthLabel(m) >= parseMonthLabel(baseLabel))
    .slice(0, 13);

  let roles, blocks;
  try { ({ roles, blocks } = parseRoleBlocks(body.blocks, asOf)); } catch (e) {
    return fail(e.status || 400, e.message);
  }
  /* the fixed constants + the cards as SAVED (the page no longer edits constants; 24-Oct-2026) */
  const P = (await loadParams()).params;
  const bgt = await resolveBudget(months);
  const noBgt = months.filter(m => !bgt[m].session);
  if (noBgt.includes(baseLabel)) {
    return fail(400, `No saved month plan carries ${baseLabel} — the base month needs a budget.`);
  }

  /* LW VS REM = FINAL LW GR/DGR: snapshot the SEG x SSN take % and the day-wise budget
     sessions into the run's PARAMS, so the run reads exactly what is recorded */
  const lwWarn = [];
  {
    const g = await loadGrowthPct();
    const src = await dayWiseSources(lwFinalMonths(asOf, roles.main.frm, roles.main.to));
    P.lwSsnPct = seasonFloorFrac(g);   // the Season floor % row of the Growth / de-growth tab
    P.lwFinal = {
      cfg: g.cfg, savedAt: g.savedAt || null,
      sources: src.filter(x => x.table).map(({ month, table, session }) => ({ month, table, session })),
    };
    const miss = src.filter(x => !x.table).map(x => x.month);
    if (!P.lwFinal.sources.length) lwWarn.push('LW VS REM: no day-wise plan for the L-7 / as-of month — the day-contri ratio is used instead of FINAL LW.');
    else if (miss.length) lwWarn.push(`LW VS REM (FINAL LW): no day-wise plan for ${miss.join(', ')}.`);
  }

  const scope = normScope(body.scope);   // Optional scope (the pipeline); null = the whole estate
  const runId = Date.now();
  await sf.query(
    `INSERT INTO ${T_RUN} (RUN_ID, STATUS, AS_OF, BASE_MONTH, MONTHS, BLOCKS, PARAMS, BGT_SESSIONS, STARTED_AT, STARTED_BY)
     SELECT ${runId}, 'RUNNING', '${asOf}'::DATE, '${baseLabel}', PARSE_JSON(@m), PARSE_JSON(@b), PARSE_JSON(@p), PARSE_JSON(@s), ${NOW_IST}, @by`,
    { m: JSON.stringify(months), b: JSON.stringify(blocks), p: JSON.stringify({ ...P, densitySource: DENSITY_SOURCE, ...(scope ? { scope } : {}) }), s: JSON.stringify(bgt), by });

  const jobId = `asn-${runId}`;
  const job = { jobId, runId, phase: 'computing', started: Date.now(), ended: false, ok: null, months, bgt };
  jobs.set(jobId, job);
  const started = { status: 200, json: { jobId, runId, months, budget: bgt, warnings: [
    ...lwWarn,
    ...(noBgt.length ? [`No budget for ${noBgt.join(', ')} — those months plan from ALGO / STR only.`] : []),
    ...(scope ? [`Scoped run (${scopeLabel(scope)}) — it cannot be approved to Live.`] : []),
  ] } };

  (async () => {
    try {
      const sql = buildSql({ runId, asOf, months, bgt, roles, P, by, scope });
      await sf.query(sql, {}, { warehouse: WH, timeout: 1800 });
      if (scopeHasProd(scope)) { job.phase = 'scope'; await applyProdScope(T_OUT, runId, scope); }
      if (months.length > 1) {
        job.phase = 'references';
        await sf.query(refCopySql(T_OUT, `RUN_ID = ${runId}`), {}, { warehouse: WH, timeout: 1800 });
        await sf.query(projLwSql({
          table: T_OUT, where: `RUN_ID = ${runId}`, lwFrom: roles.main.frm, lwTo: roles.main.to,
          J: `PARSE_JSON('${JSON.stringify({ lwSsnPct: P.lwSsnPct, lwSsnPctMonths: P.lwSsnPctMonths, ageFactor: P.ageFactor, new2AgeSsn: P.new2AgeSsn, lwGrMonths: P.lwGrMonths }).replace(/'/g, "''")}')`,
        }), {}, { warehouse: WH, timeout: 1800 });
      }
      /* Transfer In columns (autoSaleNewTrf.js): OP STOCK of the base month first, then month by month.
         Not fatal: the sale is the run's plan; a failure here is kept on the run and shown. */
      let trfErr = null;
      try {
        await trfSteps({ runId, months, opStkDate: P.opStkDate, job });
      } catch (e) {
        trfErr = `Transfer In columns failed: ${e.message}`;
        job.warning = trfErr;
      }
      job.phase = 'counting';
      const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
      job.phase = 'pruning';
      /* Approved runs are never pruned — Live reads them. Of the rest, the newest
         KEEP_RUNS keep their rows; older ones stay in the log as history. */
      await sf.query(`DELETE FROM ${T_OUT}
          WHERE RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
            AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_RUN}
                                WHERE (STATUS IN ('DONE', 'HELD', 'SHADOW') OR RUN_ID = ${runId})
                                  AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
                                ORDER BY RUN_ID DESC LIMIT ${KEEP_RUNS})`, {}, { warehouse: WH, timeout: 600 });
      await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID NOT IN (SELECT DISTINCT RUN_ID FROM ${T_OUT})`, {}, { warehouse: WH, timeout: 600 });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', ROWS_SAVED = ${Number(cnt?.N || 0)},
          COMPLETED_AT = ${NOW_IST}, ERROR_MSG = @e WHERE RUN_ID = ${runId}`, { e: trfErr ? trfErr.slice(0, 3900) : null });
      Object.assign(job, { phase: 'done', ended: true, ok: true, rows: Number(cnt?.N || 0), elapsedMs: Date.now() - job.started });
      /* The 06:45 daily run (autoSaleNewDaily.js) passes autoApprove: its months go Live as soon as it is DONE
         (user, 17-Nov-2026). Not after a Transfer In failure - the last approved run stays Live then. */
      if (reqBody?.autoApprove === true && !scope) {
        if (trfErr) job.approve = { skipped: 'Transfer In columns failed — not approved to Live.' };
        else {
          try { job.approve = await approveMonths(runId, months, 'Auto: daily run', by); }
          catch (e) { job.approve = { error: e.message }; console.error(`[auto-sale] run ${runId}: auto-approve failed - ${e.message}`); }
        }
      }
      /* Auto PR follows every successful Generate (user, 03-Nov-2026): queued, in the background; the pipeline
         passes autoPr: false (it runs Purchase as its own stage). Not after a Transfer In failure.
         autoPrDelPend: false (the daily run, user 17-Nov-2026) runs it without delivery pending PO. */
      if (reqBody?.autoPr !== false) {
        if (trfErr) job.autoPr = { skipped: 'Transfer In columns failed — Auto PR not run.' };
        else {
          const prOpts = reqBody?.autoPrDelPend === false ? { ...(P.autoPr || {}), useDelPend: false } : P.autoPr;
          job.autoPr = { queued: true }; require('./autoPr').autoPrAfterGenerate('MAJ', runId, by, prOpts);
        }
      }
    } catch (e) {
      Object.assign(job, { phase: 'failed', ended: true, ok: false, error: e.message });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = ${NOW_IST}
          WHERE RUN_ID = ${runId}`, { e: String(e.message).slice(0, 3900) }).catch(() => {});
    } finally { evict(jobId); }
  })();
  return started;
}

/* GET /auto-sale-new/stock-dates — the Store Stock page's saved dates, for the Opening stock tab. The date only
   picks the day: the run rebuilds that day's full Store x MAJ_CAT TOTAL (the saved table keeps 50,000 rows). */
router.get('/auto-sale-new/stock-dates', P_VIEW, asyncHandler(async (req, res) => {
  /* every META column is TEXT (AS_OF_DT 'YYYY-MM-DD', LOADED_AT an ISO UTC string): read as stored */
  const rows = await sf.query(`SELECT AS_OF_DT AS STOCK_DATE, LOADED_AT, LOADED_BY, ROW_COUNT, GROUPS,
      TRY_PARSE_JSON(OPTS):groupBy AS GROUP_BY
    FROM ${T_STK_META} WHERE TRY_TO_DATE(AS_OF_DT) IS NOT NULL ORDER BY TRY_TO_DATE(AS_OF_DT) DESC`);
  res.json({
    dates: rows.map(r => {
      const g = typeof r.GROUP_BY === 'string' ? (() => { try { return JSON.parse(r.GROUP_BY); } catch { return []; } })() : (r.GROUP_BY || []);
      return { STOCK_DATE: r.STOCK_DATE, LOADED_AT: r.LOADED_AT, LOADED_BY: r.LOADED_BY,
        ROW_COUNT: Number(r.ROW_COUNT || 0), GROUPS: Number(r.GROUPS || 0), GROUP_BY: g };
    }),
    locations: TRF.OPEN_STK_LOCS,
  });
}));

router.get('/auto-sale-new/status/:jobId', P_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json(job);
  // A restart loses the handle, not the run — answer from the log.
  const runId = Number(String(req.params.jobId).replace(/^asn-/, ''));
  const row = Number.isFinite(runId)
    ? await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${runId}`) : null;
  if (!row) return res.status(404).json({ error: 'Unknown job.' });
  const ended = row.STATUS !== 'RUNNING';
  res.json({ jobId: req.params.jobId, runId, phase: row.STATUS.toLowerCase(), ended,
    ok: ['DONE', 'HELD'].includes(row.STATUS), rows: row.ROWS_SAVED, error: row.ERROR_MSG });
}));

/* Engine v2 (trend, SP_AUTO_SALE_V2) is removed from the app (user, 21-Oct-2026): its runs - the
   daily system:auto-sale-v2 ones and any PARAMS.engine = 'V2' - are no longer listed or approvable. */
const NOT_V2 = `COALESCE(PARAMS:engine::STRING, '') <> 'V2' AND COALESCE(STARTED_BY, '') <> 'system:auto-sale-v2'`;

router.get('/auto-sale-new/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT RUN_ID, STATUS, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF, BASE_MONTH, MONTHS, BLOCKS, BGT_SESSIONS, ROWS_SAVED,
      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT,
      STARTED_BY, ERROR_MSG, PARAMS:opStkDate::STRING AS OP_STK_DATE FROM ${T_RUN}
      WHERE (RUN_ID IN (SELECT RUN_ID FROM (SELECT RUN_ID FROM ${T_RUN} WHERE ${NOT_V2} ORDER BY RUN_ID DESC LIMIT 30))
         AND ${NOT_V2})
         OR RUN_ID IN (SELECT RUN_ID FROM ${T_APPR})   -- a Live run never drops off the list
      ORDER BY RUN_ID DESC`);
  const [kept, appr] = await Promise.all([
    sf.query(`SELECT DISTINCT RUN_ID FROM ${T_OUT}`),
    sf.query(`SELECT MONTH_YEAR, RUN_ID, APPROVED_BY, TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT FROM ${T_APPR}`),
  ]);
  const keptSet = new Set(kept.map(r => String(r.RUN_ID)));
  const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
  res.json({
    runs: rows.map(r => ({ ...r, RUN_ID: String(r.RUN_ID), MONTHS: j(r.MONTHS), BLOCKS: j(r.BLOCKS),
      BGT_SESSIONS: j(r.BGT_SESSIONS), hasData: keptSet.has(String(r.RUN_ID)),
      approvedMonths: appr.filter(a => String(a.RUN_ID) === String(r.RUN_ID)).map(a => a.MONTH_YEAR) })),
    approval: appr.map(a => ({ ...a, RUN_ID: String(a.RUN_ID) })),
  });
}));

/* ══════════════════════════════════════════════════════════════════════════
   RESULT GRID
   ══════════════════════════════════════════════════════════════════════════ */
/* The grid follows the AUTO SALE sheet (13-Oct-2026): its DEL columns stay in the
   table (Dashboard, ALC Gandola, RXL summary, v2 accuracy read FINAL_Q / FINAL_V)
   but are not shown or exported here. */
const GRID_DEL = new Set(['RUN_ID', 'MONTH_DATE', 'CREATED_AT',
  'ALGO_SSN', 'DISP_FIX', 'DISP_QTY', 'BGT_Q', 'BGT_V', 'BGT_PD', 'REF_LW', 'REF_BGT', 'REF_ALGO', 'REF_STR',
  'GR_PCT', 'AUTO_PD', 'AUTO_Q', 'AUTO_V', 'STORE_AUTO_L', 'FINAL_V', 'FINAL_Q', 'REF_USED', 'AUTO_GM_V']);
/* Column sequence of the AUTO SALE sheet (13-Oct-2026, A..BZ): identity and days, then each
   reference block in turn — L-7, MTD, L-30 — then the budget / FINAL MONTH AVG / RXL close.
   BGT_FACTOR (not a sheet column) sits beside BGT SALES Q. Any table column not named here
   and not in GRID_DEL is appended at the end, so a new column never disappears silently. */
const GRID_SEQ = ['MONTH_YEAR', 'MONTH_NO', 'ST_CD', 'ST_NM', 'OP_DATE', 'MTD_DAYS', 'L7_DAYS', 'REM_DAYS',
  'MNTH_DAYS', 'STAT', 'REV_STS', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN',
  'ASP', 'APF', 'FINAL_DENSITY', 'STK_0001_Q', 'INT_FIX',
  'L7_Q', 'L7_V', 'L7_AVG_V_PD', 'L7_AVG_Q_PD', 'L7_GM_V', 'L7_REV_PD', 'L7_GM_PCT',
  'AREA', 'L7_SALE_PSF', 'L7_ST_PSF', 'L7_ACH_PCT', 'L7_AUTO_FIX',
  'MTD_Q', 'MTD_V', 'MTD_AVG_V_PD', 'MTD_AVG_Q_PD', 'MTD_GM_V', 'MTD_REV_PD', 'MTD_GM_PCT',
  'MTD_AREA', 'MTD_SALE_PSF', 'MTD_ST_PSF', 'MTD_ACH_PCT', 'MTD_AUTO_FIX',
  // L-30 in the same column order as L-7 / MTD (user, 13-Oct-2026); RXL_L right after the block
  'L30_Q', 'L30_V', 'L30_AVG_V_PD', 'L30_AVG_Q_PD', 'L30_GM_V', 'L30_REV_PD', 'L30_GM_PCT',
  'L30_AREA', 'L30_SALE_PSF', 'L30_ST_PSF', 'L30_ACH_PCT', 'L30_AUTO_FIX', 'RXL_L',
  'BGT_SALE_V', 'BGT_SALE_Q', 'BGT_SALE_V_PD', 'BGT_SALE_Q_PD',
  'AUTO_SALE_Q_PD', 'AUTO_SALE_V_PD', 'LW_VS_REM', 'LW_GR_SALE_Q',   // review template BK / BL
  'BGT_FACTOR', 'BGT_SALES_Q', 'BGT_GR_PCT', 'FINAL_GR_PCT', 'ALGO_SALES_Q',   // BP / BQ / BR
  'REM_BGT_SALE_Q', 'REM_BGT_SALE_Q_CAP', 'REM_BGT_SALE_V',
  'UPC_REM_BGT_Q', 'UPC_REM_BGT_V', 'FINAL_REM_AVG_Q', 'FINAL_REM_AVG_V', 'FINAL_MONTH_AVG_Q', 'FINAL_MONTH_AVG_V',
  'NEW_REF', 'TTL_REM_SALE_Q', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_Q', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL',
  'SALE_V_RXL_CAP', 'SALE_Q_RXL_CAP'];
/* + the 18 Transfer In columns (Book1322.xlsx, 24-Oct-2026) at the end, in the spec's order */
const GRID_COLS = [...GRID_SEQ.filter(c => OUT_NAMES.includes(c)),
  ...OUT_NAMES.filter(c => !GRID_DEL.has(c) && !GRID_SEQ.includes(c)), ...TRF.TRF_COLS.map(c => c.n)];
const GRID_NUM = new Set([...OUT_COLS, ...TRF.TRF_COLS].filter(c => c.t.startsWith('NUMBER')).map(c => c.n));
const GRID_TEXT = GRID_COLS.filter(c => !GRID_NUM.has(c));
/* A number the run left empty (projection months, no density / no stock, older runs) reads
   as 0 in the grid and the export, never blank (user, 13-Oct-2026). */
const GRID_KEEP_NULL = new Set(['BGT_GR_PCT', ...PROJ_NA]);   // empty = NA (BP under the floor / base-month only, 485)
const gridExpr = c => (GRID_NUM.has(c) && !GRID_KEEP_NULL.has(c) ? `COALESCE(${qid(c)}, 0)` : qid(c));
/* Export = what the grid shows (user, 04-Nov-2026: ASP 113.8947 on the file vs 114 on screen): a number
   under 100 to 2 decimals, 100 and over to 0 — AsnGrid's rule. The lakh columns (4 dp on screen too)
   and the % columns (fractions, shown x100) stay as stored. Shared with the Sub-Grid export. */
const EXPORT_RAW = new Set(['BGT_SALE_V', 'BGT_SALE_V_PD', 'AUTO_SALE_V_PD', 'REM_BGT_SALE_V', 'UPC_REM_BGT_V', 'FINAL_REM_AVG_V',
  'FINAL_MONTH_AVG_V', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL', 'SALE_V_RXL_CAP', 'MONTH_NO']);
const exportExpr = (c) => {
  const e = gridExpr(c);
  if (!GRID_NUM.has(c) || EXPORT_RAW.has(c) || /PCT$/.test(c)) return e;
  return `IFF(ABS(${e}) < 100, ROUND(${e}, 2), ROUND(${e}, 0))`;
};
/* a column filter value: numbers as plain text (0, 234.5624 — not 0.000000), text as stored */
const filterKey = c => (GRID_NUM.has(c) ? `TO_VARCHAR(${gridExpr(c)}::FLOAT)` : `TO_VARCHAR(${qid(c)})`);

function gridWhere(q) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  if (Array.isArray(q.livePairs) && q.livePairs.length) {
    /* Live, several months: each month from the run approved for it */
    parts[0] = `(${q.livePairs.map(([r, m]) => `(RUN_ID = ${Number(r)} AND MONTH_YEAR = '${esc(m, 20)}')`).join(' OR ')})`;
  } else if (q.month) {
    /* one month, or several picked together on the result chips (?month=OCT-2026,NOV-2026) */
    const ms = [...new Set(String(q.month).split(',').map(m => m.trim().toUpperCase()).filter(Boolean))];
    if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${esc(m, 20)}'`).join(', ')})`);
  }
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR ST_NM ILIKE ${like} OR MAJ_CAT ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!GRID_COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const blank = vals.some(v => v === '' || v == null);
    const or = [];
    /* matched as the grid shows it: an empty number is 0 (NA columns stay empty) */
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (blank) or.push(`${gridExpr(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

router.get('/auto-sale-new/result', P_VIEW, asyncHandler(async (req, res) => serveGrid(req.query, res)));

async function serveGrid(q, res, extra = {}) {
  let where;
  try { where = gridWhere(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const req = { query: q };
  const all = req.query.all === 'true';
  const limit = all ? 2000000 : Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = GRID_COLS.includes(req.query.sort) ? `${gridExpr(req.query.sort)} ${dir} NULLS LAST` : 'ST_CD, MAJ_CAT, MONTH_NO';
  const [rows, cnt, tot] = await Promise.all([
    sf.query(`SELECT ${GRID_COLS.map(c => `${gridExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} ${where}`),
    /* the reference sums (MTD, L-7 / MTD / L-30 GM) are the as-of on every month: the earliest month in view only */
    sf.queryOne(`SELECT SUM(BGT_Q) BGT_Q, SUM(BGT_V) BGT_V, SUM(IFF(MONTH_NO = M0, MTD_Q, 0)) MTD_Q, SUM(IFF(MONTH_NO = M0, MTD_V, 0)) MTD_V,
                        SUM(AUTO_Q) AUTO_Q, SUM(AUTO_V) AUTO_V, SUM(FINAL_Q) FINAL_Q, SUM(FINAL_V) FINAL_V,
                        SUM(IFF(MONTH_NO = M0, L7_GM_V, 0)) L7_GM_V, SUM(IFF(MONTH_NO = M0, MTD_GM_V, 0)) MTD_GM_V, SUM(IFF(MONTH_NO = M0, L30_GM_V, 0)) L30_GM_V, SUM(AUTO_GM_V) AUTO_GM_V,
                        SUM(BGT_SALE_Q) BGT_SALE_Q, SUM(BGT_SALE_V) BGT_SALE_V,
                        SUM(FINAL_MONTH_AVG_Q) FINAL_MONTH_AVG_Q, SUM(FINAL_MONTH_AVG_V) FINAL_MONTH_AVG_V,
                        SUM(FINAL_MONTH_AVG_Q * MNTH_DAYS) FINAL_MONTH_Q, SUM(FINAL_MONTH_AVG_V * MNTH_DAYS) FINAL_MONTH_V,
                        SUM(TTL_MONTH_SALE_Q) TTL_MONTH_SALE_Q, SUM(TTL_MONTH_SALE_V) TTL_MONTH_SALE_V,
                        SUM(SALE_V_RXL_CAP) SALE_V_RXL_CAP, SUM(SALE_Q_RXL_CAP) SALE_Q_RXL_CAP
                 FROM (SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${T_OUT} ${where})`),
  ]);
  return res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: GRID_COLS, naCols: [...GRID_KEEP_NULL], totals: tot, ...extra });
}

router.get('/auto-sale-new/result/distinct', P_VIEW, asyncHandler(async (req, res) => serveDistinct(req.query, res)));

async function serveDistinct(q, res) {
  const req = { query: q };
  const col = req.query.col;
  /* text and number columns (16-Oct-2026: number filters had no values to pick) */
  if (!GRID_COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = gridWhere({ ...req.query, filters: null, search: null }); } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  const s = String(req.query.search || '').trim();
  const ex = gridExpr(col);
  const rows = await sf.query(`SELECT ${filterKey(col).replace(gridExpr(col), 'X').replace(qid(col), 'X')} AS V
      FROM (SELECT DISTINCT ${ex} AS X FROM ${T_OUT} ${where}
            ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''}) ORDER BY X NULLS FIRST LIMIT 1000`);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

/* ══════════════════════════════════════════════════════════════════════════
   APPROVAL — which run is the plan for a month
   ══════════════════════════════════════════════════════════════════════════ */
const monthRe = /^[A-Z]{3}-\d{4}$/;
const cleanMonths = arr => [...new Set((Array.isArray(arr) ? arr : []).map(m => String(m).toUpperCase().trim()))]
  .filter(m => monthRe.test(m));
const inList = months => months.map(m => `'${m}'`).join(', ');

/* POST /auto-sale-new/approval { runId, months[], note } — approve months of ONE run.
   Refused unless the run is DONE and still holds rows for every month named, so
   the Live page can never show a month as approved and then draw an empty grid. */
/* Approve months of ONE run (the page's POST and the pipeline's APPROVE stage). Throws { status } on a refusal. */
async function approveMonths(runId, months, note, by) {
  await ensureTables();
  const run = await sf.queryOne(`SELECT STATUS, IFF(${NOT_V2}, FALSE, TRUE) AS IS_V2, PARAMS:scope AS SCOPE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run || !['DONE', 'HELD'].includes(run.STATUS)) throw Object.assign(new Error('Only a finished run can be approved.'), { status: 400 });
  if (run.IS_V2) throw Object.assign(new Error('Engine v2 is removed — approve a v1 run.'), { status: 400 });
  assertNotScoped(run.SCOPE);
  const have = await sf.query(`SELECT DISTINCT MONTH_YEAR AS M FROM ${T_OUT}
      WHERE RUN_ID = ${runId} AND MONTH_YEAR IN (${inList(months)})`);
  const haveSet = new Set(have.map(r => r.M));
  const missing = months.filter(m => !haveSet.has(m));
  if (missing.length) throw Object.assign(new Error(`This run holds no rows for ${missing.join(', ')}.`), { status: 400 });
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  const prevBy = Object.fromEntries(prev.map(r => [r.MONTH_YEAR, r.RUN_ID]));
  await sf.query(`MERGE INTO ${T_APPR} t
    USING (SELECT VALUE::STRING AS MONTH_YEAR FROM TABLE(FLATTEN(PARSE_JSON(@m)))) s
       ON t.MONTH_YEAR = s.MONTH_YEAR
    WHEN MATCHED THEN UPDATE SET t.RUN_ID = ${runId}, t.NOTE = @note, t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (MONTH_YEAR, RUN_ID, NOTE, APPROVED_BY, APPROVED_AT)
         VALUES (s.MONTH_YEAR, ${runId}, @note, @by, ${NOW_IST})`, { m: JSON.stringify(months), note, by });
  for (const m of months) {
    const pr = prevBy[m] != null ? Number(prevBy[m]) : 'NULL';
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, NOTE, BY_USER, AT)
      SELECT 'APPROVE', @m, ${runId}, ${pr}, @note, @by, ${NOW_IST}`, { m, note, by });
  }
  republishMisViews('auto-sale-new');
  /* Plan Store Live carries the Auto Sale Live fixture (db-scripts/553): re-sync it in the background */
  try { require('./planStoreLive').syncAfterAutoSale(by); } catch (e) { console.error('[auto-sale] plan store live sync:', e.message); }
  return { ok: true, runId: String(runId), months };
}

router.post('/auto-sale-new/approval', P_MANAGE, asyncHandler(async (req, res) => {
  const runId = Number(req.body?.runId);
  const months = cleanMonths(req.body?.months);
  const note = String(req.body?.note || '').slice(0, 500);
  if (!Number.isFinite(runId) || !months.length) return res.status(400).json({ error: 'runId and months are required.' });
  try { res.json(await approveMonths(runId, months, note, actor(req))); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

/* DELETE /auto-sale-new/approval { months[] } — the month goes back to "not approved". */
router.delete('/auto-sale-new/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const months = cleanMonths(req.body?.months);
  if (!months.length) return res.status(400).json({ error: 'months are required.' });
  const by = actor(req);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  await sf.query(`DELETE FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(months)})`);
  for (const r of prev) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
      SELECT 'UNAPPROVE', @m, NULL, ${Number(r.RUN_ID)}, @by, ${NOW_IST}`, { m: r.MONTH_YEAR, by });
  }
  if (prev.length) republishMisViews('auto-sale-new');
  res.json({ ok: true, removed: prev.length });
}));

router.get('/auto-sale-new/approval-log', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT l.ACTION, l.MONTH_YEAR, TO_VARCHAR(l.RUN_ID) AS RUN_ID, TO_VARCHAR(l.PREV_RUN_ID) AS PREV_RUN_ID,
      l.NOTE, l.BY_USER, TO_VARCHAR(l.AT, 'YYYY-MM-DD HH24:MI') AS AT,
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

/* DELETE /auto-sale-new/runs/:runId — drop a saved run and its rows. Refused
   while any month is approved from it: unapprove (or approve another run) first. */
router.delete('/auto-sale-new/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const used = await sf.query(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used.length) {
    return res.status(409).json({ error: `Approved for ${used.map(r => r.MONTH_YEAR).join(', ')} — unapprove those months first.` });
  }
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (run?.STATUS === 'RUNNING') return res.status(409).json({ error: 'This run is still computing.' });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  await sf.query(`DELETE FROM ${T_OPSTK} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 }).catch(() => {});
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   LIVE — the approved plan, month by month
   ══════════════════════════════════════════════════════════════════════════ */
const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthKey = (m) => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MONS.indexOf(a); };
/* the current IST month: Live shows it and the later months only (user, 16-Oct-2026) */
const curMonthKey = () => { const [y, mo] = istToday().split('-'); return Number(y) * 12 + Number(mo) - 1; };

router.get('/auto-sale-new/live/months', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT a.MONTH_YEAR, TO_VARCHAR(a.RUN_ID) AS RUN_ID, a.NOTE, a.APPROVED_BY,
      TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT,
      TO_VARCHAR(r.AS_OF, 'YYYY-MM-DD') AS AS_OF, TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT,
      r.STARTED_BY AS RUN_BY, r.BGT_SESSIONS
    FROM ${T_APPR} a LEFT JOIN ${T_RUN} r ON r.RUN_ID = a.RUN_ID`);
  const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);
  res.json({ months: rows.filter(r => monthKey(r.MONTH_YEAR) >= curMonthKey())
    .sort((x, y) => monthKey(x.MONTH_YEAR) - monthKey(y.MONTH_YEAR))
    .map(({ BGT_SESSIONS, ...r }) => ({ ...r, BGT: j(BGT_SESSIONS)?.[r.MONTH_YEAR] || null })) });
}));

/* The approved (run, month) pairs of ?months=OCT-2026,NOV-2026 (or ?month=). */
async function liveRuns(q) {
  const ms = cleanMonths(String(q.months || q.month || '').split(','));
  if (!ms.length) return [];
  const rows = await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${inList(ms)})`);
  return rows.map(r => [r.RUN_ID, r.MONTH_YEAR]);
}
const liveQuery = (q, pairs) => ({ ...q, month: null, runId: pairs[0][0], livePairs: pairs });
router.get('/auto-sale-new/live', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ data: [], total: 0, columns: GRID_COLS, totals: null, approved: false });
  return serveGrid(liveQuery(req.query, pairs), res, { approved: true, runIds: pairs.map(p => p[0]) });
}));
router.get('/auto-sale-new/live/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await liveRuns(req.query);
  if (!pairs.length) return res.json({ values: [], capped: false });
  return serveDistinct(liveQuery(req.query, pairs), res);
}));

/* ══════════════════════════════════════════════════════════════════════════
   STREAMED CSV EXPORT (24-Oct-2026)
   ══════════════════════════════════════════════════════════════════════════
   The grid export used to fetch every row as ONE JSON response (all=true) and build the CSV in the
   browser. A base month is ~61,000 store x category rows x 136 columns: the JSON passed V8's string
   limit and the request died after ~85 s with "Invalid string length" (500) - Export CSV "did nothing".
   Now the server streams the CSV (sf.stream, row by row, with backpressure) and the browser saves it
   with a real navigation, straight to disk. A navigation cannot carry an Authorization header, so an
   authenticated POST mints a two-minute ticket holding the export's query; autoSaleNewExportFile.js
   (mounted before every /api/aks-saleplan router, all of which requireAuth) verifies it and calls
   exportHandler. Same contract as the Gen-Art Colour export ticket.
     kind  result (one run's month) | live (approved months, ?months=)
     cols  the columns on screen, comma separated (blank = every column), in that order */
const ASN_TICKET_TTL_SEC = 120;
const ASN_TICKET_TYP = 'asn-export-dl';
/* fmt (04-Nov-2026): 'xlsx' = the same rows as .xlsx (utils/streamTableXlsx: a new sheet past 1,000,000 rows) */
const ASN_EXPORT_KEYS = ['kind', 'runId', 'month', 'months', 'search', 'filters', 'sort', 'dir', 'cols', 'fmt'];

async function exportPlan(q) {
  if (q.kind === 'format') return formatPlan(q);
  const kind = q.kind === 'live' ? 'live' : 'result';
  const pick = (all) => {
    const want = String(q.cols || '').split(',').map(c => c.trim()).filter(c => all.includes(c));
    return want.length ? [...new Set(want)] : all;
  };
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  let gq = q;
  if (kind === 'live') {
    const pairs = await liveRuns(q);
    if (!pairs.length) throw Object.assign(new Error('No approved run for those months.'), { status: 404 });
    gq = liveQuery(q, pairs);
  }
  const where = gridWhere(gq);
  const cols = pick(GRID_COLS);
  const sort = GRID_COLS.includes(q.sort) ? `${gridExpr(q.sort)} ${dir} NULLS LAST` : 'ST_CD, MAJ_CAT, MONTH_NO';
  const ext = q.fmt === 'xlsx' ? 'xlsx' : 'csv';
  return { table: T_OUT, where, cols, expr: exportExpr, na: GRID_KEEP_NULL, order: sort, xlsx: ext === 'xlsx',
    file: kind === 'live' ? `aks_auto_sale_live_${String(q.months || q.month || '').replace(/,/g, '_')}.${ext}`
      : `aks_auto_sale_${String(q.month || 'all').replace(/,/g, '_')}_${q.runId}.${ext}` };
}

router.post('/auto-sale-new/export-ticket', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const q = Object.fromEntries(ASN_EXPORT_KEYS.filter(k => req.body?.[k] != null && req.body[k] !== '')
    .map(k => [k, typeof req.body[k] === 'string' ? req.body[k] : JSON.stringify(req.body[k])]));
  /* validated and counted HERE, so a bad request is a JSON error on the page, not a navigation onto JSON */
  let plan;
  try { plan = await exportPlan(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${plan.table} ${plan.where}`, {}, { timeout: 600 }))?.N || 0);
  if (!n) return res.status(404).json({ error: 'No rows to export.' });
  const ticket = require('jsonwebtoken').sign({ typ: ASN_TICKET_TYP, q }, JWT_SECRET, { expiresIn: ASN_TICKET_TTL_SEC });
  res.json({ ticket, rows: n, file: plan.file });
}));

function verifyExportTicket(ticket) {
  const t = require('jsonwebtoken').verify(String(ticket || ''), JWT_SECRET);
  if (t.typ !== ASN_TICKET_TYP) throw new Error('wrong ticket type');
  return t;
}

const csvCell = (v) => {
  if (v == null) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
async function exportHandler(q, res) {
  let plan;
  try { plan = await exportPlan(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (plan.format) return formatHandler(plan, res);
  if (plan.xlsx) return xlsxExport(plan, res);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${plan.file.replace(/[^\w.-]/g, '_')}"`);
  res.write(`${plan.cols.join(',')}\n`);
  const drain = () => new Promise(resolve => res.once('drain', resolve));
  let buf = '';
  try {
    await sf.stream(`SELECT ${plan.cols.map(c => `${plan.expr(c)} AS ${qid(c)}`).join(', ')}
        FROM ${plan.table} ${plan.where} ORDER BY ${plan.order}`, {}, (row) => {
      buf += `${plan.cols.map(c => (row[c] == null && plan.na.has(c) ? 'NA' : csvCell(row[c]))).join(',')}\n`;
      if (buf.length < 1 << 20) return undefined;   // write in ~1 MB chunks
      const ok = res.write(buf); buf = '';
      return ok ? undefined : drain();
    }, { timeout: 3600 });
    if (buf) res.write(buf);
    res.end();
  } catch (e) {
    /* headers are sent: the file ends early - say so on its last line rather than stopping silently */
    res.end(`${buf}\nEXPORT FAILED: ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}\n`);
  }
}

/* Export Excel (04-Nov-2026): the CSV export's rows, columns and order as .xlsx — numbers stay numbers,
   the kept-empty columns read NA as in the CSV. Shared with the Sub-Grid export (autoSaleGrid.js). */
async function xlsxExport(plan, res) {
  const { streamTableXlsx } = require('../../utils/streamTableXlsx');
  try {
    await streamTableXlsx(res, {
      sql: `SELECT ${plan.cols.map(c => `${plan.expr(c)} AS ${qid(c)}`).join(', ')} FROM ${plan.table} ${plan.where} ORDER BY ${plan.order}`,
      headers: plan.cols,
      mapRow: row => plan.cols.map(c => (row[c] == null && plan.na.has(c) ? 'NA' : row[c])),
      sheetName: 'Auto Sale', filename: plan.file.replace(/[^\w.-]/g, '_'), streamOpts: { timeout: 3600 },
    });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
}

/* ── DOWNLOAD FORMAT (Live, 30-Oct-2026) ─────────────────────────────────────────────────────────
   The business report "AUTO MR-ST-MJ-SALE-&-STK-REPORT", first sheet MRST_MAJ_CAT: rows 1-19 are the
   template's headers as they are (styles, merges, widths, freeze), rows 20+ one row per store x MAJ_CAT,
   ST_CD then MAJ_CAT. Only the YELLOW columns of row 12 are filled: a yellow cell names the Auto Sale
   column it takes. One sheet per approved month picked (?months=), whole month (no grid filters).
   templates/AUTO_MR-ST-MJ-SALE-STK-REPORT_FORMAT.xlsx is the user's file of 30-Oct-2026 reduced to that
   sheet's rows 1-19, cross-sheet formulas frozen to their values (the other sheets are not shipped). */
const FMT_TPL = require('path').join(__dirname, '../../../templates/AUTO_MR-ST-MJ-SALE-STK-REPORT_FORMAT.xlsx');
const FMT_NAME_ROW = 12;
const FMT_HEAD_ROWS = 19;
const FMT_RS = new Set(['AUTO_SALE_V_PD', 'REM_BGT_SALE_V', 'UPC_REM_BGT_V']);   // Rs in the sheet, lakhs in Auto Sale
const fmtN = v => (v == null ? 0 : Number(v));
/* yellow cells with no name: MNTH DAYS = MTD + REM days, CW ASP = L7 V / L7 Q (AVG 0001 STK LM SEP VAL: none) */
const FMT_CALC = {
  I: r => fmtN(r.MTD_DAYS) + fmtN(r.REM_DAYS),
  CP: r => (fmtN(r.L7_Q) ? fmtN(r.L7_V) / fmtN(r.L7_Q) : 0),
};

async function formatPlan(q) {
  const pairs = (await liveRuns(q)).sort((x, y) => monthKey(x[1]) - monthKey(y[1]));
  if (!pairs.length) throw Object.assign(new Error('No approved run for those months.'), { status: 404 });
  return { format: true, pairs, table: T_OUT, where: gridWhere(liveQuery({ months: q.months }, pairs)),
    file: `AUTO_MR-ST-MJ-SALE-STK-REPORT_${pairs.map(p => p[1]).join('_')}.xlsx` };
}

async function formatHandler(plan, res) {
  const ExcelJS = require('exceljs');
  const tpl = new ExcelJS.Workbook();
  await tpl.xlsx.readFile(FMT_TPL);
  const ts = tpl.worksheets[0];
  /* the yellow cells of the name row: [column number, Auto Sale column | calc] */
  const map = [];
  ts.getRow(FMT_NAME_ROW).eachCell({ includeEmpty: true }, (c, col) => {
    if (!/FFFF00$/i.test(c.fill?.fgColor?.argb || '')) return;
    const name = String(c.value ?? '').trim().toUpperCase();
    const letter = c.address.replace(/\d+/g, '');
    if (OUT_NAMES.includes(name)) map.push([col, name]);
    else if (FMT_CALC[letter]) map.push([col, FMT_CALC[letter]]);
    else map.push([col, () => 0]);   // yellow with no Auto Sale column: 0
  });
  const names = [...new Set([...map.filter(m => typeof m[1] === 'string').map(m => m[1]),
    'MTD_DAYS', 'REM_DAYS', 'L7_V', 'L7_Q'])];
  const width = ts.columnCount;
  const asOf = Object.fromEntries((await sf.query(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(AS_OF, 'YYYY-MM-DD') AS AS_OF
      FROM ${T_RUN} WHERE RUN_ID IN (${plan.pairs.map(p => Number(p[0])).join(', ')})`)).map(r => [r.RUN_ID, r.AS_OF]));

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${plan.file.replace(/[^\w.&-]/g, '_')}"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: true });
  try {
    for (const [runId, month] of plan.pairs) {
      const ws = wb.addWorksheet(plan.pairs.length > 1 ? `${ts.name} ${month}` : ts.name, { views: ts.views });
      ws.columns = (ts.columns || []).map(c => ({ width: c.width, hidden: c.hidden, style: c.style }));
      /* the header rows as they are; a shared formula is written as the cell's own formula. A2 = the run's
         as-of and FI11 = the month's last day: the template's date headers follow them on recalculation */
      const me = parseMonthLabel(month);
      const head = {
        A2: asOf[runId] ? parse(asOf[runId]) : null,
        FI11: me ? new Date(Date.UTC(me.getUTCFullYear(), me.getUTCMonth() + 1, 0)) : null,
      };
      /* merges first: the streaming writer cannot merge rows already committed; a merged cell's value is
         its master's, so only the master is written */
      for (const rg of Object.values(ts._merges || {})) {
        if (rg.top <= FMT_HEAD_ROWS) ws.mergeCells(rg.range);
      }
      for (let r = 1; r <= FMT_HEAD_ROWS; r++) {
        const src = ts.getRow(r);
        const dst = ws.getRow(r);
        if (src.height) dst.height = src.height;
        src.eachCell({ includeEmpty: true }, (c, col) => {
          const d = dst.getCell(col);
          if (c.type !== ExcelJS.ValueType.Merge) {
            d.value = head[c.address] ?? (c.type === ExcelJS.ValueType.Formula
              ? { formula: c.formula, result: c.result } : c.value);
          }
          d.style = c.style;
        });
        dst.commit();
      }
      const dateCols = new Set(map.filter(m => m[1] === 'OP_DATE').map(m => m[0]));
      let n = FMT_HEAD_ROWS;
      await sf.stream(`SELECT ${names.map(qid).join(', ')} FROM ${T_OUT}
          WHERE RUN_ID = ${Number(runId)} AND MONTH_YEAR = '${esc(month, 20)}' ORDER BY ST_CD, MAJ_CAT`, {}, (row) => {
        const vals = new Array(width + 1);
        for (const [col, src] of map) {
          let v = typeof src === 'function' ? src(row) : row[src];
          if (v == null || v === '') v = 0;   // no yellow cell is left blank (user, 30-Oct-2026)
          else if (dateCols.has(col)) v = v instanceof Date ? new Date(v.getTime()) : parse(String(v).slice(0, 10));
          else if (typeof v === 'number' && typeof src === 'string' && FMT_RS.has(src)) v *= 100000;
          vals[col] = v;
        }
        const out = ws.getRow(++n);
        out.values = vals;
        for (const col of dateCols) if (vals[col] instanceof Date) out.getCell(col).numFmt = 'dd-mm-yyyy';
        out.commit();
      }, { timeout: 3600 });
      ws.commit();
    }
    await wb.commit();
  } catch (e) {
    /* headers are sent: end the response; the browser gets a truncated (unreadable) file */
    console.error('[auto-sale-new/format]', e.message);
    res.destroy(e);
  }
}

/* ── PIVOT (Saved + Live, 02-Nov-2026) ───────────────────────────────────────────────────────────
   The Sale Plan / Transfer In / Purchase pivot (PivotSetup + MonthPlanPivotView on the page) on Auto
   Sale's rows: months across the top (YYYYMM of MONTH_DATE), the picked hierarchy down the side, the
   picked numbers summed in each cell. Engine: utils/dayWisePivotPeriod.js (long-form page + totals) and
   the salePlan.js .xlsx / .csv writers. The page sends `parts` = [{ session_id: RUN_ID, months: [YYYYMM] }]
   - Saved: one run and its picked months; Live: each approved month with the run approved for it. */
const PV = require('../../utils/dayWisePivotPeriod');
/* mountAsnPivot (17-Nov-2026): the same pivot on any Auto Sale result table. The MAJ_CAT engine mounts
   it on AUTO_SALE_NEW_PLAN; the Sub-Grid (autoSaleGrid.js) on AUTO_SALE_GRID_PLAN with GRID_VALUE /
   GRID_LEVEL as extra row columns - before, the Sub-Grid's Saved / Live pivot read the MAJ_CAT table. */
const asnPvLabel = p => `${MONS[(Number(p) % 100) - 1] || p}-${Math.floor(Number(p) / 100)}`;   // 202610 -> OCT-2026
const ASN_PV_YM = `(YEAR(r.MONTH_DATE) * 100 + MONTH(r.MONTH_DATE))`;
const ASN_PV_PERIOD = {
  dims: ['MONTH_DATE', 'MONTH_YEAR'], periodKey: 'MONTH_DATE', labelKey: 'MONTH_YEAR',
  sfExpr: ASN_PV_YM, sfMatch: { expr: ASN_PV_YM, lit: p => Number(p) },
  cmp: (a, b) => Number(a.num) - Number(b.num), labelRows: () => {},
};
function asnPivot({ table, extraDims = [] }) {
  /* Row columns = every text column of the grid (10-Nov-2026: was a fixed 9; the month is the column
     axis, so MONTH_YEAR is not a row). Values = every number column of the grid, in the grid's order. */
  const base = GRID_TEXT.filter(c => c !== 'MONTH_YEAR');
  const dims = [...base];
  if (extraDims.length) dims.splice(dims.indexOf('MAJ_CAT') + 1, 0, ...extraDims.filter(c => !base.includes(c)));
  const dimCfg = Object.fromEntries(dims.map(c => [c, { expr: `COALESCE(TO_VARCHAR(r.${qid(c)}), '')` }]));
  const metrics = GRID_COLS.filter(c => GRID_NUM.has(c) && c !== 'RUN_ID' && c !== 'MONTH_NO');
  const metricCfg = Object.fromEntries([...new Set([...metrics, ...GRID_NUM])]
    .filter(c => c !== 'RUN_ID' && c !== 'MONTH_NO').map(c => [c, `r.${qid(c)}`]));

  /* the rows of a pivot: each (run, months) part, then the pivot's own header filters */
  const scopeOf = (q) => {
    let parts = [];
    try { parts = JSON.parse(q.parts || '[]'); } catch { parts = []; }
    const ors = (Array.isArray(parts) ? parts : []).map(x => {
      const run = Number(x.session_id);
      const ms = (Array.isArray(x.months) ? x.months : []).map(Number).filter(n => n >= 200001 && n <= 299912);
      return Number.isFinite(run) && run > 0 && ms.length ? `(r.RUN_ID = ${run} AND ${ASN_PV_YM} IN (${ms.join(', ')}))` : null;
    }).filter(Boolean);
    if (!ors.length) return null;
    const w = [`(${ors.join(' OR ')})`];
    let cf = {};
    try { cf = q.col_filters ? JSON.parse(q.col_filters) : {}; } catch { cf = {}; }
    for (const [k, vals] of Object.entries(cf || {})) {
      if (!dimCfg[k] || !Array.isArray(vals) || !vals.length) continue;
      w.push(`${dimCfg[k].expr} IN (${vals.map(v => `'${esc(v, 200)}'`).join(', ')})`);
    }
    return w.join(' AND ');
  };
  const ctxOf = async (q) => {
    const scopeWhere = scopeOf(q);
    if (!scopeWhere) throw Object.assign(new Error('Pick at least one month.'), { status: 400 });
    const ctx = { table, fy: '', sessionId: '', months: [], period: ASN_PV_PERIOD, dialect: PV.SF_DIALECT,
      dimCfg, metricCfg, scopeWhere };
    const rows = await sf.query(PV.pivotPeriodsSql(ctx));
    const periods = rows.map(r => r.P).filter(p => p != null).map(Number).sort((a, b) => a - b);
    return { ctx, periods };
  };

  /* the pivot setup's lists: the grid's text columns (rows) and number columns (values) */
  const cols = (req, res) => res.json({ dims, metrics });

  const pivot = asyncHandler(async (req, res) => {
    let c;
    try { c = await ctxOf(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const { ctx, periods } = c;
    const built = PV.buildPivotLongSql(req.query, { ...ctx, periods });
    if (built.error) return res.status(400).json({ error: built.error });
    const wantTotals = req.query.with_totals === '1';
    const [keyRows, totalsLong] = await Promise.all([
      sf.query(built.keysSql, {}, { timeout: 600 }),
      wantTotals ? sf.query(built.totalsSql, {}, { timeout: 600 }) : Promise.resolve([]),
    ]);
    const cellRows = keyRows.length ? await sf.query(built.cellsSql, {}, { timeout: 600 }) : [];
    res.json({
      rows: PV.foldPivotRows(keyRows, cellRows, { ...built, periods }),
      periods: periods.map(p => ({ num: String(p), label: asnPvLabel(p) })),
      totals: wantTotals ? PV.foldPivotTotals(totalsLong, { ...built, periods }) : null,
      total_rows: Number(keyRows[0]?._TOTAL_ROWS ?? keyRows.length),
      limit: built.limit, page: Math.floor(built.offset / built.limit) + 1,
    });
  });

  /* a header filter's list: one row column's values under the pivot's other filters */
  const values = asyncHandler(async (req, res) => {
    const col = String(req.query.col || '').toUpperCase();
    const scope = scopeOf(req.query);
    if (!dimCfg[col] || !scope) return res.json([]);
    const rows = await sf.query(`SELECT DISTINCT ${dimCfg[col].expr} AS V FROM ${table} r
        WHERE ${scope} ORDER BY 1 LIMIT 5000`, {}, { timeout: 300 });
    res.json(rows.map(r => r.V).filter(v => v != null && v !== ''));
  });

  /* the whole pivot (every row) as .xlsx / .csv, with a Grand Total row */
  const exportOf = csv => asyncHandler(async (req, res) => {
    let c;
    try { c = await ctxOf(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    const { ctx, periods } = c;
    const built = PV.buildPivotPageSql(req.query, { ...ctx, periods, cellCap: PV.PIVOT_EXPORT_CELL_CAP, round: true });
    if (built.error) return res.status(built.cells ? 413 : 400).json({ error: built.error, hint: built.hint });
    const { streamPivotExport, streamPivotCsv } = require('./salePlan').pivotStreams;
    await (csv ? streamPivotCsv : streamPivotExport)(res, {
      sql: built.allSql, dimKeys: built.dimKeys, metricKeys: built.metricKeys, periods, period: ctx.period,
      labelOf: k => k, periodLabel: asnPvLabel,
      sheetName: 'Pivot', filename: csv ? 'AutoSalePivot.csv' : 'AutoSalePivot.xlsx',
    });
  });
  return { dims, metrics, scopeOf, ctxOf, cols, pivot, values, exportCsv: exportOf(true), exportXlsx: exportOf(false) };
}
/* mounts the five pivot routes under `prefix` ('/auto-sale-new' or '/auto-sale-grid') */
function mountAsnPivot(r, prefix, perm, opts) {
  const pv = asnPivot(opts);
  r.get(`${prefix}/pivot-cols`, perm, pv.cols);
  r.get(`${prefix}/pivot`, perm, pv.pivot);
  r.get(`${prefix}/pivot-values`, perm, pv.values);
  r.get(`${prefix}/pivot-export`, perm, pv.exportXlsx);
  r.get(`${prefix}/pivot-export-csv`, perm, pv.exportCsv);
  return pv;
}
const ASN_PV = mountAsnPivot(router, '/auto-sale-new', P_VIEW, { table: T_OUT });
const asnPvCtx = q => ASN_PV.ctxOf(q);   // kept for _test

/* ── LEVEL VIEWS (Saved + Live, 03-Nov-2026) ─────────────────────────────────────────────────────
   Month Plan Saved's "Detail · By Store · By Seg · Custom" on Auto Sale's rows. One grouped read
   serves all three non-detail views: the trees ask one level at a time (group_cols = that level,
   filters = the grid's filters plus the path clicked), Custom asks for the picked columns. Same
   scope as the grid (gridWhere: run + month(s), or Live's approved run per month).
   Measures are SUMS of the additive columns only — a %, a PSF, a density or a days count has no
   meaning added up across rows, so none is offered. The as-of reference blocks (opening stock,
   L-7, MTD, L-30) repeat on every month of a run, so — like the grid's Σ row — they count from the
   earliest month in view only; the plan columns are per month and sum over every month.
   /level-export writes the same numbers as .xlsx with GROUP BY ROLLUP: each level's subtotal above
   its children and the grand total on top (utils/streamLevelXlsx.js). */
const ASN_LV_DIMS = ['ST_CD', 'STAT', 'REV_STS', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'MONTH_YEAR'];
const ASN_LV_LABEL = { ST_CD: 'STORE', ST_NM: 'STORE NAME', STAT: 'STAT', REV_STS: 'REV STS', SEG: 'SEG', DIV: 'DIV',
  SUB_DIV: 'SUB DIV', MAJ_CAT: 'MAJ CAT', SSN: 'SSN', MONTH_YEAR: 'MONTH' };
const ASN_LV_REF = ['STK_0001_Q', 'L7_Q', 'L7_V', 'L7_GM_V', 'MTD_Q', 'MTD_V', 'MTD_GM_V', 'L30_Q', 'L30_V', 'L30_GM_V'];
const ASN_LV_PLAN = ['BGT_SALE_Q', 'BGT_SALE_V', 'BGT_SALE_Q_PD', 'BGT_SALE_V_PD', 'AUTO_SALE_Q_PD', 'AUTO_SALE_V_PD',
  'REM_BGT_SALE_Q', 'REM_BGT_SALE_V', 'FINAL_REM_AVG_Q', 'FINAL_REM_AVG_V', 'FINAL_MONTH_AVG_Q', 'FINAL_MONTH_AVG_V',
  'TTL_REM_SALE_Q', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_Q', 'TTL_MONTH_SALE_V', 'SALE_Q_RXL_CAP', 'SALE_V_RXL_CAP'];
const asnLvMeasures = () => [
  ...ASN_LV_REF.filter(c => GRID_NUM.has(c)).map(c => [c, `SUM(IFF(MONTH_NO = M0, COALESCE(${qid(c)}, 0), 0))`]),
  ...ASN_LV_PLAN.filter(c => GRID_NUM.has(c)).map(c => [c, `SUM(COALESCE(${qid(c)}, 0))`]),
];
const asnLvExpr = c => `COALESCE(TO_VARCHAR(${qid(c)}), '')`;

/* the grid's scope for kind=result (one run, ?month=) or kind=live (?months=, approved run each) */
async function asnLvWhere(q) {
  if (q.kind === 'live') {
    const pairs = await liveRuns(q);
    if (!pairs.length) return null;
    return gridWhere(liveQuery(q, pairs));
  }
  return gridWhere(q);
}
const asnLvCols = raw => [...new Set(String(raw || '').split(',').map(s => s.trim().toUpperCase()))]
  .filter(c => ASN_LV_DIMS.includes(c));

router.get('/auto-sale-new/grouped', P_VIEW, asyncHandler(async (req, res) => {
  const dims = asnLvCols(req.query.group_cols);
  if (!dims.length) return res.status(400).json({ error: `group_cols must name one of: ${ASN_LV_DIMS.join(', ')}` });
  let where;
  try { where = await asnLvWhere(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (!where) return res.json({ data: [], total: 0 });
  const meas = asnLvMeasures();
  const sel = [...dims.map(c => `${asnLvExpr(c)} AS ${qid(c)}`),
    ...(dims.includes('ST_CD') ? [`MAX(${qid('ST_NM')}) AS ${qid('ST_NM')}`] : []),
    'COUNT(*) AS "ROWS"', ...meas.map(([k, e]) => `${e} AS ${qid(k)}`)];
  const group = dims.map(asnLvExpr).join(', ');
  const sortKey = String(req.query.sort_col || '').toUpperCase();
  const dir = String(req.query.sort_dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const okSort = dims.includes(sortKey) || sortKey === 'ROWS' || meas.some(([k]) => k === sortKey);
  const orderBy = okSort ? `${qid(sortKey)} ${dir} NULLS LAST` : group;
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const src = `(SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${T_OUT} ${where})`;
  const rows = await sf.query(`SELECT COUNT(*) OVER () AS "_N", ${sel.join(', ')} FROM ${src}
      GROUP BY ${group} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 });
  res.json({
    data: rows.map(({ _N, ...r }) => r), total: Number(rows[0]?._N || 0), page, limit, group_cols: dims,
    measures: [{ key: 'ROWS', label: 'ROWS' }, ...meas.map(([k]) => ({ key: k, label: k.replace(/_/g, ' '), ref: ASN_LV_REF.includes(k) }))],
  });
}));

router.get('/auto-sale-new/level-export', P_VIEW, asyncHandler(async (req, res) => {
  const levels = asnLvCols(req.query.levels);
  if (!levels.length) return res.status(400).json({ error: `levels must name one of: ${ASN_LV_DIMS.join(', ')}` });
  let where;
  try { where = await asnLvWhere(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (!where) return res.status(404).json({ error: 'Nothing in scope.' });
  const meas = asnLvMeasures();
  const withName = levels.includes('ST_CD');
  const { streamLevelXlsx, levelUnionSql } = require('../../utils/streamLevelXlsx');
  const tag = req.query.kind === 'live' ? `Live_${String(req.query.months || '').replace(/,/g, '_')}`
    : `Saved_${String(req.query.month || '').replace(/,/g, '_')}_${req.query.runId}`;
  await streamLevelXlsx(res, {
    sql: levelUnionSql({
      src: `SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${T_OUT} ${where}`,
      levels: levels.map(c => ({ key: c, expr: asnLvExpr(c) })),
      extras: withName ? [{ key: 'ST_NM', expr: qid('ST_NM'), of: 'ST_CD' }] : [],
      measures: [['ROWS', 'COUNT(*)'], ...meas],
    }),
    levels: levels.map(c => ({ key: c, label: ASN_LV_LABEL[c] || c })),
    extras: withName ? [{ key: 'ST_NM', label: 'STORE NAME', of: 'ST_CD' }] : [],
    measures: [{ key: 'ROWS', label: 'ROWS' }, ...meas.map(([k]) => ({ key: k, label: k.replace(/_/g, ' ') }))],
    filename: `AutoSale_${tag}_by_${levels.join('-')}.xlsx`,
  });
}));

module.exports = router;
module.exports.verifyExportTicket = verifyExportTicket;
module.exports.exportHandler = exportHandler;
module.exports.xlsxExport = xlsxExport;   // Export Excel, shared with autoSaleGrid.js
module.exports.startCompute = startCompute;
module.exports.rerunTrf = rerunTrf;
module.exports.approveMonths = approveMonths;
module.exports.T_OUT = T_OUT;
module.exports.T_APPR = T_APPR;
module.exports.istYesterday = istYesterday;
module.exports.T_RUN = T_RUN;
/* Auto Sale Sub-Grid (autoSaleGrid.js) runs this engine with `grid` set: it reuses the SQL builders,
   the saved-parameter rules and the result grid's column set, never the MAJ_CAT tables. */
module.exports.engine = {
  buildSql, refCopySql, projLwSql, parseRoleBlocks, defaultBlocks, resolveBudget, resolveSpaceSave,
  normParams, DEFAULT_PARAMS, loadParams, loadGrowthPct, seasonFloorFrac, dayWiseSources, lwFinalMonths,
  lwFinalCtes, lwOnSql,   // also read by autoSaleGenClr.js (the Sub-Grid's Gen-Art Colour level)
  OUT_COLS, GRID_COLS, GRID_NUM, GRID_KEEP_NULL, gridExpr, exportExpr, filterKey,
  istToday, istYesterday, isDate, parse, ymd, monthFirst, monthAdd, monthLabel, parseMonthLabel, spanDays,
  T_STORE, T_PROD, T_RXL, T_PM, NOW_IST, WH, KEEP_RUNS, esc, qid, actor, csvCell,
  mountAsnPivot,   // the Saved / Live pivot on the Sub-Grid table (17-Nov-2026)
  DENSITY_SOURCE, normScope, scopeHasStore, scopeHasProd, scopeStoreSql, scopeProdSql, applyProdScope, scopeLabel, assertNotScoped,
};
module.exports._test = { asnPvCtx, lwFinalCtes, lwFinalMonths, dayWiseSources, loadGrowthPct, lwOnSql, normLwMonth, projLwSql, refCopySql, REF_COPY, resolveBudget, buildSql, normParams, parseRoleBlocks, defaultBlocks, DEFAULT_PARAMS };
