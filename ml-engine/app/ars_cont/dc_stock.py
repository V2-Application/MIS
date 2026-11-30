"""
dc_stock.py — DC stock in the company row (Execute "Stock rule" = Open Stock S.TOTAL).

Under that rule history_sql also returns the DCs' S.TOTAL stock, as sites 'DC:<code>'.
A DC belongs to no store, so its rows match nothing in MASTER_HIER x MASTER_STORE_PLAN and
never reach a store row; this adds them to the company row's stock — per MAJ_CAT x
grouping value, summed over DCs, already averaged over the preset's months exactly like
a store's — before the company KPIs are computed. Under the ARS rule there are no 'DC:'
rows and this returns the company frame untouched. Not part of ARS: called from the
generated algo.py at one marked line (scripts/gen_ars_cont_algo.py).
"""
import pandas as pd

from .constants import DC_PREFIX

STOCK_COLS = ["OP_STK_Q", "OP_STK_V", "CL_STK_Q", "CL_STK_V"]


def add_dc_stock(df_agg: pd.DataFrame, df_data: pd.DataFrame, grouping_column: str) -> pd.DataFrame:
    if df_agg is None or df_agg.empty or df_data is None or df_data.empty or "ST_CD" not in df_data.columns:
        return df_agg
    dc = df_data[df_data["ST_CD"].astype(str).str.startswith(DC_PREFIX)]
    cols = [c for c in STOCK_COLS if c in dc.columns and c in df_agg.columns]
    if dc.empty or not cols:
        return df_agg
    keys = ["MAJ_CAT", grouping_column]
    add = dc.groupby(keys, dropna=False)[cols].sum().reset_index().rename(columns={c: f"_dc_{c}" for c in cols})
    out = df_agg.merge(add, on=keys, how="left")
    for c in cols:
        out[c] = out[c] + out[f"_dc_{c}"].fillna(0)
    return out.drop(columns=[f"_dc_{c}" for c in cols])
