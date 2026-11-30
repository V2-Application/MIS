'use strict';
/* ============================================================================
   akash/storeStockMth.js — AKASH SIR MODULE : Planning > Open Stock >
   Store Stock (Monthly)
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET  /st-stock-mth/last      months on offer, saved loads, one load's rows (?key=)
     POST /st-stock-mth/load      run the report for the picked months (background)
     POST /st-stock-mth/filter    header filters over a whole saved load
     GET  /st-stock-mth/distinct  one header filter's values
     PUT  /st-stock-mth/s-total   the S.TOTAL locations
   The routes and saved loads live in mthStockRouter.js, shared with DC Stock (Monthly).

   Store Stock's month-wise twin: CLOSING stock of each picked month (month-end;
   the running month = its latest day), split by storage location, grouped by
   any level of the product hierarchy. Rules as the day-wise page: STORE type,
   no NT / MKT segment, the same 37 article types — except that a store closed
   SINCE is still counted in the months it held stock (the day-wise page drops
   stores that are IN-ACT today).

   Source BRONZE.ET_STOCK_DATA (LABST / LABST_DMBTR), so only real SAP storage
   locations: the hub / PRD / LQ_V02 / LQB transit columns of the day-wise page
   are not here, and TOTAL is the store locations only.
   ============================================================================ */

const { makeMthStockRouter, monthSql } = require('./mthStockRouter');

const SITE = [['ST_CD', 'f.ST_CD'], ['ST_NM', 'pt.ST_NM']];
const PROD = ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'MC_CODE', 'MC_DESC', 'GEN_ART_NUMBER', 'GEN_ART_DESC', 'ARTICLE_NUMBER',
  'MRP', 'REG_SEG', 'RVS_SEG', 'NEW_SIZE_DESC', 'NEW_COLOR_CODE', 'M_FIT', 'M_FAB_MAIN_MVGR_1', 'M_FAB_MAIN_MVGR_2', 'M_WEAVE_01', 'M_WEAVE_02',
  'VENDOR_CODE', 'VENDOR_NAME'];
const LOCS = ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0011', '0013', '0014', '0016', '0017', '0099'];
// the day-wise page's total store stock, without the hub / transit rows ET_STOCK_DATA does not carry
const IN_TOTAL = ['0001', '0002', '0004', '0005', '0006', '0017', '0099'];
const ART_TYPES = "'1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1240','1241','1242','1243','1250','1251','1260','1264','1265'";

const SPEC = {
  siteType: 'STORE', siteDims: SITE, locs: LOCS, inTotal: IN_TOTAL, artTypes: ART_TYPES, segRule: true,
  tagExpr: 'e.LGORT',
  lgortWhere: `e.LGORT IN (${LOCS.map(l => `'${l}'`).join(',')})`,
};
const buildSql = o => monthSql(o, SPEC);

const router = makeMthStockRouter({
  slug: 'st-stock-mth', tag: 'st-stock-mth',
  table: 'SLV_ST_STOCK_MTH_SNAP', metaTbl: 'SLV_ST_STOCK_MTH_META', setTbl: 'SLV_ST_STOCK_MTH_SETTINGS',
  dims: [...SITE.map(x => x[0]), ...PROD], locs: LOCS, inTotal: IN_TOTAL,
  buildSql,
});

module.exports = router;
module.exports._buildSql = buildSql;
