"""Generate the Snowflake SQL behind the RDC Category Review dashboard for one refresh.

    python gen_sql.py 2026-10-18 2026-09 [EXCLUDE_DATES...]

ANCHOR      last complete day of daily sales (daily windows end here)
MONTH_END   last complete month in AKS_SILVER.SLV_FCT_MTH_REF (YYYY-MM)
EXCLUDE     days with no sales data; dropped from TY and their matched LY day

Writes sql/*.sql. Run each through the Snowflake MCP tool, then tocsv.py.
"""
import sys
from datetime import date, timedelta

ANCHOR = date.fromisoformat(sys.argv[1])
MY, MM = map(int, sys.argv[2].split('-'))
EXCLUDE = [date.fromisoformat(d) for d in sys.argv[3:]]

PM = ("pm AS (SELECT MAJOR_CATEGORY_DESCRIPTION MJ, SEGMENT, DIVISION, SUB_DIVISION FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER "
      "WHERE MAJOR_CATEGORY_DESCRIPTION IS NOT NULL GROUP BY 1,2,3,4 QUALIFY ROW_NUMBER() OVER (PARTITION BY MJ ORDER BY COUNT(*) DESC) = 1)")
# same-store rule: a store qualifies for a month when months since its opening month > 13
ST = ("s AS (SELECT TRIM(ST_CD) ST_CD, RDC_NM, DATEADD('month', 14, DATE_TRUNC('month', ST_OP_DT)) SSG_FROM FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER "
      "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1)")
PA = ("pa AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, MAJOR_CATEGORY_DESCRIPTION MJ FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER "
      "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")
LV = "GROUPING(SEG)+GROUPING(DIV_)+GROUPING(SUB_DIV)+GROUPING(MAJ_CAT)"
PATH = ("'ALL' || IFF(GROUPING(SEG)=0,'|'||SEG,'') || IFF(GROUPING(DIV_)=0,'|'||DIV_,'') || IFF(GROUPING(SUB_DIV)=0,'|'||SUB_DIV,'') "
        "|| IFF(GROUPING(MAJ_CAT)=0,'|'||MAJ_CAT,'')")
HEAD = ("SELECT PERIOD || '~' || IFF(GROUPING(RDC_NM)=1,'ALL',RDC_NM) || '~' || " + PATH + " KEY, PERIOD, IFF(GROUPING(RDC_NM)=1,'ALL',RDC_NM) RDC, "
        f"4-({LV}) LVL, " + PATH + " NODE, COALESCE(MAJ_CAT,SUB_DIV,DIV_,SEG,'All categories') NAME, ")


def sets():
    out = []
    for l in [[], ['SEG'], ['SEG', 'DIV_'], ['SEG', 'DIV_', 'SUB_DIV'], ['SEG', 'DIV_', 'SUB_DIV', 'MAJ_CAT']]:
        out += ['(' + ', '.join(['PERIOD', 'RDC_NM'] + l) + ')', '(' + ', '.join(['PERIOD'] + l) + ')']
    return ', '.join(out)


def div(a, b):  # NULL (not 0, not -100%) when the denominator is missing
    return f"(({a})/NULLIF({b},0))"


def outcols(ann):
    S = lambda x: f"SUM({x})"
    c = []
    for t in ['TY', 'LY']:
        c += [f"ROUND({S(t+'_SV')},0) {t}_SALE_V", f"ROUND({S(t+'_SQ')},0) {t}_SALE_Q", f"ROUND({S(t+'_GM')},0) {t}_GM_V",
              f"ROUND({div(S(t+'_GM'), S(t+'_SV'))},4) {t}_GM_PCT",
              f"ROUND({S(t+'_KV')},0) {t}_AVG_STK_V", f"ROUND({S(t+'_KQ')},0) {t}_AVG_STK_Q",
              f"ROUND({div(S(t+'_GM') + '*' + ann, S(t+'_KV'))},2) {t}_GMROI"]
    c += [f"ROUND({div(S('TY_SV'), S('LY_SV'))}-1,4) SALE_GR", f"ROUND({div(S('TY_GM'), S('LY_GM'))}-1,4) GM_GR",
          f"ROUND({div(S('TY_KV'), S('LY_KV'))}-1,4) STK_GR",
          f"ROUND({S('SSG_TY_SV')},0) SSG_TY_SALE_V", f"ROUND({S('SSG_LY_SV')},0) SSG_LY_SALE_V",
          f"ROUND({div(S('SSG_TY_SV'), S('SSG_LY_SV'))}-1,4) SSG_SALE_GR",
          f"ROUND({div(S('SSG_TY_SQ'), S('SSG_LY_SQ'))}-1,4) SSG_QTY_GR",
          f"ROUND({S('SSG_TY_GM')},0) SSG_TY_GM_V", f"ROUND({S('SSG_LY_GM')},0) SSG_LY_GM_V",
          f"ROUND({div(S('SSG_TY_GM'), S('SSG_LY_GM'))}-1,4) SSG_GM_GR",
          f"ROUND({S('SSG_TY_KV')},0) SSG_TY_AVG_STK_V", f"ROUND({S('SSG_LY_KV')},0) SSG_LY_AVG_STK_V",
          f"ROUND({S('SSG_TY_KQ')},0) SSG_TY_AVG_STK_Q", f"ROUND({S('SSG_LY_KQ')},0) SSG_LY_AVG_STK_Q",
          f"ROUND({div(S('SSG_TY_KV'), S('SSG_LY_KV'))}-1,4) SSG_STK_GR",
          f"ROUND({div(S('SSG_TY_GM') + '*' + ann, S('SSG_TY_KV'))},2) SSG_TY_GMROI",
          f"ROUND({div(S('SSG_LY_GM') + '*' + ann, S('SSG_LY_KV'))},2) SSG_LY_GMROI",
          "COUNT(DISTINCT IFF(SSG_ACTIVE=1, ST_CD, NULL)) SSG_STORES", "COUNT(DISTINCT IFF(ACTIVE=1, ST_CD, NULL)) ALL_STORES",
          f"ROUND({div(S('SSG_TY_SV'), S('TY_SV'))},4) SSG_SALE_SHARE"]
    return ', '.join(c)


SSG_B = ("SUM(SSG_TY_SV) SSG_TY_SV, SUM(SSG_LY_SV) SSG_LY_SV, SUM(SSG_TY_SQ) SSG_TY_SQ, SUM(SSG_LY_SQ) SSG_LY_SQ, SUM(SSG_TY_GM) SSG_TY_GM, SUM(SSG_LY_GM) SSG_LY_GM, "
         "SUM(SSG_TY_KV) SSG_TY_KV, SUM(SSG_LY_KV) SSG_LY_KV, SUM(SSG_TY_KQ) SSG_TY_KQ, SUM(SSG_LY_KQ) SSG_LY_KQ, MAX(SSG_ACTIVE) SSG_ACTIVE, MAX(ACTIVE) ACTIVE ")
B_COLS = ("SUM(TY_SV) TY_SV, SUM(LY_SV) LY_SV, SUM(TY_SQ) TY_SQ, SUM(LY_SQ) LY_SQ, SUM(TY_GM) TY_GM, SUM(LY_GM) LY_GM, "
          "SUM(TY_KV) TY_KV, SUM(LY_KV) LY_KV, SUM(TY_KQ) TY_KQ, SUM(LY_KQ) LY_KQ, ")


def daily_sql():
    """TD (ANCHOR day), 7 / 28 / 30-day windows and MTD ending ANCHOR. LY = festival-aligned LYS_DATE per store (BRONZE.STG_ST_CALENDAR).
    TY stock = daily average SLoc 0001; LY stock = month-end snapshot of each matched LY month."""
    win = {'TD': 1, 'L7D': 7, 'L4W': 28, 'L30D': 30, 'MTD': ANCHOR.day}  # TD = the ANCHOR day alone; MTD = 1st of ANCHOR's month to ANCHOR
    rows = []
    for k, n in win.items():
        ps = ANCHOR - timedelta(days=n - 1)
        days = n - sum(1 for d in EXCLUDE if ps <= d <= ANCHOR)
        rows.append(f"('{k}','{ps}','{ANCHOR}',{days})")
    start = min(ANCHOR - timedelta(days=29), ANCHOR.replace(day=1))
    excl = ', '.join(f"'{d}'" for d in EXCLUDE) or "'1900-01-01'"
    ssg = "s.SSG_FROM <= DATE_TRUNC('month', p.PE)"
    return (f"WITH {PM}, {ST}, {PA}, "
            f"p AS (SELECT column1 PERIOD, column2::DATE PS, column3::DATE PE, column4 DAYS FROM VALUES {', '.join(rows)}), "
            "cal AS (SELECT TRIM(c.ST_CD) ST_CD, c.CAL_DATE, c.LYS_DATE FROM V2RETAIL.BRONZE.STG_ST_CALENDAR c JOIN s ON s.ST_CD = TRIM(c.ST_CD) "
            f"WHERE c.CAL_DATE BETWEEN '{start}' AND '{ANCHOR}' AND c.CAL_DATE NOT IN ({excl}) AND s.RDC_NM IN ('RDC-FRK','RDC-KOL') "
            "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(c.ST_CD), c.CAL_DATE ORDER BY c.LYS_DATE) = 1), "
            "ds AS (SELECT TRIM(f.ST_CD) ST_CD, f.DT, COALESCE(pa.MJ, f.MAJ_CAT, 'Unmapped') MJ, SUM(f.SALE_V) SV, SUM(f.SALE_Q) SQ, SUM(f.GM_V) GM "
            "FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f LEFT JOIN pa ON pa.AN = f.ARTICLE_NUMBER "
            f"WHERE f.DT BETWEEN '{start}' AND '{ANCHOR}' OR f.DT IN (SELECT DISTINCT LYS_DATE FROM cal) GROUP BY 1,2,3), "
            "dk AS (SELECT TRIM(k.WERKS) ST_CD, k.STOCK_DATE::DATE D, COALESCE(pa.MJ,'Unmapped') MJ, SUM(k.LABST_DMBTR) KV, SUM(k.LABST) KQ "
            "FROM V2RETAIL.BRONZE.ET_STOCK_DATA k JOIN s ON s.ST_CD = TRIM(k.WERKS) LEFT JOIN pa ON pa.AN = TRY_TO_NUMBER(LTRIM(k.MATNR,'0')) "
            f"WHERE k.LGORT = '0001' AND s.RDC_NM IN ('RDC-FRK','RDC-KOL') AND (k.STOCK_DATE::DATE BETWEEN '{start}' AND '{ANCHOR}' "
            "OR k.STOCK_DATE::DATE IN (SELECT DISTINCT LAST_DAY(LYS_DATE) FROM cal)) GROUP BY 1,2,3), "
            "pc AS (SELECT p.PERIOD, p.DAYS, p.PE, c.ST_CD, c.CAL_DATE, c.LYS_DATE FROM p JOIN cal c ON c.CAL_DATE BETWEEN p.PS AND p.PE), "
            "ty AS (SELECT pc.PERIOD, pc.ST_CD, d.MJ, SUM(d.SV) TY_SV, SUM(d.SQ) TY_SQ, SUM(d.GM) TY_GM FROM pc JOIN ds d ON d.ST_CD = pc.ST_CD AND d.DT = pc.CAL_DATE GROUP BY 1,2,3), "
            "ly AS (SELECT pc.PERIOD, pc.ST_CD, d.MJ, SUM(d.SV) LY_SV, SUM(d.SQ) LY_SQ, SUM(d.GM) LY_GM FROM pc JOIN ds d ON d.ST_CD = pc.ST_CD AND d.DT = pc.LYS_DATE GROUP BY 1,2,3), "
            "tk AS (SELECT pc.PERIOD, pc.ST_CD, k.MJ, SUM(k.KV)/ANY_VALUE(pc.DAYS) TY_KV, SUM(k.KQ)/ANY_VALUE(pc.DAYS) TY_KQ FROM pc JOIN dk k ON k.ST_CD = pc.ST_CD AND k.D = pc.CAL_DATE GROUP BY 1,2,3), "
            "lk AS (SELECT pc.PERIOD, pc.ST_CD, k.MJ, SUM(k.KV)/ANY_VALUE(pc.DAYS) LY_KV, SUM(k.KQ)/ANY_VALUE(pc.DAYS) LY_KQ FROM pc JOIN dk k ON k.ST_CD = pc.ST_CD AND k.D = LAST_DAY(pc.LYS_DATE) GROUP BY 1,2,3), "
            "j1 AS (SELECT COALESCE(a.PERIOD,b.PERIOD) PERIOD, COALESCE(a.ST_CD,b.ST_CD) ST_CD, COALESCE(a.MJ,b.MJ) MJ, a.TY_SV, a.TY_SQ, a.TY_GM, b.LY_SV, b.LY_SQ, b.LY_GM "
            "FROM ty a FULL OUTER JOIN ly b ON b.PERIOD = a.PERIOD AND b.ST_CD = a.ST_CD AND b.MJ = a.MJ), "
            "j2 AS (SELECT COALESCE(a.PERIOD,b.PERIOD) PERIOD, COALESCE(a.ST_CD,b.ST_CD) ST_CD, COALESCE(a.MJ,b.MJ) MJ, a.TY_KV, a.TY_KQ, b.LY_KV, b.LY_KQ "
            "FROM tk a FULL OUTER JOIN lk b ON b.PERIOD = a.PERIOD AND b.ST_CD = a.ST_CD AND b.MJ = a.MJ), "
            "j AS (SELECT COALESCE(x.PERIOD,y.PERIOD) PERIOD, COALESCE(x.ST_CD,y.ST_CD) ST_CD, COALESCE(x.MJ,y.MJ) MJ, "
            "NVL(x.TY_SV,0) TY_SV, NVL(x.TY_SQ,0) TY_SQ, NVL(x.TY_GM,0) TY_GM, NVL(x.LY_SV,0) LY_SV, NVL(x.LY_SQ,0) LY_SQ, NVL(x.LY_GM,0) LY_GM, "
            "NVL(y.TY_KV,0) TY_KV, NVL(y.TY_KQ,0) TY_KQ, NVL(y.LY_KV,0) LY_KV, NVL(y.LY_KQ,0) LY_KQ "
            "FROM j1 x FULL OUTER JOIN j2 y ON y.PERIOD = x.PERIOD AND y.ST_CD = x.ST_CD AND y.MJ = x.MJ), "
            "b AS (SELECT j.PERIOD, p.DAYS, s.RDC_NM, j.ST_CD, COALESCE(pm.SEGMENT,'Unmapped') SEG, COALESCE(pm.DIVISION,'Unmapped') DIV_, "
            "COALESCE(pm.SUB_DIVISION,'Unmapped') SUB_DIV, j.MJ MAJ_CAT, " + B_COLS +
            f"SUM(IFF({ssg}, TY_SV, 0)) SSG_TY_SV, SUM(IFF({ssg}, LY_SV, 0)) SSG_LY_SV, SUM(IFF({ssg}, TY_SQ, 0)) SSG_TY_SQ, SUM(IFF({ssg}, LY_SQ, 0)) SSG_LY_SQ, "
            f"SUM(IFF({ssg}, TY_GM, 0)) SSG_TY_GM, SUM(IFF({ssg}, LY_GM, 0)) SSG_LY_GM, SUM(IFF({ssg}, TY_KV, 0)) SSG_TY_KV, SUM(IFF({ssg}, LY_KV, 0)) SSG_LY_KV, "
            f"SUM(IFF({ssg}, TY_KQ, 0)) SSG_TY_KQ, SUM(IFF({ssg}, LY_KQ, 0)) SSG_LY_KQ, "
            f"MAX(IFF({ssg} AND TY_SV > 0, 1, 0)) SSG_ACTIVE, MAX(IFF(TY_SV > 0, 1, 0)) ACTIVE "
            "FROM j JOIN s ON s.ST_CD = j.ST_CD JOIN p ON p.PERIOD = j.PERIOD LEFT JOIN pm ON pm.MJ = j.MJ GROUP BY 1,2,3,4,5,6,7,8) "
            + HEAD + "'calendar' BASIS, ANY_VALUE(DAYS) MO, " + outcols("365/ANY_VALUE(DAYS)") +
            f" FROM b GROUP BY GROUPING SETS ({sets()}) ORDER BY KEY")


def plan_sql(periods):
    """Monthly periods, all from AKS_SILVER.SLV_FCT_MTH_REF. Sales / GM: ACT vs FINAL_LYSP (festival-aligned LY).
    Stock: ACT_AVG_STK vs LYSM_AVG_STK (same month LY; LYSP_AVG_STK where LYSM stock is blank), averaged over the period's months."""
    vals = ', '.join(f"('{a}','{b}','{c}',{d})" for a, b, c, d in periods)
    first = min(b for _, b, _, _ in periods)
    nmon = (MY - int(first[:4])) * 12 + MM - int(first[5:7]) + 1
    sg = "s.SSG_FROM <= r.MONTH_DATE"
    lk = "COALESCE(NULLIF(r.LYSM_AVG_STK_{0},0), r.LYSP_AVG_STK_{0})"
    pairs = [('TY_SV', 'r.ACT_SALE_V'), ('LY_SV', 'r.FINAL_LYSP_SALE_V'), ('TY_SQ', 'r.ACT_SALE_Q'), ('LY_SQ', 'r.FINAL_LYSP_SALE_Q'),
             ('TY_GM', 'r.ACT_GM_VAL'), ('LY_GM', 'r.FINAL_LYSP_GM_VAL')]
    stk = [('TY_KV', 'r.ACT_AVG_STK_V'), ('TY_KQ', 'r.ACT_AVG_STK_Q'), ('LY_KV', lk.format('V')), ('LY_KQ', lk.format('Q'))]
    cols = [f"SUM({e}) {n}" for n, e in pairs] + [f"SUM(IFF({sg}, {e}, 0)) SSG_{n}" for n, e in pairs]
    cols += [f"SUM({e})/ANY_VALUE(pmth.MO) {n}" for n, e in stk] + [f"SUM(IFF({sg}, {e}, 0))/ANY_VALUE(pmth.MO) SSG_{n}" for n, e in stk]
    return (f"WITH {PM}, {ST}, "
            f"p AS (SELECT column1 PERIOD, column2::DATE PS, column3::DATE PE, column4 MO FROM VALUES {vals}), "
            f"ml AS (SELECT DATEADD('month', SEQ4(), '{first}'::DATE) M FROM TABLE(GENERATOR(ROWCOUNT => {nmon}))), "
            "pmth AS (SELECT p.PERIOD, p.MO, ml.M FROM p JOIN ml ON ml.M BETWEEN p.PS AND p.PE), "
            "j AS (SELECT pmth.PERIOD, TRIM(r.ST_CD) ST_CD, COALESCE(r.MAJ_CAT,'Unmapped') MJ, " + ', '.join(cols) + ", "
            f"MAX(IFF({sg} AND r.ACT_SALE_V > 0, 1, 0)) SSG_ACTIVE, MAX(IFF(r.ACT_SALE_V > 0, 1, 0)) ACTIVE "
            "FROM V2RETAIL.AKS_SILVER.SLV_FCT_MTH_REF r JOIN s ON s.ST_CD = TRIM(r.ST_CD) JOIN pmth ON r.MONTH_DATE = pmth.M "
            "WHERE s.RDC_NM IN ('RDC-FRK','RDC-KOL') GROUP BY 1,2,3), "
            "b AS (SELECT j.PERIOD, p.MO, s.RDC_NM, j.ST_CD, COALESCE(pm.SEGMENT,'Unmapped') SEG, COALESCE(pm.DIVISION,'Unmapped') DIV_, "
            "COALESCE(pm.SUB_DIVISION,'Unmapped') SUB_DIV, j.MJ MAJ_CAT, " + B_COLS + SSG_B +
            "FROM j JOIN s ON s.ST_CD = j.ST_CD JOIN p ON p.PERIOD = j.PERIOD LEFT JOIN pm ON pm.MJ = j.MJ GROUP BY 1,2,3,4,5,6,7,8) "
            + HEAD + "'planning' BASIS, ANY_VALUE(MO) MO, " + outcols("12/ANY_VALUE(MO)") +
            f" FROM b GROUP BY GROUPING SETS ({sets()}) ORDER BY KEY")


def l12m_sql():
    """Last 12 complete months vs the 12 before, calendar month by month. Sales only, both RDCs (PUBLIC.ZZ_SALE2Y_VAR_MTH)."""
    ty_end = MY * 100 + MM
    ty_start = (MY - 1) * 100 + MM + 1 if MM < 12 else MY * 100 + 1
    ly_end, ly_start = ty_end - 100, ty_start - 100
    return (f"WITH {PM}, {PA}, "
            "b AS (SELECT COALESCE(pm.SEGMENT,'Unmapped') SEG, COALESCE(pm.DIVISION,'Unmapped') DIV_, COALESCE(pm.SUB_DIVISION,'Unmapped') SUB_DIV, COALESCE(pa.MJ,'Unmapped') MAJ_CAT, "
            f"SUM(IFF(z.YM BETWEEN {ty_start} AND {ty_end}, z.SALE_V, 0)) TY_SV, SUM(IFF(z.YM BETWEEN {ly_start} AND {ly_end}, z.SALE_V, 0)) LY_SV, "
            f"COUNT(DISTINCT IFF(z.YM BETWEEN {ty_start} AND {ty_end} AND z.SALE_V > 0, z.YM, NULL)) TY_MONTHS, COUNT(DISTINCT IFF(z.YM BETWEEN {ly_start} AND {ly_end} AND z.SALE_V > 0, z.YM, NULL)) LY_MONTHS "
            "FROM V2RETAIL.PUBLIC.ZZ_SALE2Y_VAR_MTH z LEFT JOIN pa ON pa.AN = TRY_TO_NUMBER(z.VAR_ART) LEFT JOIN pm ON pm.MJ = pa.MJ "
            f"WHERE z.YM BETWEEN {ly_start} AND {ty_end} GROUP BY 1,2,3,4) "
            "SELECT 'L12M~ALL~' || " + PATH + " KEY, 'L12M' PERIOD, 'ALL' RDC, 4-(" + LV + ") LVL, " + PATH + " NODE, COALESCE(MAJ_CAT,SUB_DIV,DIV_,SEG,'All categories') NAME, "
            "'calmonth' BASIS, 12 MO, ROUND(SUM(TY_SV),0) TY_SALE_V, ROUND(SUM(LY_SV),0) LY_SALE_V, ROUND(((SUM(TY_SV))/NULLIF(SUM(LY_SV),0))-1,4) SALE_GR, MAX(TY_MONTHS) TY_MONTHS, MAX(LY_MONTHS) LY_MONTHS "
            "FROM b GROUP BY GROUPING SETS ((), (SEG), (SEG, DIV_), (SEG, DIV_, SUB_DIV), (SEG, DIV_, SUB_DIV, MAJ_CAT)) ORDER BY KEY")


def month_periods():
    ms = [(f"M{MY}_{m:02d}", f"{MY}-{m:02d}-01", f"{MY}-{m:02d}-01", 1) for m in range(1, MM + 1)]
    l3s = date(MY, MM, 1)
    for _ in range(2):
        l3s = (l3s - timedelta(days=1)).replace(day=1)
    fy = date(MY if MM >= 4 else MY - 1, 4, 1)
    mo_fy = (MY - fy.year) * 12 + MM - 3
    agg = [('L3M', str(l3s), f"{MY}-{MM:02d}-01", 3), ('YTD', str(fy), f"{MY}-{MM:02d}-01", mo_fy)]
    return ms, agg


if __name__ == '__main__':
    open('sql/ly_daily.sql', 'w').write(daily_sql())
    ms, agg = month_periods()
    pieces = [ms[i:i + 3] for i in range(0, len(ms), 3)] + [agg]
    for i, pc in enumerate(pieces):
        open(f'sql/plan_{i}.sql', 'w').write(plan_sql(pc))
    open('sql/ly_l12m.sql', 'w').write(l12m_sql())
    print('daily', ANCHOR, 'months', [m[0] for m in ms], 'pieces', len(pieces))
