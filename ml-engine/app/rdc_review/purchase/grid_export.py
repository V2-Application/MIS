"""Purchase plan vs PO by sub-level grid (Macro MVGR, size, segment, vendor, yarn, weave, fit, colour) per major category x month.

Plan: AKS_GOLD.MTF_PP_PLAN_SUB_SAVED (BGT_PUR_Q_INIT, thousands -> x 1000) of the session approved per level and month
(AKS_OPS.MTF_MONTH_SUB_APPROVAL), RDCs summed. PO pending and GRC: GOLD.VW_PO_PENDING_DAILY_SNAP / VW_GRC_DAILY_SNAP (pur_export3.OPEN_BASE / GRC_SRC), the article's grid
value from SILVER.VW_PRODUCT_MASTER (variant first, then its generic article). One long CSV per level: MJ, SV, NAME, M,
PLAN_Q, PO_Q, PO_V, GRC_Q, GRC_V; M = YYYYMM, or OD for pending already overdue before the current month."""
import csv, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from sfconn import conn
import importlib.util
spec = importlib.util.spec_from_file_location('px', os.path.join(os.path.dirname(__file__), 'pur_export3.py'))
px = importlib.util.module_from_spec(spec); spec.loader.exec_module(px)

from dates import CUR, MONTHS, FY_FROM, PREV_FY_FROM, FY_LAST_M, LAST6_FROM, OUT  # noqa: E402  all from RDC_TODAY
# plan level -> article master column holding the same value (planning-service SUB_LEVEL_SOURCES); weave: WEAVE_01 matches
# the saved weave plan best (55% of pending qty), M_FAB fills the gaps
LEVELS = {'MVGR': 'M_FAB_MAIN_MVGR_1', 'SZ': 'SIZE1', 'SEG': 'RANGE_SEGMENT', 'VND': 'MERGE_VENDOR_CODE',
          'YRN': 'M_FAB_MAIN_MVGR_2', 'WVE': "NVL(NULLIF(TRIM(M_WEAVE_01), ''), M_FAB)", 'FIT': 'M_FIT', 'CLR': 'COLOR'}

ATTR_COLS = ',\n         '.join(f"MAX(NULLIF(TRIM(TO_VARCHAR({c})), '')) {k}" for k, c in LEVELS.items())
PICK = ',\n         '.join(f"UPPER(NVL(a.{k}, g.{k})) {k}" for k in LEVELS)
UNP = ', '.join(LEVELS)

SQL = f"""
WITH {px.OPEN_BASE},
pl AS (SELECT MJ, TO_VARCHAR(ARTICLE_NUMBER) A, TO_VARCHAR(GEN_ARTICLE) G, VENDOR_CODE, VENDOR_NAME,
              IFF(GRC_DUE < DATE_TRUNC('month', CURRENT_DATE()), 'OD', TO_CHAR(GRC_DUE, 'YYYYMM')) M,
              PEND_QTY Q, PEND_QTY * PR V
         FROM ln WHERE PEND_QTY > 0 AND SEG IN ('APP', 'GM')),
gr AS (SELECT z.MJ, TO_VARCHAR(g.ARTICLE_NUMBER) A, TO_VARCHAR(g.GEN_ARTICLE) G, g.VENDOR_CODE, g.VENDOR_NAME, TO_CHAR(g.GRC_DATE, 'YYYYMM') M,
              g.GRC_QTY Q, g.GRC_VAL V
         FROM {px.GRC_SRC} g JOIN z ON z.MATKL = TRIM(g.MC_CODE)
        WHERE g.ST_CD IN ('DH24', 'DW01') AND z.SEG IN ('APP', 'GM') AND g.GRC_DATE >= DATE_TRUNC('month', CURRENT_DATE())),
arts AS (SELECT A FROM pl UNION SELECT G FROM pl UNION SELECT A FROM gr UNION SELECT G FROM gr),
m AS (SELECT TO_VARCHAR(ARTICLE_NUMBER) A,
         {ATTR_COLS},
         MAX(MERGE_VENDOR_NAME) VND_NM
        FROM V2RETAIL.SILVER.VW_PRODUCT_MASTER WHERE TO_VARCHAR(ARTICLE_NUMBER) IN (SELECT A FROM arts) GROUP BY 1),
ev AS (
  SELECT 'PO' K, x.MJ, x.M, x.Q, x.V, NVL(a.VND, g.VND) MV, NVL(a.VND_NM, g.VND_NM) MVN, x.VENDOR_CODE, x.VENDOR_NAME,
         {PICK}
    FROM pl x LEFT JOIN m a ON a.A = x.A LEFT JOIN m g ON g.A = x.G
  UNION ALL
  SELECT 'GRC', x.MJ, x.M, x.Q, x.V, NVL(a.VND, g.VND), NVL(a.VND_NM, g.VND_NM), x.VENDOR_CODE, x.VENDOR_NAME,
         {PICK}
    FROM gr x LEFT JOIN m a ON a.A = x.A LEFT JOIN m g ON g.A = x.G
),
-- vendor grid falls back to the PO's own vendor when the master has no merge vendor
ev2 AS (SELECT K, MJ, M, Q, V, IFF(VND IS NULL, TO_VARCHAR(VENDOR_CODE), VND) VND, IFF(VND IS NULL, VENDOR_NAME, MVN) VND_NM,
               MVGR, SZ, SEG, YRN, WVE, FIT, CLR FROM ev),
u AS (SELECT K, MJ, M, Q, V, LVL, NVL(SV, '(NOT TAGGED)') SV, IFF(LVL = 'VND', VND_NM, NULL) NM
        FROM ev2 UNPIVOT INCLUDE NULLS (SV FOR LVL IN ({UNP})))
SELECT 'ACT' SRC, LVL, MJ, SV, MAX(NM) NM, M,
       SUM(IFF(K = 'PO', Q, 0)) PO_Q, SUM(IFF(K = 'PO', V, 0)) PO_V, SUM(IFF(K = 'GRC', Q, 0)) GRC_Q, SUM(IFF(K = 'GRC', V, 0)) GRC_V, NULL PLAN_Q
  FROM u GROUP BY LVL, MJ, SV, M
UNION ALL
SELECT 'PLAN', s.LEVEL, s.MAJ_CAT, UPPER(TRIM(TO_VARCHAR(s.SUB_VALUE))), NULL, TO_VARCHAR(s.MONTH_ID), NULL, NULL, NULL, NULL, SUM(s.BGT_PUR_Q_INIT) * 1000
  FROM V2RETAIL.AKS_GOLD.MTF_PP_PLAN_SUB_SAVED s
  JOIN V2RETAIL.AKS_OPS.MTF_MONTH_SUB_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID AND a.LEVEL = s.LEVEL
 GROUP BY 2, 3, 4, 6
"""


def main():
    c = conn(); cur = c.cursor()
    try:
        cur.execute(SQL); cols = [d[0] for d in cur.description]; rows = [dict(zip(cols, r)) for r in cur.fetchall()]
        cur.execute("SELECT LEVEL, LISTAGG(DISTINCT SESSION_ID, ',') S, MIN(MONTH_ID), MAX(MONTH_ID) FROM V2RETAIL.AKS_OPS.MTF_MONTH_SUB_APPROVAL GROUP BY 1")
        appr = cur.fetchall()
    finally:
        c.close()
    f = lambda v: float(v) if v is not None else 0.0
    keep = set(MONTHS) | {'OD'}
    by = {}
    for r in rows:
        if r['M'] not in keep: continue
        k = (r['LVL'], r['MJ'], r['SV'], r['M'])
        d = by.setdefault(k, {'NM': None, 'HAS': False, 'PLAN_Q': 0.0, 'PO_Q': 0.0, 'PO_V': 0.0, 'GRC_Q': 0.0, 'GRC_V': 0.0})
        if r['NM']: d['NM'] = r['NM']
        if r['SRC'] == 'PLAN': d['HAS'] = True   # approved plan row (blank in the CSV when there is none)
        for c2 in ('PLAN_Q', 'PO_Q', 'PO_V', 'GRC_Q', 'GRC_V'): d[c2] += f(r[c2])
    for lvl in LEVELS:
        n = 0
        with open(os.path.join(OUT, f'pur_grid_{lvl.lower()}.csv'), 'w', newline='', encoding='utf-8') as fh:
            w = csv.writer(fh); w.writerow(['MJ', 'SV', 'NAME', 'M', 'PLAN_Q', 'PO_Q', 'PO_V', 'GRC_Q', 'GRC_V'])
            for (l, mj, sv, m), d in sorted(by.items()):
                if l != lvl or not (d['HAS'] or any(round(d[x]) for x in ('PO_Q', 'GRC_Q'))): continue
                w.writerow([mj, sv, d['NM'] or '', m, round(d['PLAN_Q']) if d['HAS'] else ''] + [round(d[x]) for x in ('PO_Q', 'PO_V', 'GRC_Q', 'GRC_V')]); n += 1
        plan = sum(d['PLAN_Q'] for (l, *_), d in by.items() if l == lvl)
        po = sum(d['PO_Q'] for (l, *_), d in by.items() if l == lvl)
        print(lvl, 'rows', n, 'plan', round(plan), 'po pend', round(po))
    print('approved', appr)


main()
