"""aks_state_ssn_build.py — STATE-SSN and STATE x MAJ_CAT planes, built from the warehouse.

Replaces the Excel importers (aks_state_ssn_import.py / aks_state_majcat_import.py, deleted).
There is no workbook any more: both planes derive from GOLD.V_GND_PLAN_BASE rolled up through
the build views in db-scripts/325 and 326.

    POST /aks/state-ssn-model/build          (re)build a period
    POST /aks/state-ssn-model/validate       run the invariant sweep, write nothing
    GET  /aks/state-ssn-model/periods        the period dropdown
    GET  /aks/state-ssn-model/rows           the grid
    GET  /aks/state-ssn-model/overrides      read MANUAL W CONT%
    POST /aks/state-ssn-model/overrides      upsert MANUAL W CONT%
    GET  /aks/state-ssn-model/runs           load history

    POST /aks/state-majcat-model/build       same, at (STATE, MAJ_CAT) grain
    POST /aks/state-majcat-model/validate
    GET  /aks/state-majcat-model/periods
    GET  /aks/state-majcat-model/rows
    GET  /aks/state-majcat-model/season-rollup

═══ WHY THERE IS NO PARSING CODE HERE ═════════════════════════════════════════

The whole point of the rebuild. Previously ~1,600 lines across two modules located a header
row by content, resolved 41 columns by header text, found four reference blocks by title and
staged 100k rows per load. All of it existed to get numbers out of a spreadsheet that the
warehouse already held. What is left is a DELETE by period scope and an INSERT ... SELECT over
a view — the arithmetic lives in SQL (db-scripts/325 section 5, 326) and always did.

═══ THE ONE INPUT THAT IS STILL HAND-ENTERED ══════════════════════════════════

MANUAL W CONT% has no warehouse source — a search of INFORMATION_SCHEMA across every schema
finds nothing carrying it, because it was never a computed quantity. It is now
AKS_SILVER.SLV_STATE_SSN_MANUAL_OVERRIDE, an editable Silver table with no Bronze ancestor
(plan sheet 07 class 4, as SLV_DAY_WISE_CONTRIBUTION already is), served by the two
/overrides endpoints below. An ABSENT row means 0, so an empty table yields the pure auto
split — a defensible answer for a period nobody has vetted, rather than a blank page.

═══ ORDER OF WORK, AND WHY THE MAJ_CAT PLANE CANNOT GO FIRST ══════════════════

The maj-cat plane renormalises onto the STATE-SSN plane's per-season fix, so building it
against a stale or absent STATE-SSN period would silently allocate against the wrong budget.
/build on the maj-cat router therefore REFUSES if the STATE-SSN period is missing, rather
than producing rows that look fine and add up to nothing.
"""
from __future__ import annotations

import logging
import time
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import sfdb, state_ssn_run_log as runlog

logger = logging.getLogger(__name__)

router = APIRouter()          # /aks/state-ssn-model
majcat_router = APIRouter()   # /aks/state-majcat-model

SLV_SSN = f"{sfdb.SILVER}.SLV_SP_STATE_SSN_MODEL"
GLD_SSN = f"{sfdb.GOLD}.GLD_STATE_SSN_FIX"
SLV_MAJ = f"{sfdb.SILVER}.SLV_SP_STATE_MAJCAT_MODEL"
GLD_MAJ = f"{sfdb.GOLD}.GLD_STATE_MAJCAT_FIX"
OVERRIDE_TBL = f"{sfdb.SILVER}.SLV_STATE_SSN_MANUAL_OVERRIDE"
PERIOD_DEF = f"{sfdb.SILVER}.SLV_STATE_SSN_PERIOD_DEF"

# (target, source view, schema, target name, view name) for each promote step.
SSN_STEPS = [
    (SLV_SSN, f"{sfdb.SILVER}.VW_SP_STATE_SSN_MODEL_BUILD",
     "AKS_SILVER", "SLV_SP_STATE_SSN_MODEL", "VW_SP_STATE_SSN_MODEL_BUILD"),
    (GLD_SSN, f"{sfdb.GOLD}.VW_STATE_SSN_FIX_BUILD",
     "AKS_GOLD", "GLD_STATE_SSN_FIX", "VW_STATE_SSN_FIX_BUILD"),
]
MAJ_STEPS = [
    (SLV_MAJ, f"{sfdb.SILVER}.VW_SP_STATE_MAJCAT_MODEL_BUILD",
     "AKS_SILVER", "SLV_SP_STATE_MAJCAT_MODEL", "VW_SP_STATE_MAJCAT_MODEL_BUILD"),
    (GLD_MAJ, f"{sfdb.GOLD}.VW_STATE_MAJCAT_FIX_BUILD",
     "AKS_GOLD", "GLD_STATE_MAJCAT_FIX", "VW_STATE_MAJCAT_FIX_BUILD"),
]


class BuildReq(BaseModel):
    period: str
    operator: Optional[str] = None
    triggered_by: str = "manual"


class ValidateReq(BaseModel):
    period: str


class OverrideRow(BaseModel):
    state: str
    ssn: str
    manual_w_cont_pct: float
    note: Optional[str] = None


class OverrideReq(BaseModel):
    period: str
    rows: list[OverrideRow]
    operator: Optional[str] = None
    replace_period: bool = False


def _period(raw: str) -> str:
    p = " ".join((raw or "").split()).strip().upper()[:40]
    if not p:
        raise HTTPException(422, "period is required, e.g. '2026-2027 JUL-SEP'.")
    return p


def _promote(conn, steps, period: str) -> dict:
    """DELETE the period then INSERT it back, with a NAME-MATCHED column list on both sides.

    Column-order drift is the defect class that produces plausible wrong numbers instead of an
    error, so neither side is left to positional matching. DELETE is by PERIOD scope and never
    TRUNCATE — rebuilding one quarter must not touch another.
    """
    out = {}
    for target, source, schema, tname, vname in steps:
        tcols = [str(r["COLUMN_NAME"]) for r in sfdb.columns_of(schema, tname)]
        vcols = {str(r["COLUMN_NAME"]) for r in sfdb.columns_of(schema, vname)}
        missing = [c for c in tcols if c not in vcols]
        if missing:
            raise HTTPException(500, (
                f"{schema}.{vname} does not supply {', '.join(missing)}, which {tname} "
                "requires. Re-apply db-scripts/325 and 326 — view and table have drifted."))
        lst = ", ".join(tcols)
        sfdb.execute(f"DELETE FROM {target} WHERE PERIOD = @p", {"p": period}, conn=conn)
        n = sfdb.execute(
            f"INSERT INTO {target} ({lst}) SELECT {lst} FROM {source} WHERE PERIOD = @p",
            {"p": period}, conn=conn)
        out[tname] = n
    return out


def _sweep(view: str, period: str, conn=None) -> list[dict]:
    return [r.as_dict() for r in sfdb.query(
        f"""SELECT CHECK_ID, CHECK_NAME, SEVERITY, STATUS, N_BAD, DETAIL
              FROM {sfdb.SILVER}.{view}
             WHERE PERIOD = @p
             ORDER BY DECODE(STATUS,'FAIL',0,'WARN',1,2), CHECK_ID""",
        {"p": period}, conn=conn)]


def _assert_period_defined(period: str, conn=None) -> None:
    n = sfdb.scalar(f"SELECT COUNT(*) FROM {PERIOD_DEF} WHERE PERIOD = @p AND IS_ACTIVE",
                    {"p": period}, conn=conn)
    if not int(n or 0):
        known = sfdb.query(f"SELECT PERIOD FROM {PERIOD_DEF} WHERE IS_ACTIVE ORDER BY PERIOD",
                           conn=conn)
        raise HTTPException(422, (
            f"'{period}' is not a defined period. A period must exist in {PERIOD_DEF} first — "
            "it is what maps the scope key to a fiscal year and its months, and without it the "
            "build would silently select nothing. "
            f"Defined: {', '.join(r['PERIOD'] for r in known) or '(none)'}."))


# ── STATE-SSN plane ─────────────────────────────────────────────────────────────
@router.post("/build")
def ssn_build(req: BuildReq):
    period = _period(req.period)
    t0 = time.time()
    run_id = runlog.start(period=period, src_file="GOLD.V_GND_PLAN_BASE", file_bytes=None,
                          sheet_name="(warehouse-derived)",
                          triggered_by=req.triggered_by, operator=req.operator)
    logged = False
    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            _assert_period_defined(period, conn=conn)
            counts = _promote(conn, SSN_STEPS, period)
            sweep = _sweep("VW_STATE_SSN_INVARIANTS", period, conn=conn)
        failures = [r for r in sweep if str(r.get("STATUS", "")).upper() == "FAIL"]
        runlog.finish(run_id,
                      status=(runlog.STATUS_FAILED if failures else runlog.STATUS_SUCCESS),
                      invariants=sweep, recon_max_gap={},
                      error=("; ".join(f"{r['CHECK_ID']}: {r['DETAIL']}" for r in failures)
                             if failures else None),
                      started_ms=(time.time() - t0) * 1000,
                      silver_rows=counts.get("SLV_SP_STATE_SSN_MODEL"),
                      gold_rows=counts.get("GLD_STATE_SSN_FIX"))
        logged = True
        body = {
            "plane": "STATE x SSN", "period": period, "run_id": run_id,
            "silver_rows": counts.get("SLV_SP_STATE_SSN_MODEL"),
            "gold_rows": counts.get("GLD_STATE_SSN_FIX"),
            "invariants": sweep,
            "warnings": [r["CHECK_ID"] for r in sweep
                         if str(r.get("STATUS", "")).upper() == "WARN"],
            "duration_ms": int((time.time() - t0) * 1000),
        }
        if failures:
            raise HTTPException(422, {"message": f"{len(failures)} invariant(s) FAILED for "
                                                 f"{period}. Rows were written and must not be "
                                                 "trusted until resolved.",
                                      "failures": failures, "run_id": run_id})
        body["status"] = "SUCCESS"
        return body
    except HTTPException as he:
        if not logged:
            runlog.finish(run_id, status=runlog.STATUS_FAILED, error=str(he.detail)[:4000],
                          started_ms=(time.time() - t0) * 1000)
        raise
    except Exception as e:                                    # noqa: BLE001
        logger.exception("[state-ssn] build failed")
        if not logged:
            runlog.finish(run_id, status=runlog.STATUS_FAILED, error=str(e)[:4000],
                          started_ms=(time.time() - t0) * 1000)
        raise HTTPException(500, f"STATE-SSN build failed for {period}: {e}")


@router.post("/validate")
def ssn_validate(req: ValidateReq):
    period = _period(req.period)
    sweep = _sweep("VW_STATE_SSN_INVARIANTS", period)
    if not sweep:
        raise HTTPException(404, f"No STATE-SSN data for period {period}. Nothing to validate.")
    failures = [r for r in sweep if str(r.get("STATUS", "")).upper() == "FAIL"]
    return {"period": period, "status": "FAIL" if failures else "PASS", "invariants": sweep,
            "failures": [r["CHECK_ID"] for r in failures],
            "warnings": [r["CHECK_ID"] for r in sweep
                         if str(r.get("STATUS", "")).upper() == "WARN"]}


@router.get("/periods")
def ssn_periods():
    """Defined periods LEFT JOINed to what has actually been built, so a period that exists but
    has never been built is visible as a buildable option rather than missing from the list."""
    rows = sfdb.query(
        f"""SELECT d.PERIOD, d.FY_YEAR, d.PERIOD_LABEL, d.FY_MONTHS, d.NAT_DIV_MODEL,
                   NVL(g.N_ROWS, 0) AS N_ROWS, NVL(g.N_STATES, 0) AS N_STATES, g.BUILT_AT
              FROM {PERIOD_DEF} d
              LEFT JOIN (SELECT PERIOD, COUNT(*) AS N_ROWS,
                                COUNT(DISTINCT STATE) AS N_STATES, MAX(BUILT_AT) AS BUILT_AT
                           FROM {GLD_SSN} GROUP BY PERIOD) g ON g.PERIOD = d.PERIOD
             WHERE d.IS_ACTIVE
             ORDER BY d.PERIOD DESC""",
        warehouse=sfdb.READ_WH)
    return {"periods": [r.as_dict() for r in rows]}


@router.get("/rows")
def ssn_rows(period: str, state: Optional[str] = None):
    rows = sfdb.query(
        # The REF_* columns are the workbook's reference blocks, carried for display only —
        # nothing computes from them (spec 8.2). REF_REFERENCE_FIX and REF_LYSP_MONTH_FIX
        # restate the two blocks that ARE consumed, under their source names, so the grid
        # shows the basis of each computed column beside it.
        f"""SELECT PERIOD, STATE, SSN, NAT_DIV_MODEL, FINAL_REV_CONT_PCT, STATE_SSN_FIX,
                   BGT_AUTO_FINAL_FIX, MANUAL_VS_AUTO_FIX, MODEL_VS_AUTO_PCT,
                   FINAL_MODEL_FIX, MANUAL_W_CONT_PCT, IS_MANUAL_OVERRIDE,
                   REF_REFERENCE_FIX, REF_LYSP_MONTH_FIX, REF_LW_FIX, REF_LW4_FIX,
                   REF_STW_FIX, REF_LY_SSN_FIX, REF_LYSP_WK_FIX
              FROM {GLD_SSN}
             WHERE PERIOD = @p AND (@s IS NULL OR STATE = @s)
             ORDER BY STATE, SSN""",
        {"p": period, "s": state}, warehouse=sfdb.READ_WH)
    return {"period": period, "rows": [r.as_dict() for r in rows]}


@router.get("/reference")
def ssn_reference(period: str, state: Optional[str] = None, ref_code: Optional[str] = None):
    """The workbook's REF-n blocks, rebuilt from the warehouse.

    Six blocks x 14 measures per (STATE, SSN), long not wide — one row per
    (STATE, SSN, REF_SLOT) — so a seventh reference block is a new slot rather than a
    schema change. Display only: nothing in the model computes from these (spec 8.2),
    which is why it reads a VIEW and needs no build step. See db-scripts/331.
    """
    rows = sfdb.query(
        f"""SELECT PERIOD, STATE, SSN, REF_SLOT, REF_CODE, REF_LABEL,
                   ST_CNT_PER_STATE, FIX, DISP_AREA, AVG_STK_Q, AVG_STK_V,
                   SALES_Q, SALES_V, GM_V, GM_PCT, STK_BASE_FIX, STR,
                   GP_PSF, CO_GP_PSF, GP_PSF_ACH_PCT, STK_PSF_VAL,
                   AVG_FIX, AREA_PER_STORE, SALE_V_PER_STORE, GM_V_PER_STORE,
                   AUTO_FIX, FIX_CONT_PCT, STOCK_CONT_PCT, SALE_CONT_PCT,
                   AUTO_FIX_CONT_PCT
              FROM {sfdb.SILVER}.VW_STATE_SSN_REF_BLOCK
             WHERE PERIOD = @p
               AND (@s IS NULL OR STATE = @s)
               AND (@c IS NULL OR REF_CODE = @c)
             ORDER BY STATE, REF_SLOT, SSN""",
        {"p": period, "s": state, "c": ref_code}, warehouse=sfdb.READ_WH)
    out = [r.as_dict() for r in rows]
    # The block catalogue is returned alongside the rows so the UI can render one
    # panel per block without hardcoding the six codes.
    blocks, seen = [], set()
    for r in out:
        if r["REF_SLOT"] not in seen:
            seen.add(r["REF_SLOT"])
            blocks.append({"REF_SLOT": r["REF_SLOT"], "REF_CODE": r["REF_CODE"],
                           "REF_LABEL": r["REF_LABEL"]})
    return {"period": period, "blocks": sorted(blocks, key=lambda b: b["REF_SLOT"]),
            "rows": out}


@router.get("/overrides")
def ssn_overrides_get(period: str):
    rows = sfdb.query(
        f"""SELECT PERIOD, STATE, SSN, MANUAL_W_CONT_PCT, NOTE, UPDATED_BY, UPDATED_AT
              FROM {OVERRIDE_TBL} WHERE PERIOD = @p ORDER BY STATE, SSN""",
        {"p": period}, warehouse=sfdb.READ_WH)
    return {"period": period, "rows": [r.as_dict() for r in rows]}


@router.post("/overrides")
def ssn_overrides_put(req: OverrideReq):
    """Upsert MANUAL W CONT%. This is the warehouse home of the workbook's planner override.

    A row with 0 is DELETED rather than stored: absent and zero mean the same thing to the
    model, and keeping explicit zeros would make "which seasons has a planner actually pinned"
    unanswerable. `replace_period` clears the period first, for a full re-vet.
    """
    period = _period(req.period)
    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        _assert_period_defined(period, conn=conn)
        if req.replace_period:
            sfdb.execute(f"DELETE FROM {OVERRIDE_TBL} WHERE PERIOD = @p", {"p": period}, conn=conn)
        n_set = n_del = 0
        for r in req.rows:
            st, ssn = r.state.strip().upper(), r.ssn.strip().upper()
            sfdb.execute(f"DELETE FROM {OVERRIDE_TBL} WHERE PERIOD=@p AND STATE=@s AND SSN=@n",
                         {"p": period, "s": st, "n": ssn}, conn=conn)
            if float(r.manual_w_cont_pct or 0) == 0:
                n_del += 1
                continue
            sfdb.execute(
                f"""INSERT INTO {OVERRIDE_TBL}
                      (PERIOD, STATE, SSN, MANUAL_W_CONT_PCT, NOTE, UPDATED_BY, UPDATED_AT)
                    SELECT @p, @s, @n, @v, @note, @by, CURRENT_TIMESTAMP()::TIMESTAMP_TZ""",
                {"p": period, "s": st, "n": ssn, "v": float(r.manual_w_cont_pct),
                 "note": r.note, "by": req.operator}, conn=conn)
            n_set += 1
    return {"period": period, "set": n_set, "cleared": n_del,
            "note": "Run /build to apply these to the model."}


@router.get("/runs")
def ssn_runs(period: Optional[str] = None, limit: int = 50):
    return {"runs": runlog.history(period, limit=min(int(limit or 50), 200))}


# ── STATE x MAJ_CAT plane ───────────────────────────────────────────────────────
@majcat_router.post("/build")
def maj_build(req: BuildReq):
    period = _period(req.period)
    t0 = time.time()
    run_id = runlog.start(period=period, src_file="GOLD.V_GND_PLAN_BASE", file_bytes=None,
                          sheet_name="(warehouse-derived, maj-cat)",
                          triggered_by=req.triggered_by, operator=req.operator)
    logged = False
    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            _assert_period_defined(period, conn=conn)
            # The maj-cat plane is a share OF the STATE-SSN plane's per-season fix. Building it
            # against an absent STATE-SSN period would produce rows that allocate against
            # nothing and still look well-formed, so refuse rather than allocate into a void.
            n_ssn = int(sfdb.scalar(f"SELECT COUNT(*) FROM {SLV_SSN} WHERE PERIOD = @p",
                                    {"p": period}, conn=conn) or 0)
            if n_ssn == 0:
                raise HTTPException(422, (
                    f"The STATE-SSN plane has no rows for '{period}', and the maj-cat plane "
                    "renormalises onto its per-season fix. Build the STATE-SSN period first "
                    "(POST /aks/state-ssn-model/build)."))
            counts = _promote(conn, MAJ_STEPS, period)
            sweep = _sweep("VW_STATE_MAJCAT_INVARIANTS", period, conn=conn)
        failures = [r for r in sweep if str(r.get("STATUS", "")).upper() == "FAIL"]
        runlog.finish(run_id,
                      status=(runlog.STATUS_FAILED if failures else runlog.STATUS_SUCCESS),
                      invariants=sweep, recon_max_gap={},
                      error=("; ".join(f"{r['CHECK_ID']}: {r['DETAIL']}" for r in failures)
                             if failures else None),
                      started_ms=(time.time() - t0) * 1000,
                      silver_rows=counts.get("SLV_SP_STATE_MAJCAT_MODEL"),
                      gold_rows=counts.get("GLD_STATE_MAJCAT_FIX"))
        logged = True
        body = {
            "plane": "STATE x MAJ_CAT", "period": period, "run_id": run_id,
            "state_ssn_rows_allocated_from": n_ssn,
            "silver_rows": counts.get("SLV_SP_STATE_MAJCAT_MODEL"),
            "gold_rows": counts.get("GLD_STATE_MAJCAT_FIX"),
            "invariants": sweep,
            "warnings": [r["CHECK_ID"] for r in sweep
                         if str(r.get("STATUS", "")).upper() == "WARN"],
            "duration_ms": int((time.time() - t0) * 1000),
        }
        if failures:
            raise HTTPException(422, {"message": f"{len(failures)} invariant(s) FAILED for "
                                                 f"{period}.", "failures": failures,
                                      "run_id": run_id})
        body["status"] = "SUCCESS"
        return body
    except HTTPException as he:
        if not logged:
            runlog.finish(run_id, status=runlog.STATUS_FAILED, error=str(he.detail)[:4000],
                          started_ms=(time.time() - t0) * 1000)
        raise
    except Exception as e:                                    # noqa: BLE001
        logger.exception("[state-majcat] build failed")
        if not logged:
            runlog.finish(run_id, status=runlog.STATUS_FAILED, error=str(e)[:4000],
                          started_ms=(time.time() - t0) * 1000)
        raise HTTPException(500, f"STATE x MAJ_CAT build failed for {period}: {e}")


@majcat_router.post("/validate")
def maj_validate(req: ValidateReq):
    period = _period(req.period)
    sweep = _sweep("VW_STATE_MAJCAT_INVARIANTS", period)
    if not sweep:
        raise HTTPException(404, f"No STATE x MAJ_CAT data for period {period}.")
    failures = [r for r in sweep if str(r.get("STATUS", "")).upper() == "FAIL"]
    return {"period": period, "status": "FAIL" if failures else "PASS", "invariants": sweep,
            "failures": [r["CHECK_ID"] for r in failures],
            "warnings": [r["CHECK_ID"] for r in sweep
                         if str(r.get("STATUS", "")).upper() == "WARN"]}


@majcat_router.get("/periods")
def maj_periods():
    rows = sfdb.query(
        f"""SELECT PERIOD, COUNT(*) AS N_ROWS, COUNT(DISTINCT STATE) AS N_STATES,
                   COUNT(DISTINCT MAJ_CAT) AS N_MAJCAT, MAX(BUILT_AT) AS BUILT_AT
              FROM {GLD_MAJ} GROUP BY PERIOD ORDER BY BUILT_AT DESC""",
        warehouse=sfdb.READ_WH)
    return {"periods": [r.as_dict() for r in rows]}


@majcat_router.get("/rows")
def maj_rows(period: str, state: Optional[str] = None, ssn: Optional[str] = None,
             limit: int = 5000):
    rows = sfdb.query(
        # REF_* are the reference blocks at maj-cat grain — display only, nothing computes
        # from them. See db-scripts/330.
        f"""SELECT PERIOD, STATE, MAJ_CAT, SSN, SEG, DIV, REV_DIV, REV_SUB_DIV,
                   STATE_SSN_MODEL_FIX, DIV_MODEL_CONT_PCT, BGT_AUTO_INT_FIX,
                   BGT_AUTO_FINAL_FIX, BGT_AUTO_FINAL_FIX_2,
                   FINAL_MODEL_FIX, FINAL_MODEL_FIX_CONT_PCT,
                   REF_REFERENCE_FIX, REF_LYSP_MONTH_FIX, REF_LW_FIX, REF_LW4_FIX,
                   REF_STW_FIX, REF_LY_SSN_FIX, REF_LYSP_WK_FIX
              FROM {GLD_MAJ}
             WHERE PERIOD = @p AND (@s IS NULL OR STATE = @s) AND (@n IS NULL OR SSN = @n)
             ORDER BY STATE, MAJ_CAT
             LIMIT {int(min(max(limit, 1), 50000))}""",
        {"p": period, "s": state, "n": ssn}, warehouse=sfdb.READ_WH)
    return {"period": period, "rows": [r.as_dict() for r in rows]}


@majcat_router.get("/season-rollup")
def maj_season_rollup(period: str):
    """The link as a report: each (STATE, SSN)'s maj-cat total against the STATE-SSN fix it was
    allocated from. This is the number that proves the two planes still add up."""
    rows = sfdb.query(
        f"""SELECT STATE, SSN, MAX(STATE_SSN_MODEL_FIX) AS STATE_SSN_FIX,
                   SUM(BGT_AUTO_FINAL_FIX) AS MAJCAT_TOTAL,
                   SUM(BGT_AUTO_FINAL_FIX) - MAX(STATE_SSN_MODEL_FIX) AS GAP,
                   COUNT(*) AS N_MAJCAT
              FROM {GLD_MAJ} WHERE PERIOD = @p GROUP BY STATE, SSN ORDER BY STATE, SSN""",
        {"p": period}, warehouse=sfdb.READ_WH)
    out = [r.as_dict() for r in rows]
    worst = max((abs(float(r["GAP"] or 0)) for r in out), default=0.0)
    return {"period": period, "groups": len(out), "worst_gap": worst, "rows": out}
