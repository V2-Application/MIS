"""
STORE SEG PLAN — FastAPI router (mounted under /df-seg).

Thin config over the shared plan-route factory. Runs the Store × Segment engine
(auto_gandola_division, level="SEG") in snapshot-only mode.
"""
from ..worker.auto_gandola_division import (run_auto_gandola_division, _target_cols,
                                            create_table_ddl)
from ._plan_routes import make_router

_CFG = {
    "prefix": "df-seg",
    "level": "SEG",
    "sid_prefix": "dfs_",
    "target":   "ST_SEG_AUTO_GANDOLA",
    "scratch":  "ST_SEG_AUTO_GANDOLA_SCRATCH",
    "saved":    "ST_SEG_AUTO_GANDOLA_SAVED",
    "save_log": "SEG_GANDOLA_SAVE_LOG",
    "key_cols": ["ST_CD", "SEG"],
    "dims": {"SEG", "ST_CD", "ST_NM", "SSN", "FY_WEEK", "FY_YEAR"},
    "metrics": ["FINAL_FIX_ROUNDOFF", "FINAL_ST_MODEL_FIX", "MAX_FIX", "MIN_FIX", "DISPLAY_STK",
                "MIN_STR", "SALE_QTY_PD", "FINAL_SALE_Q", "ST_FIX", "ST_AREA_SQ_FT", "APF",
                "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP", "FINAL_SALE_Q_WO_CAP",
                "BGT_SALE_QTY_WO_CAP"],
    "agg_groupcols": {"seg": ["SEG"], "store": ["ST_CD", "ST_NM"]},
    "agg_filter_cols": {"seg": "SEG", "st_cd": "ST_CD"},
    "order_by": "A.ST_CD, A.SEG",
    "export_name": "store_seg_plan",
    "run": (lambda **kw: run_auto_gandola_division(level="SEG", **kw)),
    "target_cols": (lambda: _target_cols("SEG")),
    "create_ddl": (lambda name, tag_cols=False: create_table_ddl(name, tag_cols=tag_cols, level="SEG")),
}

router = make_router(_CFG)
