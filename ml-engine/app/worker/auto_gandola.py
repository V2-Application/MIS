"""
AUTO GANDOLA — pure-Python port of the datav2 stored procedure
`USP_UPDATE_AUTO_GANDOLA`, targeted at the **DEMANFORCASTING** database.

This module is a faithful, step-by-step translation of the proc:
  1. INSERT the base store x floor x major-category grid into
     ST_FLR_MAJ_CAT_AUTO_GANDOLA  (from the *_FIX / Wk_WISE_* master tables), then
  2. run ~30 UPDATEs that compute the display plan (KPIs -> fixtures -> area ->
     GP PSF -> achievement% -> national-model rounding -> min/max -> balance ->
     final round-off -> display stock -> STR -> ref remarks -> budget qty).

Call it like:

    from app.worker.auto_gandola import run_auto_gandola, build_conn_str
    run_auto_gandola(build_conn_str(), base_week=13, base_fy_year="2026-2027")

or from the CLI:

    python -m app.worker.auto_gandola --week 13 --fy 2026-2027

Connection uses this project's DB_* env (the DEMANFORCASTING database), the same
vars ml-engine/app/db.py uses.

TABLE MAPPING — the base grid is now a copy of datav2's ST_FLR_MAJ_CAT_FIX,
created on DEMANFORCASTING as ST_FLR_MAJ_CAT_FIX_MASTER. So the INSERT follows
the EXACT datav2 logic (grid straight from the master), with only the NAT-model
source differing:

    datav2 source                       ->  DEMANFORCASTING source (used here)
    ----------------------------------------------------------------------------
    ST_FLR_MAJ_CAT_FIX (grid+fix+area)  ->  ST_FLR_MAJ_CAT_FIX_MASTER (exact copy:
                                            ST_CD, ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT,
                                            SSN, ST_FIX, ST_AREA_SQ_FT, ST_FLR_FIX,
                                            DENSITY, APF — all 655 stores)
    Wk_WISE_ST_FLR_MASTER (FLR)         ->  WEEK_WISE_ST_FLOOR_MASTER (identical schema)
    NAT_MODEL_FIX (MIN/MAX per maj_cat) ->  SPACE_PLAN_NAT_MODEL.MIN_FIX / MAX_FIX
    Wk_WISE_ST_MAJ_NAT_MODEL_MASTER     ->  SPACE_PLAN_NAT_MODEL.NAT_MODEL
        (NOTE: SPACE_PLAN_NAT_MODEL is national-level — every store in a maj_cat
         gets the same NAT_MODEL. To get per-store/per-week NAT_MODEL exactly like
         datav2, copy NAT_MODEL_FIX + Wk_WISE_ST_MAJ_NAT_MODEL_MASTER too.)

    Source for the UPDATEs (already on DEMANFORCASTING):
        ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA,
        ST_MASTER (Store Master — STATUS / REF_ST_CD / planned gate),
        WK_WISE_WEIGHTAGE_REF (per-week weights → MAX_FIX, REF_REMARKS, and the MIN_FIX floor weight)
        (NAT_MODEL_MASTER is fully removed from the D-Weekly plan — the MIN_FIX weight now
         comes from WK_WISE_WEIGHTAGE_REF.[NAT MODEL].)
    Target (written): ST_FLR_MAJ_CAT_AUTO_GANDOLA

NOTE: ST_FLR_MAJ_CAT_FIX_MASTER is RETIRED. The base grid is now generated from
ST_MASTER × PRODUCT_MASTER (see grid_source_sql): row universe + ST_NM + area from
ST_MASTER, SEG/DIV/SUB_DIV/SSN from PRODUCT_MASTER, DENSITY from ST_MAJCAT_DENSITY_MASTER,
APF from SPACE_PLAN_STORE_FLOOR. A store/maj-cat with no density or APF row resolves to 0
(the STK_BASE_FIX division is NULLIF-guarded). FLR is taken from WEEK_WISE_ST_FLOOR_MASTER
(ISNULL(...,'NA')) exactly as the datav2 proc does — UPC stores with no floor
assignment therefore get FLR='NA' and compute to zeros, identical to datav2.
NAT_MIN/MAX/MODEL come from one SPACE_PLAN_NAT_MODEL `period` (FLAT periods JUN /
FEB-JUN give one clean row per maj_cat; dimensional periods reduced with MAX).
"""
import os
import re
import sys
import argparse
import logging

import pyodbc

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), "..", "..", ".env"))  # ml-engine/.env
    load_dotenv()
except Exception:
    pass

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s")
logger = logging.getLogger(__name__)

TARGET = "ST_FLR_MAJ_CAT_AUTO_GANDOLA"

# ── Optional run filters (State / Store / Category / Segment / Division / Sub-Div) ──
# Values are inlined into SQL, so restrict to a safe charset and drop anything else.
_FILT_SAFE = re.compile(r"^[A-Za-z0-9_\-\.&/() ]+$")


def _san(vals):
    return [str(v).strip() for v in (vals or []) if str(v).strip() and _FILT_SAFE.match(str(v).strip())]


def assert_kpi_data(conn, fy_year, weeks):
    """Fail fast (ValueError) if the KPI source has no rows for this FY + week(s).
    Instant with IX_SMCSSFKD_YR_WK — avoids a long empty run that scans and writes
    all-zero KPI columns (e.g. a FY whose source data hasn't been loaded yet)."""
    wks = ",".join(str(int(w)) for w in sorted({int(w) for w in weeks}))
    cur = conn.cursor()
    n = cur.execute(
        f"SELECT COUNT(*) FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA WITH(NOLOCK) "
        f"WHERE B_FY_YEAR=? AND B_FY_WEEK IN ({wks})", (fy_year,)).fetchone()[0]
    if not n:
        raise ValueError(f"No KPI source data in ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA for "
                         f"FY={fy_year} week(s) {wks} — nothing to compute.")


def build_grid_filter(filters, alias=""):
    """AND-combined WHERE fragment from optional filters (each an OR-list; blank = all).
    `alias` prefixes the columns — 'A.' for the base grid, '' for the target-table DELETE.
    States resolve via ST_MASTER.STATE → ST_CD. Returns '' when nothing is filtered."""
    if not filters:
        return ""
    a = alias or ""
    parts = []

    def inlist(col, vals):
        vs = _san(vals)
        if vs:
            parts.append(f"{a}{col} IN (" + ",".join("'" + v + "'" for v in vs) + ")")

    inlist("ST_CD", filters.get("st_cds"))
    inlist("MAJ_CAT", filters.get("maj_cats"))
    inlist("SEG", filters.get("segs"))
    inlist("DIV", filters.get("divs"))
    inlist("SUB_DIV", filters.get("sub_divs"))
    states = _san(filters.get("states"))
    if states:
        parts.append(f"{a}ST_CD IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) WHERE STATE IN ("
                     + ",".join("'" + v + "'" for v in states) + "))")
    statuses = _san(filters.get("statuses"))
    if statuses:
        parts.append(f"{a}ST_CD IN (SELECT ST_CD FROM ST_MASTER WITH(NOLOCK) WHERE STATUS IN ("
                     + ",".join("'" + v + "'" for v in statuses) + "))")
    return (" AND " + " AND ".join(parts)) if parts else ""


def grid_source_sql(alias="A", with_bk=False):
    """Derived-table replacement for the retired ST_FLR_MAJ_CAT_FIX_MASTER grid.

    ST_FLR_MAJ_CAT_FIX_MASTER is no longer used. The base grid is now generated as
    the full cross of Store Master × Product Master (one row per store × maj-cat),
    with the per-row attributes re-sourced from dedicated masters:
        row universe / ST_NM / area : ST_MASTER  (655 stores; AREA is nvarchar → TRY_CAST)
        SEG / DIV / SUB_DIV / SSN   : PRODUCT_MASTER (1 row per MAJ_CAT; hierarchy is 1:1)
        DENSITY                     : ST_MAJCAT_DENSITY_MASTER (ST_CD+MAJ_CAT; missing → 0)

    APF is NOT exposed here — it is picked directly from SPACE_PLAN_STORE_FLOOR at the floor
    level (per ST_CD+FL, the same SFF join that yields ST_FLR_FIX) in each engine's grid
    INSERT, not as a store-level MAX.

    Exposes exactly the columns the pipelines reference as `{alias}.*`:
        ST_CD, ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT, SSN, ST_AREA_SQ_FT, DENSITY
    so both engines can swap `FROM ST_FLR_MAJ_CAT_FIX_MASTER A` → `FROM {grid_source_sql('A')}`
    with no other changes. NOTE: a store with no density row yields DENSITY=0, so every
    `/ DENSITY` in the callers must be guarded with NULLIF(DENSITY,0).

    with_bk=True additionally exposes {alias}.BK_FLD_STATUS (store's bookfold status,
    NRML/BOOK-FOLD) from ST_MASTER — used only by the Snowflake path, where ST_MASTER
    maps to ST_MASTER which carries the column. Left off by default so the MSSQL
    dbo.ST_MASTER (no such column) path is unchanged."""
    if with_bk:
        # Snowflake path: DENSITY = FINAL_DENSITY, a per-maj-cat × store-bookfold density built
        # from PRODUCT_MASTER's BOOK_FOLD_CAT / BOOK_FOLD_DENSITY / NRML_DENSITY (the retired
        # per-store ST_MAJCAT_DENSITY_MASTER is no longer joined). FINAL_DENSITY drives both
        # STK_BASE_FIX (÷DENSITY) and DISPLAY_STK (×DENSITY) with no change to those callers.
        # Missing maj-cat density → 0 (no fallback).
        final_dens = (
            "CAST(ISNULL(CASE "
            "WHEN SM.BK_FLD_STATUS='BOOK-FOLD' AND PM.DIV='MENS' AND PM.BOOK_FOLD_CAT='YES' THEN PM.BOOK_FOLD_DENSITY "
            "WHEN ISNULL(SM.ST_AREA,0) < 10000 AND PM.BOOK_FOLD_CAT='YES' THEN PM.BOOK_FOLD_DENSITY "
            "ELSE PM.NRML_DENSITY END, 0) AS decimal(18,4))")
        return f"""(
        SELECT
            SM.ST_CD, SM.ST_NM,
            PM.SEG, PM.DIV, PM.SUB_DIV, PM.MAJ_CAT, PM.SSN,
            CAST(ISNULL(SM.ST_AREA,0) AS decimal(18,4)) AS ST_AREA_SQ_FT,
            {final_dens} AS DENSITY,
            SM.BK_FLD_STATUS,
            PM.BOOK_FOLD_CAT,
            CAST(ISNULL(PM.BOOK_FOLD_DENSITY,0) AS decimal(18,4)) AS BOOK_FOLD_DENSITY,
            CAST(ISNULL(PM.NRML_DENSITY,0)      AS decimal(18,4)) AS NRML_DENSITY,
            {final_dens} AS FINAL_DENSITY
        FROM (SELECT ST_CD, MAX(ST_NM) AS ST_NM,
                     MAX(TRY_CAST(AREA AS decimal(18,4))) AS ST_AREA,
                     MAX(BK_FLD_STATUS) AS BK_FLD_STATUS
              FROM ST_MASTER WITH (NOLOCK) GROUP BY ST_CD) SM
        CROSS JOIN (SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV) AS DIV,
                           MAX(SUB_DIV) AS SUB_DIV, MAX(SSN) AS SSN,
                           MAX(BOOK_FOLD_CAT) AS BOOK_FOLD_CAT,
                           MAX(BOOK_FOLD_DENSITY) AS BOOK_FOLD_DENSITY,
                           MAX(NRML_DENSITY) AS NRML_DENSITY
                    FROM PRODUCT_MASTER WITH (NOLOCK) GROUP BY MAJ_CAT) PM
    ) {alias}"""
    return f"""(
        SELECT
            SM.ST_CD, SM.ST_NM,
            PM.SEG, PM.DIV, PM.SUB_DIV, PM.MAJ_CAT, PM.SSN,
            CAST(ISNULL(SM.ST_AREA,0)   AS decimal(18,4)) AS ST_AREA_SQ_FT,
            CAST(ISNULL(DEN.DENSITY,0)  AS decimal(18,4)) AS DENSITY
        FROM (SELECT ST_CD, MAX(ST_NM) AS ST_NM,
                     MAX(TRY_CAST(AREA AS decimal(18,4))) AS ST_AREA
              FROM ST_MASTER WITH (NOLOCK) GROUP BY ST_CD) SM
        CROSS JOIN (SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV) AS DIV,
                           MAX(SUB_DIV) AS SUB_DIV, MAX(SSN) AS SSN
                    FROM PRODUCT_MASTER WITH (NOLOCK) GROUP BY MAJ_CAT) PM
        LEFT JOIN ST_MAJCAT_DENSITY_MASTER DEN WITH (NOLOCK)
               ON DEN.ST_CD = SM.ST_CD AND DEN.MAJ_CAT = PM.MAJ_CAT
    ) {alias}"""

# Every table this module touches (besides the target). Used for a pre-flight check.
REQUIRED_TABLES = [
    # Base grid (ST_FLR_MAJ_CAT_FIX_MASTER RETIRED — grid now built from these three; see grid_source_sql)
    "ST_MASTER",                    # Store Master — grid row universe + ST_NM + AREA; also STATUS / REF_ST_CD / State
    "PRODUCT_MASTER",               # SEG / DIV / SUB_DIV / SSN per MAJ_CAT (grid hierarchy)
    "ST_MAJCAT_DENSITY_MASTER",     # DENSITY per ST_CD × MAJ_CAT (missing → 0)
    # INSERT sources
    "WEEK_WISE_ST_FLOOR_MASTER",   # FLR per store/seg/div/sub_div/week
    "SPACE_PLAN_STORE_FLOOR",      # installed-fixture master → ST_FIX (ST_TTL_FIX) / ST_FLR_FIX (INSTALLED_FIX) / APF
    "SPACE_PLAN_NAT_MODEL",        # NAT_MIN / NAT_MAX / NAT_MODEL (period-based) — stepped engine only
    # UPDATE sources
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",
    "WK_WISE_WEIGHTAGE_REF",
    TARGET,
]


# ── Connection — built from env so it hits the DEMANFORCASTING DB ──────────────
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


def _short_fy(base_fy_year: str) -> str:
    """'2026-2027' -> '2026-27' (the form the master tables use, matching @FY_YEAR in the proc)."""
    s = str(base_fy_year)
    if re.match(r"^\d{4}-\d{4}$", s):
        return s[:4] + "-" + s[-2:]
    return s


def check_tables(conn):
    cur = conn.cursor()
    missing = [t for t in REQUIRED_TABLES
               if cur.execute("SELECT OBJECT_ID(?, 'U')", (f"dbo.{t}",)).fetchone()[0] is None]
    cur.close()
    if missing:
        raise SystemExit("Aborting — these required tables are missing in DEMANFORCASTING: " + ", ".join(missing))
    logger.info("Pre-flight: all %d required tables present.", len(REQUIRED_TABLES))


def run_auto_gandola(conn_str: str,
                     base_week: int,
                     base_fy_year: str = "2026-2027",
                     st_cd: str = "",
                     base_wk_cal: int = 13,
                     fy_year_short: str | None = None,
                     nat_model_period: str = "FEB-JUN",
                     clear_existing: bool = True,
                     filters: dict | None = None):
    """
    Reproduce USP_UPDATE_AUTO_GANDOLA against DEMANFORCASTING.

    base_week       : @BASE_WEEK    — target fiscal week (e.g. 13)
    base_fy_year    : @BASE_FY_YEAR — stored FY (e.g. '2026-2027')
    st_cd           : @ST_CD        — optional single store; '' = all stores
    base_wk_cal     : @BASE_WK_CAL  — LW / L4W source week (proc default 13)
    fy_year_short   : @FY_YEAR      — short FY for the master joins (default derived: '2026-27')
    nat_model_period: SPACE_PLAN_NAT_MODEL period for MIN/MAX/NAT_MODEL
                      (FLAT periods 'JUN' / 'FEB-JUN' give one clean row per maj_cat)
    clear_existing  : delete the target rows for this FY+Week before INSERT (idempotent re-runs)
    """
    # ── Validate inputs (these get inlined into SQL, so keep them strict) ──
    WK = int(base_week)
    WKCAL = int(base_wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(base_fy_year)):
        raise ValueError(f"base_fy_year looks wrong: {base_fy_year!r} (expected like '2026-2027')")
    FY = f"'{base_fy_year}'"
    FYS = f"'{fy_year_short or _short_fy(base_fy_year)}'"
    st_cd = (st_cd or "").strip()
    if st_cd and not re.match(r"^[A-Za-z0-9_]+$", st_cd):
        raise ValueError(f"st_cd looks wrong: {st_cd!r}")
    # STFILT scopes the compute (grid alias A.), DELFILT scopes the clear (target cols).
    st_grid = f" AND A.ST_CD = '{st_cd}'" if st_cd else ""
    st_del  = f" AND ST_CD = '{st_cd}'" if st_cd else ""
    STFILT  = st_grid + build_grid_filter(filters, "A.")
    DELFILT = st_del  + build_grid_filter(filters, "")
    if not re.match(r"^[A-Za-z0-9_\- ]+$", str(nat_model_period)):
        raise ValueError(f"nat_model_period looks wrong: {nat_model_period!r}")
    PERIOD = f"'{nat_model_period}'"

    steps = _build_steps(WK, FY, WKCAL, FYS, STFILT, PERIOD)

    with pyodbc.connect(conn_str, autocommit=False) as conn:
        check_tables(conn)
        assert_kpi_data(conn, base_fy_year, {WK, WKCAL})
        cur = conn.cursor()
        try:
            if clear_existing:
                logger.info("Clearing existing %s rows for FY=%s week=%s (filtered=%s)",
                            TARGET, base_fy_year, WK, bool(DELFILT))
                cur.execute(f"DELETE FROM {TARGET} WHERE FY_WEEK={WK} AND FY_YEAR={FY}{DELFILT}")

            for i, (label, sql) in enumerate(steps, start=0):
                logger.info("Step %02d: %s", i, label)
                cur.execute(sql)

            conn.commit()
            logger.info("AUTO GANDOLA complete — all %d steps committed.", len(steps))
        except Exception as exc:
            conn.rollback()
            logger.error("Error — transaction rolled back. Details: %s", exc)
            raise


def _build_steps(WK, FY, WKCAL, FYS, STFILT, PERIOD):
    """Return the ordered (label, sql) statements — a 1:1 port of the proc body.

    Step 0 (INSERT) sources the base grid from grid_source_sql (ST_MASTER × PRODUCT_MASTER;
    ST_FLR_MAJ_CAT_FIX_MASTER retired), keeping the same column shape; every
    UPDATE below is identical to the datav2 proc.
    """
    steps = []

    # ── Step 0: INSERT the base grid — exact datav2 structure ──────────────────
    #   grid + ST_NM/area/density         : grid_source_sql (A) — ST_MASTER × PRODUCT_MASTER,
    #                                      DENSITY from ST_MAJCAT_DENSITY_MASTER
    #                                      (ST_FLR_MAJ_CAT_FIX_MASTER RETIRED)
    #   ST_FIX/ST_FLR_FIX/APF            : SPACE_PLAN_STORE_FLOOR (SFF, per ST_CD+FL floor level)
    #   FLR                              : WEEK_WISE_ST_FLOOR_MASTER (C)  ISNULL(...,'NA')
    #   NAT min/max/model                : SPACE_PLAN_NAT_MODEL (N), one row per maj_cat
    steps.append(("INSERT base grid (from ST_MASTER × PRODUCT_MASTER)", f"""
        INSERT INTO {TARGET}
            (ST_CD, ST_NM, FLR, SEG, DIV, SUB_DIV, MAJ_CAT, SSN, ST_FIX, ST_AREA_SQ_FT,
             ST_FLR_FIX, DENSITY, APF, NAT_MIN, NAT_MAX, NAT_MODEL, FY_WEEK, FY_YEAR)
        SELECT
            A.ST_CD, A.ST_NM, ISNULL(C.FLR,'NA') AS FLR,
            A.SEG, A.DIV, A.SUB_DIV, A.MAJ_CAT, A.SSN,
            -- ST_FIX / ST_FLR_FIX / APF sourced from SPACE_PLAN_STORE_FLOOR (installed-fixture master):
            -- store total = ST_TTL_FIX (per ST_CD), floor = INSTALLED_FIX (per ST_CD+FL),
            -- APF = SFF.APF picked DIRECTLY at the floor level (per ST_CD+FL) — not a store-level MAX.
            -- Hard-replace: absent store/floor → 0.
            ISNULL(STT.ST_TTL_FIX,0), A.ST_AREA_SQ_FT, ISNULL(SFF.INSTALLED_FIX,0), A.DENSITY, ISNULL(SFF.APF,0),
            ISNULL(N.MIN_FIX,0)   AS NAT_MIN,
            ISNULL(N.MAX_FIX,0)   AS NAT_MAX,
            ISNULL(N.NAT_MODEL,0) AS NAT_MODEL,
            {WK}, {FY}
        FROM {grid_source_sql('A')}
        LEFT JOIN WEEK_WISE_ST_FLOOR_MASTER C
            -- trim string keys (matches the SFF join below) so trailing-space / format drift
            -- in SEG/DIV/SUB_DIV/FY between PRODUCT_MASTER and WEEK_WISE cannot silently → FLR='NA'
            ON  LTRIM(RTRIM(A.ST_CD)) = LTRIM(RTRIM(C.ST_CD))
            AND LTRIM(RTRIM(A.SEG)) = LTRIM(RTRIM(C.SEG))
            AND LTRIM(RTRIM(A.DIV)) = LTRIM(RTRIM(C.DIV))
            AND LTRIM(RTRIM(A.SUB_DIV)) = LTRIM(RTRIM(C.SUB_DIV))
            AND LTRIM(RTRIM(C.FY)) = {FYS} AND C.FY_WEEK = {WK}
        LEFT JOIN SPACE_PLAN_STORE_FLOOR SFF WITH (NOLOCK)
               ON SFF.ST_CD = A.ST_CD
              AND LTRIM(RTRIM(SFF.FL)) = LTRIM(RTRIM(ISNULL(C.FLR,'NA')))
        LEFT JOIN (SELECT ST_CD, MAX(ST_TTL_FIX) AS ST_TTL_FIX
                   FROM SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) GROUP BY ST_CD) STT
               ON STT.ST_CD = A.ST_CD
        LEFT JOIN (
            SELECT MAJ_CAT,
                   MAX(MIN_FIX)   AS MIN_FIX,
                   MAX(MAX_FIX)   AS MAX_FIX,
                   MAX(NAT_MODEL) AS NAT_MODEL
            FROM SPACE_PLAN_NAT_MODEL
            WHERE PERIOD = {PERIOD}
            GROUP BY MAJ_CAT
        ) N ON N.MAJ_CAT = A.MAJ_CAT
        WHERE 1 = 1{STFILT}
    """))

    # ── KPI pulls (LW & L4W use the calendar source week WKCAL=13) ────────────
    def kpi_update(set_cols, kpi, src_week):
        cols = "\n            ".join(
            f"{tgt} = X.{src}," for tgt, src in set_cols
        ).rstrip(",")
        # build the inner aggregate
        agg = ",\n                ".join(
            f"ISNULL(SUM(CASE WHEN A.KPI = '{kpi}' THEN A.{srccol} END),0) AS {alias}"
            for alias, srccol in _KPI_AGG
        )
        return f"""
        UPDATE T SET
            {cols}
        FROM {TARGET} T
        INNER JOIN (
            SELECT A.ST_CD, A.MAJ_CAT, B_FY_WEEK AS FY_WEEK, B_FY_YEAR AS FY_YEAR,
                {agg},
                ISNULL(SUM(CASE WHEN A.KPI = '{kpi}' THEN A.AVG_GM_V END) /
                       NULLIF(SUM(CASE WHEN A.KPI = '{kpi}' THEN A.AVG_SAL_V END),0),0) AS GM_PCT
            FROM ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA (NOLOCK) A
            WHERE A.B_FY_WEEK = {src_week} AND A.B_FY_YEAR = {FY}
            GROUP BY A.ST_CD, A.MAJ_CAT, B_FY_WEEK, B_FY_YEAR
        ) X ON T.ST_CD = X.ST_CD AND T.MAJ_CAT = X.MAJ_CAT
        AND T.FY_WEEK = {WK} AND T.FY_YEAR = {FY};
        """

    # The 5 KPI blocks. Each maps GANDOLA columns <- aggregate aliases.
    steps.append(("KPI: Last Week (LW)", kpi_update(
        [("LW_AVG_STK_Q","AVG_STK_Q"),("LW_AVG_STK_V","AVG_STK_V"),("LW_AVG_SALE_Q","AVG_SALE_Q"),
         ("LW_AVG_SALE_V","AVG_SALE_V"),("LW_AVG_GM_V","AVG_GM_V"),("LW_GM_PCT","GM_PCT")], "LW", WKCAL)))

    steps.append(("KPI: Last 4 Weeks (L4W)", kpi_update(
        [("LW4_AVG_STK_Q","AVG_STK_Q"),("LW4_AVG_STK_V","AVG_STK_V"),("LW4_AVG_SALE_Q","AVG_SALE_Q"),
         ("LW4_AVG_SALE_V","AVG_SALE_V"),("LW4_AVG_GM_V","AVG_GM_V"),("LW4_GM_PCT","GM_PCT")], "L4W", WKCAL)))

    steps.append(("KPI: Season Till Week (SSN)", kpi_update(
        [("STW_AVG_STK_Q","AVG_STK_Q"),("STW_AVG_STK_V","AVG_STK_V"),("STW_AVG_SALE_Q","AVG_SALE_Q"),
         ("STW_AVG_SALE_V","AVG_SALE_V"),("STW_AVG_GM_V","AVG_GM_V"),("STW_GM_PCT","GM_PCT")], "SSN", WK)))

    steps.append(("KPI: Last Year Season (LYSP_SSN_AVG_WK)", kpi_update(
        [("LY_SSN_AVG_STK_Q","AVG_STK_Q"),("LY_SSN_AVG_STK_V","AVG_STK_V"),("LY_SSN_AVG_SALE_Q","AVG_SALE_Q"),
         ("LY_SSN_AVG_SALE_V","AVG_SALE_V"),("LY_SSN_AVG_GM_V","AVG_GM_V"),("LY_SSN_GM_PCT","GM_PCT")], "LYSP_SSN_AVG_WK", WK)))

    steps.append(("KPI: LYSP Month", kpi_update(
        [("LYSP_MONTH_AVG_STK_Q","AVG_STK_Q"),("LYSP_MONTH_AVG_STK_V","AVG_STK_V"),("LYSP_MONTH_AVG_SALE_Q","AVG_SALE_Q"),
         ("LYSP_MONTH_AVG_SALE_V","AVG_SALE_V"),("LYSP_MONTH_AVG_GM_V","AVG_GM_V"),("LYSP_MONTH_GM_PCT","GM_PCT")], "LYSP_MONTH", WK)))

    steps.append(("KPI: LYSP WK", kpi_update(
        [("LYSP_WK_AVG_STK_Q","AVG_STK_Q"),("LYSP_WK_AVG_STK_V","AVG_STK_V"),("LYSP_WK_AVG_SALE_Q","AVG_SALE_Q"),
         ("LYSP_WK_AVG_SALE_V","AVG_SALE_V"),("LYSP_WK_AVG_GM_V","AVG_GM_V"),("LYSP_WK_GM_PCT","GM_PCT")], "LYSP_WK", WK)))

    # LYSP SSN AVG WK — pass-through KPI (display/report only; no fixture/model math).
    # GM_PCT = IFERROR(GM_V/SALE_V,0), computed inside kpi_update's inner aggregate.
    steps.append(("KPI: LYSP SSN AVG WK (pass-through)", kpi_update(
        [("LYSP_SSN_AVG_WK_SALE_Q","AVG_SALE_Q"),("LYSP_SSN_AVG_WK_SALE_V","AVG_SALE_V"),
         ("LYSP_SSN_AVG_WK_GM_V","AVG_GM_V"),("LYSP_SSN_AVG_WK_GM_PCT","GM_PCT")], "LYSP_SSN_AVG_WK", WK)))

    # REV LYSP AVG WK SALE-Q — margin-protected revised qty (display/report only):
    #   MAX(IF(GM%>=30%, SALE_Q, SALE_Q*MAX(30%, IFERROR(SALE_V/((SALE_V-GM_V)/(1-30%)),0))), 0)
    steps.append(("REV LYSP AVG WK SALE-Q", f"""
        UPDATE {TARGET} SET
            REV_LYSP_AVG_WK_SALE_Q = CAST(GREATEST(
                CASE WHEN LYSP_SSN_AVG_WK_GM_PCT >= 0.30
                     THEN LYSP_SSN_AVG_WK_SALE_Q
                     ELSE LYSP_SSN_AVG_WK_SALE_Q * GREATEST(0.30,
                            ISNULL(LYSP_SSN_AVG_WK_SALE_V /
                                   NULLIF((LYSP_SSN_AVG_WK_SALE_V - LYSP_SSN_AVG_WK_GM_V)/(1-0.30),0),0))
                END, 0) AS decimal(18,4))
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── ST / ST-MAJ-CAT YTD avg-week block (mirror of auto_gandola_fast) ───────
    # 1) raw pass-through + GM_PCT for the 4 YTD KPI tags
    for p in ["ST_YTD_AVG_WK_LY", "ST_YTD_AVG_WK_CY", "ST_MAJ_YTD_AVG_WK_LY", "ST_MAJ_YTD_AVG_WK_CY"]:
        steps.append((f"KPI: {p} (pass-through)", kpi_update(
            [(f"{p}_SALE_Q","AVG_SALE_Q"),(f"{p}_SALE_V","AVG_SALE_V"),
             (f"{p}_GM_V","AVG_GM_V"),(f"{p}_GM_PCT","GM_PCT")], p, WK)))

    def _rev(p):  # margin-protected revised qty (same formula as REV_LYSP)
        return (f"CAST(GREATEST(CASE WHEN {p}_GM_PCT >= 0.30 THEN {p}_SALE_Q "
                f"ELSE {p}_SALE_Q * GREATEST(0.30, ISNULL({p}_SALE_V / "
                f"NULLIF(({p}_SALE_V - {p}_GM_V)/(1-0.30),0),0)) END, 0) AS decimal(18,4))")

    # 2) REV qty for each YTD family
    steps.append(("REV YTD avg-week SALE-Q", f"""
        UPDATE {TARGET} SET
            REV_ST_YTD_AVG_WK_LY_SALE_Q     = {_rev('ST_YTD_AVG_WK_LY')},
            REV_ST_YTD_AVG_WK_CY_SALE_Q     = {_rev('ST_YTD_AVG_WK_CY')},
            REV_ST_MAJ_YTD_AVG_WK_LY_SALE_Q = {_rev('ST_MAJ_YTD_AVG_WK_LY')},
            REV_ST_MAJ_YTD_AVG_WK_CY_SALE_Q = {_rev('ST_MAJ_YTD_AVG_WK_CY')}
        WHERE FY_WEEK={WK} AND FY_YEAR={FY}
    """))

    # 3) growth%: maj-cat from RAW SALE_Q (CY/LY-1); store from the REV qtys (CY/LY-1)
    steps.append(("YTD growth%", f"""
        UPDATE {TARGET} SET
            ST_MAJ_YTD_AVG_WK_GR_PCT = CAST(ISNULL(ST_MAJ_YTD_AVG_WK_CY_SALE_Q/NULLIF(ST_MAJ_YTD_AVG_WK_LY_SALE_Q,0)-1,0) AS decimal(18,4)),
            ST_YTD_AVG_WK_GR_PCT     = CAST(ISNULL(REV_ST_YTD_AVG_WK_CY_SALE_Q/NULLIF(REV_ST_YTD_AVG_WK_LY_SALE_Q,0)-1,0) AS decimal(18,4))
        WHERE FY_WEEK={WK} AND FY_YEAR={FY}
    """))

    # 4) REV LYSP projected by store / maj-cat growth (capped 300%) + the 80% floor
    steps.append(("REV BASE-ON growth / MIN LYSP", f"""
        UPDATE {TARGET} SET
            REV_SALE_Q_BASE_ON_ST_GR      = CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)),
            REV_SALE_Q_BASE_ON_ST_MAJ_CAT = CAST(ISNULL(REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + ISNULL(ST_MAJ_YTD_AVG_WK_GR_PCT,0) * 0.70),0) AS decimal(18,4)),
            MIN_LYSP_WK_AVG_SALE_Q        = CAST(GREATEST(ISNULL(REV_LYSP_AVG_WK_SALE_Q,0) * 0.80, 0) AS decimal(18,4))
        WHERE FY_WEEK={WK} AND FY_YEAR={FY}
    """))

    # NEW/UPC stores: the two REV…BASE-ON qtys + the 80% MIN LYSP floor take the REFERENCE
    # store's value as-is (same MAJ_CAT). Runs after the base-on compute (so R has its values) and before FINAL.
    steps.append(("REV BASE-ON: NEW/UPC ref-store override", f"""
        UPDATE T SET
            REV_SALE_Q_BASE_ON_ST_GR      = ISNULL(R.REV_SALE_Q_BASE_ON_ST_GR,0),
            REV_SALE_Q_BASE_ON_ST_MAJ_CAT = ISNULL(R.REV_SALE_Q_BASE_ON_ST_MAJ_CAT,0),
            MIN_LYSP_WK_AVG_SALE_Q        = ISNULL(R.MIN_LYSP_WK_AVG_SALE_Q,0)
        FROM {TARGET} T
        INNER JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD AND SM.STATUS IN ('NEW','UPC')
        LEFT JOIN {TARGET} R WITH (NOLOCK) ON R.ST_CD = SM.REF_ST_CD
            AND R.FY_WEEK = T.FY_WEEK AND R.FY_YEAR = T.FY_YEAR AND R.MAJ_CAT = T.MAJ_CAT
        WHERE T.FY_WEEK={WK} AND T.FY_YEAR={FY}
    """))

    # ── Base fix = stock qty / density ────────────────────────────────────────
    steps.append(("Base fix (stock/density)", f"""
        UPDATE {TARGET} SET
            LW_STK_BASE_FIX        = ISNULL(LW_AVG_STK_Q        / NULLIF(DENSITY,0), 0),
            LW4_STK_BASE_FIX       = ISNULL(LW4_AVG_STK_Q       / NULLIF(DENSITY,0), 0),
            STW_STK_BASE_FIX       = ISNULL(STW_AVG_STK_Q       / NULLIF(DENSITY,0), 0),
            LY_SSN_STK_BASE_FIX    = ISNULL(LY_SSN_AVG_STK_Q    / NULLIF(DENSITY,0), 0),
            LYSP_MONTH_STK_BASE_FIX = ISNULL(LYSP_MONTH_AVG_STK_Q / NULLIF(DENSITY,0), 0),
            LYSP_WK_STK_BASE_FIX     = ISNULL(LYSP_WK_AVG_STK_Q     / NULLIF(DENSITY,0), 0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Area = base fix * APF ─────────────────────────────────────────────────
    steps.append(("Area (basefix*APF)", f"""
        UPDATE {TARGET} SET
            LW_AREA         = LW_STK_BASE_FIX         * APF,
            LW4_AREA        = LW4_STK_BASE_FIX        * APF,
            STW_AREA        = STW_STK_BASE_FIX        * APF,
            LY_SSN_AREA     = LY_SSN_STK_BASE_FIX     * APF,
            LYSP_MONTH_AREA = LYSP_MONTH_STK_BASE_FIX * APF,
            LYSP_WK_AREA      = LYSP_WK_STK_BASE_FIX      * APF
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Category GP PSF = GM value / area ─────────────────────────────────────
    steps.append(("Category GP PSF", f"""
        UPDATE {TARGET} SET
            LW_ST_MAJ_CAT_GP_PSF        = LW_AVG_GM_V        / NULLIF(LW_AREA,0),
            LW4_ST_MAJ_CAT_GP_PSF       = LW4_AVG_GM_V       / NULLIF(LW4_AREA,0),
            STW_ST_MAJ_CAT_GP_PSF       = STW_AVG_GM_V       / NULLIF(STW_AREA,0),
            LY_SSN_ST_MAJ_CAT_GP_PSF    = LY_SSN_AVG_GM_V    / NULLIF(LY_SSN_AREA,0),
            LYSP_MONTH_ST_MAJ_CAT_GP_PSF = LYSP_MONTH_AVG_GM_V / NULLIF(LYSP_MONTH_AREA,0),
            LYSP_WK_ST_MAJ_CAT_GP_PSF     = LYSP_WK_AVG_GM_V     / NULLIF(LYSP_WK_AREA,0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Store-floor GP PSF (note: LY_SSN deliberately copies LW, as in the proc)
    steps.append(("Store-floor GP PSF", f"""
        UPDATE T SET
            LW_ST_FLR_GP_PSF        = X.LW_ST_FLR_GP_PSF,
            LW4_ST_FLR_GP_PSF       = X.LW4_ST_FLR_GP_PSF,
            STW_ST_FLR_GP_PSF       = X.STW_ST_FLR_GP_PSF,
            LY_SSN_ST_FLR_GP_PSF    = X.LW_ST_FLR_GP_PSF,
            LYSP_MONTH_ST_FLR_GP_PSF = X.LYSP_MONTH_ST_FLR_GP_PSF,
            LYSP_WK_ST_FLR_GP_PSF     = X.LYSP_WK_ST_FLR_GP_PSF
        FROM {TARGET} T
        INNER JOIN (
            SELECT A.ST_CD, FLR, A.FY_WEEK, A.FY_YEAR,
                SUM(LW_AVG_GM_V)         / NULLIF(SUM(LW_AREA),0)         AS LW_ST_FLR_GP_PSF,
                SUM(LW4_AVG_GM_V)        / NULLIF(SUM(LW4_AREA),0)        AS LW4_ST_FLR_GP_PSF,
                SUM(STW_AVG_GM_V)        / NULLIF(SUM(STW_AREA),0)        AS STW_ST_FLR_GP_PSF,
                SUM(LY_SSN_AVG_GM_V)     / NULLIF(SUM(LY_SSN_AREA),0)     AS LY_SSN_ST_FLR_GP_PSF,
                SUM(LYSP_MONTH_AVG_GM_V) / NULLIF(SUM(LYSP_MONTH_AREA),0) AS LYSP_MONTH_ST_FLR_GP_PSF,
                SUM(LYSP_WK_AVG_GM_V)      / NULLIF(SUM(LYSP_WK_AREA),0)      AS LYSP_WK_ST_FLR_GP_PSF
            FROM {TARGET} A
            WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
            GROUP BY A.ST_CD, A.FLR, A.FY_WEEK, A.FY_YEAR
        ) X ON T.ST_CD = X.ST_CD AND T.FLR = X.FLR AND T.FY_WEEK = X.FY_WEEK AND T.FY_YEAR = X.FY_YEAR
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── Achievement % = category GP PSF / floor GP PSF ────────────────────────
    steps.append(("Achievement %", f"""
        UPDATE {TARGET} SET
            LW_ST_FLR_ACH_PCT        = LW_ST_MAJ_CAT_GP_PSF        / NULLIF(LW_ST_FLR_GP_PSF,0),
            LW4_ST_FLR_ACH_PCT       = LW4_ST_MAJ_CAT_GP_PSF       / NULLIF(LW4_ST_FLR_GP_PSF,0),
            STW_ST_FLR_ACH_PCT       = STW_ST_MAJ_CAT_GP_PSF       / NULLIF(STW_ST_FLR_GP_PSF,0),
            LY_SSN_ST_FLR_ACH_PCT    = LY_SSN_ST_MAJ_CAT_GP_PSF    / NULLIF(LY_SSN_ST_FLR_GP_PSF,0),
            LYSP_MONTH_ST_FLR_ACH_PCT = LYSP_MONTH_ST_MAJ_CAT_GP_PSF / NULLIF(LYSP_MONTH_ST_FLR_GP_PSF,0),
            LYSP_WK_ST_FLR_ACH_PCT     = LYSP_WK_ST_MAJ_CAT_GP_PSF     / NULLIF(LYSP_WK_ST_FLR_GP_PSF,0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Revised fixture = base fix * achievement % ────────────────────────────
    steps.append(("Revised fixture", f"""
        UPDATE {TARGET} SET
            LW_F_ST_FIX         = LW_STK_BASE_FIX         * LW_ST_FLR_ACH_PCT,
            LW4_F_ST_FIX        = LW4_STK_BASE_FIX        * LW4_ST_FLR_ACH_PCT,
            STW_F_ST_FIX        = STW_STK_BASE_FIX        * STW_ST_FLR_ACH_PCT,
            LY_SSN_F_ST_FIX     = LY_SSN_STK_BASE_FIX     * LY_SSN_ST_FLR_ACH_PCT,
            LYSP_MONTH_F_ST_FIX = LYSP_MONTH_STK_BASE_FIX * LYSP_MONTH_ST_FLR_ACH_PCT,
            LYSP_WK_F_ST_FIX      = LYSP_WK_STK_BASE_FIX      * LYSP_WK_ST_FLR_ACH_PCT
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── National-model share + tiered rounding -> ST_MODEL_WITH_ROUNDOFF ───────
    steps.append(("National-model share + rounding", f"""
        ;WITH CTE AS (
            SELECT *,
                SUM(NAT_MODEL) OVER(PARTITION BY ST_CD, FLR) AS TOTAL_NAT_MODEL,
                ISNULL(ROUND(
                    CASE
                        WHEN ((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX) < 0.25
                            THEN ROUND(((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)/NULLIF(NAT_MIN,0),0)*NAT_MIN
                        WHEN ((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX) <= 0.25
                            THEN ROUND(((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)/0.125,0)*0.125
                        WHEN ((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX) <= 0.5
                            THEN ROUND(((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)/0.25,0)*0.25
                        WHEN ((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX) <= 3
                            THEN ROUND(((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)/0.5,0)*0.5
                        WHEN ((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX) <= 10
                            THEN ROUND(((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)/1,0)*1
                        ELSE FLOOR((CAST(NAT_MODEL AS FLOAT)/NULLIF(SUM(NAT_MODEL) OVER(PARTITION BY ST_CD,FLR),0))*ST_FLR_FIX)
                    END
                ,3),0) AS ST_MODEL_WITH_ROUNDOFF_cal
            FROM {TARGET}
            WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
        )
        UPDATE T SET
            T.INI_ST_MODEL_FIX = ISNULL((CAST(CTE.NAT_MODEL AS FLOAT)/NULLIF(CTE.TOTAL_NAT_MODEL,0))*CTE.ST_FLR_FIX,0),
            T.ST_MODEL_WITH_ROUNDOFF = CTE.ST_MODEL_WITH_ROUNDOFF_cal
        FROM {TARGET} T
        JOIN CTE ON T.ST_CD=CTE.ST_CD AND T.MAJ_CAT=CTE.MAJ_CAT AND T.FY_WEEK=CTE.FY_WEEK AND T.FY_YEAR=CTE.FY_YEAR
        WHERE CTE.FY_WEEK = {WK} AND CTE.FY_YEAR = {FY}
    """))

    # ── Final store model fix = clamp(NAT_MIN, NAT_MAX, roundoff) ─────────────
    steps.append(("Final store model fix", f"""
        UPDATE T SET FINAL_ST_MODEL_FIX =
            CASE WHEN NAT_MODEL > 0 AND FLR <> 'NA'
                THEN GREATEST(NAT_MIN, LEAST(NAT_MAX, ST_MODEL_WITH_ROUNDOFF))
                ELSE 0 END
        FROM {TARGET} T
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── MAX_FIX = greatest(ref fix * its weightage), ref-store aware ──────────
    steps.append(("Max fixture (weighted)", f"""
        UPDATE T SET MAX_FIX = GREATEST(
            ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),
            ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),
            ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),
            ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),
            ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),
            ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0)
        )
        FROM {TARGET} T WITH (NOLOCK)
        LEFT JOIN WK_WISE_WEIGHTAGE_REF W WITH (NOLOCK)
            ON T.FY_WEEK = W.WEEK
           AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]
        INNER JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
        LEFT JOIN {TARGET} R WITH (NOLOCK)
            ON R.ST_CD = CASE WHEN SM.STATUS IN ('NEW') THEN SM.REF_ST_CD WHEN SM.STATUS = 'UPC' THEN REF_ST_CD ELSE T.ST_CD END
           AND R.FY_WEEK = T.FY_WEEK AND R.FY_YEAR = T.FY_YEAR AND R.MAJ_CAT = T.MAJ_CAT
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── MIN_FIX = greatest(NAT_MIN, final model fix * WK_WISE_WEIGHTAGE_REF [NAT MODEL] weight) ───
    # Weight now per-week from WK_WISE_WEIGHTAGE_REF (was static NAT_MODEL_MASTER REF_WGT_PCT). No
    # fallback: {FY} is the long FY literal, converted to the short form the ref table stores via CONCAT.
    steps.append(("Min fixture", f"""
        UPDATE {TARGET} SET MIN_FIX = ISNULL(
            CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN
                GREATEST(NAT_MIN,
                    LEAST(FINAL_ST_MODEL_FIX * (SELECT MAX([NAT MODEL]) FROM WK_WISE_WEIGHTAGE_REF
                        WHERE [WEEK] = {WK} AND [FISCAL YEAR] = CONCAT(LEFT({FY},4),'-',RIGHT({FY},2)))))
            END, 0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Store-floor balance ───────────────────────────────────────────────────
    steps.append(("Store-floor balance", f"""
        UPDATE T SET
            ST_FLR_BAL = CASE WHEN T.FLR='NA' THEN 0 ELSE ISNULL(T.ST_FLR_FIX,0) - ISNULL(X.ST_FLR_MIN_FIX,0) END
        FROM {TARGET} T
        INNER JOIN (
            SELECT A.ST_CD, ISNULL(A.FLR,'NA') AS FLR, A.FY_WEEK, A.FY_YEAR, ISNULL(SUM(A.MIN_FIX),0) AS ST_FLR_MIN_FIX
            FROM {TARGET} A
            WHERE A.FY_WEEK = {WK} AND A.FY_YEAR = {FY}
            GROUP BY A.ST_CD, ISNULL(A.FLR,'NA'), A.FY_WEEK, A.FY_YEAR
        ) X ON T.ST_CD=X.ST_CD AND ISNULL(T.FLR,'NA')=X.FLR AND T.FY_WEEK=X.FY_WEEK AND T.FY_YEAR=X.FY_YEAR
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── Balance fixture = max - min (>=0) ─────────────────────────────────────
    steps.append(("Balance fixture", f"""
        UPDATE {TARGET} SET BAL_FIX = ISNULL(
            CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN CASE WHEN (MAX_FIX-MIN_FIX) < 0 THEN 0 ELSE (MAX_FIX-MIN_FIX) END END, 0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Store remaining balance fixture (distribute floor balance by BAL_FIX) ─
    steps.append(("Store remaining balance fixture", f"""
        UPDATE T SET
            ST_RMN_BAL_FIX = ISNULL((T.BAL_FIX / NULLIF(X.ST_FLR_BAL_FIX,0)) * T.ST_FLR_BAL, 0)
        FROM {TARGET} T
        INNER JOIN (
            SELECT A.ST_CD, ISNULL(A.FLR,'NA') AS FLR, A.FY_WEEK, A.FY_YEAR, SUM(A.BAL_FIX) AS ST_FLR_BAL_FIX
            FROM {TARGET} A
            WHERE A.FY_WEEK = {WK} AND A.FY_YEAR = {FY}
            GROUP BY A.ST_CD, A.FLR, A.FY_WEEK, A.FY_YEAR
        ) X ON T.ST_CD=X.ST_CD AND ISNULL(T.FLR,'NA')=X.FLR AND T.FY_WEEK=X.FY_WEEK AND T.FY_YEAR=X.FY_YEAR
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── INI_FINAL_FIX = least(min + remaining, NAT_MAX) ───────────────────────
    steps.append(("Initial final fix", f"""
        UPDATE {TARGET} SET INI_FINAL_FIX =
            CASE WHEN FINAL_ST_MODEL_FIX > 0 THEN LEAST(MIN_FIX + ST_RMN_BAL_FIX, NAT_MAX) ELSE 0 END
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── REV_MAX (segment / large-store cap) ──────────────────────────────────
    steps.append(("Rev max", f"""
        UPDATE {TARGET} SET REV_MAX =
            CASE WHEN SEG='GM' THEN NAT_MAX WHEN ST_AREA_SQ_FT > 13500 THEN NAT_MAX*1.35 ELSE NAT_MAX END
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Final fix round-off (tiered) ──────────────────────────────────────────
    steps.append(("Final fix round-off", f"""
        ;WITH CTE AS (
            SELECT *,
                ISNULL(
                    CASE
                        WHEN INI_FINAL_FIX < 0.125 THEN ROUND(INI_FINAL_FIX/NULLIF(NAT_MIN,0),0)*NAT_MIN
                        WHEN INI_FINAL_FIX < 0.25  THEN ROUND(INI_FINAL_FIX/0.125,0)*0.125
                        WHEN INI_FINAL_FIX < 0.5   THEN ROUND(INI_FINAL_FIX/0.25,0)*0.25
                        WHEN INI_FINAL_FIX < 3     THEN ROUND(INI_FINAL_FIX/0.5,0)*0.5
                        ELSE                            ROUND(INI_FINAL_FIX/1,0)*1
                    END, 0) AS FINAL_FIX_ROUND_CAL
            FROM {TARGET}
            WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
        )
        UPDATE T SET FINAL_FIX_ROUNDOFF = CTE.FINAL_FIX_ROUND_CAL
        FROM {TARGET} T
        JOIN CTE ON T.ST_CD=CTE.ST_CD AND T.MAJ_CAT=CTE.MAJ_CAT AND T.FY_WEEK=CTE.FY_WEEK AND T.FY_YEAR=CTE.FY_YEAR
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── Display stock = final fix * density ───────────────────────────────────
    steps.append(("Display stock", f"""
        UPDATE {TARGET} SET DISPLAY_STK = FINAL_FIX_ROUNDOFF * DENSITY
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── STR per reference = stock value / cost of sales ──────────────────────
    for col_str, stk, sale, gm in [
        ("LW_STR","LW_AVG_STK_V","LW_AVG_SALE_V","LW_AVG_GM_V"),
        ("LW4_STR","LW4_AVG_STK_V","LW4_AVG_SALE_V","LW4_AVG_GM_V"),
        ("STW_STR","STW_AVG_STK_V","STW_AVG_SALE_V","STW_AVG_GM_V"),
        ("LY_SSN_STR","LY_SSN_AVG_STK_V","LY_SSN_AVG_SALE_V","LY_SSN_AVG_GM_V"),
        ("LYSP_MONTH_STR","LYSP_MONTH_AVG_STK_V","LYSP_MONTH_AVG_SALE_V","LYSP_MONTH_AVG_GM_V"),
        ("LYSP_WK_STR","LYSP_WK_AVG_STK_V","LYSP_WK_AVG_SALE_V","LYSP_WK_AVG_GM_V"),
    ]:
        steps.append((f"STR: {col_str}", f"""
            UPDATE {TARGET} SET {col_str} = ISNULL(
                (ISNULL({stk},0) / NULLIF(CASE WHEN ({sale}-{gm}) > 0 THEN ({sale}-{gm}) ELSE 0 END, 0)), 0)
            WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
        """))

    # ── Final store-floor balance (after round-off) ──────────────────────────
    steps.append(("Final store-floor balance", f"""
        UPDATE T SET
            FINAL_ST_FLR_BAL = CASE WHEN T.FLR='NA' THEN ISNULL(T.ST_FLR_FIX,0) - ISNULL(X.ST_FLR_FINAL_FIX_ROUNDOFF,0) END
        FROM {TARGET} T
        INNER JOIN (
            SELECT A.ST_CD, ISNULL(A.FLR,'NA') AS FLR, A.FY_WEEK, A.FY_YEAR, ISNULL(SUM(A.FINAL_FIX_ROUNDOFF),0) AS ST_FLR_FINAL_FIX_ROUNDOFF
            FROM {TARGET} A
            WHERE A.FY_WEEK = {WK} AND A.FY_YEAR = {FY}
            GROUP BY A.ST_CD, ISNULL(A.FLR,'NA'), A.FY_WEEK, A.FY_YEAR
        ) X ON T.ST_CD=X.ST_CD AND ISNULL(T.FLR,'NA')=X.FLR AND T.FY_WEEK=X.FY_WEEK AND T.FY_YEAR=X.FY_YEAR
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── REF_REMARKS = which reference drove the MAX_FIX ───────────────────────
    steps.append(("Ref remarks", f"""
        UPDATE T SET REF_REMARKS =
            CASE WHEN T.ST_MODEL_WITH_ROUNDOFF > 0 THEN
                CASE GREATEST(
                        ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0),
                        ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0),
                        ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0),
                        ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0),
                        ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0),
                        ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0),0)
                     )
                    WHEN ISNULL(ISNULL(R.LW_F_ST_FIX,0)        * ISNULL(W.LW,0),0)         THEN 'LAST WEEK REF'
                    WHEN ISNULL(ISNULL(R.LW4_F_ST_FIX,0)       * ISNULL(W.[L-4WK AVG],0),0)      THEN 'LAST 4 WEEK REF'
                    WHEN ISNULL(ISNULL(R.STW_F_ST_FIX,0)       * ISNULL(W.[SSN-TL-WK AVG],0),0)  THEN 'SSN TILL WEEK REF'
                    WHEN ISNULL(ISNULL(R.LY_SSN_F_ST_FIX,0)    * ISNULL(W.[LYSP-SSN-WK-AVG],0),0) THEN 'LASTYEAR SSN REF'
                    WHEN ISNULL(ISNULL(R.FINAL_ST_MODEL_FIX,0) * ISNULL(W.[NAT MODEL],0),0) THEN 'ST MODEL REF'
                    WHEN ISNULL(ISNULL(R.LYSP_WK_F_ST_FIX,0)     * ISNULL(W.[LYSP WK],0),0)   THEN 'LYSP WK REF'
                    ELSE '' END
            ELSE '' END
        FROM {TARGET} T WITH (NOLOCK)
        LEFT JOIN WK_WISE_WEIGHTAGE_REF W WITH (NOLOCK)
            ON T.FY_WEEK = W.[WEEK]
           AND CONCAT(LEFT(T.FY_YEAR,4),'-',RIGHT(T.FY_YEAR,2)) = W.[FISCAL YEAR]
        INNER JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
        LEFT JOIN {TARGET} R WITH (NOLOCK)
            ON R.ST_CD = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END
           AND R.FY_WEEK = T.FY_WEEK AND R.FY_YEAR = T.FY_YEAR AND R.MAJ_CAT = T.MAJ_CAT
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── MIN_STR = STR of the winning reference, floored at 10 (ST MODEL -> 45) ─
    steps.append(("Min STR", f"""
        UPDATE T SET MIN_STR = ISNULL(
            CASE WHEN T.DISPLAY_STK > 0 THEN
                CASE WHEN
                    CASE WHEN R.REF_REMARKS='LAST WEEK REF'     THEN R.LW_STR
                         WHEN R.REF_REMARKS='LAST 4 WEEK REF'   THEN R.LW4_STR
                         WHEN R.REF_REMARKS='SSN TILL WEEK REF' THEN R.STW_STR
                         WHEN R.REF_REMARKS='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                         WHEN R.REF_REMARKS='LYSP WK REF'       THEN R.LYSP_WK_STR
                         WHEN R.REF_REMARKS='ST MODEL REF'      THEN 45
                         ELSE 45 END < 10 THEN 10
                ELSE
                    CASE WHEN R.REF_REMARKS='LAST WEEK REF'     THEN R.LW_STR
                         WHEN R.REF_REMARKS='LAST 4 WEEK REF'   THEN R.LW4_STR
                         WHEN R.REF_REMARKS='SSN TILL WEEK REF' THEN R.STW_STR
                         WHEN R.REF_REMARKS='LASTYEAR SSN REF'  THEN R.LY_SSN_STR
                         WHEN R.REF_REMARKS='LYSP WK REF'       THEN R.LYSP_WK_STR
                         WHEN R.REF_REMARKS='ST MODEL REF'      THEN 45
                         ELSE 45 END
                END
            END, 0)
        FROM {TARGET} T WITH (NOLOCK)
        INNER JOIN ST_MASTER SM WITH (NOLOCK) ON T.ST_CD = SM.ST_CD
        LEFT JOIN {TARGET} R WITH (NOLOCK)
            ON R.ST_CD = CASE WHEN SM.STATUS IN ('NEW','UPC') THEN SM.REF_ST_CD ELSE T.ST_CD END
           AND R.FY_WEEK = T.FY_WEEK AND R.FY_YEAR = T.FY_YEAR AND R.MAJ_CAT = T.MAJ_CAT
        WHERE T.FY_WEEK = {WK} AND T.FY_YEAR = {FY}
    """))

    # ── Budget sale qty / day ────────────────────────────────────────────────
    steps.append(("Budget sale qty (weekly)", f"""
        UPDATE {TARGET} SET BGT_SALE_QTY = ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0) * 7
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))
    steps.append(("Sale qty per day", f"""
        UPDATE {TARGET} SET SALE_QTY_PD = ISNULL((DISPLAY_STK / NULLIF(MIN_STR,0)),0)
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # FINAL SALE-Q = MAX(SALE_QTY_PD, REV BASE ON ST GR%, REV BASE ON ST-MAJ-CAT, MIN LYSP WK AVG, 0)
    steps.append(("FINAL SALE-Q", f"""
        UPDATE {TARGET} SET FINAL_SALE_Q = CAST(GREATEST(ISNULL(SALE_QTY_PD,0),
            REV_SALE_Q_BASE_ON_ST_GR, REV_SALE_Q_BASE_ON_ST_MAJ_CAT, MIN_LYSP_WK_AVG_SALE_Q, 0) AS decimal(18,4))
        WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}
    """))

    # ── Auto-contribution = revised fix ÷ store-division total of that revised fix ──
    for p in ["LW", "LW4", "STW", "LY_SSN", "LYSP_MONTH", "LYSP_WK"]:
        steps.append((f"Auto-contribution: {p}", f"""
            UPDATE T SET {p}_AUTO_CONTRIBUTION_FIX = ISNULL(T.{p}_F_ST_FIX / NULLIF(X.S,0),0)
            FROM {TARGET} T
            INNER JOIN (
                SELECT ST_CD, DIV, SUM({p}_F_ST_FIX) AS S
                FROM {TARGET} WHERE FY_WEEK={WK} AND FY_YEAR={FY}
                GROUP BY ST_CD, DIV
            ) X ON T.ST_CD=X.ST_CD AND T.DIV=X.DIV
            WHERE T.FY_WEEK={WK} AND T.FY_YEAR={FY}
        """))

    # Reference revised fix = the winning reference's revised fix (per REF_REMARKS)
    steps.append(("Reference revised fix", f"""
        UPDATE {TARGET} SET REFERENCE_REVISED_FIX =
            CASE WHEN REF_REMARKS='LAST WEEK REF'     THEN LW_F_ST_FIX
                 WHEN REF_REMARKS='LAST 4 WEEK REF'   THEN LW4_F_ST_FIX
                 WHEN REF_REMARKS='SSN TILL WEEK REF' THEN STW_F_ST_FIX
                 WHEN REF_REMARKS='LASTYEAR SSN REF'  THEN LY_SSN_F_ST_FIX
                 WHEN REF_REMARKS='LYSP MONTH REF'    THEN LYSP_MONTH_F_ST_FIX
                 WHEN REF_REMARKS='LYSP WK REF'       THEN LYSP_WK_F_ST_FIX
                 WHEN REF_REMARKS='ST MODEL REF'      THEN FINAL_ST_MODEL_FIX
                 ELSE 0 END
        WHERE FY_WEEK={WK} AND FY_YEAR={FY}
    """))

    # Reference contribution = REFERENCE_REVISED_FIX ÷ store-division total
    steps.append(("Auto-contribution: REFERENCE", f"""
        UPDATE T SET REFERENCE_AUTO_CONTRIBUTION_FIX = ISNULL(T.REFERENCE_REVISED_FIX / NULLIF(X.S,0),0)
        FROM {TARGET} T
        INNER JOIN (
            SELECT ST_CD, DIV, SUM(REFERENCE_REVISED_FIX) AS S
            FROM {TARGET} WHERE FY_WEEK={WK} AND FY_YEAR={FY}
            GROUP BY ST_CD, DIV
        ) X ON T.ST_CD=X.ST_CD AND T.DIV=X.DIV
        WHERE T.FY_WEEK={WK} AND T.FY_YEAR={FY}
    """))

    return steps


# Inner-aggregate alias -> source column, shared by all 5 KPI blocks.
_KPI_AGG = [
    ("AVG_STK_Q", "AVG_STK_Q"),
    ("AVG_STK_V", "AVG_STK_V"),
    ("AVG_SALE_Q", "AVG_SAL_Q"),
    ("AVG_SALE_V", "AVG_SAL_V"),
    ("AVG_GM_V", "AVG_GM_V"),
]


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="AUTO GANDOLA — port of USP_UPDATE_AUTO_GANDOLA on DEMANFORCASTING")
    ap.add_argument("--week",    type=int, default=13,          help="@BASE_WEEK — target FY_WEEK")
    ap.add_argument("--fy",      type=str, default="2026-2027", help="@BASE_FY_YEAR — e.g. 2026-2027")
    ap.add_argument("--wk-cal",  type=int, default=13,          help="@BASE_WK_CAL — LW/L4W source week")
    ap.add_argument("--st-cd",   type=str, default="",          help="@ST_CD — single store, '' = all")
    ap.add_argument("--period",  type=str, default="FEB-JUN",   help="SPACE_PLAN_NAT_MODEL period (e.g. JUN, FEB-JUN)")
    ap.add_argument("--engine",  type=str, default="fast", choices=["fast", "steps"],
                    help="fast = single-pass set-based (default); steps = 33 sequential UPDATEs")
    ap.add_argument("--no-clear", action="store_true",          help="do NOT delete existing target rows first")
    ap.add_argument("--dry-run", action="store_true",           help="check connection + tables, then exit")
    args = ap.parse_args()

    cs = build_conn_str()
    logger.info("Target DB: %s / %s | FY=%s week=%s wk_cal=%s",
                os.getenv("DB_SERVER"), os.getenv("DB_DATABASE"), args.fy, args.week, args.wk_cal)

    if args.dry_run:
        with pyodbc.connect(cs, autocommit=True) as c:
            check_tables(c)
        logger.info("Dry-run OK — connection + tables verified. No changes made.")
        sys.exit(0)

    if args.engine == "fast":
        from .auto_gandola_fast import run_auto_gandola_fast as _run
    else:
        _run = run_auto_gandola
    _run(
        conn_str=cs,
        base_week=args.week,
        base_fy_year=args.fy,
        st_cd=args.st_cd,
        base_wk_cal=args.wk_cal,
        nat_model_period=args.period,
        clear_existing=not args.no_clear,
    )
