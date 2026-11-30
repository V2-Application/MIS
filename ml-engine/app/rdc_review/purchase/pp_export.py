"""Purchase & PO tab, v3: pending PO performance (delivery-date changes and their reasons) and vendor delivery
performance against the first delivery date. Read-only: SAP change log, SRM T&A, ST_VAR_PO."""
import csv, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from sfconn import conn
from pur_export3 import BASE   # merchandise PO lines at DH24 / DW01 with current and first GRC due dates

from dates import CUR, MONTHS, FY_FROM, PREV_FY_FROM, FY_LAST_M, LAST6_FROM, OUT  # noqa: E402  all from RDC_TODAY

LOG = 'V2RETAIL.SILVER.V_PO_DEL_DATE_CHANGE_LOG'
# T&A stages in routing order (BRONZE.TNA_ROUTING_SEQUENCE); a stage counts as done on the day its actual date is set
STAGES = [(2, 'PO_ACKNOWLEDGED'), (3, 'FABRIC_ORDERED'), (3.5, 'YARDAGE_RECEIVED'), (4, 'FABRIC_RECEIVED'), (5, 'PP_MAKING'),
          (6, 'PP_SEND_TO_V2'), (7, 'PP_APPROVED'), (9, 'PP_PACKED_BY_V2'), (10, 'PP_DISPATCH_BY_V2'), (10.5, 'PP_RECEIVED_BY_VENDOR'),
          (11, 'CUTTING'), (12, 'STITCHING'), (13, 'PRINTING'), (14, 'EMBROIDERY'), (15, 'VALUE_ADDITION'), (16, 'FINISHING'),
          (17, 'BARCODING'), (20, 'RFQC'), (21, 'QC_DONE'), (23, 'ASN_APPLIED'), (24, 'ASN_APPROVED'), (27, 'DISPATCH'),
          (28, 'DC_GATE_ENTRY'), (29, 'DC_VEHICLE_UNLOADING'), (31, 'DC_SORTING'), (32, 'DC_STAGING'), (33, 'DC_GRC_DONE')]
STAGE_CASE = 'CASE v.SEQ ' + ' '.join(f"WHEN {s} THEN TRY_TO_DATE(t.STG_{c})" for s, c in STAGES) + ' END'
STAGE_VALUES = ', '.join(f'({s})' for s, _ in STAGES)
# reason = the step the slowest article had not yet reached on the day (R = furthest stage done)
RG = """CASE WHEN R IS NULL THEN 'NT' WHEN R < 2 THEN 'ACK' WHEN R < 4 THEN 'FAB' WHEN R < 6 THEN 'PPM' WHEN R < 7 THEN 'PPA'
            WHEN R < 11 THEN 'PRS' WHEN R < 17 THEN 'PRD' WHEN R < 20 THEN 'PCK' WHEN R < 21 THEN 'QC' WHEN R < 23 THEN 'ASN'
            WHEN R < 24 THEN 'ASA' WHEN R < 27 THEN 'DSP' WHEN R < 28 THEN 'TRN' ELSE 'DC' END"""

PEND = f"""
WITH {BASE},
pn AS (
  SELECT TO_VARCHAR(PO_NUMBER) PO, MJ, MAX(RDC) RDC, MAX(VENDOR_CODE) VND, MIN(PO_DATE) PO_DT,
         MIN(IFF(PEND_QTY > 0, FIRST_DUE, NULL)) FIRST_DUE, MIN(IFF(PEND_QTY > 0, GRC_DUE, NULL)) CUR_DUE,
         SUM(PO_QTY) PO_Q, SUM(RCV_Q) GRC_Q, SUM(PEND_QTY) PEND_Q, SUM(PEND_QTY * PR) PEND_V
    FROM ln GROUP BY 1, 2 HAVING SUM(PEND_QTY) > 0
),
-- one change = one new date set on one day (SAP writes a change document per PO line)
ev AS (
  SELECT LTRIM(EBELN, '0') PO, CHANGED_AT_IST::DATE D, NEW_DATE ND, MIN(OLD_DATE) OD, MODE(CHANGE_SOURCE) SRC, MODE(CHANGED_BY) BY_USER
    FROM {LOG} WHERE NEW_DATE IS NOT NULL AND LTRIM(EBELN, '0') IN (SELECT PO FROM pn) GROUP BY 1, 2, 3
),
t AS (SELECT * FROM V2RETAIL.BRONZE.SRM_TNA_REPORT WHERE TO_VARCHAR(PO_NUMBER) IN (SELECT PO FROM pn)),
ta AS (SELECT TO_VARCHAR(t.PO_NUMBER) PO, t.ARTICLE_NUMBER ART, v.SEQ, {STAGE_CASE} A
         FROM t CROSS JOIN (VALUES {STAGE_VALUES}) v(SEQ)),
dd AS (SELECT DISTINCT PO, D FROM ev UNION SELECT DISTINCT PO, CURRENT_DATE() FROM pn),
ra AS (SELECT dd.PO, dd.D, ta.ART, MAX(IFF(ta.A <= dd.D, ta.SEQ, 0)) R FROM dd JOIN ta ON ta.PO = dd.PO GROUP BY 1, 2, 3),
rp AS (SELECT dd.PO, dd.D, MIN(ra.R) R FROM dd LEFT JOIN ra ON ra.PO = dd.PO AND ra.D = dd.D GROUP BY 1, 2),
rg AS (SELECT PO, D, R, {RG} RG FROM rp),
evr AS (SELECT ev.*, rg.RG, rg.R FROM ev LEFT JOIN rg ON rg.PO = ev.PO AND rg.D = ev.D)"""

PP_PO = PEND + f""",
x AS (SELECT PO, COUNT(*) N_CHG, COUNT_IF(SRC = 'SRM') N_SRM, SUM(DATEDIFF('day', OD, ND)) DAYS_MOVED, MAX(D) LAST_CHG, MODE(RG) RG_TOP
        FROM evr GROUP BY 1),
tn AS (SELECT TO_VARCHAR(PO_NUMBER) PO, MAX(CRNT_STAT) CSTAT, MAX(TA_NAME) TA FROM t GROUP BY 1)
SELECT pn.PO, pn.RDC, pn.MJ, pn.VND, pn.PO_DT, pn.FIRST_DUE, pn.CUR_DUE,
       ROUND(pn.PO_Q) PO_Q, ROUND(pn.GRC_Q) GRC_Q, ROUND(pn.PEND_Q) PEND_Q, ROUND(pn.PEND_V) PEND_V,
       NVL(x.N_CHG, 0) N_CHG, NVL(x.N_SRM, 0) N_SRM, NVL(x.DAYS_MOVED, 0) DAYS_MOVED, x.LAST_CHG, x.RG_TOP,
       now.RG RG_NOW, tn.CSTAT, tn.TA
  FROM pn LEFT JOIN x ON x.PO = pn.PO LEFT JOIN rg now ON now.PO = pn.PO AND now.D = CURRENT_DATE() LEFT JOIN tn ON tn.PO = pn.PO
 ORDER BY pn.PEND_V DESC
"""

PP_CHG = PEND + """
SELECT PO, D, OD, ND, IFF(SRC = 'SRM', 'S', 'M') SRC, IFF(SRC = 'SRM', '', BY_USER) BY_USER, RG FROM evr ORDER BY PO, D, ND
"""

# vendor delivery: POs whose FIRST GRC due date fell 1 Apr 2026 to today (the date set at PO creation decides the cohort)
VP = f"""
WITH {BASE},
pl AS (
  SELECT TO_VARCHAR(PO_NUMBER) PO, MJ, RDC, VENDOR_CODE VND, MIN(FIRST_DUE) FD, MIN(GRC_DUE) CD,
         SUM(PO_QTY) Q, SUM(PO_VAL) V, SUM(OT1_Q) O1, SUM(OT_Q) O, SUM(RCV_Q) RQ, SUM(PEND_QTY) P, MAX(LAST_GRC) LG
    FROM ln GROUP BY 1, 2, 3, 4 HAVING MIN(FIRST_DUE) BETWEEN '{FY_FROM}' AND CURRENT_DATE()
),
ev AS (SELECT LTRIM(EBELN, '0') PO, COUNT(DISTINCT CHANGED_AT_IST::DATE || '|' || NEW_DATE) N FROM {LOG}
        WHERE NEW_DATE IS NOT NULL AND LTRIM(EBELN, '0') IN (SELECT PO FROM pl) GROUP BY 1),
pd AS (
  SELECT pl.*, NVL(ev.N, 0) N_CHG, Q - O1 > 0.05 * Q LATE1,
         IFF(Q - O1 > 0.05 * Q, IFF(P > 0, DATEDIFF('day', FD, CURRENT_DATE()), GREATEST(DATEDIFF('day', FD, LG), 0)), NULL) DLY1
    FROM pl LEFT JOIN ev ON ev.PO = pl.PO
)"""

VP_VND = VP + """
SELECT VND, RDC, MJ, COUNT(*) POS, COUNT_IF(LATE1) LATE1_POS, COUNT_IF(N_CHG > 0) CHG_POS, SUM(N_CHG) CHG_N,
       ROUND(SUM(Q)) DUE_Q, ROUND(SUM(V)) DUE_V, ROUND(SUM(O1)) OT1_Q, ROUND(SUM(O)) OT_Q, ROUND(SUM(RQ)) RCV_Q, ROUND(SUM(P)) PEND_Q,
       SUM(DLY1) DLY1_SUM, MAX(DLY1) DLY1_MAX,
       LISTAGG(DISTINCT IFF(LATE1, TO_CHAR(FD, 'YYYY-MM'), NULL), ' ') WITHIN GROUP (ORDER BY IFF(LATE1, TO_CHAR(FD, 'YYYY-MM'), NULL)) LATE_MONTHS
  FROM pd GROUP BY 1, 2, 3 ORDER BY DUE_Q DESC
"""

VP_MONTH = VP + """
SELECT RDC, MJ, TO_CHAR(FD, 'YYYY-MM') M, COUNT(*) POS, COUNT_IF(LATE1) LATE1_POS, ROUND(SUM(Q)) DUE_Q, ROUND(SUM(O1)) OT1_Q, ROUND(SUM(O)) OT_Q,
       COUNT_IF(N_CHG > 0) CHG_POS
  FROM pd GROUP BY 1, 2, 3 ORDER BY 3, 1, 2
"""

PP_MJ = """
SELECT MAX(MAJ_CAT) MJ, MAX(SEG) SEG, MAX(DIVISION) DV, MAX(SUB_DIVISION) SD FROM V2RETAIL.BRONZE.ZMC_MASTER
 WHERE SEG IN ('APP', 'GM') GROUP BY MAJ_CAT ORDER BY 2, 3, 4, 1
"""

PP_VM = """
SELECT VENDOR_CODE VND, MAX(VENDOR_NAME) NAME FROM V2RETAIL.BRONZE.ST_VAR_PO WHERE ST_CD IN ('DH24', 'DW01') AND PO_DATE >= '2025-04-01' GROUP BY 1 ORDER BY 1
"""

def run(name, sql):
    c = conn(); cur = c.cursor()
    try:
        cur.execute(sql)
        cols = [d[0] for d in cur.description]
        rows = cur.fetchall()
    finally:
        c.close()
    path = os.path.join(OUT, name + '.csv')
    with open(path, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f); w.writerow(cols)
        for r in rows:
            w.writerow(['' if v is None else (v.isoformat() if hasattr(v, 'isoformat') else v) for v in r])
    print(name, len(rows), 'rows', os.path.getsize(path), 'bytes', flush=True)

if __name__ == '__main__':
    Q = {'pp_po': PP_PO, 'pp_chg': PP_CHG, 'vp_vnd': VP_VND, 'vp_month': VP_MONTH, 'pp_mj': PP_MJ, 'pp_vm': PP_VM}
    for n in sys.argv[1:] or list(Q):
        run(n, Q[n])
