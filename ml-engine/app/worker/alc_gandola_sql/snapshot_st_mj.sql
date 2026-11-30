-- ============================================================================
-- Allocation Gandola — snapshot, Store x MAJ_CAT inputs  (implements ALC_SOURCE_MAP v1)
-- ----------------------------------------------------------------------------
-- Session inputs (set by alc_gandola_sf.build_snapshot, or by hand):
--   $ALC_RD    run date (DATE)
--   $ALC_SID   snapshot id (NUMBER)
--   T_ALC_RDC  temp table (RDC_CD, SESSION_ID): the RDCs in scope and the ARS
--              session used for each — one row for a single-RDC run, all RDCs
--              for an "All RDCs" run.
--
-- READ ONLY on every source, including the Store Master
-- (AKS_SILVER.SLV_DIM_STORE) and Product Master (AKS_SILVER.SLV_DIM_PRODUCT).
-- The only write is the INSERT into AKS_OPS.ALC_SNAP_INPUT.
--
-- Row universe: every store x MJ in the ARS grid for the RDC's session, plus
-- store x MJ with a budget fix > 0 in the run month for stores of that RDC.
-- A store's RDC is the RDC it has in the ARS session (the Store Master RDC_CD
-- is 'CO' everywhere).
-- ============================================================================
INSERT INTO V2RETAIL.AKS_OPS.ALC_SNAP_INPUT (
  SNAPSHOT_ID, RDC_CD, ST_CD, MAJ_CAT,
  ST_NM, STATE, ST_STAT, ST_OP_DT, ST_AREA, CLUSTER, HUB_CD, BGT_FIX_CAP, BK_FLD, FEST_STAT,
  SEG, "DIV", SUB_DIV, SSN, MJ_TYP, MJ_STAT, PRIORITY,
  FITMENT_FLR, MRST_FLR, INACT_FLR, INPUT_FLR, FLR, FLR_FIX, FLR_AREA,
  ACC_DENSITY, DISP_Q_PER_FIX, DISP_PCT, MIN_FIX_ACC, GM_MODEL_INACT, MIN_FIX, MAX_FIX, CART_REMOVAL,
  DISC_AREA_PCT, TS_DISP_Q, IG_DISP_Q, TW_DISP_Q, DISC_TABLE_DISP_Q,
  OLD_ALC_FIX, BGT_FIX_RAW, AUTO_FIX_L7, STR_CAP_FIX,
  STR_30D, STK_0001, STK_0002, STK_0005, STK_0006, STK_PTL, STK_INTRA, STK_V07, STK_PRD_DW01,
  STK_STO_DH24, STK_STO_DW01, STK_INTRA_PRD, STK_HUB_PRD, GRT_ALLOC_Q, PEND1_ALLOC_Q, PEND2_ALLOC_Q,
  NB_STK, CART_STK_Q, PROJ_GRT_STK, STK_CONS_PCT, HOLD_Q,
  INT_PRD_DAYS, SALE_COVER_DAYS, FLAT_DAYS, CM_BGT_DAYS, NM_BGT_DAYS, CM_RMN_DAYS, NM_RMN_DAYS,
  CM_AUTO_PD, NM_AUTO_PD, CM_SALES_PCT, NM_SALES_PCT
)
WITH
p AS (
  SELECT $ALC_RD::DATE AS RD,
         DATE_TRUNC('MONTH', $ALC_RD::DATE) AS CM,
         DATEADD('MONTH', 1, DATE_TRUNC('MONTH', $ALC_RD::DATE)) AS NM
),
-- ARS grid for the chosen RDCs / sessions
ars AS (
  SELECT g.RDC AS RDC_CD, UPPER(TRIM(g.WERKS)) AS ST_CD, UPPER(TRIM(g.MAJ_CAT)) AS MAJ_CAT,   -- ARS has e.g. 'hk11'
         ANY_VALUE(g.SEG) AS SEG, ANY_VALUE(g.DIV) AS "DIV", ANY_VALUE(g.SUB_DIV) AS SUB_DIV, ANY_VALUE(g.SSN) AS SSN,
         SUM(g.STR)            AS STR_30D,
         SUM(g._0001)          AS STK_0001,
         SUM(g._0002)          AS STK_0002,
         SUM(CASE g.RDC
               WHEN 'DH24' THEN NVL(g.DH24_PTL_V05_Q,0) + NVL(g.DH24_PTL_V06_Q,0) + NVL(g.DH24_PTL_V07_Q,0)
                              + NVL(g.DH24_PTL_V09_Q,0) + NVL(g.DH24_PTL_V10_Q,0) + NVL(g.DH24_PTL_V18_Q,0)
                              + NVL(g.DH24_PTL_V19_Q,0) + NVL(g.DH24_PTL_V23_Q,0) + NVL(g.DH24_PTL_V24_Q,0)
                              + NVL(g.DH24_PTL_V25_Q,0)
               WHEN 'DW01' THEN NVL(g.DW01_PTL_V06_Q,0) + NVL(g.DW01_PTL_V07_Q,0) + NVL(g.DW01_PTL_V09_Q,0)
                              + NVL(g.DW01_PTL_V10_Q,0) + NVL(g.DW01_PTL_V18_Q,0) + NVL(g.DW01_PTL_V19_Q,0)
                              + NVL(g.DW01_PTL_V23_Q,0) + NVL(g.DW01_PTL_V24_Q,0) + NVL(g.DW01_PTL_V25_Q,0)
               ELSE 0 END)     AS STK_PTL,          -- PTL_SUM_RDC: a new RDC needs its PTL columns added here
         SUM(g.HUB_INTRA)      AS STK_INTRA,
         SUM(g.ST_STK_V07_QTY) AS STK_V07,
         SUM(g.DH24_STO_QTY_Q) AS STK_STO_DH24,
         SUM(g.DW01_STO_QTY_Q) AS STK_STO_DW01,
         SUM(g.HUB_PRD_Q)      AS STK_HUB_PRD,
         SUM(g.PEND_ALC)       AS PEND1_ALLOC_Q,
         SUM(g.HOLD_CLOSE_REM) AS HOLD_Q
  FROM V2RETAIL.BRONZE.ARS_GRID_MJ g
  JOIN T_ALC_RDC r ON r.RDC_CD = g.RDC AND r.SESSION_ID = g.SESSION_ID
  GROUP BY g.RDC, UPPER(TRIM(g.WERKS)), UPPER(TRIM(g.MAJ_CAT))
),
-- store -> RDC, from the ARS session (one RDC per store)
st_rdc AS (
  SELECT ST_CD, RDC_CD FROM (SELECT ST_CD, RDC_CD, COUNT(*) AS N FROM ars GROUP BY ST_CD, RDC_CD)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY ST_CD ORDER BY N DESC, RDC_CD) = 1
),
bgt AS (
  SELECT f.ST_CD, f.MAJ_CAT, SUM(f.FIX_Q) AS BGT_FIX_RAW
  FROM V2RETAIL.AKS_SILVER.SLV_SP_ST_MAJCAT_FIX f, p
  WHERE f.MONTH_DT = p.CM
  GROUP BY f.ST_CD, f.MAJ_CAT
),
keys AS (
  SELECT DISTINCT k.RDC_CD, k.ST_CD, k.MAJ_CAT FROM (
    SELECT a.RDC_CD, a.ST_CD, a.MAJ_CAT FROM ars a
    UNION
    SELECT s.RDC_CD, b.ST_CD, b.MAJ_CAT FROM bgt b JOIN st_rdc s ON s.ST_CD = b.ST_CD WHERE b.BGT_FIX_RAW > 0
  ) k
  JOIN st_rdc s2 ON s2.ST_CD = k.ST_CD AND s2.RDC_CD = k.RDC_CD
),
st AS (      -- Store Master (read only)
  SELECT ST_CD, ST_NM, STATE, STATUS, OP_DATE, AREA, CLUSTER, HUB_CD, BK_FLD_STATUS, PUJA_STAT, IS_DIMAPUR_MODEL
  FROM V2RETAIL.AKS_SILVER.SLV_DIM_STORE
  QUALIFY ROW_NUMBER() OVER (PARTITION BY ST_CD ORDER BY UPDATED_AT DESC NULLS LAST) = 1
),
pr AS (      -- Product Master (read only); one row per MAJ_CAT, lowest SSN
  SELECT MAJ_CAT, SEG, DIV, SUB_DIV, SSN, ACC_DENSITY, BOOK_FOLD_CAT
  FROM V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT
  QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY SSN) = 1
),
zmc AS (
  SELECT MAJ_CAT, IFF(MAX(IFF(MAJ_CAT_STAT = 'A', 1, 0)) = 1, 'ACT', 'IN') AS MJ_STAT
  FROM V2RETAIL.BRONZE.ZMC_MASTER GROUP BY MAJ_CAT
),
flr_sub AS (
  SELECT f.ST_CD, f.SEG, f.DIV, f.SUB_DIV, MAX(NULLIF(TRIM(f.FINAL_FLR), 'NA')) AS FITMENT_FLR
  FROM V2RETAIL.AKS_SILVER.SLV_ST_FLR_SUBDIVISION f, p
  WHERE f.MONTH_DATE = p.CM
  GROUP BY f.ST_CD, f.SEG, f.DIV, f.SUB_DIV
),
st_flr AS (
  SELECT ST_CD, TRIM(FL) AS FL,
         SUM(NVL(INSTALLED_FIX, 0) - NVL(C_ART, 0)) AS FLR_FIX,
         SUM(FL_AREA) AS FLR_AREA
  FROM V2RETAIL.AKS_SILVER.SLV_SP_STORE_FLOOR GROUP BY ST_CD, TRIM(FL)
),
st_ttl AS (
  SELECT ST_CD, SUM(NVL(INSTALLED_FIX, 0)) AS TTL_FIX FROM V2RETAIL.AKS_SILVER.SLV_SP_STORE_FLOOR GROUP BY ST_CD
),
gm AS (      -- GND_RNG band: smallest >= store total fixtures, else the largest
  SELECT t.ST_CD, m.MAJ_CAT, m.CONT
  FROM st_ttl t
  JOIN (SELECT DISTINCT ST_CD FROM keys) ks ON ks.ST_CD = t.ST_CD
  CROSS JOIN V2RETAIL.BRONZE.MAJ_CAT_GM_MODEL_MASTER m
  QUALIFY ROW_NUMBER() OVER (PARTITION BY t.ST_CD, m.MAJ_CAT
                             ORDER BY IFF(m.GND_RNG >= t.TTL_FIX, 0, 1),
                                      IFF(m.GND_RNG >= t.TTL_FIX, m.GND_RNG, -m.GND_RNG)) = 1
),
disp AS (   -- BGT_DISP_QTY is empty in the source; DISP_QTY (= fixtures x density) is filled
  SELECT d.ST_CD, d.MAJCAT AS MAJ_CAT, SUM(d.DISP_QTY) / NULLIF(SUM(d.BGT_DISP_FIX), 0) AS DISP_Q_PER_FIX
  FROM V2RETAIL.AKS_SILVER.SLV_STORE_MONTH_DISP d, p
  WHERE d.MONTH_DATE = p.CM
  GROUP BY d.ST_CD, d.MAJCAT
),
-- Min / max fix, first match wins:
--   1 mm      GM MJs: monthly SLV_SP_GM_MIN_MAX (with Dimapur variants)       (110 GM MJs)
--   2 mm_per  SLV_SP_MIN_MAX row whose season PERIOD covers the run month
--             ('JUL-SEP-26', 'OCT-26', 'DEC-JAN-27' …; a range wrapping the year
--             starts in the year before its end)
--   3 mm_nop  SLV_SP_MIN_MAX row with no PERIOD
--   4 mm_old  BRONZE.MAJ_CAT_MIN_MAX_MASTER                                   (406 MJs)
mm AS (
  SELECT m.MAJ_CAT, m.MIN_FIX, m.MAX_FIX, m.MIN_FIX_DIMAPUR, m.MAX_FIX_DIMAPUR
  FROM V2RETAIL.AKS_SILVER.SLV_SP_GM_MIN_MAX m, p
  WHERE m.MONTH_DT = p.CM
  QUALIFY ROW_NUMBER() OVER (PARTITION BY m.MAJ_CAT ORDER BY m.SSN) = 1
),
mm_span AS (
  SELECT MAJ_CAT, MIN_FIX, MAX_FIX, PERIOD,
         MONTH(TO_DATE(GET(pa, 0)::STRING || '-2000', 'MON-YYYY'))                   AS M1,
         MONTH(TO_DATE(GET(pa, ARRAY_SIZE(pa) - 2)::STRING || '-2000', 'MON-YYYY'))  AS M2,
         2000 + TRY_TO_NUMBER(GET(pa, ARRAY_SIZE(pa) - 1)::STRING)                   AS Y2
  FROM (SELECT MAJ_CAT, MIN_FIX, MAX_FIX, PERIOD, SPLIT(UPPER(TRIM(PERIOD)), '-') AS pa
        FROM V2RETAIL.AKS_SILVER.SLV_SP_MIN_MAX
        WHERE PERIOD IS NOT NULL AND ARRAY_SIZE(SPLIT(TRIM(PERIOD), '-')) IN (2, 3))
),
mm_per AS (
  SELECT s.MAJ_CAT, s.MIN_FIX, s.MAX_FIX
  FROM mm_span s, p
  WHERE p.CM BETWEEN DATE_FROM_PARTS(IFF(s.M1 > s.M2, s.Y2 - 1, s.Y2), s.M1, 1) AND DATE_FROM_PARTS(s.Y2, s.M2, 1)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY s.MAJ_CAT
                             ORDER BY DATEDIFF('MONTH', DATE_FROM_PARTS(IFF(s.M1 > s.M2, s.Y2 - 1, s.Y2), s.M1, 1),
                                                        DATE_FROM_PARTS(s.Y2, s.M2, 1))) = 1
),
mm_nop AS (
  SELECT MAJ_CAT, MIN_FIX, MAX_FIX FROM V2RETAIL.AKS_SILVER.SLV_SP_MIN_MAX WHERE PERIOD IS NULL
  QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY UPDATE_DT DESC NULLS LAST) = 1
),
mm_old AS (
  SELECT MAJ_CAT, MIN_FIX, MAX_FIX FROM V2RETAIL.BRONZE.MAJ_CAT_MIN_MAX_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY MAX_FIX DESC) = 1
),
wk AS (      -- the FY week before the run date's week
  SELECT DISTINCT LEFT(c.FY, 4) || '-20' || RIGHT(c.FY, 2) AS FY_YEAR, c.FY_FY_WK AS FY_WEEK
  FROM V2RETAIL.BRONZE.STG_ST_CALENDAR c, p
  WHERE c.CAL_DATE = DATEADD('DAY', -7, p.RD)
  QUALIFY ROW_NUMBER() OVER (ORDER BY c.FY_FY_WK) = 1
),
autofix AS (
  SELECT a.ST_CD, a.MAJ_CAT, SUM(a.FINAL_FIX_ROUNDOFF) AS AUTO_FIX_L7
  FROM V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_WK a
  JOIN wk ON wk.FY_YEAR = a.FY_YEAR AND wk.FY_WEEK = a.FY_WEEK
  GROUP BY a.ST_CD, a.MAJ_CAT
),
sale AS (
  SELECT s.ST_CD, s.MAJ_CAT,
         MAX(IFF(s.MONTH_DATE = p.CM, s.AUTO_PD, NULL)) AS CM_AUTO_PD,
         MAX(IFF(s.MONTH_DATE = p.NM, s.AUTO_PD, NULL)) AS NM_AUTO_PD
  FROM V2RETAIL.AKS_GOLD.VW_AUTO_SALE_LIVE s, p
  WHERE s.MONTH_DATE IN (p.CM, p.NM)
  GROUP BY s.ST_CD, s.MAJ_CAT
),
cover AS (
  SELECT c.ST_CD, MAX(c.COVER_DAYS) AS COVER_DAYS
  FROM V2RETAIL.AKS_SILVER.SLV_MTF_STORE_COVER_DAYS_LONG c, p
  WHERE c.MONTH_DATE = p.CM
  GROUP BY c.ST_CD
),
old_fix AS (
  SELECT l.ST_CD, l.MAJ_CAT, l.FINAL_FIX AS OLD_ALC_FIX FROM V2RETAIL.AKS_GOLD.VW_ALC_FIX_LIVE l
),
upl AS (     -- planner uploads: newest VALID_FROM on or before the run date
  SELECT u.RDC_CD, u.ST_CD, u.MAJ_CAT, u.PRIORITY, u.CART_STK_Q, u.STR_CAP_FIX, u.MJ_TYP
  FROM V2RETAIL.AKS_OPS.ALC_ST_MJ_INPUT u, p
  WHERE u.VALID_FROM <= p.RD
  QUALIFY ROW_NUMBER() OVER (PARTITION BY u.RDC_CD, u.ST_CD, u.MAJ_CAT ORDER BY u.VALID_FROM DESC) = 1
)
SELECT
  $ALC_SID, k.RDC_CD, k.ST_CD, k.MAJ_CAT,
  -- store
  st.ST_NM, st.STATE, st.STATUS, st.OP_DATE, st.AREA, st.CLUSTER, st.HUB_CD,
  NULL,                                                             -- BGT_FIX_CAP: parameter / upload
  IFF(STARTSWITH(UPPER(NVL(st.BK_FLD_STATUS, '')), 'BOOK')
      AND NVL(UPPER(TRIM(pr.BOOK_FOLD_CAT)), 'N') NOT IN ('', 'N', '0', 'NO'), 'Y', 'N'),
  st.PUJA_STAT,
  -- product (Product Master first, ARS grid as fallback for MJs it does not hold)
  COALESCE(pr.SEG, a.SEG), COALESCE(pr.DIV, a."DIV"), COALESCE(pr.SUB_DIV, a.SUB_DIV), COALESCE(pr.SSN, a.SSN),
  u.MJ_TYP, zmc.MJ_STAT, u.PRIORITY,
  -- floor: fitment, else MRST / inactive / manual (no source yet)
  fs.FITMENT_FLR, NULL, NULL, NULL,
  fs.FITMENT_FLR,
  sf.FLR_FIX, sf.FLR_AREA,
  -- density, display, min / max
  pr.ACC_DENSITY, disp.DISP_Q_PER_FIX, 1, NULL,
  gm.CONT,
  COALESCE(IFF(UPPER(NVL(st.IS_DIMAPUR_MODEL, 'N')) IN ('Y', 'YES'), COALESCE(mm.MIN_FIX_DIMAPUR, mm.MIN_FIX), mm.MIN_FIX),
           mp.MIN_FIX, mn.MIN_FIX, mo.MIN_FIX),
  COALESCE(IFF(UPPER(NVL(st.IS_DIMAPUR_MODEL, 'N')) IN ('Y', 'YES'), COALESCE(mm.MAX_FIX_DIMAPUR, mm.MAX_FIX), mm.MAX_FIX),
           mp.MAX_FIX, mn.MAX_FIX, mo.MAX_FIX),
  'N',
  NULL, 0, 0, 0, 0,
  -- targets
  ofx.OLD_ALC_FIX, NVL(b.BGT_FIX_RAW, 0), NVL(af.AUTO_FIX_L7, 0), u.STR_CAP_FIX,
  -- stock
  a.STR_30D, NVL(a.STK_0001, 0), NVL(a.STK_0002, 0), 0, 0, NVL(a.STK_PTL, 0), NVL(a.STK_INTRA, 0), NVL(a.STK_V07, 0), 0,
  NVL(a.STK_STO_DH24, 0), NVL(a.STK_STO_DW01, 0), 0, NVL(a.STK_HUB_PRD, 0), 0, NVL(a.PEND1_ALLOC_Q, 0), 0,
  0, NVL(u.CART_STK_Q, 0), 0, NULL, NVL(a.HOLD_Q, 0),
  -- days and sales
  cv.COVER_DAYS, 0, NULL,
  DATEDIFF('DAY', p.RD, LAST_DAY(p.RD)) + 1,
  DAY(LAST_DAY(p.NM)),
  GREATEST(0, DATEDIFF('DAY', GREATEST(p.RD, NVL(st.OP_DATE, p.RD)), LAST_DAY(p.RD)) + 1),
  GREATEST(0, DATEDIFF('DAY', GREATEST(p.NM, NVL(st.OP_DATE, p.NM)), LAST_DAY(p.NM)) + 1),
  sl.CM_AUTO_PD, sl.NM_AUTO_PD, 1, 1
FROM keys k
CROSS JOIN p
LEFT JOIN ars a      ON a.RDC_CD = k.RDC_CD AND a.ST_CD = k.ST_CD AND a.MAJ_CAT = k.MAJ_CAT
LEFT JOIN st         ON st.ST_CD = k.ST_CD
LEFT JOIN pr         ON pr.MAJ_CAT = k.MAJ_CAT
LEFT JOIN zmc        ON zmc.MAJ_CAT = k.MAJ_CAT
LEFT JOIN flr_sub fs ON fs.ST_CD = k.ST_CD AND fs.SEG = COALESCE(pr.SEG, a.SEG)
                    AND fs.DIV = COALESCE(pr.DIV, a."DIV") AND fs.SUB_DIV = COALESCE(pr.SUB_DIV, a.SUB_DIV)
LEFT JOIN st_flr sf  ON sf.ST_CD = k.ST_CD AND sf.FL = fs.FITMENT_FLR
LEFT JOIN gm         ON gm.ST_CD = k.ST_CD AND gm.MAJ_CAT = k.MAJ_CAT
LEFT JOIN disp       ON disp.ST_CD = k.ST_CD AND disp.MAJ_CAT = k.MAJ_CAT
LEFT JOIN mm         ON mm.MAJ_CAT = k.MAJ_CAT
LEFT JOIN mm_per mp  ON mp.MAJ_CAT = k.MAJ_CAT
LEFT JOIN mm_nop mn  ON mn.MAJ_CAT = k.MAJ_CAT
LEFT JOIN mm_old mo  ON mo.MAJ_CAT = k.MAJ_CAT
LEFT JOIN bgt b      ON b.ST_CD = k.ST_CD AND b.MAJ_CAT = k.MAJ_CAT
LEFT JOIN autofix af ON af.ST_CD = k.ST_CD AND af.MAJ_CAT = k.MAJ_CAT
LEFT JOIN sale sl    ON sl.ST_CD = k.ST_CD AND sl.MAJ_CAT = k.MAJ_CAT
LEFT JOIN cover cv   ON cv.ST_CD = k.ST_CD
LEFT JOIN old_fix ofx ON ofx.ST_CD = k.ST_CD AND ofx.MAJ_CAT = k.MAJ_CAT
LEFT JOIN upl u      ON u.RDC_CD = k.RDC_CD AND u.ST_CD = k.ST_CD AND u.MAJ_CAT = k.MAJ_CAT
