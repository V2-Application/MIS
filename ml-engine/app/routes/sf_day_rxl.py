"""
Snowflake MIS — DAY_WISE_RXL_SUMMARY (mounted under /sf-day-trend-report/rxl).

Asked 14-Dec-2026: the user's workbook DAY-WISE-RXL-TD-MTD-SALES-SUMMARY (sheet 01-DAY-WISE-TD-MTD-RXL;
row 4 = main header, row 5 = column names, row 7 = the formula of each column) as a report in the Day
Wise Trend Reports list. It is the Excel's own layout, NOT the Day Wise Trend engine's: ONE ROW PER
STORE PER DAY of the report date's month, the store's details, the TD block for that day, and the
store's MTD block as at the report date (the same on every row of a store, exactly as the sheet's
SUMIFS give it). Values in LAKHS ("NOTE : VALUE IN LACS"), PSF in rupees per sq ft, % as fractions.

THE COLUMNS AND WHERE EACH COMES FROM (checked against the sheet's HB05 row of 13-Dec-2026):
  ST-NM .. CM NAME     GOLD.HR_HIER_STORE (territory, head, zone, zonal name, cluster, CM - exact
                       match), area / state / opening date off SLV_MIS_STORE_MASTER, Durga Puja off
                       SLV_DIM_STORE. LYSM AREA 2025 = the same area (no last-year area is stored).
  ST-STATS TD / MTD    the store's OLD / NEW / UPC. ST-STATS = "INC" when (report date + 1) - opening
                       date <= 60, else TD (the sheet's =IF(($A$1+1)-$C<=60,"INC",$O)).
  DAY WEEK             WK-n of the financial year, weeks starting Monday (the sheet's formula).
  TEMPERATURE MIN/MAX  blank: the only master (AKS_SILVER.TEMPERATURE_MASTER) has a monthly minimum
                       that does not match the sheet (12 vs 15 for HB05) and no maximum.
  LYSP VAL / LYSP GM   the sale / GM of the store's LYSP day (SLV_LYSP_MASTER_PLANNING.LYS_DATE, the
                       same weekday last year): 23.0338 / 6.9910 for HB05 = the sheet.
  INC BGT              the day's RXL budget (STORE_DAY_WISE_LIVE via VW_STORE_DAY_RXL_SALE): 22.92
                       (sheet 22.93), month 509 = 509.
  BGT VAL              = INC BGT for now (user, 14-Dec): the sheet's lower "revised" budget (404 for
                       the month) is in no table. So ACH% INT = ACH% REV and INC MTD = AUTO MTD.
  SALE ACT / GM        BRONZE.DAY_WISE_ST_VAR_SALE: 18.9506 / 6.1845 = the sheet.
  BGT STK              the month's planned display VALUE (VW_PLAN_STORE_LIVE.DISPLAY_V): 265.7865 = the
                       sheet.
  ACT STK / 0006       the day's 0001 / 0006 stock value (DAY_WISE_ST_VAR_STOCK, that exact day, missing
                       = 0). NOTE the sheet's ACT STK for HB05 (36.1653) is our 0006 value.
  ACT STK PSF          (0001 + 0006) stock / area (user, 14-Dec) - the sheet adds ACT STK to itself.
  YTLM SALE / GM       sale / GM from 1-Apr of the financial year to the end of last month (blank in
                       the sheet); YTD = YTLM + MTD.
Every IFERROR(x / y, 0) is DIV0. MTD per-day columns divide by the report date's day of the month
(the sheet's AK1); INC AVG BGT / AVG MTD BGT divide the month by 30, as the sheet does.

STORES: every store in HR_HIER_STORE (upcoming ones too, as the sheet lists them) plus any store with
an RXL budget in the month. Future days of the month carry their budget and LYSP; sale and stock are 0.

ONE QUERY PER REPORT DATE, CACHED. The YTLM sum reads ~8 months of the variant-level sale, so the whole
month (stores x days, ~15k rows) is built once per report date and kept for an hour; paging, filters,
sorting and the export work on that copy.
"""
import io
import json
import logging
import threading
import time
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from . import sf_var_combined as base

router = APIRouter()
logger = logging.getLogger(__name__)

SLUG = "day-wise-rxl-summary"
TITLE = "DAY_WISE_RXL_SUMMARY"
VIEW = "V2RETAIL.SILVER.VW_DT_DAY_WISE_RXL_SUMMARY"

# (key, row-4 group, row-5 name, format). Formats: t text, d date, n number (2 dp), p fraction shown
# as %, q whole number. The order is the sheet's, A .. CB (its empty spacer columns X, AW left out).
COLS = [
    ("ST_NM", "", "ST-NM", "t"), ("ST_CD", "", "ST-CD", "t"), ("ST_OP_DT", "", "ACT OP-DT", "d"),
    ("STATE", "", "STATE-NM", "t"), ("D_PUJA", "", "DURGA PUJA", "t"),
    ("AREA_L", "", "AREA NEW (LAKH SQ FT)", "n"), ("AREA", "", "AREA NEW", "q"),
    ("LY_AREA", "", "LYSM AREA 2025", "q"), ("TERRITORY", "", "TERITORY", "t"),
    ("TERRITORY_HEAD", "", "TERITORY HEAD", "t"), ("ZONE", "", "ZONE", "t"),
    ("ZONAL_NAME", "", "ZONAL NAME", "t"), ("CLUSTER", "", "CLUSTER", "t"), ("CM_NAME", "", "CM NAME", "t"),
    ("ST_STATS_TD", "ST-STATS", "TD", "t"), ("ST_STATS_MTD", "ST-STATS", "MTD", "t"),
    ("ST_STATS", "", "ST-STATS", "t"), ("DAY_WEEK", "", "DAY WEEK", "t"), ("MTH", "", "MTH", "d"),
    ("TEMP_MIN", "TEMPERATURE", "MIN", "n"), ("TEMP_MAX", "TEMPERATURE", "MAX", "n"),
    ("DT", "", "DATE", "d"), ("WORKING_SHEET", "", "WORKING SHEET", "t"),
    ("LYSP_V", "", "LYSP VAL", "n"), ("INC_BGT", "", "INC BGT", "n"),
    ("BGT_V", "TD", "BGT VAL", "n"), ("SALE_V", "TD", "SALE ACT", "n"), ("GM_V", "TD", "GM", "n"),
    ("LYSP_GM", "TD", "LYSP GM", "n"), ("BGT_PSF", "TD", "BGT PSF", "n"), ("ACT_PSF", "TD", "ACT PSF", "n"),
    ("LYSP_PSF", "TD", "LYSP PSF", "n"), ("ACT_GP_PSF", "TD", "ACT GP-PSF", "n"),
    ("LYSP_GP_PSF", "TD", "LYSP GP-PSF", "n"), ("STR", "TD", "STR", "n"), ("FILL_RATE", "TD", "FILL RATE %", "p"),
    ("BGT_STK_PSF", "TD", "BGT STK PSF", "n"), ("ACT_STK_PSF", "TD", "ACT STK PSF", "n"),
    ("BGT_STK", "TD", "BGT STK", "n"), ("ACT_STK", "TD", "ACT STK", "n"), ("STK_0006", "TD", "0006-ACT STK", "n"),
    ("TD_SALE_GR", "TD", "TD-SALE LYSP GR %", "p"), ("TD_GP_GR", "TD", "TD-GP LYSP GR %", "p"),
    ("TD_ACH_INT", "TD", "TD-SALE ACH% INT", "p"), ("TD_ACH_REV", "TD", "TD-SALE ACH% REV", "p"),
    ("TD_GM_P", "TD", "TD-GM %", "p"), ("LYSP_TD_GM_P", "TD", "LYSP TD-GM %", "p"),
    ("M_INC_BGT", "MTD", "INC BGT", "n"), ("M_BGT_V", "MTD", "BGT VAL", "n"),
    ("M_INC_BGT_TILL", "MTD", "INC BGT-TILL-DT", "n"), ("M_BGT_TILL", "MTD", "BGT TILL-DT", "n"),
    ("M_INC_AVG_BGT", "MTD", "INC AVG BGT", "n"), ("M_AVG_BGT", "MTD", "AVG MTD BGT", "n"),
    ("M_SALE", "MTD", "MTD SALE", "n"), ("YTD_SALE", "MTD", "YTD SALE", "n"), ("YTLM_SALE", "MTD", "YTLM SALE", "n"),
    ("M_GM", "MTD", "ACT MTD GM", "n"), ("YTD_GM", "MTD", "YTD GM", "n"), ("YTLM_GM", "MTD", "YTLM GM", "n"),
    ("M_LYSP_GM", "MTD", "LYSP GM", "n"), ("M_PD_INT_BGT", "MTD", "MTD PD INT-BGT", "n"),
    ("M_PD_REV_BGT", "MTD", "MTD PD REV-BGT", "n"), ("M_ACT_AVG", "MTD", "MTD ACT AVG", "n"),
    ("M_GP_PSF", "MTD", "MTD GP-PSF", "n"), ("M_LYSP_GP_PSF", "MTD", "LYSP GP-PSF", "n"),
    ("M_PD_BGT_PSF", "MTD", "MTH PD-BGT PSF", "n"), ("M_PD_ACT_PSF", "MTD", "MTH PD-ACT PSF", "n"),
    ("HV_STAT", "MTD", "H-V STAT", "t"), ("CO_MTD_ACT", "MTD", "CO MTD ACT", "n"),
    ("M_ACH_INT_PD", "MTD", "MTD INT-PD ACH %", "p"), ("M_ACH_REV_PD", "MTD", "MTD REV-PD ACH %", "p"),
    ("M_LYSP_SALE", "MTD", "LYSP SALE", "n"), ("M_LYSP_GR", "MTD", "LYSP MTD GR %", "p"),
    ("M_GP_GR", "MTD", "GP LYSP GR %", "p"), ("M_GM_P", "MTD", "GM %", "p"), ("M_LYSP_GM_P", "MTD", "LYSP GM %", "p"),
    ("ACH_INC_MTD", "ACH%", "INC MTD", "p"), ("ACH_AUTO_MTD", "ACH%", "AUTO MTD", "p"),
]
KEYS = [c[0] for c in COLS]
FILTER_DIMS = ["TERRITORY", "ZONE", "CLUSTER", "STATE", "ST_STATS_TD", "ST_STATS", "HV_STAT"]


def build_sql(anchor_sql: str) -> str:
    """The whole month as at `anchor_sql` (a SQL DATE expression), one row per store x day."""
    L = "100000"
    return f"""
WITH p AS (SELECT a.R, DATE_TRUNC('MONTH', a.R) M0, LAST_DAY(a.R) M1, DAY(a.R) N,
                  DATE_FROM_PARTS(IFF(MONTH(a.R) >= 4, YEAR(a.R), YEAR(a.R) - 1), 4, 1) FY0
             FROM (SELECT {anchor_sql}::DATE R) a),
cal AS (SELECT DATEADD(day, g.i, p.M0) DT FROM p,
          (SELECT ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1 i FROM TABLE(GENERATOR(ROWCOUNT => 31))) g
         WHERE DATEADD(day, g.i, p.M0) <= p.M1),
hr AS (SELECT TRIM(ST_CD) ST_CD, ST_NM, TERRITORY, TERRITORY_HEAD, ZONE, ZM_NM, CLUSTER, CM_NM, STATE,
              ST_OP_DT, AREA_SQFT, OLD_NEW
         FROM V2RETAIL.GOLD.HR_HIER_STORE
      QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY ST_OP_DT DESC NULLS LAST) = 1),
sm AS (SELECT TRIM(ST_CD) ST_CD, ST_NM, STATE, ACT_ST_AREA, ST_OP_DT, OLD_NEW
         FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
      QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
ds AS (SELECT TRIM(ST_CD) ST_CD, MAX(D_PUJA) D_PUJA FROM V2RETAIL.AKS_SILVER.SLV_DIM_STORE GROUP BY 1),
rxl AS (SELECT TRIM(r.ST_CD) ST_CD, r.CAL_DATE DT, SUM(r.RXL_SALE_V_L) Z
          FROM V2RETAIL.AKS_GOLD.VW_STORE_DAY_RXL_SALE r, p
         WHERE r.CAL_DATE BETWEEN p.M0 AND p.M1 GROUP BY 1, 2),
st AS (SELECT ST_CD FROM hr UNION SELECT ST_CD FROM rxl),
sale AS (SELECT TRIM(f.ST_CD) ST_CD, f.DT, SUM(f.SALE_V) SV, SUM(f.GM_V) GM
           FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f, p
          WHERE f.DT BETWEEN p.M0 AND p.R GROUP BY 1, 2),
ytlm AS (SELECT TRIM(f.ST_CD) ST_CD, SUM(f.SALE_V) YS, SUM(f.GM_V) YG
           FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f, p
          WHERE f.DT >= p.FY0 AND f.DT < p.M0 GROUP BY 1),
lyc AS (SELECT TRIM(c.ST_CD) ST_CD, c.CAL_DATE DT, c.LYS_DATE
          FROM V2RETAIL.AKS_SILVER.SLV_LYSP_MASTER_PLANNING c, p
         WHERE c.CAL_DATE BETWEEN p.M0 AND p.M1 AND c.LYS_DATE IS NOT NULL
       QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(c.ST_CD), c.CAL_DATE ORDER BY c.LYS_DATE) = 1),
lys AS (SELECT c.ST_CD, c.DT, SUM(f.SALE_V) LV, SUM(f.GM_V) LG
          FROM lyc c JOIN V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f ON f.DT = c.LYS_DATE AND TRIM(f.ST_CD) = c.ST_CD
         WHERE f.DT IN (SELECT DISTINCT LYS_DATE FROM lyc) GROUP BY 1, 2),
stk AS (SELECT TRIM(k.ST_CD) ST_CD, k.DT, SUM(IFF(k.KPI = '0001', k.STOCK_V, 0)) K1,
               SUM(IFF(k.KPI = '0006', k.STOCK_V, 0)) K6
          FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK k, p
         WHERE k.DT BETWEEN p.M0 AND p.R AND k.KPI IN ('0001', '0006') GROUP BY 1, 2),
disp AS (SELECT TRIM(d.ST_CD) ST_CD, SUM(d.DISPLAY_V) DV
           FROM V2RETAIL.AKS_GOLD.VW_PLAN_STORE_LIVE d, p
          WHERE d.MONTH_ID = TO_NUMBER(TO_CHAR(p.R, 'YYYYMM')) GROUP BY 1),
b AS (
  SELECT s.ST_CD, c.DT, p.R, p.M0, p.N,
         COALESCE(hr.ST_NM, sm.ST_NM) ST_NM, COALESCE(hr.ST_OP_DT, sm.ST_OP_DT) ST_OP_DT,
         COALESCE(sm.STATE, hr.STATE) STATE, ds.D_PUJA,
         NVL(COALESCE(NULLIF(sm.ACT_ST_AREA, 0), hr.AREA_SQFT), 0) G,
         hr.TERRITORY, hr.TERRITORY_HEAD, hr.ZONE, hr.ZM_NM, hr.CLUSTER, hr.CM_NM,
         COALESCE(hr.OLD_NEW, sm.OLD_NEW) STATS,
         NVL(l.LV, 0) / {L} Y, NVL(r.Z, 0) Z, NVL(r.Z, 0) AA,
         IFF(c.DT <= p.R, NVL(sa.SV, 0), 0) / {L} AB, IFF(c.DT <= p.R, NVL(sa.GM, 0), 0) / {L} AC,
         NVL(l.LG, 0) / {L} AD, NVL(dp.DV, 0) / {L} AN,
         IFF(c.DT <= p.R, NVL(k.K1, 0), 0) / {L} AO, IFF(c.DT <= p.R, NVL(k.K6, 0), 0) / {L} AP,
         NVL(y.YS, 0) / {L} BF, NVL(y.YG, 0) / {L} BI
    FROM st s CROSS JOIN cal c CROSS JOIN p
    LEFT JOIN hr ON hr.ST_CD = s.ST_CD LEFT JOIN sm ON sm.ST_CD = s.ST_CD LEFT JOIN ds ON ds.ST_CD = s.ST_CD
    LEFT JOIN rxl r ON r.ST_CD = s.ST_CD AND r.DT = c.DT
    LEFT JOIN sale sa ON sa.ST_CD = s.ST_CD AND sa.DT = c.DT
    LEFT JOIN lys l ON l.ST_CD = s.ST_CD AND l.DT = c.DT
    LEFT JOIN stk k ON k.ST_CD = s.ST_CD AND k.DT = c.DT
    LEFT JOIN disp dp ON dp.ST_CD = s.ST_CD
    LEFT JOIN ytlm y ON y.ST_CD = s.ST_CD),
t AS (
  SELECT b.*, DIV0(AA * {L}, G) AE, DIV0(AB * {L}, G) AF, DIV0(Y * {L}, G) AG, DIV0(AC * {L}, G) AH,
         DIV0(AD * {L}, G) AI, DIV0(AN * {L}, G) AL, DIV0((AO + AP) * {L}, G) AM
    FROM b),
m AS (
  SELECT ST_CD, SUM(Z) AX, SUM(AA) AY, SUM(IFF(DT <= R, Z, 0)) AZ, SUM(IFF(DT <= R, AA, 0)) BA,
         SUM(IFF(DT <= R, AB, 0)) BD, SUM(IFF(DT <= R, AC, 0)) BG, SUM(IFF(DT <= R, AD, 0)) BJ,
         SUM(IFF(DT <= R, Y, 0)) BV, NVL(AVG(IFF(AF > 0, AF, NULL)), 0) * 30 BS
    FROM t GROUP BY 1)
SELECT t.ST_NM, t.ST_CD, t.ST_OP_DT, t.STATE, t.D_PUJA,
       t.G / {L} AREA_L, t.G AREA, t.G LY_AREA,
       t.TERRITORY, t.TERRITORY_HEAD, t.ZONE, t.ZM_NM ZONAL_NAME, t.CLUSTER, t.CM_NM CM_NAME,
       t.STATS ST_STATS_TD, t.STATS ST_STATS_MTD,
       IFF(t.ST_OP_DT IS NOT NULL AND DATEADD(day, 1, t.R) - t.ST_OP_DT <= 60, 'INC', t.STATS) ST_STATS,
       'WK-' || TO_VARCHAR(FLOOR(DATEDIFF(day,
            DATEADD(day, 1 - DAYOFWEEKISO(DATE_FROM_PARTS(IFF(MONTH(t.DT) < 4, YEAR(t.DT) - 1, YEAR(t.DT)), 4, 1)),
                    DATE_FROM_PARTS(IFF(MONTH(t.DT) < 4, YEAR(t.DT) - 1, YEAR(t.DT)), 4, 1)), t.DT) / 7) + 1) DAY_WEEK,
       t.M0 MTH, CAST(NULL AS NUMBER) TEMP_MIN, CAST(NULL AS NUMBER) TEMP_MAX, t.DT,
       NVL(t.ZONE, '') || NVL(t.STATS, '') WORKING_SHEET,
       t.Y LYSP_V, t.Z INC_BGT, t.AA BGT_V, t.AB SALE_V, t.AC GM_V, t.AD LYSP_GM,
       t.AE BGT_PSF, t.AF ACT_PSF, t.AG LYSP_PSF, t.AH ACT_GP_PSF, t.AI LYSP_GP_PSF,
       DIV0(t.AO, t.AB - t.AC) STR, DIV0(t.AM, t.AL) FILL_RATE, t.AL BGT_STK_PSF, t.AM ACT_STK_PSF,
       t.AN BGT_STK, t.AO ACT_STK, t.AP STK_0006,
       DIV0(t.AB - t.Y, t.Y) TD_SALE_GR, DIV0(t.AH - t.AI, t.AI) TD_GP_GR,
       DIV0(t.AB, t.Z) TD_ACH_INT, DIV0(t.AB, t.AA) TD_ACH_REV, DIV0(t.AC, t.AB) TD_GM_P, DIV0(t.AD, t.Y) LYSP_TD_GM_P,
       m.AX M_INC_BGT, m.AY M_BGT_V, m.AZ M_INC_BGT_TILL, m.BA M_BGT_TILL, m.AX / 30 M_INC_AVG_BGT, m.AY / 30 M_AVG_BGT,
       m.BD M_SALE, t.BF + m.BD YTD_SALE, t.BF YTLM_SALE, m.BG M_GM, t.BI + m.BG YTD_GM, t.BI YTLM_GM,
       m.BJ M_LYSP_GM, m.AZ / t.N M_PD_INT_BGT, m.BA / t.N M_PD_REV_BGT, m.BD / t.N M_ACT_AVG,
       DIV0(DIV0(m.BG * {L}, t.G), t.N) M_GP_PSF, DIV0(DIV0(m.BJ * {L}, t.G), t.N) M_LYSP_GP_PSF,
       DIV0(DIV0(m.BA * {L}, t.G), t.N) M_PD_BGT_PSF, DIV0(DIV0(m.BD * {L}, t.G), t.N) M_PD_ACT_PSF,
       CASE WHEN m.BS < 500 THEN 'VV' WHEN m.BS < 700 THEN 'V' WHEN m.BS < 1000 THEN 'H'
            WHEN m.BS < 1500 THEN 'HH' ELSE 'D' END HV_STAT,
       m.BS CO_MTD_ACT,
       DIV0(m.BD / t.N, m.AZ / t.N) M_ACH_INT_PD, DIV0(m.BD / t.N, m.BA / t.N) M_ACH_REV_PD,
       m.BV M_LYSP_SALE, DIV0(m.BD - m.BV, m.BV) M_LYSP_GR,
       DIV0(DIV0(DIV0(m.BG * {L}, t.G), t.N) - DIV0(DIV0(m.BJ * {L}, t.G), t.N), DIV0(DIV0(m.BJ * {L}, t.G), t.N)) M_GP_GR,
       DIV0(m.BG, m.BD) M_GM_P, DIV0(m.BJ, m.BV) M_LYSP_GM_P,
       DIV0(m.BD, m.AZ) ACH_INC_MTD, DIV0(m.BD, m.BA) ACH_AUTO_MTD
  FROM t JOIN m ON m.ST_CD = t.ST_CD
 ORDER BY t.ST_CD, t.DT
"""


LATEST_SQL = ("(SELECT MAX(DT) FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE "
              "WHERE DT <= CONVERT_TIMEZONE('UTC','Asia/Kolkata',CURRENT_TIMESTAMP())::DATE)")

_CACHE = {}           # anchor iso -> (built_at, rows)
_LOCK = threading.Lock()
_BUILDING = {}        # anchor iso -> threading.Event, so two openers share one build
TTL = 3600


def _latest(cur) -> date:
    cur.execute(f"SELECT {LATEST_SQL}")
    r = cur.fetchone()
    if not r or not r[0]:
        raise HTTPException(404, "No sale day is loaded yet")
    return r[0] if isinstance(r[0], date) else date.fromisoformat(str(r[0])[:10])


def _val(v):
    if isinstance(v, (date, datetime)):
        return v.isoformat()[:10]
    if v is None or isinstance(v, (int, str)):
        return v
    try:
        return float(v)
    except (TypeError, ValueError):
        return str(v)


def _rows_for(anchor: Optional[str]):
    """(anchor date, rows as dicts) - built once per anchor, kept TTL seconds."""
    conn = base._conn()
    try:
        cur = conn.cursor()
        a = date.fromisoformat(anchor) if anchor else _latest(cur)
        key = a.isoformat()
        while True:
            with _LOCK:
                hit = _CACHE.get(key)
                if hit and time.time() - hit[0] < TTL:
                    return a, hit[1]
                ev = _BUILDING.get(key)
                if ev is None:
                    ev = _BUILDING[key] = threading.Event()
                    mine = True
                else:
                    mine = False
            if not mine:
                ev.wait(600)
                continue
            try:
                t0 = time.time()
                cur.execute(build_sql(f"TO_DATE('{key}')"))
                names = [d[0] for d in cur.description]
                rows = [{n: _val(v) for n, v in zip(names, r)} for r in cur.fetchall()]
                logger.info("[day-rxl] built %s: %d rows in %.1fs", key, len(rows), time.time() - t0)
                with _LOCK:
                    _CACHE[key] = (time.time(), rows)
                    for k in [k for k, v in _CACHE.items() if time.time() - v[0] > TTL]:
                        _CACHE.pop(k, None)
                return a, rows
            finally:
                with _LOCK:
                    _BUILDING.pop(key, None)
                ev.set()
    finally:
        conn.close()


def _filtered(rows, filters: dict, q: str, day: Optional[str]):
    out = rows
    for k, vals in (filters or {}).items():
        if k in FILTER_DIMS and vals:
            s = set(vals)
            out = [r for r in out if (r.get(k) or "") in s]
    if day:
        out = [r for r in out if r.get("DT") == day]
    if q:
        ql = q.strip().lower()
        out = [r for r in out if ql in f"{r.get('ST_CD') or ''} {r.get('ST_NM') or ''}".lower()]
    return out


class RxlReq(BaseModel):
    date: Optional[str] = None        # the report date; none = the latest loaded sale day
    page: int = 1
    limit: int = 500
    q: str = ""                       # store code / name contains
    filters: Optional[dict] = None    # {DIM: [values]} over FILTER_DIMS
    day: Optional[str] = None         # one day of the month only
    sort: Optional[str] = None
    desc: bool = False


def _clean_filters(f) -> dict:
    return {k: [str(x) for x in v] for k, v in (f or {}).items() if k in FILTER_DIMS and isinstance(v, list) and v}


# ── THE REPORT'S OWN SETUP (its Edit button, 14-Dec-2026) ─────────────────────────────────────
# The report is built in, not a Day Wise Trend definition, so its edit is what the sheet itself lets
# you change: WHICH COLUMNS show (ST-CD and DATE always - a row is a store on a day) and FIXED FILTERS
# over the store dimensions. One setup for everyone, in BRONZE.MIS_DAY_RXL_CFG; the page, the Excel
# and the view all follow it. No row = every column, no filter (the sheet as it is).
CFG_TBL = "V2RETAIL.BRONZE.MIS_DAY_RXL_CFG"
LOCKED = ["ST_CD", "DT"]
_cfg = {"at": 0.0, "v": None}


def _ensure_cfg(cur):
    cur.execute(f"CREATE TABLE IF NOT EXISTS {CFG_TBL} (ID NUMBER, CFG_JSON VARCHAR, UPDATED_BY VARCHAR(100), "
                f"UPDATED_AT TIMESTAMP_NTZ)")


def _clean_cfg(c) -> dict:
    c = c if isinstance(c, dict) else {}
    want = [k for k in (c.get("columns") or []) if k in KEYS]
    cols = [k for k in KEYS if k in set(want) | set(LOCKED)] if want else list(KEYS)   # the sheet's order
    return {"columns": cols, "filters": _clean_filters(c.get("filters"))}


def get_cfg(cur=None) -> dict:
    if _cfg["v"] is not None and time.time() - _cfg["at"] < 60:
        return _cfg["v"]
    own = cur is None
    conn = base._conn() if own else None
    try:
        cur = cur or conn.cursor()
        _ensure_cfg(cur)
        cur.execute(f"SELECT CFG_JSON, UPDATED_BY, UPDATED_AT FROM {CFG_TBL} WHERE ID = 1")
        r = cur.fetchone()
        v = _clean_cfg(json.loads(r[0]) if r and r[0] else {})
        v.update(updatedBy=r[1] if r else None, updatedAt=base._fmt_str(r[2]) if r else None)
    finally:
        if own:
            conn.close()
    _cfg.update(at=time.time(), v=v)
    return v


def _cols(cfg):
    keep = set(cfg["columns"])
    return [c for c in COLS if c[0] in keep]


def _apply(rows, cfg, req):
    """The setup's fixed filters, then the reader's own on top (narrower only)."""
    f = dict(cfg["filters"])
    for k, v in _clean_filters(req.filters).items():
        f[k] = [x for x in v if x in f[k]] if k in f else v
        if not f[k]:
            return []                         # asked for values the report itself leaves out
    return _filtered(rows, f, req.q, req.day)


class CfgReq(BaseModel):
    columns: list = []
    filters: Optional[dict] = None
    user: Optional[str] = None


@router.get("/config")
def rxl_config():
    c = get_cfg()
    return {**c, "all": [{"key": k, "group": g, "label": l, "fmt": f} for k, g, l, f in COLS],
            "locked": LOCKED, "filterDims": FILTER_DIMS}


@router.post("/config")
def rxl_config_save(req: CfgReq):
    c = _clean_cfg({"columns": req.columns, "filters": req.filters})
    conn = base._conn()
    try:
        cur = conn.cursor()
        _ensure_cfg(cur)
        cur.execute(f"DELETE FROM {CFG_TBL} WHERE ID = 1")
        cur.execute(f"INSERT INTO {CFG_TBL} SELECT 1, {base._q(json.dumps(c))}, {base._q(req.user or 'unknown')}, "
                    f"CONVERT_TIMEZONE('UTC','Asia/Kolkata',CURRENT_TIMESTAMP())::TIMESTAMP_NTZ")
        _cfg.update(at=0.0, v=None)
        view_err = None
        try:
            publish_view(cur, c)
        except Exception as e:                  # the setup is the record; the view follows it
            view_err = str(e)[:400]
        return {**get_cfg(cur), "view": VIEW, "viewError": view_err}
    finally:
        conn.close()


@router.get("/meta")
def rxl_meta():
    return {"slug": SLUG, "title": TITLE, "view": VIEW,
            "columns": [{"key": k, "group": g, "label": l, "fmt": f} for k, g, l, f in _cols(get_cfg())],
            "filterDims": FILTER_DIMS}


@router.post("/result")
def rxl_result(req: RxlReq):
    cfg = get_cfg()
    a, rows = _rows_for(req.date)
    base_rows = _apply(rows, cfg, RxlReq())          # the report's own universe, for the filter lists
    out = _apply(rows, cfg, req)
    sort, desc, limit, page = req.sort, req.desc, req.limit, req.page
    if sort in KEYS:
        out = sorted(out, key=lambda r: (r.get(sort) is None, r.get(sort) if r.get(sort) is not None else 0),
                     reverse=desc)
    limit = max(1, min(int(limit or 500), 5000))
    page = max(1, int(page or 1))
    vals = {d: sorted({r.get(d) for r in base_rows if r.get(d)}) for d in FILTER_DIMS}
    days = sorted({r["DT"] for r in rows if r.get("DT")})
    return {"anchor": a.isoformat(), "total": len(out), "page": page, "limit": limit,
            "stores": len({r["ST_CD"] for r in out}),
            "rows": out[(page - 1) * limit: page * limit], "values": vals, "days": days,
            "fixedFilters": cfg["filters"],
            "allValues": {d: sorted({r.get(d) for r in rows if r.get(d)}) for d in FILTER_DIMS},
            "columns": [{"key": k, "group": g, "label": l, "fmt": f} for k, g, l, f in _cols(cfg)]}


@router.post("/export")
def rxl_export(req: RxlReq):
    """The sheet's own layout: title row, row-4 groups (merged), row-5 names, then the rows.
    Values stay numbers (lakhs / PSF) and fractions carry a % format, as the workbook has them."""
    import xlsxwriter
    cfg = get_cfg()
    cols = _cols(cfg)
    a, rows = _rows_for(req.date)
    out = _apply(rows, cfg, req)
    buf = io.BytesIO()
    wb = xlsxwriter.Workbook(buf, {"in_memory": True})
    ws = wb.add_worksheet("01-DAY-WISE-TD-MTD-RXL")
    hdr = wb.add_format({"bold": True, "bg_color": "#DDEBF7", "border": 1, "align": "center",
                         "valign": "vcenter", "text_wrap": True, "font_size": 8})
    grp = wb.add_format({"bold": True, "bg_color": "#BDD7EE", "border": 1, "align": "center", "font_size": 8})
    fm = {"n": wb.add_format({"num_format": "0.00", "font_size": 8}),
          "q": wb.add_format({"num_format": "#,##0", "font_size": 8}),
          "p": wb.add_format({"num_format": "0%", "font_size": 8}),
          "d": wb.add_format({"num_format": "dd-mm-yyyy", "font_size": 8}),
          "t": wb.add_format({"font_size": 8})}
    ws.write(0, 0, a.isoformat(), wb.add_format({"bold": True}))
    ws.write(2, 0, "NOTE : VALUE IN LACS", wb.add_format({"bold": True, "font_color": "#C00000"}))
    # row 4 (index 3): groups merged over their run; row 5 (index 4): names
    i = 0
    while i < len(cols):
        g = cols[i][1]
        j = i
        while j + 1 < len(cols) and cols[j + 1][1] == g:
            j += 1
        if g:
            if j > i:
                ws.merge_range(3, i, 3, j, g, grp)
            else:
                ws.write(3, i, g, grp)
        i = j + 1
    for c, (k, g, lab, f) in enumerate(cols):
        ws.write(4, c, lab, hdr)
        ws.set_column(c, c, 12 if f != "t" else 14)
    ws.set_row(4, 30)
    ws.freeze_panes(5, 2)
    for r_i, r in enumerate(out, start=5):
        for c, (k, g, lab, f) in enumerate(cols):
            v = r.get(k)
            if v is None or v == "":
                continue
            if f == "d":
                try:
                    ws.write_datetime(r_i, c, datetime.fromisoformat(str(v)[:10]), fm["d"])
                except ValueError:
                    ws.write(r_i, c, v, fm["t"])
            elif f == "t":
                ws.write_string(r_i, c, str(v), fm["t"])
            else:
                ws.write_number(r_i, c, float(v), fm[f])
    ws.autofilter(4, 0, 4 + max(len(out), 1), len(cols) - 1)
    wb.close()
    buf.seek(0)
    name = f"DAY-WISE-RXL-TD-MTD-SALES-SUMMARY-{a.isoformat()}.xlsx"
    return StreamingResponse(buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


def publish_view(cur, cfg=None):
    """SILVER.VW_DT_DAY_WISE_RXL_SUMMARY: the same query anchored on the latest loaded sale day,
    resolved at read time, so it rolls forward by itself - the setup's columns and fixed filters."""
    cfg = cfg or get_cfg(cur)
    where = " AND ".join(f"{k} IN ({', '.join(base._q(v) for v in vs)})" for k, vs in cfg["filters"].items())
    sel = ", ".join(c[0] for c in _cols(cfg))
    cur.execute(f"CREATE OR REPLACE VIEW {VIEW} COMMENT = 'DAY_WISE_RXL_SUMMARY (Day Wise Trend Reports): one row "
                f"per store per day of the latest loaded sale day''s month, TD + MTD as the user''s workbook "
                f"DAY-WISE-RXL-TD-MTD-SALES-SUMMARY. Values in lakhs. Written by ml-engine sf_day_rxl.py - edit the "
                f"report in the app, do not ALTER.' AS SELECT {sel} FROM ({build_sql(LATEST_SQL)}) x"
                f"{' WHERE ' + where if where else ''}")
    return VIEW


@router.post("/publish-view")
def rxl_publish_view():
    conn = base._conn()
    try:
        return {"view": publish_view(conn.cursor())}
    except Exception as e:
        raise HTTPException(500, f"View not published: {str(e)[:400]}")
    finally:
        conn.close()
