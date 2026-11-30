"""
Weekly Transfer In Plan - Snowflake (AKS) algorithm, from the client template.

Source: D:\\AKASH\\SALE_PLAN\\TRF IN TEMPLATE.xlsb, sheet 'ST-TRF-IN PLAN', row 7
(the Excel formulas), approved 2026-09-24. The MSSQL route keeps
transfer_in_plan.compute_transfer_in unchanged; only routes/aks_transfer_in.py
calls this one.

Per store x category, week by week (template column letters):

    R  OP_STK          week 1: store stock snapshot, week N+1: prior CL_STK
    S  BGT_DISP_CL_Q   display of the NEXT week (Week Wise PUR_REV_DISP_QTY)
    X  SALE_Q          budget sale, this week
    Y  CW1_SALE_Q      budget sale, next week
    Z  CW2_SALE_Q      budget sale, the week after
    T  MBQ             = S + Y + Z
    U  ACT_OP_STK      = MAX(R, 0)
    V  NT_ACT_Q        non-active stock (0: no source yet)
    W  NET_CF          = MAX(U - V, 0)
    AA TRF_IN_Q        = IF(X = 0 AND T = 0, 0, MAX(T + X - W, 0))
    AB CL_STK          = MAX(U + AA - X, 0)
    AC NET_ST_CL_STK_Q = MAX(AB - V, 0)
    AD ST_CL_EXCESS_Q  = MAX(AB - T, 0)
    AE ST_CL_SHORT_Q   = MAX(T - AB, 0)
       DC_MBQ          = CW+3 + CW+4 + CW+5 + CW+6 budget sale (added 2026-09-24,
                         not in the template)

No shrinkage (SHRINKAGE is written as 0 for old readers). The run's cover days
no longer enter MBQ; SALE COVER is the store's uploaded cover days, shown only.
"""
from ..utils.helpers import safe
from ..utils.ist import now_ist


def compute_transfer_in_aks(
    weeks,        # plan weeks, in order: WEEK_ID/FY_WEEK = plan key, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT, COVER_MONTH
    lookahead,    # plan keys of the weeks after the last plan week (for CW+1 / CW+2 / next display), in order
    combos,       # store x category dicts: ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM, AREA, MAJ_CAT, OP_DATE, STATUS
    sale_map,     # {ST_CD: {MAJ_CAT: {plan key: qty}}}
    disp_map,     # {ST_CD: {MAJ_CAT: {plan key: qty}}}  PUR_REV_DISP_QTY
    raw_disp_map, # {ST_CD: {MAJ_CAT: {plan key: qty}}}  PUR_DISP_QTY
    stk_map,      # {ST_CD: {MAJ_CAT: opening qty}}
    hier_map,     # {MAJ_CAT: {SEG, DIV, SUB_DIV, MAJ_CAT_NM, SSN}}
    cover_map,    # {ST_CD: {COVER_MONTH: days}}
    created_by,
):
    """Yields one row dict per store x category x plan week. Keys are TRF_IN_PLAN
    column names (WEEK_ID / FY_WEEK still hold the plan key; the caller restores them)."""
    created_at = now_ist()
    # The key sequence the lookups walk: the plan weeks, then the lookahead weeks.
    keys = [w['FY_WEEK'] for w in weeks] + list(lookahead)

    for combo in combos:
        st = combo['ST_CD']
        mc = combo['MAJ_CAT']
        hier = hier_map.get(mc, {})
        sale = sale_map.get(st, {}).get(mc, {})
        disp = disp_map.get(st, {}).get(mc, {})
        raw = raw_disp_map.get(st, {}).get(mc, {})
        cover = cover_map.get(st, {})

        def at(m, i):
            return safe(m.get(keys[i], 0)) if i < len(keys) else 0.0

        prev_cl = safe(stk_map.get(st, {}).get(mc, 0))

        for i, week in enumerate(weeks):
            op_stk = prev_cl
            bgt_disp = at(disp, i + 1)            # S
            cw = at(sale, i)                      # X
            cw1 = at(sale, i + 1)                 # Y
            cw2 = at(sale, i + 2)                 # Z
            dc_mbq = sum(at(sale, i + k) for k in (3, 4, 5, 6))
            mbq = bgt_disp + cw1 + cw2            # T
            act_op = max(op_stk, 0)               # U
            nt_act = 0.0                          # V
            net_cf = max(act_op - nt_act, 0)      # W
            trf_in = 0.0 if (cw == 0 and mbq == 0) else max(mbq + cw - net_cf, 0)   # AA
            cl_stk = max(act_op + trf_in - cw, 0)                                    # AB
            net_st_cl = max(cl_stk - nt_act, 0)                                     # AC

            fy_year = week['FY_YEAR']
            yield {
                'ST_CD': st, 'ST_NM': combo.get('ST_NM'),
                'RDC_CD': combo.get('RDC_CD'), 'RDC_NM': combo.get('RDC_NM'),
                'HUB_CD': combo.get('HUB_CD'), 'HUB_NM': combo.get('HUB_NM'),
                'AREA': combo.get('AREA'), 'MAJ_CAT': mc,
                'SSN': hier.get('SSN') or 'OC',
                'WEEK_ID': week['WEEK_ID'], 'WK_ST_DT': week.get('WK_ST_DT'), 'WK_END_DT': week.get('WK_END_DT'),
                'FY_YEAR': fy_year, 'FY_WEEK': week['FY_WEEK'],
                'SEG': hier.get('SEG'), 'DIV': hier.get('DIV'), 'SUB_DIV': hier.get('SUB_DIV'),
                'MAJ_CAT_NM': hier.get('MAJ_CAT_NM') or mc,
                'OP_STK': op_stk,
                'SHRINKAGE': 0.0,
                'NET_CF': net_cf,
                'SALE_Q': cw,
                'DISP_Q_NEXT': bgt_disp,
                'MBQ': mbq,
                'TRF_IN_Q': trf_in,
                'CL_STK': cl_stk,
                'BGT_DISP_CL_Q': bgt_disp,
                'NET_ST_CL_STK_Q': net_st_cl,
                'ST_CL_EXCESS_Q': max(cl_stk - mbq, 0),
                'ST_CL_SHORT_Q': max(mbq - cl_stk, 0),
                'CREATED_AT': created_at,
                'CREATED_BY': created_by or 'system',
                'FY': f"{fy_year}-{fy_year + 1}",
                'YEAR_WEEK': week.get('YEAR_WEEK') or f"{fy_year}-W{str(week['FY_WEEK'] % 100).zfill(2)}",
                'COVER_DAYS_CM1': cover.get(week.get('COVER_MONTH')),
                'COVER_DAYS_CM2': None,
                'RAW_DISP_Q_NEXT': at(raw, i + 1),
                'OP_DATE': combo.get('OP_DATE'),
                'STORE_STATUS': combo.get('STATUS'),
                'ACT_OP_STK': act_op,
                'NT_ACT_Q': nt_act,
                'CW1_SALE_Q': cw1,
                'CW2_SALE_Q': cw2,
                'DC_MBQ': dc_mbq,
            }
            prev_cl = cl_stk
