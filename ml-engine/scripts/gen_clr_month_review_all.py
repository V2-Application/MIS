"""Month-wise review for EVERY major category (MAJ level, bottom-up) + period averages.

    venv/Scripts/python.exe scripts/gen_clr_month_review_all.py [OUT.xlsx]

Same data, stock scope and algorithm as gen_clr_month_review.py (the M_TEES_HS review agreed 25-Nov-26), at MAJ level:
base columns (sale V/Q, GM V, OP/CL qty + value per SLOC 0001 / 0006) are summed to category x month - identical to
summing the gen-art colour rows, as base data is additive - then the same formulas run on the sums.

Sheets
  MONTH_WISE   one row per category x month, base data in blue, every other number a live formula
  PERIOD_AVG   per category x period: AVERAGEIFS of each MONTH_WISE column over the period's months
  ALGO         constants (CO_APF, DAYS), the algorithm and the periods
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

SLOCS, CO_APF, DPM, FIRST = R.SLOCS, R.CO_APF, R.DPM, R.FIRST
PERIODS = [   # (label, first month, last month) - user, 25-Nov-26
    ('OCT-25 TO JAN-26', dt.date(2025, 10, 1), dt.date(2026, 1, 1)),
    ('FEB-26 TO JUN-26', dt.date(2026, 2, 1), dt.date(2026, 6, 1)),
    ('JUL-26 TO SEP-26', dt.date(2026, 7, 1), dt.date(2026, 9, 1)),
    ('OCT-26 TO JAN-27', dt.date(2026, 10, 1), dt.date(2027, 1, 1)),
]
ALIAS = """(SELECT UPPER(TRIM(SRC_MAJ_CAT)) SRC, UPPER(TRIM(MAJ_CAT)) CAT FROM V2RETAIL.AKS_SILVER.SLV_MAJ_CAT_ALIAS)"""


def stock_sql_all(dates, sl):
    """R.stock_sql scope (portal Store Stock) for every category, summed to canonical MAJ_CAT x SLOC."""
    vals = ', '.join(f"('{d}'::DATE)" for d in dates)
    return f"""
        WITH K AS (SELECT * FROM (VALUES {vals}) v(ASOF)),
        A AS {ALIAS},
        P AS (
          SELECT TO_VARCHAR(TRY_TO_NUMBER(ARTICLE_NUMBER)) mat_key, UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) MC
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
        SELECT PICK.ASOF, COALESCE(A.CAT, P.MC) MAJ_CAT, TRIM(s.LGORT) SLOC, SUM(s.LABST) SQ, SUM(s.LABST_DMBTR) SV
        FROM PICK JOIN ST ON ST.ST_CD = TRIM(PICK.WERKS)
        JOIN V2RETAIL.BRONZE.ET_STOCK_DATA s ON s.WERKS = PICK.WERKS AND s.STOCK_DATE::DATE = PICK.SD
        JOIN P ON LTRIM(s.MATNR,'0') = P.mat_key
        LEFT JOIN A ON A.SRC = P.MC
        WHERE TRIM(s.LGORT) IN {sl}
        GROUP BY 1, 2, 3"""


def main():
    import pandas as pd
    out = sys.argv[1] if len(sys.argv) > 1 else 'ALL_CAT_month_review.xlsx'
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

        def q(sql):
            cur.execute(sql)
            return cur.fetch_pandas_all()

        sale = q(f"""SELECT DATE_TRUNC('MONTH', s.DT) MON, COALESCE(A.CAT, UPPER(TRIM(s.MAJ_CAT))) MAJ_CAT,
                            MAX(s.SEG) SEG, SUM(s.SALE_V) SALE_V, SUM(s.SALE_Q) SALE_Q, SUM(s.GM_V) GM_V
                     FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE s LEFT JOIN {ALIAS} A ON A.SRC = UPPER(TRIM(s.MAJ_CAT))
                     WHERE s.DT BETWEEN '{FIRST}' AND '{last_sale}'
                     GROUP BY 1, 2""")
        print('sale rows', len(sale), flush=True)
        stk = q(stock_sql_all(dates, sl))
        print('stock rows', len(stk), flush=True)
        dens = q(f"""SELECT COALESCE(A.CAT, UPPER(TRIM(d.MAJ_CAT))) MAJ_CAT, MAX(d.DENSITY_7FT) DENSITY
                     FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT d LEFT JOIN {ALIAS} A ON A.SRC = UPPER(TRIM(d.MAJ_CAT))
                     GROUP BY 1""")
    finally:
        conn.close()

    sale['MON'] = pd.to_datetime(sale.MON).dt.date
    stk['ASOF'] = pd.to_datetime(stk.ASOF).dt.date
    for d, cols in ((sale, ['SALE_V', 'SALE_Q', 'GM_V']), (stk, ['SQ', 'SV']), (dens, ['DENSITY'])):
        for k in cols:
            d[k] = pd.to_numeric(d[k]).astype(float)
    seg = sale.groupby('MAJ_CAT').SEG.first()

    def wide(df, pre):
        p = df.pivot_table(index=['MON', 'MAJ_CAT'], columns='SLOC', values=['SQ', 'SV'], aggfunc='sum').fillna(0)
        p.columns = [f'{pre}{"Q" if c == "SQ" else "V"}_{s}' for c, s in p.columns]
        for s in SLOCS:
            for k in 'QV':
                p[f'{pre}{k}_{s}'] = p.get(f'{pre}{k}_{s}', 0.0)
        return p
    cl_of = {v: m for m, v in cl_asof.items()}
    op_of = {op0: months[0], **{cl_asof[months[i]]: months[i + 1] for i in range(len(months) - 1)}}
    clw = wide(stk[stk.ASOF.isin(list(cl_of))].assign(MON=lambda d: d.ASOF.map(cl_of)), 'CL_')
    opw = wide(stk[stk.ASOF.isin(list(op_of))].assign(MON=lambda d: d.ASOF.map(op_of)), 'OP_')
    g = pd.concat([sale.set_index(['MON', 'MAJ_CAT'])[['SALE_V', 'SALE_Q', 'GM_V']], opw, clw], axis=1).fillna(0)
    # full category x month grid, so a period average always spans the period's months
    cats = sorted(set(g.index.get_level_values('MAJ_CAT')))
    g = g.reindex(pd.MultiIndex.from_product([months, cats], names=['MON', 'MAJ_CAT']), fill_value=0.0).reset_index()
    # selling categories only: no sale in the whole period = consumables (pamphlets, carry bags, tags ...); scrap dropped
    keep = g.groupby('MAJ_CAT').SALE_V.sum()
    keep = [k for k, v in keep.items() if v > 0 and not k.startswith('SCRAP')]
    g = g[g.MAJ_CAT.isin(keep)]
    nm = {m: (((last_sale - m).days + 1) / DPM if R.month_end(m) > last_sale else 1.0) for m in months}
    op_dt = {m: d for d, m in op_of.items()}
    g['N_MONTHS'] = g.MON.map(nm)
    g['OP_SRC'] = g.MON.map(lambda m: op_dt[m].strftime('%d-%b-%y'))
    g['CL_SRC'] = g.MON.map(lambda m: cl_asof[m].strftime('%d-%b-%y'))
    g['DENSITY'] = g.MAJ_CAT.map(dict(zip(dens.MAJ_CAT, dens.DENSITY))).where(lambda x: x > 0)
    g['MONTH'] = g.MON.map(lambda x: x.strftime('%b-%y'))
    g['SEG'] = g.MAJ_CAT.map(seg)
    g['PERIOD'] = g.MON.map(lambda m: next((p for p, a, b in PERIODS if a <= m <= b), ''))
    g = R.derive(g)
    g['MAJ_GP'] = g.GP
    tot = g.groupby('MAJ_CAT').SALE_V.sum()
    g['_T'] = g.MAJ_CAT.map(tot)
    g = g.sort_values(['_T', 'MAJ_CAT', 'MON'], ascending=[False, True, True]).drop(columns='_T')
    write_xlsx(g, out, last_sale, months)
    nod = sorted(g[g.DENSITY.isna()].MAJ_CAT.unique())
    print(f'categories {g.MAJ_CAT.nunique():,}, rows {len(g):,}; no density: {len(nod)} '
          f'({tot[nod].sum() / tot.sum() * 100:.2f}% of sale)  -> {out}')
    t = g[g.MAJ_CAT == 'M_TEES_HS'][['MONTH', 'OP_Q', 'CL_Q', 'ST_PCT', 'MAJ_GP']]
    print(t.round(2).to_string(index=False))


def write_xlsx(g, out, last_sale, months):
    import xlsxwriter
    import pandas as pd
    from xlsxwriter.utility import xl_col_to_name as L
    wb = xlsxwriter.Workbook(out, {'nan_inf_to_errors': True})
    hdr = wb.add_format({'bold': True, 'font_color': 'white', 'bg_color': '#1F3864', 'text_wrap': True,
                         'align': 'center', 'valign': 'vcenter', 'font_size': 9})
    f_int = wb.add_format({'num_format': '#,##0'})
    f_2 = wb.add_format({'num_format': '#,##0.00'})
    f_1 = wb.add_format({'num_format': '0.0'})
    f_in = wb.add_format({'num_format': '#,##0', 'bg_color': '#EEF3FB'})
    bold = wb.add_format({'bold': True})
    APF, DAYS = 'ALGO!$B$2', 'ALGO!$B$3'
    MCOLS = (['MAJ_CAT', 'SEG', 'PERIOD', 'MONTH', 'SALE_V', 'SALE_Q', 'GM_V', 'GM_PCT']
             + [f'OP_Q_{s}' for s in SLOCS] + ['OP_Q'] + [f'OP_V_{s}' for s in SLOCS] + ['OP_V', 'OP_SRC']
             + [f'CL_Q_{s}' for s in SLOCS] + ['CL_Q'] + [f'CL_V_{s}' for s in SLOCS] + ['CL_V', 'CL_SRC']
             + ['AVG_STK_Q', 'AVG_STK_V', 'ST_PCT', 'DENSITY', 'AREA', 'N_MONTHS', 'GM_DAY', 'GP', 'MAJ_GP'])
    NUMC = [k for k in MCOLS if k not in ('MAJ_CAT', 'SEG', 'PERIOD', 'MONTH', 'OP_SRC', 'CL_SRC')]
    x = {k: L(i) for i, k in enumerate(MCOLS)}
    R0, R1 = 3, len(g) + 2

    def fmt_of(k):
        if k in ('GM_PCT', 'ST_PCT'):
            return f_1
        if k in ('AREA', 'GP', 'MAJ_GP', 'N_MONTHS', 'DENSITY'):
            return f_2
        return f_int

    def formulas(r):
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
        f['AREA'] = f'=IF(N({c_("DENSITY")})=0,"",{c_("AVG_STK_Q")}*{APF}/{c_("DENSITY")})'
        f['GM_DAY'] = f'={c_("GM_V")}/{c_("N_MONTHS")}/{DAYS}'
        f['GP'] = f'=IF(N({c_("AREA")})>0,{c_("GM_DAY")}/{c_("AREA")},"")'
        f['MAJ_GP'] = f'={c_("GP")}'
        return f

    ws = wb.add_worksheet('MONTH_WISE')
    wp = wb.add_worksheet('PERIOD_AVG')
    a = wb.add_worksheet('ALGO')
    ws.write(0, 0, 'All categories, MAJ level month-wise: base data in blue (summed bottom-up), every other number a formula - see ALGO', bold)
    for j, k in enumerate(MCOLS):
        ws.write(1, j, k, hdr)
        ws.set_column(j, j, 20 if k == 'MAJ_CAT' else max(9, min(18, len(k) + 2)))
    for i, rd in enumerate(g.to_dict('records')):
        fx = formulas(i + 3)
        for j, k in enumerate(MCOLS):
            v = rd.get(k)
            isnum = isinstance(v, (int, float)) and not isinstance(v, bool) and v == v
            if k in fx:
                ws.write_formula(i + 2, j, fx[k], fmt_of(k), v if isnum else '')
            elif isnum:
                ws.write_number(i + 2, j, v, f_in if k in R.BASE_ADD else fmt_of(k))
            elif v is None or (isinstance(v, float) and v != v):
                ws.write_blank(i + 2, j, None)
            else:
                ws.write_string(i + 2, j, str(v))
    ws.freeze_panes(2, 4)
    ws.autofilter(1, 0, len(g) + 1, len(MCOLS) - 1)

    # PERIOD_AVG: simple average of each month-wise column over the period's months (AVERAGEIFS, blanks skipped)
    PCOLS = ['MAJ_CAT', 'SEG', 'PERIOD', 'MONTHS', 'N_MON'] + NUMC
    wp.write(0, 0, 'Period average = AVERAGEIFS of each MONTH_WISE column over the months of the period (simple average of the monthly values)', bold)
    for j, k in enumerate(PCOLS):
        wp.write(1, j, k, hdr)
        wp.set_column(j, j, 20 if k in ('MAJ_CAT', 'PERIOD', 'MONTHS') else max(9, min(18, len(k) + 2)))

    def rng(k):
        return f'MONTH_WISE!${x[k]}${R0}:${x[k]}${R1}'
    cat_order = list(dict.fromkeys(g.MAJ_CAT))
    seg = dict(zip(g.MAJ_CAT, g.SEG))
    r = 2
    for cat in cat_order:
        gc = g[g.MAJ_CAT == cat]
        for p, a_, b_ in PERIODS:
            sub = gc[gc.PERIOD == p]
            if sub.empty:
                continue
            mlist = f'{sub.MONTH.iloc[0]}..{sub.MONTH.iloc[-1]}' if len(sub) > 1 else sub.MONTH.iloc[0]
            wp.write_string(r, 0, cat)
            wp.write_string(r, 1, str(seg.get(cat) or ''))
            wp.write_string(r, 2, p)
            wp.write_string(r, 3, mlist)
            wp.write_formula(r, 4, f'=COUNTIFS({rng("MAJ_CAT")},$A{r + 1},{rng("PERIOD")},$C{r + 1})', f_int, len(sub))
            for j, k in enumerate(NUMC, start=5):
                vals = pd.to_numeric(sub[k], errors='coerce').dropna()
                cached = float(vals.mean()) if len(vals) else ''
                wp.write_formula(r, j, f'=IFERROR(AVERAGEIFS({rng(k)},{rng("MAJ_CAT")},$A{r + 1},{rng("PERIOD")},$C{r + 1}),"")',
                                 fmt_of(k), cached)
            r += 1
    wp.freeze_panes(2, 3)
    wp.autofilter(1, 0, r - 1, len(PCOLS) - 1)

    a.set_column(0, 0, 30)
    a.set_column(1, 1, 120)
    a.write(0, 0, f'All-category month-wise GP review (Oct-25 to {last_sale:%d-%b-%y})', bold)
    a.write(1, 0, 'CO_APF')
    a.write_number(1, 1, CO_APF)
    a.write(2, 0, 'DAYS_PER_MONTH')
    a.write_number(2, 1, DPM)
    steps = [s for s in R.ALGO_STEPS if not s[0].startswith('STEP 4')]
    steps = [(k.replace('STEP 3  MAJ level, bottom-up', 'STEP 3  MAJ level, bottom-up'),
              v.replace('CATEGORY sheet: SUMIFS of every BASE column of GEN_CLR for the month',
                        'MONTH_WISE: every BASE column summed over the category\'s gen-art colours for the month'))
             for k, v in steps]
    steps += [('', 'Category = MAJ_CAT of the sale table / SLV_PRODUCT_MASTER_SNAP (stock), mapped through SLV_MAJ_CAT_ALIAS. '
                   'DENSITY = MAX(DENSITY_7FT) of the category in SLV_DIM_PRODUCT; blank density -> AREA / GP blank.'),
              ('STEP 4  period average', 'PERIOD_AVG = simple average of each MONTH_WISE column over the months of the period '
                                         '(AVERAGEIFS; blank GP / ST months are skipped).')]
    steps += [('', f'{p}: ' + ', '.join(m.strftime('%b-%y') for m in months if a_ <= m <= b_)
               + ('   (Nov-26 = 1 to ' + last_sale.strftime('%d-%b') + ', sale not scaled; GP uses N_MONTHS)'
                  if b_ >= months[-1] else '')) for p, a_, b_ in PERIODS]
    for i, (k, v) in enumerate(steps, start=4):
        a.write(i, 0, k, bold)
        a.write(i, 1, v)
    wb.close()


if __name__ == '__main__':
    main()
