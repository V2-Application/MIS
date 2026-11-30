'use strict';
/* ============================================================================
   akash/autoSaleAjayPurchase.js — Auto Sale Plan (Ajay) › MAJ › PURCHASE (19-Nov-2026)
   ----------------------------------------------------------------------------
   The monthly Purchase Plan on an Ajay run, RDC x MAJ_CAT x month. Algorithm and column
   template of Transfer In & Purchase Plan (user: "use Transfer In & Purchase Plan like
   module for purchase — algorithms, templates only"):

     algorithm  ml-engine algorithms/purchase_plan_month.py compute_purchase_plan_month,
                ported line for line (same formulas, chains, parameters and defaults)
     inputs     as Auto PR reads an Auto Sale run (ml-engine routes/aks_auto_pr.py
                load_auto_pr_inputs), here from AKS_GOLD.AUTO_SALE_AJAY_PLAN:
                  trf TRF_IN_QTY · disp BGT_DISP_CL · mbq MBQ · net_cl NET_CL_STOCK · excess EXCESS
                  short SHORT · net_op NET_BGT_CF · dc_mbq DC_MBQ · summer_grt 0
                  sale  each month's CM_SALE; past the last month its CM1_SALE / CM2_SALE
                Σ over the RDC's stores (SLV_TRF_STORE_MASTER, not CLOSED / INACTIVE), / 1000
                DC / GRT stock SLV_MTF_DC_STOCK (newest SNAP_DATE) · GRT % SLV_MTF_GRT_CONTRIBUTION
                delivery pending SLV_MTF_DEL_PEND · bin capacity SLV_MTF_BIN_CAPACITY
                parameters AKS_OPS.MTF_ALGO_PARAMS (Algo Config), slot window SLV_MTF_MONTH_CALENDAR
     template   MTF_PP_PLAN / AUTO_PR_PLAN columns, in THOUSANDS
     writes     AKS_GOLD.AUTO_SALE_AJAY_PURCHASE, one set per Ajay run (RUN_ID = the sale run)
   Nothing shared is called or changed: Auto PR, the Purchase Plan module and the ml-engine
   are only read as the reference.
   ========================================================================== */
const sf = require('../../db/snowflake');

const G = sf.SCHEMA.GOLD;
const SLV = sf.SCHEMA.SILVER;
const O = sf.SCHEMA.OPS;
const T_PUR = `${G}.AUTO_SALE_AJAY_PURCHASE`;
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const qid = n => `"${String(n).replace(/"/g, '""')}"`;
const esc = (s, n = 400) => String(s).slice(0, n).replace(/\\/g, '\\\\').replace(/'/g, "''");

/* the template: Purchase Plan's column order (MTF_PP_COLS / Auto PR) */
const TEXT_COLS = ['MONTH_YEAR', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'SEG', 'DIV', 'SUB_DIV'];
const NUM_COLS = [
  'DC_STK_Q', 'GRT_STK_Q', 'S_GRT_STK_Q', 'BIN_CAP_DC_TEAM', 'BIN_CAP', 'BGT_DISP_CL_Q',
  'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q', 'BGT_ST_OP_MBQ', 'NET_ST_OP_STK_Q',
  'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q', 'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
  'GRT_CONS_PCT', 'GRT_CONS_Q', 'PP_NET_BGT_CF_STK_Q', 'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
  'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q', 'NET_SSNL_CL_STK_Q', 'BGT_DC_MBQ', 'BGT_DC_CL_MBQ',
  'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT', 'POS_PO_RAISED', 'NEG_PO_RAISED', 'BGT_CO_CL_STK_Q',
  'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q', 'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q', 'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
  'DEL_PEND_Q', 'GRT_BIN_REQ', 'SUMMER_GRT_Q',
];
const COLS = [...TEXT_COLS, ...NUM_COLS];
const NUM = new Set(NUM_COLS);
/* not summed in the totals: a rate and the per-category constants (as Auto PR) */
const NO_SUM = new Set(['GRT_CONS_PCT', 'BIN_CAP', 'BIN_CAP_DC_TEAM']);
/* stored as CM1_TRF_OUT_Q (the bulk loader does not quote names); shown as the template's CM+1_TRF_OUT_Q */
const dbc = c => (c === 'CM+1_TRF_OUT_Q' ? 'CM1_TRF_OUT_Q' : c);
const DB_COLS = ['RUN_ID', 'MONTH_ID', 'MONTH_YEAR', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN', 'SEG', 'DIV', 'SUB_DIV',
  'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM', ...NUM_COLS.map(dbc), 'CREATED_AT', 'CREATED_BY'];

let _ensured = false;
async function ensurePurchaseTable() {
  if (_ensured) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${T_PUR} (
    RUN_ID NUMBER, MONTH_ID NUMBER, MONTH_YEAR VARCHAR(10), RDC_CD VARCHAR(20), RDC_NM VARCHAR(100), MAJ_CAT VARCHAR(100),
    SSN VARCHAR(20), SEG VARCHAR(50), "DIV" VARCHAR(100), SUB_DIV VARCHAR(100), CAL_YEAR NUMBER, CAL_MONTH NUMBER, MONTH_NM VARCHAR(10),
    ${NUM_COLS.map(c => `${dbc(c)} FLOAT`).join(', ')}, CREATED_AT TIMESTAMP_NTZ, CREATED_BY VARCHAR(100))`);
  _ensured = true;
}

/* ── the slot window (ml-engine utils/mtf_window.py) ── */
const WINDOW_SLOTS = 15;                                   // 12 + LOOKAHEAD 3: CM_0 .. CM_14
const CM_COLS = Array.from({ length: WINDOW_SLOTS }, (_, i) => `CM_${i}`);
const monthIndex = mid => Math.floor(Number(mid) / 100) * 12 + (Number(mid) % 100) - 1;
const monthsBetween = (a, b) => monthIndex(b) - monthIndex(a);
const nextMid = mid => (Number(mid) % 100 === 12 ? (Math.floor(Number(mid) / 100) + 1) * 100 + 1 : Number(mid) + 1);
const midLabel = mid => `${MON[(Number(mid) % 100) - 1]}-${Math.floor(Number(mid) / 100)}`;

/* safe() of utils/helpers.py: None / NaN / not a number -> default */
const safe = (v, d = 0) => { if (v == null) return d; const n = Number(v); return Number.isNaN(n) ? d : n; };
const num = v => safe(v, 0);
const ssnOut = v => (v === 'NA' ? '' : v);                 // aks_transfer_in.ssn_out: 'NA' = a blank season

/* ── parameters (purchase_plan_month.PP_DEFAULTS, _p, algo_params.load_algo_params) ── */
const PP_DEFAULTS = {
  grt_nt_act_in_pct: 0.10, grt_nt_act_off_pct: 0.30, grt_nt_act_ssns: ['S', 'OC', 'A'],
  grt_trf_out_pct: 0.30, grt_trf_out_pct_w: 0.30, grt_winter_ssns: ['W', 'PW'],
  grt_half_trf_pct: 0.50, bin_cap_default: 1.0,
};
function pp(params, key) {
  const d = PP_DEFAULTS[key];
  const v = params ? params[key] : null;
  if (v == null || v === '') return d;
  if (Array.isArray(d)) {
    return Array.isArray(v) ? v.map(x => String(x).trim().toUpperCase()).filter(Boolean)
      : String(v).split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
async function loadAlgoParams() {
  let params = {};
  try {
    const r = await sf.queryOne(`SELECT PARAMS_JSON FROM ${O}.MTF_ALGO_PARAMS ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
    const p = r?.PARAMS_JSON ? (typeof r.PARAMS_JSON === 'string' ? JSON.parse(r.PARAMS_JSON) : r.PARAMS_JSON) : {};
    if (p && typeof p === 'object' && !Array.isArray(p)) params = p;
  } catch { params = {}; }
  /* a season list left unset = the season-group table's IS_SEASONAL codes (HW / MW / W / PW) */
  if (!params.grt_winter_ssns || !params.grt_winter_ssns.length) {
    const rows = await sf.query(`SELECT UPPER(TRIM(SSN)) AS SSN FROM ${SLV}.SLV_SEASON_GROUP WHERE IS_SEASONAL`);
    params.grt_winter_ssns = rows.map(r => r.SSN).sort();
  }
  return params;
}

/* ── grid levels (Ajay Size …, 20-Nov-2026): as Auto PR's grid levels (aks_auto_pr._grid_dc_and_combos) - each
   (MAJ_CAT, GRID_VALUE) pair is one category key to the algorithm; DC / GRT stock and delivery pending exist per
   MAJ CAT only, so they are split over the category's values by their share of the run's CM sale (else TRF IN +
   MBQ, else equally); a category with stock and no grid row keeps it on value 'NA' (dc_alloc 'SALE_SHARE'). */
const SEP = '\x1f';
const gkey = (cat, gv) => `${cat}${SEP}${gv}`;
const gsplit = k => { const i = String(k).indexOf(SEP); return i < 0 ? [k, null] : [k.slice(0, i), k.slice(i + 1)]; };
/* { rdc: { category: { key: share } } } over the grid combos (each carries _W = its CM sale, else a tiny TRF IN + MBQ) */
function gridShares(combos) {
  const by = {};
  for (const c of combos) { const [cat] = gsplit(c.MAJ_CAT); ((by[c.RDC_CD] ||= {})[cat] ||= []).push(c); }
  const out = {};
  for (const [rdc, cats] of Object.entries(by)) {
    for (const [cat, list] of Object.entries(cats)) {
      const tot = list.reduce((a, c) => a + (c._W || 0), 0);
      (out[rdc] ||= {})[cat] = Object.fromEntries(list.map(c => [c.MAJ_CAT, tot > 0 ? (c._W || 0) / tot : 1 / list.length]));
    }
  }
  return out;
}

/* ── inputs (aks_auto_pr.load_auto_pr_inputs, MAJ level, no DC stock date); grid = true: per MAJ_CAT x GRID_VALUE ── */
/* a level with no DC Sub-Stock upload (Fabric MVGR (Weave), 20-Nov-2026): the MAJ CAT run's DC source (SLV_MTF_DC_STOCK)
   is split over each category's grid values by the DCs' own article stock - BRONZE.DAY_WISE_ST_VAR_STOCK, KPI 0001 at
   the ST_TYP 'DC' plants (store master), the newest day on / before the upload's SNAP_DATE, product master <gvCol>.
   { CATEGORY: { GV: share } }; a category the DCs hold none of is split by the run's sale share (gridShares). */
/* ── DC / GRT stock from Open Stock > DC Stock (user, 24-Nov-2026: "take dc stock from open stock") ──
   Every lane (MAJ and each grid level) reads the same source, so the lanes' DC / GRT agree - before, MAJ read the
   MSA upload (SLV_MTF_DC_STOCK) and each grid lane its own Sub-Level DC upload, of different dates (M_JEANS GRT
   41.6 K / 40.1 K / 44.2 K, Weave 0). Same SQL Auto PR runs for a picked date (dcStockLoc.dcStockByCatSql): every
   active DC added together = each RDC's stock (one RDC today, CO); grid lanes grouped by the level's product
   column. Date = the run's "DC stock (Auto PR)" card date if it is still saved on DC Stock, else the newest saved
   date; locations = the card's picks, else the DC Stock page's Σ MSA / Σ GRT columns. null = no saved date at
   all -> the old uploads. */
const DCS = require('./dcStockLoc');
const T_DC_META = `${SLV}.SLV_DC_STOCK_LOC_META`;
const T_DC_SET = `${SLV}.SLV_DC_STOCK_LOC_SETTINGS`;
async function resolveDcOpen(pick) {
  const p = pick && typeof pick === 'object' ? pick : {};
  let date = /^\d{4}-\d{2}-\d{2}$/.test(String(p.dcStkDate || '')) ? String(p.dcStkDate) : null;
  if (date) {
    const ok = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_DC_META} WHERE AS_OF_DT = '${date}'`).catch(() => null);
    if (!Number(ok?.N)) date = null;
  }
  if (!date) {
    const r = await sf.queryOne(`SELECT TO_VARCHAR(MAX(TRY_TO_DATE(AS_OF_DT)), 'YYYY-MM-DD') AS D FROM ${T_DC_META}`).catch(() => null);
    date = r?.D || null;
  }
  if (!date) return null;
  const clean = v => {
    const a = (Array.isArray(v) ? v : []).map(x => String(x).toUpperCase().trim()).filter(x => DCS.DC_LOCS.includes(x));
    return a.length ? [...new Set(a)] : null;
  };
  const set = await sf.query(`SELECT KEY, VAL FROM ${T_DC_SET} WHERE KEY IN ('S_TOTAL_LOCS', 'S_GRT_LOCS')`).catch(() => []);
  const page = k => {
    const v = (set.find(r => r.KEY === k) || {}).VAL;
    try { return clean(typeof v === 'string' ? JSON.parse(v) : v); } catch { return null; }
  };
  return { date, dcLocs: clean(p.dcLocs) || page('S_TOTAL_LOCS') || ['MSA'], grtLocs: clean(p.grtLocs) || page('S_GRT_LOCS') || ['GRT'] };
}

const PROD_SNAP = 'V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP';
async function dcArticleMix(gvCol, snapDate) {
  if (!/^[A-Z0-9_]+$/i.test(String(gvCol || ''))) return {};
  const d = /^\d{4}-\d{2}-\d{2}/.test(String(snapDate || '')) ? `DATE '${String(snapDate).slice(0, 10)}'` : 'CURRENT_DATE';
  const rows = await sf.query(`WITH dc AS (SELECT TRIM(ST_CD) ST_CD FROM ${SLV}.SLV_MIS_STORE_MASTER
        QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1 AND UPPER(TRIM(ST_TYP)) = 'DC'),
      p AS (SELECT f.ST_CD, MAX(f.DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f JOIN dc ON dc.ST_CD = TRIM(f.ST_CD)
        WHERE f.KPI = '0001' AND f.DT <= ${d} AND f.DT > ${d} - 31 GROUP BY 1),
      pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, MAJOR_CATEGORY_DESCRIPTION, ${gvCol} AS GV FROM ${PROD_SNAP}
        QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)
    SELECT UPPER(TRIM(COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT))) AS MAJ_CAT, COALESCE(NULLIF(UPPER(TRIM(pv.GV)), ''), 'NA') AS GV,
      SUM(f.STOCK_Q) AS Q
    FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f JOIN p ON p.ST_CD = f.ST_CD AND p.DT = f.DT
    LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER
    WHERE f.KPI = '0001' GROUP BY 1, 2 HAVING SUM(f.STOCK_Q) > 0`, {}, { timeout: 900 });
  const tot = {};
  for (const r of rows) tot[r.MAJ_CAT] = (tot[r.MAJ_CAT] || 0) + num(r.Q);
  const out = {};
  for (const r of rows) if (tot[r.MAJ_CAT] > 0) (out[r.MAJ_CAT] ||= {})[r.GV] = num(r.Q) / tot[r.MAJ_CAT];
  return out;
}

async function loadInputs(planTable, runId, useDelPend, grid = false, dcTable = null, gvCol = null, dcOpen = null) {
  const md = await sf.query(`SELECT DISTINCT TO_VARCHAR(MONTH_DATE, 'YYYY-MM-DD') AS D FROM ${planTable} WHERE RUN_ID = ${Number(runId)} ORDER BY 1`);
  const mids = md.map(r => Number(r.D.slice(0, 4)) * 100 + Number(r.D.slice(5, 7)));
  if (!mids.length) throw Object.assign(new Error('This run has no rows.'), { status: 404 });
  for (let i = 1; i < mids.length; i += 1) {
    if (mids[i] !== nextMid(mids[i - 1])) throw Object.assign(new Error('The run\'s months must be consecutive (the purchase plan chains month to month).'), { status: 400 });
  }
  /* 1. months: the Transfer In calendar's rows, or built for a month it does not hold */
  const cal = await sf.query(`SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM FROM ${SLV}.SLV_MTF_MONTH_CALENDAR WHERE MONTH_ID IN (${mids.join(', ')})`);
  const months = mids.map(m => {
    const c = cal.find(r => Number(r.MONTH_ID) === m);
    return c ? { MONTH_ID: m, CAL_YEAR: Number(c.CAL_YEAR), CAL_MONTH: Number(c.CAL_MONTH), MONTH_NM: c.MONTH_NM }
      : { MONTH_ID: m, CAL_YEAR: Math.floor(m / 100), CAL_MONTH: m % 100, MONTH_NM: MON[(m % 100) - 1] };
  });
  const ws0 = await sf.queryOne(`SELECT MIN(MONTH_ID) AS M FROM ${SLV}.SLV_MTF_MONTH_CALENDAR`);
  const windowStart = ws0?.M != null ? Number(ws0.M) : mids[0];
  if (monthsBetween(windowStart, mids[0]) < 0) {
    throw Object.assign(new Error(`${mids[0]} is before the Transfer In calendar window (starts ${windowStart}): GRT % and delivery pending have no slot for it.`), { status: 400 });
  }

  /* 2. the run's Transfer In columns, Σ per RDC x MAJ_CAT x month, in THOUSANDS */
  const agg = await sf.query(`
    SELECT s.RDC_CD, MAX(s.RDC_NM) AS RDC_NM, a.MAJ_CAT,${grid ? " COALESCE(a.GRID_VALUE, 'NA') AS GV," : ''} YEAR(a.MONTH_DATE) * 100 + MONTH(a.MONTH_DATE) AS MONTH_ID,
           SUM(IFNULL(a.TRF_IN_QTY, 0)) / 1000 AS TRF, SUM(IFNULL(a.BGT_DISP_CL, 0)) / 1000 AS DISP,
           SUM(IFNULL(a.MBQ, 0)) / 1000 AS MBQ, SUM(IFNULL(a.NET_CL_STOCK, 0)) / 1000 AS NET_CL,
           SUM(IFNULL(a.EXCESS, 0)) / 1000 AS EXCESS, SUM(IFNULL(a.SHORT, 0)) / 1000 AS SHORT,
           SUM(IFNULL(a.NET_BGT_CF, 0)) / 1000 AS NET_OP, SUM(IFNULL(a.DC_MBQ, 0)) / 1000 AS DC_MBQ,
           SUM(IFNULL(a.CM_SALE, 0)) / 1000 AS CM_SALE, SUM(IFNULL(a.CM1_SALE, 0)) / 1000 AS CM1_SALE,
           SUM(IFNULL(a.CM2_SALE, 0)) / 1000 AS CM2_SALE
    FROM ${planTable} a JOIN ${SLV}.SLV_TRF_STORE_MASTER s ON s.ST_CD = a.ST_CD
    WHERE a.RUN_ID = ${Number(runId)} AND s.RDC_CD IS NOT NULL AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED', 'INACTIVE'))
    GROUP BY s.RDC_CD, a.MAJ_CAT, ${grid ? '4, 5' : '4'}`, {}, { timeout: 600 });
  if (!agg.length) throw Object.assign(new Error('The run has no rows for any RDC store.'), { status: 400 });
  const trfAgg = {};
  const saleBy = {};
  const rdcNm = {};
  for (const r of agg) {
    const rdc = r.RDC_CD || '';
    const mid = Number(r.MONTH_ID);
    rdcNm[rdc] = r.RDC_NM || rdcNm[rdc] || '';
    if (grid) r.MAJ_CAT = gkey(r.MAJ_CAT, r.GV);
    ((trfAgg[rdc] ||= {})[r.MAJ_CAT] ||= {})[mid] = {
      trf: num(r.TRF), disp: num(r.DISP), mbq: num(r.MBQ), net_cl: num(r.NET_CL), excess: num(r.EXCESS),
      short: num(r.SHORT), net_op: num(r.NET_OP), dc_mbq: num(r.DC_MBQ), summer_grt: 0,
    };
    ((saleBy[rdc] ||= {})[r.MAJ_CAT] ||= {})[mid] = [num(r.CM_SALE), num(r.CM1_SALE), num(r.CM2_SALE)];
  }

  /* 3. the sale series on the slot window (slot 0 = window start) */
  const nSlots = Math.max(WINDOW_SLOTS, monthsBetween(windowStart, mids[mids.length - 1]) + 4);
  const saleRdc = {};
  for (const [rdc, cats] of Object.entries(saleBy)) {
    for (const [cat, byMid] of Object.entries(cats)) {
      const arr = new Array(nSlots).fill(0);
      for (const [mid, v] of Object.entries(byMid)) arr[monthsBetween(windowStart, mid)] = v[0];
      const last = byMid[mids[mids.length - 1]];
      if (last) { const s = monthsBetween(windowStart, mids[mids.length - 1]); arr[s + 1] = last[1]; arr[s + 2] = last[2]; }
      (saleRdc[rdc] ||= {})[cat] = arr;
    }
  }

  /* 4. RDC x category combos: the run's RDCs x the product master, SSN / bin capacity off the master row */
  const prod = await sf.query(`SELECT p.MAJ_CAT, p.SSN, p.SEG, p.DIV, p.SUB_DIV, b.BIN_CAP, b.BIN_CAP_DC_TEAM
    FROM ${SLV}.SLV_DIM_PRODUCT p LEFT JOIN ${SLV}.SLV_MTF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT`);
  const hier = {};
  for (const p of prod) hier[p.MAJ_CAT] = p;
  const combos = [];
  if (!grid) {
    for (const rdc of Object.keys(rdcNm).sort()) {
      for (const p of prod) {
        combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: p.MAJ_CAT, SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM });
      }
    }
  } else {   // the grid pairs the run carries (weight = its CM sale over the run, else TRF IN + MBQ x 1e-6)
    for (const rdc of Object.keys(trfAgg).sort()) {
      for (const key of Object.keys(trfAgg[rdc]).sort()) {
        const p = hier[gsplit(key)[0]];
        if (!p) continue;
        const sale = Object.values(saleBy[rdc]?.[key] || {}).reduce((a, v) => a + v[0], 0);
        const alt = Object.values(trfAgg[rdc][key]).reduce((a, m) => a + m.trf + m.mbq, 0);
        combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: key, SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM,
          _W: sale > 0 ? sale : alt * 1e-6 });
      }
    }
  }

  /* 5-7. DC / GRT stock (newest MSA upload), GRT contribution %, delivery pending */
  const dcStk = {};
  let shares = null;
  let dcMode = grid ? 'split' : 'maj';
  if (grid && dcOpen && !/^[A-Z0-9_]+$/i.test(String(gvCol || ''))) dcOpen = null;   // no plain product column -> old path
  const dcRows = dcOpen ? [] : await sf.query(`SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q, TO_VARCHAR(SNAP_DATE, 'YYYY-MM-DD') AS SNAP FROM ${SLV}.SLV_MTF_DC_STOCK
      WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM ${SLV}.SLV_MTF_DC_STOCK)`);
  const subN = !dcOpen && grid && dcTable ? Number((await sf.queryOne(`SELECT COUNT(*) AS N FROM ${dcTable}`))?.N || 0) : 0;
  if (dcOpen) {
    /* Open Stock > DC Stock (resolveDcOpen); a (category, value) with stock and no grid row is added as its own combo */
    dcMode = `open-stock ${dcOpen.date}`;
    const rows = await sf.query(DCS.dcStockByCatSql({ date: dcOpen.date, dcLocs: dcOpen.dcLocs, grtLocs: dcOpen.grtLocs, gridCol: grid ? gvCol : null }),
      {}, { timeout: 900 });
    const catOf = {};
    for (const k of Object.keys(hier)) catOf[String(k).trim().toUpperCase()] = k;
    const have = new Set(combos.map(c => `${c.RDC_CD}|${c.MAJ_CAT}`));
    for (const rdc of Object.keys(rdcNm)) {
      for (const r of rows) {
        const cat = catOf[String(r.MAJ_CAT || '').trim().toUpperCase()];
        if (!cat) continue;
        const key = grid ? gkey(cat, String(r.GRID_VALUE || '').trim().toUpperCase() || 'NA') : cat;
        if (grid && !have.has(`${rdc}|${key}`)) {
          const p = hier[cat];
          combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: key, SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM, _W: 0 });
          have.add(`${rdc}|${key}`);
        }
        (dcStk[rdc] ||= {})[key] = { dc: num(r.DC_STK_Q), grt: num(r.GRT_STK_Q) };
      }
    }
    if (grid) shares = gridShares(combos);   // delivery pending only (No PO: not read)
  } else if (grid && dcTable && !subN && gvCol) {
    /* the level's DC Sub-Stock upload is empty: the MAJ CAT DC upload, per category split by the DCs' article mix */
    dcMode = 'msa-dc-mix';
    const mix = await dcArticleMix(gvCol, dcRows[0]?.SNAP);
    const catOf = {};
    for (const k of Object.keys(hier)) catOf[String(k).trim().toUpperCase()] = k;
    const have = new Set(combos.map(c => `${c.RDC_CD}|${c.MAJ_CAT}`));
    const haveCat = new Set(combos.map(c => `${c.RDC_CD}|${gsplit(c.MAJ_CAT)[0]}`));
    const addCombo = (rdc, cat, gv) => {
      const key = gkey(cat, gv);
      if (have.has(`${rdc}|${key}`)) return;
      const p = hier[cat];
      combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: key, SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM, _W: 0 });
      have.add(`${rdc}|${key}`); haveCat.add(`${rdc}|${cat}`);
    };
    for (const r of dcRows) {
      const rdc = r.RDC_CD || '';
      const cat = hier[r.MAJ_CAT] ? r.MAJ_CAT : catOf[String(r.MAJ_CAT || '').trim().toUpperCase()];
      if (!cat || !(rdc in rdcNm)) continue;
      const m = mix[String(cat).trim().toUpperCase()];
      if (m) for (const gv of Object.keys(m)) addCombo(rdc, cat, gv);
      else if (!haveCat.has(`${rdc}|${cat}`)) addCombo(rdc, cat, 'NA');
    }
    shares = gridShares(combos);
    for (const r of dcRows) {
      const rdc = r.RDC_CD || '';
      const cat = hier[r.MAJ_CAT] ? r.MAJ_CAT : catOf[String(r.MAJ_CAT || '').trim().toUpperCase()];
      if (!cat || !(rdc in rdcNm)) continue;
      const m = mix[String(cat).trim().toUpperCase()];
      const split = m ? Object.fromEntries(Object.entries(m).map(([gv, s]) => [gkey(cat, gv), s])) : (shares[rdc]?.[cat] || {});
      for (const [key, s] of Object.entries(split)) (dcStk[rdc] ||= {})[key] = { dc: num(r.DC_STK_Q) * s, grt: num(r.GRT_STK_Q) * s };
    }
  } else if (grid && dcTable) {
    dcMode = 'sub-stock';
    /* exact per grid value (user, 20-Nov-2026): the level's DC Sub-Stock upload (Sub-Level, thousands as the MSA upload),
       newest SNAP_DATE; a (category, value) with stock and no grid row in the run is added as its own combo */
    const have = new Set(combos.map(c => `${c.RDC_CD}|${c.MAJ_CAT}`));
    const gvRows = await sf.query(`SELECT RDC_CD, UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, COALESCE(NULLIF(UPPER(TRIM(SUB_VALUE)), ''), 'NA') AS GV,
        SUM(DC_STK_Q) AS DC_STK_Q, SUM(GRT_STK_Q) AS GRT_STK_Q FROM ${dcTable}
        WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM ${dcTable}) GROUP BY 1, 2, 3`);
    const catOf = {};
    for (const k of Object.keys(hier)) catOf[String(k).trim().toUpperCase()] = k;
    for (const r of gvRows) {
      const rdc = r.RDC_CD || '';
      const cat = catOf[r.MAJ_CAT];
      if (!cat || !(rdc in rdcNm)) continue;
      const key = gkey(cat, r.GV);
      if (!have.has(`${rdc}|${key}`)) {
        const p = hier[cat];
        combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: key, SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM, _W: 0 });
        have.add(`${rdc}|${key}`);
      }
      (dcStk[rdc] ||= {})[key] = { dc: num(r.DC_STK_Q), grt: num(r.GRT_STK_Q) };
    }
    shares = gridShares(combos);   // delivery pending only (No PO: not read)
  } else if (!grid) {
    for (const r of dcRows) (dcStk[r.RDC_CD || ''] ||= {})[r.MAJ_CAT] = { dc: num(r.DC_STK_Q), grt: num(r.GRT_STK_Q) };
  } else {
    /* a category with DC stock and no grid row in the run keeps its stock on value 'NA' (the run's RDCs only) */
    const have = new Set(combos.map(c => `${c.RDC_CD}|${gsplit(c.MAJ_CAT)[0]}`));
    for (const r of dcRows) {
      const rdc = r.RDC_CD || '';
      const p = hier[r.MAJ_CAT];
      if (!p || !(rdc in rdcNm) || have.has(`${rdc}|${r.MAJ_CAT}`)) continue;
      have.add(`${rdc}|${r.MAJ_CAT}`);
      combos.push({ RDC_CD: rdc, RDC_NM: rdcNm[rdc], MAJ_CAT: gkey(r.MAJ_CAT, 'NA'), SSN: ssnOut(p.SSN), BIN_CAP: p.BIN_CAP, BIN_CAP_DC_TEAM: p.BIN_CAP_DC_TEAM, _W: 0 });
    }
    shares = gridShares(combos);
    for (const r of dcRows) {
      const rdc = r.RDC_CD || '';
      for (const [key, f] of Object.entries(shares[rdc]?.[r.MAJ_CAT] || {})) {
        (dcStk[rdc] ||= {})[key] = { dc: num(r.DC_STK_Q) * f, grt: num(r.GRT_STK_Q) * f };
      }
    }
  }
  const grtMap = {};
  for (const r of await sf.query(`SELECT SSN, ${CM_COLS.join(', ')} FROM ${SLV}.SLV_MTF_GRT_CONTRIBUTION`)) {
    grtMap[String(ssnOut(r.SSN) || '').trim().toUpperCase()] = CM_COLS.map(c => num(r[c]));
  }
  const delPend = {};
  if (useDelPend !== false) {
    for (const r of await sf.query(`SELECT RDC_CD, MAJ_CAT, ${CM_COLS.join(', ')} FROM ${SLV}.SLV_MTF_DEL_PEND`)) {
      if (!grid) { (delPend[r.RDC_CD || ''] ||= {})[r.MAJ_CAT] = CM_COLS.map(c => num(r[c])); continue; }
      for (const [key, f] of Object.entries(shares?.[r.RDC_CD || '']?.[r.MAJ_CAT] || {})) {
        (delPend[r.RDC_CD || ''] ||= {})[key] = CM_COLS.map(c => num(r[c]) * f);   // split by the same share
      }
    }
  }
  return { months, combos, hier, trfAgg, nextMonthId: nextMid(mids[mids.length - 1]), saleRdc, dcStk, grtMap, delPend, windowStart, dcMode };
}

/* ── purchase_plan_month.compute_purchase_plan_month, line for line (window_start given) ── */
function computePurchasePlanMonth({ months, combos, trfAgg, nextMonthId, saleRdc, dcStk, grtMap, delPend, params, windowStart }) {
  const P_NT_IN = pp(params, 'grt_nt_act_in_pct');
  const P_NT_OFF = pp(params, 'grt_nt_act_off_pct');
  const P_NT_SSNS = new Set(pp(params, 'grt_nt_act_ssns'));
  const P_BIN_CAP = pp(params, 'bin_cap_default');
  const monthIds = months.map(m => m.MONTH_ID);
  const allMonthIds = [...monthIds, ...(nextMonthId ? [nextMonthId] : [])];
  const firstFiscal = months.length ? monthsBetween(windowStart, months[0].MONTH_ID) : 0;
  const out = [];
  for (const combo of combos) {
    const RDC_CD = combo.RDC_CD || '';
    const RDC_NM = combo.RDC_NM || '';
    const MAJ_CAT = combo.MAJ_CAT || '';
    const SSN = String(combo.SSN || 'OC').toUpperCase();
    const BIN_CAP = safe(combo.BIN_CAP, P_BIN_CAP) || P_BIN_CAP;
    const BIN_CAP_DC = safe(combo.BIN_CAP_DC_TEAM, P_BIN_CAP) || P_BIN_CAP;
    const dcEntry = dcStk[RDC_CD] || dcStk[RDC_NM] || {};
    const openDc = num(dcEntry[MAJ_CAT]?.dc);
    const openGrt = num(dcEntry[MAJ_CAT]?.grt);
    const saleArr = saleRdc[RDC_CD]?.[MAJ_CAT] || new Array(12).fill(0);
    const delPendArr = delPend[RDC_CD]?.[MAJ_CAT] || new Array(12).fill(0);
    let grtArr = grtMap[SSN] || new Array(12).fill(0);
    if (grtArr.length < 12) grtArr = [...grtArr, ...new Array(12 - grtArr.length).fill(0)];
    const rdcSale = (offset, mi) => { const i = firstFiscal + mi + offset; return i >= 0 && i < saleArr.length ? num(saleArr[i]) : 0; };

    let prevDcCl = null; let prevSsnlCl = null; let prevStClMbq = null; let summerIn = 0; let prevSummer = 0;
    months.forEach((month, mi) => {
      const fiscalMi = firstFiscal + mi;
      const trf = (offset, field = 'trf') => {
        const i = mi + offset;
        if (i < 0 || i >= allMonthIds.length) return 0;
        return num(trfAgg[RDC_CD]?.[MAJ_CAT]?.[allMonthIds[i]]?.[field]);
      };
      const DC_STK = openDc;
      const GRT_STK = openGrt;
      const BGT_DISP_CL_Q = trf(0, 'disp');
      const CM_SALE_Q = rdcSale(0, mi); const CM1_SALE_Q = rdcSale(1, mi); const CM2_SALE_Q = rdcSale(2, mi); const CM3_SALE_Q = rdcSale(3, mi);
      const BGT_ST_OP_MBQ = mi > 0 && prevStClMbq != null ? prevStClMbq : 0;
      const NET_ST_OP_STK_Q = trf(0, 'net_op');
      const BGT_DC_OP_STK_Q = mi > 0 && prevDcCl != null ? prevDcCl : Math.max(DC_STK, 0);
      const NT_ACT_Q = 0;
      const BGT_CF_STK_Q = Math.max(BGT_DC_OP_STK_Q - NT_ACT_Q, 0);
      const TTL_GRT_STK_Q = GRT_STK + summerIn;
      const OP_GRT_STK_Q = mi > 0 && prevSsnlCl != null ? prevSsnlCl + prevSummer : TTL_GRT_STK_Q;
      const NT_ACT_STK = TTL_GRT_STK_Q * (P_NT_SSNS.has(SSN) ? P_NT_IN : P_NT_OFF);
      const GRT_CONS_PCT = num(fiscalMi < grtArr.length ? grtArr[fiscalMi] : 0);
      const CM_TRF_OUT_Q = trf(0, 'trf');
      const CM1_TRF_OUT_Q = trf(1, 'trf');
      const TTL_TRF_OUT_Q = CM_TRF_OUT_Q;
      const DEL_PEND_Q = num(fiscalMi < delPendArr.length ? delPendArr[fiscalMi] : 0);
      const BGT_DC_MBQ = trf(0, 'dc_mbq');
      const BGT_DC_CL_MBQ = Math.min(CM1_TRF_OUT_Q, BGT_DC_MBQ);
      /* GRT CONS (template): MIN(TTL_TRF_OUT × 30%, OP_GRT_STK, MAX(TTL_GRT_STK − NT_ACT_STK, 0) × GRT_CONS_PCT), every month */
      const GRT_CONS_Q = Math.min(
        TTL_TRF_OUT_Q * 0.3,
        OP_GRT_STK_Q,
        Math.max(TTL_GRT_STK_Q - NT_ACT_STK, 0) * GRT_CONS_PCT,
      );
      const PP_NET_BGT_CF = BGT_CF_STK_Q + GRT_CONS_Q + DEL_PEND_Q;
      const NET_SSNL_CL_STK_Q = Math.max(OP_GRT_STK_Q - GRT_CONS_Q, 0);
      const BGT_ST_CL_MBQ = trf(0, 'mbq');
      const NET_BGT_ST_CL_STK_Q = trf(0, 'net_cl');
      const BGT_PUR_INIT = Math.max(0, TTL_TRF_OUT_Q + BGT_DC_CL_MBQ - PP_NET_BGT_CF + DEL_PEND_Q);
      const POS_PO = Math.max(0, BGT_PUR_INIT - DEL_PEND_Q);
      const NEG_PO = Math.min(0, BGT_PUR_INIT - DEL_PEND_Q);
      const DC_CL_STK = Math.max(0, PP_NET_BGT_CF + POS_PO - TTL_TRF_OUT_Q);
      const DC_EXCESS = Math.max(DC_CL_STK - BGT_DC_CL_MBQ, 0);
      const DC_SHORT = Math.max(BGT_DC_CL_MBQ - DC_CL_STK, 0);
      const ST_STK_EXCESS_Q = trf(0, 'excess');
      const ST_STK_SHORT_Q = trf(0, 'short');
      const SUMMER_GRT_Q = trf(0, 'summer_grt');
      const BGT_CO_CL_STK_Q = NET_BGT_ST_CL_STK_Q + NET_SSNL_CL_STK_Q + DC_CL_STK;
      const GRT_BIN_REQ = BIN_CAP ? OP_GRT_STK_Q / BIN_CAP : 0;

      prevDcCl = DC_CL_STK; prevSsnlCl = NET_SSNL_CL_STK_Q; prevStClMbq = BGT_ST_CL_MBQ;
      summerIn += SUMMER_GRT_Q; prevSummer = SUMMER_GRT_Q;

      out.push({
        RDC_CD, RDC_NM, MAJ_CAT, SSN, MONTH_ID: month.MONTH_ID, CAL_YEAR: month.CAL_YEAR, CAL_MONTH: month.CAL_MONTH, MONTH_NM: month.MONTH_NM,
        DC_STK_Q: DC_STK, GRT_STK_Q: GRT_STK, S_GRT_STK_Q: 0, BIN_CAP_DC_TEAM: BIN_CAP_DC, BIN_CAP,
        BGT_DISP_CL_Q, CM_SALE_Q, CM1_SALE_Q, CM2_SALE_Q, CM3_SALE_Q, BGT_ST_OP_MBQ, NET_ST_OP_STK_Q,
        BGT_DC_OP_STK_Q, NT_ACT_Q, BGT_CF_STK_Q, TTL_GRT_STK_Q, OP_GRT_STK_Q, NT_ACT_STK,
        GRT_CONS_PCT, GRT_CONS_Q, PP_NET_BGT_CF_STK_Q: PP_NET_BGT_CF,
        CM_TRF_OUT_Q, 'CM+1_TRF_OUT_Q': CM1_TRF_OUT_Q, TTL_TRF_OUT_Q,
        BGT_ST_CL_MBQ, NET_BGT_ST_CL_STK_Q, NET_SSNL_CL_STK_Q, BGT_DC_MBQ, BGT_DC_CL_MBQ, BGT_DC_CL_STK_Q: DC_CL_STK,
        BGT_PUR_Q_INIT: BGT_PUR_INIT, POS_PO_RAISED: POS_PO, NEG_PO_RAISED: NEG_PO, BGT_CO_CL_STK_Q,
        DC_STK_EXCESS_Q: DC_EXCESS, DC_STK_SHORT_Q: DC_SHORT, ST_STK_EXCESS_Q, ST_STK_SHORT_Q, SUMMER_GRT_Q,
        CO_STK_EXCESS_Q: ST_STK_EXCESS_Q + DC_EXCESS, CO_STK_SHORT_Q: ST_STK_SHORT_Q + DC_SHORT,
        DEL_PEND_Q, GRT_BIN_REQ,
      });
    });
  }
  return out;
}

/* compute + write one Ajay run's purchase plan (replaces that run's set) */
/* ALWAYS without PO (user, 19-Nov-2026): the module's "No PO" — Delivery Pending (DEL PEND) taken as 0 on
   every run, the auto one after Generate and Recompute alike; a caller cannot switch it on */
/* grid ({ level, table }, Ajay grid levels): the run's plan per RDC x MAJ_CAT x GRID_VALUE into that table */
const GRID_DB_COLS = [...DB_COLS.slice(0, 6), 'GRID_LEVEL', 'GRID_VALUE', ...DB_COLS.slice(6)];
const gridEnsured = new Set();
async function ensureGridPurchaseTable(table) {
  if (gridEnsured.has(table)) return;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${table} (
    RUN_ID NUMBER, MONTH_ID NUMBER, MONTH_YEAR VARCHAR(10), RDC_CD VARCHAR(20), RDC_NM VARCHAR(100), MAJ_CAT VARCHAR(100),
    GRID_LEVEL VARCHAR(10), GRID_VALUE VARCHAR(200),
    SSN VARCHAR(20), SEG VARCHAR(50), "DIV" VARCHAR(100), SUB_DIV VARCHAR(100), CAL_YEAR NUMBER, CAL_MONTH NUMBER, MONTH_NM VARCHAR(10),
    ${NUM_COLS.map(c => `${dbc(c)} FLOAT`).join(', ')}, CREATED_AT TIMESTAMP_NTZ, CREATED_BY VARCHAR(100))`);
  gridEnsured.add(table);
}
/* dc: the run's "DC stock (Auto PR)" card ({ dcStkDate, dcLocs, grtLocs }), optional - see resolveDcOpen */
async function runPurchase({ planTable, runId, by = 'system', grid = null, dc = null }) {
  const useDelPend = false;
  if (grid) await ensureGridPurchaseTable(grid.table); else await ensurePurchaseTable();
  const t0 = Date.now();
  const dcOpen = await resolveDcOpen(dc);
  const inp = await loadInputs(planTable, runId, useDelPend, !!grid, grid?.dcTable || null, grid?.gvCol || null, dcOpen);
  const params = await loadAlgoParams();
  const rows = computePurchasePlanMonth({ ...inp, params });
  const now = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  const cols = grid ? GRID_DB_COLS : DB_COLS;
  const load = await sf.bulkLoad({
    table: grid ? grid.table : T_PUR, columns: cols, deleteWhere: `RUN_ID = ${Number(runId)}`,
    rows: rows.map((r) => {
      const [cat, gv] = grid ? gsplit(r.MAJ_CAT) : [r.MAJ_CAT, null];
      const h = inp.hier[cat] || {};
      const o = { ...r, MAJ_CAT: cat, ...(grid ? { GRID_LEVEL: grid.level, GRID_VALUE: gv } : {}), RUN_ID: Number(runId), MONTH_YEAR: midLabel(r.MONTH_ID), SEG: h.SEG ?? null, DIV: h.DIV ?? null, SUB_DIV: h.SUB_DIV ?? null, CREATED_AT: now, CREATED_BY: String(by).slice(0, 100) };
      o.CM1_TRF_OUT_Q = r['CM+1_TRF_OUT_Q'];
      return cols.map(c => (o[c] === undefined ? null : o[c]));
    }),
  });
  return { rows: load.rowsLoaded ?? rows.length, combos: inp.combos.length, months: inp.months.length, dcSource: inp.dcMode, ms: Date.now() - t0 };
}

/* ── the grid (AsnGrid shape): ?runId&month=A[,B]&page&limit&sort&dir&search&filters ── */
const colExpr = c => (NUM.has(c) ? `COALESCE(${qid(dbc(c))}, 0)` : qid(c));
const filterKey = c => (NUM.has(c) ? `TO_VARCHAR(${colExpr(c)}::FLOAT)` : `TO_VARCHAR(${colExpr(c)})`);
function whereOf(q) {
  const runId = Number(q.runId);
  if (!Number.isFinite(runId)) throw Object.assign(new Error('runId is required.'), { status: 400 });
  const parts = [`RUN_ID = ${runId}`];
  const ms = String(q.month || '').split(',').map(m => m.trim().toUpperCase()).filter(Boolean);
  if (ms.length) parts.push(`MONTH_YEAR IN (${ms.map(m => `'${esc(m, 20)}'`).join(', ')})`);
  const s = String(q.search || '').trim();
  if (s) parts.push(`(RDC_CD ILIKE '%${esc(s, 100)}%' OR MAJ_CAT ILIKE '%${esc(s, 100)}%')`);
  let f = {};
  try { f = q.filters ? JSON.parse(q.filters) : {}; } catch { f = {}; }
  for (const [col, vals] of Object.entries(f || {})) {
    if (!COLS.includes(col) || !Array.isArray(vals) || !vals.length) continue;
    const names = vals.filter(v => v !== '' && v != null).map(v => `'${esc(v)}'`);
    const or = [];
    if (names.length) or.push(`${filterKey(col)} IN (${names.join(', ')})`);
    if (vals.some(v => v === '' || v == null)) or.push(`${qid(dbc(col))} IS NULL`);
    if (or.length) parts.push(`(${or.join(' OR ')})`);
  }
  return `WHERE ${parts.join(' AND ')}`;
}
async function servePurchase(q, res) {
  await ensurePurchaseTable();
  let where;
  try { where = whereOf(q); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const all = q.all === 'true';
  const limit = all ? 200000 : Math.min(5000, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = all ? 1 : Math.max(1, parseInt(q.page, 10) || 1);
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sort = COLS.includes(q.sort) ? `${colExpr(q.sort)} ${dir} NULLS LAST` : 'RDC_CD, MAJ_CAT, MONTH_ID';
  const sumCols = NUM_COLS.filter(c => !NO_SUM.has(c));
  const [rows, cnt, tot, meta] = await Promise.all([
    sf.query(`SELECT ${COLS.map(c => `${colExpr(c)} AS ${qid(c)}`).join(', ')} FROM ${T_PUR} ${where}
              ORDER BY ${sort} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 600 }),
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_PUR} ${where}`),
    sf.queryOne(`SELECT ${sumCols.map(c => `SUM(${colExpr(c)}) AS ${qid(c)}`).join(', ')} FROM ${T_PUR} ${where}`),
    sf.queryOne(`SELECT TO_VARCHAR(MAX(CREATED_AT), 'YYYY-MM-DD HH24:MI') AS AT, MAX(CREATED_BY) AS BY_ FROM ${T_PUR} WHERE RUN_ID = ${Number(q.runId)}`),
  ]);
  return res.json({ data: rows, total: Number(cnt?.N || 0), page, limit, columns: COLS, totals: tot, subtotals: tot,
    computedAt: meta?.AT || null, computedBy: meta?.BY_ || null });
}
async function servePurchaseDistinct(q, res) {
  await ensurePurchaseTable();
  const col = q.col;
  if (!COLS.includes(col)) return res.json({ values: [], capped: false });
  let where;
  try { where = whereOf({ ...q, filters: null, search: null }); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const s = String(q.search || '').trim();
  const rows = await sf.query(`SELECT DISTINCT ${filterKey(col)} AS V FROM ${T_PUR} ${where}
      ${s ? `AND ${filterKey(col)} ILIKE '%${esc(s, 100)}%'` : ''} ORDER BY 1 NULLS FIRST LIMIT 1000`);
  return res.json({ values: rows.map(r => (r.V == null ? '' : String(r.V))), capped: rows.length === 1000 });
}

module.exports = { loadInputs, loadAlgoParams, runPurchase, servePurchase, servePurchaseDistinct, ensurePurchaseTable, ensureGridPurchaseTable, computePurchasePlanMonth, T_PUR, COLS, NUM_COLS };
module.exports._dcArticleMix = dcArticleMix;
module.exports._resolveDcOpen = resolveDcOpen;
