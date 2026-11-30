'use strict';
/* ============================================================================
   akash/dcStockLoc.js — AKASH SIR MODULE : Planning > Open Stock > DC Stock
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET  /dc-stock-loc/last     saved dates + one date's rows (?date=), build state
     POST /dc-stock-loc/load     run the report for the picked options (background)
     PUT  /dc-stock-loc/s-total  the S.TOTAL locations
   The routes, saved loads and S.TOTAL live in stockLocRouter.js, shared with Store Stock.

   DC stock BY LOCATION on one date — Store Stock's twin for the DCs. Rows are DC
   sites, not stores. Same rules as the MIS rdc-var-article-planning report
   (SILVER.VW_MIS_RDC_VAR_ARTICLE_PLANNING): site not IN-ACT, its 35 article
   types. Each location uses its latest load on or before the date.

   ── MSA / GRT, as Transfer In / Purchase read them ──
   The MSA GRT.xlsx upload (MTF_DC_STOCK: DC_STK_Q, GRT_STK_Q per RDC × MAJ_CAT)
   is the same split the RDC report makes:
       MSA = LQ_E01 + LQ_E03        GRT = LQ_G01 + LQ_G03
   (LQ_E01 / LQ_G01 sit at DH24, LQ_E03 / LQ_G03 at DW01.) DK04's own E04 / G04
   are not in that rule; they show as their own columns (V2R_E04, V2R_G04).

   ── which locations add up to TOTAL ──
   Verified on 18-Oct-2026 at DH24 / DK04 / DW01: the V2R_* locations are a
   split of 0001 (their sum = LQL_0001 ≈ 0001), and every LQ_* equals its V2R_*
   twin. So TOTAL = the storage locations (0001, 0032, ... , OTHER); the V2R_*
   split, MSA and GRT are shown but never added to it, and LQ_* / LQL_* are not
   read at all except for MSA / GRT.
   ============================================================================ */

// PROD_TBL: the product master snapshot MIS reads (stockLocRouter.js)
const { makeStockLocRouter, sqlList, RVS_SEG_EXPR, RVS_CTE_UP: RVS_CTE, rvsJoin, PROD_TBL } = require('./stockLocRouter');

// ── the report ────────────────────────────────────────────────────────────────
const DIMS = [
  ['DC_CD', 'TRIM(f.ST_CD)'], ['DC_NM', 'sm.ST_NM'], ['RDC_CD', 'sm.RDC_CD'], ['SEG', 'COALESCE(pv.SEGMENT, f.SEG)'],
  ['DIV', 'pv.DIVISION'], ['SUB_DIV', 'pv.SUB_DIVISION'], ['MAJ_CAT', 'COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT)'],
  ['MC_CODE', 'pv.MERCHANDISE_CATEGORY_CODE'], ['MC_DESC', 'pv.MERCHANDISE_CATEGORY_DESCRIPTION'],
  ['GEN_ART_NUMBER', 'f.GEN_ART_NUMBER'], ['GEN_ART_DESC', 'gp.GEN_ART_DESC'], ['ARTICLE_NUMBER', 'f.ARTICLE_NUMBER'],
  ['MRP', 'pv.MRP'], ['REG_SEG', 'pv.RANGE_SEGMENT'], ['RVS_SEG', RVS_SEG_EXPR], ['NEW_SIZE_DESC', 'pv.NEW_SIZE_DESC'],
  ['NEW_COLOR_CODE', 'pv.NEW_COLOR_CODE'], ['M_FIT', 'pv.M_FIT'], ['M_FAB_MAIN_MVGR_1', 'pv.M_FAB_MAIN_MVGR_1'],
  ['M_FAB_MAIN_MVGR_2', 'pv.M_FAB_MAIN_MVGR_2'], ['M_WEAVE_01', 'pv.M_WEAVE_01'], ['M_WEAVE_02', 'pv.M_WEAVE_02'],
  ['VENDOR_CODE', 'pv.VENDOR_CODE'], ['VENDOR_NAME', 'pv.VENDOR_NAME'],
];
// Storage locations: these make TOTAL. OTHER = any location at a DC not named anywhere here.
const STORAGE = ['0001', '0014', '0031', '0032', '0033', '0036', '0044', '0099',
  'DH24_PRD', 'DW01_PRD', 'F_HUBPRD', 'G_HUBPRD', 'PTL', 'LQB_F1', 'LQB_G1', 'LQB_GRT', 'OTHER'];
// The split of 0001. V2R_OTHER = a V2R_ / V2S_ location not named here.
const SPLIT = ['V2R_A01', 'V2R_E01', 'V2R_E03', 'V2R_E04', 'V2R_G01', 'V2R_G03', 'V2R_G04',
  'V2R_V01', 'V2R_V04', 'V2R_V05', 'V2R_V06', 'V2R_V07', 'V2R_V08', 'V2R_V09', 'V2R_V10', 'V2R_V11',
  'V2R_V15', 'V2R_V16', 'V2R_V18', 'V2R_V19', 'V2R_V21', 'V2R_V23', 'V2R_V24', 'V2R_V25', 'V2R_V26', 'V2R_V51',
  'V2R_OTHER'];
const MSA_KPIS = ['LQ_E01', 'LQ_E03'];
const GRT_KPIS = ['LQ_G01', 'LQ_G03'];
const LOCS = [...STORAGE, ...SPLIT, 'MSA', 'GRT'];
/* DC stock (MSA) and GRT stock PER RDC (user, 05/06-Nov-2026, "MRDC COLUMN.xlsx": row 1 MSA / GRT, row 2
   the MIS report's K_<tag>__STOCK_Q column, row 3 the business name used as the column here). Each is an
   existing location read at ONE DC (plant null = every DC), so a row counts under its own location AND
   here: never in TOTAL. *_MSA_V02 / *_PRO_GRT = LQB_F1 / LQB_G1 at that DC (the MIS MSA_<dc>_F1 / _G1);
   ST_TO_DC_Q = 0099 (every row here is a DC). The sheet names V2R_G03 "DH24_G03_GRT" and V2R_G01
   "DW01_G03_GRT"; both read the whole V2R_ location, not one DC, so the name cannot blank the number.
   DK04_G04_GRT (V2R_G04) is not in the sheet: DK04's GRT rack, added so each RDC has one. */
const RDC_MSA = {
  DH24_MSA_V02: ['LQB_F1', 'DH24'], DH24_MSA_V01: ['V2R_V01', 'DH24'],
  DW01_MSA_V02: ['LQB_F1', 'DW01'], DW01_MSA_V01: ['V2R_V01', 'DW01'],
  DK04_MSA_V02: ['LQB_F1', 'DK04'], DK04_MSA_V01: ['V2R_V01', 'DK04'] };
const RDC_GRT = {
  DH24_PRO_GRT: ['LQB_G1', 'DH24'], DH24_G03_GRT: ['V2R_G03', null], DH24_0032_GRT: ['0032', 'DH24'],
  DW01_PRO_GRT: ['LQB_G1', 'DW01'], DW01_G03_GRT: ['V2R_G01', null], DW01_0032_GRT: ['0032', 'DW01'],
  DK04_PRO_GRT: ['LQB_G1', 'DK04'], DK04_G04_GRT: ['V2R_G04', null], DK04_0032_GRT: ['0032', 'DK04'],
  ST_TO_DC_Q: ['0099', null],
  DH24_V06: ['V2R_V06', 'DH24'], DH24_V07: ['V2R_V07', 'DH24'], DH24_V08: ['V2R_V08', 'DH24'],
  DW01_V06: ['V2R_V06', 'DW01'], DW01_V07: ['V2R_V07', 'DW01'], DW01_V08: ['V2R_V08', 'DW01'],
  DK04_V06: ['V2R_V06', 'DK04'], DK04_V07: ['V2R_V07', 'DK04'], DK04_V08: ['V2R_V08', 'DK04'] };
const EXTRA = { ...RDC_MSA, ...RDC_GRT };
const EXTRA_LOCS = Object.keys(EXTRA);
const ALL_LOCS = [...LOCS, ...EXTRA_LOCS];
/* PENDING PO BY EXPECTED DELIVERY MONTH (user, 10-Nov-2026: "month wise pending PO Q V ... overdue
   separately ... in the DC stock"). GOLD.VW_PO_PENDING_DAILY_SNAP (open PO lines, refreshed by Snowflake
   02:15 IST) at the DC site x article, raised on or before the stock date, bucketed by DELIVERY_DATE
   against the stock date - the PO Pending page's rule (ml-engine sf_var_po_pend.py):
     PO_OVERDUE  due BEFORE the 1st of the stock date's month   PO_CM   due in that month (1st to month end)
     PO_CM1..12  due in the k-th month after    PO_TOTAL  all of them (lines due after CM+12 left out)
   Q = pending qty, V = pending value (NETPR, cost - not the stock's value basis). Pending is as at the
   view's snapshot, not as at a past stock date. Never in TOTAL and not pickable for the sum columns
   (those feed Auto PR's DC / GRT stock). Rows with a PO but no stock still show. */
const PO_MONTHS = 12;
const PO_BANDS = ['PO_OVERDUE', 'PO_CM', ...Array.from({ length: PO_MONTHS }, (_x, i) => `PO_CM${i + 1}`)];
const PO_LOCS = [...PO_BANDS, 'PO_TOTAL'];
/* the row test for one location of ALL_LOCS / PO_LOCS (x carries TAG and ROW_DC = TRIM(ST_CD)) */
function locCond(l) {
  if (l === 'PO_TOTAL') return "STARTSWITH(TAG,'PO_')";
  if (!EXTRA[l]) return `TAG='${l}'`;
  const [t, dc] = EXTRA[l];
  return dc ? `(TAG='${t}' AND ROW_DC='${dc}')` : `TAG='${t}'`;
}
// The RDC report's article types (35; the store report adds 1264 / 1265).
const ART_TYPES = "'1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1240','1241','1242','1243','1250','1251','1260'";
/* The row test: the 35 types, plus 1233 ("Stationary", user 11-Nov-2026) for segment GM only. 1233
   holds real merchandise (pencil boxes, stationery and plastic sets - GM) beside carry bags (NT);
   this page has no segment rule of its own, so the GM test is what keeps the bags out. Needs pv to
   carry SEGMENT and f to be a DAY_WISE_ST_VAR_STOCK-shaped row (SEG).
   12-Nov-2026 (user: "if this is in DC-MJ then add it"): every OTHER type the DC-MJ report counts comes in
   too, unless its segment is NT or MKT - so 1310 Food, 1311 Non Food, 1313 Staples, 1264 / 1265 and any
   GM / APP article filed under a consumable type count, while carry bags, tags, hangers, fixed assets and
   gift items (all NT / MKT) stay out. Measured 11-Nov at the DCs: 703 pcs, ~Rs 18 k. */
const DCMJ_EXTRA_TYPES = "'1233','1264','1265','1310','1311','1313','1510','1511','1512','1513','1516','1518'";
const ART_TYPE_COND = `(UPPER(TRIM(TO_VARCHAR(pv.ARTICLE_TYPE))) IN (${ART_TYPES})` +
  ` OR (TRIM(TO_VARCHAR(pv.ARTICLE_TYPE)) IN (${DCMJ_EXTRA_TYPES})` +
  ` AND UPPER(TRIM(COALESCE(pv.SEGMENT, f.SEG))) NOT IN ('NT', 'MKT')))`;

const q = list => list.map(t => `'${t}'`).join(',');

/* the location a stock row counts under (one of LOCS, or NULL = never read) */
function dcTagExpr() {
  const named = STORAGE.filter(t => t !== 'OTHER');
  const split = SPLIT.filter(t => t !== 'V2R_OTHER');
  return `CASE WHEN STARTSWITH(f.KPI,'PO_') THEN f.KPI ` +   // pending PO rows (poRowsSql)
    `WHEN f.KPI IN (${q(named)}) THEN f.KPI ` +
    `WHEN f.KPI IN (${q(split)}) THEN f.KPI ` +
    `WHEN STARTSWITH(f.KPI,'V2R_') OR STARTSWITH(f.KPI,'V2S_') THEN 'V2R_OTHER' ` +
    `WHEN f.KPI IN (${q(MSA_KPIS)}) THEN 'MSA' ` +
    `WHEN f.KPI IN (${q(GRT_KPIS)}) THEN 'GRT' ` +
    // the other LQ_* / LQL_* are roll-ups of V2R_* / 0001: never read
    `WHEN STARTSWITH(f.KPI,'LQ_') OR STARTSWITH(f.KPI,'LQL_') THEN NULL ` +
    `ELSE 'OTHER' END`;
}

/* Auto PR (02-Nov-2026): DC stock and GRT stock per MAJ_CAT on one date, in THOUSANDS (the MSA GRT
   upload's unit), every active DC added together - the picked locations of this page summed (TOTAL =
   the storage locations). MAJ_CAT as Auto Sale's opening stock reads it: the product master snapshot, else
   the feed (17-Nov-2026; was SAP's V_AKS_ART_MAJCAT first, which keeps retired categories such as
   IBW_SHRN_B_SUIT apart from the IBW_B_SUIT they were merged into, so Auto PR had no row for their stock). */
/* gridCol = one product-master column (Sub-Grid levels); gridExpr = a product-master expression (Gen-Art
   Colour levels, autoPr.js GC_LEVELS — server constants only, never user input) */
function dcStockByCatSql({ date, dcLocs, grtLocs, gridCol = null, gridExpr = null }) {
  if (gridCol && !/^[A-Z0-9_]{1,64}$/.test(String(gridCol))) throw new Error(`Bad grid column "${gridCol}".`);
  if (!gridCol && gridExpr) gridCol = `(${gridExpr})`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error(`DC stock date "${date}" is not YYYY-MM-DD.`);
  const tags = locs => {
    const out = new Set();
    for (const l of locs || []) {
      if (l === 'TOTAL') STORAGE.forEach(t => out.add(t));
      else if (ALL_LOCS.includes(l)) out.add(l);
    }
    return [...out];
  };
  const dc = tags(dcLocs), grt = tags(grtLocs);
  if (!dc.length && !grt.length) throw new Error('Pick at least one DC stock or GRT location.');
  /* As the page's Σ MSA / Σ GRT columns add them NOW (stockLocRouter sTotalSql, since 11-Nov-2026): the
     picked locations summed as they are, negatives included; only a negative total (per MAJ_CAT / grid
     value) becomes 0. Was each location per DC x article row floored at 0 first (the 10-Nov rule), which
     read higher than the page - M_JEANS GRT 18-Nov: 66,457 vs the page's 58,981 (user, 19-Nov-2026:
     "take sum GRT, no need gap"). */
  const all = [...new Set([...dc, ...grt])];
  const lc = l => `L${all.indexOf(l)}`;
  const sumOf = t => (t.length ? `GREATEST(SUM(${t.map(lc).join(' + ')}), 0) / 1000` : '0');
  return `WITH pt AS (SELECT TRIM(ST_CD) ST_CD, TRIM(NVL(ST_TYP,'')) ST_TYP, TRIM(NVL(ST_STAT,'')) ST_STAT FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
dc AS (SELECT ST_CD FROM pt WHERE UPPER(ST_TYP) = 'DC' AND UPPER(ST_STAT) <> 'IN-ACT'),
p AS (
 SELECT f.ST_CD, f.KPI, MAX(f.DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f JOIN dc ON dc.ST_CD = TRIM(f.ST_CD)
 WHERE f.DT <= DATE '${date}'
 GROUP BY 1,2),
pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, ARTICLE_TYPE, SEGMENT, MAJOR_CATEGORY_DESCRIPTION${gridCol ? `, ${gridCol} AS GV` : ''} FROM ${PROD_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1),
x AS (
 SELECT UPPER(TRIM(COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT))) AS MAJ_CAT,${gridCol ? " COALESCE(NULLIF(UPPER(TRIM(pv.GV)), ''), 'NA') AS GRID_VALUE," : ''} ${dcTagExpr()} AS TAG, TRIM(f.ST_CD) AS ROW_DC, f.ARTICLE_NUMBER AS AN, f.STOCK_Q
 FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f
 JOIN p ON p.ST_CD = f.ST_CD AND p.KPI = f.KPI AND p.DT = f.DT
 LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER
 WHERE ${ART_TYPE_COND}
),
y AS (
 SELECT MAJ_CAT,${gridCol ? ' GRID_VALUE,' : ''} ROW_DC, AN, ${all.map(l => `SUM(IFF(${locCond(l)}, STOCK_Q, 0)) AS ${lc(l)}`).join(', ')}
 FROM x WHERE TAG IS NOT NULL AND MAJ_CAT IS NOT NULL GROUP BY ${gridCol ? '1, 2, 3, 4' : '1, 2, 3'}
)
SELECT MAJ_CAT,${gridCol ? ' GRID_VALUE,' : ''} ${sumOf(dc)} AS DC_STK_Q, ${sumOf(grt)} AS GRT_STK_Q
FROM y GROUP BY ${gridCol ? '1, 2' : '1'}`;
}

/* The pending PO lines at the active DCs in the stock rows' shape, so the Group by levels read them
   alike. A PO row's KPI is its band (PO_BANDS).
   NOT UNIONed into the stock rows: a UNION under this report's joins and ~200 sums took Snowflake
   ~4.5 min just to compile (measured 10-Nov-2026: 267 s vs 20 s without PO). Instead the stock and
   the PO are each summed to the Group by grain and the two results FULL JOINed (buildSql). */
/* CALENDAR MONTHS (user, 23-Nov-2026: "divide it into months straight, previous month goes into overdue,
   and current month start from 1st"): PO_OVERDUE = due before the 1st of the stock date's month, PO_CM =
   the whole of that month from the 1st. Was overdue = due before the stock date itself. Same rule as the
   PO Pending page (sf_var_po_pend.py _scope), so the two still match month for month. */
function poSrcSql(date) {
  const band = `IFF(DELIVERY_DATE < DATE_TRUNC('month', DATE '${date}'), 'PO_OVERDUE', ` +
    `IFF(DATEDIFF('month', DATE_TRUNC('month', DATE '${date}'), DELIVERY_DATE) = 0, 'PO_CM', ` +
    `'PO_CM' || DATEDIFF('month', DATE_TRUNC('month', DATE '${date}'), DELIVERY_DATE)))`;
  return `(SELECT TRIM(o.ST_CD) AS ST_CD, ${band} AS KPI, o.ARTICLE_NUMBER, o.GEN_ARTICLE AS GEN_ART_NUMBER,
     NULL::VARCHAR AS SEG, NULL::VARCHAR AS MAJ_CAT, o.PEND_QTY AS STOCK_Q, o.PEND_VAL AS STOCK_V
   FROM V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP o JOIN dc ON dc.ST_CD = TRIM(o.ST_CD)
   WHERE o.PEND_QTY > 0 AND o.PO_DATE <= DATE '${date}'
     AND o.DELIVERY_DATE <= LAST_DAY(DATEADD('month', ${PO_MONTHS}, DATE '${date}'))) f`;
}
const STOCK_SRC = `V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f
 JOIN p ON p.ST_CD = f.ST_CD AND p.KPI = f.KPI AND p.DT = f.DT`;

function buildSql(o) {
  const dmap = Object.fromEntries(DIMS);
  const dims = o.groupBy;
  const needGp = dims.includes('GEN_ART_DESC');
  const needRvs = dims.includes('RVS_SEG');
  const where = [];
  const st = sqlList(o.stores), mc = sqlList(o.majCat), dv = sqlList(o.div);
  if (st.length) where.push(`TRIM(f.ST_CD) IN (${st.join(',')})`);
  if (mc.length) where.push(`UPPER(TRIM(COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT))) IN (${mc.join(',')})`);
  if (dv.length) where.push(`UPPER(TRIM(pv.DIVISION)) IN (${dv.join(',')})`);

  const tagExpr = dcTagExpr();

  const measOf = locs => locs.flatMap(t => {
    const c = locCond(t);
    return [`ROUND(SUM(IFF(${c},STOCK_Q,0)), 4) AS "Q_${t}"`, `ROUND(SUM(IFF(${c},STOCK_V,0)), 4) AS "V_${t}"`];
  });
  const stockMeas = [...measOf(ALL_LOCS),
    `ROUND(SUM(IFF(TAG IN (${q(STORAGE)}),STOCK_Q,0)), 4) AS "Q_TOTAL"`, `ROUND(SUM(IFF(TAG IN (${q(STORAGE)}),STOCK_V,0)), 4) AS "V_TOTAL"`];
  const poMeas = measOf(PO_LOCS);
  const mnames = ALL_LOCS.concat(PO_LOCS, ['TOTAL']).flatMap(t => [`Q_${t}`, `V_${t}`]);
  const mcols = mnames.map(c => `"${c}"`);
  // one grain row per dims: the stock side and the PO side summed separately, then joined
  const xOf = (src) => `
 SELECT ${dims.map(d => `COALESCE(NULLIF(TRIM(TO_VARCHAR(${dmap[d]})), ''), 'NA') AS ${d}`).join(', ')}, ${tagExpr} AS TAG, TRIM(f.ST_CD) AS ROW_DC, f.STOCK_V, f.STOCK_Q
 FROM ${src}
 LEFT JOIN sm ON sm.ST_CD = TRIM(f.ST_CD)
 LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER` + (needGp ? `
 LEFT JOIN gp ON gp.GEN_ART_NUMBER = f.GEN_ART_NUMBER` : '') +
  (needRvs ? `
 ${rvsJoin('COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT)')}` : '') + `
 WHERE ${ART_TYPE_COND}` +
  (where.length ? `\n  AND ${where.join('\n  AND ')}` : '');

  return `WITH pt AS (SELECT TRIM(ST_CD) ST_CD, TRIM(NVL(ST_TYP,'')) ST_TYP, TRIM(NVL(ST_STAT,'')) ST_STAT FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
dc AS (SELECT ST_CD FROM pt WHERE UPPER(ST_TYP) = 'DC' AND UPPER(ST_STAT) <> 'IN-ACT'),
p AS (
 SELECT f.ST_CD, f.KPI, MAX(f.DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f JOIN dc ON dc.ST_CD = TRIM(f.ST_CD)
 WHERE f.DT <= DATE '${o.date}'
 GROUP BY 1,2),
sm AS (SELECT TRIM(ST_CD) ST_CD, ST_NM, RDC_CD FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, ARTICLE_TYPE, DIVISION, MAJOR_CATEGORY_DESCRIPTION, MERCHANDISE_CATEGORY_CODE, MERCHANDISE_CATEGORY_DESCRIPTION, MRP, M_FAB_MAIN_MVGR_1, M_FAB_MAIN_MVGR_2, M_FIT, M_WEAVE_01, M_WEAVE_02, VENDOR_CODE, VENDOR_NAME, NEW_COLOR_CODE, NEW_SIZE_DESC, RANGE_SEGMENT, SEGMENT, SUB_DIVISION FROM ${PROD_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` +
  (needGp ? `,
gp AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) GEN_ART_NUMBER, ARTICLE_DESCRIPTION AS GEN_ART_DESC FROM ${PROD_TBL} WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) = TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` : '') +
  (needRvs ? `,
${RVS_CTE}` : '') + `,
xs AS (${xOf(STOCK_SRC)}
),
xp AS (${xOf(poSrcSql(o.date))}
),
sa AS (SELECT ${dims.join(', ')}, ${stockMeas.join(', ')} FROM xs WHERE TAG IS NOT NULL GROUP BY ${dims.join(', ')}),
pa AS (SELECT ${dims.join(', ')}, ${poMeas.join(', ')} FROM xp GROUP BY ${dims.join(', ')}),
j AS (SELECT * FROM sa FULL OUTER JOIN pa USING (${dims.join(', ')})),
agg AS (SELECT GROUPING(${dims[0]}) AS "_G", ${dims.join(', ')}, ${mnames.map(c => `NVL(SUM("${c}"), 0) AS "${c}"`).join(', ')} FROM j GROUP BY GROUPING SETS ((${dims.join(', ')}), ()))
SELECT "_G", COUNT(*) OVER (PARTITION BY "_G") AS "_N", ${dims.map(d => `TO_VARCHAR(${d}) AS ${d}`).join(', ')}, ${mcols.join(', ')}
FROM agg ORDER BY "_G" DESC, "Q_TOTAL" DESC NULLS LAST ${o.limit ? `LIMIT ${o.limit + 1}` : ''}`;
}

/* PO_CM / PO_CM1..12 shown as PO_PENDING_<MON>-<YY> off a load's stock date (user, 12-Nov-2026), the same
   name AksDcStockLoc.jsx `poLabel` gives on screen: on a 09-Nov-2026 load PO_CM = PO_PENDING_NOV-26,
   PO_CM1 = PO_PENDING_DEC-26 ... PO_CM12 = PO_PENDING_NOV-27. PO_OVERDUE and every other column keep their code. */
const PO_MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function poLabel(code, date) {
  const m = /^PO_CM(\d*)$/.exec(code);
  if (!m || !/^\d{4}-\d{2}/.test(date || '')) return undefined;
  const i = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + Number(m[1] || 0);
  return `PO_PENDING_${PO_MON[i % 12]}-${String(Math.floor(i / 12) % 100).padStart(2, '0')}`;
}

const router = makeStockLocRouter({
  slug: 'dc-stock-loc', tag: 'dc-stock-loc',
  table: 'SLV_DC_STOCK_LOC_SNAP', metaTbl: 'SLV_DC_STOCK_LOC_META', setTbl: 'SLV_DC_STOCK_LOC_SETTINGS',
  // PO_LOCS: shown, never pickable for the sums (Auto PR reads those as DC / GRT stock)
  dims: DIMS.map(x => x[0]), cols: ALL_LOCS.concat(PO_LOCS, 'TOTAL'), pickable: ALL_LOCS,
  extraState: { inTotal: STORAGE },
  // two user-picked sums (user, 06-Nov-2026). S_TOTAL keeps the old S.TOTAL pick, now named MSA.
  sums: [{ key: 'S_TOTAL', label: 'Σ MSA' }, { key: 'S_GRT', label: 'Σ GRT' }],
  colLabel: poLabel,
  buildSql,
});

module.exports = router;
module.exports._buildSql = buildSql;
module.exports.dcStockByCatSql = dcStockByCatSql;
module.exports.DC_LOCS = ALL_LOCS.concat('TOTAL');
module.exports.DIMS = DIMS.map(x => x[0]);   // the full Group by list (db-scripts/539 generator)
