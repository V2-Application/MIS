"""aks_nat_model.py — the NATIONAL MAJ_CAT MODEL, served as its four model views.

    GET /aks/nat-model/periods        loaded periods
    GET /aks/nat-model/national       (1) NAT model at MAJ_CAT grain  — DERIVED
    GET /aks/nat-model/state          (2) STATE model
    GET /aks/nat-model/puja           (3) PUJA vs NON-PUJA, side by side
    GET /aks/nat-model/winter         (4) WINTER, by state group

Reads AKS_SILVER.SLV_NAT_MODEL_DIM (db-scripts/333). NEVER reads or writes
SLV_SP_NAT_MODEL — the existing model is a different vintage and not this
module's to serve.

WHY /national IS MARKED DERIVED AND THE OTHERS ARE NOT
The workbook has no national column. Models 2-4 are read straight out of what
the file states; model 1 is a SUM over states computed here. The response says
so in `derived: true` so a caller cannot present an aggregate this code invented
as though the planners had signed it off. That distinction is the whole reason
FLAT was not written to the table in the first place.
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter

from .. import sfdb

router = APIRouter()

DIM = "V2RETAIL.AKS_SILVER.SLV_NAT_MODEL_DIM"
WINTER_VW = "V2RETAIL.AKS_SILVER.VW_NAT_MODEL_WINTER_GROUP"

# A maj-cat row is only meaningful with its hierarchy, so every view leads with it.
HIER = "SEG, DIV, SUB_DIV, MAJ_CAT, SSN"


@router.get("/periods")
def periods():
    rows = sfdb.query(
        f"""SELECT PERIOD, COUNT(*) AS N_ROWS,
                   COUNT(DISTINCT MAJ_CAT) AS N_MAJCAT,
                   COUNT(DISTINCT STATE)   AS N_STATES,
                   COUNT(DISTINCT SSN)     AS N_SSN,
                   MAX(CREATED_AT)         AS LOADED_AT
              FROM {DIM} GROUP BY PERIOD ORDER BY LOADED_AT DESC""",
        warehouse=sfdb.READ_WH)
    return {"periods": [r.as_dict() for r in rows]}


@router.get("/national")
def national(period: str, limit: int = 2000):
    """(1) NAT model at MAJ_CAT grain — the national curve.

    DERIVED: summed over the 22 states of the STATE model. The workbook has no
    national column, so this is a report, not a stored model.
    """
    rows = sfdb.query(
        f"""SELECT SEG, DIV, SUB_DIV, MAJ_CAT, SSN,
                   COUNT(DISTINCT STATE)      AS N_STATES,
                   ROUND(SUM(NAT_MODEL), 6)   AS NAT_MODEL,
                   ROUND(AVG(NAT_MODEL), 6)   AS AVG_PER_STATE,
                   ROUND(MIN(MIN_FIX), 4)     AS MIN_FIX,
                   ROUND(MAX(MAX_FIX), 4)     AS MAX_FIX
              FROM {DIM}
             WHERE PERIOD = @p AND DIM_TYPE = 'STATE'
             GROUP BY {HIER}
             ORDER BY NAT_MODEL DESC
             LIMIT {int(min(max(limit, 1), 20000))}""",
        {"p": period}, warehouse=sfdb.READ_WH)
    return {"period": period, "derived": True,
            "note": "Summed over the 22 states of the STATE model. The workbook "
                    "has no national column — this is a report, not a signed-off model.",
            "rows": [r.as_dict() for r in rows]}


@router.get("/state")
def state(period: str, state: Optional[str] = None, limit: int = 5000):
    """(2) STATE model — the FOR NON POOJA band, one row per (STATE, MAJ_CAT, SSN)."""
    rows = sfdb.query(
        f"""SELECT DIM_KEY AS STATE, {HIER},
                   MIN_FIX, MAX_FIX, NAT_MODEL,
                   BGT_AUTO_INT_FIX, FINAL_MODEL_FIX,
                   WINTER_BAND, W_CONT_PCT, POOJA_CATEGORY_BM
              FROM {DIM}
             WHERE PERIOD = @p AND DIM_TYPE = 'STATE'
               AND (@s IS NULL OR DIM_KEY = @s)
             ORDER BY DIM_KEY, NAT_MODEL DESC
             LIMIT {int(min(max(limit, 1), 50000))}""",
        {"p": period, "s": state}, warehouse=sfdb.READ_WH)
    return {"period": period, "rows": [r.as_dict() for r in rows]}


@router.get("/puja")
def puja(period: str, state: Optional[str] = None, only_diff: bool = False,
         limit: int = 5000):
    """(3) PUJA vs NON-PUJA, side by side with the gap between them.

    ENDSWITH, not LIKE: sfdb rewrites @name binds to %s, so a literal '%' in a
    LIKE pattern is consumed as a format placeholder and the query dies with
    "unsupported format character". ENDSWITH sidesteps the character entirely.

    The two bands are the SAME budget redistributed — both total 500 per state —
    so the column that matters is DIFF, not either side alone. `only_diff=true`
    filters to the rows where the puja model actually moved something, which is
    4,344 of 20,394 in the 30-08-2026 file.
    """
    rows = sfdb.query(
        f"""WITH np AS (
              SELECT STATE, MAJ_CAT, SSN, SEG, DIV, SUB_DIV, POOJA_CATEGORY_BM,
                     NAT_MODEL AS NON_PUJA_FIX
                FROM {DIM} WHERE PERIOD = @p AND DIM_TYPE = 'STATE_PUJA'
                 AND ENDSWITH(DIM_KEY, '-NON PUJA')),
            pj AS (
              SELECT STATE, MAJ_CAT, SSN, NAT_MODEL AS PUJA_FIX
                FROM {DIM} WHERE PERIOD = @p AND DIM_TYPE = 'STATE_PUJA'
                 AND ENDSWITH(DIM_KEY, '-PUJA')
                 AND NOT ENDSWITH(DIM_KEY, '-NON PUJA'))
            SELECT np.STATE, np.SEG, np.DIV, np.SUB_DIV, np.MAJ_CAT, np.SSN,
                   np.POOJA_CATEGORY_BM,
                   ROUND(np.NON_PUJA_FIX, 6)                  AS NON_PUJA_FIX,
                   ROUND(pj.PUJA_FIX, 6)                      AS PUJA_FIX,
                   ROUND(pj.PUJA_FIX - np.NON_PUJA_FIX, 6)    AS DIFF
              FROM np JOIN pj
                ON pj.STATE = np.STATE AND pj.MAJ_CAT = np.MAJ_CAT AND pj.SSN = np.SSN
             WHERE (@s IS NULL OR np.STATE = @s)
               AND (NOT @d OR ABS(pj.PUJA_FIX - np.NON_PUJA_FIX) > 1e-9)
             ORDER BY ABS(pj.PUJA_FIX - np.NON_PUJA_FIX) DESC
             LIMIT {int(min(max(limit, 1), 50000))}""",
        {"p": period, "s": state, "d": bool(only_diff)}, warehouse=sfdb.READ_WH)
    return {"period": period, "rows": [r.as_dict() for r in rows]}


@router.get("/winter")
def winter(period: str):
    """(4) WINTER model — the grouping of states by STATE GRP W CONT%.

    Winter is an attribute in the workbook, not a separate set of numbers, so this
    returns the groups and each group's winter-season weight rather than a fourth
    allocation. W, MW and PW are the winter-family seasons.
    """
    groups = [r.as_dict() for r in sfdb.query(
        f"SELECT * FROM {WINTER_VW} WHERE PERIOD = @p ORDER BY WINTER_BAND DESC",
        {"p": period}, warehouse=sfdb.READ_WH)]
    detail = [r.as_dict() for r in sfdb.query(
        f"""SELECT WINTER_BAND, STATE,
                   ROUND(SUM(NAT_MODEL), 4)                                     AS TOTAL_FIX,
                   ROUND(SUM(IFF(SSN IN ('W','MW','PW'), NAT_MODEL, 0)), 4)     AS WINTER_FIX,
                   ROUND(DIV0(SUM(IFF(SSN IN ('W','MW','PW'), NAT_MODEL, 0)),
                              SUM(NAT_MODEL)), 10)                              AS WINTER_SHARE
              FROM {DIM}
             WHERE PERIOD = @p AND DIM_TYPE = 'STATE'
             GROUP BY WINTER_BAND, STATE
             ORDER BY WINTER_BAND DESC, WINTER_SHARE DESC""",
        {"p": period}, warehouse=sfdb.READ_WH)]
    return {"period": period, "groups": groups, "rows": detail}
