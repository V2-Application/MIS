"""Period review for EVERY category: MAJ level + gen-art x NEW colour, four periods only (no month columns in the output).

    venv/Scripts/python.exe scripts/gen_clr_period_review_all.py [OUT.xlsx]

Same data, stock scope and month algorithm as gen_clr_month_review.py / gen_clr_month_review_all.py:
  1. month-wise base data per gen-art x NEW colour (SAP colour -> NEW_COLOR_CODE via VW_PRODUCT_MASTER; unmapped keeps the
     SAP colour name), and the monthly formulas (AVG STK, ST %, AREA, GM/DAY, GP); MAJ level = bottom-up sums + formulas.
  2. period value = simple average of the period's monthly values (as PERIOD_AVG of the all-category file):
       additive columns (sale, GM, OP / CL, AVG STK, AREA, GM/DAY) - months without data count as 0
       ratios (GM %, ST %, GP)                                     - average of the months where defined (blanks skipped)
  3. MAJ GP = the category's period GP;  ACH % = GP / MAJ GP.

Sheets: ALGO, MAJ_CAT (category x period), one GEN_CLR sheet per period.
"""
import os
import sys
import datetime as dt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env'))
from app.db import get_snowflake_connection  # noqa: E402
import gen_clr_month_review as R  # noqa: E402
from gen_clr_month_review_all import PERIODS, ALIAS  # noqa: E402

SLOCS, CO_APF, DPM, FIRST = R.SLOCS, R.CO_APF, R.DPM, R.FIRST
TOT = [f'{p}{k}' for p in ('OP_', 'CL_') for k in 'QV']
ADDITIVE = R.BASE_ADD + TOT + ['AVG_STK_Q', 'AVG_STK_V', 'AREA', 'GM_DAY']
RATIO = ['GM_PCT', 'ST_PCT', 'GP']


def stock_sql(dates, sl):
    vals = ', '.join(f"('{d}'::DATE)" for d in dates)
    return f"""
        WITH K AS (SELECT * FROM (VALUES {vals}) v(ASOF)),
        A AS {ALIAS},
        P AS (
          SELECT TO_VARCHAR(TRY_TO_NUMBER(ARTICLE_NUMBER)) mat_key, UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) MC,
                 TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN, NVL(NULLIF(TRIM(COLOR),''),'NA') CLR
          FROM V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP
          WHERE UPPER(TRIM(TO_VARCHAR(ARTICLE_TYPE))) IN ({R.ART_TYPES})
          QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1),
        ST AS (
          SELECT TRIM(ST_CD) ST_CD FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
          QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
            AND TRIM(NVL(ST_TYP,'')) = 'STORE' AND UPPER(TRIM(NVL(ST_STAT,''))) <> 'IN-ACT'),
        D AS (SELECT DISTINCT STOCK_DATE::DATE SD, WERKS FROM V2RETAIL.BRONZE.ET_STOCK_DATA
              WHERE STOCK_DATE::DATE BETWEEN DATEADD(day, -{R.LOOKBACK}, '{dates[0]}'::DATE) AND '{dates[-1]}'::DATE),
        PICK AS (SELECT K.ASOF, D.WERKS, MAX(D.SD) SD FROM K JOIN D
                 ON D.SD BETWEEN DATEADD(day, -{R.LOOKBACK}, K.ASOF) AND K.ASOF GROUP BY 1, 2)
        SELECT PICK.ASOF, COALESCE(A.CAT, P.MC) MAJ_CAT, P.GEN, P.CLR,
               SUM(IFF(TRIM(s.LGORT) = '0001', s.LABST, 0)) Q_0001, SUM(IFF(TRIM(s.LGORT) = '0006', s.LABST, 0)) Q_0006,
               SUM(IFF(TRIM(s.LGORT) = '0001', s.LABST_DMBTR, 0)) V_0001, SUM(IFF(TRIM(s.LGORT) = '0006', s.LABST_DMBTR, 0)) V_0006
        FROM PICK JOIN ST ON ST.ST_CD = TRIM(PICK.WERKS)
        JOIN V2RETAIL.BRONZE.ET_STOCK_DATA s ON s.WERKS = PICK.WERKS AND s.STOCK_DATE::DATE = PICK.SD
        JOIN P ON LTRIM(s.MATNR,'0') = P.mat_key
        LEFT JOIN A ON A.SRC = P.MC
        WHERE TRIM(s.LGORT) IN {sl}
        GROUP BY 1, 2, 3, 4
        HAVING SUM(s.LABST) <> 0 OR SUM(s.LABST_DMBTR) <> 0"""


def main():
    import pandas as pd
    out = sys.argv[1] if len(sys.argv) > 1 else 'ALL_CAT_period_review.xlsx'
    sl = "('" + "','".join(SLOCS) + "')"
    conn = get_snowflake_connection()
    try:
        cur = conn.cursor()
        cur.execute("SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE")
        last_sale = cur.fetchone()[0]
        months = R.months_to(last_sale)
        cur.execute(f"SELECT MAX(STOCK_DATE)::DATE FROM V2RETAIL.BRONZE.ET_STOCK_DATA WHERE STOCK_DATE::DATE <= '{last_sale}'")
        last_stk = cur.fetchone()[0]
        op0 = FIRST - dt.timedelta(days=1)
        cl_asof = {m: min(R.month_end(m), last_stk) for m in months}
        dates = sorted({op0} | set(cl_asof.values()))

        def q(sql, tag):
            cur.execute(sql)
            d = cur.fetch_pandas_all()
            print(tag, f'{len(d):,}', flush=True)
            return d

        sale = q(f"""SELECT DATE_TRUNC('MONTH', s.DT) MON, COALESCE(A.CAT, UPPER(TRIM(s.MAJ_CAT))) MAJ_CAT,
                            s.GEN_ART_NUMBER GEN, COALESCE(NULLIF(TRIM(s.COLOR),''),'NA') CLR,
                            SUM(s.SALE_V) SALE_V, SUM(s.SALE_Q) SALE_Q, SUM(s.GM_V) GM_V
                     FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE s LEFT JOIN {ALIAS} A ON A.SRC = UPPER(TRIM(s.MAJ_CAT))
                     WHERE s.DT BETWEEN '{FIRST}' AND '{last_sale}'
                     GROUP BY 1, 2, 3, 4""", 'sale rows')
        seg = q("""SELECT UPPER(TRIM(MAJ_CAT)) MC, MAX(SEG) SEG FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE
                   WHERE DT >= '2025-10-01' GROUP BY 1""", 'seg')
        stk = q(stock_sql(dates, sl), 'stock rows')
        pm = q("""SELECT TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN, COALESCE(NULLIF(TRIM(COLOR),''),'NA') CLR,
                         MODE(NULLIF(TRIM(NEW_COLOR_CODE),'')) NEW_CLR_CODE, MODE(NULLIF(TRIM(NEW_COLOR_DESC),'')) NEW_CLR_DESC
                  FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER GROUP BY 1, 2""", 'colour map')
        desc = q("""SELECT GEN, MODE(DESCR) DESCR FROM (
                      SELECT TRY_TO_NUMBER(GEN_ARTICLE_NUMBER) GEN, TRIM(SPLIT_PART(GEN_ARTICLE_DESC, ',', 1)) DESCR
                      FROM V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP
                      UNION ALL SELECT GEN_ART_NUMBER, TRIM(SPLIT_PART(GEN_ART_DESC, ',', 1))
                      FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE WHERE DT >= '2025-10-01')
                    WHERE GEN IS NOT NULL GROUP BY 1""", 'descriptions')
        dens = q(f"""SELECT COALESCE(A.CAT, UPPER(TRIM(d.MAJ_CAT))) MAJ_CAT, MAX(d.DENSITY_7FT) DENSITY
                     FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT d LEFT JOIN {ALIAS} A ON A.SRC = UPPER(TRIM(d.MAJ_CAT))
                     GROUP BY 1""", 'density')
    finally:
        conn.close()

    def gkey(s):
        return pd.to_numeric(s, errors='coerce').astype('Int64').astype(str)
    for d in (sale, stk, pm, desc):
        d['GEN'] = gkey(d.GEN)
    sale['MON'] = pd.to_datetime(sale.MON).dt.date
    stk['ASOF'] = pd.to_datetime(stk.ASOF).dt.date
    for c in ('SALE_V', 'SALE_Q', 'GM_V'):
        sale[c] = pd.to_numeric(sale[c]).astype(float)
    for c in ('Q_0001', 'Q_0006', 'V_0001', 'V_0006'):
        stk[c] = pd.to_numeric(stk[c]).astype(float)

    # stock: closing = the month's own as-of, opening = previous month's closing as-of
    cl_of = {v: m for m, v in cl_asof.items()}
    op_of = {op0: months[0], **{cl_asof[months[i]]: months[i + 1] for i in range(len(months) - 1)}}
    parts = []
    for pre, mp in (('CL_', cl_of), ('OP_', op_of)):
        s = stk[stk.ASOF.isin(list(mp))].copy()
        s['MON'] = s.ASOF.map(mp)
        s = s.rename(columns={f'{k}_{x}': f'{pre}{k}_{x}' for k in 'QV' for x in SLOCS}).drop(columns='ASOF')
        parts.append(s)
    keys = ['MON', 'MAJ_CAT', 'GEN', 'CLR']
    base = pd.concat([sale] + parts, ignore_index=True)
    for k in R.BASE_ADD:
        base[k] = base[k].fillna(0.0)
    # SAP colour -> NEW colour (unmapped keeps the SAP colour name)
    pmap = pm.drop_duplicates(['GEN', 'CLR']).set_index(['GEN', 'CLR'])
    ix = pd.MultiIndex.from_arrays([base.GEN, base.CLR])
    base['NEW_CLR_CODE'] = pmap.NEW_CLR_CODE.reindex(ix).values
    base['NEW_CLR_DESC'] = pmap.NEW_CLR_DESC.reindex(ix).values
    unm = base.NEW_CLR_CODE.isna()
    print(f'unmapped colour: {base.loc[unm, "SALE_V"].sum() / base.SALE_V.sum() * 100:.2f}% of sale', flush=True)
    base.loc[unm, 'NEW_CLR_CODE'] = base.loc[unm, 'CLR']
    base['NEW_CLR_DESC'] = base.NEW_CLR_DESC.fillna('')
    gk = ['MAJ_CAT', 'GEN', 'NEW_CLR_CODE']
    sapclr = base.groupby(gk).CLR.agg(lambda s: ', '.join(sorted(set(s))))
    newdesc = base.groupby(gk).NEW_CLR_DESC.agg(lambda s: next((x for x in s if x), ''))
    m = base.groupby(['MON'] + gk, sort=False)[R.BASE_ADD].sum().reset_index()
    del base, parts, stk, sale

    # selling categories only (as the all-category month file)
    cs = m.groupby('MAJ_CAT').SALE_V.sum()
    keep = {k for k, v in cs.items() if v > 0 and not k.startswith('SCRAP')}
    m = m[m.MAJ_CAT.isin(keep)]
    nm = {mo: (((last_sale - mo).days + 1) / DPM if R.month_end(mo) > last_sale else 1.0) for mo in months}
    dmap = dict(zip(dens.MAJ_CAT, pd.to_numeric(dens.DENSITY).astype(float)))
    pof = {mo: next((p for p, a, b in PERIODS if a <= mo <= b), '') for mo in months}
    nper = pd.Series(pof).value_counts()

    def prep(d):
        d['N_MONTHS'] = d.MON.map(nm)
        d['DENSITY'] = d.MAJ_CAT.map(dmap).where(lambda x: x > 0)
        d['PERIOD'] = d.MON.map(pof)
        return R.derive(d)

    def period_avg(d, by):
        n = d.PERIOD.map(nper)
        a = d[ADDITIVE].div(n, axis=0)
        a[by + ['PERIOD']] = d[by + ['PERIOD']]
        out_ = a.groupby(by + ['PERIOD'], sort=False)[ADDITIVE].sum()
        out_ = out_.join(d.groupby(by + ['PERIOD'], sort=False)[RATIO].mean())
        return out_.reset_index()

    # MAJ level: bottom-up sums per month (full category x month grid), monthly formulas, then period average
    c = m.groupby(['MON', 'MAJ_CAT'])[R.BASE_ADD].sum()
    c = c.reindex(pd.MultiIndex.from_product([months, sorted(keep)], names=['MON', 'MAJ_CAT']), fill_value=0.0).reset_index()
    c = prep(c)
    cp = period_avg(c, ['MAJ_CAT'])
    cp['MAJ_GP'] = cp.GP
    cp['DENSITY'] = cp.MAJ_CAT.map(dmap)
    cp['N_MON'] = cp.PERIOD.map(nper)
    cp['GEN_CLR_CNT'] = 0
    g = prep(m)
    gp = period_avg(g, gk)
    gp = gp[(gp[['SALE_V', 'OP_Q', 'CL_Q']].abs().sum(axis=1)) > 0]
    gp['MAJ_GP'] = [x for x in pd.MultiIndex.from_arrays([gp.MAJ_CAT, gp.PERIOD]).map(
        dict(zip(zip(cp.MAJ_CAT, cp.PERIOD), cp.MAJ_GP)))]
    gp['ACH_PCT'] = gp.GP / gp.MAJ_GP.where(gp.MAJ_GP > 0) * 100
    gp['DENSITY'] = gp.MAJ_CAT.map(dmap)
    ki = pd.MultiIndex.from_arrays([gp.MAJ_CAT, gp.GEN, gp.NEW_CLR_CODE])
    gp['SAP_CLR'] = sapclr.reindex(ki).values
    gp['NEW_CLR_DESC'] = newdesc.reindex(ki).values
    gp['DESCR'] = gp.GEN.map(dict(zip(desc.GEN, desc.DESCR))).fillna('')
    segm = dict(zip(seg.MC, seg.SEG))
    for d in (cp, gp):
        d['SEG'] = d.MAJ_CAT.map(segm).fillna('')
    cnt = gp.groupby(['MAJ_CAT', 'PERIOD']).size()
    cp['GEN_CLR_CNT'] = [cnt.get((a, b), 0) for a, b in zip(cp.MAJ_CAT, cp.PERIOD)]
    pord = {p: i for i, (p, a, b) in enumerate(PERIODS)}
    cp['_T'] = cp.MAJ_CAT.map(cs)
    cp['_P'] = cp.PERIOD.map(pord)
    cp = cp.sort_values(['_T', 'MAJ_CAT', '_P'], ascending=[False, True, True])
    gp['_T'] = gp.MAJ_CAT.map(cs)
    gp = gp.sort_values(['_T', 'MAJ_CAT', 'SALE_V'], ascending=[False, True, False])
    write_xlsx(cp, gp, out, last_sale, months, nper)
    print(f'categories {cp.MAJ_CAT.nunique():,}; gen-clr rows per period:',
          gp.PERIOD.value_counts().reindex([p for p, _, _ in PERIODS]).to_dict(), '->', out)
    pd.set_option('display.width', 250)
    print(cp[cp.MAJ_CAT.isin(['M_TEES_HS', 'M_JEANS'])][['MAJ_CAT', 'PERIOD', 'SALE_V', 'OP_Q', 'CL_Q', 'ST_PCT', 'AREA',
                                                         'GP']].round(2).to_string(index=False))
    t = gp[gp.MAJ_CAT == 'M_TEES_HS']
    print('M_TEES_HS gen-clr sums vs MAJ:', t.groupby('PERIOD')[['SALE_V', 'CL_Q', 'AREA']].sum().round(0).to_dict('index'))


def write_xlsx(cp, gp, out, last_sale, months, nper):
    import xlsxwriter
    wb = xlsxwriter.Workbook(out, {'nan_inf_to_errors': True, 'constant_memory': True})
    hdr = wb.add_format({'bold': True, 'font_color': 'white', 'bg_color': '#1F3864', 'text_wrap': True,
                         'align': 'center', 'valign': 'vcenter', 'font_size': 9})
    f_int = wb.add_format({'num_format': '#,##0'})
    f_2 = wb.add_format({'num_format': '#,##0.00'})
    f_1 = wb.add_format({'num_format': '0.0'})
    bold = wb.add_format({'bold': True})
    STK = ([f'OP_Q_{s}' for s in SLOCS] + ['OP_Q'] + [f'OP_V_{s}' for s in SLOCS] + ['OP_V']
           + [f'CL_Q_{s}' for s in SLOCS] + ['CL_Q'] + [f'CL_V_{s}' for s in SLOCS] + ['CL_V'])
    VALS = ['SALE_V', 'SALE_Q', 'GM_V', 'GM_PCT'] + STK + ['AVG_STK_Q', 'AVG_STK_V', 'ST_PCT', 'DENSITY', 'AREA', 'GM_DAY', 'GP', 'MAJ_GP']
    CCOLS = ['MAJ_CAT', 'SEG', 'PERIOD', 'N_MON', 'GEN_CLR_CNT'] + VALS
    GCOLS = ['MAJ_CAT', 'SEG', 'GEN', 'DESCR', 'NEW_CLR_CODE', 'NEW_CLR_DESC', 'SAP_CLR'] + VALS + ['ACH_PCT']

    def fmt_of(k):
        if k in ('GM_PCT', 'ST_PCT', 'ACH_PCT'):
            return f_1
        if k in ('AREA', 'GP', 'MAJ_GP', 'DENSITY'):
            return f_2
        return f_int

    def sheet(name, cols, df, title, freeze):
        ws = wb.add_worksheet(name)
        ws.write(0, 0, title, bold)
        for j, k in enumerate(cols):
            ws.write(1, j, k, hdr)
            ws.set_column(j, j, {'MAJ_CAT': 20, 'PERIOD': 18, 'DESCR': 24, 'NEW_CLR_DESC': 16, 'SAP_CLR': 16}.get(
                k, max(9, min(14, len(k) + 2))))
        ws.freeze_panes(2, freeze)
        ws.autofilter(1, 0, len(df) + 1, len(cols) - 1)
        arr = df[cols].to_numpy(dtype=object)
        for i, row in enumerate(arr, start=2):
            for j, v in enumerate(row):
                if isinstance(v, str):
                    ws.write_string(i, j, v)
                elif v is None or v != v:
                    continue
                else:
                    ws.write_number(i, j, round(float(v), 2), fmt_of(cols[j]))

    a = wb.add_worksheet('ALGO')
    a.set_column(0, 0, 30)
    a.set_column(1, 1, 130)
    rows = [
        (f'All-category period GP review (Oct-25 to {last_sale:%d-%b-%y})', ''),
        ('CO_APF', str(CO_APF)), ('DAYS_PER_MONTH', str(DPM)), ('', ''),
        ('STEP 1  monthly base data', 'Per month x category x gen-art x NEW colour: SALE V / Q, GM V (day-wise sale, all stores); OP and CL '
                                      'stock qty + value per SLOC 0001 / 0006.'),
        ('', 'Stock: BRONZE.ET_STOCK_DATA LABST / LABST_DMBTR, per store the latest stock date on or before the month end within 62 days; '
             'scope as the portal Store Stock (category + article type from SLV_PRODUCT_MASTER_SNAP, active STORE plants only, no DC / hub 0001). '
             'CL = month end (Nov-26 = latest stock date), OP = previous month CL (Oct-25 OP = 30-Sep-25).'),
        ('', 'NEW colour: SAP colour -> NEW_COLOR_CODE / DESC from SILVER.VW_PRODUCT_MASTER (per gen-art x colour); unmapped keeps the '
             'SAP colour name. SAP_CLR lists the SAP colours in the row.'),
        ('STEP 2  monthly formulas', 'AVG STK = (OP + CL) / 2;  ST % = (SALE V - GM V) / (SALE V - GM V + CL V);  AREA = AVG STK Q x CO_APF / DENSITY;  '
                                     'GM/DAY = GM V / N MONTHS / 30 (Nov-26: N = days / 30);  GP = GM/DAY / AREA;  GM % = GM V / SALE V'),
        ('', 'MAJ level bottom-up: every base column summed over the category for the month, then the same formulas.'),
        ('STEP 3  period value', 'Simple average of the period\'s monthly values. Additive columns (sale, GM, OP / CL, AVG STK, AREA, GM/DAY): '
                                 'months with no data count as 0, so gen-colour rows add up to the MAJ row. Ratios (GM %, ST %, GP): average '
                                 'of the months where the value exists.'),
        ('STEP 4  MAJ GP / ACH', 'MAJ GP = the category\'s period GP (MAJ_CAT sheet);  ACH % = gen-colour period GP / MAJ GP'),
        ('', 'DENSITY = MAX(DENSITY_7FT) of the category in SLV_DIM_PRODUCT; blank density -> AREA / GP blank. '
             'Categories with no sale in the whole period (consumables) and SCRAP_ are left out.'),
    ] + [(p, ', '.join(m_.strftime('%b-%y') for m_ in months if a_ <= m_ <= b_)
          + (f'   (Nov-26 = 1 to {last_sale:%d-%b}; sale not scaled, GP uses N MONTHS)' if b_ >= months[-1] else ''))
         for p, a_, b_ in PERIODS]
    for i, (k, v) in enumerate(rows):
        a.write(i, 0, k, bold)
        a.write(i, 1, v)
    sheet('MAJ_CAT', CCOLS, cp, 'MAJ level by period: average of the monthly bottom-up values - see ALGO', 3)
    for p, _, _ in PERIODS:
        d = gp[gp.PERIOD == p]
        sheet('GEN_CLR ' + p.replace(' TO ', '-'), GCOLS, d,
              f'Gen-art x NEW colour, {p}: average of the monthly values; MAJ GP from MAJ_CAT - see ALGO', 5)
    wb.close()


if __name__ == '__main__':
    main()
