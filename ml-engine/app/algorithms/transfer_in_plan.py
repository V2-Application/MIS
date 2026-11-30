"""
Transfer In Plan Algorithm
Exact port of planning-service/src/routes/transferInPlan.js POST /execute
Algorithm logic is unchanged — management verified values.
"""
import math
from ..utils.helpers import safe
from ..utils.ist import now_ist


WEEK_NUMS = list(range(1, 49))  # WK_1 .. WK_48 — the MSSQL wide tables' shape

# The Snowflake mirror's wide tables were widened to WK_53 (db-scripts/283) because
# the financial calendar has 53 fiscal weeks. dbo.* still has 48. So the week
# numbers are read off the ROW rather than from WEEK_NUMS: a 48-column MSSQL row
# and a 53-column Snowflake row both build correctly, and neither route can ask a
# table for a column it does not have. WEEK_NUMS stays 48 because the MSSQL routes
# use it to BUILD THEIR SELECT LIST, where widening it would be an invalid column.
def week_nums_of(row) -> list:
    """Fiscal week numbers present on a wide row, ascending."""
    return sorted(
        int(k[3:]) for k in row.keys()
        if str(k).upper().startswith('WK_') and str(k)[3:].isdigit()
    )


def compute_transfer_in(
    weeks,        # list of week dicts: WEEK_ID, FY_WEEK, FY_YEAR, YEAR_WEEK, WK_ST_DT, WK_END_DT
    combos,       # list of store×cat dicts: ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM, AREA, MAJ_CAT, BIN_CAP, BIN_CAP_DC_TEAM
    sale_map,     # {ST_CD: {MAJ_CAT: {FY_WEEK: qty}}}
    disp_map,     # {ST_CD: {MAJ_CAT: {FY_WEEK: qty}}}
    stk_map,      # {ST_CD: {MAJ_CAT: opening_qty}}
    hier_map,     # {MAJ_CAT: {SEG, DIV, SUB_DIV, MAJ_CAT_NM, SSN}}  (SSN drives shrink factor)
    cm1_days,     # float, default 14
    cm2_days,     # float, default 0
    created_by,   # str
    fy_label,     # str e.g. "2025"
):
    """
    Runs the TRF_IN computation.
    Returns list of row dicts (one per store × category × week).
    Column names match TRF_IN_PLAN table exactly.
    """
    results = []
    created_at = now_ist()

    for combo in combos:
        ST_CD  = combo['ST_CD']
        ST_NM  = combo['ST_NM']
        RDC_CD = combo.get('RDC_CD')
        RDC_NM = combo.get('RDC_NM')
        HUB_CD = combo.get('HUB_CD')
        HUB_NM = combo.get('HUB_NM')
        AREA   = combo.get('AREA')
        MAJ_CAT = combo['MAJ_CAT']

        # Season is category-level, sourced from the product hierarchy (master tab)
        hier = hier_map.get(MAJ_CAT, {})
        ssn  = hier.get('SSN') or 'OC'

        # Shrink factor: 1.0 for Summer/Pre-Summer, 0.5 for other seasons
        shrink_factor = 1.0 if ssn in ('S', 'PS') else 0.5

        # Opening stock chains from previous week's closing stock
        prev_cl_stk = safe(stk_map.get(ST_CD, {}).get(MAJ_CAT, 0))

        for wi, week in enumerate(weeks):
            WEEK_ID   = week['WEEK_ID']
            FY_WEEK   = week['FY_WEEK']
            FY_YEAR   = week['FY_YEAR']
            YEAR_WEEK = week.get('YEAR_WEEK') or f"{FY_YEAR}-W{str(FY_WEEK).zfill(2)}"
            WK_ST_DT  = week.get('WK_ST_DT')
            WK_END_DT = week.get('WK_END_DT')
            next_wk   = weeks[wi + 1] if wi + 1 < len(weeks) else None

            # ── Core algorithm (unchanged from JS) ──────────────────
            OP_STK    = prev_cl_stk
            shrinkage = round(round(OP_STK * 0.08) * shrink_factor)
            NET_CF    = max(OP_STK - shrinkage, 0)

            SALE_Q    = safe(sale_map.get(ST_CD, {}).get(MAJ_CAT, {}).get(FY_WEEK, 0))
            DISP_NEXT = safe(disp_map.get(ST_CD, {}).get(MAJ_CAT, {}).get(next_wk['FY_WEEK'], 0)) if next_wk else 0

            daily_sale = SALE_Q / 7
            MBQ        = DISP_NEXT + SALE_Q + (daily_sale * cm1_days) + (daily_sale * cm2_days)
            TRF_IN_Q   = max(0, MBQ + SALE_Q - NET_CF)
            CL_STK     = MBQ if (MBQ + SALE_Q > NET_CF) else max(NET_CF - SALE_Q, 0)
            EXCESS     = max(CL_STK - MBQ, 0)
            SHORT      = max(MBQ - CL_STK, 0)
            # ── End algorithm ────────────────────────────────────────

            results.append({
                'ST_CD':          ST_CD,
                'ST_NM':          ST_NM,
                'RDC_CD':         RDC_CD,
                'RDC_NM':         RDC_NM,
                'HUB_CD':         HUB_CD,
                'HUB_NM':         HUB_NM,
                'AREA':           AREA,
                'MAJ_CAT':        MAJ_CAT,
                'SSN':            ssn,
                'WEEK_ID':        WEEK_ID,
                'WK_ST_DT':       WK_ST_DT,
                'WK_END_DT':      WK_END_DT,
                'FY_YEAR':        FY_YEAR,
                'FY_WEEK':        FY_WEEK,
                'SEG':            hier.get('SEG'),
                'DIV':            hier.get('DIV'),
                'SUB_DIV':        hier.get('SUB_DIV'),
                'MAJ_CAT_NM':     hier.get('MAJ_CAT_NM') or MAJ_CAT,
                'OP_STK':         OP_STK,
                'SHRINKAGE':      shrinkage,
                'NET_CF':         NET_CF,
                'SALE_Q':         SALE_Q,
                'DISP_Q_NEXT':    DISP_NEXT,
                'MBQ':            MBQ,
                'TRF_IN_Q':       TRF_IN_Q,
                'CL_STK':         CL_STK,
                'BGT_DISP_CL_Q':  DISP_NEXT,
                'NET_ST_CL_STK_Q': CL_STK,
                'ST_CL_EXCESS_Q': EXCESS,
                'ST_CL_SHORT_Q':  SHORT,
                'CREATED_AT':     created_at,
                'CREATED_BY':     created_by or 'system',
                'FY':             fy_label,
                'YEAR_WEEK':      YEAR_WEEK,
                'COVER_DAYS_CM1': int(cm1_days),
                'COVER_DAYS_CM2': int(cm2_days),
            })

            # Chain closing stock to next week
            prev_cl_stk = CL_STK

    return results


def build_maps_from_records(sale_records, disp_records):
    """
    Convert flat DB records (ST_CD, MAJ_CAT, WK_1..WK_n) into nested maps.
    Week count is taken from the records, so 48 (MSSQL) and 53 (mirror) both work.
    Returns (sale_map, disp_map).
    """
    def _build(records):
        m = {}
        for row in records:
            st  = row['ST_CD']
            cat = row['MAJ_CAT']
            if st not in m:
                m[st] = {}
            m[st][cat] = {}
            for n in (week_nums_of(row) or WEEK_NUMS):
                val = row.get(f'WK_{n}')
                m[st][cat][n] = float(val) if val is not None else 0.0
        return m

    return _build(sale_records), _build(disp_records)
