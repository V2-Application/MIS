"""
aks_month_plan_rows.py — AKASH SIR MODULE (P2) : Snowflake port of
``month_plan_rows.py``.

    POST /compute/month-plan-save-rows      -> AKS_GOLD.GLD_MONTH_PLAN_RESULT
    POST /compute/month-plan-stage          -> AKS_SILVER.SLV_MONTH_PLAN_RESULT_STAGE
    POST /compute/month-plan-stage-from-db  -> stage, in-database, no rows over HTTP

HOW THE "ALGORITHM MUST NOT CHANGE" RULE IS ENFORCED HERE
--------------------------------------------------------
It is not re-implemented, re-typed or re-checked. ``_compute_maps`` and
``_build_data_tuple`` are IMPORTED from ``month_plan_rows`` and called with the
same arguments in the same order. They are the same code objects the MSSQL
engine runs, so the formulas, the ``round()`` half-even behaviour, the map key
shapes, the Month Ref Config gating and the 87-column tuple order cannot drift —
there is no second copy to drift from. Only three things differ:

    1. Month Ref Config comes from AKS_SILVER.SLV_MONTH_PLAN_REF_CONFIG.
    2. The DELETE + INSERT becomes DELETE + staged-CSV COPY INTO.
    3. Uniqueness, which MSSQL enforces with an index, becomes an assertion.

DISPATCH
--------
``routes/akash/salePlan.js`` posts to these same ``/compute/...`` paths with
``aks_target: 'snowflake'`` and then counts what landed in Snowflake, returning
502 if nothing did. A request WITHOUT that flag is the live MSSQL frontend and
must reach the untouched pyodbc engine, so each handler falls through to the
original function rather than guessing. This router therefore has to be mounted
BEFORE ``month_plan_rows_router`` in main.py — FastAPI matches routes in
registration order.
"""

from __future__ import annotations

import json
import logging
import random
import string
import threading
import time
from datetime import datetime as _dt
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from .. import sfdb
from . import aks_month_plan_algo as A
from . import month_plan_rows as MPR
from . import aks_month_plan_finals as FIN

# The algorithm, imported not re-implemented. See the module docstring.
from .month_plan_rows import (
    _DATA_COLS,
    _area_psf,            # noqa: F401  (used via _build_data_tuple)
    _build_cap_base_maps,
    _build_data_tuple,
    _build_min_rxl_map,
    _compute_maps,
    _days_for_row,        # noqa: F401
    _month_year_str,      # noqa: F401
    _norm_entries,
    _to_d,                # noqa: F401
    _to_months_str,
    _to_s,                # noqa: F401
    BATCH,
    MAX_STAGING,
    SaveRowsRequest,
    StageFromDbRequest,
    StageRequest,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# Independent of the MSSQL module's semaphore on purpose: the limit exists to
# protect this process's heap while it holds a month of rows, and a Snowflake
# stage running does not make an MSSQL stage cheaper (or vice versa).
_stage_sem = threading.Semaphore(MAX_STAGING)

DATA_COLS: List[str] = [c.strip() for c in _DATA_COLS.split(",")]
# The shared 87 columns, then the AKS-only template columns (db-scripts/447).
AKS_COLS: List[str] = DATA_COLS + FIN.EXTRA_COLS
RESULT_COLS: List[str] = AKS_COLS + ["SAVED_BY", "SESSION_ID"]
STAGE_COLS: List[str] = ["STAGE_ID"] + AKS_COLS

# Key positions are derived from the column lists, never hardcoded: an index
# typed by hand is exactly how a de-duplication silently starts keying on the
# wrong column and accepts bad data.
RESULT_KEY = ("SESSION_ID", "FY_MONTH", "ST_CD", "MAJ_CAT")
STAGE_KEY = ("STAGE_ID", "FY_MONTH", "ST_CD", "MAJ_CAT")
_RESULT_KEY_IDX = [RESULT_COLS.index(c) for c in RESULT_KEY]
_STAGE_KEY_IDX = [STAGE_COLS.index(c) for c in STAGE_KEY]


# ── Request models ────────────────────────────────────────────────────────────
class AksSaveRowsRequest(SaveRowsRequest):
    aks_target: Optional[str] = None
    # Sale Growth % Cap for GM (absent = GM follows the APP cap).
    sale_q_cap_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_gm_default_pct: Optional[float] = None
    # Algo Config "Zero Plan" pairs: [{st_cd, divs:[...]}] -> Plan Qty = 0.
    zero_plan_pairs: Optional[List[Dict[str, Any]]] = None
    # Min LYSP % for GM (absent = GM follows the APP grid). Base n % and Min RXL %
    # carry theirs inside ref_pct.<TYPE>.gm_*.
    min_lysp_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    min_lysp_gm_default_pct: Optional[float] = None


class AksStageRequest(StageRequest):
    aks_target: Optional[str] = None
    # Sale Growth % Cap for GM (absent = GM follows the APP cap).
    sale_q_cap_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    sale_q_cap_gm_default_pct: Optional[float] = None
    # Algo Config "Zero Plan" pairs: [{st_cd, divs:[...]}] -> Plan Qty = 0.
    zero_plan_pairs: Optional[List[Dict[str, Any]]] = None
    # Min LYSP % for GM (absent = GM follows the APP grid). Base n % and Min RXL %
    # carry theirs inside ref_pct.<TYPE>.gm_*.
    min_lysp_gm_by_year_month_season: Optional[Dict[int, Dict[int, Dict[str, float]]]] = {}
    min_lysp_gm_default_pct: Optional[float] = None


class AksStageFromDbRequest(StageFromDbRequest):
    aks_target: Optional[str] = None


# ── Shared preparation ────────────────────────────────────────────────────────
def _prepare(req):
    """Everything both write paths do before touching the database.

    Byte-for-byte the same parameter derivation as the MSSQL originals, with the
    single exception of where the Month Ref Config flags are read from.
    """
    fy_clean = str(req.fy).replace("'", "")
    plan_months = [int(m) for m in req.months]
    m_lakh = float(req.lakh_factor or 100000)
    # Special Stores / Divisions removed from the AKS monthly plan (2026-10-06):
    # no non-NEW store gets the space-based bgt_calc. Request values ignored.
    m_spec_stores, m_spec_divs = [], []
    m_days = int(req.monthly_days or 30)
    m_str_q_div = float(req.str_q_div or 120)
    min_lysp_yms_map = {int(yr): {int(m): dict(s) for m, s in months.items()}
                        for yr, months in (req.min_lysp_by_year_month_season or {}).items()}
    min_lysp_fallback = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct if req.min_lysp_pct is not None else 80))   # 0 is valid

    b1e = _norm_entries(req.b1_entries)
    b2e = _norm_entries(req.b2_entries)
    b3e = _norm_entries(req.b3_entries)
    b4e = _norm_entries(req.b4_entries)

    fy_yr = int(str(req.fy).split("-")[0]) if req.fy and "-" in str(req.fy) else 0
    cap_yms_map, cap_fallback, base_yms_maps, base_fallbacks = _build_cap_base_maps(req)
    A.attach_gm_cap(cap_yms_map, req)
    min_rxl_yms_map, min_rxl_fallback = _build_min_rxl_map(req)
    # APP / GM split of Min LYSP %, Base 1-4 % and Min RXL GR % (Configuration
    # tabs): the GM grids ride inside the maps the shared lookups already take.
    A.attach_gm_refs(req, base_maps=base_yms_maps, min_rxl_map=min_rxl_yms_map,
                     min_lysp_map=min_lysp_yms_map)
    # THE one substitution on this path: Snowflake config instead of dbo.
    ref_flags_fn = A.make_ref_flags_fn(A.load_ref_active_flags(req.fy), req.zero_plan_pairs)

    return dict(
        fy_clean=fy_clean, plan_months=plan_months, m_lakh=m_lakh,
        m_spec_stores=m_spec_stores, m_spec_divs=m_spec_divs, m_days=m_days,
        m_str_q_div=m_str_q_div, min_lysp_yms_map=min_lysp_yms_map,
        min_lysp_fallback=min_lysp_fallback, b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        fy_yr=fy_yr, cap_yms_map=cap_yms_map, cap_fallback=cap_fallback,
        base_yms_maps=base_yms_maps, base_fallbacks=base_fallbacks,
        min_rxl_yms_map=min_rxl_yms_map, min_rxl_fallback=min_rxl_fallback,
        ref_flags_fn=ref_flags_fn,
        gr_tab_pct=FIN.make_gr_tab_pct_fn(req),     # Bn GR% Configuration tab (x Bn GR% QTY)
    )


def _compute(rows, p):
    """Run the imported map builder. Argument order matches the MSSQL callers."""
    return _compute_maps(
        rows, p["b1e"], p["b2e"], p["b3e"], p["b4e"],
        p["min_lysp_yms_map"], p["min_lysp_fallback"],
        p["m_lakh"], p["m_spec_stores"], p["m_spec_divs"], p["m_days"],
        fy_yr=p["fy_yr"],
        cap_yms_map=p["cap_yms_map"], cap_fallback=p["cap_fallback"],
        base_yms_maps=p["base_yms_maps"], base_fallbacks=p["base_fallbacks"],
        ref_flags_fn=p["ref_flags_fn"],
        min_rxl_yms_map=p["min_rxl_yms_map"], min_rxl_fallback=p["min_rxl_fallback"],
    )


def build_tuples(rows, p, maps):
    """Materialise the 87-value data tuples via the imported builder.

    ``maps`` is the 8-tuple ``_compute_maps`` returns. NOTE the argument list
    below: it is the one the MSSQL ``save-rows`` route uses.

    ``month_plan_rows.month_plan_stage`` passes two EXTRA positional arguments
    here — ``m_init_sale_v_map, m_store_init_sale_v_sum`` — which no longer exist
    anywhere in that module (``_compute_maps`` stopped returning them and
    ``_build_data_tuple`` stopped accepting them). That call raises
    ``NameError: name 'm_init_sale_v_map' is not defined`` on the first row, so
    the MSSQL ``/compute/month-plan-stage`` endpoint cannot currently complete a
    non-empty stage. Reported, not replicated: this port passes the correct
    arguments.
    """
    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum, m_store_bgt_sale_avg_sum) = maps
    out = []
    for r in rows:
        out.append(_build_data_tuple(
            r, p["fy_clean"], p["b1e"], p["b2e"], p["b3e"], p["b4e"],
            p["min_lysp_yms_map"], p["min_lysp_fallback"],
            p["m_lakh"], p["m_str_q_div"], p["m_days"],
            helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
            m_bgt_map, m_store_bgt_val_sum, m_store_bgt_sale_avg_sum,
            fy_yr=p["fy_yr"], ref_flags_fn=p["ref_flags_fn"]))
    # SALE REVIEW TEMPLATE finals (Plan Qty .. PSF) + the 7 ADD columns, over the
    # whole month this call holds — see aks_month_plan_finals.
    _flags = p["ref_flags_fn"]
    return FIN.apply_to_tuples(rows, out, DATA_COLS,
                               m_lakh=p["m_lakh"], m_str_q_div=p["m_str_q_div"],
                               m_days=p["m_days"], ref_flags_fn=_flags,
                               to_cell=_to_d,
                               # MIN LYSP VAL QTY x the Min LYSP grid % (0 when Min LYSP is off)
                               min_lysp_pct=lambda i, r: (helpers["lysp_pct_for_row"](r)
                                                          if _flags(r).get("min_lysp", True) else 0),
                               # REV LYSP QTY-1 as the template writes it (helpers, .excel_rev)
                               col_fns={"REV_LYSP_QTY1": helpers["rev_lysp_qty_for_row"]},
                               gr_tab_pct=p["gr_tab_pct"],
                               # Bn GR% QTY gated by the Month Ref Config Bn GR% switch (unset -> on)
                               gr_val=FIN.gr_val_fn(helpers, (p["b1e"], p["b2e"], p["b3e"], p["b4e"]), _flags))


def _csv_rows(tuples):
    return [[A.csv_cell(v) for v in t] for t in tuples]


# ── save-rows ─────────────────────────────────────────────────────────────────
def save_rows_snowflake(req) -> dict:
    t0 = time.monotonic()
    if not req.fy or not req.months or not req.rows:
        raise HTTPException(400, "fy, months and rows required")

    p = _prepare(req)
    fy_clean, plan_months = p["fy_clean"], p["plan_months"]
    saved_by = req.saved_by or "system"
    session_id = req.session_id or None
    gen_start_dt = None
    if req.gen_start:
        try:
            gen_start_dt = _dt.fromisoformat(req.gen_start.replace("Z", "+00:00"))
        except Exception:
            gen_start_dt = None

    rows = req.rows
    logger.info("[aks month-plan-save-rows] fy=%s months=%s rows=%d sid=%s",
                fy_clean, plan_months, len(rows), session_id)

    maps = _compute(rows, p)
    logger.info("[aks month-plan-save-rows] compute done: %.0fms",
                (time.monotonic() - t0) * 1000)

    tuples = [t + (saved_by, session_id) for t in build_tuples(rows, p, maps)]
    tuples, dropped = A.dedupe(tuples, _RESULT_KEY_IDX)
    if dropped:
        logger.warning(
            "[aks month-plan-save-rows] dropped %d duplicate row(s) on %s before insert — "
            "the incoming grid was not unique on its own grain", dropped, RESULT_KEY)

    months_csv = ",".join(str(m) for m in plan_months)
    # Idempotent retry: same DELETE predicate as the MSSQL original, so re-posting
    # the same session+months replaces its rows instead of doubling them.
    res = A.bulk_insert(
        A.T_RESULT, RESULT_COLS, _csv_rows(tuples),
        delete_where=f"FY = @fy AND FY_MONTH IN ({months_csv}) AND SESSION_ID = @sid",
        delete_params={"fy": fy_clean, "sid": session_id or ""},
    )
    logger.info("[aks month-plan-save-rows] COPY INTO done: %.0fms rows=%s",
                (time.monotonic() - t0) * 1000, res["rows_loaded"])

    A.assert_unique(
        A.T_RESULT, RESULT_KEY,
        f"FY = @fy AND FY_MONTH IN ({months_csv}) AND COALESCE(SESSION_ID,'') = @sid",
        {"fy": fy_clean, "sid": session_id or ""})

    duration_ms = int((time.monotonic() - t0) * 1000)
    session_months = ",".join(str(m) for m in (req.all_months or plan_months))
    algo_params = json.dumps({
        "min_lysp_pct": p["min_lysp_fallback"],
        "cap_pct": req.cap_pct,
        "str_q_div": req.str_q_div,
        "bgt_special_stores": req.bgt_special_stores,
        "bgt_special_divs": req.bgt_special_divs,
        "b1_entries": [{"fy": e["fy"], "months": e["months"]} for e in p["b1e"]],
        "b2_entries": [{"fy": e["fy"], "months": e["months"]} for e in p["b2e"]],
        "b3_entries": [{"fy": e["fy"], "months": e["months"]} for e in p["b3e"]],
        "b4_entries": [{"fy": e["fy"], "months": e["months"]} for e in p["b4e"]],
    })
    # Non-fatal, exactly as in the original: concurrent saves share a session id
    # and a log collision must never fail a save that already landed.
    try:
        A.upsert_save_log(
            session_id=session_id, fy=fy_clean, months_csv=session_months,
            row_count=res["rows_loaded"], duration_ms=duration_ms, saved_by=saved_by,
            b_months=(_to_months_str(req.b1_months), _to_months_str(req.b2_months),
                      _to_months_str(req.b3_months), _to_months_str(req.b4_months)),
            algo_params_json=algo_params, gen_start=gen_start_dt, add_row_count=True)
    except Exception as log_err:  # noqa: BLE001
        logger.warning("[aks month-plan-save-rows] save log failed (non-fatal): %s", log_err)

    logger.info("[aks month-plan-save-rows] %s rows saved in %dms by %s",
                res["rows_loaded"], duration_ms, saved_by)
    return {"rows_saved": res["rows_loaded"], "duration_ms": duration_ms,
            "target": "snowflake", "table": A.T_RESULT,
            **({"duplicates_dropped": dropped} if dropped else {})}


@router.post("/month-plan-save-rows")
def month_plan_save_rows(req: AksSaveRowsRequest):
    if not A.is_snowflake(req):
        return MPR.month_plan_save_rows(req)
    return save_rows_snowflake(req)


# ── stage ─────────────────────────────────────────────────────────────────────
def stage_snowflake(req) -> dict:
    t0 = time.monotonic()
    if not req.fy or not req.months or not req.rows:
        raise HTTPException(400, "fy, months and rows required")

    p = _prepare(req)
    # stage_id mirrors the JS original: `${Date.now()}-${rand.toString(36)[2:8]}`
    rand_suffix = "".join(random.choices(string.digits + string.ascii_lowercase, k=6))
    stage_id = f"{int(time.time() * 1000)}-{rand_suffix}"

    rows = req.rows
    logger.info("[aks month-plan-stage] fy=%s months=%s rows=%d stage_id=%s",
                p["fy_clean"], p["plan_months"], len(rows), stage_id)

    maps = _compute(rows, p)
    tuples = [(stage_id,) + t for t in build_tuples(rows, p, maps)]
    tuples, dropped = A.dedupe(tuples, _STAGE_KEY_IDX)
    if dropped:
        logger.warning("[aks month-plan-stage] dropped %d duplicate row(s) on %s",
                       dropped, STAGE_KEY)

    res = A.bulk_insert(
        A.T_STAGE, STAGE_COLS, _csv_rows(tuples),
        delete_where="STAGE_ID = @stg", delete_params={"stg": stage_id})

    A.assert_unique(A.T_STAGE, STAGE_KEY, "STAGE_ID = @stg", {"stg": stage_id})

    duration_ms = int((time.monotonic() - t0) * 1000)
    logger.info("[aks month-plan-stage] %s rows staged in %dms stage_id=%s",
                res["rows_loaded"], duration_ms, stage_id)
    return {"stage_id": stage_id, "rows_staged": res["rows_loaded"],
            "duration_ms": duration_ms, "target": "snowflake", "table": A.T_STAGE,
            **({"duplicates_dropped": dropped} if dropped else {})}


@router.post("/month-plan-stage")
def month_plan_stage(req: AksStageRequest):
    if not A.is_snowflake(req):
        return MPR.month_plan_stage(req)
    if not _stage_sem.acquire(blocking=False):
        return JSONResponse(status_code=503,
                            content={"error": "Server busy. Retry in 5s.",
                                     "retry_after_ms": 5000})
    try:
        return stage_snowflake(req)
    finally:
        _stage_sem.release()


# ── stage-from-db ─────────────────────────────────────────────────────────────
def stage_from_db_snowflake(body) -> dict:
    """GLD_MONTH_PLAN_RESULT -> SLV_MONTH_PLAN_RESULT_STAGE, entirely in Snowflake.

    No rows cross the wire, so this is the path the UI uses instead of posting
    255k rows into ``/month-plan-stage``.
    """
    t0 = time.monotonic()
    stage_id = body.stage_id
    fy_clean = str(body.fy).replace("'", "")
    months_csv = ",".join(str(int(m)) for m in body.months)
    cols = ", ".join(AKS_COLS)

    sfdb.execute(f"DELETE FROM {A.T_STAGE} WHERE STAGE_ID = @stg", {"stg": stage_id})

    # GLD may hold rows from several concurrent sessions for the same FY+months;
    # taking only the newest keeps the stage unique on its key. SELECT TOP 1
    # ... ORDER BY SAVED_AT DESC -> ORDER BY ... LIMIT 1.
    row = sfdb.query_one(
        f"SELECT SESSION_ID FROM {A.T_RESULT} "
        f"WHERE FY = @fy AND FY_MONTH IN ({months_csv}) "
        f"ORDER BY SAVED_AT DESC NULLS LAST LIMIT 1",
        {"fy": fy_clean})
    if not row:
        elapsed = int((time.monotonic() - t0) * 1000)
        return {"stage_id": stage_id, "rows_staged": 0, "duration_ms": elapsed,
                "warning": f"No data in {A.T_RESULT} — nothing staged",
                "target": "snowflake"}
    latest_session = row["SESSION_ID"]

    n = sfdb.execute(
        f"INSERT INTO {A.T_STAGE} (STAGE_ID, {cols}) "
        f"SELECT @stg, {cols} FROM {A.T_RESULT} "
        f"WHERE FY = @fy AND FY_MONTH IN ({months_csv}) "
        f"  AND COALESCE(SESSION_ID,'') = COALESCE(@sid,'')",
        {"stg": stage_id, "fy": fy_clean, "sid": latest_session})

    if n:
        A.assert_unique(A.T_STAGE, STAGE_KEY, "STAGE_ID = @stg", {"stg": stage_id})

    elapsed = int((time.monotonic() - t0) * 1000)
    logger.info("[aks month-plan-stage-from-db] rows=%s elapsed=%dms stage_id=%s",
                n, elapsed, stage_id)
    return {"stage_id": stage_id, "rows_staged": n, "duration_ms": elapsed,
            "target": "snowflake"}


@router.post("/month-plan-stage-from-db")
def month_plan_stage_from_db(body: AksStageFromDbRequest):
    if not A.is_snowflake(body):
        return MPR.month_plan_stage_from_db(body)
    return stage_from_db_snowflake(body)
