"""Month-wise review for ONE major category: category totals + every gen-art colour, Oct-25 .. current month.

    venv/Scripts/python.exe scripts/gen_clr_month_review.py M_TEES_HS [OUT.xlsx]

Read-only (SELECTs only). Per month:
  SALE_V / SALE_Q / GM_V   BRONZE.DAY_WISE_ST_VAR_SALE, all stores, to the last sale date
  OP_* / CL_*              opening / closing stock, qty and value, per SLOC 0001, 0006 and total.
                           Same source and method as the month-wise stock table's month-end snapshot
                           (BRONZE.SP_MONTH_WISE_ST_VAR_STOCK_KPI, store side): BRONZE.ET_STOCK_DATA LABST /
                           LABST_DMBTR, per store the latest STOCK_DATE on or before the as-of within 62 days,
                           scope as the portal's Store Stock: category + article type from SLV_PRODUCT_MASTER_SNAP,
                           only active STORE plants (SLV_MIS_STORE_MASTER) - 0001 at DCs / hubs excluded.
                           As-of = month end (running month = latest stock date). OP = previous month's CL,
                           Oct-25 OP = 30-Sep-25. OP_SRC / CL_SRC hold the as-of date.
  AVG_STK_Q / _V           (OP + CL) / 2
  NEW_CLR_CODE / _DESC     article master (VW_PRODUCT_MASTER) per gen-art x SAP colour
  ST_PCT                   (SALE_V - GM_V) / (SALE_V - GM_V + CL_STK_V)   value at cost
  AREA                     AVG_STK_Q x 22 / DENSITY_7FT
  GP                       GM_V / N_MONTHS / 30 / AREA          (N_MONTHS = 1, running month = days / 30)
  MAJ_GP                   SUM(GM_V / N / 30) / SUM(AREA) over every gen-art colour in the category
  ACH_PCT                  GP / MAJ_GP
"""
import os
import sys
import datetime as dt

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))
from app.db import get_snowflake_connection  # noqa: E402

CO_APF, DPM = 22, 30
SLOCS = ['0001', '0006']          # stock SLOCs used (0017 excluded on review, 25-Nov-26)
FIRST = dt.date(2025, 10, 1)
LOOKBACK = 62                     # days, as in SP_MONTH_WISE_ST_VAR_STOCK_KPI


def months_to(last):
    out, m = [], FIRST
    while m <= last:
        out.append(m)
        m = (m.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
    return out


def month_end(m):
    return (m.replace(day=28) + dt.timedelta(days=4)).replace(day=1) - dt.timedelta(days=1)


def main():
    import pandas as pd
    cat = sys.argv[1].upper()
    out = sys.argv[2] if len(sys.argv) > 2 else f'{cat}_month_review.xlsx'
    sl = "('" + "','".join(SLOCS) + "')"
    conn = get_snowflake_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"""SELECT SRC_MAJ_CAT FROM V2RETAIL.AKS_SILVER.SLV_MAJ_CAT_ALIAS WHERE MAJ_CAT = '{cat}'""")
        names = {cat} | {r[0] for r in cur.fetchall()}
        cin = "('" + "','".join(sorted(names)) + "')"
        cur.execute("SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE")
        last_sale = cur.fetchone()[0]
        months = months_to(last_sale)
        cur.execute(f"SELECT MAX(DENSITY_7FT) FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT WHERE UPPER(TRIM(MAJ_CAT)) = '{cat}'")
        density = float(cur.fetchone()[0] or 0) or None
        cur.execute(f"SELECT MAX(STOCK_DATE)::DATE FROM V2RETAIL.BRONZE.ET_STOCK_DATA WHERE STOCK_DATE::DATE <= '{last_sale}'")
        last_stk = cur.fetchone()[0]
        op0 = FIRST - dt.timedelta(days=1)                               # opening of the first month
        cl_asof = {m: min(month_end(m), last_stk) for m in months}       # running month: latest stock date
        dates = sorted({op0} | set(cl_asof.values()))

        def q(sql):
            cur.execute(sql)
            return cur.fetch_pandas_all()

        sale = q(f"""SELECT DATE_TRUNC('MONTH', DT) MON, GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR,
                            MODE(TRIM(SPLIT_PART(GEN_ART_DESC, ',', 1))) DESCR,
                            SUM(SALE_V) SALE_V, SUM(SALE_Q) SALE_Q, SUM(GM_V) GM_V
                     FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
                     WHERE DT BETWEEN '{FIRST}' AND '{last_sale}' AND TRIM(MAJ_CAT) IN {cin}
                     GROUP BY 1, 2, 3""")
        stk = q(stock_sql(dates, cin, sl))
        pm = q(f"""SELECT GEN_ARTICLE_NUMBER GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR,
                          MODE(NULLIF(TRIM(NEW_COLOR_CODE),'')) NEW_CLR_CODE, MODE(NULLIF(TRIM(NEW_COLOR_DESC),'')) NEW_CLR_DESC
                   FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER
                   WHERE GEN_ARTICLE_NUMBER IN (SELECT DISTINCT GEN_ART_NUMBER FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
                                                WHERE DT >= '{FIRST}' AND TRIM(MAJ_CAT) IN {cin}
                                                UNION SELECT DISTINCT GEN_ART_NUMBER FROM V2RETAIL.BRONZE.DIM_PRODUCT
                                                WHERE MAJ_CAT IN {cin})
                   GROUP BY 1, 2""")
    finally:
        conn.close()

    for d in (sale, stk):
        for c in d.columns:
            if c in ('MON', 'ASOF'):
                d[c] = pd.to_datetime(d[c]).dt.date
            elif c in ('SALE_V', 'SALE_Q', 'GM_V', 'SQ', 'SV'):
                d[c] = pd.to_numeric(d[c]).astype(float)
    for d in (sale, stk, pm):
        d['GEN'] = d.GEN.astype(str)

    def wide(df, pre):
        p = df.pivot_table(index=['MON', 'GEN', 'CLR'], columns='SLOC', values=['SQ', 'SV'], aggfunc='sum').fillna(0)
        p.columns = [f'{pre}{"Q" if c == "SQ" else "V"}_{s}' for c, s in p.columns]
        for s in SLOCS:
            for k in 'QV':
                p[f'{pre}{k}_{s}'] = p.get(f'{pre}{k}_{s}', 0.0)
        return p
    # closing = the month's own as-of;  opening = the previous month's closing as-of
    cl_of = {v: m for m, v in cl_asof.items()}
    op_of = {op0: months[0], **{cl_asof[months[i]]: months[i + 1] for i in range(len(months) - 1)}}
    clw = wide(stk[stk.ASOF.isin(list(cl_of))].assign(MON=lambda d: d.ASOF.map(cl_of)), 'CL_')
    opw = wide(stk[stk.ASOF.isin(list(op_of))].assign(MON=lambda d: d.ASOF.map(op_of)), 'OP_')
    sl_ = sale.set_index(['MON', 'GEN', 'CLR'])[['SALE_V', 'SALE_Q', 'GM_V']]
    g = pd.concat([sl_, opw, clw], axis=1).fillna(0)
    g = g[(g.abs().sum(axis=1)) > 0].reset_index()
    descr = pd.concat([sale[['GEN', 'CLR', 'DESCR']], stk[['GEN', 'CLR', 'DESCR']]]).dropna().groupby(['GEN', 'CLR']).DESCR.first()
    g['DESCR'] = [descr.get((a, b), '') for a, b in zip(g.GEN, g.CLR)]
    pmap = {(a, b): (c_, d_) for a, b, c_, d_ in pm[['GEN', 'CLR', 'NEW_CLR_CODE', 'NEW_CLR_DESC']].itertuples(index=False)}
    g['NEW_CLR_CODE'] = [pmap.get((a, b), (None, None))[0] for a, b in zip(g.GEN, g.CLR)]
    g['NEW_CLR_DESC'] = [pmap.get((a, b), (None, None))[1] for a, b in zip(g.GEN, g.CLR)]
    nm = {m: (((last_sale - m).days + 1) / DPM if month_end(m) > last_sale else 1.0) for m in months}
    op_dt = {m: d for d, m in op_of.items()}
    g['N_MONTHS'] = g.MON.map(nm)
    g['OP_SRC'] = g.MON.map(lambda m: op_dt[m].strftime('%d-%b-%y'))
    g['CL_SRC'] = g.MON.map(lambda m: cl_asof[m].strftime('%d-%b-%y'))
    g['DENSITY'] = density
    g['MONTH'] = g.MON.map(lambda x: x.strftime('%b-%y'))
    g['MAJ_CAT'] = cat
    g = g.sort_values(['MON', 'SALE_V'], ascending=[True, False])
    g, c = bottom_up(g)
    write_xlsx(g, c, out, cat, last_sale)
    print(c[['MONTH', 'OP_SRC', 'CL_SRC', 'SALE_V', 'GM_V', 'OP_Q', 'OP_V', 'CL_Q', 'CL_V', 'AVG_STK_Q', 'ST_PCT', 'AREA',
             'MAJ_GP']].round(2).to_string(index=False))
    print(f'gen-clr rows {len(g):,} -> {out}')


# Portal (Planning > Open Stock > Store Stock, planning-service storeStockLoc.js) scope, matched on review 25-Nov-26:
#   category + article type from AKS_SILVER.SLV_PRODUCT_MASTER_SNAP, its article-type list, and only plants that are
#   ST_TYP = 'STORE' and not IN-ACT in AKS_SILVER.SLV_MIS_STORE_MASTER (0001 at DCs / hubs is NOT store stock).
ART_TYPES = ("'1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125','1130','1131',"
             "'1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230','1231','1232','1233','1240',"
             "'1241','1242','1243','1250','1251','1260','1264','1265','1510','1511','1512','1513','1516','1518'")


def stock_sql(dates, cin, sl):
    """Store stock per as-of date: per store the latest ET_STOCK_DATA date on or before the as-of within LOOKBACK
    days (as SP_MONTH_WISE_ST_VAR_STOCK_KPI); LABST / LABST_DMBTR; scope as the portal's Store Stock (above)."""
    vals = ', '.join(f"('{d}'::DATE)" for d in dates)
    return f"""
        WITH K AS (SELECT * FROM (VALUES {vals}) v(ASOF)),
        P AS (
          SELECT TO_VARCHAR(TRY_TO_NUMBER(ARTICLE_NUMBER)) mat_key, TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN_ART_NUMBER,
                 NVL(NULLIF(TRIM(COLOR),''),'NA') COL, TRIM(SPLIT_PART(GEN_ARTICLE_DESC, ',', 1)) DESCR
          FROM V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP
          WHERE UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) IN {cin}
            AND UPPER(TRIM(TO_VARCHAR(ARTICLE_TYPE))) IN ({ART_TYPES})
          QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1),
        ST AS (
          SELECT TRIM(ST_CD) ST_CD FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
          QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
            AND TRIM(NVL(ST_TYP,'')) = 'STORE' AND UPPER(TRIM(NVL(ST_STAT,''))) <> 'IN-ACT'),
        D AS (SELECT DISTINCT STOCK_DATE::DATE SD, WERKS FROM V2RETAIL.BRONZE.ET_STOCK_DATA
              WHERE STOCK_DATE::DATE BETWEEN DATEADD(day, -{LOOKBACK}, '{dates[0]}'::DATE) AND '{dates[-1]}'::DATE),
        PICK AS (SELECT K.ASOF, D.WERKS, MAX(D.SD) SD FROM K JOIN D
                 ON D.SD BETWEEN DATEADD(day, -{LOOKBACK}, K.ASOF) AND K.ASOF GROUP BY 1, 2)
        SELECT PICK.ASOF, P.GEN_ART_NUMBER GEN, P.COL CLR, TRIM(s.LGORT) SLOC, MODE(P.DESCR) DESCR,
               SUM(s.LABST) SQ, SUM(s.LABST_DMBTR) SV
        FROM PICK JOIN ST ON ST.ST_CD = TRIM(PICK.WERKS)
        JOIN V2RETAIL.BRONZE.ET_STOCK_DATA s ON s.WERKS = PICK.WERKS AND s.STOCK_DATE::DATE = PICK.SD
        JOIN P ON LTRIM(s.MATNR,'0') = P.mat_key
        WHERE TRIM(s.LGORT) IN {sl}
        GROUP BY 1, 2, 3, 4"""


# -- the algorithm --------------------------------------------------------------------------------------------
# Gen-art colour level (one row per month x gen-art x SAP colour), from base data:
#   OP_Q / OP_V / CL_Q / CL_V = SLOC 0001 + 0006
#   GM_PCT = GM_V / SALE_V;  AVG_STK = (OP + CL) / 2;  ST_PCT = (SALE_V - GM_V) / (SALE_V - GM_V + CL_V)
#   AREA = AVG_STK_Q x APF / DENSITY;  GM_DAY = GM_V / N_MONTHS / 30;  GP = GM_DAY / AREA
# MAJ level, bottom-up: SUM every BASE column over the category's gen-art colours for the month
#   (SALE_V, SALE_Q, GM_V, OP/CL qty and value per SLOC), then run the SAME formulas on those sums:
#   MAJ AVG_STK = (sum OP + sum CL) / 2;  MAJ AREA = MAJ AVG_STK_Q x APF / DENSITY;  MAJ GM_DAY = sum GM_V / N / 30
#   MAJ_GP = MAJ GM_DAY / MAJ AREA
# Back to gen-art colour: MAJ_GP = its category's MAJ_GP for the month;  ACH_PCT = GP / MAJ_GP
BASE_SLOC = [f'{p}{k}_{s}' for p in ('OP_', 'CL_') for k in 'QV' for s in SLOCS]
BASE_ADD = ['SALE_V', 'SALE_Q', 'GM_V'] + BASE_SLOC


def derive(d):
    d = d.copy()
    for p in ('OP_', 'CL_'):
        for k in 'QV':
            d[p + k] = sum(d[f'{p}{k}_{s}'] for s in SLOCS)
    d['GM_PCT'] = d.GM_V / d.SALE_V.where(d.SALE_V != 0) * 100
    d['AVG_STK_Q'] = (d.OP_Q + d.CL_Q) / 2
    d['AVG_STK_V'] = (d.OP_V + d.CL_V) / 2
    cg = d.SALE_V - d.GM_V
    d['ST_PCT'] = cg / (cg + d.CL_V).where((cg + d.CL_V) != 0) * 100
    d['AREA'] = d.AVG_STK_Q * CO_APF / d.DENSITY
    d['GM_DAY'] = d.GM_V / d.N_MONTHS / DPM
    d['GP'] = d.GM_DAY / d.AREA.where(d.AREA > 0)
    return d


def bottom_up(g):
    g = derive(g)
    c = g.groupby(['MON', 'MONTH', 'MAJ_CAT'])[BASE_ADD].sum().reset_index()
    first = g.groupby('MON')[['N_MONTHS', 'DENSITY', 'OP_SRC', 'CL_SRC']].first()
    c = c.join(first, on='MON')
    c['GEN_CLR_CNT'] = c.MON.map(g.groupby('MON').size())
    c = derive(c).sort_values('MON')
    c['MAJ_GP'] = c.GP
    g['MAJ_GP'] = g.MON.map(dict(zip(c.MON, c.MAJ_GP)))
    g['ACH_PCT'] = g.GP / g.MAJ_GP * 100
    return g, c


ALGO_STEPS = [
    ('STEP 1  base data', 'Per month x gen-art x SAP colour: SALE V, SALE Q, GM V (day-wise sale, all stores); opening and closing stock '
                          'qty and value per SLOC 0001 and 0006 (blue cells in GEN_CLR).'),
    ('', 'Stock source, every month (same as the opening stock): BRONZE.ET_STOCK_DATA LABST / LABST_DMBTR, per store the latest '
         'stock date on or before the month end within 62 days (as SP_MONTH_WISE_ST_VAR_STOCK_KPI). Scope as the portal Store Stock: '
         'category and article type from SLV_PRODUCT_MASTER_SNAP, active STORE plants only (no DC / hub 0001).'),
    ('', 'CL = month-end position (Nov-26 = latest stock date); OP = previous month CL (Oct-25 OP = 30-Sep-25). OP_SRC / CL_SRC = as-of date.'),
    ('STEP 2  gen-art colour', 'OP Q/V, CL Q/V = 0001 + 0006'),
    ('', 'GM % = GM V / SALE V'),
    ('', 'AVG STK Q/V = (OP + CL) / 2'),
    ('', 'ST % = (SALE V - GM V) / (SALE V - GM V + CL V)     value at cost'),
    ('', 'AREA = AVG STK Q x CO_APF / DENSITY (MAJ CAT DENSITY_7FT)'),
    ('', 'GM/DAY = GM V / N MONTHS / DAYS_PER_MONTH     (N MONTHS = 1; running month = elapsed days / 30)'),
    ('', 'GP = GM/DAY / AREA     (Rs GM per sq ft per day)'),
    ('STEP 3  MAJ level, bottom-up', 'CATEGORY sheet: SUMIFS of every BASE column of GEN_CLR for the month (sale, GM, OP and CL per SLOC). '
                                     'No derived value is summed.'),
    ('', 'Then the same formulas on those sums: AVG STK = (sum OP + sum CL) / 2, AREA = AVG STK Q x CO_APF / DENSITY, '
         'GM/DAY = sum GM V / N / 30, ST % on the sums.'),
    ('', 'MAJ GP = MAJ GM/DAY / MAJ AREA'),
    ('STEP 4  back to gen-art colour', 'MAJ GP on each GEN_CLR row = its month MAJ GP from CATEGORY;  ACH % = GP / MAJ GP'),
]


def write_xlsx(g, c, out, cat, last_sale):
    """Workbook with live formulas: GEN_CLR derived columns, CATEGORY = SUMIFS of GEN_CLR base data + same formulas."""
    import xlsxwriter
    from xlsxwriter.utility import xl_col_to_name as L
    wb = xlsxwriter.Workbook(out, {'nan_inf_to_errors': True})
    hdr = wb.add_format({'bold': True, 'font_color': 'white', 'bg_color': '#1F3864', 'text_wrap': True,
                         'align': 'center', 'valign': 'vcenter', 'font_size': 9})
    f_int = wb.add_format({'num_format': '#,##0'})
    f_2 = wb.add_format({'num_format': '#,##0.00'})
    f_1 = wb.add_format({'num_format': '0.0'})
    f_in = wb.add_format({'num_format': '#,##0', 'bg_color': '#EEF3FB'})     # base data (input)
    bold = wb.add_format({'bold': True})
    APF, DAYS = 'ALGO!$B$2', 'ALGO!$B$3'

    GCOLS = (['MONTH', 'MAJ_CAT', 'GEN', 'DESCR', 'CLR', 'NEW_CLR_CODE', 'NEW_CLR_DESC', 'SALE_V', 'SALE_Q', 'GM_V', 'GM_PCT']
             + [f'OP_Q_{s}' for s in SLOCS] + ['OP_Q'] + [f'OP_V_{s}' for s in SLOCS] + ['OP_V', 'OP_SRC']
             + [f'CL_Q_{s}' for s in SLOCS] + ['CL_Q'] + [f'CL_V_{s}' for s in SLOCS] + ['CL_V', 'CL_SRC']
             + ['AVG_STK_Q', 'AVG_STK_V', 'ST_PCT', 'DENSITY', 'AREA', 'N_MONTHS', 'GM_DAY', 'GP', 'MAJ_GP', 'ACH_PCT'])
    CCOLS = ['GEN_CLR_CNT' if x == 'GEN' else x for x in GCOLS
             if x not in ('DESCR', 'CLR', 'NEW_CLR_CODE', 'NEW_CLR_DESC', 'ACH_PCT')]
    gi = {k: L(i) for i, k in enumerate(GCOLS)}
    ci = {k: L(i) for i, k in enumerate(CCOLS)}
    G0, G1 = 3, len(g) + 2     # excel rows holding GEN_CLR data

    def rng(col):
        return f'GEN_CLR!${gi[col]}${G0}:${gi[col]}${G1}'

    def formulas(r, x, level):
        def c_(k):
            return f'{x[k]}{r}'
        f = {}
        for p in ('OP_', 'CL_'):
            for k in 'QV':
                f[p + k] = '=' + '+'.join(c_(f'{p}{k}_{s}') for s in SLOCS)
        f['GM_PCT'] = f'=IF({c_("SALE_V")}=0,"",{c_("GM_V")}/{c_("SALE_V")}*100)'
        f['AVG_STK_Q'] = f'=({c_("OP_Q")}+{c_("CL_Q")})/2'
        f['AVG_STK_V'] = f'=({c_("OP_V")}+{c_("CL_V")})/2'
        cg = f'({c_("SALE_V")}-{c_("GM_V")})'
        f['ST_PCT'] = f'=IF({cg}+{c_("CL_V")}=0,"",{cg}/({cg}+{c_("CL_V")})*100)'
        f['AREA'] = f'={c_("AVG_STK_Q")}*{APF}/{c_("DENSITY")}'
        f['GM_DAY'] = f'={c_("GM_V")}/{c_("N_MONTHS")}/{DAYS}'
        f['GP'] = f'=IF({c_("AREA")}>0,{c_("GM_DAY")}/{c_("AREA")},"")'
        if level == 'cat':
            f['MAJ_GP'] = f'={c_("GP")}'
            for k in BASE_ADD:
                f[k] = f'=SUMIFS({rng(k)},{rng("MONTH")},{c_("MONTH")})'
            f['GEN_CLR_CNT'] = f'=COUNTIFS({rng("MONTH")},{c_("MONTH")})'
        else:
            f['MAJ_GP'] = (f'=IFERROR(INDEX(CATEGORY!${ci["MAJ_GP"]}:${ci["MAJ_GP"]},'
                           f'MATCH({c_("MONTH")},CATEGORY!$A:$A,0)),"")')
            f['ACH_PCT'] = (f'=IF(OR({c_("GP")}="",{c_("MAJ_GP")}="",{c_("MAJ_GP")}=0),"",'
                            f'{c_("GP")}/{c_("MAJ_GP")}*100)')
        return f

    def fmt_of(k):
        if k in ('GM_PCT', 'ST_PCT', 'ACH_PCT'):
            return f_1
        if k in ('AREA', 'GP', 'MAJ_GP', 'N_MONTHS'):
            return f_2
        return f_int

    def sheet(ws, cols, df, level):
        x = {k: L(i) for i, k in enumerate(cols)}
        ws.write(0, 0, f'{cat} - ' + ('gen-art colour rows: base data in blue, every other number is a formula'
                                      if level == 'gen' else
                                      'MAJ level: SUMIFS of GEN_CLR base data, then the same formulas') + ' - see ALGO', bold)
        for j, k in enumerate(cols):
            ws.write(1, j, k, hdr)
            ws.set_column(j, j, max(9, min(28, len(k) + 2)))
        for i, rd in enumerate(df.to_dict('records')):
            fx = formulas(i + 3, x, level)
            for j, k in enumerate(cols):
                v = rd.get(k)
                isnum = isinstance(v, (int, float)) and not isinstance(v, bool) and v == v
                if k in fx:
                    ws.write_formula(i + 2, j, fx[k], fmt_of(k), v if isnum else '')
                elif isnum:
                    ws.write_number(i + 2, j, v, f_in if k in BASE_ADD else fmt_of(k))
                elif v is None or (isinstance(v, float) and v != v):
                    ws.write_blank(i + 2, j, None)
                else:
                    ws.write_string(i + 2, j, str(v))
        ws.freeze_panes(2, 7 if level == 'gen' else 3)
        ws.autofilter(1, 0, len(df) + 1, len(cols) - 1)

    ws_c = wb.add_worksheet('CATEGORY')
    ws_g = wb.add_worksheet('GEN_CLR')
    a = wb.add_worksheet('ALGO')
    a.set_column(0, 0, 30)
    a.set_column(1, 1, 120)
    a.write(0, 0, f'{cat} month-wise GP review (Oct-25 to {last_sale:%d-%b-%y})', bold)
    a.write(1, 0, 'CO_APF')
    a.write_number(1, 1, CO_APF)
    a.write(2, 0, 'DAYS_PER_MONTH')
    a.write_number(2, 1, DPM)
    for i, (k, v) in enumerate(ALGO_STEPS, start=4):
        a.write(i, 0, k, bold)
        a.write(i, 1, v)
    sheet(ws_c, CCOLS, c, 'cat')
    sheet(ws_g, GCOLS, g, 'gen')
    wb.close()


if __name__ == '__main__':
    main()
