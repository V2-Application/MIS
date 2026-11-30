"""Gen-art x colour GP / sell-through / MAJ GP by MONTH (Oct-25 .. current month).

    venv/Scripts/python.exe scripts/gen_clr_perf_month.py OUT_DIR

Same measures as gen_clr_perf_season.py, one month at a time. Read-only: a session TEMP table, no permanent writes.

  SALE_V / GM_V      BRONZE.DAY_WISE_ST_VAR_SALE, all stores, month dates (to the last sale date)
  N_MONTHS           1, or elapsed days / 30 for the running month
  AVG_STK            SLOC 0001+0006+0017. Monthly table (sum / DAYS) where it has the month, else day table
                     (sum / stock days). Oct-25..Mar-26 hold one month-END snapshot (DAYS = 1).
  END_STK            month-end stock. Monthly snapshot (Oct-25..Mar-26), day table on the month's last stock day
                     (Aug-26 onward). Apr-26..Jul-26 have no month-end stock anywhere: the month AVERAGE is the proxy.
  ST_PCT             (SALE_V - GM_V) / (SALE_V - GM_V + END_STK_V), cost both sides
  AREA / GP          AVG_STK_Q x 22 / DENSITY_7FT;  GM_V / N_MONTHS / 30 / AREA
  MAJ_GP / ACH_PCT   SUM(GM/N/30) / SUM(AREA) per month x MAJ_CAT;  GP / MAJ_GP

Writes OUT_DIR/maj_month.csv (one row per category; MG_/ST_/SV_/GV_/GD_/AR_/EV_ + YYMM per month) and
OUT_DIR/gen_month_gp.csv, gen_month_st.csv (one row per gen-art x colour with sale >= KEEP_SALE over all months;
GP_YYMM / ST_YYMM). Percent columns are in %.
"""
import os
import sys
import datetime as dt

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))
from app.db import get_snowflake_connection  # noqa: E402

CO_APF, DPM, SLOCS = 22, 30, "('0001','0006','0017')"
FIRST = dt.date(2025, 10, 1)
MIN_SALE = 100000     # query-side floor (14-month sale)
KEEP_SALE = 300000    # gen-art colours kept on the page (~87% of sale)


def month_list(last):
    out, m = [], FIRST
    while m <= last:
        out.append(m)
        m = (m.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
    return out


def build_sql(months):
    vals = ',\n    '.join(f"('{m:%Y-%m-%d}'::DATE)" for m in months)
    return f"""
CREATE OR REPLACE TEMPORARY TABLE T_GCM AS
WITH M0 AS (SELECT * FROM (VALUES {vals}) v(MON)),
LAST AS (SELECT (SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE) LS),
MS AS (SELECT DT, MAX(DAYS) MD FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK WHERE KPI IN {SLOCS} GROUP BY 1),
DS AS (SELECT DATE_TRUNC('MONTH', DT) MON, COUNT(DISTINCT DT) ND, MAX(DT) LD
       FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE KPI IN {SLOCS} GROUP BY 1),
M AS (
  SELECT M0.MON, LEAST(LAST_DAY(M0.MON), LS) EFF_TO,
         IFF(LAST_DAY(M0.MON) > LS, (DATEDIFF('DAY', M0.MON, LS) + 1) / {DPM}, 1) N_MONTHS,
         MS.MD, IFF(MS.MD IS NOT NULL, 'M', 'D') AVG_SRC,
         CASE WHEN MS.MD = 1 THEN 'M' WHEN DS.LD >= LAST_DAY(M0.MON) OR (DS.LD IS NOT NULL AND LAST_DAY(M0.MON) > LS)
              THEN 'D' ELSE 'A' END END_SRC,
         DS.ND, DS.LD
  FROM M0 CROSS JOIN LAST LEFT JOIN MS ON MS.DT = M0.MON LEFT JOIN DS ON DS.MON = M0.MON
),
SL AS (
  SELECT m.MON, s.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(s.COLOR),''),'NA') CLR,
         MAX(TRIM(s.MAJ_CAT)) MAJ_CAT, MAX(s.SEG) SEG, MODE(TRIM(SPLIT_PART(s.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(s.SALE_V) SALE_V, SUM(s.GM_V) GM_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE s JOIN M m ON s.DT BETWEEN m.MON AND m.EFF_TO
  GROUP BY 1, 2, 3
),
SKM AS (
  SELECT m.MON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) / MAX(m.MD) AVG_Q, SUM(k.STOCK_V) / MAX(m.MD) AVG_V
  FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK k JOIN M m ON k.DT = m.MON AND m.AVG_SRC = 'M'
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
),
SKD AS (
  SELECT m.MON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) / MAX(m.ND) AVG_Q, SUM(k.STOCK_V) / MAX(m.ND) AVG_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK k JOIN M m ON DATE_TRUNC('MONTH', k.DT) = m.MON AND m.AVG_SRC = 'D'
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
),
SK AS (SELECT * FROM SKM UNION ALL SELECT * FROM SKD),
EDD AS (
  SELECT m.MON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) END_Q, SUM(k.STOCK_V) END_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK k JOIN M m ON k.DT = m.LD AND m.END_SRC = 'D'
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
),
KEYS AS (
  SELECT MON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM SL UNION ALL SELECT MON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM SK
  UNION ALL SELECT MON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM EDD
),
K AS (SELECT MON, GEN, CLR, MAX(MAJ_CAT) MAJ_CAT_SRC, MAX(SEG) SEG_SRC, MAX(DESCR) DESCR FROM KEYS GROUP BY 1, 2, 3),
PRD AS (
  SELECT UPPER(TRIM(MAJ_CAT)) MC, MAX(SEG) SEG, MAX("DIV") DV, MAX(SUB_DIV) SDV, MAX(DENSITY_7FT) DEN
  FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT GROUP BY 1
),
B AS (
  SELECT K.MON, m.N_MONTHS, m.END_SRC, K.GEN, K.CLR, K.DESCR, K.SEG_SRC,
         COALESCE(al.MAJ_CAT, K.MAJ_CAT_SRC) MAJ_CAT,
         COALESCE(SL.SALE_V,0) SALE_V, COALESCE(SL.GM_V,0) GM_V,
         COALESCE(SK.AVG_Q,0) AVG_STK_Q, COALESCE(SK.AVG_V,0) AVG_STK_V,
         CASE m.END_SRC WHEN 'D' THEN COALESCE(EDD.END_V,0) ELSE COALESCE(SK.AVG_V,0) END END_STK_V
  FROM K JOIN M m ON m.MON = K.MON
  LEFT JOIN SL  ON SL.MON = K.MON AND SL.GEN = K.GEN AND SL.CLR = K.CLR
  LEFT JOIN SK  ON SK.MON = K.MON AND SK.GEN = K.GEN AND SK.CLR = K.CLR
  LEFT JOIN EDD ON EDD.MON = K.MON AND EDD.GEN = K.GEN AND EDD.CLR = K.CLR
  LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MAJ_CAT_ALIAS al ON al.SRC_MAJ_CAT = K.MAJ_CAT_SRC
)
SELECT B.*, COALESCE(P.SEG, B.SEG_SRC) SEG, P.DV "DIV", P.SDV SUB_DIV, NULLIF(P.DEN,0) DENSITY,
       B.AVG_STK_Q * {CO_APF} / NULLIF(P.DEN,0) AREA, B.GM_V / B.N_MONTHS / {DPM} GM_DAY
FROM B LEFT JOIN PRD P ON P.MC = UPPER(B.MAJ_CAT)
WHERE SALE_V <> 0 OR GM_V <> 0 OR AVG_STK_Q <> 0 OR END_STK_V <> 0
"""


MAJ_SQL = f"""
SELECT TO_CHAR(MON,'YYYY-MM') MON, SEG, "DIV", SUB_DIV, MAJ_CAT, MAX(END_SRC) END_SRC, MAX(N_MONTHS) N_MONTHS,
       ROUND(SUM(SALE_V)) SALE_V, ROUND(SUM(GM_V)) GM_V, ROUND(SUM(AVG_STK_Q)) AVG_STK_Q, ROUND(SUM(END_STK_V)) END_STK_V,
       ROUND(SUM(AREA)) AREA,
       ROUND(100 * SUM(SALE_V - GM_V) / NULLIF(SUM(SALE_V - GM_V + END_STK_V),0), 1) ST_PCT,
       ROUND(SUM(GM_DAY) / NULLIF(SUM(AREA),0), 2) MAJ_GP
FROM T_GCM GROUP BY 1,2,3,4,5 HAVING SUM(SALE_V) <> 0 OR SUM(AVG_STK_Q) <> 0 ORDER BY 1, SALE_V DESC
"""

GEN_SQL = f"""
WITH G AS (
  SELECT t.*, SUM(GM_DAY) OVER (PARTITION BY MON, MAJ_CAT) / NULLIF(SUM(AREA) OVER (PARTITION BY MON, MAJ_CAT),0) MAJ_GP
  FROM T_GCM t
), KEEP AS (SELECT GEN, CLR FROM T_GCM GROUP BY 1, 2 HAVING SUM(SALE_V) >= {MIN_SALE})
SELECT TO_CHAR(G.MON,'YYYY-MM') MON, G.GEN, G.CLR, G.DESCR, G.SEG, G."DIV", G.SUB_DIV, G.MAJ_CAT,
       ROUND(G.SALE_V) SALE_V,
       ROUND(G.GM_DAY / NULLIF(G.AREA,0), 2) GP,
       ROUND(100 * (G.SALE_V - G.GM_V) / NULLIF(G.SALE_V - G.GM_V + G.END_STK_V,0), 1) ST_PCT,
       ROUND(G.MAJ_GP, 2) MAJ_GP
FROM G JOIN KEEP USING (GEN, CLR)
"""


def main():
    import pandas as pd
    out = sys.argv[1] if len(sys.argv) > 1 else '.'
    os.makedirs(out, exist_ok=True)
    conn = get_snowflake_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE")
        last = cur.fetchone()[0]
        months = month_list(last)
        cur.execute(build_sql(months))
        cur.execute(MAJ_SQL)
        maj = cur.fetch_pandas_all()
        cur.execute(GEN_SQL)
        gl = cur.fetch_pandas_all()
    finally:
        conn.close()
    shape(maj, gl, out)
    print('last sale', last, '| months', len(months))


def shape(maj, gl, out):
    """maj (long month x category) -> maj_month.csv wide; gl (long month x gen-clr) -> gen_month_gp/st.csv wide."""
    import pandas as pd
    yymm = lambda s: s.str.replace('-', '').str[2:]
    maj = maj.copy()
    for c in ('SALE_V', 'GM_V', 'END_STK_V', 'AREA', 'MAJ_GP', 'ST_PCT', 'N_MONTHS'):
        maj[c] = pd.to_numeric(maj[c])
    maj['GD'] = (maj.GM_V / maj.N_MONTHS / DPM).round(0)
    maj['M'] = yymm(maj.MON)
    attrs = maj.sort_values('SALE_V', ascending=False).groupby('MAJ_CAT')[['SEG', 'DIV', 'SUB_DIV']].first()
    parts = [attrs, maj.groupby('MAJ_CAT')['SALE_V'].sum().rename('SALE_TOT')]
    for col, pre in (('MAJ_GP', 'MG_'), ('ST_PCT', 'ST_'), ('SALE_V', 'SV_'), ('GM_V', 'GV_'), ('GD', 'GD_'),
                     ('AREA', 'AR_'), ('END_STK_V', 'EV_')):
        pv = maj.pivot_table(index='MAJ_CAT', columns='M', values=col, aggfunc='first')
        pv.columns = [pre + c for c in pv.columns]
        parts.append(pv)
    w = pd.concat(parts, axis=1).reset_index().sort_values('SALE_TOT', ascending=False)
    w.to_csv(os.path.join(out, 'maj_month.csv'), index=False)
    gl = gl.copy()
    gl['M'] = yymm(gl.MON)
    for c in ('SALE_V', 'GP', 'ST_PCT'):
        gl[c] = pd.to_numeric(gl[c])
    keys = ['GEN', 'CLR']
    tot = gl.groupby(keys)['SALE_V'].sum().rename('SALE_TOT')
    tot = tot[tot >= KEEP_SALE]
    attrs = gl.sort_values('SALE_V', ascending=False).groupby(keys)[['DESCR', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT']].first()
    for col, pre, name in (('GP', 'GP_', 'gen_month_gp.csv'), ('ST_PCT', 'ST_', 'gen_month_st.csv')):
        pv = gl.pivot_table(index=keys, columns='M', values=col, aggfunc='first')
        pv.columns = [pre + c for c in pv.columns]
        g = pd.concat([attrs, tot, pv], axis=1, join='inner').reset_index().sort_values('SALE_TOT', ascending=False)
        g.rename(columns={'GEN': 'GEN_ART_NUMBER'}).to_csv(os.path.join(out, name), index=False)
    print('maj rows', len(w), '| gen rows', len(tot))

if __name__ == '__main__':
    main()
