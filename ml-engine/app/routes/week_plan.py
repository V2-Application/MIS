"""
Week Plan routes — Phase A (port of month_plan.py at FY_WEEK granularity)
  POST /compute/week-plan-agg    → streaming NDJSON
  POST /compute/week-plan-export → xlsx binary download (one sheet per week)
  POST /compute/week-plan-save   → compute + bulk insert to WEEK_PLAN_RESULT

Faithful port of month_plan.py with weekly data-shape substitutions:
  source dbo.AUTO_DISPLAY_PLAN_REF_DATA ; FY_MONTH->FY_WEEK ; ACT_GM_VAL->GM_VAL
  period key = int(FY_WEEK) directly (no calendar->ordinal conversion)
  W_DAYS = 7 constant (configurable via weekly_days / bgt_avg_div)
  STORE_WEEK_RXL has no LYSP_RXL -> NULL ; STORE_WEEK_DISP exposes only DISP_VALUE
  Export headers drop Month No/Month/Month-Year, add Week/Week Label; no DISP-VAL col.

The data-fetch SQL and the in-process compute (_compute_maps / _build_data_tuple) are
reused from week_plan_rows.py — single source of truth, zero algorithm drift.
"""
import json
import logging
import time
from decimal import Decimal
from io import BytesIO
from typing import Any, Dict, List, Optional

from fastapi import APIRouter
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from ..db import get_connection, load_week_ref_active_flags
from ..utils.plan_formulas import rev_lysp_qty_for_row
from .week_plan_rows import (
    W_DAYS, _ALL_FLAGS_ON, _make_ref_flags_fn,
    _parse_weeks, _norm_wk_entries, _norm_sql_b_entries, _norm_week_row,
    _fetch_week_ref_rows, _build_cap_base_maps, _build_min_rxl_map,
    _compute_maps, _build_data_tuple,
    _INSERT_RESULT, _DATA_COLS,
)

logger = logging.getLogger(__name__)
router = APIRouter()

# Name → position map into the _build_data_tuple result (matches _DATA_COLS order).
_COL_IDX = {name: i for i, name in enumerate(_DATA_COLS.split(','))}


# ── Request model ───────────────────────────────────────────────────────────────

class WkBaseEntry(BaseModel):
    fy: str
    weeks: List[Any]


class WeekPlanRequest(BaseModel):
    fy: str
    weeks: List[Any]
    b1_entries: Optional[List[WkBaseEntry]] = []
    b2_entries: Optional[List[WkBaseEntry]] = []
    b3_entries: Optional[List[WkBaseEntry]] = []
    b4_entries: Optional[List[WkBaseEntry]] = []
    st_cds:    Optional[List[str]] = []
    maj_cats:  Optional[List[str]] = []
    segs:      Optional[List[str]] = []
    divs:      Optional[List[str]] = []
    sub_divs:  Optional[List[str]] = []
    hide_no_history: Optional[bool] = False
    # export / save params
    cap_pct:             Optional[float] = 200
    min_lysp_pct:        Optional[float] = 80
    min_lysp_by_year_week_season: Optional[Dict] = {}
    min_lysp_default_pct: Optional[float] = None
    sale_q_cap_by_year_week_season: Optional[Dict] = {}
    sale_q_cap_default_pct: Optional[float] = None
    ref_pct:             Optional[Dict[str, Dict[str, Any]]] = {}
    weekly_days:         Optional[int]   = 7
    lakh_factor:         Optional[float] = 100000
    str_q_div:           Optional[float] = 120
    bgt_avg_div:         Optional[float] = 7
    bgt_special_stores:  Optional[List[str]] = ['HO25']
    bgt_special_divs:    Optional[List[str]] = ['KIDS']
    saved_by: Optional[str] = 'system'


# ── Shared fetch + compute setup ───────────────────────────────────────────────

def _prep(req: WeekPlanRequest):
    """Parse request, fetch ref rows from DB, build all the params + compute maps."""
    fy_clean   = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)

    b1e = _norm_wk_entries(req.b1_entries)
    b2e = _norm_wk_entries(req.b2_entries)
    b3e = _norm_wk_entries(req.b3_entries)
    b4e = _norm_wk_entries(req.b4_entries)

    m_lakh        = float(req.lakh_factor or 100000)
    m_str_q_div   = float(req.str_q_div or 120)
    m_days        = float(req.bgt_avg_div or req.weekly_days or W_DAYS)
    m_spec_stores = list(req.bgt_special_stores or ['HO25'])
    m_spec_divs   = list(req.bgt_special_divs   or ['KIDS'])
    min_lysp_fallback = float(
        req.min_lysp_default_pct if req.min_lysp_default_pct is not None
        else (req.min_lysp_pct or 80))
    min_lysp_yws_map = {int(yr): {int(w): dict(s) for w, s in wks.items()}
                        for yr, wks in (req.min_lysp_by_year_week_season or {}).items()}
    _fy_yr = int(fy_clean.split('-')[0]) if '-' in fy_clean else 0

    cap_yws_map, cap_fallback, base_yws_maps, base_fallbacks = _build_cap_base_maps(req)
    min_rxl_yws_map, min_rxl_fallback = _build_min_rxl_map(req)
    ref_flags_fn = _make_ref_flags_fn(load_week_ref_active_flags(req.fy))

    raw_rows = _fetch_week_ref_rows(
        fy_clean, plan_weeks,
        _norm_sql_b_entries(req.b1_entries),
        _norm_sql_b_entries(req.b2_entries),
        _norm_sql_b_entries(req.b3_entries),
        _norm_sql_b_entries(req.b4_entries),
        list(req.st_cds   or []), list(req.maj_cats or []),
        list(req.segs     or []), list(req.divs     or []),
        list(req.sub_divs or []),
    )
    rows = [_norm_week_row(r) for r in raw_rows]

    (helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
     m_y_map, m_bgt_map, m_store_bgt_val_sum,
     m_store_bgt_sale_avg_sum) = _compute_maps(
        rows, b1e, b2e, b3e, b4e, min_lysp_yws_map, min_lysp_fallback,
        m_lakh, m_spec_stores, m_spec_divs, m_days, fy_yr=_fy_yr,
        cap_yws_map=cap_yws_map, cap_fallback=cap_fallback,
        base_yws_maps=base_yws_maps, base_fallbacks=base_fallbacks, ref_flags_fn=ref_flags_fn,
        min_rxl_yws_map=min_rxl_yws_map, min_rxl_fallback=min_rxl_fallback)

    return dict(
        fy_clean=fy_clean, plan_weeks=plan_weeks,
        b1e=b1e, b2e=b2e, b3e=b3e, b4e=b4e,
        m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days,
        m_spec_stores=m_spec_stores, m_spec_divs=m_spec_divs,
        min_lysp_fallback=min_lysp_fallback, min_lysp_yws_map=min_lysp_yws_map,
        fy_yr=_fy_yr, ref_flags_fn=ref_flags_fn, rows=rows,
        helpers=helpers, m_plan_val=m_plan_val, m_avg_mix_val=m_avg_mix_val,
        m_store_avg_mix_sum=m_store_avg_mix_sum, m_bgt_map=m_bgt_map,
        m_store_bgt_val_sum=m_store_bgt_val_sum,
        m_store_bgt_sale_avg_sum=m_store_bgt_sale_avg_sum,
    )


# ── WEEK-PLAN-AGG — streaming NDJSON ──────────────────────────────────────────

@router.post('/week-plan-agg')
def week_plan_agg(req: WeekPlanRequest):
    """
    Stream the fetched ref rows as NDJSON (matches month-plan-agg).
    Per-row Week Ref Config gating blanks disabled bases so the grid matches the
    saved/exported plan.
    """
    fy_clean   = str(req.fy).replace("'", '')
    plan_weeks = _parse_weeks(req.weeks)
    b1e = _norm_sql_b_entries(req.b1_entries)
    b2e = _norm_sql_b_entries(req.b2_entries)
    b3e = _norm_sql_b_entries(req.b3_entries)
    b4e = _norm_sql_b_entries(req.b4_entries)
    has_base = bool(b1e or b2e or b3e or b4e)
    ref_active = load_week_ref_active_flags(req.fy)

    def generate():
        t0 = time.time()
        try:
            raw_rows = _fetch_week_ref_rows(
                fy_clean, plan_weeks, b1e, b2e, b3e, b4e,
                list(req.st_cds   or []), list(req.maj_cats or []),
                list(req.segs     or []), list(req.divs     or []),
                list(req.sub_divs or []),
            )
            yield json.dumps({'__meta': True}) + '\n'
            buf = ''
            FLUSH = 65536
            row_count = 0
            for r in raw_rows:
                row_count += 1
                # Align to the monthly row-key contract (FY_WEEK / WEEK_LABEL /
                # LYSP_SALE_* / REF_GRP_* / b{k}_act_gm) so the frontend explorer +
                # agg panel — cloned from the monthly pages — can read/group these rows.
                nr = _norm_week_row(r)
                d = {k: (v.isoformat() if hasattr(v, 'isoformat') else
                         float(v) if isinstance(v, Decimal) else v)
                     for k, v in nr.items()}
                # Blank disabled bases for this row's week so the grid matches saved output.
                if has_base and ref_active:
                    fl = ref_active.get(int(d.get('FY_WEEK') or d.get('week') or 0), _ALL_FLAGS_ON)
                    for k in (1, 2, 3, 4):
                        if not fl.get(f'b{k}', True):
                            for sfx in ('lysp_qty', 'lysp_val', 'lysp_gm', 'act_qty', 'act_val', 'act_gm'):
                                d[f'b{k}_{sfx}'] = None
                buf += json.dumps(d) + '\n'
                if len(buf) >= FLUSH:
                    yield buf
                    buf = ''
            if buf:
                yield buf
            logger.info(f'[week-plan-agg] {int((time.time()-t0)*1000)}ms rows={row_count}')
        except Exception as ex:
            logger.error(f'[week-plan-agg] ERROR: {ex}', exc_info=True)
            yield json.dumps({'__error': str(ex)}) + '\n'

    return StreamingResponse(generate(), media_type='application/x-ndjson; charset=utf-8')


# ── Export column model (mirrors month_plan_export_rows but weekly) ───────────

def _build_week_sheet(ws, week_rows, P, b_entries, b_labels, b_prefixes, min_lysp_pct):
    """Append header + data rows for a single week to worksheet ws."""
    helpers     = P['helpers']
    m_plan_val  = P['m_plan_val']
    m_avg_mix_val = P['m_avg_mix_val']
    m_store_avg_mix_sum = P['m_store_avg_mix_sum']
    m_bgt_map   = P['m_bgt_map']
    m_store_bgt_sale_avg_sum = P['m_store_bgt_sale_avg_sum']
    m_lakh      = P['m_lakh']
    m_str_q_div = P['m_str_q_div']
    m_days      = P['m_days']
    min_lysp_yws_map  = P['min_lysp_yws_map']
    min_lysp_fallback = P['min_lysp_fallback']
    fy_yr        = P['fy_yr']
    ref_flags_fn = P['ref_flags_fn']
    fy_clean     = P['fy_clean']

    def _to_cell(v):
        if v is None:
            return 0
        try:
            f = float(v)
            return 0 if not (f == f) else f
        except (TypeError, ValueError):
            return 0

    # Fixed base headers — Week / Week Label replace Month No/Month/Month-Year
    headers = [
        'Store Code', 'Store Name', 'Status', 'State', 'ST OP DATE',
        'Ref Grp New', 'Ref Grp Old', 'Segment', 'Division', 'Sub Division',
        'Category', 'Season', 'ASP', 'Week', 'Week Label',
    ]
    b_headers = []
    for be, bl in zip(b_entries, b_labels):
        if not be:
            continue
        b_headers += [
            f'{bl} LYSP Qty', f'{bl} LYSP Val', f'REV {bl} Act Qty',
            f'{bl} Act Qty', f'{bl} Act VAL', f'{bl} ACT GM_V',
            f'{bl} GR%', f'{bl} VAL GR%', f'{bl} Internal GR',
        ]
    sale_q_headers = [f'B{bi} Sale-Q' for bi, be in enumerate(b_entries, 1) if be]
    tail_headers = [
        'REV LYSP QTY-2', 'REV LYSP QTY-1', 'LYSP Qty', 'LYSP Value', 'LYSP GM',
        'STAT', 'BGT RXL', 'LYSP RXL', 'MIN RXL GR% QTY',
        f'Min LYSP Qty ({min_lysp_pct}%)', f'Min LYSP Val ({min_lysp_pct}%)',
    ] + sale_q_headers + [
        'Plan Qty', 'Plan Val', 'DISP-QTY',
        'BGT Sale Avg Qty', 'BGT Sale Avg Val',
        'Sale with Str Q', 'Sale with Str V',
        'INTIAL SALE_Q', 'INTIAL SALE_V',
        'Retail Final V', 'Retail Final Q',
        'WO STR Final V', 'WO STR Final Q',
        'With STR Final V', 'With STR Final Q',
        'AREA', 'PSF',
    ]
    ws.append(headers + b_headers + tail_headers)

    for r in week_rows:
        # _build_data_tuple returns values in _DATA_COLS order. We re-derive the
        # display row here to apply Excel rounding + skip the DISP-VAL column.
        wk = r.get('FY_WEEK')
        wk_int = int(wk or r.get('week') or 0)
        asp = r.get('asp') or 0
        key = f"{wk}|{r.get('ST_CD')}|{r.get('MAJ_CAT')}"
        flags = (ref_flags_fn(r) if ref_flags_fn else _ALL_FLAGS_ON) or _ALL_FLAGS_ON

        sod = r.get('st_op_date')
        if sod and hasattr(sod, 'strftime'):
            sod_str = sod.strftime('%d %b %Y')
        elif sod and isinstance(sod, str) and len(sod) >= 10:
            try:
                from datetime import date as _d
                sod_str = _d.fromisoformat(str(sod)[:10]).strftime('%d %b %Y')
            except Exception:
                sod_str = str(sod)
        else:
            sod_str = ''

        base_cells = [
            r.get('ST_CD'), r.get('ST_NM'), r.get('store_status'), r.get('state'), sod_str,
            r.get('REF_GRP_NEW'), r.get('REF_GRP_OLD'),
            r.get('seg'), r.get('div_cat'), r.get('sub_div'),
            r.get('MAJ_CAT'), r.get('ssn'), r.get('asp'),
            wk_int, f"WK-{str(wk_int).zfill(2)}",
        ]

        b_cells = []
        for bi, (be, bp) in enumerate(zip(b_entries, b_prefixes), 1):
            if not be:
                continue
            if not flags.get(f'b{bi}', True):
                b_cells += [None] * 9
            else:
                b_cells += [
                    _to_cell(r.get(f'{bp}_lysp_qty')),
                    _to_cell(r.get(f'{bp}_lysp_val')),
                    round((helpers['rev_bx_act_qty_for_row'](r, bi) or 0) * 10) / 10,
                    _to_cell(r.get(f'{bp}_act_qty')),
                    _to_cell(r.get(f'{bp}_act_val')),
                    _to_cell(r.get(f'{bp}_act_gm')),
                    _to_cell(helpers['gr_qty_for_row'](r, bi)),
                    _to_cell(helpers['gr_val_display_for_row'](r, bi)),
                    _to_cell(helpers['internal_gr_for_row'](r, bi)),
                ]

        rev2 = helpers['rev_lysp_qty2_for_row'](r)
        ssn = r.get('SSN') or r.get('ssn') or ''
        row_lysp_pct = min_lysp_yws_map.get(fy_yr, {}).get(wk_int, {}).get(ssn, min_lysp_fallback)

        sale_q_cells = []
        for bi, be in enumerate(b_entries, 1):
            if not be:
                continue
            sale_q_cells.append(None if not flags.get(f'b{bi}', True)
                                else _to_cell(helpers['sale_q_for_row'](r, bi)))

        tail1 = [
            round(rev2 * 10) / 10,
            round((rev_lysp_qty_for_row(r) or 0) * 10) / 10,
            _to_cell(r.get('LYSP_SALE_Q')),
            _to_cell(r.get('LYSP_SALE_V')),
            _to_cell(r.get('LYSP_GM_VAL')),
            r.get('stat'),
            _to_cell(r.get('rxl_value')),
            _to_cell(r.get('lysp_rxl_value')),
            (round((helpers['min_rxl_gr_qty_for_row'](r) or 0) * 10) / 10
             if flags.get('min_rxl', True) else None),
            (rev2 * (row_lysp_pct / 100)) if flags.get('min_lysp', True) else None,
            (rev2 * (row_lysp_pct / 100) * asp) if (flags.get('min_lysp', True) and asp) else None,
        ]

        # Re-use the canonical tuple compute for the derived finals. Index by
        # column NAME (robust to any column-order change in _DATA_COLS).
        t = _build_data_tuple(
            r, fy_clean, P['b1e'], P['b2e'], P['b3e'], P['b4e'],
            min_lysp_yws_map, min_lysp_fallback, m_lakh, m_str_q_div, m_days,
            helpers, m_plan_val, m_avg_mix_val, m_store_avg_mix_sum,
            m_bgt_map, P['m_store_bgt_val_sum'], m_store_bgt_sale_avg_sum,
            fy_yr=fy_yr, ref_flags_fn=ref_flags_fn)
        def _col(name):  return t[_COL_IDX[name]]
        def _r1(v):  return round((v or 0) * 10) / 10
        plan_qty = _col('PLAN_QTY') or 0
        plan_val = _col('PLAN_VAL')
        bgt_sale_avg_val = _col('BGT_SALE_AVG_VAL')
        intial_sale_v = _col('INTIAL_SALE_V')
        tail2 = [
            _r1(plan_qty),
            round(plan_val) if (plan_val is not None and asp) else None,
            _to_cell(r.get('disp_value')),                          # DISP-QTY (weekly: only DISP_VALUE)
            _r1(_col('BGT_SALE_AVG_QTY')),                          # BGT Sale Avg Qty
            round(bgt_sale_avg_val) if (bgt_sale_avg_val is not None and asp) else None,  # BGT Sale Avg Val
            _r1(_col('SALE_WITH_STR_Q')),                          # Sale with Str Q
            _r1(_col('SALE_WITH_STR_V')),                          # Sale with Str V
            _r1(_col('INTIAL_SALE_Q')),                            # INTIAL SALE_Q
            round(intial_sale_v) if (intial_sale_v is not None and asp) else None,  # INTIAL SALE_V
            _r1(_col('RETAIL_FINAL_V')),                           # Retail Final V
            _r1(_col('RETAIL_FINAL_Q')),                           # Retail Final Q
            _r1(_col('WO_STR_FINAL_V')),                           # WO STR Final V
            _r1(_col('WO_STR_FINAL_Q')),                           # WO STR Final Q
            _r1(_col('WITH_STR_FINAL_V')),                         # With STR Final V
            _r1(_col('WITH_STR_FINAL_Q')),                         # With STR Final Q
            _to_cell(_col('AREA')),                                # AREA
            _to_cell(_col('PSF')),                                 # PSF
        ]

        ws.append(base_cells + b_cells + tail1 + sale_q_cells + tail2)


@router.post('/week-plan-export')
def week_plan_export(req: WeekPlanRequest):
    """Export xlsx — one sheet per week. Faithful port of month_plan_export."""
    import openpyxl

    P = _prep(req)
    rows = P['rows']
    min_lysp_pct = P['min_lysp_fallback']
    b_entries  = [P['b1e'], P['b2e'], P['b3e'], P['b4e']]
    b_labels   = ['B1', 'B2', 'B3', 'B4']
    b_prefixes = ['b1', 'b2', 'b3', 'b4']

    t0 = time.time()
    wb = openpyxl.Workbook(write_only=True)

    # Group rows by week
    by_week: Dict[int, List[Dict]] = {}
    for r in rows:
        wk = int(r.get('FY_WEEK') or r.get('week') or 0)
        by_week.setdefault(wk, []).append(r)

    for wk in sorted(by_week.keys()):
        title = f"WK-{str(wk).zfill(2)}"
        ws = wb.create_sheet(title=title[:31])
        _build_week_sheet(ws, by_week[wk], P, b_entries, b_labels, b_prefixes, min_lysp_pct)
        logger.info(f'[week-plan-export] {title} sheet: {len(by_week[wk])} rows')

    if not by_week:
        wb.create_sheet(title='Week Plan')

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    label = f"W{P['plan_weeks'][0]}" if len(P['plan_weeks']) == 1 else P['fy_clean']
    fname = f"WeekPlan_{P['fy_clean']}_{label}.xlsx"
    logger.info(f"[week-plan-export] DONE {int((time.time()-t0)*1000)}ms | {len(by_week)} weeks")
    return Response(
        content=buf.read(),
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'Content-Disposition': f'attachment; filename="{fname}"'},
    )


# ── WEEK-PLAN-SAVE — compute + bulk insert ────────────────────────────────────

@router.post('/week-plan-save')
def week_plan_save(req: WeekPlanRequest):
    """
    Server-side compute (fetch ref rows from DB) + bulk insert to WEEK_PLAN_RESULT.
    Faithful port of month_plan_save at FY_WEEK granularity.
    """
    t0 = time.time()
    P = _prep(req)
    fy_clean    = P['fy_clean']
    plan_weeks  = P['plan_weeks']
    rows        = P['rows']
    saved_by    = req.saved_by or 'system'
    weeks_csv   = ','.join(str(w) for w in plan_weeks)

    conn = get_connection()
    cursor = conn.cursor()
    try:
        cursor.fast_executemany = True
        cursor.execute(
            f"DELETE FROM dbo.WEEK_PLAN_RESULT WHERE FY=? AND FY_WEEK IN ({weeks_csv})",
            (fy_clean,))
        conn.commit()

        total_saved = 0
        BATCH = 500
        params = []
        for r in rows:
            data = _build_data_tuple(
                r, fy_clean, P['b1e'], P['b2e'], P['b3e'], P['b4e'],
                P['min_lysp_yws_map'], P['min_lysp_fallback'],
                P['m_lakh'], P['m_str_q_div'], P['m_days'],
                P['helpers'], P['m_plan_val'], P['m_avg_mix_val'], P['m_store_avg_mix_sum'],
                P['m_bgt_map'], P['m_store_bgt_val_sum'], P['m_store_bgt_sale_avg_sum'],
                fy_yr=P['fy_yr'], ref_flags_fn=P['ref_flags_fn'])
            params.append(data + (saved_by, None))
        for i in range(0, len(params), BATCH):
            cursor.executemany(_INSERT_RESULT, params[i:i + BATCH])
            conn.commit()
        total_saved = len(params)

        duration_ms = int((time.time() - t0) * 1000)
        try:
            cursor.execute(
                """INSERT INTO dbo.WEEK_PLAN_SAVE_LOG
                   (FY, WEEKS, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (fy_clean, weeks_csv,
                 json.dumps({'st_cds': req.st_cds or [], 'maj_cats': req.maj_cats or [],
                             'segs': req.segs or [], 'divs': req.divs or [],
                             'sub_divs': req.sub_divs or []}),
                 total_saved, duration_ms, saved_by))
            conn.commit()
        except Exception as log_err:
            logger.warning(f'[week-plan-save] save log failed (non-fatal): {log_err}')
            try:
                conn.rollback()
            except Exception:
                pass

        logger.info(f'[week-plan-save] {total_saved} rows in {duration_ms}ms by {saved_by}')
        return {'rows_saved': total_saved, 'duration_ms': duration_ms}
    except Exception as ex:
        logger.error(f'[week-plan-save] ERROR: {ex}', exc_info=True)
        raise
    finally:
        try: cursor.close()
        except Exception: pass
        try: conn.close()
        except Exception: pass
