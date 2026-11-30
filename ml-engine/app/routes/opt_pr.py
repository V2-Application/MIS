"""
opt_pr.py — POST /compute/opt-pr-* (5 endpoints)
Port of saleplan.js POST /opt-pr-summary, /opt-pr-run, /opt-pr-export,
/opt-pr-export-raw, /opt-pr-save.

Zero algorithm changes — SQL is a verbatim copy of the JS constants.
Named @params are converted to ? positional style for pyodbc.
xlsb → xlsx (openpyxl; SheetJS not available in Python).
"""
import io
import json
import logging
import re
import time
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..db import get_connection

logger = logging.getLogger(__name__)
router = APIRouter()

# ── Algorithm config constants (from optPrConfig.js) ──────────────────────────
_GRT_CONS_PCT_DEFAULT = 25    # fallback when OPT_PR_GRT_CONS_PCT has no row
_DISP_CONS_PCT        = 1.0   # display consumption % (no lookup table yet)

# ── Request model ─────────────────────────────────────────────────────────────
class OptPrRequest(BaseModel):
    month_year: Optional[str] = None
    st_cd:      Optional[str] = None
    maj_cat:    Optional[str] = None
    rng_seg:    Optional[str] = None
    rdc_cd:     Optional[str] = None
    page:       Optional[int] = 1
    limit:      Optional[int] = 100
    saved_by:   Optional[str] = 'system'


# ── Shared helpers ─────────────────────────────────────────────────────────────

def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


def _filter_vals(req: OptPrRequest):
    """Return (month_year, st_cd, maj_cat, rng_seg, rdc_cd) — None when not set."""
    return (
        req.month_year.strip() or None if req.month_year else None,
        req.st_cd.strip()      or None if req.st_cd      else None,
        req.maj_cat.strip()    or None if req.maj_cat     else None,
        req.rng_seg.strip()    or None if req.rng_seg     else None,
        req.rdc_cd.strip()     or None if req.rdc_cd      else None,
    )


def _to_positional(sql: str, param_dict: dict):
    """
    Replace every @param_name with ? (pyodbc positional style).
    Returns (converted_sql, values_list) where values_list has one entry
    per occurrence of any @param_name in the SQL — in left-to-right order.
    """
    values = []

    def _repl(m):
        name = m.group(1)
        values.append(param_dict.get(name))
        return '?'

    converted = re.sub(r'@(\w+)', _repl, sql)
    return converted, values


def _opt_pr_tables_ready(conn) -> bool:
    cursor = conn.cursor()
    cursor.execute("""
        SELECT COUNT(*) FROM sys.tables
        WHERE schema_id = SCHEMA_ID('dbo')
          AND name IN ('OPT_PR_STORE_MONTH_DISP','OPT_PR_STORE_MONTH_SALE',
                       'OPT_PR_ST_STK','OPT_PR_GRT_CONS_PCT','OPT_PR_DC_GRT_STK')
    """)
    cnt = cursor.fetchone()[0]
    cursor.close()
    return cnt == 5


# ── One-time setup helpers (idempotent CREATE IF NOT EXISTS) ──────────────────

def _ensure_acc_density_table(conn):
    cursor = conn.cursor()
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_ACC_DENSITY' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.OPT_PR_ACC_DENSITY (
                ST_CD      NVARCHAR(20)   NOT NULL,
                ST_NM      NVARCHAR(200)  NULL,
                MAJ_CAT    NVARCHAR(100)  NOT NULL,
                OPT_DISP_Q DECIMAL(18,2)  NULL,
                CREATED_AT DATETIME       DEFAULT GETDATE(),
                UPDATED_AT DATETIME       DEFAULT GETDATE(),
                CONSTRAINT PK_OPT_PR_ACC_DENSITY PRIMARY KEY (ST_CD, MAJ_CAT)
            )
        """)
        conn.commit()
    except Exception:
        pass
    cursor.close()


def _ensure_opt_pr_new_lookup_tables(conn):
    cursor = conn.cursor()
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_DC_GRT_MONTHLY' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.OPT_PR_DC_GRT_MONTHLY (
                ID         INT IDENTITY(1,1) PRIMARY KEY,
                GRT_CD     NVARCHAR(20)   NOT NULL,
                MAJ_CAT    NVARCHAR(100)  NOT NULL,
                RNG_SEG    NVARCHAR(50)   NOT NULL,
                MONTH_YEAR NVARCHAR(20)   NOT NULL,
                DC_STK_Q   DECIMAL(18,4)  NULL,
                GRT_STK_Q  DECIMAL(18,4)  NULL,
                UPDATED_AT DATETIME       NOT NULL DEFAULT GETDATE(),
                CONSTRAINT UQ_OPT_PR_DC_GRT_MONTHLY UNIQUE (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
            )
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_DCMON_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_DC_GRT_MONTHLY'))
            CREATE INDEX IX_OPTPR_DCMON_KEY ON dbo.OPT_PR_DC_GRT_MONTHLY (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) INCLUDE (DC_STK_Q, GRT_STK_Q)
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_DISP_CONS_PCT' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.OPT_PR_DISP_CONS_PCT (
                ID            INT IDENTITY(1,1) PRIMARY KEY,
                GRT_CD        NVARCHAR(20)   NOT NULL,
                MAJ_CAT       NVARCHAR(100)  NOT NULL,
                RNG_SEG       NVARCHAR(50)   NOT NULL,
                MONTH_YEAR    NVARCHAR(20)   NOT NULL,
                DISP_CONS_PCT FLOAT          NOT NULL DEFAULT 1.0,
                UPDATED_AT    DATETIME       NOT NULL DEFAULT GETDATE(),
                CONSTRAINT UQ_OPT_PR_DISP_CONS_PCT UNIQUE (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
            )
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_DCP_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_DISP_CONS_PCT'))
            CREATE INDEX IX_OPTPR_DCP_KEY ON dbo.OPT_PR_DISP_CONS_PCT (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) INCLUDE (DISP_CONS_PCT)
        """)
        conn.commit()
    except Exception:
        pass
    cursor.close()


def _ensure_opt_pr_indexes(conn):
    idx_sql = """
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_DISP_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP'))
          CREATE INDEX IX_OPTPR_DISP_KEY ON dbo.OPT_PR_STORE_MONTH_DISP (ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR) INCLUDE (DISP_VALUE, RDC_CD);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_SALE_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE'))
          CREATE INDEX IX_OPTPR_SALE_KEY ON dbo.OPT_PR_STORE_MONTH_SALE (ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR) INCLUDE (SALE_QTY, RDC_CD);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_DISP_MONTH' AND object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP'))
          CREATE INDEX IX_OPTPR_DISP_MONTH ON dbo.OPT_PR_STORE_MONTH_DISP (MONTH_YEAR, ST_CD, MAJCAT, RNG_SEG) INCLUDE (DISP_VALUE, RDC_CD);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_SALE_MONTH' AND object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE'))
          CREATE INDEX IX_OPTPR_SALE_MONTH ON dbo.OPT_PR_STORE_MONTH_SALE (MONTH_YEAR, ST_CD, MAJCAT, RNG_SEG) INCLUDE (SALE_QTY, RDC_CD);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_STK_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_ST_STK'))
          CREATE INDEX IX_OPTPR_STK_KEY ON dbo.OPT_PR_ST_STK (ST_CD, MAJ_CAT, RNG_SEG) INCLUDE (STK_Q);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_GRT_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_GRT_CONS_PCT'))
          CREATE INDEX IX_OPTPR_GRT_KEY ON dbo.OPT_PR_GRT_CONS_PCT (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) INCLUDE (CONS_PCT);
        IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPTPR_DC_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_DC_GRT_STK'))
          CREATE INDEX IX_OPTPR_DC_KEY ON dbo.OPT_PR_DC_GRT_STK (GRT_CD, MAJ_CAT, RNG_SEG) INCLUDE (DC_STK_Q, GRT_STK_Q);
    """
    cursor = conn.cursor()
    try:
        # pyodbc requires semicolon-separated statements to be executed one by one
        for stmt in [s.strip() for s in idx_sql.split(';') if s.strip()]:
            try:
                cursor.execute(stmt)
                conn.commit()
            except Exception:
                pass
    except Exception:
        pass
    cursor.close()


def _ensure_opt_pr_rdc_grt_map(conn):
    cursor = conn.cursor()
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_RDC_GRT_MAP' AND schema_id=SCHEMA_ID('dbo'))
              CREATE TABLE dbo.OPT_PR_RDC_GRT_MAP (
                RDC_CD NVARCHAR(20) NOT NULL,
                GRT_CD NVARCHAR(20) NOT NULL,
                CONSTRAINT PK_OPT_PR_RDC_GRT_MAP PRIMARY KEY (RDC_CD)
              )
        """)
        conn.commit()
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM dbo.OPT_PR_RDC_GRT_MAP WHERE RDC_CD='DH24')
              INSERT INTO dbo.OPT_PR_RDC_GRT_MAP (RDC_CD, GRT_CD) VALUES ('DH24','FRKH')
        """)
        conn.commit()
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM dbo.OPT_PR_RDC_GRT_MAP WHERE RDC_CD='DW01')
              INSERT INTO dbo.OPT_PR_RDC_GRT_MAP (RDC_CD, GRT_CD) VALUES ('DW01','KOL')
        """)
        conn.commit()
    except Exception:
        pass
    cursor.close()


def _ensure_opt_pr_result_tables(conn):
    cursor = conn.cursor()
    # Drop if DISP_CONS_PCT column is missing (schema upgrade)
    try:
        cursor.execute("""
            IF OBJECT_ID('dbo.OPT_PR_RESULT','U') IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_RESULT') AND name='DISP_CONS_PCT')
              DROP TABLE dbo.OPT_PR_RESULT
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_RESULT' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.OPT_PR_RESULT (
                ID             BIGINT IDENTITY(1,1) PRIMARY KEY,
                ST_CD          NVARCHAR(20)   NOT NULL,
                RDC_CD         NVARCHAR(20)   NULL,
                MAJ_CAT        NVARCHAR(100)  NOT NULL,
                RNG_SEG        NVARCHAR(50)   NOT NULL,
                MONTH_YEAR     NVARCHAR(20)   NOT NULL,
                DISP_VALUE     DECIMAL(18,4)  NULL,
                SALE_QTY       DECIMAL(18,4)  NULL,
                OPT_DENSITY    FLOAT          NULL,
                OPT_CNT        FLOAT          NULL,
                REV_BGT_DISP_Q FLOAT          NULL,
                ST_MBQ         FLOAT          NULL,
                OPT_MBQ        FLOAT          NULL,
                ST_STK_Q       DECIMAL(18,4)  NULL,
                CONS_PCT       FLOAT          NULL,
                DISP_CONS_PCT  FLOAT          NULL,
                DC_STK_Q       DECIMAL(18,4)  NULL,
                GRT_STK_Q      DECIMAL(18,4)  NULL,
                DC_GRT_STK_Q   FLOAT          NULL,
                ALGO_TAG_STK   FLOAT          NULL,
                GRT_POOL       FLOAT          NULL,
                GRT_TR_IN_CAP  FLOAT          NULL,
                TR_IN_Q        FLOAT          NULL,
                GRT_35_ALLOC   FLOAT          NULL,
                GRT_50_ALLOC   FLOAT          NULL,
                GRT_75_ALLOC   FLOAT          NULL,
                GRT_ALLOC_Q    FLOAT          NULL,
                DC_35_ALLOC    FLOAT          NULL,
                DC_50_ALLOC    FLOAT          NULL,
                DC_75_ALLOC    FLOAT          NULL,
                DC_100_ALLOC   FLOAT          NULL,
                DC_ALLOC_Q     FLOAT          NULL,
                OPT_PR_QTY     FLOAT          NULL,
                SAVED_BY       NVARCHAR(100)  NOT NULL DEFAULT 'system',
                SAVED_AT       DATETIME       NOT NULL DEFAULT GETDATE()
            )
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_OPT_PR_RESULT_KEY' AND object_id=OBJECT_ID('dbo.OPT_PR_RESULT'))
            CREATE INDEX IX_OPT_PR_RESULT_KEY ON dbo.OPT_PR_RESULT (MONTH_YEAR, ST_CD, MAJ_CAT, RNG_SEG)
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cursor.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_SAVE_LOG' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.OPT_PR_SAVE_LOG (
                ID          BIGINT IDENTITY(1,1) PRIMARY KEY,
                MONTH_YEAR  NVARCHAR(20)   NULL,
                FILTER_JSON NVARCHAR(MAX)  NULL,
                ROW_COUNT   INT            NULL,
                DURATION_MS INT            NULL,
                SAVED_BY    NVARCHAR(100)  NOT NULL,
                SAVED_AT    DATETIME       NOT NULL DEFAULT GETDATE(),
                STATUS      NVARCHAR(20)   NOT NULL DEFAULT 'completed'
            )
        """)
        conn.commit()
    except Exception:
        pass
    cursor.close()


# One-time-per-process flags (same pattern as JS _idxEnsured / _newTblsEnsured)
_idx_ensured      = False
_new_tbls_ensured = False


def _ensure_indexes_once(conn):
    global _idx_ensured
    if _idx_ensured:
        return
    _idx_ensured = True
    try:
        _ensure_opt_pr_indexes(conn)
        _ensure_opt_pr_rdc_grt_map(conn)
    except Exception:
        _idx_ensured = False


def _ensure_new_tbls_once(conn):
    global _new_tbls_ensured
    if _new_tbls_ensured:
        return
    _new_tbls_ensured = True
    try:
        _ensure_opt_pr_new_lookup_tables(conn)
    except Exception:
        _new_tbls_ensured = False


# ── OPT PR shared CTE template ─────────────────────────────────────────────────
# Verbatim port of the JS OPT_PR_CALC_CTE constant.
# Config values ({_GRT_CONS_PCT_DEFAULT}, {_DISP_CONS_PCT}) are baked in at module load.
_OPT_PR_CALC_CTE = f"""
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
      ISNULL(g.CONS_PCT * 100.0, {_GRT_CONS_PCT_DEFAULT}) AS CONS_PCT,
      ISNULL(dcp.DISP_CONS_PCT, {_DISP_CONS_PCT}) AS DISP_CONS_PCT,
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
  s1 AS (
    SELECT *,
      CASE WHEN OPT_DENSITY > 0
           THEN ROUND(CAST(DISP_VALUE AS FLOAT) * 100.0 / OPT_DENSITY, 0)
           ELSE NULL END AS OPT_CNT
    FROM lkp
  ),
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
  s3 AS (
    SELECT *,
      CASE WHEN REV_BGT_DISP_Q > 0
           THEN CASE WHEN REV_BGT_DISP_Q + CAST(SALE_QTY AS FLOAT) * 100.0 > 0
                     THEN REV_BGT_DISP_Q + CAST(SALE_QTY AS FLOAT) * 100.0
                     ELSE 0.0 END
           ELSE 0.0 END AS ST_MBQ
    FROM s2
  ),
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
  gpool AS (
    SELECT *,
      CAST(GRT_STK_Q AS FLOAT) * CONS_PCT / 100.0 AS GRT_POOL,
      CASE WHEN OPT_MBQ > 0
           THEN ROUND(TR_IN_Q * CONS_PCT / 100.0 / OPT_MBQ, 0) * OPT_MBQ
           ELSE TR_IN_Q * CONS_PCT / 100.0 END AS GRT_TR_IN_CAP
    FROM s4
  ),
  g35 AS (
    SELECT *,
      CASE WHEN OPT_MBQ > 0 AND ST_MBQ > 0 AND ST_MBQ * 0.35 > ALGO_TAG_STK
           THEN ROUND(CASE WHEN ST_MBQ * 0.35 - ALGO_TAG_STK < GRT_TR_IN_CAP
                           THEN ST_MBQ * 0.35 - ALGO_TAG_STK
                           ELSE GRT_TR_IN_CAP END / OPT_MBQ, 0) * OPT_MBQ
           ELSE 0.0 END AS GRT_35_REQ,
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
  g35r AS (
    SELECT *,
      CASE WHEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) > 0
           THEN GRT_POOL - SUM(GRT_35_ALLOC) OVER (PARTITION BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
           ELSE 0.0 END AS GRT_RMN_35
    FROM g35a
  ),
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
  gsum AS (
    SELECT *,
      GRT_35_ALLOC + GRT_50_ALLOC + GRT_75_ALLOC          AS TTL_GRT_ALLOC,
      ALGO_TAG_STK + GRT_35_ALLOC + GRT_50_ALLOC + GRT_75_ALLOC AS REV_STK_GRT
    FROM g75a
  ),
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
"""

# Splice point: PAGED CTE replaces base with zone-expanded version, reuses lkp→calc
_PAGED_SPLICE = _OPT_PR_CALC_CTE[_OPT_PR_CALC_CTE.index(',\n  lkp AS'):]

_OPT_PR_PAGED_CTE = """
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
  )""" + _PAGED_SPLICE

# ── Column definitions (from optPrConfig.js) ──────────────────────────────────
# Standard 21 columns for export
_COL_KEYS = [
    'ST_CD','RDC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR',
    'DISP_VALUE','SALE_QTY',
    'OPT_DENSITY','OPT_CNT','REV_BGT_DISP_Q','ST_MBQ','OPT_MBQ',
    'ST_STK_Q','GRT_CONS_PCT','DISP_CONS_PCT','DC_STK_Q','GRT_STK_Q','DC_GRT_STK_Q',
    'TR_IN_Q','GRT_ALLOC_Q','DC_ALLOC_Q','OPT_PR_QTY',
]
_COL_LABELS = [
    'Store','DC / RDC','Major Cat','Seg','Month',
    'BGT Disp','BGT Sale',
    'OPT Density','OPT Count','Rev Disp','ST MBQ','OPT MBQ',
    'Opng Stk','GRT%','Disp Cons%','DC Stk','GRT Stk','DC + GRT',
    'TR-IN Need','GRT Alloc','DC Alloc','OPT PR Qty',
]

# Raw 32 columns for export-raw (from d100a, includes tier intermediates)
_RAW_COLS = [
    ('ST_CD',          'Store',          10),
    ('RDC_CD',         'DC / RDC',       10),
    ('MAJ_CAT',        'Major Cat',      22),
    ('RNG_SEG',        'Seg',             8),
    ('MONTH_YEAR',     'Month',          10),
    ('DISP_VALUE',     'BGT Disp (raw)', 14),
    ('SALE_QTY',       'BGT Sale (raw)', 14),
    ('OPT_DENSITY',    'OPT Density',    12),
    ('OPT_CNT',        'OPT Count',      11),
    ('REV_BGT_DISP_Q', 'Rev Disp',       12),
    ('ST_MBQ',         'ST MBQ',         12),
    ('OPT_MBQ',        'OPT MBQ',        11),
    ('ST_STK_Q',       'Opng Stk',       11),
    ('CONS_PCT',       'GRT Cons %',     11),
    ('DISP_CONS_PCT',  'Disp Cons%',     12),
    ('DC_STK_Q',       'DC Stk',         11),
    ('GRT_STK_Q',      'GRT Stk',        11),
    ('DC_GRT_STK_Q',   'DC + GRT',       12),
    ('ALGO_TAG_STK',   'Tag Stk',        12),
    ('GRT_POOL',       'GRT Pool',       12),
    ('GRT_TR_IN_CAP',  'GRT Cap',        11),
    ('TR_IN_Q',        'TR-IN Need',     13),
    ('GRT_35_ALLOC',   'GRT 35%',        11),
    ('GRT_50_ALLOC',   'GRT 50%',        11),
    ('GRT_75_ALLOC',   'GRT 75%',        11),
    ('GRT_ALLOC_Q',    'GRT Alloc',      12),
    ('DC_35_ALLOC',    'DC 35%',         11),
    ('DC_50_ALLOC',    'DC 50%',         11),
    ('DC_75_ALLOC',    'DC 75%',         11),
    ('DC_100_ALLOC',   'DC 100%',        11),
    ('DC_ALLOC_Q',     'DC Alloc',       12),
    ('OPT_PR_QTY',     'OPT PR Qty',     13),
]

# Save columns — matches OPT_PR_RESULT table columns (excluding IDENTITY ID and defaults)
_SAVE_COLS = [
    'ST_CD','RDC_CD','MAJ_CAT','RNG_SEG','MONTH_YEAR',
    'DISP_VALUE','SALE_QTY',
    'OPT_DENSITY','OPT_CNT','REV_BGT_DISP_Q','ST_MBQ','OPT_MBQ',
    'ST_STK_Q','CONS_PCT','DISP_CONS_PCT','DC_STK_Q','GRT_STK_Q','DC_GRT_STK_Q',
    'ALGO_TAG_STK','GRT_POOL','GRT_TR_IN_CAP',
    'TR_IN_Q',
    'GRT_35_ALLOC','GRT_50_ALLOC','GRT_75_ALLOC','GRT_ALLOC_Q',
    'DC_35_ALLOC','DC_50_ALLOC','DC_75_ALLOC','DC_100_ALLOC','DC_ALLOC_Q',
    'OPT_PR_QTY',
    'SAVED_BY','SAVED_AT',
]

# SQL to pull all 33 result columns from d100a (shared by raw-export and save)
_SAVE_SQL_SELECT = f"""{{cte}}
    SELECT
      ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
      DISP_VALUE, SALE_QTY,
      OPT_DENSITY, ISNULL(OPT_CNT, 0) AS OPT_CNT,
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
                     THEN CEILING(CAST(
                       ST_MBQ - REV_STK_GRT
                       - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC
                       AS FLOAT) / OPT_MBQ) * OPT_MBQ
                     ELSE ST_MBQ - REV_STK_GRT
                          - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC END
           ELSE 0.0 END AS OPT_PR_QTY
    FROM d100a
    ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG
    OPTION(RECOMPILE)
"""

_COUNT_SQL = """
    SELECT COUNT(*) AS cnt FROM (
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK)
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
      UNION
      SELECT ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_SALE WITH (NOLOCK)
        WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
          AND (@st_cd      IS NULL OR ST_CD      = @st_cd)
          AND (@maj_cat    IS NULL OR MAJCAT      = @maj_cat)
          AND (@rng_seg    IS NULL OR RNG_SEG     = @rng_seg)
          AND (@rdc_cd     IS NULL OR RDC_CD      = @rdc_cd)
    ) x OPTION(RECOMPILE)
"""

_MONTHS_SQL = """
    SELECT DISTINCT MONTH_YEAR FROM (
      SELECT MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK)
      UNION
      SELECT MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_SALE WITH (NOLOCK)
    ) x ORDER BY MONTH_YEAR
"""


def _get_months_filtered(cursor, filters_dict):
    """Get months filtered by filter params (same as MONTHS_SQL in export handlers)."""
    my, sc, mc, rn, rc = (
        filters_dict['month_year'], filters_dict['st_cd'],
        filters_dict['maj_cat'],    filters_dict['rng_seg'], filters_dict['rdc_cd'],
    )
    if my:
        return [my]
    # No month filter — get all months from both tables
    sql = """
        SELECT DISTINCT MONTH_YEAR FROM (
          SELECT MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK)
            WHERE (@month_year IS NULL OR MONTH_YEAR=@month_year)
              AND (@st_cd IS NULL OR ST_CD=@st_cd)
              AND (@maj_cat IS NULL OR MAJCAT=@maj_cat)
              AND (@rng_seg IS NULL OR RNG_SEG=@rng_seg)
              AND (@rdc_cd IS NULL OR RDC_CD=@rdc_cd)
          UNION
          SELECT MONTH_YEAR FROM dbo.OPT_PR_STORE_MONTH_SALE WITH (NOLOCK)
            WHERE (@month_year IS NULL OR MONTH_YEAR=@month_year)
              AND (@st_cd IS NULL OR ST_CD=@st_cd)
              AND (@maj_cat IS NULL OR MAJCAT=@maj_cat)
              AND (@rng_seg IS NULL OR RNG_SEG=@rng_seg)
              AND (@rdc_cd IS NULL OR RDC_CD=@rdc_cd)
        ) x ORDER BY MONTH_YEAR OPTION(RECOMPILE)
    """
    pos_sql, vals = _to_positional(sql, filters_dict)
    cursor.execute(pos_sql, vals)
    return [row[0] for row in cursor.fetchall()]


# ── Endpoints ─────────────────────────────────────────────────────────────────

@router.post('/opt-pr-summary')
def opt_pr_summary(req: OptPrRequest):
    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return []
        _ensure_acc_density_table(conn)
        _ensure_new_tbls_once(conn)

        my, sc, mc, rn, rc = _filter_vals(req)
        param_dict = {'month_year': my, 'st_cd': sc, 'maj_cat': mc, 'rng_seg': rn, 'rdc_cd': rc}

        sql = f"""{_OPT_PR_CALC_CTE}
            SELECT
              MONTH_YEAR,
              COUNT(*)                                             AS row_count,
              COUNT(DISTINCT ST_CD)                               AS store_count,
              COUNT(CASE WHEN OPT_PR_QTY > 0 THEN 1 END)         AS pr_row_count,
              ROUND(SUM(CAST(OPT_PR_QTY  AS FLOAT)), 0)           AS total_opt_pr,
              ROUND(SUM(CAST(TR_IN_Q     AS FLOAT)), 0)           AS total_tr_in,
              ROUND(SUM(CAST(GRT_ALLOC_Q AS FLOAT)), 0)           AS total_grt,
              ROUND(SUM(CAST(DC_ALLOC_Q  AS FLOAT)), 0)           AS total_dc
            FROM calc
            GROUP BY MONTH_YEAR
            ORDER BY MONTH_YEAR
        """
        pos_sql, vals = _to_positional(sql, param_dict)
        cursor = conn.cursor()
        cursor.execute(pos_sql, vals)
        rows = _rows_to_dicts(cursor)
        cursor.close()
        return rows
    finally:
        try:
            conn.close()
        except Exception:
            pass


@router.post('/opt-pr-run')
def opt_pr_run(req: OptPrRequest):
    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return {'error': 'One or more OPT PR input tables are missing. Upload all 5 input files first.'}, 400
        _ensure_acc_density_table(conn)
        _ensure_new_tbls_once(conn)
        _ensure_indexes_once(conn)

        page   = max(1, req.page or 1)
        limit  = min(500, req.limit or 100)
        offset = (page - 1) * limit
        my, sc, mc, rn, rc = _filter_vals(req)
        param_dict = {'month_year': my, 'st_cd': sc, 'maj_cat': mc, 'rng_seg': rn, 'rdc_cd': rc}

        cursor = conn.cursor()

        # COUNT query (fast UNION key scan)
        cnt_sql, cnt_vals = _to_positional(_COUNT_SQL, param_dict)
        cursor.execute(cnt_sql, cnt_vals)
        total = cursor.fetchone()[0]

        # DATA query — paged CTE
        paged_param_dict = {**param_dict, 'offset': offset, 'limit': limit}
        data_sql = f"""{_OPT_PR_PAGED_CTE}
            SELECT * FROM calc
            WHERE EXISTS (
              SELECT 1 FROM keys k
              WHERE k.ST_CD=calc.ST_CD AND k.MAJ_CAT=calc.MAJ_CAT
                AND k.RNG_SEG=calc.RNG_SEG AND k.MONTH_YEAR=calc.MONTH_YEAR
            )
            ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
            OPTION(RECOMPILE)
        """
        pos_data_sql, data_vals = _to_positional(data_sql, paged_param_dict)
        cursor.execute(pos_data_sql, data_vals)
        data = _rows_to_dicts(cursor)
        cursor.close()

        return {'data': data, 'total': total, 'page': page, 'limit': limit}
    finally:
        try:
            conn.close()
        except Exception:
            pass


@router.post('/opt-pr-export')
def opt_pr_export(req: OptPrRequest):
    import openpyxl
    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return Response(content='OPT PR input tables missing.', status_code=400)
        _ensure_acc_density_table(conn)
        _ensure_new_tbls_once(conn)
        _ensure_indexes_once(conn)

        my, sc, mc, rn, rc = _filter_vals(req)
        param_dict = {'month_year': my, 'st_cd': sc, 'maj_cat': mc, 'rng_seg': rn, 'rdc_cd': rc}
        cursor = conn.cursor()

        # Guard: count rows first
        EXPORT_ROW_LIMIT = 1_000_000
        cnt_sql, cnt_vals = _to_positional(_COUNT_SQL, param_dict)
        cursor.execute(cnt_sql, cnt_vals)
        total_rows = cursor.fetchone()[0]
        if total_rows > EXPORT_ROW_LIMIT:
            cursor.close()
            return Response(
                content=json.dumps({
                    'error': f'Export has {total_rows:,} rows — too large (limit {EXPORT_ROW_LIMIT:,}). Filter first.',
                    'total': total_rows,
                }),
                status_code=400,
                media_type='application/json',
            )

        # Get months to process
        months = _get_months_filtered(cursor, param_dict)
        cursor.close()

        # Build per-month data
        MAX_ROWS = 900_000
        month_sql_tpl = f"""{_OPT_PR_CALC_CTE}
            SELECT * FROM calc ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG OPTION(RECOMPILE)
        """

        wb = openpyxl.Workbook(write_only=True)
        ws = wb.create_sheet('OPT PR')
        ws.append(_COL_LABELS)
        row_count  = 0
        sheet_idx  = 0

        for mth in months:
            mf = {**param_dict, 'month_year': mth}
            pos_sql, vals = _to_positional(month_sql_tpl, mf)
            cur = conn.cursor()
            cur.execute(pos_sql, vals)
            for row in cur.fetchall():
                r = dict(zip([c[0] for c in cur.description], row))
                if row_count >= MAX_ROWS:
                    sheet_idx += 1
                    ws = wb.create_sheet(f'OPT PR {sheet_idx + 1}')
                    ws.append(_COL_LABELS)
                    row_count = 0
                ws.append([r.get(k) for k in _COL_KEYS])
                row_count += 1
            cur.close()

        buf = io.BytesIO()
        wb.save(buf)
        buf.seek(0)

        label = '_'.join(filter(None, [my, sc, mc])) or 'ALL'
        return Response(
            content=buf.read(),
            media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            headers={'Content-Disposition': f'attachment; filename="OPT_PR_{label}.xlsx"'},
        )
    finally:
        try:
            conn.close()
        except Exception:
            pass


@router.post('/opt-pr-export-raw')
def opt_pr_export_raw(req: OptPrRequest):
    import openpyxl
    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return Response(content='OPT PR input tables missing.', status_code=400)
        _ensure_acc_density_table(conn)
        _ensure_new_tbls_once(conn)
        _ensure_indexes_once(conn)

        my, sc, mc, rn, rc = _filter_vals(req)
        param_dict = {'month_year': my, 'st_cd': sc, 'maj_cat': mc, 'rng_seg': rn, 'rdc_cd': rc}
        cursor = conn.cursor()
        months = _get_months_filtered(cursor, param_dict)
        cursor.close()

        if not months:
            return Response(content='No month data found.', status_code=400)

        raw_keys    = [c[0] for c in _RAW_COLS]
        raw_headers = [c[1] for c in _RAW_COLS]

        raw_sql_tpl = _SAVE_SQL_SELECT.format(cte=_OPT_PR_CALC_CTE)
        # Raw export selects from d100a (same select as save), just reordered to RAW_COLS
        # Re-define with explicit RAW columns:
        raw_sql_tpl = f"""{_OPT_PR_CALC_CTE}
            SELECT
              ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
              DISP_VALUE, SALE_QTY,
              OPT_DENSITY, ISNULL(OPT_CNT, 0) AS OPT_CNT,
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
                             THEN CEILING(CAST(
                               ST_MBQ - REV_STK_GRT
                               - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC
                               AS FLOAT) / OPT_MBQ) * OPT_MBQ
                             ELSE ST_MBQ - REV_STK_GRT
                                  - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC END
                   ELSE 0.0 END AS OPT_PR_QTY
            FROM d100a
            ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG
            OPTION(RECOMPILE)
        """

        MAX_ROWS = 900_000
        wb = openpyxl.Workbook(write_only=True)
        ws = wb.create_sheet('OPT PR Raw')
        ws.append(raw_headers)
        row_count = 0
        sheet_idx = 0

        for mth in months:
            mf = {**param_dict, 'month_year': mth}
            pos_sql, vals = _to_positional(raw_sql_tpl, mf)
            cur = conn.cursor()
            cur.execute(pos_sql, vals)
            for row in cur.fetchall():
                r = dict(zip([c[0] for c in cur.description], row))
                if row_count >= MAX_ROWS:
                    sheet_idx += 1
                    ws = wb.create_sheet(f'OPT PR Raw {sheet_idx + 1}')
                    ws.append(raw_headers)
                    row_count = 0
                ws.append([r.get(k) for k in raw_keys])
                row_count += 1
            cur.close()

        buf = io.BytesIO()
        wb.save(buf)
        buf.seek(0)

        label = '_'.join(filter(None, [my, sc, mc])) or 'ALL'
        return Response(
            content=buf.read(),
            media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            headers={'Content-Disposition': f'attachment; filename="OPT_PR_RAW_{label}.xlsx"'},
        )
    finally:
        try:
            conn.close()
        except Exception:
            pass


@router.post('/opt-pr-save')
def opt_pr_save(req: OptPrRequest):
    t0 = time.time()
    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return Response(content='OPT PR input tables missing.', status_code=400)
        _ensure_acc_density_table(conn)
        _ensure_new_tbls_once(conn)
        _ensure_opt_pr_result_tables(conn)
        _ensure_indexes_once(conn)

        my, sc, mc, rn, rc = _filter_vals(req)
        saved_by   = req.saved_by or 'system'
        saved_at   = datetime.utcnow()
        param_dict = {'month_year': my, 'st_cd': sc, 'maj_cat': mc, 'rng_seg': rn, 'rdc_cd': rc}

        cursor = conn.cursor()

        # Get months to process
        months = _get_months_filtered(cursor, param_dict)
        if not months:
            cursor.close()
            return Response(content='No month data found.', status_code=400)

        # DELETE existing rows for the filter (replace semantics)
        del_sql = """
            DELETE FROM dbo.OPT_PR_RESULT
            WHERE (@month_year IS NULL OR MONTH_YEAR = @month_year)
              AND (@st_cd   IS NULL OR ST_CD   = @st_cd)
              AND (@maj_cat IS NULL OR MAJ_CAT = @maj_cat)
              AND (@rng_seg IS NULL OR RNG_SEG = @rng_seg)
              AND (@rdc_cd  IS NULL OR RDC_CD  = @rdc_cd)
        """
        pos_del, del_vals = _to_positional(del_sql, param_dict)
        cursor.execute(pos_del, del_vals)
        conn.commit()

        # Pull and insert rows month-by-month
        save_sql_tpl = f"""{_OPT_PR_CALC_CTE}
            SELECT
              ST_CD, RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR,
              DISP_VALUE, SALE_QTY,
              OPT_DENSITY, ISNULL(OPT_CNT, 0) AS OPT_CNT,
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
                             THEN CEILING(CAST(
                               ST_MBQ - REV_STK_GRT
                               - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC
                               AS FLOAT) / OPT_MBQ) * OPT_MBQ
                             ELSE ST_MBQ - REV_STK_GRT
                                  - DC_35_ALLOC - DC_50_ALLOC - DC_75_ALLOC - DC_100_ALLOC END
                   ELSE 0.0 END AS OPT_PR_QTY
            FROM d100a
            ORDER BY ST_CD, RDC_CD, MAJ_CAT, RNG_SEG
            OPTION(RECOMPILE)
        """

        ph       = ', '.join(['?' for _ in _SAVE_COLS])
        ins_sql  = f"INSERT INTO dbo.OPT_PR_RESULT ({', '.join(_SAVE_COLS)}) VALUES ({ph})"
        BATCH    = 500
        total    = 0
        all_rows = []

        for mth in months:
            mf = {**param_dict, 'month_year': mth}
            pos_sql, vals = _to_positional(save_sql_tpl, mf)
            cursor.execute(pos_sql, vals)
            for row in cursor.fetchall():
                r = dict(zip([c[0] for c in cursor.description], row))
                all_rows.append(tuple(
                    r.get(c) if c not in ('SAVED_BY', 'SAVED_AT') else
                    (saved_by if c == 'SAVED_BY' else saved_at)
                    for c in _SAVE_COLS
                ))

        # Bulk insert
        for i in range(0, len(all_rows), BATCH):
            batch = all_rows[i:i + BATCH]
            cursor.executemany(ins_sql, batch)
            conn.commit()
            total += len(batch)

        # Save log
        duration_ms = int((time.time() - t0) * 1000)
        cursor.execute("""
            INSERT INTO dbo.OPT_PR_SAVE_LOG (MONTH_YEAR, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, STATUS)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (my, json.dumps(req.dict()), total, duration_ms, saved_by, 'completed'))
        conn.commit()
        cursor.close()

        logger.info(f'[opt-pr-save] {total} rows in {duration_ms}ms by {saved_by}')
        return {
            'rowCount':   total,
            'durationMs': duration_ms,
            'savedBy':    saved_by,
            'savedAt':    saved_at.isoformat(),
        }
    except Exception as ex:
        logger.error(f'[opt-pr-save] ERROR: {ex}', exc_info=True)
        raise
    finally:
        try:
            conn.close()
        except Exception:
            pass
