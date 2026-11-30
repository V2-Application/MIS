"""
Purchase Plan Algorithm
Exact port of planning-service/src/routes/purchasePlan.js POST /execute
Algorithm logic is unchanged — management verified values.
"""
from ..utils.helpers import safe
from ..utils.ist import now_ist


def compute_purchase_plan(
    weeks,      # list of week dicts ordered by FY_YEAR, FY_WEEK
    combos,     # list of {RDC_CD, RDC_NM, MAJ_CAT, BIN_CAP, BIN_CAP_DC_TEAM}
    trf_map,    # {RDC_CD: {MAJ_CAT: {WEEK_ID: qty}}} — aggregated TRF_IN_Q
    dc_stk_map, # {RDC_CD: {MAJ_CAT: {dc, grt, wGrt}}}
    del_map,    # {RDC_CD: {MAJ_CAT: del_pend_qty}}  OR  {RDC_CD: {MAJ_CAT: {WEEK_ID: qty}}}
                #
                # TWO SHAPES ON PURPOSE. routes/purchase_plan.py (SQL Server) has only an
                # RDC x category TOTAL and passes a scalar, exactly as before. The Snowflake
                # route passes a per-week dict off AKS_TRF_DEL_PENDING_WK_DERIVED, where each
                # EKET schedule line was placed in the fiscal week of its delivery date.
                #
                # The scalar is not merely coarser, it is wrong once a week breakdown exists:
                # a scalar is applied UNCHANGED to every week of the run, so stock arriving in
                # week 30 counted as already available in week 18 — 36 times over for a
                # W18-W53 run. Accepting both here keeps the MSSQL caller byte-identical
                # rather than forking the algorithm.
    grt_map,    # {SSN: {FY_WEEK: pct}}
    hier_ssn,   # {MAJ_CAT: SSN}
    created_by,
    fy_label,
):
    """
    Runs the Purchase Plan computation.
    Returns list of row dicts (one per RDC × category × week).
    Column names match PURCHASE_PLAN table exactly.
    """
    results = []
    created_at = now_ist()
    week_ids_by_idx = [w['WEEK_ID'] for w in weeks]

    for combo in combos:
        RDC_CD      = combo['RDC_CD'] or ''
        RDC_NM      = combo.get('RDC_NM')
        MAJ_CAT     = combo['MAJ_CAT'] or ''
        BIN_CAP     = safe(combo.get('BIN_CAP'), 1) or 1
        BIN_CAP_DC  = safe(combo.get('BIN_CAP_DC_TEAM'), 1) or 1

        ssn      = hier_ssn.get(MAJ_CAT, 'OC')
        open_dc  = safe(dc_stk_map.get(RDC_CD, {}).get(MAJ_CAT, {}).get('dc', 0))
        open_grt = safe(dc_stk_map.get(RDC_CD, {}).get(MAJ_CAT, {}).get('grt', 0))
        open_wgrt = safe(dc_stk_map.get(RDC_CD, {}).get(MAJ_CAT, {}).get('wGrt', 0))
        # Resolved ONCE per combo; the per-week lookup happens inside the week loop.
        _del_entry    = del_map.get(RDC_CD, {}).get(MAJ_CAT, 0)
        del_is_weekly = isinstance(_del_entry, dict)
        del_total     = 0.0 if del_is_weekly else safe(_del_entry)

        prev_dc_cl_stk = open_dc
        prev_grt_stk   = open_grt
        # W_GRT_STK stays constant (warehouse GRT)

        def get_out(idx):
            if idx < len(weeks):
                wid = week_ids_by_idx[idx]
                return safe(trf_map.get(RDC_CD, {}).get(MAJ_CAT, {}).get(wid, 0))
            return 0.0

        for wi, week in enumerate(weeks):
            WEEK_ID   = week['WEEK_ID']
            # Week-wise when the caller supplied a breakdown, otherwise the same
            # constant every week — which is what the SQL Server route has always done.
            del_pend  = safe(_del_entry.get(WEEK_ID, 0)) if del_is_weekly else del_total
            FY_WEEK   = week['FY_WEEK']
            FY_YEAR   = week['FY_YEAR']
            YEAR_WEEK = week.get('YEAR_WEEK') or f"{FY_YEAR}-W{str(FY_WEEK).zfill(2)}"
            WK_ST_DT  = week.get('WK_ST_DT')
            WK_END_DT = week.get('WK_END_DT')

            # ── Core algorithm (unchanged from JS) ──────────────────
            DC_STK    = open_dc if wi == 0 else prev_dc_cl_stk
            GRT_STK   = prev_grt_stk
            W_GRT_STK = open_wgrt

            CW_TRF_OUT  = get_out(wi)
            CW1_TRF_OUT = get_out(wi + 1)
            CW2_TRF_OUT = get_out(wi + 2)
            CW3_TRF_OUT = get_out(wi + 3)
            CW4_TRF_OUT = get_out(wi + 4)
            TTL_TRF_OUT = CW_TRF_OUT + CW1_TRF_OUT + CW2_TRF_OUT + CW3_TRF_OUT + CW4_TRF_OUT

            BGT_DC_MBQ_SALE = CW1_TRF_OUT + CW2_TRF_OUT + CW3_TRF_OUT + CW4_TRF_OUT
            BGT_DC_CL_MBQ   = BGT_DC_MBQ_SALE

            GRT_CONS_PCT = safe(grt_map.get(ssn, {}).get(FY_WEEK, 0))
            TTL_STK      = DC_STK + GRT_STK + W_GRT_STK
            NT_ACT_STK   = del_pend

            GRT_CONS_Q = min(
                TTL_TRF_OUT * 0.30,
                max(DC_STK + GRT_STK - NT_ACT_STK, 0),
                max(TTL_TRF_OUT - max(DC_STK - BGT_DC_CL_MBQ, 0), 0),
                max(TTL_STK - NT_ACT_STK, 0) * GRT_CONS_PCT,
            )
            GRT_CL_STK = max(0, GRT_STK - GRT_CONS_Q)

            PP_NET_BGT_CF = DC_STK + GRT_STK + GRT_CONS_Q + del_pend
            POS_PO        = max(0, BGT_DC_CL_MBQ + CW_TRF_OUT - PP_NET_BGT_CF)
            BGT_PUR_INIT  = POS_PO
            NEG_PO        = min(0, BGT_PUR_INIT - del_pend)
            DC_CL_STK     = max(0, BGT_PUR_INIT + PP_NET_BGT_CF - CW_TRF_OUT)

            DC_EXCESS = max(DC_CL_STK - BGT_DC_CL_MBQ, 0)
            DC_SHORT  = max(BGT_DC_CL_MBQ - DC_CL_STK, 0)
            CO_EXCESS = DC_EXCESS
            CO_SHORT  = DC_SHORT
            # ── End algorithm ────────────────────────────────────────

            results.append({
                'RDC_CD':             RDC_CD,
                'RDC_NM':             RDC_NM,
                'MAJ_CAT':            MAJ_CAT,
                'SSN':                ssn,
                'WEEK_ID':            WEEK_ID,
                'FY_WEEK':            FY_WEEK,
                'FY_YEAR':            FY_YEAR,
                'WK_ST_DT':           WK_ST_DT,
                'WK_END_DT':          WK_END_DT,
                'DC_STK_Q':           DC_STK,
                'GRT_STK_Q':          GRT_STK,
                'W_GRT_STK_Q':        W_GRT_STK,
                'BIN_CAP_DC_TEAM':    BIN_CAP_DC,
                'BIN_CAP':            BIN_CAP,
                'CW_TRF_OUT_Q':       CW_TRF_OUT,
                'CW1_TRF_OUT_Q':      CW1_TRF_OUT,
                'CW2_TRF_OUT_Q':      CW2_TRF_OUT,
                'CW3_TRF_OUT_Q':      CW3_TRF_OUT,
                'CW4_TRF_OUT_Q':      CW4_TRF_OUT,
                'TTL_TRF_OUT_Q':      TTL_TRF_OUT,
                'BGT_DC_MBQ_SALE':    BGT_DC_MBQ_SALE,
                'GRT_CONS_PCT':       GRT_CONS_PCT,
                'GRT_CONS_Q':         GRT_CONS_Q,
                'DEL_PEND_Q':         del_pend,
                'PP_NET_BGT_CF_STK_Q': PP_NET_BGT_CF,
                'BGT_DC_CL_MBQ':      BGT_DC_CL_MBQ,
                'POS_PO_RAISED':      POS_PO,
                'NEG_PO_RAISED':      NEG_PO,
                'BGT_PUR_Q_INIT':     BGT_PUR_INIT,
                'BGT_DC_CL_STK_Q':    DC_CL_STK,
                'BGT_CO_CL_STK_Q':    DC_CL_STK,
                'DC_STK_EXCESS_Q':    DC_EXCESS,
                'DC_STK_SHORT_Q':     DC_SHORT,
                'CO_STK_EXCESS_Q':    CO_EXCESS,
                'CO_STK_SHORT_Q':     CO_SHORT,
                'CREATED_AT':         created_at,
                'CREATED_BY':         created_by or 'system',
                'FY':                 fy_label,
                'YEAR_WEEK':          YEAR_WEEK,
            })

            # Chain closing stocks to next week
            prev_dc_cl_stk = DC_CL_STK
            prev_grt_stk   = GRT_CL_STK

    return results
