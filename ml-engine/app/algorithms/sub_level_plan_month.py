"""
Monthly Sub-Level Plan Algorithm (Transfer-In + Purchase Plan)

Faithful port of:
  - transfer_in_month.py  : compute_transfer_in_month   -> compute_transfer_in_month_sub
  - purchase_plan_month.py: compute_purchase_plan_month -> compute_purchase_plan_month_sub

Each main algorithm is re-run per SUB_VALUE (segment / size / mvgr / vendor) using
level-specific inputs:
  sale     = MTF_REV_SALE_QTY_{lvl}  (store sale x CONT_PCT, generated)
  display  = MTF_REV_DISP_QTY_{lvl}.REV_DISP_QTY (seasonal-capped, generated)
  st stock = MTF_SUB_ST_STK_{lvl}.STK_QTY
  dc stock = MTF_SUB_DC_STK_{lvl}.DC_STK_Q / GRT_STK_Q
Shared (reused at every sub-value): store cover-days, ACC_DENSITY, OP_DATE/STATUS/SSN,
RDC-level GRT contribution % and (sub-split) delivery-pending.

Since 2026-11-24 the formulas are not copied: the MAJ CAT engines are CALLED, with
the same Algo Config parameters; only the data dimension changes.
Output column sets mirror MTF_IN_PLAN / MTF_PP_PLAN plus LEVEL + SUB_VALUE.
"""
import calendar
from datetime import datetime, date
from ..utils.helpers import safe
from ..utils.ist import now_ist
from ..utils.mtf_window import months_between, slot_of_date


# Level -> monthly sub-level tables (mirrors transferInPlan.js LEVEL_CFG, monthly flavour)
LEVEL_CFG = {
    'MVGR': {'contTable': 'MTF_CONT_MVGR', 'stStkTable': 'MTF_SUB_ST_STK_MVGR', 'dcStkTable': 'MTF_SUB_DC_STK_MVGR',
             'saleTable': 'MTF_REV_SALE_QTY_MVGR', 'dispTable': 'MTF_REV_DISP_QTY_MVGR'},
    'SZ':   {'contTable': 'MTF_CONT_SZ',   'stStkTable': 'MTF_SUB_ST_STK_SZ',   'dcStkTable': 'MTF_SUB_DC_STK_SZ',
             'saleTable': 'MTF_REV_SALE_QTY_SZ',   'dispTable': 'MTF_REV_DISP_QTY_SZ'},
    'SEG':  {'contTable': 'MTF_CONT_SEG',  'stStkTable': 'MTF_SUB_ST_STK_SEG',  'dcStkTable': 'MTF_SUB_DC_STK_SEG',
             'saleTable': 'MTF_REV_SALE_QTY_SEG',  'dispTable': 'MTF_REV_DISP_QTY_SEG'},
    'VND':  {'contTable': 'MTF_CONT_VND',  'stStkTable': 'MTF_SUB_ST_STK_VND',  'dcStkTable': 'MTF_SUB_DC_STK_VND',
             'saleTable': 'MTF_REV_SALE_QTY_VND',  'dispTable': 'MTF_REV_DISP_QTY_VND'},
    'YRN':  {'contTable': 'MTF_CONT_YRN',  'stStkTable': 'MTF_SUB_ST_STK_YRN',  'dcStkTable': 'MTF_SUB_DC_STK_YRN',
             'saleTable': 'MTF_REV_SALE_QTY_YRN',  'dispTable': 'MTF_REV_DISP_QTY_YRN'},
    'FIT':  {'contTable': 'MTF_CONT_FIT',  'stStkTable': 'MTF_SUB_ST_STK_FIT',  'dcStkTable': 'MTF_SUB_DC_STK_FIT',
             'saleTable': 'MTF_REV_SALE_QTY_FIT',  'dispTable': 'MTF_REV_DISP_QTY_FIT'},
    'CLR':  {'contTable': 'MTF_CONT_CLR',  'stStkTable': 'MTF_SUB_ST_STK_CLR',  'dcStkTable': 'MTF_SUB_DC_STK_CLR',
             'saleTable': 'MTF_REV_SALE_QTY_CLR',  'dispTable': 'MTF_REV_DISP_QTY_CLR'},
    'WVE':  {'contTable': 'MTF_CONT_WVE',  'stStkTable': 'MTF_SUB_ST_STK_WVE',  'dcStkTable': 'MTF_SUB_DC_STK_WVE',
             'saleTable': 'MTF_REV_SALE_QTY_WVE',  'dispTable': 'MTF_REV_DISP_QTY_WVE'},
}

# TRF insert columns = LEVEL, SUB_VALUE + MTF_IN_PLAN algorithm columns (transfer_in_month.MTF_COLS)
MTF_COLS_SUB = [
    'LEVEL', 'SUB_VALUE',
    'ST_CD', 'ST_NM', 'RDC_CD', 'MAJ_CAT', 'SSN',
    'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
    'COVER_DAY',
    'BGT_DISP_CL_Q', 'BGT_DISP_OPT',
    'COVER_DAYS_CM1', 'COVER_DAYS_CM2',
    'COVER_SALE_QTY',
    'BGT_ST_CL_MBQ', 'BGT_DISP_OPT_MBQ',
    'OP_STK', 'NT_ACT_Q', 'NET_BGT_CF',
    'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q',
    'TRF_IN_STK_Q', 'TRF_IN_OPT_CNT', 'TRF_IN_OPT_MBQ',
    'DC_MBQ',
    'BGT_CL_STK', 'BGT_NT_ACT_Q', 'NET_ST_CL_STK_Q',
    'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
    'SUMMER_GRT_Q',
    'CREATED_AT', 'CREATED_BY',
]

# PP insert columns = LEVEL, SUB_VALUE + MTF_PP_PLAN algorithm columns (purchase_plan_month.MTF_PP_COLS)
MTF_PP_COLS_SUB = [
    'LEVEL', 'SUB_VALUE',
    'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN',
    'MONTH_ID', 'MN_ST_DT', 'MN_END_DT', 'CAL_YEAR', 'CAL_MONTH', 'MONTH_NM',
    'DC_STK_Q', 'GRT_STK_Q', 'S_GRT_STK_Q',
    'BIN_CAP_DC_TEAM', 'BIN_CAP',
    'BGT_DISP_CL_Q',
    'CM_SALE_Q', 'CM1_SALE_Q', 'CM2_SALE_Q', 'CM3_SALE_Q',
    'BGT_ST_OP_MBQ',
    'NET_ST_OP_STK_Q',
    'BGT_DC_OP_STK_Q', 'NT_ACT_Q', 'BGT_CF_STK_Q',
    'TTL_GRT_STK_Q', 'OP_GRT_STK_Q', 'NT_ACT_STK',
    'GRT_CONS_PCT', 'GRT_CONS_Q',
    'PP_NET_BGT_CF_STK_Q',
    'CM_TRF_OUT_Q', 'CM+1_TRF_OUT_Q', 'TTL_TRF_OUT_Q',
    'BGT_ST_CL_MBQ', 'NET_BGT_ST_CL_STK_Q',
    'NET_SSNL_CL_STK_Q',
    'BGT_DC_MBQ',
    'BGT_DC_CL_MBQ',
    'BGT_DC_CL_STK_Q', 'BGT_PUR_Q_INIT',
    'POS_PO_RAISED', 'NEG_PO_RAISED',
    'BGT_CO_CL_STK_Q',
    'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q',
    'ST_STK_EXCESS_Q', 'ST_STK_SHORT_Q',
    'CO_STK_EXCESS_Q', 'CO_STK_SHORT_Q',
    'SUMMER_GRT_Q',
    'DEL_PEND_Q', 'GRT_BIN_REQ',
    'CREATED_AT', 'CREATED_BY',
]


def _cal_to_fiscal(cal_month):
    """Calendar month (1=Jan..12=Dec) -> fiscal index (JUN=0, JUL=1, ..., MAY=11)."""
    return (cal_month - 6) % 12


def _month_to_fiscal(month_date):
    """A date/datetime -> fiscal slot index (JUN=0..MAY=11)."""
    if isinstance(month_date, datetime):
        month_date = month_date.date()
    if isinstance(month_date, date):
        return _cal_to_fiscal(month_date.month)
    return None


def _as_date(v):
    """date from a date / datetime (or None)."""
    if isinstance(v, datetime):
        return v.date()
    return v if isinstance(v, date) else None


def _win_slots():
    from ..utils.mtf_window import WINDOW_SLOTS
    return WINDOW_SLOTS


def build_sub_fiscal_map(records, value_col, window_start=None):
    """
    Long sub-level rows (ST_CD, MAJ_CAT, SUB_VALUE, MONTH_DATE, <value_col>) ->
    nested {ST_CD: {MAJ_CAT: {SUB_VALUE: [v0..v11]}}} where index = fiscal slot (JUN=0).
    Mirrors the wide CM_0..CM_11 semantics used by the main monthly algorithm.

    Kept for callers still reading the long compatibility VIEW; the generate outputs are stored
    wide now, so prefer build_sub_fiscal_map_wide - it reads ~12x fewer rows off the wire.
    """
    m = {}
    for row in records:
        st  = row.get('ST_CD')
        cat = row.get('MAJ_CAT')
        sub = str(row.get('SUB_VALUE') or '')
        if window_start:
            # AKS window: the dated month's own slot; outside the window is dropped.
            fi = slot_of_date(window_start, _as_date(row.get('MONTH_DATE')))
            if fi is None or not 0 <= fi < _win_slots():
                continue
            arr = m.setdefault(st, {}).setdefault(cat, {}).setdefault(sub, [0.0] * _win_slots())
            arr[fi] = safe(row.get(value_col))
            continue
        fi  = _month_to_fiscal(row.get('MONTH_DATE'))
        if fi is None:
            continue
        arr = m.setdefault(st, {}).setdefault(cat, {}).setdefault(sub, [0.0] * 12)
        arr[fi] = safe(row.get(value_col))
    return m


def build_sub_fiscal_map_wide(records, prefix, window_start=None):
    """
    WIDE sub-level rows (ST_CD, MAJ_CAT, SUB_VALUE, FIRST_MONTH_DATE, <prefix>0..<prefix>11) ->
    the same {ST_CD: {MAJ_CAT: {SUB_VALUE: [v0..v11]}}} shape, one row per key instead of twelve.

    Slot i of the stored row is the month FIRST_MONTH_DATE + i months, which is not necessarily
    fiscal slot i - the window is anchored wherever the contribution upload starts. Rotate by the
    anchor's own fiscal index so the output stays fiscal-indexed (JUN=0) exactly like the long
    builder, whatever the anchor month happens to be.

    `prefix` selects the measure group: 'M' = SALE_QTY / DISP_QTY, 'R' = REV_DISP_QTY.

    `window_start` (AKS): place slot i at FIRST_MONTH_DATE + i months counted from
    the calendar window's first month — dated, so a Jun-27 value can no longer
    land in a Jun-26 slot the way the year-blind mod-12 rotation put it.
    """
    m = {}
    if window_start:
        n = _win_slots()
        for row in records:
            first = slot_of_date(window_start, _as_date(row.get('FIRST_MONTH_DATE')))
            if first is None:
                continue
            st, cat = row.get('ST_CD'), row.get('MAJ_CAT')
            sub = str(row.get('SUB_VALUE') or '')
            arr = m.setdefault(st, {}).setdefault(cat, {}).setdefault(sub, [0.0] * n)
            for i in range(12):
                v = row.get(f'{prefix}{i}')
                if v is not None and 0 <= first + i < n:
                    arr[first + i] = safe(v)
        return m
    for row in records:
        st  = row.get('ST_CD')
        cat = row.get('MAJ_CAT')
        sub = str(row.get('SUB_VALUE') or '')
        base = _month_to_fiscal(row.get('FIRST_MONTH_DATE'))
        if base is None:
            continue
        arr = m.setdefault(st, {}).setdefault(cat, {}).setdefault(sub, [0.0] * 12)
        for i in range(12):
            v = row.get(f'{prefix}{i}')
            if v is not None:
                arr[(base + i) % 12] = safe(v)
    return m


# ════════════════════════════════════════════════════════════════════════════
#  SAME ENGINE AS MAJ CAT (2026-11-24)
# ════════════════════════════════════════════════════════════════════════════
# The sub-level plan used to carry its own copy of both algorithms, and the copy
# drifted: hard-coded SEP DC MBQ, NOT ACT 10% / 30%, GRT CONS % from the upload,
# no Season-End Excess, no ST TO DC GRT. It now CALLS the MAJ CAT engines
# (transfer_in_month.compute_transfer_in_month / purchase_plan_month.
# compute_purchase_plan_month) with the same Algo Config parameters
# (AKS_OPS.MTF_ALGO_PARAMS), one combo per sub-value. The maps are re-keyed from
# MAJ_CAT to (MAJ_CAT, SUB_VALUE) through combo['_KEY']; every rule still
# matches on the combo's real MAJ_CAT / SSN / SEG, so a Season-End Excess line
# for M_TEES_HS applies to every size / segment / ... of M_TEES_HS.


def _params(params):
    if params is not None:
        return params
    from ..algo_params import load_algo_params
    return load_algo_params()


def compute_transfer_in_month_sub(
    level,
    months,        # list of month dicts ordered by MONTH_ID
    combos,        # list of {ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN, SEG, ACC_DENSITY, OP_DATE, STATUS}
    sale_sub_map,  # {ST_CD: {MAJ_CAT: {SUB: [cm0..cm11]}}}
    disp_sub_map,  # {ST_CD: {MAJ_CAT: {SUB: [cm0..cm11]}}}  (REV_DISP_QTY)
    sub_stk_map,   # {ST_CD: {MAJ_CAT: {SUB: opening_qty}}}
    cover_map,     # {ST_CD: [cd0..cd11]}
    created_by,
    window_start=None,  # AKS: YYYYMM of slot 0 (utils/mtf_window). None = the June rule.
    full_cover=None,    # ignored since 2026-11-24 - the Cover Sale rule comes from params
    params=None,        # AKS_OPS.MTF_ALGO_PARAMS; None = load the saved set
):
    """Returns list of TRF row dicts (LEVEL, SUB_VALUE + MTF_IN_PLAN columns)."""
    from .transfer_in_month import compute_transfer_in_month

    def _rekey(m):
        return {st: {(cat, sub): v for cat, subs in cats.items() for sub, v in (subs or {}).items()}
                for st, cats in m.items()}

    sale2, disp2, stk2 = _rekey(sale_sub_map), _rekey(disp_sub_map), _rekey(sub_stk_map)

    def _sub_combos():
        for combo in combos:
            st, cat = combo['ST_CD'], combo['MAJ_CAT']
            subs = set()
            subs.update((sale_sub_map.get(st, {}).get(cat, {}) or {}).keys())
            subs.update((disp_sub_map.get(st, {}).get(cat, {}) or {}).keys())
            subs.update((sub_stk_map.get(st, {}).get(cat, {}) or {}).keys())
            for sub in subs:
                c = dict(combo)
                c['_KEY'] = (cat, sub)
                c['LEVEL'] = level
                c['SUB_VALUE'] = sub
                yield c

    return compute_transfer_in_month(
        months, _sub_combos(), sale2, disp2, stk2, cover_map, created_by,
        params=_params(params), window_start=window_start)


def build_trf_agg_sub(trf_rows):
    """
    Aggregate sub-level TRF rows -> {(RDC,CAT,SUB): {MONTH_ID: {trf,disp,mbq,net_cl,
    excess,short,net_op,dc_mbq,summer_grt}}}. Feeds the sub-level PP (parity with the
    MAJ CAT PP's SUMIFS over MTF_IN_PLAN).
    """
    agg = {}
    for r in trf_rows:
        key = (r.get('RDC_CD') or '', r['MAJ_CAT'], str(r['SUB_VALUE']))
        mid = r['MONTH_ID']
        slot = agg.setdefault(key, {}).setdefault(mid, {
            'trf': 0.0, 'disp': 0.0, 'mbq': 0.0, 'net_cl': 0.0,
            'excess': 0.0, 'short': 0.0, 'net_op': 0.0, 'dc_mbq': 0.0, 'summer_grt': 0.0,
        })
        slot['trf']    += safe(r.get('TRF_IN_STK_Q'))
        slot['disp']   += safe(r.get('BGT_DISP_CL_Q'))
        slot['mbq']    += safe(r.get('BGT_ST_CL_MBQ'))
        slot['net_cl'] += safe(r.get('NET_ST_CL_STK_Q'))
        slot['excess'] += safe(r.get('ST_CL_EXCESS_Q'))
        slot['short']  += safe(r.get('ST_CL_SHORT_Q'))
        slot['net_op'] += safe(r.get('NET_BGT_CF'))
        slot['dc_mbq'] += safe(r.get('DC_MBQ'))
        slot['summer_grt'] += safe(r.get('SUMMER_GRT_Q'))
    return agg


def compute_purchase_plan_month_sub(
    level,
    months,            # list of month dicts ordered by MONTH_ID
    combos_sub,        # list of {RDC_CD, RDC_NM, MAJ_CAT, SSN, SEG, BIN_CAP, BIN_CAP_DC_TEAM, SUB_VALUE}
    trf_agg_map,       # {(RDC,CAT,SUB): {MONTH_ID: {...}}}  from build_trf_agg_sub
    next_month_id,     # MONTH_ID after endMonthId (for CM+1 lookups), or None
    sale_rdc_sub_map,  # {(RDC,CAT,SUB): [cm0..cm11]}  RDC-level sub sale
    dc_stk_sub_map,    # {(RDC,CAT,SUB): {dc, grt}}
    grt_map,           # unused (GRT CONS % = Algo Config table, blank = 35%); kept for callers
    del_pend_sub_map,  # {(RDC,CAT,SUB): [cm0..cm11]}  sub-split delivery-pending
    created_by,
    window_start=None,  # AKS: YYYYMM of slot 0 (utils/mtf_window). None = the June rule.
    params=None,        # AKS_OPS.MTF_ALGO_PARAMS; None = load the saved set
):
    """Returns list of PP row dicts (LEVEL, SUB_VALUE + MTF_PP_PLAN columns)."""
    from .purchase_plan_month import compute_purchase_plan_month

    def _rekey(m):
        out = {}
        for (rdc, cat, sub), v in m.items():
            out.setdefault(rdc, {})[(cat, str(sub))] = v
        return out

    combos = []
    for c in combos_sub:
        c2 = dict(c)
        sub = str(c['SUB_VALUE'])
        c2['_KEY'] = (c['MAJ_CAT'] or '', sub)
        c2['LEVEL'] = level
        c2['SUB_VALUE'] = sub
        combos.append(c2)

    return compute_purchase_plan_month(
        months, combos, _rekey(trf_agg_map), next_month_id,
        _rekey(sale_rdc_sub_map), _rekey(dc_stk_sub_map), None, _rekey(del_pend_sub_map),
        created_by, params=_params(params), window_start=window_start)
