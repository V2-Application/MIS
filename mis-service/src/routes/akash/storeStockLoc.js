'use strict';
/* ============================================================================
   akash/storeStockLoc.js — AKASH SIR MODULE : Planning > Open Stock > Store Stock
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET  /st-stock-loc/last     saved dates + one date's rows (?date=), build state
     POST /st-stock-loc/load     run the report for the picked options (background)
     PUT  /st-stock-loc/s-total  the S.TOTAL locations
   The routes, saved loads and S.TOTAL live in stockLocRouter.js, shared with DC Stock.

   Store stock BY LOCATION on one date — the "Store Stock by Location" artifact
   (claude.ai/artifact/Q6GadXKgXy2tabb1B63pKy) brought into the app. Same SQL,
   same rules as the MIS store-wise-var-article report: STORE type, not IN-ACT,
   no NT/MKT segment, the ST-MJ report's 44 article types. Each location uses its latest load
   on or before the date.

   ── ONE SAVED LOAD PER STOCK DATE, REPLACED WHEN THAT DATE IS LOADED AGAIN ──
   Each date's load lives in its own table, SLV_ST_STOCK_LOC_SNAP_<YYYYMMDD>
   (group-by columns differ between loads, so one shared table cannot hold them),
   listed in SLV_ST_STOCK_LOC_META. The page offers the saved dates as a
   dropdown. Loading a date again builds into <table>_BUILD and SWAPs it in, so
   that date's old rows are dropped, never stacked; other dates stay as they are.
   ============================================================================ */

// PROD_TBL: the product master snapshot MIS reads (stockLocRouter.js)
const { makeStockLocRouter, sqlList, RVS_SEG_EXPR, RVS_CTE_UP: RVS_CTE, rvsJoin, PROD_TBL } = require('./stockLocRouter');

// ── the report, as the artifact builds it ─────────────────────────────────────
const DIMS = [
  ['ST_CD', 'TRIM(f.ST_CD)'], ['ST_NM', 'sm.ST_NM'], ['SEG', 'COALESCE(pv.SEGMENT, f.SEG)'],
  ['DIV', 'pv.DIVISION'], ['SUB_DIV', 'pv.SUB_DIVISION'], ['MAJ_CAT', 'COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT)'],
  ['MC_CODE', 'pv.MERCHANDISE_CATEGORY_CODE'], ['MC_DESC', 'pv.MERCHANDISE_CATEGORY_DESCRIPTION'],
  ['GEN_ART_NUMBER', 'f.GEN_ART_NUMBER'], ['GEN_ART_DESC', 'gp.GEN_ART_DESC'], ['ARTICLE_NUMBER', 'f.ARTICLE_NUMBER'],
  ['MRP', 'pv.MRP'], ['REG_SEG', 'pv.RANGE_SEGMENT'], ['RVS_SEG', RVS_SEG_EXPR], ['NEW_SIZE_DESC', 'pv.NEW_SIZE_DESC'],
  ['NEW_COLOR_CODE', 'pv.NEW_COLOR_CODE'], ['M_FIT', 'pv.M_FIT'], ['M_FAB_MAIN_MVGR_1', 'pv.M_FAB_MAIN_MVGR_1'],
  ['M_FAB_MAIN_MVGR_2', 'pv.M_FAB_MAIN_MVGR_2'], ['M_WEAVE_01', 'pv.M_WEAVE_01'], ['M_WEAVE_02', 'pv.M_WEAVE_02'],
  ['VENDOR_CODE', 'pv.VENDOR_CODE'], ['VENDOR_NAME', 'pv.VENDOR_NAME'],
];
/* 0099 SPLIT BY SITE TYPE (user, 03-Nov-2026), as SILVER.VW_MIS_RDC_VAR_ARTICLE_PLANNING does it:
   0099_STORE = 0099 at STORE sites (the same rows as the 0099 column), 0099_HUB / 0099_DC = 0099 at
   HUB / DC sites. Those sites are not stores, so they come in as rows of their own (ST_CD = the hub
   or DC code) that carry only these two columns.
   0099_HUB STORE-WISE (user, 05-Nov-2026): a hub's 0099 (sent from the RDC, not yet GRC'd at the hub) is
   moved onto the stores its cartons are for. Cartons sent on or before the date that the hub GRC'd after
   it (GOLD.HUB_GRC_HU_ART) or that are still on the road (GOLD.HUB_INTRANSIT_HU_ART) give hub x store x
   article qty; each hub x article's 0099 goes to those stores in that proportion (capped at the 0099 qty,
   value pro rata). What no carton accounts for stays on the hub's own row, so the column total is unchanged. */
/* MTD_STO (user, 27-Nov-2026): DO_QTY of BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF per RECEIVING store (STORE) x
   article. That table holds ONE picking list - the latest PUR_DATE, replaced daily - so the column is
   always that list as it stands, whatever date is loaded (user's pick: no month sum, because every open
   DO is listed again each day and a sum would count it once per day). The source has no value, so V is
   qty x the article's own stock rate in this load (SUM(STOCK_V) / SUM(STOCK_Q) over its positive stock
   rows); an article with no stock in the load gets V 0.
   IN TOTAL (user, 27-Nov-2026: "add it in total and hub/dc total", Auto Sale too): TOTAL is no longer
   the MIS TOTAL_STORE_STOCK alone - it is that plus MTD_STO, and Auto Sale (Ajay)'s opening stock, which
   reads Q_TOTAL of the picked load (autoSaleAjay.js), takes it in from loads run after this change. */
const LOCS = ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0011', '0013', '0014', '0016', '0017', '0099',
  '0099_STORE', '0099_HUB', '0099_DC',
  'DH24_PRD', 'DW01_PRD', 'PTL', 'F_HUBPRD', 'G_HUBPRD', 'SDC_V01', 'SDC_V04', 'MTD_STO', 'LQ_V02'];
// the rows (TAGs) a column adds up, where that is not just its own name
const COL_TAGS = { '0099_STORE': ['0099'] };
// Total store stock = the MIS TOTAL_STORE_STOCK exactly (user, 11-Nov-2026: "exact match with ST-MJ"),
// ml-engine sf_var_combined.py COMPOSITE_TAGS, which Auto Sale's opening stock (autoSaleNewTrf.js
// OPEN_STK_LOCS) and Store Stock Monthly already use. 0008, 0009 and LQB_TRANSIT were dropped there on
// 03-Nov-2026 but had stayed in here; 0099_HUB / 0099_DC (hub and DC rows, not this store's) are out
// too. 0099 here is 0099 at stores, i.e. MIS 0099_STORE. The other columns are still shown.
const IN_TOTAL = ['0001', '0002', '0004', '0005', '0006', '0017', '0099',
  'DH24_PRD', 'DW01_PRD', 'F_HUBPRD', 'G_HUBPRD', 'MTD_STO'];
/* 1233 ("Stationary", user 11-Nov-2026): pencil boxes, stationery and plastic sets (segment GM) are
   real merchandise filed under it, ~₹3.5 Cr of store 0001 on 10-Nov that the page was dropping. Its
   carry bags are segment NT, so the no-NT/MKT rule below still keeps them out.
   12-Nov-2026 (user: "same for ST-MJ and Store Stock, avoid NT/MKT"): the list is now exactly the ST-MJ
   report's article types, so the consumable / asset types 1510-1518 are in too and the no-NT/MKT rule
   decides - pamphlets, tags, hangers, carry bags, fixed assets and gift items (all NT / MKT) stay out, any
   GM / APP article filed under them would count (none at stores on 11-Nov). 1310 / 1311 / 1313 are not in
   ST-MJ, so they are not here either. */
const ART_TYPES = "'1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1233','1240','1241','1242','1243','1250','1251','1260','1264','1265','1510','1511','1512','1513','1516','1518'";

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

  const tagExpr =
    "CASE WHEN f.HUBX THEN '0099_HUB' WHEN f.KPI IN ('0001','0002','0003','0004','0005','0006','0007','0009','0011','0013','0016','0017','0008','0014','0099') AND pt.ST_TYP='STORE' THEN f.KPI " +
    "WHEN f.KPI = '0099' AND pt.ST_TYP IN ('HUB','DC') THEN '0099_' || pt.ST_TYP " +
    "WHEN f.KPI IN ('DH24_PRD','DW01_PRD','PTL','F_HUBPRD','G_HUBPRD','SDC_V01','SDC_V04','LQB_TRANSIT','MTD_STO') THEN f.KPI " +
    "WHEN f.KPI = 'LQ_' || RIGHT(TRIM(f.ST_CD),3) AND pt.ST_TYP='STORE' AND pt.ST_STAT<>'IN-ACT' THEN 'LQ_V02' END";

  /* Kept to 4 decimals, never rounded per row (user, 12-Nov-2026: match ST-MJ exactly). A load row is
     one article, and stock can be fractional (0.5 of a pack): rounding each article before the page
     adds them up showed six 0.5s as 6 instead of 3 (HN13 x M_W_TRSR was 3 pieces above ST-MJ on 10-Nov).
     Sums are now exact and only the number on screen / in an export is rounded. */
  const meas = [];
  for (const t of LOCS) {
    const tags = (COL_TAGS[t] || [t]).map(x => `'${x}'`).join(',');
    meas.push(`ROUND(SUM(IFF(TAG IN (${tags}),STOCK_Q,0)), 4) AS "Q_${t}"`, `ROUND(SUM(IFF(TAG IN (${tags}),STOCK_V,0)), 4) AS "V_${t}"`);
  }
  const tot = IN_TOTAL.map(t => `'${t}'`).join(',');
  meas.push(`ROUND(SUM(IFF(TAG IN (${tot}),STOCK_Q,0)), 4) AS "Q_TOTAL"`, `ROUND(SUM(IFF(TAG IN (${tot}),STOCK_V,0)), 4) AS "V_TOTAL"`);
  const mcols = LOCS.concat(['TOTAL']).flatMap(t => [`"Q_${t}"`, `"V_${t}"`]);

  return `WITH p AS (
 SELECT ST_CD, KPI, MAX(DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK
 WHERE DT <= DATE '${o.date}' AND (KPI IN ('0001','0002','0003','0004','0005','0006','0007','0009','0011','0013','0016','0017','0099','0008','0014','DH24_PRD','DW01_PRD','PTL','F_HUBPRD','G_HUBPRD','SDC_V01','SDC_V04','LQB_TRANSIT') OR STARTSWITH(KPI,'LQ_'))
 GROUP BY 1,2),
pt AS (SELECT TRIM(ST_CD) ST_CD, TRIM(NVL(ST_TYP,'')) ST_TYP, TRIM(NVL(ST_STAT,'')) ST_STAT FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, ARTICLE_TYPE, DIVISION, MAJOR_CATEGORY_DESCRIPTION, MERCHANDISE_CATEGORY_CODE, MERCHANDISE_CATEGORY_DESCRIPTION, MRP, M_FAB_MAIN_MVGR_1, M_FAB_MAIN_MVGR_2, M_FIT, M_WEAVE_01, M_WEAVE_02, VENDOR_CODE, VENDOR_NAME, NEW_COLOR_CODE, NEW_SIZE_DESC, RANGE_SEGMENT, SEGMENT, SUB_DIVISION FROM ${PROD_TBL} QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` +
  (needGp ? `,
gp AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) GEN_ART_NUMBER, ARTICLE_DESCRIPTION AS GEN_ART_DESC FROM ${PROD_TBL} WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) = TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)` : '') +
  (needRvs ? `,
${RVS_CTE}` : '') + `,
f0 AS (SELECT r.*, FALSE AS HUBX FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK r JOIN p ON p.ST_CD = r.ST_CD AND p.KPI = r.KPI AND p.DT = r.DT),
hg AS (SELECT TRIM(HUB_CODE) HUB, LTRIM(HU,'0') HU, TRIM(STORE_CODE) ST, TRY_TO_NUMBER(LTRIM(ARTICLE,'0')) AN, QTY
 FROM V2RETAIL.GOLD.HUB_GRC_HU_ART WHERE INVOICE_DATE::DATE <= DATE '${o.date}' AND GRC_DATE::DATE > DATE '${o.date}'),
ht AS (SELECT HUB, ST, AN, SUM(QTY) T FROM (
  SELECT HUB, ST, AN, QTY FROM hg
  UNION ALL
  SELECT TRIM(HUB_CODE), TRIM(FINAL_DEST), TRY_TO_NUMBER(LTRIM(ARTICLE,'0')), QTY FROM V2RETAIL.GOLD.HUB_INTRANSIT_HU_ART
  WHERE PGI_DATE::DATE <= DATE '${o.date}' AND LTRIM(HU,'0') NOT IN (SELECT HU FROM hg))
 GROUP BY 1,2,3 HAVING SUM(QTY) > 0),
hr AS (SELECT r.*, t.ST, t.T, SUM(t.T) OVER (PARTITION BY r.ST_CD, r.ARTICLE_NUMBER) TT
 FROM f0 r JOIN pt ON pt.ST_CD = TRIM(r.ST_CD) AND pt.ST_TYP = 'HUB' JOIN ht t ON t.HUB = TRIM(r.ST_CD) AND t.AN = r.ARTICLE_NUMBER
 WHERE r.KPI = '0099' AND r.STOCK_Q > 0),
f AS (
 SELECT f0.* REPLACE (IFF(k.TT IS NULL, f0.STOCK_Q, f0.STOCK_Q - LEAST(k.TT, f0.STOCK_Q)) AS STOCK_Q,
   f0.STOCK_V::NUMBER(38,4) * IFF(k.TT IS NULL, 1, (f0.STOCK_Q - LEAST(k.TT, f0.STOCK_Q)) / f0.STOCK_Q) AS STOCK_V)
 FROM f0 LEFT JOIN (SELECT DISTINCT ST_CD, KPI, ARTICLE_NUMBER, TT FROM hr) k ON k.ST_CD = f0.ST_CD AND k.KPI = f0.KPI AND k.ARTICLE_NUMBER = f0.ARTICLE_NUMBER
 WHERE k.TT IS NULL OR k.TT < f0.STOCK_Q   -- a hub row fully moved to stores is dropped
 UNION ALL
 SELECT hr.* EXCLUDE (ST, T, TT) REPLACE (hr.ST AS ST_CD, IFF(hr.TT > hr.STOCK_Q, hr.STOCK_Q * hr.T / hr.TT, hr.T) AS STOCK_Q,
   hr.STOCK_V::NUMBER(38,4) * IFF(hr.TT > hr.STOCK_Q, hr.T / hr.TT, hr.T / hr.STOCK_Q) AS STOCK_V, TRUE AS HUBX)
 FROM hr
 UNION ALL
 -- MTD_STO: the picking list's DO_QTY on the receiving store (see LOCS). Same column order as f0.
 SELECT DATE '${o.date}', s.ST_CD, s.AN, ga.GA, NULL, NULL, NULL, NULL, NULL, 'MTD_STO', 'ZWM_PICKING_PEN_PRD_RFC_SF',
   s.Q * NVL(rt.R, 0), s.Q, NULL, NULL, NULL, NULL, FALSE
 FROM (SELECT TRIM(STORE) ST_CD, TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) AN, SUM(DO_QTY) Q
       FROM V2RETAIL.BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF
       WHERE NVL(TRIM(STORE),'') <> '' AND TRY_TO_NUMBER(LTRIM(TRIM(MATERIAL),'0')) IS NOT NULL
       GROUP BY 1,2 HAVING SUM(DO_QTY) <> 0) s
 LEFT JOIN (SELECT ARTICLE_NUMBER AN, SUM(STOCK_V) / NULLIF(SUM(STOCK_Q), 0) R FROM f0 WHERE STOCK_Q > 0 GROUP BY 1) rt ON rt.AN = s.AN
 LEFT JOIN (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, MAX(TRY_TO_NUMBER(GEN_ARTICLE_NUMBER)) GA FROM ${PROD_TBL} GROUP BY 1) ga ON ga.AN = s.AN),
x AS (
 SELECT ${dims.map(d => `COALESCE(NULLIF(TRIM(TO_VARCHAR(${dmap[d]})), ''), 'NA') AS ${d}`).join(', ')}, ${tagExpr} AS TAG, f.STOCK_V, f.STOCK_Q
 FROM f
 LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER sm ON TRIM(sm.ST_CD) = TRIM(f.ST_CD)
 LEFT JOIN pt ON pt.ST_CD = TRIM(f.ST_CD)
 LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER` + (needGp ? `
 LEFT JOIN gp ON gp.GEN_ART_NUMBER = f.GEN_ART_NUMBER` : '') +
  (needRvs ? `
 ${rvsJoin('COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT)')}` : '') + `
 WHERE UPPER(TRIM(TO_VARCHAR(pv.ARTICLE_TYPE))) IN (${ART_TYPES})
  AND (f.HUBX OR UPPER(TRIM(TO_VARCHAR(sm.ST_STAT))) <> 'IN-ACT' OR sm.ST_STAT IS NULL)
  AND (f.HUBX OR UPPER(TRIM(TO_VARCHAR(IFF(pt.ST_CD IS NULL,'UNMAPPED',NULLIF(pt.ST_TYP,''))))) = 'STORE'
       OR (f.KPI = '0099' AND pt.ST_TYP IN ('HUB','DC')))
  AND (UPPER(TRIM(TO_VARCHAR(COALESCE(pv.SEGMENT,f.SEG)))) NOT IN ('NT','MKT') OR COALESCE(pv.SEGMENT,f.SEG) IS NULL)` +
  (where.length ? `\n  AND ${where.join('\n  AND ')}` : '') + `
),
agg AS (SELECT GROUPING(${dims[0]}) AS "_G", ${dims.join(', ')}, ${meas.join(', ')} FROM x WHERE TAG IS NOT NULL GROUP BY GROUPING SETS ((${dims.join(', ')}), ()))
SELECT "_G", COUNT(*) OVER (PARTITION BY "_G") AS "_N", ${dims.map(d => `TO_VARCHAR(${d}) AS ${d}`).join(', ')}, ${mcols.join(', ')}
FROM agg ORDER BY "_G" DESC, "Q_TOTAL" DESC NULLS LAST ${o.limit ? `LIMIT ${o.limit + 1}` : ''}`;
}

const router = makeStockLocRouter({
  slug: 'st-stock-loc', tag: 'st-stock-loc',
  table: 'SLV_ST_STOCK_LOC_SNAP', metaTbl: 'SLV_ST_STOCK_LOC_META', setTbl: 'SLV_ST_STOCK_LOC_SETTINGS',
  dims: DIMS.map(x => x[0]), cols: LOCS.concat('TOTAL'), pickable: LOCS,
  extraState: { inTotal: IN_TOTAL },
  buildSql,
});

module.exports = router;
module.exports._buildSql = buildSql;
module.exports.DIMS = DIMS.map(x => x[0]);   // the full Group by list (db-scripts/539 generator)
