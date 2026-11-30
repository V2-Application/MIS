'use strict';
/* ============================================================================
   autoSaleGenClr.js — AKASH SIR MODULE > Planning > Auto Sale Gen-Art Colour
   ----------------------------------------------------------------------------
   The "4.8 SALE & DISP NEW TEMPLATE - GEN_ART_CLR" workbook (sheet ST-GEN_CLR,
   row 111 = the formula row) as a Snowflake engine, per BRD "Auto Sales &
   Dispatch Planning (GEN ART / Colour)" (16-Oct-2026). One row per
   Store x Gen Article x Colour; the run-date month (M0: MTD actual + the rest)
   and the months after it — the user picks any of M0..M+11 (the template / BRD stop at M+5).

   GRAIN AND UNIVERSE
     store    AKS_SILVER.VW_DIM_STORE_PLANNING (the AKS store master); OP_DATE from SLV_MIS_STORE_MASTER.ST_OP_DT first
     article  SILVER.VW_PRODUCT_MASTER (MIS, 13-digit SKU) -> GEN_ARTICLE_NUMBER
              + colour (NEW_COLOR_CODE, the template's CLR — 'ANT_GRY'), KEPT ONLY
              when its MAJOR_CATEGORY_DESCRIPTION (SLV_MAJ_CAT_ALIAS applied) is a
              MAJ_CAT of the AKS product master AKS_SILVER.SLV_DIM_PRODUCT. SEG / DIV /
              SUB_DIV / SSN / densities come from the AKS master, never MIS.
     rows     every store x gen-art x colour with a sale in any window (LW, L-TO-LW,
              MTD, L-30D, LM) — the template's pasted row set; stock-only rows are out.

   OWN REFERENCE (built per run from the day-wise variant facts, the same facts
   as MIS > Variant Article Data):
     sale     BRONZE.DAY_WISE_ST_VAR_SALE  -> LW (RD-6..RD), L-TO-LW (RD-13..RD-7),
              MTD (1st..RD), L-30D (RD-29..RD), LM (previous calendar month)
     stock    BRONZE.DAY_WISE_ST_VAR_STOCK on the stock date (newest day <= RD) ->
              the template's GN..GY locations (P.stockTags), 0001 value for AZ
     budget   Auto Sale Plan: the run approved for each month (AKS_OPS.AUTO_SALE_NEW_APPROVAL)
              else the newest DONE / HELD run carrying it, AKS_GOLD.AUTO_SALE_NEW_PLAN.FINAL_V,
              by store x MAJ_CAT (template Sheet2 F:O). Only its month-on-month shape is used.
              (Was the Monthly Sale Plan, GLD_MONTH_PLAN_RESULT.WITH_STR_FINAL_V, until 2026-11-02.)
     maj disp AKS_SILVER.SLV_STORE_MONTH_DISP.DISP_QTY (template GA..GF, pasted there)
     growth   LW VS REM (template EG / Sheet2 Y:Z) = avg SUBDIV_SSN_CONTRI of the
              remaining days / of the LW days, AKS_SILVER.SLV_DAY_WISE_CONTRIBUTION
              (the Auto Sale New derivation); AUTO_GENCLR_GROWTH rows override it.

   ALGORITHM — template column in brackets; every constant is a saved parameter
     days     AGE (D) = RD-OP; MTD (E) = MIN(DAY(RD), RD-OP+1); LW (F) = 7 or RD-OP+1;
              REM (G) = EOM - MAX(RD, OP); MNTH (H) = E+G
     per day  LW Q/F, MTD Q/E, L-30 Q/MIN(30,AGE), LM Q/MIN(30, MNTH_DAYS (H))
     REV      GM% >= 30% -> rate, else rate x MAX(30%, V / ((V-GM)/0.7))   (BG, CO, DF, DW)
     REVIEW 10-Nov-2026 (TEMPLATE FOR RAW EXCEL REVIEW GEN AUTO SALE): REV floor 50% -> 30% and the
              V x 0.8 numerator for GM < 0 (MTD, LM) dropped; LM per day / MNTH_DAYS (was 31); L TO LW
              window removed; store PSF over the whole STORE (was store x SEG), LW_PSF_FLR -> LW_ST_PSF;
              <W>_AUTO_FIX = FIX x ACH% added; Saved / Live columns in the sheet's order (LONG_SEQ).
              Params saved before it (no algoRev) take the new minScale / negGmFactor / lmDivisor.
              Kept, though the sheet differs: L-30 / MIN(30, AGE) (sheet: / MTD_DAYS), AGE from the run date.
     REVIEW 11-Nov-2026 (same sheet, run 09-Nov export): <W>_ASP and <W>_STR removed (shown only — nothing
              read them); MTD / L30 / LM _PSF_FLR renamed <W>_ST_PSF like LW. Old runs keep their values in the
              old physical columns; the renamed columns are blank on them.
     REV_STS  Auto Sale's rule: opened within revStsDays (20) on or before RD -> NEW-2, else master STATUS
              (STAT, col I, keeps the sheet's NEW + 28 days rule and is display only)
     FD       MAX(REV_LW x (REV_STS NEW-2 ? 0.7 : 1) x MAX(SSN floor, LW VS REM),
                  0.3 x REV_L30 when REV_LW = 0, 0)
              SSN floor: GM 100%, S 60%, A 60%, else 100% (the template, not the BRD)
     FE       (MAX(MTD Q,0) + FD x calendar days left) / calendar days in month
     IDX k    budget M+k vs M+k-1: start 50%, stop 0%, ratio, both 0 -> 0; cap 150% (EI..EM)
     LISTED k GM: MAJ DISP > 0; other: budget > 0 (AJ..AO)
     RATE k   MAX(prev x IDX k, 0) x LISTED k, prev of M+1 = FE (FF..FJ — no FD floor)
     FINAL    M0 MIN(MAX(REV_LW, REV_L30) x cap0, FD); M+k MIN(MAX(REV_LW, REV_MTD) x capF, RATE k)
              cap0 GM 1 / other 2, capF GM 1.3 / other 2 (FL..FQ)
     GATE k   REV_STS UPC 0; MAJ DISP > 0 -> 1; else GM 0, other 1
     QTY      REM = FL x G x GATE0 (FS); M0 = MAX(MTD Q,0) + REM (FT);
              M+k = FINAL k x days in month x GATE k (FU..FX); M+5 x G when
              P.m5UsesRemDays (FY — the template's bug, on by default for parity)
     DISP k   ACC_DEN x ACC% x LISTED k (EW..FB)

   TABLES (db-scripts/505; ensureTables() makes a missed run non-fatal)
     AKS_OPS.AUTO_GENCLR_PARAMS   saved parameters, newest row live
     AKS_OPS.AUTO_GENCLR_GROWTH   LW VS REM overrides, store x SUB_DIV x SSN
     AKS_OPS.AUTO_GENCLR_RUN      run log (run date, months, scope, params, budget sessions)
     AKS_GOLD.AUTO_GENCLR_PLAN    the output, one wide row per run x store x gen-art x colour

   TRANSFER IN (04-Nov-2026): after the sale every run works Auto Sale's 18 Transfer In columns on its
   own auto sale, per month (TRF_IN_QTY_k ...) — akash/autoSaleGenClrTrf.js. Auto PR reads them at the
   Gen-Art Colour levels (Gen-Art Colour PR, akash/autoPr.js).
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth, JWT_SECRET } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
/* Approving / unapproving a month republishes the MIS report views that read VW_AUTO_GENCLR_SLIM_LIVE. */
const { republishMisViews } = require('../../utils/misRepublish');
/* Transfer In columns (Auto Sale's algorithm on this run's own sale) and Auto Sale's opening-stock locations */
const GTRF = require('./autoSaleGenClrTrf');
const { OPEN_STK_LOCS } = require('./autoSaleNewTrf');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(requireAuth);

const S = sf.SCHEMA.SILVER;
const G = sf.SCHEMA.GOLD;
const O = sf.SCHEMA.OPS;

const P_VIEW   = requirePermission('aks_asp_plan:view');
const P_MANAGE = requirePermission('aks_asp_build:manage');

const T_STORE  = `${S}.VW_DIM_STORE_PLANNING`;
/* Opening date from the MIS store master (user, 17-Nov-2026 — same rule as Auto Sale, autoSaleNew.js T_STORE_OP):
   OP_DATE = SLV_MIS_STORE_MASTER.ST_OP_DT, falling back to the planning master's OP_DATE where MIS has no date
   (UPC stores, ST-CD-* placeholders). Same rows and columns as T_STORE otherwise; every OP_DATE use (STAT, REV STS,
   STORE_AGE, MTD / LW / REM days) reads it. */
const T_MIS_STORE = `${S}.SLV_MIS_STORE_MASTER`;
const T_STORE_OP = `(SELECT d.* EXCLUDE (OP_DATE), COALESCE(m.ST_OP_DT, d.OP_DATE) AS OP_DATE
    FROM ${T_STORE} d
    LEFT JOIN (SELECT UPPER(TRIM(ST_CD)) AS K, MAX(ST_OP_DT) AS ST_OP_DT FROM ${T_MIS_STORE} GROUP BY 1) m
      ON m.K = UPPER(TRIM(d.ST_CD)))`;
const T_PROD   = `${S}.SLV_DIM_PRODUCT`;
const T_ALIAS  = `${S}.SLV_MAJ_CAT_ALIAS`;
const T_DISP   = `${S}.SLV_STORE_MONTH_DISP`;
const T_DWC    = `${S}.SLV_DAY_WISE_CONTRIBUTION`;
/* budget = the Auto Sale Plan (akash/autoSaleNew.js), store x MAJ_CAT FINAL_V:
   the run approved for the month, else the newest finished run that carries it */
const T_ASN_OUT  = `${G}.AUTO_SALE_NEW_PLAN`;
const T_ASN_RUN  = `${O}.AUTO_SALE_NEW_RUN`;
const T_ASN_APPR = `${O}.AUTO_SALE_NEW_APPROVAL`;
/* budgetFrom 'AJAY' (the Auto Sale Plan (Ajay) pipeline, 20-Nov-2026): the shape is read from Auto Sale Plan (Ajay)
   instead - its approved run per month, else its newest finished run - on AUTO-SALE VAL (TTL) (SALE_V_RXL_CAP, the
   Ajay plan's final value). Only the month-on-month shape is used, as before. The page itself keeps Auto Sale Plan. */
const BSRC = {
  ASN:  { out: T_ASN_OUT, run: T_ASN_RUN, appr: T_ASN_APPR, col: 'FINAL_V', label: 'Auto Sale Plan' },
  AJAY: { out: `${G}.AUTO_SALE_AJAY_PLAN`, run: `${O}.AUTO_SALE_AJAY_RUN`, appr: `${O}.AUTO_SALE_AJAY_APPROVAL`, col: 'SALE_V_RXL_CAP', label: 'Auto Sale Plan (Ajay)' },
};
const bsrcOf = from => BSRC[String(from || '').toUpperCase() === 'AJAY' ? 'AJAY' : 'ASN'];
const T_PM     = 'V2RETAIL.SILVER.VW_PRODUCT_MASTER';
const T_SALE   = 'V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE';
const T_STK    = 'V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK';
const T_PARAMS = `${O}.AUTO_GENCLR_PARAMS`;
const T_GROWTH = `${O}.AUTO_GENCLR_GROWTH`;
const T_RUN    = `${O}.AUTO_GENCLR_RUN`;
const T_OUT    = `${G}.AUTO_GENCLR_PLAN`;
/* Saved / approved / live — the Monthly Sale Plan's model on this page's own tables:
   every DONE run is a saved session; AUTO_GENCLR_APPROVAL names, per MONTH, the run that
   month is taken from; VW_AUTO_GENCLR_LIVE returns approved months only (no fallback). */
const T_APPR     = `${O}.AUTO_GENCLR_APPROVAL`;
const T_APPR_LOG = `${O}.AUTO_GENCLR_APPROVAL_LOG`;
const V_LONG     = `${G}.VW_AUTO_GENCLR_LONG`;
const V_LIVE     = `${G}.VW_AUTO_GENCLR_LIVE`;
/* Transfer In inputs that are not the sale (the same tables as Auto Sale's Transfer In) */
const TRF_T = { out: T_OUT, store: `${S}.SLV_TRF_STORE_MASTER`, cover: `${S}.SLV_MTF_STORE_COVER_DAYS_LONG` };

const WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const KEEP_RUNS = 10;
const NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ";
/* THE HORIZON IS THE USER'S. A run computes the chain from the run-date month (M0) to the LAST month
   picked — 1, 13 or n months — and only the picked months are its output. The plan table carries
   month columns _0 .. _(tableN-1) and is widened (ALTER) the first time a run needs more. */
const BASE_N = 12;   // month columns created up front
const MAX_N = 60;    // guard only: five years of months in one run
let tableN = BASE_N; // month columns the plan table has — read from the table by ensureTables()
const range = n => [...Array(n).keys()];
/* the wide plan's month-numbered columns: LISTED_0, AUTO_Q_3 … */
const MONTH_BASES = ['LISTED', 'IDX', 'BGT_V', 'DISP_Q', 'RATE', 'FINAL_RATE', 'AUTO_Q', 'MAJ_DISP', ...GTRF.TRF_NAMES];
const MONTH_COL_RE = new RegExp(`^(${MONTH_BASES.join('|')})_(\\d+)$`);
const MONTH_HDR_RE = new RegExp(`^(${MONTH_BASES.join('|')}) [A-Z]{3}-\\d{2}$`);   // "AUTO_Q OCT-26"

const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const lit = n => (Number.isFinite(Number(n)) ? String(Number(n)) : '0');

/* ── dates ── */
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = s => new Date(`${s}T00:00:00Z`);
const addD = (d, n) => new Date(d.getTime() + n * 86400000);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function parseMonthLabel(v) {   // 'OCT-2026' -> first of the month (UTC), else null
  const m = /^([A-Z]{3})-(\d{4})$/.exec(String(v || '').trim().toUpperCase());
  return m && MON.includes(m[1]) ? new Date(Date.UTC(Number(m[2]), MON.indexOf(m[1]), 1)) : null;
}
const monthLabel = d => `${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
const monthAdd = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const daysIn = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
function istToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
}
const istYesterday = () => ymd(addD(parse(istToday()), -1));

/* ══════════════════════════════════════════════════════════════════════════
   PARAMETERS — BRD 5.12 plus the template rules the BRD missed
   ══════════════════════════════════════════════════════════════════════════ */
const STOCK_COLS = [
  ['STK_0001_Q', 'ST0001'], ['STK_0002_Q', 'ST0002'], ['STK_0004_Q', 'ST0004'], ['STK_0005_Q', 'ST0005'],
  ['STK_0006_Q', 'ST0006'], ['STK_0008_Q', 'ST0008'], ['STK_0009_Q', 'ST0009'], ['STK_INT_Q', 'INT'],
  ['STK_PRD_DH24_Q', 'PRD DH24'], ['STK_PRD_DH26_Q', 'PRD DH26'], ['STK_PRD_DW01_Q', 'PRD DW01'], ['STK_STO_Q', 'STO'],
];
const DEFAULT_PARAMS = Object.freeze({
  gmThreshold: 0.30,     // 5.3 full-margin GM%
  minScale: 0.30,        // 5.3 floor of the margin scale (review 10-Nov-2026: 50% -> 30%)
  negGmFactor: 1,        // 5.3 numerator factor when GM < 0 (MTD, LM); review 10-Nov-2026: 0.8 -> 1 (rule off)
  negGmAllWindows: false,// BRD 7.4: false = MTD and LM only (template)
  new2Factor: 0.70,      // 5.4 NEW-2 store factor
  /* NEW-2 factor per season (user, 17-Nov-2026 — same rule as Auto Sale's new2AgeSsn): W / PW take 100 %;
     a season not listed keeps new2Factor. Raw product SSN first, then HW / MW map to W. */
  new2Ssn: { W: 1, PW: 1 },
  new2Days: 28,          // STAT (shown as before): NEW opened within N days of RD = NEW-2 (0 = off)
  revStsDays: 20,        // REV_STS (Auto Sale's rule, drives the NEW-2 factor and the UPC gate): any store opened
                         // within N days on or before RD = NEW-2, else the store master STATUS (0 = off)
  l30Share: 0.30,        // 5.4 L-30D fallback when LW REV = 0
  ssnFloor: { GM: 1, S: 0.6, A: 0.6, OC: 1, W: 1, PW: 1, DEF: 1 },  // FD: MAX(floor, LW VS REM)
  growthSource: 'dwc',   // 'dwc' = Day Wise Contribution, 'none' = 100%; overrides always win
  idxStart: 0.50,        // 5.6 budget starts from zero
  idxCap: 1.50,          // 5.6
  capCurGm: 1.0, capCurOther: 2.0,   // 5.8 current month
  capFwdGm: 1.3, capFwdOther: 2.0,   // 5.8 forward months
  accPct: 1,             // 5.10 ACC (M12 not linked)
  defaultApf: 24,        // 5.11
  minPsf: 20,            // 5.11
  lmDivisor: 'mnthDays', // LM per day: 'mnthDays' = MIN(30, the row's MNTH_DAYS) (review 10-Nov-2026), 'fixed31', 'actual'
  algoRev: 2,            // 2 = the 10-Nov-2026 review (REV floor 30%, no 0.8, LM / MNTH_DAYS); see normParams
  ageUsesRunDate: true,  // template D uses TODAY(); a run must reproduce
  m5UsesRemDays: true,   // FY x G (template bug, BRD 7.4) — false = days in month
  trfOpStock: 'total',   // Transfer In OP STOCK of M0: 'total' = Store Stock TOTAL locations (Auto Sale's list),
                         // 'ttl' = STK_TTL_Q (this page's locations), '0001' = STK_0001_Q
  stockTags: {
    STK_0001_Q: ['0001'], STK_0002_Q: ['0002'], STK_0004_Q: ['0004'], STK_0005_Q: ['0005'],
    STK_0006_Q: ['0006'], STK_0008_Q: ['0008'], STK_0009_Q: ['0009'], STK_INT_Q: ['0099'],
    STK_PRD_DH24_Q: ['DH24_PRD'], STK_PRD_DH26_Q: ['DH26_PRD'], STK_PRD_DW01_Q: ['DW01_PRD'],
    STK_STO_Q: ['F_HUBPRD', 'G_HUBPRD'],
  },
});

const num = (v, d) => (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
const tag = s => String(s).toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 30);
const LM_DIVISORS = ['mnthDays', 'fixed31', 'actual'];
/* mnthDays: LM per day = LM ÷ MIN(30, MNTH_DAYS) — never more than 30 days (10-Nov-2026) */
const LM_MAX_DAYS = 30;
const LM_MNTH = `MIN(${LM_MAX_DAYS}, MNTH_DAYS)`;
function normParams(p = {}) {
  const D = DEFAULT_PARAMS;
  /* parameters saved before the 10-Nov-2026 review (no algoRev) carry the old REV floor / 0.8 / LM 31:
     those three take the reviewed defaults; everything else they saved stays */
  if (!(Number(p.algoRev) >= D.algoRev)) {
    p = { ...p, minScale: D.minScale, negGmFactor: D.negGmFactor, lmDivisor: D.lmDivisor };
  }
  const floor = {};
  const srcFloor = p.ssnFloor && typeof p.ssnFloor === 'object' ? p.ssnFloor : D.ssnFloor;
  for (const [k, v] of Object.entries({ ...D.ssnFloor, ...srcFloor })) {
    const kk = tag(k); if (kk) floor[kk] = num(v, D.ssnFloor[kk] ?? 1);
  }
  const stockTags = {};
  for (const [c] of STOCK_COLS) {
    const raw = p.stockTags?.[c];
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : D.stockTags[c]);
    stockTags[c] = [...new Set(list.map(tag).filter(Boolean))].slice(0, 20);
  }
  return {
    gmThreshold: Math.min(0.99, Math.max(0, num(p.gmThreshold, D.gmThreshold))),
    minScale: num(p.minScale, D.minScale),
    negGmFactor: num(p.negGmFactor, D.negGmFactor),
    negGmAllWindows: p.negGmAllWindows === true,
    new2Factor: num(p.new2Factor, D.new2Factor),
    new2Ssn: p.new2Ssn && typeof p.new2Ssn === 'object' && !Array.isArray(p.new2Ssn)
      ? Object.fromEntries(Object.entries(p.new2Ssn)
        .map(([k, v]) => [tag(k), Number(v)])
        .filter(([k, v]) => k && k !== 'DEF' && /^[A-Z0-9_]{1,12}$/.test(k) && Number.isFinite(v) && v >= 0)
        .slice(0, 30))
      : { ...D.new2Ssn },
    new2Days: Math.max(0, Math.round(num(p.new2Days, D.new2Days))),
    revStsDays: Math.max(0, Math.round(num(p.revStsDays, D.revStsDays))),
    l30Share: num(p.l30Share, D.l30Share),
    ssnFloor: floor,
    growthSource: p.growthSource === 'none' ? 'none' : 'dwc',
    idxStart: num(p.idxStart, D.idxStart),
    idxCap: num(p.idxCap, D.idxCap),
    capCurGm: num(p.capCurGm, D.capCurGm), capCurOther: num(p.capCurOther, D.capCurOther),
    capFwdGm: num(p.capFwdGm, D.capFwdGm), capFwdOther: num(p.capFwdOther, D.capFwdOther),
    accPct: num(p.accPct, D.accPct),
    defaultApf: num(p.defaultApf, D.defaultApf),
    minPsf: num(p.minPsf, D.minPsf),
    lmDivisor: LM_DIVISORS.includes(p.lmDivisor) ? p.lmDivisor : D.lmDivisor,
    algoRev: D.algoRev,
    ageUsesRunDate: p.ageUsesRunDate !== false,
    m5UsesRemDays: p.m5UsesRemDays !== false,
    trfOpStock: GTRF.OP_STOCK_SOURCES.includes(p.trfOpStock) ? p.trfOpStock : D.trfOpStock,
    stockTags,
  };
}

/* ══════════════════════════════════════════════════════════════════════════
   OUTPUT COLUMNS — the ST-GEN_CLR sheet, left to right. `x` = template column.
   ══════════════════════════════════════════════════════════════════════════ */
const N4 = 'NUMBER(18,4)', N6 = 'NUMBER(18,6)', V = n => `VARCHAR(${n})`;
const WINDOWS = [
  { k: 'LW',  label: 'LW',      x: { V: 'BC', Q: 'BD', GM: 'BH', PDV: 'BE', PDQ: 'BF', REV: 'BG', GMP: 'BI', FIX: 'BB', AREA: 'BK', PSF: 'BM', PSF_FLR: 'BN', ACH: 'BO' } },
  { k: 'MTD', label: 'MTD',     x: { V: 'CK', Q: 'CL', GM: 'CP', PDV: 'CM', PDQ: 'CN', REV: 'CO', GMP: 'CQ', FIX: 'CJ', AREA: 'CS', PSF: 'CU', PSF_FLR: 'CV', ACH: 'CW' } },
  { k: 'L30', label: 'L-30D',   x: { V: 'DB', Q: 'DC', GM: 'DG', PDV: 'DD', PDQ: 'DE', REV: 'DF', GMP: 'DH', FIX: 'DA', AREA: 'DJ', PSF: 'DL', PSF_FLR: 'DM', ACH: 'DN' } },
  { k: 'LM',  label: 'LM',      x: { V: 'DS', Q: 'DT', GM: 'DX', PDV: 'DU', PDQ: 'DV', REV: 'DW', GMP: 'DY', FIX: 'DR', AREA: 'EA', PSF: 'EC', PSF_FLR: 'ED', ACH: 'EE' } },
];
const WIN_MEASURES = [
  ['SALE_V', 'V', N4, 'sale value'], ['SALE_Q', 'Q', N4, 'sale qty'], ['GM_V', 'GM', N4, 'GM value'],
  ['PD_V', 'PDV', N6, 'sale value per day'], ['PD_Q', 'PDQ', N6, 'sale qty per day'], ['REV_Q', 'REV', N6, 'margin-adjusted qty per day'],
  ['GM_PCT', 'GMP', N6, 'GM %'], ['FIX', 'FIX', N6, 'stock ÷ AVG DEN'], ['AREA', 'AREA', N6, 'FIX x APF'],
  ['PSF', 'PSF', N4, 'per-day value ÷ area'],
  ['PSF_FLR', 'PSF_FLR', N4, 'store per-day value ÷ area'], ['ACH_PCT', 'ACH', N6, 'PSF ÷ MAX(min PSF, store PSF)'],
  ['AUTO_FIX', 'ACH', N6, 'FIX x ACH_PCT'],
];
/* the store PSF column's name: <W>_ST_PSF (LW renamed 10-Nov-2026, MTD / L30 / LM 11-Nov-2026; was <W>_PSF_FLR) */
const wm = (k, m) => (m === 'PSF_FLR' ? `${k}_ST_PSF` : `${k}_${m}`);
/* filled by psfSql after the insert (they need the whole store) */
const POST_MEASURES = new Set(['PSF_FLR', 'ACH_PCT', 'AUTO_FIX']);
function outCols(n) {
  const M = range(n);
  return [
  { n: 'RUN_ID', t: 'NUMBER' },
  { n: 'ST_CD', t: V(20), x: 'A', g: 'Store' }, { n: 'ST_NM', t: V(100), x: 'B', g: 'Store' },
  { n: 'OP_DATE', t: 'DATE', x: 'C', g: 'Store' }, { n: 'STORE_AGE', t: 'NUMBER', x: 'D', g: 'Store' },
  { n: 'MTD_DAYS', t: 'NUMBER', x: 'E', g: 'Store' }, { n: 'LW_DAYS', t: 'NUMBER', x: 'F', g: 'Store' },
  { n: 'REM_DAYS', t: 'NUMBER', x: 'G', g: 'Store' }, { n: 'MNTH_DAYS', t: 'NUMBER', x: 'H', g: 'Store' },
  { n: 'STAT', t: V(20), x: 'I', g: 'Store' }, { n: 'REV_STS', t: V(20), after: 'I', g: 'Store' }, { n: 'STATE', t: V(60), g: 'Store' },
  { n: 'SEG', t: V(20), x: 'J', g: 'Product' }, { n: 'DIV', t: V(50), x: 'K', g: 'Product' },
  { n: 'SUB_DIV', t: V(50), x: 'M', g: 'Product' }, { n: 'MC_CODE', t: V(30), x: 'N', g: 'Product' },
  { n: 'MAJ_CAT', t: V(100), x: 'O', g: 'Product' }, { n: 'GEN_ART_NUMBER', t: V(30), x: 'P', g: 'Product' },
  { n: 'GEN_ART_DESC', t: V(200), x: 'R', g: 'Product' }, { n: 'CLR', t: V(60), x: 'S', g: 'Product' },
  { n: 'MRP', t: N4, x: 'T', g: 'Product' }, { n: 'M_VND_CD', t: V(30), x: 'U', g: 'Product' },
  { n: 'M_VND_NM', t: V(200), x: 'V', g: 'Product' }, { n: 'RNG_SEG', t: V(20), x: 'W', g: 'Product' },
  { n: 'MVGR', t: V(60), x: 'X', g: 'Product' }, { n: 'SSN', t: V(20), x: 'Y', g: 'Product' },
  { n: 'APF', t: N6, x: 'AA', g: 'Density' }, { n: 'AVG_DEN', t: N4, x: 'AB', g: 'Density' },
  { n: 'PER_PC_AREA', t: N6, x: 'AC', g: 'Density' },
  ...M.map(i => ({ n: `LISTED_${i}`, t: 'NUMBER', x: ['AJ', 'AK', 'AL', 'AM', 'AN', 'AO'][i], g: 'Listing', mi: i })),
  { n: 'ACC_DEN', t: N4, x: 'AV', g: 'Display' }, { n: 'ACC_PCT', t: N4, x: 'AW', g: 'Display' },
  { n: 'STK_0001_V', t: N4, x: 'AZ', g: 'Stock' },
  ...WINDOWS.flatMap(w => WIN_MEASURES.map(([m, xk, t]) => (m === 'AUTO_FIX'
    ? { n: wm(w.k, m), t, after: w.x[xk], g: w.label } : { n: wm(w.k, m), t, x: w.x[xk], g: w.label }))),
  { n: 'LW_VS_REM', t: N6, x: 'EG', g: 'Growth' }, { n: 'GROWTH_SRC', t: V(10), g: 'Growth' },
  { n: 'SSN_FLOOR', t: N6, g: 'Growth' },
  ...M.slice(1).map(i => ({ n: `IDX_${i}`, t: N6, x: ['', 'EI', 'EJ', 'EK', 'EL', 'EM'][i], g: 'Budget index', mi: i })),
  ...M.map(i => ({ n: `BGT_V_${i}`, t: N4, x: ['EO', 'EP', 'EQ', 'ER', 'ES', 'ET'][i], g: 'Budget', mi: i })),
  ...M.map(i => ({ n: `DISP_Q_${i}`, t: N4, x: ['EW', 'EX', 'EY', 'EZ', 'FA', 'FB'][i], g: 'Display qty', mi: i })),
  { n: 'BASE_RATE_REM', t: N6, x: 'FD', g: 'Auto sale avg' },
  { n: 'RATE_0', t: N6, x: 'FE', g: 'Auto sale avg', mi: 0 },
  ...M.slice(1).map(i => ({ n: `RATE_${i}`, t: N6, x: ['', 'FF', 'FG', 'FH', 'FI', 'FJ'][i], g: 'Auto sale avg', mi: i })),
  ...M.map(i => ({ n: `FINAL_RATE_${i}`, t: N6, x: ['FL', 'FM', 'FN', 'FO', 'FP', 'FQ'][i], g: 'Final auto sale avg', mi: i })),
  { n: 'AUTO_REM_Q', t: N4, x: 'FS', g: 'Auto sale qty', mi: 0 },
  ...M.map(i => ({ n: `AUTO_Q_${i}`, t: N4, x: ['FT', 'FU', 'FV', 'FW', 'FX', 'FY'][i], g: 'Auto sale qty', mi: i })),
  ...M.map(i => ({ n: `MAJ_DISP_${i}`, t: N4, x: ['GA', 'GB', 'GC', 'GD', 'GE', 'GF'][i], g: 'Maj disp', mi: i })),
  ...STOCK_COLS.map(([c], i) => ({ n: c, t: N4, x: ['GN', 'GO', 'GP', 'GQ', 'GR', 'GS', 'GT', 'GU', 'GV', 'GW', 'GX', 'GY'][i], g: 'Store stock' })),
  { n: 'STK_TTL_Q', t: N4, x: 'GZ', g: 'Store stock' },
  /* Transfer In (autoSaleGenClrTrf.js): M0's opening stock, then the 18 columns per month — filled by
     one UPDATE per month after the insert (trf: true = not in the INSERT) */
  { n: 'OP_STK_Q', t: N4, g: 'Store stock' },
  ...M.flatMap(i => GTRF.TRF_NAMES.map(b => ({ n: `${b}_${i}`, t: GTRF.TRF_T, g: 'Transfer In', mi: i, trf: true }))),
  ];
}
/* the table's current width; recomputed by setWidth() whenever the table grows */
let M = range(tableN);
let OUT_COLS = outCols(tableN);
let OUT_NAMES = OUT_COLS.map(c => c.n);

/* ── the long form (BRD O1) — the wide row unpivoted to one row per month ── */
function longCols(n) {
  const R = range(n);
  const pick = (base, alt0) => `CASE m.MONTH_NO ${R.map(i => `WHEN ${i} THEN p.${i === 0 && alt0 ? alt0 : `${base}${i}`}`).join(' ')} END`;
  /* the previous month's value of a monthly column (NULL in M0) */
  const pickPrev = base => `CASE m.MONTH_NO ${R.slice(1).map(i => `WHEN ${i} THEN p.${base}${i - 1}`).join(' ')} END`;
  const base = outCols(1);
  return [
  { n: 'RUN_ID', t: 'NUMBER', e: 'p.RUN_ID' }, { n: 'RUN_DATE', t: 'DATE', e: 'm.RUN_DATE' },
  { n: 'MONTH_YEAR', t: V(20), e: 'm.MONTH_YEAR' }, { n: 'MONTH_NO', t: 'NUMBER', e: 'm.MONTH_NO' },
  ...['ST_CD', 'ST_NM', 'STAT', 'REV_STS', 'STATE', 'SEG', 'DIV', 'SUB_DIV', 'MC_CODE', 'MAJ_CAT', 'GEN_ART_NUMBER', 'GEN_ART_DESC',
    'CLR', 'MRP', 'M_VND_CD', 'M_VND_NM', 'RNG_SEG', 'MVGR', 'SSN']
    .map(c => ({ n: c, t: base.find(x => x.n === c).t, e: `p.${qid(c)}` })),
  { n: 'OP_DATE', t: V(10), e: `TO_VARCHAR(p.OP_DATE, 'YYYY-MM-DD')` },
  ...['STORE_AGE', 'MTD_DAYS', 'LW_DAYS', 'MNTH_DAYS', 'APF', 'AVG_DEN', 'PER_PC_AREA']
    .map(c => ({ n: c, t: base.find(x => x.n === c).t, e: `p.${qid(c)}` })),
  { n: 'LISTED_FLAG', t: 'NUMBER', e: pick('LISTED_') },
  { n: 'BGT_V', t: N4, e: pick('BGT_V_') },
  { n: 'BGT_INDEX', t: N6, e: `IFF(m.MONTH_NO = 0, NULL, ${pick('IDX_', 'IDX_1')})` },
  { n: 'BASE_RATE', t: N6, e: pick('RATE_', 'BASE_RATE_REM') },
  { n: 'AVG_RATE', t: N6, e: pick('RATE_') },
  { n: 'FINAL_RATE', t: N6, e: pick('FINAL_RATE_') },
  { n: 'AUTO_SALE_QTY', t: N4, e: pick('AUTO_Q_') },
  { n: 'AUTO_SALE_REM_QTY', t: N4, e: 'IFF(m.MONTH_NO = 0, p.AUTO_REM_Q, NULL)' },
  { n: 'DISP_QTY', t: N4, e: pick('DISP_Q_') },
  { n: 'MAJ_DISP_QTY', t: N4, e: pick('MAJ_DISP_') },
  /* the reference windows in full — value, GM, ASP, PSF … beside the quantities, as the working
     sheet carries them (the same for every month of a row: they describe the run date) */
  { n: 'STK_0001_V', t: N4, e: 'p.STK_0001_V' },
  ...WINDOWS.flatMap(w => WIN_MEASURES.map(([m, , t]) => ({ n: wm(w.k, m), t, e: `p.${wm(w.k, m)}` }))),
  { n: 'LW_VS_REM', t: N6, e: 'p.LW_VS_REM' }, { n: 'GROWTH_SRC', t: V(10), e: 'p.GROWTH_SRC' },
  { n: 'STORE_STK_QTY', t: N4, e: 'p.STK_TTL_Q' },
  ...STOCK_COLS.map(([c]) => ({ n: c, t: N4, e: `p.${c}` })),
  /* inputs the cell tooltips spell out */
  { n: 'REM_DAYS', t: 'NUMBER', e: 'p.REM_DAYS' }, { n: 'ACC_DEN', t: N4, e: 'p.ACC_DEN' }, { n: 'ACC_PCT', t: N4, e: 'p.ACC_PCT' },
  { n: 'SSN_FLOOR', t: N6, e: 'p.SSN_FLOOR' }, { n: 'PREV_AVG_RATE', t: N6, e: pickPrev('RATE_') },
  { n: 'BGT_V_PREV', t: N4, e: pickPrev('BGT_V_') },
  /* Transfer In of the month (Auto Sale's names; Auto PR reads these) */
  { n: 'OP_STK_Q', t: N4, e: 'p.OP_STK_Q' },
  ...GTRF.TRF_NAMES.map(b => ({ n: b, t: GTRF.TRF_T, e: pick(`${b}_`) })),
  ];
}
/* names and types do not depend on the width — only the CASE lists of the view do */
const LONG_COLS = longCols(1);
const longViewSql = () => `CREATE OR REPLACE VIEW ${V_LONG}
  COMMENT = 'Auto Sale Gen-Art Colour, long form (BRD O1): one row per run x store x gen-art x colour x month, unpivoted from AKS_GOLD.AUTO_GENCLR_PLAN; month labels from AKS_OPS.AUTO_GENCLR_RUN.MONTHS. routes/akash/autoSaleGenClr.js'
  AS SELECT ${longCols(tableN).map(c => `${c.e} AS ${qid(c.n)}`).join(', ')}
  FROM ${T_OUT} p
  JOIN (SELECT r.RUN_ID, r.RUN_DATE, COALESCE(f.value:i::NUMBER, f.index) AS MONTH_NO, UPPER(f.value:label::STRING) AS MONTH_YEAR
          FROM ${T_RUN} r, LATERAL FLATTEN(input => r.MONTHS) f) m ON m.RUN_ID = p.RUN_ID`;

/* ── schema bootstrap ── */
let _ensured = false;
async function ensureTables() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PARAMS} (ID NUMBER AUTOINCREMENT START 1 INCREMENT 1,
    PARAMS VARIANT NOT NULL, SAVED_BY VARCHAR(100), SAVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_GROWTH} (ST_CD VARCHAR(20) NOT NULL, SUB_DIV VARCHAR(50) NOT NULL,
    SSN VARCHAR(20) NOT NULL, LW_VS_REM NUMBER(18,6), MTD_VS_REM NUMBER(18,6), UPDATED_BY VARCHAR(100), UPDATED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_RUN} (RUN_ID NUMBER NOT NULL, STATUS VARCHAR(20) NOT NULL,
    RUN_DATE DATE, STOCK_DATE DATE, MONTHS VARIANT, SCOPE VARIANT, PARAMS VARIANT, BGT_SESSIONS VARIANT,
    WINDOWS VARIANT, TOTALS VARIANT, CHECKS VARIANT, ROWS_SAVED NUMBER, STARTED_AT TIMESTAMP_NTZ,
    COMPLETED_AT TIMESTAMP_NTZ, STARTED_BY VARCHAR(100), NOTE VARCHAR(500), ERROR_MSG VARCHAR(4000))`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_OUT} (${outCols(BASE_N).map(c => `${qid(c.n)} ${c.t}`).join(', ')})`);
  /* the width = the highest month column any run has needed (never less than BASE_N) */
  const have = await planColumns();
  const widest = Math.max(BASE_N, ...[...have].map(c => /^AUTO_Q_(\d+)$/.exec(c)).filter(Boolean).map(m => Number(m[1]) + 1));
  await addColumns(widest, have);
  setWidth(widest);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR} (MONTH_YEAR VARCHAR(20) NOT NULL, RUN_ID NUMBER NOT NULL,
    NOTE VARCHAR(500), APPROVED_BY VARCHAR(100), APPROVED_AT TIMESTAMP_NTZ)`);
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_APPR_LOG} (ACTION VARCHAR(20), MONTH_YEAR VARCHAR(20), RUN_ID NUMBER,
    PREV_RUN_ID NUMBER, NOTE VARCHAR(500), BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`);
  await sf.query(longViewSql());
  await sf.query(liveViewSql());
  _ensured = true;
}

async function planColumns() {
  return new Set((await sf.query(`SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'AKS_GOLD' AND TABLE_NAME = 'AUTO_GENCLR_PLAN'`)).map(r => r.COLUMN_NAME));
}
async function addColumns(n, have) {
  for (const c of outCols(n).filter(x => !have.has(x.n))) await sf.query(`ALTER TABLE ${T_OUT} ADD COLUMN IF NOT EXISTS ${qid(c.n)} ${c.t}`);
}
function setWidth(n) {
  tableN = n;
  M = range(n);
  OUT_COLS = outCols(n);
  OUT_NAMES = OUT_COLS.map(c => c.n);
  refreshGrid();
}
/* a run needing more months than the table has widens it, and rebuilds the long / live views
   (their CASE lists name every month column) */
async function ensureWidth(n) {
  await ensureTables();
  if (n <= tableN) return;
  await addColumns(n, await planColumns());
  setWidth(n);
  await sf.query(longViewSql());
  await sf.query(liveViewSql());
}
const liveViewSql = () => `CREATE OR REPLACE VIEW ${V_LIVE}
    COMMENT = 'Auto Sale Gen-Art Colour Live: APPROVED months only, each from the run named in AKS_OPS.AUTO_GENCLR_APPROVAL. A month nobody approved is absent (no fallback to the newest run).'
    AS SELECT l.*, a.APPROVED_BY, a.APPROVED_AT FROM ${V_LONG} l
       JOIN ${T_APPR} a ON a.RUN_ID = l.RUN_ID AND a.MONTH_YEAR = l.MONTH_YEAR`;

async function loadParams() {
  await ensureTables();
  const row = await sf.queryOne(`SELECT PARAMS, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
    FROM ${T_PARAMS} ORDER BY SAVED_AT DESC NULLS LAST, ID DESC LIMIT 1`);
  if (!row) return { params: normParams(DEFAULT_PARAMS), saved: false };
  const raw = typeof row.PARAMS === 'string' ? JSON.parse(row.PARAMS) : row.PARAMS;
  return { params: normParams(raw), saved: true, savedBy: row.SAVED_BY, savedAt: row.SAVED_AT };
}

router.get('/auto-genclr/params', P_VIEW, asyncHandler(async (req, res) => {
  res.json({ ...(await loadParams()), defaults: normParams(DEFAULT_PARAMS), stockCols: STOCK_COLS });
}));

router.post('/auto-genclr/params', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const params = normParams(req.body?.params || {});
  await sf.query(`INSERT INTO ${T_PARAMS} (PARAMS, SAVED_BY, SAVED_AT) SELECT PARSE_JSON(@p), @by, ${NOW_IST}`,
    { p: JSON.stringify(params), by: actor(req) });
  res.json({ ok: true, params });
}));

/* ── growth overrides (M7) ── */
router.get('/auto-genclr/growth', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT ST_CD, SUB_DIV, SSN, LW_VS_REM, MTD_VS_REM, UPDATED_BY,
      TO_VARCHAR(UPDATED_AT, 'YYYY-MM-DD HH24:MI') AS UPDATED_AT FROM ${T_GROWTH} ORDER BY ST_CD, SUB_DIV, SSN LIMIT 20000`);
  res.json({ rows });
}));

/* POST { rows: [{ST_CD, SUB_DIV, SSN, LW_VS_REM, MTD_VS_REM}], mode: 'replace' | 'merge' } — the
   upload is the whole master in 'replace' (the default), or merged by key. Percent cells written
   as 117 are read as 117%. */
router.post('/auto-genclr/growth', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const pct = v => { const n = num(String(v ?? '').replace('%', ''), null); return n === null ? null : (n > 5 ? n / 100 : n); };
  const clean = [];
  const seen = new Set();
  for (const r of (Array.isArray(req.body?.rows) ? req.body.rows : []).slice(0, 50000)) {
    const k = { ST_CD: tag(r.ST_CD ?? r.st_cd ?? ''), SUB_DIV: String(r.SUB_DIV ?? r.sub_div ?? '').trim().toUpperCase().slice(0, 50),
      SSN: tag(r.SSN ?? r.ssn ?? '') };
    if (!k.ST_CD || !k.SUB_DIV || !k.SSN) continue;
    const key = `${k.ST_CD}|${k.SUB_DIV}|${k.SSN}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({ ...k, LW_VS_REM: pct(r.LW_VS_REM ?? r.lw_vs_rem), MTD_VS_REM: pct(r.MTD_VS_REM ?? r.mtd_vs_rem) });
  }
  /* 'clear' empties the master on purpose; an upload that parses to nothing never does */
  const mode = ['merge', 'clear'].includes(req.body?.mode) ? req.body.mode : 'replace';
  if (!clean.length && mode !== 'clear') return res.status(400).json({ error: 'No valid rows (ST_CD, SUB_DIV, SSN are required) — nothing was changed.' });
  if (mode === 'clear') {
    await sf.query(`DELETE FROM ${T_GROWTH}`);
    return res.json({ ok: true, rows: 0, mode });
  }
  const by = actor(req);
  const src = `SELECT v.value:ST_CD::STRING ST_CD, v.value:SUB_DIV::STRING SUB_DIV, v.value:SSN::STRING SSN,
      v.value:LW_VS_REM::FLOAT LW_VS_REM, v.value:MTD_VS_REM::FLOAT MTD_VS_REM FROM TABLE(FLATTEN(PARSE_JSON(@j))) v`;
  if (mode === 'replace') {
    await sf.query(`DELETE FROM ${T_GROWTH}`);
    if (clean.length) {
      await sf.query(`INSERT INTO ${T_GROWTH} (ST_CD, SUB_DIV, SSN, LW_VS_REM, MTD_VS_REM, UPDATED_BY, UPDATED_AT)
        SELECT ST_CD, SUB_DIV, SSN, LW_VS_REM, MTD_VS_REM, @by, ${NOW_IST} FROM (${src})`, { j: JSON.stringify(clean), by });
    }
  } else {
    await sf.query(`MERGE INTO ${T_GROWTH} t USING (${src}) s
        ON t.ST_CD = s.ST_CD AND t.SUB_DIV = s.SUB_DIV AND t.SSN = s.SSN
      WHEN MATCHED THEN UPDATE SET t.LW_VS_REM = s.LW_VS_REM, t.MTD_VS_REM = s.MTD_VS_REM, t.UPDATED_BY = @by, t.UPDATED_AT = ${NOW_IST}
      WHEN NOT MATCHED THEN INSERT (ST_CD, SUB_DIV, SSN, LW_VS_REM, MTD_VS_REM, UPDATED_BY, UPDATED_AT)
        VALUES (s.ST_CD, s.SUB_DIV, s.SSN, s.LW_VS_REM, s.MTD_VS_REM, @by, ${NOW_IST})`, { j: JSON.stringify(clean), by });
  }
  res.json({ ok: true, rows: clean.length, mode });
}));

/* ══════════════════════════════════════════════════════════════════════════
   RUN SETUP — run date, windows, months, budget sessions
   ══════════════════════════════════════════════════════════════════════════ */
function planFrame(runDate, P, n = BASE_N) {
  const rd = parse(runDate);
  const m0 = monthAdd(rd, 0);
  const lm = monthAdd(rd, -1);
  const months = range(n).map(i => {
    const d = monthAdd(rd, i);
    return { i, label: monthLabel(d), first: ymd(d), days: daysIn(d) };
  });
  const lmDays = daysIn(lm);
  const windows = {
    LW:  { frm: ymd(addD(rd, -6)), to: runDate },
    MTD: { frm: ymd(m0), to: runDate },
    L30: { frm: ymd(addD(rd, -29)), to: runDate },
    LM:  { frm: ymd(lm), to: ymd(addD(m0, -1)), divisor: P.lmDivisor === 'actual' ? lmDays : P.lmDivisor === 'fixed31' ? 31 : LM_MNTH },
  };
  const eom = ymd(new Date(Date.UTC(rd.getUTCFullYear(), rd.getUTCMonth() + 1, 0)));
  const calRem = daysIn(rd) - rd.getUTCDate();
  /* days = the per-day divisor cap of each window (LW 7, MTD the run-date day, L-30 30) */
  windows.LW.days = 7; windows.MTD.days = rd.getUTCDate(); windows.L30.days = 30;
  return { months, windows, eom, calRem, scanFrom: [windows.LM.frm, windows.L30.frm, windows.LW.frm].sort()[0] };
}

/* Windows override (Auto Sale Sub-Grid › Gen-Art Colour level, 02-Nov-2026): the Sub-Grid's reference
   blocks replace the run-date windows — { LW, MTD, L30, LM: { frm, to } }, any subset. Each window's
   divisor cap becomes its own length; LM divides by MIN(30, MNTH_DAYS) (mnthDays) or 31 (fixed31) when it is a
   whole calendar month, else by its length. With the default windows every
   number is unchanged. Throws a 400 on a bad window. */
function applyWindows(fr, runDate, P, ov) {
  if (!ov || typeof ov !== 'object') return fr;
  const W = { ...fr.windows };
  const len = (a, b) => Math.round((parse(b) - parse(a)) / 86400000) + 1;
  for (const k of ['LW', 'MTD', 'L30', 'LM']) {
    const w = ov[k];
    if (!w) continue;
    if (!isDate(w.frm) || !isDate(w.to) || w.frm > w.to) throw Object.assign(new Error(`Window ${k}: From and To must be dates, From <= To.`), { status: 400 });
    if (w.to > runDate) throw Object.assign(new Error(`Window ${k} ends ${w.to}, after the run date ${runDate}.`), { status: 400 });
    W[k] = { ...W[k], frm: w.frm, to: w.to, days: len(w.frm, w.to) };
  }
  if (ov.LM) {
    const f = parse(W.LM.frm);
    const whole = W.LM.frm === ymd(monthAdd(f, 0)) && W.LM.to === ymd(new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + 1, 0)));
    W.LM.divisor = !whole || P.lmDivisor === 'actual' ? W.LM.days : P.lmDivisor === 'fixed31' ? 31 : LM_MNTH;
  }
  return { ...fr, windows: W, scanFrom: [W.LM.frm, W.L30.frm, W.LW.frm, W.MTD.frm].sort()[0] };
}

/* Sub-Grid mode (Auto Sale Sub-Grid › Gen-Art Colour level, 02-Nov-2026). Every BRD constant is the
   template value (DEFAULT_PARAMS — the saved AUTO_GENCLR_PARAMS and the growth uploads are not read);
   three things come from the Sub-Grid's Configuration (the MAJ CAT Auto Sale parameters), snapshotted
   into the run's PARAMS:
     lwGrMonths  LW GR months — base month x SSN ticked: FD keeps MAX(SSN floor, LW VS REM);
                 unticked: FD = REV_LW x store factor (no last-week growth)
     lwFinal     Growth / de-growth — LW VS REM = Auto Sale's FINAL LW GR/DGR (day-wise budget, SEG x SSN
                 take %, floor, cap) per store x MAJ_CAT; no day-wise plan -> the day-contri ratio
     stockDate   Opening stock — the Store Stock date picked there is the stock day ('' = the newest
                 complete day on or before the run date, as before) */
async function subGridCfg(sg, runDate, W, warn) {
  const E = require('./autoSaleNew').engine;
  const lwGrMonths = E.normParams({ lwGrMonths: sg.lwGrMonths || {} }).lwGrMonths;
  const g = await E.loadGrowthPct();
  const src = await E.dayWiseSources(E.lwFinalMonths(runDate, W.LW.frm, W.LW.to));
  const lwFinal = { cfg: g.cfg, savedAt: g.savedAt || null,
    sources: src.filter(x => x.table).map(({ month, table, session }) => ({ month, table, session })) };
  if (!lwFinal.sources.length) warn.push('Growth / de-growth: no day-wise plan for the L-7 / run-date month — LW VS REM uses the day-contri ratio.');
  let stockDate = null;
  if (isDate(sg.opStkDate)) {
    const r = await sf.queryOne(`SELECT COUNT(DISTINCT ST_CD) AS N FROM ${T_STK} WHERE KPI = '0001' AND DT = '${sg.opStkDate}'::DATE`);
    if (Number(r?.N || 0) >= 100) {
      stockDate = sg.opStkDate;
      warn.push(`Opening stock: stock read from ${stockDate} (the date picked in Configuration › Opening stock).`);
    } else warn.push(`Opening stock: the day-wise stock has no complete day ${sg.opStkDate} — the newest complete day on or before ${runDate} is used.`);
  }
  return { lwGrMonths, lwFinal, stockDate, opStkDate: sg.opStkDate || '' };
}

async function resolveBudget(labels, from = null) {
  const B = bsrcOf(from);
  const list = labels.map(m => `'${esc(m, 20)}'`).join(', ');
  /* Auto Sale Plan: the run approved for the month (AUTO_SALE_NEW_APPROVAL), else the newest
     finished (DONE / HELD) run whose rows carry the month. `session` holds the RUN_ID. */
  const rows = await sf.query(
    `WITH LV AS (
       SELECT UPPER(MONTH_YEAR) AS M, MAX(RUN_ID) AS RUN_ID FROM ${B.appr} WHERE UPPER(MONTH_YEAR) IN (${list}) GROUP BY 1
     ), SV AS (
       SELECT p.M, p.RUN_ID, TO_VARCHAR(r.COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT,
              ROW_NUMBER() OVER (PARTITION BY p.M ORDER BY p.RUN_ID DESC) AS RN
       FROM (SELECT DISTINCT UPPER(MONTH_YEAR) AS M, RUN_ID FROM ${B.out} WHERE UPPER(MONTH_YEAR) IN (${list})) p
       JOIN ${B.run} r ON r.RUN_ID = p.RUN_ID AND r.STATUS IN ('DONE', 'HELD')${from ? " AND r.PARAMS:scope IS NULL" : ''}
     )
     SELECT COALESCE(LV.M, SV.M) AS M, TO_VARCHAR(LV.RUN_ID) AS LIVE_SESSION, TO_VARCHAR(SV.RUN_ID) AS SAVED_SESSION, SV.SAVED_AT
     FROM LV FULL OUTER JOIN (SELECT * FROM SV WHERE RN = 1) SV ON SV.M = LV.M`);
  const by = Object.fromEntries(rows.map(r => [r.M, r]));
  return Object.fromEntries(labels.map(m => {
    const r = by[m];
    const fromTag = from ? { from: 'AJAY' } : {};
    return [m, r?.LIVE_SESSION ? { session: r.LIVE_SESSION, source: 'APPROVED', ...fromTag }
      : r?.SAVED_SESSION ? { session: r.SAVED_SESSION, source: 'SAVED', savedAt: r.SAVED_AT, ...fromTag }
        : { session: null, source: 'NONE', ...fromTag }];
  }));
}

/* the newest day of the sale feed (yesterday IST at most) and the stock day for a run date:
   the newest day <= run date whose 0001 load is complete (a late ET load leaves a day with a
   handful of stores — see MIS_LOAD_RUN "0 LGORT") */
async function feedDates(runDate) {
  const r = await sf.queryOne(`SELECT
      (SELECT TO_VARCHAR(MAX(DT), 'YYYY-MM-DD') FROM ${T_SALE} WHERE DT >= DATEADD(DAY, -60, CURRENT_DATE()) AND DT <= '${istYesterday()}') AS SALE_MAX,
      (SELECT TO_VARCHAR(MAX(DT), 'YYYY-MM-DD') FROM (
         SELECT DT FROM ${T_STK} WHERE KPI = '0001' AND DT <= '${runDate || istYesterday()}'::DATE
           AND DT >= DATEADD(DAY, -15, '${runDate || istYesterday()}'::DATE)
         GROUP BY DT HAVING COUNT(DISTINCT ST_CD) >= 100)) AS STK_DATE`);
  return { saleMax: r?.SALE_MAX || null, stockDate: r?.STK_DATE || null };
}

/* GET /auto-genclr/setup?runDate=YYYY-MM-DD — everything the page shows before a run */
router.get('/auto-genclr/setup', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const { saleMax } = await feedDates(null);
  const runDate = isDate(req.query.runDate) ? req.query.runDate : saleMax;
  if (!runDate) return res.status(400).json({ error: 'The day-wise sale feed holds no recent day.' });
  const { stockDate } = await feedDates(runDate);
  const { params } = await loadParams();
  /* offered: from the run-date month to the last month any Auto Sale Plan run carries (at least
     BASE_N), plus ?extra= months beyond it — the user can always pick further out */
  const last = await sf.queryOne(`SELECT TO_VARCHAR(MAX(D), 'YYYY-MM-DD') AS D FROM (
      SELECT MAX(TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY')) AS D FROM ${T_ASN_OUT}
      UNION ALL SELECT MAX(TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY')) FROM ${T_ASN_APPR})`).catch(() => null);
  const m0 = parseMonthLabel(monthLabel(parse(runDate)));
  const lastD = last?.D ? parse(last.D) : null;
  const toPlan = lastD ? (lastD.getUTCFullYear() - m0.getUTCFullYear()) * 12 + lastD.getUTCMonth() - m0.getUTCMonth() + 1 : 0;
  const extra = Math.max(0, Math.min(MAX_N, parseInt(req.query.extra, 10) || 0));
  const n = Math.min(MAX_N, Math.max(BASE_N, toPlan) + extra);
  const fr = planFrame(runDate, params, n);
  const bgt = await resolveBudget(fr.months.map(m => m.label), req.query.budgetFrom === 'AJAY' ? 'AJAY' : null);   // Ajay Execution: the shape from Auto Sale Plan (Ajay)
  const [disp, growth] = await Promise.all([
    sf.query(`SELECT UPPER(MONTH_YEAR) AS M, COUNT_IF(DISP_QTY > 0) AS N FROM ${T_DISP}
      WHERE UPPER(MONTH_YEAR) IN (${fr.months.map(m => `'${m.label}'`).join(', ')}) GROUP BY 1`),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_GROWTH}`),
  ]);
  res.json({ runDate, saleMax, stockDate, ...fr, budget: bgt, maxMonths: MAX_N,
    majDisp: Object.fromEntries(disp.map(r => [r.M, Number(r.N)])), growthOverrides: Number(growth?.N || 0) });
}));

/* ══════════════════════════════════════════════════════════════════════════
   THE ENGINE — one INSERT .. SELECT inside Snowflake
   ══════════════════════════════════════════════════════════════════════════ */
const inList = arr => arr.map(v => `'${esc(v, 120)}'`).join(', ');
function scopeSql(scope) {
  const w = [];
  const s = scope || {};
  if (s.stores?.length) w.push(`s.ST_CD IN (${inList(s.stores)})`);
  if (s.states?.length) w.push(`s.STATE IN (${inList(s.states)})`);
  if (s.segments?.length) w.push(`p.SEG IN (${inList(s.segments)})`);
  if (s.divisions?.length) w.push(`p."DIV" IN (${inList(s.divisions)})`);
  if (s.subDivisions?.length) w.push(`p.SUB_DIV IN (${inList(s.subDivisions)})`);
  if (s.categories?.length) w.push(`p.MAJ_CAT IN (${inList(s.categories)})`);
  if (s.statuses?.length) w.push(`s.STATUS IN (${inList(s.statuses)})`);
  return w;
}

function buildSql({ runId, runDate, stockDate, P, fr, bgt, scope }) {
  const M = range(fr.months.length);   // this run's chain M0 .. its last picked month
  const W = fr.windows;
  /* Sub-Grid mode (subGridCfg): FINAL LW GR/DGR CTEs and the base month's LW GR months gate */
  const SG = P.subGrid || null;
  const E = SG ? require('./autoSaleNew').engine : null;
  const lwCtes = SG?.lwFinal?.sources?.length
    ? E.lwFinalCtes({ asOf: runDate, lwFrom: W.LW.frm, lwTo: W.LW.to, lwFinal: SG.lwFinal }) : '';
  const m0Label = fr.months[0].label;
  const lwFlag = SG ? SG.lwGrMonths[m0Label] : true;
  const lwOn = !SG || lwFlag === undefined || lwFlag === true ? null
    : lwFlag === false ? 'FALSE'
      : E.lwOnSql(`PARSE_JSON('${JSON.stringify({ lwGrMonths: SG.lwGrMonths }).replace(/'/g, "''")}')`, `'${m0Label}'`,
        'Y.SSN', "IFF(UPPER(Y.SSN) IN ('HW', 'MW'), 'W', UPPER(Y.SSN))");
  const thr = lit(P.gmThreshold);
  const keep = lit(1 - P.gmThreshold);
  /* 5.3 REV — Excel: MAX(IF(GM%>=30%, rate, rate*MAX(50%, IFERROR(num/((V-GM)/(1-30%)),0))),0) */
  const rev = (rate, v, gm, neg) => {
    const numer = neg ? `IFF(${gm} < 0, ${v} * ${lit(P.negGmFactor)}, ${v})` : v;
    return `GREATEST(IFF(COALESCE(${gm} / NULLIF(${v}, 0), 0) >= ${thr}, ${rate},
      ${rate} * GREATEST(${lit(P.minScale)}, COALESCE(${numer} / NULLIF((${v} - ${gm}) / ${keep}, 0), 0))), 0)`;
  };
  const inW = (k, col) => `SUM(IFF(s.DT BETWEEN '${W[k].frm}' AND '${W[k].to}', s.${col}, 0))`;
  const winAgg = ['LW', 'MTD', 'L30', 'LM'].map(k =>
    `${inW(k, 'SALE_V')} AS ${k}_V, ${inW(k, 'SALE_Q')} AS ${k}_Q, ${inW(k, 'GM_V')} AS ${k}_GM`).join(',\n      ');
  const allTags = [...new Set([...Object.values(P.stockTags).flat(), ...OPEN_STK_LOCS])];
  const stkCols = STOCK_COLS.map(([c]) => (P.stockTags[c].length
    ? `SUM(IFF(k.KPI IN (${inList(P.stockTags[c])}), k.STOCK_Q, 0)) AS ${c}` : `0 AS ${c}`)).join(',\n      ');
  const ssnFloorCase = `CASE WHEN X.SEG = 'GM' THEN ${lit(P.ssnFloor.GM ?? 1)} ${Object.entries(P.ssnFloor)
    .filter(([k]) => !['GM', 'DEF'].includes(k)).map(([k, v]) => `WHEN X.SSN = '${k}' THEN ${lit(v)}`).join(' ')} ELSE ${lit(P.ssnFloor.DEF ?? 1)} END`;
  const bgtWhere = fr.months.filter(m => bgt[m.label]?.session)
    .map(m => `(RUN_ID = ${Number(bgt[m.label].session) || 0} AND UPPER(MONTH_YEAR) = '${m.label}')`).join(' OR ') || 'FALSE';
  const B = bsrcOf(Object.values(bgt || {}).some(x => x?.from === 'AJAY') ? 'AJAY' : null);   // the shape's source (resolveBudget)
  const bgtCols = fr.months.map(m => `SUM(IFF(UPPER(MONTH_YEAR) = '${m.label}', COALESCE(${B.col}, 0), 0)) AS B${m.i}`).join(', ');
  const dispCols = fr.months.map(m => `MAX(IFF(UPPER(MONTH_YEAR) = '${m.label}', DISP_QTY, NULL)) AS MD${m.i}`).join(', ');
  /* NEW-2 factor: the product season's new2Ssn (raw SSN, then HW / MW -> W), else new2Factor (17-Nov-2026) */
  const n2Keys = Object.keys(P.new2Ssn || {});
  const n2When = n2Keys.map(k => `WHEN '${k}' THEN ${lit(P.new2Ssn[k])}`).join(' ');
  const new2Fac = n2Keys.length
    ? `COALESCE(CASE UPPER(Y.SSN) ${n2When} END, CASE IFF(UPPER(Y.SSN) IN ('HW', 'MW'), 'W', NULL) ${n2When} END, ${lit(P.new2Factor)})`
    : lit(P.new2Factor);
  const ageExpr = P.ageUsesRunDate ? `'${runDate}'::DATE` : 'CURRENT_DATE()';
  const scopeW = scopeSql(scope);
  const capC = `IFF(X.SEG = 'GM', ${lit(P.capCurGm)}, ${lit(P.capCurOther)})`;
  const capF = `IFF(X.SEG = 'GM', ${lit(P.capFwdGm)}, ${lit(P.capFwdOther)})`;
  const idx = i => `LEAST(${lit(P.idxCap)}, CASE WHEN X.B${i} > 0 AND X.B${i - 1} = 0 THEN ${lit(P.idxStart)}
      WHEN X.B${i - 1} > 0 AND X.B${i} = 0 THEN 0 WHEN X.B${i - 1} > 0 AND X.B${i} > 0 THEN X.B${i} / X.B${i - 1} ELSE 0 END)`;
  const gate = i => `IFF(X.REV_STS = 'UPC', 0, IFF(COALESCE(X.MD${i}, 0) > 0, 1, IFF(X.SEG = 'GM', 0, 1)))`;
  const negAll = P.negGmAllWindows;
  const pd = {   // per-day divisors (5.2)
    LW: 'X.LW_DAYS', MTD: 'X.MTD_DAYS', L30: `LEAST(${Number(W.L30.days) || 30}, X.STORE_AGE)`,
    LM: W.LM.divisor === LM_MNTH ? `LEAST(${LM_MAX_DAYS}, X.MNTH_DAYS)` : lit(W.LM.divisor),
  };
  /* rate chain RATE_1..5 as nested expressions (each month chains off the previous) */
  const rateExpr = [];
  rateExpr[0] = 'Y.RATE_0';
  for (let i = 1; i < M.length; i++) rateExpr[i] = `(GREATEST(${rateExpr[i - 1]} * Y.IDX_${i}, 0) * Y.LISTED_${i})`;

  const winCols = k => {
    const pq = `COALESCE(Y.${k}_Q / NULLIF(${pd[k].replace(/X\./g, 'Y.')}, 0), 0)`;
    const pv = `COALESCE(Y.${k}_V / NULLIF(${pd[k].replace(/X\./g, 'Y.')}, 0), 0)`;
    return { pq, pv };
  };
  const winSel = ['LW', 'MTD', 'L30', 'LM'].map(k => {
    const { pq, pv } = winCols(k);
    const neg = negAll || k === 'MTD' || k === 'LM';
    return `Y.${k}_V AS ${k}_SALE_V, Y.${k}_Q AS ${k}_SALE_Q, Y.${k}_GM AS ${k}_GM_V,
      ${pv} AS ${k}_PD_V, ${pq} AS ${k}_PD_Q,
      ${rev(pq, `Y.${k}_V`, `Y.${k}_GM`, neg)} AS ${k}_REV_Q,
      COALESCE(Y.${k}_GM / NULLIF(Y.${k}_V, 0), 0) AS ${k}_GM_PCT,
      Y.FIX AS ${k}_FIX, Y.FIX * Y.APF AS ${k}_AREA,
      COALESCE((${pv}) / NULLIF(Y.FIX * Y.APF, 0), 0) AS ${k}_PSF`;
  }).join(',\n    ');

  const cols = outCols(M.length).filter(c => !c.trf).map(c => qid(c.n)).join(', ');
  return `
INSERT INTO ${T_OUT} (${cols})
WITH PRD AS (
  SELECT * FROM ${T_PROD} QUALIFY ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(MAJ_CAT)) ORDER BY SSN) = 1
), ART AS (
  /* MIS product master -> gen-art x colour, kept only for an AKS-master category */
  SELECT m.ARTICLE_NUMBER AS AN, m.GEN_ARTICLE_NUMBER AS GEN,
         COALESCE(NULLIF(TRIM(m.NEW_COLOR_CODE), ''), NULLIF(TRIM(m.COLOR_CODE), ''), NULLIF(TRIM(m.COLOR), ''), 'NA') AS CLR,
         p.MAJ_CAT, m.GEN_ARTICLE_DESC, TRY_TO_DOUBLE(m.MRP) AS MRP, m.MERCHANDISE_CATEGORY_CODE AS MC_CODE,
         TO_VARCHAR(m.MERGE_VENDOR_CODE) AS M_VND_CD, m.MERGE_VENDOR_NAME AS M_VND_NM, m.RANGE_SEGMENT, m.M_MACRO_MVGR
  FROM ${T_PM} m
  LEFT JOIN ${T_ALIAS} al ON al.SRC_MAJ_CAT = TRIM(m.MAJOR_CATEGORY_DESCRIPTION)
  JOIN PRD p ON UPPER(TRIM(p.MAJ_CAT)) = UPPER(COALESCE(al.MAJ_CAT, TRIM(m.MAJOR_CATEGORY_DESCRIPTION)))
  WHERE NULLIF(TRIM(m.GEN_ARTICLE_NUMBER), '') IS NOT NULL
), SL AS (
  SELECT s.ST_CD, a.GEN, a.CLR,
      ${winAgg}
  FROM ${T_SALE} s JOIN ART a ON a.AN = TO_VARCHAR(s.ARTICLE_NUMBER)
  WHERE s.DT BETWEEN '${fr.scanFrom}' AND '${runDate}'
  GROUP BY 1, 2, 3
), SK AS (
  SELECT k.ST_CD, a.GEN, a.CLR,
      ${stkCols},
      SUM(IFF(k.KPI = '0001', k.STOCK_V, 0)) AS STK_0001_V,
      SUM(IFF(k.KPI IN (${inList(OPEN_STK_LOCS)}), k.STOCK_Q, 0)) AS OP_STK_Q
  FROM ${T_STK} k JOIN ART a ON a.AN = TO_VARCHAR(k.ARTICLE_NUMBER)
  WHERE k.DT = ${stockDate ? `'${stockDate}'::DATE` : 'NULL'} AND k.KPI IN (${inList(allTags.length ? allTags : ['0001'])})
  GROUP BY 1, 2, 3
), KEYS AS (
  /* the template's row set: a sale in any window (measured on the 11-Oct-2026 MENS file: all 9.3 L rows
     have one, none is stock-only) — stock rides along on those rows, it does not add rows */
  SELECT ST_CD, GEN, CLR FROM SL
  WHERE LW_Q <> 0 OR MTD_Q <> 0 OR L30_Q <> 0 OR LM_Q <> 0
     OR LW_V <> 0 OR MTD_V <> 0 OR L30_V <> 0 OR LM_V <> 0
), ATTR AS (
  SELECT GEN, CLR, MAX(MAJ_CAT) AS MAJ_CAT, MODE(TRIM(SPLIT_PART(GEN_ARTICLE_DESC, ',', 1))) AS GEN_ART_DESC /* MIS appends ", size, colour" per SKU */, MAX(MRP) AS MRP,
         MAX(MC_CODE) AS MC_CODE, MAX(M_VND_CD) AS M_VND_CD, MAX(M_VND_NM) AS M_VND_NM,
         MAX(RANGE_SEGMENT) AS RNG_SEG, MAX(M_MACRO_MVGR) AS MVGR
  FROM ART GROUP BY 1, 2
), BG AS (
  SELECT ST_CD, MAJ_CAT, ${bgtCols} FROM ${B.out} WHERE ${bgtWhere} GROUP BY 1, 2
), MD AS (
  SELECT ST_CD, MAJCAT AS MAJ_CAT, ${dispCols} FROM ${T_DISP}
  WHERE UPPER(MONTH_YEAR) IN (${fr.months.map(m => `'${m.label}'`).join(', ')}) GROUP BY 1, 2
), DWC AS (
  SELECT ST_CD, MAJ_CAT,
         AVG(IFF(CAL_DATE BETWEEN '${W.LW.frm}' AND '${W.LW.to}', SUBDIV_SSN_CONTRI, NULL)) AS LW_C,
         AVG(IFF(CAL_DATE > '${runDate}'::DATE AND CAL_DATE <= '${fr.eom}'::DATE, SUBDIV_SSN_CONTRI, NULL)) AS REM_C
  FROM ${T_DWC} WHERE CAL_DATE BETWEEN '${W.LW.frm}' AND '${fr.eom}' GROUP BY 1, 2
)${lwCtes ? `, ${lwCtes}` : ''}, X0 AS (
  SELECT k.ST_CD, s.ST_NM, s.OP_DATE, s.STATE,
         IFF(s.STATUS = 'NEW' AND ${P.new2Days} > 0 AND s.OP_DATE IS NOT NULL
             AND DATEDIFF(DAY, s.OP_DATE, '${runDate}'::DATE) < ${P.new2Days}, 'NEW-2', s.STATUS) AS STAT,
         /* REV STS — Auto Sale's rule (autoSaleNew.js revStsExpr), whatever the master status */
         CASE ${P.revStsDays > 0 ? `WHEN s.OP_DATE > DATEADD(DAY, -${P.revStsDays}, '${runDate}'::DATE) AND s.OP_DATE <= '${runDate}'::DATE THEN 'NEW-2'` : ''}
              ELSE COALESCE(NULLIF(UPPER(s.STATUS), ''), 'OLD') END AS REV_STS,
         COALESCE(s.OP_DATE, '1900-01-01'::DATE) AS OP,
         p.SEG, p."DIV" AS "DIV", p.SUB_DIV, a.MC_CODE, a.MAJ_CAT, k.GEN AS GEN_ART_NUMBER, a.GEN_ART_DESC, k.CLR,
         a.MRP, a.M_VND_CD, a.M_VND_NM, a.RNG_SEG, a.MVGR, p.SSN,
         COALESCE(NULLIF(TRY_TO_DOUBLE(TO_VARCHAR(s.APF)), 0), ${lit(P.defaultApf)}) AS APF,
         COALESCE(p.DENSITY_7FT, 0) AS AVG_DEN, COALESCE(p.ACC_DENSITY, 0) AS ACC_DEN,
         ${['LW', 'MTD', 'L30', 'LM'].map(w => `COALESCE(sl.${w}_V, 0) AS ${w}_V, COALESCE(sl.${w}_Q, 0) AS ${w}_Q, COALESCE(sl.${w}_GM, 0) AS ${w}_GM`).join(',\n         ')},
         ${STOCK_COLS.map(([c]) => `COALESCE(sk.${c}, 0) AS ${c}`).join(', ')}, COALESCE(sk.STK_0001_V, 0) AS STK_0001_V,
         COALESCE(sk.OP_STK_Q, 0) AS OP_STK_Q,
         ${M.map(i => `COALESCE(bg.B${i}, 0) AS B${i}, md.MD${i}`).join(', ')},
         ${SG ? 'NULL' : 'go.LW_VS_REM'} AS GR_OVR,
         ${lwCtes ? 'lwr.REM_C' : 'NULL'} AS GR_FIN,
         ${P.growthSource === 'dwc' ? 'dw.REM_C / NULLIF(dw.LW_C, 0)' : 'NULL'} AS GR_DWC
  FROM KEYS k
  JOIN ${T_STORE_OP} s ON s.ST_CD = k.ST_CD
  JOIN ATTR a ON a.GEN = k.GEN AND a.CLR = k.CLR
  JOIN PRD p ON p.MAJ_CAT = a.MAJ_CAT
  LEFT JOIN SL sl ON sl.ST_CD = k.ST_CD AND sl.GEN = k.GEN AND sl.CLR = k.CLR
  LEFT JOIN SK sk ON sk.ST_CD = k.ST_CD AND sk.GEN = k.GEN AND sk.CLR = k.CLR
  LEFT JOIN BG bg ON bg.ST_CD = k.ST_CD AND bg.MAJ_CAT = a.MAJ_CAT
  LEFT JOIN MD md ON md.ST_CD = k.ST_CD AND md.MAJ_CAT = a.MAJ_CAT
  LEFT JOIN DWC dw ON dw.ST_CD = k.ST_CD AND dw.MAJ_CAT = a.MAJ_CAT
  ${lwCtes ? 'LEFT JOIN LWR lwr ON lwr.ST_CD = k.ST_CD AND lwr.MAJ_CAT = a.MAJ_CAT' : ''}
  LEFT JOIN ${T_GROWTH} go ON go.ST_CD = k.ST_CD AND UPPER(go.SUB_DIV) = UPPER(p.SUB_DIV) AND go.SSN = p.SSN
  ${scopeW.length ? `WHERE ${scopeW.join(' AND ')}` : ''}
), X AS (
  SELECT X0.*,
    GREATEST(DATEDIFF(DAY, X0.OP, ${ageExpr}), 0) AS STORE_AGE,
    /* window length, or fewer days when the store opened inside the window (default windows: MTD = the
       run-date day, LW = 7 — the template's E and F) */
    LEAST(${Number(W.MTD.days) || Number(runDate.slice(8, 10))}, GREATEST(DATEDIFF(DAY, X0.OP, '${W.MTD.to}'::DATE) + 1, 0)) AS MTD_DAYS,
    GREATEST(IFF(DATEDIFF(DAY, X0.OP, '${W.LW.to}'::DATE) >= ${Number(W.LW.days) || 7}, ${Number(W.LW.days) || 7}, DATEDIFF(DAY, X0.OP, '${W.LW.to}'::DATE) + 1), 0) AS LW_DAYS,
    GREATEST(DATEDIFF(DAY, GREATEST('${runDate}'::DATE, X0.OP), '${fr.eom}'::DATE), 0) AS REM_DAYS,
    COALESCE(X0.GR_OVR, X0.GR_FIN, X0.GR_DWC, 1) AS LW_VS_REM,
    IFF(X0.GR_OVR IS NOT NULL, 'UPLOAD', IFF(X0.GR_FIN IS NOT NULL, 'FINAL_LW', IFF(X0.GR_DWC IS NOT NULL, 'DWC', 'DEFAULT'))) AS GROWTH_SRC,
    COALESCE(X0.STK_0001_Q / NULLIF(X0.AVG_DEN, 0), 0) AS FIX,
    ${M.map(i => `IFF(X0.SEG = 'GM', IFF(COALESCE(X0.MD${i}, 0) > 0, 1, 0), IFF(X0.B${i} > 0, 1, 0)) AS LISTED_${i}`).join(',\n    ')}
  FROM X0
), Y AS (
  SELECT X.*, X.MTD_DAYS + X.REM_DAYS AS MNTH_DAYS,
    ${ssnFloorCase} AS SSN_FLOOR,${M.slice(1).map(i => `\n    ${idx(i)} AS IDX_${i},`).join('')}
    ${rev(`COALESCE(X.LW_Q / NULLIF(X.LW_DAYS, 0), 0)`, 'X.LW_V', 'X.LW_GM', negAll)} AS REVLW,
    ${rev(`COALESCE(X.MTD_Q / NULLIF(X.MTD_DAYS, 0), 0)`, 'X.MTD_V', 'X.MTD_GM', true)} AS REVMTD,
    ${rev(`COALESCE(X.L30_Q / NULLIF(LEAST(${Number(W.L30.days) || 30}, X.STORE_AGE), 0), 0)`, 'X.L30_V', 'X.L30_GM', negAll)} AS REVL30,
    ${capC} AS CAP_C, ${capF} AS CAP_F,
    ${M.map(i => `${gate(i)} AS GATE_${i}`).join(', ')}
  FROM X
), Y1 AS (
  SELECT Y.*,
    GREATEST(Y.REVLW * IFF(Y.REV_STS = 'NEW-2', ${new2Fac}, 1) * ${lwOn ? `IFF(${lwOn}, GREATEST(Y.SSN_FLOOR, Y.LW_VS_REM), 1)` : 'GREATEST(Y.SSN_FLOOR, Y.LW_VS_REM)'},
             GREATEST(Y.REVL30 * ${lit(P.l30Share)}, 0) * IFF(Y.REVLW > 0, 0, 1), 0) AS FD
  FROM Y
), Y2 AS (
  SELECT Y1.*, GREATEST(GREATEST(Y1.MTD_Q, 0) + Y1.FD * ${fr.calRem}, 0) / ${fr.months[0].days} AS RATE_0 FROM Y1
), Z AS (
  SELECT Y.*${M.slice(1).map(i => `, ${rateExpr[i]} AS R${i}`).join('')} FROM Y2 Y
), F AS (
  SELECT Z.*,
    LEAST(GREATEST(Z.REVLW, Z.REVL30) * Z.CAP_C, Z.FD) AS FR0${M.slice(1).map(i => `,
    LEAST(GREATEST(Z.REVLW, Z.REVMTD) * Z.CAP_F, Z.R${i}) AS FR${i}`).join('')}
  FROM Z
), Q AS (
  SELECT F.*, F.FR0 * F.REM_DAYS * F.GATE_0 AS REMQ FROM F
)
SELECT ${runId}, Y.ST_CD, Y.ST_NM, Y.OP_DATE, Y.STORE_AGE, Y.MTD_DAYS, Y.LW_DAYS, Y.REM_DAYS, Y.MNTH_DAYS, Y.STAT, Y.REV_STS, Y.STATE,
    Y.SEG, Y."DIV", Y.SUB_DIV, Y.MC_CODE, Y.MAJ_CAT, Y.GEN_ART_NUMBER, Y.GEN_ART_DESC, Y.CLR, Y.MRP, Y.M_VND_CD, Y.M_VND_NM,
    Y.RNG_SEG, Y.MVGR, Y.SSN,
    Y.APF, Y.AVG_DEN, COALESCE(Y.APF / NULLIF(Y.AVG_DEN, 0), 0),
    ${M.map(i => `Y.LISTED_${i}`).join(', ')},
    Y.ACC_DEN, ${lit(P.accPct)},
    Y.STK_0001_V,
    ${['LW', 'MTD', 'L30', 'LM'].map(k => WIN_MEASURES.map(([m]) => (POST_MEASURES.has(m) ? '0' : `Y.${k}_${m}`)).join(', ')).join(',\n    ')},
    Y.LW_VS_REM, Y.GROWTH_SRC, Y.SSN_FLOOR,${M.slice(1).map(i => ` Y.IDX_${i},`).join('')}
    ${M.map(i => `Y.B${i}`).join(', ')},
    ${M.map(i => `Y.ACC_DEN * ${lit(P.accPct)} * Y.LISTED_${i}`).join(', ')},
    Y.FD, Y.RATE_0,${M.slice(1).map(i => ` Y.R${i},`).join('')}
    ${M.map(i => `Y.FR${i}`).join(', ')},
    Y.REMQ,
    GREATEST(Y.MTD_Q, 0) + Y.REMQ * Y.GATE_0,${M.slice(1).map(i => ` Y.FR${i} * ${i === 5 && P.m5UsesRemDays ? 'Y.REM_DAYS' : fr.months[i].days} * Y.GATE_${i},`).join('')}
    ${M.map(i => `COALESCE(Y.MD${i}, 0)`).join(', ')},
    ${STOCK_COLS.map(([c]) => `Y.${c}`).join(', ')},
    GREATEST(${STOCK_COLS.map(([c]) => `Y.${c}`).join(' + ')}, 0),
    Y.OP_STK_Q
FROM (
  SELECT Y.*,
    ${winSel}
  FROM Q Y
) Y`;
}

/* store PSF (<W>_ST_PSF), ACH% and AUTO_FIX need the whole store: one UPDATE after the insert.
   Review 10-Nov-2026: the PSF is over the STORE (was store x SEG); AUTO_FIX = FIX x ACH%. */
function psfSql(runId, P) {
  const ach = w => `COALESCE(t.${w.k}_PSF / NULLIF(GREATEST(${lit(P.minPsf)}, COALESCE(u.${w.k}_F, 0)), 0), 0)`;
  const sets = WINDOWS.map(w => `${wm(w.k, 'PSF_FLR')} = u.${w.k}_F, ${w.k}_ACH_PCT = ${ach(w)},
      ${w.k}_AUTO_FIX = COALESCE(t.${w.k}_FIX, 0) * ${ach(w)}`).join(',\n      ');
  const sums = WINDOWS.map(w => `COALESCE(SUM(${w.k}_PD_V) / NULLIF(SUM(${w.k}_AREA), 0), 0) AS ${w.k}_F`).join(', ');
  return `UPDATE ${T_OUT} t SET
      ${sets}
    FROM (SELECT ST_CD, ${sums} FROM ${T_OUT} WHERE RUN_ID = ${runId} GROUP BY 1) u
    WHERE t.RUN_ID = ${runId} AND t.ST_CD = u.ST_CD`;
}

/* ── jobs ── */
const jobs = new Map();
const evict = id => setTimeout(() => jobs.delete(id), 60 * 60 * 1000).unref?.();

const TOTALS_SQL = (runId, n) => `SELECT COUNT(*) AS ROWS_N, ${range(n).map(i => `SUM(AUTO_Q_${i}) AS AUTO_Q_${i}, SUM(DISP_Q_${i}) AS DISP_Q_${i}, SUM(TRF_IN_QTY_${i}) AS TRF_IN_QTY_${i}`).join(', ')}, SUM(OP_STK_Q) AS OP_STK_Q,
    SUM(AUTO_REM_Q) AS AUTO_REM_Q, SUM(STK_TTL_Q) AS STK_TTL_Q, SUM(MTD_SALE_Q) AS MTD_SALE_Q, SUM(LW_SALE_Q) AS LW_SALE_Q,
    COUNT(DISTINCT ST_CD) AS STORES, COUNT(DISTINCT GEN_ART_NUMBER) AS GEN_ARTS, COUNT(DISTINCT MAJ_CAT) AS CATS
  FROM ${T_OUT} WHERE RUN_ID = ${runId}`;

/* BRD 7.1 data checks: warn, never block (the row is simply left out, or zero) */
async function dataChecks(runDate, stockDate, fr) {
  const r = await sf.queryOne(`SELECT
     (SELECT COUNT(DISTINCT s.ST_CD) FROM ${T_SALE} s WHERE s.DT BETWEEN '${fr.windows.L30.frm}' AND '${runDate}'
        AND s.ST_CD NOT IN (SELECT ST_CD FROM ${T_STORE})) AS STORES_NOT_IN_MASTER,
     (SELECT COUNT(*) FROM ${T_STK} WHERE DT = ${stockDate ? `'${stockDate}'::DATE` : 'NULL'} AND KPI = '0001' AND STOCK_Q < 0) AS NEG_STOCK_ROWS,
     (SELECT COUNT(DISTINCT ST_CD) FROM ${T_SALE} WHERE DT = '${runDate}'::DATE) AS STORES_ON_RUN_DATE`);
  return r || {};
}

/* Generate: validate, log the run as RUNNING, answer, and compute in the background. Returns
   { status, json } — the route sends it; the pipeline (autoPipeline.js) calls it directly and
   waits on AUTO_GENCLR_RUN.STATUS. 409 = another run in progress. */
const fail = (status, json) => ({ status, json });
/* One start at a time (17-Nov-2026): the RUNNING check below only sees a run once its row is written, a few
   seconds in, so quick repeat clicks each started a full run. While a start is being set up, another is refused. */
let starting = false;
async function startCompute(...args) {
  if (starting) return { status: 409, json: { error: 'A run is already starting — wait for it.' } };
  starting = true;
  try { return await startComputeOnce(...args); } finally { starting = false; }
}
async function startComputeOnce(body, by) {
  await ensureTables();
  const running = await sf.queryOne(`SELECT RUN_ID FROM ${T_RUN} WHERE STATUS = 'RUNNING'
      AND STARTED_AT > DATEADD(HOUR, -2, ${NOW_IST}) ORDER BY RUN_ID DESC LIMIT 1`);
  if (running) return fail(409, { error: `A run is already in progress (run ${running.RUN_ID}).` });
  body = body || {};
  if (!isDate(body.runDate)) return fail(400, { error: 'runDate (YYYY-MM-DD) is required.' });
  const runDate = body.runDate;
  if (runDate > istYesterday()) return fail(400, { error: `Run date ${runDate} is today or later — pick ${istYesterday()} or earlier.` });
  let P = body.params ? normParams(body.params) : (await loadParams()).params;
  /* the months the user picked — any of them, any horizon. The chain is computed from M0 to the
     last picked month (each month's rate grows from the one before); only the picked months are
     the run's output: its grid, totals, Saved chips and what can be approved for Live. */
  const m0 = parseMonthLabel(monthLabel(parse(runDate)));
  const offs = [...new Set((Array.isArray(body.months) ? body.months : []).map(m => String(m).toUpperCase()))]
    .map(l => ({ l, d: parseMonthLabel(l) })).filter(x => x.d)
    .map(x => (x.d.getUTCFullYear() - m0.getUTCFullYear()) * 12 + x.d.getUTCMonth() - m0.getUTCMonth());
  if (offs.some(o => o < 0)) return fail(400, { error: `Months before ${monthLabel(m0)} (the run-date month) cannot be planned.` });
  const lastI = offs.length ? Math.max(...offs) : BASE_N - 1;
  if (lastI >= MAX_N) return fail(400, { error: `At most ${MAX_N} months ahead of the run date in one run.` });
  let fr = planFrame(runDate, P, lastI + 1);
  try { fr = applyWindows(fr, runDate, P, body.windows); } catch (e) { return fail(e.status || 400, { error: e.message }); }
  /* Sub-Grid mode: the template constants + the Sub-Grid's LW GR months, Growth / de-growth and Opening stock */
  const subWarn = [];
  if (body.subGrid) {
    P = normParams(DEFAULT_PARAMS);
    P.subGrid = await subGridCfg(body.subGrid, runDate, fr.windows, subWarn);
  }
  const pickSet = new Set(offs.length ? offs : range(lastI + 1));
  const picked = fr.months.filter(m => pickSet.has(m.i));
  if (!picked.length) return fail(400, { error: 'Pick at least one month.' });
  await ensureWidth(fr.months.length);
  let { stockDate } = await feedDates(runDate);
  if (P.subGrid?.stockDate) stockDate = P.subGrid.stockDate;
  const bgt = await resolveBudget(fr.months.map(m => m.label), body.budgetFrom === 'AJAY' ? 'AJAY' : null);
  const sc = body.scope || {};
  const scope = Object.fromEntries(['stores', 'states', 'segments', 'divisions', 'subDivisions', 'categories', 'statuses']
    .map(k => [k, (Array.isArray(sc[k]) ? sc[k] : []).map(v => String(v)).filter(Boolean).slice(0, 2000)]));
  const warnings = [
    ...subWarn,
    ...(P.subGrid?.stockDate ? [] : stockDate ? (stockDate !== runDate ? [`Stock read from ${stockDate} (the newest complete day on or before ${runDate}).`] : [])
      : ['No complete stock day within 15 days of the run date — stock columns stay 0.']),
    ...(() => {
      const none = fr.months.filter(m => !bgt[m.label].session).map(m => m.label);
      return none.length ? [`No ${bsrcOf(body.budgetFrom).label} run carries ${none.join(', ')} — the budget index is 0 there, so non-GM rows plan 0 from the first of them (GM rows plan where there is display).`] : [];
    })(),
  ];
  const runId = Date.now();
  await sf.query(`INSERT INTO ${T_RUN} (RUN_ID, STATUS, RUN_DATE, STOCK_DATE, MONTHS, SCOPE, PARAMS, BGT_SESSIONS, WINDOWS, STARTED_AT, STARTED_BY, NOTE)
     SELECT ${runId}, 'RUNNING', '${runDate}'::DATE, ${stockDate ? `'${stockDate}'::DATE` : 'NULL'}, PARSE_JSON(@m), PARSE_JSON(@sc),
            PARSE_JSON(@p), PARSE_JSON(@b), PARSE_JSON(@w), ${NOW_IST}, @by, @note`,
  { m: JSON.stringify(picked), sc: JSON.stringify(scope), p: JSON.stringify(P), b: JSON.stringify(bgt),
    w: JSON.stringify(fr.windows), by, note: String(body.note || '').slice(0, 500) });

  const jobId = `agc-${runId}`;
  const job = { jobId, runId, phase: 'computing', started: Date.now(), ended: false, ok: null };
  jobs.set(jobId, job);
  const reply = { jobId, runId, runDate, stockDate, months: picked, budget: bgt, warnings };

  (async () => {
    try {
      job.phase = 'checks';
      const checks = await dataChecks(runDate, stockDate, fr).catch(e => ({ error: e.message }));
      job.phase = 'computing';
      await sf.query(buildSql({ runId, runDate, stockDate, P, fr, bgt, scope }), {}, { warehouse: WH, timeout: 2400 });
      job.phase = 'productivity';
      await sf.query(psfSql(runId, P), {}, { warehouse: WH, timeout: 1200 });
      /* Transfer In columns, month by month (autoSaleGenClrTrf.js). A failure here keeps the sale:
         the run is DONE with the error noted, and POST /auto-genclr/runs/:id/transfer-in redoes it. */
      let trfErr = null;
      try { await runTransferIn(runId, fr.months, P, job); } catch (e) { trfErr = `Transfer In columns failed: ${e.message}`; }
      job.phase = 'totals';
      const tot = await sf.queryOne(TOTALS_SQL(runId, fr.months.length), {}, { warehouse: WH, timeout: 600 });
      job.phase = 'pruning';
      /* approved runs are never pruned (Live reads them); of the rest the newest KEEP_RUNS keep their rows */
      await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
          AND RUN_ID NOT IN (SELECT RUN_ID FROM (SELECT RUN_ID FROM ${T_RUN}
            WHERE (STATUS = 'DONE' OR RUN_ID = ${runId}) AND RUN_ID NOT IN (SELECT RUN_ID FROM ${T_APPR})
            ORDER BY RUN_ID DESC LIMIT ${KEEP_RUNS}))`, {}, { warehouse: WH, timeout: 600 });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'DONE', ROWS_SAVED = ${Number(tot?.ROWS_N || 0)},
          TOTALS = PARSE_JSON(@t), CHECKS = PARSE_JSON(@c), COMPLETED_AT = ${NOW_IST}, ERROR_MSG = @e WHERE RUN_ID = ${runId}`,
      { t: JSON.stringify(tot || {}), c: JSON.stringify(checks || {}), e: trfErr ? trfErr.slice(0, 3900) : null });
      Object.assign(job, { phase: 'done', ended: true, ok: true, rows: Number(tot?.ROWS_N || 0), totals: tot, checks,
        trfError: trfErr, elapsedMs: Date.now() - job.started });
    } catch (e) {
      Object.assign(job, { phase: 'failed', ended: true, ok: false, error: e.message });
      await sf.query(`UPDATE ${T_RUN} SET STATUS = 'FAILED', ERROR_MSG = @e, COMPLETED_AT = ${NOW_IST} WHERE RUN_ID = ${runId}`,
        { e: String(e.message).slice(0, 3900) }).catch(() => {});
    } finally { evict(jobId); }
  })();
  return { status: 200, json: reply };
}
router.post('/auto-genclr/compute', P_MANAGE, asyncHandler(async (req, res) => {
  const r = await startCompute(req.body, actor(req));
  res.status(r.status).json(r.json);
}));

/* Transfer In of a run: chain months 0 .. months.length-1 in order (month k opens on k-1's closing).
   `months` = [{ i, first: 'YYYY-MM-01' }] — the whole chain, not just the picked months. Throws. */
async function runTransferIn(runId, months, P, job = {}) {
  const chain = [...months].sort((a, b) => a.i - b.i);
  for (const m of chain) {
    job.phase = `transfer-in ${m.label || m.first}`;
    await sf.query(GTRF.trfMonthSql({ runId, i: m.i, n: chain.length, first: m.first, opStock: P.trfOpStock, T: TRF_T }),
      {}, { warehouse: WH, timeout: 1800 });
  }
}

/* POST /auto-genclr/runs/:runId/transfer-in — (re)work the Transfer In columns of a finished run: a run
   from before they existed, or one whose Transfer In failed. ?opStock= overrides the run's OP STOCK source. */
/* (re)work a DONE run's Transfer In columns; throws { status } on refusal. Used by the route and the pipeline. */
async function rerunTrf(runIdIn, opStock) {
  await ensureTables();
  const err = (status, m) => Object.assign(new Error(m), { status });
  const runId = Number(runIdIn);
  if (!Number.isFinite(runId)) throw err(400, 'Bad runId.');
  const run = await sf.queryOne(`SELECT STATUS, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE, MONTHS, PARAMS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run) throw err(404, `Run ${runId} not found.`);
  if (run.STATUS !== 'DONE') throw err(409, `Run ${runId} is ${run.STATUS} — only a DONE run.`);
  const has = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_OUT} WHERE RUN_ID = ${runId}`);
  if (!Number(has?.N)) throw err(409, `Run ${runId} has no rows (pruned).`);
  const j = v => (typeof v === 'string' ? JSON.parse(v) : v) || {};
  const picked = j(run.MONTHS);
  const n = Math.max(1, ...(Array.isArray(picked) ? picked : []).map((m, k) => Number(m.i ?? k) + 1));
  const P = normParams({ ...j(run.PARAMS), ...(opStock ? { trfOpStock: opStock } : {}) });
  const t0 = Date.now();
  try {
    await runTransferIn(runId, planFrame(run.RUN_DATE, P, n).months, P);
  } catch (e) {
    await sf.query(`UPDATE ${T_RUN} SET ERROR_MSG = @e WHERE RUN_ID = ${runId}`, { e: `Transfer In columns failed: ${e.message}`.slice(0, 3900) }).catch(() => {});
    throw err(500, `Transfer In failed: ${e.message}`);
  }
  const tot = await sf.queryOne(TOTALS_SQL(runId, n), {}, { warehouse: WH, timeout: 600 });
  await sf.query(`UPDATE ${T_RUN} SET TOTALS = PARSE_JSON(@t), ERROR_MSG = IFF(ERROR_MSG ILIKE 'Transfer In columns failed%', NULL, ERROR_MSG)
    WHERE RUN_ID = ${runId}`, { t: JSON.stringify(tot || {}) });
  return { ok: true, runId: String(runId), months: n, opStock: P.trfOpStock, elapsedMs: Date.now() - t0,
    trfIn: Object.fromEntries(range(n).map(i => [i, Number(tot?.[`TRF_IN_QTY_${i}`] || 0)])) };
}
router.post('/auto-genclr/runs/:runId/transfer-in', P_MANAGE, asyncHandler(async (req, res) => {
  try { res.json(await rerunTrf(req.params.runId, req.body?.opStock || req.query.opStock)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));

router.get('/auto-genclr/status/:jobId', P_VIEW, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) return res.json({ ...job, elapsedMs: job.elapsedMs ?? Date.now() - job.started });
  const runId = Number(String(req.params.jobId).replace(/^agc-/, ''));
  const row = Number.isFinite(runId) ? await sf.queryOne(`SELECT STATUS, ROWS_SAVED, ERROR_MSG FROM ${T_RUN} WHERE RUN_ID = ${runId}`) : null;
  if (!row) return res.status(404).json({ error: 'Unknown job.' });
  res.json({ jobId: req.params.jobId, runId, phase: row.STATUS.toLowerCase(), ended: row.STATUS !== 'RUNNING',
    ok: row.STATUS === 'DONE', rows: row.ROWS_SAVED, error: row.ERROR_MSG });
}));

router.get('/auto-genclr/runs', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, STATUS, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE,
      TO_VARCHAR(STOCK_DATE, 'YYYY-MM-DD') AS STOCK_DATE, MONTHS, SCOPE, PARAMS, BGT_SESSIONS, TOTALS, CHECKS, ROWS_SAVED,
      TO_VARCHAR(STARTED_AT, 'YYYY-MM-DD HH24:MI') AS STARTED_AT, TO_VARCHAR(COMPLETED_AT, 'YYYY-MM-DD HH24:MI') AS COMPLETED_AT,
      STARTED_BY, NOTE, ERROR_MSG FROM ${T_RUN}
      WHERE RUN_ID IN (SELECT RUN_ID FROM (SELECT RUN_ID FROM ${T_RUN} ORDER BY RUN_ID DESC LIMIT 40))
         OR RUN_ID IN (SELECT RUN_ID FROM ${T_APPR})
      ORDER BY RUN_ID DESC`);
  const [kept, appr] = await Promise.all([
    sf.query(`SELECT DISTINCT TO_VARCHAR(RUN_ID) AS R FROM ${T_OUT}`),
    sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID, APPROVED_BY, TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT FROM ${T_APPR}`),
  ]);
  const keptSet = new Set(kept.map(r => r.R));
  const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
  res.json({
    runs: rows.map(r => ({ ...r, MONTHS: j(r.MONTHS), SCOPE: j(r.SCOPE), PARAMS: j(r.PARAMS), BGT_SESSIONS: j(r.BGT_SESSIONS),
      TOTALS: j(r.TOTALS), CHECKS: j(r.CHECKS), hasData: keptSet.has(r.RUN_ID),
      approvedMonths: appr.filter(a => a.RUN_ID === r.RUN_ID).map(a => a.MONTH_YEAR) })),
    approval: appr,
  });
}));

router.delete('/auto-genclr/runs/:runId', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const runId = Number(req.params.runId);
  if (!Number.isFinite(runId)) return res.status(400).json({ error: 'Bad runId.' });
  const run = await sf.queryOne(`SELECT STATUS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (run?.STATUS === 'RUNNING') return res.status(409).json({ error: 'This run is still computing.' });
  const used = await sf.query(`SELECT MONTH_YEAR FROM ${T_APPR} WHERE RUN_ID = ${runId}`);
  if (used.length) return res.status(409).json({ error: `Approved for ${used.map(r => r.MONTH_YEAR).join(', ')} — remove the approval first.` });
  await sf.query(`DELETE FROM ${T_OUT} WHERE RUN_ID = ${runId}`, {}, { warehouse: WH, timeout: 600 });
  await sf.query(`DELETE FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  res.json({ ok: true });
}));

/* ══════════════════════════════════════════════════════════════════════════
   RESULT GRID — server-paged, Excel-style column filters (AsnGrid contract)
   ══════════════════════════════════════════════════════════════════════════ */
let GRID_COLS = [];
let GRID_NUM = new Set();
let SUM_COLS = [];
/* ST-GEN_CLR order — the grids and the Raw exports run left to right as the working sheet does, by
   each column's template letter `x`. A month past the sheet's slots sits right after its block's last
   slot; the columns the sheet does not have (STATE, GROWTH_SRC, …) go last, in definition order. */
const colNo = L => [...L].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
function sheetPos(name) {
  const oc = OUT_COLS.find(c => c.n === name);
  if (oc?.x) return colNo(oc.x) * 100 + (Number(MONTH_COL_RE.exec(name)?.[2]) || 0);
  if (oc?.after) return colNo(oc.after) * 100 + 50;   // not in the sheet, shown beside a sheet column
  const m = MONTH_COL_RE.exec(name);
  if (m) {
    const slots = OUT_COLS.filter(c => c.x && MONTH_COL_RE.exec(c.n)?.[1] === m[1]);
    if (slots.length) return colNo(slots[slots.length - 1].x) * 100 + Number(m[2]);
  }
  return null;
}
const bySheet = (names, posOf = sheetPos) => names.map((n, k) => ({ n, k, p: posOf(n) }))
  .sort((a, b) => (a.p ?? 1e9 + a.k) - (b.p ?? 1e9 + b.k)).map(x => x.n);
function refreshGrid() {
  GRID_COLS = bySheet(OUT_NAMES.filter(c => c !== 'RUN_ID'));
  GRID_NUM = new Set(OUT_COLS.filter(c => /^NUMBER/.test(c.t)).map(c => c.n));
  SUM_COLS = OUT_COLS.filter(c => GRID_NUM.has(c.n) && /(_Q|_V|_Q_\d+|_V_\d+|AUTO_REM_Q|STK_.*)$/.test(c.n)
    && !/(_PD_|_PCT|RATE|IDX|DAYS|AGE|ASP|PSF|STR|FIX|AREA|DEN|APF|LISTED|MRP)/.test(c.n)
    || (c.trf && !/DAYS/.test(c.n))).map(c => c.n);
}
const gridExpr = c => (GRID_NUM.has(c) ? `COALESCE(${qid(c)}, 0)` : (c === 'OP_DATE' ? `TO_VARCHAR(${qid(c)}, 'YYYY-MM-DD')` : qid(c)));
const filterKey = c => (GRID_NUM.has(c) ? `TO_VARCHAR(${gridExpr(c)}::FLOAT)` : `TO_VARCHAR(${gridExpr(c)})`);

function gridWhere(q) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR ST_NM ILIKE ${like} OR MAJ_CAT ILIKE ${like} OR GEN_ART_NUMBER ILIKE ${like} OR GEN_ART_DESC ILIKE ${like} OR CLR ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!GRID_COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}

router.get('/auto-genclr/result', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  let where;
  try { where = gridWhere(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const all = req.query.all === 'true';
  const limit = all ? 1000000 : Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const dir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = GRID_COLS.includes(req.query.sort) ? `${gridExpr(req.query.sort)} ${dir} NULLS LAST` : 'ST_CD, MAJ_CAT, GEN_ART_NUMBER, CLR';
  const [rows, tot] = await Promise.all([
    sf.query(`SELECT ${GRID_COLS.map(c => `${gridExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}
      ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N, ${SUM_COLS.map(c => `SUM(${qid(c)}) AS ${qid(c)}`).join(', ')} FROM ${T_OUT} ${where}`),
  ]);
  const { N, ...totals } = tot || {};
  res.json({ data: rows, total: Number(N || 0), page, limit, columns: GRID_COLS, totals });
}));

router.get('/auto-genclr/result/distinct', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const col = req.query.col;
  if (!GRID_COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = gridWhere({ ...req.query, filters: null, search: null }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(req.query.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${T_OUT} ${where}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}));

/* O3 — summary by Store / MAJ_CAT / DIV / SEG, by month (qty in units; the page shows thousands) */
const SUM_LEVELS = { store: ['ST_CD', 'ST_NM'], majcat: ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'], div: ['SEG', 'DIV'], seg: ['SEG'] };
router.get('/auto-genclr/summary', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const lvl = SUM_LEVELS[req.query.level] ? req.query.level : 'seg';
  let where;
  try { where = gridWhere(req.query); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const keys = SUM_LEVELS[lvl];
  const rows = await sf.query(`SELECT ${keys.map(qid).join(', ')}, COUNT(*) AS ROWS_N,
      ${M.map(i => `SUM(AUTO_Q_${i}) AS AUTO_Q_${i}, SUM(DISP_Q_${i}) AS DISP_Q_${i}`).join(', ')},
      SUM(AUTO_REM_Q) AS AUTO_REM_Q, SUM(MTD_SALE_Q) AS MTD_SALE_Q, SUM(LW_SALE_Q) AS LW_SALE_Q, SUM(STK_TTL_Q) AS STK_TTL_Q
    FROM ${T_OUT} ${where} GROUP BY ${keys.map(qid).join(', ')} ORDER BY ${keys.map(qid).join(', ')} LIMIT 5000`, {}, { timeout: 600 });
  res.json({ level: lvl, keys, rows });
}));

/* scope pickers — the two AKS masters themselves (a picker IS the master), under this page's own
   permission rather than the Sale Plan's /master-lists */
router.get('/auto-genclr/lists', P_VIEW, asyncHandler(async (req, res) => {
  const [stores, prod] = await Promise.all([
    sf.query(`SELECT ST_CD, COALESCE(ST_NM, '') AS ST_NM, COALESCE(STATE, '') AS STATE FROM ${T_STORE} ORDER BY ST_CD`),
    sf.query(`SELECT DISTINCT SEG, "DIV" AS "DIV", SUB_DIV, MAJ_CAT FROM ${T_PROD} WHERE NULLIF(MAJ_CAT, '') IS NOT NULL`),
  ]);
  const uniq = k => [...new Set(prod.map(r => r[k]).filter(Boolean))].sort();
  res.json({
    storeDetails: stores, states: [...new Set(stores.map(r => r.STATE).filter(Boolean))].sort(),
    segments: uniq('SEG'), divisions: uniq('DIV'), subDivisions: uniq('SUB_DIV'), categories: uniq('MAJ_CAT'),
  });
}));

/* the column dictionary — the Info tab and the grid headers read it */
router.get('/auto-genclr/columns', P_VIEW, (req, res) => {
  res.json({ columns: OUT_COLS.filter(c => c.n !== 'RUN_ID').map(c => ({ name: c.n, type: c.t, excel: c.x || null, group: c.g || null, month: c.mi ?? null })),
    defaults: normParams(DEFAULT_PARAMS) });
});

/* ══════════════════════════════════════════════════════════════════════════
   APPROVAL — which run is the plan for a month (Month Plan Saved's Approve strip)
   ══════════════════════════════════════════════════════════════════════════ */
const monthRe = /^[A-Z]{3}-\d{4}$/;
const cleanMonths = arr => [...new Set((Array.isArray(arr) ? arr : []).map(m => String(m).toUpperCase().trim()))].filter(m => monthRe.test(m));
const mList = months => months.map(m => `'${m}'`).join(', ');

/* POST { runId, months[], note } — approve months of ONE run; a month approved from another
   run moves to this one (logged with the run it replaced). Refused unless the run is DONE,
   still holds its rows and plans every month named. */
/* approve months of one run; throws { status: 400 } on refusal. Used by the route and the pipeline. */
async function approveMonths(runIdIn, monthsIn, noteIn, by) {
  await ensureTables();
  const bad = m => Object.assign(new Error(m), { status: 400 });
  const runId = Number(runIdIn);
  const months = cleanMonths(monthsIn);
  const note = String(noteIn || '').slice(0, 500);
  if (!Number.isFinite(runId) || !months.length) throw bad('runId and months are required.');
  const run = await sf.queryOne(`SELECT STATUS, MONTHS FROM ${T_RUN} WHERE RUN_ID = ${runId}`);
  if (!run || run.STATUS !== 'DONE') throw bad('Only a finished run can be approved.');
  const has = await sf.queryOne(`SELECT COUNT(*) AS N FROM (SELECT 1 FROM ${T_OUT} WHERE RUN_ID = ${runId} LIMIT 1)`);
  if (!Number(has?.N)) throw bad('This run no longer holds rows — generate it again.');
  const runMonths = (typeof run.MONTHS === 'string' ? JSON.parse(run.MONTHS) : run.MONTHS || []).map(m => String(m.label).toUpperCase());
  const missing = months.filter(m => !runMonths.includes(m));
  if (missing.length) throw bad(`This run does not plan ${missing.join(', ')}.`);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${mList(months)})`);
  const prevBy = Object.fromEntries(prev.map(r => [r.MONTH_YEAR, r.RUN_ID]));
  await sf.query(`MERGE INTO ${T_APPR} t
    USING (SELECT VALUE::STRING AS MONTH_YEAR FROM TABLE(FLATTEN(PARSE_JSON(@m)))) s ON t.MONTH_YEAR = s.MONTH_YEAR
    WHEN MATCHED THEN UPDATE SET t.RUN_ID = ${runId}, t.NOTE = @note, t.APPROVED_BY = @by, t.APPROVED_AT = ${NOW_IST}
    WHEN NOT MATCHED THEN INSERT (MONTH_YEAR, RUN_ID, NOTE, APPROVED_BY, APPROVED_AT) VALUES (s.MONTH_YEAR, ${runId}, @note, @by, ${NOW_IST})`,
  { m: JSON.stringify(months), note, by });
  for (const m of months) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, NOTE, BY_USER, AT)
      SELECT 'APPROVE', @m, ${runId}, ${prevBy[m] != null ? Number(prevBy[m]) : 'NULL'}, @note, @by, ${NOW_IST}`, { m, note, by });
  }
  republishMisViews('auto-genclr');
  return { ok: true, runId: String(runId), months, replaced: prev.filter(r => Number(r.RUN_ID) !== runId).map(r => r.MONTH_YEAR) };
}
router.post('/auto-genclr/approval', P_MANAGE, asyncHandler(async (req, res) => {
  try { res.json(await approveMonths(req.body?.runId, req.body?.months, req.body?.note, actor(req))); }
  catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }); }
}));

/* DELETE { months[] } — the month goes back to "not approved" (Live drops it) */
router.delete('/auto-genclr/approval', P_MANAGE, asyncHandler(async (req, res) => {
  await ensureTables();
  const months = cleanMonths(req.body?.months);
  if (!months.length) return res.status(400).json({ error: 'months are required.' });
  const by = actor(req);
  const prev = await sf.query(`SELECT MONTH_YEAR, RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${mList(months)})`);
  await sf.query(`DELETE FROM ${T_APPR} WHERE MONTH_YEAR IN (${mList(months)})`);
  for (const r of prev) {
    await sf.query(`INSERT INTO ${T_APPR_LOG} (ACTION, MONTH_YEAR, RUN_ID, PREV_RUN_ID, BY_USER, AT)
      SELECT 'UNAPPROVE', @m, NULL, ${Number(r.RUN_ID)}, @by, ${NOW_IST}`, { m: r.MONTH_YEAR, by });
  }
  if (prev.length) republishMisViews('auto-genclr');
  res.json({ ok: true, removed: prev.length });
}));

router.get('/auto-genclr/approval-log', P_VIEW, asyncHandler(async (req, res) => {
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

/* ══════════════════════════════════════════════════════════════════════════
   MONTH GRID (Saved: one run x one month) and LIVE (approved months) — the long form
   ══════════════════════════════════════════════════════════════════════════ */
/* the long columns in sheet order too: a month column sits where its M0 slot does in the sheet,
   the row's own keys (run date, month) first */
const LONG_AT = { LISTED_FLAG: 'LISTED_0', BGT_V: 'BGT_V_0', BGT_INDEX: 'IDX_1', BASE_RATE: 'BASE_RATE_REM', AVG_RATE: 'RATE_0',
  FINAL_RATE: 'FINAL_RATE_0', AUTO_SALE_REM_QTY: 'AUTO_REM_Q', AUTO_SALE_QTY: 'AUTO_Q_0', DISP_QTY: 'DISP_Q_0',
  MAJ_DISP_QTY: 'MAJ_DISP_0', STORE_STK_QTY: 'STK_TTL_Q' };
const LONG_FIRST = ['RUN_DATE', 'MONTH_YEAR', 'MONTH_NO'];
/* the sequence of the reviewed raw sheet (TEMPLATE FOR RAW EXCEL REVIEW GEN AUTO SALE, 10-Nov-2026);
   columns it does not name (opening stock, Transfer In) follow in sheet order */
const WIN_SEQ = ['FIX', 'SALE_V', 'SALE_Q', 'PD_V', 'PD_Q', 'REV_Q', 'GM_V', 'GM_PCT', 'AREA', 'PSF', 'PSF_FLR', 'ACH_PCT', 'AUTO_FIX'];
const LONG_SEQ = ['RUN_DATE', 'MONTH_YEAR', 'MONTH_NO', 'ST_CD', 'ST_NM', 'STATE', 'OP_DATE', 'STORE_AGE', 'MTD_DAYS', 'LW_DAYS',
  'REM_DAYS', 'MNTH_DAYS', 'STAT', 'REV_STS', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'GEN_ART_NUMBER', 'MC_CODE', 'GEN_ART_DESC', 'CLR',
  'MRP', 'M_VND_CD', 'M_VND_NM', 'RNG_SEG', 'MVGR', 'SSN', 'APF', 'AVG_DEN', 'PER_PC_AREA', 'LISTED_FLAG', 'ACC_DEN', 'ACC_PCT',
  'STK_0001_V', 'STK_0001_Q', ...WINDOWS.flatMap(w => WIN_SEQ.map(m => wm(w.k, m))),
  'LW_VS_REM', 'BGT_INDEX', 'BGT_V', 'DISP_QTY', 'BASE_RATE', 'AVG_RATE', 'FINAL_RATE', 'AUTO_SALE_REM_QTY', 'AUTO_SALE_QTY',
  'MAJ_DISP_QTY', ...STOCK_COLS.map(([c]) => c).filter(c => c !== 'STK_0001_Q'), 'STORE_STK_QTY',
  'GROWTH_SRC', 'SSN_FLOOR', 'PREV_AVG_RATE', 'BGT_V_PREV'];
const L_COLS = (() => {
  const all = LONG_COLS.map(c => c.n).filter(c => c !== 'RUN_ID');
  const rest = bySheet(all.filter(c => !LONG_SEQ.includes(c)),
    n => (LONG_FIRST.includes(n) ? LONG_FIRST.indexOf(n) - 10 : sheetPos(LONG_AT[n] || n)));
  return [...LONG_SEQ.filter(c => all.includes(c)), ...rest];
})();
const L_NUM = new Set(LONG_COLS.filter(c => /^NUMBER/.test(c.t)).map(c => c.n));
const lExpr = c => (L_NUM.has(c) && c !== 'BGT_INDEX' && c !== 'AUTO_SALE_REM_QTY' ? `COALESCE(${qid(c)}, 0)`
  : (c === 'RUN_DATE' ? `TO_VARCHAR(${qid(c)}, 'YYYY-MM-DD')` : qid(c)));
const lKey = c => (L_NUM.has(c) ? `TO_VARCHAR(${lExpr(c)}::FLOAT)` : `TO_VARCHAR(${lExpr(c)})`);
const L_SUMS = ['AUTO_SALE_QTY', 'AUTO_SALE_REM_QTY', 'DISP_QTY', 'MAJ_DISP_QTY', 'BGT_V', 'MTD_SALE_Q', 'LW_SALE_Q', 'STORE_STK_QTY', 'LISTED_FLAG',
  ...GTRF.TRF_NAMES.filter(c => !/DAYS/.test(c))];

async function livePairs(q) {
  const ms = cleanMonths(String(q.months || q.month || '').split(','));
  if (!ms.length) return [];
  return (await sf.query(`SELECT MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID FROM ${T_APPR} WHERE MONTH_YEAR IN (${mList(ms)})`))
    .map(r => [r.RUN_ID, r.MONTH_YEAR]);
}
function longWhere(q, pairs) {
  const parts = [];
  if (pairs) {
    if (!pairs.length) return 'WHERE FALSE';
    parts.push(`(${pairs.map(([r, m]) => `(RUN_ID = ${Number(r)} AND MONTH_YEAR = '${esc(m, 20)}')`).join(' OR ')})`);
  } else {
    const runId = Number(q.runId);
    /* one month, or a comma list (Auto Sale Sub-Grid's month chips, 02-Nov-2026) */
    const months = cleanMonths(String(q.month || '').split(','));
    if (!Number.isFinite(runId) || !months.length) throw Object.assign(new Error('runId and month are required.'), { status: 400 });
    parts.push(`RUN_ID = ${runId}`, months.length === 1 ? `MONTH_YEAR = '${months[0]}'` : `MONTH_YEAR IN (${mList(months)})`);
  }
  const s = String(q.search || '').trim();
  if (s) {
    const like = `'%${esc(s, 100)}%'`;
    parts.push(`(ST_CD ILIKE ${like} OR ST_NM ILIKE ${like} OR MAJ_CAT ILIKE ${like} OR GEN_ART_NUMBER ILIKE ${like} OR GEN_ART_DESC ILIKE ${like} OR CLR ILIKE ${like})`);
  }
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!L_COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${lKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(col)} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}
async function serveLong(q, res, view, pairs, extra = {}) {
  await ensureTables();
  let where;
  try { where = longWhere(q, pairs); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const all = q.all === 'true';
  const limit = all ? 1000000 : Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = L_COLS.includes(q.sort) ? `${lExpr(q.sort)} ${dir} NULLS LAST` : 'MONTH_NO, ST_CD, MAJ_CAT, GEN_ART_NUMBER, CLR';
  const cols = view === V_LIVE ? [...L_COLS, 'APPROVED_BY', 'APPROVED_AT'] : L_COLS;
  const sel = cols.map(c => (c === 'APPROVED_AT' ? 'TO_VARCHAR(APPROVED_AT, \'YYYY-MM-DD HH24:MI\') AS APPROVED_AT'
    : c === 'APPROVED_BY' ? 'APPROVED_BY' : `${lExpr(c)} AS ${qid(c)}`));
  const [rows, tot] = await Promise.all([
    sf.query(`SELECT ${sel.join(', ')} FROM ${view} ${where} ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N, ${L_SUMS.map(c => `SUM(${qid(c)}) AS ${qid(c)}`).join(', ')} FROM ${view} ${where}`, {}, { timeout: 600 }),
  ]);
  const { N, ...totals } = tot || {};
  return res.json({ data: rows, total: Number(N || 0), page, limit, columns: cols, totals, ...extra });
}
async function serveLongDistinct(q, res, view, pairs) {
  await ensureTables();
  const col = q.col;
  if (!L_COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = longWhere({ ...q, filters: null, search: null }, pairs); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(q.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${lKey(col)} AS V FROM ${view} ${where}
      ${s ? `AND ${lKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

/* TABLE VIEW (Auto Sale Saved / Live (Ajay) › Gen-Art × Colour, 20-Nov-2026): a run's rows summed per SEG x DIV x SUB-DIV x MAJ CAT
   (or per store of one MAJ CAT), under the COMPACT VIEW's field names so the Auto Sale Plan (Ajay) Table (AsnFlatTable) shows it:
     window LW = L-7 (LW_* -> L7_*), MTD, L-30 (LM is not shown there); FIX / AREA / AUTO-FIX / ST-PSF / ACH per window as stored;
     AUTO-SALE QTY (TTL) = AUTO_SALE_QTY, REM-AUTO-SALE QTY (TTL) = AUTO_SALE_REM_QTY, per day = / MNTH DAYS, / REM DAYS;
     no BGT-SALE / AUTO-SALE VAL / BGT RXL (this engine plans quantity on a budget SHAPE) - those cells stay empty.
   Values in rupees, as the Ajay agg. The as-of reference (MTD / L-7 / L-30, stock, FIX, AREA) is on every month row: counted once
   (the earliest month in view) unless split=1 (a row per month). */
const GC_W = [['L7', 'LW'], ['MTD', 'MTD'], ['L30', 'L30']];
async function genAgg(q, pairs) {
  const where = longWhere({ runId: q.runId, month: q.month }, pairs);
  const store = q.group_by === 'store';
  if (store && !q.maj_cat) throw Object.assign(new Error('maj_cat is required for the store rows.'), { status: 400 });
  const split = String(q.split || '') === '1';
  const keys = [...(split ? ['MONTH_NO', 'MONTH_YEAR'] : []), ...(store ? ['ST_CD', 'ST_NM', 'STAT'] : ['SEG', '"DIV"', 'SUB_DIV', 'MAJ_CAT'])];
  const m0 = split ? 'TRUE' : 'MONTH_NO = M0';
  const once = (e, as) => `SUM(IFF(${m0}, COALESCE(${e}, 0), 0)) AS ${as}`;
  const sel = [
    ...keys.map(k => `COALESCE(TO_VARCHAR(t.${k}), '') AS ${k}`),
    once('STK_0001_Q', 'STK_0001_Q'), once('LW_FIX', 'INT_FIX'), once('LW_AREA', 'AREA'), once('MTD_AREA', 'MTD_AREA'), once('L30_AREA', 'L30_AREA'),
    ...GC_W.flatMap(([o, g]) => [
      once(`${g}_SALE_Q`, `${o}_Q`), once(`${g}_SALE_V`, `${o}_V`), once(`${g}_GM_V`, `${o}_GM_V`),
      once(`${g}_PD_Q`, `${o}_AVG_Q_PD`), once(`${g}_PD_V`, `${o}_AVG_V_PD`), once(`${g}_REV_Q`, `${o}_REV_PD`), once(`${g}_AUTO_FIX`, `${o}_AUTO_FIX`),
      `SUM(IFF(${g}_ST_PSF IS NULL${split ? '' : ' OR MONTH_NO <> M0'}, 0, ${g}_ST_PSF * COALESCE(${g}_AREA, 0))) AS W_${o}_ST_PSF`,
      `SUM(IFF(${g}_ST_PSF IS NULL${split ? '' : ' OR MONTH_NO <> M0'}, 0, COALESCE(${g}_AREA, 0))) AS N_${o}_ST_PSF`]),
    'SUM(COALESCE(AUTO_SALE_QTY, 0)) AS SALE_Q_RXL_CAP', 'SUM(COALESCE(AUTO_SALE_REM_QTY, 0)) AS TTL_REM_SALE_Q',
    'SUM(COALESCE(AUTO_SALE_QTY, 0) / NULLIF(MNTH_DAYS, 0)) AS AUTO_SALE_Q_PD', 'SUM(COALESCE(AUTO_SALE_REM_QTY, 0) / NULLIF(REM_DAYS, 0)) AS FINAL_REM_AVG_Q',
    'SUM(COALESCE(DISP_QTY, 0)) AS DISP_QTY', 'SUM(COALESCE(OP_STOCK, 0)) AS OP_STOCK', 'SUM(COALESCE(TRF_IN_QTY, 0)) AS TRF_IN_QTY', 'SUM(COALESCE(MBQ, 0)) AS MBQ',
    'SUM(COALESCE(NET_CL_STOCK, 0)) AS NET_CL_STOCK', 'SUM(COALESCE(EXCESS, 0)) AS EXCESS', 'SUM(COALESCE(SHORT, 0)) AS SHORT',
    `SUM(IFF(LW_VS_REM IS NULL${split ? '' : ' OR MONTH_NO <> M0'}, 0, LW_VS_REM * COALESCE(LW_SALE_V, 0))) AS W_LW_VS_REM`,
    `SUM(IFF(LW_VS_REM IS NULL${split ? '' : ' OR MONTH_NO <> M0'}, 0, COALESCE(LW_SALE_V, 0))) AS N_LW_VS_REM`,
    /* ASP = the L-7 sale value / qty (the engine keeps MRP, not an ASP) */
    `SUM(IFF(${m0}, COALESCE(LW_SALE_V, 0), 0)) / NULLIF(SUM(IFF(${m0}, COALESCE(LW_SALE_Q, 0), 0)), 0) AS ASP`,
    'MAX(SSN) AS SSN', 'COUNT(DISTINCT ST_CD) AS STORES',
  ];
  const stGp = store ? `LEFT JOIN (SELECT ST_CD AS SK, SUM(IFF(MONTH_NO = M0, COALESCE(LW_GM_V, 0), 0)) AS ST_L7_GM_V, SUM(IFF(MONTH_NO = M0, COALESCE(LW_SALE_V, 0), 0)) AS ST_L7_V,
        SUM(IFF(MONTH_NO = M0, COALESCE(MTD_GM_V, 0), 0)) AS ST_MTD_GM_V, SUM(IFF(MONTH_NO = M0, COALESCE(MTD_SALE_V, 0), 0)) AS ST_MTD_V
      FROM (SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${V_LONG} ${where}) GROUP BY ST_CD) sg ON sg.SK = t.ST_CD` : '';
  const stSel = store ? ', MAX(sg.ST_L7_GM_V) AS ST_L7_GM_V, MAX(sg.ST_L7_V) AS ST_L7_V, MAX(sg.ST_MTD_GM_V) AS ST_MTD_GM_V, MAX(sg.ST_MTD_V) AS ST_MTD_V' : '';
  const rows = await sf.query(`SELECT ${sel.join(', ')}${stSel}
      FROM (SELECT *, MIN(MONTH_NO) OVER () AS M0 FROM ${V_LONG} ${where}) t
      ${stGp}
      ${store ? 'WHERE t.MAJ_CAT = @mc' : ''}
      GROUP BY ${keys.map(k => `t.${k}`).join(', ')} ORDER BY ${keys.map(k => `t.${k}`).join(', ')}`, store ? { mc: String(q.maj_cat) } : {}, { warehouse: WH, timeout: 600 });
  const kset = new Set(keys.map(k => k.replace(/"/g, '')));
  return rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k !== 'MONTH_NO' && (kset.has(k) || k === 'SSN') ? (v ?? '') : (v == null ? null : Number(v) || 0)])));
}
router.get('/auto-genclr/result-agg', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  try { res.json(await genAgg(req.query, null)); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));
router.get('/auto-genclr/live/result-agg', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const pairs = await livePairs(req.query);
  if (!pairs.length) return res.json([]);
  try { res.json(await genAgg(req.query, pairs)); } catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));

router.get('/auto-genclr/month', P_VIEW, asyncHandler(async (req, res) => serveLong(req.query, res, V_LONG, null)));
router.get('/auto-genclr/month/distinct', P_VIEW, asyncHandler(async (req, res) => serveLongDistinct(req.query, res, V_LONG, null)));

/* the current IST month and later: Live shows those only (same rule as Auto Sale Live) */
const monthKey = m => { const [a, y] = String(m).split('-'); return Number(y) * 12 + MON.indexOf(a); };
const curMonthKey = () => { const [y, mo] = istToday().split('-'); return Number(y) * 12 + Number(mo) - 1; };

router.get('/auto-genclr/live/months', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const rows = await sf.query(`SELECT a.MONTH_YEAR, TO_VARCHAR(a.RUN_ID) AS RUN_ID, a.NOTE, a.APPROVED_BY,
      TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD HH24:MI') AS APPROVED_AT, TO_VARCHAR(r.RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE,
      TO_VARCHAR(r.STARTED_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, r.STARTED_BY AS RUN_BY, r.SCOPE, r.PARAMS
    FROM ${T_APPR} a LEFT JOIN ${T_RUN} r ON r.RUN_ID = a.RUN_ID`);
  const j = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);
  res.json({ months: rows.filter(r => monthKey(r.MONTH_YEAR) >= curMonthKey())
    .sort((x, y) => monthKey(x.MONTH_YEAR) - monthKey(y.MONTH_YEAR)).map(r => ({ ...r, SCOPE: j(r.SCOPE), PARAMS: j(r.PARAMS) })) });
}));
router.get('/auto-genclr/live', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await livePairs(req.query);
  return serveLong(req.query, res, V_LIVE, pairs, { approved: pairs.length > 0 });
}));
router.get('/auto-genclr/live/distinct', P_VIEW, asyncHandler(async (req, res) => {
  const pairs = await livePairs(req.query);
  return serveLongDistinct(req.query, res, V_LIVE, pairs);
}));

/* ══════════════════════════════════════════════════════════════════════════
   EXPORT — two ways, from the Pipeline grid (source=plan), a Saved month (source=month) or Live
   (source=live), always the rows the grid's search + column filters leave:
     format=raw       the grid's own columns, one header row (xlsx, or csv with type=csv)
     format=template  the planners' working sheet ST-GEN_CLR (utils/genClrTemplate.js): its bands,
                      headings and column letters, data from row 112 — every planned month of the
                      run (Pipeline / Saved), or every approved month picked (Live)
   Streamed (sf.stream → utils/xlsxBookWriter.js, which honours the zip's back-pressure): a division
   is ~10 lakh rows. Past Excel's 1,048,576 rows the export continues on a second sheet.
   ══════════════════════════════════════════════════════════════════════════ */
const { buildLayout, writeTemplate, monthAt, colLetter, WORKING_SHEET, algoTemplate, writeAlgoTemplate } = require('../../utils/genClrTemplate');
const { createBook } = require('../../utils/xlsxBookWriter');

const KEY4 = ['ST_CD', 'MAJ_CAT', 'GEN_ART_NUMBER', 'CLR'];
const yyOf = label => { const [m, y] = String(label).split('-'); return `${m}-${String(y).slice(-2)}`; };
const fileSafe = s => String(s).replace(/[^A-Za-z0-9_.-]+/g, '_');

async function runInfo(runId) {
  if (!Number.isFinite(Number(runId))) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const r = await sf.queryOne(`SELECT TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(RUN_DATE, 'YYYY-MM-DD') AS RUN_DATE, MONTHS
    FROM ${T_RUN} WHERE RUN_ID = ${Number(runId)}`);
  if (!r) throw Object.assign(new Error('Run not found.'), { status: 404 });
  let months = r.MONTHS;
  if (typeof months === 'string') { try { months = JSON.parse(months); } catch { months = []; } }
  months = (Array.isArray(months) ? months : []).map((m, k) => ({ i: m.i ?? k, label: String(m.label || '').toUpperCase() }));
  return { runId: r.RUN_ID, runDate: r.RUN_DATE, months, m0: monthLabel(parse(r.RUN_DATE)) };
}

/* what one export reads: the FROM (with the plan-table aliases the layout names), the order,
   and — for the template — the month slots */
async function exportPlan(q) {
  const src = ['plan', 'month', 'live'].includes(q.source) ? q.source : 'plan';
  const keyJoin = (a, k) => KEY4.map(c => `EQUAL_NULL(${a}.${qid(c)}, ${k}.${qid(c)})`).join(' AND ');
  if (src === 'live') {
    const pairs = await livePairs(q);
    if (!pairs.length) throw Object.assign(new Error('No approved month picked.'), { status: 400 });
    const infos = {};
    for (const [r] of pairs) if (!infos[r]) infos[r] = await runInfo(r);
    const sorted = [...pairs].sort((x, y) => monthKey(x[1]) - monthKey(y[1]));
    const runs = [...new Set(sorted.map(p => p[0]))];
    const alias = Object.fromEntries(runs.map((r, k) => [r, `r${k}`]));
    const first = sorted[0][1];
    const n = monthKey(sorted[sorted.length - 1][1]) - monthKey(first) + 1;
    const slots = range(n).map(s => {
      const label = monthAt(first, s);
      const p = sorted.find(x => x[1] === label);
      const i = p ? infos[p[0]].months.find(m => m.label === label)?.i : null;
      return { label, a: p && i != null ? alias[p[0]] : null, i: i ?? null };
    });
    const where = longWhere(q, pairs);
    return {
      src, slots, refs: runs.map(r => alias[r]), runDate: infos[runs[0]].runDate,
      name: `LIVE_${sorted.map(p => yyOf(p[1])).join('_')}`,
      from: `(SELECT DISTINCT ${KEY4.map(qid).join(', ')} FROM ${V_LIVE} ${where}) k
        ${runs.map(r => `LEFT JOIN ${T_OUT} ${alias[r]} ON ${alias[r]}.RUN_ID = ${Number(r)} AND ${keyJoin(alias[r], 'k')}`).join('\n        ')}`,
      order: KEY4.map(c => `k.${qid(c)}`).join(', '),
      rawView: V_LIVE, rawWhere: where,
    };
  }
  const info = await runInfo(q.runId);
  const planned = new Set(info.months.map(m => m.i));
  const n = Math.max(1, ...info.months.map(m => m.i + 1));
  const slots = range(n).map(s => ({ label: monthAt(info.m0, s), a: planned.has(s) ? 'r0' : null, i: planned.has(s) ? s : null }));
  const order = KEY4.map(c => `r0.${qid(c)}`).join(', ');
  if (src === 'month') {
    const where = longWhere(q, null);
    return {
      src, slots, refs: ['r0'], runDate: info.runDate, info, name: `${info.runDate}_${info.runId}`,
      from: `${T_OUT} r0 WHERE r0.RUN_ID = ${Number(info.runId)}
        AND (${KEY4.map(c => `r0.${qid(c)}`).join(', ')}) IN (SELECT ${KEY4.map(qid).join(', ')} FROM ${V_LONG} ${where})`,
      order, rawView: V_LONG, rawWhere: where,
    };
  }
  return { src, slots, refs: ['r0'], runDate: info.runDate, info, name: `${info.runDate}_${info.runId}`,
    from: `${T_OUT} r0 ${gridWhere(q)}`, order };
}

async function streamCsv(res, header, sql, toCells) {
  const line = cells => cells.map(v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',');
  res.write(`${line(header)}\n`);
  return sf.stream(sql, {}, row => {
    if (res.destroyed) return Promise.reject(Object.assign(new Error('The client closed the download.'), { code: 'EXPORT_ABANDONED' }));
    if (!res.write(`${line(toCells(row))}\n`)) return new Promise(r => { res.once('drain', r); res.once('close', r); });
    return undefined;
  }, { timeout: 3600 });
}

async function streamRawXlsx(res, header, sql, toCells) {
  const book = createBook(res, { zlibLevel: 3 });
  const head = book.style({ font: { bold: true, color: 'FFFFFFFF' }, fill: 'FF1F3864', border: true, align: { h: 'center', v: 'center', wrap: true } });
  const per = 1048575;
  const widths = header.map(h => Math.min(28, Math.max(9, String(h).length + 2)));
  let sh = null; let part = 0; let r = 0;
  const open = () => {
    part++;
    sh = book.sheet(part === 1 ? 'Plan' : `Plan (${part})`, { widths, freeze: { y: 1 } });
    sh.row(1, header, { styles: header.map(() => head), ht: 30 });
    r = 0;
  };
  const close = () => sh.end({ autoFilter: `A1:${colLetter(header.length)}${r + 1}` });
  open();
  await sf.stream(sql, {}, row => {
    const roll = r >= per ? close().then(open) : null;
    const write = () => { r++; return sh.row(r + 1, toCells(row)); };
    return roll ? roll.then(write) : write();
  }, { timeout: 3600 });
  await close();
  await book.finish();
}

/* ── the download ticket. A division's file is hundreds of MB, so the browser saves it with a real
   navigation (straight to disk, nothing in the JS heap) — and a navigation cannot carry an
   Authorization header. An authenticated POST mints a two-minute ticket holding the export's own
   query; autoSaleGenClrExportFile.js (mounted before every /api/aks-saleplan router, all of which
   requireAuth) verifies it and calls exportHandler. Same contract as the NAT Model export ticket. ── */
const EXPORT_TICKET_TTL_SEC = 120;
const EXPORT_TICKET_TYP = 'agc-export-dl';
const EXPORT_KEYS = ['source', 'format', 'type', 'runId', 'month', 'months', 'search', 'filters', 'cols', 'sort', 'dir'];
function verifyExportTicket(ticket) {
  const t = require('jsonwebtoken').verify(String(ticket || ''), JWT_SECRET);
  if (t.typ !== EXPORT_TICKET_TYP) throw new Error('wrong ticket type');
  return t;
}
router.post('/auto-genclr/export-ticket', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const q = Object.fromEntries(EXPORT_KEYS.filter(k => req.body?.[k] != null && req.body[k] !== '').map(k => [k, String(req.body[k])]));
  /* validated and counted HERE, so a bad request is a JSON error on the page — not a browser
     navigation onto a JSON body */
  let plan;
  try { plan = await exportPlan(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const from = q.format === 'template' || plan.src === 'plan' ? plan.from : `${plan.rawView} ${plan.rawWhere}`;
  const n = Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${from}`, {}, { timeout: 600 }))?.N || 0);
  if (!n) return res.status(404).json({ error: 'No rows to export.' });
  if (q.format === 'upload' && uploaded(tplKind(q)) && n > UPLOAD_MAX_ROWS) {
    return res.status(413).json({ error: `${n.toLocaleString('en-IN')} rows — your uploaded template is filled in memory and takes up to `
      + `${UPLOAD_MAX_ROWS.toLocaleString('en-IN')}. Filter by store or division, or use the built-in Template format, which streams any size.` });
  }
  return res.json({
    ticket: require('jsonwebtoken').sign({ typ: EXPORT_TICKET_TYP, q, u: actor(req) }, JWT_SECRET, { expiresIn: EXPORT_TICKET_TTL_SEC }),
    rows: n, sheets: Math.ceil(n / (q.format === 'template' ? 1048465 : 1048575)), expiresInSeconds: EXPORT_TICKET_TTL_SEC,
  });
}));

router.get('/auto-genclr/export', P_VIEW, asyncHandler((req, res) => exportHandler(req.query, res)));

/* raw: the grid's columns (the visible ones when the page names them — `all` ignores that), in
   the grid's order. Pipeline month columns are headed "AUTO_Q OCT-26", as on screen. */
function rawSpec(plan, q, all = false) {
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const want = all ? [] : String(q.cols || '').split(',').map(s => s.trim()).filter(Boolean);
  if (plan.src === 'plan') {
    const planned = new Set(plan.slots.map((s, k) => (s.a ? k : -1)).filter(k => k >= 0));
    const monthOk = c => { const m = MONTH_COL_RE.exec(c); return !m || planned.has(Number(m[2])); };
    const cols = (want.length ? GRID_COLS.filter(c => want.includes(c)) : GRID_COLS).filter(c => monthOk(c) && (c !== 'AUTO_REM_Q' || planned.has(0)));
    const header = cols.map(c => {
      const m = /_(\d+)$/.exec(c);
      return m && plan.slots[Number(m[1])] ? `${c.replace(/_\d+$/, '')} ${yyOf(plan.slots[Number(m[1])].label)}` : c;
    });
    const sort = GRID_COLS.includes(q.sort) ? `${gridExpr(q.sort)} ${dir} NULLS LAST` : plan.order;
    return { cols, header, nums: cols.map(c => GRID_NUM.has(c)),
      sql: `SELECT ${cols.map(c => `${gridExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${plan.from} ORDER BY ${sort}` };
  }
  const avail = plan.src === 'live' ? [...L_COLS, 'APPROVED_BY', 'APPROVED_AT'] : L_COLS;
  const cols = want.length ? avail.filter(c => want.includes(c)) : avail;   // always the sheet's order
  const sel = cols.map(c => (c === 'APPROVED_AT' ? 'TO_VARCHAR(APPROVED_AT, \'YYYY-MM-DD HH24:MI\') AS APPROVED_AT'
    : c === 'APPROVED_BY' ? 'APPROVED_BY' : `${lExpr(c)} AS ${qid(c)}`));
  const sort = L_COLS.includes(q.sort) ? `${lExpr(q.sort)} ${dir} NULLS LAST` : 'MONTH_NO, ST_CD, MAJ_CAT, GEN_ART_NUMBER, CLR';
  return { cols, header: cols, nums: cols.map(c => L_NUM.has(c)),
    sql: `SELECT ${sel.join(', ')} FROM ${plan.rawView} ${plan.rawWhere} ORDER BY ${sort}` };
}

/* ══════════════════════════════════════════════════════════════════════════
   UPLOADED TEMPLATE — the user's own formatted .xlsx, as on the MIS report pages (Raw row = the
   row holding column names, Data row = the first row written / its style copied down, 0 = append).
   Two templates, because the two grids have different columns:
     wide   the Pipeline grid (one row per store × gen-art × colour, every month across)
     month  Saved / Live (one row per month)
   Stored in planning-service/templates/AGC/<kind>.xlsx + .meta.json (the MIS store's layout); poured
   by the MIS pourer itself (saleplan.js tpl.pour), so the drag-formula / pattern-row rules are one
   implementation. That pourer builds the workbook in memory, so it is capped at UPLOAD_MAX_ROWS —
   the built-in ST-GEN_CLR template is the one that streams a whole division.
   ══════════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const path = require('path');
const AGC_TPL_DIR = path.join(__dirname, '..', '..', '..', 'templates', 'AGC');
const TPL_KINDS = ['wide', 'month'];
const UPLOAD_MAX_ROWS = 100000;
const tplKind = (q) => (q.source === 'plan' || q.kind === 'wide' ? 'wide' : 'month');
const tplFile = kind => path.join(AGC_TPL_DIR, `${kind}.xlsx`);
function tplMeta(kind) {
  try { return JSON.parse(fs.readFileSync(`${tplFile(kind)}.meta.json`, 'utf8')); } catch { return null; }
}
const saleplanTpl = () => require('../saleplan').tpl;   // lazy: saleplan.js is a 20k-line router

/* The names an uploaded template may head its columns with. Pipeline month columns answer to three
   spellings, so one template serves every run: AUTO_Q_M0 / AUTO_Q_M+1 (position from the run date),
   AUTO_Q OCT-26 (the screen's), and AUTO_Q_0. */
function wideAliases(c, slots) {
  const m = /^(.*)_(\d+)$/.exec(c);
  if (!m || !(MONTH_COL_RE.test(c))) return [c];
  const i = Number(m[2]);
  return [c, `${m[1]}_M${i === 0 ? '0' : `+${i}`}`, ...(slots?.[i] ? [`${m[1]} ${yyOf(slots[i].label)}`] : [])];
}
function tplValidNames(kind) {
  if (kind === 'month') return new Set([...L_COLS, 'APPROVED_BY', 'APPROVED_AT']);
  const out = new Set();
  GRID_COLS.forEach(c => wideAliases(c, null).forEach(a => out.add(a.toUpperCase())));
  return out;
}
const tplNameOk = (kind, name, valid) => valid.has(name)
  || (kind === 'wide' && MONTH_HDR_RE.test(name));

/* With nothing uploaded, the template IS the working sheet the planners shared (the built-in
   Template format's header source) — shown, downloadable and exported as such. */
const uploaded = kind => fs.existsSync(tplFile(kind));
const WORKING_NAME = '4.8 SALE& DISP NEW TEMPLATE-GEN_ART_CLR-RAM SIR-11-10-2026 MENS — ST-GEN_CLR';
router.get('/auto-genclr/template/info', P_VIEW, (req, res) => {
  const kind = TPL_KINDS.includes(req.query.kind) ? req.query.kind : 'wide';
  if (!uploaded(kind)) {
    return res.json({ kind, exists: fs.existsSync(WORKING_SHEET), isDefault: true, nameRow: 104, dataRow: 112,
      sourceFile: WORKING_NAME, updatedBy: 'working sheet', mappedColumns: null, maxRows: null });
  }
  const meta = tplMeta(kind);
  res.json({ kind, exists: true, isDefault: false, nameRow: meta?.nameRow ?? 1, dataRow: meta?.dataRow ?? 0,
    updatedAt: meta?.updatedAt || null, updatedBy: meta?.updatedBy || null, sourceFile: meta?.sourceFile || null,
    mappedColumns: meta?.mappedColumns ?? null, maxRows: UPLOAD_MAX_ROWS });
});
router.get('/auto-genclr/template', P_VIEW, (req, res) => {
  const kind = TPL_KINDS.includes(req.query.kind) ? req.query.kind : 'wide';
  if (!uploaded(kind)) {
    if (!fs.existsSync(WORKING_SHEET)) return res.status(404).json({ error: 'No template.' });
    return res.download(WORKING_SHEET, 'ST-GEN_CLR WORKING SHEET TEMPLATE.xlsx');
  }
  return res.download(tplFile(kind), `AUTO-GENCLR-${kind.toUpperCase()}-TEMPLATE.xlsx`);
});
/* back to the working sheet: the uploaded file is archived, never deleted */
router.delete('/auto-genclr/template', P_MANAGE, (req, res) => {
  const kind = TPL_KINDS.includes(req.query.kind) ? req.query.kind : 'wide';
  if (uploaded(kind)) {
    const stamp = Date.now();
    fs.renameSync(tplFile(kind), `${tplFile(kind)}.${stamp}.bak`);
    try { fs.renameSync(`${tplFile(kind)}.meta.json`, `${tplFile(kind)}.meta.json.${stamp}.bak`); } catch { /* no meta */ }
  }
  res.json({ ok: true, message: 'Back to the working sheet template.' });
});
router.post('/auto-genclr/template', P_MANAGE, (req, res, next) => saleplanTpl().upload.single('file')(req, res, next),
  asyncHandler(async (req, res) => {
    await ensureTables();
    const kind = TPL_KINDS.includes(req.query.kind || req.body?.kind) ? (req.query.kind || req.body.kind) : 'wide';
    if (!req.file?.buffer?.length) return res.status(400).json({ error: 'Pick an .xlsx file.' });
    const nameRow = Number(req.body?.nameRow ?? 1); const dataRow = Number(req.body?.dataRow ?? 0);
    if (!Number.isInteger(nameRow) || nameRow < 1) return res.status(400).json({ error: 'Raw row must be 1 or more.' });
    if (!Number.isInteger(dataRow) || (dataRow !== 0 && dataRow <= nameRow)) {
      return res.status(400).json({ error: 'Data row must be 0 (append) or below the Raw row.' });
    }
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(req.file.buffer); } catch (e) { return res.status(400).json({ error: `Not a readable .xlsx: ${e.message}` }); }
    const ws = wb.worksheets[0];
    if (!ws) return res.status(400).json({ error: 'The workbook has no sheet.' });
    const T = saleplanTpl();
    const valid = tplValidNames(kind);
    const names = T.rowNames(ws, nameRow);
    const hit = names.filter(n => tplNameOk(kind, n, valid));
    if (!hit.length) {
      const best = T.bestHeaderRow(ws, valid);
      return res.status(400).json({ error: `Row ${nameRow} names none of the ${kind === 'wide' ? 'Pipeline' : 'Saved / Live'} columns`
        + (best ? ` — row ${best.row} looks like the header (${best.hit} of ${best.of} names match).` : '.') });
    }
    fs.mkdirSync(AGC_TPL_DIR, { recursive: true });
    const file = tplFile(kind);
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.${Date.now()}.bak`);
    fs.writeFileSync(file, req.file.buffer);
    fs.writeFileSync(`${file}.meta.json`, JSON.stringify({ nameRow, dataRow, updatedAt: new Date().toISOString(),
      updatedBy: actor(req), sourceFile: req.file.originalname, mappedColumns: hit.length }, null, 2));
    const miss = names.filter(n => !tplNameOk(kind, n, valid));
    return res.json({ ok: true, mapped: hit.length, unmatched: miss.slice(0, 30),
      message: `Template saved — ${hit.length} column(s) mapped${miss.length ? `, ${miss.length} left to the sheet (formulas / DRAG)` : ''}.` });
  }));

/* ══════════════════════════════════════════════════════════════════════════
   ONE EXPORT, WHEREVER IT GOES — the HTTP download, a file in a dump folder. prepareExport
   validates and says what the file is; write(out) streams it to any Writable and ends it.
   format: template (built-in ST-GEN_CLR) | upload (the user's template) | raw (+ type=csv)
   ══════════════════════════════════════════════════════════════════════════ */
/* the Saved / Live row's columns, by the names on row 103 of AUTO_TEMPLATE_ALGO. A name the sheet
   spells its own way reads ours (L_30_AUTO_FIX); a name that is not a Saved / Live column, and a
   column with no name, stay blank. A column named twice (STK_0001_V/Q and FIX under each window) is
   read once. */
const ALGO_ALIAS = { L_30_AUTO_FIX: 'L30_AUTO_FIX' };
const ALGO_DATE = new Set(['OP_DATE', 'RUN_DATE']);
const ALGO_CODE = new Set(['GEN_ART_NUMBER', 'MC_CODE', 'M_VND_CD']);
async function algoExport(plan, q, T, filename) {
  const avail = new Set(plan.src === 'live' ? [...L_COLS, 'APPROVED_BY', 'APPROVED_AT'] : L_COLS);
  const src = [];
  const cols = [];
  for (const { col, name } of T.names) {
    const c = ALGO_ALIAS[name] || name;
    if (!avail.has(c)) continue;
    let k = src.indexOf(c);
    if (k < 0) { src.push(c); k = src.length - 1; }
    cols.push({ col, key: `C${k + 1}`, kind: ALGO_DATE.has(c) ? 'date' : ALGO_CODE.has(c) ? 'code' : L_NUM.has(c) ? 'num' : 'text' });
  }
  if (!cols.length) throw Object.assign(new Error('No name on row 103 of AUTO_TEMPLATE_ALGO is a Saved / Live column.'), { status: 409 });
  const sel = src.map((c, k) => `${c === 'APPROVED_AT' ? "TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD HH24:MI')" : c === 'APPROVED_BY' ? 'APPROVED_BY' : lExpr(c)} AS C${k + 1}`);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = L_COLS.includes(q.sort) ? `${lExpr(q.sort)} ${dir} NULLS LAST` : 'MONTH_NO, ST_CD, MAJ_CAT, GEN_ART_NUMBER, CLR';
  const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${plan.rawView} ${plan.rawWhere}`, {}, { timeout: 900 });
  const total = Number(cnt?.N || 0);
  if (!total) throw Object.assign(new Error('No rows to export.'), { status: 404 });
  return {
    rows: total, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename,
    write: out => writeAlgoTemplate({
      dest: out, T, cols, runDate: plan.runDate, total,
      streamRows: onRow => sf.stream(`SELECT ${sel.join(', ')} FROM ${plan.rawView} ${plan.rawWhere} ORDER BY ${sort}`, {}, onRow, { timeout: 3600 }),
    }),
  };
}

async function prepareExport(q) {
  await ensureTables();
  let format = ['template', 'upload'].includes(q.format) ? q.format : 'raw';
  if (format === 'upload' && !uploaded(tplKind(q))) format = 'template';   // nothing uploaded: the working sheet
  const plan = await exportPlan(q);
  const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const stem = plan.src === 'month' ? `${plan.name}_${cleanMonths([q.month])[0] || ''}` : plan.name;

  /* Saved / Live: the planners' own template, templates/AUTO_TEMPLATE_ALGO (11-Nov-2026) — its row 103
     names the columns, data from row 112; the Pipeline keeps the built-in layout below */
  if (format === 'template' && plan.src !== 'plan') {
    const T = await algoTemplate().catch(e => { console.error('[auto-genclr] AUTO_TEMPLATE_ALGO unreadable:', e.message); return null; });
    if (T) return algoExport(plan, q, T, `ST-GEN_CLR_${fileSafe(plan.name)}.xlsx`);
  }

  if (format === 'template') {
    const layout = buildLayout({ refs: plan.refs, slots: plan.slots, runDate: plan.runDate });
    const cells = layout.cols.map((c, k) => (c.sql ? `${c.sql} AS C${k + 1}` : null)).filter(Boolean);
    const sums = layout.cols.map((c, k) => (c.sum && c.sql ? `SUM(${c.sql}) AS C${k + 1}` : null)).filter(Boolean);
    const totals = await sf.queryOne(`SELECT COUNT(*) AS N${sums.length ? `, ${sums.join(', ')}` : ''} FROM ${plan.from}`, {}, { timeout: 900 });
    if (!Number(totals?.N)) throw Object.assign(new Error('No rows to export.'), { status: 404 });
    return {
      rows: Number(totals.N), contentType: xlsx, filename: `ST-GEN_CLR_${fileSafe(plan.name)}.xlsx`,
      write: out => writeTemplate({
        dest: out, layout, runDate: plan.runDate, totals,
        title: `AUTO SALE & DISP — GEN ART × CLR · ${plan.src === 'live' ? 'LIVE (approved months)' : `run ${plan.info.runId}`}`,
        streamRows: onRow => sf.stream(`SELECT ${cells.join(', ')} FROM ${plan.from} ORDER BY ${plan.order}`, {}, onRow, { timeout: 3600 }),
      }),
    };
  }

  if (format === 'upload') {
    const kind = tplKind(q);
    const meta = tplMeta(kind);
    if (!meta || !fs.existsSync(tplFile(kind))) {
      throw Object.assign(new Error(`No ${kind === 'wide' ? 'Pipeline' : 'Saved / Live'} template uploaded yet — use Upload Template.`), { status: 409 });
    }
    const spec = rawSpec(plan, q, true);
    const rows = await sf.query(`${spec.sql} LIMIT ${UPLOAD_MAX_ROWS + 1}`, {}, { timeout: 1800 });
    if (!rows.length) throw Object.assign(new Error('No rows to export.'), { status: 404 });
    if (rows.length > UPLOAD_MAX_ROWS) {
      throw Object.assign(new Error(`Your uploaded template is filled in memory and takes up to ${UPLOAD_MAX_ROWS.toLocaleString('en-IN')} rows — `
        + 'filter by store or division, or use the built-in Template format, which streams any size.'), { status: 413 });
    }
    /* every spelling a template may use for a column: one data column per alias */
    const alias = spec.cols.flatMap((c, k) => (plan.src === 'plan' ? wideAliases(c, plan.slots) : [c]).map(a => ({ a, k })));
    const data = {
      columns: alias.map(x => x.a),
      rows: rows.map(r => { const v = spec.cols.map((c, k) => (r[c] == null ? null : spec.nums[k] ? Number(r[c]) : String(r[c]))); return alias.map(x => v[x.k]); }),
    };
    return {
      rows: rows.length, contentType: xlsx, filename: `AUTO_GENCLR_${fileSafe(stem)}.xlsx`,
      write: async out => {
        const buf = await saleplanTpl().pour('auto-genclr', data, { RUN_DATE: plan.runDate, REPORT: 'AUTO SALE GEN-ART COLOUR' },
          tplFile(kind), { nameRow: meta.nameRow, dataRow: meta.dataRow });
        await new Promise((resolve, reject) => out.end(Buffer.from(buf), e => (e ? reject(e) : resolve())));
      },
    };
  }

  const csv = q.type === 'csv';
  const spec = rawSpec(plan, q);
  if (!spec.cols.length) throw Object.assign(new Error('No columns to export.'), { status: 400 });
  const toCells = row => spec.cols.map((c, k) => { const v = row[c]; return v == null ? null : spec.nums[k] ? Number(v) : String(v); });
  return {
    contentType: csv ? 'text/csv; charset=utf-8' : xlsx, filename: `auto_genclr_${fileSafe(stem)}.${csv ? 'csv' : 'xlsx'}`,
    write: async out => {
      if (!csv) return streamRawXlsx(out, spec.header, spec.sql, toCells);
      await streamCsv(out, spec.header, spec.sql, toCells);
      return new Promise(r => out.end(r));
    },
  };
}

async function exportHandler(q, res) {
  let job;
  try { job = await prepareExport(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  res.setHeader('Content-Type', job.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${job.filename}"`);
  try {
    await job.write(res);
  } catch (e) {
    if (e?.code === 'EXPORT_ABANDONED') return undefined;
    console.error('[auto-genclr/export]', e.message);
    res.destroy(e);
  }
  return undefined;
}

/* ══════════════════════════════════════════════════════════════════════════
   WRITE TO FOLDER — the MIS report pages' "Write to folder": the same files as the download,
   written into <base>\YYYY_MM_DD\ (a re-run never overwrites an earlier day's), optionally one
   file per Store / Division / … that exists in the filtered rows. Polled: a split across hundreds
   of stores runs for minutes. One dump at a time per service (a division is GBs of Snowflake reads).
   ══════════════════════════════════════════════════════════════════════════ */
const DUMP_LEVELS = ['ST_CD', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'];
const dumpJobs = new Map();
let dumpChain = Promise.resolve();
const dateStamp = () => { const d = istToday(); return d.replace(/-/g, '_'); };

async function runDump(job, q, base, levels) {
  const outDir = path.join(base, dateStamp());
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) {
    throw new Error(`Cannot create ${outDir} (${e.code || e.message}) — planning-service's account needs Modify on that folder.`);
  }
  let combos = [{}];
  if (levels.length) {
    const plan = await exportPlan(q);
    const src = plan.src === 'plan' ? `${plan.from}` : `${plan.rawView} ${plan.rawWhere}`;
    const colOf = c => (plan.src === 'plan' ? `r0.${qid(c)}` : qid(c));
    const rows = await sf.query(`SELECT DISTINCT ${levels.map(c => `${colOf(c)} AS ${qid(c)}`).join(', ')} FROM ${src}
      ORDER BY ${levels.map((_, k) => k + 1).join(', ')}`, {}, { timeout: 900 });
    combos = rows.map(r => Object.fromEntries(levels.map(c => [c, r[c] == null ? '' : String(r[c])])));
  }
  job.total = combos.length;
  let f0 = {};
  try { f0 = q.filters ? JSON.parse(q.filters) : {}; } catch { f0 = {}; }
  for (const combo of combos) {
    if (job.cancel) break;
    const tag = levels.map(c => `__${c}_${fileSafe(combo[c] || 'NA')}`).join('');
    job.current = tag ? tag.replace(/^__/, '').replace(/__/g, ' · ') : 'whole report';
    try {
      const qq = { ...q, filters: JSON.stringify({ ...f0, ...Object.fromEntries(levels.map(c => [c, [combo[c]]])) }) };
      const x = await prepareExport(qq);
      const name = tag ? x.filename.replace(/(\.[a-z]+)$/, `${tag}$1`) : x.filename;
      const final = path.join(outDir, name);
      const part = `${final}.part`;
      const out = fs.createWriteStream(part);
      const closed = new Promise((resolve, reject) => { out.on('close', resolve); out.on('error', reject); });
      await x.write(out);
      await closed;
      fs.renameSync(part, final);
      job.files++;
      job.written.push(name);
    } catch (e) {
      job.errors.push(`${job.current}: ${e.message}`);
    }
  }
  job.outDir = outDir;
}

router.post('/auto-genclr/dump-now', P_VIEW, asyncHandler(async (req, res) => {
  await ensureTables();
  const b = req.body || {};
  const base = String(b.base || '').trim();
  if (!base) return res.status(400).json({ error: 'Type the folder to write into.' });
  const q = Object.fromEntries(EXPORT_KEYS.filter(k => b[k] != null && b[k] !== '').map(k => [k, String(b[k])]));
  const levels = (Array.isArray(b.levels) ? b.levels : []).filter(c => DUMP_LEVELS.includes(c));
  try { await exportPlan(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const jobId = `agc_${Date.now()}`;
  const job = { status: 'queued', files: 0, total: levels.length ? null : 1, current: 'queued', errors: [], written: [], by: actor(req), base,
    host: require('os').hostname() };   // the folder is on THIS machine — a drive letter is the server's, not the user's PC
  dumpJobs.set(jobId, job);
  dumpChain = dumpChain.then(async () => {
    job.status = 'running';
    try { await runDump(job, q, base, levels); job.status = 'done'; } catch (e) { job.status = 'failed'; job.error = e.message; }
    setTimeout(() => dumpJobs.delete(jobId), 3600 * 1000).unref?.();
  });
  return res.json({ jobId, host: job.host });
}));
/* which machine a Write to folder lands on — the panel says so beside the folder box */
router.get('/auto-genclr/dump-host', P_VIEW, (req, res) => res.json({ host: require('os').hostname() }));
router.get('/auto-genclr/dump-status/:jobId', P_VIEW, (req, res) => {
  const j = dumpJobs.get(req.params.jobId);
  if (!j) return res.status(404).json({ error: 'No such dump (finished over an hour ago, or the service restarted).' });
  return res.json(j);
});
router.post('/auto-genclr/dump-cancel/:jobId', P_VIEW, (req, res) => {
  const j = dumpJobs.get(req.params.jobId);
  if (j) j.cancel = true;
  res.json({ ok: !!j });
});

refreshGrid();

module.exports = router;
module.exports.exportHandler = exportHandler;
module.exports.verifyExportTicket = verifyExportTicket;
/* the pipeline (autoPipeline.js) drives the engine through these */
module.exports.startCompute = startCompute;
module.exports.rerunTrf = rerunTrf;
module.exports.approveMonths = approveMonths;
module.exports.resolveBudget = resolveBudget;
module.exports.feedDates = feedDates;
module.exports._genAgg = genAgg;
module.exports.ensureTables = ensureTables;
module.exports.T = { RUN: T_RUN, OUT: T_OUT, LONG: V_LONG, APPR: T_APPR };
module.exports._test = { buildSql, psfSql, planFrame, normParams, DEFAULT_PARAMS, outCols, exportPlan, prepareExport, L_COLS };
