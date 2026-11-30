"""Purchase plan vs PO (OTB) pivot: major category x month, rolled up segment > division > sub-division."""
import csv, os, sys
from collections import defaultdict
sys.path.insert(0, os.path.dirname(__file__))
from sfconn import conn
import importlib.util
spec = importlib.util.spec_from_file_location('px', os.path.join(os.path.dirname(__file__), 'pur_export3.py'))
px = importlib.util.module_from_spec(spec); spec.loader.exec_module(px)

from dates import CUR, MONTHS, FY_FROM, PREV_FY_FROM, FY_LAST_M, LAST6_FROM, OUT  # noqa: E402  all from RDC_TODAY

SQL = f"""
WITH {px.OPEN_BASE},
mj AS (SELECT MAJ_CAT, MAX(SEG) SEG, MAX(DIVISION) DV, MAX(SUB_DIVISION) SD FROM V2RETAIL.BRONZE.ZMC_MASTER GROUP BY 1),
plan AS (   -- approved purchase plan session per month (portal: Transfer In & Purchase Plan > Monthly)
  SELECT s.MAJ_CAT MJ, TO_VARCHAR(s.MONTH_ID) M, SUM(s.BGT_PUR_Q_INIT) * 1000 PLAN_Q, LISTAGG(DISTINCT s.SSN, ',') SSNS, MAX(s.SESSION_ID) SESS
    FROM V2RETAIL.AKS_GOLD.MTF_PP_PLAN_SAVED s
    JOIN V2RETAIL.AKS_OPS.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
   GROUP BY 1, 2
),
grc AS (    -- goods received this month, both RDCs
  SELECT z.MJ, TO_CHAR(g.GRC_DATE, 'YYYYMM') M, SUM(g.GRC_QTY) GRC_Q, SUM(g.GRC_VAL) GRC_V
    FROM {px.GRC_SRC} g JOIN z ON z.MATKL = TRIM(g.MC_CODE)
   WHERE g.ST_CD IN ('DH24', 'DW01') AND g.GRC_DATE >= DATE_TRUNC('month', CURRENT_DATE())
   GROUP BY 1, 2
),
pend AS (   -- qty still pending, by the month its GRC delivery date falls in; earlier months = overdue
  SELECT MJ, IFF(GRC_DUE < DATE_TRUNC('month', CURRENT_DATE()), 'OD', TO_CHAR(GRC_DUE, 'YYYYMM')) M,
         SUM(PEND_QTY) PO_Q, SUM(PEND_QTY * PR) PO_V, COUNT(DISTINCT PO_NUMBER) PO_N
    FROM ln WHERE PEND_QTY > 0 GROUP BY 1, 2
),
k AS (SELECT MJ, M FROM plan UNION SELECT MJ, M FROM grc UNION SELECT MJ, M FROM pend)
SELECT k.MJ, mj.SEG, mj.DV, mj.SD, k.M, plan.SSNS, plan.SESS, plan.PLAN_Q, grc.GRC_Q, grc.GRC_V, pend.PO_Q, pend.PO_V, pend.PO_N
  FROM k LEFT JOIN mj ON mj.MAJ_CAT = k.MJ
  LEFT JOIN plan ON plan.MJ = k.MJ AND plan.M = k.M
  LEFT JOIN grc ON grc.MJ = k.MJ AND grc.M = k.M
  LEFT JOIN pend ON pend.MJ = k.MJ AND pend.M = k.M
"""

def main():
    c = conn(); cur = c.cursor()
    try:
        cur.execute(SQL); cols = [d[0] for d in cur.description]; rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        c.close()
    f = lambda v: float(v) if v is not None else 0.0
    nodes, meta, ssn, unmapped, sess = {}, {}, defaultdict(set), set(), set()
    for r in rows:
        if r['SEG'] not in ('APP', 'GM'):
            if r['SEG'] is None: unmapped.add(r['MJ'])
            continue
        if r['SESS']: sess.add(r['SESS'])
        path = ['ALL', r['SEG'], r['DV'], r['SD'], r['MJ']]
        for i in range(1, 6):
            node = '|'.join(path[:i])
            meta[node] = (i - 1, path[i - 1] if i > 1 else 'All categories')
            if r['SSNS']: ssn[node].update(r['SSNS'].split(','))
            d = nodes.setdefault(node, defaultdict(float))
            m = r['M']
            if m == 'OD':
                d['OD_PO_Q'] += f(r['PO_Q']); d['OD_PO_V'] += f(r['PO_V'])
            elif m in MONTHS:
                if r['PLAN_Q'] is not None: d[m + '_PLAN_Q'] += f(r['PLAN_Q']); d[m + '_HAS'] = 1   # approved plan row exists
                d[m + '_PO_Q'] += f(r['PO_Q']); d[m + '_PO_V'] += f(r['PO_V'])
                if m == CUR: d['CUR_GRC_Q'] += f(r['GRC_Q']); d['CUR_GRC_V'] += f(r['GRC_V'])
            elif m and m > MONTHS[-1]:
                d['LATER_PO_Q'] += f(r['PO_Q']); d['LATER_PO_V'] += f(r['PO_V'])
    out_cols = ['NODE', 'LVL', 'NAME', 'SSN', 'OD_PO_Q', 'OD_PO_V', 'CUR_GRC_Q', 'CUR_GRC_V']
    for m in MONTHS:
        out_cols += [m + '_PLAN_Q', m + '_PO_Q', m + '_PO_V', m + '_OTB_Q', m + '_OTB_CUM_Q']
    out_cols += ['LATER_PO_Q', 'LATER_PO_V', 'TOT_PLAN_Q', 'TOT_PO_Q', 'TOT_OTB_Q']
    with open(os.path.join(OUT, 'pur_pvp.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh); w.writerow(out_cols)
        for node in sorted(nodes, key=lambda n: (n.count('|'), n)):
            d = nodes[node]; cum = 0.0; row = {'NODE': node, 'LVL': meta[node][0], 'NAME': meta[node][1], 'SSN': ','.join(sorted(ssn[node]))}
            for m in MONTHS:
                if not d[m + '_HAS']: continue   # no approved plan: Plan, OTB and Cum stay blank; the carried over-buy passes through
                otb = d[m + '_PLAN_Q'] - d[m + '_PO_Q'] - (d['CUR_GRC_Q'] if m == CUR else 0)   # OTB = plan qty - pending PO qty; first month also - GRC. Overdue pending is shown, not deducted
                cum = otb + min(cum, 0.0)   # carry only an over-buy (negative) forward; unused positive OTB lapses
                d[m + '_OTB_Q'] = otb; d[m + '_OTB_CUM_Q'] = cum
            d['TOT_PLAN_Q'] = sum(d[m + '_PLAN_Q'] for m in MONTHS); d['TOT_PO_Q'] = sum(d[m + '_PO_Q'] for m in MONTHS) + d['OD_PO_Q']
            d['TOT_OTB_Q'] = cum
            for c2 in out_cols[4:]: row[c2] = round(d[c2])
            for m in MONTHS:
                if not d[m + '_HAS']: row[m + '_PLAN_Q'] = row[m + '_OTB_Q'] = row[m + '_OTB_CUM_Q'] = ''
            w.writerow([row[c2] for c2 in out_cols])
    print('rows', len(nodes), 'sessions', sess, 'unmapped plan cats', len(unmapped), sorted(unmapped)[:10])
    a = nodes['ALL']
    for m in MONTHS: print(m, a[m + '_HAS'], round(a[m + '_PLAN_Q']), round(a[m + '_PO_Q']), round(a[m + '_OTB_Q']), round(a[m + '_OTB_CUM_Q']))
    print('cur grc', round(a['CUR_GRC_Q']), round(a['CUR_GRC_V']), 'overdue', round(a['OD_PO_Q']), 'later', round(a['LATER_PO_Q']))

main()
