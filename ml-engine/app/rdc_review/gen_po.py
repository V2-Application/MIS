"""Pending PO by hierarchy node, bucketed by due date.

    python gen_po.py 2026-10-21

Source SILVER.PO_PENDING_LIVE_HR (live SAP pending PO lines), DCs DH24 (RDC-FRK) and DW01 (RDC-KOL), released and
unreleased, deletion flag (LOEKZ) blank, pending qty > 0, MIS article types. Due date = DC_DEL_DT, else EX_FAC_DT.
Buckets from TODAY: overdue (< today), next 7 / 15 / 30 days (cumulative, today onward), total = every open line.
PO_MONTHS lists pending value and qty per due month (YYYY-MM:value:qty) for the hover.

Writes sql/po_hier.sql (segment .. major category, per RDC and both) and sql/po_art.sql (gen-clr, both RDCs).
"""
import os
import sys
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gen_cur import PV, ATYPES, sets  # noqa: E402

T = date.fromisoformat(sys.argv[1])
D7, D15, D30 = (T + timedelta(days=n - 1) for n in (7, 15, 30))

P = ("p AS (SELECT IFF(TRIM(x.STORE_CODE) = 'DH24', 'RDC-FRK', 'RDC-KOL') RDC_NM, COALESCE(pv.SEGMENT, 'Unmapped') SEG, "
     "COALESCE(pv.DIVISION, 'Unmapped') DIV_, COALESCE(pv.SUB_DIVISION, 'Unmapped') SUB_DIV, COALESCE(pv.MJ, x.MAJOR_CATEGORY, 'Unmapped') MAJ_CAT, "
     "pv.GEN, pv.CLR, COALESCE(TRY_TO_DATE(x.DC_DEL_DT, 'DD.MM.YYYY'), TRY_TO_DATE(x.EX_FAC_DT, 'DD.MM.YYYY')) DD, "
     "UPPER(TRIM(x.PO_STATS)) ST, x.PENDING_PO_VALUE V, x.PENDING_PO_QUANTITY Q "
     "FROM V2RETAIL.SILVER.PO_PENDING_LIVE_HR x LEFT JOIN pv ON pv.AN = x.ARTICLE_NUMBER "
     f"WHERE TRIM(x.STORE_CODE) IN ('DH24','DW01') AND NVL(x.LOEKZ, '') = '' AND x.PENDING_PO_QUANTITY > 0 AND (pv.ATYPE IN {ATYPES} OR (pv.ATYPE = '1233' AND UPPER(TRIM(pv.SEGMENT)) = 'GM')))")


def sums():
    conds = {'OD': f"DD < '{T}'", 'N7': f"DD BETWEEN '{T}' AND '{D7}'", 'N15': f"DD BETWEEN '{T}' AND '{D15}'",
             'N30': f"DD BETWEEN '{T}' AND '{D30}'"}
    c = ['SUM(V) PO_V', 'SUM(Q) PO_Q']
    c += [f"SUM(IFF({w}, V, 0)) PO_{k}_V" for k, w in conds.items()]
    c += ["SUM(IFF(ST = 'RELEASE', V, 0)) PO_REL_V"]
    c += [f"SUM(IFF({w}, Q, 0)) PO_{k}_Q" for k, w in conds.items()]
    return ', '.join(c)


def outer():
    cols = ['PO_V', 'PO_Q', 'PO_OD_V', 'PO_N7_V', 'PO_N15_V', 'PO_N30_V', 'PO_REL_V', 'PO_OD_Q', 'PO_N7_Q', 'PO_N15_Q', 'PO_N30_Q']
    return (', '.join(f"ROUND(SUM({c}),0) {c}" for c in cols) +
            ", ARRAY_TO_STRING(ARRAY_AGG(MON || ':' || TO_VARCHAR(ROUND(PO_V)) || ':' || TO_VARCHAR(ROUND(PO_Q))) WITHIN GROUP (ORDER BY MON), ' ') PO_MONTHS")


MON = "NVL(TO_CHAR(DD, 'YYYY-MM'), 'no date') MON"
csets = [s for s in sets if 'MC_CODE' not in s]
msets = [s[:-1] + (', MON)' if s != '()' else 'MON)') for s in csets]
PATH = ("'ALL' || IFF(GROUPING(SEG)=0,'|'||SEG,'') || IFF(GROUPING(DIV_)=0,'|'||DIV_,'') || IFF(GROUPING(SUB_DIV)=0,'|'||SUB_DIV,'') "
        "|| IFF(GROUPING(MAJ_CAT)=0,'|'||MAJ_CAT,'')")
po_hier = (f"WITH {PV}, {P}, m AS (SELECT IFF(GROUPING(RDC_NM)=1,'ALL',RDC_NM) RDC, {PATH} NODE, MON, {sums()} "
           f"FROM (SELECT p.*, {MON} FROM p) GROUP BY GROUPING SETS ({', '.join(msets)})) "
           f"SELECT RDC, NODE, {outer()} FROM m GROUP BY RDC, NODE ORDER BY RDC, NODE")
po_art = (f"WITH {PV}, {P}, m AS (SELECT 'ALL' RDC, 'ALL|'||SEG||'|'||DIV_||'|'||SUB_DIV||'|'||MAJ_CAT||'|'||GEN||'-'||CLR NODE, MON, {sums()} "
          f"FROM (SELECT p.*, {MON} FROM p WHERE GEN IS NOT NULL) GROUP BY 1,2,3) "
          f"SELECT RDC, NODE, {outer()} FROM m GROUP BY RDC, NODE ORDER BY NODE")

if __name__ == '__main__':
    open('sql/po_hier.sql', 'w').write(po_hier)
    open('sql/po_art.sql', 'w').write(po_art)
    print('today', T, 'next7 to', D7, 'next15 to', D15, 'next30 to', D30, len(po_hier), len(po_art))
