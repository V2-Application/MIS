-- ============================================================================
-- Allocation Gandola — pre-steps 1-5 (sheet ST-MJ columns A .. GF)
-- ----------------------------------------------------------------------------
-- Session inputs (set by alc_gandola_sf.run_presteps):
--   $ALC_SID   snapshot id
--   T_PARAM    one row per RDC_CD with every resolved parameter as P_<CODE>
--
-- Builds T_FIX: one row per RDC x Store x MAJ_CAT with every pre-step value
-- and the START fix (GC) the tagging passes begin from.
--
-- Partitions (the rule that makes "All RDCs" = N separate RDC runs):
--   floor  = (RDC_CD, ST_CD, FLR)     "@ST-FLR" columns
--   MJ     = (RDC_CD, MAJ_CAT)        "@MJ" columns: MSA is per DC
-- Sheet column letters are in the comments.
-- ============================================================================
CREATE OR REPLACE TEMPORARY TABLE T_FIX AS
WITH
s AS (
  SELECT i.*,
         m.MSA_V02_Q, m.MSA_V01_Q, m.HOLD_Q_MJ, m.PROC_GRT_Q, m.GRT_MBQ_PCT, m.PEND_ALLOC_Q_MJ, m.PO_PEND_Q,
         t.* EXCLUDE (RDC_CD)
  FROM V2RETAIL.AKS_OPS.ALC_SNAP_INPUT i
  JOIN T_PARAM t ON t.RDC_CD = i.RDC_CD
  LEFT JOIN V2RETAIL.AKS_OPS.ALC_SNAP_INPUT_MJ m
         ON m.SNAPSHOT_ID = i.SNAPSHOT_ID AND m.RDC_CD = i.RDC_CD AND m.MAJ_CAT = i.MAJ_CAT
  WHERE i.SNAPSHOT_ID = $ALC_SID
),
-- ── Block 1-2: base and targets ───────────────────────────────────────────
b1 AS (
  SELECT s.*,
         IFF(SEG = 'GM', 1, 0)                                              AS IS_GM,
         IFF(UPPER(NVL(MJ_TYP, '')) IN ('TS', 'IG'), 1, 0)                  AS IS_TSIG,   -- sheet "TS/IG": MJ type (AD, GM-ASRT) is TS or IG
         IFF(CONTAINS(UPPER(NVL(MJ_TYP, '')), 'IG'), 1, 0)                  AS IS_IG,     -- FL: any IG type, incl. 'IG & NOR' (the TS/IG stock rule above is exact)
         IFF(LEFT(UPPER(NVL(ST_STAT, '')), 3) = 'UPC', 1, 0)                AS IS_UPC,
         GREATEST(NVL(BGT_FIX_RAW, 0), 0)                                   AS BP,      -- BP
         DISP_Q_PER_FIX * NVL(DISP_PCT, 1)                                  AS AV       -- AV
  FROM s
),
b2 AS (
  SELECT b1.*,
         IFF(BP = 0, 0, GREATEST(NVL(AUTO_FIX_L7, 0),
             BP * IFF(IS_UPC = 1, P_UPC_AUTO_PCT, P_NONUPC_AUTO_PCT)))      AS BS,      -- BS
         -- store stock in pieces (the sheet holds '000 and multiplies by 1000)       -- CP / EK
         GREATEST(NVL(STK_0001, 0) + NVL(STK_0002, 0) + NVL(STK_INTRA, 0) + NVL(STK_V07, 0)
                + NVL(STK_STO_DW01, 0) + NVL(STK_INTRA_PRD, 0) + NVL(STK_HUB_PRD, 0) + NVL(STK_PRD_DW01, 0)
                + NVL(STK_STO_DH24, 0) + NVL(STK_PTL, 0)
                + NVL(PEND1_ALLOC_Q, 0) + NVL(GRT_ALLOC_Q, 0) + NVL(PEND2_ALLOC_Q, 0) - NVL(PROJ_GRT_STK, 0), 0)
           * IFF(IS_TSIG = 1, 0, 1)
           * IFF(NVL(STK_CONS_PCT, 0) <= 0, P_STK_CONS_PCT_DEFAULT, STK_CONS_PCT) AS EK,
         IFF(NVL(FLAT_DAYS, 0) > 0, FLAT_DAYS,
             LEAST(P_COVER_DAYS_CAP, GREATEST(0, NVL(INT_PRD_DAYS, 0) + NVL(SALE_COVER_DAYS, 0)))) AS DC,  -- DC
         -- MSA available for the MJ at this RDC (ED)
         V2RETAIL.AKS_OPS.XL_ROUND(GREATEST(
             GREATEST(NVL(MSA_V02_Q, 0) + NVL(MSA_V01_Q, 0) - NVL(HOLD_Q_MJ, 0), 0) * P_MSA_USABLE_PCT
           + NVL(PROC_GRT_Q, 0) * IFF(NVL(GRT_MBQ_PCT, 0) > 0, GRT_MBQ_PCT,
                 IFF(UPPER(TRIM(SSN)) IN (SELECT SSN FROM V2RETAIL.AKS_SILVER.SLV_SEASON_GROUP WHERE IS_SEASONAL)  -- seasonal = db-scripts/503
                     AND (SEG = 'GM' OR UPPER("DIV") LIKE '%KID%'),
                     P_GRT_MBQ_PCT_W_GM_KIDS, P_GRT_MBQ_PCT_DEFAULT))
           + NVL(PO_PEND_Q, 0) * P_PO_USABLE_PCT * IFF(P_PO_PEND_INCLUDE = 'Y', 1, 0)
           - NVL(PEND_ALLOC_Q_MJ, 0), 0))                                   AS ED      -- ED
  FROM b1
),
-- ── Block 3: stock and demand ─────────────────────────────────────────────
b3 AS (
  SELECT b2.*,
         GREATEST(EK + NVL(HOLD_Q, 0) - (NVL(NB_STK, 0) + NVL(CART_STK_Q, 0)), 0) AS EN,  -- EL - EM
         IFF(DC > 0,
             (LEAST(DC, NVL(CM_RMN_DAYS, 0)) * NVL(CM_AUTO_PD, 0) * IFF(IS_UPC = 1, 1, NVL(CM_SALES_PCT, 1))
            + GREATEST(DC - NVL(CM_RMN_DAYS, 0), 0) * NVL(NM_AUTO_PD, 0) * IFF(IS_UPC = 1, 1, NVL(NM_SALES_PCT, 1))) / DC,
             0)                                                            AS DN,      -- DN
         GREATEST(LEAST(NVL(CM_RMN_DAYS, 0), DC + P_FWD_SALES_DAYS) - DC, 0) AS CM_FWD_DAYS,
         BP * NVL(AV, 0)                                                   AS BY_     -- BY
  FROM b2
),
b4 AS (
  SELECT b3.*,
         (CM_FWD_DAYS * NVL(CM_AUTO_PD, 0) * IFF(IS_UPC = 1, 1, NVL(CM_SALES_PCT, 1))
        + (P_FWD_SALES_DAYS - CM_FWD_DAYS) * NVL(NM_AUTO_PD, 0) * IFF(IS_UPC = 1, 1, NVL(NM_SALES_PCT, 1)))
           / P_FWD_SALES_DAYS                                              AS DO_,    -- DO
         IFF(BY_ > 0, IFF(IS_TSIG = 1, 0, BY_ + DC * DN), 0)               AS EH      -- EH  MBQ
  FROM b3
),
b5 AS (
  SELECT b4.*,
         NVL(IFF(EH > 0, EH / NULLIF(BP, 0),
                 NVL(AV, 0) + NVL(AV, 0) / IFF(STR_30D > 0 AND STR_30D <= 30, P_MBQ_NOBGT_STR_DAYS_LO, P_MBQ_NOBGT_STR_DAYS_HI) * DC),
             0)                                                            AS EI,     -- EI  MBQ / fix
         -- C-ART (block 4) inputs
         NVL(CART_STK_Q, 0)                                                AS ER,
         NVL(DISC_TABLE_DISP_Q, 0) + NVL(DISC_TABLE_DISP_Q, 0) / 30 * DC    AS EQ,
         SUM(NVL(CART_STK_Q, 0)) OVER (PARTITION BY RDC_CD, ST_CD, FLR)   AS ES
  FROM b4
),
-- ── Block 4: C-ART carve-out ──────────────────────────────────────────────
b6 AS (
  SELECT b5.*,
         GREATEST(ER - IFF(ES > 0, EQ * ER / ES, 0), 0)                    AS ET,
         NVL(DISC_AREA_PCT, P_DISC_AREA_PCT_DEFAULT)                       AS EV
  FROM b5
),
b7 AS (
  SELECT b6.*,
         IFF(EI > 0, ET / EI, 0)                                           AS EU,
         LEAST(BP * EV, IFF(EI > 0, ET / EI, 0))                           AS EW,     -- ALGO-1
         0                                                                 AS FA      -- ALGO-2: needs the floor C-ART capacity source (all C-ART inputs are 0 today)
  FROM b6
),
b8 AS (
  SELECT b7.*,
         (EW + FA) * IFF(UPPER(NVL(CART_REMOVAL, 'N')) = 'Y', 0, 1)       AS FB      -- FB final C-ART fix
  FROM b7
),
b9 AS (
  SELECT b8.*,
         FLR_FIX - SUM(FB) OVER (PARTITION BY RDC_CD, ST_CD, FLR)          AS FD,     -- FD floor fix after C-ART
         GREATEST(BP - FB, 0)                                              AS FE,     -- FE
         GREATEST(BS - FB, 0)                                              AS FF,     -- FF
         V2RETAIL.AKS_OPS.ALC_ROUND_DH24(
           GREATEST(LEAST(BP * P_AUTO_BLEND_CAP_PCT, GREATEST(BP * P_AUTO_BLEND_BGT_PCT, BS * P_AUTO_BLEND_AUTO_PCT)) - FB, 0),
           IS_GM, MIN_FIX)                                                 AS FR,     -- FR auto blend
  -- ── Block 5: stock-based fix ────────────────────────────────────────────
         IFF(EI > 0, GREATEST(EN / EI, 0), 0)                              AS FH,     -- FH
         GREATEST(EN - EH, 0)                                              AS FI,     -- FI excess stock
         IFF(EI > 0, DO_ * P_FWD_SALES_DAYS / EI, 0)                       AS FK,     -- FK next-15-day sales fix
         CASE WHEN BP <= P_RM_UP1 THEN P_RM_P1 WHEN BP <= P_RM_UP2 THEN P_RM_P2
              WHEN BP <= P_RM_UP3 THEN P_RM_P3 WHEN BP <= P_RM_UP4 THEN P_RM_P4
              ELSE P_RM_P5 END                                             AS RM_STEP
  FROM b8
),
b10 AS (
  SELECT b9.*,
         GREATEST(BP, LEAST(GREATEST(BS, BP + RM_STEP * BP),
                            IFF(SSN = 'OC', BP, P_REV_MAX_HARD_CAP),
                            LEAST(BP + P_REV_MAX_ABS_ADD, IFF(NVL(MAX_FIX, 0) > 0, MAX_FIX, 1)))
                      * IFF(BP > 0, 1, 0))                                 AS FJ      -- FJ revised max
  FROM b9
),
b11 AS (
  SELECT b10.*,
         LEAST(1000,                                                       -- short-cap switch (BK1004) is N
               GREATEST(LEAST(FJ, FH), BP,
                        IFF(FJ > 0, LEAST(BP + FK, FJ),
                            IFF(BP > 0, 0, IFF(SSN = 'S' OR IS_IG = 1, 0, 1))))) AS FL  -- FL
  FROM b10
),
b12 AS (
  SELECT b11.*,
         LEAST(FH, FL)                                                     AS FM,     -- FM
         V2RETAIL.AKS_OPS.ALC_ROUND_DH24(LEAST(FH, FL), IS_GM, MIN_FIX)    AS FN,     -- FN
         GREATEST(BP - FH, 0)                                              AS FT      -- FT short vs budget
  FROM b11
),
b13 AS (
  SELECT b12.*,
         COALESCE(SUM(FT * EI) OVER (PARTITION BY RDC_CD, MAJ_CAT) / NULLIF(SUM(FT) OVER (PARTITION BY RDC_CD, MAJ_CAT), 0),
                  AVG(NULLIF(EI, 0)) OVER (PARTITION BY RDC_CD, MAJ_CAT))  AS FY     -- FY MJ MBQ/fix, weighted by short
  FROM b12
),
b14 AS (
  SELECT b13.*,
         GREATEST(NVL(V2RETAIL.AKS_OPS.XL_ROUND(ED / NULLIF(FY, 0) / 0.125) * 0.125, 0), 0)    AS FZ     -- FZ MSA-supportable fix per MJ
  FROM b13
),
b15 AS (
  SELECT b14.*,
         GREATEST(BP, LEAST(FL, FN + FZ * (IFF(NVL(ST_AREA, 0) >= P_LARGE_STORE_AREA, P_LARGE_STORE_EXTRA_PCT, 0)
                                           + P_MSA_HEADROOM_PCT)))         AS GA,    -- GA ceiling
         LEAST(FN, GREATEST(IFF(P_OLD_ALC_CAP_SWITCH = 'Y', 1, 0) * NVL(OLD_ALC_FIX, 0), FE)) AS GC  -- GC start fix
  FROM b14
)
SELECT b15.*,
       FD - SUM(GC) OVER (PARTITION BY RDC_CD, ST_CD, FLR)                 AS GE,    -- GE floor balance
       SUM(GC) OVER (PARTITION BY RDC_CD, MAJ_CAT)                         AS GF,    -- GF MJ total of GC
       GC                                                                  AS FIX    -- running fix for the passes
FROM b15;

-- ── Persist the pre-step outputs for this run ────────────────────────────
INSERT INTO V2RETAIL.AKS_GOLD.ALC_RESULT (
  RUN_ID, RDC_CD, ST_CD, MAJ_CAT, FLR, ST_STAT, SEG, "DIV", SUB_DIV, SSN, PRIORITY, IS_GM,
  BGT_FIX, AUTO_FIX, CART_FIX, BGT_FIX_AFT_CART, AUTO_FIX_AFT_CART, AUTO_BLEND_FIX,
  ST_STK_Q, DAYS_COVER, SALES_PD, SALES_PD_N15, DISP_Q_PER_FIX, DISP_Q, MBQ, MBQ_PER_FIX, MSA_LEFT_Q_MJ,
  STK_FIX, EXCESS_STK_Q, REV_MAX_FIX, N15_SALES_FIX, MAX_FIX_CAP, STK_FIX_CAPPED, STK_FIX_ROUND,
  SHORT_VS_BGT, MBQ_PER_FIX_MJ, MSA_FIX_MJ, CEILING_FIX, START_FIX,
  FLR_FIX_AFT_CART, FLR_BAL_START, MJ_START_FIX, CREATED_AT
)
SELECT $ALC_RUN, RDC_CD, ST_CD, MAJ_CAT, FLR, ST_STAT, SEG, "DIV", SUB_DIV, SSN, PRIORITY, IS_GM,
       BP, BS, FB, FE, FF, FR,
       EN, DC, DN, DO_, AV, BY_, EH, EI, ED,
       FH, FI, FJ, FK, FL, FM, FN,
       FT, FY, FZ, GA, GC,
       FD, GE, GF, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
FROM T_FIX;
