"""
history_sql.py — the Snowflake stand-in for ARS ``COUNT_STOCK_DATA_18M``.

ARS reads one pre-built table keyed (MATNR, WERKS, STOCK_DATE, KPI). It is filled
outside the ARS repo, so its rules were read off its rows and reproduced here; on
2026-10-25 the result matched ARSDBPRO exactly (to the paisa) for HA10, HB05 and HN22.

    KPI    STOCK_DATE (label)    OP stock at         CL stock at   sale over
    L7D    D                     D-7                 D             D-6 .. D
    L30D   D                     D-29                D             D-29 .. D
    L18M   each month-end E      previous month-end  E             the month
    L18M   D (current month)     last month-end      D             month start .. D

D is the as-of date; the L18M month-ends are the 18 before D's month (ARS on
2026-10-25: 2025-04-30 .. 2026-09-30, plus 2026-10-25).

Stock is ``BRONZE.ET_STOCK_DATA`` summed over LGORT 0001 + 0006 + 0017, NET of
negatives (that sum, and only that sum, reproduces ARS). Sale / GM come from
``BRONZE.DAY_WISE_ST_VAR_SALE``. ET_STOCK_DATA pads MATNR to 18 digits; the other
two do not, so it is LTRIM'd.

A builder rather than a view: parity needs ARS's as-of date, and a run only needs
the slices its presets ask for — a view would scan all 18 months every time.
"""
from __future__ import annotations

import calendar
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Iterable, Optional

from .constants import (DC_NAMED_LGORTS, FALLBACK_PROD, PROD_ARTICLE, PROD_MAJ_CAT, PROD_MASTER, PROD_SEG,
                        SALE_FACT, STOCK_FACT, STOCK_LGORTS, STORE_MASTER)

N_MONTHS = 18


@dataclass(frozen=True)
class Slice:
    kpi: str           # 'L7D' | 'L30D' | 'L18M'
    label: date        # the STOCK_DATE ARS files the row under
    op_date: date      # opening stock read on this date
    cl_date: date      # closing stock read on this date
    sale_from: date    # sale window, both ends inclusive
    sale_to: date


def _month_end(y: int, m: int) -> date:
    return date(y, m, calendar.monthrange(y, m)[1])


def _prev_month_end(d: date) -> date:
    return d.replace(day=1) - timedelta(days=1)


# [DFS] MAJ_CAT source = planning (user, 28-Nov-2026): where the ARS product master has no value
# for an article (12,912 articles sold Sep-Nov 2026 are missing from it), take the planning
# master's (CTE fb) for the groupings whose planning field IS the same data - measured on
# Sep-Nov 2026 sale where both masters carry a value: FIT = M_FIT 100%, CLR = NEW_COLOR_CODE
# 98.2%, SZ = NEW_SIZE_DESC 99.5%, M_VND_CD = VENDOR_CODE 93.9%. RNG_SEG goes planning FIRST
# (user asked; RANGE_SEGMENT, else the ARS one upper-cased). Other groupings (WEAVE_2 12%,
# FAB 57%, MACRO_MVGR 69%, BODY 53%, M_YARN_02 0%, MICRO_MVGR) keep the ARS value or 'NA'.
# Whatever is still unmapped lands on the 'NA' row repo.master_grid adds per MAJ_CAT (vendor:
# code 0), so it stays in the totals instead of falling out of the left join.
PLANNING_FALLBACK = {"FIT", "CLR", "SZ"}


def planning_grouping_expr(gc_col: str, default: str) -> str:
    if gc_col == "RNG_SEG":
        return "COALESCE(fb.RNG_SEG, UPPER(NULLIF(TRIM(p.RNG_SEG), '')), 'NA')"
    if gc_col in PLANNING_FALLBACK:
        return f"COALESCE(NULLIF(TRIM(p.{gc_col}), ''), fb.{gc_col}, 'NA')"
    if gc_col == "M_VND_CD":
        return "COALESCE(p.M_VND_CD, fb.M_VND_CD, 0)"
    return default


def l18m_dates(as_of: date) -> list[date]:
    """The L18M STOCK_DATEs ARS offers on ``as_of``, ascending (18 month-ends + as_of)."""
    out, e = [], _prev_month_end(as_of)
    for _ in range(N_MONTHS):
        out.append(e)
        e = _prev_month_end(e)
    return sorted(out) + [as_of]


def slices(as_of: date, *, l7d: bool, l30d: bool, months: Iterable[str]) -> list[Slice]:
    """The slices a run needs. A month no longer in the 18-month window is ignored —
    ARS would simply find no rows for it."""
    out: list[Slice] = []
    if l7d:
        out.append(Slice("L7D", as_of, as_of - timedelta(days=7), as_of,
                         as_of - timedelta(days=6), as_of))
    if l30d:
        out.append(Slice("L30D", as_of, as_of - timedelta(days=29), as_of,
                         as_of - timedelta(days=29), as_of))
    valid = set(l18m_dates(as_of))
    for m in sorted({date.fromisoformat(str(x)[:10]) for x in months if x}):
        if m not in valid:
            continue
        out.append(Slice("L18M", m, _prev_month_end(m), m, m.replace(day=1), m))
    return out


def as_of_sql() -> str:
    """The latest date both facts have loaded — ARS's 'latest data date'."""
    return (f"SELECT LEAST((SELECT MAX(DT) FROM {SALE_FACT}), "
            f"(SELECT MAX(STOCK_DATE)::DATE FROM {STOCK_FACT})) AS AS_OF")


def _slices_cte(sl: list[Slice]) -> str:
    rows = ",\n        ".join(
        f"('{s.kpi}', '{s.label}'::DATE, '{s.op_date}'::DATE, '{s.cl_date}'::DATE, "
        f"'{s.sale_from}'::DATE, '{s.sale_to}'::DATE)" for s in sl)
    return f"sl (KPI, LBL, OPD, CLD, SF, ST) AS (SELECT * FROM VALUES\n        {rows})"


def _in(xs) -> str:
    return ",".join("'" + str(x).replace("'", "''") + "'" for x in xs)


def _stotal_stk(stock: dict, d_list: str, w_filter: str) -> str:
    """The stk CTE under the Open Stock S.TOTAL rule, exactly as Store / DC Stock (Monthly)
    add it up: each site's stock by location (a DC's unnamed locations as OTHER), only the
    picked locations, each counted as max(location, 0) — per article, site, day and
    location. Stores (STORE type) take store_locs; DCs (DC type) take dc_locs and come out
    as WERKS 'DC:<code>', which match no store and no sale: the engine adds them to the
    company row only (algo add_dc_stock)."""
    store_locs = [str(x) for x in stock.get("store_locs") or []]
    dc_locs = [str(x) for x in stock.get("dc_locs") or []]
    pick = [f"(TYP = 'STORE' AND TAG IN ({_in(store_locs)}))"] if store_locs else []
    if dc_locs:
        pick.append(f"(TYP = 'DC' AND TAG IN ({_in(dc_locs)}))")
    if not pick:
        pick = ["FALSE"]
    return ("stk AS (SELECT MATNR, IFF(TYP = 'DC', 'DC:' || WERKS, WERKS) AS WERKS, D, "
            "SUM(GREATEST(Q, 0)) AS Q, SUM(GREATEST(V, 0)) AS V FROM ("
            "SELECT LTRIM(e.MATNR, '0')::VARCHAR AS MATNR, TRIM(e.WERKS)::VARCHAR AS WERKS, e.STOCK_DATE::DATE AS D, st.TYP, "
            f"IFF(TYP = 'DC' AND LGORT NOT IN ({_in(DC_NAMED_LGORTS)}), 'OTHER', LGORT) AS TAG, "
            f"SUM(e.LABST) AS Q, SUM(e.LABST_DMBTR) AS V FROM {STOCK_FACT} e "
            f"JOIN (SELECT TRIM(ST_CD) AS ST_CD, UPPER(TRIM(NVL(ST_TYP, ''))) AS TYP FROM {STORE_MASTER} "
            "QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1) st "
            "ON st.ST_CD = TRIM(e.WERKS) AND st.TYP IN ('STORE', 'DC') "
            f"WHERE e.STOCK_DATE::DATE IN ({d_list}){w_filter} GROUP BY 1, 2, 3, 4, 5) "
            f"WHERE {' OR '.join(pick)} GROUP BY 1, 2, 3)")


def history_sql(sl: list[Slice], *, level: str, gc_col: Optional[str] = None,
                gc_alias: Optional[str] = None, gc_numeric: bool = False,
                majcats: Optional[list[str]] = None, werks: Optional[list[str]] = None,
                stock: Optional[dict] = None, segments: str = "ars", majcat_source: str = "ars"):
    """SQL + binds for the history rows of ``sl``.

    level='group'   — exactly ARS ``_load_base_kpi_data``'s result: KPI, STOCK_DATE,
                      ST_CD, MAJ_CAT, <gc_alias>, OP_STK_Q .. GM_V (qty / 1000,
                      value / 100000), APP + GM only, optionally MAJ_CAT-filtered.
                      ``gc_col`` is a product-master column taken from constants,
                      never from a request.
    level='article' — the raw COUNT_STOCK_DATA_18M rows (MATNR, WERKS, STOCK_DATE, KPI,
                      OP_STK_QTY .. GM_VAL, zero -> NULL), for parity.

    ``stock`` is the run's stock rule (repo.stock_rule_now): None or {"rule": "ars"} reads
    ARS's STOCK_LGORTS, netted. {"rule": "stotal", "store_locs": [...], "dc_locs": [...]}
    reads the Open Stock (Monthly) S.TOTAL instead — see _stotal_stk.

    ``segments`` (level='group'): 'ars' = APP + GM articles of the ARS master only, as ARS.
    'all' = every segment, and an article the ARS master lacks keeps its rows with MAJ_CAT
    from FALLBACK_PROD and grouping 'NA' (NULL for a numeric grouping).
    ``majcat_source`` (level='group'): 'ars' = the ARS master's MAJ_CAT. 'planning' = the
    planning product master's (FALLBACK_PROD), the ARS master's only where planning has none.
    """
    if not sl:
        raise ValueError("no history slices requested")
    params: dict = {}
    w_filter = ""
    if werks:
        ph = []
        for i, w in enumerate(werks):
            params[f"w{i}"] = w
            ph.append(f"@w{i}")
        w_filter = f" AND {{col}} IN ({', '.join(ph)})"
    dates = sorted({s.op_date for s in sl} | {s.cl_date for s in sl})
    d_list = ", ".join(f"'{d}'::DATE" for d in dates)
    lo, hi = min(s.sale_from for s in sl), max(s.sale_to for s in sl)
    lg = ",".join(f"'{x}'" for x in STOCK_LGORTS)

    if stock and stock.get("rule") == "stotal":
        stk = _stotal_stk(stock, d_list, w_filter.format(col="TRIM(e.WERKS)"))
    else:
        stk = (f"stk AS (SELECT LTRIM(MATNR, '0')::VARCHAR AS MATNR, WERKS::VARCHAR AS WERKS, STOCK_DATE::DATE AS D, "
               f"SUM(LABST) AS Q, SUM(LABST_DMBTR) AS V FROM {STOCK_FACT} "
               f"WHERE LGORT IN ({lg}) AND STOCK_DATE::DATE IN ({d_list})"
               f"{w_filter.format(col='WERKS')} GROUP BY 1, 2, 3)")
    sale = (f"sale AS (SELECT sl.KPI, sl.LBL, s.ARTICLE_NUMBER::VARCHAR AS MATNR, s.ST_CD::VARCHAR AS WERKS, "
            f"SUM(s.SALE_Q) AS SQ, SUM(s.SALE_V) AS SV, SUM(s.GM_V) AS GV "
            f"FROM {SALE_FACT} s JOIN sl ON s.DT BETWEEN sl.SF AND sl.ST "
            f"WHERE s.DT BETWEEN '{lo}'::DATE AND '{hi}'::DATE{w_filter.format(col='s.ST_CD')} "
            f"GROUP BY 1, 2, 3, 4)")
    op = ("op AS (SELECT sl.KPI, sl.LBL, stk.MATNR, stk.WERKS, stk.Q, stk.V "
          "FROM stk JOIN sl ON stk.D = sl.OPD)")
    cl = ("cl AS (SELECT sl.KPI, sl.LBL, stk.MATNR, stk.WERKS, stk.Q, stk.V "
          "FROM stk JOIN sl ON stk.D = sl.CLD)")
    keys = ("k AS (SELECT KPI, LBL, MATNR, WERKS FROM op UNION SELECT KPI, LBL, MATNR, WERKS FROM cl "
            "UNION SELECT KPI, LBL, MATNR, WERKS FROM sale)")
    art = ("art AS (SELECT k.KPI, k.LBL, k.MATNR, k.WERKS, op.Q AS OPQ, op.V AS OPV, "
           "cl.Q AS CLQ, cl.V AS CLV, sale.SQ, sale.SV, sale.GV FROM k "
           "LEFT JOIN op   ON op.KPI = k.KPI AND op.LBL = k.LBL AND op.MATNR = k.MATNR AND op.WERKS = k.WERKS "
           "LEFT JOIN cl   ON cl.KPI = k.KPI AND cl.LBL = k.LBL AND cl.MATNR = k.MATNR AND cl.WERKS = k.WERKS "
           "LEFT JOIN sale ON sale.KPI = k.KPI AND sale.LBL = k.LBL AND sale.MATNR = k.MATNR AND sale.WERKS = k.WERKS)")
    ctes = ",\n".join([_slices_cte(sl), stk, sale, op, cl, keys, art])

    if level == "article":
        return (f"WITH {ctes}\nSELECT MATNR, WERKS, LBL AS STOCK_DATE, KPI, "
                "NULLIF(OPQ, 0) AS OP_STK_QTY, NULLIF(OPV, 0) AS OP_STK_VAL, "
                "NULLIF(CLQ, 0) AS CL_STK_QTY, NULLIF(CLV, 0) AS CL_STK_VAL, "
                "NULLIF(SQ, 0) AS SALE_QTY, NULLIF(SV, 0) AS SALE_VAL, NULLIF(GV, 0) AS GM_VAL FROM art"), params

    if level != "group" or not gc_col or not gc_alias:
        raise ValueError("level='group' needs gc_col and gc_alias")
    # ARS _get_grouping_expr: numeric columns as-is, text ones blank -> 'NA'.
    gexpr = f"p.{gc_col}" if gc_numeric else f"COALESCE(NULLIF(p.{gc_col}, ''), 'NA')"
    use_fb = segments == "all" or majcat_source == "planning"
    if use_fb:
        ctes += (",\nfb AS (SELECT LTRIM(ARTICLE_NUMBER, '0')::VARCHAR AS AN, "
                 "TRIM(MAJOR_CATEGORY_DESCRIPTION) AS MAJ_CAT, "
                 "UPPER(NULLIF(TRIM(RANGE_SEGMENT), '')) AS RNG_SEG, "
                 "NULLIF(TRIM(M_FIT), '') AS FIT, NULLIF(TRIM(NEW_COLOR_CODE::VARCHAR), '') AS CLR, "
                 "NULLIF(TRIM(NEW_SIZE_DESC::VARCHAR), '') AS SZ, "
                 "TRY_TO_NUMBER(TRIM(VENDOR_CODE::VARCHAR)) AS M_VND_CD "
                 f"FROM {FALLBACK_PROD} WHERE TRIM(NVL(MAJOR_CATEGORY_DESCRIPTION, '')) <> '' "
                 "QUALIFY ROW_NUMBER() OVER (PARTITION BY LTRIM(ARTICLE_NUMBER, '0') "
                 "ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")
    if segments == "all":
        src = f"FROM art LEFT JOIN {PROD_MASTER} p ON p.{PROD_ARTICLE} = art.MATNR\n"
        conds = []
    else:
        src = f"FROM art JOIN {PROD_MASTER} p ON p.{PROD_ARTICLE} = art.MATNR\n"
        conds = [f"p.{PROD_SEG} IN ('APP','GM')"]
    if use_fb:
        src += "  LEFT JOIN fb ON fb.AN = art.MATNR\n"
        mj = (f"COALESCE(fb.MAJ_CAT, p.{PROD_MAJ_CAT})" if majcat_source == "planning"
              else f"COALESCE(p.{PROD_MAJ_CAT}, fb.MAJ_CAT)")
    else:
        mj = f"p.{PROD_MAJ_CAT}"
    if segments == "all":
        conds.append(f"{mj} IS NOT NULL")
    # [DFS] MAJ_CAT source = planning also files RNG_SEG by the planning master (user, 28-Nov-2026):
    # RANGE_SEGMENT first, then the ARS master's (upper-cased: its 'v' / 'p' / 'sp' meet the
    # hierarchy's V / P / SP), then 'NA'. 12,912 articles sold Sep-Nov 2026 are missing from the
    # ARS master; with its RNG_SEG only they fell to 'NA' and out of the company row (L3M 366.77 cr
    # -> 379.73 cr of 382.07). Only RNG_SEG: FIT equals M_FIT already, and WEAVE_2 / M_YARN_02 /
    # FAB / MACRO_MVGR / BODY are different fields in the planning master (measured 28-Nov-2026).
    if use_fb and majcat_source == "planning":
        gexpr = planning_grouping_expr(gc_col, gexpr)
    where = f"WHERE {' AND '.join(conds)}"
    mj_filter = ""
    if majcats:
        ph = []
        for i, m in enumerate(majcats):
            params[f"mj{i}"] = m
            ph.append(f"@mj{i}")
        mj_filter = f" AND {mj} IN ({', '.join(ph)})"
    sql = (f"WITH {ctes}\n"
           f"SELECT art.KPI, art.LBL AS STOCK_DATE, art.WERKS AS ST_CD, {mj} AS MAJ_CAT, "
           f"{gexpr} AS {gc_alias},\n"
           "  COALESCE(SUM(art.OPQ)/1000, 0)   AS OP_STK_Q,\n"
           "  COALESCE(SUM(art.OPV)/100000, 0) AS OP_STK_V,\n"
           "  COALESCE(SUM(art.CLQ)/1000, 0)   AS CL_STK_Q,\n"
           "  COALESCE(SUM(art.CLV)/100000, 0) AS CL_STK_V,\n"
           "  COALESCE(SUM(art.SQ)/1000, 0)    AS SALE_Q,\n"
           "  COALESCE(SUM(art.SV)/100000, 0)  AS SALE_V,\n"
           "  COALESCE(SUM(art.GV)/100000, 0)  AS GM_V\n"
           f"{src}{where}{mj_filter}\n"
           "GROUP BY 1, 2, 3, 4, 5")
    return sql, params
