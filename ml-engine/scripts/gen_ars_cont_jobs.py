"""Regenerate the run-job core of ml-engine/app/ars_cont/jobs.py from ARS contrib.py.

Copies contrib.py _run_job / _auto_delete_job / _start_job (lines 1493-1780) verbatim and
swaps only the SQL Server calls for repo calls, exactly like gen_ars_cont_algo.py does for
the algorithm. Writes app/ars_cont/_runjob_generated.py, which jobs.py imports.

Run from ml-engine: venv/Scripts/python.exe scripts/gen_ars_cont_jobs.py — needs Desktop/ars_prod.
"""
SRC = r"C:\Users\V53239\Desktop\ars_prod\backend\app\api\v1\endpoints\contrib.py"
OUT = r"C:\Users\V53239\Desktop\new project sale\sale-plan\ml-engine\app\ars_cont\_runjob_generated.py"
lines = open(SRC, encoding="utf8").read().replace("\r\n", "\n").split("\n")
body = "\n".join(lines[1492:1780])   # 1493-1780 (1-based)

SWAPS = [
 ("        engine = get_data_engine()\n        gc_col = payload[\"grouping_column\"]",
  "        repo = repo_factory(payload)\n        gc_col = payload[\"grouping_column\"]"),
 ('''        _ensure_preset_table(engine)
        with engine.connect() as c:
            rows = c.execute(text(f"SELECT preset_name, config_json, sequence_order FROM {PRESET_TABLE} ORDER BY sequence_order")).fetchall()
        all_presets = {r[0]: json.loads(r[1]) if r[1] else {} for r in rows}''',
  '''        repo.ensure_l30d()
        rows = [(p["preset_name"], p["config"], p["sequence_order"]) for p in repo.presets()]
        all_presets = {r[0]: r[1] for r in rows}'''),
 ('''                df_mj = pd.read_sql(f"SELECT DISTINCT MAJ_CAT FROM dbo.Master_HIER_{gc_col} WITH (NOLOCK) WHERE SEG IN ('APP','GM')", engine)
                majcats = df_mj['MAJ_CAT'].tolist()''',
  '''                majcats = repo.majcats(gc_col)'''),
 ('''        avg_density = _read_sql_nolock("SELECT * FROM master_avg_density WITH (NOLOCK)", engine)
        apf = _read_sql_nolock("SELECT ST_CD, APF, STATUS, REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD FROM Master_STORE_PLAN WITH (NOLOCK)", engine)''',
  '''        avg_density = repo.avg_density()
        apf = repo.store_plan()'''),
 ("base_data = _load_base_kpi_data(engine, gc_col, majcats, selected, all_presets)",
  "base_data = load_base_kpi_data(repo, gc_col, majcats, selected, all_presets)"),
 ('''                df_det, df_agg, step_timing, df_master_cache = _process_single_preset(
                    engine, pname,''', '''                df_det, df_agg, step_timing, df_master_cache = process_single_preset(
                    repo, pname,'''),
 ("df_store = _combine_dataframes(detail_dfs, False, gc_col, engine)", "df_store = combine_dataframes(detail_dfs, False, gc_col, repo)"),
 ("df_company = _combine_dataframes(agg_dfs, True, gc_col, engine)", "df_company = combine_dataframes(agg_dfs, True, gc_col, repo)"),
 ("            df_store = _apply_mapping_assignments(df_store, engine)", "            df_store = apply_mapping_assignments(df_store, repo)"),
 ("            df_company = _apply_mapping_assignments(df_company, engine)", "            df_company = apply_mapping_assignments(df_company, repo)"),
 ("            df_store = _apply_auto_cont_derivations(df_store, engine, vendor_col=gc_col)", "            df_store = apply_auto_cont_derivations(df_store, repo, vendor_col=gc_col)"),
 ("            df_company = _apply_auto_cont_derivations(df_company, engine, vendor_col=gc_col)", "            df_company = apply_auto_cont_derivations(df_company, repo, vendor_col=gc_col)"),
 ("df_store, co_inherited = _inherit_company_bgt_final(df_store, df_company, engine, gc_col)", "df_store, co_inherited = inherit_company_bgt_final(df_store, df_company, repo, gc_col)"),
 ("            df_store = _apply_store_contribution_chain(df_store, engine, vendor_col=gc_col)", "            df_store = apply_store_contribution_chain(df_store, repo, vendor_col=gc_col)"),
 ('''        tmp_dir = os.path.join(tempfile.gettempdir(), "contrib_jobs")''', '''        tmp_dir = TMP_DIR'''),
 ("            ts_tag = datetime.now().strftime('%Y_%m_%d_%H%M')", "            ts_tag = now_ist().strftime('%Y_%m_%d_%H%M')"),
 ("                    _save_to_db(engine, df_store, tbl, retries=3, progress_cb=_make_progress_cb(\"store\"))",
  "                    repo.save_result(df_store, tbl, progress_cb=_make_progress_cb(\"store\"))"),
 ("                    _save_to_db(engine, df_company, tbl, retries=3, progress_cb=_make_progress_cb(\"company\"))",
  "                    repo.save_result(df_company, tbl, progress_cb=_make_progress_cb(\"company\"))"),
 ('''        try:
            engine = get_data_engine()
            with engine.connect() as conn:
                conn.execute(text(f"DELETE FROM {JOB_TABLE} WHERE job_id = :jid"), {"jid": job_id})
                conn.commit()
        except Exception:
            pass''', '''        try:
            repo_factory().delete_job(job_id)
        except Exception:
            pass'''),
]
for old, new in SWAPS:
    n = body.count(old)
    if n != 1:
        raise SystemExit(f"swap matched {n} times: {old[:90]!r}")
    body = body.replace(old, new)
# ARS stamps job times with the server clock; DFS's servers run IST but say so explicitly.
body = body.replace("datetime.now().isoformat()", "now_ist().isoformat()")
for bad in ("engine", "_read_sql_nolock", "text(", "PRESET_TABLE", "get_data_engine", "pd.read_sql", "tempfile"):
    hits = [l for l in body.split("\n") if bad in l]
    if hits:
        print(f"REMAINING {bad!r}:", *hits[:6], sep="\n  ")

HEADER = '''"""
_runjob_generated.py — ARS contrib.py _run_job / _auto_delete_job / _start_job.

GENERATED by scripts/gen_ars_cont_jobs.py from contrib.py lines 1493-1780 on 2026-10-27.
Only the SQL Server calls are swapped for ``repo`` calls (and the job clock is IST). Do not
edit by hand: change the generator and re-run it. The shared job state, persistence and
the small endpoints live in jobs.py.
"""
import gc
import json
import logging
import os
import threading
import time

import pandas as pd

from .algo import (apply_auto_cont_derivations, apply_mapping_assignments, apply_store_contribution_chain,
                   combine_dataframes, inherit_company_bgt_final, process_single_preset)
from .constants import TABLE_PREFIX, VALID_GROUPING
from .jobstate import (JOB_AUTO_DELETE_DELAY, TMP_DIR, _job_lock, _job_queue, _jobs, _update_job,
                       load_base_kpi_data, now_ist, repo_factory)

logger = logging.getLogger(__name__)


'''
open(OUT, "w", encoding="utf8", newline="\n").write(HEADER + body.strip("\n") + "\n")
print("wrote", OUT, len(body.split("\n")), "lines")
