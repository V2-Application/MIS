import os
import sys
import argparse
import logging
import pyodbc

# Load this project's DB env (DB_SERVER / DB_DATABASE / DB_USER / DB_PASSWORD),
# the same vars ml-engine/app/db.py uses to reach the DEMANFORCASTING database.
try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), "..", "..", ".env"))  # ml-engine/.env
    load_dotenv()  # also fall back to CWD .env
except Exception:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)


# ── Connection — built from env so it hits THIS project's DEMANFORCASTING DB ──
def build_conn_str():
    server   = os.getenv("DB_SERVER")
    database = os.getenv("DB_DATABASE")
    user     = os.getenv("DB_USER")
    pwd      = os.getenv("DB_PASSWORD")
    if not (server and database):
        raise SystemExit("DB_SERVER / DB_DATABASE not set — configure ml-engine/.env (DEMANFORCASTING).")
    cs = ("DRIVER={ODBC Driver 17 for SQL Server};"
          f"SERVER={server};DATABASE={database};")
    cs += (f"UID={user};PWD={pwd or ''};" if user else "Trusted_Connection=yes;")
    cs += "TrustServerCertificate=yes;"
    return cs

CONNECTION_STRING = None  # resolved at runtime from env (see __main__)

# ── Default parameters (override via CLI: --week / --wk-cal / --fy) ───────────
BASE_WK_CAL  = 12          # used in LW / L4W source filter
BASE_WEEK    = 12          # used in all other filters
BASE_FY_YEAR = "2026-27"   # fiscal year

# Tables this pipeline reads/writes. It only UPDATEs ST_FLR_MAJ_CAT_AUTO_GANDOLA
# (it does NOT create or populate it), so we verify everything exists first and
# fail fast on a DB that doesn't have them.
REQUIRED_TABLES = [
    "ST_FLR_MAJ_CAT_AUTO_GANDOLA",      # target — must exist AND be pre-populated for the week/year
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",  # KPI source
    "NAT_MODEL_MASTER",
    "PLANNING_STORE_PLANT_MASTER",
    "WK_WISE_WEIGHTAGE_REF",
]


def check_tables(conn):
    cur = conn.cursor()
    missing = [t for t in REQUIRED_TABLES
               if (cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{t}",)).fetchone()[0] is None)]
    cur.close()
    if missing:
        raise SystemExit("Aborting — these required tables are missing in the DB: " + ", ".join(missing))
    logger.info("Pre-flight: all %d required tables present.", len(REQUIRED_TABLES))


def run_display_plan_updates(conn_str: str, base_wk_cal, base_fy_year, base_week):
    with pyodbc.connect(conn_str, autocommit=False) as conn:
        cursor = conn.cursor()
        check_tables(conn)   # verify source/target tables exist before any UPDATE
        try:
            # ── 1. LAST WEEK UPDATE ───────────────────────────────────────────
            logger.info("Step 1: Last Week (LW) update...")
            cursor.execute("""
                UPDATE T
                SET
                    LW_AVG_STK_Q  = X.LW_AVG_STK_Q,
                    LW_AVG_STK_V  = X.LW_AVG_STK_V,
                    LW_AVG_SALE_Q = X.LW_AVG_SALE_Q,
                    LW_AVG_SALE_V = X.LW_AVG_SALE_V,
                    LW_AVG_GM_V   = X.LW_AVG_GM_V,
                    LW_GM_PCT     = X.LW_GM_PCT
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.MAJ_CAT,
                        B_FY_WEEK AS FY_WEEK,
                        B_FY_YEAR AS FY_YEAR,
                        ISNULL(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_STK_Q END),0) AS LW_AVG_STK_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_STK_V END),0) AS LW_AVG_STK_V,
                        ISNULL(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_SAL_Q END),0) AS LW_AVG_SALE_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_SAL_V END),0) AS LW_AVG_SALE_V,
                        ISNULL(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_GM_V END),0)  AS LW_AVG_GM_V,
                        ISNULL(
                            SUM(CASE WHEN A.KPI='LW' THEN A.AVG_GM_V END) /
                            NULLIF(SUM(CASE WHEN A.KPI='LW' THEN A.AVG_SAL_V END),0),
                        0) AS LW_GM_PCT
                    FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA A WITH(NOLOCK)
                    WHERE A.B_FY_WEEK=? AND A.B_FY_YEAR=?
                    GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.MAJ_CAT = X.MAJ_CAT
                AND T.FY_WEEK = ?
                AND T.FY_YEAR = ?
            """, (base_wk_cal, base_fy_year, base_week, base_fy_year))

            # ── 2. LAST WEEK 4 UPDATE ────────────────────────────────────────
            logger.info("Step 2: Last 4 Weeks (L4W) update...")
            cursor.execute("""
                UPDATE T
                SET
                    LW4_AVG_STK_Q  = X.LW4_AVG_STK_Q,
                    LW4_AVG_STK_V  = X.LW4_AVG_STK_V,
                    LW4_AVG_SALE_Q = X.LW4_AVG_SALE_Q,
                    LW4_AVG_SALE_V = X.LW4_AVG_SALE_V,
                    LW4_AVG_GM_V   = X.LW4_AVG_GM_V,
                    LW4_GM_PCT     = X.LW4_GM_PCT
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.MAJ_CAT,
                        B_FY_WEEK AS FY_WEEK,
                        B_FY_YEAR AS FY_YEAR,
                        ISNULL(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_STK_Q END),0) AS LW4_AVG_STK_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_STK_V END),0) AS LW4_AVG_STK_V,
                        ISNULL(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_SAL_Q END),0) AS LW4_AVG_SALE_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_SAL_V END),0) AS LW4_AVG_SALE_V,
                        ISNULL(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_GM_V END),0)  AS LW4_AVG_GM_V,
                        ISNULL(
                            SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_GM_V END) /
                            NULLIF(SUM(CASE WHEN A.KPI='L4W' THEN A.AVG_SAL_V END),0),
                        0) AS LW4_GM_PCT
                    FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA A WITH(NOLOCK)
                    WHERE A.B_FY_WEEK=? AND A.B_FY_YEAR=?
                    GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.MAJ_CAT = X.MAJ_CAT
                AND T.FY_WEEK = ?
                AND T.FY_YEAR = ?
            """, (base_wk_cal, base_fy_year, base_week, base_fy_year))

            # ── 3. SSN TILL WEEK UPDATE ──────────────────────────────────────
            logger.info("Step 3: Season Till Week (SSN) update...")
            cursor.execute("""
                UPDATE T
                SET
                    STW_AVG_STK_Q  = X.STW_AVG_STK_Q,
                    STW_AVG_STK_V  = X.STW_AVG_STK_V,
                    STW_AVG_SALE_Q = X.STW_AVG_SALE_Q,
                    STW_AVG_SALE_V = X.STW_AVG_SALE_V,
                    STW_AVG_GM_V   = X.STW_AVG_GM_V,
                    STW_GM_PCT     = X.STW_GM_PCT
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.MAJ_CAT,
                        B_FY_WEEK AS FY_WEEK,
                        B_FY_YEAR AS FY_YEAR,
                        ISNULL(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_STK_Q END),0) AS STW_AVG_STK_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_STK_V END),0) AS STW_AVG_STK_V,
                        ISNULL(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_SAL_Q END),0) AS STW_AVG_SALE_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_SAL_V END),0) AS STW_AVG_SALE_V,
                        ISNULL(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_GM_V END),0)  AS STW_AVG_GM_V,
                        ISNULL(
                            SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_GM_V END) /
                            NULLIF(SUM(CASE WHEN A.KPI='SSN' THEN A.AVG_SAL_V END),0),
                        0) AS STW_GM_PCT
                    FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA A WITH(NOLOCK)
                    WHERE A.B_FY_WEEK=? AND A.B_FY_YEAR=?
                    GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.MAJ_CAT = X.MAJ_CAT
                AND T.FY_WEEK = ?
                AND T.FY_YEAR = ?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 4. LAST YEAR SSN UPDATE ──────────────────────────────────────
            logger.info("Step 4: Last Year Season (LYSP_SSN_AVG_WK) update...")
            cursor.execute("""
                UPDATE T
                SET
                    LY_SSN_AVG_STK_Q  = X.LY_SSN_AVG_STK_Q,
                    LY_SSN_AVG_STK_V  = X.LY_SSN_AVG_STK_V,
                    LY_SSN_AVG_SALE_Q = X.LY_SSN_AVG_SALE_Q,
                    LY_SSN_AVG_SALE_V = X.LY_SSN_AVG_SALE_V,
                    LY_SSN_AVG_GM_V   = X.LY_SSN_AVG_GM_V,
                    LY_SSN_GM_PCT     = X.LY_SSN_GM_PCT
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.MAJ_CAT,
                        B_FY_WEEK AS FY_WEEK,
                        B_FY_YEAR AS FY_YEAR,
                        ISNULL(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_STK_Q END),0) AS LY_SSN_AVG_STK_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_STK_V END),0) AS LY_SSN_AVG_STK_V,
                        ISNULL(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_SAL_Q END),0) AS LY_SSN_AVG_SALE_Q,
                        ISNULL(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_SAL_V END),0) AS LY_SSN_AVG_SALE_V,
                        ISNULL(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_GM_V END),0)  AS LY_SSN_AVG_GM_V,
                        ISNULL(
                            SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_GM_V END) /
                            NULLIF(SUM(CASE WHEN A.KPI='LYSP_SSN_AVG_WK' THEN A.AVG_SAL_V END),0),
                        0) AS LY_SSN_GM_PCT
                    FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA A WITH(NOLOCK)
                    WHERE A.B_FY_WEEK=? AND A.B_FY_YEAR=?
                    GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.MAJ_CAT = X.MAJ_CAT
                AND T.FY_WEEK = X.FY_WEEK
                AND T.FY_YEAR = X.FY_YEAR
            """, (base_week, base_fy_year))

            # ── 5. LYSP MONTH UPDATE ─────────────────────────────────────────
            logger.info("Step 5: LYSP Month update...")
            cursor.execute("""
                UPDATE T
                SET
                    LYSP_MONTH_AVG_STK_Q  = X.LYSP_MONTH_AVG_STK_Q,
                    LYSP_MONTH_AVG_STK_V  = X.LYSP_MONTH_AVG_STK_V,
                    LYSP_MONTH_AVG_SALE_Q = X.LYSP_MONTH_AVG_SALE_Q,
                    LYSP_MONTH_AVG_SALE_V = X.LYSP_MONTH_AVG_SALE_V,
                    LYSP_MONTH_AVG_GM_V   = X.LYSP_MONTH_AVG_GM_V,
                    LYSP_MONTH_GM_PCT     = X.LYSP_MONTH_GM_PCT
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.MAJ_CAT,
                        B_FY_WEEK AS FY_WEEK,
                        B_FY_YEAR AS FY_YEAR,
                        SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_STK_Q END) AS LYSP_MONTH_AVG_STK_Q,
                        SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_STK_V END) AS LYSP_MONTH_AVG_STK_V,
                        SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_SAL_Q END) AS LYSP_MONTH_AVG_SALE_Q,
                        SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_SAL_V END) AS LYSP_MONTH_AVG_SALE_V,
                        SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_GM_V END)  AS LYSP_MONTH_AVG_GM_V,
                        ISNULL(
                            SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_GM_V END) /
                            NULLIF(SUM(CASE WHEN A.KPI='LYSP_MONTH' THEN A.AVG_SAL_V END),0),
                        0) AS LYSP_MONTH_GM_PCT
                    FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA A WITH(NOLOCK)
                    WHERE A.B_FY_WEEK=? AND A.B_FY_YEAR=?
                    GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.MAJ_CAT = X.MAJ_CAT
                AND T.FY_WEEK = X.FY_WEEK
                AND T.FY_YEAR = X.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 6. BASE FIX (stock / density) ───────────────────────────────
            logger.info("Step 6: Base Fix update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET
                    LW_STK_BASE_FIX       = LW_AVG_STK_Q  / DENSITY,
                    LW4_STK_BASE_FIX      = LW4_AVG_STK_Q / DENSITY,
                    STW_STK_BASE_FIX      = STW_AVG_STK_Q / DENSITY,
                    LY_SSN_STK_BASE_FIX   = LY_SSN_AVG_STK_Q / DENSITY,
                    LYSP_MONTH_STK_BASE_FIX = LYSP_MONTH_AVG_STK_Q / DENSITY
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 7. AREA UPDATE ───────────────────────────────────────────────
            logger.info("Step 7: Area update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET
                    LW_AREA          = LW_STK_BASE_FIX        * APF,
                    LW4_AREA         = LW4_STK_BASE_FIX       * APF,
                    STW_AREA         = STW_STK_BASE_FIX        * APF,
                    LY_SSN_AREA      = LY_SSN_STK_BASE_FIX    * APF,
                    LYSP_MONTH_AREA  = LYSP_MONTH_STK_BASE_FIX * APF
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 8. GP PSF (Gross Profit per Sq Ft) ──────────────────────────
            logger.info("Step 8: GP PSF update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET
                    LW_ST_MAJ_CAT_GP_PSF        = LW_AVG_GM_V        / NULLIF(LW_AREA,0),
                    LW4_ST_MAJ_CAT_GP_PSF        = LW4_AVG_GM_V       / NULLIF(LW4_AREA,0),
                    STW_ST_MAJ_CAT_GP_PSF        = STW_AVG_GM_V       / NULLIF(STW_AREA,0),
                    LY_SSN_ST_MAJ_CAT_GP_PSF     = LY_SSN_AVG_GM_V    / NULLIF(LY_SSN_AREA,0),
                    LYSP_MONTH_ST_MAJ_CAT_GP_PSF = LYSP_MONTH_AVG_GM_V / NULLIF(LYSP_MONTH_AREA,0)
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 9. STORE FLOOR GP PSF ────────────────────────────────────────
            logger.info("Step 9: Store Floor GP PSF update...")
            cursor.execute("""
                UPDATE T
                SET
                    LW_ST_FLR_GP_PSF        = X.LW_ST_FLR_GP_PSF,
                    LW4_ST_FLR_GP_PSF       = X.LW4_ST_FLR_GP_PSF,
                    STW_ST_FLR_GP_PSF       = X.STW_ST_FLR_GP_PSF,
                    LY_SSN_ST_FLR_GP_PSF    = X.LW_ST_FLR_GP_PSF,
                    LYSP_MONTH_ST_FLR_GP_PSF = X.LYSP_MONTH_ST_FLR_GP_PSF
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD, A.FLR, A.FY_WEEK, A.FY_YEAR,
                        SUM(LW_AVG_GM_V)         / NULLIF(SUM(LW_AREA),0)         AS LW_ST_FLR_GP_PSF,
                        SUM(LW4_AVG_GM_V)        / NULLIF(SUM(LW4_AREA),0)        AS LW4_ST_FLR_GP_PSF,
                        SUM(STW_AVG_GM_V)        / NULLIF(SUM(STW_AREA),0)        AS STW_ST_FLR_GP_PSF,
                        SUM(LY_SSN_AVG_GM_V)     / NULLIF(SUM(LY_SSN_AREA),0)     AS LY_SSN_ST_FLR_GP_PSF,
                        SUM(LYSP_MONTH_AVG_GM_V) / NULLIF(SUM(LYSP_MONTH_AREA),0) AS LYSP_MONTH_ST_FLR_GP_PSF
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA A
                    WHERE A.FY_WEEK=? AND A.FY_YEAR=?
                    GROUP BY A.ST_CD, A.FLR, A.FY_WEEK, A.FY_YEAR
                ) X
                ON  T.ST_CD   = X.ST_CD
                AND T.FLR     = X.FLR
                AND T.FY_WEEK = X.FY_WEEK
                AND T.FY_YEAR = X.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 10. GP ACH % ─────────────────────────────────────────────────
            logger.info("Step 10: GP Achievement % update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET
                    LW_ST_FLR_ACH_PCT        = LW_ST_MAJ_CAT_GP_PSF        / NULLIF(LW_ST_FLR_GP_PSF,0),
                    LW4_ST_FLR_ACH_PCT       = LW4_ST_MAJ_CAT_GP_PSF       / NULLIF(LW4_ST_FLR_GP_PSF,0),
                    STW_ST_FLR_ACH_PCT       = STW_ST_MAJ_CAT_GP_PSF       / NULLIF(STW_ST_FLR_GP_PSF,0),
                    LY_SSN_ST_FLR_ACH_PCT    = LY_SSN_ST_MAJ_CAT_GP_PSF    / NULLIF(LY_SSN_ST_FLR_GP_PSF,0),
                    LYSP_MONTH_ST_FLR_ACH_PCT = LYSP_MONTH_ST_MAJ_CAT_GP_PSF / NULLIF(LYSP_MONTH_ST_FLR_GP_PSF,0)
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 11. REVISED FIXTURE ──────────────────────────────────────────
            logger.info("Step 11: Revised Fixture update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET
                    LW_F_ST_FIX          = LW_STK_BASE_FIX          * LW_ST_FLR_ACH_PCT,
                    LW4_F_ST_FIX         = LW4_STK_BASE_FIX         * LW4_ST_FLR_ACH_PCT,
                    STW_F_ST_FIX         = STW_STK_BASE_FIX         * STW_ST_FLR_ACH_PCT,
                    LY_SSN_F_ST_FIX      = LY_SSN_STK_BASE_FIX      * LY_SSN_ST_FLR_ACH_PCT,
                    LYSP_MONTH_F_ST_FIX  = LYSP_MONTH_STK_BASE_FIX  * LYSP_MONTH_ST_FLR_ACH_PCT
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 12. ST MODEL WITH ROUNDOFF + INI_ST_MODEL_FIX ───────────────
            logger.info("Step 12: ST Model with Roundoff / INI_ST_MODEL_FIX update...")
            cursor.execute("""
                ;WITH CTE AS (
                    SELECT *,
                        SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR) AS TOTAL_NAT_MODEL,
                        ISNULL(ROUND(
                            CASE
                                WHEN ((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) < 0.25
                                    THEN ROUND(((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) / NULLIF(NAT_MIN,0),0) * NAT_MIN
                                WHEN ((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) <= 0.25
                                    THEN ROUND(((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) / 0.125,0) * 0.125
                                WHEN ((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) <= 0.5
                                    THEN ROUND(((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) / 0.25,0) * 0.25
                                WHEN ((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) <= 3
                                    THEN ROUND(((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) / 0.5,0) * 0.5
                                WHEN ((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) <= 10
                                    THEN ROUND(((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX) / 1,0) * 1
                                ELSE FLOOR((CAST(NAT_MODEL AS FLOAT) / NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR),0)) * ST_FLR_FIX)
                            END
                        ,3),0) AS ST_MODEL_WITH_ROUNDOFF_cal
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA
                    WHERE FY_WEEK=? AND FY_YEAR=?
                )
                UPDATE T
                SET
                    T.INI_ST_MODEL_FIX = ISNULL(
                        (CAST(CTE.NAT_MODEL AS FLOAT) / NULLIF(CTE.TOTAL_NAT_MODEL,0)) * CTE.ST_FLR_FIX,
                    0),
                    T.ST_MODEL_WITH_ROUNDOFF = CTE.ST_MODEL_WITH_ROUNDOFF_cal
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                JOIN CTE
                    ON  T.ST_CD   = CTE.ST_CD
                    AND T.MAJ_CAT = CTE.MAJ_CAT
                    AND T.FY_WEEK = CTE.FY_WEEK
                    AND T.FY_YEAR = CTE.FY_YEAR
                WHERE CTE.FY_WEEK=? AND CTE.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 13. FINAL STORE MODEL FIX ────────────────────────────────────
            logger.info("Step 13: Final Store Model Fix update...")
            cursor.execute("""
                UPDATE T
                SET FINAL_ST_MODEL_FIX =
                    CASE WHEN NAT_MODEL > 0 AND FLR <> 'NA'
                        THEN GREATEST(NAT_MIN, LEAST(NAT_MAX, ST_MODEL_WITH_ROUNDOFF))
                        ELSE 0
                    END
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 14. MAX FIXTURE ──────────────────────────────────────────────
            logger.info("Step 14: Max Fixture update...")
            cursor.execute("""
                UPDATE T
                SET MAX_FIX = GREATEST(
                    ISNULL(R.LW_F_ST_FIX,        0) * ISNULL(W.LW,               0),
                    ISNULL(R.LW4_F_ST_FIX,       0) * ISNULL(W.[L-4WK AVG],       0),
                    ISNULL(R.STW_F_ST_FIX,        0) * ISNULL(W.[SSN-TL-WK AVG],   0),
                    ISNULL(R.LY_SSN_F_ST_FIX,     0) * ISNULL(W.[LYSP-SSN-WK-AVG], 0),
                    ISNULL(R.FINAL_ST_MODEL_FIX,  0) * ISNULL(W.[NAT MODEL],       0)
                )
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T WITH(NOLOCK)
                LEFT JOIN WK_WISE_WEIGHTAGE_REF W WITH(NOLOCK)
                    ON  T.FY_WEEK = W.WEEK
                    AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]
                INNER JOIN PLANNING_STORE_PLANT_MASTER SM WITH(NOLOCK)
                    ON  T.ST_CD = SM.ST_CD
                LEFT JOIN ST_FLR_MAJ_CAT_AUTO_GANDOLA R WITH(NOLOCK)
                    ON  R.ST_CD   = CASE
                                        WHEN SM.STATUS IN ('NEW') THEN SM.REF_ST_CD
                                        WHEN SM.STATUS = 'UPC'   THEN REF_ST_CD
                                        ELSE T.ST_CD
                                    END
                    AND R.FY_WEEK = T.FY_WEEK
                    AND R.FY_YEAR = T.FY_YEAR
                    AND R.MAJ_CAT = T.MAJ_CAT
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 15. MIN FIXTURE ──────────────────────────────────────────────
            logger.info("Step 15: Min Fixture update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET MIN_FIX = ISNULL(
                    CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN
                        GREATEST(
                            NAT_MIN,
                            LEAST(FINAL_ST_MODEL_FIX *
                                (SELECT REF_WGT_PCT FROM NAT_MODEL_MASTER WHERE REF_TABLE='ST_NAT_MODEL')
                            )
                        )
                    END,
                0)
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 16. STORE FLOOR BALANCE ──────────────────────────────────────
            logger.info("Step 16: Store Floor Balance update...")
            cursor.execute("""
                UPDATE T
                SET ST_FLR_BAL =
                    CASE WHEN T.FLR='NA' THEN 0
                        ELSE ISNULL(T.ST_FLR_FIX,0) - ISNULL(X.ST_FLR_MIN_FIX,0)
                    END
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD,
                        ISNULL(A.FLR,'NA') AS FLR,
                        A.FY_WEEK, A.FY_YEAR,
                        ISNULL(SUM(A.MIN_FIX),0) AS ST_FLR_MIN_FIX
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA A
                    WHERE A.FY_WEEK=? AND A.FY_YEAR=?
                    GROUP BY A.ST_CD, ISNULL(A.FLR,'NA'), A.FY_WEEK, A.FY_YEAR
                ) X
                ON  T.ST_CD              = X.ST_CD
                AND ISNULL(T.FLR,'NA')  = X.FLR
                AND T.FY_WEEK           = X.FY_WEEK
                AND T.FY_YEAR           = X.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 17. BAL FIXTURE ──────────────────────────────────────────────
            logger.info("Step 17: Balance Fixture update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET BAL_FIX = ISNULL(
                    CASE WHEN FINAL_ST_MODEL_FIX > 0
                        THEN CASE WHEN (MAX_FIX - MIN_FIX) < 0 THEN 0 ELSE (MAX_FIX - MIN_FIX) END
                    END,
                0)
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 18. STORE REMAINING BALANCE FIXTURE ─────────────────────────
            logger.info("Step 18: Store Remaining Balance Fixture update...")
            cursor.execute("""
                UPDATE T
                SET ST_RMN_BAL_FIX = ISNULL(
                    (T.BAL_FIX / NULLIF(X.ST_FLR_BAL_FIX,0)) * T.ST_FLR_BAL,
                0)
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD,
                        ISNULL(A.FLR,'NA') AS FLR,
                        A.FY_WEEK, A.FY_YEAR,
                        SUM(A.BAL_FIX) AS ST_FLR_BAL_FIX
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA A
                    WHERE A.FY_WEEK=? AND A.FY_YEAR=?
                    GROUP BY A.ST_CD, A.FLR, A.FY_WEEK, A.FY_YEAR
                ) X
                ON  T.ST_CD            = X.ST_CD
                AND ISNULL(T.FLR,'NA') = X.FLR
                AND T.FY_WEEK          = X.FY_WEEK
                AND T.FY_YEAR          = X.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 19. INI FINAL FIX ────────────────────────────────────────────
            logger.info("Step 19: INI Final Fix update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET INI_FINAL_FIX =
                    CASE WHEN FINAL_ST_MODEL_FIX > 0
                        THEN LEAST(MIN_FIX + ST_RMN_BAL_FIX, NAT_MAX)
                        ELSE 0
                    END
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 20. REV MAX ──────────────────────────────────────────────────
            logger.info("Step 20: REV MAX update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET REV_MAX =
                    CASE
                        WHEN SEG = 'GM'            THEN NAT_MAX
                        WHEN ST_AREA_SQ_FT > 13500 THEN NAT_MAX * 1.35
                        ELSE NAT_MAX
                    END
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 21. FINAL FIX ROUND OFF ──────────────────────────────────────
            logger.info("Step 21: Final Fix Round Off update...")
            cursor.execute("""
                ;WITH CTE AS (
                    SELECT *,
                        ISNULL(
                            CASE
                                WHEN INI_FINAL_FIX < 0.125 THEN ROUND(INI_FINAL_FIX / NULLIF(NAT_MIN,0), 0) * NAT_MIN
                                WHEN INI_FINAL_FIX < 0.25  THEN ROUND(INI_FINAL_FIX / 0.125, 0) * 0.125
                                WHEN INI_FINAL_FIX < 0.5   THEN ROUND(INI_FINAL_FIX / 0.25,  0) * 0.25
                                WHEN INI_FINAL_FIX < 3     THEN ROUND(INI_FINAL_FIX / 0.5,   0) * 0.5
                                ELSE                             ROUND(INI_FINAL_FIX / 1,      0) * 1
                            END
                        ,0) AS FINAL_FIX_ROUND_CAL
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA
                    WHERE FY_WEEK=? AND FY_YEAR=?
                )
                UPDATE T
                SET FINAL_FIX_ROUNDOFF = CTE.FINAL_FIX_ROUND_CAL
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                JOIN CTE
                    ON  T.ST_CD   = CTE.ST_CD
                    AND T.MAJ_CAT = CTE.MAJ_CAT
                    AND T.FY_WEEK = CTE.FY_WEEK
                    AND T.FY_YEAR = CTE.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 22. DISPLAY STOCK ────────────────────────────────────────────
            logger.info("Step 22: Display Stock update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET DISPLAY_STK = FINAL_FIX_ROUNDOFF * DENSITY
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 23–27. STR UPDATES ───────────────────────────────────────────
            logger.info("Step 23-27: STR updates (LW, LW4, STW, LY_SSN, LYSP_MONTH)...")
            str_updates = [
                ("LW_STR",         "LW_AVG_STK_V",         "LW_AVG_SALE_V",         "LW_AVG_GM_V"),
                ("LW4_STR",        "LW4_AVG_STK_V",        "LW4_AVG_SALE_V",        "LW4_AVG_GM_V"),
                ("STW_STR",        "STW_AVG_STK_V",        "STW_AVG_SALE_V",        "STW_AVG_GM_V"),
                ("LY_SSN_STR",     "LY_SSN_AVG_STK_V",     "LY_SSN_AVG_SALE_V",     "LY_SSN_AVG_GM_V"),
                ("LYSP_MONTH_STR", "LYSP_MONTH_AVG_STK_V", "LYSP_MONTH_AVG_SALE_V", "LYSP_MONTH_AVG_GM_V"),
            ]
            for col_str, col_stk, col_sale, col_gm in str_updates:
                cursor.execute(f"""
                    UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                    SET {col_str} = ISNULL(
                        ISNULL({col_stk},0) / NULLIF(
                            CASE WHEN ({col_sale} - {col_gm}) > 0
                                THEN ({col_sale} - {col_gm})
                                ELSE 0
                            END, 0
                        ),
                    0)
                    WHERE FY_WEEK=? AND FY_YEAR=?
                """, (base_week, base_fy_year))

            # ── 28. FINAL STORE FLOOR BALANCE ────────────────────────────────
            logger.info("Step 28: Final Store Floor Balance update...")
            cursor.execute("""
                UPDATE T
                SET FINAL_ST_FLR_BAL =
                    CASE WHEN T.FLR='NA'
                        THEN ISNULL(T.ST_FLR_FIX,0) - ISNULL(X.ST_FLR_FINAL_FIX_ROUNDOFF,0)
                    END
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
                INNER JOIN (
                    SELECT
                        A.ST_CD,
                        ISNULL(A.FLR,'NA') AS FLR,
                        A.FY_WEEK, A.FY_YEAR,
                        ISNULL(SUM(A.FINAL_FIX_ROUNDOFF),0) AS ST_FLR_FINAL_FIX_ROUNDOFF
                    FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA A
                    WHERE A.FY_WEEK=? AND A.FY_YEAR=?
                    GROUP BY A.ST_CD, ISNULL(A.FLR,'NA'), A.FY_WEEK, A.FY_YEAR
                ) X
                ON  T.ST_CD            = X.ST_CD
                AND ISNULL(T.FLR,'NA') = X.FLR
                AND T.FY_WEEK          = X.FY_WEEK
                AND T.FY_YEAR          = X.FY_YEAR
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year, base_week, base_fy_year))

            # ── 29. REF REMARKS ──────────────────────────────────────────────
            logger.info("Step 29: REF Remarks update...")
            cursor.execute("""
                UPDATE T
                SET REF_REMARKS =
                    CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
                        CASE GREATEST(
                            ISNULL(ISNULL(R.LW_F_ST_FIX,        0)*ISNULL(W.LW,               0),0),
                            ISNULL(ISNULL(R.LW4_F_ST_FIX,       0)*ISNULL(W.[L-4WK AVG],       0),0),
                            ISNULL(ISNULL(R.STW_F_ST_FIX,        0)*ISNULL(W.[SSN-TL-WK AVG],   0),0),
                            ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,     0)*ISNULL(W.[LYSP-SSN-WK-AVG], 0),0),
                            ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,  0)*ISNULL(W.[NAT MODEL],       0),0)
                        )
                        WHEN ISNULL(ISNULL(R.LW_F_ST_FIX,        0)*ISNULL(W.LW,               0),0) THEN 'LAST WEEK REF'
                        WHEN ISNULL(ISNULL(R.LW4_F_ST_FIX,       0)*ISNULL(W.[L-4WK AVG],       0),0) THEN 'LAST 4 WEEK REF'
                        WHEN ISNULL(ISNULL(R.STW_F_ST_FIX,        0)*ISNULL(W.[SSN-TL-WK AVG],   0),0) THEN 'SSN TILL WEEK REF'
                        WHEN ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,     0)*ISNULL(W.[LYSP-SSN-WK-AVG], 0),0) THEN 'LASTYEAR SSN REF'
                        WHEN ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,  0)*ISNULL(W.[NAT MODEL],       0),0) THEN 'ST MODEL REF'
                        ELSE ''
                        END
                    ELSE ''
                    END
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T WITH(NOLOCK)
                LEFT JOIN WK_WISE_WEIGHTAGE_REF W WITH(NOLOCK)
                    ON  T.FY_WEEK = W.[WEEK]
                    AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]
                INNER JOIN PLANNING_STORE_PLANT_MASTER SM WITH(NOLOCK)
                    ON  T.ST_CD = SM.ST_CD
                LEFT JOIN ST_FLR_MAJ_CAT_AUTO_GANDOLA R WITH(NOLOCK)
                    ON  R.ST_CD   = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END
                    AND R.FY_WEEK = T.FY_WEEK
                    AND R.FY_YEAR = T.FY_YEAR
                    AND R.MAJ_CAT = T.MAJ_CAT
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 30. MIN STR ──────────────────────────────────────────────────
            logger.info("Step 30: MIN STR update...")
            cursor.execute("""
                UPDATE T
                SET MIN_STR = ISNULL(
                    CASE WHEN T.DISPLAY_STK > 0 THEN
                        CASE WHEN
                            CASE
                                WHEN R.REF_REMARKS = 'LAST WEEK REF'     THEN R.LW_STR
                                WHEN R.REF_REMARKS = 'LAST 4 WEEK REF'   THEN R.LW4_STR
                                WHEN R.REF_REMARKS = 'SSN TILL WEEK REF' THEN R.STW_STR
                                WHEN R.REF_REMARKS = 'LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                                WHEN R.REF_REMARKS = 'ST MODEL REF'      THEN 45
                                ELSE 45
                            END < 10 THEN 10
                        ELSE
                            CASE
                                WHEN R.REF_REMARKS = 'LAST WEEK REF'     THEN R.LW_STR
                                WHEN R.REF_REMARKS = 'LAST 4 WEEK REF'   THEN R.LW4_STR
                                WHEN R.REF_REMARKS = 'SSN TILL WEEK REF' THEN R.STW_STR
                                WHEN R.REF_REMARKS = 'LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                                WHEN R.REF_REMARKS = 'ST MODEL REF'      THEN 45
                                ELSE 45
                            END
                        END
                    END,
                0)
                FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T WITH(NOLOCK)
                INNER JOIN PLANNING_STORE_PLANT_MASTER SM WITH(NOLOCK)
                    ON  T.ST_CD = SM.ST_CD
                LEFT JOIN ST_FLR_MAJ_CAT_AUTO_GANDOLA R WITH(NOLOCK)
                    ON  R.ST_CD   = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END
                    AND R.FY_WEEK = T.FY_WEEK
                    AND R.FY_YEAR = T.FY_YEAR
                    AND R.MAJ_CAT = T.MAJ_CAT
                WHERE T.FY_WEEK=? AND T.FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 31. BUDGET SALE QTY ──────────────────────────────────────────
            logger.info("Step 31: Budget Sale Qty update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET BGT_SALE_QTY = ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0) * 7
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            # ── 32. SALE QTY PD ─────────────────────────────────────────────
            logger.info("Step 32: Sale Qty Per Day update...")
            cursor.execute("""
                UPDATE ST_FLR_MAJ_CAT_AUTO_GANDOLA
                SET SALE_QTY_PD = ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0)
                WHERE FY_WEEK=? AND FY_YEAR=?
            """, (base_week, base_fy_year))

            conn.commit()
            logger.info("All 32 steps completed and committed successfully.")

        except Exception as exc:
            conn.rollback()
            logger.error("Error encountered — transaction rolled back. Details: %s", exc)
            raise


if __name__ == "__main__":
    ap = argparse.ArgumentParser(
        description="AUTO DISPLAY PLAN — compute ST_FLR_MAJ_CAT_AUTO_GANDOLA in the DEMANFORCASTING DB")
    ap.add_argument("--week",    type=int, default=BASE_WEEK,    help="BASE_WEEK — target FY_WEEK")
    ap.add_argument("--wk-cal",  type=int, default=BASE_WK_CAL,  help="BASE_WK_CAL — LW/L4W source week")
    ap.add_argument("--fy",      type=str, default=BASE_FY_YEAR, help="BASE_FY_YEAR — e.g. 2026-27")
    ap.add_argument("--dry-run", action="store_true",
                    help="Verify DB connection + required tables, then exit WITHOUT running any UPDATEs")
    args = ap.parse_args()

    conn_str = build_conn_str()
    logger.info("Target DB: %s / %s | FY=%s week=%s wk_cal=%s",
                os.getenv("DB_SERVER"), os.getenv("DB_DATABASE"), args.fy, args.week, args.wk_cal)

    if args.dry_run:
        with pyodbc.connect(conn_str, autocommit=True) as c:
            check_tables(c)
        logger.info("Dry-run OK — connection + tables verified. No changes made.")
        sys.exit(0)

    run_display_plan_updates(
        conn_str     = conn_str,
        base_wk_cal  = args.wk_cal,
        base_fy_year = args.fy,
        base_week    = args.week,
    )
