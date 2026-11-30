"""
co_opt_pr.py — POST /compute/co-opt-pr-run, /co-opt-pr-save   (Stage-2 "Option PR")

Stage 2 of OPT PR: turns store-level OPT_PR_QTY (Stage 1, opt_pr.py) into
per-OPTION (per-article) purchase recommendations, mirroring the `CO …` sheets
of 01-MAJCAT SEG OPT PR WORKING-KOL.xlsb:

    CO-MAJCAT           -> view='majcat'
    CO OPT CREATE       -> view='options'
    CO OPTION-PR        -> view='optionpr'
    CO-OPT-PR WITH BATTA-> view='batta'

FORMULA PROVENANCE — extracted from the workbook via Excel COM (2026-07-09):

  [EXACT] CO-MAJCAT stats (per comb = MAJ_CAT & RNG_SEG, per month):
      MAX = MAXIFS(BATTA!PR_month, COMB)               -> here: MAX(store OPT_PR_QTY)
      AVG = AVERAGEIFS(PR_month, PR>0, ST_CNT>10, COMB)
      MIN = MINIFS(PR_month, PR>0, ST_CNT>10, COMB)
  [EXACT] Band tiers (PR-quantity levels; MROUND = round to multiple of 500):
      RNG4 = IF(AVG>0, IF(AVG>2000, 1000, 500), 0)
      RNG1 = IF(MROUND(MAX*80%,500) > RNG4, MROUND(MAX*80%,500), 0)
      RNG2 = IF(AND(MROUND(MAX*60%,500)>RNG4, MROUND(MAX*60%,500)<RNG1), MROUND(MAX*60%,500), 0)
      RNG3 = IF(AND(MROUND(MAX*35%,500)>RNG4, MROUND(MAX*35%,500)<IF(RNG2=0,RNG1,RNG2)), MROUND(MAX*35%,500), 0)
  [EXACT] TTL_OPT source: MAXIFS('ST-MJ-OPT WORKING'!ALG (option count), COMB)
      -> here: MAX(Stage-1 OPT_CNT) over the comb's stores.
  [EXACT] Option PR assignment (CO OPTION-PR col BM):
      seq <= cnt1            -> RNG1
      seq <= cnt1+cnt2       -> RNG2
      seq <= cnt1+cnt2+cnt3  -> RNG3
      seq <= cnt1+..+cnt4    -> RNG4
      else 0
  [EXACT] ACT flag = IF(PR>0, 'ACT', 'IN-ACT')
  [EXACT] CO OPT NO = running sequence within comb (COUNTIF pattern).

  [APPROX] Band option-counts (cnt1..cnt4): the Excel XLOOKUP points at a DELETED
      sheet (#REF!). Approximated as the count of stores whose OPT_PR_QTY falls in
      each tier ([RNG1,∞), [RNG2,RNG1), [RNG3,RNG2|RNG1), [RNG4,upper)).
  [APPROX] SEG_RANK = option sequence (bands descend, so seq == PR-desc rank).
      The file holds pasted literals for SEG-RANK.
  [SOURCE=0] BATTA / ART S.No are pasted literals in the file (BATTA sampled = 0).
      BATTA_MJ is exposed as 0 and OPT_PR = assigned band PR unchanged.
"""
import json
import logging
import re
import time
from contextlib import contextmanager
from typing import Dict, List, Optional, Union

from fastapi import APIRouter
from pydantic import BaseModel

from ..db import get_connection
from .opt_pr import _OPT_PR_CALC_CTE, _to_positional, _rows_to_dicts, _opt_pr_tables_ready

# Multi-select support: the Stage-1 CTE filters with single equals (col = param).
# Rewrite those two predicates ONCE at module load into IN + STRING_SPLIT so the
# same param can carry one value ("DW01") or a pipe-joined list ("DW01|DH24").
_CTE_MULTI = re.sub(r'MAJCAT\s*=\s*@maj_cat',
                    "MAJCAT IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|'))",
                    _OPT_PR_CALC_CTE)
_CTE_MULTI = re.sub(r'RDC_CD\s*=\s*@rdc_cd',
                    "RDC_CD IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|'))",
                    _CTE_MULTI)
_CTE_MULTI = re.sub(r'MONTH_YEAR\s*=\s*@month_year',
                    "MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|'))",
                    _CTE_MULTI)
_CTE_MULTI = re.sub(r'RNG_SEG\s*=\s*@rng_seg',
                    "RNG_SEG IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|'))",
                    _CTE_MULTI)

logger = logging.getLogger(__name__)
router = APIRouter()

_VIEWS = ('majcat', 'options', 'optionpr', 'batta')


class CoOptPrRequest(BaseModel):
    view:       Optional[str] = 'batta'      # majcat | options | optionpr | batta
    month_year: Optional[str] = None
    maj_cat:    Optional[str] = None         # single value (legacy)
    rng_seg:    Optional[str] = None
    rdc_cd:     Optional[str] = None         # single value (legacy)
    maj_cats:    Optional[List[str]] = None  # multi-select; overrides maj_cat
    rdc_cds:     Optional[List[str]] = None  # multi-select; overrides rdc_cd
    month_years: Optional[List[str]] = None  # multi-select; overrides month_year
    rng_segs:    Optional[List[str]] = None  # multi-select; overrides rng_seg
    page:       Optional[int] = 1
    limit:      Optional[int] = 100
    saved_by:   Optional[str] = 'system'
    # options view only: persist the FULL filtered result set to CO_OPT_OPTIONS_RESULT
    # (replace-by-scope on months x maj_cats x segs x rdcs, server-side INSERT..SELECT)
    store_result: Optional[bool] = False
    # MROUND multiple for the band tiers. 500 = Excel-exact (file uses MROUND(x,500);
    # RNG4 = 500/1000 with the 2000 AVG cutover scaling as band_round/2x/4x).
    # Lower it (e.g. 5) when PR quantities are small, else every band rounds to 0.
    band_round: Optional[float] = 500.0
    # Per-column header filters, applied server-side on the view's final result:
    #   {COL: "text"}          -> contains (LIKE %text%)
    #   {COL: ["A","B", ...]}  -> exact multi-select (IN list, max 200 values)
    col_filters: Optional[Dict[str, Union[str, List[str]]]] = None
    # Excel-style header click-to-sort: sorts the FULL result set server-side
    # (not just the current page). Falls back to the view's default order as a
    # tiebreaker so paging stays stable across equal sort-column values.
    sort_by:  Optional[str] = None
    sort_dir: Optional[str] = 'asc'   # 'asc' | 'desc'
    # When set: return DISTINCT values of this column (respecting the OTHER filters)
    # instead of rows — feeds the header dropdown. Response: { values: [...] }.
    distinct_col: Optional[str] = None
    # Export mode: return ALL rows (no pagination; TOP 500000 safety cap).
    export_all: Optional[bool] = False


_COL_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,63}$')


def _prepend_sort(default_order, sort_col, sort_dir):
    """default_order: 'COL1, COL2, ...' (no directions). Puts sort_col first with
    its direction, and drops it from the tiebreaker list if already present —
    SQL Server rejects an ORDER BY with the same column listed twice."""
    direction = 'DESC' if str(sort_dir).strip().lower() == 'desc' else 'ASC'
    tiebreak = [c.strip() for c in default_order.split(',') if c.strip().strip('[]').upper() != sort_col.upper()]
    return f"[{sort_col}] {direction}" + (', ' + ', '.join(tiebreak) if tiebreak else '')


def _fast_distinct(conn, view, dcol, params):
    """Fast path for the header value-dropdown: key columns resolve DISTINCT straight
    from the small source tables (ms) instead of running the whole pipeline. Returns
    None when the column has no fast source (caller falls back to the pipeline)."""
    _SEG_FILTERS = """
        WHERE (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))
          AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
          AND (@rng_seg    IS NULL OR SUB_VALUE  IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
          AND (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|')))"""
    sql = None
    if view in ('options', 'optionpr'):
        colmap = {'ST_CD': 'ST_CD', 'MAJ_CAT': 'MAJ_CAT', 'RNG_SEG': 'SUB_VALUE',
                  'MONTH_YEAR': 'MONTH_YEAR', 'RDC_CD': 'RDC_CD'}
        if dcol in colmap:
            sql = (f"SELECT DISTINCT TOP 500 CAST([{colmap[dcol]}] AS NVARCHAR(200)) AS v "
                   f"FROM dbo.MTF_REV_SALE_QTY_SEG WITH (NOLOCK){_SEG_FILTERS} ORDER BY v")
        elif dcol == 'SEG_CONT_PCT':
            sql = (f"SELECT DISTINCT TOP 500 CAST(CAST(CONT_PCT AS FLOAT) AS NVARCHAR(200)) AS v "
                   f"FROM dbo.MTF_REV_SALE_QTY_SEG WITH (NOLOCK){_SEG_FILTERS} ORDER BY v")
        elif dcol in ('ST_NM', 'RDC_NM'):
            sql = (f"SELECT DISTINCT TOP 500 [{dcol}] AS v FROM dbo.ST_MASTER WITH (NOLOCK) "
                   f"WHERE [{dcol}] IS NOT NULL "
                   f"AND (@rdc_cd IS NULL OR RDC_CD IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|'))) ORDER BY v")
        elif dcol == 'ACC_DENSITY':
            sql = ("SELECT DISTINCT TOP 500 CAST(CAST(ACC_DENSITY AS FLOAT) AS NVARCHAR(200)) AS v "
                   "FROM dbo.PRODUCT_MASTER WITH (NOLOCK) "
                   "WHERE ACC_DENSITY IS NOT NULL "
                   "AND (@maj_cat IS NULL OR MAJ_CAT IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|'))) ORDER BY v")
    elif view in ('majcat', 'batta'):
        colmap = {'MAJ_CAT': 'MAJCAT', 'RNG_SEG': 'RNG_SEG', 'MONTH_YEAR': 'MONTH_YEAR'}
        if dcol in colmap:
            sql = (f"SELECT DISTINCT TOP 500 CAST([{colmap[dcol]}] AS NVARCHAR(200)) AS v "
                   f"FROM dbo.OPT_PR_STORE_MONTH_DISP WITH (NOLOCK) "
                   f"WHERE (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|'))) "
                   f"  AND (@maj_cat    IS NULL OR MAJCAT     IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|'))) "
                   f"  AND (@rng_seg    IS NULL OR RNG_SEG    IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|'))) "
                   f"  AND (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|'))) "
                   f"ORDER BY v")
    if sql is None:
        return None
    # RECOMPILE: the (@x IS NULL OR col IN ...) pattern blocks index seeks without it
    # (same parameter-sniffing issue Stage-1 documents on its paged queries).
    sql += " OPTION(RECOMPILE)"
    cur = conn.cursor()
    qsql, qvals = _to_positional(sql, params)
    cur.execute(qsql, qvals)
    out = [r[0] for r in cur.fetchall() if r[0] is not None]
    cur.close()
    return out


def _col_filter_where(col_filters, params):
    """Build a WHERE clause over `final` from header filters. Column names are
    regex-validated and bracketed (never interpolated raw); values go in as params."""
    clauses = []
    for i, (col, val) in enumerate((col_filters or {}).items()):
        col = str(col).strip()
        if not _COL_RE.match(col):
            continue
        if isinstance(val, (list, tuple)):
            vals = [str(x) for x in val if str(x).strip()][:200]
            if not vals:
                continue
            names = []
            for j, x in enumerate(vals):
                pname = f'cf{i}_{j}'
                params[pname] = x
                names.append(f'@{pname}')
            clauses.append(f"CAST([{col.upper()}] AS NVARCHAR(200)) IN ({', '.join(names)})")
        else:
            txt = str(val).strip()
            if not txt:
                continue
            pname = f'cf{i}'
            params[pname] = f'%{txt}%'
            clauses.append(f"CAST([{col.upper()}] AS NVARCHAR(200)) LIKE @{pname}")
    return (' WHERE ' + ' AND '.join(clauses)) if clauses else ''


# Ceiling on option lines per RDC x MAJ_CAT x SEG x MONTH. Sizes every `nums` CTE
# and the TTL_OPT clamp in co_majcat; written into the SQL as {CO_MAX_OPT}. It was
# 200 until 2026-09-26 — a leftover of the TOP (200) number trick, not a business
# rule — and the chain views, whose TTL_OPT is NOT clamped, silently dropped options
# 201+ (LS_NAIL_PAINT E: TTL_OPT 252, 200 rows). Max ST_OPT_CNT measured 252.
# 999 is the hard limit: OPT_NO is 3 digits (RIGHT('000' + n, 3)), so n = 1000 would
# collide with 000. Same value in planning-service optPr.js (CO_MAX_OPT).
CO_MAX_OPT = 999

# 1..CO_MAX_OPT. sys.all_objects alone holds ~2,000 rows on a small database, so it
# is cross-joined with itself to guarantee the count rather than depend on it.
_NUMS_SQL = (f"SELECT TOP ({CO_MAX_OPT}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n\n"
             f"    FROM sys.all_objects a CROSS JOIN sys.all_objects b")


def _fill_max_opt(sql: str) -> str:
    return sql.replace('{NUMS_SQL}', _NUMS_SQL).replace('{CO_MAX_OPT}', str(CO_MAX_OPT))


# ── Stage-2 CTE tail — appended after Stage-1's `calc` CTE ─────────────────────
# `calc` has one row per Store × MAJ_CAT × RNG_SEG × Month with OPT_PR_QTY + OPT_CNT.
# MROUND(x,500) is written as ROUND(x/500.0, 0) * 500.
_STAGE2_TAIL = """
, co_store AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, ST_CD,
           ISNULL(OPT_PR_QTY, 0) AS OPT_PR_QTY,
           ISNULL(OPT_CNT, 0)     AS OPT_CNT
    FROM calc
    WHERE ISNULL(OPT_PR_QTY, 0) > 0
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
    -- [EXACT] band tiers from MAX + AVG. band_round param = MROUND multiple (500 = Excel-exact;
    -- RNG4's 500/1000 tiers and the 2000 AVG cutover scale as 1x / 2x / 4x of it).
    -- NOTE: never write the param name with its at-sign in comments — _to_positional
    -- also substitutes inside comments and the parameter counts would drift.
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
                WHEN TTL_OPT_RAW > {CO_MAX_OPT} THEN {CO_MAX_OPT}
                ELSE TTL_OPT_RAW END AS TTL_OPT
    FROM co_band3
),
co_cnt AS (
    -- [APPROX] band option-counts: stores whose OPT_PR_QTY falls in each tier
    -- (Excel XLOOKUPs a deleted sheet for these counts).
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
    {NUMS_SQL}
),
co_opt AS (
    -- one row per option (seq 1..TTL_OPT).
    -- [EXACT] PR by cumulative band counts (CO OPTION-PR col BM nested IF).
    SELECT c.MAJ_CAT, c.RNG_SEG, c.MONTH_YEAR, c.ST_CNT, c.TTL_OPT,
           n.n                                            AS OPT_SEQ,
           RIGHT('000' + CAST(n.n AS VARCHAR(3)), 3)      AS OPT_NO,
           CASE WHEN n.n <= c.CNT1                            THEN 1
                WHEN n.n <= c.CNT1 + c.CNT2                   THEN 2
                WHEN n.n <= c.CNT1 + c.CNT2 + c.CNT3          THEN 3
                WHEN n.n <= c.CNT1 + c.CNT2 + c.CNT3 + c.CNT4 THEN 4
                ELSE 0 END                                 AS RNG_BAND,
           CASE WHEN n.n <= c.CNT1                            THEN c.RNG1_PR_Q
                WHEN n.n <= c.CNT1 + c.CNT2                   THEN c.RNG2_PR_Q
                WHEN n.n <= c.CNT1 + c.CNT2 + c.CNT3          THEN c.RNG3_PR_Q
                WHEN n.n <= c.CNT1 + c.CNT2 + c.CNT3 + c.CNT4 THEN c.RNG4_PR_Q
                ELSE 0 END                                 AS OPT_PR_Q,
           CEILING(CAST(c.ST_CNT AS FLOAT) / c.TTL_OPT)   AS OPT_ST_CNT
    FROM co_cnt c
    JOIN nums n ON n.n <= c.TTL_OPT
),
co_st_sale AS (
    -- Store-level segment sale. Source: Transfer-In Sub-Level "Sale Qty (SEG)"
    -- (MTF_REV_SALE_QTY_SEG) where SALE_QTY = store sale x that store's own RDC
    -- CONT_PCT. One row per store x maj_cat x seg x month (summed across seasons).
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, MONTH_YEAR,
           SUM(CAST(SALE_QTY AS FLOAT))  AS SEG_SALE_Q,
           AVG(CAST(CONT_PCT AS FLOAT))  AS SALE_CONT_PCT,
           DATEFROMPARTS(TRY_CAST(RIGHT(MONTH_YEAR, 4) AS INT),
             CASE UPPER(LEFT(MONTH_YEAR, 3)) WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3
               WHEN 'APR' THEN 4 WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
               WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12 END, 1) AS MONTH_DATE
    FROM dbo.MTF_REV_SALE_QTY_SEG WITH (NOLOCK)
    WHERE (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))
      AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
      AND (@rng_seg    IS NULL OR SUB_VALUE  IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
      AND (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|')))
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR
),
co_st_sale_nx AS (
    -- NEXT-month sale pool for the MBQ cover term. NO month filter: the cover
    -- month is usually outside the page's month selection.
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG,
           SUM(CAST(SALE_QTY AS FLOAT)) AS SEG_SALE_Q,
           DATEFROMPARTS(TRY_CAST(RIGHT(MONTH_YEAR, 4) AS INT),
             CASE UPPER(LEFT(MONTH_YEAR, 3)) WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3
               WHEN 'APR' THEN 4 WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
               WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12 END, 1) AS MONTH_DATE
    FROM dbo.MTF_REV_SALE_QTY_SEG WITH (NOLOCK)
    WHERE (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))
      AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
      AND (@rng_seg    IS NULL OR SUB_VALUE  IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR
),
co_st_disp AS (
    -- Store-level segment display (REV_DISP_QTY). Source: Sub-Level "Display Qty (SEG)".
    SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, MONTH_YEAR,
           SUM(CAST(REV_DISP_QTY AS FLOAT)) AS SEG_DISP_Q,
           AVG(CAST(CONT_PCT AS FLOAT))     AS DISP_CONT_PCT,
           DATEFROMPARTS(TRY_CAST(RIGHT(MONTH_YEAR, 4) AS INT),
             CASE UPPER(LEFT(MONTH_YEAR, 3)) WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3
               WHEN 'APR' THEN 4 WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
               WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12 END, 1) AS MONTH_DATE
    FROM dbo.MTF_REV_DISP_QTY_SEG WITH (NOLOCK)
    WHERE (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))
      AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
      AND (@rng_seg    IS NULL OR SUB_VALUE  IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
      AND (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|')))
    GROUP BY ST_CD, MAJ_CAT, SUB_VALUE, MONTH_YEAR
),
co_catseg AS (
    -- The MAJ_CAT x SEG universe, from the data under the current filter.
    SELECT MAJ_CAT, RNG_SEG FROM co_st_sale
    UNION
    SELECT MAJ_CAT, RNG_SEG FROM co_st_disp
),
co_stores AS (
    -- EVERY store in the master, not only the ones carrying data. Changed 2026-08-21 on
    -- instruction: "I need all store, data exist or not doesn't matter".
    --
    -- Measured on M_TEES_HS: ST_MASTER holds 666 stores, but only 615 appear in
    -- MTF_REV_SALE_QTY_SEG / MTF_REV_DISP_QTY_SEG. The missing 51 are all STATUS = 'UPC'
    -- (upcoming) with no sale row for ANY category, 31 of them still on placeholder codes
    -- (ST-CD-nnn). Building the key list from the SEG tables therefore dropped them.
    --
    -- The RDC filter moves here because RDC_CD lives on the master, and this is now the
    -- only place the store universe is decided — the CLUSTER / DC picker must still narrow.
    SELECT ST_CD
    FROM dbo.ST_MASTER WITH (NOLOCK)
    WHERE (@rdc_cd IS NULL OR RDC_CD IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))
),
co_keys AS (
    -- Every store x every MAJ_CAT x SEG in scope. A store with no history for a segment now
    -- gets a row and reads zeros (MBQ 0 -> ST-OPT-CNT 0 -> TRF-IN 0), contributing nothing
    -- to BTM UP TRF IN — it is present for visibility, it does not change any total.
    --
    -- ponytail: CROSS JOIN, so this is stores x catsegs, not the sparse set that actually
    -- has data. With ONE category that is ~666 x 4 = 2,664 keys, fine. With "All
    -- Categories" it is 666 x ~1,300 catsegs x months, which is tens of millions of mostly
    -- empty rows — run per category, or narrow co_stores by STATUS, if that ever bites.
    SELECT s.ST_CD, cs.MAJ_CAT, cs.RNG_SEG
    FROM co_stores s
    CROSS JOIN co_catseg cs
),
co_months AS (
    -- Every month in the filtered window. Taken from the data, so "All Months" means every
    -- month present and a month selection narrows it — same universe as before.
    -- Keyed on MONTH_DATE with MIN(MONTH_YEAR) so two spellings of one month ('JUL-26' /
    -- 'JUL-2026') collapse to a single grid column instead of duplicating every row.
    SELECT MONTH_DATE, MIN(MONTH_YEAR) AS MONTH_YEAR
    FROM (SELECT MONTH_DATE, MONTH_YEAR FROM co_st_sale
          UNION
          SELECT MONTH_DATE, MONTH_YEAR FROM co_st_disp) m
    GROUP BY MONTH_DATE
),
co_grid AS (
    -- DENSE store x MAJ_CAT x SEG x MONTH grid. Added 2026-08-21 on instruction: no month
    -- may be skipped.
    --
    -- WHY THIS EXISTS. co_st used to be a FULL OUTER JOIN of sale and display, so a
    -- store-month with neither produced NO ROW — the SEG views are built
    -- `WHERE x.mv IS NOT NULL` (db-scripts/88), so a month the store did not trade simply
    -- is not there. Measured on DH24 / HD22 / M_TEES_HS / V: AUG, SEP, OCT, then FEB, MAR,
    -- APR, MAY — NOV, DEC and JAN absent, a seasonal gap for half-sleeve tees.
    --
    -- That was not only a display gap, it BROKE THE STOCK CHAIN. MSEQ is a DENSE_RANK over
    -- MONTH_DATE across the WHOLE result set, so the NOV/DEC/JAN iterations of
    -- _OPTIONS_CHAIN_LOOP still ran (other stores have those months); for this store the
    -- carry's INNER JOIN on MSEQ-1 matched nothing, ST_STK_Q was never written, and the row
    -- kept the value `final` gave it — the UPLOADED seed. Measured:
    --     OCT-26 closing   925.9
    --     FEB-27 opening 2,160.0   <- the seed, not 925.9
    -- Every gap silently reset that store's stock to the snapshot. Densifying fixes both:
    -- the month appears, and MSEQ-1 always finds a row so the carry cannot jump.
    --
    -- A gap month reads all zeros (no sale, no display -> MBQ 0 -> TRF-IN 0), so its
    -- closing equals its opening and the stock simply sits idle through the dead season,
    -- which is the intended behaviour.
    --
    -- ponytail: CROSS JOIN, so row count is keys x months rather than only the populated
    -- pairs. That is the point — the zero rows are load-bearing. If it ever costs too much,
    -- narrow it to the months between each key's own first and last active month rather
    -- than dropping the densification.
    SELECT k.ST_CD, k.MAJ_CAT, k.RNG_SEG, m.MONTH_DATE, m.MONTH_YEAR
    FROM co_keys k
    CROSS JOIN co_months m
),
co_st AS (
    -- One row per STORE x MAJ_CAT x SEG x MONTH, for EVERY month in the window (see
    -- co_grid). SEG source tables hold values in
    -- THOUSANDS, so sale/disp are shown x1000 (unit level):
    --   SEG_SALE_Q / SEG_DISP_Q = store SEG value x 1000
    --   SEG_SALE_NX_Q  = NEXT month's sale. NO LONGER part of MBQ (see below); kept
    --                    as a reported column only.
    --   ST_OPT_CNT     = ROUND(SEG_DISP_Q(x1000) / ACC_DENSITY, 0)
    --   PER_OPT_SALE_Q = SEG_SALE_Q / ST_OPT_CNT
    --   MBQ            = SEG_DISP_Q + SEG_SALE_Q                   [spec col M: =J+K]
    --                    ONE month of cover. The 2-month window (which also added
    --                    SEG_SALE_NX_Q) was retired to match "option-pr_options TEMP.xlsb".
    --                    REVIEWED AND KEPT 2026-08-14. Measured on M_JEANS (28,820
    --                    store-rows): 6,176 rows (21.4%) have DISP=0 AND SALE=0, so
    --                    MBQ=0 and the store-month drops out of the plan entirely —
    --                    TRF_IN_Q is gated to 0 by the MBQ=0 branch below, ST_OPT_CNT
    --                    is 0 and PER_OPT_MBQ is NULL, so it never reaches an option
    --                    line. 948 of those rows DO have next-month sale and would be
    --                    "rescued" by folding SEG_SALE_NX_Q back in. That was put to
    --                    the business and DECLINED: col M is J+K, and a store with no
    --                    display and no current-month sale has nothing to plan for.
    --                    So the 21% dropout is INTENDED, not a gap. Do not add
    --                    SEG_SALE_NX_Q to MBQ without re-opening that decision.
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
           ISNULL(acc.OPT_DISP_Q, 0)                AS ACC_DENSITY,
           ISNULL(acc.SSN, '')                      AS SSN,
           ISNULL(sa.SEG_SALE_Q, 0) * 1000.0        AS SEG_SALE_Q,
           ISNULL(nx.SEG_SALE_Q, 0) * 1000.0        AS SEG_SALE_NX_Q,
           ISNULL(di.SEG_DISP_Q, 0) * 1000.0        AS SEG_DISP_Q,
           ROUND(ISNULL(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0) AS ST_OPT_CNT,
           ISNULL(sa.SEG_SALE_Q, 0) * 1000.0
             / NULLIF(ROUND(ISNULL(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0), 0) AS PER_OPT_SALE_Q,
           -- MBQ = DISP-Q + CM-SALE-Q  [spec col M, =+J2+K2]. TWO terms.
           -- NM-SALE-Q is NOT part of MBQ. Business rule, given repeatedly and final.
           -- SEG_SALE_NX_Q stays a REPORTED column only (NM-SALE-Q on the grid).
           --
           -- KNOWN, ACCEPTED DIVERGENCE FROM THE WORKBOOK — do not "fix" it:
           -- the cached data in "option-pr_options.xlsb" was produced with a THREE-term
           -- MBQ, so the workbook's own numbers cannot be reproduced under this rule.
           -- For DH24 / M_JEANS / E / JUL-2026:
           --   BTM UP TRF IN   2-term -> 17,498    3-term -> 33,083.2 (= the workbook)
           --   TTL-DC-ST-Q     21,112
           -- Under two terms demand (17,498) is BELOW supply (21,112), so REV DC-STK
           -- covers TRF-IN exactly, PUR-Q is 0, and PUR ST-CNT / PUR OP-QTY read 0 for
           -- that month where the workbook shows 176 / 3,499. That is the expected
           -- consequence of this rule, not a bug. Months where demand exceeds supply
           -- (e.g. FEB-2027) still purchase normally.
           (ISNULL(sa.SEG_SALE_Q, 0) + ISNULL(di.SEG_DISP_Q, 0)) * 1000.0 AS MBQ,
           (ISNULL(sa.SEG_SALE_Q, 0) + ISNULL(di.SEG_DISP_Q, 0)) * 1000.0
             / NULLIF(ROUND(ISNULL(di.SEG_DISP_Q, 0) * 1000.0 / NULLIF(acc.OPT_DISP_Q, 0), 0), 0) AS PER_OPT_MBQ
    -- The GRID drives the row set now, not the sale/display tables — that is what keeps a
    -- dead month on the grid. Both measures are LEFT JOINed and every read of them is
    -- already ISNULL'd, so a gap month lands as zeros rather than vanishing.
    FROM co_grid g
    LEFT JOIN co_st_sale sa
      ON sa.ST_CD = g.ST_CD AND sa.MAJ_CAT = g.MAJ_CAT
     AND sa.RNG_SEG = g.RNG_SEG AND sa.MONTH_DATE = g.MONTH_DATE
    LEFT JOIN co_st_disp di
      ON di.ST_CD = g.ST_CD AND di.MAJ_CAT = g.MAJ_CAT
     AND di.RNG_SEG = g.RNG_SEG AND di.MONTH_DATE = g.MONTH_DATE
    -- NEXT month's sale for the same store x maj_cat x seg (reported as NM-SALE-Q)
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
        FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
        GROUP BY MAJ_CAT
    ) acc
      ON acc.MAJ_CAT = g.MAJ_CAT
    -- store name + RDC code/name from the store master
    LEFT JOIN dbo.ST_MASTER sm WITH (NOLOCK)
      ON sm.ST_CD = g.ST_CD
)
"""
_STAGE2_TAIL = _fill_max_opt(_STAGE2_TAIL)

# The options view depends on the Transfer-In Sub-Level SEG tables — checked before running.
# MTF_SUB_DC_STK_SEG and MTF_SUB_ST_STK_SEG joined the list when co_dcg / co_stk moved onto
# them (2026-08-21): a LEFT JOIN to a missing table would have printed DC or opening stock as
# a silent 0 on every row, which reads as a plausible "the DC is empty" / "the stores are
# empty" instead of "the input is not loaded".
_MTF_TABLES = ('MTF_REV_SALE_QTY_SEG', 'MTF_REV_DISP_QTY_SEG',
               'MTF_SUB_DC_STK_SEG', 'MTF_SUB_ST_STK_SEG',
               # GRT CONS % moved onto this upload (2026-08-25). Listed so a missing table
               # says so instead of falling through to 25% on every row.
               'MTF_GRT_CONTRIBUTION_LONG')

# Covering indexes on the SEG tables: speed the co_st aggregation and the header
# value-dropdown queries. Created once per process (idempotent IF NOT EXISTS).
_seg_idx_ensured = False


def _ensure_seg_indexes(conn):
    global _seg_idx_ensured
    if _seg_idx_ensured:
        return
    _seg_idx_ensured = True
    stmts = [
        """IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_MTF_RSQS_KEY' AND object_id=OBJECT_ID('dbo.MTF_REV_SALE_QTY_SEG'))
           CREATE INDEX IX_MTF_RSQS_KEY ON dbo.MTF_REV_SALE_QTY_SEG (MAJ_CAT, SUB_VALUE, MONTH_YEAR, RDC_CD)
           INCLUDE (ST_CD, SALE_QTY, CONT_PCT)""",
        """IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_MTF_RDQS_KEY' AND object_id=OBJECT_ID('dbo.MTF_REV_DISP_QTY_SEG'))
           CREATE INDEX IX_MTF_RDQS_KEY ON dbo.MTF_REV_DISP_QTY_SEG (MAJ_CAT, SUB_VALUE, MONTH_YEAR, RDC_CD)
           INCLUDE (ST_CD, REV_DISP_QTY, CONT_PCT)""",
    ]
    cur = conn.cursor()
    for s in stmts:
        try:
            cur.execute(s)
            conn.commit()
        except Exception:
            # Do NOT un-set the flag. Since db-scripts/88 these two names are VIEWS over the
            # *_W wide tables, and CREATE INDEX on a non-schemabound view can never succeed —
            # re-setting the flag re-tried two doomed DDL round-trips on EVERY request. The
            # wide bases already carry IX_*_W_CAT (MAJ_CAT, ST_CD), so nothing is lost; this
            # only still fires on deployments where the SEG names are real tables.
            pass
    cur.close()


def _mtf_tables_ready(conn):
    # sys.OBJECTS with type U or V, not sys.tables: since db-scripts/88 these two are long-shaped
    # VIEWS over the wide MTF_REV_*_SEG_W bases, so a sys.tables probe reports both as missing and
    # the run dies with "upload them first" on a database that has the data.
    cur = conn.cursor()
    ph = ', '.join('?' * len(_MTF_TABLES))
    cur.execute(
        f"SELECT name FROM sys.objects WHERE schema_id = SCHEMA_ID('dbo') "
        f"AND type IN ('U','V') AND name IN ({ph})",
        list(_MTF_TABLES))
    have = {r[0] for r in cur.fetchall()}
    cur.close()
    return [t for t in _MTF_TABLES if t not in have]

# ── Per-view final SELECT (appended after the shared tail) ────────────────────
_VIEW_FINAL = {
    'majcat': """
, final AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, ST_CNT,
           MAX_OPT_PR_Q, AVG_OPT_PR_Q, MIN_OPT_PR_Q,
           RNG1_PR_Q, RNG2_PR_Q, RNG3_PR_Q, RNG4_PR_Q
    FROM co_majcat
)""",
    'options': """
, co_stk AS (
    -- Store opening stock (spec col Q) — the SEED only. This is month 1's OP-ST-STK; every
    -- later month's opening is the previous month's BGT-ST CL-STK-Q, written by
    -- _OPTIONS_CHAIN_LOOP step (1). So this CTE sets the start of the chain, nothing else.
    --
    -- SOURCE CHANGED 2026-08-21 on instruction: dbo.MTF_SUB_ST_STK_SEG (the "Store
    -- Sub-Stock (SEG)" snapshot), NOT dbo.OPT_PR_ST_STK. The latter is fed by a MANUAL,
    -- UPSERT-ONLY sync ("stores the snapshot does not cover keep their value"), so rows for
    -- stores that have left the snapshot are never cleared and the total only ever grows.
    -- Measured on M_TEES_HS, snapshot 2026-08-19:
    --     MTF_SUB_ST_STK_SEG   1,354.60 over 1,568 rows   <- the real snapshot
    --     OPT_PR_ST_STK        1,380.05 over 2,688 rows   <- +1,120 orphan store rows
    -- Reading the snapshot directly needs no sync and cannot accumulate orphans.
    --
    -- x1000: this table is in THOUSANDS, same as the old one and as co_st / co_stk,
    -- so every column on this view stays unit-level.
    -- Latest SNAP_DATE only — the table keeps history, so an unfiltered SUM would add
    -- every snapshot together.
    SELECT ST_CD, MAJ_CAT, RNG_SEG,
           SUM(CAST(STK_QTY AS FLOAT)) * 1000.0 AS ST_STK_Q
    FROM (
        SELECT ST_CD, MAJ_CAT, SUB_VALUE AS RNG_SEG, STK_QTY,
               ROW_NUMBER() OVER (PARTITION BY ST_CD, MAJ_CAT, SUB_VALUE
                                  ORDER BY SNAP_DATE DESC) AS rn
        FROM dbo.MTF_SUB_ST_STK_SEG WITH (NOLOCK)
        WHERE (@maj_cat IS NULL OR MAJ_CAT   IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
          AND (@rng_seg IS NULL OR SUB_VALUE IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
    ) s
    WHERE s.rn = 1
    GROUP BY ST_CD, MAJ_CAT, RNG_SEG
),
co_need AS (
    -- [spec col T] per store x MAJ_CAT x SEG x MONTH row: each month row is its own
    -- Excel window (row MBQ = disp + this month's sale) minus store stock, floored 0.
    -- This IS the TRF-IN Stk Q column.
    -- Excel subtracts AO (NET OP-STK-Q) here, not AM. AO = MAX(AM - NT-ACT, 0) and
    -- NT-ACT is identically 0, so subtracting the opening stock directly is the same
    -- number. If NT-ACT ever becomes non-zero this must subtract NET_OP_STK_Q instead.
    SELECT c.*,
           ISNULL(k.ST_STK_Q, 0) AS ST_STK_Q0,
           CASE WHEN c.MBQ = 0 THEN 0
                WHEN c.MBQ - ISNULL(k.ST_STK_Q, 0) > 0 THEN c.MBQ - ISNULL(k.ST_STK_Q, 0)
                ELSE 0 END AS TRF_IN_Q
    FROM co_st c
    LEFT JOIN co_stk k
      ON k.ST_CD = c.ST_CD AND k.MAJ_CAT = c.MAJ_CAT AND k.RNG_SEG = c.RNG_SEG
),
co_btm AS (
    -- [spec col U] BTM UP TRF IN = Σ TRF-IN Stk Q over the stores of the same
    -- RDC x MAJ_CAT x SEG x MONTH — month-wise bottom-up demand.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, SUM(TRF_IN_Q) AS BTM_UP_Q
    FROM co_need
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE
),
co_dcg AS (
    -- [spec col V] DC stock per RDC x MAJ_CAT x RNG_SEG. Keyed on RDC_CD
    -- ('DH24' / 'DW01'), which is what co_alloc joins on.
    --
    -- THE KEY WAS WRONG UNTIL 2026-09-18. This CTE used to alias RDC_CD to GRT_CD and
    -- co_alloc joined that to c.RDC_NM, because the RETIRED source (OPT_PR_DC_GRT_STK)
    -- keyed on the RDC NAME. The SEG snapshot keys on the CODE, so 'DH24' was compared
    -- against 'FRKH' and nothing ever matched -- DC stock and the GRT pool both arrived as
    -- 0 on every row, zeroing TTL-DC, GRT-CONS-Q, REV DC-STK and BGT-DC CL-STK-Q and
    -- leaving FINAL PUR Q as the undiscounted TRF-IN-Q. Measured on the Snowflake twin,
    -- which carries the same join: 0 of 15,152,832 stored rows had a non-zero DC_STK_Q.
    -- The GRT_CD alias is gone so the column cannot drift from its key again.
    --
    -- SOURCE CHANGED 2026-08-21 on instruction: dbo.MTF_SUB_DC_STK_SEG (the "DC
    -- Sub-Stock (SEG)" snapshot), NOT dbo.OPT_PR_DC_GRT_STK. The old table is fed only
    -- by a manual 'DC_STK & GRT STK-Q.xlsx' upload and had drifted badly — measured on
    -- FRKH / M_TEES_HS the two disagreed on every segment:
    --     seg   SEG snapshot (x1000)   OPT_PR_DC_GRT_STK
    --      E         103,210               147,684
    --      P          83,590               115,695
    --      SP         16,340                 6,527   <- the "lumpsum 6527" on the grid
    --      V          30,620               128,185
    -- The store side already reads the SEG snapshot (OPT_PR_ST_STK has a Sync button off
    -- MTF_SUB_ST_STK_SEG); the DC side had no such path, so it silently served whatever
    -- was last uploaded. Reading the snapshot directly needs no sync and cannot go stale.
    --
    -- x1000: this table is in THOUSANDS (measured avg 5.45, max 338.95) whereas
    -- OPT_PR_DC_GRT_STK was in units (avg 5,725, max 173,409). Same scaling as
    -- co_stk / co_st, so every column on the view stays unit-level.
    --
    -- Latest SNAP_DATE only — the table is a dated snapshot and keeps history, so
    -- without this the SUM would add every snapshot together.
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
        FROM dbo.MTF_SUB_DC_STK_SEG WITH (NOLOCK)
        WHERE (@maj_cat IS NULL OR MAJ_CAT   IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
          AND (@rng_seg IS NULL OR SUB_VALUE IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
    ) d
    WHERE d.rn = 1
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG
),
co_grtpct AS (
    -- [Excel col 15] GRT CONS %, from the Transfer-In (Monthly) "GRT Contribution %"
    -- upload -- GRT-CONS%.xlsx -> dbo.MTF_GRT_CONTRIBUTION_LONG, keyed SEASON x MONTH.
    -- It replaced dbo.OPT_PR_GRT_CONS_PCT (RDC x MAJ_CAT x SEG x MONTH), which held FY
    -- 2027-28 only and therefore fed the 25% fallback to every FY 2026-27 row.
    --
    -- The chain's SSN comes from PRODUCT_MASTER, one SSN per MAJ_CAT (co_st), so a
    -- season-grain % lands on every store row of the cluster-month unambiguously.
    --
    -- Joined on MONTH_DATE, not MONTH_YEAR: the chain carries two spellings of a month
    -- ('JUL-26' / 'JUL-2026' -- see co_grid) while this table always writes the 1st,
    -- so a text join would silently miss whichever spelling the grid picked.
    SELECT UPPER(LTRIM(RTRIM(SSN))) AS SSN, MONTH_DATE AS MD,
           MAX(CAST(GRT_PCT AS FLOAT)) AS CONS_PCT
    FROM dbo.MTF_GRT_CONTRIBUTION_LONG WITH (NOLOCK)
    WHERE MONTH_DATE IN (SELECT DISTINCT MONTH_DATE FROM co_st)
    GROUP BY UPPER(LTRIM(RTRIM(SSN))), MONTH_DATE
),
co_alloc AS (
    -- The cluster-level inputs to the GRT / DC block, joined once. GRT-CONS-Q [AB] is
    -- COMPUTED here, not read: it was the uploaded OPT_PR_GRT_CONSIDERATION figure until
    -- the workbook's own formula was read out of "option-pr_options TEMP.xlsb" (sheet
    -- ST-OPT TRF, row 4) with Excel COM:
    --
    --     AB = +MIN( V*30%% , Y , MAX(X-Z,0)*AA )
    --          V  = BTM UP TRF IN   cluster demand -> release at most 30%% of it
    --          Y  = OP GRT QTY      the pool opening -> cannot release what is not there
    --          X  = TTL GRT Q       the pool
    --          Z  = NT-ACT-GRT      the pool's non-active slice
    --          AA = GRT CONS %%      the consideration %% for this season x month
    --
    -- so the third cap is the ACTIVE pool times the consideration %%. An older comment here
    -- claimed that cap needed BGT-DC-CL-MBQ and therefore could not be computed — the
    -- workbook says otherwise, and all five inputs are already on the row. Y is the pool
    -- OPENING, so month 1 uses X (`final` sets OP_GRT_QTY = TTL GRT Q) and months 2+ are
    -- re-derived by the chain loop once that opening has moved.
    --
    -- MIN() over three columns of ONE row, not an aggregate: hence the VALUES table.
    -- NT_ACT_GRT_U is aliased because `final` displays it as NT-ACT GRT STK, but the third
    -- cap must inline the same expression — SQL cannot reference an alias from its own
    -- SELECT list.
    SELECT c.*,
           ISNULL(b.BTM_UP_Q, 0)                                  AS BTM_UP_U,
           ISNULL(d.GRT_TTL_Q, 0)                                 AS GRT_TTL_U,
           ISNULL(d.GRT_TTL_Q, 0)
             * CASE WHEN c.SSN IN ('S', 'OC', 'A') THEN 0.10 ELSE 0.30 END AS NT_ACT_GRT_U,
           ISNULL(gp.CONS_PCT, 0.25)                            AS GRT_CONS_PCT_U,
           ISNULL(d.DC_STK_Q, 0)                                  AS DC_U,
           (SELECT MIN(v) FROM (VALUES
              (ISNULL(b.BTM_UP_Q, 0) * 0.30),
              (ISNULL(d.GRT_TTL_Q, 0)),
              (CASE WHEN ISNULL(d.GRT_TTL_Q, 0)
                       - ISNULL(d.GRT_TTL_Q, 0)
                         * CASE WHEN c.SSN IN ('S', 'OC', 'A') THEN 0.10 ELSE 0.30 END > 0
                    THEN ISNULL(d.GRT_TTL_Q, 0)
                       - ISNULL(d.GRT_TTL_Q, 0)
                         * CASE WHEN c.SSN IN ('S', 'OC', 'A') THEN 0.10 ELSE 0.30 END
                    ELSE 0 END * ISNULL(gp.CONS_PCT, 0.25))
            ) AS t(v))                                            AS GRT_U
    FROM co_need c
    LEFT JOIN co_btm b
      ON b.RDC_CD = c.RDC_CD AND b.MAJ_CAT = c.MAJ_CAT AND b.RNG_SEG = c.RNG_SEG
     AND b.MONTH_DATE = c.MONTH_DATE
    LEFT JOIN co_dcg d
      ON d.RDC_CD = c.RDC_CD AND d.MAJ_CAT = c.MAJ_CAT AND d.RNG_SEG = c.RNG_SEG
    LEFT JOIN co_grtpct gp
      ON gp.SSN = UPPER(LTRIM(RTRIM(c.SSN))) AND gp.MD = c.MONTH_DATE
),
co_supply AS (
    -- [spec cols AC, AD] Cluster supply, then this store's pro-rata share of it:
    --     AC = OP-DC-STK-Q + GRT-CONS-Q
    --     AD = MAX(IFERROR(T/V, 0) * MIN(V, AC), 0)
    -- Its own CTE because both read GRT_U, which co_alloc has only just aliased.
    --
    -- REV_DC_RAW is deliberately left NULL when BTM_UP is 0 rather than being ISNULL'd
    -- here. The purchase columns below subtract it, and NULL propagation is what makes
    -- them fall through to 0. ISNULL it only where a value is DISPLAYED (Excel's
    -- IFERROR(...,0)).
    SELECT a.*,
           a.GRT_U + a.DC_U AS TTL_DC_U,
           a.TRF_IN_Q / NULLIF(a.BTM_UP_U, 0)
             * IIF(a.BTM_UP_U < a.GRT_U + a.DC_U,
                   a.BTM_UP_U, a.GRT_U + a.DC_U) AS REV_DC_RAW
    FROM co_alloc a
),
co_purq AS (
    -- [spec col Z] PUR-Q = MROUND(MAX(T - Y, 0), 1).
    -- Computed ONCE here instead of being re-derived by every column that needs it.
    -- The workbook chains Z -> AA -> AB by CELL REFERENCE (AB is =+IFERROR(Z2/AA2,0),
    -- not a re-computation), and SQL cannot reference an alias from its own SELECT
    -- list — so the chain becomes one CTE per link. Before this, the CEILING(ROUND(...))
    -- expression appeared FOUR times per engine (twice in `final`, twice inside
    -- co_opt_st) and any edit had to be made in all four or the columns would disagree.
    SELECT a.*,
           ROUND(CASE WHEN a.TRF_IN_Q - a.REV_DC_RAW > 0
                      THEN (a.TRF_IN_Q - a.REV_DC_RAW)
                      ELSE 0 END, 0) AS PUR_Q
    FROM co_supply a
),
co_pur AS (
    -- [spec col AA] PUR-OPT-CNT = CEILING.MATH(IFERROR(Z/P, 0), 1), off the ROUNDED Z.
    SELECT p.*,
           CEILING(p.PUR_Q / NULLIF(p.PER_OPT_MBQ, 0)) AS PUR_OPT_CNT
    FROM co_purq p
),
final AS (
    -- Fully MONTH-WISE TRF-IN / purchase block: every row is one Excel window
    -- (store x MAJ_CAT x SEG x MONTH), mirroring the ST-TRF-IN PLAN month block.
    --   NT_ACT_STK_Q  [R]  = C-ART STK x season% x 0  -> always 0
    --   NET_OP_STK_Q  [S]  = MAX(opening - NT-ACT, 0)                    (units)
    --   TRF_IN_STK_Q  [T]  = IF(MBQ=0, 0, MAX(MBQ - NET OP-STK-Q, 0))    (units)
    --   BTM_UP_TRF_IN [U]  = Σ TRF-IN over the month's stores in the cluster
    --   DC_STK_Q [V] / GRT_Q [W] / TTL_DC_STK_Q [X] = GRT + DC
    --   REV_DC_STK    [Y]  = the allocation from co_alloc                (units)
    --   FINAL_PUR_Q   [Z]  = MROUND(MAX(T - Y, 0), 1)
    --   PUR_Q_OPT     [AA] = CEILING(Z / per-option MBQ)  (a COUNT — "PUR-OPT-CNT")
    --   PUR_PER_OPT_Q [AB] = Z / PUR-OPT-CNT (shown as "PER-OPT-PUR-Q")
    --   NET_ST_CL_STK_Q [AD] = MAX(T + S - K, 0), per row — and it IS the next month's
    --                            OP-ST-STK (the chain loop carries it, month 1 excepted)
    --   BGT_DC_CL_STK_Q [AE] = ROUND(MAX(X - Σ Y over the cluster, 0), 0)
    -- Units: EVERY column on this view is in UNITS. The whole co_alloc chain already
    -- works in units (the GRT pool is x1000'd at source in co_dcg), so the DC-side columns
    -- used to be divided by 1000 purely for DISPLAY — which put them on a different
    -- scale from TRF-IN-Q and REV DC-STK sitting right beside them, and printed a real
    -- purchase need of 356 units as "PUR-Q 0.36". The divisors are gone; nothing about
    -- the arithmetic changed, only what reaches the grid.
    SELECT a.RDC_CD, a.RDC_NM, a.ST_CD, a.ST_NM, a.MAJ_CAT,
           -- SSN (season) sits beside MAJ_CAT because it IS a property of MAJ_CAT
           -- (PRODUCT_MASTER, one per category) and it now drives two columns on this
           -- view: NT-ACT GRT STK's season factor and the GRT CONS % lookup.
           a.SSN,
           a.RNG_SEG, a.ACC_DENSITY, a.MONTH_YEAR,
           a.MONTH_DATE,   -- real date behind MONTH_YEAR — used to sort months chronologically
           a.SEG_CONT_PCT, a.SEG_SALE_Q, a.SEG_SALE_NX_Q, a.SEG_DISP_Q,
           a.ST_OPT_CNT, a.PER_OPT_SALE_Q, a.MBQ, a.PER_OPT_MBQ,
           a.ST_STK_Q0                               AS ST_STK_Q,
           -- [spec col R] C-ART STK x IF(SSN in A/S, 100%, 50%) x 0. We hold neither
           -- input, and the trailing x0 zeroes it in Excel too, so it is a literal 0.
           CAST(0.0 AS FLOAT)                        AS NT_ACT_STK_Q,
           -- [spec col S] MAX(opening - NT-ACT, 0). NT-ACT is 0, so this equals OP-ST-STK
           -- today; it exists so the lineage is right if NT-ACT ever becomes non-zero.
           CASE WHEN a.ST_STK_Q0 > 0 THEN a.ST_STK_Q0 ELSE 0 END AS NET_OP_STK_Q,
           a.TRF_IN_Q                                AS TRF_IN_STK_Q,
           a.BTM_UP_U                                AS BTM_UP_TRF_IN,
           a.DC_U                                    AS DC_STK_Q,
           -- TTL GRT Q: the whole GRT stock pool for this cluster, from the DC
           -- Sub-Stock (SEG) snapshot (co_dcg) -- same scan and same vintage as
           -- OP-DC-STK-Q, so the two pool columns cannot disagree about their as-of date.
           a.GRT_TTL_U                               AS TTL_GRT_Q,
           -- OP GRT QTY: month 1 opens on the full pool; every later month opens on the
           -- PREVIOUS month's BGT-GRT CL-STK-Q -- written by _OPTIONS_CHAIN_LOOP step 1c,
           -- exactly as OP-DC-STK-Q is carried from BGT-DC CL-STK-Q.
           a.GRT_TTL_U                               AS OP_GRT_QTY,
           -- [Excel col Z] NT-ACT GRT STK = TTL GRT Q x season factor: the
           -- non-active slice of the pool -- stock that exists but is not available to
           -- release. 10%% for the short seasons (S / OC / A), 30%% otherwise. Same split
           -- the Purchase Plan applies, purchase_plan_month.py:143. Computed in co_alloc
           -- because GRT-CONS-Q's third cap needs it too.
           a.NT_ACT_GRT_U                            AS NT_ACT_GRT_STK,
           -- [Excel col 15] GRT CONS %% for this month, a FRACTION (0.35 = 35%%), from the
           -- GRT Contribution %% upload (MTF_GRT_CONTRIBUTION_LONG) matched on this row's
           -- SEASON x MONTH -- or 25%% where that upload has no row for the season.
           a.GRT_CONS_PCT_U                          AS GRT_CONS_PCT,
           -- [Excel col AB] GRT-CONS-Q = MIN(BTM UP TRF IN x 30%%, OP GRT QTY,
           -- MAX(TTL GRT Q - NT-ACT GRT STK, 0) x GRT CONS %%) -- computed in co_alloc.
           -- Month 1 only; the chain loop re-derives it for months 2+ once BTM UP and the
           -- pool opening have moved.
           a.GRT_U                                   AS GRT_Q,
           a.TTL_DC_U                                AS TTL_DC_STK_Q,
           -- [spec col Y] what this store actually RECEIVES out of DC + GRT. Units, so
           -- it reads on the same scale as TRF-IN-Q (it equals TRF-IN when supply
           -- covers cluster demand, and is strictly less when the DC is short).
           ISNULL(a.REV_DC_RAW, 0)                   AS REV_DC_STK,
           -- [spec col Z]  =MROUND(MAX(T2-Y2,0),1)          -- computed in co_purq
           a.PUR_Q                                    AS FINAL_PUR_Q,
           -- [spec col AA] =+CEILING.MATH(IFERROR(Z2/P2,0),1) -- computed in co_pur
           a.PUR_OPT_CNT                              AS PUR_Q_OPT,
           -- [spec col AB] =+IFERROR(Z2/AA2,0) — literally Z / AA, by reference to the
           -- two columns above, exactly as the workbook divides cell Z2 by cell AA2.
           ISNULL(a.PUR_Q / NULLIF(a.PUR_OPT_CNT, 0), 0) AS PUR_PER_OPT_Q,
           -- [spec col AC] BGT-NT ACT-Q: closing twin of NT ACT-Q, also x0 -> literal 0.
           CAST(0.0 AS FLOAT)                         AS BGT_NT_ACT_Q,
           -- NET-ST CL-STK-Q [spec col AD] = MAX(T + S - K, 0), units:
           --   TRF-IN-Q + NET OP-STK-Q - CM-SALE-Q
           -- Workbook FORMULA (row 2, via Excel COM): =+MAX(T2+S2-K2,0)
           -- It is TRF-IN-Q (what was ASKED for), not REV DC-STK. An earlier pass
           -- swapped it to Y off the sheet's cached values, which are stale — see the
           -- note on FINAL_PUR_Q. Reverted to the formula.
           -- Computed PER ROW from this month's own opening. For MSEQ = 1 that opening is
           -- the uploaded OPT_PR_ST_STK; for every later month _OPTIONS_CHAIN_LOOP replaces
           -- it with THIS column from the previous month (the carry restored 2026-08-20).
           -- Adds TRF_IN_Q (what was ASKED for, spec col T), not REV_DC_RAW (what actually
           -- arrived). The old chained version deliberately used REV_DC_RAW because crediting
           -- unshipped stock would compound into later months — with no carry-forward there is
           -- nothing left to compound, so the workbook's T is used as written.
           -- Displayed as "BGT-ST CL-STK-Q"; the key stays NET_ST_CL_STK_Q.
           CASE WHEN (a.TRF_IN_Q + (CASE WHEN a.ST_STK_Q0 > 0 THEN a.ST_STK_Q0 ELSE 0 END)
                      - a.SEG_SALE_Q) > 0
                THEN (a.TRF_IN_Q + (CASE WHEN a.ST_STK_Q0 > 0 THEN a.ST_STK_Q0 ELSE 0 END)
                      - a.SEG_SALE_Q)
                ELSE 0 END                            AS NET_ST_CL_STK_Q,
           -- [spec col AE] DC stock left after every store in the cluster has drawn its
           -- share: ROUND(MAX(X - SUMIFS(Y, RDC, MajCat, Seg, Month), 0), 0), units.
           ROUND(CASE WHEN a.TTL_DC_U - SUM(ISNULL(a.REV_DC_RAW, 0))
                        OVER (PARTITION BY a.RDC_CD, a.MAJ_CAT, a.RNG_SEG, a.MONTH_DATE) > 0
                      THEN (a.TTL_DC_U - SUM(ISNULL(a.REV_DC_RAW, 0))
                        OVER (PARTITION BY a.RDC_CD, a.MAJ_CAT, a.RNG_SEG, a.MONTH_DATE))
                      ELSE 0 END, 0)                  AS BGT_DC_CL_STK_Q,
           -- BGT-GRT CL-STK-Q: what is left in the GRT POOL after this month's
           -- consideration has been released out of it = MAX(OP GRT QTY - GRT Q, 0).
           -- It IS next month's OP GRT QTY.
           --
           -- It nets against GRT_Q (the release), NOT against REV DC-STK. REV DC-STK
           -- draws on TTL-DC-ST-Q, which ALREADY contains GRT_Q -- netting the shipment
           -- here as well would take the same units out of the pool twice, and the DC
           -- closing (BGT-DC CL-STK-Q, above) is where the shipment is netted.
           CASE WHEN a.GRT_TTL_U - a.GRT_U > 0
                THEN a.GRT_TTL_U - a.GRT_U ELSE 0 END AS BGT_GRT_CL_STK_Q
    FROM co_pur a
)""",
    'optionpr': """
, co_ttl_cluster AS (
    -- TTL_OPT IS A CLUSTER DECISION AND IS MONTH-INDEPENDENT.
    --
    -- It used to be grouped WITH the month, which made the option range shrink and
    -- grow month to month off nothing but that month's display: measured on
    -- M_JEANS / seg E, DH24 ran 30 (OCT-26) to 166 (APR-27) and DW01 ran 34 to 105.
    -- The range — how many options the cluster carries — is decided for the
    -- RDC x MAJ_CAT x RNG_SEG, not re-decided every month, so the month is out of
    -- this GROUP BY. Corrected on instruction 2026-08-14.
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
    -- One row per store in the comb PER MONTH, so the grain matches co_ttl and a store
    -- only counts toward the months it trades in. Reads co_alloc (not co_st) because the
    -- purchase-side pair below needs the DC allocation:
    --   ST_OPT_CNT     = 'ST-TRF-IN PLAN'!AG "BGT-OP DISP-OPT" = MROUND(DISP-Q / ACC, 1)
    --   PER_OPT_SALE_Q = 'ST-TRF-IN PLAN'!AH "PER-OPT SALE-Q"
    --   PUR_Q_OPT      = 'ST-TRF-IN PLAN'!AW "PUR-Q OPT"     = CEILING(PUR-Q / Per-Opt MBQ)
    --   PUR_PER_OPT_Q  = 'ST-TRF-IN PLAN'!AX "PUR-Q PER OPT" = PUR-Q / PUR-Q OPT
    -- Both now come STRAIGHT from co_pur, the same columns the Options tab shows, so
    -- the two tabs cannot disagree. They used to be re-derived here inside a wrapper
    -- subquery — a third and fourth copy of the same CEILING(ROUND(...)) expression,
    -- which is exactly how the two tabs would drift apart after an edit to one of them.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD,
           MAX(ISNULL(ST_OPT_CNT, 0))                                  AS ST_OPT_CNT,
           MAX(ISNULL(PER_OPT_SALE_Q, 0))                              AS PER_OPT_SALE_Q,
           MAX(ISNULL(PUR_OPT_CNT, 0))                                 AS PUR_Q_OPT,
           MAX(ISNULL(PUR_Q / NULLIF(PUR_OPT_CNT, 0), 0))              AS PUR_PER_OPT_Q
    FROM co_pur
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD
),
final AS (
    -- expand: TTL_OPT = 12 -> option lines 001..012 for that seg, within each month.
    -- Every column is a COUNTIFS/SUMIFS over the stores of this RDC x MAJ_CAT x RNG_SEG
    -- x MONTH, gated on "this store still needs an option this deep into the range"
    -- (>= OPT NO). Matching 'CO-OPTION PLAN' cols Y..AB of the VER.0068 workbook, whose
    -- $Q (CO OPT) is our OPT_NO and whose $A / $L (RDC / NAT-COMB) are our RDC_CD /
    -- MAJ_CAT+RNG_SEG. The workbook repeats the four across the sheet (Y..AB = month 1,
    -- AC..AF = month 2, ...); our layout is LONG, so they are four columns on a row that
    -- already carries its own Month.
    --   Y  BGT-OP ST-CNT = COUNTIFS(AG >= optNo)
    --   Z  BGT-OP SALE-Q = SUMIFS(AH, AG >= optNo)
    --   AA PUR ST-CNT    = COUNTIFS(AW >= optNo)
    --   AB PUR OP-QTY    = SUMIFS(AX, AW >= optNo)
    --
    -- OP_ST_CONT REMOVED 2026-08-14. It was a second alias for the SAME expression as
    -- BGT_OP_ST_CNT — character-for-character identical, so the grid carried one number
    -- in two columns under two names. There is only one COUNTIFS in the workbook (col Y);
    -- the duplicate was ours. BGT_OP_ST_CNT is the one that matches the workbook's label
    -- and is the one kept. Do not re-add an alias for it.
    SELECT t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT,
           RIGHT('000' + CAST(n.n AS VARCHAR(3)), 3) AS OPT_NO,
           COUNT(CASE WHEN s.ST_OPT_CNT >= n.n THEN s.ST_CD END)  AS BGT_OP_ST_CNT,
           ISNULL(SUM(CASE WHEN s.ST_OPT_CNT >= n.n
                           THEN s.PER_OPT_SALE_Q END), 0)         AS BGT_OP_SALE_Q,
           COUNT(CASE WHEN s.PUR_Q_OPT   >= n.n THEN s.ST_CD END) AS PUR_ST_CNT,
           ISNULL(SUM(CASE WHEN s.PUR_Q_OPT >= n.n
                           THEN s.PUR_PER_OPT_Q END), 0)          AS PUR_OP_QTY
    FROM co_ttl t
    JOIN nums n ON n.n <= t.TTL_OPT
    -- NOT filtered in the join: the two gates differ per column, so they are applied as
    -- conditional aggregates instead (one pass over the cluster, not two joins).
    LEFT JOIN co_opt_st s
      ON s.RDC_CD = t.RDC_CD AND s.MAJ_CAT = t.MAJ_CAT AND s.RNG_SEG = t.RNG_SEG
     AND s.MONTH_DATE = t.MONTH_DATE
    GROUP BY t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT, n.n
)""",
    'batta': """
, final AS (
    SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR,
           OPT_NO,
           OPT_SEQ                                          AS SEG_RANK,
           OPT_ST_CNT                                       AS ST_CNT,
           OPT_PR_Q                                         AS PR_OPT_Q,
           RIGHT('00000' + CAST(CAST(OPT_PR_Q AS INT) AS VARCHAR(8)), 5) AS ART_SNO,
           CAST(0.0 AS FLOAT)                               AS BATTA_MJ,
           CONCAT(OPT_NO, '/', TTL_OPT)                     AS BATTA_MJ_SEG,
           OPT_PR_Q                                         AS OPT_PR,
           CASE WHEN OPT_PR_Q > 0 THEN 'ACT' ELSE 'IN-ACT' END AS STATUS
    FROM co_opt
)""",
}

# The Option PR view reads co_alloc (for the purchase-side pair, CO-OPTION PLAN cols AA/AB),
# but co_stk..co_alloc are defined inside the OPTIONS block. Splice that shared prefix in front
# of the optionpr block instead of duplicating ~70 lines of CTEs that would then drift apart.
# Costs Option PR the full allocation chain — unavoidable, since PUR ST-CNT / PUR OP-QTY are
# defined off the DC allocation.
_ALLOC_MARKER = '\nfinal AS ('
assert _VIEW_FINAL['options'].count(_ALLOC_MARKER) == 1, 'options CTE shape changed — fix the splice'
_ALLOC_PREFIX = _VIEW_FINAL['options'].split(_ALLOC_MARKER)[0].rstrip()      # ends with '),'
_VIEW_FINAL['optionpr'] = (
    _ALLOC_PREFIX + '\n' + _VIEW_FINAL['optionpr'].lstrip().lstrip(',').lstrip()
)

_VIEW_ORDER = {
    'majcat':   'MAJ_CAT, RNG_SEG, MONTH_YEAR',
    'options':  'RDC_CD, ST_CD, MAJ_CAT, RNG_SEG, MONTH_DATE',
    'optionpr': 'RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, OPT_NO',
    'batta':    'MAJ_CAT, RNG_SEG, SEG_RANK',
}


# ── Options view: NET-ST CL-STK-Q carry-forward chain ─────────────────────────
# Excel ST-TRF-IN PLAN is WIDE — months are 23-column blocks — and the closing-stock
# column (spec col AD) of one block feeds the opening stock (spec col Q) of the next:
#     AY(JUL) = 138.6  ->  BK(AUG) = 138.6      (verified on data row 13)
# Our layout is LONG (one row per month), and the `final` CTE computes every month
# independently off the STATIC store stock, so closing never carried forward.
#
# SCOPE: BOTH openings carry forward, and everything derived from them is rebuilt
# per month:
#
#     OP-ST-STK(m)    = BGT-ST CL-STK-Q(m-1)      per store x MAJ_CAT x SEG
#     OP-DC-STK-Q(m)  = BGT-DC CL-STK-Q(m-1)      per RDC   x MAJ_CAT x SEG
#     ...then NET OP-STK-Q -> TRF-IN-Q -> BTM UP -> TTL-DC -> REV DC-STK
#            -> PUR-Q / PUR-OPT-CNT / PER-OPT-PUR-Q -> the two closings.
#
# `final` computes every month in parallel off the STATIC uploaded stock, which is
# right only for the earliest month; from month 2 the opening is an outcome of the
# month before, so the block cannot be a single set-based pass. GRT_Q is NOT carried
# — it is a fresh monthly upload, added on top of the carried DC balance.
#
#     BGT-ST CL-STK-Q(m) = MAX(NET OP-STK-Q(m) + REV DC-STK(m) - CM-SALE-Q(m), 0)
#
# REV DC-STK, not TRF-IN-Q: the store can only carry forward what the DC actually
# shipped. Crediting the full request would compound a phantom surplus every month.
#
# Month 1 needs no pass — `final` emits the seeded form of the recurrence — so the
# loop starts at MSEQ = 2.
#
# The MAX(...,0) clamp at every step makes this path-dependent, so it cannot be a
# running SUM() OVER — it has to be sequential. One set-based UPDATE per month.
#
# MSEQ = 1 is the earliest month IN THE CURRENT FILTER: the chain spans the
# selected months and seeds from OPT_PR_ST_STK at the first of them.
# Built in TWO batches, and the split is not cosmetic:
#   pyodbc runs a PARAMETERISED execute through sp_prepexec, which is a nested
#   scope — a #temp CREATED there is destroyed the moment that batch returns.
#   So the shell is created by a parameter-free batch (params textually NULLed,
#   TOP 0) which runs in the OUTER scope, and only then is it filled by the
#   parameterised INSERT. Writing to an already-existing #temp from the nested
#   scope is fine; it is only CREATE that is scoped.
# NULLing the params is safe for the shell: every param in this view's CTE sits in
# a `(@x IS NULL OR col IN (...))` filter, so it changes which rows match — never
# the shape or type of a column — and TOP 0 selects no rows anyway.
_OPTIONS_CHAIN_SHELL = """
SELECT TOP 0 *, DENSE_RANK() OVER (ORDER BY MONTH_DATE) AS MSEQ
INTO #co_chain
FROM final;
CREATE CLUSTERED INDEX IX_co_chain ON #co_chain (MSEQ, ST_CD, MAJ_CAT, RNG_SEG);
"""

# The clustered index, split out so the cached-DDL path below creates the identical
# one without having to re-parse the shell.
_CO_CHAIN_INDEX = (
    "CREATE CLUSTERED INDEX IX_co_chain ON #co_chain (MSEQ, ST_CD, MAJ_CAT, RNG_SEG);")

# Column shape of #co_chain, learned once per process from the first shell run and
# reused as a plain CREATE TABLE for the rest of the process's life. One entry, set
# once. See _learn_chain_ddl.
_chain_ddl = []

# Types that carry no length/precision in their DDL. Anything outside this set is
# rendered with its real facets, so the cached table matches the shell's exactly.
_PLAIN_TYPES = frozenset((
    'bit', 'tinyint', 'smallint', 'int', 'bigint', 'real', 'date', 'datetime',
    'smalldatetime', 'money', 'smallmoney', 'uniqueidentifier', 'sql_variant', 'xml'))


def _learn_chain_ddl(cur):
    """Read the shape of the #co_chain the shell just made, as a CREATE TABLE.

    Derived from tempdb, never hand-written: `final` gained three columns twice in one
    day, and a hardcoded list would have silently disagreed with it the first time.
    Returns None on any surprise, which simply keeps the slow path -- a wrong DDL here
    would break every Run, so this fails soft.
    """
    try:
        cur.execute("""
            SELECT c.name, t.name AS tname, c.max_length, c.precision, c.scale, c.is_nullable
            FROM tempdb.sys.columns c
            JOIN tempdb.sys.types  t ON t.user_type_id = c.user_type_id
            WHERE c.object_id = OBJECT_ID('tempdb..#co_chain')
            ORDER BY c.column_id""")
        cols = cur.fetchall()
        if not cols:
            return None
        parts = []
        for name, tname, maxlen, prec, scale, nullable in cols:
            tname = str(tname).lower()
            if tname in _PLAIN_TYPES:
                decl = tname
            elif tname in ('float',):
                decl = 'float(%d)' % prec
            elif tname in ('decimal', 'numeric'):
                decl = '%s(%d,%d)' % (tname, prec, scale)
            elif tname in ('datetime2', 'time', 'datetimeoffset'):
                decl = '%s(%d)' % (tname, scale)
            elif tname in ('nvarchar', 'nchar'):
                decl = '%s(%s)' % (tname, 'max' if maxlen == -1 else maxlen // 2)
            elif tname in ('varchar', 'char', 'varbinary', 'binary'):
                decl = '%s(%s)' % (tname, 'max' if maxlen == -1 else maxlen)
            else:
                return None   # unknown type -> do not guess, keep the slow path
            parts.append('[%s] %s %s' % (name, decl, 'NULL' if nullable else 'NOT NULL'))
        return ('CREATE TABLE #co_chain (\n  ' + ',\n  '.join(parts) + '\n);\n'
                + _CO_CHAIN_INDEX)
    except Exception:
        return None

_OPTIONS_CHAIN_FILL = """
INSERT INTO #co_chain
SELECT *, DENSE_RANK() OVER (ORDER BY MONTH_DATE) AS MSEQ
FROM final OPTION(RECOMPILE);
"""

# NOTE: parameter-FREE on purpose. _to_positional() rewrites EVERY @word in a
# statement, so a T-SQL local like @mseq would silently become a ? bound to None.
# This batch reads only #co_chain, so it is executed raw.
_OPTIONS_CHAIN_LOOP = """
SET NOCOUNT ON;
DECLARE @mseq INT = 2;
DECLARE @mseq_max INT = (SELECT ISNULL(MAX(MSEQ), 0) FROM #co_chain);
WHILE @mseq <= @mseq_max
BEGIN
    -- (1) Carry BOTH openings forward.
    --
    -- STORE side: this month's OP-ST-STK is last month's BGT-ST CL-STK-Q, per store x
    -- MAJ_CAT x RNG_SEG. Restored 2026-08-20 on instruction: dbo.OPT_PR_ST_STK has no month
    -- column, so without this every month of a run opened on the SAME uploaded snapshot —
    -- e.g. HU99 / M_JEANS / V closed SEP-26 at 1,148.8 and still opened OCT-26 at 1,240.
    -- Only MSEQ = 1 reads the uploaded stock now; every later month measures against what
    -- the previous month actually left. NOTE: this deliberately departs from
    -- "option-pr_options TEMP.xlsb", where col Q is a fed input on every row — the carry
    -- had been removed to match that sheet. To go back, delete this one UPDATE: everything
    -- downstream is rebuilt from the opening by step (2), so nothing else needs touching.
    --
    -- MAX() over the previous month is defensive: (MSEQ, ST_CD, MAJ_CAT, RNG_SEG) is unique
    -- in #co_chain (it is the clustered key), so it picks the single row.
    UPDATE c
       SET c.ST_STK_Q = p.ST_CL
    FROM #co_chain c
    INNER JOIN (SELECT ST_CD, MAJ_CAT, RNG_SEG, MAX(NET_ST_CL_STK_Q) AS ST_CL
                FROM #co_chain WHERE MSEQ = @mseq - 1
                GROUP BY ST_CD, MAJ_CAT, RNG_SEG) p
            ON p.ST_CD = c.ST_CD AND p.MAJ_CAT = c.MAJ_CAT AND p.RNG_SEG = c.RNG_SEG
    WHERE c.MSEQ = @mseq;

    -- DC side: last month's DC closing, at RDC x MAJ_CAT x RNG_SEG grain. That value is
    -- identical down every store row of the cluster, so MIN() just picks it up.
    UPDATE c
       SET c.DC_STK_Q = d.DC_CL
    FROM #co_chain c
    INNER JOIN (SELECT RDC_CD, MAJ_CAT, RNG_SEG, MIN(BGT_DC_CL_STK_Q) AS DC_CL
                FROM #co_chain WHERE MSEQ = @mseq - 1
                GROUP BY RDC_CD, MAJ_CAT, RNG_SEG) d
            ON d.RDC_CD = c.RDC_CD AND d.MAJ_CAT = c.MAJ_CAT AND d.RNG_SEG = c.RNG_SEG
    WHERE c.MSEQ = @mseq;

    -- GRT pool: last month's pool closing, also at RDC x MAJ_CAT x RNG_SEG grain, so
    -- MIN() picks the one value repeated down the cluster's store rows. TTL_GRT_Q (the
    -- pool as uploaded) is left alone -- it is the month-1 seed and stays reportable.
    UPDATE c
       SET c.OP_GRT_QTY = g.GRT_CL
    FROM #co_chain c
    INNER JOIN (SELECT RDC_CD, MAJ_CAT, RNG_SEG, MIN(BGT_GRT_CL_STK_Q) AS GRT_CL
                FROM #co_chain WHERE MSEQ = @mseq - 1
                GROUP BY RDC_CD, MAJ_CAT, RNG_SEG) g
            ON g.RDC_CD = c.RDC_CD AND g.MAJ_CAT = c.MAJ_CAT AND g.RNG_SEG = c.RNG_SEG
    WHERE c.MSEQ = @mseq;

    -- (2) Everything below is DERIVED from the opening, so once the opening moves the
    -- whole block has to be rebuilt for this month — the old loop rewrote the closing
    -- alone, which left TRF-IN / PUR-Q still measured against the static DB stock.
    UPDATE #co_chain
       SET NET_OP_STK_Q = CASE WHEN ST_STK_Q - NT_ACT_STK_Q > 0
                               THEN ST_STK_Q - NT_ACT_STK_Q ELSE 0 END
     WHERE MSEQ = @mseq;

    UPDATE #co_chain
       SET TRF_IN_STK_Q = CASE WHEN MBQ = 0 THEN 0
                               WHEN MBQ - NET_OP_STK_Q > 0 THEN MBQ - NET_OP_STK_Q
                               ELSE 0 END
     WHERE MSEQ = @mseq;

    -- (3) Cluster demand and cluster supply for the month.
    UPDATE c
       SET c.BTM_UP_TRF_IN = b.BTM
    FROM #co_chain c
    INNER JOIN (SELECT RDC_CD, MAJ_CAT, RNG_SEG, SUM(TRF_IN_STK_Q) AS BTM
                FROM #co_chain WHERE MSEQ = @mseq
                GROUP BY RDC_CD, MAJ_CAT, RNG_SEG) b
            ON b.RDC_CD = c.RDC_CD AND b.MAJ_CAT = c.MAJ_CAT AND b.RNG_SEG = c.RNG_SEG
    WHERE c.MSEQ = @mseq;

    -- [Excel col AB] GRT-CONS-Q, re-derived for THIS month:
    --     MIN(BTM UP TRF IN x 30%, OP GRT QTY, MAX(TTL GRT Q - NT-ACT GRT STK, 0) x GRT CONS %)
    -- It used to be carried through untouched as the uploaded figure. It cannot be: two of
    -- its three caps move every month -- BTM UP was just recomputed in step (3) and the pool
    -- opening in step (1c) -- so a carried value would release stock the pool no longer has.
    -- TTL GRT Q, NT-ACT GRT STK and GRT CONS % are month-1 constants and are left alone.
    UPDATE c
       SET c.GRT_Q = (SELECT MIN(v) FROM (VALUES
                        (c.BTM_UP_TRF_IN * 0.30),
                        (c.OP_GRT_QTY),
                        (CASE WHEN c.TTL_GRT_Q - c.NT_ACT_GRT_STK > 0
                              THEN c.TTL_GRT_Q - c.NT_ACT_GRT_STK ELSE 0 END * c.GRT_CONS_PCT)
                      ) AS t(v))
    FROM #co_chain c
    WHERE c.MSEQ = @mseq;

    -- Cluster supply follows the release: AC = OP-DC-STK-Q + GRT-CONS-Q.
    UPDATE #co_chain
       SET TTL_DC_STK_Q = GRT_Q + DC_STK_Q
     WHERE MSEQ = @mseq;

    -- (4) Pro-rata share of MIN(cluster demand, cluster supply) — Excel AU.
    UPDATE #co_chain
       SET REV_DC_STK =
           CASE WHEN BTM_UP_TRF_IN > 0 AND TRF_IN_STK_Q > 0
                THEN TRF_IN_STK_Q / BTM_UP_TRF_IN
                     * CASE WHEN BTM_UP_TRF_IN < TTL_DC_STK_Q
                            THEN BTM_UP_TRF_IN ELSE TTL_DC_STK_Q END
                ELSE 0 END
     WHERE MSEQ = @mseq;

    -- PUR-Q [Z] = MROUND(MAX(T - Y, 0), 1); PUR-OPT-CNT [AA] = CEILING(Z / P) — same
    -- rounding as the seed block, so a chained month cannot drift from month 1.
    UPDATE #co_chain
       SET FINAL_PUR_Q = ROUND(CASE WHEN TRF_IN_STK_Q - REV_DC_STK > 0
                                    THEN TRF_IN_STK_Q - REV_DC_STK ELSE 0 END, 0),
           PUR_Q_OPT   = CASE WHEN TRF_IN_STK_Q - REV_DC_STK > 0 AND PER_OPT_MBQ > 0
                              THEN CEILING(ROUND(TRF_IN_STK_Q - REV_DC_STK, 0) / PER_OPT_MBQ)
                              ELSE 0 END
     WHERE MSEQ = @mseq;

    -- PER-OPT-PUR-Q [AB] = Z / AA, off the ceilinged count.
    UPDATE #co_chain
       SET PUR_PER_OPT_Q = CASE WHEN PUR_Q_OPT > 0
                                THEN FINAL_PUR_Q / PUR_Q_OPT ELSE 0 END
     WHERE MSEQ = @mseq;

    -- (5) The closings. NET-ST CL-STK-Q [AD] = MAX(T + S - K, 0) — per row, using TRF-IN-Q
    -- as the workbook writes it. This IS the next month's OP-ST-STK (see step 1), so it is
    -- computed after TRF-IN / NET OP have been rebuilt for this month, never before.
    UPDATE #co_chain
       SET NET_ST_CL_STK_Q = CASE WHEN TRF_IN_STK_Q + NET_OP_STK_Q - SEG_SALE_Q > 0
                                  THEN TRF_IN_STK_Q + NET_OP_STK_Q - SEG_SALE_Q ELSE 0 END
     WHERE MSEQ = @mseq;

    UPDATE c
       SET c.BGT_DC_CL_STK_Q = ROUND(CASE WHEN c.TTL_DC_STK_Q - r.SUM_REV > 0
                                          THEN c.TTL_DC_STK_Q - r.SUM_REV ELSE 0 END, 0)
    FROM #co_chain c
    INNER JOIN (SELECT RDC_CD, MAJ_CAT, RNG_SEG, SUM(REV_DC_STK) AS SUM_REV
                FROM #co_chain WHERE MSEQ = @mseq
                GROUP BY RDC_CD, MAJ_CAT, RNG_SEG) r
            ON r.RDC_CD = c.RDC_CD AND r.MAJ_CAT = c.MAJ_CAT AND r.RNG_SEG = c.RNG_SEG
    WHERE c.MSEQ = @mseq;

    -- GRT pool closing = MAX(this month's opening - this month's release, 0), and it is
    -- next month's opening (step 1c reads it). Recomputed here because the opening moved.
    UPDATE #co_chain
       SET BGT_GRT_CL_STK_Q = CASE WHEN OP_GRT_QTY - GRT_Q > 0
                                   THEN OP_GRT_QTY - GRT_Q ELSE 0 END
     WHERE MSEQ = @mseq;

    SET @mseq = @mseq + 1;
END
"""

# SET NOCOUNT ON is session-scoped and this runs before the setup batch, so the
# INTO / CREATE INDEX / UPDATE row-counts below don't surface as phantom result sets.
_OPTIONS_CHAIN_DROP = "SET NOCOUNT ON; DROP TABLE IF EXISTS #co_chain;"


# ── Option PR, computed FROM the chained store rows ───────────────────────────
# WHY THIS EXISTS. The option-line view used to read co_alloc directly, which carries
# the STATIC uploaded DC stock — the same OPT_PR_DC_GRT_STK snapshot for every month,
# because that table has no month column. The workbook does not work that way: a
# month's OP-DC-STK-Q is the PREVIOUS month's BGT-DC CL-STK-Q.
#
#   measured, DH24 / M_JEANS / E, "OPTION PR TEMPLATE DATA.xlsb":
#     JUL-26  TTL-DC 21,112 − Σ REV DC-STK 17,498  ->  BGT-DC CL-STK-Q  3,614
#     AUG-26  OP-DC-STK-Q = 3,614   (NOT the static 14,252)
#             so TTL-DC-ST-Q = 3,614 + 6,860 = 10,474, not 21,112
#
# Reading the static figure hands the cluster ~2x the supply it really has, so more of
# the demand looks covered, PUR-Q shrinks and PUR ST-CNT / PUR OP-QTY come out low or
# zero. The carry-forward already existed for the Options tab (_OPTIONS_CHAIN_LOOP);
# it was simply never applied to this view.
#
# The chain runs at STORE grain, so the option-line aggregation cannot chain `final`
# itself — the fix is to build the SAME #co_chain the Options tab builds, then roll the
# option lines up from it. ST_OPT_CNT, PER_OPT_SALE_Q, PUR_Q_OPT and PUR_PER_OPT_Q are
# all columns of #co_chain and are all rewritten per month by the loop, so this reads
# the chained values by construction.
_OPTIONPR_FROM_CHAIN = """
WITH co_ttl_cluster AS (
    -- TTL_OPT is month-independent: RDC x MAJ_CAT x RNG_SEG (see the note on co_ttl).
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, CAST(MAX(ST_OPT_CNT) AS INT) AS TTL_OPT
    FROM #co_chain
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG
    HAVING MAX(ST_OPT_CNT) >= 1
),
co_ttl AS (
    SELECT DISTINCT s.RDC_CD, s.RDC_NM, s.MAJ_CAT, s.RNG_SEG, s.MONTH_YEAR, s.MONTH_DATE,
           c.TTL_OPT
    FROM #co_chain s
    JOIN co_ttl_cluster c
      ON c.RDC_CD = s.RDC_CD AND c.MAJ_CAT = s.MAJ_CAT AND c.RNG_SEG = s.RNG_SEG
),
co_opt_st AS (
    -- One row per store per month, straight off the chained rows.
    SELECT RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD,
           MAX(ISNULL(ST_OPT_CNT, 0))     AS ST_OPT_CNT,
           MAX(ISNULL(PER_OPT_SALE_Q, 0)) AS PER_OPT_SALE_Q,
           MAX(ISNULL(PUR_Q_OPT, 0))      AS PUR_Q_OPT,
           MAX(ISNULL(PUR_PER_OPT_Q, 0))  AS PUR_PER_OPT_Q
    FROM #co_chain
    GROUP BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, ST_CD
),
nums AS (
    {NUMS_SQL}
),
final AS (
    SELECT t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE, t.TTL_OPT,
           RIGHT('000' + CAST(n.n AS VARCHAR(3)), 3) AS OPT_NO,
           COUNT(CASE WHEN s.ST_OPT_CNT >= n.n THEN s.ST_CD END)  AS BGT_OP_ST_CNT,
           ISNULL(SUM(CASE WHEN s.ST_OPT_CNT >= n.n
                           THEN s.PER_OPT_SALE_Q END), 0)         AS BGT_OP_SALE_Q,
           COUNT(CASE WHEN s.PUR_Q_OPT   >= n.n THEN s.ST_CD END) AS PUR_ST_CNT,
           ISNULL(SUM(CASE WHEN s.PUR_Q_OPT >= n.n
                           THEN s.PUR_PER_OPT_Q END), 0)          AS PUR_OP_QTY
    FROM co_ttl t
    JOIN nums n ON n.n <= t.TTL_OPT
    LEFT JOIN co_opt_st s
      ON s.RDC_CD = t.RDC_CD AND s.MAJ_CAT = t.MAJ_CAT AND s.RNG_SEG = t.RNG_SEG
     AND s.MONTH_DATE = t.MONTH_DATE
    GROUP BY t.RDC_CD, t.RDC_NM, t.MAJ_CAT, t.RNG_SEG, t.MONTH_YEAR, t.MONTH_DATE,
             t.TTL_OPT, n.n
)
"""
_OPTIONPR_FROM_CHAIN = _fill_max_opt(_OPTIONPR_FROM_CHAIN)


# ── Result table (Step 1) — persists the batta (final) view ───────────────────
def _ensure_co_opt_pr_result_tables(conn):
    cur = conn.cursor()
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_PR_RESULT' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.CO_OPT_PR_RESULT (
                ID           BIGINT IDENTITY(1,1) PRIMARY KEY,
                MAJ_CAT      NVARCHAR(100) NOT NULL,
                RNG_SEG      NVARCHAR(50)  NOT NULL,
                MONTH_YEAR   NVARCHAR(20)  NOT NULL,
                OPT_NO       NVARCHAR(10)  NOT NULL,
                SEG_RANK     INT           NULL,
                ST_CNT       FLOAT         NULL,
                PR_OPT_Q     FLOAT         NULL,
                ART_SNO      NVARCHAR(10)  NULL,
                BATTA_MJ     FLOAT         NULL,
                BATTA_MJ_SEG NVARCHAR(20)  NULL,
                OPT_PR       FLOAT         NULL,
                STATUS       NVARCHAR(10)  NULL,
                SAVED_BY     NVARCHAR(100) NOT NULL DEFAULT 'system',
                SAVED_AT     DATETIME      NOT NULL DEFAULT GETDATE()
            )
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_CO_OPT_PR_RESULT_KEY' AND object_id=OBJECT_ID('dbo.CO_OPT_PR_RESULT'))
            CREATE INDEX IX_CO_OPT_PR_RESULT_KEY ON dbo.CO_OPT_PR_RESULT (MONTH_YEAR, MAJ_CAT, RNG_SEG, OPT_NO)
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_PR_SAVE_LOG' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.CO_OPT_PR_SAVE_LOG (
                ID          BIGINT IDENTITY(1,1) PRIMARY KEY,
                MONTH_YEAR  NVARCHAR(20)  NULL,
                FILTER_JSON NVARCHAR(MAX) NULL,
                ROW_COUNT   INT           NULL,
                DURATION_MS INT           NULL,
                SAVED_BY    NVARCHAR(100) NOT NULL,
                SAVED_AT    DATETIME      NOT NULL DEFAULT GETDATE(),
                STATUS      NVARCHAR(20)  NOT NULL DEFAULT 'completed'
            )
        """)
        conn.commit()
    except Exception:
        pass
    cur.close()


_OPTIONS_RESULT_COLS = (
    "RDC_CD, RDC_NM, ST_CD, ST_NM, MAJ_CAT, SSN, RNG_SEG, MONTH_YEAR, ACC_DENSITY, SEG_CONT_PCT, "
    "SEG_SALE_Q, SEG_SALE_NX_Q, SEG_DISP_Q, ST_OPT_CNT, PER_OPT_SALE_Q, MBQ, PER_OPT_MBQ, "
    "ST_STK_Q, NT_ACT_STK_Q, NET_OP_STK_Q, TRF_IN_STK_Q, BTM_UP_TRF_IN, DC_STK_Q, "
    "TTL_GRT_Q, OP_GRT_QTY, NT_ACT_GRT_STK, GRT_CONS_PCT, GRT_Q, "
    "TTL_DC_STK_Q, FINAL_PUR_Q, PUR_Q_OPT, PUR_PER_OPT_Q, BGT_NT_ACT_Q, REV_DC_STK, "
    "NET_ST_CL_STK_Q, BGT_DC_CL_STK_Q, BGT_GRT_CL_STK_Q")

# The 11 grid columns of the Option PR tab, in table order. MONTH_DATE rides along so
# the restore can sort months chronologically instead of alphabetically, exactly as the
# Options tab does.
_OPTIONPR_RESULT_COLS = (
    "RDC_CD, RDC_NM, MAJ_CAT, RNG_SEG, MONTH_YEAR, MONTH_DATE, TTL_OPT, OPT_NO, "
    "BGT_OP_ST_CNT, BGT_OP_SALE_Q, PUR_ST_CNT, PUR_OP_QTY")


def _ensure_co_opt_optionpr_result(conn):
    """Store target for the Option PR tab, so a Run survives a refresh.

    Same shape as CO_OPT_OPTIONS_RESULT: rows carry RUN_ID, and the run's metadata
    (who / when / what scope) lands once in a tiny companion table. Keeping the two
    tables structurally identical is what lets one store code path serve both views.
    """
    cur = conn.cursor()
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_OPTIONPR_RESULT' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.CO_OPT_OPTIONPR_RESULT (
                ID             BIGINT IDENTITY(1,1) PRIMARY KEY,
                RDC_CD         NVARCHAR(20)  NULL,
                RDC_NM         NVARCHAR(100) NULL,
                MAJ_CAT        NVARCHAR(100) NULL,
                RNG_SEG        NVARCHAR(50)  NULL,
                MONTH_YEAR     NVARCHAR(20)  NULL,
                MONTH_DATE     DATE          NULL,
                TTL_OPT        INT           NULL,
                OPT_NO         NVARCHAR(10)  NULL,
                BGT_OP_ST_CNT  FLOAT         NULL,
                BGT_OP_SALE_Q  FLOAT         NULL,
                PUR_ST_CNT     FLOAT         NULL,
                PUR_OP_QTY     FLOAT         NULL,
                RUN_BY         NVARCHAR(100) NULL,
                RUN_AT         DATETIME      NOT NULL DEFAULT GETDATE(),
                RUN_ID         BIGINT        NULL
            )
        """)
        conn.commit()
    except Exception:
        pass
    for stmt in (
        """IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_CO_OPT_OPTIONPR_RESULT_RUN' AND object_id=OBJECT_ID('dbo.CO_OPT_OPTIONPR_RESULT'))
           CREATE INDEX IX_CO_OPT_OPTIONPR_RESULT_RUN ON dbo.CO_OPT_OPTIONPR_RESULT (RUN_ID)""",
        """IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_CO_OPT_OPTIONPR_RESULT_KEY' AND object_id=OBJECT_ID('dbo.CO_OPT_OPTIONPR_RESULT'))
           CREATE INDEX IX_CO_OPT_OPTIONPR_RESULT_KEY ON dbo.CO_OPT_OPTIONPR_RESULT (MONTH_YEAR, MAJ_CAT, RNG_SEG, RDC_CD)""",
        """IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_OPTIONPR_RUN' AND schema_id=SCHEMA_ID('dbo'))
           CREATE TABLE dbo.CO_OPT_OPTIONPR_RUN (
                RUN_ID     BIGINT        NOT NULL PRIMARY KEY,
                RUN_BY     NVARCHAR(100) NULL,
                RUN_AT     DATETIME      NOT NULL DEFAULT GETDATE(),
                RUN_SCOPE  NVARCHAR(MAX) NULL,
                ROW_COUNT  BIGINT        NULL
           )""",
    ):
        try:
            cur.execute(stmt)
            conn.commit()
        except Exception:
            pass
    cur.close()


# Views whose Run result is PERSISTED, so the tab restores after a refresh instead of
# going blank. Driven by config rather than an if/elif per view: the two stores differ
# only in table name and column list, and a second hand-written copy of the
# delete-by-scope + insert + run-row sequence is how the two would drift apart.
#
# `ensure` is a lambda, not a direct reference: _ensure_co_opt_options_result is
# defined further down this module, so naming it here would raise NameError at
# import. A lambda resolves the name when it is CALLED, which is after both
# definitions exist.
_STORABLE = {
    'options': {
        'result': 'CO_OPT_OPTIONS_RESULT',
        'run':    'CO_OPT_OPTIONS_RUN',
        'cols':   _OPTIONS_RESULT_COLS,
        'ensure': lambda conn: _ensure_co_opt_options_result(conn),
    },
    'optionpr': {
        'result': 'CO_OPT_OPTIONPR_RESULT',
        'run':    'CO_OPT_OPTIONPR_RUN',
        'cols':   _OPTIONPR_RESULT_COLS,
        'ensure': lambda conn: _ensure_co_opt_optionpr_result(conn),
    },
}

# Replace-by-scope predicate, shared by both stores. Four pipe-delimited lists.
_STORE_DELETE_WHERE = """
                WHERE (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|')))
                  AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
                  AND (@rng_seg    IS NULL OR RNG_SEG    IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
                  AND (@rdc_cd     IS NULL OR RDC_CD     IN (SELECT value FROM STRING_SPLIT(@rdc_cd, '|')))"""


def _ensure_co_opt_options_result(conn):
    """Store target for the Options view ('Store in DB' checkbox on the page)."""
    cur = conn.cursor()
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_OPTIONS_RESULT' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.CO_OPT_OPTIONS_RESULT (
                ID             BIGINT IDENTITY(1,1) PRIMARY KEY,
                RDC_CD         NVARCHAR(20)  NULL,
                RDC_NM         NVARCHAR(100) NULL,
                ST_CD          NVARCHAR(20)  NULL,
                ST_NM          NVARCHAR(150) NULL,
                MAJ_CAT        NVARCHAR(100) NULL,
                RNG_SEG        NVARCHAR(50)  NULL,
                MONTH_YEAR     NVARCHAR(20)  NULL,
                ACC_DENSITY    FLOAT NULL,
                SEG_CONT_PCT   FLOAT NULL,
                SEG_SALE_Q     FLOAT NULL,
                SEG_SALE_NX_Q  FLOAT NULL,
                SEG_DISP_Q     FLOAT NULL,
                ST_OPT_CNT     FLOAT NULL,
                PER_OPT_SALE_Q FLOAT NULL,
                MBQ            FLOAT NULL,
                PER_OPT_MBQ    FLOAT NULL,
                ST_STK_Q       FLOAT NULL,
                TRF_IN_STK_Q   FLOAT NULL,
                ST_TRF_IN_Q    FLOAT NULL,
                BTM_UP_TRF_IN  FLOAT NULL,
                GRT_Q          FLOAT NULL,
                DC_STK_Q       FLOAT NULL,
                TTL_DC_STK_Q   FLOAT NULL,
                FINAL_PUR_Q    FLOAT NULL,
                PUR_Q_OPT      FLOAT NULL,
                PUR_PER_OPT_Q  FLOAT NULL,
                BGT_NT_ACT_Q   FLOAT NULL,
                REV_DC_STK     FLOAT NULL,
                NET_ST_CL_STK_Q FLOAT NULL,
                RUN_BY         NVARCHAR(100) NOT NULL DEFAULT 'system',
                RUN_AT         DATETIME      NOT NULL DEFAULT GETDATE()
            )
        """)
        conn.commit()
    except Exception:
        pass
    # Idempotent add for deployments that already have the table (no manual drop needed).
    try:
        cur.execute("""
            IF COL_LENGTH('dbo.CO_OPT_OPTIONS_RESULT', 'BGT_NT_ACT_Q') IS NULL
            ALTER TABLE dbo.CO_OPT_OPTIONS_RESULT ADD BGT_NT_ACT_Q FLOAT NULL
        """)
        conn.commit()
    except Exception:
        pass
    # REV_DC_STK / NET_ST_CL_STK_Q, then the ST-TRF-IN PLAN trio (spec cols R / S / AE)
    # — all added later; idempotent so existing deployments need no manual DDL.
    for _col in ('REV_DC_STK', 'NET_ST_CL_STK_Q',
                 'NT_ACT_STK_Q', 'NET_OP_STK_Q', 'BGT_DC_CL_STK_Q',
                 'PUR_PER_OPT_Q',
                 # the GRT pool trio (2026-08-24) — TTL/opening/closing, same shape as the
                 # DC trio beside them.
                 'TTL_GRT_Q', 'OP_GRT_QTY', 'BGT_GRT_CL_STK_Q',
                 # Excel cols 14-15, the two consideration INPUTS.
                 'NT_ACT_GRT_STK', 'GRT_CONS_PCT'):
        try:
            cur.execute(f"""
                IF COL_LENGTH('dbo.CO_OPT_OPTIONS_RESULT', '{_col}') IS NULL
                ALTER TABLE dbo.CO_OPT_OPTIONS_RESULT ADD {_col} FLOAT NULL
            """)
            conn.commit()
        except Exception:
            pass
    # SSN (season) — the only NON-numeric column added after the fact, so it cannot ride the
    # FLOAT loop above. It is on the view because it drives NT-ACT GRT STK and now the GRT
    # CONS % lookup, and a stored result that cannot show WHY a row got 35% is unreadable.
    try:
        cur.execute("""
            IF COL_LENGTH('dbo.CO_OPT_OPTIONS_RESULT', 'SSN') IS NULL
            ALTER TABLE dbo.CO_OPT_OPTIONS_RESULT ADD SSN NVARCHAR(10) NULL
        """)
        conn.commit()
    except Exception:
        pass
    # RUN identity. Storing is replace-BY-SCOPE, so the table accumulates runs of different
    # scopes; without a per-run stamp there is no way to read back "the last execution" —
    # RUN_AT is a per-row DEFAULT GETDATE(), so rows of ONE insert differ by milliseconds
    # and cannot be grouped on it.
    #
    # ONLY the 8-byte RUN_ID lives on this table. The run's metadata (who, when, the filter
    # scope) lives one-row-per-run in CO_OPT_OPTIONS_RUN. An earlier version wrote the scope
    # JSON into an NVARCHAR(MAX) column on EVERY row — ~200 identical bytes across 11.7 M
    # rows, about 2 GB of pure duplication written on each store, right on the hot path.
    try:
        cur.execute("""
            IF COL_LENGTH('dbo.CO_OPT_OPTIONS_RESULT', 'RUN_ID') IS NULL
            ALTER TABLE dbo.CO_OPT_OPTIONS_RESULT ADD RUN_ID BIGINT NULL
        """)
        conn.commit()
    except Exception:
        pass
    # One row per Run. Tiny, so "which run was last?" is a seek on ~N rows instead of a
    # scan-and-sort of the whole result table.
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CO_OPT_OPTIONS_RUN' AND schema_id=SCHEMA_ID('dbo'))
            CREATE TABLE dbo.CO_OPT_OPTIONS_RUN (
                RUN_ID     BIGINT        NOT NULL PRIMARY KEY,
                RUN_BY     NVARCHAR(100) NULL,
                RUN_AT     DATETIME      NOT NULL DEFAULT GETDATE(),
                RUN_SCOPE  NVARCHAR(MAX) NULL,
                ROW_COUNT  BIGINT        NULL
            )
        """)
        conn.commit()
    except Exception:
        pass
    # Carry any scopes already written by the per-row version into the run table, THEN drop
    # that column. Done before the drop so nothing is lost.
    try:
        if _col_exists(cur, 'CO_OPT_OPTIONS_RESULT', 'RUN_SCOPE'):
            cur.execute("""
                INSERT INTO dbo.CO_OPT_OPTIONS_RUN (RUN_ID, RUN_BY, RUN_AT, RUN_SCOPE, ROW_COUNT)
                SELECT r.RUN_ID, MIN(r.RUN_BY), MIN(r.RUN_AT), MIN(r.RUN_SCOPE), COUNT_BIG(*)
                FROM dbo.CO_OPT_OPTIONS_RESULT r
                WHERE r.RUN_ID IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM dbo.CO_OPT_OPTIONS_RUN x WHERE x.RUN_ID = r.RUN_ID)
                GROUP BY r.RUN_ID
            """)
            conn.commit()
            cur.execute("ALTER TABLE dbo.CO_OPT_OPTIONS_RESULT DROP COLUMN RUN_SCOPE")
            conn.commit()
            logger.info("[co-opt-pr] migrated per-row RUN_SCOPE into CO_OPT_OPTIONS_RUN and dropped the column")
    except Exception as _e:
        logger.warning(f"[co-opt-pr] RUN_SCOPE migration skipped: {_e}")
    # Index BEFORE the backfill: the backfill's `WHERE RUN_ID IS NULL` and every later
    # `WHERE RUN_ID = @id` are then seeks rather than scans of 11.7 M rows.
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_CO_OPT_OPTIONS_RESULT_RUN' AND object_id=OBJECT_ID('dbo.CO_OPT_OPTIONS_RESULT'))
            CREATE INDEX IX_CO_OPT_OPTIONS_RESULT_RUN ON dbo.CO_OPT_OPTIONS_RESULT (RUN_ID)
        """)
        conn.commit()
    except Exception:
        pass
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_CO_OPT_OPTIONS_RESULT_KEY' AND object_id=OBJECT_ID('dbo.CO_OPT_OPTIONS_RESULT'))
            CREATE INDEX IX_CO_OPT_OPTIONS_RESULT_KEY ON dbo.CO_OPT_OPTIONS_RESULT (MONTH_YEAR, MAJ_CAT, RNG_SEG, ST_CD)
        """)
        conn.commit()
    except Exception:
        pass
    _backfill_legacy_run_id(conn, cur)
    cur.close()


# Rows stored before RUN_ID existed carry NULL. Left alone they force every "latest run"
# read down a `RUN_ID IS NULL` path that matches nearly the whole table, so stamp them ONCE
# as run 0 ("legacy") and the reader becomes a pure `RUN_ID = @id` seek.
#
# Batched with a commit per batch on purpose: a single UPDATE over 11.7 M rows escalates to
# a table lock and builds one enormous transaction log entry, which is exactly the kind of
# stall this whole change is meant to remove.
_LEGACY_RUN_ID = 0
_BACKFILL_BATCH = 200_000


def _col_exists(cur, table, col):
    cur.execute("SELECT COL_LENGTH(?, ?)", (f'dbo.{table}', col))
    row = cur.fetchone()
    return bool(row and row[0] is not None)


def _backfill_legacy_run_id(conn, cur):
    try:
        cur.execute("SELECT TOP 1 1 FROM dbo.CO_OPT_OPTIONS_RESULT WITH (NOLOCK) WHERE RUN_ID IS NULL")
        if not cur.fetchone():
            return                                  # nothing legacy left — normal steady state
    except Exception:
        return
    try:
        cur.execute("""
            IF NOT EXISTS (SELECT 1 FROM dbo.CO_OPT_OPTIONS_RUN WHERE RUN_ID = ?)
            INSERT INTO dbo.CO_OPT_OPTIONS_RUN (RUN_ID, RUN_BY, RUN_SCOPE)
            VALUES (?, 'legacy', NULL)
        """, (_LEGACY_RUN_ID, _LEGACY_RUN_ID))
        conn.commit()
        moved = 0
        while True:
            cur.execute(
                f"UPDATE TOP ({_BACKFILL_BATCH}) dbo.CO_OPT_OPTIONS_RESULT "
                f"SET RUN_ID = {_LEGACY_RUN_ID} WHERE RUN_ID IS NULL")
            n = cur.rowcount or 0
            conn.commit()
            moved += n
            if n <= 0:
                break
        logger.info(f"[co-opt-pr] stamped {moved} legacy rows as RUN_ID={_LEGACY_RUN_ID}")
    except Exception as _e:
        logger.warning(f"[co-opt-pr] legacy RUN_ID backfill failed: {_e}")


def _build_params(req: CoOptPrRequest, conn, view: str):
    def _multi(lst, single):
        vals = [v.strip() for v in (lst or []) if v and v.strip()]
        if vals:
            return '|'.join(vals)                 # pipe-joined → STRING_SPLIT in SQL
        return single.strip() if single else None

    # No month selected → NO month filter: every month present in the data computes
    # (all 12 when a full year is loaded). Select months to narrow the run.
    month = _multi(req.month_years, req.month_year)
    band = float(req.band_round) if req.band_round and float(req.band_round) > 0 else 500.0

    return month, {
        'month_year': month,
        'st_cd':      None,                                   # roll up ALL stores
        'maj_cat':    _multi(req.maj_cats, req.maj_cat),
        'rng_seg':    _multi(req.rng_segs, req.rng_seg),
        'rdc_cd':     _multi(req.rdc_cds, req.rdc_cd),
        'band_round': band,
    }


@contextmanager
def _phase(tag: str, name: str):
    """Wall-clock one step of a run. `yield`s a one-element list — append a row count
    to it and the log line carries it. Every step of co_opt_pr_run is wrapped, so a
    slow Run says WHICH step was slow instead of only how long the whole thing took."""
    box = []
    # A step that is STILL RUNNING used to print nothing at all, so a slow Run read as
    # a hang: the log stopped after the last completed step and stayed silent. Now each
    # step announces itself first, so the last line in the log names what is running.
    logger.info(f"[co-opt-pr] {tag} {name:<14} ...")
    t = time.perf_counter()
    try:
        yield box
    finally:
        ms = (time.perf_counter() - t) * 1000
        extra = f" · {box[0]:,} rows" if box and box[0] is not None and box[0] >= 0 else ''
        logger.info(f"[co-opt-pr] {tag} {name:<14} {ms:>9,.0f} ms{extra}")


@router.post('/co-opt-pr-run')
def co_opt_pr_run(req: CoOptPrRequest):
    view = (req.view or 'batta').strip().lower()
    if view not in _VIEWS:
        return {'error': f'unknown view "{view}" (expected one of {", ".join(_VIEWS)})',
                'data': [], 'total': 0, 'page': 1, 'limit': req.limit}

    conn = get_connection()
    try:
        if not _opt_pr_tables_ready(conn):
            return {'error': 'OPT PR input tables missing — upload the 5 input files first.',
                    'data': [], 'total': 0, 'page': 1, 'limit': req.limit}
        missing = _mtf_tables_ready(conn)
        if missing:
            return {'error': f"Transfer-In monthly tables missing: {', '.join(missing)} — "
                             "upload them on the Transfer In Plan (Monthly) Bulk Upload page first.",
                    'data': [], 'total': 0, 'page': 1, 'limit': req.limit}
        _ensure_seg_indexes(conn)

        month, params = _build_params(req, conn, view)
        # One tag per request so concurrent runs' lines stay tellable apart in the log.
        _t0  = time.perf_counter()
        _tag = f"{view}#{int(_t0 * 1000) % 100000}"
        logger.info(f"[co-opt-pr] {_tag} START months={month or 'ALL'} "
                    f"maj_cat={params['maj_cat'] or 'ALL'} rng_seg={params['rng_seg'] or 'ALL'} "
                    f"rdc={params['rdc_cd'] or 'ALL'} store_db={bool(req.store_result)}")
        page   = max(1, int(req.page or 1))
        limit  = min(1000, max(1, int(req.limit or 100)))
        params['offset'] = (page - 1) * limit
        params['limit']  = limit

        cte   = _CTE_MULTI + _STAGE2_TAIL + _VIEW_FINAL[view]
        order = _VIEW_ORDER[view]

        # The chain carries DC stock (and the store closing) month over month, which no
        # single set-based SELECT can express. It materialises the store-grain `final`
        # into #co_chain, runs the per-month UPDATE loop, and every query below reads
        # #co_chain instead of re-deriving the CTE. Temp tables are SESSION-scoped and
        # this request holds one `conn` throughout, so all cursors below see it.
        #
        # BOTH stored views chain. `optionpr` was added 2026-08-17: it previously read
        # co_alloc directly and so used the STATIC DC snapshot for every month, which
        # over-supplied the cluster and drove PUR ST-CNT / PUR OP-QTY to near zero.
        # See the note on _OPTIONPR_FROM_CHAIN.
        chained = view in ('options', 'optionpr')
        # The chain is always built from the OPTIONS chain — it is the store-grain
        # query, and it is the only one whose columns the UPDATE loop knows about.
        chain_cte = _CTE_MULTI + _STAGE2_TAIL + _VIEW_FINAL['options']
        if view == 'optionpr':
            # Roll the option lines up FROM the chained store rows.
            head, src = _OPTIONPR_FROM_CHAIN, 'final'
        elif chained:
            head, src = '', '#co_chain'
        else:
            head, src = cte, 'final'
        _built  = []

        def _build_chain(cur):
            """Materialise the store-grain `final` -> #co_chain, then carry closing
            stock forward. Built at most once per request, and only for queries that
            read it (the fast distinct path returns before this and stays instant)."""
            if not chained or _built:
                return
            cur.execute(_OPTIONS_CHAIN_DROP)
            # 1. shell — parameter-free so it lands in the OUTER scope (see above).
            #
            # This step moves NO rows; it exists purely to give #co_chain the column
            # shape of `final`. Doing that via SELECT TOP 0 costs a full compile of the
            # 28-CTE chain — measured 8.4 s and 9.3 s — and the chain then gets compiled
            # a SECOND time by the fill below. So the shape is learned once per process
            # and replayed as a plain CREATE TABLE, which compiles in microseconds.
            with _phase(_tag, 'chain-shell'):
                if _chain_ddl:
                    cur.execute(_chain_ddl[0])
                else:
                    cur.execute(re.sub(r'@(\w+)', 'NULL', chain_cte + _OPTIONS_CHAIN_SHELL))
                    _ddl = _learn_chain_ddl(cur)
                    if _ddl:
                        _chain_ddl.append(_ddl)
            # 2. fill — parameterised; #co_chain already exists in this session
            with _phase(_tag, 'chain-fill') as box:
                qsql, qvals = _to_positional(chain_cte + _OPTIONS_CHAIN_FILL, params)
                cur.execute(qsql, qvals)
                box.append(cur.rowcount)
            # 3. carry closing stock forward. Raw execute: the loop is parameter-free
            #    and _to_positional would rewrite its @mseq locals into ? bound to None.
            #    Month count is logged separately: it is what sets the loop's iterations,
            #    and an unfiltered MONTH is the usual reason a one-category Run is slow.
            cur.execute("SELECT COUNT(DISTINCT MSEQ) FROM #co_chain")
            _months = cur.fetchone()[0]
            with _phase(_tag, f'chain-loop x{_months}'):
                cur.execute(_OPTIONS_CHAIN_LOOP)
            _built.append(True)

        # Header click-to-sort: put the clicked column first, default order as tiebreaker
        # (with the sort column removed from the tiebreaker to avoid a duplicate-column error).
        if req.sort_by and _COL_RE.match(req.sort_by.strip()):
            sort_col = req.sort_by.strip()
            # 'Month' is a "MON-YYYY" string — sort by the real date so it's chronological, not alphabetical.
            if sort_col.upper() == 'MONTH_YEAR' and view == 'options':
                sort_col = 'MONTH_DATE'
            order = _prepend_sort(order, sort_col, req.sort_dir)

        # Header-dropdown mode: DISTINCT values of one column, respecting the OTHER filters.
        if req.distinct_col:
            dcol = req.distinct_col.strip()
            if not _COL_RE.match(dcol):
                return {'values': []}
            # Fast path: key columns straight from the source tables (milliseconds).
            fast = _fast_distinct(conn, view, dcol.upper(), params)
            if fast is not None:
                return {'values': fast, 'view': view, 'col': dcol}
            # Fallback: computed measures need the pipeline.
            cf = {k: v for k, v in (req.col_filters or {}).items() if k.upper() != dcol.upper()}
            d_where = _col_filter_where(cf, params)
            cur = conn.cursor()
            _build_chain(cur)
            dsql = head + (f"\nSELECT DISTINCT TOP 500 CAST([{dcol.upper()}] AS NVARCHAR(200)) AS v "
                           f"FROM {src}{d_where} ORDER BY v OPTION(RECOMPILE)")
            qsql, qvals = _to_positional(dsql, params)
            cur.execute(qsql, qvals)
            values = [r[0] for r in cur.fetchall() if r[0] is not None]
            cur.close()
            return {'values': values, 'view': view, 'col': dcol}

        cf_where = _col_filter_where(req.col_filters, params)

        # Export mode: all rows in one shot (frontend builds the CSV).
        if req.export_all:
            cur = conn.cursor()
            _build_chain(cur)
            esql = head + f"\nSELECT TOP 500000 * FROM {src}{cf_where} ORDER BY {order} OPTION(RECOMPILE)"
            qsql, qvals = _to_positional(esql, params)
            cur.execute(qsql, qvals)
            rows = _rows_to_dicts(cur)
            cur.close()
            return {'data': rows, 'total': len(rows), 'page': 1, 'limit': len(rows),
                    'view': view, 'month_year': month}

        count_sql = head + f"\nSELECT COUNT(*) AS cnt FROM {src}{cf_where} OPTION(RECOMPILE)"
        data_sql  = (head + f"\nSELECT * FROM {src}{cf_where} ORDER BY {order} "
                            "OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY OPTION(RECOMPILE)")

        cur = conn.cursor()
        _build_chain(cur)
        with _phase(_tag, 'count') as box:
            csql, cvals = _to_positional(count_sql, params)
            cur.execute(csql, cvals)
            total = cur.fetchone()[0]
            box.append(total)

        with _phase(_tag, 'page') as box:
            dsql, dvals = _to_positional(data_sql, params)
            cur.execute(dsql, dvals)
            rows = _rows_to_dicts(cur)
            box.append(len(rows))

        # 'Store in DB' checkbox: persist the FULL filtered Options result to
        # CO_OPT_OPTIONS_RESULT — replace-by-scope (months x maj_cats x segs x rdcs),
        # all server-side (DELETE scope + INSERT..SELECT, one transaction). Header
        # col_filters intentionally NOT applied: the stored set is the full scope.
        stored = None
        if view in _STORABLE and req.store_result:
            _cfg = _STORABLE[view]
            _cfg['ensure'](conn)
            sparams = dict(params)
            sparams['run_by'] = (req.saved_by or 'system')[:100]
            # Next id comes from the TINY run table, never from MAX() over the 11.7 M-row
            # result table — that scan used to run inside the store transaction.
            cur.execute(f"SELECT ISNULL(MAX(RUN_ID), 0) + 1 FROM dbo.{_cfg['run']}")
            _r = cur.fetchone()
            sparams['run_id'] = int(_r[0]) if _r and _r[0] is not None else 1
            # Built from `params`, NOT from req.*_s — params holds the RESOLVED scope
            # (_multi collapses the multi-select list and the legacy single field into one
            # pipe-joined string) and is exactly what the DELETE below and the data query
            # ran with. Reading req.maj_cats directly would record an empty scope whenever a
            # caller used the legacy `maj_cat` field, and the restore would then hydrate the
            # filters to "All" over a single-category result — the very bug this fixes.
            _scope_list = lambda v: [x for x in str(v).split('|') if x] if v else []
            sparams['run_scope'] = json.dumps({
                'month_years': _scope_list(params.get('month_year')),
                'maj_cats':    _scope_list(params.get('maj_cat')),
                'rng_segs':    _scope_list(params.get('rng_seg')),
                'rdc_cds':     _scope_list(params.get('rdc_cd')),
                'band_round':  params.get('band_round'),
            })
            # OPTION(RECOMPILE): the WHERE is a catch-all (`@x IS NULL OR col IN (...)`), so
            # one cached plan has to serve every filter shape and degenerates into a scan of
            # the 11.7 M-row table. Recompiling per call lets the NULL params fold away and
            # the (MONTH_YEAR, MAJ_CAT, RNG_SEG, ST_CD) index be seeked.
            del_sql = f"DELETE FROM dbo.{_cfg['result']}" + _STORE_DELETE_WHERE + "\nOPTION(RECOMPILE)"
            with _phase(_tag, 'store-delete') as box:
                xsql, xvals = _to_positional(del_sql, sparams)
                cur.execute(xsql, xvals)
                box.append(cur.rowcount)
            # For `options` this reads #co_chain, so the CHAINED NET_ST_CL_STK_Q is what
            # gets stored — the tab pages off this table, so the chain must land here.
            # For `optionpr` there is no chain and src is `final`.
            ins_sql = head + f"""
                INSERT INTO dbo.{_cfg['result']} ({_cfg['cols']}, RUN_BY, RUN_ID)
                SELECT {_cfg['cols']}, @run_by, @run_id
                FROM {src} OPTION(RECOMPILE)"""
            with _phase(_tag, 'store-insert') as box:
                xsql, xvals = _to_positional(ins_sql, sparams)
                cur.execute(xsql, xvals)
                # COUNT the stored rows rather than trusting cur.rowcount: this is a
                # multi-statement batch (CTE head + INSERT..SELECT + OPTION(RECOMPILE)) and
                # pyodbc answers -1 for those. That -1 surfaced as "-1 option rows stored" in
                # the UI and as a row count of -1 in the run log. The count is an index seek
                # on RUN_ID, so it costs nothing.
                stored = cur.rowcount
                try:
                    cur.execute(f"SELECT COUNT(*) FROM dbo.{_cfg['result']} WHERE RUN_ID = ?",
                                int(sparams['run_id']))
                    stored = int(cur.fetchone()[0])
                except Exception as _e:
                    logger.warning(f"[co-opt-pr] stored-row count failed, keeping rowcount: {_e}")
                box.append(stored)
            # The run's metadata lands ONCE here, not on every stored row.
            sparams['row_count'] = int(stored or 0)
            meta_sql = f"""
                INSERT INTO dbo.{_cfg['run']} (RUN_ID, RUN_BY, RUN_SCOPE, ROW_COUNT)
                VALUES (@run_id, @run_by, @run_scope, @row_count)"""
            xsql, xvals = _to_positional(meta_sql, sparams)
            cur.execute(xsql, xvals)

            # SESSION LINK. An Option PR run is computed against whatever Options run is
            # current for its scope, but nothing recorded WHICH one — so a saved session could
            # not later reopen the pair it was built from, and the Saved page had to guess by
            # scope and timestamp. Stamp the pointer at store time instead: exact, and cheap
            # (one scalar read of a table with one row per run).
            #   options runs have no parent, so the column stays NULL there.
            if view == 'optionpr':
                try:
                    cur.execute("""
                        IF NOT EXISTS (SELECT 1 FROM sys.columns
                                       WHERE object_id = OBJECT_ID('dbo.CO_OPT_OPTIONPR_RUN')
                                         AND name = 'OPT_RUN_ID')
                          ALTER TABLE dbo.CO_OPT_OPTIONPR_RUN ADD OPT_RUN_ID BIGINT NULL
                    """)
                    conn.commit()
                    cur.execute("""
                        UPDATE dbo.CO_OPT_OPTIONPR_RUN
                           SET OPT_RUN_ID = (SELECT MAX(RUN_ID) FROM dbo.CO_OPT_OPTIONS_RUN)
                         WHERE RUN_ID = ?""", int(sparams['run_id']))
                except Exception as _e:
                    # A missing pointer degrades the Saved page to its scope-and-time fallback;
                    # it must never fail the store the user actually asked for.
                    logger.warning(f"[co-opt-pr] OPT_RUN_ID stamp failed: {_e}")

            conn.commit()   # delete + insert + run row land together; failure above rolls back

        cur.close()

        out = {'data': rows, 'total': total, 'page': page, 'limit': limit,
               'view': view, 'month_year': month}
        if stored is not None:
            out['stored'] = stored
        _ms = (time.perf_counter() - _t0) * 1000
        logger.info(f"[co-opt-pr] {_tag} TOTAL          {_ms:>9,.0f} ms · {total:,} rows")
        out['duration_ms'] = int(_ms)
        return out
    except Exception as e:
        logger.exception('co-opt-pr-run failed')
        return {'error': str(e), 'data': [], 'total': 0, 'page': req.page, 'limit': req.limit}
    finally:
        # best-effort: connections are pooled, so never hand back a session still
        # holding #co_chain (the next request's DROP guards this too).
        try:
            c = conn.cursor()
            c.execute(_OPTIONS_CHAIN_DROP)
            c.close()
        except Exception:
            pass
        conn.close()


@router.post('/co-opt-pr-save')
def co_opt_pr_save(req: CoOptPrRequest):
    """Persist the batta (final) view into CO_OPT_PR_RESULT (delete+insert per month scope)."""
    conn = get_connection()
    t0 = time.time()
    try:
        if not _opt_pr_tables_ready(conn):
            return {'error': 'OPT PR input tables missing — upload the 5 input files first.'}
        _ensure_co_opt_pr_result_tables(conn)

        month, params = _build_params(req, conn, 'batta')
        cte = _CTE_MULTI + _STAGE2_TAIL + _VIEW_FINAL['batta']

        cur = conn.cursor()
        # clear previous save for the same scope (month + optional maj_cat(s)/rng_seg)
        del_sql = """
            DELETE FROM dbo.CO_OPT_PR_RESULT
            WHERE (@month_year IS NULL OR MONTH_YEAR IN (SELECT value FROM STRING_SPLIT(@month_year, '|')))
              AND (@maj_cat    IS NULL OR MAJ_CAT    IN (SELECT value FROM STRING_SPLIT(@maj_cat, '|')))
              AND (@rng_seg    IS NULL OR RNG_SEG    IN (SELECT value FROM STRING_SPLIT(@rng_seg, '|')))
        """
        dsql, dvals = _to_positional(del_sql, params)
        cur.execute(dsql, dvals)

        ins_sql = cte + """
            INSERT INTO dbo.CO_OPT_PR_RESULT
                (MAJ_CAT, RNG_SEG, MONTH_YEAR, OPT_NO, SEG_RANK, ST_CNT, PR_OPT_Q,
                 ART_SNO, BATTA_MJ, BATTA_MJ_SEG, OPT_PR, STATUS, SAVED_BY)
            SELECT MAJ_CAT, RNG_SEG, MONTH_YEAR, OPT_NO, SEG_RANK, ST_CNT, PR_OPT_Q,
                   ART_SNO, BATTA_MJ, BATTA_MJ_SEG, OPT_PR, STATUS, @saved_by
            FROM final OPTION(RECOMPILE)
        """
        params['saved_by'] = req.saved_by or 'system'
        isql, ivals = _to_positional(ins_sql, params)
        cur.execute(isql, ivals)
        row_count = cur.rowcount
        conn.commit()

        dur = int((time.time() - t0) * 1000)
        log_sql = """
            INSERT INTO dbo.CO_OPT_PR_SAVE_LOG (MONTH_YEAR, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY)
            VALUES (@month_year, @filter_json, @row_count, @duration_ms, @saved_by)
        """
        lsql, lvals = _to_positional(log_sql, {
            'month_year': month,
            'filter_json': json.dumps({'maj_cat': params['maj_cat'], 'rng_seg': params['rng_seg'], 'rdc_cd': params['rdc_cd']}),
            'row_count': row_count, 'duration_ms': dur, 'saved_by': params['saved_by'],
        })
        cur.execute(lsql, lvals)
        conn.commit()
        cur.close()

        return {'saved': row_count, 'month_year': month, 'duration_ms': dur}
    except Exception as e:
        logger.exception('co-opt-pr-save failed')
        try:
            conn.rollback()
        except Exception:
            pass
        return {'error': str(e)}
    finally:
        conn.close()
