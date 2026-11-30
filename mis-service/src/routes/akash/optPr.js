'use strict';
/* ============================================================================
   akash/optPr.js — AKASH SIR MODULE : OPT PR module (phase P5)
   ----------------------------------------------------------------------------
   Mounted at /api/aks-opt-pr. Mirrors the 26 OPT PR endpoints inside
   planning-service/src/routes/saleplan.js against Snowflake. saleplan.js and
   ml-engine/app/routes/opt_pr.py are untouched.

   ══════════════════════════════════════════════════════════════════════════
   WHY THIS FILE IS BUILT DIFFERENTLY FROM EVERY OTHER AKASH MODULE
   ══════════════════════════════════════════════════════════════════════════
   Every other module computes in Python. The database only feeds it and stores
   the answer, so changing the database cannot change a number.

   OPT PR computes in T-SQL. Its algorithm IS a 372-line CTE chain
   (OPT_PR_CALC_CTE, saleplan.js:7975-8347) plus a 59-line paged wrapper
   (OPT_PR_PAGED_CTE, saleplan.js:8358-8417), duplicated verbatim into
   ml-engine/app/routes/opt_pr.py. Migrating its database therefore means
   migrating its algorithm — and a translation error here produces plausible
   wrong numbers, not an exception.

   So the T-SQL is NOT retyped here. It is embedded VERBATIM, byte-for-byte, and
   a short list of named rules rewrites it. That has three consequences worth
   the unusual shape:

     1. The review artifact is a rule list you can read in five minutes, not
        372 lines of hand-transcribed SQL you must diff by eye.
     2. `git diff` between this file's T-SQL constant and saleplan.js's is empty,
        so drift is visible.
     3. Every rule declares how many times it must fire. If saleplan.js gains an
        ISNULL or a CEILING, the count changes and this module refuses to load
        with a message naming the rule. A silent partial translation is the exact
        failure mode this whole project exists to avoid, so it is made noisy.

   The full per-construct record, including what was NOT changed and why, is
   docs/AKASH_OPTPR_CTE_TRANSLATION.md (test level L11).

   ══════════════════════════════════════════════════════════════════════════
   THE FOUR THINGS MOST LIKELY TO BREAK, AND WHERE THEY ARE HANDLED
   ══════════════════════════════════════════════════════════════════════════
   * ZONE-BEFORE-PAGE.  The tiered allocation divides a zone pool by
     SUM(...) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR).
     OPT_PR_PAGED_CTE deliberately expands to the WHOLE zone before paging so
     that window sees every store, then filters back to the page's keys at the
     end. Lose that and totals change with page size — and only someone paging
     would ever notice. Preserved verbatim; proved by the paged-vs-unpaged
     assertion in GET /opt-pr-parity.
   * THE 25% FALLBACK.  When OPT_PR_GRT_CONS_PCT has no row for the zone/month,
     CONS_PCT falls back to optPrConfig.grtConsPctDefault. COALESCE, not a join
     default. In production that fallback is taken for EVERY row: the table
     holds only FY 2027-28 months while DISP/SALE hold only FY 2026-27.
     STAGE 1 ONLY. Stage 2 GRT CONS % moved off this table onto the Transfer-In
     (Monthly) "GRT Contribution %" upload, keyed SEASON x MONTH -- see co_grtpct
     and db-scripts/289. This paragraph still describes the verbatim CTE below.
   * CEILING DOES NOT EXIST IN SNOWFLAKE.  Only CEIL. Nine occurrences. This is
     a compile error rather than a wrong number, but only if you look.
   * COLLATION.  SQL Server runs SQL_Latin1_General_CP1_CI_AS: 'jeans' = 'JEANS'
     and 'JEANS ' = 'JEANS' are both TRUE. Snowflake compares bytes. The FULL
     OUTER JOIN and all five lookup joins are only equivalent because aksPromote
     TRIMs and UPPERs the join keys on write. See the note on that in
     aksRegistry.optpr.js — with the keys aksPromote currently declares it does
     NOT, which would silently split matched rows apart.
   ============================================================================ */

const express = require('express');
const multer  = require('multer');
const router  = express.Router();

const sf      = require('../../db/snowflake');
const optpr   = require('../../db/aksRegistry.optpr');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { OPT_PR_CONFIG, OPT_PR_COLUMN_DEFS } = require('../../config/akash/optPrConfig');
const { registerReset } = require('./aksReset');
const { minQtyMajCatSummary } = require('../../utils/minQtyAdjust');
const { CO_OPT_PR_VIEWS, CO_OPT_PR_COLUMNS, CO_OPT_PR_GROUPS } =
  require('../../config/akash/coOptPrConfig');

// One coarse permission, mirroring the live module's opt_pr:view (db-scripts/204).
const PERM = 'aks_opt_pr:view';

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// The CTE is a 28-CTE chain over 8.3 M + 6.0 M rows. It does not belong on the
// XS warehouse that serves dropdowns.
const CALC_WH = process.env.AKS_SF_OPTPR_WAREHOUSE || 'AKS_WH_L';

/* ============================================================================
   PART 1 — THE VERBATIM T-SQL
   ----------------------------------------------------------------------------
   Copied byte-for-byte from saleplan.js. The two ${OPT_PR_CONFIG...}
   interpolations are kept as interpolations, not frozen to 25 and 1, because
   optPrConfig.js is the single source of truth for those constants and the whole
   point of that file is that changing a value there updates the SQL.

   DO NOT "tidy" anything below. Not the alignment, not the comments, not the
   redundant CASE nesting in s3. The value of this block is that it is identical
   to the original, and scripts/…/verify_verbatim asserts exactly that.
   ========================================================================== */
const OPT_PR_CALC_CTE_TSQL = `
  WITH base AS (
    SELECT
      COALESCE(d.ST_CD, s.ST_CD)           AS ST_CD,
      COALESCE(d.RDC_CD, s.RDC_CD)         AS RDC_CD,
      COALESCE(d.MAJCAT, s.MAJCAT)          AS MAJ_CAT,
      COALESCE(d.RNG_SEG, s.RNG_SEG)        AS RNG_SEG,
      COALESCE(d.MONTH_YEAR, s.MONTH_YEAR)  AS MONTH_YEAR,
      ISNULL(d.DISP_VALUE, 0)               AS DISP_VALUE,
      ISNULL(s.SALE_QTY, 0)                 AS SALE_QTY
    FROM (
      SELECT ST_CD, RDC_CD, MAJCAT, RNG_SEG, MONTH_YEAR, DISP_VALUE
      FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK)
      WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
        AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
        AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
        AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
        AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
    ) d
    FULL OUTER JOIN (
      SELECT ST_CD, RDC_CD, MAJCAT, RNG_SEG, MONTH_YEAR, SALE_QTY
      FROM dbo.OPT_PR_STORE_MONTH_SALE WITH (NOLOCK)
      WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
        AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
        AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
        AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
        AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
    ) s
    ON d.ST_CD=s.ST_CD AND d.MAJCAT=s.MAJCAT AND d.RNG_SEG=s.RNG_SEG AND d.MONTH_YEAR=s.MONTH_YEAR
  ),
  lkp AS (
    SELECT
      b.ST_CD, b.RDC_CD, b.MAJ_CAT, b.RNG_SEG, b.MONTH_YEAR,
      b.DISP_VALUE, b.SALE_QTY,
      ISNULL(k.STK_Q,    0)       AS ST_STK_Q,
      -- CONS_PCT: DB stores decimal fraction (0.35 = 35%); ×100 → integer % for /100 formula below
      ISNULL(g.CONS_PCT * 100.0, ${OPT_PR_CONFIG.grtConsPctDefault}) AS CONS_PCT,
      -- DISP_CONS_PCT: display consumption multiplier; 1.0 when no zone/month row uploaded
      ISNULL(dcp.DISP_CONS_PCT, ${OPT_PR_CONFIG.dispConsPct}) AS DISP_CONS_PCT,
      -- DC+GRT stock: prefer monthly snapshot over static when available
      ISNULL(dm.DC_STK_Q,  ISNULL(dc.DC_STK_Q,  0)) AS DC_STK_Q,
      ISNULL(dm.GRT_STK_Q, ISNULL(dc.GRT_STK_Q, 0)) AS GRT_STK_Q,
      ISNULL(a.OPT_DISP_Q, 0)     AS OPT_DENSITY
    FROM base b
    LEFT JOIN dbo.OPT_PR_RDC_GRT_MAP    m   WITH (NOLOCK) ON m.RDC_CD  =b.RDC_CD
    LEFT JOIN dbo.OPT_PR_ST_STK         k   WITH (NOLOCK) ON k.ST_CD   =b.ST_CD  AND k.MAJ_CAT=b.MAJ_CAT AND k.RNG_SEG=b.RNG_SEG
    LEFT JOIN dbo.OPT_PR_GRT_CONS_PCT   g   WITH (NOLOCK) ON g.GRT_CD  =m.GRT_CD AND g.MAJ_CAT=b.MAJ_CAT AND g.RNG_SEG=b.RNG_SEG AND g.MONTH_YEAR=b.MONTH_YEAR
    LEFT JOIN dbo.OPT_PR_DISP_CONS_PCT  dcp WITH (NOLOCK) ON dcp.GRT_CD=m.GRT_CD AND dcp.MAJ_CAT=b.MAJ_CAT AND dcp.RNG_SEG=b.RNG_SEG AND dcp.MONTH_YEAR=b.MONTH_YEAR
    LEFT JOIN dbo.OPT_PR_DC_GRT_MONTHLY dm  WITH (NOLOCK) ON dm.GRT_CD =m.GRT_CD AND dm.MAJ_CAT=b.MAJ_CAT AND dm.RNG_SEG=b.RNG_SEG AND dm.MONTH_YEAR=b.MONTH_YEAR
    LEFT JOIN dbo.OPT_PR_DC_GRT_STK     dc  WITH (NOLOCK) ON dc.GRT_CD =m.GRT_CD AND dc.MAJ_CAT=b.MAJ_CAT AND dc.RNG_SEG=b.RNG_SEG
    LEFT JOIN dbo.OPT_PR_ACC_DENSITY    a   WITH (NOLOCK) ON a.ST_CD   =b.ST_CD  AND a.MAJ_CAT=b.MAJ_CAT
  ),
  -- Step 1: OPT_CNT = ROUND(BGT_DISP×100 / OPT_DENSITY, 0)
  s1 AS (
    SELECT *,
      CASE WHEN OPT_DENSITY > 0
           THEN ROUND(CAST(DISP_VALUE AS FLOAT) * 100.0 / OPT_DENSITY, 0)
           ELSE NULL END AS OPT_CNT
    FROM lkp
  ),
  -- Step 2: Revised display scaled by DISP_CONS_PCT; OPT_MBQ per option
  s2 AS (
    SELECT *,
      CASE WHEN OPT_CNT IS NOT NULL AND OPT_DENSITY > 0
           THEN OPT_CNT * OPT_DENSITY * DISP_CONS_PCT
           ELSE CAST(DISP_VALUE AS FLOAT) * 100.0 END   AS REV_BGT_DISP_Q,
      CASE WHEN OPT_CNT > 0 AND OPT_DENSITY > 0
           THEN OPT_DENSITY * DISP_CONS_PCT + CAST(SALE_QTY AS FLOAT) * 100.0 / OPT_CNT
           ELSE 1.0 END                                  AS OPT_MBQ
    FROM s1
  ),
  -- Step 3: ST_MBQ = REV_DISP + SALE (gated: 0 when no display)
  s3 AS (
    SELECT *,
      CASE WHEN REV_BGT_DISP_Q > 0
           THEN CASE WHEN REV_BGT_DISP_Q + CAST(SALE_QTY AS FLOAT) * 100.0 > 0
                     THEN REV_BGT_DISP_Q + CAST(SALE_QTY AS FLOAT) * 100.0
                     ELSE 0.0 END
           ELSE 0.0 END AS ST_MBQ
    FROM s2
  ),
  -- Step 4: TR_IN_Q = MAX(0, ST_MBQ - store opening stock)
  --         ALGO_TAG_STK = MIN(opening stock, MBQ) — portion of opening stock covering the plan
  s4 AS (
    SELECT *,
      CASE WHEN ST_MBQ - CAST(ST_STK_Q AS FLOAT) * 100.0 > 0
           THEN ST_MBQ - CAST(ST_STK_Q AS FLOAT) * 100.0
           ELSE 0.0 END AS TR_IN_Q,
      CASE WHEN CAST(ST_STK_Q AS FLOAT) * 100.0 < ST_MBQ
           THEN CAST(ST_STK_Q AS FLOAT) * 100.0
           ELSE ST_MBQ END AS ALGO_TAG_STK
    FROM s3
  ),
  -- Step 5: GRT pool (CONS_PCT% of GRT stock) and per-store GRT cap
  --   GRT_POOL      : zone-level allocatable GRT stock
  --   GRT_TR_IN_CAP : max this store can receive from GRT = TR_IN × CONS_PCT%
  --                   (Excel uses a per-store GRT%; we use CONS_PCT as the closest proxy)
  gpool AS (
    SELECT *,
      CAST(GRT_STK_Q AS FLOAT) * CONS_PCT / 100.0 AS GRT_POOL,
      CASE WHEN OPT_MBQ > 0
           THEN ROUND(TR_IN_Q * CONS_PCT / 100.0 / OPT_MBQ, 0) * OPT_MBQ
           ELSE TR_IN_Q * CONS_PCT / 100.0 END AS GRT_TR_IN_CAP
    FROM s4
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- GRT TIER 35%
  -- Fill each store from GRT up to 35% of MBQ (beyond what opening stock covers).
  -- Per-store req = MIN(GRT cap, gap to 35% of MBQ).
  -- Proportional share of pool; CEILING to nearest OPT_MBQ multiple.
  -- Skip if req < OPT_MBQ × 0.75 (too small to justify a lot).
  -- ═══════════════════════════════════════════════════════════════════
  g35 AS (
    SELECT *,
      -- per-store req for tier 35%
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.35 > ALGO_TAG_STK
           THEN ROUND(CASE WHEN ST_MBQ * 0.35 - ALGO_TAG_STK < GRT_TR_IN_CAP
                           THEN ST_MBQ * 0.35 - ALGO_TAG_STK
                           ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS GRT_35_REQ,
      -- zone total req for tier 35%
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.35 > ALGO_TAG_STK
               THEN ROUND(CASE WHEN ST_MBQ * 0.35 - ALGO_TAG_STK < GRT_TR_IN_CAP
                               THEN ST_MBQ * 0.35 - ALGO_TAG_STK
                               ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_GRT_35_REQ
    FROM gpool
  ),
  g35a AS (
    SELECT *,
      CASE WHEN GRT_35_REQ < OPT_MBQ * 0.75 OR ZONE_GRT_35_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN GRT_POOL <= ZONE_GRT_35_REQ
                             THEN GRT_POOL * GRT_35_REQ / ZONE_GRT_35_REQ
                             ELSE GRT_35_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS GRT_35_ALLOC
    FROM g35
  ),
  -- remaining GRT pool after tier 35 allocations
  g35r AS (
    SELECT *,
      CASE WHEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS GRT_RMN_35
    FROM g35a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- GRT TIER 50%  (incremental: fills the gap from 35% to 50% of MBQ)
  -- ═══════════════════════════════════════════════════════════════════
  g50 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.50 > ALGO_TAG_STK + GRT_35_ALLOC
           THEN ROUND(CASE WHEN ST_MBQ * 0.50 - ALGO_TAG_STK - GRT_35_ALLOC < GRT_TR_IN_CAP
                           THEN ST_MBQ * 0.50 - ALGO_TAG_STK - GRT_35_ALLOC
                           ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS GRT_50_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.50 > ALGO_TAG_STK + GRT_35_ALLOC
               THEN ROUND(CASE WHEN ST_MBQ * 0.50 - ALGO_TAG_STK - GRT_35_ALLOC < GRT_TR_IN_CAP
                               THEN ST_MBQ * 0.50 - ALGO_TAG_STK - GRT_35_ALLOC
                               ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_GRT_50_REQ
    FROM g35r
  ),
  g50a AS (
    SELECT *,
      CASE WHEN GRT_50_REQ < OPT_MBQ * 0.75 OR ZONE_GRT_50_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN GRT_RMN_35 <= ZONE_GRT_50_REQ
                             THEN GRT_RMN_35 * GRT_50_REQ / ZONE_GRT_50_REQ
                             ELSE GRT_50_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS GRT_50_ALLOC
    FROM g50
  ),
  g50r AS (
    SELECT *,
      CASE WHEN GRT_RMN_35 - SUM(GRT_50_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN GRT_RMN_35 - SUM(GRT_50_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS GRT_RMN_50
    FROM g50a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- GRT TIER 75%  (incremental: fills the gap from 50% to 75% of MBQ)
  -- ═══════════════════════════════════════════════════════════════════
  g75 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.75 > ALGO_TAG_STK + GRT_35_ALLOC + GRT_50_ALLOC
           THEN ROUND(CASE WHEN ST_MBQ * 0.75 - ALGO_TAG_STK - GRT_35_ALLOC - GRT_50_ALLOC < GRT_TR_IN_CAP
                           THEN ST_MBQ * 0.75 - ALGO_TAG_STK - GRT_35_ALLOC - GRT_50_ALLOC
                           ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS GRT_75_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.75 > ALGO_TAG_STK + GRT_35_ALLOC + GRT_50_ALLOC
               THEN ROUND(CASE WHEN ST_MBQ * 0.75 - ALGO_TAG_STK - GRT_35_ALLOC - GRT_50_ALLOC < GRT_TR_IN_CAP
                               THEN ST_MBQ * 0.75 - ALGO_TAG_STK - GRT_35_ALLOC - GRT_50_ALLOC
                               ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_GRT_75_REQ
    FROM g50r
  ),
  g75a AS (
    SELECT *,
      CASE WHEN GRT_75_REQ < OPT_MBQ * 0.75 OR ZONE_GRT_75_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN GRT_RMN_50 <= ZONE_GRT_75_REQ
                             THEN GRT_RMN_50 * GRT_75_REQ / ZONE_GRT_75_REQ
                             ELSE GRT_75_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS GRT_75_ALLOC
    FROM g75
  ),
  -- GRT tier 100% is disabled (×0) in Excel — skipped here.
  -- Total GRT allocation; revised stock after GRT fills in.
  gsum AS (
    SELECT *,
      GRT_35_ALLOC + GRT_50_ALLOC + GRT_75_ALLOC          AS TTL_GRT_ALLOC,
      ALGO_TAG_STK + GRT_35_ALLOC + GRT_50_ALLOC + GRT_75_ALLOC AS REV_STK_GRT
    FROM g75a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- DC TIER 35%
  -- DC fills from the revised stock position after GRT allocation.
  -- No per-store DC cap (Excel uses DC opening stock as the shared pool only).
  -- ═══════════════════════════════════════════════════════════════════
  d35 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.35 > REV_STK_GRT
           THEN ROUND((ST_MBQ * 0.35 - REV_STK_GRT) / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS DC_35_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.35 > REV_STK_GRT
               THEN ROUND((ST_MBQ * 0.35 - REV_STK_GRT) / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_DC_35_REQ
    FROM gsum
  ),
  d35a AS (
    SELECT *,
      CASE WHEN DC_35_REQ < OPT_MBQ * 0.75 OR ZONE_DC_35_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN CAST(DC_STK_Q AS FLOAT) <= ZONE_DC_35_REQ
                             THEN CAST(DC_STK_Q AS FLOAT) * DC_35_REQ / ZONE_DC_35_REQ
                             ELSE DC_35_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS DC_35_ALLOC
    FROM d35
  ),
  d35r AS (
    SELECT *,
      CASE WHEN CAST(DC_STK_Q AS FLOAT) - SUM(DC_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN CAST(DC_STK_Q AS FLOAT) - SUM(DC_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS DC_RMN_35
    FROM d35a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- DC TIER 50%  (incremental: fills the gap from 35% to 50% of MBQ)
  -- ═══════════════════════════════════════════════════════════════════
  d50 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.50 > REV_STK_GRT + DC_35_ALLOC
           THEN ROUND((ST_MBQ * 0.50 - REV_STK_GRT - DC_35_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS DC_50_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.50 > REV_STK_GRT + DC_35_ALLOC
               THEN ROUND((ST_MBQ * 0.50 - REV_STK_GRT - DC_35_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_DC_50_REQ
    FROM d35r
  ),
  d50a AS (
    SELECT *,
      CASE WHEN DC_50_REQ < OPT_MBQ * 0.75 OR ZONE_DC_50_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN DC_RMN_35 <= ZONE_DC_50_REQ
                             THEN DC_RMN_35 * DC_50_REQ / ZONE_DC_50_REQ
                             ELSE DC_50_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS DC_50_ALLOC
    FROM d50
  ),
  d50r AS (
    SELECT *,
      CASE WHEN DC_RMN_35 - SUM(DC_50_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN DC_RMN_35 - SUM(DC_50_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS DC_RMN_50
    FROM d50a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- DC TIER 75%  (incremental: fills the gap from 50% to 75% of MBQ)
  -- ═══════════════════════════════════════════════════════════════════
  d75 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.75 > REV_STK_GRT + DC_35_ALLOC + DC_50_ALLOC
           THEN ROUND((ST_MBQ * 0.75 - REV_STK_GRT - DC_35_ALLOC - DC_50_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS DC_75_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.75 > REV_STK_GRT + DC_35_ALLOC + DC_50_ALLOC
               THEN ROUND((ST_MBQ * 0.75 - REV_STK_GRT - DC_35_ALLOC - DC_50_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_DC_75_REQ
    FROM d50r
  ),
  d75a AS (
    SELECT *,
      CASE WHEN DC_75_REQ < OPT_MBQ * 0.75 OR ZONE_DC_75_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN DC_RMN_50 <= ZONE_DC_75_REQ
                             THEN DC_RMN_50 * DC_75_REQ / ZONE_DC_75_REQ
                             ELSE DC_75_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS DC_75_ALLOC
    FROM d75
  ),
  d75r AS (
    SELECT *,
      CASE WHEN DC_RMN_50 - SUM(DC_75_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN DC_RMN_50 - SUM(DC_75_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS DC_RMN_75
    FROM d75a
  ),
  -- ═══════════════════════════════════════════════════════════════════
  -- DC TIER 100%  (fills any remaining gap to 100% of MBQ)
  -- Note: GRT tier 100% is disabled (×0) in Excel; DC tier 100% is active.
  -- ═══════════════════════════════════════════════════════════════════
  d100 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0
             AND ST_MBQ > REV_STK_GRT + DC_35_ALLOC + DC_50_ALLOC + DC_75_ALLOC
           THEN ROUND((ST_MBQ - REV_STK_GRT - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS DC_100_REQ,
      SUM(CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0
                 AND ST_MBQ > REV_STK_GRT + DC_35_ALLOC + DC_50_ALLOC + DC_75_ALLOC
               THEN ROUND((ST_MBQ - REV_STK_GRT - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC) / OPT_MBQ, 0) * OPT_MBQ
               ELSE 0.0 END)
        OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) AS ZONE_DC_100_REQ
    FROM d75r
  ),
  d100a AS (
    SELECT *,
      CASE WHEN DC_100_REQ < OPT_MBQ * 0.75 OR ZONE_DC_100_REQ <= 0 THEN 0.0
           WHEN OPT_MBQ > 0
           THEN CEILING(CASE WHEN DC_RMN_75 <= ZONE_DC_100_REQ
                             THEN DC_RMN_75 * DC_100_REQ / ZONE_DC_100_REQ
                             ELSE DC_100_REQ END / OPT_MBQ) * OPT_MBQ
           ELSE 0.0 END AS DC_100_ALLOC
    FROM d100
  ),
  -- Final: OPT_PR_QTY = CEILING(MAX(0, MBQ - total covered stock), OPT_MBQ)
  -- where covered = opening stock + GRT allocs + DC allocs
  calc AS (
    SELECT
      ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
      DISP_VALUE, SALE_QTY,
      OPT_DENSITY,
      ISNULL(OPT_CNT, 0)                                              AS OPT_CNT,
      REV_BGT_DISP_Q,
      ST_MBQ,
      OPT_MBQ,
      ST_STK_Q,
      CONS_PCT                                                         AS GRT_CONS_PCT,
      DISP_CONS_PCT,
      DC_STK_Q,
      GRT_STK_Q,
      DC_STK_Q + GRT_STK_Q                                            AS DC_GRT_STK_Q,
      TR_IN_Q,
      TTL_GRT_ALLOC                                                    AS GRT_ALLOC_Q,
      DC_35_ALLOC + DC_50_ALLOC + DC_75_ALLOC + DC_100_ALLOC          AS DC_ALLOC_Q,
      CASE WHEN ST_MBQ - REV_STK_GRT
                - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC > 0
           THEN CASE WHEN OPT_MBQ > 0
                     THEN CEILING(CAST(
                       ST_MBQ - REV_STK_GRT
                       - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC
                       AS FLOAT) / OPT_MBQ) * OPT_MBQ
                     ELSE ST_MBQ - REV_STK_GRT
                          - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC END
           ELSE 0.0 END                                                AS OPT_PR_QTY
    FROM d100a
  )
`;

/* OPT_PR_PAGED_CTE — the paginate-first variant. Note the .slice(): the paged
   version replaces only the `base` CTE and then splices in everything from
   `lkp` onward from the calc CTE, so the 28 downstream CTEs exist in ONE place.
   That splice is reproduced exactly, including the index string. */
const OPT_PR_PAGED_CTE_TSQL = `
  WITH keys AS (
    SELECT ST_CD, MAJCAT AS MAJ_CAT, RNG_SEG, MONTH_YEAR
    FROM (
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR
        FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK)
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
      UNION
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR
        FROM dbo.OPT_PR_STORE_MONTH_SALE WITH (NOLOCK)
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
    ) x
    ORDER BY ST_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
    OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY
  ),
  -- Resolve RDC_CD for each paginated key (needed to identify the full zone)
  keys_rdc AS (
    SELECT k.ST_CD, k.MAJ_CAT, k.RNG_SEG, k.MONTH_YEAR,
           COALESCE(d.RDC_CD, s.RDC_CD) AS RDC_CD
    FROM keys k
    LEFT JOIN dbo.OPT_PR_STORE_MONTH_DISP d WITH (NOLOCK)
      ON d.ST_CD=k.ST_CD AND d.MAJCAT=k.MAJ_CAT AND d.RNG_SEG=k.RNG_SEG AND d.MONTH_YEAR=k.MONTH_YEAR
    LEFT JOIN dbo.OPT_PR_STORE_MONTH_SALE s WITH (NOLOCK)
      ON s.ST_CD=k.ST_CD AND s.MAJCAT=k.MAJ_CAT AND s.RNG_SEG=k.RNG_SEG AND s.MONTH_YEAR=k.MONTH_YEAR
  ),
  base AS (
    -- ALL stores in every (RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) zone touched by paginated keys.
    -- SUM() OVER (PARTITION BY RDC_CD, ...) in tier CTEs now sees the complete zone pool
    -- → same alloc ratios as full export, not an artefact of which @limit rows happened to land here.
    SELECT
      COALESCE(d.ST_CD, s.ST_CD)           AS ST_CD,
      COALESCE(d.RDC_CD, s.RDC_CD)         AS RDC_CD,
      COALESCE(d.MAJCAT, s.MAJCAT)          AS MAJ_CAT,
      COALESCE(d.RNG_SEG, s.RNG_SEG)        AS RNG_SEG,
      COALESCE(d.MONTH_YEAR, s.MONTH_YEAR)  AS MONTH_YEAR,
      ISNULL(d.DISP_VALUE, 0)               AS DISP_VALUE,
      ISNULL(s.SALE_QTY,   0)               AS SALE_QTY
    FROM (
      SELECT DISTINCT dz.ST_CD, dz.RDC_CD, dz.MAJCAT, dz.RNG_SEG, dz.MONTH_YEAR
      FROM dbo.OPT_PR_STORE_MONTH_DISP dz WITH (NOLOCK)
      JOIN keys_rdc k ON k.RDC_CD=dz.RDC_CD AND k.MAJ_CAT=dz.MAJCAT AND k.RNG_SEG=dz.RNG_SEG AND k.MONTH_YEAR=dz.MONTH_YEAR
      UNION
      SELECT DISTINCT sz.ST_CD, sz.RDC_CD, sz.MAJCAT, sz.RNG_SEG, sz.MONTH_YEAR
      FROM dbo.OPT_PR_STORE_MONTH_SALE sz WITH (NOLOCK)
      JOIN keys_rdc k ON k.RDC_CD=sz.RDC_CD AND k.MAJ_CAT=sz.MAJCAT AND k.RNG_SEG=sz.RNG_SEG AND k.MONTH_YEAR=sz.MONTH_YEAR
    ) zm
    LEFT JOIN dbo.OPT_PR_STORE_MONTH_DISP d WITH (NOLOCK)
      ON d.ST_CD=zm.ST_CD AND d.MAJCAT=zm.MAJCAT AND d.RNG_SEG=zm.RNG_SEG AND d.MONTH_YEAR=zm.MONTH_YEAR
    LEFT JOIN dbo.OPT_PR_STORE_MONTH_SALE s WITH (NOLOCK)
      ON s.ST_CD=zm.ST_CD AND s.MAJCAT=zm.MAJCAT AND s.RNG_SEG=zm.RNG_SEG AND s.MONTH_YEAR=zm.MONTH_YEAR
  )${OPT_PR_CALC_CTE_TSQL.slice(OPT_PR_CALC_CTE_TSQL.indexOf(',\n  lkp AS'))}
`;

/* ============================================================================
   PART 2 — THE TRANSLATION RULES
   ----------------------------------------------------------------------------
   Applied in order. Each rule carries:
     id      stable identifier, cited in the translation document
     what    the T-SQL construct
     to      the Snowflake construct, or null when the construct needs NO change
     why     one line of justification — this is the review
     find    the regex that locates it (global)
     expect  { calc, paged } exact occurrence counts. A mismatch throws at
             require time. Rules with to === null are counted, not rewritten:
             they are the "verified compatible" list, and counting them means a
             newly introduced ROUND or FULL OUTER JOIN cannot slip in unreviewed.

   Everything not listed here is untouched. That is the claim the document makes
   and this array is what backs it.
   ========================================================================== */
const RULES = [
  {
    id: 'R1', what: 'WITH (NOLOCK)', to: '(removed)',
    why: 'A table hint with no Snowflake equivalent and nothing to translate to: '
       + 'Snowflake is snapshot-isolated, readers never take locks, so the hint '
       + 'is already the behaviour. Removing it cannot change a result.',
    find: /[ \t]*WITH \(NOLOCK\)/g, replace: '',
    expect: { calc: 9, paged: 15 },
  },
  {
    id: 'R2', what: 'dbo.<table>', to: 'V2RETAIL.AKS_SILVER.SLV_OPT_PR_<table>',
    why: 'The only schema-level change. An EXPLICIT map from '
       + 'aksRegistry.optpr.OPT_PR_TABLE_MAP, not a prefix rewrite, because the '
       + 'Silver names are abbreviated (OPT_PR_STORE_MONTH_DISP -> '
       + 'SLV_OPT_PR_ST_MTH_DISP) and a prefix rule would leave an unmapped '
       + 'table silently pointing at dbo.',
    find: /\bdbo\.([A-Za-z0-9_]+)/g,
    replace: (m, name) => {
      const fq = optpr.OPT_PR_TABLE_MAP[`dbo.${name}`];
      if (!fq) {
        throw new Error(
          `[aks-opt-pr] R2: the CTE references dbo.${name}, which has no entry in ` +
          `aksRegistry.optpr.OPT_PR_TABLE_MAP. Add the table to OPT_PR_TABLES (with its ` +
          `real key, read from INFORMATION_SCHEMA) rather than guessing a target name.`);
      }
      return fq;
    },
    expect: { calc: 9, paged: 15 },
  },
  {
    id: 'R3', what: 'ISNULL(a, b)', to: 'COALESCE(a, b)',
    why: 'Snowflake has no ISNULL. COALESCE is equivalent for two arguments. '
       + 'The one semantic difference — T-SQL ISNULL returns the type of arg1 '
       + 'while COALESCE returns the highest-precedence type — cannot bite here: '
       + 'checked all 11 call sites, every one pairs a column with a numeric '
       + 'literal of lower or equal precedence (FLOAT/NUMBER with an integer), '
       + 'so both engines produce the column type.',
    find: /\bISNULL\(/g, replace: 'COALESCE(',
    expect: { calc: 11, paged: 11 },
  },
  {
    id: 'R4', what: 'CEILING(x)', to: 'CEIL(x)',
    why: 'Snowflake has NO function called CEILING — verified against the '
       + 'account, it is a compile error ("Unknown function CEILING"). CEIL is '
       + 'numerically identical to T-SQL CEILING, negatives included: tested '
       + '-0.5 -> 0, -1.5 -> -1, -2.5 -> -2 on both engines.',
    find: /\bCEILING\(/g, replace: 'CEIL(',
    expect: { calc: 9, paged: 9 },
  },

  /* ── Verified compatible: counted, never rewritten ──────────────────────── */
  {
    id: 'N1', what: 'ROUND(x, 0)', to: null,
    why: 'Both engines round half AWAY FROM ZERO, not half-to-even. Swept '
       + '10^k + 0.5 for k = 0..15 on both: identical for k <= 14 '
       + '(100000000000000.5 -> 100000000000001 on both). They diverge only at '
       + 'k = 15, i.e. above 1e15, where a double can no longer represent the '
       + '.5; the largest OPT PR quantity is ~1e7, so the divergence is '
       + 'unreachable. Also checked -0.5 -> -1, 2.675 -> 3, '
       + '0.49999999999999994 -> 0 on both.',
    find: /\bROUND\(/g, expect: { calc: 17, paged: 17 },
  },
  {
    id: 'N2', what: 'CAST(x AS FLOAT)', to: null,
    why: 'Snowflake FLOAT is IEEE-754 double, same as T-SQL FLOAT(53). Every '
       + 'downstream expression in the chain is therefore double arithmetic on '
       + 'both engines, which is what makes bit-for-bit parity achievable at all.',
    find: /\bCAST\([^)]*AS FLOAT\)/g, expect: { calc: 15, paged: 15 },
  },
  {
    id: 'N3', what: 'FULL OUTER JOIN', to: null,
    why: 'Supported unchanged. The NULL-vs-empty-string re-check the plan calls '
       + 'for was done: the four join keys are NOT NULL in the source PK, and a '
       + 'live count found 0 padded and 0 non-uppercase values in DISP, SALE, '
       + 'ST_STK and ACC_DENSITY. So no row that matches on SQL Server fails to '
       + 'match on Snowflake TODAY. That is a property of the current data, not '
       + 'of the SQL — SQL Server would still match \'JEANS \' to \'JEANS\' and '
       + 'Snowflake would not, so the guarantee is aksPromote TRIM+UPPER on the '
       + 'key columns, which is why the wrong registry keys matter.',
    find: /\bFULL OUTER JOIN\b/g, expect: { calc: 1, paged: 0 },
  },
  {
    id: 'N4', what: 'SUM(...) OVER (PARTITION BY ...)', to: null,
    why: 'Identical semantics. This is the tiered zone allocation and it is the '
       + 'reason OPT_PR_PAGED_CTE expands the zone before paging. Counted so a '
       + 'lost or added window function cannot pass review unnoticed.',
    find: /OVER \(PARTITION BY/g, expect: { calc: 17, paged: 18 },
  },
  {
    id: 'N5', what: 'SELECT *, <expr> AS x   inside a CTE chain', to: null,
    why: 'Snowflake allows * followed by additional expressions, so the 25 '
       + '"SELECT *, one more column" steps carry through unchanged and the CTE '
       + 'chain keeps its readable one-step-per-CTE shape. Verified live.',
    find: /SELECT \*/g, expect: { calc: 25, paged: 25 },
  },
  {
    id: 'N6', what: 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY', to: null,
    why: 'Snowflake supports the ANSI OFFSET/FETCH form AND accepts binds in '
       + 'it — tested both. So the paging clause needs no rewrite to LIMIT/'
       + 'OFFSET, and the paged CTE stays byte-identical to the original.',
    find: /OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY/g,
    expect: { calc: 0, paged: 1 },
  },
  {
    id: 'N7', what: '(@p IS NULL OR col = @p)   optional-filter idiom', to: null,
    why: 'Works with a NULL bind on Snowflake — tested against '
       + 'SLV_OPT_PR_RDC_GRT_MAP with both a NULL and a real value. No '
       + 'sargability rewrite is needed either: there is no parameter sniffing '
       + 'to defeat, which is why OPTION(RECOMPILE) simply disappears.',
    find: /@month_year IS NULL/g, expect: { calc: 2, paged: 2 },
  },
];

/**
 * Apply the rules to a T-SQL string.
 *
 * Throws — loudly, at require time — if any rule fires a different number of
 * times than it declares. That is deliberate: a partially applied translation
 * is indistinguishable from a correct one by looking at the output, so the only
 * safe posture is to refuse to run.
 */
function toSnowflake(tsql, label) {
  const applied = [];
  let sql = tsql;
  for (const r of RULES) {
    const found = (sql.match(r.find) || []).length;
    const want  = r.expect[label];
    if (found !== want) {
      throw new Error(
        `[aks-opt-pr] TRANSLATION DRIFT on ${label}: rule ${r.id} (${r.what}) matched ` +
        `${found} time(s) but the reviewed translation expects exactly ${want}. ` +
        `The T-SQL in akash/optPr.js has changed since it was reviewed against ` +
        `docs/AKASH_OPTPR_CTE_TRANSLATION.md. Re-review the rule, update its expect, ` +
        `and re-run the parity check — do NOT relax this assertion. A partially ` +
        `translated algorithm returns plausible wrong numbers, not an error.`);
    }
    if (r.replace !== undefined) sql = sql.replace(r.find, r.replace);
    applied.push({ id: r.id, what: r.what, to: r.to, count: found, rewritten: r.replace !== undefined });
  }
  // Belt and braces: nothing may still point at SQL Server, and no T-SQL-only
  // function may survive. Checked on the OUTPUT, so it catches a rule that was
  // silently reordered as well as one that was removed.
  for (const banned of [/\bdbo\./i, /\bISNULL\(/i, /\bCEILING\(/i, /NOLOCK/i,
                        /\bSTRING_SPLIT\(/i, /OPTION\(RECOMPILE\)/i]) {
    const m = banned.exec(sql);
    if (m) {
      throw new Error(
        `[aks-opt-pr] ${label} still contains T-SQL-only construct "${m[0]}" after ` +
        `translation. The rule that should have removed it did not fire on this text.`);
    }
  }
  return { sql, applied };
}

const CALC  = toSnowflake(OPT_PR_CALC_CTE_TSQL,  'calc');
const PAGED = toSnowflake(OPT_PR_PAGED_CTE_TSQL, 'paged');
const OPT_PR_CALC_CTE  = CALC.sql;
const OPT_PR_PAGED_CTE = PAGED.sql;

/* ── The one rule that is NOT in the CTEs: STRING_SPLIT ─────────────────────
   Every multi-select filter in the CO Option PR engine (co_opt_pr.py, 24
   occurrences) is
       col IN (SELECT value FROM STRING_SPLIT(@list, '|'))
   Snowflake has no STRING_SPLIT. The idiomatic form is ARRAY_CONTAINS over
   SPLIT, which is a scalar predicate rather than a lateral flatten — cheaper
   than SPLIT_TO_TABLE for an IN-list, and it keeps the predicate inline so the
   surrounding (@list IS NULL OR ...) guard still reads the same.
   NULL behaviour matches: a NULL column yields NULL, exactly as T-SQL
   `NULL IN (...)` does, so neither engine returns the row.
   Verified live, including with a NULL bind for @list.
   ------------------------------------------------------------------------- */
function splitListPredicate(col, param) {
  return `(@${param} IS NULL OR ARRAY_CONTAINS(${col}::VARIANT, SPLIT(@${param}, '|')))`;
}

/* ============================================================================
   PART 2b — STAGED EXECUTION
   ----------------------------------------------------------------------------
   THE MONOLITHIC CTE DOES NOT RUN ON SNOWFLAKE. This is not a tuning note; the
   chain never completes at any scope, so this is not optional.

   Measured on an idle account, 414-row scope, SELECT * from each step in turn:

       base .. gpool (7 steps)   1.1 - 2.4 s each
       g35                       4.96 s
       g35a                      7.54 s
       g35r                     22.8  s
       g50                      timeout (> 40 s)

   A doubling per tier — an exponential expression tree. Snowflake INLINES a
   CTE's expressions into its consumer instead of spooling the result, and each
   tier references the previous tier's derived columns two or three times:

       g35r:  CASE WHEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (...) > 0
                   THEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (...)
                   ELSE 0.0 END AS GRT_RMN_35

   Each GRT_35_ALLOC expands to g35a's whole CASE, which expands GRT_35_REQ and
   ZONE_GRT_35_REQ in turn. Seven tiers of that is 2^7 copies of the base
   expression. SQL Server never hits it because it spools the window aggregates.
   `SELECT COUNT(*) FROM calc` returns in ~2 s and hides the problem completely:
   for a COUNT the optimiser prunes almost every derived column, so it does not
   execute the algorithm at all.

   THE FIX IS NOT AN ALGORITHM CHANGE. Each step becomes
       CREATE OR REPLACE TEMPORARY TABLE <px><step> AS <that step's SELECT, verbatim>
   with ONLY the `FROM <previous step>` rewritten to `FROM <px><previous step>`.
   No expression is touched, which is why the parity result still holds:
   docs/AKASH_OPTPR_CTE_TRANSLATION.md section 8.3 was produced this way —
   481,344 cells against the original T-SQL, zero differing.

       monolithic, 414 rows    : timeout at 300 s
       staged,   2,624 rows    : 21.5 - 29.8 s

   Two properties this code must keep:
     * ONE CONNECTION. Snowflake TEMPORARY tables are session-scoped, so the
       CREATEs and the final SELECT have to run on the same connection.
       sf.batch() guarantees that; sf.query() in a loop would not.
     * A UNIQUE PREFIX PER REQUEST. Two users running different filters at the
       same moment would otherwise write each other's intermediate tables. The
       prefix is per-call, not per-module.
   ========================================================================== */

/**
 * Split a `WITH a AS (...), b AS (...)` chain into its named steps.
 * Paren-depth aware, and skips over string literals and -- comments so a
 * parenthesis inside either cannot end a step early.
 */
function splitCte(cte) {
  const start = cte.indexOf('WITH ');
  if (start < 0) throw new Error('[aks-opt-pr] splitCte: no WITH found');
  let p = start + 5;
  const steps = [];
  while (p < cte.length) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/.exec(cte.slice(p));
    if (!m) break;
    let q = p + m[0].length;
    let depth = 1;
    while (q < cte.length && depth > 0) {
      const ch = cte[q];
      if (ch === "'") { q++; while (q < cte.length && cte[q] !== "'") q++; }
      else if (ch === '-' && cte[q + 1] === '-') { while (q < cte.length && cte[q] !== '\n') q++; }
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      q++;
    }
    steps.push({ name: m[1], body: cte.slice(p + m[0].length, q - 1) });
    while (q < cte.length && /[\s,]/.test(cte[q])) q++;
    while (q < cte.length && cte[q] === '-' && cte[q + 1] === '-') {
      while (q < cte.length && cte[q] !== '\n') q++;
      while (q < cte.length && /\s/.test(cte[q])) q++;
    }
    p = q;
  }
  if (!steps.length) throw new Error('[aks-opt-pr] splitCte: parsed 0 steps');
  return steps;
}

/**
 * Build the CREATE TEMPORARY TABLE sequence for a chain.
 * @returns {{stmts:Array, tbl:(name:string)=>string, names:string[]}}
 */
function stagedStatements(cte, prefix, params) {
  const steps = splitCte(cte);
  const tbl = n => `${prefix}${n}`;
  const done = [];
  const stmts = steps.map(s => {
    let body = s.body;
    for (const n of done) {
      body = body.replace(new RegExp(`(FROM|JOIN)\\s+${n}\\b`, 'g'), (_m, kw) => `${kw} ${tbl(n)}`);
    }
    done.push(s.name);
    return { sql: `CREATE OR REPLACE TEMPORARY TABLE ${tbl(s.name)} AS ${body}`, params };
  });
  return { stmts, tbl, names: steps.map(s => s.name) };
}

/**
 * Run a chain step-materialised and return the rows of `tailSelect`.
 *
 * `tailSelect` is written against the CTE names (`FROM calc`, `FROM d100a`,
 * `FROM keys k`, `calc.ST_CD`) exactly as the MSSQL original writes them; the
 * references are rewritten to the temp tables here so the callers stay readable
 * and diffable against saleplan.js.
 */
async function runStaged(cte, tailSelect, params, opts = {}) {
  const prefix = `OP_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_`;
  const { stmts, tbl, names } = stagedStatements(cte, prefix, params);
  const known = new Set(names);
  let tail = tailSelect;
  tail = tail.replace(/\b(FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
    (m, kw, n) => (known.has(n) ? `${kw} ${tbl(n)}` : m));
  for (const n of known) {
    tail = tail.replace(new RegExp(`\\b${n}\\.`, 'g'), `${tbl(n)}.`);
  }
  const res = await sf.batch([...stmts, { sql: tail, params: {} }],
    { warehouse: opts.warehouse || CALC_WH });
  return res[res.length - 1];
}

/**
 * Staged run, delivered row-by-row to `onRow`.
 *
 * KNOWN LIMITATION, stated rather than hidden: this is NOT a true stream. The
 * intermediates are session TEMPORARY tables, so the tail SELECT must run on the
 * same connection as the CREATEs — and sf.stream() takes its own connection from
 * the pool. The rows are therefore fetched by sf.batch() and then handed to
 * onRow one at a time, so the caller's shape is stream-like but the peak memory
 * is one result set.
 *
 * That is acceptable ONLY because exportXlsb() and the save path are both
 * bounded: the 1,000,000-row export guard runs first, and both iterate one month
 * at a time. It is not acceptable for an unbounded read, and this service has
 * been OOM-killed before by holding a wide result in memory — so if a caller
 * ever needs more, the fix is to land the last step in a PERMANENT scratch table
 * in AKS_GOLD and sf.stream() from that, not to raise the guard.
 */
async function streamStaged(cte, tailSelect, params, onRow, opts = {}) {
  const rows = await runStaged(cte, tailSelect, params, opts);
  for (const r of rows) await onRow(r);
  return rows.length;
}

/* ============================================================================
   PART 3 — the SELECTs the CTEs feed
   ----------------------------------------------------------------------------
   Copied from the (now Python-served) handlers in saleplan.js, minus
   OPTION(RECOMPILE) — a SQL Server parameter-sniffing workaround with no
   Snowflake analogue — and with ISNULL -> COALESCE for the same reason as R3.
   ========================================================================== */

// 21 grid columns, from calc. saleplan.js:8477.
const RUN_SELECT = 'SELECT * FROM calc';

// 32-column raw export, from d100a so the tier intermediates are exposed.
// saleplan.js:8702.
const RAW_SELECT = `
    SELECT
      ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
      DISP_VALUE, SALE_QTY,
      OPT_DENSITY, COALESCE(OPT_CNT, 0) AS OPT_CNT,
      REV_BGT_DISP_Q, ST_MBQ, OPT_MBQ,
      ST_STK_Q, CONS_PCT, DISP_CONS_PCT, DC_STK_Q, GRT_STK_Q,
      DC_STK_Q + GRT_STK_Q AS DC_GRT_STK_Q,
      ALGO_TAG_STK, GRT_POOL, GRT_TR_IN_CAP,
      TR_IN_Q,
      GRT_35_ALLOC, GRT_50_ALLOC, GRT_75_ALLOC,
      TTL_GRT_ALLOC AS GRT_ALLOC_Q,
      DC_35_ALLOC, DC_50_ALLOC, DC_75_ALLOC, DC_100_ALLOC,
      DC_35_ALLOC + DC_50_ALLOC + DC_75_ALLOC + DC_100_ALLOC AS DC_ALLOC_Q,
      CASE WHEN ST_MBQ - REV_STK_GRT
                - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC > 0
           THEN CASE WHEN OPT_MBQ > 0
                     THEN CEIL(CAST(
                       ST_MBQ - REV_STK_GRT
                       - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC
                       AS FLOAT) / OPT_MBQ) * OPT_MBQ
                     ELSE ST_MBQ - REV_STK_GRT
                          - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC END
           ELSE 0.0 END AS OPT_PR_QTY
    FROM d100a`;

// The 33 columns written to GLD_OPT_PR_RESULT, in table order.
const RESULT_COLS = [
  'ST_CD', 'RDC_CD', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR',
  'DISP_VALUE', 'SALE_QTY', 'OPT_DENSITY', 'OPT_CNT', 'REV_BGT_DISP_Q',
  'ST_MBQ', 'OPT_MBQ', 'ST_STK_Q', 'CONS_PCT', 'DISP_CONS_PCT',
  'DC_STK_Q', 'GRT_STK_Q', 'DC_GRT_STK_Q', 'ALGO_TAG_STK', 'GRT_POOL',
  'GRT_TR_IN_CAP', 'TR_IN_Q', 'GRT_35_ALLOC', 'GRT_50_ALLOC', 'GRT_75_ALLOC',
  'GRT_ALLOC_Q', 'DC_35_ALLOC', 'DC_50_ALLOC', 'DC_75_ALLOC', 'DC_100_ALLOC',
  'DC_ALLOC_Q', 'OPT_PR_QTY',
];

const SUMMARY_SELECT = `
      SELECT
        MONTH_YEAR,
        COUNT(*)                                    AS ROW_COUNT,
        COUNT(DISTINCT ST_CD)                       AS STORE_COUNT,
        COUNT(CASE WHEN OPT_PR_QTY > 0 THEN 1 END)  AS PR_ROW_COUNT,
        ROUND(SUM(CAST(OPT_PR_QTY  AS FLOAT)), 0)   AS TOTAL_OPT_PR,
        ROUND(SUM(CAST(TR_IN_Q     AS FLOAT)), 0)   AS TOTAL_TR_IN,
        ROUND(SUM(CAST(GRT_ALLOC_Q AS FLOAT)), 0)   AS TOTAL_GRT,
        ROUND(SUM(CAST(DC_ALLOC_Q  AS FLOAT)), 0)   AS TOTAL_DC
      FROM calc
      GROUP BY MONTH_YEAR
      ORDER BY MONTH_YEAR`;

/* ── Filters ────────────────────────────────────────────────────────────────
   parseOptPrFilters is a copy of saleplan.js:7806. The bind names are the ones
   the CTE already uses, so the adapter's @name -> ? rewrite needs nothing extra.
   ------------------------------------------------------------------------- */
function parseOptPrFilters(body = {}) {
  return {
    month_year: (body.month_year || '').trim() || null,
    st_cd:      (body.st_cd      || '').trim() || null,
    maj_cat:    (body.maj_cat    || '').trim() || null,
    rng_seg:    (body.rng_seg    || '').trim() || null,
    rdc_cd:     (body.rdc_cd     || '').trim() || null,
  };
}

const T = optpr.OPT_PR_TABLE_MAP;
const SLV  = n => `${sf.SCHEMA.SILVER}.${n}`;
const GLD  = n => `${sf.SCHEMA.GOLD}.${n}`;
const OPS  = n => `${sf.SCHEMA.OPS}.${n}`;
const G_RESULT     = GLD(optpr.OPT_PR_OUTPUTS.OPT_PR_RESULT.table);
const G_CO_OPTIONS = GLD(optpr.OPT_PR_OUTPUTS.CO_OPT_OPTIONS_RESULT.table);
const G_CO_PR      = GLD(optpr.OPT_PR_OUTPUTS.CO_OPT_PR_RESULT.table);
// Not in OPT_PR_OUTPUTS: added 2026-08-18 (db-scripts/242) after that registry was
// written, so it is named directly rather than invented as a registry entry here.
const G_CO_OPTIONPR = GLD('GLD_CO_OPT_OPTIONPR_RESULT');
/* PREVIOUS RUNS. Storing replaces the rows of the same scope, so each Run used to erase the
   one before it. The rows a store is about to delete are copied here first, and the history
   keeps the last CO_HIST_KEEP runs (by RUN_ID) -- so a previous execution can still be
   opened, pivoted and exported from OPT PR Saved. Same columns as the live tables (created
   LIKE them); nothing reads these except run-id-pinned reads and the sessions list. */
const G_CO_OPTIONS_HIST  = GLD('GLD_CO_OPT_OPTIONS_RESULT_HIST');
const G_CO_OPTIONPR_HIST = GLD('GLD_CO_OPT_OPTIONPR_RESULT_HIST');
const CO_HIST_KEEP = 5;
const O_SAVE_LOG   = OPS('OPT_PR_SAVE_LOG');
const O_CO_LOG     = OPS('CO_OPT_PR_SAVE_LOG');
/* APPROVED MONTHS (db-scripts/457): per level, each MONTH_YEAR points at the Option PR run
   (and its paired Options run) approved for it — the OPT PR Live page reads month by
   month from here. Approving a run takes over every month the run holds; a month already
   approved from another run moves to the new one, exactly as Sale Plan Live does.
   A run is "approved" while it owns at least one month. Created on first use so a missing
   script cannot break a Run; false = unavailable, and every caller then behaves exactly
   as before approvals existed. */
const O_CO_APPROVAL = OPS('CO_OPT_PR_MONTH_APPROVAL');
const PERM_APPROVE  = 'aks_opt_pr:approve';
let _approvalReady = null;
function ensureApprovalTable() {
  if (!_approvalReady) {
    _approvalReady = sf.query(`CREATE TABLE IF NOT EXISTS ${O_CO_APPROVAL} (
        LEVEL_ID VARCHAR(10) NOT NULL, MONTH_YEAR VARCHAR(10) NOT NULL,
        OPTIONPR_RUN_ID NUMBER(18,0) NOT NULL, OPTIONS_RUN_ID NUMBER(18,0),
        NOTE VARCHAR(500), APPROVED_BY VARCHAR(100),
        APPROVED_AT TIMESTAMP_NTZ DEFAULT CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ,
        PRIMARY KEY (LEVEL_ID, MONTH_YEAR))`, {})
      .then(() => true)
      .catch((e) => { console.error('[aks-opt-pr] approval table unavailable:', e.message); _approvalReady = null; return false; });
  }
  return _approvalReady;
}
/* The rows of the APPROVED months only: each month from its own approved run, live or
   history. A derived table with the stored table's own columns, so every reader that takes
   a FROM target (filters, sort, pivot, distinct, summary) works on it unchanged. `which`
   is 'options' or 'optionpr'; L.key is a whitelisted literal. */
async function coLiveSource(L, which) {
  const st = coStorable(L)[which];
  const src = (await histExists(st.hist)) ? coPinnedSource(st.table, st.hist, st.cols) : st.table;
  const runCol = which === 'options' ? 'OPTIONS_RUN_ID' : 'OPTIONPR_RUN_ID';
  return `(SELECT s.* FROM ${src} s
           JOIN (SELECT MONTH_YEAR AS A_MY, ${runCol} AS A_RUN FROM ${O_CO_APPROVAL}
                 WHERE LEVEL_ID = '${L.key}' AND ${runCol} IS NOT NULL) a
             ON a.A_RUN = s.RUN_ID AND a.A_MY = UPPER(s.MONTH_YEAR))`;
}

/* ── Approval JOURNAL (db-scripts/583, 25-Nov-2026) ──────────────────────────
   CO_OPT_PR_MONTH_APPROVAL holds only the current run per level x month; every
   approve / unapprove is also appended here so the Approval history drawer can say
   which run a month came from before and who changed it. A journal failure is
   logged and never fails the approval itself. */
const O_CO_APPR_LOG = OPS('CO_OPT_PR_APPROVAL_LOG');
let _apprLogReady = null;
const ensureApprLog = () => (_apprLogReady = _apprLogReady || sf.query(`CREATE TABLE IF NOT EXISTS ${O_CO_APPR_LOG} (
    ACTION VARCHAR(20) NOT NULL, LEVEL_ID VARCHAR(10) NOT NULL, MONTH_YEAR VARCHAR(10) NOT NULL,
    RUN_ID NUMBER(18,0), PREV_RUN_ID NUMBER(18,0), OPTIONS_RUN_ID NUMBER(18,0),
    NOTE VARCHAR(500), BY_USER VARCHAR(100), AT TIMESTAMP_NTZ)`, {})
  .then(() => true).catch((e) => { _apprLogReady = null; console.error('[aks-opt-pr] approval journal unavailable:', e.message); return false; }));
/* rows: [{ month, run, prev, opt }] */
async function journalCoApproval({ action, level, rows, note = null, by }) {
  try {
    if (!rows.length || !(await ensureApprLog())) return;
    const b = { act: action, lv: level, note, by };
    const vals = rows.map((r, i) => {
      Object.assign(b, { [`m${i}`]: r.month, [`r${i}`]: r.run ?? null, [`p${i}`]: r.prev ?? null, [`o${i}`]: r.opt ?? null });
      return `(@m${i}, @r${i}::NUMBER(18,0), @p${i}::NUMBER(18,0), @o${i}::NUMBER(18,0))`;
    }).join(', ');
    await sf.query(`INSERT INTO ${O_CO_APPR_LOG} (ACTION, LEVEL_ID, MONTH_YEAR, RUN_ID, PREV_RUN_ID, OPTIONS_RUN_ID, NOTE, BY_USER, AT)
      SELECT @act, @lv, COLUMN1, COLUMN2, COLUMN3, COLUMN4, @note, @by,
             CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ FROM VALUES ${vals}`, b);
  } catch (e) { console.error('[aks-opt-pr] approval journal write failed:', e.message); }
}

const newId = () => require('crypto').randomUUID().replace(/-/g, '').slice(0, 32);

/* ── The five-filter WHERE used by the save DELETE and the result reads ─────
   Identical predicate shape to saleplan.js:8880, so the replace-by-filter scope
   is the same set of rows. Getting this wrong does not error — it accumulates
   duplicate saved rows.
   ------------------------------------------------------------------------- */
const RESULT_DELETE_WHERE = `
      (@month_year IS NULL OR MONTH_YEAR = @month_year)
  AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
  AND (@maj_cat    IS NULL OR MAJ_CAT    = @maj_cat)
  AND (@rng_seg    IS NULL OR RNG_SEG    = @rng_seg)
  AND (@rdc_cd     IS NULL OR RDC_CD     = @rdc_cd)`;

/* ============================================================================
   PART 4 — ENDPOINTS
   ========================================================================== */

/* ── GET /translation — the review artifact, served live ────────────────────
   Not a debug endpoint. It is how a reviewer confirms that the SQL actually
   running is the SQL the document describes, without reading this file.
   ------------------------------------------------------------------------- */
router.get('/translation', requirePermission(PERM), (req, res) => {
  res.json({
    doc: 'docs/AKASH_OPTPR_CTE_TRANSLATION.md',
    source: {
      calc:  'planning-service/src/routes/saleplan.js:7975-8347 (OPT_PR_CALC_CTE)',
      paged: 'planning-service/src/routes/saleplan.js:8358-8417 (OPT_PR_PAGED_CTE)',
      pythonTwin: 'ml-engine/app/routes/opt_pr.py:343 / :673 — verbatim copy of the above',
    },
    config: OPT_PR_CONFIG,
    rules: RULES.map(r => ({ id: r.id, what: r.what, to: r.to, why: r.why, expect: r.expect })),
    applied: { calc: CALC.applied, paged: PAGED.applied },
    tableMap: T,
    ...(req.query.sql === '1' ? { sql: { calc: OPT_PR_CALC_CTE, paged: OPT_PR_PAGED_CTE } } : {}),
  });
});

/* ── GET /preflight — refuse to compute on a broken input set ───────────────
   optPrTablesReady() in saleplan.js only checks that five tables EXIST. That is
   not enough here: an empty SLV_OPT_PR_RDC_GRT_MAP produces a complete result
   made of plausible wrong numbers (every GRT/DC lookup misses, so the run
   silently uses the 25% fallback with zero DC and zero GRT stock). So the
   bridge table is asserted to have rows, not merely to exist.
   ------------------------------------------------------------------------- */
router.get('/preflight', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const required = ['SLV_OPT_PR_ST_MTH_DISP', 'SLV_OPT_PR_ST_MTH_SALE', 'SLV_OPT_PR_ST_STK',
                    'SLV_OPT_PR_GRT_CONS_PCT', 'SLV_OPT_PR_DC_GRT_STK'];
  const counts = {};
  for (const t of Object.values(optpr.OPT_PR_TABLES)) {
    try { counts[t.silver] = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV(t.silver)}`)); }
    catch (e) { counts[t.silver] = null; }
  }
  const missing = required.filter(t => counts[t] === null);
  const bridge  = counts.SLV_OPT_PR_RDC_GRT_MAP;
  const problems = [];
  if (missing.length) problems.push(`missing table(s): ${missing.join(', ')}`);
  if (!bridge) {
    problems.push(
      'SLV_OPT_PR_RDC_GRT_MAP is empty. Every GRT and DC lookup keys through it, so a run ' +
      'would complete on the 25% fallback with zero DC and zero GRT stock — a full result of ' +
      'plausible wrong numbers. Re-apply db-scripts/241_aks_optpr_silver.sql.');
  }
  const schema = await optpr.verifyKeys(sf);
  res.json({
    ready: problems.length === 0,
    problems,
    rowCounts: counts,
    // Surfaced on every preflight so the aksPromote key defect cannot be forgotten.
    registryKeyDefects: schema.registryDefects,
    schemaOk: schema.ok,
    schemaDetail: schema.tables.filter(t => !t.ok),
  });
}));

/* ── GET /opt-pr-months ─────────────────────────────────────────────────────
   saleplan.js:7195. Same UNION over GRT_CONS_PCT + DISP, same empty-string
   guard, same ordering. The MSSQL version's comment explains it queries the
   26 K-row table first to avoid an 8 M-row scan; on Snowflake both are a
   metadata-cheap DISTINCT over a clustered column, but the row SET is what has
   to match, so the query is left as it is.
   ------------------------------------------------------------------------- */
/* Filter lists for a non-SEG level come from that level's own sale source: the Stage-1
   tables the SEG lists read carry segments only. `col` is a literal from the four callers. */
async function levelDistinct(req, res, col) {
  const L = coLevel(req);
  if (!L) { res.status(400).json({ error: CO_LEVEL_ERROR }); return true; }
  if (L.key === 'SEG') return false;
  try {
    const rows = col === 'MONTH_YEAR'
      ? await sf.query(`SELECT MONTH_YEAR AS V FROM ${L.src.SALE} WHERE MONTH_YEAR IS NOT NULL
                        GROUP BY MONTH_YEAR ORDER BY MIN(MONTH_DATE)`)
      : await sf.query(`SELECT DISTINCT ${col} AS V FROM ${L.src.SALE}
                        WHERE ${col} IS NOT NULL AND ${col} <> '' ORDER BY V`);
    res.json(rows.map(r => r.V));
  } catch (_) { res.json([]); }
  return true;
}

router.get('/opt-pr-months', requirePermission(PERM), asyncHandler(async (_req, res) => {
  if (await levelDistinct(_req, res, 'MONTH_YEAR')) return;
  try {
    const rows = await sf.query(`
      SELECT DISTINCT MONTH_YEAR FROM (
        SELECT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_GRT_CONS_PCT')}
          WHERE MONTH_YEAR IS NOT NULL AND MONTH_YEAR <> ''
        UNION
        SELECT DISTINCT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')}
          WHERE MONTH_YEAR IS NOT NULL AND MONTH_YEAR <> ''
      ) x ORDER BY MONTH_YEAR`);
    res.json(rows.map(r => r.MONTH_YEAR));
  } catch (_) { res.json([]); }
}));

/* ── GET /opt-pr-rng-segs — saleplan.js:7215 ─────────────────────────────── */
router.get('/opt-pr-rng-segs', requirePermission(PERM), asyncHandler(async (_req, res) => {
  if (await levelDistinct(_req, res, 'SUB_VALUE')) return;
  try {
    const rows = await sf.query(`
      SELECT DISTINCT RNG_SEG FROM (
        SELECT RNG_SEG FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')} WHERE RNG_SEG IS NOT NULL AND RNG_SEG <> ''
        UNION SELECT RNG_SEG FROM ${SLV('SLV_OPT_PR_DC_GRT_STK')} WHERE RNG_SEG IS NOT NULL AND RNG_SEG <> ''
      ) x ORDER BY RNG_SEG`);
    res.json(rows.map(r => r.RNG_SEG));
  } catch (_) { res.json([]); }
}));

/* ── GET /opt-pr-sub-names?level=VND — { code: name } for the level's filter list ──
   Only Vendor has names to show: its sub-value is a SAP vendor code (the merge vendor),
   named from BRONZE.LFA1 the same way SILVER.VW_PRODUCT_MASTER does (db-scripts/379).
   Any other level answers {} and the page shows bare codes, as before. */
router.get('/opt-pr-sub-names', requirePermission(PERM), asyncHandler(async (req, res) => {
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (L.key !== 'VND') return res.json({});
  try {
    const rows = await sf.query(`
      SELECT s.SUB_VALUE AS CD, v.NM
      FROM (SELECT DISTINCT SUB_VALUE FROM ${L.src.SALE} WHERE SUB_VALUE IS NOT NULL AND SUB_VALUE <> '') s
      JOIN (SELECT TRY_CAST(LIFNR AS BIGINT) AS CD, MAX(NAME1) AS NM FROM V2RETAIL.BRONZE.LFA1
            WHERE TRY_CAST(LIFNR AS BIGINT) IS NOT NULL GROUP BY 1) v
        ON v.CD = TRY_CAST(s.SUB_VALUE AS BIGINT)`);
    res.json(Object.fromEntries(rows.map(r => [r.CD, r.NM])));
  } catch (_) { res.json({}); }
}));

/* ── GET /opt-pr-input-counts — saleplan.js:7229 ─────────────────────────────
   Same seven tables, same shape { <sourceTableName>: count }. Keyed by the
   SOURCE names, not the Silver names, because the page uses those keys as labels.
   ------------------------------------------------------------------------- */
router.get('/opt-pr-input-counts', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const wanted = ['OPT_PR_DC_GRT_STK', 'OPT_PR_GRT_CONS_PCT',
                  'OPT_PR_STORE_MONTH_DISP', 'OPT_PR_STORE_MONTH_SALE', 'OPT_PR_ST_STK',
                  'OPT_PR_ACC_DENSITY', 'OPT_PR_MAJ_SEG_PR'];
  const counts = {};
  await Promise.all(wanted.map(async name => {
    const spec = optpr.OPT_PR_TABLES[name];
    try { counts[name] = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SLV(spec.silver)}`)); }
    catch (_) { counts[name] = 0; }   // matches the MSSQL handler's swallow
  }));
  res.json(counts);
}));

/* ── GET /opt-pr-columns — saleplan.js:7250, no DB hit ───────────────────── */
router.get('/opt-pr-columns', requirePermission(PERM),
  (_req, res) => res.json(OPT_PR_COLUMN_DEFS));

/* ── GET /co-opt-pr-columns — saleplan.js:7255, no DB hit ────────────────── */
router.get('/co-opt-pr-columns', requirePermission(PERM), (_req, res) =>
  res.json({ views: CO_OPT_PR_VIEWS, columns: CO_OPT_PR_COLUMNS, groups: CO_OPT_PR_GROUPS }));

/* ── GET /co-opt-pr-rdcs — saleplan.js:7259 ──────────────────────────────── */
router.get('/co-opt-pr-rdcs', requirePermission(PERM), asyncHandler(async (_req, res) => {
  if (await levelDistinct(_req, res, 'RDC_CD')) return;
  const rows = await sf.query(`
    SELECT DISTINCT RDC_CD FROM (
      SELECT RDC_CD FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')} WHERE RDC_CD IS NOT NULL AND RDC_CD <> ''
      UNION
      SELECT RDC_CD FROM ${SLV('SLV_OPT_PR_ST_MTH_SALE')} WHERE RDC_CD IS NOT NULL AND RDC_CD <> ''
    ) x ORDER BY RDC_CD`);
  res.json(rows.map(r => r.RDC_CD));
}));

/* ── GET /co-opt-pr-maj-cats — saleplan.js:7272 ──────────────────────────── */
router.get('/co-opt-pr-maj-cats', requirePermission(PERM), asyncHandler(async (_req, res) => {
  if (await levelDistinct(_req, res, 'MAJ_CAT')) return;
  const rows = await sf.query(`
    SELECT DISTINCT MAJCAT FROM (
      SELECT MAJCAT FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')} WHERE MAJCAT IS NOT NULL AND MAJCAT <> ''
      UNION
      SELECT MAJCAT FROM ${SLV('SLV_OPT_PR_ST_MTH_SALE')} WHERE MAJCAT IS NOT NULL AND MAJCAT <> ''
    ) x ORDER BY MAJCAT`);
  res.json(rows.map(r => r.MAJCAT));
}));

/* ── POST /opt-pr-summary — saleplan.js:7830 (the pre-Python SQL handler) ── */
router.post('/opt-pr-summary', requirePermission(PERM), asyncHandler(async (req, res) => {
  const f = parseOptPrFilters(req.body);
  const rows = await runStaged(OPT_PR_CALC_CTE, SUMMARY_SELECT, f);
  res.json(rows);
}));

/* ── POST /opt-pr-run — saleplan.js:8434 ────────────────────────────────────
   The paged path. Read the comment on OPT_PR_PAGED_CTE_TSQL before touching it:
   the zone expansion in front of the pagination is load-bearing.

   COUNT is the same fast UNION on key columns only. UNION deduplicates key
   combos identically to the FULL OUTER JOIN, so the total matches the unpaged
   row count — that equivalence is asserted by GET /opt-pr-parity.
   ------------------------------------------------------------------------- */
const COUNT_SQL = `
    SELECT COUNT(*) AS CNT FROM (
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')}
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
      UNION
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_SALE')}
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
    ) x`;

router.post('/opt-pr-run', requirePermission(PERM), asyncHandler(async (req, res) => {
  const page   = Math.max(1, parseInt(req.body.page  || '1', 10));
  const limit  = Math.min(500, Math.max(1, parseInt(req.body.limit || '100', 10)));
  const offset = (page - 1) * limit;
  const f      = parseOptPrFilters(req.body);

  const [total, data] = await Promise.all([
    sf.scalar(COUNT_SQL, f, { warehouse: CALC_WH, timeout: 900 }),
    runStaged(OPT_PR_PAGED_CTE, `
        SELECT * FROM calc
        WHERE EXISTS (
          SELECT 1 FROM keys k
          WHERE k.ST_CD=calc.ST_CD AND k.MAJ_CAT=calc.MAJ_CAT
            AND k.RNG_SEG=calc.RNG_SEG AND k.MONTH_YEAR=calc.MONTH_YEAR
        )
        ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR`,
      { ...f, offset, limit }),
  ]);
  res.json({ data, total: Number(total || 0), page, limit });
}));

/* ── POST /opt-pr-raw — the 32-column tier view, unpaged ─────────────────── */
router.post('/opt-pr-raw', requirePermission(PERM), asyncHandler(async (req, res) => {
  const f     = parseOptPrFilters(req.body);
  const limit = Math.min(50000, Math.max(1, parseInt(req.body.limit || '1000', 10)));
  const rows = await runStaged(OPT_PR_CALC_CTE,
    `${RAW_SELECT}
     ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG
     LIMIT ${limit}`, f);
  res.json({ data: rows, total: rows.length, limit });
}));

/* ── POST /opt-pr-export / -export-raw — xlsb, streamed by month ────────────
   Same file type (.xlsb), same sheet names, same 900 K-rows-per-sheet split and
   same 1,000,000-row guard as saleplan.js, so export parity (L6) compares like
   with like. The MSSQL version fanned four months out in parallel to keep SQL
   Server busy; here the months run in sequence on one AKS_WH_L, because the
   dump-path lesson on this stack was that parallel wide reads through one Node
   process is a memory problem, not a throughput win.
   ------------------------------------------------------------------------- */
async function exportXlsb(req, res, { raw }) {
  const XLSX = require('xlsx');
  const f    = parseOptPrFilters(req.body);

  const EXPORT_ROW_LIMIT = 1_000_000;
  const total = Number(await sf.scalar(COUNT_SQL, f, { warehouse: CALC_WH, timeout: 900 }));
  if (total > EXPORT_ROW_LIMIT) {
    return res.status(400).json({
      error: `Export has ${total.toLocaleString()} rows — too large for a single Excel file ` +
             `(limit ${EXPORT_ROW_LIMIT.toLocaleString()}). Please filter by Month, ` +
             `Major Category, or Store first.`,
      total, limit: EXPORT_ROW_LIMIT,
    });
  }

  const months = (await sf.query(`
    SELECT DISTINCT MONTH_YEAR FROM (
      SELECT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')}
        WHERE (@month_year IS NULL OR MONTH_YEAR=@month_year)
          AND (@st_cd IS NULL OR ST_CD=@st_cd) AND (@maj_cat IS NULL OR MAJCAT=@maj_cat)
          AND (@rng_seg IS NULL OR RNG_SEG=@rng_seg) AND (@rdc_cd IS NULL OR RDC_CD=@rdc_cd)
      UNION
      SELECT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_SALE')}
        WHERE (@month_year IS NULL OR MONTH_YEAR=@month_year)
          AND (@st_cd IS NULL OR ST_CD=@st_cd) AND (@maj_cat IS NULL OR MAJCAT=@maj_cat)
          AND (@rng_seg IS NULL OR RNG_SEG=@rng_seg) AND (@rdc_cd IS NULL OR RDC_CD=@rdc_cd)
    ) x ORDER BY MONTH_YEAR`, f, { warehouse: CALC_WH })).map(r => r.MONTH_YEAR);
  if (!months.length) return res.status(400).json({ error: 'No month data found.' });

  const cols = raw
    ? [['Store', 'ST_CD'], ['DC / RDC', 'RDC_CD'], ['Major Cat', 'MAJ_CAT'], ['Seg', 'RNG_SEG'],
       ['Month', 'MONTH_YEAR'], ['BGT Disp (raw)', 'DISP_VALUE'], ['BGT Sale (raw)', 'SALE_QTY'],
       ['OPT Density', 'OPT_DENSITY'], ['OPT Count', 'OPT_CNT'], ['Rev Disp', 'REV_BGT_DISP_Q'],
       ['ST MBQ', 'ST_MBQ'], ['OPT MBQ', 'OPT_MBQ'], ['Opng Stk', 'ST_STK_Q'],
       ['GRT Cons %', 'CONS_PCT'], ['Disp Cons%', 'DISP_CONS_PCT'], ['DC Stk', 'DC_STK_Q'],
       ['GRT Stk', 'GRT_STK_Q'], ['DC + GRT', 'DC_GRT_STK_Q'], ['Tag Stk', 'ALGO_TAG_STK'],
       ['GRT Pool', 'GRT_POOL'], ['GRT Cap', 'GRT_TR_IN_CAP'], ['TR-IN Need', 'TR_IN_Q'],
       ['GRT 35%', 'GRT_35_ALLOC'], ['GRT 50%', 'GRT_50_ALLOC'], ['GRT 75%', 'GRT_75_ALLOC'],
       ['GRT Alloc', 'GRT_ALLOC_Q'], ['DC 35%', 'DC_35_ALLOC'], ['DC 50%', 'DC_50_ALLOC'],
       ['DC 75%', 'DC_75_ALLOC'], ['DC 100%', 'DC_100_ALLOC'], ['DC Alloc', 'DC_ALLOC_Q'],
       ['OPT PR Qty', 'OPT_PR_QTY']]
    : OPT_PR_COLUMN_DEFS.columns.map(c => [c.label, c.key]);

  const headers = cols.map(c => c[0]);
  const keys    = cols.map(c => c[1]);
  const MAX_ROWS = 900_000;
  const sheets = [[headers]];
  let rowCount = 0;

  const body = raw ? RAW_SELECT : RUN_SELECT;
  for (const my of months) {
    await streamStaged(OPT_PR_CALC_CTE,
      `${body} ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG`,
      { ...f, month_year: my },
      row => {
        if (rowCount >= MAX_ROWS) { sheets.push([headers]); rowCount = 0; }
        sheets[sheets.length - 1].push(keys.map(k => (row[k] ?? null)));
        rowCount++;
      },
      { warehouse: CALC_WH });
  }

  const label = [f.month_year, f.st_cd, f.maj_cat].filter(Boolean).join('_') || 'ALL';
  const name  = raw ? 'OPT PR Raw' : 'OPT PR';
  const wb = XLSX.utils.book_new();
  sheets.forEach((rows, i) => {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 14) }));
    XLSX.utils.book_append_sheet(wb, ws, i === 0 ? name : `${name} ${i + 1}`);
  });
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition',
    `attachment; filename="${raw ? 'OPT_PR_RAW' : 'OPT_PR'}_${label}.xlsb"`);
  res.send(buf);
}

router.post('/opt-pr-export', requirePermission(PERM),
  asyncHandler((req, res) => exportXlsb(req, res, { raw: false })));
router.post('/opt-pr-export-raw', requirePermission(PERM),
  asyncHandler((req, res) => exportXlsb(req, res, { raw: true })));

/* ── POST /opt-pr-save — saleplan.js:8854 ───────────────────────────────────
   REPLACE-BY-FILTER, not append: the DELETE scope is the same five filters the
   MSSQL original uses. It runs in the same connection/transaction as the load,
   via bulkLoad's deleteWhere, so a failed load cannot leave the table emptied.
   ------------------------------------------------------------------------- */
router.post('/opt-pr-save', requirePermission(PERM), asyncHandler(async (req, res) => {
  const t0      = Date.now();
  const f       = parseOptPrFilters(req.body);
  const savedBy = (req.user && req.user.username) || 'system';
  const saveId  = newId();
  const savedAt = new Date();

  const months = (await sf.query(`
    SELECT DISTINCT MONTH_YEAR FROM (
      SELECT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_DISP')}
      UNION SELECT MONTH_YEAR FROM ${SLV('SLV_OPT_PR_ST_MTH_SALE')}
    ) x ORDER BY MONTH_YEAR`, {}, { warehouse: CALC_WH })).map(r => r.MONTH_YEAR);
  const wanted = f.month_year ? months.filter(m => m === f.month_year) : months;
  if (!wanted.length) return res.status(400).json({ error: 'No month data found.' });

  // Collect first, then load once with deleteWhere — so the replace and the
  // insert are one statement pair on one connection, matching the MSSQL
  // DELETE-then-bulk sequence but without a window where the table is empty and
  // the compute then fails.
  const rows = [];
  for (const my of wanted) {
    await streamStaged(OPT_PR_CALC_CTE,
      `${RAW_SELECT} ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG`,
      { ...f, month_year: my },
      r => { rows.push([...RESULT_COLS.map(c => r[c] ?? null), savedBy, savedAt]); },
      { warehouse: CALC_WH });
  }

  const load = await sf.bulkLoad({
    table: G_RESULT,
    columns: [...RESULT_COLS, 'SAVED_BY', 'SAVED_AT'],
    rows,
    deleteWhere: RESULT_DELETE_WHERE,
    deleteParams: f,
  });

  const durationMs = Date.now() - t0;
  await sf.query(`
    INSERT INTO ${O_SAVE_LOG}
      (SAVE_ID, MONTH_YEAR, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT, STATUS)
    VALUES (@id, @my, @fj, @rc, @ms, @by, CURRENT_TIMESTAMP(), 'completed')`,
    { id: saveId, my: f.month_year, fj: JSON.stringify(req.body),
      rc: load.rowsLoaded, ms: durationMs, by: savedBy });

  res.json({
    saveId, rowCount: load.rowsLoaded, durationMs, savedBy,
    savedAt: savedAt.toISOString(), months: wanted,
  });
}));

/* ── GET /opt-pr-save-log — saleplan.js:9006 ─────────────────────────────────
   ORDER BY SAVED_AT DESC, not by the identity ID: identity is not migrated.
   With a same-second tie the order between two rows is unspecified, which the
   MSSQL version shares (it also orders by SAVED_AT).
   ------------------------------------------------------------------------- */
router.get('/opt-pr-save-log', requirePermission(PERM), asyncHandler(async (_req, res) => {
  try {
    const rows = await sf.query(`
      SELECT SAVE_ID, MONTH_YEAR, ROW_COUNT, DURATION_MS, SAVED_BY,
             TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT, STATUS
      FROM ${O_SAVE_LOG}
      ORDER BY SAVED_AT DESC
      LIMIT 50`);
    res.json(rows);
  } catch (_) { res.json([]); }
}));

/* ── GET /opt-pr-result-months — saleplan.js:9022 ────────────────────────── */
router.get('/opt-pr-result-months', requirePermission(PERM), asyncHandler(async (_req, res) => {
  try {
    const rows = await sf.query(
      `SELECT DISTINCT MONTH_YEAR FROM ${G_RESULT} ORDER BY MONTH_YEAR DESC`);
    res.json(rows.map(r => r.MONTH_YEAR));
  } catch (_) { res.json([]); }
}));

/* ── GET /opt-pr-result-agg — saleplan.js:9034 ───────────────────────────────
   The MSSQL original string-escapes the filters into the SQL. Here they are
   bound. That is not a behaviour change — the escaping was equivalent — it just
   removes the injection surface, and the grouping expressions are unchanged so
   the numbers are identical.
   ------------------------------------------------------------------------- */
const AGG_GROUPS = {
  seg:        { cols: ['RNG_SEG'],                             extra: 'COUNT(DISTINCT ST_CD) AS STORE_COUNT, COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT', order: 'RNG_SEG' },
  majcat:     { cols: ['RNG_SEG', 'MAJ_CAT'],                  extra: 'COUNT(DISTINCT ST_CD) AS STORE_COUNT', order: 'MAJ_CAT' },
  dc:         { cols: ['RNG_SEG', 'MAJ_CAT', 'RDC_CD'],        extra: 'COUNT(DISTINCT ST_CD) AS STORE_COUNT', order: 'RDC_CD' },
  store:      { cols: ['RNG_SEG', 'MAJ_CAT', 'RDC_CD', 'ST_CD'], extra: null, order: 'ST_CD' },
  store_flat: { cols: ['ST_CD'],                               extra: 'COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT', order: 'ST_CD' },
};

router.get('/opt-pr-result-agg', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { month_year, group_by = 'seg', rng_seg, maj_cat, rdc_cd } = req.query;
  if (!month_year) return res.status(400).json({ error: 'month_year required' });
  const g = AGG_GROUPS[group_by];
  if (!g) return res.status(400).json({ error: 'invalid group_by' });

  const metrics = `SUM(COALESCE(OPT_PR_QTY,0)) AS OPT_PR_QTY, SUM(COALESCE(SALE_QTY,0)) AS SALE_QTY,
    SUM(COALESCE(OPT_CNT,0)) AS OPT_CNT, SUM(COALESCE(DC_ALLOC_Q,0)) AS DC_ALLOC_Q,
    SUM(COALESCE(GRT_ALLOC_Q,0)) AS GRT_ALLOC_Q`;
  const keyExprs = g.cols.map(c => `COALESCE(${c},'') AS ${c}`);
  const grpExprs = g.cols.map(c => `COALESCE(${c},'')`);
  const binds = { month_year };
  const where = ['MONTH_YEAR = @month_year'];
  if (rng_seg) { where.push('RNG_SEG = @rng_seg'); binds.rng_seg = rng_seg; }
  if (maj_cat) { where.push('MAJ_CAT = @maj_cat'); binds.maj_cat = maj_cat; }
  if (rdc_cd)  { where.push('RDC_CD  = @rdc_cd');  binds.rdc_cd  = rdc_cd; }

  const rows = await sf.query(`
    SELECT ${[...keyExprs, metrics, g.extra].filter(Boolean).join(', ')}
    FROM ${G_RESULT}
    WHERE ${where.join(' AND ')}
    GROUP BY ${grpExprs.join(', ')}
    ORDER BY COALESCE(${g.order},'')`, binds);
  res.json(rows);
}));

/* ── GET /opt-pr-result-detail — saleplan.js:9080 ────────────────────────── */
router.get('/opt-pr-result-detail', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { month_year, rng_seg, maj_cat, rdc_cd, st_cd } = req.query;
  if (!month_year) return res.status(400).json({ error: 'month_year required' });
  const page   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit  = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 500));
  const offset = (page - 1) * limit;

  const binds = { month_year };
  const where = ['MONTH_YEAR = @month_year'];
  if (rng_seg) { where.push('RNG_SEG = @rng_seg'); binds.rng_seg = rng_seg; }
  if (maj_cat) { where.push('MAJ_CAT = @maj_cat'); binds.maj_cat = maj_cat; }
  if (rdc_cd)  { where.push('RDC_CD  = @rdc_cd');  binds.rdc_cd  = rdc_cd; }
  if (st_cd)   { where.push('ST_CD   = @st_cd');   binds.st_cd   = st_cd; }
  const w = `WHERE ${where.join(' AND ')}`;

  const [total, data] = await Promise.all([
    sf.scalar(`SELECT COUNT(*) FROM ${G_RESULT} ${w}`, binds),
    sf.query(`
      SELECT ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
             DISP_VALUE, SALE_QTY, OPT_DENSITY, OPT_CNT, REV_BGT_DISP_Q,
             ST_MBQ, OPT_MBQ, ST_STK_Q, CONS_PCT, DC_STK_Q, GRT_STK_Q, DC_GRT_STK_Q,
             TR_IN_Q, GRT_ALLOC_Q, DC_ALLOC_Q, OPT_PR_QTY,
             SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT
      FROM ${G_RESULT} ${w}
      ORDER BY RNG_SEG, MAJ_CAT, RDC_CD, ST_CD
      LIMIT ${limit} OFFSET ${offset}`, binds),
  ]);
  res.json({ data, total: Number(total || 0), page, limit });
}));

/* ── GET /opt-pr-result-export — saleplan.js:9111 ────────────────────────────
   DOCUMENTED DEVIATION, and it is a bug fix, not a port.
   The MSSQL handler's type=raw selects ZONE_TR_IN, GRT_ALLOC_RAW, DC_NEED,
   ZONE_DC_NEED and DC_ALLOC_RAW. None of those five columns exists in
   dbo.OPT_PR_RESULT — verified by running the SELECT, which fails with
   "Invalid column name 'DC_ALLOC_RAW'". So type=raw 500s in production today.
   Those names belong to an older two-tier version of the algorithm; the current
   four-tier one stores ALGO_TAG_STK / GRT_POOL / GRT_TR_IN_CAP and the ten
   per-tier allocations instead. This endpoint emits THOSE, so type=raw works.
   Reproducing the 500 would have been more faithful and less useful; flagged
   here so the difference is a decision on the record rather than a surprise.
   ------------------------------------------------------------------------- */
const RESULT_EXPORT_BASE = [
  ['Month', 'MONTH_YEAR'], ['Segment', 'RNG_SEG'], ['Category', 'MAJ_CAT'],
  ['DC', 'RDC_CD'], ['Store', 'ST_CD'], ['Disp Value', 'DISP_VALUE'],
  ['Sale Qty', 'SALE_QTY'], ['OPT Density', 'OPT_DENSITY'], ['OPT Count', 'OPT_CNT'],
  ['Rev BGT Disp Q', 'REV_BGT_DISP_Q'], ['ST MBQ', 'ST_MBQ'], ['OPT MBQ', 'OPT_MBQ'],
  ['ST Stk Q', 'ST_STK_Q'], ['Cons %', 'CONS_PCT'], ['DC Stk Q', 'DC_STK_Q'],
  ['GRT Stk Q', 'GRT_STK_Q'], ['DC+GRT Stk Q', 'DC_GRT_STK_Q'], ['TR In Q', 'TR_IN_Q'],
  ['GRT Alloc Q', 'GRT_ALLOC_Q'], ['DC Alloc Q', 'DC_ALLOC_Q'], ['OPT PR Qty', 'OPT_PR_QTY'],
];
const RESULT_EXPORT_RAW_EXTRA = [
  ['Tag Stk', 'ALGO_TAG_STK'], ['GRT Pool', 'GRT_POOL'], ['GRT Cap', 'GRT_TR_IN_CAP'],
  ['GRT 35%', 'GRT_35_ALLOC'], ['GRT 50%', 'GRT_50_ALLOC'], ['GRT 75%', 'GRT_75_ALLOC'],
  ['DC 35%', 'DC_35_ALLOC'], ['DC 50%', 'DC_50_ALLOC'], ['DC 75%', 'DC_75_ALLOC'],
  ['DC 100%', 'DC_100_ALLOC'], ['Disp Cons%', 'DISP_CONS_PCT'],
];
const RESULT_EXPORT_AUDIT = [['Saved By', 'SAVED_BY'], ['Saved At', 'SAVED_AT']];

router.get('/opt-pr-result-export', requirePermission(PERM), asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const { month_year, type = 'summary', rng_seg, maj_cat, rdc_cd, st_cd } = req.query;
  if (!month_year) return res.status(400).json({ error: 'month_year required' });
  const isSummary = type !== 'raw';

  const binds = { month_year };
  const where = ['MONTH_YEAR = @month_year'];
  if (rng_seg) { where.push('RNG_SEG = @rng_seg'); binds.rng_seg = rng_seg; }
  if (maj_cat) { where.push('MAJ_CAT = @maj_cat'); binds.maj_cat = maj_cat; }
  if (rdc_cd)  { where.push('RDC_CD  = @rdc_cd');  binds.rdc_cd  = rdc_cd; }
  if (st_cd)   { where.push('ST_CD   = @st_cd');   binds.st_cd   = st_cd; }

  const cols = isSummary
    ? [...RESULT_EXPORT_BASE, ...RESULT_EXPORT_AUDIT]
    : [...RESULT_EXPORT_BASE, ...RESULT_EXPORT_RAW_EXTRA, ...RESULT_EXPORT_AUDIT];
  const headers = cols.map(c => c[0]);
  const keys    = cols.map(c => c[1]);
  const selCols = keys.map(k => (k === 'SAVED_AT'
    ? `TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT` : k));

  const rows = [];
  await sf.stream(
    `SELECT ${selCols.join(', ')} FROM ${G_RESULT}
     WHERE ${where.join(' AND ')}
     ORDER BY RNG_SEG, MAJ_CAT, RDC_CD, ST_CD`, binds,
    r => rows.push(keys.map(k => (r[k] ?? null))));

  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 12) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, isSummary ? 'OPT PR Summary' : 'OPT PR Raw');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  const fname = `OPT_PR_${String(month_year).replace(/[^0-9A-Za-z]/g, '_')}_` +
                `${isSummary ? 'summary' : 'raw'}.xlsb`;
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send(buf);
}));

/* ── GET /co-opt-pr-summary — Options AND Option PR on one row ──────────────
   Snowflake mirror of saleplan.js's endpoint of the same name. READS the two stored
   GOLD tables; it does not compute. Both tabs already persist what they ran, so
   recomputing would spend a minute reproducing numbers that are already stored and
   could disagree with what the tabs show if an input moved in between.

   Grain: RDC x MAJ_CAT x RNG_SEG x MONTH — the only grain the two views share
   (Options is per store, Option PR is per option line). Option PR side is line 001.

   CLUSTER-CONSTANT COLUMNS USE MIN(), NOT SUM(). BTM_UP_TRF_IN, DC_STK_Q, GRT_Q,
   TTL_DC_STK_Q and BGT_DC_CL_STK_Q already sit at cluster level on every stored store
   row; summing them would multiply each by the store count (346x on DH24) and report
   the DC as holding millions.
   ------------------------------------------------------------------------- */
router.get('/co-opt-pr-summary', requirePermission(PERM), asyncHandler(async (req, res) => {
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  await ensureLevelTables(L);
  /* SCOPE — same reasoning as the MSSQL twin: the GOLD result tables accumulate every scope
     ever run, so without this a one-category run showed every category. Binds are named, the
     column names are literals. Empty list = no filter. */
  const _list = (k) => String(req.query[k] || '').split('|').filter(Boolean);
  const months = _list('month_years'), cats = _list('maj_cats');
  const segs   = _list('rng_segs'),    rdcs = _list('rdc_cds');
  const scopeBinds = {};
  const scopeConds = [];
  const addScope = (col, vals, pfx) => {
    if (!vals.length) return;
    // @name, not :name — bindNamed() only rewrites the @ form. A `:c0` survived into the
    // SQL verbatim, so Snowflake saw an unset bind while the value it was given went
    // unreferenced: "Bind variable :c0 not set" plus "parameter c0 supplied but not
    // referenced". Only reachable WITH a scope filter, which is why an unfiltered
    // Summary always worked and ?maj_cats=... always 500'd.
    scopeConds.push(`${col} IN (${vals.map((_, i) => `@${pfx}${i}`).join(',')})`);
    vals.forEach((v, i) => { scopeBinds[`${pfx}${i}`] = v; });
  };
  addScope('MONTH_YEAR', months, 'm');
  addScope('MAJ_CAT',    cats,   'c');
  addScope('RNG_SEG',    segs,   's');
  addScope('RDC_CD',     rdcs,   'r');
  // LATEST RUN by default — same rule as the MSSQL twin, each GOLD table pinned to its own
  // MAX(RUN_ID) so the Summary follows the execution just run. latest=0 reads every scope.
  // live=1 — OPT PR Live: both sides read the approved months only, each from its own run.
  const liveMode = String(req.query.live) === '1';
  const pinLatest = !liveMode && String(req.query.latest ?? '1') !== '0';
  /* A SESSION pins each side to its own run (options_run_id / optionpr_run_id, digits only,
     bound). Its rows may sit in history, so a pinned side reads live + history. */
  const pinOpt = /^\d+$/.test(String(req.query.options_run_id || ''))  ? Number(req.query.options_run_id)  : null;
  const pinPr  = /^\d+$/.test(String(req.query.optionpr_run_id || '')) ? Number(req.query.optionpr_run_id) : null;
  const whereFor = (tbl, pinId, key) => {
    const c = [...scopeConds];
    if (pinId != null) { c.push(`RUN_ID = @${key}`); scopeBinds[key] = pinId; }
    else if (pinLatest) c.push(`(RUN_ID = (SELECT MAX(RUN_ID) FROM ${tbl})
                            OR (SELECT MAX(RUN_ID) FROM ${tbl}) IS NULL)`);
    return c.length ? `WHERE ${c.join(' AND ')}` : '';
  };
  const SCOPE_O = whereFor(L.options, pinOpt, 'pin_opt');
  const SCOPE_P = whereFor(L.optionpr, pinPr, 'pin_pr');
  const liveOk = liveMode && await ensureApprovalTable();
  const SRC_O = liveMode
    ? (liveOk ? await coLiveSource(L, 'options') : `(SELECT * FROM ${L.options} WHERE 1 = 0)`)
    : pinOpt != null && await histExists(L.optionsHist)
      ? coPinnedSource(L.options, L.optionsHist, CO_OPTIONS_RESULT_COLS) : L.options;
  const SRC_P = liveMode
    ? (liveOk ? await coLiveSource(L, 'optionpr') : `(SELECT * FROM ${L.optionpr} WHERE 1 = 0)`)
    : pinPr != null && await histExists(L.optionprHist)
      ? coPinnedSource(L.optionpr, L.optionprHist, CO_OPTIONPR_RESULT_COLS) : L.optionpr;
  const hasOptions  = await sf.tableExists('AKS_GOLD', bareName(L.options));
  const hasOptionPr = await sf.tableExists('AKS_GOLD', bareName(L.optionpr));
  if (!hasOptions) {
    return res.json({ data: [], total: 0, hint:
      'Nothing stored yet. Run the Options tab with "Store in DB" ticked, then the Option PR tab.' });
  }

  // The Option PR half is optional — Options may have been stored before the Option PR
  // tab ever ran. A LEFT JOIN to an empty stub keeps those clusters visible with 0s
  // rather than dropping them from the summary.
  const prCte = hasOptionPr ? `
    p AS (
      SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
             MAX(TTL_OPT) AS TTL_OPT,
             -- Two different depths on the same cluster: the budget side may fund 60 of 81
             -- options while only 16 are purchased, so one option-count cannot describe both.
             -- COUNT(DISTINCT OPT_NO) because the table holds one row per line per month.
             COUNT(DISTINCT CASE WHEN BGT_OP_SALE_Q > 0 THEN OPT_NO END) AS BGT_OPT_NO_CNT,
             SUM(CASE WHEN BGT_OP_SALE_Q > 0 THEN BGT_OP_SALE_Q ELSE 0 END) AS BGT_OP_SALE_Q_ALL,
             COUNT(DISTINCT CASE WHEN PUR_OP_QTY  > 0 THEN OPT_NO END) AS PUR_OPT_NO_CNT,
             SUM(CASE WHEN PUR_OP_QTY  > 0 THEN PUR_OP_QTY  ELSE 0 END) AS PUR_OP_QTY_ALL,
             MAX(CASE WHEN TRY_TO_NUMBER(OPT_NO) = 1 THEN BGT_OP_ST_CNT END) AS BGT_OP_ST_CNT,
             MAX(CASE WHEN TRY_TO_NUMBER(OPT_NO) = 1 THEN BGT_OP_SALE_Q END) AS BGT_OP_SALE_Q,
             MAX(CASE WHEN TRY_TO_NUMBER(OPT_NO) = 1 THEN PUR_ST_CNT    END) AS PUR_ST_CNT,
             MAX(CASE WHEN TRY_TO_NUMBER(OPT_NO) = 1 THEN PUR_OP_QTY    END) AS PUR_OP_QTY
      FROM ${SRC_P}
      ${SCOPE_P}
      GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
    )` : `
    p AS (SELECT NULL::VARCHAR AS RDC_CD, NULL::VARCHAR AS MAJ_CAT, NULL::VARCHAR AS RNG_SEG,
                 NULL::VARCHAR AS MONTH_YEAR, NULL::NUMBER AS TTL_OPT,
                 NULL::NUMBER AS BGT_OPT_NO_CNT, NULL::FLOAT AS BGT_OP_SALE_Q_ALL,
                 NULL::NUMBER AS PUR_OPT_NO_CNT, NULL::FLOAT AS PUR_OP_QTY_ALL,
                 NULL::FLOAT AS BGT_OP_ST_CNT, NULL::FLOAT AS BGT_OP_SALE_Q,
                 NULL::FLOAT AS PUR_ST_CNT, NULL::FLOAT AS PUR_OP_QTY
          WHERE 1 = 0)`;

  // MONTH_YEAR is QUALIFIED to o — both CTEs expose it and are joined on it, so the
  // bare form is ambiguous (the MSSQL twin hit exactly that).
  const MD = `TRY_TO_DATE(o.MONTH_YEAR, 'MON-YYYY')`;

  const rows = await sf.query(`
    WITH o AS (
      SELECT RDC_CD, RDC_NM, MAJ_CAT, RNG_SEG, MONTH_YEAR,
             COUNT(*)             AS ST_CNT,
             SUM(SEG_DISP_Q)      AS DISP_Q,
             SUM(SEG_SALE_Q)      AS CM_SALE_Q,
             SUM(SEG_SALE_NX_Q)   AS NM_SALE_Q,
             SUM(MBQ)             AS MBQ,
             -- Store option counts, summed like any other per-store measure: how many option
             -- lines the cluster's stores carry (ST-OPT-CNT) and how many they purchase
             -- (PUR-OPT-CNT, stored as PUR_Q_OPT). Both are per store x seg x month here.
             SUM(ST_OPT_CNT)      AS ST_OPT_CNT,
             SUM(PUR_Q_OPT)       AS PUR_OPT_CNT,
             SUM(ST_STK_Q)        AS OP_ST_STK,
             SUM(TRF_IN_STK_Q)    AS TRF_IN_Q,
             MIN(BTM_UP_TRF_IN)   AS BTM_UP_TRF_IN,
             MIN(DC_STK_Q)        AS DC_STK_Q,
             MIN(GRT_Q)           AS GRT_Q,
             MIN(TTL_DC_STK_Q)    AS TTL_DC_STK_Q,
             SUM(REV_DC_STK)      AS REV_DC_STK,
             SUM(FINAL_PUR_Q)     AS FINAL_PUR_Q,
             MIN(BGT_DC_CL_STK_Q) AS BGT_DC_CL_STK_Q
      FROM ${SRC_O}
      ${SCOPE_O}
      GROUP BY RDC_CD, RDC_NM, MAJ_CAT, RNG_SEG, MONTH_YEAR
    ),${prCte}
    SELECT o.*, ${MD} AS MONTH_DATE,
           COALESCE(p.TTL_OPT, 0)           AS TTL_OPT,
           COALESCE(p.BGT_OPT_NO_CNT, 0)    AS BGT_OPT_NO_CNT,
           COALESCE(p.BGT_OP_SALE_Q_ALL, 0) AS BGT_OP_SALE_Q_ALL,
           COALESCE(p.PUR_OPT_NO_CNT, 0)    AS PUR_OPT_NO_CNT,
           COALESCE(p.PUR_OP_QTY_ALL, 0)    AS PUR_OP_QTY_ALL,
           COALESCE(p.BGT_OP_ST_CNT, 0) AS BGT_OP_ST_CNT,
           COALESCE(p.BGT_OP_SALE_Q, 0) AS BGT_OP_SALE_Q,
           COALESCE(p.PUR_ST_CNT, 0)    AS PUR_ST_CNT,
           COALESCE(p.PUR_OP_QTY, 0)    AS PUR_OP_QTY
    FROM o
    LEFT JOIN p ON p.RDC_CD = o.RDC_CD AND p.MAJ_CAT = o.MAJ_CAT
               AND p.RNG_SEG = o.RNG_SEG AND p.MONTH_YEAR = o.MONTH_YEAR
    ORDER BY o.RDC_CD, o.MAJ_CAT, o.RNG_SEG, ${MD}`, scopeBinds);

  res.json({
    data: rows, total: rows.length, optionPrStored: hasOptionPr,
    scope: { month_years: months, maj_cats: cats, rng_segs: segs, rdc_cds: rdcs },
    latest: pinLatest,
    ...(hasOptionPr ? {} : { hint: 'Option PR has not been stored yet — its four columns read 0. '
                                 + 'Run the Option PR tab with "Store in DB" ticked.' }),
  });
}));

/* ── POST /co-opt-pr-minqty-summary — the Min Qty · MAJ-CAT tab ────────────────
   Snowflake twin of saleplan.js's route of the same name. READ-ONLY: it reads the
   stored Option PR lines (latest RUN_ID, page scope) and applies the Option PR QTY
   min-adjustment rule in memory (utils/minQtyAdjust.js). Nothing is written, so the
   Options / Option PR / Summary tabs are untouched by it.
   Body: { month_years, maj_cats, rng_segs, rdc_cds (arrays), default_min,
           overrides {MAJ_CAT: n}, lift, donor_mult }.
   ------------------------------------------------------------------------- */
router.post('/co-opt-pr-minqty-summary', requirePermission(PERM), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  const arr = v => (Array.isArray(v) ? v : String(v || '').split('|')).map(String).filter(Boolean);
  const binds = {};
  const conds = ['PUR_OP_QTY > 0'];
  const addScope = (col, vals, pfx) => {
    if (!vals.length) return;
    conds.push(`${col} IN (${vals.map((_, i) => `@${pfx}${i}`).join(',')})`);
    vals.forEach((v, i) => { binds[`${pfx}${i}`] = v; });
  };
  addScope('MONTH_YEAR', arr(body.month_years), 'm');
  addScope('MAJ_CAT',    arr(body.maj_cats),    'c');
  addScope('RNG_SEG',    arr(body.rng_segs),    's');
  addScope('RDC_CD',     arr(body.rdc_cds),     'r');
  // Same LATEST-RUN pin as /co-opt-pr-summary: the tab follows the Option PR run just stored.
  conds.push(`(RUN_ID = (SELECT MAX(RUN_ID) FROM ${L.optionpr})
               OR (SELECT MAX(RUN_ID) FROM ${L.optionpr}) IS NULL)`);

  if (!(await sf.tableExists('AKS_GOLD', bareName(L.optionpr)))) {
    return res.json({ data: [], total: null, hint:
      'Option PR has not been stored yet. Run the Option PR tab with "Store in DB" ticked first.' });
  }
  const rows = await sf.query(`
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, OPT_NO, MONTH_YEAR, MONTH_DATE, PUR_OP_QTY
    FROM ${L.optionpr}
    WHERE ${conds.join(' AND ')}`, binds);

  const out = minQtyMajCatSummary(rows, {
    defaultMin: body.default_min, overrides: body.overrides,
    lift: !!body.lift, donorMult: body.donor_mult, optionRows: !!body.option_rows,
  });
  res.json({ ...out, lines: rows.length,
    ...(rows.length ? {} : { hint: 'No stored Option PR lines with PUR OP-QTY > 0 for these filters.' }) });
}));

/* ── GET /co-opt-pr-saved — saleplan.js:7299 ─────────────────────────────────
   Read-only over what the CO page stored. The multi-select filters use the
   ARRAY_CONTAINS/SPLIT form (see splitListPredicate) where the original used
   IN (...) over pipe-split lists.

   The column-filter and click-to-sort machinery of the MSSQL handler is kept,
   with the same identifier whitelist regex. Note the whitelist is what makes
   interpolating a column name safe; values are always bound.
   ------------------------------------------------------------------------- */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// MON-YYYY -> a real DATE so months sort chronologically, not alphabetically.
// TO_DATE with a format is the Snowflake equivalent of the original's
// DATEFROMPARTS + a 12-branch CASE on LEFT(MONTH_YEAR,3).
const MONTH_DATE_EXPR = `TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY')`;

/* ── GET /co-opt-pr-sessions — the CO executions, newest first ────────────────────
   Mirror of saleplan.js:7746, with ONE structural difference that cannot be papered
   over: there are no run tables here (deviation D5). Run metadata rides on the result
   rows, so a "run" is a RUN_ID group over the result table rather than a row in
   CO_OPT_OPTIONPR_RUN.

   That also means there is no OPT_RUN_ID pointer to say which Options run an Option PR
   run was computed against. Every session therefore pairs with the nearest Options run
   at-or-before it -- which RUN_ID being a millisecond timestamp (D5) makes a sound
   ordering -- and reports LINKED false. The panel already renders that as an amber
   "guess" badge, so the page tells the truth about it instead of implying certainty.

   MAX() over the group is exact for the metadata columns: every row of one insert
   carries the same RUN_BY / RUN_AT / RUN_SCOPE. */
router.get('/co-opt-pr-sessions', requirePermission(PERM), asyncHandler(async (req, res) => {
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  try {
    const runs = async (table) => {
      if (!(await sf.tableExists('AKS_GOLD', table.split('.').pop()))) return [];
      return sf.query(
        `SELECT RUN_ID, MAX(RUN_BY) AS RUN_BY,
                TO_VARCHAR(MAX(RUN_AT), 'YYYY-MM-DD HH24:MI') AS RUN_AT,
                MAX(RUN_SCOPE) AS RUN_SCOPE, COUNT(*) AS N
         FROM ${table} WHERE RUN_ID IS NOT NULL
         GROUP BY RUN_ID ORDER BY RUN_ID DESC LIMIT ${limit}`, {});
    };
    /* Live and history rows merged per RUN_ID: a narrower later run can move PART of a run
       to history, and that run is still one execution. ARCHIVED = none of it is live. */
    const merged = (liveRows, histRows) => {
      const by = new Map();
      for (const [rows, isLive] of [[liveRows, true], [histRows, false]]) {
        for (const r of rows) {
          const k = String(r.RUN_ID);
          const cur = by.get(k);
          if (cur) { cur.N = Number(cur.N) + Number(r.N); cur.LIVE = cur.LIVE || isLive; }
          else by.set(k, { ...r, N: Number(r.N), LIVE: isLive });
        }
      }
      return [...by.values()].sort((a, b) => Number(b.RUN_ID) - Number(a.RUN_ID));
    };
    const [prL, opL, prH, opH] = await Promise.all([
      runs(L.optionpr), runs(L.options), runs(L.optionprHist), runs(L.optionsHist)]);
    const pr = merged(prL, prH), op = merged(opL, opH);
    /* RUN_AT is CURRENT_TIMESTAMP() in the Snowflake session's zone (America/Los_Angeles by
       default), stored without a zone -- so it printed 12.5 h behind IST (a 09:47 am run read
       "09:18 pm" the day before). RUN_ID is Date.now() at the start of the run (D5), a real
       UTC instant, so the time comes from it as an ISO string the browser shows in local time.
       Anything that is not a millisecond epoch falls back to RUN_AT. */
    const runTime = (r) => {
      const n = Number(r.RUN_ID);
      return n > 1e12 && n < 1e13 ? new Date(n).toISOString() : r.RUN_AT;
    };
    // Newest first, so the first Options run at-or-before the PR run is the pair.
    const opts = op.slice().sort((a, b) => Number(b.RUN_ID) - Number(a.RUN_ID));
    const live = pr.map((p) => {
      const m = opts.find(o => Number(o.RUN_ID) <= Number(p.RUN_ID)) || null;
      return {
        OPTIONPR_RUN_ID: p.RUN_ID,
        OPTIONS_RUN_ID:  m ? m.RUN_ID : null,
        ARCHIVED:        !p.LIVE,       // a previous run, read from history — still opens
        LINKED:          false,   // no OPT_RUN_ID column on this side — see above
        RUN_BY:          p.RUN_BY,
        RUN_AT:          runTime(p),
        RUN_SCOPE:       p.RUN_SCOPE,
        OPTIONPR_ROWS:   p.N,
        OPTIONS_ROWS:    m ? m.N : 0,
        OPTIONS_RUN_AT:  m ? runTime(m) : null,
        scope: (() => { try { return JSON.parse(p.RUN_SCOPE || 'null'); } catch (_) { return null; } })(),
      };
    });

    // Approval, per execution: the months it currently owns on OPT PR Live (newest approval
    // first for who / when / note). A failed read leaves every run unapproved, never the list empty.
    try {
      if (await ensureApprovalTable()) {
        const ap = await sf.query(
          `SELECT OPTIONPR_RUN_ID, MONTH_YEAR, NOTE, APPROVED_BY,
                  TO_VARCHAR(APPROVED_AT, 'YYYY-MM-DD"T"HH24:MI:SS') AS AT
           FROM ${O_CO_APPROVAL} WHERE LEVEL_ID = @lv
           ORDER BY APPROVED_AT DESC, TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY')`, { lv: L.key });
        const byRun = new Map();
        for (const a of ap) {
          const k = String(a.OPTIONPR_RUN_ID);
          if (!byRun.has(k)) byRun.set(k, { ...a, months: [] });
          byRun.get(k).months.push(a.MONTH_YEAR);
        }
        for (const s of live) {
          const a = byRun.get(String(s.OPTIONPR_RUN_ID));
          if (a) Object.assign(s, { APPROVED: true, APPROVED_BY: a.APPROVED_BY, APPROVED_MONTHS: a.months,
                                    APPROVED_AT: a.AT ? `${a.AT}+05:30` : null, APPROVAL_NOTE: a.NOTE });
        }
      }
    } catch (e) { console.error('[aks-opt-pr] approval read failed:', e.message); }

    /* PREVIOUS RUNS, from the run log. Storing is replace-by-scope, so a later run with the
       same filters deletes an earlier run's rows and its RUN_ID vanishes from the result
       table -- the list above then shows one execution after a day of runs. The log keeps
       every Option PR run, so those are listed too, as HISTORY: when, who, how long, how
       many rows, and that the data was replaced. They cannot be opened; the rows are gone.

       Matched to the live list through RUN_PREFIX, not STARTED_AT: the prefix embeds
       Date.now() of the same process that set RUN_ID, whereas STARTED_AT is Snowflake's
       clock, which can sit minutes away from the app machine's. */
    let history = [];
    try {
      const logRows = await sf.query(
        `SELECT RUN_PREFIX, STATUS, STORED_ROWS, ROW_COUNT, DURATION_MS, RUN_BY, HOST, SCOPE_JSON,
                DATE_PART(epoch_millisecond, STARTED_AT) AS START_MS
         FROM ${L.runLog} WHERE VIEW_ID = 'optionpr'
         ORDER BY STARTED_AT DESC LIMIT ${limit}`, {});
      const liveIds = live.map(s => Number(s.OPTIONPR_RUN_ID));
      const toArr = v => (Array.isArray(v) ? v : String(v || '').split('|').filter(Boolean));
      history = logRows.map((r) => {
        const m = /^CO_([0-9a-z]+)_/.exec(String(r.RUN_PREFIX || ''));
        const ms = m ? parseInt(m[1], 36) : Number(r.START_MS);
        if (liveIds.some(id => Math.abs(id - ms) < 60000)) return null;   // it IS a live row
        let sc = null;
        try { sc = JSON.parse(r.SCOPE_JSON || 'null'); } catch (_) { /* unreadable scope */ }
        return {
          HISTORY:        true,
          STATUS:         r.STATUS,
          OPTIONPR_RUN_ID: null,
          HISTORY_KEY:    r.RUN_PREFIX || String(ms),
          RUN_BY:         r.RUN_BY,
          HOST:           r.HOST,
          RUN_AT:         new Date(ms).toISOString(),
          DURATION_MS:    r.DURATION_MS == null ? null : Number(r.DURATION_MS),
          OPTIONPR_ROWS:  Number(r.STORED_ROWS ?? r.ROW_COUNT ?? 0),
          OPTIONS_ROWS:   null,
          scope: sc ? { month_years: toArr(sc.month_year), maj_cats: toArr(sc.maj_cat),
                        rng_segs: toArr(sc.rng_seg), rdc_cds: toArr(sc.rdc_cd) } : null,
        };
      }).filter(Boolean);
    } catch (_) { /* no run log (db-scripts/381 not applied) -> live executions only */ }

    res.json([...live, ...history]
      .sort((a, b) => new Date(b.RUN_AT) - new Date(a.RUN_AT)));
  } catch (e) {
    // Nothing stored yet is a normal state, not a 500 — same as the MSSQL route.
    res.json([]);
  }
}));

/* ── POST /co-opt-pr-run-delete — delete ONE execution from OPT PR Saved ───────
   Body: { optionpr_run_id, options_run_id, confirm: 'DELETE' }.
   Deletes the session's Option PR run from the live table AND history. Its Options run is
   deleted too, but only when no OTHER remaining session pairs with it — sessions pair with
   the nearest Options run at-or-before them, so one Options run can back several Option PR
   runs, and deleting it under them would leave those sessions without an Options side.
   The confirm word is required so a bare POST cannot delete anything.
   ------------------------------------------------------------------------- */
router.post('/co-opt-pr-run-delete', requirePermission(PERM), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const digits = v => (/^\d{10,16}$/.test(String(v ?? '')) ? Number(v) : null);
  const prId = digits(b.optionpr_run_id), optId = digits(b.options_run_id);
  if (b.confirm !== 'DELETE') return res.status(400).json({ error: 'Missing confirmation — send confirm: "DELETE".' });
  if (prId == null) return res.status(400).json({ error: 'optionpr_run_id is required (a run id).' });
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  const STORE = coStorable(L);

  // An approved execution is the one the business accepted; it has to be unapproved first.
  if (await ensureApprovalTable()) {
    const ap = await sf.query(`SELECT APPROVED_BY FROM ${O_CO_APPROVAL}
                               WHERE LEVEL_ID = @lv AND OPTIONPR_RUN_ID = @id`, { lv: L.key, id: prId });
    if (ap.length) {
      return res.status(409).json({ error: `Run ${prId} is approved (by ${ap[0].APPROVED_BY || '?'}) — remove the approval before deleting it.` });
    }
  }

  const tables = async (st) => [st.table, ...((await histExists(st.hist)) ? [st.hist] : [])];
  const del = async (st, id) => {
    let n = 0;
    for (const t of await tables(st)) {
      const r = await sf.query(`DELETE FROM ${t} WHERE RUN_ID = @id`, { id });
      n += Number(r?.[0]?.['number of rows deleted'] ?? 0);
    }
    return n;
  };
  const runIds = async (st) => {
    const ids = new Set();
    for (const t of await tables(st)) {
      (await sf.query(`SELECT DISTINCT RUN_ID FROM ${t} WHERE RUN_ID IS NOT NULL`, {}))
        .forEach(r => ids.add(Number(r.RUN_ID)));
    }
    return [...ids];
  };

  const prRows = await del(STORE.optionpr, prId);

  let optRows = 0, optKept = null;
  if (optId != null) {
    // Would any remaining Option PR run pair with this Options run? Same rule as the list.
    const prLeft = await runIds(STORE.optionpr);
    const opts = (await runIds(STORE.options)).sort((x, y) => y - x);
    const users = prLeft.filter(p => opts.find(o => o <= p) === optId);
    if (users.length) optKept = `still used by run ${users.join(', ')}`;
    else optRows = await del(STORE.options, optId);
  }
  console.log(`[aks-opt-pr] run delete by ${(req.user && req.user.username) || '?'}: PR ${prId} (${prRows} rows), `
              + `options ${optId ?? '-'} (${optKept ? 'kept — ' + optKept : optRows + ' rows'})`);
  res.json({ optionpr_run_id: prId, optionpr_rows: prRows, options_run_id: optId,
             options_rows: optRows, options_kept: optKept });
}));

/* ── POST /co-opt-pr-approve — approve ONE execution's months for OPT PR Live ──────
   Body: { optionpr_run_id, options_run_id, note, level }. The run must still be stored
   (live or history). Every month the run holds is pointed at it — a month already approved
   from another run MOVES to this one (answered back in `replaced`), the Sale Plan Live
   rule. Months the run does not hold keep their approval. Runs that own an approved month
   are kept out of the history trim and refused by the delete route. */
router.post('/co-opt-pr-approve', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const digits = v => (/^\d{10,16}$/.test(String(v ?? '')) ? Number(v) : null);
  const prId = digits(b.optionpr_run_id), optId = digits(b.options_run_id);
  if (prId == null) return res.status(400).json({ error: 'optionpr_run_id is required (a run id).' });
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (!(await ensureApprovalTable())) return res.status(503).json({ error: 'Approval table unavailable — apply db-scripts/457.' });

  const srcs = [L.optionpr, ...((await histExists(L.optionprHist)) ? [L.optionprHist] : [])];
  const months = (await sf.query(
    `SELECT DISTINCT UPPER(MONTH_YEAR) AS MY FROM (${srcs.map(t =>
      `SELECT MONTH_YEAR FROM ${t} WHERE RUN_ID = @id`).join(' UNION ALL ')})
     WHERE MONTH_YEAR IS NOT NULL ORDER BY TRY_TO_DATE(MY, 'MON-YYYY')`, { id: prId }))
    .map(r => r.MY).filter(m => /^[A-Z]{3}-\d{4}$/.test(m));
  if (!months.length) return res.status(404).json({ error: `Run ${prId} is not stored at level ${L.key} any more.` });
  const by = String((req.user && req.user.username) || 'system').slice(0, 100);
  const note = String(b.note || '').trim().slice(0, 500) || null;

  const mb = { lv: L.key, id: prId };
  months.forEach((m, i) => { mb[`m${i}`] = m; });
  const binds = { ...mb, opt: optId, note, by };
  const inList = months.map((_, i) => `@m${i}`).join(', ');
  const replaced = (await sf.query(
    `SELECT MONTH_YEAR, OPTIONPR_RUN_ID FROM ${O_CO_APPROVAL}
     WHERE LEVEL_ID = @lv AND OPTIONPR_RUN_ID <> @id AND MONTH_YEAR IN (${inList})
     ORDER BY TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY')`, mb))
    .map(r => ({ month: r.MONTH_YEAR, run: Number(r.OPTIONPR_RUN_ID) }));
  await sf.query(
    `MERGE INTO ${O_CO_APPROVAL} t
     USING (SELECT @lv AS LEVEL_ID, COLUMN1 AS MONTH_YEAR FROM VALUES ${months.map((_, i) => `(@m${i})`).join(', ')}) s
       ON t.LEVEL_ID = s.LEVEL_ID AND t.MONTH_YEAR = s.MONTH_YEAR
     WHEN MATCHED THEN UPDATE SET t.OPTIONPR_RUN_ID = @id, t.OPTIONS_RUN_ID = @opt, t.NOTE = @note,
       t.APPROVED_BY = @by, t.APPROVED_AT = CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ
     WHEN NOT MATCHED THEN INSERT (LEVEL_ID, MONTH_YEAR, OPTIONPR_RUN_ID, OPTIONS_RUN_ID, NOTE, APPROVED_BY)
       VALUES (s.LEVEL_ID, s.MONTH_YEAR, @id, @opt, @note, @by)`, binds);
  const prevOf = new Map(replaced.map(r => [r.month, r.run]));
  await journalCoApproval({ action: 'APPROVE', level: L.key, note, by,
    rows: months.map(m => ({ month: m, run: prId, prev: prevOf.get(m) ?? null, opt: optId })) });
  console.log(`[aks-opt-pr] approve by ${by}: ${L.key} PR ${prId} (opt ${optId ?? '-'}) months ${months.join(',')}`
              + (replaced.length ? `; moved from ${replaced.map(r => `${r.month}:${r.run}`).join(', ')}` : ''));
  res.json({ ok: true, optionpr_run_id: prId, options_run_id: optId, level: L.key, approved_by: by, months, replaced });
}));

/* ── GET /co-opt-pr-live-months — OPT PR Live's month list ───────────────────────
   One row per approved month of the level, in calendar order: which run it comes from,
   who approved it, when, the note, and the run's row count for that month. */
router.get('/co-opt-pr-live-months', requirePermission(PERM), asyncHandler(async (req, res) => {
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (!(await ensureApprovalTable())) return res.json({ months: [] });
  await ensureLevelTables(L);
  const src = await coLiveSource(L, 'optionpr');
  const rows = await sf.query(
    `SELECT a.MONTH_YEAR, a.OPTIONPR_RUN_ID, a.OPTIONS_RUN_ID, a.NOTE, a.APPROVED_BY,
            TO_VARCHAR(a.APPROVED_AT, 'YYYY-MM-DD"T"HH24:MI:SS') AS AT,
            COALESCE(n.N, 0) AS PR_ROWS, COALESCE(n.PUR_Q, 0) AS PUR_OP_QTY
     FROM ${O_CO_APPROVAL} a
     LEFT JOIN (SELECT UPPER(MONTH_YEAR) AS MY, COUNT(*) AS N, SUM(PUR_OP_QTY) AS PUR_Q
                FROM ${src} GROUP BY 1) n ON n.MY = a.MONTH_YEAR
     WHERE a.LEVEL_ID = @lv
     ORDER BY TRY_TO_DATE(a.MONTH_YEAR, 'MON-YYYY')`, { lv: L.key });
  res.json({ months: rows.map(r => ({
    month: r.MONTH_YEAR, optionpr_run_id: Number(r.OPTIONPR_RUN_ID),
    options_run_id: r.OPTIONS_RUN_ID == null ? null : Number(r.OPTIONS_RUN_ID),
    note: r.NOTE, approved_by: r.APPROVED_BY, approved_at: r.AT ? `${r.AT}+05:30` : null,
    pr_rows: Number(r.PR_ROWS), pur_op_qty: Number(r.PUR_OP_QTY) })) });
}));

/* ── POST /co-opt-pr-unapprove — remove one execution's approval ─────────────── */
router.post('/co-opt-pr-unapprove', requirePermission(PERM_APPROVE), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const prId = /^\d{10,16}$/.test(String(b.optionpr_run_id ?? '')) ? Number(b.optionpr_run_id) : null;
  if (prId == null) return res.status(400).json({ error: 'optionpr_run_id is required (a run id).' });
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (!(await ensureApprovalTable())) return res.status(503).json({ error: 'Approval table unavailable — apply db-scripts/457.' });
  const was = await sf.query(`SELECT MONTH_YEAR, OPTIONS_RUN_ID FROM ${O_CO_APPROVAL}
                              WHERE LEVEL_ID = @lv AND OPTIONPR_RUN_ID = @id`, { lv: L.key, id: prId }).catch(() => []);
  const r = await sf.query(`DELETE FROM ${O_CO_APPROVAL} WHERE LEVEL_ID = @lv AND OPTIONPR_RUN_ID = @id`,
                           { lv: L.key, id: prId });
  const n = Number(r?.[0]?.['number of rows deleted'] ?? 0);
  await journalCoApproval({ action: 'UNAPPROVE', level: L.key, by: String((req.user && req.user.username) || 'system').slice(0, 100),
    rows: was.map(w => ({ month: w.MONTH_YEAR, run: null, prev: prId, opt: w.OPTIONS_RUN_ID == null ? null : Number(w.OPTIONS_RUN_ID) })) });
  console.log(`[aks-opt-pr] unapprove by ${(req.user && req.user.username) || '?'}: ${L.key} PR ${prId} (${n})`);
  res.json({ ok: true, removed: n });
}));

/* ── GET /co-opt-pr-approval-log?level=&all=1 — the approve / unapprove journal of one
   level, newest first, in the Auto Sale approval-log shape (Approval history drawer).
   No run table to join: the page supplies run times from its session list. db-scripts/583. */
router.get('/co-opt-pr-approval-log', requirePermission(PERM), asyncHandler(async (req, res) => {
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (!(await ensureApprLog())) return res.json({ log: [] });
  const rows = await sf.query(
    `SELECT ACTION, MONTH_YEAR, TO_VARCHAR(RUN_ID) AS RUN_ID, TO_VARCHAR(PREV_RUN_ID) AS PREV_RUN_ID,
            TO_VARCHAR(OPTIONS_RUN_ID) AS OPTIONS_RUN_ID, NOTE, BY_USER,
            TO_VARCHAR(AT, 'YYYY-MM-DD HH24:MI') AS AT, TO_VARCHAR(AT, 'YYYY-MM-DD"T"HH24:MI:SS.FF3') AS AT_TS
       FROM ${O_CO_APPR_LOG} WHERE LEVEL_ID = @lv
      ORDER BY AT DESC LIMIT ${String(req.query.all || '') === '1' ? 5000 : 200}`, { lv: L.key });
  res.json({ log: rows });
}));

router.get('/co-opt-pr-saved', requirePermission(PERM), asyncHandler(async (req, res) => {
  const RAW = String(req.query.source || 'batta').toLowerCase();
  const isOptions  = RAW === 'options';
  const isOptionPr = RAW === 'optionpr';
  // `optionpr` added 2026-08-18 so the Option PR tab restores after a refresh, exactly
  // as the Options tab does. Both carry RDC_CD and a MONTH_DATE; batta carries neither.
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  if (!L.batta && !isOptions && !isOptionPr) {
    return res.status(400).json({ error: 'Final · BATTA is stored for Option SEG PR only.' });
  }
  await ensureLevelTables(L);
  let TABLE = isOptions ? L.options : isOptionPr ? L.optionpr : G_CO_PR;

  const page   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit  = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const offset = (page - 1) * limit;

  const list = v => String(v || '').split('|').filter(Boolean).join('|') || null;
  const binds = {
    my:  list(req.query.month_years || req.query.month_year),
    seg: list(req.query.rng_segs   || req.query.rng_seg),
    cat: list(req.query.maj_cats),
    rdc: (isOptions || isOptionPr) ? list(req.query.rdc_cds) : null,
  };
  const conds = [
    splitListPredicate('MONTH_YEAR', 'my'),
    splitListPredicate('RNG_SEG',    'seg'),
    splitListPredicate('MAJ_CAT',    'cat'),
  ];
  if (isOptions || isOptionPr) conds.push(splitListPredicate('RDC_CD', 'rdc'));
  else delete binds.rdc;

  /* run_id — read ONE stored execution instead of "whatever matches this scope".
     Mirrors saleplan.js:7597. Storing is replace-by-SCOPE, so the table accumulates
     runs of different scopes and an unpinned read returns their union; the sessions
     panel pins so a session shows the execution it recorded. Digits only, then bound
     as a number -- it reaches SQL as a bind, never as interpolated text. */
  const pinRun = /^\d+$/.test(String(req.query.run_id || '')) ? String(req.query.run_id) : null;
  // live=1 — OPT PR Live: each APPROVED month from its own approved run (no run pin).
  if (String(req.query.live) === '1' && (isOptions || isOptionPr)) {
    TABLE = (await ensureApprovalTable())
      ? await coLiveSource(L, isOptions ? 'options' : 'optionpr')
      : `(SELECT * FROM ${TABLE} WHERE 1 = 0)`;
  } else if (pinRun != null && (isOptions || isOptionPr)) {
    conds.push('RUN_ID = @pin_run');
    binds.pin_run = Number(pinRun);
    // A previous run lives (wholly or partly) in the history table — read both.
    const st = coStorable(L)[isOptions ? 'options' : 'optionpr'];
    if (await histExists(st.hist)) TABLE = coPinnedSource(st.table, st.hist, st.cols);
  }

  // Per-column header filters: {"COL":"contains"} or {"COL":["A","B"]} (exact IN).
  const dcol = IDENT.test(req.query.distinct_col || '')
    ? String(req.query.distinct_col).toUpperCase() : null;
  let colFilters = {};
  try { colFilters = JSON.parse(req.query.col_filters || '{}'); } catch (_) {}
  Object.entries(colFilters)
    .filter(([col, val]) => IDENT.test(col) && col.toUpperCase() !== dcol
      && (Array.isArray(val) ? val.length : String(val).trim()))
    .forEach(([col, val], i) => {
      const C = `CAST(${sf.q(col.toUpperCase())} AS VARCHAR(200))`;
      if (Array.isArray(val)) {
        const vs = val.slice(0, 200);
        conds.push(`${C} IN (${vs.map((_, j) => `@cf${i}_${j}`).join(', ')})`);
        vs.forEach((x, j) => { binds[`cf${i}_${j}`] = String(x); });
      } else {
        // ILIKE, not LIKE: MSSQL's CI collation made the original's LIKE
        // case-insensitive, and a user filtering "jeans" must still match JEANS.
        conds.push(`${C} ILIKE @cf${i}`);
        binds[`cf${i}`] = `%${String(val).trim()}%`;
      }
    });
  const where = `WHERE ${conds.join(' AND ')}`;

  if (dcol) {
    const rows = await sf.query(
      `SELECT DISTINCT CAST(${sf.q(dcol)} AS VARCHAR(200)) AS V
       FROM ${TABLE} ${where} ORDER BY V LIMIT 500`, binds);
    return res.json({ values: rows.map(r => r.V).filter(v => v != null) });
  }

  let sortCol = IDENT.test(req.query.sort_by || '')
    ? String(req.query.sort_by).toUpperCase() : null;
  if ((isOptions || isOptionPr) && sortCol === 'MONTH_YEAR') sortCol = 'MONTH_DATE';
  const sortDir = String(req.query.sort_dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const prependSort = def => {
    if (!sortCol) return def;
    const tie = def.split(',').map(s => s.trim())
      .filter(s => s.replace(/\s+(ASC|DESC)$/i, '').toUpperCase() !== sortCol);
    return `${sf.q(sortCol)} ${sortDir}` + (tie.length ? ', ' + tie.join(', ') : '');
  };

  const SEL = isOptionPr ? `
      SELECT RDC_CD, RDC_NM, MAJ_CAT, RNG_SEG, MONTH_YEAR, TTL_OPT, OPT_NO,
             BGT_OP_ST_CNT, BGT_OP_SALE_Q, PUR_ST_CNT, PUR_OP_QTY, RUN_BY,
             TO_VARCHAR(RUN_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT, MONTH_DATE
      FROM ${TABLE} ${where}
      ORDER BY ${prependSort('RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, OPT_NO')}` : isOptions ? `
      SELECT RDC_CD, RDC_NM, ST_CD, ST_NM, MAJ_CAT, SSN, RNG_SEG, MONTH_YEAR,
             ACC_DENSITY, SEG_CONT_PCT, SEG_SALE_Q, SEG_SALE_NX_Q, SEG_DISP_Q, ST_OPT_CNT,
             PER_OPT_SALE_Q, MBQ, PER_OPT_MBQ,
             ST_STK_Q, NT_ACT_STK_Q, NET_OP_STK_Q, TRF_IN_STK_Q, BTM_UP_TRF_IN,
             DC_STK_Q, TTL_GRT_Q, OP_GRT_QTY, NT_ACT_GRT_STK, GRT_CONS_PCT,
             GRT_Q, TTL_DC_STK_Q,
             FINAL_PUR_Q, PUR_Q_OPT, PUR_PER_OPT_Q, BGT_NT_ACT_Q, REV_DC_STK,
             NET_ST_CL_STK_Q, BGT_DC_CL_STK_Q, BGT_GRT_CL_STK_Q, RUN_BY,
             TO_VARCHAR(RUN_AT, 'YYYY-MM-DD HH24:MI') AS RUN_AT,
             ${MONTH_DATE_EXPR} AS MONTH_DATE
      FROM ${TABLE} ${where}
      ORDER BY ${prependSort('RDC_CD, ST_CD, MAJ_CAT, RNG_SEG, MONTH_DATE')}` : `
      SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, OPT_NO, SEG_RANK, ST_CNT, PR_OPT_Q,
             ART_SNO, BATTA_MJ, BATTA_MJ_SEG, OPT_PR, STATUS, SAVED_BY,
             TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
      FROM ${TABLE} ${where}
      ORDER BY ${prependSort('SAVED_AT DESC, MAJ_CAT, RNG_SEG, SEG_RANK')}`;

  /* ── totals=1 / grp=1 — the subtotal row and the pivot builder (user, 12-Oct-2026) ──
     Same TABLE + WHERE as every other read here (live / run pin / scope / header filters),
     so the totals always describe exactly the rows the grid is showing.
     Only ADDITIVE measures are summed. TTL_OPT is a per-cluster count repeated on every
     option line (and every month), so it is counted ONCE per RDC x MAJ_CAT x RNG_SEG x
     month — which makes its total the number of option lines. On the store-level Options
     view the per-option ratios and the cluster-level columns (DC / GRT / BTM UP, repeated
     on every store of the cluster) are left out: a sum of them is not a number anyone
     planned. */
  const AGG = isOptionPr
    ? { dims: ['RDC_CD', 'RDC_NM', 'MAJ_CAT', 'RNG_SEG', 'OPT_NO'],
        measures: ['TTL_OPT', 'BGT_OP_ST_CNT', 'BGT_OP_SALE_Q', 'PUR_ST_CNT', 'PUR_OP_QTY'],
        base: `SELECT *, IFF(ROW_NUMBER() OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, UPPER(MONTH_YEAR)
                                                ORDER BY OPT_NO) = 1, TTL_OPT, 0) AS TTL_OPT_ONCE
               FROM ${TABLE} ${where}`,
        expr: k => (k === 'TTL_OPT' ? 'TTL_OPT_ONCE' : k) }
    : isOptions
      ? { dims: ['RDC_CD', 'RDC_NM', 'ST_CD', 'ST_NM', 'MAJ_CAT', 'SSN', 'RNG_SEG'],
          measures: ['SEG_DISP_Q', 'SEG_SALE_Q', 'SEG_SALE_NX_Q', 'MBQ', 'ST_OPT_CNT', 'ST_STK_Q',
                     'NT_ACT_STK_Q', 'NET_OP_STK_Q', 'TRF_IN_STK_Q', 'REV_DC_STK', 'FINAL_PUR_Q',
                     'PUR_Q_OPT', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q'],
          base: `SELECT * FROM ${TABLE} ${where}`,
          expr: k => k }
      : null;

  if (String(req.query.totals) === '1') {
    if (!AGG) return res.json({ totals: {}, rows: 0 });
    const t = await sf.queryOne(
      `SELECT COUNT(*) AS "__ROWS", ${AGG.measures.map(k => `SUM(${AGG.expr(k)}) AS "${k}"`).join(', ')}
       FROM (${AGG.base})`, binds);
    const totals = {};
    for (const k of AGG.measures) totals[k] = t && t[k] != null ? Number(t[k]) : 0;
    return res.json({ totals, rows: Number((t && t.__ROWS) || 0), measures: AGG.measures });
  }

  /* grp=1 — the Pivot builder (Sale Plan's MonthPlanPivotView contract): the chosen
     hierarchy down the rows, every picked month x value across, SUMs, a grand / filtered
     total over EVERY row of the scope, paged in SQL. Columns are "<YYYYMM>__<MEASURE>". */
  if (String(req.query.grp) === '1') {
    if (!AGG) return res.status(422).json({ error: 'The pivot is available on the Option PR and Options views.' });
    const pick = (raw, allowed) => String(raw || '').split(',').map(s => s.trim().toUpperCase())
      .filter((k, i, a) => allowed.includes(k) && a.indexOf(k) === i);
    const dims = pick(req.query.group_cols, AGG.dims);
    const mets = pick(req.query.metric_cols, AGG.measures);
    if (!dims.length || !mets.length) return res.status(400).json({ error: 'Pick at least one hierarchy level and one value.' });
    const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
    const monthRows = await sf.query(
      `SELECT DISTINCT UPPER(MONTH_YEAR) AS MY FROM ${TABLE} ${where}`, binds);
    const months = monthRows.map(r => String(r.MY || ''))
      .filter(m => /^[A-Z]{3}-\d{4}$/.test(m) && MON[m.slice(0, 3)])
      .map(m => ({ num: Number(m.slice(4)) * 100 + MON[m.slice(0, 3)], label: m }))
      .sort((a, b) => a.num - b.num);
    if (!months.length) return res.json({ rows: [], months: [], totals: {}, total_rows: 0 });
    const cells = months.flatMap(m => mets.map(k =>
      `SUM(IFF(UPPER(MONTH_YEAR) = '${m.label}', ${AGG.expr(k)}, NULL)) AS "${m.num}__${k}"`));
    const dimSel = dims.map(d => sf.q(d)).join(', ');
    const sortable = new Set([...dims, ...months.flatMap(m => mets.map(k => `${m.num}__${k}`))]);
    const sc = String(req.query.sort_col || '');
    const sd = String(req.query.sort_dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const orderBy = sortable.has(sc) ? `"${sc}" ${sd} NULLS LAST, ${dimSel}` : dimSel;
    const grpSql = `SELECT ${dimSel}, ${cells.join(', ')} FROM (${AGG.base}) GROUP BY ${dimSel} ORDER BY ${orderBy}`;
    const totSql = `SELECT ${cells.join(', ')} FROM (${AGG.base})`;
    const cntSql = `SELECT COUNT(*) FROM (SELECT ${dimSel} FROM (${AGG.base}) GROUP BY ${dimSel})`;
    if (String(req.query.all) === '1') {
      const [rows, tot] = await Promise.all([sf.query(`${grpSql} LIMIT 500000`, binds), sf.queryOne(totSql, binds)]);
      return res.json({ rows, months, totals: tot || {}, total_rows: rows.length });
    }
    const [rows, tot, cnt] = await Promise.all([
      sf.query(`${grpSql} LIMIT ${limit} OFFSET ${offset}`, binds),
      sf.queryOne(totSql, binds),
      sf.scalar(cntSql, binds),
    ]);
    return res.json({ rows, months, totals: tot || {}, total_rows: Number(cnt || 0) });
  }

  /* ── pivot=1 — MONTH ACROSS THE COLUMNS, pivoted HERE ─────────────────────────────
     Mirror of the branch in saleplan.js. One row per identity, every measure of the view
     repeated per month as "<MON-YYYY>|<MEASURE>". Conditional aggregation in one pass, and
     paging stays in SQL: 591,789 option lines collapse to ~42 k pivot rows, so the browser
     holds a page instead of the whole table. Without this the page fell back to fetching
     all=1 and regrouping client-side — which the mirror's own LIMIT 500000 silently
     truncated, and which no filter could rescue at All Categories.

     Month labels come from the scoped DATA, ordered by the real date, and are whitelisted to
     MON-YYYY before being interpolated as an alias; measures and identity are literals here.
     MAX() is exact because one identity x month has a single row (the table's own key). */
  if (String(req.query.pivot) === '1') {
    const PIVOT = isOptionPr
      ? { id: ['RDC_CD', 'RDC_NM', 'MAJ_CAT', 'RNG_SEG', 'OPT_NO'],
          measures: ['TTL_OPT', 'BGT_OP_ST_CNT', 'BGT_OP_SALE_Q', 'PUR_ST_CNT', 'PUR_OP_QTY'] }
      : isOptions
        ? { id: ['RDC_CD', 'RDC_NM', 'ST_CD', 'ST_NM', 'MAJ_CAT', 'SSN', 'RNG_SEG'],
            measures: ['ACC_DENSITY', 'SEG_CONT_PCT', 'SEG_DISP_Q', 'SEG_SALE_Q', 'SEG_SALE_NX_Q',
                       'MBQ', 'ST_OPT_CNT', 'PER_OPT_SALE_Q', 'PER_OPT_MBQ', 'ST_STK_Q',
                       'NT_ACT_STK_Q', 'NET_OP_STK_Q', 'TRF_IN_STK_Q', 'BTM_UP_TRF_IN',
                       'DC_STK_Q', 'TTL_GRT_Q', 'OP_GRT_QTY', 'NT_ACT_GRT_STK',
                       'GRT_CONS_PCT', 'GRT_Q', 'TTL_DC_STK_Q',
                       'REV_DC_STK', 'FINAL_PUR_Q',
                       'PUR_Q_OPT', 'PUR_PER_OPT_Q', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
                       'BGT_DC_CL_STK_Q', 'BGT_GRT_CL_STK_Q'] }
        : null;
    if (!PIVOT) return res.status(422).json({ error: `pivot is not available for source '${source}'` });

    const monthRows = await sf.query(`
      SELECT DISTINCT MONTH_YEAR, ${isOptionPr ? 'MONTH_DATE' : MONTH_DATE_EXPR} AS MD
      FROM ${TABLE} ${where} ORDER BY MD`, binds);
    const monthList = monthRows
      .map(r => String(r.MONTH_YEAR || '').toUpperCase())
      .filter(m => /^[A-Z]{3}-\d{4}$/.test(m));
    if (!monthList.length) {
      return res.json({ data: [], total: 0, page: 1, limit, months: [], measures: PIVOT.measures });
    }
    const idList = PIVOT.id.join(', ');
    const cells  = monthList.flatMap(m => PIVOT.measures.map(
      k => `MAX(CASE WHEN UPPER(MONTH_YEAR) = '${m}' THEN ${k} END) AS "${m}|${k}"`)).join(',\n             ');
    const pivotSel = `
      SELECT ${idList},
             ${cells}
      FROM ${TABLE} ${where}
      GROUP BY ${idList}
      ORDER BY ${idList}`;
    if (String(req.query.all) === '1') {
      const rows = await sf.query(`${pivotSel} LIMIT 500000`, binds);
      return res.json({ data: rows, total: rows.length, page: 1, limit: rows.length,
                        months: monthList, measures: PIVOT.measures });
    }
    const [ptotal, prows] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM (SELECT ${idList} FROM ${TABLE} ${where} GROUP BY ${idList})`, binds),
      sf.query(`${pivotSel} LIMIT ${limit} OFFSET ${offset}`, binds),
    ]);
    return res.json({ data: prows, total: Number(ptotal || 0), page, limit,
                      months: monthList, measures: PIVOT.measures });
  }

  /* xlsx=1 — Export XLSX (Plan Management > MAJ SEG OPTION PR, 24-Nov-2026), the same
     button the MAJ CAT Purchase grid has. Same TABLE + WHERE + ORDER as this read, so the
     file is exactly the rows the grid shows. Streamed row by row (sf.stream + ExcelJS
     WorkbookWriter) — never held in memory. `cols` = the grid's visible column keys in
     on-screen order, `labels` their headers; numbers are written as numbers. Capped at
     1,000,000 rows, one sheet. */
  if (String(req.query.xlsx) === '1') {
    const ExcelJS = require('exceljs');
    const cnt = Number(await sf.scalar(`SELECT COUNT(*) FROM ${TABLE} ${where}`, binds) || 0);
    if (cnt > 1000000) {
      return res.status(413).json({ error: `${cnt.toLocaleString('en-IN')} rows match — narrow the filters to 1,000,000 or fewer to export.` });
    }
    let keys = String(req.query.cols || '').split(',').map(s => s.trim().toUpperCase()).filter(k => IDENT.test(k));
    let labels = [];
    try { labels = JSON.parse(req.query.labels || '[]'); } catch (_) { labels = []; }
    const name = `option-pr_${RAW}_${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true, useSharedStrings: true });
    const ws = wb.addWorksheet(isOptionPr ? 'Option PR' : isOptions ? 'Options' : 'BATTA');
    let started = false;
    await sf.stream(`${SEL} LIMIT 1000000`, binds, (r) => {
      if (!started) {
        if (!keys.length) keys = Object.keys(r).filter(k => k !== 'RUN_BY' && k !== 'RUN_AT');
        ws.columns = keys.map((k, i) => ({ header: labels[i] || k, key: k, width: Math.max(10, String(labels[i] || k).length + 2) }));
        ws.getRow(1).font = { bold: true };
        started = true;
      }
      ws.addRow(keys.map(k => {
        // MONTH is written as the month START date, as on the grid (MAJ CAT format).
        if (k === 'MONTH_YEAR' && r.MONTH_DATE) {
          const d = r.MONTH_DATE instanceof Date ? r.MONTH_DATE.toISOString() : String(r.MONTH_DATE);
          return d.slice(0, 10);
        }
        const v = r[k];
        return (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)) && !/^0\d/.test(v)) ? Number(v) : v;
      })).commit();
    });
    if (!started) ws.addRow(keys.length ? keys : ['No rows']).commit();
    ws.commit();
    await wb.commit();
    return;
  }

  if (String(req.query.all) === '1') {
    const rows = await sf.query(`${SEL} LIMIT 500000`, binds);
    return res.json({ data: rows, total: rows.length, page: 1, limit: rows.length });
  }
  const [total, rows] = await Promise.all([
    sf.scalar(`SELECT COUNT(*) FROM ${TABLE} ${where}`, binds),
    sf.query(`${SEL} LIMIT ${limit} OFFSET ${offset}`, binds),
  ]);
  res.json({ data: rows, total: Number(total || 0), page, limit });
}));

/* ============================================================================
   PART 5 — CO OPTION PR (Stage 2)  —  the port of co_opt_pr.py
   ----------------------------------------------------------------------------
   Stage 1 (OPT_PR_CALC_CTE, above) gives one row per Store x MAJ_CAT x RNG_SEG
   x Month with OPT_PR_QTY + OPT_CNT. Stage 2 turns that into the four `CO …`
   sheets of 01-MAJCAT SEG OPT PR WORKING-KOL.xlsb:

       CO-MAJCAT            -> view='majcat'
       CO OPT CREATE        -> view='options'
       CO OPTION-PR         -> view='optionpr'
       CO-OPT-PR WITH BATTA -> view='batta'

   WHY THIS ONE IS HAND-WRITTEN AND STAGE 1 IS NOT
   Stage 1 is embedded verbatim and rewritten by RULES, because a byte-identical
   copy of saleplan.js's T-SQL is what makes drift visible. That works because
   Stage 1 needs exactly four rewrites. Stage 2 does not: it leans on
   DATEFROMPARTS, IIF, RIGHT('000'+…), TRY_CAST, TOP (n), sys.all_objects and a
   #temp WHILE loop — constructs with no regex-shaped Snowflake equivalent. A
   rule list long enough to cover them would be a hand translation wearing a
   costume, and its occurrence counts would be the only thing under review.

   So the SQL below is written for Snowflake directly, CTE-for-CTE and
   comment-for-comment against ml-engine/app/routes/co_opt_pr.py:207-736, which
   stays the reference. Every deviation is one of these, and each is marked at
   its site:

     D1  MONTH_DATE is READ, not parsed. The SEG views already expose a real
         MONTH_DATE column, so the 12-branch CASE + DATEFROMPARTS around
         LEFT(MONTH_YEAR,3) is simply not needed. Same value, no parse.
     D2  `nums` comes from GENERATOR(ROWCOUNT => CO_MAX_OPT), not a TOP over
         sys.all_objects. Same 1..N, without reading a system catalogue.
     D3  RIGHT('000' + CAST(n AS VARCHAR(3)), 3) -> RIGHT('000' || n::VARCHAR, 3).
         Deliberately NOT LPAD: T-SQL RIGHT keeps the LAST 3 characters when the
         number overflows the pad, Snowflake LPAD keeps the FIRST 3. Identical
         below 1000 and identical to the original above it.
     D4  The #co_chain WHILE loop is unrolled in Node into one UPDATE block per
         month, inside a single sf.batch(). Snowflake has no procedural WHILE in
         plain SQL, and the loop bound is small and known (see coMonthSpan).
     D5  There is no Snowflake CO_OPT_OPTIONS_RUN table (aksRegistry.optpr notes
         it has no home), but GLD_CO_OPT_OPTIONS_RESULT kept its per-row RUN_SCOPE
         column. So run metadata is written on the rows, and RUN_ID is a
         timestamp rather than MAX(RUN_ID)+1 — which also removes a full scan of
         an 11.7 M-row table from inside the store transaction.

   PARITY IS NOT CLAIMED. Stage 1 has a 481,344-cell parity result behind it
   (docs/AKASH_OPTPR_CTE_TRANSLATION.md 8.3). Stage 2 has NOT been run against
   SQL Server side by side, because this port is the first time it can be. The
   arithmetic is transcribed, not re-derived, but "transcribed correctly" is a
   claim only a parity run can settle. The page says so too, until someone records
   that run and flips computeVerified in frontend/src/services/akashApi.js.
   ========================================================================== */

const CO_VIEWS = ['majcat', 'options', 'optionpr', 'batta'];

/* ── Stage-1 head, multi-select ────────────────────────────────────────────
   Stage 1's CTE filters with single equals (col = @param) because the OPT PR
   page is single-select. The CO page is MULTI-select on four of the five, so
   those four predicates become the ARRAY_CONTAINS/SPLIT form — the same rewrite
   co_opt_pr.py:58-69 does with STRING_SPLIT, and the reason splitListPredicate
   exists. ST_CD is untouched: the CO views roll up ALL stores, so @st_cd is
   always NULL here.

   Counted, for the same reason the RULES are counted: a Stage-1 edit that drops
   one of these predicates would silently widen every CO result to all months.
   -------------------------------------------------------------------------- */
const CO_HEAD = (() => {
  let sql = OPT_PR_CALC_CTE;
  for (const [col, param] of [['MONTH_YEAR', 'month_year'], ['MAJCAT', 'maj_cat'],
                              ['RNG_SEG', 'rng_seg'], ['RDC_CD', 'rdc_cd']]) {
    // \s* because the T-SQL pads these predicates to align the = signs
    // (`MAJCAT      = @maj_cat`), exactly as co_opt_pr.py:58-69 allows for.
    const find = new RegExp(`\\b${col}\\s*=\\s*@${param}\\b`, 'g');
    const n = (sql.match(find) || []).length;
    if (n !== 2) {
      throw new Error(
        `[aks-opt-pr] CO_HEAD: expected exactly 2 "${col} = @${param}" predicates in ` +
        `OPT_PR_CALC_CTE (one per side of the FULL OUTER JOIN), found ${n}. Stage 1 has ` +
        `changed shape — re-check the CO multi-select rewrite before trusting a CO result.`);
    }
    sql = sql.replace(find, `ARRAY_CONTAINS(${col}::VARIANT, SPLIT(@${param}, '|'))`);
  }
  return sql;
})();

/* Stage-2 source tables that are NOT in OPT_PR_TABLE_MAP — they belong to other
   phases. Named here rather than inlined so the whole Stage-2 source list is one
   readable block, and so a missing one is a load-time error, not a runtime one. */
const CO_SRC = {
  SALE_SEG: SLV('SLV_MTF_REV_SALE_QTY_SEG'),   // P4 view over SLV_MTF_REV_SALE_QTY_SEG_W
  DISP_SEG: SLV('SLV_MTF_REV_DISP_QTY_SEG'),   // P4 view — carries REV_DISP_QTY
  PRODUCT:  SLV('SLV_DIM_PRODUCT'),            // dbo.PRODUCT_MASTER (ACC_DENSITY)
  // co_stores IS the OPT PR store universe and it filters on RDC_CD -- which the 39
  // non-store plants added by db-script 337 all carry. Planning view, not the raw table.
  STORE:    SLV('VW_DIM_STORE_PLANNING'),      // dbo.ST_MASTER (ST_NM, RDC_CD, RDC_NM)
  // The Sub-Stock (SEG) snapshots — co_stk and co_dcg read THESE now, not ST_STK / DC_GRT.
  // Both are dated snapshots in THOUSANDS, so both are x1000'd and filtered to the latest
  // SNAP_DATE. See the notes on those two CTEs for the measured drift that motivated it.
  ST_STK_SEG: SLV('SLV_MTF_SUB_ST_STK_SEG'),
  DC_STK_SEG: SLV('SLV_MTF_SUB_DC_STK_SEG'),
  // Kept mapped: other views/endpoints on this file still reference them, and they remain
  // Stage-1 inputs. They are no longer read by the Options chain.
  ST_STK:   T['dbo.OPT_PR_ST_STK'],
  DC_GRT:   T['dbo.OPT_PR_DC_GRT_STK'],
  // OPT_PR_GRT_CONSIDERATION: no longer read by the Options chain -- GRT-CONS-Q is
  // computed (co_alloc). Kept mapped because the upload/preflight endpoints below still
  // reference it and it remains a listed Stage-1 table.
  GRT_CONS: T['dbo.OPT_PR_GRT_CONSIDERATION'],
  // GRT CONS % (Excel col 15) now comes from the Transfer-In (Monthly) "GRT Contribution %"
  // upload, keyed SEASON x MONTH. It replaced dbo.OPT_PR_GRT_CONS_PCT here (still a Stage-1
  // input, still mapped above), which holds FY 2027-28 only and so fed the 25% fallback to
  // every FY 2026-27 row -- see the header note.
  GRT_CONTRIB: SLV('SLV_MTF_GRT_CONTRIBUTION_LONG'),
};

/* Ceiling on option lines per RDC x MAJ_CAT x SEG x MONTH. It sizes every `nums`
   CTE below and the TTL_OPT clamp in co_majcat. It was 200 until 2026-09-26 — a
   leftover of the T-SQL TOP (200) number trick, not a business rule — and the chain
   views, whose TTL_OPT is NOT clamped, silently dropped options 201+ (LS_NAIL_PAINT E:
   TTL_OPT 252, 200 rows; 36 groups, 1,284 option rows on the 2026-09-24 run). Max
   ST_OPT_CNT in GLD_CO_OPT_OPTIONS_RESULT measured 252 on 2026-09-26.
   999 is the hard limit: OPT_NO is 3 digits (RIGHT('000' || N, 3)), so N = 1000
   would collide with 000. Same value in co_opt_pr.py (CO_MAX_OPT). */
const CO_MAX_OPT = 999;

/* ── Stage-2 shared tail — co_opt_pr.py:207-418 ──────────────────────────── */
const CO_TAIL = `
, co_store AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, ST_CD,
           COALESCE(OPT_PR_QTY, 0) AS OPT_PR_QTY,
           COALESCE(OPT_CNT, 0)    AS OPT_CNT
    FROM calc
    WHERE COALESCE(OPT_PR_QTY, 0) > 0
),
co_roll AS (
    -- [EXACT] CO-MAJCAT MAX / AVG(ST>10) / MIN(ST>10)  +  TTL_OPT source (MAX OPT_CNT)
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR,
           COUNT(*)                                                AS ST_CNT,
           MAX(OPT_PR_QTY)                                         AS MAX_OPT_PR_Q,
           CASE WHEN COUNT(*) > 10 THEN AVG(OPT_PR_QTY) ELSE 0 END AS AVG_OPT_PR_Q,
           CASE WHEN COUNT(*) > 10 THEN MIN(OPT_PR_QTY) ELSE 0 END AS MIN_OPT_PR_Q,
           SUM(OPT_PR_QTY)                                         AS TTL_PR_Q,
           CAST(MAX(OPT_CNT) AS INT)                               AS TTL_OPT_RAW
    FROM co_store
    GROUP BY MAJ_CAT, RNG_SEG, MONTH_YEAR
),
co_band AS (
    -- [EXACT] band tiers from MAX + AVG. band_round = the MROUND multiple (500 = Excel-exact;
    -- RNG4's 500/1000 tiers and the 2000 AVG cutover scale as 1x / 2x / 4x of it).
    SELECT *,
           CASE WHEN ROUND(MAX_OPT_PR_Q * 0.80 / @band_round, 0) * @band_round > RNG4_PR_Q
                THEN ROUND(MAX_OPT_PR_Q * 0.80 / @band_round, 0) * @band_round ELSE 0 END AS RNG1_PR_Q
    FROM (
        SELECT *,
               CASE WHEN AVG_OPT_PR_Q > 0
                    THEN CASE WHEN AVG_OPT_PR_Q > 4 * @band_round THEN 2 * @band_round ELSE @band_round END
                    ELSE 0 END AS RNG4_PR_Q
        FROM co_roll
    ) a
),
co_band2 AS (
    SELECT *,
           CASE WHEN ROUND(MAX_OPT_PR_Q * 0.60 / @band_round, 0) * @band_round > RNG4_PR_Q
                 AND ROUND(MAX_OPT_PR_Q * 0.60 / @band_round, 0) * @band_round < RNG1_PR_Q
                THEN ROUND(MAX_OPT_PR_Q * 0.60 / @band_round, 0) * @band_round ELSE 0 END AS RNG2_PR_Q
    FROM co_band
),
co_band3 AS (
    SELECT *,
           CASE WHEN ROUND(MAX_OPT_PR_Q * 0.35 / @band_round, 0) * @band_round > RNG4_PR_Q
                 AND ROUND(MAX_OPT_PR_Q * 0.35 / @band_round, 0) * @band_round
                     < CASE WHEN RNG2_PR_Q = 0 THEN RNG1_PR_Q ELSE RNG2_PR_Q END
                THEN ROUND(MAX_OPT_PR_Q * 0.35 / @band_round, 0) * @band_round ELSE 0 END AS RNG3_PR_Q
    FROM co_band2
),
co_majcat AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, ST_CNT,
           MAX_OPT_PR_Q, AVG_OPT_PR_Q, MIN_OPT_PR_Q,
           RNG1_PR_Q, RNG2_PR_Q, RNG3_PR_Q, RNG4_PR_Q,
           TTL_PR_Q,
           CASE WHEN TTL_OPT_RAW < 1 THEN 1
                WHEN TTL_OPT_RAW > ${CO_MAX_OPT} THEN ${CO_MAX_OPT}
                ELSE TTL_OPT_RAW END AS TTL_OPT
    FROM co_band3
),
co_cnt AS (
    -- [APPROX] band option-counts: stores whose OPT_PR_QTY falls in each tier
    -- (the Excel XLOOKUP for these points at a DELETED sheet, #REF!).
    SELECT m.MAJ_CAT, m.RNG_SEG, m.MONTH_YEAR, m.ST_CNT, m.TTL_OPT,
           m.MAX_OPT_PR_Q, m.AVG_OPT_PR_Q, m.MIN_OPT_PR_Q,
           m.RNG1_PR_Q, m.RNG2_PR_Q, m.RNG3_PR_Q, m.RNG4_PR_Q, m.TTL_PR_Q,
           SUM(CASE WHEN m.RNG1_PR_Q > 0 AND s.OPT_PR_QTY >= m.RNG1_PR_Q THEN 1 ELSE 0 END) AS CNT1,
           SUM(CASE WHEN m.RNG2_PR_Q > 0 AND s.OPT_PR_QTY >= m.RNG2_PR_Q
                     AND (m.RNG1_PR_Q = 0 OR s.OPT_PR_QTY < m.RNG1_PR_Q) THEN 1 ELSE 0 END) AS CNT2,
           SUM(CASE WHEN m.RNG3_PR_Q > 0 AND s.OPT_PR_QTY >= m.RNG3_PR_Q
                     AND (CASE WHEN m.RNG2_PR_Q = 0 THEN m.RNG1_PR_Q ELSE m.RNG2_PR_Q END = 0
                          OR s.OPT_PR_QTY < CASE WHEN m.RNG2_PR_Q = 0 THEN m.RNG1_PR_Q ELSE m.RNG2_PR_Q END)
                    THEN 1 ELSE 0 END) AS CNT3,
           SUM(CASE WHEN m.RNG4_PR_Q > 0 AND s.OPT_PR_QTY >= m.RNG4_PR_Q
                     AND (m.RNG3_PR_Q = 0 OR s.OPT_PR_QTY < m.RNG3_PR_Q)
                     AND (m.RNG3_PR_Q > 0 OR m.RNG2_PR_Q = 0 OR s.OPT_PR_QTY < m.RNG2_PR_Q)
                    THEN 1 ELSE 0 END) AS CNT4
    FROM co_majcat m
    JOIN co_store s
      ON s.MAJ_CAT = m.MAJ_CAT AND s.RNG_SEG = m.RNG_SEG AND s.MONTH_YEAR = m.MONTH_YEAR
    GROUP BY m.MAJ_CAT, m.RNG_SEG, m.MONTH_YEAR, m.ST_CNT, m.TTL_OPT,
             m.MAX_OPT_PR_Q, m.AVG_OPT_PR_Q, m.MIN_OPT_PR_Q,
             m.RNG1_PR_Q, m.RNG2_PR_Q, m.RNG3_PR_Q, m.RNG4_PR_Q, m.TTL_PR_Q
),
nums AS (
    -- [D2] 1..CO_MAX_OPT. GENERATOR replaces a TOP over sys.all_objects.
    SELECT SEQ4() + 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => ${CO_MAX_OPT}))
),
co_opt AS (
    -- one row per option (seq 1..TTL_OPT).
    -- [EXACT] PR by cumulative band counts (CO OPTION-PR col BM nested IF).
    SELECT c.MAJ_CAT, c.RNG_SEG, c.MONTH_YEAR, c.ST_CNT, c.TTL_OPT,
           n.N                                            AS OPT_SEQ,
           RIGHT('000' || n.N::VARCHAR, 3)                AS OPT_NO,   -- [D3]
           CASE WHEN n.N <= c.CNT1                            THEN 1
                WHEN n.N <= c.CNT1 + c.CNT2                   THEN 2
                WHEN n.N <= c.CNT1 + c.CNT2 + c.CNT3          THEN 3
                WHEN n.N <= c.CNT1 + c.CNT2 + c.CNT3 + c.CNT4 THEN 4
                ELSE 0 END                                 AS RNG_BAND,
           CASE WHEN n.N <= c.CNT1                            THEN c.RNG1_PR_Q
                WHEN n.N <= c.CNT1 + c.CNT2                   THEN c.RNG2_PR_Q
                WHEN n.N <= c.CNT1 + c.CNT2 + c.CNT3          THEN c.RNG3_PR_Q
                WHEN n.N <= c.CNT1 + c.CNT2 + c.CNT3 + c.CNT4 THEN c.RNG4_PR_Q
                ELSE 0 END                                 AS OPT_PR_Q,
           CEIL(CAST(c.ST_CNT AS FLOAT) / c.TTL_OPT)      AS OPT_ST_CNT
    FROM co_cnt c
    JOIN nums n ON n.N <= c.TTL_OPT
),
co_st_sale AS (
    -- Store-level segment sale. Source: Transfer-In Sub-Level "Sale Qty (SEG)"
    -- where SALE_QTY = store sale x that store's own RDC CONT_PCT.
    -- [D1] MONTH_DATE read from the view instead of parsed out of MONTH_YEAR.
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, MONTH_YEAR, MONTH_DATE,
           SUM(CAST(SALE_QTY AS FLOAT))  AS SEG_SALE_Q,
           AVG(CAST(CONT_PCT AS FLOAT))  AS SALE_CONT_PCT
    FROM ${CO_SRC.SALE_SEG}
    WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
      AND ${splitListPredicate('MAJ_CAT', 'maj_cat')}
      AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
      AND ${splitListPredicate('MONTH_YEAR', 'month_year')}
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR, MONTH_DATE
),
co_st_sale_nx AS (
    -- NEXT-month sale pool for the MBQ cover term. NO month filter: the cover
    -- month is usually outside the page's month selection.
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, MONTH_DATE,
           SUM(CAST(SALE_QTY AS FLOAT)) AS SEG_SALE_Q
    FROM ${CO_SRC.SALE_SEG}
    WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
      AND ${splitListPredicate('MAJ_CAT', 'maj_cat')}
      AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_DATE
),
co_st_disp AS (
    -- Store-level segment display (REV_DISP_QTY). Source: Sub-Level "Display Qty (SEG)".
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, MONTH_YEAR, MONTH_DATE,
           SUM(CAST(REV_DISP_QTY AS FLOAT)) AS SEG_DISP_Q,
           AVG(CAST(CONT_PCT AS FLOAT))     AS DISP_CONT_PCT
    FROM ${CO_SRC.DISP_SEG}
    WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
      AND ${splitListPredicate('MAJ_CAT', 'maj_cat')}
      AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
      AND ${splitListPredicate('MONTH_YEAR', 'month_year')}
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR, MONTH_DATE
),
co_catseg AS (
    -- The MAJ_CAT x SEG universe, from the data under the current filter.
    SELECT MAJ_CAT, RNG_SEG FROM co_st_sale
    UNION
    SELECT MAJ_CAT, RNG_SEG FROM co_st_disp
),
co_stores AS (
    -- EVERY store in the master, not only the ones carrying data. Mirrors co_opt_pr.py
    -- co_stores (2026-08-21). Measured on MSSQL / M_TEES_HS: the master holds 666 stores but
    -- only 615 appear in the SEG tables; the missing 51 are all STATUS = 'UPC' (upcoming)
    -- with no sale row for ANY category. Keying off the SEG tables dropped them.
    --
    -- The RDC filter lives here because RDC_CD is a master column and this is now the only
    -- place the store universe is decided — the CLUSTER / DC picker must still narrow.
    SELECT ST_CD
    FROM ${CO_SRC.STORE}
    WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
),
co_keys AS (
    -- Every store x every MAJ_CAT x SEG in scope. A store with no history for a segment
    -- reads zeros (MBQ 0 -> ST_OPT_CNT 0 -> TRF_IN 0) and contributes nothing to
    -- BTM_UP_TRF_IN, so it is visible without moving any total.
    --
    -- ponytail: CROSS JOIN, so stores x catsegs rather than the sparse populated set. One
    -- category is ~666 x 4 keys; "All Categories" is 666 x ~1,300 catsegs x months, which
    -- measured 10.1 M rows on MSSQL. Run per category, or narrow co_stores by STATUS.
    SELECT s.ST_CD, cs.MAJ_CAT, cs.RNG_SEG
    FROM co_stores s
    CROSS JOIN co_catseg cs
),
co_months AS (
    -- Every month in the filtered window, from the data. Keyed on MONTH_DATE with
    -- MIN(MONTH_YEAR) so two spellings of one month collapse to a single grid column.
    SELECT MONTH_DATE, MIN(MONTH_YEAR) AS MONTH_YEAR
    FROM (SELECT MONTH_DATE, MONTH_YEAR FROM co_st_sale
          UNION
          SELECT MONTH_DATE, MONTH_YEAR FROM co_st_disp) m
    GROUP BY MONTH_DATE
),
co_grid AS (
    -- DENSE store x MAJ_CAT x SEG x MONTH grid. Mirrors co_opt_pr.py co_grid (2026-08-21):
    -- no month may be skipped.
    --
    -- WHY. co_st used to be a FULL OUTER JOIN of sale and display, so a store-month with
    -- neither produced NO ROW — the SEG views are built WHERE the measure IS NOT NULL, so a
    -- month the store did not trade is simply absent. Measured on MSSQL,
    -- DH24 / HD22 / M_TEES_HS / V: AUG, SEP, OCT, then FEB, MAR, APR, MAY — NOV, DEC and JAN
    -- missing, a seasonal gap for half-sleeve tees.
    --
    -- It also BROKE THE STOCK CHAIN. MSEQ is a DENSE_RANK over MONTH_DATE across the whole
    -- result set, so the NOV/DEC/JAN iterations of the carry loop still ran; for this store
    -- the carry's INNER JOIN on MSEQ-1 matched nothing, ST_STK_Q was never written and the
    -- row kept the uploaded seed:
    --     OCT-26 closing   925.9
    --     FEB-27 opening 2,160.0   <- the seed, not 925.9
    -- Densifying fixes both — the month appears, and MSEQ-1 always finds a row.
    SELECT k.ST_CD, k.MAJ_CAT, k.RNG_SEG, m.MONTH_DATE, m.MONTH_YEAR
    FROM co_keys k
    CROSS JOIN co_months m
),
co_st AS (
    -- One row per STORE x MAJ_CAT x SEG x MONTH, for EVERY month in the window (co_grid).
    -- SEG source tables hold values in
    -- THOUSANDS, so sale/disp are shown x1000 (unit level):
    --   SEG_SALE_Q / SEG_DISP_Q = store SEG value x 1000
    --   SEG_SALE_NX_Q  = NEXT month's sale. NOT part of MBQ; a reported column only.
    --   ST_OPT_CNT     = ROUND(SEG_DISP_Q(x1000) / ACC_DENSITY, 0)
    --   PER_OPT_SALE_Q = SEG_SALE_Q / ST_OPT_CNT
    --   MBQ            = SEG_DISP_Q + SEG_SALE_Q                   [spec col M: =J+K]
    --                    ONE month of cover, matching "option-pr_options TEMP.xlsb".
    --                    REVIEWED AND KEPT 2026-08-14. Measured on M_JEANS (28,820
    --                    store-rows): 6,176 (21.4%) have DISP=0 AND SALE=0 -> MBQ=0, and
    --                    the store-month drops out entirely (TRF_IN_Q gated to 0 by the
    --                    MBQ=0 branch, ST_OPT_CNT=0, PER_OPT_MBQ NULL). 948 of them have
    --                    next-month sale and would be rescued by folding SEG_SALE_NX_Q
    --                    back in; that was put to the business and DECLINED. The 21%
    --                    dropout is INTENDED. Same note in co_opt_pr.py.
    --   PER_OPT_MBQ    = MBQ / ST_OPT_CNT
    SELECT g.ST_CD                                  AS ST_CD,
           sm.ST_NM                                 AS ST_NM,
           sm.RDC_CD                                AS RDC_CD,
           sm.RDC_NM                                AS RDC_NM,
           g.MAJ_CAT                                AS MAJ_CAT,
           g.RNG_SEG                                AS RNG_SEG,
           g.MONTH_YEAR                             AS MONTH_YEAR,
           g.MONTH_DATE                             AS MONTH_DATE,
           COALESCE(sa.SALE_CONT_PCT, di.DISP_CONT_PCT, 0) AS SEG_CONT_PCT,
           COALESCE(acc.OPT_DISP_Q, 0)              AS ACC_DENSITY,
           COALESCE(acc.SSN, '')                    AS SSN,
           COALESCE(sa.SEG_SALE_Q, 0) * 1000.0      AS SEG_SALE_Q,
           COALESCE(nx.SEG_SALE_Q, 0) * 1000.0      AS SEG_SALE_NX_Q,
           COALESCE(di.SEG_DISP_Q, 0) * 1000.0      AS SEG_DISP_Q,
           ROUND(COALESCE(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0) AS ST_OPT_CNT,
           COALESCE(sa.SEG_SALE_Q, 0) * 1000.0
             / NULLIF(ROUND(COALESCE(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0), 0) AS PER_OPT_SALE_Q,
           -- MBQ = DISP-Q + CM-SALE-Q [spec col M, =+J2+K2]. TWO terms.
           -- NM-SALE-Q is NOT part of MBQ — business rule, final. It stays a reported
           -- column only. The workbook's cached data used three terms, so its numbers
           -- cannot be reproduced under this rule; that divergence is accepted and the
           -- full explanation is in co_opt_pr.py. Do not add nx.SEG_SALE_Q.
           (COALESCE(sa.SEG_SALE_Q, 0) + COALESCE(di.SEG_DISP_Q, 0)) * 1000.0 AS MBQ,
           (COALESCE(sa.SEG_SALE_Q, 0) + COALESCE(di.SEG_DISP_Q, 0)) * 1000.0
             / NULLIF(ROUND(COALESCE(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0), 0) AS PER_OPT_MBQ
    -- The GRID drives the row set now, not the sale/display tables — that is what keeps a
    -- dead month on the grid. Both measures are LEFT JOINed and every read of them is
    -- already COALESCE'd, so a gap month lands as zeros rather than vanishing.
    FROM co_grid g
    LEFT JOIN co_st_sale sa
      ON sa.ST_CD = g.ST_CD AND sa.MAJ_CAT = g.MAJ_CAT
     AND sa.RNG_SEG = g.RNG_SEG AND sa.MONTH_DATE = g.MONTH_DATE
    LEFT JOIN co_st_disp di
      ON di.ST_CD = g.ST_CD AND di.MAJ_CAT = g.MAJ_CAT
     AND di.RNG_SEG = g.RNG_SEG AND di.MONTH_DATE = g.MONTH_DATE
    LEFT JOIN co_st_sale_nx nx
      ON nx.ST_CD = g.ST_CD AND nx.MAJ_CAT = g.MAJ_CAT AND nx.RNG_SEG = g.RNG_SEG
     AND nx.MONTH_DATE = DATEADD(MONTH, 1, g.MONTH_DATE)
    -- density from PRODUCT MASTER on MAJ_CAT (month- and store-independent) —
    -- grouped defensively in case a maj_cat ever carries multiple master rows.
    LEFT JOIN (
        SELECT MAJ_CAT, MAX(CAST(ACC_DENSITY AS FLOAT)) AS OPT_DISP_Q,
               -- SSN drives the NT-ACT GRT factor (Excel col 14). Exactly one SSN per
               -- MAJ_CAT in the master, so MAX() picks the value, it does not choose.
               MAX(SSN) AS SSN
        FROM ${CO_SRC.PRODUCT}
        GROUP BY MAJ_CAT
    ) acc
      ON acc.MAJ_CAT = g.MAJ_CAT
    LEFT JOIN ${CO_SRC.STORE} sm
      ON sm.ST_CD = g.ST_CD
)`;

/* ── Per-view final SELECT — co_opt_pr.py:462-736 ────────────────────────── */
const CO_VIEW_FINAL = {
  majcat: `
, final AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, ST_CNT,
           MAX_OPT_PR_Q, AVG_OPT_PR_Q, MIN_OPT_PR_Q,
           RNG1_PR_Q, RNG2_PR_Q, RNG3_PR_Q, RNG4_PR_Q
    FROM co_majcat
)`,

  options: `
, co_stk AS (
    -- Store opening stock (spec col Q) — the SEED only. This is month 1's OP-ST-STK; every
    -- later month's opening is the previous month's BGT-ST CL-STK-Q, written by the carry
    -- loop. So this CTE sets the start of the chain, nothing else.
    --
    -- Reads the Store Sub-Stock (SEG) snapshot, NOT OPT_PR_ST_STK — mirrors co_opt_pr.py
    -- co_stk (2026-08-21). OPT_PR_ST_STK is fed by a MANUAL, UPSERT-ONLY sync ("stores the
    -- snapshot does not cover keep their value"), so rows for stores that have left the
    -- snapshot are never cleared and the total only ever grows. Measured on MSSQL,
    -- M_TEES_HS, snapshot 2026-08-19:
    --     MTF_SUB_ST_STK_SEG   1,354.60 over 1,568 rows   <- the real snapshot
    --     OPT_PR_ST_STK        1,380.05 over 2,688 rows   <- +1,120 orphan store rows
    --
    -- x1000 (THOUSANDS, as the old table was). Latest SNAP_DATE only: the snapshot keeps
    -- history, so an unfiltered SUM would add every snapshot together.
    SELECT ST_CD, MAJ_CAT, RNG_SEG,
           SUM(CAST(STK_QTY AS FLOAT)) * 1000.0 AS ST_STK_Q
    FROM (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, STK_QTY,
               ROW_NUMBER() OVER (PARTITION BY ST_CD, MAJ_CAT, SUB_VALUE
                                  ORDER BY SNAP_DATE DESC) AS rn
        FROM ${CO_SRC.ST_STK_SEG}
        WHERE ${splitListPredicate('MAJ_CAT', 'maj_cat')}
          AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
    ) s
    WHERE s.rn = 1
    GROUP BY ST_CD, MAJ_CAT, RNG_SEG
),
co_need AS (
    -- [spec col T] per store x MAJ_CAT x SEG x MONTH row: each month row is its own
    -- Excel window (row MBQ = disp + this month's sale) minus store stock, floored 0.
    -- This IS the TRF-IN Stk Q column.
    -- REV algo (2026-11-24): subtracts NET OP-STK-Q = MAX(opening - NT-ACT, 0), where
    -- NT-ACT = opening x the season % of Algo Config (nt_pct_by_ssn, else the in/off-
    -- season factor) -- the same non-active rule the Transfer In plan applies.
    -- ST_NT_PCT is kept on the row so the month chain re-applies it to each opening.
    SELECT n.*,
           CASE WHEN n.MBQ = 0 THEN 0
                WHEN n.MBQ - n.NET_OP_Q0 > 0 THEN n.MBQ - n.NET_OP_Q0
                ELSE 0 END AS TRF_IN_Q
    FROM (
        SELECT c.*,
               COALESCE(k.ST_STK_Q, 0) AS ST_STK_Q0,
               {{ST_NT_PCT:c.SSN}} AS ST_NT_PCT,
               GREATEST(COALESCE(k.ST_STK_Q, 0)
                        - COALESCE(k.ST_STK_Q, 0) * {{ST_NT_PCT:c.SSN}}, 0) AS NET_OP_Q0
        FROM co_st c
        LEFT JOIN co_stk k
          ON k.ST_CD = c.ST_CD AND k.MAJ_CAT = c.MAJ_CAT AND k.RNG_SEG = c.RNG_SEG
    ) n
),
co_btm AS (
    -- [spec col U] BTM UP TRF IN = sum of TRF-IN Stk Q over the stores of the same
    -- RDC x MAJ_CAT x SEG x MONTH — month-wise bottom-up demand.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, SUM(TRF_IN_Q) AS BTM_UP_Q
    FROM co_need
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE
),
co_dcg AS (
    -- [spec col V] DC stock per RDC x MAJ_CAT x RNG_SEG. Keyed on RDC_CD ('DH24'/'DW01'),
    -- which is what co_alloc joins on.
    --
    -- THE KEY WAS WRONG UNTIL 2026-09-18. This CTE used to alias RDC_CD to GRT_CD and
    -- co_alloc joined that to c.RDC_NM, because the RETIRED source (OPT_PR_DC_GRT_STK) keyed
    -- on the RDC NAME. The SEG snapshot keys on the CODE, so 'DH24' was compared against
    -- 'FRKH' and nothing ever matched: all 15,152,832 rows of
    -- AKS_GOLD.GLD_CO_OPT_OPTIONS_RESULT carried DC_STK_Q = 0 AND TTL_GRT_Q = 0, which
    -- zeroed TTL-DC, GRT-CONS-Q, REV DC-STK and BGT-DC CL-STK-Q and left FINAL PUR Q as the
    -- undiscounted TRF-IN-Q. The GRT_CD alias is gone so the column cannot drift from its
    -- key again -- nothing outside this CTE ever read it.
    --
    -- Reads the DC Sub-Stock (SEG) snapshot, NOT OPT_PR_DC_GRT_STK — mirrors co_opt_pr.py
    -- co_dcg (2026-08-21). The old table is fed only by a manual 'DC_STK & GRT STK-Q.xlsx'
    -- upload and had drifted badly. Measured on MSSQL, FRKH / M_TEES_HS:
    --     seg   SEG snapshot (x1000)   OPT_PR_DC_GRT_STK
    --      E         103,210               147,684
    --      P          83,590               115,695
    --      SP         16,340                 6,527   <- the "lumpsum 6527" on the grid
    --      V          30,620               128,185
    -- The store side already read the SEG snapshot; the DC side had no such path, so it
    -- silently served whatever was last uploaded. Reading the snapshot needs no sync.
    --
    -- x1000: this snapshot is in THOUSANDS (measured avg 5.45, max 338.95) whereas
    -- OPT_PR_DC_GRT_STK was unit-level (avg 5,725, max 173,409). Latest SNAP_DATE only.
    --
    -- GRT_TTL_Q (TTL GRT Q) rides along on the SAME scan: this snapshot carries
    -- GRT_STK_Q beside DC_STK_Q at the same grain and the same vintage. It used to come
    -- from dbo.OPT_PR_DC_GRT_STK, a manual upload last written 2026-05-15 -- three months
    -- behind this snapshot, and disagreeing badly: FRKH / M_TEES_HS / SP read 4,447 units
    -- there against 28,936 here, which floored the pool closing at 0 from month 2 on
    -- because the consideration (9,114.8) exceeded the stale pool.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG,
           SUM(CAST(DC_STK_Q AS FLOAT)) * 1000.0  AS DC_STK_Q,
           SUM(CAST(GRT_STK_Q AS FLOAT)) * 1000.0 AS GRT_TTL_Q
    FROM (
        SELECT RDC_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, DC_STK_Q, GRT_STK_Q,
               ROW_NUMBER() OVER (PARTITION BY RDC_CD, MAJ_CAT, SUB_VALUE
                                  ORDER BY SNAP_DATE DESC) AS rn
        FROM ${CO_SRC.DC_STK_SEG}
        WHERE ${splitListPredicate('MAJ_CAT', 'maj_cat')}
          AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
    ) d
    WHERE d.rn = 1
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG
),
co_grtret AS (
    -- REV algo (2026-11-24): ST TO DC GRT -- stock the Season-End Excess lines of Algo
    -- Config took back from the stores, landing in the GRT pool of its cluster. Read from
    -- the MAJ x SEG Transfer In plan (MTF_IN_PLAN_SUB.SUMMER_GRT_Q, thousands -> units),
    -- arriving in the line's "use" month (blank = the month after), exactly as
    -- purchase_plan_month.py adds it to TTL GRT and OP GRT. Built by coAlgoSql.
{{GRT_RET_BODY}}
),
co_alloc AS (
    -- The cluster-level inputs to the GRT / DC block, joined once. GRT-CONS-Q [AB] is
    -- COMPUTED here, not read: it was the uploaded OPT_PR_GRT_CONSIDERATION figure until
    -- the workbook's own formula was read out of "option-pr_options TEMP.xlsb" (sheet
    -- ST-OPT TRF, row 4) with Excel COM:
    --
    --     AB = +MIN( V*30% , Y , MAX(X-Z,0)*AA )
    --          V  = BTM UP TRF IN   cluster demand -> release at most 30% of it
    --          Y  = OP GRT QTY      the pool opening -> cannot release what is not there
    --          X  = TTL GRT Q       the pool
    --          Z  = NT-ACT-GRT      the pool's non-active slice
    --          AA = GRT CONS %      the consideration % for this season x month
    --
    -- so the third cap is the ACTIVE pool times the consideration %. Y is the pool
    -- OPENING, so month 1 uses X (the final CTE sets OP_GRT_QTY = TTL GRT Q) and months 2+ are
    -- re-derived by coChainStatements once that opening has moved.
    --
    -- LEAST(), not MIN(): three columns of ONE row, not an aggregate. (The MSSQL engine
    -- has no LEAST on its version and spells this as MIN() over a VALUES table.)
    -- REV algo (2026-11-24): the three Purchase Plan settings of Algo Config replace the
    -- numbers that were fixed here, so Option PR and the Purchase Plan read ONE set:
    --   cap %         grt_trf_cap_by_month (month x season), else grt_trf_out_pct(_w)
    --   NT-ACT GRT %  grt_nt_act_pct_by_ssn, else grt_nt_act_in/off_pct    (was 10% / 30%)
    --   GRT CONS %    grt_cons_pct_by_month (month x season), else grt_cons_pct_default
    --                 (35%)                       (was the GRT Contribution upload, else 25%)
    -- The three %s ride on the row (GRT_CAP_PCT / GRT_NT_PCT / GRT_CONS_PCT_U) so the
    -- month chain re-applies them as the pool moves. GRT_ARR_U = returns arriving this
    -- month (co_grtret); month 1 ignores it, as the Purchase Plan does.
    SELECT c.*,
           COALESCE(b.BTM_UP_Q, 0)                                AS BTM_UP_U,
           COALESCE(d.GRT_TTL_Q, 0)                               AS GRT_TTL_U,
           {{GRT_NT_PCT:c.SSN}}                                   AS GRT_NT_PCT,
           COALESCE(d.GRT_TTL_Q, 0) * {{GRT_NT_PCT:c.SSN}}        AS NT_ACT_GRT_U,
           {{GRT_CONS_PCT:c.SSN:c.MONTH_DATE}}                    AS GRT_CONS_PCT_U,
           {{GRT_CAP_PCT:c.SSN:c.MONTH_DATE}}                     AS GRT_CAP_PCT,
           COALESCE(g.GRT_ARR_Q, 0)                               AS GRT_ARR_U,
           COALESCE(d.DC_STK_Q, 0)                                AS DC_U,
           LEAST(
             COALESCE(b.BTM_UP_Q, 0) * {{GRT_CAP_PCT:c.SSN:c.MONTH_DATE}},
             COALESCE(d.GRT_TTL_Q, 0),
             GREATEST(COALESCE(d.GRT_TTL_Q, 0)
                      - COALESCE(d.GRT_TTL_Q, 0) * {{GRT_NT_PCT:c.SSN}}, 0)
               * {{GRT_CONS_PCT:c.SSN:c.MONTH_DATE}}
           )                                                      AS GRT_U
    FROM co_need c
    LEFT JOIN co_btm b
      ON b.RDC_CD = c.RDC_CD AND b.MAJ_CAT = c.MAJ_CAT AND b.RNG_SEG = c.RNG_SEG
     AND b.MONTH_DATE = c.MONTH_DATE
    LEFT JOIN co_dcg d
      ON d.RDC_CD = c.RDC_CD AND d.MAJ_CAT = c.MAJ_CAT AND d.RNG_SEG = c.RNG_SEG
    LEFT JOIN co_grtret g
      ON g.RDC_CD = c.RDC_CD AND g.MAJ_CAT = c.MAJ_CAT AND g.RNG_SEG = c.RNG_SEG
     AND g.ARR_MD = c.MONTH_DATE
),
co_supply AS (
    -- [spec cols AC, AD] Cluster supply, then this store's pro-rata share of it:
    --     AC = OP-DC-STK-Q + GRT-CONS-Q
    --     AD = MAX(IFERROR(T/V, 0) * MIN(V, AC), 0)
    -- Its own CTE because both read GRT_U, which co_alloc has only just aliased.
    --
    -- REV_DC_RAW is deliberately left NULL when BTM_UP is 0 rather than being COALESCEd
    -- here. The purchase columns below subtract it, and NULL propagation is what makes
    -- them fall through to 0. COALESCE it only where a value is DISPLAYED.
    SELECT a.*,
           a.GRT_U + a.DC_U AS TTL_DC_U,
           a.TRF_IN_Q / NULLIF(a.BTM_UP_U, 0)
             * IFF(a.BTM_UP_U < a.GRT_U + a.DC_U,
                   a.BTM_UP_U, a.GRT_U + a.DC_U) AS REV_DC_RAW
    FROM co_alloc a
),
co_purq AS (
    -- [spec col Z] =MROUND(MAX(T2-Y2,0),1). Computed ONCE so AA and AB can reference
    -- it by column, the way the workbook chains Z -> AA -> AB by cell reference.
    -- SQL cannot alias within its own SELECT list, hence one CTE per link.
    SELECT a.*,
           ROUND(CASE WHEN a.TRF_IN_Q - a.REV_DC_RAW > 0
                      THEN (a.TRF_IN_Q - a.REV_DC_RAW)
                      ELSE 0 END, 0) AS PUR_Q
    FROM co_supply a
),
co_pur AS (
    -- [spec col AA] =+CEILING.MATH(IFERROR(Z2/P2,0),1), off the ROUNDED Z.
    SELECT p.*,
           CEIL(p.PUR_Q / NULLIF(p.PER_OPT_MBQ, 0)) AS PUR_OPT_CNT
    FROM co_purq p
),
final AS (
    -- Fully MONTH-WISE TRF-IN / purchase block: every row is one Excel window
    -- (store x MAJ_CAT x SEG x MONTH), mirroring the ST-TRF-IN PLAN month block.
    --   NT_ACT_STK_Q  [R]  = C-ART STK x season% x 0  -> always 0
    --   NET_OP_STK_Q  [S]  = MAX(opening - NT-ACT, 0)                    (units)
    --   TRF_IN_STK_Q  [T]  = IF(MBQ=0, 0, MAX(MBQ - NET OP-STK-Q, 0))    (units)
    --   BTM_UP_TRF_IN [U]  = sum of TRF-IN over the month's stores in the cluster
    --   DC_STK_Q [V] / GRT_Q [W] / TTL_DC_STK_Q [X] = GRT + DC
    --   REV_DC_STK    [Y]  = the allocation from co_alloc                (units)
    --   FINAL_PUR_Q   [Z]  = MROUND(MAX(T - Y, 0), 1)
    --   PUR_Q_OPT     [AA] = CEILING(Z / per-option MBQ)  (a COUNT — "PUR-OPT-CNT")
    --   PUR_PER_OPT_Q [AB] = Z / PUR-OPT-CNT (shown as "PER-OPT-PUR-Q")
    --   NET_ST_CL_STK_Q [AD] = MAX(T + S - K, 0), per row — NOT chained
    --   BGT_DC_CL_STK_Q [AE] = ROUND(MAX(X - sum of Y over the cluster, 0), 0)
    -- Units: EVERY column on this view is in UNITS.
    SELECT a.RDC_CD, a.RDC_NM, a.ST_CD, a.ST_NM, a.MAJ_CAT,
           -- SSN (season) sits beside MAJ_CAT because it IS a property of MAJ_CAT
           -- (PRODUCT MASTER, one per category) and it now drives two columns on this
           -- view: NT-ACT GRT STK's season factor and the GRT CONS % lookup.
           a.SSN,
           a.RNG_SEG, a.ACC_DENSITY, a.MONTH_YEAR,
           a.MONTH_DATE,   -- real date behind MONTH_YEAR — used to sort months chronologically
           a.SEG_CONT_PCT, a.SEG_SALE_Q, a.SEG_SALE_NX_Q, a.SEG_DISP_Q,
           a.ST_OPT_CNT, a.PER_OPT_SALE_Q, a.MBQ, a.PER_OPT_MBQ,
           a.ST_STK_Q0                               AS ST_STK_Q,
           -- [spec col R] REV algo (2026-11-24): opening x the Algo Config season %
           -- (nt_pct_by_ssn, else in/off-season factor) -- the Transfer In plan's rule.
           -- Was a literal 0.
           a.ST_STK_Q0 * a.ST_NT_PCT                 AS NT_ACT_STK_Q,
           -- [spec col S] MAX(opening - NT-ACT, 0) -- computed in co_need.
           a.NET_OP_Q0                               AS NET_OP_STK_Q,
           a.TRF_IN_Q                                AS TRF_IN_STK_Q,
           a.BTM_UP_U                                AS BTM_UP_TRF_IN,
           a.DC_U                                    AS DC_STK_Q,
           -- TTL GRT Q: the whole GRT stock pool for this cluster, from the DC
           -- Sub-Stock (SEG) snapshot (co_dcg) -- same scan and same vintage as
           -- OP-DC-STK-Q, so the two pool columns cannot disagree about their as-of date.
           a.GRT_TTL_U                               AS TTL_GRT_Q,
           -- OP GRT QTY: month 1 opens on the full pool; every later month opens on the
           -- PREVIOUS month's BGT-GRT CL-STK-Q (coChainStatements step 1c), exactly as
           -- OP-DC-STK-Q is carried from BGT-DC CL-STK-Q.
           a.GRT_TTL_U                               AS OP_GRT_QTY,
           -- [Excel col Z] NT-ACT GRT STK = TTL GRT Q x season %: the non-active slice
           -- of the pool -- stock that exists but is not available to release. REV algo
           -- (2026-11-24): the % is Algo Config's grt_nt_act_pct_by_ssn (else in/off %),
           -- the one the Purchase Plan reads. Computed in co_alloc because GRT-CONS-Q's
           -- third cap needs it too.
           a.NT_ACT_GRT_U                            AS NT_ACT_GRT_STK,
           -- [Excel col 15] GRT CONS % for this month, a FRACTION (0.35 = 35%). REV algo
           -- (2026-11-24): Algo Config "GRT CONS % & CAP" grid, month x season; a blank
           -- cell = grt_cons_pct_default (35%). Was the GRT Contribution upload, else 25%.
           a.GRT_CONS_PCT_U                          AS GRT_CONS_PCT,
           -- Carried for the month chain (coChainMonthSql), not shown on the grid:
           -- the store NT %, the GRT NT %, the GRT cap % and this month's GRT returns.
           a.ST_NT_PCT                               AS ST_NT_PCT,
           a.GRT_NT_PCT                              AS GRT_NT_PCT,
           a.GRT_CAP_PCT                             AS GRT_CAP_PCT,
           a.GRT_ARR_U                               AS GRT_ARR_Q,
           -- [Excel col AB] GRT-CONS-Q = MIN(BTM UP TRF IN x 30%, OP GRT QTY,
           -- MAX(TTL GRT Q - NT-ACT GRT STK, 0) x GRT CONS %) -- computed in co_alloc.
           -- Month 1 only; coChainStatements re-derives it for months 2+ once BTM UP and
           -- the pool opening have moved.
           a.GRT_U                                   AS GRT_Q,
           a.TTL_DC_U                                AS TTL_DC_STK_Q,
           -- [spec col Y] what this store actually RECEIVES out of DC + GRT.
           COALESCE(a.REV_DC_RAW, 0)                 AS REV_DC_STK,
           -- [spec col Z]  =MROUND(MAX(T2-Y2,0),1)            -- computed in co_purq
           a.PUR_Q                                    AS FINAL_PUR_Q,
           -- [spec col AA] =+CEILING.MATH(IFERROR(Z2/P2,0),1) -- computed in co_pur
           a.PUR_OPT_CNT                              AS PUR_Q_OPT,
           -- [spec col AB] =+IFERROR(Z2/AA2,0) — literally Z / AA by column reference.
           COALESCE(a.PUR_Q / NULLIF(a.PUR_OPT_CNT, 0), 0) AS PUR_PER_OPT_Q,
           -- [spec col AC] BGT-NT ACT-Q: closing twin of NT ACT-Q, also x0 -> literal 0.
           CAST(0.0 AS FLOAT)                         AS BGT_NT_ACT_Q,
           -- NET-ST CL-STK-Q [spec col AD] = MAX(T + S - K, 0), units. Computed PER ROW
           -- from this month's own opening: for MSEQ = 1 the uploaded stock, for every
           -- later month THIS column of the previous month (coChainStatements step 1a,
           -- restored 2026-08-21). Adds TRF_IN_Q (what was ASKED for), not REV_DC_RAW.
           -- Displayed as "BGT-ST CL-STK-Q"; the key stays NET_ST_CL_STK_Q.
           -- [spec col AD] Workbook FORMULA: =+MAX(T2+S2-K2,0) — TRF-IN-Q (what was
           -- ASKED for), not REV DC-STK. Briefly swapped to Y off stale cached values
           -- and reverted; see co_opt_pr.py.
           CASE WHEN (a.TRF_IN_Q + a.NET_OP_Q0 - a.SEG_SALE_Q) > 0
                THEN (a.TRF_IN_Q + a.NET_OP_Q0 - a.SEG_SALE_Q)
                ELSE 0 END                            AS NET_ST_CL_STK_Q,
           -- [spec col AE] DC stock left after every store in the cluster has drawn its
           -- share: ROUND(MAX(X - SUMIFS(Y, RDC, MajCat, Seg, Month), 0), 0), units.
           ROUND(CASE WHEN a.TTL_DC_U - SUM(COALESCE(a.REV_DC_RAW, 0))
                        OVER (PARTITION BY a.RDC_CD, a.MAJ_CAT, a.RNG_SEG, a.MONTH_DATE) > 0
                      THEN (a.TTL_DC_U - SUM(COALESCE(a.REV_DC_RAW, 0))
                        OVER (PARTITION BY a.RDC_CD, a.MAJ_CAT, a.RNG_SEG, a.MONTH_DATE))
                      ELSE 0 END, 0)                  AS BGT_DC_CL_STK_Q,
           -- BGT-GRT CL-STK-Q: what is left in the GRT POOL after this month's
           -- consideration was released out of it = MAX(OP GRT QTY - GRT Q, 0).
           -- It IS next month's OP GRT QTY.
           --
           -- Nets against GRT_Q (the release), NOT REV DC-STK: the shipment draws on
           -- TTL-DC-ST-Q, which already CONTAINS GRT_Q, and BGT-DC CL-STK-Q above is
           -- where the shipment is netted. Netting it here too would spend the same
           -- units twice.
           CASE WHEN a.GRT_TTL_U - a.GRT_U > 0
                THEN a.GRT_TTL_U - a.GRT_U ELSE 0 END AS BGT_GRT_CL_STK_Q
    FROM co_pur a
)`,

  // Spliced onto the options prefix below — it reads co_alloc for the
  // purchase-side pair (CO-OPTION PLAN cols AA/AB).
  optionpr: `
co_ttl_cluster AS (
    -- TTL_OPT IS A CLUSTER DECISION AND IS MONTH-INDEPENDENT.
    --
    -- It used to be grouped WITH the month, which made the option range shrink and
    -- grow month to month off nothing but that month's display: measured on
    -- M_JEANS / seg E, DH24 ran 30 (OCT-26) to 166 (APR-27) and DW01 ran 34 to 105.
    -- The range — how many options the cluster carries — is decided for the
    -- RDC x MAJ_CAT x RNG_SEG, not re-decided every month, so the month is out of
    -- this GROUP BY. Corrected on instruction 2026-08-14, in BOTH engines
    -- (ml-engine/app/routes/co_opt_pr.py carries the identical change) so the
    -- mirror stays in parity rather than diverging.
    --
    -- Effect: every month of a cluster now emits the SAME number of option lines
    -- (001..TTL_OPT). For M_JEANS / E that took the line count 1,837 -> 2,981.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG,
           CAST(MAX(ST_OPT_CNT) AS INT) AS TTL_OPT
    FROM co_st
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG
    HAVING MAX(ST_OPT_CNT) >= 1
),
co_ttl AS (
    -- One block PER MONTH still — the month stays a column and the four aggregate
    -- columns below are still computed per month. Only the LINE COUNT stopped
    -- varying. Months come from co_st so a cluster only lists months it trades in.
    SELECT DISTINCT s.RDC_CD, s.RDC_NM, s.MAJ_CAT, s.RNG_SEG, s.MONTH_YEAR, s.MONTH_DATE,
           c.TTL_OPT
    FROM co_st s
    JOIN co_ttl_cluster c
      ON c.RDC_CD = s.RDC_CD AND c.MAJ_CAT = s.MAJ_CAT AND c.RNG_SEG = s.RNG_SEG
),
co_opt_st AS (
    -- One row per store in the comb PER MONTH, so the grain matches co_ttl. Reads
    -- co_alloc (not co_st) because the purchase-side pair needs the DC allocation:
    --   ST_OPT_CNT     = 'ST-TRF-IN PLAN'!AG "BGT-OP DISP-OPT"
    --   PER_OPT_SALE_Q = 'ST-TRF-IN PLAN'!AH "PER-OPT SALE-Q"
    --   PUR_Q_OPT      = 'ST-TRF-IN PLAN'!AW "PUR-Q OPT"
    --   PUR_PER_OPT_Q  = 'ST-TRF-IN PLAN'!AX "PUR-Q PER OPT"
    -- The last two repeat the Options view's own definitions, so the two tabs agree.
    -- Both purchase columns come STRAIGHT from co_pur — the same columns the Options
    -- tab shows — so the two tabs cannot drift apart. They used to be re-derived here
    -- inside a wrapper subquery, a third and fourth copy of the same expression.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD,
           MAX(COALESCE(ST_OPT_CNT, 0))                       AS ST_OPT_CNT,
           MAX(COALESCE(PER_OPT_SALE_Q, 0))                   AS PER_OPT_SALE_Q,
           MAX(COALESCE(PUR_OPT_CNT, 0))                      AS PUR_Q_OPT,
           MAX(COALESCE(PUR_Q / NULLIF(PUR_OPT_CNT, 0), 0))   AS PUR_PER_OPT_Q
    FROM co_pur
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD
),
final AS (
    -- expand: TTL_OPT = 12 -> option lines 001..012 for that seg, within each month.
    -- Every column is a COUNTIFS/SUMIFS over the stores of this RDC x MAJ_CAT x RNG_SEG
    -- x MONTH, gated on "this store still needs an option this deep into the range"
    -- (>= OPT NO). Matching 'CO-OPTION PLAN' cols Y..AB of the VER.0068 workbook.
    --   Y  BGT-OP ST-CNT = COUNTIFS(AG >= optNo)
    --   Z  BGT-OP SALE-Q = SUMIFS(AH, AG >= optNo)
    --   AA PUR ST-CNT    = COUNTIFS(AW >= optNo)
    --   AB PUR OP-QTY    = SUMIFS(AX, AW >= optNo)
    --
    -- OP_ST_CONT REMOVED 2026-08-14, in both engines. It was a second alias for the
    -- SAME expression as BGT_OP_ST_CNT — character-for-character identical, so the
    -- grid showed one number in two columns. The workbook has one COUNTIFS (col Y);
    -- the duplicate was ours. Do not re-add an alias for it.
    SELECT t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT,
           RIGHT('000' || n.N::VARCHAR, 3) AS OPT_NO,                      -- [D3]
           COUNT(CASE WHEN s.ST_OPT_CNT >= n.N THEN s.ST_CD END)  AS BGT_OP_ST_CNT,
           COALESCE(SUM(CASE WHEN s.ST_OPT_CNT >= n.N
                             THEN s.PER_OPT_SALE_Q END), 0)       AS BGT_OP_SALE_Q,
           COUNT(CASE WHEN s.PUR_Q_OPT   >= n.N THEN s.ST_CD END) AS PUR_ST_CNT,
           COALESCE(SUM(CASE WHEN s.PUR_Q_OPT >= n.N
                             THEN s.PUR_PER_OPT_Q END), 0)        AS PUR_OP_QTY
    FROM co_ttl t
    JOIN nums n ON n.N <= t.TTL_OPT
    -- NOT filtered in the join: the two gates differ per column, so they are applied as
    -- conditional aggregates instead (one pass over the cluster, not two joins).
    LEFT JOIN co_opt_st s
      ON s.RDC_CD = t.RDC_CD AND s.MAJ_CAT = t.MAJ_CAT AND s.RNG_SEG = t.RNG_SEG
     AND s.MONTH_DATE = t.MONTH_DATE
    GROUP BY t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT, n.N
)`,

  batta: `
, final AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR,
           OPT_NO,
           OPT_SEQ                                          AS SEG_RANK,
           OPT_ST_CNT                                       AS ST_CNT,
           OPT_PR_Q                                         AS PR_OPT_Q,
           RIGHT('00000' || OPT_PR_Q::INT::VARCHAR, 5)      AS ART_SNO,   -- [D3]
           CAST(0.0 AS FLOAT)                               AS BATTA_MJ,
           CONCAT(OPT_NO, '/', TTL_OPT)                     AS BATTA_MJ_SEG,
           OPT_PR_Q                                         AS OPT_PR,
           CASE WHEN OPT_PR_Q > 0 THEN 'ACT' ELSE 'IN-ACT' END AS STATUS
    FROM co_opt
)`,
};

/* The Option PR view reads co_alloc, but co_stk..co_alloc are defined inside the
   OPTIONS block. Splice that shared prefix in front of the optionpr block rather
   than duplicating ~70 lines of CTEs that would then drift apart.
   Same splice as co_opt_pr.py:743-748, and asserted the same way. */
const CO_ALLOC_MARKER = '\nfinal AS (';
if (CO_VIEW_FINAL.options.split(CO_ALLOC_MARKER).length !== 2) {
  throw new Error('[aks-opt-pr] CO options CTE shape changed — fix the optionpr splice');
}
CO_VIEW_FINAL.optionpr =
  CO_VIEW_FINAL.options.split(CO_ALLOC_MARKER)[0].trimEnd() + '\n' + CO_VIEW_FINAL.optionpr;

const CO_VIEW_ORDER = {
  majcat:   'MAJ_CAT, RNG_SEG, MONTH_YEAR',
  options:  'RDC_CD, ST_CD, MAJ_CAT, RNG_SEG, MONTH_DATE',
  optionpr: 'RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, OPT_NO',
  batta:    'MAJ_CAT, RNG_SEG, SEG_RANK',
};

/* Same belt-and-braces guard toSnowflake() applies to Stage 1: nothing may point
   at SQL Server and no T-SQL-only function may survive. Stage 2 is hand-written
   rather than rule-rewritten, so this is the check that it was written for the
   right engine. Runs once, at require time, on every assembled view. */
for (const v of CO_VIEWS) {
  // Comments are stripped first: the D1..D5 notes NAME the T-SQL constructs they
  // replaced ("GENERATOR replaces TOP (200) over sys.all_objects"), and a guard
  // that cannot tell prose from code would force the explanation to be deleted.
  const sql = (CO_HEAD + CO_TAIL + CO_VIEW_FINAL[v]).replace(/--[^\n]*/g, '');
  for (const banned of [/\bdbo\./i, /\bISNULL\(/i, /\bCEILING\(/i, /NOLOCK/i,
                        /\bSTRING_SPLIT\(/i, /OPTION\(RECOMPILE\)/i, /\bIIF\(/i,
                        /\bDATEFROMPARTS\(/i, /\bTOP\s*\(/i, /\bsys\./i]) {
    const m = banned.exec(sql);
    if (m) {
      throw new Error(
        `[aks-opt-pr] CO view "${v}" contains T-SQL-only construct "${m[0]}". ` +
        `Stage 2 is written for Snowflake directly — see the D1..D5 notes.`);
    }
  }
}

/* ── Filters, mirroring co_opt_pr.py:_build_params ──────────────────────────
   The multi-select lists collapse to one pipe-joined string per filter, which is
   what splitListPredicate's SPLIT() reads. `st_cd` is always NULL: the CO views
   roll up ALL stores.
   ------------------------------------------------------------------------- */
function parseCoFilters(body = {}) {
  const multi = (list, single) => {
    const vals = (Array.isArray(list) ? list : []).map(v => String(v || '').trim()).filter(Boolean);
    if (vals.length) return vals.join('|');
    const one = String(single || '').trim();
    return one || null;
  };
  const band = Number(body.band_round);
  return {
    month_year: multi(body.month_years, body.month_year),
    st_cd:      null,
    maj_cat:    multi(body.maj_cats, body.maj_cat),
    rng_seg:    multi(body.rng_segs, body.rng_seg),
    rdc_cd:     multi(body.rdc_cds, body.rdc_cd),
    band_round: band > 0 ? band : 500.0,
  };
}

/* Per-column header filters -> a WHERE over the view's final result.
   Column names are whitelisted by IDENT (that is what makes interpolating one
   safe); values are always bound. ILIKE for the same reason /co-opt-pr-saved
   uses it: MSSQL's CI collation made the original's LIKE case-insensitive. */
function coColFilterWhere(colFilters, binds, skipCol = null) {
  const conds = [];
  Object.entries(colFilters || {})
    .filter(([col, val]) => IDENT.test(col) && col.toUpperCase() !== skipCol
      && (Array.isArray(val) ? val.length : String(val).trim()))
    .forEach(([col, val], i) => {
      const C = `CAST(${sf.q(col.toUpperCase())} AS VARCHAR(200))`;
      if (Array.isArray(val)) {
        const vs = val.slice(0, 200).map(String);
        conds.push(`${C} IN (${vs.map((_, j) => `@ccf${i}_${j}`).join(', ')})`);
        vs.forEach((x, j) => { binds[`ccf${i}_${j}`] = x; });
      } else {
        conds.push(`${C} ILIKE @ccf${i}`);
        binds[`ccf${i}`] = `%${String(val).trim()}%`;
      }
    });
  return conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
}

/* ── [D4] The Options month-chain ───────────────────────────────────────────
   co_opt_pr.py:801-914 materialises final into #co_chain and walks the months
   with a T-SQL WHILE loop, because the DC opening of month m is the DC closing of
   month m-1 and the MAX(...,0) clamp at every step makes the recurrence
   path-dependent — it cannot be a running SUM() OVER.

   Snowflake has no procedural WHILE in plain SQL. The loop is therefore unrolled
   here: one UPDATE block per month, all inside the SAME sf.batch() as the CREATEs,
   because Snowflake TEMPORARY tables are session-scoped and sf.batch() is what
   guarantees one connection (the same constraint runStaged() documents).

   The bound comes from coMonthSpan() rather than a fixed constant: over-iterating
   would be correct but silently wasteful, and under-iterating would silently stop
   carrying stock forward half way through the year.

   BOTH openings carry. The STORE side was restored 2026-08-21 to match the original
   (ml-engine/app/routes/co_opt_pr.py _OPTIONS_CHAIN_LOOP step 1): OPT_PR_ST_STK has
   no month column, so without it every month of a run opened on the same uploaded
   snapshot. It departs from "option-pr_options TEMP.xlsb", where OP-ST-STK is a fed
   input on every row — the same deliberate departure the MSSQL engine documents.
   ------------------------------------------------------------------------- */
/* The columns the month chain rewrites. Everything else on a chain row is a month-1
   constant (sale, display, MBQ, ACC density, the GRT pool and its %). Listed once, used
   both to build the UPDATE's SET list and to document what "chained" means. */
const CO_CHAIN_SET_COLS = [
  'ST_STK_Q', 'DC_STK_Q', 'OP_GRT_QTY',          // the three carried openings
  'TTL_GRT_Q',                                   // REV: pool + returns arriving
  'NT_ACT_STK_Q', 'NT_ACT_GRT_STK',              // REV: season % of the moved openings
  'NET_OP_STK_Q', 'TRF_IN_STK_Q', 'BTM_UP_TRF_IN',
  'GRT_Q', 'TTL_DC_STK_Q', 'REV_DC_STK',
  'FINAL_PUR_Q', 'PUR_Q_OPT', 'PUR_PER_OPT_Q',
  'NET_ST_CL_STK_Q', 'BGT_DC_CL_STK_Q', 'BGT_GRT_CL_STK_Q',
];

/* One dependency step per entry, in order. Each is spliced into `SELECT *, <entry>`
   over the level before it, so a level may use every column an earlier level added and
   none that a later one will. The expressions are verbatim from the fourteen UPDATEs
   this replaced — only their delivery changed. */
const CO_CHAIN_LEVELS = [
  /* REV algo (2026-11-24): both non-active slices follow their opening each month --
     store NT = opening x the Transfer In season %, GRT NT = pool x the Purchase Plan
     season % (purchase_plan_month.py recomputes NT_ACT_STK off the chained TTL GRT). */
  `ST_STK_Q * ST_NT_PCT AS NT_ACT_STK_Q,
   TTL_GRT_Q * GRT_NT_PCT AS NT_ACT_GRT_STK`,
  // [spec col S] NET OP-STK-Q = MAX(opening - NT-ACT, 0), off the CARRIED opening.
  `CASE WHEN ST_STK_Q - NT_ACT_STK_Q > 0 THEN ST_STK_Q - NT_ACT_STK_Q ELSE 0 END AS NET_OP_STK_Q`,
  // [spec col T] TRF-IN-Q = IF(MBQ = 0, 0, MAX(MBQ - NET OP-STK-Q, 0)).
  `CASE WHEN MBQ = 0 THEN 0
        WHEN MBQ - NET_OP_STK_Q > 0 THEN MBQ - NET_OP_STK_Q
        ELSE 0 END AS TRF_IN_STK_Q`,
  // [spec col V] BTM UP TRF IN = the cluster's demand. A window, not a join: the rows
  // are already restricted to this month, so the partition IS the cluster-month the
  // old GROUP BY produced.
  `SUM(TRF_IN_STK_Q) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG) AS BTM_UP_TRF_IN`,
  // [Excel col AB] GRT-CONS-Q, re-derived: two of its three caps moved this month —
  // BTM UP just above, and the pool opening carried at the base level.
  `LEAST(BTM_UP_TRF_IN * GRT_CAP_PCT,
         OP_GRT_QTY,
         CASE WHEN TTL_GRT_Q - NT_ACT_GRT_STK > 0
              THEN TTL_GRT_Q - NT_ACT_GRT_STK ELSE 0 END * GRT_CONS_PCT) AS GRT_Q`,
  // [Excel col AC] Cluster supply follows the release.
  `GRT_Q + DC_STK_Q AS TTL_DC_STK_Q`,
  /* [spec col AD] the pro-rata share, plus the two closings that depend on nothing
     later — the store closing (which IS next month's opening) and the GRT pool
     closing. Grouped into one level because none of the three reads the others. */
  `CASE WHEN BTM_UP_TRF_IN > 0 AND TRF_IN_STK_Q > 0
        THEN TRF_IN_STK_Q / BTM_UP_TRF_IN
             * CASE WHEN BTM_UP_TRF_IN < TTL_DC_STK_Q
                    THEN BTM_UP_TRF_IN ELSE TTL_DC_STK_Q END
        ELSE 0 END AS REV_DC_STK,
   CASE WHEN TRF_IN_STK_Q + NET_OP_STK_Q - SEG_SALE_Q > 0
        THEN TRF_IN_STK_Q + NET_OP_STK_Q - SEG_SALE_Q ELSE 0 END AS NET_ST_CL_STK_Q,
   CASE WHEN OP_GRT_QTY - GRT_Q > 0
        THEN OP_GRT_QTY - GRT_Q ELSE 0 END AS BGT_GRT_CL_STK_Q`,
  // [spec cols Z, AA] PUR-Q and PUR-OPT-CNT — same rounding as the seed block, so a
  // chained month cannot drift from month 1.
  `ROUND(CASE WHEN TRF_IN_STK_Q - REV_DC_STK > 0
              THEN TRF_IN_STK_Q - REV_DC_STK ELSE 0 END, 0) AS FINAL_PUR_Q,
   CASE WHEN TRF_IN_STK_Q - REV_DC_STK > 0 AND PER_OPT_MBQ > 0
        THEN CEIL(ROUND(TRF_IN_STK_Q - REV_DC_STK, 0) / PER_OPT_MBQ)
        ELSE 0 END AS PUR_Q_OPT`,
  // [spec col AB] PER-OPT-PUR-Q = Z / AA, off the ceilinged count.
  `CASE WHEN PUR_Q_OPT > 0 THEN FINAL_PUR_Q / PUR_Q_OPT ELSE 0 END AS PUR_PER_OPT_Q`,
  // [spec col AE] the DC closing needs the cluster's TOTAL allocation, so it is a
  // second window and therefore a level of its own.
  `ROUND(CASE WHEN TTL_DC_STK_Q
                 - SUM(REV_DC_STK) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG) > 0
              THEN TTL_DC_STK_Q
                 - SUM(REV_DC_STK) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG)
              ELSE 0 END, 0) AS BGT_DC_CL_STK_Q`,
];

/**
 * The whole of one month's chain step, as ONE statement.
 *
 * The three carried openings come from the PREVIOUS month's finished rows, which the
 * previous iteration has already written — so the months must still run in order, they
 * just no longer cost fourteen table rewrites each.
 *
 * LEFT JOIN + COALESCE, not INNER JOIN: the fourteen UPDATEs used `UPDATE ... FROM (...)
 * WHERE key = key`, which leaves a row UNTOUCHED when the previous month has no matching
 * row. Coalescing back to the row's own seeded value reproduces that exactly; an inner
 * join here would silently drop those stores from the month.
 *
 * Reading and writing one table in a single statement is safe: Snowflake evaluates the
 * source against a snapshot, so the seed values for month m are read as they were before
 * this statement's own writes.
 */
function coChainMonthSql(chainTbl, m) {
  const CLUSTER = 'RDC_CD, MAJ_CAT, RNG_SEG';
  // Month-1 constants the levels read. Carried explicitly so the nested SELECT * cannot
  // collide with a column a level is about to add.
  /* REV algo (2026-11-24): the season %s and the cap % ride along; TTL GRT Q is no
     longer a month-1 constant but carried, and both pool columns take this month's
     returns (GRT_ARR_Q) -- purchase_plan_month.py:
       TTL GRT (m) = TTL GRT (m-1) + arrivals(m)
       OP GRT  (m) = GRT closing (m-1) + arrivals(m)                                  */
  const CARRY = ['MBQ', 'SEG_SALE_Q', 'PER_OPT_MBQ',
                 'GRT_CONS_PCT', 'ST_NT_PCT', 'GRT_NT_PCT', 'GRT_CAP_PCT', 'GRT_ARR_Q'];

  let sql = `
      SELECT c.ST_CD, c.MAJ_CAT, c.RNG_SEG, c.RDC_CD,
             ${CARRY.map(x => `c.${x}`).join(', ')},
             COALESCE(ps.ST_CL,  c.ST_STK_Q)   AS ST_STK_Q,
             COALESCE(pc.DC_CL,  c.DC_STK_Q)   AS DC_STK_Q,
             COALESCE(pc.GRT_CL + c.GRT_ARR_Q, c.OP_GRT_QTY) AS OP_GRT_QTY,
             COALESCE(pc.TTL_CL + c.GRT_ARR_Q, c.TTL_GRT_Q)  AS TTL_GRT_Q
      FROM ${chainTbl} c
      LEFT JOIN (SELECT ST_CD, MAJ_CAT, RNG_SEG, MAX(NET_ST_CL_STK_Q) AS ST_CL
                 FROM ${chainTbl} WHERE MSEQ = ${m - 1}
                 GROUP BY ST_CD, MAJ_CAT, RNG_SEG) ps
             ON ps.ST_CD = c.ST_CD AND ps.MAJ_CAT = c.MAJ_CAT AND ps.RNG_SEG = c.RNG_SEG
      LEFT JOIN (SELECT ${CLUSTER}, MIN(BGT_DC_CL_STK_Q)  AS DC_CL,
                        MIN(BGT_GRT_CL_STK_Q) AS GRT_CL,
                        MIN(TTL_GRT_Q)        AS TTL_CL
                 FROM ${chainTbl} WHERE MSEQ = ${m - 1}
                 GROUP BY ${CLUSTER}) pc
             ON pc.RDC_CD = c.RDC_CD AND pc.MAJ_CAT = c.MAJ_CAT AND pc.RNG_SEG = c.RNG_SEG
      WHERE c.MSEQ = ${m}`;

  for (const level of CO_CHAIN_LEVELS) sql = `SELECT *, ${level} FROM (${sql})`;

  return `UPDATE ${chainTbl} c SET
            ${CO_CHAIN_SET_COLS.map(x => `${x} = s.${x}`).join(',\n            ')}
          FROM (${sql}) s
          WHERE s.ST_CD = c.ST_CD AND s.MAJ_CAT = c.MAJ_CAT AND s.RNG_SEG = c.RNG_SEG
            AND c.MSEQ = ${m}`;
}

function coChainStatements(chainTbl, months) {
  const stmts = [];
  for (let m = 2; m <= months; m++) {
    stmts.push({ sql: coChainMonthSql(chainTbl, m), params: {} });
  }
  return stmts;
}

/**
 * Option lines rolled up FROM the month-chained store rows.
 *
 * Mirrors _OPTIONPR_FROM_CHAIN in ml-engine/app/routes/co_opt_pr.py. It exists because
 * the chain is at STORE grain: the option-line view cannot chain its own final, so it
 * aggregates the chained rows instead. ST_OPT_CNT, PER_OPT_SALE_Q, PUR_Q_OPT and
 * PUR_PER_OPT_Q are all columns of the chain table and all rewritten per month by
 * coChainStatements, so this reads the CARRIED-FORWARD values by construction.
 *
 * @param {string} c fully-qualified name of the chained temp table
 */
const CO_OPTIONPR_FROM_CHAIN = c => `
WITH co_ttl_cluster AS (
    -- month-independent: RDC x MAJ_CAT x RNG_SEG
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, CAST(MAX(ST_OPT_CNT) AS INT) AS TTL_OPT
    FROM ${c} GROUP BY RDC_CD, MAJ_CAT, RNG_SEG HAVING MAX(ST_OPT_CNT) >= 1
),
co_ttl AS (
    SELECT DISTINCT s.RDC_CD, s.RDC_NM, s.MAJ_CAT, s.RNG_SEG, s.MONTH_YEAR, s.MONTH_DATE,
           t.TTL_OPT
    FROM ${c} s
    JOIN co_ttl_cluster t
      ON t.RDC_CD = s.RDC_CD AND t.MAJ_CAT = s.MAJ_CAT AND t.RNG_SEG = s.RNG_SEG
),
co_opt_st AS (
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD,
           MAX(COALESCE(ST_OPT_CNT, 0))     AS ST_OPT_CNT,
           MAX(COALESCE(PER_OPT_SALE_Q, 0)) AS PER_OPT_SALE_Q,
           MAX(COALESCE(PUR_Q_OPT, 0))      AS PUR_Q_OPT,
           MAX(COALESCE(PUR_PER_OPT_Q, 0))  AS PUR_PER_OPT_Q
    FROM ${c} GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD
),
nums AS (SELECT SEQ4() + 1 AS N FROM TABLE(GENERATOR(ROWCOUNT => ${CO_MAX_OPT})))
SELECT t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT,
       RIGHT('000' || n.N::VARCHAR, 3) AS OPT_NO,
       COUNT(CASE WHEN s.ST_OPT_CNT >= n.N THEN s.ST_CD END)  AS BGT_OP_ST_CNT,
       COALESCE(SUM(CASE WHEN s.ST_OPT_CNT >= n.N
                         THEN s.PER_OPT_SALE_Q END), 0)       AS BGT_OP_SALE_Q,
       COUNT(CASE WHEN s.PUR_Q_OPT   >= n.N THEN s.ST_CD END) AS PUR_ST_CNT,
       COALESCE(SUM(CASE WHEN s.PUR_Q_OPT >= n.N
                         THEN s.PUR_PER_OPT_Q END), 0)        AS PUR_OP_QTY
FROM co_ttl t
JOIN nums n ON n.N <= t.TTL_OPT
LEFT JOIN co_opt_st s
  ON s.RDC_CD = t.RDC_CD AND s.MAJ_CAT = t.MAJ_CAT AND s.RNG_SEG = t.RNG_SEG
 AND s.MONTH_DATE = t.MONTH_DATE
GROUP BY t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE,
         t.TTL_OPT, n.N`;

/**
 * How many distinct months the chain has to walk.
 *
 * Cheap and exact, and it has to be known BEFORE the batch is built: the chain
 * table is TEMPORARY, so asking afterwards would need a second connection and the
 * table would already be gone. When the caller pinned months, that list IS the
 * answer and no query runs at all.
 */
async function coMonthSpan(params, L) {
  if (params.month_year) return params.month_year.split('|').filter(Boolean).length;
  const n = await sf.scalar(coLevelSql(L, `
    SELECT COUNT(*) FROM (
      SELECT DISTINCT MONTH_DATE FROM ${CO_SRC.SALE_SEG}
       WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
         AND ${splitListPredicate('MAJ_CAT', 'maj_cat')}
         AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
      UNION
      SELECT DISTINCT MONTH_DATE FROM ${CO_SRC.DISP_SEG}
       WHERE ${splitListPredicate('RDC_CD', 'rdc_cd')}
         AND ${splitListPredicate('MAJ_CAT', 'maj_cat')}
         AND ${splitListPredicate('SUB_VALUE', 'rng_seg')}
    )`), params);
  return Math.max(1, Number(n || 1));
}

/**
 * Run a CO view step-materialised, and return { rows, total, tbl }.
 *
 * Stage 2 sits on top of Stage 1's chain, which already does not survive as one
 * monolithic CTE (see PART 2b — g50 timed out at 40 s). Stage 2 adds ~15 more
 * steps on top, so staging is not a tuning choice here either.
 *
 * `count` and `data` run in the SAME batch as the CREATEs for the same reason the
 * chain does: the intermediates are session TEMPORARY tables.
 */
/* ══ RUN PROGRESS ═══════════════════════════════════════════════════════
   HOW A STAGE CAN BE REPORTED AT ALL, given the run is one await.

   A Run is 57 CREATE TEMPORARY TABLEs + one UPDATE per month + the tail SELECTs, and
   they go to Snowflake as ONE multi-statement request (see the multiPrefix note in
   runCoView -- sending them one at a time cost ~184 s of pure round-trip). So Express
   sits inside a single `await` for the whole run and observes nothing in between, and
   splitting the batch to get progress would make the run measurably slower. That trade
   is not worth a progress bar.

   SNOWFLAKE ALREADY KNOWS. Every child statement of a multi-statement request is its own
   row in QUERY_HISTORY, in real time, and every statement of a run carries that run’s
   unique temp-table prefix (CO_<base36>_<rand>_) in its text. So progress is a metadata
   query against a run’s own prefix -- nothing is instrumented, nothing is slowed, and
   what is reported is what the engine actually did rather than a client-side guess.

   Measured on one All-Months Run (prefix CO_mu6n8glk_a7um0k_):
       57 CREATE_TABLE_AS_SELECT   178 s     the CTE materialisation
       11 UPDATE                    86 s     the month chain, one per month
        2 SELECT                   1.4 s     count + page
        1 INSERT                   6.6 s     the Store-in-DB write

   THE POLL RUNS ON THE XS WAREHOUSE, NOT THE COMPUTE ONE. AKS_WH_L is busy with the very
   run being measured, and queueing behind it is this module’s known cost; the default
   pool warehouse is AKS_WH_XS and a QUERY_HISTORY read is cloud-services work anyway.

   IN-MEMORY, AND HONEST WHEN IT DOES NOT KNOW. The registry is a Map in this process. A
   restart, or a second planning-service instance, loses the token -- so the endpoint
   answers {state:'unknown'} and the page falls back to its elapsed-time estimate rather
   than showing a bar it cannot justify. */
const CO_RUNS = new Map();
const CO_RUN_TTL_MS = 30 * 60 * 1000;
const O_CO_RUN_LOG = OPS('CO_OPT_PR_RUN_LOG');

/* ══ LEVELS — Option SEG PR, Option FABRIC (MVGR1) PR and Option VENDOR PR ═════
   One engine, several grains (VND below follows the MVGR pattern exactly). Everything in this file computes MAJ_CAT x RNG_SEG. The Fabric
   page runs the SAME SQL over the MVGR sub-level family (SLV_MTF_*_MVGR, fed from the
   FAB_MAIN MVGR_1 contribution upload), which carries exactly the columns the SEG family
   carries -- so only TABLE NAMES change:
     - the four Sub-Level sources the Options chain reads (sale, display, store/DC stock);
     - the stored results (+ history) and the run log, so a Fabric run can never replace,
       or be blended with, a SEG run's rows.
   The column keeps the name RNG_SEG and holds the fabric value; the page relabels it.

   SEG is the default and is NOT rewritten: coLevelSql() hands SEG its SQL verbatim, and
   every SEG table name below is the constant the routes used before levels existed.
   Stage 1 (Maj-Cat, Final BATTA, Save Result) has no fabric source, so Fabric offers only
   the two chained views. */
const CO_LEVELS = {
  SEG: {
    key: 'SEG', label: 'Seg', views: CO_VIEWS, batta: true,
    src: { SALE: CO_SRC.SALE_SEG, DISP: CO_SRC.DISP_SEG, ST_STK: CO_SRC.ST_STK_SEG, DC_STK: CO_SRC.DC_STK_SEG },
    options: G_CO_OPTIONS, optionpr: G_CO_OPTIONPR,
    optionsHist: G_CO_OPTIONS_HIST, optionprHist: G_CO_OPTIONPR_HIST,
    runLog: O_CO_RUN_LOG,
  },
  MVGR: {
    key: 'MVGR', label: 'Fabric (MVGR1)', views: ['options', 'optionpr'], batta: false,
    src: { SALE:   SLV('SLV_MTF_REV_SALE_QTY_MVGR'), DISP:   SLV('SLV_MTF_REV_DISP_QTY_MVGR'),
           ST_STK: SLV('SLV_MTF_SUB_ST_STK_MVGR'),   DC_STK: SLV('SLV_MTF_SUB_DC_STK_MVGR') },
    options: GLD('GLD_CO_OPT_OPTIONS_RESULT_MVGR'), optionpr: GLD('GLD_CO_OPT_OPTIONPR_RESULT_MVGR'),
    optionsHist: GLD('GLD_CO_OPT_OPTIONS_RESULT_MVGR_HIST'),
    optionprHist: GLD('GLD_CO_OPT_OPTIONPR_RESULT_MVGR_HIST'),
    runLog: OPS('CO_OPT_PR_RUN_LOG_MVGR'),
  },
  // Option VENDOR PR — the VND sub-level family (SLV_MTF_*_VND, fed from the VND contribution
  // upload). Same columns as SEG/MVGR; RNG_SEG holds the vendor code.
  VND: {
    key: 'VND', label: 'Vendor', views: ['options', 'optionpr'], batta: false,
    src: { SALE:   SLV('SLV_MTF_REV_SALE_QTY_VND'), DISP:   SLV('SLV_MTF_REV_DISP_QTY_VND'),
           ST_STK: SLV('SLV_MTF_SUB_ST_STK_VND'),   DC_STK: SLV('SLV_MTF_SUB_DC_STK_VND') },
    options: GLD('GLD_CO_OPT_OPTIONS_RESULT_VND'), optionpr: GLD('GLD_CO_OPT_OPTIONPR_RESULT_VND'),
    optionsHist: GLD('GLD_CO_OPT_OPTIONS_RESULT_VND_HIST'),
    optionprHist: GLD('GLD_CO_OPT_OPTIONPR_RESULT_VND_HIST'),
    runLog: OPS('CO_OPT_PR_RUN_LOG_VND'),
  },
};
const bareName = t => String(t).split('.').pop();

/** ?level= / body.level, default SEG. null for an unknown level (the caller answers 400). */
function coLevel(req) {
  const raw = (req.query && req.query.level) || (req.body && req.body.level) || 'SEG';
  return CO_LEVELS[String(raw).trim().toUpperCase()] || null;
}
const CO_LEVEL_ERROR = `Unknown level — expected one of ${Object.keys(CO_LEVELS).join(', ')}.`;

/** SEG verbatim; any other level gets the four SEG source tables swapped for its own. */
function coLevelSql(L, sql) {
  if (!L || L.key === 'SEG') return sql;
  const seg = CO_LEVELS.SEG.src;
  for (const k of Object.keys(seg)) {
    // \b so ..._SEG never matches ..._SEG_W (a word character follows).
    sql = sql.replace(new RegExp(seg[k].replace(/[.$]/g, '\\$&') + '\\b', 'g'), L.src[k]);
  }
  return sql;
}

/* ── REV Option PR algo (2026-11-24): Algo Config parameters ─────────────────
   Option PR reads the SAME AKS_OPS.MTF_ALGO_PARAMS row as the monthly Transfer In and
   Purchase Plan engines, with the same defaults (transfer_in_month.TRF_DEFAULTS /
   purchase_plan_month.PP_DEFAULTS) and the same parsing: blank = default, a per-season
   map is {SSN: percent}, a month grid is {"YYYYMM": {SSN: percent}}, a bad entry is
   skipped and never fails the run. The params become literal SQL (coAlgoSql) -- numbers
   only, season codes quoted -- so nothing user-typed reaches the SQL unescaped. */
const CO_ALGO_DEFAULTS = {
  nt_enabled: true, nt_factor_in_season: 0, nt_factor_off_season: 0, nt_in_season_ssns: ['S', 'PS'],
  grt_nt_act_in_pct: 0, grt_nt_act_off_pct: 0, grt_nt_act_ssns: ['S', 'OC', 'A'],
  grt_cons_pct_default: 0.35, grt_trf_out_pct: 0.30, grt_trf_out_pct_w: 0.30,
  grt_winter_ssns: ['W', 'PW'],
};

async function loadCoAlgoParams() {
  let p = {};
  try {
    const r = await sf.queryOne(
      `SELECT PARAMS_JSON FROM ${OPS('MTF_ALGO_PARAMS')} ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1`);
    const j = r?.PARAMS_JSON ? (typeof r.PARAMS_JSON === 'string' ? JSON.parse(r.PARAMS_JSON) : r.PARAMS_JSON) : {};
    if (j && typeof j === 'object' && !Array.isArray(j)) p = j;
  } catch (e) {
    console.warn('[aks-opt-pr] Algo Config unreadable, using defaults:', e.message);
  }
  // Unset winter list = the season-group table's IS_SEASONAL codes (algo_params.py).
  if (!Array.isArray(p.grt_winter_ssns) || !p.grt_winter_ssns.length) {
    try {
      const rows = await sf.query(`SELECT UPPER(TRIM(SSN)) AS SSN FROM ${SLV('SLV_SEASON_GROUP')} WHERE IS_SEASONAL`);
      if (rows.length) p.grt_winter_ssns = rows.map(x => x.SSN);
    } catch { /* keep the default */ }
  }
  return p;
}

function coAlgoSql(sql, P, L) {
  const d = CO_ALGO_DEFAULTS;
  const blank = v => v === undefined || v === null || v === '';
  const num = (k) => { const n = Number(P[k]); return blank(P[k]) || !Number.isFinite(n) ? d[k] : n; };
  const bool = (k) => (blank(P[k]) ? d[k]
    : (typeof P[k] === 'boolean' ? P[k] : ['1', 'true', 'yes', 'on'].includes(String(P[k]).trim().toLowerCase())));
  const list = (k) => {
    const v = blank(P[k]) ? d[k] : P[k];
    return (Array.isArray(v) ? v : String(v).split(',')).map(x => String(x).trim().toUpperCase()).filter(Boolean);
  };
  const lit = s => `'${String(s).replace(/'/g, "''")}'`;
  const f = n => String(Number(n));
  const pctMap = (raw) => {                                  // {SSN: percent} -> {SSN: fraction}
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (blank(v) || !Number.isFinite(Number(v))) continue;
        out[String(k).trim().toUpperCase()] = Number(v) / 100;
      }
    }
    return out;
  };
  const grid = (raw) => {                                    // {"YYYYMM": {SSN: %}} -> [[mid, ssn, frac]]
    const out = [];
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [mk, row] of Object.entries(raw)) {
        const mid = parseInt(mk, 10);
        if (!Number.isFinite(mid)) continue;
        for (const [s, frac] of Object.entries(pctMap(row))) out.push([mid, s, frac]);
      }
    }
    return out;
  };
  const ssnOf = col => `COALESCE(NULLIF(UPPER(TRIM(${col})), ''), 'OC')`;
  const inList = arr => (arr.length ? arr.map(lit).join(', ') : `''`);
  // per-season % (map wins), else IFF(season in list, in %, off %)
  const bySsn = (col, map, ssns, inPct, offPct) => {
    const s = ssnOf(col);
    const whens = Object.entries(map).map(([k, v]) => `WHEN ${lit(k)} THEN ${f(v)}`).join(' ');
    const rest = `IFF(${s} IN (${inList(ssns)}), ${f(inPct)}, ${f(offPct)})`;
    return whens ? `(CASE ${s} ${whens} ELSE ${rest} END)` : `(${rest})`;
  };
  // month x season cell, else the fallback expression
  const byGrid = (sCol, mdCol, cells, fallback) => {
    if (!cells.length) return `(${fallback})`;
    const s = ssnOf(sCol);
    const mid = `TO_NUMBER(TO_CHAR(${mdCol}, 'YYYYMM'))`;
    return `(CASE ${cells.map(([m, k, v]) => `WHEN ${mid} = ${m} AND ${s} = ${lit(k)} THEN ${f(v)}`).join(' ')}`
         + ` ELSE ${fallback} END)`;
  };

  const ntOn = bool('nt_enabled');
  const stNt = col => (ntOn
    ? bySsn(col, pctMap(P.nt_pct_by_ssn), list('nt_in_season_ssns'),
            num('nt_factor_in_season'), num('nt_factor_off_season'))
    : '(0.0)');
  const grtNt = col => bySsn(col, pctMap(P.grt_nt_act_pct_by_ssn), list('grt_nt_act_ssns'),
                             num('grt_nt_act_in_pct'), num('grt_nt_act_off_pct'));
  const consCells = grid(P.grt_cons_pct_by_month);
  const capCells  = grid(P.grt_trf_cap_by_month);
  const grtCons = (sc, mc) => byGrid(sc, mc, consCells, f(num('grt_cons_pct_default')));
  const grtCap  = (sc, mc) => byGrid(sc, mc, capCells,
    `IFF(${ssnOf(sc)} IN (${inList(list('grt_winter_ssns'))}), ${f(num('grt_trf_out_pct_w'))}, ${f(num('grt_trf_out_pct'))})`);

  // Season-End Excess lines -> the month each return starts being used (first line wins).
  const rules = [];
  for (const it of (Array.isArray(P.op_excess_rules) ? P.op_excess_rules : [])) {
    if (!it || typeof it !== 'object') continue;
    const m = parseInt(it.month, 10);
    if (!(m >= 1 && m <= 12)) continue;
    const set = k => (Array.isArray(it[k]) ? it[k] : String(it[k] || '').split(','))
      .map(x => String(x).trim().toUpperCase()).filter(Boolean);
    let use = parseInt(it.use, 10);
    if (!(use >= 1 && use <= 12)) use = null;
    rules.push({ m, segs: set('segs'), cats: set('cats'), ssns: set('ssns'), use });
  }
  let retBody;
  if (!rules.length) {
    retBody = `    SELECT CAST(NULL AS VARCHAR) AS RDC_CD, CAST(NULL AS VARCHAR) AS MAJ_CAT,
           CAST(NULL AS VARCHAR) AS RNG_SEG, CAST(NULL AS DATE) AS ARR_MD,
           CAST(0 AS FLOAT) AS GRT_ARR_Q
    WHERE FALSE`;
  } else {
    const whens = rules.map(r => {
      const c = [`MONTH(r.RET_MD) = ${r.m}`];
      if (r.segs.length) c.push(`r.PSEG IN (${inList(r.segs)})`);
      if (r.cats.length) c.push(`UPPER(TRIM(r.MAJ_CAT)) IN (${inList(r.cats)})`);
      if (r.ssns.length) c.push(`r.PSSN IN (${inList(r.ssns)})`);
      return `WHEN ${c.join(' AND ')} THEN ${r.use == null ? 'NULL' : r.use}`;
    }).join('\n                   ');
    const gap = `MOD(x.USE_M - MONTH(x.RET_MD) + 12, 12)`;
    retBody = `    SELECT x.RDC_CD, x.MAJ_CAT, x.RNG_SEG,
           IFF(x.USE_M IS NULL, DATEADD(MONTH, 1, x.RET_MD),
               DATEADD(MONTH, IFF(${gap} = 0, 12, ${gap}), x.RET_MD)) AS ARR_MD,
           SUM(x.Q) AS GRT_ARR_Q
    FROM (
        SELECT r.RDC_CD, r.MAJ_CAT, r.RNG_SEG, r.RET_MD, r.Q,
               CASE ${whens}
                    ELSE NULL END AS USE_M
        FROM (
            SELECT t.RDC_CD, t.MAJ_CAT, t.SUB_VALUE AS RNG_SEG,
                   TO_DATE(TO_VARCHAR(t.MONTH_ID) || '01', 'YYYYMMDD') AS RET_MD,
                   COALESCE(MAX(pm.PSEG), '') AS PSEG,
                   COALESCE(NULLIF(MAX(pm.PSSN), ''), 'OC') AS PSSN,
                   SUM(CAST(t.SUMMER_GRT_Q AS FLOAT)) * 1000.0 AS Q
            FROM ${GLD('MTF_IN_PLAN_SUB')} t
            LEFT JOIN (SELECT MAJ_CAT, MAX(UPPER(TRIM(SEG))) AS PSEG, MAX(UPPER(TRIM(SSN))) AS PSSN
                       FROM ${CO_SRC.PRODUCT} GROUP BY MAJ_CAT) pm
              ON pm.MAJ_CAT = t.MAJ_CAT
            WHERE t.LEVEL = ${lit((L && L.key) || 'SEG')} AND t.SUMMER_GRT_Q > 0
              AND ${splitListPredicate('t.RDC_CD', 'rdc_cd')}
              AND ${splitListPredicate('t.MAJ_CAT', 'maj_cat')}
              AND ${splitListPredicate('t.SUB_VALUE', 'rng_seg')}
            GROUP BY t.RDC_CD, t.MAJ_CAT, t.SUB_VALUE, t.MONTH_ID
        ) r
    ) x
    GROUP BY 1, 2, 3, 4`;
  }

  const B = {
    ST_NT_PCT: stNt, GRT_NT_PCT: grtNt, GRT_CONS_PCT: grtCons, GRT_CAP_PCT: grtCap,
  };
  let out = sql.replace(/\{\{GRT_RET_BODY\}\}/g, retBody)
               .replace(/\{\{(\w+):([\w.]+)(?::([\w.]+))?\}\}/g, (m, k, a, b) => {
                 if (!B[k]) throw new Error(`[aks-opt-pr] unknown algo placeholder ${m}`);
                 return B[k](a, b);
               });
  if (/\{\{/.test(out)) throw new Error('[aks-opt-pr] unresolved algo placeholder in Option PR SQL');
  return out;
}

/* A non-SEG level's result tables and run log are created on first use, LIKE their SEG
   twins (structure only, no rows), so they cannot drift from the columns the SEG store
   writes. Once per process. */
const _coLevelReady = new Set();
async function ensureLevelTables(L) {
  if (!L || L.key === 'SEG' || _coLevelReady.has(L.key)) return;
  const S = CO_LEVELS.SEG;
  await sf.query(`CREATE TABLE IF NOT EXISTS ${L.options}  LIKE ${S.options}`, {});
  await sf.query(`CREATE TABLE IF NOT EXISTS ${L.optionpr} LIKE ${S.optionpr}`, {});
  try { await sf.query(`CREATE TABLE IF NOT EXISTS ${L.runLog} LIKE ${S.runLog}`, {}); }
  catch (e) { console.warn(`[aks-opt-pr] ${L.key} run log unavailable:`, e.message); }
  _coLevelReady.add(L.key);
}

/** The store targets of a level. SEG is the original CO_STORABLE object itself. */
function coStorable(L) {
  if (!L || L.key === 'SEG') return CO_STORABLE;
  return {
    options:  { table: L.options,  cols: CO_OPTIONS_RESULT_COLS,  hist: L.optionsHist },
    optionpr: { table: L.optionpr, cols: CO_OPTIONPR_RESULT_COLS, hist: L.optionprHist },
  };
}

/* The Map above is a live index for the POLL; this is the DURABLE record (db-scripts/381).
   Two different jobs, so two different stores: the Map answers "how far along is the run
   I am watching" and dies with the process, the table answers "what has this module done"
   and outlives it. The page's Run-complete strip reads the TABLE, so the same last run is
   shown to everyone on every machine.

   NEITHER WRITE MAY BREAK A RUN. A 4-minute compute that succeeded must not be reported as
   a failure because its bookkeeping row could not be written, so both calls swallow their
   own errors to the log and nothing else. The consequence is stated rather than hidden: a
   lost INSERT means that run is missing from the history, and a lost UPDATE leaves it at
   'running' -- which the reader already has to handle, because a killed process leaves the
   same row. */
const coRunLogInsert = (row, table = O_CO_RUN_LOG) => sf.query(
  `INSERT INTO ${table}
     (RUN_TOKEN, VIEW_ID, SHAPE, RUN_PREFIX, SCOPE_JSON, TOTAL_STMTS, STARTED_AT, STATUS, RUN_BY, HOST)
   SELECT @token, @view, @shape, @prefix, @scope, @total, CURRENT_TIMESTAMP(), 'running', @by, @host`,
  row).catch(e => console.error('[aks-opt-pr] run-log insert failed', e.message));

const coRunLogFinish = (row, table = O_CO_RUN_LOG) => sf.query(
  `UPDATE ${table}
      SET ENDED_AT = CURRENT_TIMESTAMP(), DURATION_MS = @ms, ROW_COUNT = @rows,
          STORED_ROWS = @stored, STATUS = @status, ERROR_TEXT = @error
    WHERE RUN_TOKEN = @token AND STATUS = 'running'`,
  row).catch(e => console.error('[aks-opt-pr] run-log finish failed', e.message));

/* The cost bucket. An all-categories Run is minutes and one category is seconds, so an
   estimate averaged over both would be useless for either -- the bucket is what makes
   "about 2m left" worth printing. Category COUNT, not the names: a different single
   category reuses another single category's timing, which is an estimate and is labelled
   as one on the page. */
function coRunShape(view, params, stored) {
  const n = (params && params.maj_cat) ? String(params.maj_cat).split('|').length : 0;
  return `${view}|${stored ? 'compute' : 'read'}|${n ? `${n}cat` : 'allcat'}`;
}

/* Last successful duration for this run's shape, read once per run and cached on its
   Map entry. `undefined` means not looked up yet; `null` means looked up and there is no
   earlier run -- the page prints those two differently, so they must not collapse. */
async function coShapeEstimate(run) {
  if (run.estimateMs !== undefined) return run.estimateMs;
  let ms = null;
  try {
    const r = await sf.queryOne(
      `SELECT DURATION_MS AS MS FROM ${run.runLog || O_CO_RUN_LOG}
        WHERE SHAPE = @shape AND STATUS = 'completed' AND DURATION_MS IS NOT NULL
          AND RUN_TOKEN <> @token
        ORDER BY STARTED_AT DESC LIMIT 1`,
      { shape: run.shape || '', token: run.token || '' });
    ms = r && r.MS != null ? Number(r.MS) : null;
  } catch { ms = null; }      // absent table / poll hiccup: no estimate, not an error
  run.estimateMs = ms;
  return ms;
}

/** Drop finished/abandoned runs. Called on every register, so no timer is needed. */
function coRunsSweep() {
  const now = Date.now();
  for (const [k, r] of CO_RUNS) if (now - r.startedAt > CO_RUN_TTL_MS) CO_RUNS.delete(k);
}

/**
 * Remember what a run is ABOUT to do, so the poll can say how far through it is.
 * Token is client-supplied and only ever used as a Map key and echoed back.
 */
function coRunRegister(token, info) {
  if (!token) return;
  coRunsSweep();
  // `token` is kept ON the entry as well as being its key: coShapeEstimate excludes the
  // current run from its own estimate, and a Map value that does not know its key cannot.
  CO_RUNS.set(String(token), { ...info, token: String(token), startedAt: Date.now(), phase: 'running' });
  coRunLogInsert({
    token: String(token), view: info.view || null, shape: info.shape || null,
    prefix: info.prefix || null,
    scope: JSON.stringify(info.scope || {}).slice(0, 4000),
    total: info.totalStmts || null,
    by: info.runBy || 'system',
    // Which box served the run. The module already runs on more than one instance,
    // and "it was slow" is a different investigation depending on where.
    host: require('os').hostname().slice(0, 120),
  }, info.runLog);
}
function coRunFinish(token, patch) {
  if (!token) return;
  const r = CO_RUNS.get(String(token));
  if (r) CO_RUNS.set(String(token), { ...r, ...patch, endedAt: Date.now() });
  coRunLogFinish({
    token: String(token),
    ms: r ? Date.now() - r.startedAt : null,
    rows:   patch.rows   != null ? patch.rows   : null,
    stored: patch.stored != null ? patch.stored : null,
    status: patch.phase === 'error' ? 'failed' : 'completed',
    error: patch.error ? String(patch.error).slice(0, 4000) : null,
  }, r && r.runLog);
}

async function runCoView(view, params, opts = {}) {
  /* BOTH stored views chain. `optionpr` was added 2026-08-18 to match the MSSQL fix:
     it used to read co_alloc directly and so carried the STATIC uploaded DC stock into
     every month, because SLV_OPT_PR_DC_GRT_STK has no month column. The workbook takes
     a month's OP-DC-STK-Q from the PREVIOUS month's BGT-DC CL-STK-Q — measured on
     DH24/M_JEANS/E, 14,252 → 3,614 → 0 across JUL/AUG/SEP. Reading the static figure
     hands the cluster several times the supply it has, so PUR-Q collapses toward zero.

     The chain runs at STORE grain, so optionpr cannot chain its own final (that is
     option-line grain). It builds the SAME chain the options view builds, then rolls
     the option lines up from it — see CO_OPTIONPR_FROM_CHAIN. */
  const chained  = view === 'options' || view === 'optionpr';
  const L        = opts.level || CO_LEVELS.SEG;                  // SEG unless the Fabric page asked
  // REV algo (2026-11-24): Algo Config read once per run, written into the SQL as literals.
  const algoP    = await loadCoAlgoParams();
  const chainCte = coAlgoSql(coLevelSql(L, CO_HEAD + CO_TAIL + CO_VIEW_FINAL.options), algoP, L);   // always store grain
  const cte    = chained ? chainCte : coAlgoSql(coLevelSql(L, CO_HEAD + CO_TAIL + CO_VIEW_FINAL[view]), algoP, L);
  const prefix = `CO_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_`;
  const { stmts, tbl, names: cteNames } = stagedStatements(cte, prefix, params);

  let src = tbl('final');
  if (chained) {
    // MSEQ = 1 is the earliest month IN THE CURRENT FILTER; final already emits
    // the seeded form of the recurrence, so the walk starts at 2.
    stmts.push({ sql: `CREATE OR REPLACE TEMPORARY TABLE ${tbl('co_chain')} AS
                       SELECT *, DENSE_RANK() OVER (ORDER BY MONTH_DATE) AS MSEQ
                       FROM ${tbl('final')}`, params });
    stmts.push(...coChainStatements(tbl('co_chain'), await coMonthSpan(params, L)));
    src = tbl('co_chain');

    if (view === 'optionpr') {
      // Roll option lines up FROM the chained store rows into a second temp table.
      stmts.push({ sql: `CREATE OR REPLACE TEMPORARY TABLE ${tbl('co_optpr')} AS
                         ${CO_OPTIONPR_FROM_CHAIN(tbl('co_chain'))}`, params: {} });
      src = tbl('co_optpr');
    }
  }

  const binds = { ...params };
  const where = coColFilterWhere(opts.colFilters, binds, opts.distinctCol);

  if (opts.distinctCol) {
    const res = await sf.batch([...stmts, {
      sql: `SELECT DISTINCT CAST(${sf.q(opts.distinctCol)} AS VARCHAR(200)) AS V
            FROM ${src}${where} ORDER BY V LIMIT 500`, params: binds,
    }], { warehouse: CALC_WH });
    return { values: res[res.length - 1].map(r => r.V).filter(v => v != null) };
  }

  let order = CO_VIEW_ORDER[view];
  if (opts.sortBy) {
    // 'Month' is a "MON-YYYY" string — sort by the real date so it is chronological.
    const col = (opts.sortBy === 'MONTH_YEAR' && view !== 'majcat' && view !== 'batta')
      ? 'MONTH_DATE' : opts.sortBy;
    const dir = opts.sortDir === 'desc' ? 'DESC' : 'ASC';
    const tie = order.split(',').map(s => s.trim()).filter(s => s.toUpperCase() !== col);
    order = `${sf.q(col)} ${dir}` + (tie.length ? ', ' + tie.join(', ') : '');
  }

  if (opts.exportAll) {
    const res = await sf.batch([...stmts, {
      sql: `SELECT * FROM ${src}${where} ORDER BY ${order} LIMIT 500000`, params: binds,
    }], { warehouse: CALC_WH });
    const rows = res[res.length - 1];
    return { rows, total: rows.length };
  }

  const tail = [
    { sql: `SELECT COUNT(*) AS CNT FROM ${src}${where}`, params: binds },
    { sql: `SELECT * FROM ${src}${where} ORDER BY ${order} LIMIT ${opts.limit} OFFSET ${opts.offset}`,
      params: binds },
  ];
  // The Options store path reuses the SAME materialised chain — re-deriving it for
  // the INSERT would compute the whole pipeline a second time, and (worse) a second
  // derivation is a second chance to disagree with what the user was just shown.
  if (opts.store) tail.push(...opts.store(src, binds));

  /* multiPrefix: `stmts` is the CTE materialisation plus the unrolled month chain —
     56 + 143 statements on an All-Months Run, every one a CREATE TEMPORARY TABLE or an
     UPDATE whose result is discarded. Sent one-per-round-trip that cost ~184 s, almost
     all of it fixed per-statement overhead (a 32 k-row UPDATE measured 606 ms against
     600 ms for a no-op). Grouping them into one request keeps the order, the session and
     the temp tables, and only removes round-trips. The tail SELECTs stay serial: their
     rows are read positionally below. */
  /* The shape of the work, recorded BEFORE it starts: the poll needs to know the
     denominator, and after the fact there is nothing left to ask. `names` is the CTE
     list in dependency order, which is what turns "31 done" into "building co_alloc". */
  coRunRegister(opts.progressToken, {
    prefix, view,
    cteNames,
    ctaCount:   stmts.length,
    tailCount:  tail.length,
    // Only statements carrying the run prefix are visible to the progress poll; the store's
    // DELETE and history copy do not, and counting them left every run at "71 of 72".
    totalStmts: stmts.length + tail.filter(t => String(t.sql).includes(prefix)).length,
    // What the cost bucket and the history row are keyed and labelled by.
    shape: coRunShape(view, params, !!opts.store),
    scope: { month_year: params.month_year, maj_cat: params.maj_cat,
             rng_seg: params.rng_seg, rdc_cd: params.rdc_cd, band_round: params.band_round },
    runBy: opts.runBy || 'system',
    runLog: L.runLog,
  });

  try {
    const res = await sf.batch([...stmts, ...tail],
                               { warehouse: CALC_WH, multiPrefix: stmts.length });
    const out = {
      total: Number(res[stmts.length][0]?.CNT || 0),
      rows:  res[stmts.length + 1],
    };
    if (opts.store) out.storeResults = res.slice(stmts.length + 2);
    /* The stored-row count comes from the INSERT's own result, not from out.total: a
       filtered Run shows one page of a larger total, and the number worth logging is what
       actually landed in AKS_GOLD. Absent (no Store in DB) stays NULL rather than 0. */
    const ins = opts.storeInsertAt != null
      ? (out.storeResults || [])[opts.storeInsertAt]?.[0]
      : (out.storeResults || []).map(r => r && r[0]).find(r => r && (
          r['number of rows inserted'] != null || r.NUMBER_OF_ROWS_INSERTED != null));
    coRunFinish(opts.progressToken, {
      phase: 'done',
      rows: out.total,
      stored: ins ? Number(ins['number of rows inserted'] ?? ins.NUMBER_OF_ROWS_INSERTED) : null,
    });
    return out;
  } catch (e) {
    // The poll is how the page learns a run died while it was waiting, so the failure
    // has to reach the registry too -- not only the rejected request.
    coRunFinish(opts.progressToken, { phase: 'error', error: e.message });
    throw e;
  }
}

/* The 36 columns the Options view stores, in GLD_CO_OPT_OPTIONS_RESULT order.
   co_opt_pr.py:976. ST_TRF_IN_Q is in the table but NOT in this list — the MSSQL
   original does not populate it either, and this port does not quietly start. */
const CO_OPTIONS_RESULT_COLS = [
  'RDC_CD', 'RDC_NM', 'ST_CD', 'ST_NM', 'MAJ_CAT', 'SSN', 'RNG_SEG', 'MONTH_YEAR', 'ACC_DENSITY',
  'SEG_CONT_PCT', 'SEG_SALE_Q', 'SEG_SALE_NX_Q', 'SEG_DISP_Q', 'ST_OPT_CNT', 'PER_OPT_SALE_Q',
  'MBQ', 'PER_OPT_MBQ', 'ST_STK_Q', 'NT_ACT_STK_Q', 'NET_OP_STK_Q', 'TRF_IN_STK_Q',
  'BTM_UP_TRF_IN', 'DC_STK_Q', 'TTL_GRT_Q', 'OP_GRT_QTY', 'NT_ACT_GRT_STK',
  'GRT_CONS_PCT', 'GRT_Q', 'TTL_DC_STK_Q',
  'FINAL_PUR_Q', 'PUR_Q_OPT',
  'PUR_PER_OPT_Q', 'BGT_NT_ACT_Q', 'REV_DC_STK', 'NET_ST_CL_STK_Q', 'BGT_DC_CL_STK_Q',
  'BGT_GRT_CL_STK_Q',
].join(', ');

/* The 12 columns the Option PR view stores, in GLD_CO_OPT_OPTIONPR_RESULT order.
   Mirrors _OPTIONPR_RESULT_COLS in co_opt_pr.py. MONTH_DATE rides along so the restore
   can sort months chronologically rather than alphabetically. */
const CO_OPTIONPR_RESULT_COLS = [
  'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'RNG_SEG', 'MONTH_YEAR', 'MONTH_DATE', 'TTL_OPT',
  'OPT_NO', 'BGT_OP_ST_CNT', 'BGT_OP_SALE_Q', 'PUR_ST_CNT', 'PUR_OP_QTY',
].join(', ');

/* Views whose Run result is PERSISTED so the tab restores after a refresh. Config
   rather than an if/else per view: the two stores differ only in target table and
   column list, and a second hand-written copy of the delete + insert is how the two
   would drift apart. Mirrors _STORABLE in co_opt_pr.py. */
const CO_STORABLE = {
  options:  { table: G_CO_OPTIONS,  cols: CO_OPTIONS_RESULT_COLS,  hist: G_CO_OPTIONS_HIST },
  optionpr: { table: G_CO_OPTIONPR, cols: CO_OPTIONPR_RESULT_COLS, hist: G_CO_OPTIONPR_HIST },
};
const CO_META_COLS = 'RUN_BY, RUN_AT, RUN_ID, RUN_SCOPE';

/* Create the history twin of a store table on first use (LIKE copies the columns, not the
   rows), then give it any store column the live table gained since. Once per process. */
const _coHistReady = new Set();
async function ensureHist(st) {
  const bare = String(st.hist).split('.').pop();
  if (_coHistReady.has(bare)) return true;
  try {
    await sf.query(`CREATE TABLE IF NOT EXISTS ${st.hist} LIKE ${st.table}`, {});
    await ensureStoreCols(st.hist, st.cols);
    _coHistReady.add(bare);
    return true;
  } catch (e) {
    console.warn('[aks-opt-pr] history table unavailable, storing without it:', e.message);
    return false;
  }
}

/* A run-id-pinned read covers the live table AND its history: a run whose rows were moved
   to history -- wholly, or partly by a narrower later run -- still reads complete. */
function coPinnedSource(table, hist, cols) {
  return `(SELECT ${cols}, ${CO_META_COLS} FROM ${table}
           UNION ALL
           SELECT ${cols}, ${CO_META_COLS} FROM ${hist})`;
}
const _coHistSeen = new Set();
async function histExists(hist) {
  const bare = String(hist).split('.').pop();
  if (_coHistSeen.has(bare)) return true;
  const ok = await sf.tableExists('AKS_GOLD', bare);
  if (ok) _coHistSeen.add(bare);
  return ok;
}

/* The replace-by-scope DELETE for the Options store. FOUR pipe-delimited lists —
   four, not three (aksRegistry.optpr OPT_PR_OUTPUTS.CO_OPT_OPTIONS_RESULT). Getting
   this scope wrong does not error, it accumulates duplicate stored rows. */
const CO_OPTIONS_DELETE_WHERE = [
  splitListPredicate('MONTH_YEAR', 'month_year'),
  splitListPredicate('MAJ_CAT',    'maj_cat'),
  splitListPredicate('RNG_SEG',    'rng_seg'),
  splitListPredicate('RDC_CD',     'rdc_cd'),
].join('\n  AND ');

/* Text columns of the CO store lists; everything else is a measure. Only consulted for
   a column that is MISSING, so a wrong guess here can never alter an existing column. */
const CO_STORE_TEXT = {
  RDC_CD: 'VARCHAR(20)', RDC_NM: 'VARCHAR(100)', ST_CD: 'VARCHAR(20)',
  ST_NM: 'VARCHAR(150)', MAJ_CAT: 'VARCHAR(100)', RNG_SEG: 'VARCHAR(50)',
  MONTH_YEAR: 'VARCHAR(20)', SSN: 'VARCHAR(20)', OPT_NO: 'VARCHAR(10)',
  RUN_BY: 'VARCHAR(100)', MONTH_DATE: 'DATE',
};
// Checked once per process per table: the INFORMATION_SCHEMA read costs a round-trip,
// and the answer only changes when this file does — which means a restart.
const _coStoreChecked = new Set();

/**
 * Add any column the store list writes that the target table lacks.
 *
 * Additive only, and IF NOT EXISTS, so it cannot drop or retype anything. Failures are
 * swallowed: if the ALTER is refused the INSERT will fail anyway and say why, and a
 * permission problem here should not block a Run that was not going to store.
 */
async function ensureStoreCols(table, colsCsv) {
  const bare = String(table).split('.').pop();
  if (_coStoreChecked.has(bare)) return;
  try {
    const want = String(colsCsv).split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
    const have = (await sf.columnsOf('AKS_GOLD', bare))
      .map(c => String(c.COLUMN_NAME).toUpperCase());
    if (!have.length) return;                       // table not created yet — not our job
    for (const c of want.filter(c => !have.includes(c))) {
      const type = CO_STORE_TEXT[c] || 'FLOAT';
      await sf.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${c} ${type}`, {});
      console.log(`[aks-opt-pr] ${bare}: added missing store column ${c} ${type}`);
    }
    _coStoreChecked.add(bare);
  } catch (e) {
    console.warn('[aks-opt-pr] ensureStoreCols:', e.message);
  }
}

/* ── POST /co-opt-pr-run ────────────────────────────────────────────────────
   co_opt_pr.py:1191. Errors are returned as { error } with a 200 and an empty
   grid, not thrown: that is the shape OptionPr.jsx already reads (it checks
   res.data.error before res.data.data), and a 500 would lose the message.
   ------------------------------------------------------------------------- */
router.post('/co-opt-pr-run', requirePermission(PERM), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const view = String(body.view || 'batta').trim().toLowerCase();
  const page  = Math.max(1, parseInt(body.page, 10) || 1);
  const limit = Math.min(1000, Math.max(1, parseInt(body.limit, 10) || 100));
  const empty = { data: [], total: 0, page, limit };

  const L = coLevel(req);
  if (!L) return res.json({ ...empty, error: CO_LEVEL_ERROR });
  if (!L.views.includes(view)) {
    return res.json({ ...empty, error: `unknown view "${view}" (expected one of ${L.views.join(', ')})` });
  }

  const params = parseCoFilters(body);
  const distinctCol = IDENT.test(body.distinct_col || '')
    ? String(body.distinct_col).toUpperCase() : null;

  try {
    await ensureLevelTables(L);
    if (distinctCol) {
      const { values } = await runCoView(view, params, { distinctCol, colFilters: body.col_filters, level: L });
      return res.json({ values, view, col: distinctCol });
    }

    const opts = {
      // Client-generated, used only as a Map key and echoed back by /co-opt-pr-progress.
      // Bounded and character-checked because it is user input that names a lookup.
      progressToken: /^[A-Za-z0-9_-]{8,64}$/.test(String(body.run_token || ''))
        ? String(body.run_token) : null,
      runBy: (req.user && req.user.username) || 'system',
      colFilters: body.col_filters,
      sortBy:  IDENT.test(body.sort_by || '') ? String(body.sort_by).toUpperCase() : null,
      sortDir: String(body.sort_dir || '').toLowerCase(),
      exportAll: !!body.export_all,
      offset: (page - 1) * limit,
      limit,
      level: L,
    };

    // 'Store in DB': persist the FULL filtered Options result — replace-by-scope,
    // server-side, in the same batch that produced the rows on screen. Header
    // col_filters are intentionally NOT applied: the stored set is the full scope.
    let runId = null;
    if (coStorable(L)[view] && body.store_result) {
      const st = coStorable(L)[view];
      // The store target must actually HAVE the columns the store list writes. It fell
      // six behind on 2026-08-25 — SSN plus the five GRT columns were added to the list
      // while GLD_CO_OPT_OPTIONS_RESULT stayed at 36 — and the only symptom was a Run
      // that ended with an empty grid, because the failing INSERT took the whole batch
      // down. The MSSQL side has self-healed its columns for a while
      // (saleplan.js GET /co-opt-pr-saved); this is the same guarantee here.
      await ensureStoreCols(st.table, st.cols);
      const withHist = await ensureHist(st);
      const approvalOn = await ensureApprovalTable();
      runId = Date.now();                                     // [D5]
      const runBy = String(body.saved_by || 'system').slice(0, 100);
      const scope = JSON.stringify({
        month_years: (params.month_year || '').split('|').filter(Boolean),
        maj_cats:    (params.maj_cat    || '').split('|').filter(Boolean),
        rng_segs:    (params.rng_seg    || '').split('|').filter(Boolean),
        rdc_cds:     (params.rdc_cd     || '').split('|').filter(Boolean),
        band_round:  params.band_round,
      });
      // ATOMICITY, stated because sf.batch() is explicitly NOT a transaction.
      // These two run LAST, after every CREATE TEMPORARY TABLE has succeeded, so
      // the whole compute is already materialised before anything is deleted —
      // the same window sf.bulkLoad() closes by PUTting the file before its
      // DELETE. What remains (the INSERT itself failing after the DELETE) is the
      // residual this codebase already accepts on the OPT PR save path; the
      // scope is recoverable by re-running with Store in DB ticked.
      opts.store = (src, binds) => {
        Object.assign(binds, { run_by: runBy, run_id: runId, run_scope: scope });
        const keep = withHist ? [
          // The rows this store replaces, kept as a previous run before the DELETE.
          { sql: `INSERT INTO ${st.hist} (${st.cols}, ${CO_META_COLS})
                  SELECT ${st.cols}, ${CO_META_COLS}
                  FROM ${st.table} WHERE ${CO_OPTIONS_DELETE_WHERE}`, params: binds },
        ] : [];
        // An APPROVED run is never trimmed (CO_OPT_PR_APPROVAL, db-scripts/457).
        const keepApproved = approvalOn
          ? ` AND RUN_ID NOT IN (SELECT ${view === 'options' ? 'OPTIONS_RUN_ID' : 'OPTIONPR_RUN_ID'}
                                 FROM ${O_CO_APPROVAL} WHERE LEVEL_ID = '${L.key}'
                                   AND ${view === 'options' ? 'OPTIONS_RUN_ID' : 'OPTIONPR_RUN_ID'} IS NOT NULL)`
          : '';
        const trim = withHist ? [
          // Keep the newest CO_HIST_KEEP runs of history; older ones go.
          // A scalar cutoff, not NOT IN (… QUALIFY …): Snowflake will not compile a
          // windowed subquery inside a DELETE's WHERE ("Unsupported subquery type"),
          // and that failure, as the batch's last statement, failed every stored Run.
          // RUN_ID is a NUMBER (Date.now()), so "older" is "<".
          { sql: `DELETE FROM ${st.hist}
                  WHERE RUN_ID IS NULL OR (RUN_ID < (
                    SELECT MIN(RUN_ID) FROM (SELECT DISTINCT RUN_ID FROM ${st.hist}
                                             WHERE RUN_ID IS NOT NULL
                                             ORDER BY RUN_ID DESC LIMIT ${CO_HIST_KEEP}))${keepApproved})`, params: {} },
        ] : [];
        opts.storeInsertAt = keep.length + 1;     // position of the live INSERT's result
        return [
          ...keep,
          { sql: `DELETE FROM ${st.table} WHERE ${CO_OPTIONS_DELETE_WHERE}`, params: binds },
          { sql: `INSERT INTO ${st.table} (${st.cols}, RUN_BY, RUN_AT, RUN_ID, RUN_SCOPE)
                  SELECT ${st.cols}, @run_by, CURRENT_TIMESTAMP(), @run_id, @run_scope
                  FROM ${src}`, params: binds },
          ...trim,
        ];
      };
    }

    const out = await runCoView(view, params, opts);
    const body_ = {
      data: out.rows, total: out.total, page, limit,
      view, month_year: params.month_year,
    };
    if (out.storeResults) {
      // Snowflake returns the affected-row count as a single-row result set.
      const ins = out.storeResults[opts.storeInsertAt ?? 1]?.[0] || {};
      body_.stored = Number(ins['number of rows inserted'] ?? ins.NUMBER_OF_ROWS_INSERTED ?? 0);
      body_.run_id = runId;
    }
    // SLV_DIM_PRODUCT is EMPTY on the live account (the same gap aks_transfer_in_month
    // reports for its seasonal cap). ACC_DENSITY then resolves to 0 for every row,
    // ST_OPT_CNT goes NULL and the whole option-count side of these views collapses to
    // zeros that look perfectly plausible. Reported, never silently absorbed.
    // Only a view that REPORTS ACC_DENSITY can evidence anything about it. `optionpr`
    // and `batta` are rolled up past it and carry no such column, so `!r.ACC_DENSITY`
    // was true on every row of a perfectly healthy Run and this warning fired every
    // time — telling the user their numbers were untrustworthy while SLV_DIM_PRODUCT
    // held 443 non-null rows. Checking for the column's PRESENCE is the difference
    // between "the density is zero" and "this view does not carry the density".
    if (view !== 'majcat' && out.rows?.length
        && Object.prototype.hasOwnProperty.call(out.rows[0], 'ACC_DENSITY')
        && out.rows.every(r => !r.ACC_DENSITY)) {
      body_.warning = 'Every row resolved ACC_DENSITY = 0, so ST_OPT_CNT / PER_OPT_MBQ '
                    + `and everything derived from them are 0. ${CO_SRC.PRODUCT} is the `
                    + 'source (MAJ_CAT -> ACC_DENSITY) and is empty or has no matching '
                    + 'MAJ_CAT — promote PRODUCT_MASTER before trusting these numbers.';
    }
    res.json(body_);
  } catch (e) {
    const tok = String(body.run_token || '');
    const cancelled = !!(tok && CO_RUNS.get(tok)?.cancelRequested);
    res.json({ ...empty, error: cancelled ? 'Cancelled — nothing was stored.' : e.message, cancelled, view });
  }
}));

/* ── POST /co-opt-pr-save ───────────────────────────────────────────────────
   co_opt_pr.py:1381. Persists the batta (final) view into GLD_CO_OPT_PR_RESULT,
   delete + insert on the THREE-list scope (no RDC_CD: the BATTA grain has no RDC).

   The DELETE and the INSERT share the batch, so the staged temp tables are still
   alive for the INSERT..SELECT and a failure part-way leaves neither applied.
   ------------------------------------------------------------------------- */
router.post('/co-opt-pr-save', requirePermission(PERM), asyncHandler(async (req, res) => {
  const body   = req.body || {};
  const t0     = Date.now();
  const params = parseCoFilters(body);
  params.saved_by = String(body.saved_by || 'system').slice(0, 100);
  const L = coLevel(req);
  if (!L || !L.batta) {
    return res.json({ error: 'Save Result (Final · BATTA) is available on Option SEG PR only.' });
  }

  try {
    const cte    = CO_HEAD + CO_TAIL + CO_VIEW_FINAL.batta;
    const prefix = `CO_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_`;
    const { stmts, tbl } = stagedStatements(cte, prefix, params);

    const del = `DELETE FROM ${G_CO_PR} WHERE ` + [
      splitListPredicate('MONTH_YEAR', 'month_year'),
      splitListPredicate('MAJ_CAT',    'maj_cat'),
      splitListPredicate('RNG_SEG',    'rng_seg'),
    ].join('\n  AND ');

    const ins = `
      INSERT INTO ${G_CO_PR}
          (MAJ_CAT, RNG_SEG, MONTH_YEAR, OPT_NO, SEG_RANK, ST_CNT, PR_OPT_Q,
           ART_SNO, BATTA_MJ, BATTA_MJ_SEG, OPT_PR, STATUS, SAVED_BY, SAVED_AT)
      SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, OPT_NO, SEG_RANK, ST_CNT, PR_OPT_Q,
             ART_SNO, BATTA_MJ, BATTA_MJ_SEG, OPT_PR, STATUS, @saved_by, CURRENT_TIMESTAMP()
      FROM ${tbl('final')}`;

    const out = await sf.batch([...stmts,
      { sql: del, params }, { sql: ins, params },
    ], { warehouse: CALC_WH });

    const insRow = out[out.length - 1]?.[0] || {};
    const saved = Number(insRow['number of rows inserted'] ?? insRow.NUMBER_OF_ROWS_INSERTED ?? 0);
    const dur = Date.now() - t0;

    // The log is a separate statement on purpose: it records what happened, so it
    // must not be able to roll the save back.
    await sf.query(`
      INSERT INTO ${O_CO_LOG} (SAVE_ID, MONTH_YEAR, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT, STATUS)
      SELECT @save_id, @month_year, @filter_json, @row_count, @duration_ms, @saved_by, CURRENT_TIMESTAMP(), 'completed'`, {
      save_id: newId(),
      month_year: params.month_year,
      filter_json: JSON.stringify({
        maj_cat: params.maj_cat, rng_seg: params.rng_seg, rdc_cd: params.rdc_cd,
      }),
      row_count: saved, duration_ms: dur, saved_by: params.saved_by,
    });

    res.json({ saved, month_year: params.month_year, duration_ms: dur });
  } catch (e) {
    res.json({ error: e.message });
  }
}));

/* ── GET /co-opt-pr-runs ── the Run history, from the database ───────────────
   Reads AKS_OPS.CO_OPT_PR_RUN_LOG (db-scripts/381). This is what the page's
   "Run complete — started / finished / duration" strip is built from, so the same last
   run is shown to every user on every machine. It replaced a localStorage copy that
   read like a system fact while living in exactly one browser.

   A 'running' ROW IS NOT NECESSARILY A RUNNING RUN. The row is inserted when the run
   starts and updated when it ends, so a process killed mid-run -- a restart, a crash,
   a proxy timeout -- leaves it at 'running' forever. Past a generous ceiling this
   reports `stale: true` instead, and the page says "no completion recorded". Claiming
   a six-hour-old row is still computing would be the one plainly false thing this
   endpoint could say.

   MISSING TABLE IS AN EMPTY LIST, NOT A 500. db-scripts/381 may not have been run on
   an environment yet, and a history page that cannot load is worse than one that
   honestly has nothing in it.
   ------------------------------------------------------------------------- */
const CO_RUN_STALE_MIN = 45;

router.get('/co-opt-pr-runs', requirePermission(PERM), asyncHandler(async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const view  = String(req.query.view || '').trim();
  const conds = view ? 'WHERE VIEW_ID = @view' : '';
  const L = coLevel(req);
  if (!L) return res.status(400).json({ error: CO_LEVEL_ERROR });
  try {
    await ensureLevelTables(L);
    const rows = await sf.query(`
      SELECT RUN_TOKEN, VIEW_ID, SHAPE, RUN_PREFIX, SCOPE_JSON, TOTAL_STMTS,
             -- As a UTC instant with a trailing Z. The zone-less form printed the stored
             -- America/Los_Angeles wall clock, which the browser read as local time: a run
             -- at 23 Sep 10:45 am IST showed as "22 Sept, 10:15 pm".
             TO_VARCHAR(CONVERT_TIMEZONE('UTC', STARTED_AT), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS STARTED_AT,
             TO_VARCHAR(CONVERT_TIMEZONE('UTC', ENDED_AT),   'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS ENDED_AT,
             DURATION_MS, ROW_COUNT, STORED_ROWS, STATUS, ERROR_TEXT, RUN_BY, HOST,
             -- Computed here, not in the page: whether a 'running' row can still be
             -- believed is a property of this table's write protocol, and the rule
             -- belongs next to it.
             (STATUS = 'running'
              AND STARTED_AT < DATEADD(minute, -${CO_RUN_STALE_MIN}, CURRENT_TIMESTAMP())) AS STALE
      FROM ${L.runLog} ${conds}
      ORDER BY STARTED_AT DESC LIMIT ${limit}`, view ? { view } : {});
    res.json({ runs: rows });
  } catch (e) {
    if (/does not exist|not authorized/i.test(e.message)) {
      return res.json({ runs: [], hint: 'AKS_OPS.CO_OPT_PR_RUN_LOG is absent — run db-scripts/381.' });
    }
    throw e;
  }
}));

/* ── GET /co-opt-pr-progress ── how far through a Run actually is ─────────────
   Answers for ONE run token, by counting that run’s own statements in Snowflake’s
   real-time QUERY_HISTORY. See the RUN PROGRESS block above for why this is a metadata
   read rather than instrumentation of the batch.

   EVERY NUMBER HERE IS MEASURED. `done` is completed child statements, `total` is the
   statement count recorded before the run started, and the stage name is parsed out of
   the statement Snowflake is running right now. Nothing is extrapolated -- when the
   token is unknown (restart, other instance, expired) it says so and returns no
   percentage at all, because the page can fall back to a time estimate but only if it
   is told this one is not real.

   RESULT_LIMIT 10000 with a 90-minute floor: a long All-Months Run is ~200 statements
   and the account does a few hundred queries an hour, so this reaches back far enough
   without scanning history it cannot need. A run older than that is finished anyway. */
/* ── POST /co-opt-pr-cancel ── stop a running Execute (24-Nov-2026) ────────────
   The run is one multi-statement Snowflake request, so it is stopped by cancelling the
   statement it is on: every RUNNING / QUEUED query carrying this run's temp-table prefix
   is cancelled with SYSTEM$CANCEL_QUERY. The batch then fails, the route answers the
   page with an error, and nothing is stored (the DELETE + INSERT come last). The entry is
   flagged so that error reads "Cancelled". */
router.post('/co-opt-pr-cancel', requirePermission(PERM), asyncHandler(async (req, res) => {
  const token = String((req.body && req.body.run_token) || '');
  const run = CO_RUNS.get(token);
  if (!run || !run.prefix) return res.json({ cancelled: 0, state: 'unknown' });
  if (run.phase !== 'running') return res.json({ cancelled: 0, state: run.phase });
  CO_RUNS.set(token, { ...run, cancelRequested: true });
  if (!/^[A-Za-z0-9_]+$/.test(run.prefix)) return res.status(400).json({ error: 'bad run prefix' });
  const rows = await sf.query(`
    SELECT QUERY_ID
    FROM TABLE(${sf.CFG ? sf.CFG.database : 'V2RETAIL'}.INFORMATION_SCHEMA.QUERY_HISTORY(RESULT_LIMIT => 10000))
    WHERE START_TIME > DATEADD(minute, -90, CURRENT_TIMESTAMP())
      AND EXECUTION_STATUS IN ('RUNNING', 'QUEUED', 'RESUMING_WAREHOUSE', 'BLOCKED')
      AND QUERY_TEXT LIKE '%${run.prefix}%'
      AND QUERY_TEXT NOT ILIKE '%QUERY_HISTORY(%'`);
  let n = 0;
  for (const r of rows) {
    if (!/^[0-9a-f-]+$/i.test(String(r.QUERY_ID))) continue;
    try { await sf.query(`SELECT SYSTEM$CANCEL_QUERY('${r.QUERY_ID}') AS R`); n += 1; }
    catch (e) { console.warn('[aks-opt-pr] cancel', r.QUERY_ID, e.message); }
  }
  res.json({ cancelled: n, state: 'cancelling' });
}));

router.get('/co-opt-pr-progress', requirePermission(PERM), asyncHandler(async (req, res) => {
  const token = String(req.query.token || '');
  const run   = CO_RUNS.get(token);
  if (!run) return res.json({ state: 'unknown' });

  const base = {
    state: run.phase, view: run.view,
    elapsedMs: (run.endedAt || Date.now()) - run.startedAt,
    totalStmts: run.totalStmts,
    // The fallback estimate, from the LAST SUCCESSFUL run of the same shape in the log.
    // Served from here rather than from the browser so a machine that has never run this
    // shape still gets an estimate, and everyone's estimate agrees. Cached on the Map
    // entry: the shape cannot change mid-run, so this is one query per run, not per poll.
    estimateMs: await coShapeEstimate(run),
  };
  if (run.phase === 'error') return res.json({ ...base, error: run.error });

  try {
    /* Projected in SQL, not fetched and parsed here: QUERY_TEXT for these statements runs
       to tens of kB each and there are ~200 of them, so selecting the raw text would move
       megabytes per poll to extract two short tokens from it. */
    const rows = await sf.query(`
      SELECT EXECUTION_STATUS AS ST,
             QUERY_TYPE       AS QT,
             REGEXP_SUBSTR(QUERY_TEXT, 'TEMPORARY TABLE ${run.prefix}([A-Za-z0-9_]+)', 1, 1, 'e', 1) AS CTE,
             -- No end anchor: the month index appears twice in the UPDATE (the inner
             -- SELECT's WHERE and the UPDATE's own), both with the SAME m, so any hit is
             -- the right month and anchoring would only make it fragile to trailing text.
             REGEXP_SUBSTR(QUERY_TEXT, 'c.MSEQ = ([0-9]+)', 1, 1, 'e', 1)                            AS MSEQ
      FROM TABLE(${sf.CFG ? sf.CFG.database : 'V2RETAIL'}.INFORMATION_SCHEMA.QUERY_HISTORY(RESULT_LIMIT => 10000))
      WHERE START_TIME > DATEADD(minute, -90, CURRENT_TIMESTAMP())
        AND QUERY_TEXT LIKE '%${run.prefix}%'
        -- The poll itself carries the prefix in its own text (the LIKE above and the
        -- REGEXP), so without this every poll found ITSELF in QUERY_HISTORY: +1 "done"
        -- per poll ("81 of 72 statements"), and the newest match -- a SELECT -- was read as
        -- the "counting + fetching the page" stage while the run was still chaining months.
        -- No statement of the run itself reads QUERY_HISTORY.
        AND QUERY_TEXT NOT ILIKE '%QUERY_HISTORY(%'
        AND QUERY_TYPE <> 'MULTI_STATEMENT'
      ORDER BY START_TIME`);

    const done    = rows.filter(r => r.ST === 'SUCCESS').length;
    const running = rows.filter(r => r.ST === 'RUNNING');
    const cur     = running[running.length - 1] || rows[rows.length - 1] || null;

    // The stage NAME, from what Snowflake is executing right now -- not from a counter
    // this process keeps, which would only ever say "somewhere in the batch".
    let stage = null, label = null;
    if (cur) {
      if (cur.MSEQ)      { stage = 'month-chain';  label = `month ${cur.MSEQ}`; }
      else if (cur.CTE)  { stage = 'materialise';  label = cur.CTE; }
      else if (cur.QT === 'INSERT') { stage = 'store';  label = 'writing AKS_GOLD'; }
      else if (cur.QT === 'SELECT') { stage = 'read';   label = 'counting + fetching the page'; }
    }

    res.json({
      ...base, done,
      // Capped at 99 while the run is open: the last statement is still in flight, and a
      // bar that reads 100% over a running job is the classic progress-bar lie.
      pct: run.totalStmts ? Math.min(run.phase === 'done' ? 100 : 99,
                                     Math.round((done / run.totalStmts) * 100)) : null,
      stage, label,
      /* Counts, not fractions. `cteNames` is the CTE list, but the chain adds a
         co_chain CTAS that is not one of them -- so a "57 of 56" would appear at the
         end of every chained run. The honest denominator is totalStmts above; these
         two are just what has been built so far. */
      ctes:   rows.filter(r => r.CTE  && r.ST === 'SUCCESS').length,
      months: rows.filter(r => r.MSEQ && r.ST === 'SUCCESS').length,
    });
  } catch (e) {
    /* A failed POLL is not a failed RUN, and must never be reported as one -- the run is
       still going. Say the progress is unavailable and let the page fall back. */
    res.json({ ...base, pollError: e.message });
  }
}));

/* ── /co-opt-pr-reset — clear the stored CO Option PR output ────────────────
   WHY A BUTTON EXISTS AT ALL. Run + Save Result only ever REPLACE the rows their
   own filters cover (RESULT_DELETE_WHERE above). So a run whose scope has since
   narrowed leaves the older, wider rows behind, and the grid serves a blend of two
   computations with no way to tell them apart -- the stored table has no notion of
   "current". That is not hypothetical: the 2026-09-18 co_dcg key fix changed every
   DC column, and the 15,152,832 rows written before it can only be got rid of by
   deleting them. Re-running does not remove a row that the new filters do not reach.

   WHY IT GOES THROUGH registerReset AND NOT A TRUNCATE. A bare `DELETE /reset` on
   the weekly Transfer In mirror answered 200 to an automated probe and destroyed
   AKS_GOLD.TRF_IN_PLAN; only Time Travel got it back. Every reset in this module
   shares that one guard, so this one cannot drift from it: the body must name all
   three tables, a full wipe additionally needs the acknowledgement phrase, and the
   response reports rows before/after per table.

   THE SCOPE COLUMNS ARE THE INTERSECTION OF THE THREE TABLES, NOT THE PAGE FILTERS.
   GLD_CO_OPT_PR_RESULT (the BATTA save) carries no RDC_CD and no ST_CD -- it is a
   MAJ_CAT x RNG_SEG x MONTH x OPT_NO grid. registerReset refuses a scope key a
   target does not have rather than dropping it, because an ignored filter on a
   DELETE silently WIDENS the blast radius. Listing only MONTH_YEAR / MAJ_CAT /
   RNG_SEG is therefore the honest set: a Cluster/DC filter cannot scope this reset,
   and the UI says so instead of pretending it applied.

   NOT A TARGET: AKS_OPS.CO_OPT_PR_SAVE_LOG. It is the append-only record of who
   saved and who cleared what. A reset that erased its own audit trail would be the
   one thing nobody could review afterwards.
   ------------------------------------------------------------------------- */
registerReset(router, {
  path: '/co-opt-pr-reset',
  perm: requirePermission(PERM),
  what: 'the stored CO Option PR output (Options, Option PR and Final BATTA)',
  rebuild: 'Run with "Store in DB" ticked rebuilds Options and Option PR; Save Result rebuilds Final BATTA.',
  targets: [
    { table: G_CO_OPTIONS,  optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
    { table: G_CO_OPTIONPR, optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
    { table: G_CO_PR,       optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
  ],
});

/* Option FABRIC (MVGR1) PR's own reset — its two result tables only (it has no BATTA
   save). Separate path and confirm token, so it can never clear a SEG table. */
registerReset(router, {
  path: '/co-opt-pr-mvgr-reset',
  perm: requirePermission(PERM),
  what: 'the stored Option FABRIC (MVGR1) PR output (Options and Option PR)',
  rebuild: 'Run with "Store in DB" ticked on Option FABRIC (MVGR1) PR rebuilds both.',
  targets: [
    { table: CO_LEVELS.MVGR.options,  optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
    { table: CO_LEVELS.MVGR.optionpr, optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
  ],
});

/* Option VENDOR PR's own reset — same shape as the Fabric one, over the _VND tables. */
registerReset(router, {
  path: '/co-opt-pr-vnd-reset',
  perm: requirePermission(PERM),
  what: 'the stored Option VENDOR PR output (Options and Option PR)',
  rebuild: 'Run with "Store in DB" ticked on Option VENDOR PR rebuilds both.',
  targets: [
    { table: CO_LEVELS.VND.options,  optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
    { table: CO_LEVELS.VND.optionpr, optional: true, scopeCols: ['MONTH_YEAR', 'MAJ_CAT', 'RNG_SEG'] },
  ],
});

/* ── GET /opt-pr-algo-doc — the .xlsb algorithm reference ───────────────────
   The MSSQL version builds a 7-sheet ExcelJS workbook from OPT_PR_COLUMN_DEFS
   and hand-written prose (saleplan.js:7456-7776, ~320 lines of formatting). It
   reads no data at all, so there is nothing to migrate: the existing endpoint
   is already database-independent. Rather than fork 320 lines of cell styling
   that would then drift, this returns the same content in JSON plus a pointer.
   DOCUMENTED DEVIATION: format, not content.
   ------------------------------------------------------------------------- */
router.get('/opt-pr-algo-doc', requirePermission(PERM), (_req, res) => {
  res.json({
    note: 'The .xlsb builder in saleplan.js reads no data and is database-independent; '
        + 'GET /api/saleplan/opt-pr-algo-doc still serves it. This endpoint returns the '
        + 'same content as JSON so the mirror does not fork 320 lines of cell styling.',
    config: OPT_PR_CONFIG,
    columns: OPT_PR_COLUMN_DEFS,
    joins: [
      { tables: 'DISP + SALE (driving)', join: 'FULL OUTER JOIN', keys: 'ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR', note: 'COALESCE -> 0 for the missing side' },
      { tables: 'OPT_PR_ST_STK',        join: 'LEFT JOIN', keys: 'ST_CD, MAJ_CAT, RNG_SEG (no month)', note: 'single stock snapshot; NULL -> 0' },
      { tables: 'OPT_PR_GRT_CONS_PCT',  join: 'LEFT JOIN', keys: 'GRT_CD=map(RDC_CD), MAJ_CAT, RNG_SEG, MONTH_YEAR', note: `NULL -> ${OPT_PR_CONFIG.grtConsPctDefault}` },
      { tables: 'OPT_PR_DISP_CONS_PCT', join: 'LEFT JOIN', keys: 'GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR', note: `NULL -> ${OPT_PR_CONFIG.dispConsPct}` },
      { tables: 'OPT_PR_DC_GRT_MONTHLY',join: 'LEFT JOIN', keys: 'GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR', note: 'preferred over the static table when present' },
      { tables: 'OPT_PR_DC_GRT_STK',    join: 'LEFT JOIN', keys: 'GRT_CD, MAJ_CAT, RNG_SEG (no month)', note: 'NULL -> 0' },
      { tables: 'OPT_PR_ACC_DENSITY',   join: 'LEFT JOIN', keys: 'ST_CD, MAJ_CAT (no RNG_SEG)', note: 'NULL -> 0 (fallback mode)' },
    ],
    translation: '/api/aks-opt-pr/translation',
  });
});

/* ── GET /opt-pr-parity — the zone-before-page assertion, on demand ─────────
   Runs the unpaged CTE and the paged CTE over the same scope and diffs every
   column. This is the check that catches the one mistake nobody would report:
   if the zone expansion in OPT_PR_PAGED_CTE is lost, the tier windows see only
   the page's rows, the allocation ratios change, and the grid quietly disagrees
   with the export at every page size but the first.
   ------------------------------------------------------------------------- */
router.get('/opt-pr-parity', requirePermission(PERM), asyncHandler(async (req, res) => {
  const f = parseOptPrFilters(req.query);
  if (!f.month_year || !f.maj_cat) {
    return res.status(400).json({
      error: 'month_year and maj_cat are required — an unscoped parity run would compute '
           + 'the whole 8.3 M-row table twice.' });
  }
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));

  const full = await runStaged(OPT_PR_CALC_CTE, `${RUN_SELECT}
    ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR`, f);
  const paged = await runStaged(OPT_PR_PAGED_CTE, `
    SELECT * FROM calc
    WHERE EXISTS (SELECT 1 FROM keys k WHERE k.ST_CD=calc.ST_CD AND k.MAJ_CAT=calc.MAJ_CAT
                    AND k.RNG_SEG=calc.RNG_SEG AND k.MONTH_YEAR=calc.MONTH_YEAR)
    ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR`,
    { ...f, offset: 0, limit });

  const key = r => [r.ST_CD, r.MAJ_CAT, r.RNG_SEG, r.MONTH_YEAR].join('|');
  const byKey = new Map(full.map(r => [key(r), r]));
  const diffs = [];
  for (const p of paged) {
    const u = byKey.get(key(p));
    if (!u) { diffs.push({ key: key(p), issue: 'row present in paged but not unpaged' }); continue; }
    for (const c of Object.keys(p)) {
      const a = p[c], b = u[c];
      if (a === b) continue;
      if (a === null || b === null) { diffs.push({ key: key(p), col: c, paged: a, unpaged: b }); continue; }
      if (Math.abs(Number(a) - Number(b)) > 1e-9) {
        diffs.push({ key: key(p), col: c, paged: Number(a), unpaged: Number(b) });
      }
    }
  }
  res.json({
    scope: f, pageSize: limit,
    unpagedRows: full.length, pagedRows: paged.length,
    columnsCompared: paged.length ? Object.keys(paged[0]).length : 0,
    identical: diffs.length === 0,
    diffs: diffs.slice(0, 50),
    note: diffs.length === 0
      ? 'Paged and unpaged agree on every column — the zone expansion in front of the '
      + 'pagination is intact, so allocation totals do not depend on page size.'
      : 'MISMATCH. If the differing columns are the tier allocations, the zone expansion '
      + 'in OPT_PR_PAGED_CTE has been broken and the grid no longer agrees with the export.',
  });
}));


/* ============================================================================
   PART 5 — THE INPUT TABLES: table-list · grid · export · upload
   ----------------------------------------------------------------------------
   WHY THIS SECTION EXISTS — the root cause of the "1M+ rows unreachable" 404s.

   It was NOT a path-shape mismatch. It was an ABSENCE. Parts 1-4 above port the
   COMPUTE half of OPT PR (the CTE, the run/summary/export/save chain and the
   saved-result reads). The DATA-ACCESS half — the table list, the twelve input
   grids, the ten exports and the twelve uploaders that upload.js registers under
   /api/upload/opt-pr/* — was never written, on either prefix. Measured:

       GET /api/aks-opt-pr/opt-pr-table-list   404      (this router: compute only)
       GET /api/aks-opt-pr/opt-pr/st-stk       404
       GET /api/aks-upload/opt-pr-table-list   404      (that prefix is masterData.js,
       GET /api/aks-upload/opt-pr/st-stk       404       which owns 15 MASTER tables
                                                         and knows nothing of OPT PR)
       GET /api/aks-opt-pr/opt-pr-months       200      (compute half — always worked)

   Probing "both prefixes" therefore proved only that neither router had the
   route, which reads exactly like a prefix bug and is not one. Everything below
   registers the missing half on THIS router, keeping the live path SEGMENTS
   byte-identical (`/opt-pr/<slug>`, `/opt-pr/<slug>-export`,
   `/opt-pr/<slug>/progress/:jobId`, `/opt-pr-table-list`) so only the base
   differs — which is what apiBase(variant,'optpr') already encodes.

   UPLOAD SEMANTICS — FIXED AT THE REGISTRY, 2026-08-12
   Every live OPT PR uploader is a MERGE: rows absent from the file are LEFT
   ALONE. aksPromote.js used to declare all 13 inputs MODE.REPLACE_ALL, on the
   stated grounds that "upload.js truncates then inserts" — false for all twelve
   uploaders (verified line by line; the MERGE statements are cited on each
   registry entry). This module used to neutralise that with carryForward(),
   copying every untouched Silver row into Bronze so a REPLACE_ALL would land
   what a MERGE lands.

   The registry now says MODE.MERGE for those twelve, so:
     · default `mode=upsert` needs no compensation at all — the promote upserts
       the file's keys and touches nothing else. carryForward() is DELETED.
     · `?mode=replace` — the GRT Considerations page's "Remove all & Insert"
       radio, and still the only mode in which rows can disappear — is an
       anti-join DELETE run AFTER the promote (deleteRowsNotInLoad). After, not
       before, so a file rejected by the promote's assertions cannot empty
       Silver on its way out.
   ========================================================================== */

const IN_UPLOAD = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 1024 },
});

/* ── verbatim from upload.js (via masterData.js) — do not "improve" these ─── */
function safeNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseFloat(val);
  return isNaN(n) ? null : n;
}
const MONTHS3 = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
function excelSerialToMonthYear(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1 || n > 99999) return null;
  const d = new Date((n - 25569) * 86400000);
  return `${MONTHS3[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}
function parseMonthDate(str) {
  const months = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 };
  const parts = String(str).toUpperCase().trim().split(/[-/]/);
  if (parts.length !== 2) return null;
  const mon = months[parts[0]], yr = parseInt(parts[1], 10);
  if (!mon || isNaN(yr)) return null;
  return new Date(yr, mon - 1, 1);
}

/* Month-header recognition, per table, because the live handlers do NOT agree:
     serialOnly  maj-seg-pr            — Excel serials only
     serialOrMon grt-cons-pct, store-month-disp, store-month-sale
     any         grt-consideration     — + ISO headers and 2-digit years
   Widening one table to another's rule would load months the live route drops. */
function monthOfHeader(raw, style) {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const asNum = parseFloat(t);
  if (!isNaN(asNum) && asNum > 40000) return excelSerialToMonthYear(asNum);
  if (style === 'serialOnly') return null;
  if (style === 'any') {
    const iso = t.match(/^(\d{4})-(\d{2})-\d{2}/);
    if (iso) return `${MONTHS3[parseInt(iso[2], 10) - 1]}-${iso[1]}`;
    const two = t.toUpperCase().match(/^([A-Z]{3})[-/](\d{2})$/);
    if (two && MONTHS3.includes(two[1])) return `${two[1]}-20${two[2]}`;
  }
  const up = t.toUpperCase();
  return parseMonthDate(up) ? up : null;
}
const isWeekHeader = (h) => /WK\d+|W\d{2}|WEEK/i.test(String(h));

/* ── File parsing ───────────────────────────────────────────────────────────
   Headers must survive VERBATIM (a month column called `APR-2026` must not be
   normalised to `APR_2026`), so this is the WIDE reader, not the narrow one:
   `w` (the displayed string) for the header row, raw values for the body, so
   safeNum() sees a number rather than "1,234".
   ------------------------------------------------------------------------- */
function parseInputBuffer(buf, fileName) {
  if (/\.csv$/i.test(fileName || '')) {
    const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n').filter(l => l.trim() !== '');
    if (!lines.length) return { headers: [], rows: [], kind: 'csv' };
    const split = (line) => {
      const out = []; let cur = ''; let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') q = false;
          else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { out.push(cur); cur = ''; }
        else cur += ch;
      }
      out.push(cur);
      return out;
    };
    return { headers: split(lines[0]).map(h => h.trim()), rows: lines.slice(1).map(split), kind: 'csv' };
  }
  const XLSX = require('xlsx');
  /* Only sheet one (the only sheet read) is parsed; cellHTML:false drops the
     unused .h strings. Values unchanged. Not dense and cellText stays on: the
     header loop below reads cells by address and uses cell.w. */
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellHTML: false, sheets: 0 });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws['!ref']) return { headers: [], rows: [], kind: 'xlsx' };
  const ref = XLSX.utils.decode_range(ws['!ref']);
  const headers = [];
  for (let C = ref.s.c; C <= ref.e.c; C++) {
    const cell = ws[XLSX.utils.encode_cell({ r: ref.s.r, c: C })];
    if (cell == null || cell.v == null) { headers.push(''); continue; }
    headers.push(String(cell.w != null ? cell.w : cell.v).trim());
  }
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  return { headers, rows: aoa.slice(1), kind: 'xlsx' };
}

/* upload.js reads Object.keys(rows[0]) — the keys of the FIRST DATA ROW. For an
   xlsx that means a column whose first data cell is blank is dropped for the
   whole file. That is a real defect in the original and it is reproduced, not
   fixed: "fixing" it would load more rows on the mirror than on SQL Server. */
function candidateHeaders(headers, rows, kind) {
  if (kind === 'csv' || !rows.length) return headers.filter(h => h !== '');
  const first = rows[0] || [];
  return headers.filter((h, i) => h !== '' && first[i] !== null && first[i] !== undefined && first[i] !== '');
}

// 'MAJ-CAT' / 'MAJ CAT' / 'MAJ_CAT' / 'MAJCAT' all collapse to MAJCAT, which is
// how the live `r['MAJ-CAT'] || r['MAJ CAT'] || …` alias ladders are expressed
// here without repeating four spellings at every call site.
const normKey = s => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function headerIndex(headers) {
  const byNorm = new Map();
  headers.forEach((h, i) => {
    const n = normKey(h);
    if (n && !byNorm.has(n)) byNorm.set(n, i);
  });
  return byNorm;
}
/** First non-blank cell among the aliased columns, as a trimmed string. */
function pick(row, byNorm, aliases) {
  for (const a of aliases) {
    const i = byNorm.get(normKey(a));
    if (i === undefined) continue;
    const v = row[i];
    if (v !== null && v !== undefined && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}
function pickNum(row, byNorm, aliases) {
  for (const a of aliases) {
    const i = byNorm.get(normKey(a));
    if (i === undefined) continue;
    const v = row[i];
    if (v !== null && v !== undefined && v !== '') return safeNum(v);
  }
  return null;
}

/* ============================================================================
   THE TABLE CATALOGUE
   ----------------------------------------------------------------------------
   grid / order / search columns are copied from the live handler for that table,
   NOT invented: the mirror returning a different column set or a different sort
   is the quiet kind of divergence nobody reports.
   `listed` marks the nine tables /opt-pr-table-list advertises — GRT
   Consideration, DC GRT Monthly and Disp Cons % are deliberately absent from
   the live list and stay absent here.
   ========================================================================== */
const IN = {
  'dc-grt-stk': {
    logical: 'OPT_PR_DC_GRT_STK', id: 'dc_grt_stk', label: 'DC GRT Stock',
    sheet: 'OPT PR DC GRT STK', listed: true, background: false,
    grid: ['GRT_CD','MAJ_CAT','RNG_SEG','DC_STK_Q','GRT_STK_Q','STK_Q','UPDATED_AT'],
    search: ['GRT_CD','MAJ_CAT'], order: ['GRT_CD','MAJ_CAT','RNG_SEG'],
    exportSearch: ['GRT_CD','MAJ_CAT'], exportOrder: ['GRT_CD','MAJ_CAT','RNG_SEG'],
    build: (p) => buildFlat(p, {
      keys: [
        { col: 'GRT_CD',  label: 'DC/GRT_CD', from: ['DC','GRT CD','GRT_CD','DC CD','DC_CD'] },
        { col: 'MAJ_CAT', label: 'MAJ_CAT',   from: ['MAJ-CAT','MAJ CAT','MAJ_CAT','MAJCAT'] },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG','RNG SEG'], blank: '' }],
      // the live handler ACCUMULATES on a repeated key rather than overwriting
      sum: [
        { col: 'DC_STK_Q',  from: ['DC-STK-Q','DC_STK_Q','DC STK Q'] },
        { col: 'GRT_STK_Q', from: ['GRT-STK-Q','GRT_STK_Q','GRT STK Q'] },
      ],
      derive: r => { r.STK_Q = (r.DC_STK_Q || 0) + (r.GRT_STK_Q || 0); },
    }),
  },

  'grt-cons-pct': {
    logical: 'OPT_PR_GRT_CONS_PCT', id: 'grt_cons_pct', label: 'GRT Cons %',
    sheet: 'OPT PR GRT CONS PCT', listed: true, background: false,
    grid: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR','CONS_PCT','UPDATED_AT'],
    search: ['GRT_CD','MAJ_CAT','MONTH_YEAR'],
    order: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    exportSearch: ['GRT_CD','MAJ_CAT'],
    exportOrder: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    build: (p) => buildWide(p, {
      style: 'serialOrMon', value: 'CONS_PCT',
      keys: [
        { col: 'GRT_CD',  label: 'DC/GRT_CD', from: ['DC','GRT CD','GRT_CD','ST CD','ST_CD'] },
        { col: 'MAJ_CAT', label: 'MAJ_CAT',   from: ['MAJ-CAT','MAJ CAT','MAJ_CAT','MAJCAT'] },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG'], blank: '' }],
    }),
  },

  'grt-consideration': {
    logical: 'OPT_PR_GRT_CONSIDERATION', id: 'grt_consideration', label: 'GRT Consideration',
    sheet: 'OPT PR GRT Consideration', listed: false, background: false,
    grid: ['RDC_CD','SEG','DIV','SUB_DIV','MAJ_CAT','RNG_SEG','SSN','MONTH_YEAR','GRT_CONS_Q','UPDATED_AT'],
    search: ['RDC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR','SSN'],
    order: ['RDC_CD','MAJ_CAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    exportSearch: ['RDC_CD','MAJ_CAT'],
    exportOrder: ['RDC_CD','MAJ_CAT','MONTH_DATE','MONTH_YEAR'],
    build: (p) => buildWide(p, {
      style: 'any', value: 'GRT_CONS_Q',
      keys: [
        { col: 'RDC_CD',  label: 'RDC', from: ['RDC','RDC_CD','RDC CD','DC','GRT_CD'] },
        { col: 'MAJ_CAT', label: 'MAJ', from: ['MAJ','MAJ_CAT','MAJ-CAT','MAJ CAT','MAJCAT'] },
      ],
      optional: [
        { col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG','RNG SEG'], blank: '' },
        { col: 'SEG',     from: ['SEG'],     blank: null },
        { col: 'DIV',     from: ['DIV'],     blank: null },
        { col: 'SUB_DIV', from: ['SUB_DIV','SUB-DIV','SUB DIV'], blank: null },
        { col: 'SSN',     from: ['SSN'],     blank: null },
      ],
      derive: r => { if (!r.COMB) r.COMB = `${r.MAJ_CAT}${r.RDC_CD}`; },
      combFrom: ['COMB'],
    }),
  },

  'store-month-disp': {
    logical: 'OPT_PR_STORE_MONTH_DISP', id: 'store_month_disp', label: 'Store Month Display',
    sheet: 'OPT PR Store Month Disp', listed: true, background: true,
    grid: ['ST_CD','RDC_CD','MAJCAT','RNG_SEG','MONTH_YEAR','DISP_VALUE','UPDATED_AT'],
    search: ['ST_CD','MAJCAT','MONTH_YEAR'],
    order: ['ST_CD','MAJCAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    exportSearch: ['ST_CD','MAJCAT'],
    exportOrder: ['ST_CD','MAJCAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    build: (p) => buildWide(p, {
      style: 'serialOrMon', value: 'DISP_VALUE',
      keys: [
        { col: 'ST_CD',  label: 'ST_CD',  from: ['ST CD','ST_CD','ST-CD'] },
        { col: 'MAJCAT', label: 'MAJCAT', from: ['MAJCAT','MAJ CAT','MAJ_CAT','MAJ-CAT'] },
      ],
      optional: [
        { col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG'], blank: '' },
        { col: 'RDC_CD',  from: ['RDC_CD','RDC CD'],   blank: null },
      ],
    }),
  },

  'store-month-sale': {
    logical: 'OPT_PR_STORE_MONTH_SALE', id: 'store_month_sale', label: 'Store Month Sale',
    sheet: 'OPT PR Store Month Sale', listed: true, background: true,
    grid: ['ST_CD','RDC_CD','MAJCAT','RNG_SEG','MONTH_YEAR','SALE_QTY','UPDATED_AT'],
    search: ['ST_CD','MAJCAT','MONTH_YEAR'],
    order: ['ST_CD','MAJCAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    exportSearch: ['ST_CD','MAJCAT'],
    exportOrder: ['ST_CD','MAJCAT','RNG_SEG','MONTH_DATE','MONTH_YEAR'],
    build: (p) => buildWide(p, {
      style: 'serialOrMon', value: 'SALE_QTY',
      keys: [
        { col: 'ST_CD',  label: 'ST_CD',  from: ['ST CD','ST_CD','ST-CD'] },
        { col: 'MAJCAT', label: 'MAJCAT', from: ['MAJCAT','MAJ CAT','MAJ_CAT','MAJ-CAT'] },
      ],
      optional: [
        { col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG'], blank: '' },
        { col: 'RDC_CD',  from: ['RDC_CD','RDC CD'],   blank: null },
      ],
    }),
  },

  'st-stk': {
    logical: 'OPT_PR_ST_STK', id: 'st_stk', label: 'Store Stock',
    sheet: 'OPT PR Store Stock', listed: true, background: true,
    grid: ['ST_CD','MAJ_CAT','RNG_SEG','STK_Q','UPDATED_AT'],
    search: ['ST_CD','MAJ_CAT'], order: ['ST_CD','MAJ_CAT','RNG_SEG'],
    exportSearch: ['ST_CD','MAJ_CAT'], exportOrder: ['ST_CD','MAJ_CAT','RNG_SEG'],
    build: (p) => buildFlat(p, {
      keys: [
        { col: 'ST_CD',   label: 'ST_CD',   from: ['ST-CD','ST CD','ST_CD'] },
        { col: 'MAJ_CAT', label: 'MAJ_CAT', from: ['MAJ-CAT','MAJ CAT','MAJ_CAT','MAJCAT'] },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG'], blank: '' }],
      // 'ST-OP\nSTK-Q' — the live handler finds the header CONTAINING "STK"
      last: [{ col: 'STK_Q', contains: 'STK' }],
    }),
  },

  'dc-grt-monthly': {
    logical: 'OPT_PR_DC_GRT_MONTHLY', id: 'dc_grt_monthly', label: 'DC GRT Monthly',
    sheet: 'OPT PR DC GRT Monthly', listed: false, background: true, noExport: true,
    grid: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR','DC_STK_Q','GRT_STK_Q','UPDATED_AT'],
    search: ['GRT_CD','MAJ_CAT','MONTH_YEAR'],
    order: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR'],
    build: (p) => buildFlat(p, {
      keys: [
        { col: 'GRT_CD',     label: 'GRT_CD',     from: ['GRT_CD','GRT CD','DC'] },
        { col: 'MAJ_CAT',    label: 'MAJ_CAT',    from: ['MAJ_CAT','MAJ CAT','MAJ-CAT','MAJCAT'] },
        { col: 'MONTH_YEAR', label: 'MONTH_YEAR', from: ['MONTH_YEAR','MONTH','MONTH-YEAR'], upper: true },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG','RNG SEG'], blank: '' }],
      last: [
        { col: 'DC_STK_Q',  from: ['DC_STK_Q','DC-STK-Q','DC STK Q'],    zero: true },
        { col: 'GRT_STK_Q', from: ['GRT_STK_Q','GRT-STK-Q','GRT STK Q'], zero: true },
      ],
    }),
  },

  'disp-cons-pct': {
    logical: 'OPT_PR_DISP_CONS_PCT', id: 'disp_cons_pct', label: 'Disp Cons %',
    sheet: 'OPT PR Disp Cons Pct', listed: false, background: true, noExport: true,
    grid: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR','DISP_CONS_PCT','UPDATED_AT'],
    search: ['GRT_CD','MAJ_CAT','MONTH_YEAR'],
    order: ['GRT_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR'],
    build: (p) => buildFlat(p, {
      keys: [
        { col: 'GRT_CD',     label: 'GRT_CD',     from: ['GRT_CD','GRT CD','DC'] },
        { col: 'MAJ_CAT',    label: 'MAJ_CAT',    from: ['MAJ_CAT','MAJ CAT','MAJ-CAT','MAJCAT'] },
        { col: 'MONTH_YEAR', label: 'MONTH_YEAR', from: ['MONTH_YEAR','MONTH','MONTH-YEAR'], upper: true },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG','RNG SEG'], blank: '' }],
      last: [{ col: 'DISP_CONS_PCT', from: ['DISP_CONS_PCT','DISP CONS PCT','DISP_CONS%'], dflt: 1.0 }],
    }),
  },

  'store-week-disp': {
    logical: 'OPT_PR_STORE_WEEK_DISP', id: 'store_week_disp', label: 'Store Week Display',
    sheet: 'OPT PR Store Week Disp', listed: true, background: true,
    grid: ['ST_CD','MAJCAT','RNG_SEG','WEEK_KEY','DISP_VALUE','UPDATED_AT'],
    search: ['ST_CD','MAJCAT'], order: ['ST_CD','MAJCAT','RNG_SEG','WEEK_KEY'],
    exportSearch: ['ST_CD','MAJCAT'], exportOrder: ['ST_CD','MAJCAT','RNG_SEG','WEEK_KEY'],
    build: (p) => buildWeek(p, 'DISP_VALUE'),
  },

  'store-week-sale': {
    logical: 'OPT_PR_STORE_WEEK_SALE', id: 'store_week_sale', label: 'Store Week Sale',
    sheet: 'OPT PR Store Week Sale', listed: true, background: true,
    grid: ['ST_CD','MAJCAT','RNG_SEG','WEEK_KEY','SALE_QTY','UPDATED_AT'],
    search: ['ST_CD','MAJCAT'], order: ['ST_CD','MAJCAT','WEEK_KEY'],
    exportSearch: ['ST_CD','MAJCAT'], exportOrder: ['ST_CD','MAJCAT','RNG_SEG','WEEK_KEY'],
    build: (p) => buildWeek(p, 'SALE_QTY'),
  },

  'acc-density': {
    logical: 'OPT_PR_ACC_DENSITY', id: 'acc_density', label: 'Acc Density',
    sheet: 'OPT PR Acc Density', listed: true, background: true,
    grid: ['ST_CD','MAJ_CAT','ST_NM','OPT_DISP_Q','UPDATED_AT'],
    search: ['ST_CD','MAJ_CAT','ST_NM'], order: ['ST_CD','MAJ_CAT'],
    exportSearch: ['ST_CD','MAJ_CAT'], exportOrder: ['ST_CD','MAJ_CAT'],
    build: (p) => buildFlat(p, {
      keys: [
        { col: 'ST_CD',   label: 'ST-CD',   from: ['ST-CD','ST CD','ST_CD'] },
        { col: 'MAJ_CAT', label: 'MAJ CAT', from: ['MAJ CAT','MAJ-CAT','MAJ_CAT','MAJCAT'] },
      ],
      optional: [{ col: 'ST_NM', from: ['ST-NM','ST NM','ST_NM'], blank: null }],
      last: [{ col: 'OPT_DISP_Q', from: ['OPT-DISP-Q','OPT DISP-Q','OPT_DISP_Q','OPT-DISP Q','OPT DISP Q'], zero: true }],
    }),
  },

  'maj-seg-pr': {
    logical: 'OPT_PR_MAJ_SEG_PR', id: 'maj_seg_pr', label: 'Maj Seg PR',
    sheet: 'OPT PR Maj Seg PR', listed: true, background: true,
    grid: ['DC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR','MONTH_DATE','PR_VALUE','UPDATED_AT'],
    search: ['DC_CD','MAJ_CAT'], order: ['DC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR'],
    exportSearch: ['DC_CD','MAJ_CAT'], exportOrder: ['DC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR'],
    build: (p) => buildWide(p, {
      style: 'serialOnly', value: 'PR_VALUE',
      keys: [
        { col: 'DC_CD',   label: 'DC',      from: ['DC','GRT CD','DC_CD','DC CD'] },
        { col: 'MAJ_CAT', label: 'MAJ-CAT', from: ['MAJ-CAT','MAJ CAT','MAJ_CAT','MAJCAT'] },
      ],
      optional: [{ col: 'RNG_SEG', from: ['RNG_SEG','RNG-SEG','RNG SEG'], blank: '' }],
    }),
  },
};

function inCfg(slug) {
  const c = IN[slug];
  if (!c) { const e = new Error(`Unknown OPT PR input table "${slug}"`); e.status = 404; throw e; }
  return { slug, ...c, spec: promote.spec(c.logical) };
}
const inTbl = (c) => `${sf.SCHEMA.SILVER}.${c.spec.silver}`;

/* ── Record builders — one per file LAYOUT, not per table ─────────────────── */

function readKeys(row, byNorm, opts, rowNo, errors) {
  const rec = {};
  for (const k of opts.keys) {
    let v = pick(row, byNorm, k.from);
    if (k.upper) v = v.toUpperCase();
    if (!v) { errors.push(`Row ${rowNo}: ${k.label} missing`); return null; }
    rec[k.col] = v;
  }
  for (const o of opts.optional || []) {
    const v = pick(row, byNorm, o.from);
    rec[o.col] = v || o.blank;
  }
  return rec;
}

/** Flat layout: one output row per input row, keyed on the declared columns. */
function buildFlat(parsed, opts) {
  const { headers, rows } = parsed;
  const byNorm = headerIndex(headers);
  // 'contains' resolves a header by substring, for `ST-OP\nSTK-Q`
  const containsIdx = {};
  for (const m of opts.last || []) {
    if (!m.contains) continue;
    containsIdx[m.col] = headers.findIndex(h => normKey(h).includes(normKey(m.contains)));
  }
  const agg = new Map();
  const errors = [];
  let collapsed = 0;
  for (let i = 0; i < rows.length; i++) {
    const rec = readKeys(rows[i], byNorm, opts, i + 2, errors);
    if (!rec) continue;
    const key = [...opts.keys, ...(opts.optional || [])].map(k => rec[k.col] ?? '').join('|');
    const first = !agg.has(key);
    if (first) { for (const m of opts.sum || []) rec[m.col] = 0; agg.set(key, rec); }
    else collapsed++;
    const tgt = agg.get(key);
    for (const m of opts.sum || []) tgt[m.col] = (tgt[m.col] || 0) + (pickNum(rows[i], byNorm, m.from) || 0);
    for (const m of opts.last || []) {
      const v = m.contains
        ? (containsIdx[m.col] >= 0 ? safeNum(rows[i][containsIdx[m.col]]) : null)
        : pickNum(rows[i], byNorm, m.from);
      tgt[m.col] = v === null ? (m.zero ? 0 : (m.dflt !== undefined ? m.dflt : null)) : v;
    }
    if (opts.derive) opts.derive(tgt);
  }
  return { records: [...agg.values()], errors, periodCount: 0, rowCount: rows.length, collapsed };
}

/** Wide MONTH layout: one output row per (input row × recognised month column). */
function buildWide(parsed, opts) {
  const { headers, rows, kind } = parsed;
  const byNorm = headerIndex(headers);
  const idNorms = new Set(
    [...opts.keys, ...(opts.optional || [])].flatMap(k => k.from).concat(opts.combFrom || []).map(normKey));
  const months = [];
  for (const h of candidateHeaders(headers, rows, kind)) {
    if (idNorms.has(normKey(h))) continue;
    const my = monthOfHeader(h, opts.style);
    if (my) months.push({ i: headers.indexOf(h), MONTH_YEAR: my, MONTH_DATE: parseMonthDate(my) });
  }
  const agg = new Map();
  const errors = [];
  let collapsed = 0;
  for (let i = 0; i < rows.length; i++) {
    const base = readKeys(rows[i], byNorm, opts, i + 2, errors);
    if (!base) continue;
    if (opts.combFrom) base.COMB = pick(rows[i], byNorm, opts.combFrom);
    for (const m of months) {
      const rec = { ...base, MONTH_YEAR: m.MONTH_YEAR, MONTH_DATE: m.MONTH_DATE,
                    [opts.value]: safeNum(rows[i][m.i]) };
      if (opts.derive) opts.derive(rec);
      // Last occurrence wins on a duplicated key — what an MSSQL row-by-row
      // MERGE does, and what the REPLACE_ALL promote's uniqueness assertion
      // requires of the incoming set.
      const key = [...opts.keys, ...(opts.optional || [])].map(k => rec[k.col] ?? '').join('|')
                + `|${m.MONTH_YEAR}`;
      if (agg.has(key)) collapsed++;
      agg.set(key, rec);
    }
  }
  return { records: [...agg.values()], errors, periodCount: months.length, rowCount: rows.length, collapsed };
}

/** Wide WEEK layout (store-week-disp / -sale): values SUMMED per week. */
function buildWeek(parsed, valueCol) {
  const { headers, rows } = parsed;
  const stI  = headers.findIndex(h => /ST[-_ ]?CD/i.test(h));
  const majI = headers.findIndex(h => /MAJ/i.test(h));
  const rngI = headers.findIndex(h => /RNG/i.test(h));
  const weeks = headers.map((h, i) => ({ h, i })).filter(x => x.h !== '' && isWeekHeader(x.h));
  const agg = new Map();
  for (const row of rows) {
    const stCd  = String(row[stI >= 0 ? stI : 0] ?? '').trim();
    const majcat = majI >= 0 ? String(row[majI] ?? '').trim() : '';
    if (!stCd || !majcat) continue;
    // RNG_SEG is part of the mirror's key but absent from the live file, where
    // the column defaults to ''. Blank, never NULL: a NULL key column is
    // rejected by the promote before Silver is touched.
    const rngSeg = rngI >= 0 ? (String(row[rngI] ?? '').trim() || '') : '';
    for (const w of weeks) {
      const wkKey = String(w.h).trim().toUpperCase();
      const k = `${stCd}|${majcat}|${rngSeg}|${wkKey}`;
      if (!agg.has(k)) agg.set(k, { ST_CD: stCd, MAJCAT: majcat, RNG_SEG: rngSeg, WEEK_KEY: wkKey, [valueCol]: 0 });
      agg.get(k)[valueCol] += (parseFloat(row[w.i]) || 0);
    }
  }
  return { records: [...agg.values()], errors: [], periodCount: weeks.length, rowCount: rows.length, collapsed: 0 };
}

/* ── `?mode=replace` — the whole-table replace, AFTER the promote ────────────
   Twelve of the thirteen inputs are MODE.MERGE (the twelve live uploaders are
   MERGEs — see the header). The GRT Considerations page also offers "Remove all
   & Insert", which on SQL Server is a TRUNCATE before the MERGE
   (routes/upload.js:3385, only when its radio is chosen). A MERGE promote cannot
   express that, so it is done here: delete every Silver row this load does NOT
   mention. Silver then holds exactly the file, which is what the truncate gives.

   WHY AFTER AND NOT BEFORE. A pre-promote wipe would re-create the defect this
   framework was built to close: aksPromote validates the incoming set BEFORE
   touching Silver precisely so a rejected file leaves the previous good data in
   place, and a DELETE in front of it would have destroyed that data before the
   validation ran. Running afterwards means a 422 leaves Silver untouched — and
   a successful promote has already put the file's rows in, so the anti-join can
   only remove rows the file genuinely omits.

   Bronze holds the file's raw text; Silver holds it TRIMmed (and UPPERed where
   the registry says so) by the promote that just ran. The join normalises BOTH
   sides, or a row whose case or padding differs would be read as "not mentioned"
   and deleted.

   HISTORY: this replaces carryForward(), which copied every untouched Silver row
   into Bronze so that a (wrongly declared) REPLACE_ALL promote would land what a
   MERGE lands. With the registry corrected, MERGE does that natively and the
   carry-forward was pure duplication — and it inflated Bronze by a full copy of
   the table per upload.
   ------------------------------------------------------------------------- */
async function deleteRowsNotInLoad(spec, { loadId }) {
  const B = `${sf.SCHEMA.BRONZE}.${spec.bronze}`;
  const S = `${sf.SCHEMA.SILVER}.${spec.silver}`;
  const upperSet = new Set((spec.upper || []).map(x => x.toUpperCase()));
  const norm = (side, col) => (upperSet.has(col)
    ? `UPPER(TRIM(${side}.${sf.q(col)}))`
    : `TRIM(${side}.${sf.q(col)})`);
  const keyJoin = spec.key
    .map(k => norm('b', k.toUpperCase()) + ' = ' + norm('s', k.toUpperCase()))
    .join(' AND ');

  const r = await sf.query(
    `DELETE FROM ${S} s
      WHERE NOT EXISTS (
            SELECT 1 FROM ${B} b WHERE b.LOAD_ID = @loadId AND ${keyJoin})`,
    { loadId });
  return Number((r[0] && (r[0]['number of rows deleted'] ?? r[0].NUMBEROFROWSDELETED)) || 0);
}

/* ── The whole upload contract, shared by the sync route and the job ──────── */
async function runInputUpload(c, { buffer, fileName, body, user, job }) {
  const started = Date.now();
  const mode = String((body && body.mode) || 'upsert').trim().toLowerCase() === 'replace'
    ? 'replace' : 'upsert';

  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'opt_pr',
    fileName, fileBytes: buffer.length, uploadedBy: user,
  });

  try {
    if (job) job.stage = 'parsing';
    const parsed = parseInputBuffer(buffer, fileName);
    if (!parsed.headers.length) throw badRequestIn('The file has no header row.');
    if (job) { job.stage = 'building'; job.totalRows = parsed.rows.length; }

    const { records, errors, periodCount, rowCount, collapsed } = c.build(parsed);
    if (job) {
      job.totalRows = rowCount; job.monthCols = periodCount; job.weeks = periodCount;
      job.totalRecords = records.length; job.processedRecords = records.length;
    }
    if (!records.length) {
      throw badRequestIn(
        `No usable rows found. Parsed ${rowCount} data row(s)` +
        (periodCount === 0 && c.build.length ? ' and recognised 0 period columns' : '') +
        `. First problems: ${errors.slice(0, 3).join('; ') || '(none reported)'}`);
    }

    if (job) { job.stage = 'inserting'; job.totalChunks = 1; job.doneChunks = 0; }

    // Bronze column order: whatever the records actually carry, plus the four
    // load-metadata columns. An explicit list, never positional (plan sheet 12).
    const bronzeCols = new Set((await sf.columnsOf(sf.SCHEMA.BRONZE, c.spec.bronze))
      .map(x => x.COLUMN_NAME.toUpperCase()));
    const dataCols = [...new Set(records.flatMap(r => Object.keys(r)))].filter(k => bronzeCols.has(k));
    const nowIso = new Date();
    const extra = ['CREATED_AT', 'UPDATED_AT'].filter(k => bronzeCols.has(k) && !dataCols.includes(k));
    const loadCols = [...dataCols, ...extra, 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'];

    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: loadCols.map(sf.q),
      rows: records.map(r => loadCols.map(col => {
        switch (col) {
          case 'CREATED_AT': case 'UPDATED_AT': case 'LOAD_TS': return nowIso;
          case 'LOAD_ID':   return loadId;
          case 'SRC_FILE':  return fileName;
          case 'LOADED_BY': return user;
          default:          return r[col] === undefined ? null : r[col];
        }
      })),
    });

    if (job) { job.doneChunks = 1; job.stage = 'merging'; }

    // mode 'upsert' (the default) needs nothing here: the registry mode is MERGE,
    // so the promote upserts the file's keys and leaves every other row alone —
    // which is what the twelve live MERGE uploaders do.
    let report, promoteId;
    try {
      report = await promote.promote(c.logical, { loadId, by: user });
      promoteId = await ops.promoteLog(report, { triggeredBy: 'upload', loadId, operator: user });
    } catch (perr) {
      promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
        triggeredBy: 'upload', loadId, operator: user, status: 'FAILED', error: perr.message,
      });
      const e = new Error(perr.message);
      e.status = 422; e.report = perr.report || null; e.promoteId = promoteId;
      throw e;
    }

    // 'replace' is the "Remove all & Insert" radio. Runs only after a SUCCESSFUL
    // promote, so a rejected file can never empty Silver — see the function's note.
    let removed = 0;
    if (mode === 'replace') {
      removed = await deleteRowsNotInLoad(c.spec, { loadId });
      report.silverRowsAfter = Number(await sf.scalar(
        `SELECT COUNT(*) FROM ${sf.SCHEMA.SILVER}.${c.spec.silver}`));
    }

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: records.length, rowsLoaded: load.rowsLoaded,
      promoteId, startedMs: started,
    });

    // The live response shape, key for key — the pages read .success, .total,
    // .rows, .months / .weeks, .status, .mode, .errors.
    return {
      total: records.length,
      success: records.length,
      failed: 0,
      errors: errors.slice(0, 20),
      status: 'COMPLETED',
      rows: rowCount,
      months: periodCount,
      weeks: periodCount,
      stores: new Set(records.map(r => r.ST_CD).filter(Boolean)).size,
      mode,
      aks: {
        loadId, promoteId,
        promoteMode: report.mode,
        uploadSemantics: mode === 'upsert'
          ? 'upsert — MERGE on the business key; rows absent from the file are left alone'
          : `replace — whole table rewritten from this file (${removed} row(s) removed)`,
        // Kept in the response for shape compatibility with the carry-forward era,
        // and always 0 now: the MERGE promote carries nothing forward.
        rowsCarriedForward: 0,
        rowsRemovedByReplace: removed,
        duplicateKeysCollapsed: collapsed,
        silverRowsAfter: report.silverRowsAfter,
        assertions: report.assertions,
        ms: Date.now() - started,
      },
    };
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: started });
    err.loadId = loadId;
    throw err;
  }
}

function badRequestIn(msg) { const e = new Error(msg); e.status = 400; return e; }

/* ── Background jobs ────────────────────────────────────────────────────────
   The nine heavy uploaders answer { jobId } immediately and the page polls
   /opt-pr/<slug>/progress/:jobId. The job object carries the SAME field names
   BulkUpload's progress panel reads (stage / totalRows / totalRecords /
   totalChunks / doneChunks), so no page needs changing.
   ------------------------------------------------------------------------- */
const inJobs = new Map();
const IN_JOB_TTL_MS = 60 * 60 * 1000;      // upload.js keeps a finished job for 1 h

function startInputJob(c, { buffer, fileName, body, user }) {
  const jobId = `aksopr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    stage: 'queued', fileName, totalRows: 0, totalRecords: 0,
    status: 'running', result: null, error: null,
  };
  inJobs.set(jobId, job);
  setImmediate(async () => {
    try {
      job.result = await runInputUpload(c, { buffer, fileName, body, user, job });
      job.stage = 'done'; job.status = 'completed';
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => inJobs.delete(jobId), IN_JOB_TTL_MS);
  });
  return jobId;
}

/* ── GET /opt-pr-table-list — upload.js:1157 ────────────────────────────────
   Same nine tables, same { id, label, rows, cols } shape. `rows` reads SILVER
   (rule 7: no engine ever reads Bronze) and a table that does not exist reports
   0 rather than failing the whole list, matching the live .catch(() => 0).
   ------------------------------------------------------------------------- */
/* ── GET /last-load ─────────────────────────────────────────────────────────
   "Last loaded <when> · <file> · <user> · <rows>" for every OPT PR input panel, in
   ONE request, from AKS_OPS.PROMOTE_LOG — see aksOpsLog.lastLoads() for why the data
   tables cannot answer this and for the timezone trap it contains. Keyed by each
   input's own `id`, which is what the pages already use. Registered after `IN` so the
   map it reads is in scope where a reader can see it. */
router.get('/last-load', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const keys = Object.keys(IN).filter(k => IN[k].logical);
  const byLogical = await ops.lastLoads(keys.map(k => IN[k].logical));
  const out = {};
  for (const k of keys) {
    const info = byLogical[String(IN[k].logical).toUpperCase()];
    // Keyed by BOTH the slug and the id: the pages know themselves by `id`
    // (st_stk), the hub rail by the slug (st-stk).
    if (info) { out[k] = info; if (IN[k].id) out[IN[k].id] = info; }
  }
  res.json(out);
}));

router.get('/opt-pr-table-list', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const listed = Object.values(IN).filter(t => t.listed);
  const out = await Promise.all(listed.map(async t => {
    const spec = promote.spec(t.logical);
    const fq = `${sf.SCHEMA.SILVER}.${spec.silver}`;
    const [rows, cols] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${fq}`).catch(() => 0),
      sf.scalar(`SELECT COUNT(*) FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
                  WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = @t`,
        { t: spec.silver }).catch(() => 0),
    ]);
    /* `rows` and `cols` keep their exact meaning and the live .catch(() => 0),
       so OptPrDataReview sees no change. `status` is ADDED because 0 alone is
       ambiguous in the one way that matters: a table pending its first upload
       and a table whose DDL was never run both read 0, and telling a user their
       populated-or-merely-empty table is "missing" is what this vocabulary
       exists to prevent. `cols` comes from INFORMATION_SCHEMA, so cols === 0 is
       the existence signal — it is never inferred from a failed COUNT(*). */
    const nRows = Number(rows || 0);
    const nCols = Number(cols || 0);
    return {
      id: t.id, label: t.label, rows: nRows, cols: nCols,
      status: nCols === 0 ? 'missing' : nRows > 0 ? 'populated' : 'empty',
      physical: `AKS_SILVER.${spec.silver}`,
    };
  }));
  res.json(out);
}));

/* ── Grid / export / upload / progress, registered per slug ─────────────────
   Explicit paths, not `/opt-pr/:slug`, because the live module's export routes
   are `/opt-pr/<slug>-export` — a param route would swallow them as a slug
   called "st-stk-export" and answer 404 for a reason nobody would guess.
   ------------------------------------------------------------------------- */
function inWhere(cols, search) {
  if (!search) return { where: '', binds: {} };
  // ILIKE, not LIKE: MSSQL's default collation is case-insensitive, so a search
  // for "jeans" matches "JEANS" today and must keep doing so here.
  return {
    where: `WHERE (${cols.map((c, i) => `${sf.q(c)} ILIKE @s${i}`).join(' OR ')})`,
    binds: Object.fromEntries(cols.map((_, i) => [`s${i}`, `%${search}%`])),
  };
}

async function inGrid(c, req, res) {
  const page   = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit  = Math.min(100000, parseInt(req.query.limit, 10) || 50);
  const offset = (page - 1) * limit;
  const { where, binds } = inWhere(c.search, (req.query.search || '').toString().trim());
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${inTbl(c)} ${where}`, binds));
  const data = await sf.query(
    `SELECT ${c.grid.map(sf.q).join(', ')} FROM ${inTbl(c)} ${where}
      ORDER BY ${c.order.map(sf.q).join(', ')}
      LIMIT ${limit} OFFSET ${offset}`, binds);
  res.json({ data, total, page, limit });
}

async function inExport(c, req, res) {
  const XLSX = require('xlsx');
  const { where, binds } = inWhere(c.exportSearch || c.search, (req.query.search || '').toString().trim());
  // SELECT * — upload.js's tblExport exports the whole row, not the grid subset.
  const rows = await sf.query(
    `SELECT * FROM ${inTbl(c)} ${where}
      ORDER BY ${(c.exportOrder || c.order).map(sf.q).join(', ')}`, binds);
  const fmt = v => (v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? ''));
  const out = rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, fmt(v)])));
  const headers = out.length ? Object.keys(out[0]) : [];
  const ws = XLSX.utils.json_to_sheet(out, { header: headers });
  ws['!cols'] = headers.map(() => ({ wch: 16 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, c.sheet);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', `attachment; filename="${c.sheet.replace(/ /g, '_')}.xlsb"`);
  res.send(buf);
}

for (const slug of Object.keys(IN)) {
  const base = IN[slug];

  router.get(`/opt-pr/${slug}`, requirePermission(PERM),
    asyncHandler((req, res) => inGrid(inCfg(slug), req, res)));

  if (!base.noExport) {
    router.get(`/opt-pr/${slug}-export`, requirePermission(PERM),
      asyncHandler((req, res) => inExport(inCfg(slug), req, res)));
  }

  if (base.background) {
    router.get(`/opt-pr/${slug}/progress/:jobId`, requirePermission(PERM), (req, res) => {
      const job = inJobs.get(req.params.jobId);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      res.json(job);
    });
  }

  router.post(`/opt-pr/${slug}`, requirePermission(PERM), IN_UPLOAD.single('file'),
    asyncHandler(async (req, res) => {
      const c = inCfg(slug);
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const args = {
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        body: req.body,
        user: (req.user && req.user.username) || null,
      };
      if (c.background) return res.json({ jobId: startInputJob(c, args) });
      try {
        res.json(await runInputUpload(c, args));
      } catch (err) {
        res.status(err.status || 500).json({
          error: err.message, loadId: err.loadId,
          ...(err.report ? { report: err.report } : {}),
        });
      }
    }));
}

/* ── POST /opt-pr/st-stk/sync — refresh store stock from the sub-stock snapshot ──
   Mirror of upload.js's route of the same path. Refreshes SLV_OPT_PR_ST_STK from
   SLV_MTF_SUB_ST_STK_SEG — the Store Sub-Stock (SEG) snapshot — instead of a
   re-upload. Same measure at the same grain: SUB_VALUE is the range segment (same
   E / P / SP / V domain as RNG_SEG) and STK_QTY carries the same thousands unit.

   ONE MERGE. Latest SNAP_DATE only, quantity SUMmed inside the key, so a stale
   snapshot cannot double a store's stock.

   UPSERT, NOT REPLACE — rows the snapshot does not mention keep their previous value
   rather than dropping to zero, because the source covers fewer stores than the
   target and zeroing the rest would silently inflate TRF-IN. The response reports
   how many were left alone.
   ------------------------------------------------------------------------- */
router.post('/opt-pr/st-stk/sync', requirePermission(PERM), asyncHandler(async (_req, res) => {
  const SRC = SLV('SLV_MTF_SUB_ST_STK_SEG');
  const TGT = SLV('SLV_OPT_PR_ST_STK');
  if (!(await sf.tableExists('AKS_SILVER', 'SLV_MTF_SUB_ST_STK_SEG'))) {
    return res.status(422).json({ error: 'SLV_MTF_SUB_ST_STK_SEG does not exist — upload Store '
      + 'Sub-Stock (SEG) on Transfer In Plan (Monthly) → Sub-Level, then promote it.' });
  }
  const before = Number(await sf.scalar(`SELECT COUNT(*) FROM ${TGT}`));
  const srcRows = Number(await sf.scalar(`SELECT COUNT(*) FROM ${SRC}`));
  if (!srcRows) {
    // Empty source is a normal state on a mirror whose sub-stock has never been promoted;
    // say so instead of reporting a successful sync of nothing.
    return res.json({ ok: true, source: 'SLV_MTF_SUB_ST_STK_SEG', src_rows: 0,
      updated: 0, inserted: 0, untouched: before, target_rows: before,
      hint: 'SLV_MTF_SUB_ST_STK_SEG is empty — promote MTF_SUB_ST_STK_SEG (Bronze → Silver) first. '
          + 'Nothing was changed.' });
  }
  const out = await sf.query(`
    MERGE INTO ${TGT} t
    USING (
      SELECT ST_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(20)) AS RNG_SEG,
             SUM(STK_QTY) AS STK_Q
      FROM ${SRC}
      WHERE TO_DATE(SNAP_DATE) = (SELECT MAX(TO_DATE(SNAP_DATE)) FROM ${SRC})
        AND ST_CD IS NOT NULL AND MAJ_CAT IS NOT NULL AND SUB_VALUE IS NOT NULL
      GROUP BY ST_CD, MAJ_CAT, CAST(SUB_VALUE AS VARCHAR(20))
    ) s
      ON t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT AND t.RNG_SEG = s.RNG_SEG
    WHEN MATCHED THEN UPDATE SET t.STK_Q = s.STK_Q, t.UPDATED_AT = CURRENT_TIMESTAMP()
    WHEN NOT MATCHED THEN INSERT (ST_CD, MAJ_CAT, RNG_SEG, STK_Q, CREATED_AT, UPDATED_AT)
      VALUES (s.ST_CD, s.MAJ_CAT, s.RNG_SEG, s.STK_Q, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP())`);
  // Snowflake answers a MERGE with one row of counts; the column names carry spaces.
  const r0 = out[0] || {};
  const pick = (...names) => {
    for (const n of names) if (r0[n] != null) return Number(r0[n]);
    return null;
  };
  const inserted = pick('number of rows inserted', 'NUMBER OF ROWS INSERTED') ?? 0;
  const updated  = pick('number of rows updated',  'NUMBER OF ROWS UPDATED')  ?? 0;
  const snap = await sf.scalar(`SELECT TO_VARCHAR(MAX(TO_DATE(SNAP_DATE)), 'YYYY-MM-DD') FROM ${SRC}`);
  res.json({
    ok: true, source: 'SLV_MTF_SUB_ST_STK_SEG', snap_date: snap, src_rows: srcRows,
    updated, inserted, untouched: Math.max(0, before - updated),
    target_rows: before + inserted,
  });
}));

/* ── POST /opt-pr/import-network — NOT PORTED ───────────────────────────────
   The live route bulk-imports the nine OPT PR files from a \\mis network share
   straight into SQL Server. The mirror's contract is that data arrives by PORTAL
   UPLOAD, and this host has no route to that share, so it answers 501 rather
   than appearing to work.
   ------------------------------------------------------------------------- */
router.post('/opt-pr/import-network', requirePermission(PERM), (_req, res) =>
  res.status(501).json({
    error: 'Network import is not available on the Snowflake mirror.',
    detail: 'The live route reads a \\\\mis share and writes SQL Server directly. '
          + 'On the mirror every OPT PR input arrives through its own upload route '
          + '(POST /api/aks-opt-pr/opt-pr/<table>), which lands Bronze and promotes Silver.',
  }));


module.exports = router;
// Exported for the parity harness and for the CO port that will reuse the rules.
module.exports.RULES               = RULES;
module.exports.toSnowflake         = toSnowflake;
module.exports.OPT_PR_CALC_CTE     = OPT_PR_CALC_CTE;
module.exports.OPT_PR_PAGED_CTE    = OPT_PR_PAGED_CTE;
module.exports.OPT_PR_CALC_CTE_TSQL  = OPT_PR_CALC_CTE_TSQL;
module.exports.OPT_PR_PAGED_CTE_TSQL = OPT_PR_PAGED_CTE_TSQL;
module.exports.RAW_SELECT          = RAW_SELECT;
module.exports.RUN_SELECT          = RUN_SELECT;
module.exports.RESULT_COLS         = RESULT_COLS;
module.exports.splitListPredicate  = splitListPredicate;
// Staged execution — exported so the parity harness runs the SAME code path the
// endpoints run, rather than a copy of it that can drift.
module.exports.splitCte            = splitCte;
module.exports.stagedStatements    = stagedStatements;
module.exports.runStaged           = runStaged;
module.exports.streamStaged        = streamStaged;
module.exports.SUMMARY_SELECT      = SUMMARY_SELECT;

// CO Option PR (Stage 2) — exported for test_co_opt_pr_sql.js, which is the only
// check that can run without a Snowflake account.
module.exports.CO_VIEWS            = CO_VIEWS;
module.exports.CO_HEAD             = CO_HEAD;
module.exports.CO_TAIL             = CO_TAIL;
module.exports.CO_VIEW_FINAL       = CO_VIEW_FINAL;
module.exports.CO_VIEW_ORDER       = CO_VIEW_ORDER;
module.exports.CO_SRC              = CO_SRC;
module.exports.parseCoFilters      = parseCoFilters;
module.exports.coColFilterWhere    = coColFilterWhere;
module.exports.coChainStatements   = coChainStatements;
module.exports.runCoView           = runCoView;
module.exports.loadCoAlgoParams    = loadCoAlgoParams;
module.exports.coAlgoSql           = coAlgoSql;
module.exports.CO_OPTIONS_RESULT_COLS = CO_OPTIONS_RESULT_COLS;
