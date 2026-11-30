"""
STORE FLR SUBDIVISION PLAN — FastAPI router (mounted under /df-subdiv).

Thin config over the shared plan-route factory. Runs the Store × Floor × Sub-Division
engine (auto_gandola_subdiv) in snapshot-only mode. Keys on (ST_CD, FLR, SUB_DIV).
"""
from ..worker.auto_gandola_subdiv import (run_auto_gandola_subdiv, _target_cols,
                                          create_table_ddl)
from ._plan_routes import make_router

_CFG = {
    "prefix": "df-subdiv",
    "level": "SUBDIV",
    "sid_prefix": "dfsd_",
    "target":   "ST_FLR_SUBDIV_AUTO_GANDOLA",
    "scratch":  "ST_FLR_SUBDIV_AUTO_GANDOLA_SCRATCH",
    "saved":    "ST_FLR_SUBDIV_AUTO_GANDOLA_SAVED",
    "save_log": "SUBDIV_GANDOLA_SAVE_LOG",
    "key_cols": ["ST_CD", "FLR", "SUB_DIV"],
    "dims": {"SEG", "DIV", "SUB_DIV", "FLR", "ST_CD", "ST_NM", "SSN", "FY_WEEK", "FY_YEAR"},
    "metrics": ["FINAL_FIX_ROUNDOFF", "FINAL_ST_MODEL_FIX", "MAX_FIX", "MIN_FIX", "DISPLAY_STK",
                "MIN_STR", "SALE_QTY_PD", "FINAL_SALE_Q", "ST_FIX", "ST_FLR_FIX", "ST_AREA_SQ_FT", "APF",
                "FINAL_FIX_ROUNDOFF_WO_CAP", "DISPLAY_STK_WO_CAP", "FINAL_SALE_Q_WO_CAP",
                "BGT_SALE_QTY_WO_CAP"],
    "agg_groupcols": {"div": ["DIV"], "sub_div": ["SUB_DIV"], "flr": ["FLR"],
                      "store": ["ST_CD", "ST_NM"]},
    "agg_filter_cols": {"div": "DIV", "sub_div": "SUB_DIV", "flr": "FLR", "st_cd": "ST_CD"},
    "order_by": "A.ST_CD, A.FLR, A.SUB_DIV",
    "export_name": "store_flr_subdivision_plan",
    "run": (lambda **kw: run_auto_gandola_subdiv(**kw)),
    "target_cols": (lambda: _target_cols()),
    "create_ddl": (lambda name, tag_cols=False: create_table_ddl(name, tag_cols=tag_cols)),
}

router = make_router(_CFG)
