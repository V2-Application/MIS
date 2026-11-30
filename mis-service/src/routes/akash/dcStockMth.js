'use strict';
/* ============================================================================
   akash/dcStockMth.js — AKASH SIR MODULE : Planning > Open Stock >
   DC Stock (Monthly)
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload: /dc-stock-mth/{last,load,filter,distinct,s-total}
   (mthStockRouter.js, shared with Store Stock (Monthly)).

   DC Stock's month-wise twin: CLOSING stock of each picked month at every DC
   (DH24, DK04, DW01 …), split by storage location. Rules as the day-wise page:
   DC type, its 35 article types — a DC closed since still counts in the months
   it held stock.

   Source BRONZE.ET_STOCK_DATA, so the storage locations only: 0001, 0014,
   0031, 0032, 0033, 0036, 0044, 0099 and OTHER (any other location at a DC).
   The PRD / hub, LQB, V2R split and MSA / GRT columns of the day-wise page are
   derived rows ET_STOCK_DATA does not carry — they are not on this page.
   ============================================================================ */

const { makeMthStockRouter, monthSql } = require('./mthStockRouter');

const SITE = [['DC_CD', 'f.ST_CD'], ['DC_NM', 'pt.ST_NM'], ['RDC_CD', 'pt.RDC_CD']];
const PROD = ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'MC_CODE', 'MC_DESC', 'GEN_ART_NUMBER', 'GEN_ART_DESC', 'ARTICLE_NUMBER',
  'MRP', 'REG_SEG', 'RVS_SEG', 'NEW_SIZE_DESC', 'NEW_COLOR_CODE', 'M_FIT', 'M_FAB_MAIN_MVGR_1', 'M_FAB_MAIN_MVGR_2', 'M_WEAVE_01', 'M_WEAVE_02',
  'VENDOR_CODE', 'VENDOR_NAME'];
const NAMED = ['0001', '0014', '0031', '0032', '0033', '0036', '0044', '0099'];
const LOCS = [...NAMED, 'OTHER'];
const ART_TYPES = "'1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1240','1241','1242','1243','1250','1251','1260'";

const SPEC = {
  siteType: 'DC', siteDims: SITE, locs: LOCS, inTotal: LOCS, artTypes: ART_TYPES, segRule: false,
  tagExpr: `IFF(e.LGORT IN (${NAMED.map(l => `'${l}'`).join(',')}), e.LGORT, 'OTHER')`,
};
const buildSql = o => monthSql(o, SPEC);

const router = makeMthStockRouter({
  slug: 'dc-stock-mth', tag: 'dc-stock-mth',
  table: 'SLV_DC_STOCK_MTH_SNAP', metaTbl: 'SLV_DC_STOCK_MTH_META', setTbl: 'SLV_DC_STOCK_MTH_SETTINGS',
  dims: [...SITE.map(x => x[0]), ...PROD], locs: LOCS, inTotal: LOCS,
  buildSql,
});

module.exports = router;
module.exports._buildSql = buildSql;
