"""
Weekly Purchase Plan - Snowflake (AKS) algorithm, from the client template.

Source: D:\\AKASH\\SALE_PLAN\\TRF IN TEMPLATE.xlsb, sheet 'DC-TRF OUT PLAN', row 8
(the Excel formulas), approved 2026-09-24. Revised 2026-09-25 from TRF_IN & PUR_PLAN.xlsb,
sheet 'PURCHASE ' row 3: TRF-OUT NEXT 4 WEEK (its AE), DC-MBQ (AI) and BGT-DC CL-MBQ
(AJ). The letters below are the old sheet's. The MSSQL route keeps
purchase_plan.compute_purchase_plan unchanged; only routes/aks_purchase_plan.py
calls this one.

One row per RDC x MAJ_CAT x week, in thousands (template column letters). The
"store sums" are the RDC's stores' rows of AKS_GOLD.TRF_IN_PLAN for the same
category and week (the sheet's SUMIFS on the ST-TRF-IN PLAN sheet):

    N  DC_STK_Q            DC stock upload (week 1)
    O  GRT_STK_Q           GRT stock upload (week 1)
    P  BIN_CAP_DC_TEAM     bin capacity upload
    Q  BIN_CAP             = IF(P <= 0, IF(SEG = "APP", 35, 70), P)
    S  BGT_DISP_CL_Q       store sum of BGT-DISP CL-Q
    T  CW_SALE_Q           store sum of CW-BGT SALE-Q
    U  DC_OP_STK_Q         week 1: N; week N+1: prior AL
    V  NT_ACT_DC_Q         0 (no source yet)
    W  DC_CF_STK_Q         = MAX(U - V, 0)
    X  TTL_GRT_STK_Q       week 1: O; week N+1: prior AJ
    Y  OP_GRT_STK_Q        week 1: O; week N+1: prior AJ
    Z  NT_ACT_GRT_Q        = MAX(10% * X, 0)
    AA GRT_CONS_PCT        = 35% (every season)
    AB GRT_CONS_Q          = MIN(AE * 30%, Y, (X - V) * AA)     (V, exactly as row 8)
    AC DEL_PEND_Q          delivery pending of the week
    AD PP_NET_BGT_CF_STK_Q = MAX(U - V, 0)                       (row 8: GRT / DEL not added)
    AE TTL_TRF_OUT_Q       = AF                ("TRF-OUT")
    AF CW_TRF_OUT_Q        store sum of TRF-IN STK-Q
    AG TRF_OUT_NEXT4_Q     TRF-OUT CW of the same RDC x MAJ_CAT's weeks starting in
                           (WK_END_DT, WK_END_DT + 28]; the route builds it as next4_map
       DC_MBQ              store sum of DC_MBQ (CW+3..CW+6 sale)   (db-scripts/407)
    AH BGT_ST_CL_MBQ       store sum of BGT-ST CL-MBQ
    AI BGT_ST_CL_STK_Q     store sum of BGT-CF CL-STK-Q
    AJ NET_SSNL_CL_STK_Q   = MAX(Y - AB, 0)
    AK BGT_DC_CL_MBQ       = MIN(TRF_OUT_NEXT4_Q, DC_MBQ)
    AL BGT_DC_CL_STK_Q     = MAX(AD + AN - AF, 0)
    AM BGT_PUR_Q_INIT      = AN
    AN POS_PO_RAISED       = MAX(AK + AE - AD, 0)
    AO NEG_PO_RAISED       = MIN(AM - AC, 0)
    AP BGT_CO_CL_STK_Q     = AI + AJ + AL
    AQ DC_STK_EXCESS_Q     = MAX(AL - AK, 0)
    AR DC_STK_SHORT_Q      = MAX(AK - AL, 0)
    AS CO_STK_EXCESS_Q     store sum of ST-CL EXCESS-Q
    AT CO_STK_SHORT_Q      store sum of ST-CL SHORT-Q
"""
from ..utils.helpers import safe
from ..utils.ist import now_ist

NT_ACT_GRT_PCT = 0.10    # Z
GRT_CONS_PCT = 0.35      # AA - one value for every season in the template
GRT_CONS_TRF_PCT = 0.30  # AB's cap on consumption as a share of the week's transfer-out

# TRF_IN_PLAN measures summed per RDC x MAJ_CAT x week (the sheet's SUMIFS).
STORE_SUMS = ('TRF_IN_Q', 'DC_MBQ', 'MBQ', 'CL_STK', 'BGT_DISP_CL_Q', 'SALE_Q',
              'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q')


def bin_cap_of(dc_team, seg):
    """Q: BIN CAP (DC TEAM) when positive, else 35 for APP and 70 for the rest."""
    v = safe(dc_team)
    return v if v > 0 else (35 if (seg or '').upper() == 'APP' else 70)


def compute_purchase_plan_aks(
    weeks,        # plan weeks, in order: WEEK_ID/FY_WEEK = plan key, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
    combos,       # RDC x category dicts: RDC_CD, RDC_NM, MAJ_CAT, BIN_CAP, BIN_CAP_DC_TEAM
    store_sums,   # {RDC_CD: {MAJ_CAT: {plan key: {measure: qty}}}}  (STORE_SUMS)
    next4_map,    # {RDC_CD: {MAJ_CAT: {plan key: TRF-OUT of CW+1..CW+4}}}
    dc_stk_map,   # {RDC_CD: {MAJ_CAT: {'dc', 'grt'}}}
    del_map,      # {RDC_CD: {MAJ_CAT: {plan key: qty}}}
    hier_map,     # {MAJ_CAT: {SEG, SSN}}
    created_by,
):
    """Yields one row dict per RDC x category x plan week, keyed by PURCHASE_PLAN
    column names (WEEK_ID / FY_WEEK still hold the plan key; the caller restores them)."""
    created_at = now_ist()
    for combo in combos:
        rdc = combo.get('RDC_CD') or ''
        mc = combo.get('MAJ_CAT') or ''
        hier = hier_map.get(mc, {})
        seg = hier.get('SEG')
        sums = store_sums.get(rdc, {}).get(mc, {})
        nxt = next4_map.get(rdc, {}).get(mc, {})
        dcs = dc_stk_map.get(rdc, {}).get(mc, {})
        dels = del_map.get(rdc, {}).get(mc, {})
        if not isinstance(dels, dict):
            dels = {}
        bin_dc = safe(combo.get('BIN_CAP_DC_TEAM'))

        dc_op = safe(dcs.get('dc', 0))       # U, week 1 = N
        grt_op = safe(dcs.get('grt', 0))     # Y, week 1 = O
        dc_stk_n = dc_op
        grt_stk_o = grt_op

        for week in weeks:
            key = week['FY_WEEK']
            m = sums.get(key, {})

            def g(k):
                return safe(m.get(k, 0))

            nt_act_dc = 0.0                                          # V
            dc_cf = max(dc_op - nt_act_dc, 0)                        # W
            ttl_grt = grt_op                                         # X
            nt_act_grt = max(NT_ACT_GRT_PCT * ttl_grt, 0)            # Z
            cw_trf_out = g('TRF_IN_Q')                               # AF
            trf_out = cw_trf_out                                     # AE
            grt_cons = max(min(trf_out * GRT_CONS_TRF_PCT, grt_op,
                               (ttl_grt - nt_act_dc) * GRT_CONS_PCT), 0)   # AB
            del_pend = safe(dels.get(key, 0))                        # AC
            pp_net = max(dc_op - nt_act_dc, 0)                       # AD
            next4 = safe(nxt.get(key, 0))                            # AG
            st_cl_stk = g('CL_STK')                                  # AI
            net_ssnl = max(grt_op - grt_cons, 0)                     # AJ
            dc_mbq = g('DC_MBQ')                                     # DC-MBQ (sheet AI)
            dc_cl_mbq = min(next4, dc_mbq)                           # AK (sheet AJ)
            pos_po = max(dc_cl_mbq + trf_out - pp_net, 0)            # AN
            pur_init = pos_po                                        # AM
            neg_po = min(pur_init - del_pend, 0)                     # AO
            dc_cl_stk = max(pp_net + pos_po - cw_trf_out, 0)         # AL

            fy_year = week['FY_YEAR']
            yield {
                'RDC_CD': rdc, 'RDC_NM': combo.get('RDC_NM'), 'MAJ_CAT': mc,
                'SSN': hier.get('SSN') or 'OC',
                'WEEK_ID': week['WEEK_ID'], 'FY_WEEK': key, 'FY_YEAR': fy_year,
                'WK_ST_DT': week.get('WK_ST_DT'), 'WK_END_DT': week.get('WK_END_DT'),
                'DC_STK_Q': dc_stk_n, 'GRT_STK_Q': grt_stk_o, 'W_GRT_STK_Q': 0.0,
                'BIN_CAP_DC_TEAM': bin_dc, 'BIN_CAP': bin_cap_of(bin_dc, seg),
                'BGT_DISP_CL_Q': g('BGT_DISP_CL_Q'),
                'CW_SALE_Q': g('SALE_Q'),
                'DC_OP_STK_Q': dc_op,
                'NT_ACT_DC_Q': nt_act_dc,
                'DC_CF_STK_Q': dc_cf,
                'TTL_GRT_STK_Q': ttl_grt,
                'OP_GRT_STK_Q': grt_op,
                'NT_ACT_GRT_Q': nt_act_grt,
                'GRT_CONS_PCT': GRT_CONS_PCT,
                'GRT_CONS_Q': grt_cons,
                'DEL_PEND_Q': del_pend,
                'PP_NET_BGT_CF_STK_Q': pp_net,
                'TTL_TRF_OUT_Q': trf_out,
                'CW_TRF_OUT_Q': cw_trf_out,
                'TRF_OUT_NEXT4_Q': next4,
                'DC_MBQ': dc_mbq,
                'BGT_ST_CL_MBQ': g('MBQ'),
                'BGT_ST_CL_STK_Q': st_cl_stk,
                'NET_SSNL_CL_STK_Q': net_ssnl,
                'BGT_DC_CL_MBQ': dc_cl_mbq,
                'BGT_DC_CL_STK_Q': dc_cl_stk,
                'BGT_PUR_Q_INIT': pur_init,
                'POS_PO_RAISED': pos_po,
                'NEG_PO_RAISED': neg_po,
                'BGT_CO_CL_STK_Q': st_cl_stk + net_ssnl + dc_cl_stk,
                'DC_STK_EXCESS_Q': max(dc_cl_stk - dc_cl_mbq, 0),
                'DC_STK_SHORT_Q': max(dc_cl_mbq - dc_cl_stk, 0),
                'CO_STK_EXCESS_Q': g('ST_CL_EXCESS_Q'),
                'CO_STK_SHORT_Q': g('ST_CL_SHORT_Q'),
                # The old engine's own columns, not in the template: left empty.
                'CW1_TRF_OUT_Q': None, 'CW2_TRF_OUT_Q': None, 'CW3_TRF_OUT_Q': None,
                'CW4_TRF_OUT_Q': None, 'BGT_DC_MBQ_SALE': None,
                'CREATED_AT': created_at,
                'CREATED_BY': created_by or 'system',
                'FY': f"{fy_year}-{fy_year + 1}",
                'YEAR_WEEK': week.get('YEAR_WEEK') or f"{fy_year}-W{str(key % 100).zfill(2)}",
            }
            # Chain to the next week (user decision: DC and GRT both carry).
            dc_op = dc_cl_stk
            grt_op = net_ssnl
