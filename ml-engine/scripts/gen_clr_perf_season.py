"""Generic article (gen-art x colour) performance by SEASON.

    venv/Scripts/python.exe scripts/gen_clr_perf_season.py [OUT.xlsx]

Builds AKS_GOLD.RPT_GEN_CLR_PERF_SEASON (one row per season x gen-art x colour) and writes an Excel file.
Same measures as scripts/gen_clr_perf_ytd.py, computed per season, plus season-end stock and sell-through.

  Seasons (SEASONS below)   WINTER_LY   Oct-25..Jan-26
                            SUMMER      Feb-26..Jun-26
                            MILD_WINTER Jul-26..Sep-26
                            WINTER      Oct-26..Jan-27 (runs to the last sale date while in progress)
  SALE_V / SALE_Q / GM_V    BRONZE.DAY_WISE_ST_VAR_SALE, all stores, season dates (to the last sale date)
  N_MONTHS                  months in the season; for a season still running = elapsed days / 30
  AVG_SALE_V / _Q, AVG_GM_V totals / N_MONTHS
  AVG_STK_Q / AVG_STK_V     SLOC 0001 + 0006 + 0017.
                            STK_SRC 'M': BRONZE.MONTH_WISE_ST_VAR_STOCK, sum of stock-days / sum of per-month DAYS
                                         (Oct-25..Mar-26 months hold one month-END snapshot, DAYS = 1).
                            STK_SRC 'D': BRONZE.DAY_WISE_ST_VAR_STOCK, sum over days / stock days in the season.
  END_STK_Q / END_STK_V     season-end stock, SLOC 0001 + 0006 + 0017.
                            END_SRC 'M': monthly table at END_KEY month, sum / DAYS. Exact when that month is a single
                                         month-end snapshot (Jan-26). Jun-26 has only summed stock-days, so SUMMER
                                         uses the June AVERAGE stock as a proxy: no 30-Jun-26 stock exists anywhere.
                            END_SRC 'D': day-wise stock on END_KEY (30-Sep-26), or the last stock day for a running season.
  ST_PCT                    sell-through in value, both sides at cost (stock value is at cost):
                            (SALE_V - GM_V) / (SALE_V - GM_V + END_STK_V)
  PER_PC_AREA / AREA        CO APF 22 / MAJ_CAT DENSITY_7FT;  AVG_STK_Q x PER_PC_AREA
  GP                        AVG_GM_V / 30 / AREA   (GM per sq ft per day)
  MAJ_GP / ACH_PCT          SUM(AVG_GM_V) / 30 / SUM(AREA) per season x MAJ_CAT;  GP / MAJ_GP
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))
from app.db import get_snowflake_connection  # noqa: E402

CO_APF = 22
DAYS_PER_MONTH = 30
T_OUT = 'V2RETAIL.AKS_GOLD.RPT_GEN_CLR_PERF_SEASON'
SLOCS = "('0001','0006','0017')"

# (season, sort, from, to, months, avg-stock source, end-stock source, end key date)
SEASONS = [
    ('WINTER_LY',   1, '2025-10-01', '2026-01-31', 4, 'M', 'M', '2026-01-01'),
    ('SUMMER',      2, '2026-02-01', '2026-06-30', 5, 'M', 'M', '2026-06-01'),
    ('MILD_WINTER', 3, '2026-07-01', '2026-09-30', 3, 'M', 'D', '2026-09-30'),
    ('WINTER',      4, '2026-10-01', '2027-01-31', 4, 'D', 'D', None),   # running: last stock day
]


def build_sql():
    vals = ',\n    '.join(
        f"('{s}', {o}, '{f}'::DATE, '{t}'::DATE, {n}, '{a}', '{e}', {('NULL' if k is None else repr(k) + '::DATE')})"
        for s, o, f, t, n, a, e, k in SEASONS)
    return f"""
CREATE OR REPLACE TABLE {T_OUT}
COMMENT = 'Gen-art x colour performance by season (WINTER_LY, SUMMER, MILD_WINTER, WINTER). scripts/gen_clr_perf_season.py'
AS
WITH SZ0 AS (
  SELECT * FROM (VALUES
    {vals}
  ) v(SEASON, SEASON_ORD, FROM_DT, TO_DT, MONTHS_DEF, STK_SRC, END_SRC, END_KEY)
), LAST AS (
  SELECT (SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE) LAST_SALE,
         (SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK) LAST_STK
), SZ AS (
  SELECT SZ0.*, LEAST(TO_DT, LAST_SALE) EFF_TO,
         IFF(TO_DT > LAST_SALE, (DATEDIFF('DAY', FROM_DT, LAST_SALE) + 1) / {DAYS_PER_MONTH}, MONTHS_DEF) N_MONTHS,
         COALESCE(END_KEY, LAST_STK) END_DT
  FROM SZ0 CROSS JOIN LAST
), SL AS (
  SELECT z.SEASON, s.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(s.COLOR),''),'NA') CLR,
         MAX(TRIM(s.MAJ_CAT)) MAJ_CAT, MAX(s.SEG) SEG, MODE(TRIM(SPLIT_PART(s.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(s.SALE_V) SALE_V, SUM(s.SALE_Q) SALE_Q, SUM(s.GM_V) GM_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE s JOIN SZ z ON s.DT BETWEEN z.FROM_DT AND z.EFF_TO
  GROUP BY 1, 2, 3
), MD AS (   -- stock days per season from the monthly table
  SELECT z.SEASON, SUM(m.MD) STK_DAYS FROM SZ z JOIN (
    SELECT DT, MAX(DAYS) MD FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK WHERE KPI IN {SLOCS} GROUP BY 1) m
    ON m.DT BETWEEN z.FROM_DT AND z.TO_DT
  WHERE z.STK_SRC = 'M' GROUP BY 1
), DD AS (   -- stock days per season from the day table
  SELECT z.SEASON, COUNT(DISTINCT d.DT) STK_DAYS FROM SZ z JOIN
    (SELECT DISTINCT DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK) d ON d.DT BETWEEN z.FROM_DT AND z.TO_DT
  WHERE z.STK_SRC = 'D' GROUP BY 1
), SKM AS (
  SELECT z.SEASON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) SQ, SUM(k.STOCK_V) SV
  FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK k JOIN SZ z ON k.DT BETWEEN z.FROM_DT AND z.TO_DT AND z.STK_SRC = 'M'
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
), SKD AS (
  SELECT z.SEASON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) SQ, SUM(k.STOCK_V) SV
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK k JOIN SZ z ON k.DT BETWEEN z.FROM_DT AND z.TO_DT AND z.STK_SRC = 'D'
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
), SK AS (
  SELECT a.*, a.SQ / NULLIF(x.STK_DAYS,0) AVG_STK_Q, a.SV / NULLIF(x.STK_DAYS,0) AVG_STK_V, x.STK_DAYS
  FROM (SELECT * FROM SKM) a JOIN MD x ON x.SEASON = a.SEASON
), SK2 AS (
  SELECT a.*, a.SQ / NULLIF(x.STK_DAYS,0) AVG_STK_Q, a.SV / NULLIF(x.STK_DAYS,0) AVG_STK_V, x.STK_DAYS
  FROM (SELECT * FROM SKD) a JOIN DD x ON x.SEASON = a.SEASON
), SKA AS (
  SELECT * FROM SK UNION ALL SELECT * FROM SK2
), EMD AS (  -- per-month DAYS for an END_SRC = 'M' month
  SELECT DT, MAX(DAYS) MD FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK WHERE KPI IN {SLOCS} GROUP BY 1
), ENM AS (
  SELECT z.SEASON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) / MAX(e.MD) END_Q, SUM(k.STOCK_V) / MAX(e.MD) END_V
  FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK k JOIN SZ z ON z.END_SRC = 'M' AND k.DT = z.END_DT
  JOIN EMD e ON e.DT = k.DT
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
), END_D AS (
  SELECT z.SEASON, k.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(k.COLOR),''),'NA') CLR,
         MAX(TRIM(k.MAJ_CAT)) MAJ_CAT, MAX(k.SEG) SEG, MODE(TRIM(SPLIT_PART(k.GEN_ART_DESC, ',', 1))) DESCR,
         SUM(k.STOCK_Q) END_Q, SUM(k.STOCK_V) END_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK k JOIN SZ z ON z.END_SRC = 'D' AND k.DT = z.END_DT
  WHERE k.KPI IN {SLOCS} GROUP BY 1, 2, 3
), EN AS (
  SELECT * FROM ENM UNION ALL SELECT * FROM END_D
), KEYS AS (
  SELECT SEASON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM SL
  UNION ALL SELECT SEASON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM SKA
  UNION ALL SELECT SEASON, GEN, CLR, MAJ_CAT, SEG, DESCR FROM EN
), K AS (
  SELECT SEASON, GEN, CLR, MAX(MAJ_CAT) MAJ_CAT_SRC, MAX(SEG) SEG_SRC, MAX(DESCR) DESCR FROM KEYS GROUP BY 1, 2, 3
), PRD AS (
  SELECT UPPER(TRIM(MAJ_CAT)) M, MAX(SEG) SEG, MAX("DIV") DV, MAX(SUB_DIV) SDV, MAX(DENSITY_7FT) DEN
  FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT GROUP BY 1
), B AS (
  SELECT K.SEASON, z.SEASON_ORD, z.FROM_DT, z.EFF_TO TO_DT, z.N_MONTHS, z.END_DT, z.END_SRC,
         K.GEN GEN_ART_NUMBER, K.CLR, K.DESCR GEN_ART_DESC, K.MAJ_CAT_SRC, K.SEG_SRC,
         COALESCE(SL.SALE_V,0) SALE_V, COALESCE(SL.SALE_Q,0) SALE_Q, COALESCE(SL.GM_V,0) GM_V,
         COALESCE(SKA.AVG_STK_Q,0) AVG_STK_Q, COALESCE(SKA.AVG_STK_V,0) AVG_STK_V,
         COALESCE(EN.END_Q,0) END_STK_Q, COALESCE(EN.END_V,0) END_STK_V,
         COALESCE(MD.STK_DAYS, DD.STK_DAYS) STK_DAYS
  FROM K JOIN SZ z ON z.SEASON = K.SEASON
  LEFT JOIN SL  ON SL.SEASON = K.SEASON AND SL.GEN = K.GEN AND SL.CLR = K.CLR
  LEFT JOIN SKA ON SKA.SEASON = K.SEASON AND SKA.GEN = K.GEN AND SKA.CLR = K.CLR
  LEFT JOIN EN  ON EN.SEASON = K.SEASON AND EN.GEN = K.GEN AND EN.CLR = K.CLR
  LEFT JOIN MD ON MD.SEASON = K.SEASON LEFT JOIN DD ON DD.SEASON = K.SEASON
), C AS (
  SELECT B.*, COALESCE(al.MAJ_CAT, B.MAJ_CAT_SRC) MAJ_CAT, P.SEG, P.DV "DIV", P.SDV SUB_DIV,
         NULLIF(P.DEN,0) DENSITY, {CO_APF} / NULLIF(P.DEN,0) PER_PC_AREA,
         B.AVG_STK_Q * {CO_APF} / NULLIF(P.DEN,0) AREA
  FROM B LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MAJ_CAT_ALIAS al ON al.SRC_MAJ_CAT = B.MAJ_CAT_SRC
  LEFT JOIN PRD P ON P.M = UPPER(COALESCE(al.MAJ_CAT, B.MAJ_CAT_SRC))
), D AS (
  SELECT C.*, SALE_V / N_MONTHS AVG_SALE_V, SALE_Q / N_MONTHS AVG_SALE_Q, GM_V / N_MONTHS AVG_GM_V,
         (GM_V / N_MONTHS / {DAYS_PER_MONTH}) / NULLIF(AREA,0) GP,
         SUM(GM_V / N_MONTHS / {DAYS_PER_MONTH}) OVER (PARTITION BY SEASON, MAJ_CAT)
           / NULLIF(SUM(AREA) OVER (PARTITION BY SEASON, MAJ_CAT),0) MAJ_GP
  FROM C
), PM AS (   -- every colour type per gen-art x SAP colour (article master -> colour master)
  SELECT GEN_ARTICLE_NUMBER GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR,
         MODE(NULLIF(TRIM(COLOR_CODE),'')) CLR_CODE, MODE(NULLIF(TRIM(NEW_COLOR_CODE),'')) NEW_CLR_CODE,
         MODE(NULLIF(TRIM(NEW_COLOR_DESC),'')) NEW_CLR_DESC
  FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER GROUP BY 1, 2
), CM AS (
  SELECT CHILD_COL_SHORT_NAME CC, MAX(FATHER_COLOR) FATHER_CLR, MAX(GRNAD_FATHER) CLR_TYPE, MAX(SHADE) SHADE,
         MAX(HEX_CODE) HEX_CODE
  FROM V2RETAIL.SILVER.VW_SRM_COLOUR_MASTER GROUP BY 1
), DC AS (
  SELECT D.*, PM.CLR_CODE, PM.NEW_CLR_CODE, PM.NEW_CLR_DESC, CM.FATHER_CLR, CM.CLR_TYPE, CM.SHADE,
         CASE LEFT(CM.SHADE, 2) WHEN 'L_' THEN 'LIGHT' WHEN 'M_' THEN 'MEDIUM' WHEN 'D_' THEN 'DARK'
              ELSE CM.SHADE END CLR_DEPTH, CM.HEX_CODE
  FROM D LEFT JOIN PM ON PM.GEN = D.GEN_ART_NUMBER AND PM.CLR = D.CLR
  LEFT JOIN CM ON CM.CC = PM.NEW_CLR_CODE
)
SELECT SEASON, SEASON_ORD, FROM_DT, TO_DT, N_MONTHS, END_DT, END_SRC, STK_DAYS,
       COALESCE(SEG, SEG_SRC) SEG, "DIV", SUB_DIV, MAJ_CAT, GEN_ART_NUMBER, GEN_ART_DESC, CLR,
       CLR_CODE, NEW_CLR_CODE, NEW_CLR_DESC, FATHER_CLR, CLR_TYPE, SHADE, CLR_DEPTH, HEX_CODE,
       SALE_V, SALE_Q, GM_V, GM_V / NULLIF(SALE_V,0) GM_PCT,
       AVG_SALE_V, AVG_SALE_Q, AVG_GM_V, AVG_STK_Q, AVG_STK_V, END_STK_Q, END_STK_V,
       (SALE_V - GM_V) / NULLIF(SALE_V - GM_V + END_STK_V, 0) ST_PCT,
       {CO_APF} CO_APF, DENSITY, PER_PC_AREA, AREA, GP, MAJ_GP, GP / NULLIF(MAJ_GP,0) ACH_PCT,
       CURRENT_TIMESTAMP() CREATED_AT
FROM DC
WHERE SALE_V <> 0 OR SALE_Q <> 0 OR GM_V <> 0 OR AVG_STK_Q <> 0 OR END_STK_Q <> 0
"""


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else 'GEN_CLR_PERF_SEASON.xlsx'
    conn = get_snowflake_connection()
    try:
        cur = conn.cursor()
        cur.execute(build_sql())
        print('table built:', T_OUT)
        cur.execute(f"""SELECT SEASON, FROM_DT, TO_DT, N_MONTHS, END_DT, END_SRC, STK_DAYS, COUNT(*) ROWS_,
                               SUM(SALE_V) SALE_V, SUM(GM_V) GM_V, SUM(AVG_STK_Q) AVG_STK_Q, SUM(END_STK_Q) END_STK_Q,
                               SUM(END_STK_V) END_STK_V,
                               SUM(SALE_V - GM_V) / NULLIF(SUM(SALE_V - GM_V + END_STK_V),0) ST_PCT,
                               SUM(IFF(AREA > 0, AVG_GM_V, 0)) / {DAYS_PER_MONTH} / NULLIF(SUM(IFF(AREA > 0, AREA, 0)),0) CO_GP
                        FROM {T_OUT} GROUP BY 1,2,3,4,5,6,7 ORDER BY MIN(SEASON_ORD)""")
        smry = cur.fetch_pandas_all()
        cur.execute(f"""SELECT * EXCLUDE (SEASON_ORD, CREATED_AT) FROM {T_OUT}
                        ORDER BY SEASON_ORD, SEG, "DIV", SUB_DIV, MAJ_CAT, SALE_V DESC""")
        df = cur.fetch_pandas_all()
        cur.execute(f"""SELECT SEASON, SEG, "DIV", SUB_DIV, MAJ_CAT, COUNT(*) GEN_CLR_CNT,
                               SUM(SALE_V) SALE_V, SUM(SALE_Q) SALE_Q, SUM(GM_V) GM_V, SUM(GM_V)/NULLIF(SUM(SALE_V),0) GM_PCT,
                               SUM(AVG_SALE_V) AVG_SALE_V, SUM(AVG_SALE_Q) AVG_SALE_Q, SUM(AVG_GM_V) AVG_GM_V,
                               SUM(AVG_STK_Q) AVG_STK_Q, SUM(AVG_STK_V) AVG_STK_V, SUM(END_STK_Q) END_STK_Q, SUM(END_STK_V) END_STK_V,
                               SUM(SALE_V - GM_V) / NULLIF(SUM(SALE_V - GM_V + END_STK_V),0) ST_PCT,
                               MAX(DENSITY) DENSITY, SUM(AREA) AREA, MAX(MAJ_GP) MAJ_GP
                        FROM {T_OUT} GROUP BY 1,2,3,4,5 ORDER BY MIN(SEASON_ORD), SALE_V DESC""")
        maj = cur.fetch_pandas_all()
    finally:
        conn.close()
    print(smry.to_string())
    write_xlsx(smry, df, maj, out)
    print(f'rows {len(df):,}  maj {len(maj):,}  -> {out}')


def write_xlsx(smry, df, maj, out):
    import pandas as pd
    from openpyxl.styles import Font, PatternFill, Alignment
    from openpyxl.utils import get_column_letter

    pct = {'GM_PCT', 'ACH_PCT', 'ST_PCT'}
    dec2 = {'DENSITY', 'PER_PC_AREA', 'GP', 'MAJ_GP', 'CO_GP', 'CO_APF', 'N_MONTHS'}
    with pd.ExcelWriter(out, engine='openpyxl') as xw:
        for name, d in (('SEASONS', smry), ('GEN_CLR', df), ('MAJ_CAT', maj)):
            d.to_excel(xw, sheet_name=name, index=False, startrow=1)
            ws = xw.sheets[name]
            ws['A1'] = (f'Gen-art x colour performance by season  |  avg stock and end stock = 0001+0006+0017  |  '
                        f'CO APF {CO_APF}  |  GP = avg monthly GM / {DAYS_PER_MONTH} / area (per day psf)  |  '
                        f'ST% = cost of sale / (cost of sale + end stock value)  |  SUMMER end stock = June average (no 30-Jun stock)')
            ws['A1'].font = Font(bold=True, size=10)
            hdr = PatternFill('solid', fgColor='1F3864')
            for j, col in enumerate(d.columns, 1):
                c = ws.cell(row=2, column=j)
                c.font = Font(bold=True, color='FFFFFF', size=9)
                c.fill = hdr
                c.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
                fmt = '0.0%' if col in pct else '#,##0.00' if col in dec2 else '#,##0' if d[col].dtype.kind in 'fi' else None
                ws.column_dimensions[get_column_letter(j)].width = max(10, min(32, len(col) + 2))
                if fmt:
                    for r in range(3, len(d) + 3):
                        ws.cell(row=r, column=j).number_format = fmt
            ws.freeze_panes = 'A3'
            ws.auto_filter.ref = f'A2:{get_column_letter(len(d.columns))}{len(d) + 2}'


if __name__ == '__main__':
    main()
