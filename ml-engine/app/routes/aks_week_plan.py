"""
aks_week_plan.py — AKASH SIR MODULE (P2) : weekly Sale Plan, Snowflake edition.

Data-access port of ``routes/week_plan.py``:
  POST /week-plan-agg     → streaming NDJSON of the fetched reference rows
  POST /week-plan-export  → xlsx, one sheet per week
  POST /week-plan-save    → compute + bulk load AKS_GOLD.GLD_WEEK_PLAN_RESULT

NOTHING ABOUT THE PLAN MATHEMATICS OR THE SPREADSHEET LIVES HERE.
``_build_week_sheet`` — every header, every ``round(x*10)/10``, every "blank the
column when the base is gated off" rule — is IMPORTED from ``week_plan``, and
the compute maps come from ``week_plan_rows`` through
``aks_week_plan_rows._prep_maps``. The only things this file owns are the
Snowflake read (``fetch_week_ref_rows_sf``) and the Snowflake write.

A note on the export path in particular: it would have been easy to re-derive
the sheet here "to keep the Snowflake module self-contained". That is exactly
how two implementations of one spreadsheet start drifting, so the import is
deliberate and should stay.

READS   V2RETAIL.AKS_SILVER.SLV_*        WRITES  V2RETAIL.AKS_GOLD.GLD_WEEK_PLAN_RESULT
                                                 V2RETAIL.AKS_OPS.WEEK_PLAN_SAVE_LOG
"""
from __future__ import annotations

import json
import logging
import time
from datetime import datetime as _datetime
from decimal import Decimal
from io import BytesIO
from typing import Any, Dict, List, Optional

from fastapi import APIRouter
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from .. import sfdb
from .week_plan_rows import (
    _ALL_FLAGS_ON, _parse_weeks, _norm_sql_b_entries, _norm_week_row,
)
from .week_plan import _build_week_sheet
from .aks_week_plan_rows import (
    T_RESULT, RESULT_COLS, _IX_FY_WEEK, _IX_ST_CD, _IX_MAJ_CAT,
    _require_sf_target, _prep_maps, _build_tuples, assert_unique, dedupe_by_key,
    fetch_week_ref_rows_sf, load_week_ref_active_flags_sf, upsert_save_log,
)

logger = logging.getLogger(__name__)
router = APIRouter()


# ── Request model ─────────────────────────────────────────────────────────────
class WkBaseEntry(BaseModel):
    fy: str
    weeks: List[Any]


class AksWeekPlanRequest(BaseModel):
    fy: str
    weeks: List[Any]
    b1_entries: Optional[List[WkBaseEntry]] = []
    b2_entries: Optional[List[WkBaseEntry]] = []
    b3_entries: Optional[List[WkBaseEntry]] = []
    b4_entries: Optional[List[WkBaseEntry]] = []
    st_cds: Optional[List[str]] = []
    maj_cats: Optional[List[str]] = []
    segs: Optional[List[str]] = []
    divs: Optional[List[str]] = []
    sub_divs: Optional[List[str]] = []
    hide_no_history: Optional[bool] = False
    cap_pct: Optional[float] = 200
    min_lysp_pct: Optional[float] = 80
    min_lysp_by_year_week_season: Optional[Dict] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_week_season: Optional[Dict] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct: Optional[Dict[str, Dict[str, Any]]] = {}
    weekly_days: Optional[int] = 7
    lakh_factor: Optional[float] = 100000
    str_q_div: Optional[float] = 120
    bgt_avg_div: Optional[float] = 7
    bgt_special_stores: Optional[List[str]] = ['HO25']
    bgt_special_divs: Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'
    session_id: Optional[str] = None
    aks_target: Optional[str] = None


# ── Shared fetch + compute setup (port of week_plan._prep) ────────────────────
def _prep(req: AksWeekPlanRequest) -> dict:
    """Parse the request, read the reference rows from Snowflake, build the maps.

    Same sequence and the same arguments as ``week_plan._prep``; only the two
    reads underneath moved (``_fetch_week_ref_rows`` → ``fetch_week_ref_rows_sf``,
    ``load_week_ref_active_flags`` → the Silver-table reader, inside _prep_maps).
    """
    fy_clean = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)

    raw_rows = fetch_week_ref_rows_sf(
        fy_clean, plan_weeks,
        _norm_sql_b_entries(req.b1_entries),
        _norm_sql_b_entries(req.b2_entries),
        _norm_sql_b_entries(req.b3_entries),
        _norm_sql_b_entries(req.b4_entries),
        list(req.st_cds or []), list(req.maj_cats or []),
        list(req.segs or []), list(req.divs or []), list(req.sub_divs or []))
    rows = [_norm_week_row(r) for r in raw_rows]
    return _prep_maps(req, fy_clean, plan_weeks, rows)


# ── POST /week-plan-agg ───────────────────────────────────────────────────────
@router.post('/week-plan-agg')
def aks_week_plan_agg(req: AksWeekPlanRequest):
    """Stream the fetched reference rows as NDJSON.

    Read-only, so there is no target to get wrong — but note that salePlan.js's
    ``mlPassThrough`` does NOT stamp ``aks_target`` on the read proxies, which is
    precisely why this router must be mounted on its own prefix rather than
    sharing /compute with the SQL Server engine and switching on the flag.

    The per-row Week Ref Config blanking is unchanged, including its quirk of
    reading the flags map directly rather than through ``_make_ref_flags_fn``.
    """
    _require_sf_target(req.aks_target)
    fy_clean = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)
    b1e = _norm_sql_b_entries(req.b1_entries)
    b2e = _norm_sql_b_entries(req.b2_entries)
    b3e = _norm_sql_b_entries(req.b3_entries)
    b4e = _norm_sql_b_entries(req.b4_entries)
    has_base = bool(b1e or b2e or b3e or b4e)
    ref_active = load_week_ref_active_flags_sf(req.fy)

    def generate():
        t0 = time.time()
        try:
            raw_rows = fetch_week_ref_rows_sf(
                fy_clean, plan_weeks, b1e, b2e, b3e, b4e,
                list(req.st_cds or []), list(req.maj_cats or []),
                list(req.segs or []), list(req.divs or []), list(req.sub_divs or []))
            yield json.dumps({'__meta': True}) + '\n'
            buf = ''
            FLUSH = 65536
            row_count = 0
            for r in raw_rows:
                row_count += 1
                nr = _norm_week_row(r)
                d = {k: (v.isoformat() if hasattr(v, 'isoformat') else
                         float(v) if isinstance(v, Decimal) else v)
                     for k, v in nr.items()}
                if has_base and ref_active:
                    fl = ref_active.get(int(d.get('FY_WEEK') or d.get('week') or 0),
                                        _ALL_FLAGS_ON)
                    for k in (1, 2, 3, 4):
                        if not fl.get(f'b{k}', True):
                            for sfx in ('lysp_qty', 'lysp_val', 'lysp_gm',
                                        'act_qty', 'act_val', 'act_gm'):
                                d[f'b{k}_{sfx}'] = None
                buf += json.dumps(d) + '\n'
                if len(buf) >= FLUSH:
                    yield buf
                    buf = ''
            if buf:
                yield buf
            logger.info(f'[aks-week-plan-agg] {int((time.time() - t0) * 1000)}ms rows={row_count}')
        except Exception as ex:
            logger.error(f'[aks-week-plan-agg] ERROR: {ex}', exc_info=True)
            yield json.dumps({'__error': str(ex)}) + '\n'

    return StreamingResponse(generate(), media_type='application/x-ndjson; charset=utf-8')


# ── POST /week-plan-export ────────────────────────────────────────────────────
@router.post('/week-plan-export')
def aks_week_plan_export(req: AksWeekPlanRequest):
    """xlsx export, one sheet per week — sheet layout imported, not re-derived."""
    _require_sf_target(req.aks_target)
    import openpyxl

    P = _prep(req)
    rows = P['rows']
    min_lysp_pct = P['min_lysp_fallback']
    b_entries = [P['b1e'], P['b2e'], P['b3e'], P['b4e']]
    b_labels = ['B1', 'B2', 'B3', 'B4']
    b_prefixes = ['b1', 'b2', 'b3', 'b4']

    t0 = time.time()
    wb = openpyxl.Workbook(write_only=True)

    by_week: Dict[int, List[Dict]] = {}
    for r in rows:
        wk = int(r.get('FY_WEEK') or r.get('week') or 0)
        by_week.setdefault(wk, []).append(r)

    for wk in sorted(by_week.keys()):
        title = f"WK-{str(wk).zfill(2)}"
        ws = wb.create_sheet(title=title[:31])
        _build_week_sheet(ws, by_week[wk], P, b_entries, b_labels, b_prefixes, min_lysp_pct)
        logger.info(f'[aks-week-plan-export] {title} sheet: {len(by_week[wk])} rows')

    if not by_week:
        wb.create_sheet(title='Week Plan')

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    label = f"W{P['plan_weeks'][0]}" if len(P['plan_weeks']) == 1 else P['fy_clean']
    fname = f"WeekPlan_{P['fy_clean']}_{label}.xlsx"
    logger.info(f"[aks-week-plan-export] DONE {int((time.time() - t0) * 1000)}ms "
                f"| {len(by_week)} weeks")
    return Response(
        content=buf.read(),
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{fname}"'})


# ── POST /week-plan-save ──────────────────────────────────────────────────────
@router.post('/week-plan-save')
def aks_week_plan_save(req: AksWeekPlanRequest):
    """Server-side compute + bulk load into AKS_GOLD.GLD_WEEK_PLAN_RESULT.

    Two deliberate deviations from the SQL Server original, both forced by the
    target schema and both matching what salePlan.js already expects:

      SESSION_ID  the original inserts NULL. GLD_WEEK_PLAN_RESULT.SESSION_ID is
                  NOT NULL, and the proxy's landed-row probe is
                  ``WHERE SESSION_ID = String(sessionId || '')`` — i.e. ''. So
                  '' it is, and a session_id from the body still wins if sent.

      SAVE LOG    the original does a bare INSERT with no SESSION_ID. On MSSQL
                  that succeeds exactly once (UQ_WEEK_PLAN_SAVE_LOG permits a
                  single NULL) and every later call throws into the non-fatal
                  handler. Here the same MERGE the session path uses updates the
                  one ''-keyed row instead, so the end state is identical — one
                  log row — without relying on a swallowed exception.
    """
    _require_sf_target(req.aks_target)
    t0 = time.time()
    P = _prep(req)
    fy_clean = P['fy_clean']
    plan_weeks = P['plan_weeks']
    rows = P['rows']
    saved_by = req.saved_by or 'system'
    session_id = req.session_id or ''
    weeks_csv = ','.join(str(w) for w in plan_weeks)
    saved_at = _datetime.now()

    params = _build_tuples(rows, fy_clean, P, extra_tail=(saved_by, session_id, saved_at))
    params, dropped, dup_keys = dedupe_by_key(
        params, [_IX_FY_WEEK, _IX_ST_CD, _IX_MAJ_CAT], 'GLD_WEEK_PLAN_RESULT')

    res = sfdb.write_rows(
        T_RESULT, RESULT_COLS, params,
        delete_where=f"FY = @fy AND FY_WEEK IN ({weeks_csv})",
        delete_params={'fy': fy_clean},
        warehouse=sfdb.COMPUTE_WH)
    total_saved = res['rows_loaded']
    duration_ms = int((time.time() - t0) * 1000)

    try:
        upsert_save_log(
            session_id=session_id, fy_clean=fy_clean, weeks_str=weeks_csv,
            row_count=total_saved, duration_ms=duration_ms, saved_by=saved_by,
            base_weeks=['', '', '', ''],
            algo_params_json=json.dumps({
                'st_cds': req.st_cds or [], 'maj_cats': req.maj_cats or [],
                'segs': req.segs or [], 'divs': req.divs or [],
                'sub_divs': req.sub_divs or []}),
            gen_start=None)
    except Exception as log_err:
        logger.warning(f'[aks-week-plan-save] save log failed (non-fatal): {log_err}')

    assertion = assert_unique(
        T_RESULT, ['SESSION_ID', 'FY_WEEK', 'ST_CD', 'MAJ_CAT'],
        f"FY = @fy AND FY_WEEK IN ({weeks_csv})", {'fy': fy_clean})

    logger.info(f'[aks-week-plan-save] {total_saved} rows in {duration_ms}ms by {saved_by} '
                f'target=snowflake')
    out = {'rows_saved': total_saved, 'duration_ms': duration_ms,
           'target': 'snowflake', 'table': T_RESULT, 'assertion': assertion}
    if dropped:
        out['duplicates_dropped'] = dropped
        out['duplicate_keys'] = [list(map(str, k)) for k in dup_keys]
    if not assertion['ok']:
        out['error'] = (
            f"{T_RESULT} failed its uniqueness assertion on "
            f"(SESSION_ID, FY_WEEK, ST_CD, MAJ_CAT): {assertion['duplicate_groups']} duplicate "
            f"groups. Snowflake does not enforce UNIQUE — this assertion IS the replacement "
            f"for UQ_WPR_SESSION_KEY. Treat as a FAILED save.")
    return out
