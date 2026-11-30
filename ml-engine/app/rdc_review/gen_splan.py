"""Sales plan vs actual per month from Month Plan Live, keyed like ly_plan_a/b so the LY tab can join it row for row.

    python gen_splan.py 2026-10

MONTH_END   last closed month (YYYY-MM): every month up to it that has an approved plan is exported.
Plan   = WITH_STR_FINAL_V / _Q (the portal's BGT SALE V / Q) of AKS_GOLD.VW_MONTH_PLAN_LIVE, the APPROVED month plan
         (a month nobody approved is absent).
Actual = ACT_SALE_V / _Q of AKS_SILVER.SLV_FCT_MTH_REF, the same source as the LY tab's months.
Achievement compares the plan with the actual of the store x major categories that HAVE a plan row, so new stores and
unplanned categories do not inflate it; ACT_SALE_V keeps the full actual for reference.
Stores to RDC via SLV_MIS_STORE_MASTER, major category to hierarchy as in gen_sql.py. Writes sql/ly_splan.sql.
"""
import sys

MONTH_END = sys.argv[1]
sys.argv = [sys.argv[0], '2000-01-01', MONTH_END]   # gen_sql reads ANCHOR / MONTH_END at import; only its shared pieces are used
from gen_sql import PM, ST, HEAD, sets  # noqa: E402

SQL = (f"WITH {PM}, {ST}, "
       "mp AS (SELECT TO_DATE('01-' || p.MONTH_YEAR, 'DD-Mon-YYYY') M, TRIM(p.ST_CD) ST_CD, p.MAJ_CAT MJ, "
       "SUM(p.WITH_STR_FINAL_V) PV, SUM(p.WITH_STR_FINAL_Q) PQ "
       f"FROM V2RETAIL.AKS_GOLD.VW_MONTH_PLAN_LIVE p GROUP BY 1,2,3 HAVING M <= '{MONTH_END}-01'), "
       "ac AS (SELECT r.MONTH_DATE M, TRIM(r.ST_CD) ST_CD, r.MAJ_CAT MJ, SUM(r.ACT_SALE_V) AV, SUM(r.ACT_SALE_Q) AQ "
       "FROM V2RETAIL.AKS_SILVER.SLV_FCT_MTH_REF r WHERE r.MONTH_DATE IN (SELECT DISTINCT M FROM mp) GROUP BY 1,2,3), "
       "j AS (SELECT COALESCE(a.M,b.M) M, COALESCE(a.ST_CD,b.ST_CD) ST_CD, COALESCE(a.MJ,b.MJ) MJ, a.PV, a.PQ, b.AV, b.AQ "
       "FROM mp a FULL OUTER JOIN ac b ON b.M = a.M AND b.ST_CD = a.ST_CD AND b.MJ = a.MJ), "
       "b AS (SELECT 'M' || TO_CHAR(j.M, 'YYYY') || '_' || TO_CHAR(j.M, 'MM') PERIOD, s.RDC_NM, COALESCE(pm.SEGMENT,'Unmapped') SEG, "
       "COALESCE(pm.DIVISION,'Unmapped') DIV_, COALESCE(pm.SUB_DIVISION,'Unmapped') SUB_DIV, COALESCE(j.MJ,'Unmapped') MAJ_CAT, "
       "SUM(j.PV) PV, SUM(j.PQ) PQ, SUM(j.AV) AV, SUM(j.AQ) AQ, SUM(IFF(j.PV IS NOT NULL, j.AV, 0)) APV, SUM(IFF(j.PV IS NOT NULL, j.AQ, 0)) APQ "
       "FROM j JOIN s ON s.ST_CD = j.ST_CD LEFT JOIN pm ON pm.MJ = j.MJ "
       "WHERE s.RDC_NM IN ('RDC-FRK','RDC-KOL') GROUP BY 1,2,3,4,5,6) "
       + HEAD + "ROUND(SUM(PV),0) PLAN_SALE_V, ROUND(SUM(PQ),0) PLAN_SALE_Q, ROUND(SUM(AV),0) ACT_SALE_V, ROUND(SUM(AQ),0) ACT_SALE_Q, "
       "ROUND(SUM(APV),0) ACT_PLANNED_V, ROUND(SUM(APQ),0) ACT_PLANNED_Q, "
       "ROUND(SUM(APV)/NULLIF(SUM(PV),0),4) PLAN_ACH, ROUND(SUM(APQ)/NULLIF(SUM(PQ),0),4) PLAN_ACH_Q, "
       "ROUND(SUM(APV)-SUM(PV),0) PLAN_GAP_V "
       f"FROM b GROUP BY GROUPING SETS ({sets()}) HAVING SUM(PV) IS NOT NULL ORDER BY KEY")

if __name__ == '__main__':
    open('sql/ly_splan.sql', 'w').write(SQL)
    print('splan to', MONTH_END, len(SQL))
