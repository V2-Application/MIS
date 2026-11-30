"""
Monthly Purchase Plan Algorithm
Based on algorithm sheet: DC PUR ALGO.xlsx — Sheet "PURCHASE"

Column order follows the algorithm file exactly.
Runs after MTF_IN_PLAN is populated.
Aggregated store-level values (BGT_DISP_CL_Q, BGT_ST_CL_MBQ, NET_ST_CL_STK_Q,
ST_CL_EXCESS_Q, ST_CL_SHORT_Q, NET_BGT_CF) are passed in via trf_agg_map keyed by MONTH_ID.

DC_STK_Q and GRT_STK_Q: always read from MTF_DC_STOCK upload (no chaining).

Key formulas (DC PUR ALGO.xlsx — PURCHASE sheet):
  NT_ACT_STK       = TTL_GRT_STK_Q × (10% if SSN∈{S,OC,A} else 30%)
  NET_BGT_CF       = BGT_CF_STK_Q + GRT_CONS_Q + DEL_PEND_Q
  BGT_DC_CL_MBQ   = MIN(CM+1_TRF_OUT_Q, BGT_DC_MBQ)             (new col 25)
  BGT_PUR_INIT     = MAX(TTL_TRF + BGT_DC_CL_MBQ − NET_BGT_CF, 0)
  POS_PO           = MAX(BGT_PUR_INIT, 0)
  DC_CL_STK        = MAX(NET_BGT_CF + POS_PO − TTL_TRF, 0)
  BGT_CO_CL_STK_Q  = NET_ST_CL + NET_SSNL_CL + DC_CL_STK         (new col 30)
  CO_STK_EXCESS_Q  = ST_EXCESS + DC_EXCESS                        (new col 35)
  CO_STK_SHORT_Q   = ST_SHORT  + DC_SHORT                         (new col 36)
"""
from ..utils.helpers import safe
from ..utils.ist import now_ist
from ..utils.mtf_window import months_between
from .transfer_in_month import excess_rules


# Convert calendar month (1=Jan..12=Dec) to fiscal index (JUN=0, JUL=1, ..., MAY=11)
def _cal_to_fiscal(cal_month):
    return (cal_month - 6) % 12


# ---- Tunable constants -----------------------------------------------------
# The Purchase Plan half of AKS_OPS.MTF_ALGO_PARAMS, edited on the Algo Config
# page. Same contract as transfer_in_month.TRF_DEFAULTS: the values below ARE
# the shipped behaviour, so an empty parameter table changes nothing.
PP_DEFAULTS = {
    # Non-active GRT stock: TTL_GRT_STK x (in-season % if SSN in the list else off)
    # 2026-11-23: default 0% (was 10% / 30%). Per-season % is typed in the
    # Algo Config season table (grt_nt_act_pct_by_ssn).
    'grt_nt_act_in_pct':   0.0,
    'grt_nt_act_off_pct':  0.0,
    'grt_nt_act_ssns':     ['S', 'OC', 'A'],
    # Per-season % (2026-11-23), {SSN: percent}. Wins over in/off % for the
    # seasons it names; {} = the rule above for every season.
    'grt_nt_act_pct_by_ssn': {},
    # GRT consumption caps
    # GRT CONS % for a blank cell of the Algo Config grid (2026-11-24: flat 35%,
    # replacing the SLV_MTF_GRT_CONTRIBUTION upload).
    'grt_cons_pct_default': 0.35,
    'grt_trf_out_pct':     0.30,   # cap on TTL_TRF_OUT_Q, all seasons
    'grt_trf_out_pct_w':   0.30,   # ...for SSN in grt_winter_ssns. The sheet writes
                                   # IF(SSN in {W,PW}, 30%, 30%) - the same number
                                   # twice - so the branch is kept and exposed
                                   # rather than collapsed, because the fact that
                                   # someone MEANT these to differ is the point.
    'grt_winter_ssns':     ['W', 'PW'],
    # Month x season overrides (2026-11-23), {"YYYYMM": {SSN: percent}}, typed
    # in the Algo Config "GRT CONS% & CAP" grid. A blank cell keeps the source
    # above: GRT CONS % from the SLV_MTF_GRT_CONTRIBUTION upload, the cap from
    # grt_trf_out_pct(_w). {} = exactly the old behaviour.
    'grt_cons_pct_by_month': {},
    'grt_trf_cap_by_month':  {},
    # Defaults for a category missing from MTF_BIN_CAPACITY
    'bin_cap_default':     1.0,
}


def pct_by_month_ssn(params, key):
    """{MONTH_ID int: {SSN: fraction}} from {"YYYYMM": {SSN: percent}}.
    Bad entries are skipped, never raised."""
    raw = (params or {}).get(key)
    out = {}
    if isinstance(raw, dict):
        for mk, row in raw.items():
            try:
                mid = int(mk)
            except (TypeError, ValueError):
                continue
            if isinstance(row, dict):
                sub = {}
                for k, v in row.items():
                    if v is None or v == '':
                        continue
                    try:
                        sub[str(k).strip().upper()] = float(v) / 100.0
                    except (TypeError, ValueError):
                        continue
                if sub:
                    out[mid] = sub
    return out


def pct_by_ssn(params, key):
    """{SSN: fraction} from a {SSN: percent} parameter (10 -> 0.10).

    A per-season override typed on the Algo Config table. A season missing
    from the map keeps the in/off-season rule, so an empty map is exactly the
    shipped behaviour. Bad entries are skipped, never raised.
    """
    raw = (params or {}).get(key)
    out = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if v is None or v == '':
                continue
            try:
                out[str(k).strip().upper()] = float(v) / 100.0
            except (TypeError, ValueError):
                continue
    return out


def _p(params, key):
    """One parameter, falling back to the shipped default.

    Mirrors transfer_in_month._p: None/'' mean "not set", and an unparseable
    value falls back rather than raising - a bad parameter must not be able to
    kill a run.
    """
    if params:
        v = params.get(key)
        if v is not None and v != '':
            d = PP_DEFAULTS[key]
            try:
                if isinstance(d, bool):
                    if isinstance(v, bool):
                        return v
                    return str(v).strip().lower() in ('1', 'true', 'yes', 'on')
                if isinstance(d, float):
                    return float(v)
                if isinstance(d, int):
                    return int(v)
                if isinstance(d, list):
                    if isinstance(v, (list, tuple)):
                        return [str(x).strip().upper() for x in v if str(x).strip()]
                    return [x.strip().upper() for x in str(v).split(',') if x.strip()]
                return v
            except (TypeError, ValueError):
                pass
    return PP_DEFAULTS[key]


def compute_purchase_plan_month(
    months,           # list of month dicts ordered by MONTH_ID
    combos,           # list of {RDC_CD, RDC_NM, MAJ_CAT, SSN, BIN_CAP, BIN_CAP_DC_TEAM}
    trf_agg_map,      # {RDC_CD: {MAJ_CAT: {MONTH_ID: {trf,disp,mbq,net_cl,excess,short,net_op}}}}
    next_month_id,    # MONTH_ID immediately after endMonthId (for JAN_TRF_OUT_Q), or None
    sale_rdc_map,     # {RDC_CD: {MAJ_CAT: [cm0, …, cm11]}}  — RDC-level sale (sum of stores)
    dc_stk_map,       # {RDC_NM or RDC_CD: {MAJ_CAT: {dc, grt}}}
    grt_map,          # unused since 2026-11-24 (GRT CONS % = Algo Config table, blank = 35%); kept for callers
    del_pend_map,     # {RDC_CD: {MAJ_CAT: [cm0, …, cm11]}}
    created_by,
    params=None,      # AKS_OPS.MTF_ALGO_PARAMS — None/{} = the shipped defaults
    window_start=None,  # AKS: YYYYMM of slot 0 (utils/mtf_window). None = the June rule.
):
    """
    Returns list of row dicts (one per RDC × category × month).
    Column names match MTF_PP_PLAN table exactly per DC PUR ALGO.xlsx PURCHASE sheet.
    """
    results = []
    created_at = now_ist()

    # Resolved once per run, not per row — see transfer_in_month for why.
    P_NT_IN      = _p(params, 'grt_nt_act_in_pct')
    P_NT_OFF     = _p(params, 'grt_nt_act_off_pct')
    P_NT_SSNS    = set(_p(params, 'grt_nt_act_ssns'))
    P_NT_PCT     = pct_by_ssn(params, 'grt_nt_act_pct_by_ssn')
    P_TRF_PCT    = _p(params, 'grt_trf_out_pct')
    P_TRF_PCT_W  = _p(params, 'grt_trf_out_pct_w')
    P_WINTER     = set(_p(params, 'grt_winter_ssns'))
    P_BIN_CAP    = _p(params, 'bin_cap_default')
    P_CONS_GRID  = pct_by_month_ssn(params, 'grt_cons_pct_by_month')
    P_CONS_DEF   = _p(params, 'grt_cons_pct_default')   # blank cell = flat 35%
    P_CAP_GRID   = pct_by_month_ssn(params, 'grt_trf_cap_by_month')
    # Season-End Excess lines (Transfer In config): which month the stock a line
    # returned (ST TO DC GRT) starts being used here. [(ret, segs, cats, ssns, use)]
    P_XS_RULES   = excess_rules(params)

    month_ids = [m['MONTH_ID'] for m in months]
    # Extended list includes next_month_id for JAN_TRF_OUT_Q lookup
    all_month_ids = month_ids + ([next_month_id] if next_month_id else [])

    # Fiscal offset of first planning month
    first_fiscal = _cal_to_fiscal(months[0]['CAL_MONTH']) if months else 0
    # AKS window (utils/mtf_window): slot 0 = the calendar's first month, no wrap.
    if window_start:
        first_fiscal = months_between(window_start, months[0]['MONTH_ID']) if months else 0

    for combo in combos:
        RDC_CD     = combo['RDC_CD'] or ''
        RDC_NM     = combo.get('RDC_NM') or ''
        MAJ_CAT    = combo['MAJ_CAT'] or ''
        SSN        = (combo.get('SSN') or 'OC').upper()
        BIN_CAP    = safe(combo.get('BIN_CAP'), P_BIN_CAP) or P_BIN_CAP
        BIN_CAP_DC = safe(combo.get('BIN_CAP_DC_TEAM'), P_BIN_CAP) or P_BIN_CAP

        # MTF_DC_STOCK.RDC_CD may contain the RDC name ('FRKH') instead of code ('DH24')
        # — try code first, fall back to name
        # Map key: MAJ_CAT on the MAJ CAT plan; (MAJ_CAT, SUB_VALUE) when the
        # sub-level plan runs this same engine. Rules still match on MAJ_CAT/SSN/SEG.
        KEY = combo.get('_KEY', MAJ_CAT)
        SUB = combo.get('SUB_VALUE')          # None on the MAJ CAT plan
        _dc_entry = dc_stk_map.get(RDC_CD) or dc_stk_map.get(RDC_NM) or {}
        open_dc  = safe(_dc_entry.get(KEY, {}).get('dc', 0))
        open_grt = safe(_dc_entry.get(KEY, {}).get('grt', 0))

        sale_arr     = sale_rdc_map.get(RDC_CD, {}).get(KEY, [0.0] * 12)
        del_pend_arr = del_pend_map.get(RDC_CD, {}).get(KEY, [0.0] * 12)


        def get_rdc_sale(offset, base_mi):
            # sale_arr is fiscal-indexed (CM_0=JUN); offset from the ABSOLUTE fiscal slot,
            # not the run-relative counter. (first_fiscal=0 for June-start → unchanged.)
            idx = first_fiscal + base_mi + offset
            return safe(sale_arr[idx]) if 0 <= idx < len(sale_arr) else 0.0

        # ST TO DC GRT bottom-up: sum of store SUMMER_GRT_Q for this RDC x MAJ_CAT,
        # per return month. Each month's qty ARRIVES (joins TTL_GRT_STK_Q and
        # OP_GRT_STK_Q) in the first later plan month whose calendar month is
        # the matching line's "use" month; no use month = the next month.
        # Arriving after the window = never used in this plan.
        SEG_U = str(combo.get('SEG') or '').strip().upper()
        CAT_U = MAJ_CAT.strip().upper()
        use_by_ret = {}
        for _ret, _segs, _cats, _ssns, _use in P_XS_RULES:
            if ((not _segs or SEG_U in _segs) and (not _cats or CAT_U in _cats)
                    and (not _ssns or SSN in _ssns)):
                use_by_ret.setdefault(_ret, _use)
        _cat_trf = trf_agg_map.get(RDC_CD, {}).get(KEY, {})
        grt_arrive = [0.0] * len(months)
        for _i, _m in enumerate(months):
            _q = safe(_cat_trf.get(_m['MONTH_ID'], {}).get('summer_grt', 0))
            if _q <= 0:
                continue
            _use = use_by_ret.get(_m['CAL_MONTH'])
            for _j in range(_i + 1, len(months)):
                if _use is None or months[_j]['CAL_MONTH'] == _use:
                    grt_arrive[_j] += _q
                    break

        prev_dc_cl_stk  = None  # BGT_DC_CL_STK_Q chain: CM+1 BGT_DC_OP_STK_Q = CM BGT_DC_CL_STK_Q
        prev_ssnl_cl_stk = None  # NET_SSNL_CL_STK_Q chain: CM+1 OP_GRT_STK_Q = CM NET_SSNL_CL_STK_Q
        prev_st_cl_mbq = None  # BGT_ST_CL_MBQ chain: CM+1 BGT_ST_OP_MBQ = CM BGT_ST_CL_MBQ
        summer_grt_in = 0.0    # sum of ST TO DC GRT that has ARRIVED up to and including this month
        prev_ttl_grt = 0.0     # TTL_GRT_STK_Q chain: CM+1 TTL = CM TTL + arrivals

        for mi, month in enumerate(months):
            MONTH_ID  = month['MONTH_ID']
            CAL_YEAR  = month['CAL_YEAR']
            CAL_MONTH = month['CAL_MONTH']
            MONTH_NM  = month.get('MONTH_NM', '')
            MN_ST_DT  = month.get('MN_ST_DT')
            MN_END_DT = month.get('MN_END_DT')

            fiscal_mi = (first_fiscal + mi) if window_start else (first_fiscal + mi) % 12

            # Helper: get aggregated value from trf_agg_map for this RDC × CAT
            def get_trf_val(offset, field='trf', _mi=mi, _rdc=RDC_CD, _cat=KEY):
                idx = _mi + offset
                if 0 <= idx < len(all_month_ids):
                    mid = all_month_ids[idx]
                    return safe(trf_agg_map.get(_rdc, {}).get(_cat, {}).get(mid, {}).get(field, 0))
                return 0.0

            # ── Algorithm (DC PUR ALGO.xlsx — PURCHASE sheet) ──────────

            # Col 1-2: DC and GRT opening stock (always from MTF_DC_STOCK, no chaining)
            DC_STK  = open_dc
            GRT_STK = open_grt

            # Col 3: BGT-DISP-CL-Q (SUMIFS from MTF_IN_PLAN by RDC × MAJ_CAT)
            BGT_DISP_CL_Q = get_trf_val(0, 'disp')

            # Col 4-7: RDC-level sale plan (CM=JUN, CM+1=JUL, CM+2=AUG, CM+3=SEP)
            CM_SALE_Q  = get_rdc_sale(0, mi)
            CM1_SALE_Q = get_rdc_sale(1, mi)
            CM2_SALE_Q = get_rdc_sale(2, mi)
            CM3_SALE_Q = get_rdc_sale(3, mi)

            # Col 8: BGT-ST-OP-MBQ — CM: 0; CM+1 onwards: chained from prev month's BGT_ST_CL_MBQ
            BGT_ST_OP_MBQ = prev_st_cl_mbq if (mi > 0 and prev_st_cl_mbq is not None) else 0.0

            # Col 9: NET-ST-OP-STK-Q — sum of store-level NET_BGT_CF from MTF_IN_PLAN
            NET_ST_OP_STK_Q = get_trf_val(0, 'net_op')

            # Col 10: BGT-DC-OP-STK-Q — CM: from upload; CM+1 onwards: chained from prev BGT_DC_CL_STK_Q
            BGT_DC_OP_STK_Q = prev_dc_cl_stk if (mi > 0 and prev_dc_cl_stk is not None) else max(DC_STK, 0.0)

            # NT-ACT-Q at DC level = 0 (non-active DC stock not modelled)
            NT_ACT_Q = 0.0

            # Col 11: BGT-CF-STK-Q = MAX(BGT_DC_OP_STK_Q − NT_ACT_Q, 0)
            BGT_CF_STK_Q = max(BGT_DC_OP_STK_Q - NT_ACT_Q, 0.0)

            # Col 12: TTL-GRT-STK (chained, 2026-11-24)
            #   first month  = GRT_STK_Q (upload)
            #   later months = prev month TTL_GRT_STK_Q + ST TO DC GRT arriving
            #                  this month (its Season-End Excess "use" month)
            summer_grt_in += grt_arrive[mi]     # returned stock whose use month is now
            TTL_GRT_STK_Q = (prev_ttl_grt + grt_arrive[mi]) if mi > 0 else GRT_STK
            prev_ttl_grt = TTL_GRT_STK_Q

            # Col 13: OP-GRT-STK — CM: from upload; CM+1 onwards: chained from prev NET_SSNL_CL_STK_Q
            #   + the SUMMER GRT QTY that arrived last month (Dec's lands in Jan). Added
            #   ONCE, in the month after it; the chain carries it on from there.
            OP_GRT_STK_Q = (prev_ssnl_cl_stk + grt_arrive[mi]) if (mi > 0 and prev_ssnl_cl_stk is not None) \
                else TTL_GRT_STK_Q

            # Col 14: NT-ACT-STK = TTL_GRT_STK_Q × (10% if SSN∈{S,OC,A} else 30%)
            NT_ACT_STK = TTL_GRT_STK_Q * (P_NT_PCT[SSN] if SSN in P_NT_PCT
                                          else (P_NT_IN if SSN in P_NT_SSNS else P_NT_OFF))

            # Col 15: GRT-CONS%
            #   (2026-11-24) Algo Config "GRT CONS% & CAP" table cell for this
            #   month x season; blank cell = flat grt_cons_pct_default (35%).
            #   The SLV_MTF_GRT_CONTRIBUTION upload is no longer read here.
            _cons_ov = P_CONS_GRID.get(int(MONTH_ID), {}).get(SSN)
            GRT_CONS_PCT = _cons_ov if _cons_ov is not None else P_CONS_DEF

            # Col 18-20: TRF-OUT quantities (CM = current month, CM+1 = next, TTL = CM only)
            CM_TRF_OUT_Q    = get_trf_val(0, 'trf')
            cm_p1_trf_out_q = get_trf_val(1, 'trf')
            TTL_TRF_OUT_Q   = CM_TRF_OUT_Q

            # DEL-PEND-Q — del_pend_arr is fiscal-indexed (CM_0=JUN), so use fiscal_mi
            # (fiscal-month slot). Feeds BGT_PUR_INIT / POS_PO / NEG_PO below.
            DEL_PEND_Q = safe(del_pend_arr[fiscal_mi] if fiscal_mi < len(del_pend_arr) else 0)

            # Col 24: BGT-DC-MBQ — SUM(DC_MBQ) from MTF_IN_PLAN for this RDC × Category × Month
            BGT_DC_MBQ = get_trf_val(0, 'dc_mbq')

            # Col 25: BGT-DC-CL-MBQ = MIN(CM+1-TRF-OUT-Q, BGT-DC-MBQ)
            BGT_DC_CL_MBQ = min(cm_p1_trf_out_q, BGT_DC_MBQ)

            # Col 16: GRT-CONS-Q — the SAME formula for every month of the run (CM and CM+1 onwards):
            #   MIN(TTL_TRF×pct, OP_GRT_STK, MAX(TTL_GRT_STK − NT_ACT_STK, 0) × GRT_CONS%)
            #   (2026-11-20, per business: the old CM "need gap" term and the CM+1
            #    half-transfer term / NT_ACT netting of OP_GRT_STK are dropped.)
            #   TRF-OUT cap %: IF(SSN∈{W,PW}, 30%, 30%) → 30% either way (kept explicit per formula)
            trf_out_pct = P_TRF_PCT_W if SSN in P_WINTER else P_TRF_PCT
            _cap_ov = P_CAP_GRID.get(int(MONTH_ID), {}).get(SSN)
            if _cap_ov is not None:
                trf_out_pct = _cap_ov            # Algo Config grid wins over the flat cap
            GRT_CONS_Q = min(
                TTL_TRF_OUT_Q * trf_out_pct,
                OP_GRT_STK_Q,
                max(TTL_GRT_STK_Q - NT_ACT_STK, 0.0) * GRT_CONS_PCT,
            )

            # Col 17: NET-BGT-CF-STK-Q = BGT-CF-STK-Q + GRT-CONS-Q + DEL_PEND_Q
            PP_NET_BGT_CF = BGT_CF_STK_Q + GRT_CONS_Q + DEL_PEND_Q

            # Col 23: NET-SSNL-CL-STK-Q = MAX(OP-GRT-STK − GRT-CONS-Q, 0)
            NET_SSNL_CL_STK_Q = max(OP_GRT_STK_Q - GRT_CONS_Q, 0.0)

            # Col 21-22: aggregated store-level closing values from MTF_IN_PLAN
            BGT_ST_CL_MBQ       = get_trf_val(0, 'mbq')
            NET_BGT_ST_CL_STK_Q = get_trf_val(0, 'net_cl')

            # Col 27: BGT-PUR-Q-INITIAL = MAX(TTL-TRF + BGT-DC-CL-MBQ − NET-BGT-CF + DEL_PEND_Q, 0)
            BGT_PUR_INIT = max(0.0, TTL_TRF_OUT_Q + BGT_DC_CL_MBQ - PP_NET_BGT_CF + DEL_PEND_Q)

            # Col 28: POS-PO = MAX(BGT_PUR_INIT - DEL_PEND_Q, 0)
            POS_PO = max(0.0, BGT_PUR_INIT - DEL_PEND_Q)

            # Col 29: NEG-PO = MIN(BGT_PUR_INIT - DEL_PEND_Q, 0)
            NEG_PO = min(0.0, BGT_PUR_INIT - DEL_PEND_Q)

            # Col 26: BGT-DC-CL-STK-Q = MAX(NET-BGT-CF + POS-PO − TTL-TRF, 0)
            DC_CL_STK = max(0.0, PP_NET_BGT_CF + POS_PO - TTL_TRF_OUT_Q)

            # Col 31-32: DC excess / short vs BGT-DC-CL-MBQ
            DC_EXCESS = max(DC_CL_STK - BGT_DC_CL_MBQ, 0.0)
            DC_SHORT  = max(BGT_DC_CL_MBQ - DC_CL_STK, 0.0)

            # Col 33-34: store-level excess / short (aggregated from MTF_IN_PLAN)
            ST_STK_EXCESS_Q = get_trf_val(0, 'excess')
            ST_STK_SHORT_Q  = get_trf_val(0, 'short')
            # SUMMER GRT QTY: Σ store SUMMER_GRT_Q (Dec APP/S excess drop), reported only
            SUMMER_GRT_Q    = get_trf_val(0, 'summer_grt')

            # Col 30: BGT-CO-CL-STK-Q = NET_ST_CL + NET_SSNL_CL + DC_CL
            BGT_CO_CL_STK_Q = NET_BGT_ST_CL_STK_Q + NET_SSNL_CL_STK_Q + DC_CL_STK

            # Col 35-36: combined excess / short
            CO_STK_EXCESS_Q = ST_STK_EXCESS_Q + DC_EXCESS
            CO_STK_SHORT_Q  = ST_STK_SHORT_Q  + DC_SHORT

            # GRT-BIN-REQ (reference)
            try:
                GRT_BIN_REQ = OP_GRT_STK_Q / BIN_CAP if BIN_CAP else 0.0
            except (ZeroDivisionError, TypeError):
                GRT_BIN_REQ = 0.0

            # S-GRT-STK-Q = 0 (seasonal split not implemented)
            S_GRT_STK_Q = 0.0

            # ── End algorithm ──────────────────────────────────────────

            prev_dc_cl_stk   = DC_CL_STK          # chain: next month BGT_DC_OP_STK_Q = this month BGT_DC_CL_STK_Q
            prev_ssnl_cl_stk = NET_SSNL_CL_STK_Q  # chain: next month OP_GRT_STK_Q = this month NET_SSNL_CL_STK_Q
            prev_st_cl_mbq   = BGT_ST_CL_MBQ      # chain: next month BGT_ST_OP_MBQ = this month BGT_ST_CL_MBQ

            row = {
                'RDC_CD':              RDC_CD,
                'RDC_NM':              RDC_NM,
                'MAJ_CAT':             MAJ_CAT,
                'SSN':                 SSN,
                'MONTH_ID':            MONTH_ID,
                'MN_ST_DT':            MN_ST_DT,
                'MN_END_DT':           MN_END_DT,
                'CAL_YEAR':            CAL_YEAR,
                'CAL_MONTH':           CAL_MONTH,
                'MONTH_NM':            MONTH_NM,
                # Col 1-2: DC / GRT opening stock
                'DC_STK_Q':            DC_STK,
                'GRT_STK_Q':           GRT_STK,
                'S_GRT_STK_Q':         S_GRT_STK_Q,
                'BIN_CAP_DC_TEAM':     BIN_CAP_DC,
                'BIN_CAP':             BIN_CAP,
                # Col 3: display
                'BGT_DISP_CL_Q':       BGT_DISP_CL_Q,
                # Col 4-7: sale plan
                'CM_SALE_Q':           CM_SALE_Q,
                'CM1_SALE_Q':          CM1_SALE_Q,
                'CM2_SALE_Q':          CM2_SALE_Q,
                'CM3_SALE_Q':          CM3_SALE_Q,
                # Col 8-9
                'BGT_ST_OP_MBQ':       BGT_ST_OP_MBQ,
                'NET_ST_OP_STK_Q':     NET_ST_OP_STK_Q,
                # Col 10-11: DC stock
                'BGT_DC_OP_STK_Q':     BGT_DC_OP_STK_Q,
                'NT_ACT_Q':            NT_ACT_Q,
                'BGT_CF_STK_Q':        BGT_CF_STK_Q,
                # Col 12-14: GRT stock
                'TTL_GRT_STK_Q':       TTL_GRT_STK_Q,
                'OP_GRT_STK_Q':        OP_GRT_STK_Q,
                'NT_ACT_STK':          NT_ACT_STK,
                # Col 15-17: GRT consumption
                'GRT_CONS_PCT':        GRT_CONS_PCT,
                'GRT_CONS_Q':          GRT_CONS_Q,
                'PP_NET_BGT_CF_STK_Q': PP_NET_BGT_CF,
                # Col 18-20: TRF out
                'CM_TRF_OUT_Q':        CM_TRF_OUT_Q,
                'CM+1_TRF_OUT_Q':      cm_p1_trf_out_q,
                'TTL_TRF_OUT_Q':       TTL_TRF_OUT_Q,
                # Col 21-23: store & GRT closing
                'BGT_ST_CL_MBQ':       BGT_ST_CL_MBQ,
                'NET_BGT_ST_CL_STK_Q': NET_BGT_ST_CL_STK_Q,
                'NET_SSNL_CL_STK_Q':   NET_SSNL_CL_STK_Q,
                # Col 24-26: DC MBQ & closing
                'BGT_DC_MBQ':          BGT_DC_MBQ,
                'BGT_DC_CL_MBQ':       BGT_DC_CL_MBQ,
                'BGT_DC_CL_STK_Q':     DC_CL_STK,
                # Col 27-29: purchase order
                'BGT_PUR_Q_INIT':      BGT_PUR_INIT,
                'POS_PO_RAISED':       POS_PO,
                'NEG_PO_RAISED':       NEG_PO,
                # Col 30: combined closing
                'BGT_CO_CL_STK_Q':     BGT_CO_CL_STK_Q,
                # Col 31-34: excess / short
                'DC_STK_EXCESS_Q':     DC_EXCESS,
                'DC_STK_SHORT_Q':      DC_SHORT,
                'ST_STK_EXCESS_Q':     ST_STK_EXCESS_Q,
                'ST_STK_SHORT_Q':      ST_STK_SHORT_Q,
                'SUMMER_GRT_Q':        SUMMER_GRT_Q,
                # Col 35-36: combined excess / short
                'CO_STK_EXCESS_Q':     CO_STK_EXCESS_Q,
                'CO_STK_SHORT_Q':      CO_STK_SHORT_Q,
                # Reference cols
                'DEL_PEND_Q':          DEL_PEND_Q,
                'GRT_BIN_REQ':         GRT_BIN_REQ,
                'CREATED_AT':          created_at,
                'CREATED_BY':          created_by or 'system',
            }
            if SUB is not None:
                row['LEVEL'] = combo.get('LEVEL')
                row['SUB_VALUE'] = SUB
            results.append(row)

    return results
