"""Regenerate ml-engine/app/ars_cont/algo.py from ARS contrib.py (copy, swap SQL for repo calls).

Run from ml-engine: venv/Scripts/python.exe scripts/gen_ars_cont_algo.py — needs Desktop/ars_prod checked out.
"""
SRC = r"C:\Users\V53239\Desktop\ars_prod\backend\app\api\v1\endpoints\contrib.py"
OUT = r"C:\Users\V53239\Desktop\new project sale\sale-plan\ml-engine\app\ars_cont\algo.py"
lines = open(SRC, encoding="utf8").read().replace("\r\n", "\n").split("\n")
body = "\n".join(lines[525:590] + [""] + lines[669:1387])   # 526-590, 670-1387 (1-based)

SWAPS = [
 ("def _process_single_preset(engine, preset_name,", "def process_single_preset(repo, preset_name,"),
 ("    grouping_expr, grouping_dtype = _get_grouping_expr(engine, grouping_column)\n",
  "    grouping_dtype = repo.grouping_dtype(grouping_column)\n"),
 ('''        hier_table = f"Master_HIER_{grouping_column}"
        hier_cols_list = _get_master_columns(engine, grouping_column)
        if not hier_cols_list:
            return pd.DataFrame(), pd.DataFrame(), timing, None
        hier_select = ", ".join(f"A.[{c}]" for c in hier_cols_list)
        master_query = f"""
            SELECT B.ST_CD, B.ST_NM, {hier_select}
            FROM {hier_table} A WITH (NOLOCK)
            CROSS JOIN dbo.Master_STORE_PLAN B WITH (NOLOCK)
            WHERE {where_clause}
        """
        df_master = _read_sql_nolock(master_query, engine)
''', '''        hier_cols_list = repo.master_columns(grouping_column)
        if not hier_cols_list:
            return pd.DataFrame(), pd.DataFrame(), timing, None
        # [port] MASTER_HIER_<gc> x MASTER_STORE_PLAN, MAJ_CAT-filtered (repo.master_grid)
        df_master = repo.master_grid(grouping_column, majcats)
'''),
 ("    hier_cols_list = _get_master_columns(engine, grouping_column)\n\n    # Step 3",
  "    hier_cols_list = repo.master_columns(grouping_column)\n\n    # Step 3"),
 ("def _combine_dataframes(dataframes, is_aggregated, grouping_column, engine):",
  "def combine_dataframes(dataframes, is_aggregated, grouping_column, repo):"),
 ('''    fix_cols = _get_master_columns(engine, grouping_column)
    avg_density = _read_sql_nolock("SELECT * FROM master_avg_density WITH (NOLOCK)", engine)
    apf = _read_sql_nolock("SELECT ST_CD, APF, STATUS, REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD FROM Master_STORE_PLAN WITH (NOLOCK)", engine)''',
  '''    fix_cols = repo.master_columns(grouping_column)
    avg_density = repo.avg_density()
    apf = repo.store_plan()'''),
 ("def _apply_auto_cont_derivations(df, engine=None, vendor_col=None):",
  "def apply_auto_cont_derivations(df, repo=None, vendor_col=None):"),
 ('''    if engine is not None:
        try:
            with engine.connect() as c:
                # Active first
                active_rows = c.execute(text(
                    f"SELECT col_name FROM {ASSIGNMENT_TABLE} WHERE is_active = 1 ORDER BY id DESC"
                )).fetchall()
                rest_rows = c.execute(text(
                    f"SELECT col_name FROM {ASSIGNMENT_TABLE} WHERE is_active = 0 ORDER BY id DESC"
                )).fetchall()
            assignment_cols = [r[0] for r in active_rows if r[0]] + [r[0] for r in rest_rows if r[0]]''',
  '''    if repo is not None:
        try:
            # Active first, then the rest, each by id desc (repo.assignment_col_names)
            assignment_cols = repo.assignment_col_names()'''),
 ('logger.warning(f"[contrib] Could not query {ASSIGNMENT_TABLE} for AUTO CONT% input: {e}")',
  'logger.warning(f"[contrib] Could not query CONT_MAPPING_ASSIGNMENTS for AUTO CONT% input: {e}")'),
 ("def _inherit_company_bgt_final(df_store, df_company_mem, engine, gc_col):",
  "def inherit_company_bgt_final(df_store, df_company_mem, repo, gc_col):"),
 ('''            with engine.connect() as c:
                row = c.execute(text(
                    "SELECT TOP 1 TABLE_NAME FROM INFORMATION_SCHEMA.TABLES "
                    "WHERE TABLE_NAME LIKE :pat ORDER BY TABLE_NAME DESC"
                ), {"pat": f"{TABLE_PREFIX}_{safe_gc}_CO_%"}).fetchone()
            if not row:''', '''            row = repo.latest_company_table(gc_col)
            if not row:'''),
 ("            co_table = row[0]\n", "            co_table = row\n"),
 ('''            company_bgt = _read_sql_nolock(
                f"SELECT [MAJ_CAT], [{gc_col}], [BGT CONT% (FINAL)] FROM [{co_table}] WITH (NOLOCK)",
                engine,
            )''', '''            company_bgt = repo.read_table(co_table, ["MAJ_CAT", gc_col, "BGT CONT% (FINAL)"])'''),
 ("def _apply_store_contribution_chain(df, engine=None, vendor_col=None):",
  "def apply_store_contribution_chain(df, repo=None, vendor_col=None):"),
 ("def _apply_mapping_assignments(df, engine):", "def apply_mapping_assignments(df, repo):"),
 ('''    _ensure_assignment_table(engine)
    _ensure_mapping_table(engine)
    with engine.connect() as c:
        active = c.execute(text(
            f"SELECT col_name, mapping_name, prefix, target FROM {ASSIGNMENT_TABLE} WHERE is_active = 1"
        )).fetchall()
        if active:
            assignments = [dict(r._mapping) for r in active]
            logger.info(f"[contrib] Using active assignment(s): {len(assignments)} row(s)")
        else:
            assignments = [dict(r._mapping) for r in c.execute(text(
                f"SELECT col_name, mapping_name, prefix, target FROM {ASSIGNMENT_TABLE}"
            ))]
            logger.info(f"[contrib] No active assignment — fallback to all {len(assignments)} row(s) (legacy mode)")
        mappings_raw = {r[0]: {"suffix_mapping": json.loads(r[1]) if r[1] else {}, "fallback_suffixes": json.loads(r[2]) if r[2] else []}
                        for r in c.execute(text(f"SELECT mapping_name, mapping_json, fallback_json FROM {MAPPING_TABLE}"))}''',
  '''    # Active assignment(s), else all of them (legacy mode) — repo.assignments_for_run logs which
    assignments = repo.assignments_for_run()
    mappings_raw = repo.mappings_raw()'''),
 ("def _compute_kpis(df, avg_days, grouping_column):", "def compute_kpis(df, avg_days, grouping_column):"),
 # [DFS] not ARS: under the Open Stock S.TOTAL stock rule, DC stock joins the company row (dc_stock.py)
 ("    df_agg = df_merged.groupby(hier_cols_list, dropna=False).agg(agg_map).reset_index()\n",
  "    df_agg = df_merged.groupby(hier_cols_list, dropna=False).agg(agg_map).reset_index()\n"
  "    df_agg = add_dc_stock(df_agg, df_data, grouping_column)   # [DFS] DC stock -> company row only (dc_stock.py)\n"),
 # [DFS] not ARS: Execute "Average over" (repo.avg_mode, user 28-Nov-2026). 'sold' = ARS: a row's sale is
 # averaged over the months it sold in. 'all' = the true average: its total sale / the months in the slice,
 # so the company row equals the sale fact / months (L3M Sep-Nov RNG_SEG: 401.63 cr ARS vs 382.07 cr true).
 ("                      .mean()      # pandas .mean() skips NaN, matching SQL AVG ignoring NULLs\n"
  "                      .reset_index()\n"
  "            )\n",
  "                      .mean()      # pandas .mean() skips NaN, matching SQL AVG ignoring NULLs\n"
  "                      .reset_index()\n"
  "            )\n"
  "            if getattr(repo, 'avg_mode', 'sold') == 'all':   # [DFS] true average: total / months (ARS: sold months)\n"
  "                n_months = max(int(slice_df['STOCK_DATE'].nunique()), 1)\n"
  "                tot = slice_df.groupby(gcols, dropna=False)[avg_cols_sale].sum().reset_index()\n"
  "                df_data = df_data.drop(columns=avg_cols_sale).merge(tot, on=gcols, how='left')\n"
  "                df_data[avg_cols_sale] = df_data[avg_cols_sale] / n_months\n"),
 # [DFS] not ARS: the initial KPIs (STOCK/SALE CONT%, ALGO, INITIAL AUTO CONT%, PSF ...) keep 4 decimals, not 2
 ("            df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0).round(2)",
  "            df[col] = pd.to_numeric(df[col], errors='coerce').fillna(0).round(4)   # [DFS] ARS: round(2)"),
]
for old, new in SWAPS:
    n = body.count(old)
    if n != 1:
        raise SystemExit(f"swap matched {n} times: {old[:90]!r}")
    body = body.replace(old, new)
body = body.replace("_compute_kpis(", "compute_kpis(")

for bad in ("engine", "_read_sql_nolock", "text(", "ASSIGNMENT_TABLE", "MAPPING_TABLE", "TABLE_PREFIX",
            "_get_master_columns", "_get_grouping_expr", "_ensure_"):
    hits = [l for l in body.split("\n") if bad in l]
    if hits:
        print(f"REMAINING {bad!r}:", *hits[:6], sep="\n  ")

HEADER = '''"""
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


'''
open(OUT, "w", encoding="utf8", newline="\n").write(HEADER + body.strip("\n") + "\n")
print("wrote", OUT, len(body.split("\n")), "lines")
