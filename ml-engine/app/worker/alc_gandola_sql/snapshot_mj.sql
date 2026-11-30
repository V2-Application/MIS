-- ============================================================================
-- Allocation Gandola — snapshot, RDC x MAJ_CAT inputs  (implements ALC_SOURCE_MAP v1)
-- ----------------------------------------------------------------------------
-- Same session inputs as snapshot_st_mj.sql ($ALC_RD, $ALC_SID, T_ALC_RDC).
-- Everything here is held at the DC, so it is keyed by RDC: an "All RDCs"
-- snapshot holds one row per RDC x MJ and the engine never mixes them.
-- Read only on every source; the only write is the INSERT below.
-- Run AFTER snapshot_st_mj.sql: the MJ list includes every MJ that snapshot holds.
-- ============================================================================
INSERT INTO V2RETAIL.AKS_OPS.ALC_SNAP_INPUT_MJ (
  SNAPSHOT_ID, RDC_CD, MAJ_CAT, MSA_V02_Q, MSA_V01_Q, HOLD_Q_MJ, PROC_GRT_Q, GRT_MBQ_PCT, PEND_ALLOC_Q_MJ, PO_PEND_Q
)
WITH
p AS (SELECT $ALC_RD::DATE AS RD),
msa AS (     -- ARS MSA at MJ level, same session as the stock block
  SELECT m.RDC AS RDC_CD, m.MAJ_CAT,
         SUM(m.V02_BEFORE_ALC) AS MSA_V02_Q,
         SUM(m.PEND_INT)       AS PEND_ALLOC_Q_MJ,
         SUM(m.HOLD_AFT_ALC)   AS HOLD_Q_MJ
  FROM V2RETAIL.BRONZE.ARS_MSA_OP_CL_MAJ_CAT m
  JOIN T_ALC_RDC r ON r.RDC_CD = m.RDC AND r.SESSION_ID = m.SESSION_ID
  WHERE m.LEVEL = 'MAJ_CAT'
  GROUP BY m.RDC, m.MAJ_CAT
),
grt_day AS (
  SELECT g.SITE, MAX(g.SNAP_DATE) AS SNAP_DATE
  FROM V2RETAIL.GOLD.V_DC_GRT_STOCK_CLOSING g, p
  WHERE g.SNAP_DATE <= p.RD AND g.SITE IN (SELECT RDC_CD FROM T_ALC_RDC)
  GROUP BY g.SITE
),
grt AS (
  SELECT g.SITE AS RDC_CD, g.MAJ_CAT, SUM(g.MSA_Q) AS PROC_GRT_Q
  FROM V2RETAIL.GOLD.V_DC_GRT_STOCK_CLOSING g
  JOIN grt_day d ON d.SITE = g.SITE AND d.SNAP_DATE = g.SNAP_DATE
  GROUP BY g.SITE, g.MAJ_CAT
),
po AS (
  SELECT o.STORE_CODE AS RDC_CD, o.MAJOR_CATEGORY AS MAJ_CAT, SUM(o.PENDING_PO_QUANTITY) AS PO_PEND_Q
  FROM V2RETAIL.SILVER.PO_PENDING_LIVE_HR o
  WHERE o.STORE_CODE IN (SELECT RDC_CD FROM T_ALC_RDC)
  GROUP BY o.STORE_CODE, o.MAJOR_CATEGORY
),
keys AS (
  SELECT RDC_CD, MAJ_CAT FROM msa
  UNION SELECT RDC_CD, MAJ_CAT FROM grt
  UNION SELECT RDC_CD, MAJ_CAT FROM po
  UNION SELECT DISTINCT RDC_CD, MAJ_CAT FROM V2RETAIL.AKS_OPS.ALC_SNAP_INPUT WHERE SNAPSHOT_ID = $ALC_SID
)
SELECT $ALC_SID, k.RDC_CD, k.MAJ_CAT,
       NVL(msa.MSA_V02_Q, 0),
       NULL,                              -- MSA_V01_Q: no data in the DH24 sample
       NVL(msa.HOLD_Q_MJ, 0),
       NVL(grt.PROC_GRT_Q, 0),
       NULL,                              -- GRT_MBQ_PCT: parameter default
       NVL(msa.PEND_ALLOC_Q_MJ, 0),
       NVL(po.PO_PEND_Q, 0)
FROM keys k
LEFT JOIN msa ON msa.RDC_CD = k.RDC_CD AND msa.MAJ_CAT = k.MAJ_CAT
LEFT JOIN grt ON grt.RDC_CD = k.RDC_CD AND grt.MAJ_CAT = k.MAJ_CAT
LEFT JOIN po  ON po.RDC_CD  = k.RDC_CD AND po.MAJ_CAT  = k.MAJ_CAT
