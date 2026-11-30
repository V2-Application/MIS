"""Category review data anchored on the latest day (replaces the month-end MIS view for the review tab).

    python gen_cur.py 2026-10-20

Builds sales from BRONZE.DAY_WISE_ST_VAR_SALE and stock from BRONZE.DAY_WISE_ST_VAR_STOCK with the MIS report's own
rules (RDC DH24 / DW01, store not IN-ACT, its ARTICLE_TYPE list, KPI stock buckets, product-master article mapping),
so totals match the MIS report for the same dates. Windows (the portal's time hierarchy):
  L7D and MTD end on ANCHOR; LM (last closed month), L3M (last 3 closed months), YTLM (1 Apr to the end of the last
  closed month) and L12M (last 12 closed months) end on LME, the last closed month's end: ANCHOR itself when ANCHOR
  is a month end, else the end of the month before (the same month the snapshot's LY tab calls last month).
LY for every window uses the festival calendar (BRONZE.STG_ST_CALENDAR: each store-day -> its LYS_DATE), except L12M:
daily sales start in Apr 2025, so its LY (and same-store LY) is NULL rather than a partial year.
Same store: a store counts in a month when SSG_FROM = opening month + 14 months <= that month (opening-month age > 13
months), applied day by day for TY and by the TY day's month for LY. Stock = latest snapshot <= ANCHOR per site/KPI.
Per window W: W_LY_SALE_V, W_SS_SALE_V, W_SS_LY_SALE_V (growth % is computed on the page).
Each row carries <W>_DAYS so the page's cover-days calculation needs no constants.

Writes sql/cur_hier.sql, sql/cur_art_app.sql, sql/cur_art_rest.sql, sql/cur_art_stores.sql.
"""
import sys
from datetime import date, timedelta

import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gen_art  # noqa: E402  attribute expressions (CORE_ATTR, M_ATTR)

A = date.fromisoformat(sys.argv[1])
MS = A.replace(day=1)
FY = date(A.year if A.month >= 4 else A.year - 1, 4, 1)
LME = A if (A + timedelta(days=1)).day == 1 else MS - timedelta(days=1)


def _mstart(d, back):
    k = d.year * 12 + d.month - 1 - back
    return date(k // 12, k % 12 + 1, 1)


# window -> (first day, last day)
WIN = {'L7D': (A - timedelta(days=6), A), 'MTD': (MS, A), 'LM': (_mstart(LME, 0), LME), 'L3M': (_mstart(LME, 2), LME),
       'YTLM': (date(LME.year if LME.month >= 4 else LME.year - 1, 4, 1), LME), 'L12M': (_mstart(LME, 11), LME)}
NO_LY = {'L12M'}   # no daily sales before Apr 2025 to match its LY against
DAYS = {w: (e - s).days + 1 for w, (s, e) in WIN.items()}
START = min(s for s, _ in WIN.values())
LY_START = min(s for w, (s, _) in WIN.items() if w not in NO_LY)


def inwin(col, w):
    s, e = WIN[w]
    return f"{col} BETWEEN '{s}' AND '{e}'"

ATYPES = "('1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1240','1241','1242','1243','1250','1251','1260')"
PV = ("pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, SEGMENT, DIVISION, SUB_DIVISION, MAJOR_CATEGORY_DESCRIPTION MJ, MERCHANDISE_CATEGORY_CODE MC, "
      "UPPER(TRIM(TO_VARCHAR(ARTICLE_TYPE))) ATYPE, NVL(NULLIF(TRIM(GEN_ARTICLE_NUMBER),''), ARTICLE_NUMBER) GEN, NVL(NULLIF(TRIM(COLOR),''),'NA') CLR "
      "FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")
SM = ("sm AS (SELECT TRIM(ST_CD) ST_CD, UPPER(TRIM(RDC_CD)) RDC_CD, RDC_NM, TRIM(NVL(ST_TYP,'')) ST_TYP, UPPER(TRIM(NVL(ST_STAT,''))) ST_STAT, "
      "DATEADD('month', 14, DATE_TRUNC('month', ST_OP_DT)) SSG_FROM FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1)")
# 1233 Stationary counts for segment GM only (pencil boxes / stationery sets; NT carry bags stay out) - user, 12-Nov-2026
OKF = f"sm.RDC_CD IN ('DH24','DW01') AND sm.ST_STAT <> 'IN-ACT' AND (pv.ATYPE IN {ATYPES} OR (pv.ATYPE = '1233' AND UPPER(TRIM(pv.SEGMENT)) = 'GM'))"


# stock buckets (user, 05-Nov-2026):
#   S01 "0001 stk"        = store SLocs 0001 + 0006 + 0017
#   TST "TTL store stk"   = S01 + store SLocs 0004 / 0005 / 0009 / 0010, in transit (0099 at stores, hubs and DCs) and PRD
#   DCT "DC stk"          = MSA (LQ_E01 / LQ_E03) + V01 / V02 at the DC (LQ_V01 / LQ_V02)
PRD = "'DH24_PRD','DW01_PRD','F_HUBPRD','G_HUBPRD'"
S01 = "(x.KPI IN ('0001','0006','0017') AND sm.ST_TYP = 'STORE')"
TST = (f"((x.KPI IN ('0001','0006','0017','0004','0005','0009','0010') AND sm.ST_TYP = 'STORE') "
       f"OR (x.KPI = '0099' AND sm.ST_TYP IN ('STORE','HUB','DC')) OR x.KPI IN ({PRD}))")
DCT = "(x.KPI IN ('LQ_E01','LQ_E03') OR (x.KPI IN ('LQ_V01','LQ_V02') AND sm.ST_TYP = 'DC'))"
ST_EXTRA = f"'0004','0005','0006','0009','0010','0017','LQ_V01','LQ_V02',{PRD}"


def dims(src, gen):
    d = (f"sm.RDC_NM, COALESCE(pv.SEGMENT, {src}.SEG, 'Unmapped') SEG, COALESCE(pv.DIVISION,'Unmapped') DIV_, "
         f"COALESCE(pv.SUB_DIVISION,'Unmapped') SUB_DIV, COALESCE(pv.MJ, {src}.MAJ_CAT, 'Unmapped') MAJ_CAT")
    return d + (", pv.GEN, pv.CLR" if gen else ", pv.MC MC_CODE")


def base(gen, flt=None):
    """flt: optional product-master filter (on pv) pushed into every scan, so a gen-clr export can run in parts."""
    okf = OKF + (f" AND {flt}" if flt else '')
    n = 7 if gen else 6  # dimension columns: RDC, SEG, DIV, SUB_DIV, MAJ_CAT + (GEN, CLR | MC_CODE)
    w = []
    for k in WIN:
        c = inwin('f.DT', k)
        w += [f"SUM(IFF({c}, f.SALE_V, 0)) {k}_SV", f"SUM(IFF({c}, f.SALE_Q, 0)) {k}_SQ",
              f"SUM(IFF({c}, f.GM_V, 0)) {k}_GM", f"SUM(IFF({c}, f.DISCOUNT_V, 0)) {k}_DV",
              f"SUM(IFF({c} AND sm.SSG_FROM <= DATE_TRUNC('month', f.DT), f.SALE_V, 0)) {k}_SSV"]
    lw = []
    for k in WIN:
        if k in NO_LY:
            lw += [f"NULL::NUMBER {k}_LSV", f"NULL::NUMBER {k}_LSSV"]
            continue
        c = inwin('cal.CAL_DATE', k)
        lw += [f"SUM(IFF({c}, f.SALE_V, 0)) {k}_LSV",
               f"SUM(IFF({c} AND sm.SSG_FROM <= DATE_TRUNC('month', cal.CAL_DATE), f.SALE_V, 0)) {k}_LSSV"]
    keys = 'RDC_NM, SEG, DIV_, SUB_DIV, MAJ_CAT, ' + ('GEN, CLR' if gen else 'MC_CODE')
    grp = ','.join(str(i) for i in range(1, n + 1))
    return (f"{PV}, {SM}, "
            f"cal AS (SELECT TRIM(c.ST_CD) ST_CD, c.CAL_DATE, c.LYS_DATE FROM V2RETAIL.BRONZE.STG_ST_CALENDAR c WHERE c.CAL_DATE BETWEEN '{LY_START}' AND '{A}' "
            "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(c.ST_CD), c.CAL_DATE ORDER BY c.LYS_DATE) = 1), "
            f"sa AS (SELECT {dims('f', gen)}, {', '.join(w)} FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f JOIN sm ON sm.ST_CD = TRIM(f.ST_CD) "
            f"LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER WHERE f.DT BETWEEN '{START}' AND '{A}' AND {okf} GROUP BY {grp}), "
            f"ly AS (SELECT {dims('f', gen)}, SUM(IFF(cal.CAL_DATE >= '{MS}', f.SALE_V, 0)) LYM_SV, SUM(IFF(cal.CAL_DATE >= '{MS}', f.SALE_Q, 0)) LYM_SQ, "
            f"SUM(IFF(cal.CAL_DATE >= '{MS}', f.GM_V, 0)) LYM_GM, SUM(IFF(cal.CAL_DATE >= '{MS}', f.DISCOUNT_V, 0)) LYM_DV, {', '.join(lw)} "
            "FROM cal JOIN V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f ON TRIM(f.ST_CD) = cal.ST_CD AND f.DT = cal.LYS_DATE JOIN sm ON sm.ST_CD = cal.ST_CD "
            f"LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER WHERE {okf} GROUP BY {grp}), "
            f"ld AS (SELECT TRIM(ST_CD) ST_CD, KPI, MAX(DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE DT <= '{A}' "
            f"AND KPI IN ('0001','0099','LQ_E01','LQ_E03','LQ_G01','LQ_G03',{ST_EXTRA}) GROUP BY 1,2), "
            f"st AS (SELECT {dims('x', gen)}, "
            "SUM(IFF(x.KPI = '0001' AND sm.ST_TYP = 'STORE', x.STOCK_V, 0)) STORE_KV, SUM(IFF(x.KPI = '0001' AND sm.ST_TYP = 'STORE', x.STOCK_Q, 0)) STORE_KQ, "
            "SUM(IFF(x.KPI = '0099' AND sm.ST_TYP = 'DC', x.STOCK_V, 0)) DC_KV, SUM(IFF(x.KPI = '0099' AND sm.ST_TYP = 'DC', x.STOCK_Q, 0)) DC_KQ, "
            "SUM(IFF(x.KPI = '0099' AND sm.ST_TYP = 'HUB', x.STOCK_V, 0)) HUB_KV, SUM(IFF(x.KPI = '0099' AND sm.ST_TYP = 'HUB', x.STOCK_Q, 0)) HUB_KQ, "
            "SUM(IFF(x.KPI IN ('LQ_E01','LQ_E03'), x.STOCK_V, 0)) MSA_KV, SUM(IFF(x.KPI IN ('LQ_E01','LQ_E03'), x.STOCK_Q, 0)) MSA_KQ, "
            "SUM(IFF(x.KPI IN ('LQ_G01','LQ_G03'), x.STOCK_V, 0)) GRT_KV, SUM(IFF(x.KPI IN ('LQ_G01','LQ_G03'), x.STOCK_Q, 0)) GRT_KQ, "
            f"SUM(IFF({S01}, x.STOCK_V, 0)) S01_KV, SUM(IFF({S01}, x.STOCK_Q, 0)) S01_KQ, "
            f"SUM(IFF({TST}, x.STOCK_V, 0)) TST_KV, SUM(IFF({TST}, x.STOCK_Q, 0)) TST_KQ, "
            f"SUM(IFF({DCT}, x.STOCK_V, 0)) DCT_KV, SUM(IFF({DCT}, x.STOCK_Q, 0)) DCT_KQ "
            "FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK x JOIN ld ON ld.ST_CD = TRIM(x.ST_CD) AND ld.KPI = x.KPI AND ld.DT = x.DT "
            f"JOIN sm ON sm.ST_CD = TRIM(x.ST_CD) LEFT JOIN pv ON pv.AN = x.ARTICLE_NUMBER WHERE {okf} GROUP BY {grp}), "
            f"j1 AS (SELECT COALESCE(a.RDC_NM,b.RDC_NM) RDC_NM, COALESCE(a.SEG,b.SEG) SEG, COALESCE(a.DIV_,b.DIV_) DIV_, COALESCE(a.SUB_DIV,b.SUB_DIV) SUB_DIV, "
            f"COALESCE(a.MAJ_CAT,b.MAJ_CAT) MAJ_CAT, " + ("COALESCE(a.GEN,b.GEN) GEN, COALESCE(a.CLR,b.CLR) CLR" if gen else "COALESCE(a.MC_CODE,b.MC_CODE) MC_CODE") +
            ", a.* EXCLUDE (" + keys + "), b.* EXCLUDE (" + keys + ") FROM sa a FULL OUTER JOIN ly b ON " +
            " AND ".join(f"EQUAL_NULL(a.{k}, b.{k})" for k in keys.split(', ')) + "), "
            f"bse AS (SELECT COALESCE(a.RDC_NM,b.RDC_NM) RDC_NM, COALESCE(a.SEG,b.SEG) SEG, COALESCE(a.DIV_,b.DIV_) DIV_, COALESCE(a.SUB_DIV,b.SUB_DIV) SUB_DIV, "
            f"COALESCE(a.MAJ_CAT,b.MAJ_CAT) MAJ_CAT, " + ("COALESCE(a.GEN,b.GEN) GEN, COALESCE(a.CLR,b.CLR) CLR" if gen else "COALESCE(a.MC_CODE,b.MC_CODE) MC_CODE") +
            ", a.* EXCLUDE (" + keys + "), b.* EXCLUDE (" + keys + ") FROM j1 a FULL OUTER JOIN st b ON " +
            " AND ".join(f"EQUAL_NULL(a.{k}, b.{k})" for k in keys.split(', ')) + ")")


def div(a, b):
    return f"(({a})/NULLIF({b},0))"


def outcols(S, art=False):
    """S wraps a base column (SUM(x) for grouping sets, x for gen-clr rows). Gen-clr rows drop the LYM_* / HUB_*
    columns (the hierarchy keeps them) so the APP file stays under the 8 MB file limit."""
    c = []
    for k in list(WIN) + ([] if art else ['LYM']):
        c += [f"ROUND({S(k + '_SV')},0) {k}_SALE_V", f"ROUND({S(k + '_SQ')},0) {k}_SALE_Q", f"ROUND({S(k + '_GM')},0) {k}_GM_V",
              f"ROUND({div(S(k + '_GM'), S(k + '_SV'))},4) {k}_GM_PCT", f"ROUND({div(S(k + '_DV'), S(k + '_SV') + '+' + S(k + '_DV'))},4) {k}_DISC_PCT"]
        if k != 'LYM':
            c += [f"ROUND({S(k + '_LSV')},0) {k}_LY_SALE_V", f"ROUND({S(k + '_SSV')},0) {k}_SS_SALE_V", f"ROUND({S(k + '_LSSV')},0) {k}_SS_LY_SALE_V"]
    if not art:
        c.append(f"ROUND({div(S('MTD_SV'), S('LYM_SV'))}-1,4) MTD_VS_LY")
    for b in ['STORE', 'DC', 'MSA', 'GRT', 'S01', 'TST', 'DCT'] + ([] if art else ['HUB']):
        c += [f"ROUND({S(b + '_KV')},0) {b}_STK_V", f"ROUND({S(b + '_KQ')},0) {b}_STK_Q"]
    c += [f"{n} {k}_DAYS" for k, n in DAYS.items()]
    return ', '.join(c)


LV = "GROUPING(SEG)+GROUPING(DIV_)+GROUPING(SUB_DIV)+GROUPING(MAJ_CAT)+GROUPING(MC_CODE)"
PATH = ("'ALL' || IFF(GROUPING(SEG)=0,'|'||SEG,'') || IFF(GROUPING(DIV_)=0,'|'||DIV_,'') || IFF(GROUPING(SUB_DIV)=0,'|'||SUB_DIV,'') "
        "|| IFF(GROUPING(MAJ_CAT)=0,'|'||MAJ_CAT,'') || IFF(GROUPING(MC_CODE)=0,'|'||MC_CODE,'')")
sets = []
for l in [[], ['SEG'], ['SEG', 'DIV_'], ['SEG', 'DIV_', 'SUB_DIV'], ['SEG', 'DIV_', 'SUB_DIV', 'MAJ_CAT'], ['SEG', 'DIV_', 'SUB_DIV', 'MAJ_CAT', 'MC_CODE']]:
    sets += ['(' + ', '.join(['RDC_NM'] + l) + ')', '(' + ', '.join(l) + ')']
hier = (f"WITH {base(False)} SELECT IFF(GROUPING(RDC_NM)=1,'ALL',RDC_NM) RDC, 5-({LV}) LVL, {PATH} NODE, "
        "COALESCE(MC_CODE,MAJ_CAT,SUB_DIV,DIV_,SEG,'All categories') NAME, " + outcols(lambda x: f"SUM({x})") +
        f" FROM bse GROUP BY GROUPING SETS ({', '.join(sets)}) ORDER BY RDC, NODE")

# store counts per node and window (segment .. major category): stores with sales, and of them same-store ones.
# Counted from store-level rows with COUNT(DISTINCT), so a store is counted once however many categories it sells.
cflags = []
for k in WIN:
    c = f"{inwin('f.DT', k)} AND f.SALE_V > 0"
    cflags += [f"MAX(IFF({c}, 1, 0)) {k}_S", f"MAX(IFF({c} AND sm.SSG_FROM <= DATE_TRUNC('month', f.DT), 1, 0)) {k}_SS"]
csets = [s_ for s_ in sets if 'MC_CODE' not in s_]
cdims = dims('f', False).replace(', pv.MC MC_CODE', '')
cpath = PATH.replace(" || IFF(GROUPING(MC_CODE)=0,'|'||MC_CODE,'')", '')
stcnt = (f"WITH {PV}, {SM}, d AS (SELECT {cdims}, TRIM(f.ST_CD) ST_CD, {', '.join(cflags)} "
         f"FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f JOIN sm ON sm.ST_CD = TRIM(f.ST_CD) LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER "
         f"WHERE f.DT BETWEEN '{START}' AND '{A}' AND {OKF} GROUP BY 1,2,3,4,5,6) "
         f"SELECT IFF(GROUPING(RDC_NM)=1,'ALL',RDC_NM) RDC, {cpath} NODE, " +
         ', '.join(f"COUNT(DISTINCT IFF({k}_S = 1, ST_CD, NULL)) {k}_STORES, COUNT(DISTINCT IFF({k}_SS = 1, ST_CD, NULL)) {k}_SS_STORES" for k in WIN) +
         f" FROM d GROUP BY GROUPING SETS ({', '.join(csets)}) ORDER BY RDC, NODE")

# gen-clr: both RDCs, ranked within each major category on current MTD sales and store stock
g_rows = (", gb AS (SELECT SEG, DIV_, SUB_DIV, MAJ_CAT, GEN, CLR, " +
          ', '.join(f"SUM({x}) {x}" for x in [f"{k}_{m}" for k in list(WIN) + ['LYM'] for m in ['SV', 'SQ', 'GM', 'DV']] + [f"{k}_{m}" for k in WIN for m in ['SSV', 'LSV', 'LSSV']] +
                    [f"{b}_{m}" for b in ['STORE', 'DC', 'HUB', 'MSA', 'GRT', 'S01', 'TST', 'DCT'] for m in ['KV', 'KQ']]) +
          " FROM bse WHERE GEN IS NOT NULL GROUP BY 1,2,3,4,5,6), "
          "r AS (SELECT gb.*, ROW_NUMBER() OVER (PARTITION BY SEG,DIV_,SUB_DIV,MAJ_CAT ORDER BY MTD_SV DESC NULLS LAST) RK_SALE, "
          "ROW_NUMBER() OVER (PARTITION BY SEG,DIV_,SUB_DIV,MAJ_CAT ORDER BY STORE_KV DESC NULLS LAST) RK_STK FROM gb WHERE __SEG__), "
          "sel AS (SELECT * FROM r WHERE RK_SALE <= 20 OR (RK_STK <= 5 AND COALESCE(STORE_KV,0) > 0)), "
          "pmx AS (SELECT p.*, NVL(NULLIF(TRIM(p.GEN_ARTICLE_NUMBER),''), p.ARTICLE_NUMBER) GEN, NVL(NULLIF(TRIM(p.COLOR),''),'NA') CLR FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER p), "
          "g AS (SELECT x.* FROM pmx x JOIN (SELECT DISTINCT GEN, CLR FROM sel) k ON k.GEN = x.GEN AND k.CLR = x.CLR "
          "QUALIFY ROW_NUMBER() OVER (PARTITION BY x.GEN, x.CLR ORDER BY x.ARTICLE_CREATION_DATE DESC NULLS LAST) = 1), "
          "gs AS (SELECT x.GEN, x.CLR, LISTAGG(DISTINCT NULLIF(TRIM(x.SIZE1),''), ', ') WITHIN GROUP (ORDER BY NULLIF(TRIM(x.SIZE1),'')) SIZES, "
          "MIN(TRY_TO_NUMBER(x.MRP)) MRP_MIN, MAX(TRY_TO_NUMBER(x.MRP)) MRP_MAX, MIN(x.F_GRC_DATE) F_GRC, MAX(x.L_GRC_DATE) L_GRC, COUNT(*) N_VAR "
          "FROM pmx x JOIN (SELECT DISTINCT GEN, CLR FROM sel) k ON k.GEN = x.GEN AND k.CLR = x.CLR GROUP BY 1,2) ")
PARTS = {
    'app_kids': "pv.SEGMENT = 'APP' AND pv.DIVISION = 'KIDS'",
    'app_other': "pv.SEGMENT = 'APP' AND NVL(pv.DIVISION, '') <> 'KIDS'",
    'rest': "NVL(pv.SEGMENT, '') <> 'APP'",
}  # gen-clr exports run per part: one query for everything drops the MCP connection


def art(flt):
    return (f"WITH {base(True, flt)}" + g_rows.replace("WHERE __SEG__", "") +
       "SELECT 'ALL' RDC, 5 LVL, 'ALL|'||s.SEG||'|'||s.DIV_||'|'||s.SUB_DIV||'|'||s.MAJ_CAT||'|'||s.GEN||'-'||s.CLR NODE, s.GEN||'-'||s.CLR NAME, s.GEN GEN_ART, s.CLR COLOR, "
       "g.GEN_ARTICLE_DESC ARTICLE_DESC, IFF(s.RK_SALE <= 20,'Top seller','High stock') PICK, gs.N_VAR, gs.SIZES, gs.MRP_MIN, gs.MRP_MAX, gs.F_GRC::VARCHAR F_GRC, gs.L_GRC::VARCHAR L_GRC, "
       f"{gen_art.CORE_ATTR} CORE_ATTRS, {gen_art.M_ATTR} ATTRS, " + outcols(lambda x: f"s.{x}", art=True) +
       " FROM sel s LEFT JOIN g ON g.GEN = s.GEN AND g.CLR = s.CLR LEFT JOIN gs ON gs.GEN = s.GEN AND gs.CLR = s.CLR ORDER BY NODE")


# store availability for the selected gen-clrs: stock at ANCHOR (latest KPI 0001 snapshot), sales in the current month
def stores(flt):
    return (f"WITH {base(True, flt)}" + g_rows.replace("WHERE __SEG__", "").split(", pmx AS")[0] + ", "
          "va AS (SELECT DISTINCT pv.AN, s.GEN, s.CLR FROM pv JOIN sel s ON s.GEN = pv.GEN AND s.CLR = pv.CLR), "
          "k AS (SELECT va.GEN, va.CLR, TRIM(x.ST_CD) ST_CD, SUM(x.STOCK_Q) Q, SUM(x.STOCK_V) V FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK x "
          "JOIN ld ON ld.ST_CD = TRIM(x.ST_CD) AND ld.KPI = x.KPI AND ld.DT = x.DT JOIN sm ON sm.ST_CD = TRIM(x.ST_CD) AND sm.ST_TYP = 'STORE' "
          "JOIN va ON va.AN = x.ARTICLE_NUMBER WHERE x.KPI = '0001' AND sm.RDC_CD IN ('DH24','DW01') AND sm.ST_STAT <> 'IN-ACT' GROUP BY 1,2,3 HAVING SUM(x.STOCK_Q) > 0), "
          "sl AS (SELECT va.GEN, va.CLR, TRIM(f.ST_CD) ST_CD, SUM(f.SALE_Q) SQ, SUM(f.GM_V) GM FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f "
          f"JOIN sm ON sm.ST_CD = TRIM(f.ST_CD) AND sm.ST_TYP = 'STORE' JOIN va ON va.AN = f.ARTICLE_NUMBER WHERE f.DT BETWEEN '{MS}' AND '{A}' "
          "AND sm.RDC_CD IN ('DH24','DW01') AND sm.ST_STAT <> 'IN-ACT' GROUP BY 1,2,3), "
          "jj AS (SELECT COALESCE(k.GEN,sl.GEN) GEN, COALESCE(k.CLR,sl.CLR) CLR, COALESCE(k.ST_CD,sl.ST_CD) ST_CD, NVL(k.Q,0) Q, NVL(k.V,0) V, NVL(sl.SQ,0) SQ, NVL(sl.GM,0) GM "
          "FROM k FULL OUTER JOIN sl ON sl.GEN = k.GEN AND sl.CLR = k.CLR AND sl.ST_CD = k.ST_CD) "
          "SELECT GEN||'-'||CLR NAME, COUNT_IF(Q>0) STORES_WITH_STOCK, COUNT_IF(SQ>0) STORES_SELLING, COUNT_IF(Q>0 AND SQ<=0) STORES_STOCK_NO_SALE, "
          "COUNT_IF(SQ>0 AND Q<=0) STORES_SOLD_OUT, ROUND(SUM(V),0) STORE_STK_V_0930, ROUND(SUM(GM),0) SEP_STORE_GM_V, "
          f"ROUND((SUM(GM)*365/{DAYS['MTD']})/NULLIF(SUM(V),0),2) STORE_GMROI, "
          "ARRAY_TO_STRING(ARRAY_SLICE(ARRAY_AGG(IFF(Q>0, ST_CD||':'||TO_VARCHAR(ROUND(Q))||':'||TO_VARCHAR(ROUND(SQ)), NULL)) WITHIN GROUP (ORDER BY Q DESC), 0, 40), ' ') STORES "
          "FROM jj GROUP BY 1")


# every gen-clr with store stock and sales (in L12M or MTD; the page narrows to the selected period), for the
# table's "All with stock & sales" view. Same columns as art / stores; job.py merges them with PO and splits per major category.
SEL_TOP = "sel AS (SELECT * FROM r WHERE RK_SALE <= 20 OR (RK_STK <= 5 AND COALESCE(STORE_KV,0) > 0))"
SEL_ALL = "sel AS (SELECT * FROM r WHERE COALESCE(STORE_KQ,0) > 0 AND (COALESCE(L12M_SQ,0) > 0 OR COALESCE(MTD_SQ,0) > 0))"
PICK_TOP = "IFF(s.RK_SALE <= 20,'Top seller','High stock') PICK"
PICK_ALL = "CASE WHEN s.RK_SALE <= 20 THEN 'Top seller' WHEN s.RK_STK <= 5 AND COALESCE(s.STORE_KV,0) > 0 THEN 'High stock' END PICK"


def art_all(flt):
    q = art(flt)
    assert SEL_TOP in q and PICK_TOP in q
    return q.replace(SEL_TOP, SEL_ALL).replace(PICK_TOP, PICK_ALL)


def stores_all(flt):
    q = stores(flt)
    assert SEL_TOP in q
    return q.replace(SEL_TOP, SEL_ALL)


if __name__ == '__main__':
    open('sql/cur_hier.sql', 'w').write(hier)
    open('sql/cur_stcnt.sql', 'w').write(stcnt)
    for k, flt in PARTS.items():
        open(f'sql/cur_art_{k}.sql', 'w').write(art(flt))
        open(f'sql/cur_stores_{k}.sql', 'w').write(stores(flt))
        open(f'sql/cur_artall_{k}.sql', 'w').write(art_all(flt))
        open(f'sql/cur_storesall_{k}.sql', 'w').write(stores_all(flt))
    print('anchor', A, 'windows', {k: f'{s}..{e}' for k, (s, e) in WIN.items()}, 'days', DAYS)
    print(len(hier), {k: len(art(f)) for k, f in PARTS.items()})
