"""
Sale Budget Computation Engine
Based on BRD: CALCULATING BUDGET SALE QTY, VALUE

Algorithm:
  For each STORE × MAJ_CAT × FY_WEEK combination:

  OLD STORE:
    REF5  = LYSP_BASE_VALUE / REF4_LYSP_VALUE * 100
    REF6  = REF5 * BASE_QTY
    REF7  = REF1_LYSP_VALUE / REF4_LYSP_VALUE * 100
    REF8  = REF7 * REF1_QTY
    REF9  = REF2_LYSP_VALUE / REF4_LYSP_VALUE * 100
    REF10 = REF9 * REF2_QTY
    REF11 = REF3_LYSP_VALUE / REF4_LYSP_VALUE * 100
    REF12 = REF11 * REF3_QTY
    REF13 = REF4_LYSP_QTY * 0.80
    REF14 = REF3_AVG_LYSP_QTY * 0.80
    BUDGET_QTY (REF5_OUT) = MAX(REF6, REF8, REF10, REF12, REF13, REF14, 0)

  NEW STORE (group by State + MAJ_CAT, use avg of OLD stores in same state):
    REF15 = AVG_BUDGET_WEEK_LYSP / AVG_BASE_WEEK_LYSP * 100
    REF16 = REF15 * AVG_BASE_QTY
    REF17 = AVG_BUDGET_WEEK_LYSP / AVG_REF1_WEEK_LYSP * 100
    REF18 = REF17 * AVG_REF1_QTY
    REF19 = AVG_BUDGET_WEEK_LYSP / AVG_REF2_WEEK_LYSP * 100
    REF20 = REF19 * AVG_REF2_QTY
    REF21 = AVG_BUDGET_WEEK_LYSP / AVG_REF3_WEEK_LYSP * 100
    REF22 = REF21 * AVG_REF3_QTY
    BUDGET_QTY = MAX(REF16, REF18, REF20, REF22, 0)

  BUDGET_VALUE = BUDGET_QTY * ASP (from ST_MASTER)
"""

import pandas as pd
import numpy as np
import logging

logger = logging.getLogger(__name__)


def safe_div(numerator, denominator, default=0.0):
    """Safe percentage: (a / b) * 100"""
    if denominator and denominator != 0:
        return (numerator or 0) / denominator * 100
    return default


def compute_old_store(row):
    """Compute REF5–REF14 and BUDGET_QTY for a single OLD-store row."""
    ref4_lysp_val = row.get('lysp_base_value') or 0

    algo5  = safe_div(row.get('lysp_base_value', 0),  ref4_lysp_val)
    algo6  = algo5 * (row.get('base_qty', 0) or 0) / 100

    algo7  = safe_div(row.get('lysp_ref1_value', 0),  ref4_lysp_val)
    algo8  = algo7 * (row.get('ref1_qty', 0) or 0) / 100

    algo9  = safe_div(row.get('lysp_ref2_value', 0),  ref4_lysp_val)
    algo10 = algo9 * (row.get('ref2_qty', 0) or 0) / 100

    algo11 = safe_div(row.get('lysp_ref3_value', 0),  ref4_lysp_val)
    algo12 = algo11 * (row.get('ref3_qty', 0) or 0) / 100

    algo13 = (row.get('lysp_base_qty', 0) or 0) * 0.80
    algo14 = (row.get('lysp_ref3_avg_qty', 0) or 0) * 0.80

    budget_qty = max(algo6, algo8, algo10, algo12, algo13, algo14, 0)

    return {
        'algo_ref5': algo5, 'algo_ref6': algo6,
        'algo_ref7': algo7, 'algo_ref8': algo8,
        'algo_ref9': algo9, 'algo_ref10': algo10,
        'algo_ref11': algo11, 'algo_ref12': algo12,
        'algo_ref13': algo13, 'algo_ref14': algo14,
        'budget_qty': budget_qty,
    }


def compute_new_store(row, state_avgs):
    """Compute REF15–REF22 and BUDGET_QTY for a NEW store using state+majcat averages."""
    key = (row.get('state', ''), row.get('maj_cat', ''))
    avgs = state_avgs.get(key, {})

    avg_base_lysp = avgs.get('avg_lysp_base_value', 0) or 0

    algo15 = safe_div(avgs.get('avg_lysp_base_value', 0), avg_base_lysp)
    algo16 = algo15 * (avgs.get('avg_base_qty', 0) or 0) / 100

    algo17 = safe_div(avgs.get('avg_lysp_ref1_value', 0), avg_base_lysp)
    algo18 = algo17 * (avgs.get('avg_ref1_qty', 0) or 0) / 100

    algo19 = safe_div(avgs.get('avg_lysp_ref2_value', 0), avg_base_lysp)
    algo20 = algo19 * (avgs.get('avg_ref2_qty', 0) or 0) / 100

    algo21 = safe_div(avgs.get('avg_lysp_ref3_value', 0), avg_base_lysp)
    algo22 = algo21 * (avgs.get('avg_ref3_qty', 0) or 0) / 100

    budget_qty = max(algo16, algo18, algo20, algo22, 0)

    return {
        'algo_ref15': algo15, 'algo_ref16': algo16,
        'algo_ref17': algo17, 'algo_ref18': algo18,
        'algo_ref19': algo19, 'algo_ref20': algo20,
        'algo_ref21': algo21, 'algo_ref22': algo22,
        'budget_qty': budget_qty,
    }


def compute_sale_budget(data_df: pd.DataFrame, store_master_df: pd.DataFrame) -> pd.DataFrame:
    """
    Main computation function.

    data_df columns expected:
        st_cd, st_nm, maj_cat, ssn, fy_week, store_status, state,
        base_qty, base_value,
        ref1_qty, ref1_value,
        ref2_qty, ref2_value,
        ref3_qty, ref3_value,
        lysp_base_qty, lysp_base_value, lysp_base_gm,
        lysp_ref1_qty, lysp_ref1_value,
        lysp_ref2_qty, lysp_ref2_value,
        lysp_ref3_qty, lysp_ref3_value, lysp_ref3_gm,
        lysp_ref3_avg_qty,
        lysp_avg_stock_qty, lysp_avg_stock_val

    store_master_df columns: st_cd, asp
    """
    df = data_df.copy()

    # Merge ASP from store master
    asp_map = store_master_df.set_index('st_cd')['asp'].to_dict()
    df['asp'] = df['st_cd'].map(asp_map)

    results = []

    # Pre-compute state+majcat averages for OLD stores (used for NEW store algo)
    old_stores = df[df['store_status'].str.upper() == 'OLD']
    state_avgs = {}
    for (state, maj_cat), grp in old_stores.groupby(['state', 'maj_cat']):
        state_avgs[(state, maj_cat)] = {
            'avg_base_qty':         grp['base_qty'].mean(),
            'avg_ref1_qty':         grp['ref1_qty'].mean(),
            'avg_ref2_qty':         grp['ref2_qty'].mean(),
            'avg_ref3_qty':         grp['ref3_qty'].mean(),
            'avg_lysp_base_value':  grp['lysp_base_value'].mean(),
            'avg_lysp_ref1_value':  grp['lysp_ref1_value'].mean(),
            'avg_lysp_ref2_value':  grp['lysp_ref2_value'].mean(),
            'avg_lysp_ref3_value':  grp['lysp_ref3_value'].mean(),
        }

    for _, row in df.iterrows():
        r = row.to_dict()
        status = str(r.get('store_status', '')).upper()

        if status == 'OLD':
            algo = compute_old_store(r)
        else:
            algo = compute_new_store(r, state_avgs)

        budget_qty   = algo['budget_qty']
        asp          = r.get('asp') or 0
        budget_value = budget_qty * asp

        result = {**r, **algo, 'budget_qty': budget_qty, 'budget_value': budget_value}
        results.append(result)

    return pd.DataFrame(results)
