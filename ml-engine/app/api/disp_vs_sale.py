"""MIS -> Disp vs Sale (gap report), /api/mis-disp-vs-sale.
Port of mis-service/src/routes/akash/dispVsSale.js - same SQL, same responses.

Two gaps per Store x MAJ_CAT x month, both read live (no snapshot), only for the months Auto Sale
Live has:
  DISPLAY  BGT DISP  = approved Transfer In session MTF_IN_PLAN_SAVED.BGT_DISP_CL_Q x 1000
           AUTO DISP = <REF>_AUTO_FIX x FINAL_DENSITY from AKS_GOLD.VW_AUTO_SALE_LIVE (REF L30/MTD/L7)
           DISP GAP  = BGT DISP - AUTO DISP
  SALE     BGT SALE  = BGT_SALE_Q / BGT_SALE_V (lakhs); AUTO SALE = FINAL_Q / FINAL_V (Rs -> lakhs)
  FIXTURE  ST INSTALLED FIX, CURR FIX (Plan Store Live GANDOLA), MODEL FIX (Store BGT Fix
           ST_MODEL_FIX), LYSP FIX (newest D-Monthly save); gaps CURR - MODEL / AUTO / LYSP
  DISPLAY Q CURR / MODEL / LYSP DISP of the newest D-Monthly save, with the same three gaps.
  Every gap also as a signed % of the side it is measured against.
NA rules: no FINAL_DENSITY = AUTO DISP unknown -> NULL, and so is its gap. Aggregated levels sum
the row gaps, so a level's gap only covers rows where both sides are known.
"""
import re

from fastapi import APIRouter, Depends, Request

from .common import esc, json_param, parallel, parse_int, q, q1, APP_WH
from .. import sfdb
from .jsjson import JsRouter, stream_envelope, to_js
from .security import require_permission

router = JsRouter()

PERM = "sfwg_mis_disp_sale:view"   # db-scripts/509
G = "V2RETAIL.AKS_GOLD"
OPS = "V2RETAIL.AKS_OPS"
V_AUTO = f"{G}.VW_AUTO_SALE_LIVE"

REFS = ["L30", "MTD", "L7"]


def ref_of(qs):
    r = str(qs.get("ref") or "").upper()
    return r if r in REFS else "L30"


# The row grain, Store x MAJ_CAT, and the levels the page rolls it up to.
LEVELS = {
    "SM": ["MONTH_ID", "MONTH_YEAR", "ST_CD", "ST_NM", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
    "ST": ["MONTH_ID", "MONTH_YEAR", "ST_CD", "ST_NM"],
    "MC": ["MONTH_ID", "MONTH_YEAR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
    "DIV": ["MONTH_ID", "MONTH_YEAR", "SEG", "DIV"],
}


def level_of(qs):
    lv = str(qs.get("level") or "").upper()
    return lv if lv in LEVELS else "SM"


DECODE_MON = ", ".join(f"'{m}', {i + 1}" for i, m in enumerate(
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]))


def base_sql(ref):
    return f"""
WITH A AS (
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, MONTH_YEAR,
         TRIM(ST_CD) AS ST_CD, ST_NM, SEG, DIV, SUB_DIV, TRIM(MAJ_CAT) AS MAJ_CAT, SSN,
         FINAL_DENSITY, {ref}_AUTO_FIX AS AUTO_FIX,
         BGT_SALE_Q, BGT_SALE_V, FINAL_Q AS AUTO_SALE_Q, FINAL_V / 100000 AS AUTO_SALE_V
  FROM {V_AUTO}
), M AS (SELECT DISTINCT MONTH_ID FROM A
), T AS (
  SELECT s.MONTH_ID, TRIM(s.ST_CD) AS ST_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, MAX(s.ST_NM) AS ST_NM, MAX(s.SSN) AS SSN,
         SUM(s.BGT_DISP_CL_Q) * 1000 AS BGT_DISP_Q
  FROM {G}.MTF_IN_PLAN_SAVED s
  JOIN {OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  WHERE s.MONTH_ID IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), D AS (
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, SEG, DIV, SUB_DIV,
         FINAL_ST_MODEL_FIX AS MODEL_FIX, FINAL_FIX_ROUNDOFF AS CURR_FIX, LYSP_MONTH_F_ST_FIX AS LYSP_FIX,
         DISPLAY_STK AS CURR_DISP_Q, MODEL_STK_QTY AS MODEL_DISP_Q, LYSP_MONTH_F_ST_FIX * FINAL_DENSITY AS LYSP_DISP_Q
  FROM (SELECT d.*, TO_NUMBER(IFF(d.FY_MONTH IN ('JAN', 'FEB', 'MAR'), RIGHT(d.FY_YEAR, 4), LEFT(d.FY_YEAR, 4))) * 100
                 + DECODE(d.FY_MONTH, {DECODE_MON}) AS MONTH_ID
        FROM V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO d)
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM M)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY MONTH_ID, TRIM(ST_CD), TRIM(MAJ_CAT) ORDER BY SAVED_AT DESC, SESSION_ID DESC) = 1
), P AS (
  /* CURR FIX = Plan Store Live GANDOLA (SP Masters Fix upload; Fixture Core where none) - user, 19-Nov-2026 */
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, SUM(GANDOLA) AS CURR_FIX
  FROM {G}.VW_PLAN_STORE_LIVE
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), O AS (
  /* MODEL FIX (ST-MDL) = Master Data > Store BGT Fix ST_MODEL_FIX, no fallback - user, 30-Nov-2026,
     db-scripts/594 (was the SP Masters Store Model upload, D-Monthly where none). Same as VW_MIS_DISP_VS_SALE. */
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID,
         TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT, MAX(ST_MODEL_FIX) AS MODEL_FIX
  FROM V2RETAIL.AKS_SILVER.SLV_STORE_BGT_FIX
  WHERE ST_MODEL_FIX IS NOT NULL
    AND TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) IN (SELECT MONTH_ID FROM M)
  GROUP BY 1, 2, 3
), I AS (
  SELECT TRIM(ST_CD) AS ST_CD, SUM(INSTALLED_FIX) AS ST_INSTALLED_FIX
  FROM V2RETAIL.AKS_SILVER.SLV_SP_STORE_FLOOR GROUP BY 1
), SN AS (
  SELECT TRIM(ST_CD) AS ST_CD, ST_NM FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
), K AS (
  SELECT MONTH_ID, ST_CD, MAJ_CAT FROM A
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM T
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM D
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM P WHERE NVL(CURR_FIX, 0) <> 0
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM O
), R AS (
  SELECT K.MONTH_ID,
         UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(K.MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH_YEAR,
         K.ST_CD,   -- a D-Monthly-only row has no name of its own: the store's name from its other rows
         COALESCE(A.ST_NM, T.ST_NM, MAX(COALESCE(A.ST_NM, T.ST_NM)) OVER (PARTITION BY K.ST_CD), SN.ST_NM) AS ST_NM,
         COALESCE(A.SEG, D.SEG) AS SEG, COALESCE(A.DIV, D.DIV) AS DIV, COALESCE(A.SUB_DIV, D.SUB_DIV) AS SUB_DIV,
         K.MAJ_CAT, COALESCE(A.SSN, T.SSN) AS SSN,
         I.ST_INSTALLED_FIX, O.MODEL_FIX, P.CURR_FIX, D.LYSP_FIX,
         D.CURR_DISP_Q, D.MODEL_DISP_Q, D.LYSP_DISP_Q,
         A.FINAL_DENSITY,
         IFF(A.FINAL_DENSITY IS NULL, NULL, COALESCE(A.AUTO_FIX, 0)) AS AUTO_FIX,
         IFF(A.FINAL_DENSITY IS NULL, NULL, COALESCE(A.AUTO_FIX, 0) * A.FINAL_DENSITY) AS AUTO_DISP_Q,
         T.BGT_DISP_Q,
         A.BGT_SALE_Q, A.AUTO_SALE_Q, A.BGT_SALE_V, A.AUTO_SALE_V
  FROM K
  LEFT JOIN A ON A.MONTH_ID = K.MONTH_ID AND A.ST_CD = K.ST_CD AND A.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN T ON T.MONTH_ID = K.MONTH_ID AND T.ST_CD = K.ST_CD AND T.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN D ON D.MONTH_ID = K.MONTH_ID AND D.ST_CD = K.ST_CD AND D.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN P ON P.MONTH_ID = K.MONTH_ID AND P.ST_CD = K.ST_CD AND P.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN O ON O.MONTH_ID = K.MONTH_ID AND O.ST_CD = K.ST_CD AND O.MAJ_CAT = K.MAJ_CAT
  LEFT JOIN I ON I.ST_CD = K.ST_CD
  LEFT JOIN SN ON SN.ST_CD = K.ST_CD
)
SELECT R.*,
       IFF(AUTO_DISP_Q IS NULL, NULL, COALESCE(BGT_DISP_Q, 0) - AUTO_DISP_Q) AS DISP_GAP_Q,
       BGT_SALE_Q - AUTO_SALE_Q AS SALE_GAP_Q,
       /* a missing side counts 0 (no LYSP row = no fixture last year), so a rolled-up gap is exactly
          the shown CURR total minus the shown MODEL / AUTO / LYSP total; NA only when both are missing */
       IFF(CURR_FIX IS NULL AND MODEL_FIX IS NULL, NULL, NVL(CURR_FIX, 0) - NVL(MODEL_FIX, 0)) AS CURR_MODEL_GAP,
       IFF(CURR_FIX IS NULL AND AUTO_FIX IS NULL,  NULL, NVL(CURR_FIX, 0) - NVL(AUTO_FIX, 0))  AS CURR_AUTO_GAP,
       IFF(CURR_FIX IS NULL AND LYSP_FIX IS NULL,  NULL, NVL(CURR_FIX, 0) - NVL(LYSP_FIX, 0))  AS CURR_LYSP_GAP,
       IFF(CURR_DISP_Q IS NULL AND MODEL_DISP_Q IS NULL, NULL, NVL(CURR_DISP_Q, 0) - NVL(MODEL_DISP_Q, 0)) AS CURR_MODEL_DISP_GAP,
       IFF(CURR_DISP_Q IS NULL AND AUTO_DISP_Q IS NULL,  NULL, NVL(CURR_DISP_Q, 0) - NVL(AUTO_DISP_Q, 0))  AS CURR_AUTO_DISP_GAP,
       IFF(CURR_DISP_Q IS NULL AND LYSP_DISP_Q IS NULL,  NULL, NVL(CURR_DISP_Q, 0) - NVL(LYSP_DISP_Q, 0))  AS CURR_LYSP_DISP_GAP,
       BGT_SALE_V - AUTO_SALE_V AS SALE_GAP_V
FROM R"""


FIX_COLS = ["MODEL_FIX", "CURR_FIX", "LYSP_FIX"]
FIX_GAPS = ["CURR_MODEL_GAP", "CURR_AUTO_GAP", "CURR_LYSP_GAP"]
DISP_COLS = ["CURR_DISP_Q", "MODEL_DISP_Q", "LYSP_DISP_Q"]
DISP_GAPS = ["CURR_MODEL_DISP_GAP", "CURR_AUTO_DISP_GAP", "CURR_LYSP_DISP_GAP"]
SUM_COLS = [*FIX_COLS, "AUTO_FIX", *FIX_GAPS, *DISP_COLS, *DISP_GAPS, "AUTO_DISP_Q", "BGT_DISP_Q", "DISP_GAP_Q",
            "BGT_SALE_Q", "AUTO_SALE_Q", "SALE_GAP_Q", "BGT_SALE_V", "AUTO_SALE_V", "SALE_GAP_V"]
# Every gap as a signed % of the side it is measured against, computed after the roll-up.
PCT = {
    "CURR_MODEL_GAP_PCT": ["CURR_MODEL_GAP", "MODEL_FIX"],
    "CURR_AUTO_GAP_PCT": ["CURR_AUTO_GAP", "AUTO_FIX"],
    "CURR_LYSP_GAP_PCT": ["CURR_LYSP_GAP", "LYSP_FIX"],
    "CURR_MODEL_DISP_GAP_PCT": ["CURR_MODEL_DISP_GAP", "MODEL_DISP_Q"],
    "CURR_AUTO_DISP_GAP_PCT": ["CURR_AUTO_DISP_GAP", "AUTO_DISP_Q"],
    "CURR_LYSP_DISP_GAP_PCT": ["CURR_LYSP_DISP_GAP", "LYSP_DISP_Q"],
    "DISP_GAP_PCT": ["DISP_GAP_Q", "AUTO_DISP_Q"],
    "SALE_GAP_Q_PCT": ["SALE_GAP_Q", "AUTO_SALE_Q"],
    "SALE_GAP_V_PCT": ["SALE_GAP_V", "AUTO_SALE_V"],
}


def columns_of(level):
    """Column order of the grid, per level: identity, display block, sale block."""
    return [*LEVELS[level], "ST_INSTALLED_FIX", "CURR_FIX", "MODEL_FIX", "LYSP_FIX", "AUTO_FIX",
            "CURR_MODEL_GAP", "CURR_MODEL_GAP_PCT", "CURR_AUTO_GAP", "CURR_AUTO_GAP_PCT", "CURR_LYSP_GAP",
            "CURR_LYSP_GAP_PCT", *(["FINAL_DENSITY"] if level == "SM" else []),
            "CURR_DISP_Q", "MODEL_DISP_Q", "LYSP_DISP_Q", "AUTO_DISP_Q", "BGT_DISP_Q",
            "CURR_MODEL_DISP_GAP", "CURR_MODEL_DISP_GAP_PCT", "CURR_AUTO_DISP_GAP", "CURR_AUTO_DISP_GAP_PCT",
            "CURR_LYSP_DISP_GAP", "CURR_LYSP_DISP_GAP_PCT", "DISP_GAP_Q", "DISP_GAP_PCT",
            "BGT_SALE_Q", "AUTO_SALE_Q", "SALE_GAP_Q", "SALE_GAP_Q_PCT",
            "BGT_SALE_V", "AUTO_SALE_V", "SALE_GAP_V", "SALE_GAP_V_PCT"]


NUM = {"MONTH_ID", "FINAL_DENSITY", "ST_INSTALLED_FIX", *SUM_COLS, *PCT.keys()}


def qid(c):
    return f'"{c}"'


def inst_agg(level):
    """The installed fix is a store number: kept at the store levels, NA where a group spans stores."""
    return "MAX(ST_INSTALLED_FIX)" if level in ("SM", "ST") else "NULL::NUMBER"


def level_sql(ref, level):
    ids = LEVELS[level]
    pct = [f"ROUND({g} / NULLIF({b}, 0) * 100, 1) AS {c}" for c, (g, b) in PCT.items()]
    return f"""
SELECT L.*, {', '.join(pct)} FROM (
SELECT {', '.join(ids)}, {inst_agg(level)} AS ST_INSTALLED_FIX{', MAX(FINAL_DENSITY) AS FINAL_DENSITY' if level == 'SM' else ''},
       {', '.join(f'SUM({c}) AS {c}' for c in SUM_COLS)}
FROM ({base_sql(ref)})
GROUP BY {', '.join(ids)}) L"""


def shown(c):
    return f"ROUND({qid(c)}, 2)" if c in NUM and c != "MONTH_ID" and c not in PCT else qid(c)


def filter_key(c):
    return f"TO_VARCHAR({shown(c)}::FLOAT)" if c in NUM else f"TO_VARCHAR({qid(c)})"


_MONTH_RE = re.compile(r"^[A-Z]{3}-\d{4}$")


def where(qs, cols):
    parts = ["TRUE"]
    ms = [x.strip().upper() for x in str(qs.get("months") or "").split(",")]
    ms = [m for m in ms if _MONTH_RE.match(m)]
    if ms:
        parts.append(f"MONTH_YEAR IN ({', '.join(repr_q(m) for m in ms)})")
    s = str(qs.get("search") or "").strip()
    if s:
        lit = f"'%{esc(s, 100)}%'"
        txt = [c for c in ["ST_CD", "ST_NM", "MAJ_CAT", "DIV", "SUB_DIV", "SEG"] if c in cols]
        parts.append(f"({' OR '.join(f'{c} ILIKE {lit}' for c in txt)})")
    f = json_param(qs.get("filters")) if qs.get("filters") else {}
    if not isinstance(f, dict):
        f = {}
    for col, vals in f.items():
        if col not in cols or not isinstance(vals, list) or not vals:
            continue
        names = [f"'{esc(v)}'" for v in vals if v != "" and v is not None]
        ors = []
        if names:
            ors.append(f"{filter_key(col)} IN ({', '.join(names)})")
        if any(v == "" or v is None for v in vals):
            ors.append(f"{qid(col)} IS NULL")
        if ors:
            parts.append(f"({' OR '.join(ors)})")
    return f"WHERE {' AND '.join(parts)}"


def repr_q(m):
    return f"'{m}'"


def _n(v):
    return None if v is None else to_js(v)


@router.get("/meta")
def meta(user: dict = Depends(require_permission(PERM))):
    months = q(f"""
    SELECT MONTH_YEAR, TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID,
           COUNT_IF(FINAL_DENSITY IS NOT NULL) AS HAS_DENSITY, COUNT_IF(BGT_SALE_Q IS NOT NULL) AS HAS_BGT
    FROM {V_AUTO} GROUP BY 1 ORDER BY 2""")
    return {"refs": REFS, "months": [{**dict(m), "MONTH_ID": _n(m["MONTH_ID"]),
                                       "HAS_DENSITY": _n(m["HAS_DENSITY"]), "HAS_BGT": _n(m["HAS_BGT"])} for m in months]}


@router.get("/summary")
def summary(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    ref = ref_of(qs)
    w = where({"months": qs.get("months")}, LEVELS["SM"])
    rows = q(f"""
    WITH B AS (SELECT * FROM ({base_sql(ref)}) {w})
    SELECT S.*, N.ST_INSTALLED_FIX FROM (
      SELECT MONTH_ID, MONTH_YEAR, {', '.join(f'SUM({c}) AS {c}' for c in SUM_COLS)},
             SUM(IFF(AUTO_DISP_Q IS NULL, BGT_DISP_Q, 0)) AS BGT_DISP_NO_DENSITY
      FROM B GROUP BY 1, 2) S
    LEFT JOIN (SELECT MONTH_ID, SUM(F) AS ST_INSTALLED_FIX
               FROM (SELECT MONTH_ID, ST_CD, MAX(ST_INSTALLED_FIX) AS F FROM B GROUP BY 1, 2) GROUP BY 1) N
      ON N.MONTH_ID = S.MONTH_ID
    ORDER BY S.MONTH_ID""")
    return {"ref": ref, "months": [{k: (v if k == "MONTH_YEAR" else _n(v)) for k, v in r.items()} for r in rows]}


_NA_COLS = ["ST_INSTALLED_FIX", *FIX_COLS, *FIX_GAPS, *DISP_COLS, *DISP_GAPS, "AUTO_FIX", "AUTO_DISP_Q",
            "DISP_GAP_Q", *PCT.keys(), "SALE_GAP_Q", "SALE_GAP_V", "FINAL_DENSITY"]


@router.get("/rows")
def rows(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    ref, level = ref_of(qs), level_of(qs)
    cols = columns_of(level)
    w = where(qs, cols)
    all_ = qs.get("all") == "true"
    limit = 2000000 if all_ else min(5000, max(1, parse_int(qs.get("limit")) or 100))
    page = 1 if all_ else max(1, parse_int(qs.get("page")) or 1)
    dir_ = "DESC" if str(qs.get("dir") or "").lower() == "desc" else "ASC"
    ids = [c for c in LEVELS[level] if c != "MONTH_YEAR" and not c.endswith("_NM")]
    sort = f"{qid(qs.get('sort'))} {dir_} NULLS LAST" if qs.get("sort") in cols else ", ".join(ids)
    src = f"({level_sql(ref, level)})"
    rows_sql = (f"SELECT {', '.join(f'{shown(c)} AS {qid(c)}' for c in cols)} FROM {src} {w}\n"
                f"              ORDER BY {sort} LIMIT {limit} OFFSET {(page - 1) * limit}")
    count_sql = f"SELECT COUNT(*) AS N FROM {src} {w}"

    def envelope(data, cnt):
        return {"data": data, "total": int((cnt or {}).get("N") or 0), "page": page, "limit": limit,
                "columns": cols, "naCols": _NA_COLS, "totals": None}
    if all_:
        # all=true (up to 2,000,000 rows): the same JSON, written row by row.
        cnt = q1(count_sql)
        return stream_envelope(envelope(None, cnt), "data", sfdb.iter_rows(rows_sql, warehouse=APP_WH))
    data, cnt = parallel(lambda: q(rows_sql), lambda: q1(count_sql))
    return envelope(data, cnt)


@router.get("/distinct")
def distinct(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    ref, level = ref_of(qs), level_of(qs)
    cols = columns_of(level)
    col = qs.get("col")
    if col not in cols:
        return {"values": [], "capped": False}
    w = where({**dict(qs), "filters": None, "search": None}, cols)
    s = str(qs.get("search") or "").strip()
    extra = f"AND {filter_key(col)} ILIKE '%{esc(s, 100)}%'" if s else ""
    vals = q(f"""SELECT DISTINCT {filter_key(col)} AS V FROM ({level_sql(ref, level)}) {w}
      {extra} ORDER BY 1 NULLS FIRST LIMIT 1000""")
    return {"values": ["" if r["V"] is None else str(r["V"]) for r in vals], "capped": len(vals) == 1000}
