"""
Sub-Level Plan Algorithm
Exact port of planning-service/src/routes/transferInPlan.js POST /execute-sublevel
Computes SUB_LEVEL_TRF_PLAN and SUB_LEVEL_PP_PLAN for MVGR/SZ/SEG/VND levels.
Algorithm logic unchanged — same formulas, same column names, same output tables.
"""
from ..utils.helpers import safe


LEVEL_CFG = {
    'MVGR': {
        'contTable':    'TRF_CONT_MVGR',
        'subCol':       'MVGR_CD',
        'stockTable':   'TRF_SUB_ST_STK_MVGR',
        'dcStockTable': 'TRF_SUB_DC_STK_MVGR',
    },
    'SZ': {
        'contTable':    'TRF_CONT_SZ',
        'subCol':       'SZ',
        'stockTable':   'TRF_SUB_ST_STK_SZ',
        'dcStockTable': 'TRF_SUB_DC_STK_SZ',
    },
    'SEG': {
        'contTable':    'TRF_CONT_SEG',
        'subCol':       'SEG',
        'stockTable':   'TRF_SUB_ST_STK_SEG',
        'dcStockTable': 'TRF_SUB_DC_STK_SEG',
    },
    'VND': {
        'contTable':    'TRF_CONT_VND',
        'subCol':       'VND_CD',
        'stockTable':   'TRF_SUB_ST_STK_VND',
        'dcStockTable': 'TRF_SUB_DC_STK_VND',
    },
}

WEEK_NUMS = list(range(1, 49))  # MSSQL wide-table shape; see week_nums_of()

# See transfer_in_plan.week_nums_of — the mirror's wide tables carry WK_53, dbo
# carries WK_48, so the week set comes off the row, not from this constant.
from .transfer_in_plan import week_nums_of  # noqa: E402

# Output column lists (same order as JS bulk insert)
TRF_COLS = [
    'LEVEL', 'ST_CD', 'ST_NM', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN',
    'WEEK_ID', 'FY_YEAR', 'FY_WEEK', 'WK_ST_DT', 'WK_END_DT', 'YEAR_WEEK',
    'SUB_VALUE', 'CONT_PCT',
    'BGT_DISP_CL_Q', 'CM_BGT_SALE_Q', 'CM1_BGT_SALE_Q', 'TRF_IN_STK_Q',
    'DC_MBQ', 'BGT_TTL_CF_OP_STK_Q', 'BGT_TTL_CF_CL_STK_Q', 'BGT_ST_CL_MBQ',
    'ST_CL_EXCESS_Q', 'ST_CL_SHORT_Q',
]

PP_COLS = [
    'LEVEL', 'SUB_VALUE', 'RDC_CD', 'RDC_NM', 'MAJ_CAT', 'SSN',
    'WEEK_ID', 'FY_YEAR', 'FY_WEEK', 'WK_ST_DT', 'WK_END_DT', 'YEAR_WEEK',
    'BGT_DISP_CL_Q', 'CW_BGT_SALE_Q', 'CW1_BGT_SALE_Q', 'CW2_BGT_SALE_Q',
    'CW3_BGT_SALE_Q', 'CW4_BGT_SALE_Q', 'BGT_PUR_Q_INIT', 'BGT_DC_CL_STK_Q',
    'BGT_DC_CL_MBQ', 'BGT_DC_MBQ_SALE', 'DC_STK_EXCESS_Q', 'DC_STK_SHORT_Q',
]


def compute_sub_level_plan(
    levels,         # list of level strings from LEVEL_CFG
    weeks,          # list of week dicts (WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT)
    sale_records,   # from TRF_SALE_QTY — list of {ST_CD, MAJ_CAT, WK_1..WK_48}
    disp_records,   # from TRF_DISP_QTY — list of {ST_CD, MAJ_CAT, WK_1..WK_48}
    level_data,     # dict: level → {cont_records, sub_stk_records, dc_stk_records}
):
    """
    Returns (trf_rows, pp_rows) — two lists of dicts for bulk insert.
    """
    # Build sale/disp maps: ST_CD → MAJ_CAT → FY_WEEK → qty
    sale_map = {}
    for row in sale_records:
        st = row['ST_CD']; mc = row['MAJ_CAT']
        sale_map.setdefault(st, {})[mc] = {n: safe(row.get(f'WK_{n}'))
                                           for n in (week_nums_of(row) or WEEK_NUMS)}

    disp_map = {}
    for row in disp_records:
        st = row['ST_CD']; mc = row['MAJ_CAT']
        disp_map.setdefault(st, {})[mc] = {n: safe(row.get(f'WK_{n}'))
                                           for n in (week_nums_of(row) or WEEK_NUMS)}

    all_trf_rows = []
    all_pp_rows  = []

    week_ids = [w['WEEK_ID'] for w in weeks]

    for level in levels:
        cfg = LEVEL_CFG[level]
        ld  = level_data.get(level, {})

        cont_records    = ld.get('cont_records', [])
        sub_stk_records = ld.get('sub_stk_records', [])
        dc_stk_records  = ld.get('dc_stk_records', [])

        if not cont_records:
            continue

        # Sub store stock map: (ST_CD, MAJ_CAT, SUB_VALUE) → opening stock
        sub_stk_map = {}
        for r in sub_stk_records:
            k = (r['ST_CD'], r['MAJ_CAT'], str(r['SUB_VALUE'] or ''))
            sub_stk_map[k] = safe(r.get('STK_QTY'))

        # PP aggregation maps keyed by (RDC_CD, MAJ_CAT, SUB_VALUE)
        pp_trf_agg  = {}  # → {WEEK_ID: qty}
        pp_sale_agg = {}  # → {WEEK_ID: qty}
        pp_disp_agg = {}  # → {WEEK_ID: qty}
        pp_meta     = {}  # → {RDC_CD, RDC_NM, MAJ_CAT, SSN}

        trf_rows = []

        # TRF sub-level computation — mirrors JS loop exactly
        for c in cont_records:
            ST_CD   = c.get('ST_CD', '')
            ST_NM   = c.get('ST_NM', '')
            RDC_CD  = c.get('RDC_CD', '')
            RDC_NM  = c.get('RDC_NM', '')
            MAJ_CAT = c.get('MAJ_CAT', '')
            SSN     = c.get('SSN', 'OC')
            SUB_VAL = str(c.get('SUB_VALUE', '') or '')
            CP      = safe(c.get('CONT_PCT'))

            ssn = SSN or 'OC'
            sf  = 1.0 if ssn in ('S', 'PS') else 0.5

            prev_cl = sub_stk_map.get((ST_CD, MAJ_CAT, SUB_VAL), 0.0)
            pp_key  = (RDC_CD, MAJ_CAT, SUB_VAL)

            for wi, week in enumerate(weeks):
                WEEK_ID   = week['WEEK_ID']
                FY_WEEK   = week['FY_WEEK']
                FY_YEAR   = week['FY_YEAR']
                YEAR_WEEK = week.get('YEAR_WEEK') or f"{FY_YEAR}-W{str(FY_WEEK).zfill(2)}"
                WK_ST_DT  = week.get('WK_ST_DT')
                WK_END_DT = week.get('WK_END_DT')

                nx = weeks[wi + 1] if wi + 1 < len(weeks) else None

                OP   = prev_cl
                NET  = max(OP - round(round(OP * 0.08) * sf), 0.0)
                SALE = (sale_map.get(ST_CD, {}).get(MAJ_CAT, {}).get(FY_WEEK, 0)) * CP
                DNXT = ((disp_map.get(ST_CD, {}).get(MAJ_CAT, {}).get(nx['FY_WEEK'], 0)) * CP) if nx else 0.0
                SNXT = ((sale_map.get(ST_CD, {}).get(MAJ_CAT, {}).get(nx['FY_WEEK'], 0)) * CP) if nx else 0.0
                MBQ  = DNXT + SNXT
                TIN  = max(0.0, MBQ + SALE - NET)
                CL   = MBQ if TIN > 0 else max(NET - SALE, 0.0)

                trf_rows.append({
                    'LEVEL':                level,
                    'ST_CD':                ST_CD,
                    'ST_NM':                ST_NM,
                    'RDC_CD':               RDC_CD,
                    'RDC_NM':               RDC_NM,
                    'MAJ_CAT':              MAJ_CAT,
                    'SSN':                  ssn,
                    'WEEK_ID':              WEEK_ID,
                    'FY_YEAR':              FY_YEAR,
                    'FY_WEEK':              FY_WEEK,
                    'WK_ST_DT':             WK_ST_DT,
                    'WK_END_DT':            WK_END_DT,
                    'YEAR_WEEK':            YEAR_WEEK,
                    'SUB_VALUE':            SUB_VAL,
                    'CONT_PCT':             CP,
                    'BGT_DISP_CL_Q':        DNXT,
                    'CM_BGT_SALE_Q':        SALE,
                    'CM1_BGT_SALE_Q':       SNXT,
                    'TRF_IN_STK_Q':         TIN,
                    'DC_MBQ':               MBQ,
                    'BGT_TTL_CF_OP_STK_Q':  OP,
                    'BGT_TTL_CF_CL_STK_Q':  CL,
                    'BGT_ST_CL_MBQ':        MBQ,
                    'ST_CL_EXCESS_Q':       max(CL - MBQ, 0.0),
                    'ST_CL_SHORT_Q':        max(MBQ - CL, 0.0),
                })

                # Accumulate for PP
                if pp_key not in pp_trf_agg:
                    pp_trf_agg[pp_key]  = {}
                    pp_sale_agg[pp_key] = {}
                    pp_disp_agg[pp_key] = {}
                pp_trf_agg[pp_key][WEEK_ID]  = pp_trf_agg[pp_key].get(WEEK_ID, 0.0) + TIN
                pp_sale_agg[pp_key][WEEK_ID] = pp_sale_agg[pp_key].get(WEEK_ID, 0.0) + SALE
                pp_disp_agg[pp_key][WEEK_ID] = pp_disp_agg[pp_key].get(WEEK_ID, 0.0) + DNXT
                if pp_key not in pp_meta:
                    pp_meta[pp_key] = {'RDC_CD': RDC_CD, 'RDC_NM': RDC_NM, 'MAJ_CAT': MAJ_CAT, 'SSN': ssn}

                prev_cl = CL

        all_trf_rows.extend(trf_rows)

        # DC sub stock map: (RDC_CD, MAJ_CAT, SUB_VALUE) → DC_STK_Q
        dc_stk_map = {}
        for r in dc_stk_records:
            k = (r['RDC_CD'], r['MAJ_CAT'], str(r['SUB_VALUE'] or ''))
            dc_stk_map[k] = safe(r.get('DC_STK_Q'))

        pp_rows = []

        # PP sub-level computation — mirrors JS loop exactly
        for pp_key, trf_wk in pp_trf_agg.items():
            meta   = pp_meta[pp_key]
            RDC_CD = meta['RDC_CD'];  RDC_NM = meta['RDC_NM']
            MAJ_CAT = meta['MAJ_CAT']; SSN = meta['SSN']
            SUB_VAL = pp_key[2]

            prev_dc = dc_stk_map.get(pp_key, 0.0)

            for wi, week in enumerate(weeks):
                WEEK_ID   = week['WEEK_ID']
                FY_YEAR   = week['FY_YEAR']
                FY_WEEK   = week['FY_WEEK']
                YEAR_WEEK = week.get('YEAR_WEEK') or f"{FY_YEAR}-W{str(FY_WEEK).zfill(2)}"
                WK_ST_DT  = week.get('WK_ST_DT')
                WK_END_DT = week.get('WK_END_DT')

                PUR  = pp_trf_agg[pp_key].get(WEEK_ID, 0.0)
                CW   = pp_sale_agg[pp_key].get(WEEK_ID, 0.0)
                CW1  = pp_sale_agg[pp_key].get(week_ids[wi + 1], 0.0) if wi + 1 < len(weeks) else 0.0
                CW2  = pp_sale_agg[pp_key].get(week_ids[wi + 2], 0.0) if wi + 2 < len(weeks) else 0.0
                CW3  = pp_sale_agg[pp_key].get(week_ids[wi + 3], 0.0) if wi + 3 < len(weeks) else 0.0
                CW4  = pp_sale_agg[pp_key].get(week_ids[wi + 4], 0.0) if wi + 4 < len(weeks) else 0.0
                DISP = pp_disp_agg[pp_key].get(WEEK_ID, 0.0)
                DCCL = max(0.0, prev_dc - CW + PUR)
                MBQ  = CW1 + CW2 + CW3 + CW4

                pp_rows.append({
                    'LEVEL':            level,
                    'SUB_VALUE':        SUB_VAL,
                    'RDC_CD':           RDC_CD,
                    'RDC_NM':           RDC_NM,
                    'MAJ_CAT':          MAJ_CAT,
                    'SSN':              SSN,
                    'WEEK_ID':          WEEK_ID,
                    'FY_YEAR':          FY_YEAR,
                    'FY_WEEK':          FY_WEEK,
                    'WK_ST_DT':         WK_ST_DT,
                    'WK_END_DT':        WK_END_DT,
                    'YEAR_WEEK':        YEAR_WEEK,
                    'BGT_DISP_CL_Q':    DISP,
                    'CW_BGT_SALE_Q':    CW,
                    'CW1_BGT_SALE_Q':   CW1,
                    'CW2_BGT_SALE_Q':   CW2,
                    'CW3_BGT_SALE_Q':   CW3,
                    'CW4_BGT_SALE_Q':   CW4,
                    'BGT_PUR_Q_INIT':   PUR,
                    'BGT_DC_CL_STK_Q':  DCCL,
                    'BGT_DC_CL_MBQ':    MBQ,
                    'BGT_DC_MBQ_SALE':  MBQ,
                    'DC_STK_EXCESS_Q':  max(0.0, DCCL - MBQ),
                    'DC_STK_SHORT_Q':   max(0.0, MBQ - DCCL),
                })

                prev_dc = DCCL

        all_pp_rows.extend(pp_rows)

    return all_trf_rows, all_pp_rows
