"""Gen-clr (generic article x colour) level for the dashboard, under major category (MC level skipped).

    python gen_art.py 2026-09-30

Writes sql/art_genclr.sql (metrics + attributes) and sql/art_genclr_stores.sql (store availability) for the
MIS report anchor date. Selection per major category: top 20 by MTD sales + top 5 by store stock (K_0001).
"""
import sys

MIS_END = sys.argv[1] if len(sys.argv) > 1 else '2026-09-30'
N_SALE, N_STK = 20, 5

CORE = [('GEN_ARTICLE_DESC', 'Description'), ('SUB_CATEGORY_DESCRIPTION', 'Sub-category'),
        ('MERCHANDISE_CATEGORY_CODE', 'MC'), ('MERCHANDISE_CATEGORY_DESCRIPTION', 'MC name'), ('RANGE_SEGMENT', 'Range'),
        ('NATURE_OF_ARTICLE', 'Nature'), ('SSN', 'Season'), ('ART_STATUS', 'Status'), ('VENDOR_DESIGN', 'Vendor design'),
        ('VENDOR_NAME', 'Vendor'), ('VENDOR_CITY', 'Vendor city'), ('ARTICLE_COST', 'Cost'), ('SIZE_DIMENSION', 'Size dimension'),
        ('ARTICLE_TYPE', 'Article type')]
M_ATTRS = """M_ACC_COL M_ADD_ACC M_ADD_ACC1 M_BLT_MAIN_STYLE M_BLT_SIZE M_BTM_FOLD M_BTN_MAIN_MVGR M_BUYING_TYPE M_COLLAR M_COLLAR_SIZE
M_COUNT M_DC_EDGE_LOOP M_DC_SUB_STYLE M_EMB_TYPE M_EMBROIDERY M_FAB M_FAB_WEIGHT M_FAB2 M_FIT M_FO_BTN_STYLE M_GSM M_LENGTH M_LYCRA
M_MACRO_MVGR M_MAIN_MVGR M_MAIN_STYLE M_NECK_BAND M_NECK_BAND_STYLE M_OUNZ M_PATCH_TYPE M_PATCHES M_PATTERN M_PD M_PLACEMENT M_PLACKET
M_POCKET M_PRINT_PLACEMENT M_PRINT_STYLE M_PRINT_TYPE M_SET M_SHADE M_SLEEVES_MAIN_STYLE M_SUB_STYLE_BLT M_SUB_STYLE_BTN_CLR M_WASH
M_WASH_COLOR M_WEAVE_1 M_WEAVE_2 M_WEAVE_3 M_YARN M_ZIP M_ZIP_COL M_FAB_DIV M_YARN_02 M_COMPOSITION M_CONSTRUCTION M_FINISH
M_FAB_MAIN_MVGR_1 M_FAB_MAIN_MVGR_2 M_WEAVE_01 M_WEAVE_02 M_NECK_TYPE M_NECK_STYLE M_COLLAR_TYPE M_BLT_TYPE M_BLT_STYLE M_BODY_STYLE
M_DC_STYLE M_ZIP_TYPE M_BTN_TYPE M_PATCH_STYLE M_PATCHE_TYPE M_EMBROIDERY_STYLE M_FAB_VDR M_IMP_ATBT M_WIDTH M_COLLAR_STYLE
M_NO_OF_POCKET M_SLEEVE_FOLD M_HTRF_STYLE M_BTN_CLR M_DC_SHAPE M_HTRF_TYPE M_EMB_PLACEMENT M_AGE_GROUP M_EXTRA_POCKET""".split()


def label(c):
    return c[2:].replace('_', ' ').capitalize()


def pair(col, lab):  # NULL for blank / NA / '-' / '0', so ARRAY_CONSTRUCT_COMPACT drops it
    return f"'{lab}: '||NULLIF(NULLIF(NULLIF(NULLIF(TRIM(g.{col}),''),'NA'),'-'),'0')"


CORE_ATTR = "ARRAY_TO_STRING(ARRAY_CONSTRUCT_COMPACT(" + ', '.join(pair(c, l) for c, l in CORE) + "), ' | ')"
M_ATTR = "ARRAY_TO_STRING(ARRAY_CONSTRUCT_COMPACT(" + ', '.join(pair(c, label(c)) for c in M_ATTRS) + "), ' | ')"

W = ['TD', 'LAST_7DAYS', 'LAST_4WEEK', 'MTD', 'QTR', 'YTD', 'LYSP_MONTH']
A = {'TD': 'TD', 'LAST_7DAYS': 'L7D', 'LAST_4WEEK': 'L4W', 'MTD': 'MTD', 'QTR': 'QTR', 'YTD': 'YTD', 'LYSP_MONTH': 'LYM'}
K = [('0001', 'STORE'), ('0099_DC', 'DC'), ('0099_HUB', 'HUB'), ('MSA', 'MSA'), ('GRT', 'GRT')]


def div(a, b):
    return f"(({a})/NULLIF({b},0))"


base = []
for w in W:
    for m, s in [('SALE_V', 'SV'), ('SALE_Q', 'SQ'), ('GM_V', 'GM'), ('DISCOUNT_V', 'DV')]:
        base.append(f"SUM(v.S_{w}__{m}) {A[w]}_{s}")
for k, s in K:
    base += [f"SUM(v.K_{k}__STOCK_V) {s}_STK_V", f"SUM(v.K_{k}__STOCK_Q) {s}_STK_Q"]
out = []
for w in W:
    a = A[w]
    out += [f"ROUND({a}_SV,0) {a}_SALE_V", f"ROUND({a}_SQ,0) {a}_SALE_Q", f"ROUND({a}_GM,0) {a}_GM_V",
            f"ROUND({div(a + '_GM', a + '_SV')},4) {a}_GM_PCT", f"ROUND({div(a + '_DV', a + '_SV+' + a + '_DV')},4) {a}_DISC_PCT"]
out.append(f"ROUND({div('MTD_SV', 'LYM_SV')}-1,4) MTD_VS_LY")
for k, s in K:
    out += [f"ROUND({s}_STK_V,0) {s}_STK_V", f"ROUND({s}_STK_Q,0) {s}_STK_Q"]
out.append(f"ROUND({div('STORE_STK_Q', 'L4W_SQ/28')},0) STORE_COVER_DAYS")

PV = ("pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, NVL(NULLIF(TRIM(GEN_ARTICLE_NUMBER),''), ARTICLE_NUMBER) GEN, NVL(NULLIF(TRIM(COLOR),''),'NA') CLR "
      "FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")
SEL = (f"WITH {PV}, "
       "b AS (SELECT COALESCE(v.SEG,'Unmapped') SEG, COALESCE(v.DIV,'Unmapped') DIV_, COALESCE(v.SUB_DIV,'Unmapped') SUB_DIV, COALESCE(v.MAJ_CAT,'Unmapped') MAJ_CAT, "
       "COALESCE(pv.GEN, TO_VARCHAR(v.ARTICLE_NUMBER)) GEN, COALESCE(pv.CLR,'NA') CLR, COUNT(DISTINCT v.ARTICLE_NUMBER) N_VAR, " + ', '.join(base) +
       " FROM V2RETAIL.SILVER.VW_MIS_RDC_VAR_ARTICLE_RPT v LEFT JOIN pv ON pv.AN = v.ARTICLE_NUMBER GROUP BY 1,2,3,4,5,6), "
       "r AS (SELECT b.*, ROW_NUMBER() OVER (PARTITION BY SEG,DIV_,SUB_DIV,MAJ_CAT ORDER BY MTD_SV DESC NULLS LAST) RK_SALE, "
       "ROW_NUMBER() OVER (PARTITION BY SEG,DIV_,SUB_DIV,MAJ_CAT ORDER BY STORE_STK_V DESC NULLS LAST) RK_STK FROM b), "
       f"sel AS (SELECT * FROM r WHERE RK_SALE <= {N_SALE} OR (RK_STK <= {N_STK} AND COALESCE(STORE_STK_V,0) > 0))")

art = (SEL + ", "
       "pmx AS (SELECT p.*, NVL(NULLIF(TRIM(p.GEN_ARTICLE_NUMBER),''), p.ARTICLE_NUMBER) GEN, NVL(NULLIF(TRIM(p.COLOR),''),'NA') CLR FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER p), "
       "g AS (SELECT x.* FROM pmx x JOIN (SELECT DISTINCT GEN, CLR FROM sel) k ON k.GEN = x.GEN AND k.CLR = x.CLR "
       "QUALIFY ROW_NUMBER() OVER (PARTITION BY x.GEN, x.CLR ORDER BY x.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1), "
       "gs AS (SELECT x.GEN, x.CLR, LISTAGG(DISTINCT NULLIF(TRIM(x.SIZE1),''), ', ') WITHIN GROUP (ORDER BY NULLIF(TRIM(x.SIZE1),'')) SIZES, "
       "MIN(TRY_TO_NUMBER(x.MRP)) MRP_MIN, MAX(TRY_TO_NUMBER(x.MRP)) MRP_MAX, MIN(x.F_GRC_DATE) F_GRC, MAX(x.L_GRC_DATE) L_GRC "
       "FROM pmx x JOIN (SELECT DISTINCT GEN, CLR FROM sel) k ON k.GEN = x.GEN AND k.CLR = x.CLR GROUP BY 1,2) "
       "SELECT 'ALL' RDC, 5 LVL, 'ALL|'||s.SEG||'|'||s.DIV_||'|'||s.SUB_DIV||'|'||s.MAJ_CAT||'|'||s.GEN||'-'||s.CLR NODE, "
       "s.GEN||'-'||s.CLR NAME, s.GEN GEN_ART, s.CLR COLOR, g.GEN_ARTICLE_DESC ARTICLE_DESC, IFF(s.RK_SALE <= " + str(N_SALE) + ",'Top seller','High stock') PICK, "
       "s.N_VAR, gs.SIZES, gs.MRP_MIN, gs.MRP_MAX, gs.F_GRC::VARCHAR F_GRC, gs.L_GRC::VARCHAR L_GRC, "
       f"{CORE_ATTR} CORE_ATTRS, {M_ATTR} ATTRS, " + ', '.join(out) +
       " FROM sel s LEFT JOIN g ON g.GEN = s.GEN AND g.CLR = s.CLR LEFT JOIN gs ON gs.GEN = s.GEN AND gs.CLR = s.CLR ORDER BY NODE")

stores = (SEL + ", "
          "va AS (SELECT DISTINCT v.ARTICLE_NUMBER AN, s.GEN, s.CLR FROM V2RETAIL.SILVER.VW_MIS_RDC_VAR_ARTICLE_RPT v LEFT JOIN pv ON pv.AN = v.ARTICLE_NUMBER "
          "JOIN sel s ON s.GEN = COALESCE(pv.GEN, TO_VARCHAR(v.ARTICLE_NUMBER)) AND s.CLR = COALESCE(pv.CLR,'NA')), "
          "st AS (SELECT TRIM(ST_CD) ST_CD FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER WHERE TRIM(NVL(ST_TYP,''))='STORE' GROUP BY 1), "
          "k AS (SELECT va.GEN, va.CLR, TRIM(x.WERKS) ST_CD, SUM(x.LABST) Q, SUM(x.LABST_DMBTR) V FROM V2RETAIL.BRONZE.ET_STOCK_DATA x JOIN st ON st.ST_CD = TRIM(x.WERKS) "
          f"JOIN va ON va.AN = TRY_TO_NUMBER(LTRIM(x.MATNR,'0')) WHERE x.STOCK_DATE::DATE = '{MIS_END}' AND x.LGORT = '0001' GROUP BY 1,2,3 HAVING SUM(x.LABST) > 0), "
          "sl AS (SELECT va.GEN, va.CLR, TRIM(f.ST_CD) ST_CD, SUM(f.SALE_Q) SQ, SUM(f.GM_V) GM FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f JOIN st ON st.ST_CD = TRIM(f.ST_CD) "
          f"JOIN va ON va.AN = f.ARTICLE_NUMBER WHERE f.DT BETWEEN DATE_TRUNC('month', '{MIS_END}'::DATE) AND '{MIS_END}' GROUP BY 1,2,3), "
          "j AS (SELECT COALESCE(k.GEN,sl.GEN) GEN, COALESCE(k.CLR,sl.CLR) CLR, COALESCE(k.ST_CD,sl.ST_CD) ST_CD, NVL(k.Q,0) Q, NVL(k.V,0) V, NVL(sl.SQ,0) SQ, NVL(sl.GM,0) GM "
          "FROM k FULL OUTER JOIN sl ON sl.GEN = k.GEN AND sl.CLR = k.CLR AND sl.ST_CD = k.ST_CD) "
          "SELECT GEN||'-'||CLR NAME, COUNT_IF(Q>0) STORES_WITH_STOCK, COUNT_IF(SQ>0) STORES_SELLING, COUNT_IF(Q>0 AND SQ<=0) STORES_STOCK_NO_SALE, "
          "COUNT_IF(SQ>0 AND Q<=0) STORES_SOLD_OUT, ROUND(SUM(V),0) STORE_STK_V_0930, ROUND(SUM(GM),0) SEP_STORE_GM_V, ROUND((SUM(GM)*12)/NULLIF(SUM(V),0),2) STORE_GMROI, "
          "ARRAY_TO_STRING(ARRAY_SLICE(ARRAY_AGG(IFF(Q>0, ST_CD||':'||TO_VARCHAR(ROUND(Q))||':'||TO_VARCHAR(ROUND(SQ)), NULL)) WITHIN GROUP (ORDER BY Q DESC), 0, 40), ' ') STORES "
          "FROM j GROUP BY 1")

if __name__ == '__main__':
    open('sql/art_genclr.sql', 'w').write(art)
    # split the attribute export by segment so each MCP result stays small
    for tag, cond in [('app', "SEG = 'APP'"), ('rest', "SEG <> 'APP'")]:
        open(f'sql/art_genclr_{tag}.sql', 'w').write(art.replace("FROM b), sel AS", f"FROM b WHERE {cond}), sel AS", 1))
    open('sql/art_genclr_stores.sql', 'w').write(stores)
    print(len(art), len(stores))
