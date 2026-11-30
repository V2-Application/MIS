"""Generic article (gen-art x colour) performance report — YTD.

    venv/Scripts/python.exe scripts/gen_clr_perf_ytd.py [FROM] [TO] [OUT.xlsx]
    defaults: 2026-03-01 2026-09-30

Builds AKS_GOLD.RPT_GEN_CLR_PERF_YTD and writes an Excel file.

  SALE_V / SALE_Q / GM_V   BRONZE.DAY_WISE_ST_VAR_SALE, all stores, FROM..TO (totals)
  AVG_SALE_V / _Q / AVG_GM_V  totals / N_MONTHS (calendar months FROM..TO, 7 for Mar..Sep)
  AVG_STK_Q / AVG_STK_V    BRONZE.MONTH_WISE_ST_VAR_STOCK, SLOC 0001 + 0006 + 0017.
                           STOCK_Q there is stock summed over the month's snapshot days (DAYS),
                           so avg = sum of stock-days / company snapshot days in the window
                           (day-wise stock only exists from 21-Aug-2026).
  PER_PC_AREA              CO APF (22) / MAJ_CAT DENSITY_7FT (AKS_SILVER.SLV_DIM_PRODUCT, via SLV_MAJ_CAT_ALIAS)
  AREA                     AVG_STK_Q x PER_PC_AREA
  GP                       AVG_GM_V / 30 / AREA   (GM per sq ft per day, 30-day month)
  MAJ_GP                   SUM(AVG_GM_V) / 30 / SUM(AREA) over the MAJ_CAT
  ACH_PCT                  GP / MAJ_GP
"""
import os
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))
from app.db import get_snowflake_connection  # noqa: E402

CO_APF = 22
DAYS_PER_MONTH = 30   # GP is per day: avg monthly GM / 30 / area
T_OUT = 'V2RETAIL.AKS_GOLD.RPT_GEN_CLR_PERF_YTD'


def build_sql(frm, to):
    return f"""
CREATE OR REPLACE TABLE {T_OUT}
COMMENT = 'Gen-art x colour performance {frm}..{to}. scripts/gen_clr_perf_ytd.py'
AS
WITH NM AS (SELECT DATEDIFF('MONTH', '{frm}'::DATE, '{to}'::DATE) + 1 AS N_MONTHS),
SNAP AS (
  SELECT SUM(MD) AS SNAP_DAYS FROM (
    SELECT DT, MAX(DAYS) MD FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK
    WHERE DT BETWEEN DATE_TRUNC('MONTH', '{frm}'::DATE) AND '{to}' AND KPI IN ('0001','0006','0017') GROUP BY 1)
), SL AS (
  SELECT GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR, MAX(TRIM(MAJ_CAT)) MAJ_CAT, MAX(SEG) SEG,
         MODE(TRIM(SPLIT_PART(GEN_ART_DESC, ',', 1))) DESCR,
         SUM(SALE_V) SALE_V, SUM(SALE_Q) SALE_Q, SUM(GM_V) GM_V
  FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE WHERE DT BETWEEN '{frm}' AND '{to}' GROUP BY 1, 2
), SK AS (
  SELECT GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR, MAX(TRIM(MAJ_CAT)) MAJ_CAT, MAX(SEG) SEG,
         MODE(TRIM(SPLIT_PART(GEN_ART_DESC, ',', 1))) DESCR,
         SUM(IFF(KPI='0001', STOCK_Q, 0)) Q1, SUM(IFF(KPI='0006', STOCK_Q, 0)) Q6, SUM(IFF(KPI='0017', STOCK_Q, 0)) Q17,
         SUM(STOCK_Q) SQ, SUM(STOCK_V) SV
  FROM V2RETAIL.BRONZE.MONTH_WISE_ST_VAR_STOCK
  WHERE DT BETWEEN DATE_TRUNC('MONTH', '{frm}'::DATE) AND '{to}' AND KPI IN ('0001','0006','0017') GROUP BY 1, 2
), PRD AS (
  SELECT UPPER(TRIM(MAJ_CAT)) M, MAX(SEG) SEG, MAX("DIV") DV, MAX(SUB_DIV) SDV, MAX(DENSITY_7FT) DEN
  FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT GROUP BY 1
), B AS (
  SELECT COALESCE(SL.GEN, SK.GEN) GEN_ART_NUMBER, COALESCE(SL.CLR, SK.CLR) CLR,
         COALESCE(SL.DESCR, SK.DESCR) GEN_ART_DESC, COALESCE(SL.MAJ_CAT, SK.MAJ_CAT) MAJ_CAT_SRC,
         COALESCE(SL.SEG, SK.SEG) SEG_SRC,
         COALESCE(SL.SALE_V,0) SALE_V, COALESCE(SL.SALE_Q,0) SALE_Q, COALESCE(SL.GM_V,0) GM_V,
         COALESCE(SK.Q1,0)/S.SNAP_DAYS AVG_STK_0001_Q, COALESCE(SK.Q6,0)/S.SNAP_DAYS AVG_STK_0006_Q,
         COALESCE(SK.Q17,0)/S.SNAP_DAYS AVG_STK_0017_Q,
         COALESCE(SK.SQ,0)/S.SNAP_DAYS AVG_STK_Q, COALESCE(SK.SV,0)/S.SNAP_DAYS AVG_STK_V, S.SNAP_DAYS, NM.N_MONTHS
  FROM SL FULL OUTER JOIN SK ON SK.GEN = SL.GEN AND SK.CLR = SL.CLR CROSS JOIN SNAP S CROSS JOIN NM
), C AS (
  SELECT B.*, COALESCE(al.MAJ_CAT, B.MAJ_CAT_SRC) MAJ_CAT, P.SEG, P.DV "DIV", P.SDV SUB_DIV,
         NULLIF(P.DEN,0) AS DENSITY,
         {CO_APF} / NULLIF(P.DEN,0) AS PER_PC_AREA,
         B.AVG_STK_Q * {CO_APF} / NULLIF(P.DEN,0) AS AREA
  FROM B LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MAJ_CAT_ALIAS al ON al.SRC_MAJ_CAT = B.MAJ_CAT_SRC
  LEFT JOIN PRD P ON P.M = UPPER(COALESCE(al.MAJ_CAT, B.MAJ_CAT_SRC))
), D AS (
  SELECT C.*, SALE_V / N_MONTHS AVG_SALE_V, SALE_Q / N_MONTHS AVG_SALE_Q, GM_V / N_MONTHS AVG_GM_V,
         (GM_V / N_MONTHS / {DAYS_PER_MONTH}) / NULLIF(AREA,0) GP,
         SUM(GM_V / N_MONTHS / {DAYS_PER_MONTH}) OVER (PARTITION BY MAJ_CAT) / NULLIF(SUM(AREA) OVER (PARTITION BY MAJ_CAT),0) MAJ_GP
  FROM C
)
SELECT COALESCE(SEG, SEG_SRC) SEG, "DIV", SUB_DIV, MAJ_CAT, GEN_ART_NUMBER, GEN_ART_DESC, CLR,
       SALE_V, SALE_Q, GM_V, GM_V / NULLIF(SALE_V,0) GM_PCT,
       N_MONTHS, AVG_SALE_V, AVG_SALE_Q, AVG_GM_V,
       AVG_STK_0001_Q, AVG_STK_0006_Q, AVG_STK_0017_Q, AVG_STK_Q, AVG_STK_V,
       {CO_APF} CO_APF, DENSITY, PER_PC_AREA, AREA, GP, MAJ_GP, GP / NULLIF(MAJ_GP,0) ACH_PCT,
       SNAP_DAYS, '{frm}'::DATE FROM_DT, '{to}'::DATE TO_DT, CURRENT_TIMESTAMP() CREATED_AT
FROM D
"""


def main():
    frm = sys.argv[1] if len(sys.argv) > 1 else '2026-03-01'
    to = sys.argv[2] if len(sys.argv) > 2 else '2026-09-30'
    out = sys.argv[3] if len(sys.argv) > 3 else f'GEN_CLR_PERF_{frm}_{to}.xlsx'
    conn = get_snowflake_connection()
    try:
        cur = conn.cursor()
        cur.execute(build_sql(frm, to))
        print('table built:', T_OUT)
        cur.execute(f"""SELECT * EXCLUDE (FROM_DT, TO_DT, CREATED_AT) FROM {T_OUT}
                        WHERE SALE_V <> 0 OR SALE_Q <> 0 OR GM_V <> 0 OR AVG_STK_Q <> 0
                        ORDER BY SEG, "DIV", SUB_DIV, MAJ_CAT, SALE_V DESC""")
        df = cur.fetch_pandas_all()
        cur.execute(f"""SELECT SEG, "DIV", SUB_DIV, MAJ_CAT, COUNT(*) GEN_CLR_CNT, SUM(SALE_V) SALE_V, SUM(SALE_Q) SALE_Q,
                               SUM(GM_V) GM_V, SUM(GM_V)/NULLIF(SUM(SALE_V),0) GM_PCT,
                               SUM(AVG_SALE_V) AVG_SALE_V, SUM(AVG_SALE_Q) AVG_SALE_Q, SUM(AVG_GM_V) AVG_GM_V, SUM(AVG_STK_Q) AVG_STK_Q,
                               SUM(AVG_STK_V) AVG_STK_V, MAX(DENSITY) DENSITY, SUM(AREA) AREA, MAX(MAJ_GP) MAJ_GP
                        FROM {T_OUT} WHERE SALE_V <> 0 OR SALE_Q <> 0 OR GM_V <> 0 OR AVG_STK_Q <> 0
                        GROUP BY 1,2,3,4 ORDER BY SALE_V DESC""")
        maj = cur.fetch_pandas_all()
    finally:
        conn.close()
    write_xlsx(df, maj, out, frm, to)
    print(f'rows {len(df):,}  maj {len(maj):,}  -> {out}')


def write_xlsx(df, maj, out, frm, to):
    import pandas as pd
    from openpyxl.styles import Font, PatternFill, Alignment
    from openpyxl.utils import get_column_letter

    pct = {'GM_PCT', 'ACH_PCT'}
    dec2 = {'DENSITY', 'PER_PC_AREA', 'GP', 'MAJ_GP', 'CO_APF'}
    with pd.ExcelWriter(out, engine='openpyxl') as xw:
        for name, d in (('GEN_CLR', df), ('MAJ_CAT', maj)):
            d.to_excel(xw, sheet_name=name, index=False, startrow=1)
            ws = xw.sheets[name]
            ws['A1'] = f'Gen-art x colour performance  {frm} to {to}  |  avg stock = 0001+0006+0017  |  CO APF {CO_APF}  |  GP = avg monthly GM / {DAYS_PER_MONTH} / area (per day psf)'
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
