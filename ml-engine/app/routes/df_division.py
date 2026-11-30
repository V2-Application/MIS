"""
STORE DIVISION PLAN — FastAPI router (mounted under /df-division).

Thin config over the shared plan-route factory (_plan_routes.make_router). Runs the
Store × Division engine (auto_gandola_division, level="DIV") in snapshot-only mode.
See _plan_routes for the full endpoint set.
"""
from ..worker.auto_gandola_division import (run_auto_gandola_division, _target_cols,
                                            create_table_ddl)
from ._plan_routes import make_router

_CFG = {
    "prefix": "df-division",
    "level": "DIV",
    "sid_prefix": "dfd_",
    "target":   "ST_DIV_AUTO_GANDOLA",
    "scratch":  "ST_DIV_AUTO_GANDOLA_SCRATCH",
    "saved":    "ST_DIV_AUTO_GANDOLA_SAVED",
    "save_log": "DIV_GANDOLA_SAVE_LOG",
    "key_cols": ["ST_CD", "DIV"],
    "dims": {"SEG", "DIV", "ST_CD", "ST_NM", "SSN", "FY_WEEK", "FY_YEAR"},
    "metrics": ["FINAL_FIX_ROUNDOFF", "FINAL_ST_MODEL_FIX", "MAX_FIX", "MIN_FIX", "DISPLAY_STK",
                "MIN_STR", "SALE_QTY_PD", "FINAL_SALE_Q", "ST_FIX", "ST_AREA_SQ_FT", "APF",
                "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP", "FINAL_SALE_Q_WO_CAP",
                "BGT_SALE_QTY_WO_CAP"],
    "agg_groupcols": {"seg": ["SEG"], "div": ["DIV"], "store": ["ST_CD", "ST_NM"]},
    "agg_filter_cols": {"seg": "SEG", "div": "DIV", "st_cd": "ST_CD"},
    "order_by": "A.ST_CD, A.DIV",
    "export_name": "store_division_plan",
    "run": (lambda **kw: run_auto_gandola_division(level="DIV", **kw)),
    "target_cols": (lambda: _target_cols("DIV")),
    "create_ddl": (lambda name, tag_cols=False: create_table_ddl(name, tag_cols=tag_cols, level="DIV")),
}

router = make_router(_CFG)
