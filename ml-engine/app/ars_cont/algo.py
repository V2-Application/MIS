"""
algo.py — the Contribution % algorithm, copied from ARS.

GENERATED from ars_prod/backend/app/api/v1/endpoints/contrib.py (lines 526-590 and
670-1387) on 2026-10-27, function for function. The ONLY edits are at the eight places
contrib.py talked to SQL Server: each now calls the ``repo`` (app/ars_cont/repo.py) that
returns the same frame from Snowflake, so every such place is a call on ``repo``. Names
lost their leading underscore because other modules import them. Lines marked [DFS]
are not ARS: add_dc_stock (dc_stock.py), a no-op under the ARS stock rule; the 4-decimal
initial KPIs; and Execute "Average over" = all (repo.avg_mode), a no-op under 'sold'.

Do not "improve" anything below. Every rounding, float32 cast, NaN mask and threshold is
ARS's, and parity with ARS is the whole point (scripts/ars_cont_parity.py).
"""
import gc
import json
import logging
import time
from datetime import datetime

import numpy as np
import pandas as pd

from .constants import NUMERIC_SQL_TYPES, TABLE_PREFIX
from .dc_stock import add_dc_stock

logger = logging.getLogger(__name__)


def compute_kpis(df, avg_days, grouping_column):
    """Compute all KPI columns on a DataFrame (store or company level)."""
    Q, V = 1000.0, 100000.0
    num_cols = df.select_dtypes(include="number").columns
    df[num_cols] = df[num_cols].astype("float32")

    op_q, cl_q = df['OP_STK_Q'], df['CL_STK_Q']
    op_v, cl_v = df['OP_STK_V'], df['CL_STK_V']

    df['0001_STK_Q'] = np.where((op_q==0)&(cl_q==0), 0, (op_q+cl_q)/np.where((op_q!=0)&(cl_q!=0), 2, 1))
    df['0001_STK_V'] = np.where((op_v==0)&(cl_v==0), 0, (op_v+cl_v)/np.where((op_v!=0)&(cl_v!=0), 2, 1))

    df['FIX'] = df['0001_STK_Q']*Q / np.where(df['AVG_DNSTY']!=0, df['AVG_DNSTY'], 1)
    df['DISP_AREA'] = np.maximum(df['APF']*df['FIX'], np.where(df['SALE_V']>0, 1, 0))
    df['GM_%'] = df['GM_V'] / np.where(df['SALE_V']!=0, df['SALE_V'], 1)

    pdsq = np.where(df['SALE_Q']>0, df['SALE_Q']/avg_days, 0)*Q
    pdsv = np.where(df['SALE_V']>0, df['SALE_V']/avg_days, 0)*V

    df['STR'] = np.where(pdsq==0, 0, df['0001_STK_Q']/pdsq*Q)
    df['SALES PSF'] = np.where(df['DISP_AREA']==0, 0, pdsv/df['DISP_AREA'])

    group_cols = ['MAJ_CAT']
    if 'ST_CD' in df.columns:
        group_cols.insert(0, 'ST_CD')

    grp = df.groupby(group_cols, dropna=False)
    sv_sum = grp['SALE_V'].transform('sum')
    da_sum = grp['DISP_AREA'].transform('sum')
    gv_sum = grp['GM_V'].transform('sum')

    df['SALE_PSF_MJ'] = np.where(da_sum==0, 0, (sv_sum*V/da_sum)/avg_days)
    df['SALES_PSF_ACH%'] = np.where(df['SALE_PSF_MJ']==0, 0, df['SALES PSF']/df['SALE_PSF_MJ'])
    df['GM PSF'] = np.where(df['DISP_AREA']==0, 0, (df['GM_V']*V/df['DISP_AREA'])/avg_days)
    df['GM_PSF_MJ'] = np.where(da_sum==0, 0, (gv_sum*V/da_sum)/avg_days)
    gm_psf_clip = np.maximum(df['GM PSF'], 0)
    gm_psf_mj_clip = np.maximum(df['GM_PSF_MJ'], 0)
    df['GM_PSF_ACH%'] = np.where(gm_psf_mj_clip==0, 0, gm_psf_clip/gm_psf_mj_clip)

    # Contribution %
    pos_mask_stk = df['0001_STK_Q'] > 0
    pos_mask_sal = df['SALE_V'] > 0
    stk_sum = df.loc[pos_mask_stk].groupby(group_cols)['0001_STK_Q'].transform('sum')
    sal_sum = df.loc[pos_mask_sal].groupby(group_cols)['SALE_V'].transform('sum')
    df['STOCK_CONT%'] = np.where(~pos_mask_stk, 0, df['0001_STK_Q']/stk_sum)
    df['SALE_CONT%'] = np.where(~pos_mask_sal, 0, df['SALE_V']/sal_sum)

    # ALGO
    gr = 2 if grouping_column == 'M_VND_CD' else 1
    algo_raw = df['SALE_CONT%'] * np.where(df['SALE_CONT%']<0.05, 5.0, 3.0)
    algo_adj = df['SALE_CONT%'] * (1 + (df['GM_PSF_ACH%']-1)*gr)
    df['ALGO'] = np.minimum(algo_raw, np.maximum(np.maximum(algo_adj, df['SALE_CONT%']*0.5), 0))
    algo_sum = grp['ALGO'].transform('sum')
    df['INITIAL AUTO CONT%'] = np.where(algo_sum==0, 0, df['ALGO']/algo_sum)

    # Normalize
    df.replace([np.inf, -np.inf], np.nan, inplace=True)
    kpi_cols = ['0001_STK_Q','0001_STK_V','FIX','DISP_AREA','GM_%','STR','SALES PSF',
                'SALE_PSF_MJ','SALES_PSF_ACH%','GM PSF','GM_PSF_MJ','GM_PSF_ACH%',
                'STOCK_CONT%','SALE_CONT%','ALGO','INITIAL AUTO CONT%']
    for col in kpi_cols:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0).round(4)   # [DFS] ARS: round(2)
    return df


def process_single_preset(repo, preset_name, preset_cfg, majcats, grouping_column,
                           avg_density, apf, df_master_cache=None, base_data=None):
    """Process one preset: slice base data → merge → KPI → return (detail_df, agg_df, timing, df_master).

    df_master_cache: reuse master query result across presets (big optimization).
    base_data: pre-loaded inner-aggregated stock data shared across presets.
               Each preset filters this in pandas and does the OUTER AVG step,
               replacing N full scans of COUNT_STOCK_DATA_18M with one shared pull.
    """
    timing = {}
    where_parts = []
    if majcats:
        safe = "','".join(m.replace("'","''") for m in majcats)
        where_parts.append(f"MAJ_CAT IN ('{safe}')")
    where_clause = " AND ".join(where_parts) if where_parts else "1=1"

    months = preset_cfg.get("months", [])
    kpi_type = preset_cfg.get("kpi_type", "L30D")
    avg_days = preset_cfg.get("avg_days", 30)

    grouping_dtype = repo.grouping_dtype(grouping_column)

    # Step 1: Pull this preset's slice from the shared base data (computed once
    # at the job level in _load_base_kpi_data). Replaces the per-preset SQL.
    # The OUTER AVG step happens here in pandas using the same NULLIF /
    # CASE-WHEN-SALE_Q rules the SQL had — see the masking block below.
    #
    # IMPORTANT: do NOT round the per-row inputs — values are in lakhs and
    # often < 0.005, which would round to 0.00 and hide real contribution at
    # the company level. Final 2-dp rounding happens at the end of _compute_kpis.
    t = time.time()
    gcols = ['ST_CD', 'MAJ_CAT', grouping_column]
    avg_cols_zero  = ['OP_STK_Q', 'OP_STK_V', 'CL_STK_Q', 'CL_STK_V']
    avg_cols_sale  = ['SALE_Q', 'SALE_V', 'GM_V']
    all_avg_cols   = avg_cols_zero + avg_cols_sale

    if base_data is None or base_data.empty:
        df_data = pd.DataFrame(columns=gcols + all_avg_cols)
    else:
        # Filter to this preset's KPI / STOCK_DATE rows.
        if kpi_type == "L7D" or preset_name == "L7D":
            slice_df = base_data[base_data['KPI'] == 'L7D']
        elif kpi_type == "L30D" or preset_name == "L30D":
            slice_df = base_data[base_data['KPI'] == 'L30D']
        else:
            slice_df = base_data[
                (base_data['KPI'] == 'L18M')
                & (base_data['STOCK_DATE'].astype(str).isin([str(m) for m in months]))
            ]

        if slice_df.empty:
            df_data = pd.DataFrame(columns=gcols + all_avg_cols)
        else:
            # Apply masks that reproduce SQL's NULLIF / CASE-WHEN semantics.
            #   AVG(NULLIF(col, 0))                       → mean ignoring zero rows of that col
            #   AVG(CASE WHEN SALE_Q <> 0 THEN col END)   → mean over rows where SALE_Q != 0
            masked = slice_df.copy()
            sale_zero_mask = (masked['SALE_Q'] == 0)
            for c in avg_cols_zero:
                if c in masked.columns:
                    masked.loc[masked[c] == 0, c] = np.nan
            for c in avg_cols_sale:
                if c in masked.columns:
                    masked.loc[sale_zero_mask, c] = np.nan

            df_data = (
                masked.groupby(gcols, dropna=False)[all_avg_cols]
                      .mean()      # pandas .mean() skips NaN, matching SQL AVG ignoring NULLs
                      .reset_index()
            )
            if getattr(repo, 'avg_mode', 'sold') == 'all':   # [DFS] true average: total / months (ARS: sold months)
                n_months = max(int(slice_df['STOCK_DATE'].nunique()), 1)
                tot = slice_df.groupby(gcols, dropna=False)[avg_cols_sale].sum().reset_index()
                df_data = df_data.drop(columns=avg_cols_sale).merge(tot, on=gcols, how='left')
                df_data[avg_cols_sale] = df_data[avg_cols_sale] / n_months
    timing["sql_data"] = round(time.time()-t, 2)

    if df_data.empty:
        return pd.DataFrame(), pd.DataFrame(), timing, df_master_cache

    # Step 2: Master hierarchy (CROSS JOIN) — cached across presets
    t = time.time()
    if df_master_cache is not None:
        df_master = df_master_cache.copy()
        timing["sql_master"] = 0  # cached
    else:
        hier_cols_list = repo.master_columns(grouping_column)
        if not hier_cols_list:
            return pd.DataFrame(), pd.DataFrame(), timing, None
        # [port] MASTER_HIER_<gc> x MASTER_STORE_PLAN, MAJ_CAT-filtered (repo.master_grid)
        df_master = repo.master_grid(grouping_column, majcats)
        timing["sql_master"] = round(time.time()-t, 2)

    hier_cols_list = repo.master_columns(grouping_column)

    # Step 3: Merge
    t = time.time()
    for col in ['ST_CD', 'MAJ_CAT']:
        df_master[col] = df_master[col].astype(str).str.strip()
        df_data[col] = df_data[col].astype(str).str.strip()

    if grouping_dtype and grouping_dtype.lower() in NUMERIC_SQL_TYPES:
        df_master[grouping_column] = pd.to_numeric(df_master[grouping_column], errors='coerce')
        df_data[grouping_column] = pd.to_numeric(df_data[grouping_column], errors='coerce')
    else:
        df_master[grouping_column] = df_master[grouping_column].astype(str).str.strip()
        df_data[grouping_column] = df_data[grouping_column].astype(str).str.strip()

    df_merged = pd.merge(df_master, df_data, on=['ST_CD','MAJ_CAT', grouping_column], how='left').fillna(0)
    if df_merged.empty:
        return pd.DataFrame(), pd.DataFrame(), timing, df_master

    df_merged = pd.merge(df_merged, avg_density[['MAJ_CAT','AVG_DNSTY']], on='MAJ_CAT', how='left')
    df_merged = pd.merge(df_merged, apf, on='ST_CD', how='left')
    timing["merge"] = round(time.time()-t, 2)

    # Step 4: Aggregation (company-level)
    t = time.time()
    apf_cols = apf.columns.tolist()
    exclude_agg = set(['ST_NM','AVG_DNSTY'] + apf_cols)
    agg_map = {c:'sum' for c in df_merged.columns if c not in hier_cols_list and c not in exclude_agg}
    df_agg = df_merged.groupby(hier_cols_list, dropna=False).agg(agg_map).reset_index()
    df_agg = add_dc_stock(df_agg, df_data, grouping_column)   # [DFS] DC stock -> company row only (dc_stock.py)
    try:
        df_agg = pd.merge(df_agg, avg_density[['MAJ_CAT','AVG_DNSTY']], on='MAJ_CAT', how='left')
        df_agg['APF'] = 25
    except Exception:
        pass
    timing["aggregate"] = round(time.time()-t, 2)

    # Step 5: Compute KPIs
    t = time.time()
    df_detail = compute_kpis(df_merged, avg_days, grouping_column)
    if not df_agg.empty:
        df_agg = compute_kpis(df_agg, avg_days, grouping_column)
    timing["kpi"] = round(time.time()-t, 2)

    return df_detail, df_agg, timing, df_master


def combine_dataframes(dataframes, is_aggregated, grouping_column, repo):
    """Combine preset results horizontally on shared merge keys."""
    if not dataframes:
        return pd.DataFrame()

    fix_cols = repo.master_columns(grouping_column)
    avg_density = repo.avg_density()
    apf = repo.store_plan()
    apf_columns = apf.columns.tolist()

    if is_aggregated:
        all_common = fix_cols + [grouping_column, 'AVG_DNSTY'] + apf_columns
    else:
        all_common = ['ST_CD','ST_NM'] + fix_cols + [grouping_column, 'AVG_DNSTY'] + apf_columns

    merge_keys = list(dict.fromkeys(
        c for c in all_common
        if all(df is not None and not df.empty and c in df.columns for df in dataframes.values())
    ))
    if not merge_keys:
        return pd.DataFrame()

    dfs = []
    for preset_name, df in dataframes.items():
        if df is None or df.empty:
            continue
        df = df.copy().loc[:, ~df.columns.duplicated()]
        df = df.drop_duplicates(subset=merge_keys)
        rename = {c: f"{c}|{preset_name}" for c in df.columns if c not in merge_keys}
        df = df.rename(columns=rename)
        df = df[merge_keys + list(rename.values())]
        num = df.select_dtypes(include="number").columns
        df[num] = df[num].astype("float32")
        dfs.append(df)

    if not dfs:
        return pd.DataFrame()

    combined = dfs[0]
    for d in dfs[1:]:
        combined = combined.merge(d, on=merge_keys, how="outer", copy=False, sort=False)
        gc.collect()

    combined["Generated_Date"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    return combined


def apply_auto_cont_derivations(df, repo=None, vendor_col=None):
    """Append `AUTO CONT% 2` and `AUTO CONT% (FINAL)` columns derived from the mapping output.

    Input-column resolution (in priority order):
      1. The `col_name` of the most-recently-added row in `Cont_mapping_assignments`
         (max id). This means whatever name the user typed in the Assignments UI
         is automatically the input — no hardcoding.
      2. Fallback: known names `AUTO CONT%` / `AUTO SEG CONT%` (case-insensitive)
         for backward compatibility with data created before this change.

    AUTO CONT% 2:
        input    when  ACT_INACT == 'ACT'  AND  input >= 0.01
        0        otherwise

    AUTO CONT% (FINAL):
        Row's AUTO CONT% 2 / SUM(AUTO CONT% 2 within same (RDC_CD, MAJ_CAT) bucket).
        Within every (RDC_CD, MAJ_CAT), all rows' AUTO CONT% (FINAL) add up to 100%.
        Falls back to MAJ_CAT-only grouping if RDC_CD is missing.
    """
    if df is None or df.empty:
        return df

    # Default to zero so the pipeline can't NPE on missing inputs
    df['AUTO CONT% 2']        = 0.0
    df['AUTO CONT% (FINAL)']  = 0.0
    df['BGT CONT% (FINAL)']   = 0.0

    # 1) Try the user-selected active assignment first; fall back to most-recent (highest id)
    input_col = None
    if repo is not None:
        try:
            # Active first, then the rest, each by id desc (repo.assignment_col_names)
            assignment_cols = repo.assignment_col_names()
            # Pick the first one that actually exists in df (case-insensitive)
            lower_map = {c.lower(): c for c in df.columns}
            for name in assignment_cols:
                hit = lower_map.get(name.lower())
                if hit:
                    input_col = hit
                    break
        except Exception as e:
            logger.warning(f"[contrib] Could not query CONT_MAPPING_ASSIGNMENTS for AUTO CONT% input: {e}")

    # 2) Fallback to the canonical names for backward compatibility
    if input_col is None:
        lower_map = {c.lower(): c for c in df.columns}
        input_col = next((lower_map[k] for k in ('auto cont%', 'auto seg cont%') if k in lower_map), None)

    if not input_col:
        logger.info("[contrib] No mapping-output column found for AUTO CONT% 2 derivation. "
                    "AUTO CONT% 2 / (FINAL) left at 0. Configure an assignment in Mappings.")
        return df

    auto_seg = pd.to_numeric(df[input_col], errors='coerce').fillna(0)

    if 'ACT_INACT' in df.columns:
        act = df['ACT_INACT'].astype(str).str.strip().str.upper().eq('ACT')
    else:
        act = pd.Series(True, index=df.index)

    df['AUTO CONT% 2'] = np.where(act & (auto_seg >= 0.01), auto_seg, 0.0)

    if 'MAJ_CAT' not in df.columns:
        logger.warning("[contrib] MAJ_CAT missing — AUTO CONT% (FINAL) left at 0.")
        return df

    auto2 = pd.to_numeric(df['AUTO CONT% 2'], errors='coerce').fillna(0)

    # Sum AUTO CONT% 2 within (RDC_CD, MAJ_CAT) when RDC_CD is available; else within MAJ_CAT only
    group_cols = [c for c in ['RDC_CD', 'MAJ_CAT'] if c in df.columns]
    if not group_cols:
        return df
    grp_sum = auto2.groupby([df[c] for c in group_cols], dropna=False).transform('sum')

    df['AUTO CONT% (FINAL)'] = np.where(
        grp_sum == 0, 0.0,
        auto2 / grp_sum.replace(0, np.nan),
    )
    df['AUTO CONT% (FINAL)'] = pd.to_numeric(df['AUTO CONT% (FINAL)'], errors='coerce').fillna(0).round(4)
    df['AUTO CONT% 2']       = df['AUTO CONT% 2'].round(4)

    # ── BGT CONT% (FINAL) ──────────────────────────────────────────────────
    # Per row, decide based on the SUM of MERCH_INPUT within the chosen group:
    #   if group_sum > 0  → BGT CONT% (FINAL) = this row's MERCH_INPUT
    #   else              → BGT CONT% (FINAL) = this row's AUTO CONT% (FINAL)
    #
    # Grouping rules:
    #   - Store-level table (ST_CD present) + vendor_col known → (MAJ_CAT, vendor_col)
    #     so the merch decision is per (MAJCAT, vendor) — same decision across all
    #     stores carrying that vendor in that MAJCAT.
    #   - Otherwise                                            → MAJ_CAT only
    #     (company-level behaviour unchanged).
    df['BGT CONT% (FINAL)'] = 0.0
    if 'MAJ_CAT' in df.columns and 'MERCH_INPUT' in df.columns:
        merch = pd.to_numeric(df['MERCH_INPUT'], errors='coerce').fillna(0)
        store_level = 'ST_CD' in df.columns
        use_vendor  = store_level and vendor_col and vendor_col in df.columns
        if use_vendor:
            group_keys = [df['MAJ_CAT'], df[vendor_col]]
        else:
            group_keys = [df['MAJ_CAT']]
        merch_grp_sum = merch.groupby(group_keys, dropna=False).transform('sum')
        df['BGT CONT% (FINAL)'] = np.where(
            merch_grp_sum > 0,
            merch,
            pd.to_numeric(df['AUTO CONT% (FINAL)'], errors='coerce').fillna(0),
        )
        df['BGT CONT% (FINAL)'] = pd.to_numeric(df['BGT CONT% (FINAL)'], errors='coerce').fillna(0).round(4)
        if use_vendor:
            logger.debug(f"[contrib] BGT CONT% (FINAL) grouped by (MAJ_CAT, {vendor_col}) — store-level table")
    else:
        logger.warning("[contrib] MAJ_CAT or MERCH_INPUT missing — BGT CONT% (FINAL) left at 0.")

    # ── Trim intermediate columns from store-level output ──────────────────
    # At store level the calculation for these columns isn't meaningful —
    # only BGT CONT% (FINAL) is kept, and it's inherited from the company
    # table downstream. Company tables keep all columns unchanged.
    if 'ST_CD' in df.columns:
        drop_cols = ['AUTO CONT% 2', 'AUTO CONT% (FINAL)']
        if input_col and input_col in df.columns and input_col not in ('MAJ_CAT', 'ST_CD', 'MERCH_INPUT'):
            drop_cols.append(input_col)
        df.drop(columns=[c for c in drop_cols if c in df.columns], inplace=True, errors='ignore')

    return df


def inherit_company_bgt_final(df_store, df_company_mem, repo, gc_col):
    """Overwrite df_store['BGT CONT% (FINAL)'] with the value from the company-level
    table for the same (MAJ_CAT, vendor) pair. This propagates the merchant's
    national decision down to every store row carrying that vendor.

    Lookup priority:
      1. `df_company_mem` (in-memory company frame from the same run, target=Both)
      2. Latest `Cont_Percentage_<gc>_CO_<month>` table in DB (target=Store standalone)
      3. None → fall back to df_store's locally-computed BGT CONT% (FINAL)

    Required columns in df_store: MAJ_CAT, vendor_col (=gc_col), BGT CONT% (FINAL).
    If any are missing, df_store is returned unchanged.

    Returns (df_store, inherited: bool). The flag is True only when a real
    company source was found and at least one row's BGT CONT% (FINAL) was
    overwritten — used to gate the V-0015 store contribution chain.
    """
    if df_store is None or df_store.empty:
        return df_store, False
    if 'BGT CONT% (FINAL)' not in df_store.columns:
        return df_store, False
    if 'MAJ_CAT' not in df_store.columns or not gc_col or gc_col not in df_store.columns:
        logger.info("[contrib] Cannot inherit company BGT CONT% (FINAL) — MAJ_CAT or grouping column missing in store frame.")
        return df_store, False

    company_bgt = None
    source = None
    needed = ['MAJ_CAT', gc_col, 'BGT CONT% (FINAL)']

    if df_company_mem is not None and not df_company_mem.empty and all(c in df_company_mem.columns for c in needed):
        company_bgt = df_company_mem[needed].copy()
        source = "in-memory company df"
    else:
        # Q1b: tables are now timestamped per execution (YYYY_MM_DD_HHMM), so
        # there's no single "this month's" CO table. Find the LATEST one for
        # this gc by lexicographic name DESC — the suffix is zero-padded so
        # name sort = chronological. Falls back to legacy YYYY_MM tables too.
        safe_gc = gc_col.upper().replace(' ', '_').replace('-', '_')
        co_table = None
        try:
            row = repo.latest_company_table(gc_col)
            if not row:
                logger.info(
                    f"[contrib] No company table matching '{TABLE_PREFIX}_{safe_gc}_CO_*' — "
                    "store BGT CONT% (FINAL) keeps local value."
                )
                return df_store, False
            co_table = row
            company_bgt = repo.read_table(co_table, ["MAJ_CAT", gc_col, "BGT CONT% (FINAL)"])
            source = co_table
        except Exception as e:
            logger.warning(f"[contrib] Could not read company table for inheritance: {e}")
            return df_store, False

    if company_bgt is None or company_bgt.empty:
        return df_store, False

    # Type-align merge keys
    df_store['MAJ_CAT'] = df_store['MAJ_CAT'].astype(str).str.strip()
    df_store[gc_col]    = df_store[gc_col].astype(str).str.strip()
    company_bgt['MAJ_CAT'] = company_bgt['MAJ_CAT'].astype(str).str.strip()
    company_bgt[gc_col]    = company_bgt[gc_col].astype(str).str.strip()

    # Drop duplicate (MAJ_CAT, vendor) pairs on the company side (defensive)
    company_bgt = company_bgt.drop_duplicates(subset=['MAJ_CAT', gc_col])
    company_bgt = company_bgt.rename(columns={'BGT CONT% (FINAL)': '_co_bgt_final'})

    before_cols = list(df_store.columns)
    df_store = df_store.merge(company_bgt, on=['MAJ_CAT', gc_col], how='left')
    co_vals = pd.to_numeric(df_store['_co_bgt_final'], errors='coerce')
    df_store['BGT CONT% (FINAL)'] = np.where(
        co_vals.notna(),
        co_vals,
        pd.to_numeric(df_store['BGT CONT% (FINAL)'], errors='coerce').fillna(0),
    )
    df_store['BGT CONT% (FINAL)'] = pd.to_numeric(df_store['BGT CONT% (FINAL)'], errors='coerce').fillna(0).round(4)
    df_store.drop(columns=['_co_bgt_final'], inplace=True, errors='ignore')

    matched = int(co_vals.notna().sum())
    logger.info(f"[contrib] BGT CONT% (FINAL) inherited from {source}: {matched}/{len(df_store)} store rows updated")
    return df_store, matched > 0


def apply_store_contribution_chain(df, repo=None, vendor_col=None):
    """V-0015 store-level contribution chain (sheet ST-MJ-CAT-SEG).

    Runs only when ST_CD is present (store-level dataframe). Produces 13 columns
    that match the V-0015 store sheet, in the order they appear there:

        NAT CONT%, NAT CONT% @ MAJ,
        AUTO CONT%-1, BGT CONT%, RMN AUTO,
        BGT CONT%@MAJ_CAT, RMN AUTO @ MAJCAT, ALGO, AUTO CONT%-2,
        OLD ST CONT%,
        INT ST CONT%, INT-2 ST CONT%, FINAL ST CONT%

    NEW-store pipeline (AQ..BC in the Excel) is computed internally and the
    intermediate columns are NOT surfaced. Only the OLD-pipeline visible cols
    and the final INT/INT-2/FINAL stay.

    Inputs required in df:
        STATUS, SSN, ST_CD, MAJ_CAT, RNG_SEG, LISTING,
        REF_GRP_NEW, REF_GRP_OLD,
        BGT CONT% (FINAL) (will be renamed to NAT CONT%),
        INITIAL AUTO CONT%|<period> for L7D, L30D, SSN_TLM, SSN-2.
    """
    if df is None or df.empty or 'ST_CD' not in df.columns:
        return df
    if 'MAJ_CAT' not in df.columns:
        logger.warning("[contrib] Store chain skipped — MAJ_CAT missing")
        return df

    # ── NAT CONT% (renamed from inherited 'BGT CONT% (FINAL)') ──
    if 'BGT CONT% (FINAL)' in df.columns:
        df['NAT CONT%'] = pd.to_numeric(df['BGT CONT% (FINAL)'], errors='coerce').fillna(0).astype(float)
    elif 'NAT CONT%' not in df.columns:
        df['NAT CONT%'] = 0.0
    nat = pd.to_numeric(df['NAT CONT%'], errors='coerce').fillna(0).astype(float)

    # ── STATUS / SSN / LISTING input series ──
    status = df['STATUS'].astype(str).str.strip().str.upper() if 'STATUS' in df.columns else pd.Series([''] * len(df), index=df.index)
    is_old  = status.eq('OLD')
    is_new  = status.eq('NEW')
    is_old1 = status.eq('OLD-1')
    is_upc  = status.eq('UPC')

    ssn = df['SSN'].astype(str).str.strip().str.upper() if 'SSN' in df.columns else pd.Series([''] * len(df), index=df.index)
    is_w_pw = ssn.isin(['W', 'PW'])
    is_sao  = ssn.isin(['S', 'A', 'OC'])

    if 'LISTING' in df.columns:
        listing = pd.to_numeric(df['LISTING'], errors='coerce').fillna(0).astype(float)
    else:
        listing = pd.Series(1.0, index=df.index)

    # ── Period columns ── (best-effort match on suffix)
    def _find_period(*hints):
        norm = lambda s: s.upper().replace(' ', '').replace('-', '').replace('_', '')
        for c in df.columns:
            if not c.startswith('INITIAL AUTO CONT%|'):
                continue
            suf_norm = norm(c.split('|', 1)[1])
            for h in hints:
                if norm(h) in suf_norm:
                    return c
        return None

    def _period(col):
        if col and col in df.columns:
            return pd.to_numeric(df[col], errors='coerce').fillna(0).astype(float)
        return pd.Series(0.0, index=df.index)

    l7d     = _period(_find_period('L7D'))
    l30d    = _period(_find_period('L30D'))
    ssn_tlm = _period(_find_period('SSNTLM'))
    ssn2    = _period(_find_period('SSN2'))

    # SUMIFS within (ST_CD, MAJ_CAT)
    grp_keys = [df['ST_CD'], df['MAJ_CAT']]
    def _sum_within(series):
        return series.groupby(grp_keys, dropna=False).transform('sum')

    # ── 1. NAT CONT% @ MAJ ──
    df['NAT CONT% @ MAJ'] = _sum_within(nat).round(4)

    # ── 2. BGT CONT% ── (50% OLD, 70% else)
    bgt = pd.Series(np.where(is_old, nat * 0.5, nat * 0.7), index=df.index).astype(float)
    df['BGT CONT%'] = bgt.round(4)

    # ── 3. AUTO CONT%-1 (OLD pipeline) ──
    val_default = pd.concat(
        [pd.Series(0.0, index=df.index), l7d, l30d, ssn_tlm, ssn2], axis=1
    ).max(axis=1)
    auto1_old = np.where(is_w_pw, ssn2.clip(lower=0),
                np.where(is_sao, l30d.clip(lower=0), val_default))
    auto1 = pd.Series(np.where(is_old, auto1_old * listing, 0.0), index=df.index).astype(float)
    df['AUTO CONT%-1'] = auto1.round(4)

    # ── 4. RMN AUTO ──
    rmn = pd.Series(np.maximum(auto1 - bgt, 0.0), index=df.index)
    df['RMN AUTO'] = rmn.round(4)

    # ── 5. BGT @ MAJCAT, RMN @ MAJCAT ──
    bgt_maj = _sum_within(bgt)
    rmn_maj = _sum_within(rmn)
    df['BGT CONT%@MAJ_CAT'] = bgt_maj.round(4)
    df['RMN AUTO @ MAJCAT']        = rmn_maj.round(4)

    # ── 6. ALGO ──
    rmn_share = np.where(rmn_maj > 0, rmn.values / rmn_maj.replace(0, np.nan).values, 0.0)
    algo = pd.Series(rmn_share, index=df.index).fillna(0) * np.maximum(1 - bgt_maj, 0.0)
    df['ALGO'] = algo.round(4)

    # ── 7. AUTO CONT%-2 (OLD pipeline) ──
    auto2 = pd.Series(np.where(is_old, (algo + bgt) * listing, 0.0), index=df.index)
    df['AUTO CONT%-2'] = auto2.round(4)

    # ── 8. OLD ST CONT% ──
    auto2_maj = _sum_within(auto2)
    old_st = np.where(auto2_maj > 0, auto2.values / auto2_maj.replace(0, np.nan).values, 0.0)
    df['OLD ST CONT%'] = pd.Series(old_st, index=df.index).fillna(0).round(4)
    old_st_s = df['OLD ST CONT%']

    # ──────────────────────────────────────────────────────────────────────
    #  NEW-store pipeline — computed internally, not surfaced as columns
    # ──────────────────────────────────────────────────────────────────────

    # Peer-store reference: average OLD ST CONT% across stores where
    #   (peer.MAJ_CAT, peer.RNG_SEG, peer.REF_GRP_OLD) == (my.MAJ_CAT, my.RNG_SEG, my.REF_GRP_NEW)
    # AND peer.OLD ST CONT% > 0
    has_ref = 'REF_GRP_NEW' in df.columns and 'REF_GRP_OLD' in df.columns and 'RNG_SEG' in df.columns
    new_ref = pd.Series(0.0, index=df.index)
    if has_ref:
        pos_mask = old_st_s > 0
        peer = df.loc[pos_mask, ['MAJ_CAT', 'RNG_SEG', 'REF_GRP_OLD']].copy()
        peer['_old_ct'] = old_st_s.loc[pos_mask].values
        peer_avg = (peer.groupby(['MAJ_CAT', 'RNG_SEG', 'REF_GRP_OLD'], dropna=False)
                        ['_old_ct'].mean()
                        .rename('_peer_avg').reset_index()
                        .rename(columns={'REF_GRP_OLD': 'REF_GRP_NEW'}))
        left = df[['MAJ_CAT', 'RNG_SEG', 'REF_GRP_NEW']].reset_index().rename(columns={'index': '_orig_idx'})
        merged = left.merge(peer_avg, on=['MAJ_CAT', 'RNG_SEG', 'REF_GRP_NEW'], how='left')
        new_ref = pd.Series(
            pd.to_numeric(merged['_peer_avg'], errors='coerce').fillna(0).values,
            index=df.index,
        )
    new_ref = pd.Series(np.where(is_old, 0.0, new_ref.values), index=df.index)

    # ALGO CONT% (AR)
    new_ref_maj = _sum_within(new_ref)
    algo_cont = pd.Series(
        np.where(new_ref_maj > 0, new_ref.values / new_ref_maj.replace(0, np.nan).values, 0.0),
        index=df.index,
    ).fillna(0)

    # NEW AUTO-1 (AS)
    new_auto1_old1 = np.where(is_w_pw, ssn2.clip(lower=0),
                     np.where(is_sao, l30d.clip(lower=0), 0.0))
    new_auto1_new  = pd.concat([l7d, l30d], axis=1).max(axis=1).values
    new_auto1 = np.where(is_old, 0.0,
                np.where(is_old1, new_auto1_old1,
                np.where(is_new, new_auto1_new, val_default.values)))
    new_auto1 = new_auto1 * listing.values

    # NEW AUTO-2 (AT)
    new_auto2 = np.where(new_auto1 > 0, new_auto1, algo_cont.values * 0.5) * listing.values

    # RMN AUTO new (AU)
    rmn_new = pd.Series(
        np.where(is_old, 0.0, np.maximum(new_auto2 - bgt.values, 0.0)),
        index=df.index,
    )

    # ALGO new (AW)
    rmn_new_maj = _sum_within(rmn_new)
    rmn_new_share = np.where(rmn_new_maj > 0, rmn_new.values / rmn_new_maj.replace(0, np.nan).values, 0.0)
    algo_new = pd.Series(rmn_new_share, index=df.index).fillna(0) * np.maximum(1 - bgt_maj, 0.0)
    algo_new = pd.Series(np.where(is_old, 0.0, algo_new.values), index=df.index)

    # AUTO CONT%-2 new (AX)
    auto2_new = pd.Series(
        np.where(is_old, 0.0, (algo_new + bgt) * listing),
        index=df.index,
    )

    # NEW ST CONT% (AY)
    auto2_new_maj = _sum_within(auto2_new)
    ay = pd.Series(
        np.where(auto2_new_maj > 0, auto2_new.values / auto2_new_maj.replace(0, np.nan).values, 0.0),
        index=df.index,
    ).fillna(0)

    # AZ: OLD→0, UPC→AR, AY>0→AY, else→AR
    az = pd.Series(
        np.where(is_old, 0.0,
        np.where(is_upc, algo_cont.values,
        np.where(ay > 0, ay.values, algo_cont.values))),
        index=df.index,
    )

    # ALGO COINT% (BA)
    az_maj = _sum_within(az)
    ba = pd.Series(
        np.where(az_maj > 0, az.values / az_maj.replace(0, np.nan).values, 0.0),
        index=df.index,
    ).fillna(0)

    # BB (col 53): OLD→0, else (BA>0 ? BA : NAT) × LISTING
    bb = pd.Series(
        np.where(is_old, 0.0, np.where(ba > 0, ba.values, nat.values)) * listing.values,
        index=df.index,
    )

    # NEW ST CONT% (BC)
    bb_maj = _sum_within(bb)
    bc = pd.Series(
        np.where(bb_maj > 0, bb.values / bb_maj.replace(0, np.nan).values, 0.0),
        index=df.index,
    ).fillna(0)

    # ──────────────────────────────────────────────────────────────────────
    #  Final output columns
    # ──────────────────────────────────────────────────────────────────────

    # ── 9. INT ST CONT% (BD): OLD path or NEW path ──
    int_st = pd.Series(
        np.where(is_old, old_st_s.values, bc.values),
        index=df.index,
    )
    df['INT ST CONT%'] = int_st.fillna(0).round(4)

    # ── 10. INT-2 ST CONT% (BE): 1% threshold ──
    df['INT-2 ST CONT%'] = pd.Series(
        np.where(int_st < 0.01, 0.0, int_st.values), index=df.index,
    ).fillna(0).round(4)
    int2 = pd.to_numeric(df['INT-2 ST CONT%'], errors='coerce').fillna(0)

    # ── 11. FINAL ST CONT% (BF): normalise per (ST_CD, MAJ_CAT) ──
    int2_maj = _sum_within(int2)
    final_st = np.where(int2_maj > 0, int2.values / int2_maj.replace(0, np.nan).values, 0.0)
    df['FINAL ST CONT%'] = pd.Series(final_st, index=df.index).fillna(0).round(4)

    # Drop the inherited BGT CONT% (FINAL) — replaced by NAT CONT% in store table
    if 'BGT CONT% (FINAL)' in df.columns:
        df.drop(columns=['BGT CONT% (FINAL)'], inplace=True, errors='ignore')

    return df


def apply_mapping_assignments(df, repo):
    """Apply mapping assignments to compute final columns.

    Selection rule:
      • Only the assignment row with `is_active = 1` runs.
      • If no row is active, falls back to legacy "all assignments run" behaviour
        so existing setups don't silently break.
    """
    # Active assignment(s), else all of them (legacy mode) — repo.assignments_for_run logs which
    assignments = repo.assignments_for_run()
    mappings_raw = repo.mappings_raw()

    for a in assignments:
        mname = a.get("mapping_name")
        if not mname or mname not in mappings_raw:
            continue
        m = mappings_raw[mname]
        prefix = a.get("prefix", "INITIAL AUTO CONT%|")
        col_name = a.get("col_name", "RESULT")

        nrows = len(df)
        ssn = df.get("SSN", pd.Series([None]*nrows))
        result = np.full(nrows, np.nan, dtype=float)

        for key, suffixes in m["suffix_mapping"].items():
            suf_list = suffixes if isinstance(suffixes, list) else [suffixes]
            full_cols = [prefix+s for s in suf_list if (prefix+s) in df.columns]
            if not full_cols:
                continue
            vals = df[full_cols].apply(pd.to_numeric, errors='coerce').to_numpy()
            row_max = np.nanmax(vals, axis=1)
            mask = (ssn == key).to_numpy()
            result[mask] = row_max[mask]

        fb_cols = [prefix+s for s in m["fallback_suffixes"] if (prefix+s) in df.columns]
        if fb_cols:
            fb_max = df[fb_cols].apply(pd.to_numeric, errors='coerce').max(axis=1).fillna(0).to_numpy()
        else:
            fb_max = np.zeros(nrows)

        has_map = ssn.isin(m["suffix_mapping"].keys()).to_numpy()
        # Compute the chosen value, then fill any leftover NaN with 0 so the
        # column never carries blanks into downstream steps (AUTO CONT% 2, FINAL, BGT).
        # NaN arises when an SSN matched a mapping key but every suffix column
        # for that row was NaN (typical after the outer-merge across presets).
        chosen = np.where(has_map, result, fb_max)
        df[col_name] = pd.to_numeric(pd.Series(chosen), errors='coerce').fillna(0).to_numpy()

    return df
