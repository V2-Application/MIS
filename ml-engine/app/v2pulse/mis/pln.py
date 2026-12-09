"""[MERGED FROM V2PULSE - pulse/modules/mis_pln_explorers.py @78d1658; only the imports changed.]

Planning explorers (17-Nov-2026, user: "Planning folder - develop folder-wise reports, refer DFS under Akash sir module,
think like a retail planner / MIS planner, layout as developed in the MIS workspace - these reports go to higher authority").

Each report of the Planning department's library folders (SALE PLAN, TRANSFER IN, STK PLAN, PURCHASE PLAN, TRANSFER OUT,
CARRY FORWARD PLAN, SALES & STOCK PLAN, LAYOUT, RXL PLAN/TARGET, SSN PLAN, FESTIVAL PLAN, PLANNING CALENDER, MASTER /
PLANNING MASTER, ST_CL_TYPE, ST_CLUSTERING) is a MIS explorer on the same engine as the ST-MJ / ST-ARTICLE Explorers
(mis_explorer_engine.py): Presets, Tree / Detail, Jump to, Filters, Fit, Rows, Width, Format, Columns, Full screen, fx,
drill path, Excel.

THE NUMBERS ARE DFS'S OWN, LIVE: every report reads a V2RETAIL.PULSE.V_PLN_* view over DFS's approved / published plan
objects (AKS_GOLD / AKS_SILVER - see each view's COMMENT and pulse scratch pln/views.sql), with the store hierarchy
(SILVER.VW_MIS_STORE_MASTER + AKS_SILVER.SLV_DIM_STORE; DFS "UPC" stores not yet in the store master show as zone
"UPCOMING STORES") and the product hierarchy (AKS_SILVER.SLV_DIM_PRODUCT) joined. Nothing is copied or scheduled: a plan
approved in DFS shows at the next page load (meta re-read every 5 minutes). DFS keeps transfer-in / purchase-plan
quantities in thousands; the views give pieces.

MONTH-WISE PLANS use the MIS month columns (L_<yyyymm>__<measure>): the grid shows M1 / M2 with a month picker in the
heading (CM, NM, ... from today), as on Plan Store Live; every plan month is also in the Columns picker, and flow measures
have an all-months total ("Total · all plan months").
API: /api/v1/mis/pln-x/<report code>/{meta, nodes, rows, values, search, config, export, ...}; page /mis/pln-explorer?rpt=.
"""
import collections
import re
import threading
import time
from datetime import date

from .engine import Explorer, make_reader

SCH = "V2RETAIL.PULSE"
_read, _connect = make_reader("mis-pln-explorer")
MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


# ── measures: (id, label, fmt, kind, args, flow) - kind sum / diff / ratio / avg / max; flow = adds over months ──
def S(i, lab, col, fmt="q", flow=True):
    return (i, lab, fmt, "sum", (col,), flow)


def DF(i, lab, a, b, fmt="q", flow=True):
    return (i, lab, fmt, "diff", (a, b), flow)


def R(i, lab, num, den, minus=False, x100=True, flow=True):
    return (i, lab, "p" if x100 else "d", "ratio", (num, den, minus, x100), flow)


def AV(i, lab, col, fmt="d", flow=False):
    return (i, lab, fmt, "avg", (col,), flow)


def RAW(i, lab, sql, fmt="d"):
    return (i, lab, fmt, "raw", (sql,), False)


def _sql(m, f):
    kind, a = m[3], m[4]
    if kind == "raw":
        return a[0]
    if kind == "sum":
        return f"SUM({f(a[0])})"
    if kind == "diff":
        return f"COALESCE(SUM({f(a[0])}), 0) - COALESCE(SUM({f(a[1])}), 0)"
    if kind == "avg":
        return f"AVG({f(a[0])})"
    num, den, minus, x100 = a
    core = f"SUM({f(num)}) / NULLIF(SUM({f(den)}), 0)" + (" - 1" if minus else "")
    return f"({core}) * 100" if x100 else core


STORE_LV = [("ZONE", "Zone", "ZONE", None), ("REG", "Region", "REG", None), ("STATE", "State", "STATE", None),
            ("CLUSTER", "Cluster", "CLUSTER", None), ("RDC", "RDC", "RDC_CD", "RDC_NM"), ("ST", "Store", "ST_CD", "ST_NM"),
            ("ST_TYP", "Store type", "ST_TYP", None), ("ST_STAT", "Store status", "ST_STAT", None),
            ("OLD_NEW", "Old / new store", "OLD_NEW", None)]
PROD_LV = [("SEG", "Segment", "SEG", None), ("DIV", "Division", "DIV", None), ("SUB_DIV", "Sub-division", "SUB_DIV", None),
           ("MAJ_CAT", "Maj-cat", "MAJ_CAT", None), ("SSN", "Season", "SSN", None)]

# ── the views ──
VIEWS = {
    "sale": dict(
        view=f"{SCH}.V_PLN_SALE_PLAN", month=True, asof="APPROVED_AT", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › Akash sir module › Sale Plan › Month Plan Live (AKS_GOLD.GLD_MONTH_PLAN_APPROVED)",
        note="The approved DFS month plan (Month Plan Live): for each month the session approved in DFS, store x maj-cat. "
             "Column names and figures as DFS Month Plan Live shows them (25-Nov-2026 user: 'use name as in DFS, value shown in DFS as is'): PLAN QTY / PLAN VAL = DFS PLAN QTY / PLAN VAL; WITH STR FINAL = sale plan with store-transfer; WO STR = "
             "without store-transfer; LYSP = last year same period; GR% = growth over LYSP. Months nobody has approved are absent.",
        extra=[("FY", "Financial year", "FY", None)],
        meas=[S("DP_Q", "PLAN QTY", "PLAN_QTY"), S("DP_V", "PLAN VAL", "PLAN_VAL", "v"),
              S("PLAN_Q", "WITH STR FINAL Q", "WITH_STR_FINAL_Q"), S("PLAN_V", "WITH STR FINAL V", "WITH_STR_FINAL_V", "v"),
              S("LYSP_Q", "LYSP-Q", "LYSP_SALE_Q"), S("LYSP_V", "LYSP-V", "LYSP_SALE_V", "v"),
              R("GR_Q", "GR% Q", "WITH_STR_FINAL_Q", "LYSP_SALE_Q", minus=True),
              R("GR_V", "GR% V", "WITH_STR_FINAL_V", "LYSP_SALE_V", minus=True),
              S("WO_Q", "WO STR FINAL Q", "WO_STR_FINAL_Q"), S("WO_V", "WO STR FINAL V", "WO_STR_FINAL_V", "v"),
              S("INIT_Q", "INITIAL SALE Q", "INIT_SALE_Q"), S("INIT_V", "INITIAL SALE V", "INIT_SALE_V", "v"),
              S("LYSM_Q", "LYSM SALE Q", "LYSM_SALE_Q"), S("LYSM_V", "LYSM SALE V", "LYSM_SALE_V", "v"),   # 26-Nov user: + LYSM Qty
              R("ASP", "PLAN ASP", "WITH_STR_FINAL_V", "WITH_STR_FINAL_Q", x100=False),
              S("LYSP_GM", "LYSP GM-V", "LYSP_GM_VAL", "v"), R("LYSP_GM_P", "LYSP GM%", "LYSP_GM_VAL", "LYSP_SALE_V")],
        # ROLLING 12 MONTHS (25-Nov-2026, user: "they will not select month from dropdown, they want rolling 12 month,
        # month wise sale quantity / sale value"): 12 fixed month columns per measure (CM .. CM+11, rolling over by
        # themselves), ids RM<nn>__<measure>; no M1 / M2 month picker, no total column (user 14:05)
        roll=["LYSM_Q", "DP_Q", "PLAN_Q", "WO_Q", "LYSM_V", "DP_V", "PLAN_V", "WO_V"],   # 25-Nov 14:00 user: + WITH STR FINAL Q/V, WO STR FINAL Q/V; 26-Nov: + LYSM SALE Q / V, first (user: in the report order; qty columns first, then value columns)
        tile=("DP_V", "Plan val (all months)")),
    "ach": dict(
        view=f"{SCH}.V_PLN_SALE_ACH", month=False, asof="AS_OF", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › Akash sir module › Sale Plan › Day Wise Plan Live (AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE) vs actual sale (BRONZE.DAY_WISE_ST_VAR_SALE)",
        note="Actual sale against the approved DFS day-wise sale plan (WITH store-transfer), store x maj-cat: TD = the latest "
             "day with sale loaded (As of), MTD = 1st of the month to that day, MONTH = the whole month's plan. ACH% = actual / "
             "plan; GAP = actual - plan (negative = behind plan); REQ / DAY = sale needed per remaining day to make the month's "
             "plan; PROJ = month sale at the MTD run rate.",
        meas=[S("MTD_PLAN_V", "MTD PLAN-V", "MTD_PLAN_V", "v"), S("MTD_SALE_V", "MTD SALE-V", "MTD_SALE_V", "v"),
              R("MTD_ACH_V", "MTD ACH% V", "MTD_SALE_V", "MTD_PLAN_V"), DF("MTD_GAP_V", "MTD GAP-V", "MTD_SALE_V", "MTD_PLAN_V", "v"),
              S("MTD_LYSP_V", "MTD LYSP-V", "MTD_LYSP_V", "v"), R("MTD_GR_V", "MTD GR% vs LYSP", "MTD_SALE_V", "MTD_LYSP_V", minus=True),
              R("MTD_GM_P", "MTD GM%", "MTD_GM_V", "MTD_SALE_V"),
              S("MTD_PLAN_Q", "MTD PLAN-Q", "MTD_PLAN_Q"), S("MTD_SALE_Q", "MTD SALE-Q", "MTD_SALE_Q"),
              R("MTD_ACH_Q", "MTD ACH% Q", "MTD_SALE_Q", "MTD_PLAN_Q"), DF("MTD_GAP_Q", "MTD GAP-Q", "MTD_SALE_Q", "MTD_PLAN_Q"),
              S("TD_PLAN_V", "TD PLAN-V", "TD_PLAN_V", "v"), S("TD_SALE_V", "TD SALE-V", "TD_SALE_V", "v"),
              R("TD_ACH_V", "TD ACH% V", "TD_SALE_V", "TD_PLAN_V"), DF("TD_GAP_V", "TD GAP-V", "TD_SALE_V", "TD_PLAN_V", "v"),
              S("TD_PLAN_Q", "TD PLAN-Q", "TD_PLAN_Q"), S("TD_SALE_Q", "TD SALE-Q", "TD_SALE_Q"),
              R("TD_ACH_Q", "TD ACH% Q", "TD_SALE_Q", "TD_PLAN_Q"),
              S("M_PLAN_V", "MONTH PLAN-V", "MONTH_PLAN_V", "v"), S("M_PLAN_Q", "MONTH PLAN-Q", "MONTH_PLAN_Q"),
              R("M_ACH_V", "MONTH ACH% V (SO FAR)", "MTD_SALE_V", "MONTH_PLAN_V"),
              RAW("REQ_DAY_V", "REQ SALE-V / DAY", "(COALESCE(SUM(MONTH_PLAN_V), 0) - COALESCE(SUM(MTD_SALE_V), 0)) / NULLIF(MAX(DAYS_IN_MONTH) - MAX(DAYS_DONE), 0)", "v"),
              RAW("PROJ_V", "PROJ MONTH SALE-V", "SUM(MTD_SALE_V) / NULLIF(MAX(DAYS_DONE), 0) * MAX(DAYS_IN_MONTH)", "v"),
              RAW("PROJ_ACH", "PROJ ACH% V", "SUM(MTD_SALE_V) / NULLIF(MAX(DAYS_DONE), 0) * MAX(DAYS_IN_MONTH) / NULLIF(SUM(MONTH_PLAN_V), 0) * 100", "p")],
        tile=("MTD_GAP_V", "MTD gap to plan")),
    "trf": dict(
        view=f"{SCH}.V_PLN_TRF_IN", month=True, asof="APPROVED_AT", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › Akash sir module › Transfer In & Purchase Plan › Monthly › Live Plan (AKS_GOLD.VW_MTF_IN_PLAN_LIVE)",
        note="The approved DFS transfer-in plan (monthly Live Plan), store x maj-cat, in pieces (DFS keeps thousands). "
             "TRF-IN = planned transfer into the store; CL-STK = budget closing stock; MBQ = store closing MBQ; NET CL-STK = "
             "net store closing stock; EXCESS = closing stock above MBQ (DFS plans no store short: transfer-in fills MBQ); "
             "COVER DAYS = DFS's cover days on next month's sale; CF = carry-forward from the previous month.",
        extra=[],
        meas=[S("TRF_IN_Q", "TRF-IN-Q", "TRF_IN_STK_Q"), S("OP_STK", "OP-STK-Q", "OP_STK", flow=False),
              S("CM_SALE", "CM SALE-Q", "CM_SALE_Q"), S("CM1_SALE", "CM+1 SALE-Q", "CM1_SALE_Q"),
              S("CM2_SALE", "CM+2 SALE-Q", "CM2_SALE_Q"), S("COVER_SALE", "COVER SALE-Q", "COVER_SALE_Q"),
              S("DISP_CL", "BGT DISP CL-Q", "BGT_DISP_CL_Q", flow=False), S("DISP_OPT", "BGT DISP OPT", "BGT_DISP_OPT", flow=False),
              S("ST_MBQ", "ST CL-MBQ", "BGT_ST_CL_MBQ", flow=False), S("CL_STK", "BGT CL-STK", "BGT_CL_STK", flow=False),
              S("NET_CL", "NET ST CL-STK", "NET_ST_CL_STK_Q", flow=False),
              S("EXCESS", "ST CL EXCESS-Q", "ST_CL_EXCESS_Q", flow=False),
              R("EXCESS_P", "EXCESS % OF MBQ", "ST_CL_EXCESS_Q", "BGT_ST_CL_MBQ", flow=False),
              R("COVER", "STK COVER (MONTHS)", "BGT_CL_STK", "CM1_SALE_Q", x100=False, flow=False),
              AV("COVER_D", "COVER DAYS", "COVER_DAYS_CM1"), S("CF", "NET BGT CF-Q", "NET_BGT_CF", flow=False),
              S("OPT_CNT", "TRF-IN OPT", "TRF_IN_OPT_CNT"), S("DC_MBQ", "DC MBQ-Q", "DC_MBQ", flow=False)],
        tile=("TRF_IN_Q", "Transfer-in plan (all months)")),
    "pp": dict(
        view=f"{SCH}.V_PLN_PP", month=True, asof="APPROVED_AT", grain=["RDC_CD", "MAJ_CAT", "SSN"],
        src="DFS › Akash sir module › Transfer In & Purchase Plan › Monthly › Live Plan (AKS_GOLD.MTF_PP_PLAN_SAVED of the approved session)",
        note="The approved DFS purchase plan, RDC x maj-cat x season, in pieces (DFS keeps thousands). PUR-Q = purchase "
             "budget with DFS's vetted value applied (as VW_MTF_PP_PLAN_LIVE); TRF-OUT = planned despatch from the DC to "
             "stores; DC / CO EXCESS = closing stock above MBQ (DFS plans no DC short: purchase fills MBQ).",
        stores=False,
        meas=[S("PUR_Q", "PUR-Q", "BGT_PUR_Q"), S("PUR_ALGO", "PUR-Q (ALGO)", "BGT_PUR_Q_ALGO"),
              S("DC_STK", "DC STK-Q", "DC_STK_Q", flow=False), S("GRT_STK", "GRT STK-Q", "GRT_STK_Q", flow=False),
              S("CM_SALE", "CM SALE-Q", "CM_SALE_Q"),
              S("TRF_OUT", "TRF-OUT-Q", "TTL_TRF_OUT_Q"), S("CM_TRF_OUT", "CM TRF-OUT-Q", "CM_TRF_OUT_Q"),
              S("CM1_TRF_OUT", "CM+1 TRF-OUT-Q", "CM1_TRF_OUT_Q"),
              S("DC_OP", "BGT DC OP-STK", "BGT_DC_OP_STK_Q", flow=False), S("DC_MBQ", "BGT DC MBQ", "BGT_DC_MBQ", flow=False),
              S("DC_CL", "BGT DC CL-STK", "BGT_DC_CL_STK_Q", flow=False), S("DC_CL_MBQ", "BGT DC CL-MBQ", "BGT_DC_CL_MBQ", flow=False),
              S("DC_EXC", "DC EXCESS-Q", "DC_STK_EXCESS_Q", flow=False),
              R("DC_EXC_P", "DC EXCESS % OF MBQ", "DC_STK_EXCESS_Q", "BGT_DC_CL_MBQ", flow=False),
              S("CO_CL", "BGT CO CL-STK", "BGT_CO_CL_STK_Q", flow=False), S("CO_EXC", "CO EXCESS-Q", "CO_STK_EXCESS_Q", flow=False),
              S("ST_MBQ", "ST CL-MBQ", "BGT_ST_CL_MBQ", flow=False), S("ST_NET_CL", "NET ST CL-STK", "NET_BGT_ST_CL_STK_Q", flow=False),
              S("CF", "BGT CF STK-Q", "BGT_CF_STK_Q", flow=False), S("PP_CF", "PP NET CF STK-Q", "PP_NET_BGT_CF_STK_Q", flow=False),
              S("GRT_CONS", "GRT CONS-Q", "GRT_CONS_Q")],
        tile=("PUR_Q", "Purchase plan (all months)")),
    "psl": dict(
        view=f"{SCH}.V_PLN_STORE_LIVE", month=True, asof="SYNCED_AT", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › MIS › Plans › Plan Store Live (AKS_GOLD.VW_PLAN_STORE_LIVE)",
        note="DFS's Plan Store Live, store x maj-cat x month: sale budget (Month Plan Live), gandola fixtures and display "
             "(accepted Space Plan), transfer-in (approved MTF) and purchase (RDC plan shared to stores by their transfer-in). "
             "It is DFS's snapshot as of its last Sync in DFS (shown under As of) - the Sale / Transfer-in reports read the "
             "live approved plans.",
        meas=[S("SALE_Q", "SALE BGT-Q", "SALE_BGT_Q"), S("SALE_V", "SALE BGT-V", "SALE_BGT_V", "v"),
              S("GND", "GANDOLA", "GANDOLA", "d", flow=False), S("DISP", "DISPLAY-Q", "DISPLAY", flow=False),
              S("TRF", "TRANSFER-Q", "TRANSFER_QTY"), S("PUR", "PURCHASE-Q", "PURCHASE_QTY"),
              R("DISP_COVER", "DISP / SALE (MONTHS)", "DISPLAY", "SALE_BGT_Q", x100=False, flow=False)],
        tile=("SALE_V", "Sale budget (all months)")),
    "sp": dict(
        view=f"{SCH}.V_PLN_LAYOUT", month=True, asof="APPROVED_AT", grain=["ST_CD", "FL", "MAJ_CAT"],
        src="DFS › Akash sir module › Space Plan › SP Live (AKS_GOLD.GLD_SP_LIVE)",
        note="The accepted DFS space plan (SP Live), store x floor x maj-cat per plan month: INSTALLED = fixtures in the "
             "store now; FINAL FIX = planned fixtures ('FINAL FIX WITH INC (PUR)'); CHANGE = planned - installed; FINAL "
             "DISP-Q = planned display quantity; MIN / MAX = the fixture band; NAT MODEL = national model fixtures.",
        extra=[("FL", "Floor", "FL", None)],
        meas=[S("INST", "INSTALLED FIX", "INSTALLED_FIX", "d", flow=False), S("FINAL", "FINAL FIX", "FINAL_FIX", "d", flow=False),
              DF("CHG", "FIX CHANGE", "FINAL_FIX", "INSTALLED_FIX", "d", flow=False),
              S("DISP", "FINAL DISP-Q", "FINAL_DISP_Q", flow=False), S("INIT_DISP", "INITIAL DISP-Q", "INIT_DISP_Q", flow=False),
              S("MIN", "MIN FIX", "MIN_FIX", "d", flow=False), S("MAX", "MAX FIX", "MAX_FIX", "d", flow=False),
              S("NAT", "NAT MODEL FIX", "NAT_MODEL_FIX", "d", flow=False), S("ALGO", "ALGO FIX", "ALGO_FIX", "d", flow=False),
              S("FLR_BAL", "FLR BAL FIX", "FLR_BAL_FIX", "d", flow=False),
              S("BGT_CM", "BGT CM SALE-Q", "BGT_CM_SALE_Q", flow=False), S("BGT_NM", "BGT NM SALE-Q", "BGT_NM_SALE_Q", flow=False),
              R("DISP_PER_FIX", "DISP-Q / FIX", "FINAL_DISP_Q", "FINAL_FIX", x100=False, flow=False),
              S("REF_SALE", "REF-1 SALE-V (AVG)", "REF1_SALE_V", "v", flow=False)],
        tile=("FINAL", "Planned fixtures")),
    "rxl": dict(
        view=f"{SCH}.V_PLN_RXL", month=True, asof="DM_SAVED_AT", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › Planning Reports › RxL Sales Summary (AKS_GOLD.RXL_SUMMARY_MAT)",
        note="DFS's RxL sales summary, store x maj-cat x month: PLAN = sale plan, BGT = budget (RXL target), LY = last year, "
             "AUTO = auto sale plan; fixtures by source (model, budget, LYSP, auto, planned, gandola); GAPS = rows where the "
             "plan departs from the model / budget / LYSP. CAUTION: this is DFS's saved RxL summary (As of = when DFS last saved it), "
             "not the approved month plan - for the approved sale budget use the SALE PLAN reports.",
        extra=[("FL", "Floor", "FL", None)],
        meas=[S("PLAN_V", "PLAN-V", "PLAN_V", "v"), S("BGT_V", "BGT-V (RXL)", "BGT_V", "v"), S("LY_V", "LY-V", "LY_V", "v"),
              R("PLAN_VS_BGT", "PLAN vs BGT %", "PLAN_V", "BGT_V", minus=True), R("PLAN_VS_LY", "PLAN vs LY %", "PLAN_V", "LY_V", minus=True),
              S("AUTO_V", "AUTO-V", "AUTO_V", "v"), S("PLAN_Q", "PLAN-Q", "PLAN_Q"), S("BGT_Q", "BGT-Q", "BGT_Q"), S("LY_Q", "LY-Q", "LY_Q"),
              S("DISP_Q", "DISP-Q", "DISP_Q", flow=False), S("BGT_DISP", "BGT DISP-Q", "BGT_DISP_Q", flow=False),
              S("PLANNED_FIX", "PLANNED FIX", "PLANNED_FIX", "d", flow=False), S("GND_FIX", "GANDOLA FIX", "GANDOLA_FIX", "d", flow=False),
              S("MODEL_FIX", "MODEL FIX", "MODEL_FIX", "d", flow=False), S("BGT_FIX", "BGT FIX", "BGT_FIX", "d", flow=False),
              S("AUTO_FIX", "AUTO FIX", "AUTO_FIX", "d", flow=False),
              S("L3M_V", "ACT L3M-V", "ACT_L3M_V", "v", flow=False), R("L3M_GR", "L3M GR%", "ACT_L3M_V", "ACT_L3M_LY_V", minus=True, flow=False),
              S("GAP_MODEL", "GAPS vs MODEL", "N_GAP_MODEL"), S("GAP_BGT", "GAPS vs BGT", "N_GAP_BGT"),
              S("GAP_LYSP", "GAPS vs LYSP", "N_GAP_LYSP"), S("FLR_MOVED", "FLOOR MOVES", "N_FLR_MOVED")],
        tile=("PLAN_V", "Plan (all months)")),
    "rxlt": dict(
        view=f"{SCH}.V_PLN_RXL_TGT", month=True, asof="UPDATED_AT", grain=["ST_CD"], products=False,
        src="DFS › Akash sir module › Master Data › Store Month RXL (AKS_SILVER.SLV_STORE_RXL)",
        note="The store RXL target per month as uploaded in DFS (Store Month RXL), against last year's same-period RXL. "
             "GR% = target over LYSP.",
        meas=[S("RXL", "RXL TARGET", "RXL_VALUE", "d"), S("LYSP", "LYSP RXL", "LYSP_RXL", "d"),
              R("GR", "GR% vs LYSP", "RXL_VALUE", "LYSP_RXL", minus=True)],
        tile=("RXL", "RXL target (all months)")),
    "ssn": dict(
        view=f"{SCH}.V_PLN_SSN", month=False, asof="BUILT_AT", grain=["PERIOD", "STATE", "SSN"], stores=False, products=False,
        src="DFS › Akash sir module › Planning › NAT Model › STATE-SSN (AKS_GOLD.GLD_STATE_SSN_FIX)",
        note="DFS's NAT model season plan: fixtures per state x season for each plan period. STATE-SSN FIX = the state's "
             "season fixtures; AUTO FIX = the algorithm's; MANUAL vs AUTO = the planners' change; CONT% = the season's revised "
             "contribution.",
        extra=[("PERIOD", "Plan period", "PERIOD", None), ("STATE", "State", "STATE", None), ("SSN", "Season", "SSN", None),
               ("FIX_SOURCE", "Auto / manual", "FIX_SOURCE", None)],
        meas=[S("SSN_FIX", "STATE-SSN FIX", "STATE_SSN_FIX", "d"), S("AUTO_FIX", "AUTO FIX", "BGT_AUTO_FINAL_FIX", "d"),
              S("MAN_VS_AUTO", "MANUAL vs AUTO FIX", "MANUAL_VS_AUTO_FIX", "d"), S("NAT_DIV", "NAT DIV MODEL", "NAT_DIV_MODEL", "d"),
              AV("CONT", "REV CONT%", "FINAL_REV_CONT_PCT", "p"), AV("MODEL_VS_AUTO", "MODEL vs AUTO %", "MODEL_VS_AUTO_PCT", "p"),
              S("LW_FIX", "REF LW FIX", "REF_LW_FIX", "d"), S("LW4_FIX", "REF L4W FIX", "REF_LW4_FIX", "d"),
              S("LY_SSN_FIX", "REF LY SSN FIX", "REF_LY_SSN_FIX", "d"), S("LYSP_M_FIX", "REF LYSP MONTH FIX", "REF_LYSP_MONTH_FIX", "d")],
        tile=("SSN_FIX", "State-season fixtures")),
    "cal": dict(
        view=f"{SCH}.V_PLN_CAL", month=False, asof=None, grain=["ST_CD", "CAL_DATE"], products=False,
        src="DFS › Akash sir module › Master Data › LYSP Master Planning (AKS_SILVER.SLV_LYSP_MASTER_PLANNING)",
        note="The DFS planning calendar: every store x day with its financial year and week and the last-year same day "
             "(LYS date) and same month (LYSM date) the plans compare with. DFS has not filled the festival / season columns "
             "of this calendar yet.",
        extra=[("FY", "Financial year", "FY", None), ("FY_WK", "FY week", "FY_WK", None), ("CAL_MONTH", "Month", "CAL_MONTH", None),
               ("CAL_DATE", "Date", "CAL_DATE", None), ("LYS_DATE", "LYS date", "LYS_DATE", None),
               ("LYSM_DATE", "LYSM date", "LYSM_DATE", None), ("LY_FY_WK", "LY FY week", "LY_FY_WK", None)],
        meas=[S("DAYS", "DAYS", "1"), ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
        tile=("DAYS", "Store-days")),
    "fest": dict(
        view=f"{SCH}.V_PLN_FEST", month=False, asof=None, grain=["ST_CD", "FESTIVAL"], products=False,
        src="DFS › Akash sir module › Master Data › Store Master festival flags (AKS_SILVER.SLV_DIM_STORE)",
        note="Which festivals each store plans for (DFS store master Y / N flags: Durga Puja, Diwali, Chhath, Eid, Holi, "
             "Pongal, Bihu ...). STORES Y = stores that celebrate it; COVER% = share of stores.",
        extra=[("FESTIVAL", "Festival", "FESTIVAL", None), ("APPLICABLE", "Applicable (Y / N)", "APPLICABLE", None),
               ("PUJA_STAT", "Puja status", "PUJA_STAT", None), ("WINTER_GROUP", "Winter group", "WINTER_GROUP", None)],
        meas=[S("ST_Y", "STORES Y", "ST_FEST"), S("ST_ALL", "STORES", "ST_ALL"), R("COVER", "COVER %", "ST_FEST", "ST_ALL")],
        tile=("ST_Y", "Store-festivals (Y)")),
    "store": dict(
        view=f"{SCH}.V_PLN_STORE", month=False, asof=None, grain=["ST_CD"], products=False,
        src="SILVER.VW_MIS_STORE_MASTER + DFS AKS_SILVER.SLV_DIM_STORE (Store Master)",
        note="The planning store master: hierarchy, cluster, store type and status, old / new, RDC / hub, book-fold and "
             "puja status, opening date, area, fixtures and PSF - one row per store.",
        extra=[("AREA_NM", "Area", "AREA_NM", None), ("HUB", "Hub", "HUB_CD", "HUB_NM"), ("PLN_STATUS", "Planning status", "PLN_STATUS", None),
               ("BK_FLD", "Book-fold status", "BK_FLD_STATUS", None), ("PUJA_STAT", "Puja status", "PUJA_STAT", None),
               ("WINTER_GROUP", "Winter group", "WINTER_GROUP", None), ("REF_ST", "Reference store", "REF_ST_CD", "REF_ST_NM"),
               ("PLANT_TYPE", "Plant type", "PLANT_TYPE", None), ("ST_OP_DT", "Opening date", "ST_OP_DT", None)],
        meas=[S("N_ST", "STORES", "N_ST"), S("FIX", "FIXTURES", "ST_FIX", "d"), S("AREA", "AREA (SQFT)", "ST_AREA"),
              S("ACT_AREA", "ACT AREA (SQFT)", "ACT_ST_AREA"), R("AREA_PER_FIX", "AREA / FIX", "ST_AREA", "ST_FIX", x100=False),
              AV("PSF", "AVG PSF", "AVG_PSF", "d"), AV("APF", "APF", "APF", "d"), AV("TR_DAYS", "TRANSIT DAYS", "IN_TR_DAYS", "d")],
        tile=("N_ST", "Stores")),
    "auto": dict(
        view=f"{SCH}.V_PLN_AUTO_SALE", month=True, asof="APPROVED_AT", grain=["ST_CD", "MAJ_CAT"],
        src="DFS › Akash sir module › Planning › Auto Sale Plan › Live (AKS_GOLD.VW_AUTO_SALE_LIVE)",
        note="The approved DFS Auto Sale Plan (Auto Sale Live): for each month the auto sale run approved in DFS, store x maj-cat. "
             "BGT = the month's sale budget; AUTO = the algorithm's sale plan (from last-week / budget / algo references); FINAL = the "
             "final plan after caps; MTD / L7 / L30 = actual sale (current month only); MTD BGT = budget for the days gone; ACH% = "
             "actual / MTD budget; PROJ = DFS's projected month sale (MTD + remaining days).",
        meas=[S("FINAL_V", "FINAL PLAN-V", "FINAL_V", "v"), S("FINAL_Q", "FINAL PLAN-Q", "FINAL_Q"),
              S("BGT_V", "BGT-V", "BGT_V", "v"), S("BGT_Q", "BGT-Q", "BGT_Q"),
              S("AUTO_V", "AUTO PLAN-V", "AUTO_V", "v"), S("AUTO_Q", "AUTO PLAN-Q", "AUTO_Q"),
              R("FINAL_VS_BGT", "FINAL vs BGT %", "FINAL_V", "BGT_V", minus=True), R("AUTO_VS_BGT", "AUTO vs BGT %", "AUTO_V", "BGT_V", minus=True),
              R("AUTO_GM_P", "AUTO GM%", "AUTO_GM_V", "AUTO_V"),
              S("MTD_V", "MTD SALE-V", "MTD_V", "v"), S("MTD_Q", "MTD SALE-Q", "MTD_Q"), S("BGT_MTD", "MTD BGT-V", "BGT_MTD_V", "v"),
              R("MTD_ACH", "MTD ACH% (vs MTD BGT)", "MTD_V", "BGT_MTD_V"), DF("MTD_GAP", "MTD GAP-V", "MTD_V", "BGT_MTD_V", "v"),
              R("MTD_GM_P", "MTD GM%", "MTD_GM_V", "MTD_V"),
              S("PROJ_V", "PROJ MONTH SALE-V", "PROJ_MONTH_V", "v"), R("PROJ_VS_BGT", "PROJ vs BGT %", "PROJ_MONTH_V", "BGT_V", minus=True),
              S("REM_BGT", "REM BGT-V", "REM_BGT_SALE_V", "v"), S("L7_V", "L7D SALE-V", "L7_V", "v"), S("L30_V", "L30D SALE-V", "L30_V", "v"),
              S("DISP_Q", "DISP-Q", "DISP_QTY", flow=False), S("DISP_FIX", "DISP FIX", "DISP_FIX", "d", flow=False),
              S("STK_Q", "STORE STK-Q (0001)", "STK_0001_Q", flow=False)],
        tile=("FINAL_V", "Final auto plan (all months)")),
    "dst": dict(
        view=f"{SCH}.V_PLN_DAY_ST", month=False, asof="SYNCED_AT", grain=["ST_CD", "CAL_DATE"], products=False,
        src="DFS › Akash sir module › Sale Plan › Day Wise Plan › Store Day Wise Live (AKS_GOLD.STORE_DAY_WISE_LIVE)",
        note="The approved DFS day-wise sale plan (WITH store-transfer), store x day, against the actual sale of each day: PLAN = the "
             "day's plan; PLAN (TO DATE) = plan of the days with sale loaded; ACH% = actual / plan to date; GAP = actual - plan to date "
             "(negative = behind); LYSP = last year same day (DFS's LYSP date); GR% = actual over LYSP; RXL = the day's RXL. Opens on "
             "the current month - change Month in the filters.",
        extra=[("CAL_MONTH", "Month", "CAL_MONTH", None), ("FY_WEEK", "FY week", "FY_WEEK", None), ("CAL_DATE", "Date", "CAL_DATE", None),
               ("DAY_NAME", "Day", "DAY_NAME", None), ("DAY_STATUS", "Actual / future", "DAY_STATUS", None)] + [("FESTIVAL", "Festival", "FESTIVAL", None)],
        meas=[S("PLAN_V", "PLAN-V", "PLAN_V", "v"), S("ACT_V", "ACT SALE-V", "ACT_V", "v"), R("ACH", "ACH% V", "ACT_V", "PLAN_TD_V"),
              DF("GAP", "GAP-V (ACT - PLAN)", "ACT_V", "PLAN_TD_V", "v"), S("PLAN_TD", "PLAN-V (TO DATE)", "PLAN_TD_V", "v"),
              S("LYSP", "LYSP-V", "LYSP_V", "v"), S("LYSP_TD", "LYSP-V (TO DATE)", "LYSP_TD_V", "v"),
              R("GR", "GR% vs LYSP", "ACT_V", "LYSP_TD_V", minus=True), R("PLAN_GR", "PLAN GR% vs LYSP", "PLAN_V", "LYSP_V", minus=True),
              S("RXL", "RXL-V", "RXL_V", "v"), S("PLAN_Q", "PLAN-Q", "PLAN_Q"), S("ACT_Q", "ACT SALE-Q", "ACT_Q"),
              ("STORES", "STORES", "q", "cd", ("ST_CD",), False), ("DAYS", "DAYS", "q", "cd", ("CAL_DATE",), False),
              S("FEST", "FESTIVAL STORE-DAYS", "FEST_DAY")],
        tile=("ACT_V", "Actual sale (filtered days)")),
    "dmj": dict(
        view=f"{SCH}.V_PLN_DAY_MJ", month=False, asof="CAL_DATE", grain=["ST_CD", "MAJ_CAT", "CAL_DATE"],
        src="DFS › Akash sir module › Sale Plan › Day Wise Plan Live (AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE_LIVE) + actual sale (BRONZE.DAY_WISE_ST_VAR_SALE)",
        note="The approved DFS day-wise sale plan (WITH store-transfer), store x maj-cat x day, for the current and next month, against "
             "the actual sale of each day: PLAN (TO DATE) = plan of the days with sale loaded; ACH% = actual / plan to date; GAP = "
             "actual - plan to date (negative = behind); LYSP = last year same period; GR% = actual over LYSP; DAY CONT% = the day's "
             "share of the month's plan. Opens on the current month.",
        extra=[("CAL_MONTH", "Month", "CAL_MONTH", None), ("FY_WEEK", "FY week", "FY_WEEK", None), ("CAL_DATE", "Date", "CAL_DATE", None),
               ("DAY_NAME", "Day", "DAY_NAME", None), ("DAY_STATUS", "Actual / future", "DAY_STATUS", None)],
        meas=[S("PLAN_V", "PLAN-V", "PLAN_V", "v"), S("ACT_V", "ACT SALE-V", "ACT_V", "v"), R("ACH", "ACH% V", "ACT_V", "PLAN_TD_V"),
              DF("GAP", "GAP-V (ACT - PLAN)", "ACT_V", "PLAN_TD_V", "v"), S("PLAN_TD", "PLAN-V (TO DATE)", "PLAN_TD_V", "v"),
              S("PLAN_Q", "PLAN-Q", "PLAN_Q"), S("ACT_Q", "ACT SALE-Q", "ACT_Q"), R("ACH_Q", "ACH% Q", "ACT_Q", "PLAN_TD_Q"),
              DF("GAP_Q", "GAP-Q", "ACT_Q", "PLAN_TD_Q"),
              S("LYSP", "LYSP-V", "LYSP_V", "v"), R("GR", "GR% vs LYSP", "ACT_V", "LYSP_TD_V", minus=True),
              R("GM_P", "ACT GM%", "ACT_GM_V", "ACT_V"), AV("CONT", "DAY CONT%", "DAY_CONT_PCT", "p")],
        tile=("ACT_V", "Actual sale (filtered days)")),
    "sa": dict(
        view=f"{SCH}.V_PLN_ST_ART", month=False, asof="AS_OF_DT", grain=["CAL_MONTH", "ST_CD", "GEN_ART_NUMBER", "CLR"],
        src="DFS › Akash sir module › Auto Sale Plan › Gen-Art Colour › Live (AKS_GOLD.VW_AUTO_GENCLR_LIVE) + actual sale / store "
            "stock (PULSE.ST_ART_EXP - the ST-ARTICLE Explorer's numbers)",
        note="STORE x GEN-ARTICLE x COLOUR (option) plan from DFS's approved Auto Sale Gen-Art Colour plan, against the live actual sale "
             "and store stock of the current month (as of the ST-ARTICLE data date). Only the maj-cats DFS plans at article level are "
             "shown (today M_JEANS; a maj-cat DFS adds appears by itself). PLAN-Q = the option's month plan; PLAN TO DATE = month plan x "
             "days gone / month days; ACH% / GAP = actual MTD of the planned options vs plan to date (negative = behind); BALANCE = month "
             "plan - MTD; DISP NORM = DFS display quantity per option (density x listed); DISP SHORT = norm - store stock (broken option); "
             "EXCESS = store stock above display norm + balance plan; COVER DAYS = stock of planned options / plan per day; SELL-THRU = MTD "
             "/ (MTD + stock). STATUS: 1 planned, no stock - 2 planned, below display - 3 planned, OK - 4 planned, excess - 5 not in plan, "
             "has stock - 6 not in plan, sale only. Store stock = 0001; DC stock is not in this report. Opens on the current month; later "
             "months are plan only.",
        extra=[("CAL_MONTH", "Month", "CAL_MONTH", None), ("MONTH_STATUS", "Month status", "MONTH_STATUS", None),
               ("MC", "MC", "MC_CODE", None), ("ART", "Gen-article", "GEN_ART_NUMBER", "GEN_ART_DESC"), ("CLR", "Colour", "CLR", None),
               ("PLAN_STATUS", "Plan / stock status", "PLAN_STATUS", None), ("MRP", "MRP", "MRP_S", None),
               ("RNG_SEG", "Range segment", "RNG_SEG", None), ("MVGR", "MVGR", "MVGR", None), ("VND", "Vendor", "M_VND_CD", "M_VND_NM")],
        meas=[S("PLAN_Q", "PLAN-Q (MONTH)", "PLAN_Q"), S("PLAN_TD_Q", "PLAN-Q (TO DATE)", "PLAN_TD_Q"), S("MTD_Q", "MTD SALE-Q", "MTD_Q"),
              R("ACH_Q", "ACH% Q (vs PLAN TO DATE)", "MTD_Q_PLANNED", "PLAN_TD_Q"),
              DF("GAP_Q", "GAP-Q (ACT - PLAN TO DATE)", "MTD_Q_PLANNED", "PLAN_TD_Q"),
              S("BAL_Q", "BALANCE PLAN-Q (MONTH - MTD)", "BAL_Q"), S("L7_Q", "L7D SALE-Q", "L7_Q"), S("L4W_Q", "L4W SALE-Q", "L4W_Q"),
              S("STK_Q", "STORE STK-Q (0001)", "STK_Q", flow=False), S("STK_V", "STORE STK-V (0001)", "STK_V", "v", flow=False),
              S("TTL_STK_Q", "TOTAL STORE STK-Q", "TTL_STK_Q", flow=False), S("SIT_Q", "IN-TRANSIT (SIT)-Q", "SIT_Q", flow=False),
              S("DISP_Q", "DISP NORM-Q (DFS)", "DISP_Q", flow=False), S("DISP_SHORT", "DISP SHORT-Q (BROKEN)", "DISP_SHORT_Q", flow=False),
              S("EXCESS", "EXCESS-Q (STK > DISP + BAL PLAN)", "EXCESS_Q", flow=False),
              RAW("COVER", "STK COVER DAYS (@ PLAN RATE)", "SUM(IFF(IN_PLAN_N = 1, STK_Q, NULL)) / NULLIF(SUM(PLAN_PD_Q), 0)"),
              R("STR", "SELL-THRU % (MTD)", "MTD_Q", "STR_DEN_Q"), S("MTD_V", "MTD SALE-V", "MTD_V", "v"),
              R("GM_P", "MTD GM%", "MTD_GM_V", "MTD_V"), S("PLAN_V", "PLAN-V @MRP", "PLAN_MRP_V", "v"),
              ("STORES", "STORES", "q", "cd", ("ST_CD",), False), ("ARTS", "GEN-ARTS", "q", "cd", ("GEN_ART_NUMBER",), False),
              ("OPTS", "OPTIONS (GEN-ART x CLR)", "q", "cd", ("OPTION_KEY",), False),
              S("PLANNED_N", "PLANNED STORE-OPTIONS", "IN_PLAN_N"), S("NO_STK_N", "PLANNED · NO STOCK (STORE-OPTIONS)", "NO_STK_N"),
              S("NIP_N", "NOT IN PLAN · HAS STOCK (STORE-OPTIONS)", "NIP_STK_N"), AV("RATE", "DFS DAILY RATE (AVG)", "FINAL_RATE")],
        tile=("MTD_Q", "Actual MTD sale-Q")),
    "fa": dict(
        view=f"{SCH}.V_PLN_FA", month=False, asof="AS_OF", grain=["ST_CD", "ARTICLE"], products=False,
        src="SAP non-trade (NT) articles: store budget MBQ (BRONZE.MBQ_FA_CO_STORE, MBQ file of 05-Oct-2026) vs store stock of the latest day (BRONZE.MIS_VERT_INV_ART)",
        note="FA = FIXED ASSETS (SAP non-trade division FA): retail fixtures (gondolas, wall bays, I-rods, H-bars, shelves, brackets), "
             "retail accessories (hangers, hard tags, stands), furniture, AC, lights, IT hardware, CCTV, genset. Store x article: the "
             "budget MBQ against the stock on the latest day (As of). SHORT = MBQ not covered by stock; EXCESS = stock above MBQ; "
             "FILL % = stock up to MBQ / MBQ. Articles in stock with no MBQ show as 'NO MBQ'.",
        extra=[("FACO_DIV", "FA / CO division", "FACO_DIV", None), ("SUB_DIV", "Family (sub-division)", "SUB_DIV", None),
               ("MC", "MC", "MC_CD", "MC_DESC"), ("ART", "Article", "ARTICLE", "ART_DESC"), ("PUR_TYPE", "Purchase type", "PUR_TYPE", None),
               ("MBQ_STATUS", "MBQ given", "MBQ_STATUS", None)],
        meas=[S("MBQ", "BGT MBQ-Q", "BGT_MBQ"), S("CL_Q", "STK-Q", "CL_Q"), S("CL_V", "STK-V", "CL_V", "v"),
              S("FILL", "FILLED-Q (UP TO MBQ)", "FILL_Q"), R("FILL_P", "FILL % vs MBQ", "FILL_Q", "BGT_MBQ"),
              S("SHORT", "SHORT-Q vs MBQ", "SHORT_Q"), S("EXCESS", "EXCESS-Q vs MBQ", "EXCESS_Q"), S("NEG", "NEG STK-Q", "NEG_Q"),
              ("ARTS", "ARTICLES", "q", "cd", ("ARTICLE",), False), ("STORES", "STORES", "q", "cd", ("ST_CD",), False),
              RAW("ST_SHORT", "STORES WITH SHORT", "COUNT(DISTINCT IFF(SHORT_Q > 0, ST_CD, NULL))", "q"),
              S("IN_Q", "IN-Q (DAY)", "IN_Q"), S("OUT_Q", "OUT-Q (DAY)", "OUT_Q")],
        tile=("CL_V", "FA stock value")),
    "co": dict(
        view=f"{SCH}.V_PLN_CO", month=False, asof="AS_OF", grain=["ST_CD", "ARTICLE"], products=False,
        src="SAP non-trade (NT) articles: store budget MBQ (BRONZE.MBQ_FA_CO_STORE, MBQ file of 05-Oct-2026) vs store stock of the latest day (BRONZE.MIS_VERT_INV_ART)",
        note="CO = CONSUMABLES (SAP non-trade division CO): carry bags, cash rolls, DC pack (barcode rolls, ribbon, tape), stationery, "
             "uniforms, R&M, marketing, sanitary and electrical spares. Store x article: the budget MBQ against the stock on the latest "
             "day (As of). SHORT = MBQ not covered by stock; EXCESS = stock above MBQ; FILL % = stock up to MBQ / MBQ. Articles in "
             "stock with no MBQ show as 'NO MBQ'.",
        extra=[("FACO_DIV", "FA / CO division", "FACO_DIV", None), ("SUB_DIV", "Family (sub-division)", "SUB_DIV", None),
               ("MC", "MC", "MC_CD", "MC_DESC"), ("ART", "Article", "ARTICLE", "ART_DESC"), ("PUR_TYPE", "Purchase type", "PUR_TYPE", None),
               ("MBQ_STATUS", "MBQ given", "MBQ_STATUS", None)],
        meas=[S("MBQ", "BGT MBQ-Q", "BGT_MBQ"), S("CL_Q", "STK-Q", "CL_Q"), S("CL_V", "STK-V", "CL_V", "v"),
              S("FILL", "FILLED-Q (UP TO MBQ)", "FILL_Q"), R("FILL_P", "FILL % vs MBQ", "FILL_Q", "BGT_MBQ"),
              S("SHORT", "SHORT-Q vs MBQ", "SHORT_Q"), S("EXCESS", "EXCESS-Q vs MBQ", "EXCESS_Q"), S("NEG", "NEG STK-Q", "NEG_Q"),
              ("ARTS", "ARTICLES", "q", "cd", ("ARTICLE",), False), ("STORES", "STORES", "q", "cd", ("ST_CD",), False),
              RAW("ST_SHORT", "STORES WITH SHORT", "COUNT(DISTINCT IFF(SHORT_Q > 0, ST_CD, NULL))", "q"),
              S("IN_Q", "IN-Q (DAY)", "IN_Q"), S("OUT_Q", "OUT-Q (DAY)", "OUT_Q")],
        tile=("CL_V", "CO stock value")),
    "algo": dict(
        view=f"{SCH}.V_PLN_ALGO", month=False, asof="LOADED_AT", grain=["SEQ"], stores=False, products=False,
        src="DFS › Akash sir module › every plan's Info / Plan Info / Info & Formulas / Column Info / User Guide page and the Algo Config page",
        note="ALGO MASTER: how every DFS plan is calculated - the algorithm steps, column formulas and parameters (with their defaults) "
             "exactly as the Info pages of the Akash sir module describe them: Sale Plan (week / month / day-wise / dynamic), Auto Sale "
             "Plan, NAT Model / SSN, Contribution %, Space Plan / Fixture Core, Display Plan, Transfer In, Purchase Plan, Transfer Out, "
             "Carry Forward and OPT PR. Detail = one row per step / formula; SOURCE = the DFS page.",
        extra=[("PLAN_AREA", "Plan area", "PLAN_AREA", None), ("PLAN", "Plan", "PLAN", None), ("SECTION", "Section", "SECTION", None),
               ("ITEM", "Step / column / parameter", "ITEM", None)],
        dims=[("STEP_NO", "Step"), ("DEFINITION_FORMULA", "Definition / formula"), ("PARAMETERS_DEFAULTS", "Parameters / defaults"),
              ("GRAIN", "Grain"), ("SOURCE_PAGE", "DFS page")],
        meas=[S("N", "ITEMS", "N_ITEMS"), S("N_PARAMS", "WITH PARAMETERS", "N_PARAMS")],
        tile=("N", "Algorithm items")),
    "prod": dict(
        view=f"{SCH}.V_PLN_PRODUCT", month=False, asof="UPDATED_AT", grain=["MAJ_CAT"], stores=False,
        src="DFS › Akash sir module › Master Data › Product Master (AKS_SILVER.SLV_DIM_PRODUCT)",
        note="The planning product master per maj-cat: segment, division, sub-division, season, ASP / ACP and the display "
             "densities the space plan uses.",
        extra=[("MAJ_CAT_ST", "Maj-cat status", "MAJ_CAT_ST", None), ("BOOK_FOLD", "Book-fold category", "BOOK_FOLD_CAT", None)],
        meas=[S("N_MJ", "MAJ-CATS", "N_MJ"), AV("ASP", "ASP", "ASP"), AV("ACP", "ACP", "ACP"),
              R("MARGIN", "MARGIN % (ASP)", "ASP - ACP", "ASP"),
              AV("DENS", "DENSITY 7FT", "DENSITY_7FT"), AV("ACC_DENS", "ACC DENSITY", "ACC_DENSITY"),
              AV("BF_DENS", "BOOK-FOLD DENSITY", "BOOK_FOLD_DENSITY")],
        tile=("N_MJ", "Maj-cats")),
    # 23-Nov-2026 (user: "gap report of the ST-MJ Explorer (MRST) under Planning > MRST, same as MIS workspace"; BRD "Display GAP
    # Report" from Nishant Singh, Excel MR-ST-TTL-SCM 06-ST-MJ): the dev team's BRD build GOLD.ST_MJ_GAP (store x maj-cat x
    # report month, daily 06:00 IST, +/-20% from GOLD.ST_MJ_GAP_CONFIG) with the planning store hierarchy - view PULSE.V_PLN_DISPLAY_GAP.
    # Gap % are worked out on the group's totals (BGT / base - 1); GAP ROWS = rows whose own ratio breaches the threshold.
    "dgap": dict(
        view=f"{SCH}.V_PLN_DISPLAY_GAP", month=True, asof="BUILT_AT", grain=["ST_CD", "MAJ_CAT"],
        src="BRD Display GAP Report (Excel MR-ST-TTL-SCM 06-ST-MJ) - GOLD.ST_MJ_GAP over GOLD.ST_MJ_PLAN (built daily 06:00 IST)",
        note="DISPLAY GAP, store x maj-cat, per report month (M1 / M2 headings; CM = this month). DISPLAY-FIXTURE GAP: BGT FIX (the "
             "month's budget fixtures) against PRV MTH FIX (last month's), LYSP FIX and LYSP AUTO FIX - GAP % = BGT / base - 1. "
             "DISPLAY-QUANTITY GAP: MBQ = fixtures x density - PRV MTH FIX x LAST AVG DENCT, BGT FIX x AVG DENCT, LYSP FIX x AVG "
             "DENCT; DIFF = BGT MBQ - LYSP MBQ; BGT vs LYSP STK % = BGT MBQ / LYSP MBQ - 1. GAP ROWS = store x maj-cat rows whose "
             "own ratio is beyond +/-20% (in Detail each row shows 1 = GAP). LAST AVG DENCT has no feed yet: it repeats AVG DENCT.",
        extra=[("HUB", "Hub", "HUB_NM", None), ("PLN_ST_STATUS", "ST status (plan)", "PLN_ST_STATUS", None)],
        meas=[S("PRV_FIX", "PRV MTH FIX", "FIX_PRV", "d", flow=False), S("BGT_FIX", "BGT FIX", "FIX_BGT", "d", flow=False),
              S("LYSP_FIX", "LYSP FIX", "FIX_LYSP", "d", flow=False), S("AUTO_FIX", "LYSP AUTO FIX", "FIX_AUTO", "d", flow=False),
              R("G_PRV", "BGT vs PRV MTH FIX %", "FIX_BGT", "FIX_PRV", minus=True, flow=False),
              S("N_PRV", "GAP ROWS (vs PRV MTH)", "N_GAP_FIX_PRV", flow=False),
              R("G_LYSP", "BGT vs LYSP FIX %", "FIX_BGT", "FIX_LYSP", minus=True, flow=False),
              S("N_LYSP", "GAP ROWS (vs LYSP)", "N_GAP_FIX_LYSP", flow=False),
              R("G_AUTO", "BGT vs LYSP AUTO %", "FIX_BGT", "FIX_AUTO", minus=True, flow=False),
              S("N_AUTO", "GAP ROWS (vs LYSP AUTO)", "N_GAP_FIX_AUTO", flow=False),
              AV("DEN", "AVG DENCT", "DEN_CUR"), AV("DEN_LAST", "LAST AVG DENCT", "DEN_LAST"),
              S("MBQ_PRV", "MBQ AS PER PRV MTH FIX", "MBQ_PRV", flow=False), S("MBQ_BGT", "MBQ AS PER BGT FIX", "MBQ_BGT", flow=False),
              S("MBQ_LYSP", "MBQ AS PER LYSP FIX", "MBQ_LYSP", flow=False),
              DF("MBQ_DIFF", "DIFF BGT & LYSP MBQ", "MBQ_BGT", "MBQ_LYSP", flow=False),
              R("G_QTY", "BGT vs LYSP STK %", "MBQ_BGT", "MBQ_LYSP", minus=True, flow=False),
              S("N_QTY", "GAP ROWS (QTY vs LYSP)", "N_GAP_QTY", flow=False),
              ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
        tile=("STORES", "Stores")),
}

# ── the reports: code -> (view, title, matrix, mode, levels path, default measure ids) ──
#   mode "tree" = a one-liner (rolled up, top levels first); "detail" = every row of the grain
REPORTS = collections.OrderedDict([
    ("pln-sale-plan-1l", ("sale", "SALE PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                          ["PLAN_V", "LYSP_V", "GR_V", "PLAN_Q", "GR_Q", "ASP"])),
    ("pln-sale-plan", ("sale", "MR-ST-MJ SALE PLAN (APPROVED)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                       ["PLAN_Q", "PLAN_V", "LYSP_Q", "LYSP_V", "GR_Q", "GR_V", "WO_Q", "WO_V", "ASP"])),
    ("pln-sale-ach-1l", ("ach", "SALE vs PLAN · ONE LINER (TD / MTD)", "gap_one", "tree", ["ZONE", "REG", "ST"],
                         ["M_PLAN_V", "MTD_PLAN_V", "MTD_SALE_V", "MTD_ACH_V", "MTD_GAP_V", "MTD_GR_V", "PROJ_ACH", "REQ_DAY_V", "TD_PLAN_V", "TD_SALE_V", "TD_ACH_V"])),
    ("pln-sale-ach", ("ach", "SALE vs PLAN GAP · ST-MJ (TD / MTD)", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["M_PLAN_Q", "MTD_PLAN_Q", "MTD_SALE_Q", "MTD_ACH_Q", "MTD_GAP_Q", "M_PLAN_V", "MTD_PLAN_V", "MTD_SALE_V", "MTD_ACH_V",
                       "MTD_GAP_V", "MTD_GR_V", "TD_PLAN_V", "TD_SALE_V", "TD_ACH_V"])),
    ("pln-trf-in-1l", ("trf", "TRANSFER IN PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                       ["TRF_IN_Q", "CM_SALE", "CL_STK", "ST_MBQ", "EXCESS", "COVER_D"])),
    ("pln-trf-in", ("trf", "MR-ST-MJ TRANSFER IN PLAN (APPROVED)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                    ["OP_STK", "CM_SALE", "CM1_SALE", "DISP_CL", "ST_MBQ", "TRF_IN_Q", "CL_STK", "NET_CL", "EXCESS", "COVER_D", "OPT_CNT"])),
    ("pln-trf-gap-1l", ("trf", "STORE EXCESS STOCK vs MBQ · ONE LINER", "gap_one", "tree", ["ZONE", "REG", "ST"],
                        ["ST_MBQ", "CL_STK", "EXCESS", "EXCESS_P", "COVER_D"])),
    ("pln-trf-gap", ("trf", "STORE EXCESS STOCK vs MBQ · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                     ["ST_MBQ", "CL_STK", "NET_CL", "EXCESS", "EXCESS_P", "COVER", "COVER_D", "TRF_IN_Q"])),
    ("pln-stk-plan-1l", ("trf", "STOCK PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                         ["OP_STK", "TRF_IN_Q", "CM_SALE", "CL_STK", "ST_MBQ", "COVER_D"])),
    ("pln-stk-plan", ("trf", "MR-ST-MJ STOCK PLAN (OPENING → CLOSING)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["OP_STK", "TRF_IN_Q", "CM_SALE", "CL_STK", "ST_MBQ", "DISP_CL", "NET_CL", "COVER", "COVER_D", "DC_MBQ"])),
    ("pln-cf-plan-1l", ("trf", "CARRY FORWARD PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                        ["CF", "OP_STK", "CM_SALE", "TRF_IN_Q"])),
    ("pln-cf-plan", ("trf", "MR-ST-MJ CARRY FORWARD PLAN", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                     ["CF", "OP_STK", "CM_SALE", "TRF_IN_Q", "CL_STK"])),
    ("pln-pur-plan-1l", ("pp", "PURCHASE PLAN · ONE LINER", "report_one", "tree", ["SEG", "DIV", "SUB_DIV"],
                         ["PUR_Q", "TRF_OUT", "DC_STK", "DC_CL", "DC_EXC"])),
    ("pln-pur-plan", ("pp", "RDC-MJ PURCHASE PLAN (APPROVED)", "report_detail", "detail", ["RDC", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
                      ["DC_STK", "GRT_STK", "CM_SALE", "TRF_OUT", "DC_MBQ", "PUR_Q", "PUR_ALGO", "DC_CL", "DC_EXC"])),
    ("pln-pur-gap", ("pp", "DC / CO EXCESS STOCK vs MBQ · RDC-MJ", "gap_detail", "detail", ["RDC", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
                     ["DC_CL", "DC_CL_MBQ", "DC_EXC", "DC_EXC_P", "CO_CL", "CO_EXC", "PUR_Q"])),
    ("pln-trf-out-1l", ("pp", "TRANSFER OUT PLAN · ONE LINER", "report_one", "tree", ["SEG", "DIV", "SUB_DIV"],
                        ["TRF_OUT", "CM_TRF_OUT", "CM1_TRF_OUT", "DC_STK"])),
    ("pln-trf-out", ("pp", "RDC-MJ TRANSFER OUT PLAN (DC → STORES)", "report_detail", "detail", ["RDC", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
                     ["DC_STK", "TRF_OUT", "CM_TRF_OUT", "CM1_TRF_OUT", "ST_MBQ", "ST_NET_CL", "DC_CL"])),
    ("pln-pur-cf", ("pp", "RDC-MJ CARRY FORWARD (DC)", "report_detail", "detail", ["RDC", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"],
                    ["CF", "PP_CF", "DC_OP", "PUR_Q", "DC_CL"])),
    ("pln-sale-stk-1l", ("psl", "SALES & STOCK PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                         ["SALE_V", "SALE_Q", "DISP", "GND", "TRF", "PUR"])),
    ("pln-sale-stk", ("psl", "MR-ST-MJ SALES & STOCK PLAN (PLAN STORE LIVE)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["SALE_Q", "SALE_V", "GND", "DISP", "TRF", "PUR", "DISP_COVER"])),
    ("pln-layout-1l", ("sp", "LAYOUT / SPACE PLAN · ONE LINER", "report_one", "tree", ["ZONE", "REG", "ST"],
                       ["INST", "FINAL", "CHG", "DISP", "DISP_PER_FIX"])),
    ("pln-layout", ("sp", "MR-ST-FLR-MJ LAYOUT (SPACE PLAN LIVE)", "report_detail", "detail", ["ST", "FL", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                    ["INST", "FINAL", "CHG", "MIN", "MAX", "NAT", "DISP", "INIT_DISP", "BGT_CM", "DISP_PER_FIX"])),
    ("pln-layout-gap", ("sp", "FIXTURE CHANGE (INSTALLED vs PLANNED) · ST-FLR-MJ", "gap_detail", "detail", ["ST", "FL", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                        ["INST", "FINAL", "CHG", "MIN", "MAX", "FLR_BAL"])),
    ("pln-rxl-tgt", ("rxlt", "STORE RXL TARGET (MONTH-WISE)", "report_one", "tree", ["ZONE", "REG", "ST"], ["RXL", "LYSP", "GR"])),
    ("pln-rxl", ("rxl", "MR-ST-MJ RXL PLAN vs TARGET (RXL SUMMARY)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                 ["PLAN_V", "BGT_V", "LY_V", "PLAN_VS_BGT", "PLAN_VS_LY", "AUTO_V", "PLANNED_FIX", "GND_FIX"])),
    ("pln-rxl-gap", ("rxl", "RXL PLAN GAPS (MODEL / BGT / LYSP) · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                     ["PLAN_V", "BGT_V", "PLAN_VS_BGT", "GAP_MODEL", "GAP_BGT", "GAP_LYSP", "FLR_MOVED"])),
    ("pln-ssn-1l", ("ssn", "SSN PLAN · ONE LINER (PERIOD › SEASON)", "report_one", "tree", ["PERIOD", "SSN", "STATE"],
                    ["SSN_FIX", "AUTO_FIX", "MAN_VS_AUTO", "CONT"])),
    ("pln-ssn", ("ssn", "STATE-SEASON FIXTURE PLAN (NAT MODEL)", "report_detail", "detail", ["PERIOD", "STATE", "SSN"],
                 ["SSN_FIX", "AUTO_FIX", "MAN_VS_AUTO", "NAT_DIV", "CONT", "MODEL_VS_AUTO", "LY_SSN_FIX", "LYSP_M_FIX"])),
    ("pln-fest", ("fest", "FESTIVAL PLAN · STORE x FESTIVAL", "report_detail", "detail", ["ST", "FESTIVAL"], ["ST_Y", "ST_ALL"])),
    ("pln-fest-1l", ("fest", "FESTIVAL PLAN · ONE LINER (FESTIVAL › ZONE)", "report_one", "tree", ["FESTIVAL", "ZONE", "REG"],
                     ["ST_Y", "ST_ALL", "COVER"])),
    ("pln-cal", ("cal", "PLANNING CALENDAR (STORE x DAY, LY MAPPING)", "report_detail", "detail", ["ST", "CAL_DATE"], ["DAYS"])),
    ("pln-cal-1l", ("cal", "PLANNING CALENDAR · ONE LINER (FY › WEEK)", "report_one", "tree", ["FY", "FY_WK", "CAL_DATE"],
                    ["DAYS", "STORES"])),
    ("pln-st-master", ("store", "PLANNING STORE MASTER", "report_detail", "detail", ["ST"], ["N_ST", "FIX", "AREA", "AREA_PER_FIX", "PSF"])),
    ("pln-st-master-1l", ("store", "STORE MASTER · ONE LINER (ZONE › REGION)", "report_one", "tree", ["ZONE", "REG", "ST"],
                          ["N_ST", "FIX", "AREA", "PSF"])),
    ("pln-st-cl-type", ("store", "STORE CLASS / TYPE (TYPE › STATUS › OLD-NEW)", "report_one", "tree", ["ST_TYP", "ST_STAT", "OLD_NEW", "ST"],
                        ["N_ST", "FIX", "AREA", "PSF"])),
    ("pln-st-cluster", ("store", "STORE CLUSTERING (CLUSTER › STORE)", "report_one", "tree", ["CLUSTER", "ST"],
                        ["N_ST", "FIX", "AREA", "PSF"])),
    ("pln-auto-1l", ("auto", "AUTO SALE PLAN · ONE LINER", "report_one", "detail", ["ZONE", "REG", "ST"],
                     ["FINAL_V", "BGT_V", "FINAL_VS_BGT", "AUTO_V", "MTD_V", "MTD_ACH", "PROJ_V"])),
    ("pln-auto", ("auto", "MR-ST-MJ AUTO SALE PLAN (APPROVED)", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                  ["BGT_Q", "BGT_V", "AUTO_Q", "AUTO_V", "FINAL_Q", "FINAL_V", "FINAL_VS_BGT", "MTD_V", "MTD_ACH", "PROJ_V"])),
    ("pln-auto-gap-1l", ("auto", "AUTO SALE vs BGT GAP · ONE LINER (MTD / PROJECTED)", "gap_one", "detail", ["ZONE", "REG", "ST"],
                         ["BGT_MTD", "MTD_V", "MTD_ACH", "MTD_GAP", "PROJ_V", "PROJ_VS_BGT", "REM_BGT"])),
    ("pln-auto-gap", ("auto", "AUTO SALE vs BGT GAP · ST-MJ (MTD / PROJECTED)", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["BGT_MTD", "MTD_V", "MTD_ACH", "MTD_GAP", "PROJ_V", "PROJ_VS_BGT", "FINAL_VS_BGT"])),
    ("pln-day-1l", ("dst", "DAY-WISE SALE PLAN vs ACTUAL · ONE LINER (DATE › ZONE)", "report_one", "detail", ["CAL_DATE", "ZONE", "REG"],
                    ["PLAN_V", "ACT_V", "ACH", "GAP", "LYSP_TD", "GR", "FEST"])),
    ("pln-day-st", ("dst", "ST x DAY SALE PLAN vs ACTUAL (DAY-WISE PLAN LIVE)", "report_detail", "detail", ["ST", "CAL_DATE"],
                    ["PLAN_V", "ACT_V", "ACH", "GAP", "LYSP", "GR", "PLAN_GR", "RXL", "PLAN_Q", "ACT_Q"])),
    ("pln-wk-1l", ("dst", "WEEK-WISE SALE PLAN vs ACTUAL · ONE LINER (FY WEEK › ZONE)", "report_one", "detail", ["FY_WEEK", "ZONE", "REG"],
                   ["PLAN_V", "PLAN_TD", "ACT_V", "ACH", "GAP", "LYSP_TD", "GR"])),
    ("pln-day-gap-1l", ("dst", "DAY-WISE SALE GAP · ONE LINER (DATE › ZONE › REGION)", "gap_one", "detail", ["CAL_DATE", "ZONE", "REG"],
                        ["PLAN_TD", "ACT_V", "GAP", "ACH", "GR"])),
    ("pln-day-gap", ("dst", "DAY-WISE SALE GAP · STORE x DAY", "gap_detail", "detail", ["ST", "CAL_DATE"],
                     ["PLAN_TD", "ACT_V", "GAP", "ACH", "LYSP_TD", "GR", "RXL"])),
    ("pln-day-mj", ("dmj", "MR-ST-MJ DAY-WISE SALE PLAN vs ACTUAL", "report_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "CAL_DATE"],
                    ["PLAN_Q", "PLAN_V", "ACT_Q", "ACT_V", "ACH", "GAP", "LYSP", "GR", "GM_P", "CONT"])),
    ("pln-day-mj-gap", ("dmj", "DAY-WISE SALE GAP · ST-MJ x DAY", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "CAL_DATE"],
                        ["PLAN_TD", "ACT_V", "GAP", "ACH", "GAP_Q", "ACH_Q", "GR"])),
    ("pln-art-1l", ("sa", "STORE-ARTICLE PLAN vs ACTUAL · ONE LINER (MAJ-CAT › ZONE › REGION)", "report_one", "detail", ["MAJ_CAT", "ZONE", "REG"],
                    ["PLAN_Q", "PLAN_TD_Q", "MTD_Q", "ACH_Q", "GAP_Q", "STK_Q", "COVER", "DISP_SHORT", "EXCESS", "NO_STK_N", "NIP_N", "STR"])),
    ("pln-art-st", ("sa", "ST x GEN-ART x COLOUR SALE PLAN vs ACTUAL & STOCK", "report_detail", "detail", ["ST", "MAJ_CAT", "ART", "CLR"],
                    ["PLAN_Q", "PLAN_TD_Q", "MTD_Q", "ACH_Q", "GAP_Q", "BAL_Q", "L7_Q", "STK_Q", "SIT_Q", "DISP_Q", "DISP_SHORT", "COVER", "STR", "MTD_V"])),
    ("pln-art-nat", ("sa", "GEN-ART x COLOUR PLAN vs ACTUAL · ALL STORES (ARTICLE VIEW)", "report_one", "detail", ["MAJ_CAT", "ART", "CLR"],
                     ["STORES", "PLAN_Q", "PLAN_TD_Q", "MTD_Q", "ACH_Q", "GAP_Q", "L7_Q", "STK_Q", "COVER", "STR", "NO_STK_N", "DISP_SHORT", "EXCESS"])),
    ("pln-art-vnd", ("sa", "VENDOR x GEN-ART PLAN vs ACTUAL & STOCK", "report_one", "detail", ["VND", "ART"],
                     ["ARTS", "OPTS", "PLAN_Q", "PLAN_TD_Q", "MTD_Q", "ACH_Q", "GAP_Q", "STK_Q", "COVER", "STR", "MTD_V"])),
    ("pln-art-gap-1l", ("sa", "STORE-ARTICLE GAP · ONE LINER (STATUS › ZONE › REGION)", "gap_one", "detail", ["PLAN_STATUS", "ZONE", "REG"],
                        ["PLANNED_N", "NO_STK_N", "NIP_N", "PLAN_TD_Q", "MTD_Q", "GAP_Q", "STK_Q", "DISP_SHORT", "EXCESS"])),
    ("pln-art-gap", ("sa", "STORE-ARTICLE GAP · NO STOCK / BROKEN / EXCESS (ST x GEN-ART x COLOUR)", "gap_detail", "detail", ["PLAN_STATUS", "ST", "ART", "CLR"],
                     ["PLAN_Q", "PLAN_TD_Q", "MTD_Q", "GAP_Q", "STK_Q", "SIT_Q", "DISP_Q", "DISP_SHORT", "EXCESS", "COVER"])),
    ("pln-art-plan", ("sa", "GEN-ART x COLOUR AUTO PLAN · MONTH-WISE (ALL APPROVED MONTHS)", "report_detail", "detail", ["CAL_MONTH", "MAJ_CAT", "ART", "CLR"],
                      ["STORES", "PLAN_Q", "PLAN_V", "DISP_Q", "PLANNED_N", "RATE"])),
    ("pln-fa-1l", ("fa", "FA (FIXED ASSET) · ONE LINER - MBQ vs STOCK", "report_one", "detail", ["ZONE", "REG", "ST"],
                   ["MBQ", "CL_Q", "CL_V", "FILL_P", "SHORT", "EXCESS", "ST_SHORT"])),
    ("pln-fa", ("fa", "ST-ART FA (FIXED ASSET) MBQ vs STOCK", "report_detail", "detail", ["ST", "SUB_DIV", "MC", "ART"],
                ["MBQ", "CL_Q", "CL_V", "FILL_P", "SHORT", "EXCESS", "NEG"])),
    ("pln-fa-gap-1l", ("fa", "FA SHORT / EXCESS · ONE LINER (FAMILY)", "gap_one", "detail", ["FACO_DIV", "SUB_DIV", "MC"],
                       ["MBQ", "CL_Q", "SHORT", "EXCESS", "FILL_P", "ST_SHORT", "ARTS"])),
    ("pln-fa-gap", ("fa", "FA SHORT / EXCESS vs MBQ · ST-ART", "gap_detail", "detail", ["ST", "SUB_DIV", "MC", "ART"],
                    ["MBQ", "CL_Q", "SHORT", "EXCESS", "FILL_P", "NEG"])),
    ("pln-co-1l", ("co", "CO (CONSUMABLES) · ONE LINER - MBQ vs STOCK", "report_one", "detail", ["ZONE", "REG", "ST"],
                   ["MBQ", "CL_Q", "CL_V", "FILL_P", "SHORT", "EXCESS", "ST_SHORT"])),
    ("pln-co", ("co", "ST-ART CO (CONSUMABLES) MBQ vs STOCK", "report_detail", "detail", ["ST", "SUB_DIV", "MC", "ART"],
                ["MBQ", "CL_Q", "CL_V", "FILL_P", "SHORT", "EXCESS", "NEG"])),
    ("pln-co-gap-1l", ("co", "CO SHORT / EXCESS · ONE LINER (FAMILY)", "gap_one", "detail", ["FACO_DIV", "SUB_DIV", "MC"],
                       ["MBQ", "CL_Q", "SHORT", "EXCESS", "FILL_P", "ST_SHORT", "ARTS"])),
    ("pln-co-gap", ("co", "CO SHORT / EXCESS vs MBQ · ST-ART", "gap_detail", "detail", ["ST", "SUB_DIV", "MC", "ART"],
                    ["MBQ", "CL_Q", "SHORT", "EXCESS", "FILL_P", "NEG"])),
    ("pln-algo-1l", ("algo", "ALGO MASTER · ONE LINER (PLAN AREA › PLAN › SECTION)", "report_one", "detail", ["PLAN_AREA", "PLAN", "SECTION"],
                     ["N", "N_PARAMS"])),
    ("pln-algo", ("algo", "ALGO MASTER · DFS PLAN ALGORITHMS, FORMULAS & PARAMETERS", "report_detail", "detail", ["PLAN_AREA", "PLAN", "SECTION", "ITEM"],
                  ["N"])),
    ("pln-prod-master", ("prod", "PLANNING PRODUCT MASTER (MAJ-CAT)", "report_detail", "detail", ["SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                         ["N_MJ", "ASP", "ACP", "MARGIN", "DENS", "ACC_DENS"])),
    # 23-Nov-2026: DISPLAY GAP (BRD 5: one report per mode x comparison - identity + the fixture inputs + that comparison only)
    ("pln-dgap-1l", ("dgap", "DISPLAY GAP · ONE LINER (ZONE › REGION › STORE)", "gap_one", "tree", ["ZONE", "REG", "ST"],
                     ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "G_PRV", "G_LYSP", "N_PRV", "N_LYSP", "MBQ_BGT", "MBQ_LYSP", "G_QTY", "N_QTY"])),
    ("pln-dgap-fix", ("dgap", "DISPLAY-FIXTURE GAP · ALL · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "AUTO_FIX", "G_PRV", "N_PRV", "G_LYSP", "N_LYSP", "G_AUTO", "N_AUTO"])),
    ("pln-dgap-fix-prv", ("dgap", "DISPLAY-FIXTURE GAP · CURRENT vs LAST MONTH · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                          ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "AUTO_FIX", "G_PRV", "N_PRV"])),
    ("pln-dgap-fix-lysp", ("dgap", "DISPLAY-FIXTURE GAP · CURRENT vs LYSP · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                           ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "AUTO_FIX", "G_LYSP", "N_LYSP"])),
    ("pln-dgap-fix-auto", ("dgap", "DISPLAY-FIXTURE GAP · CURRENT vs LYSP AUTO · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                           ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "AUTO_FIX", "G_AUTO", "N_AUTO"])),
    ("pln-dgap-qty", ("dgap", "DISPLAY-QUANTITY GAP · CURRENT vs LYSP · ST-MJ", "gap_detail", "detail", ["ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT"],
                      ["PRV_FIX", "BGT_FIX", "LYSP_FIX", "DEN", "DEN_LAST", "MBQ_PRV", "MBQ_BGT", "MBQ_LYSP", "MBQ_DIFF", "G_QTY", "N_QTY"])),
])


# ── MOTHER-DASHBOARD - LAYOUT (25-Nov-2026, user: "add the MOTHER-DASHBOARD-LAYOUT reports in Planning > LAYOUT, report
# layout as is, without any gap - as already done in planning"): the 6 processes of the Excel MOTHER-DASHBOARD- LAYOUT.xlsx
# (LAYOUT VS INSTD, LAYOUT-BLANK, LAYOUT-NUMBERING, PAN-INDIA FLR FIX, PAN-INDIA INST VS BGT FIX, INSTALLED VS ALLOCATION),
# each a One liner (Zone > Region > Store) + a Detailed report, REPORT side only. Rows = the source Excels' own rows
# (BRONZE.PLNG_LAYOUT_*, loaders Desktop\reports\plng_layout_*_load.py on V65027) or the NSO portal uploads (rows 5, 6),
# PULSE.V_PLN_LO_* views + the store hierarchy. Excel column order / headings are seeded in PLN_X_CFG_PLN_LO_*.
# Generated by gen_pln_layout_mother.py; remove this block + the pln-lo-* RPT entries to undo.
VIEWS.update({
    'lo:lo-instd': dict(
        view=f"{SCH}.V_PLN_LO_INSTD", month=False, asof="LOADED_AT", grain=['ST_CD', 'FL'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 1 · LAYOUT VS INSTD - Excel \\\\file\\0-V2\\04-DEPARTMENT\\04-PLANNING\\05-FUNCTION-WISE\\12-LAYOUT\\04-GAP REPORT\\LAYOUT VS INSTD\\PAN INIDA  ST_FLR_FIX DETAIL FINAL NEW.xlsx (sheet 02 ST_FLR_FIX) via PULSE.V_PLN_LO_INSTD',
        note="LAYOUT VS INSTD: per store-floor, the BGT fixtures as per layout (Retail working July-2026), the actual physical fixtures (ST-working, Retail revetting 04.08.2026), short & excess and DIFF TTL FIX VS INSTALLED FIX (GAP when >= 10 or <= 0), exactly as the Excel. BLANCK LAYOUT / ST_WORKING are the Excel's shared-drive paths.",
        extra=[('FL', 'Floor', 'FL', None), ('CM', 'CM', 'CM', None), ('FILLED', 'Filled', 'FILLED_STATUS', None), ('GAP', 'Remarks (GAP)', 'GAP_REMARK', None)],
        dims=[('ZONE', 'ZONE'), ('REG', 'REG'), ('CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('ST_OP_DATE', 'ST_OP DATE'), ('COMB', 'COMB'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT'), ('ST_WORKING_PATH', 'ST_WORKING'), ('CHECKLIST_LINK', 'CHECKLIST HL LINK'), ('NEW_PLAN_DIV', 'AS PER NEW PLAN DIV'), ('FILLED_STATUS', 'FILLED'), ('BGT_DISC_S1_SIZE', 'DISC SIZE-1'), ('BGT_DISC_S2_SIZE', 'DISC SIZE-2'), ('BGT_DISC_S3_SIZE', 'DISC SIZE-3'), ('ACT_DISC_S1_SIZE', 'DISC SIZE-1'), ('ACT_DISC_S2_SIZE', 'DISC SIZE-2'), ('ACT_DISC_S3_SIZE', 'DISC SIZE-3'), ('REV_DISC_S1_SIZE', 'DISC SIZE-1'), ('REV_DISC_S2_SIZE', 'DISC SIZE-2'), ('REV_DISC_S3_SIZE', 'DISC SIZE-3'), ('ST_REMARKS', 'ST_REMARKS'), ('CM_REMARKS', 'CM_REMARKS'), ('RM_REMARKS', 'RM_REMARKS'), ('ZM_REMARKS', 'ZM_REMARKS'), ('GAP_REMARK', 'REMARKS')],
        meas=[('BGT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('BGT_TTL_FIX',), False), ('BGT_TTL_FIX_2', 'TTL FIX (2)', 'd', 'sum', ('BGT_TTL_FIX_2',), False), ('BGT_INSTALLED_GND_MRST', 'INSTALLED GND FROM MRST', 'd', 'sum', ('BGT_INSTALLED_GND_MRST',), False), ('BGT_WG', 'WG', 'd', 'sum', ('BGT_WG',), False), ('BGT_FG', 'FG', 'd', 'sum', ('BGT_FG',), False), ('BGT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('BGT_IMPULSE_FIX',), False), ('BGT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('BGT_DISC_TBL_TTL',), False), ('BGT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('BGT_DISC_S1_QTY',), False), ('BGT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('BGT_DISC_S2_QTY',), False), ('BGT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('BGT_DISC_S3_QTY',), False), ('BGT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('BGT_TINY_GLASS_CNTR',), False), ('BGT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('BGT_PILLAR_GND',), False), ('BGT_DC_GND', 'DC- GND', 'd', 'sum', ('BGT_DC_GND',), False), ('BGT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('BGT_DC_PROC_GND',), False), ('ACT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('ACT_TTL_FIX',), False), ('ACT_WG', 'WG', 'd', 'sum', ('ACT_WG',), False), ('ACT_FG', 'FG', 'd', 'sum', ('ACT_FG',), False), ('ACT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('ACT_IMPULSE_FIX',), False), ('ACT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('ACT_DISC_TBL_TTL',), False), ('ACT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('ACT_DISC_S1_QTY',), False), ('ACT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('ACT_DISC_S2_QTY',), False), ('ACT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('ACT_DISC_S3_QTY',), False), ('ACT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('ACT_TINY_GLASS_CNTR',), False), ('ACT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('ACT_PILLAR_GND',), False), ('ACT_DC_GND', 'DC- GND', 'd', 'sum', ('ACT_DC_GND',), False), ('ACT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('ACT_DC_PROC_GND',), False), ('SE_WRK_WG', 'WG', 'd', 'sum', ('SE_WRK_WG',), False), ('SE_WRK_FG', 'FG', 'd', 'sum', ('SE_WRK_FG',), False), ('SE_WRK_TTL', 'TTL', 'd', 'sum', ('SE_WRK_TTL',), False), ('REV_TTL_FIX', 'TTL FIX', 'd', 'sum', ('REV_TTL_FIX',), False), ('REV_WG', 'WG', 'd', 'sum', ('REV_WG',), False), ('REV_FG', 'FG', 'd', 'sum', ('REV_FG',), False), ('REV_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('REV_IMPULSE_FIX',), False), ('REV_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('REV_DISC_TBL_TTL',), False), ('REV_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('REV_DISC_S1_QTY',), False), ('REV_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('REV_DISC_S2_QTY',), False), ('REV_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('REV_DISC_S3_QTY',), False), ('REV_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('REV_TINY_GLASS_CNTR',), False), ('REV_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('REV_PILLAR_GND',), False), ('REV_DC_GND', 'DC- GND', 'd', 'sum', ('REV_DC_GND',), False), ('REV_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('REV_DC_PROC_GND',), False), ('SE_REV_WG', 'WG', 'd', 'sum', ('SE_REV_WG',), False), ('SE_REV_FG', 'FG', 'd', 'sum', ('SE_REV_FG',), False), ('SE_REV_TTL', 'TTL', 'd', 'sum', ('SE_REV_TTL',), False), ('DIFF_TTL_FIX_VS_INSTALLED', 'DIFF TTL FIX VS INSTALLED FIX', 'd', 'sum', ('DIFF_TTL_FIX_VS_INSTALLED',), False), ('N_LINES', 'ST-FLR LINES', 'q', 'sum', ('N_LINES',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False), ('N_GAP', 'GAP LINES', 'q', 'raw', ("SUM(IFF(GAP_REMARK = 'GAP', 1, 0))",), False)],
        tile=('N_LINES', 'ST-FLR lines')),
    'lo:lo-blank': dict(
        view=f"{SCH}.V_PLN_LO_BLANK", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 2 · LAYOUT-BLANK - Excel ...\\12-LAYOUT\\04-GAP REPORT\\BLANK-LAYOUT\\BLANK LAYOUT ATTACHMENT REPORT.xlsx via PULSE.V_PLN_LO_BLANK',
        note="LAYOUT-BLANK: the blank layout attached for each PAN INDIA store - total installed floor fixtures and the path of the store's blank layout (DC DISMANTLE UPDATED LAYOUTS), exactly as the Excel.",
        extra=[('CM', 'CM', 'CM', None)],
        dims=[('ZONE', 'ZONE'), ('REG', 'REG'), ('CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('ST_OP_DATE', 'ST_OP DATE'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT')],
        meas=[('TTL_INSTALLED_FLR_FIX', 'TTL INSTALLED FLR FIX', 'd', 'sum', ('TTL_INSTALLED_FLR_FIX',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('STORES', 'Stores')),
    'lo:lo-num': dict(
        view=f"{SCH}.V_PLN_LO_NUMBERING", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 3 · LAYOUT-NUMBERING - Excel ...\\12-LAYOUT\\04-GAP REPORT\\LAYOUT NUMBERING\\ST_FLR_FIX DETAIL FINAL NEW-FINAL UPDATED.xlsx (NUMBERING LAYOUT FROM STORES) via PULSE.V_PLN_LO_NUMBERING',
        note="LAYOUT-NUMBERING: the numbering layout received from stores - per store the installed floor fixtures, the store working path and the blank layout path, exactly as the Excel's NUMBERING LAYOUT FROM STORES block.",
        extra=[('CM', 'CM', 'CM', None)],
        dims=[('COMBI', 'COMBI'), ('ZONE', 'ZONE'), ('REG', 'REG'), ('CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('ST_OP_DATE', 'ST_OP DATE'), ('STORE_WORKING_PATH', 'STORE WORKING'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT')],
        meas=[('TTL_INSTALLED_FLR_FIX', 'TTL INSTALLED FLR FIX', 'd', 'sum', ('TTL_INSTALLED_FLR_FIX',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('STORES', 'Stores')),
    'lo:lo-num-sum': dict(
        view=f"{SCH}.V_PLN_LO_NUMBERING_SUM", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 3 · LAYOUT-NUMBERING - Excel ...\\LAYOUT NUMBERING\\ST_FLR_FIX DETAIL FINAL NEW-FINAL UPDATED.xlsx (sheet SUMMARY) via PULSE.V_PLN_LO_NUMBERING_SUM',
        note="LAYOUT-NUMBERING summary: per store the current vetted fixtures against the installed gondolas as per MRST and the difference, as the Excel's SUMMARY sheet (LAST VETTED is #REF! in the Excel, so it is left out).",
        extra=[('CM', 'CM', 'CM', None)],
        dims=[('ZONE', 'ZONE'), ('REG', 'REG'), ('CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('ST_OP_DATE', 'ST_OP DATE'), ('COMB', 'COMB')],
        meas=[('CURRENT_VETTED', 'CURRENT VETTED', 'd', 'sum', ('CURRENT_VETTED',), False), ('INSTALL_GND_AS_PER_MRST', 'INTALL GND AS PER MRST', 'd', 'sum', ('INSTALL_GND_AS_PER_MRST',), False), ('DIFF', 'DIFF', 'd', 'sum', ('DIFF',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('CURRENT_VETTED', 'Current vetted fixtures')),
    'lo:lo-flrfix': dict(
        view=f"{SCH}.V_PLN_LO_FLR_FIX", month=False, asof="LOADED_AT", grain=['ST_CD', 'FL'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 4 · PAN-INDIA FLR FIX - Excel ...\\12-LAYOUT\\12-LAYOUT\\PAN INIDA  ST_FLR_FIX DETAIL FINAL NEW.xlsx (sheet 02 ST_FLR_FIX) via PULSE.V_PLN_LO_FLR_FIX',
        note='PAN-INDIA FLR FIX: per store-floor, the BGT fixtures as per layout (Retail working July-2026), the actual physical fixtures (ST-working, Retail revetting 04.08.2026) and short & excess, exactly as the Excel.',
        extra=[('FL', 'Floor', 'FL', None), ('CM', 'CM', 'CM', None), ('FILLED', 'Filled', 'FILLED_STATUS', None)],
        dims=[('ZONE', 'ZONE'), ('REG', 'REG'), ('CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('ST_OP_DATE', 'ST_OP DATE'), ('COMB', 'COMB'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT'), ('ST_WORKING_PATH', 'ST_WORKING'), ('CHECKLIST_LINK', 'CHECKLIST HL LINK'), ('NEW_PLAN_DIV', 'AS PER NEW PLAN DIV'), ('FILLED_STATUS', 'FILLED'), ('BGT_DISC_S1_SIZE', 'DISC SIZE-1'), ('BGT_DISC_S2_SIZE', 'DISC SIZE-2'), ('BGT_DISC_S3_SIZE', 'DISC SIZE-3'), ('ACT_DISC_S1_SIZE', 'DISC SIZE-1'), ('ACT_DISC_S2_SIZE', 'DISC SIZE-2'), ('ACT_DISC_S3_SIZE', 'DISC SIZE-3'), ('REV_DISC_S1_SIZE', 'DISC SIZE-1'), ('REV_DISC_S2_SIZE', 'DISC SIZE-2'), ('REV_DISC_S3_SIZE', 'DISC SIZE-3'), ('ST_REMARKS', 'ST_REMARKS'), ('CM_REMARKS', 'CM_REMARKS'), ('RM_REMARKS', 'RM_REMARKS'), ('ZM_REMARKS', 'ZM_REMARKS')],
        meas=[('BGT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('BGT_TTL_FIX',), False), ('BGT_WG', 'WG', 'd', 'sum', ('BGT_WG',), False), ('BGT_FG', 'FG', 'd', 'sum', ('BGT_FG',), False), ('BGT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('BGT_IMPULSE_FIX',), False), ('BGT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('BGT_DISC_TBL_TTL',), False), ('BGT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('BGT_DISC_S1_QTY',), False), ('BGT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('BGT_DISC_S2_QTY',), False), ('BGT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('BGT_DISC_S3_QTY',), False), ('BGT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('BGT_TINY_GLASS_CNTR',), False), ('BGT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('BGT_PILLAR_GND',), False), ('BGT_DC_GND', 'DC- GND', 'd', 'sum', ('BGT_DC_GND',), False), ('BGT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('BGT_DC_PROC_GND',), False), ('ACT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('ACT_TTL_FIX',), False), ('ACT_WG', 'WG', 'd', 'sum', ('ACT_WG',), False), ('ACT_FG', 'FG', 'd', 'sum', ('ACT_FG',), False), ('ACT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('ACT_IMPULSE_FIX',), False), ('ACT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('ACT_DISC_TBL_TTL',), False), ('ACT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('ACT_DISC_S1_QTY',), False), ('ACT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('ACT_DISC_S2_QTY',), False), ('ACT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('ACT_DISC_S3_QTY',), False), ('ACT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('ACT_TINY_GLASS_CNTR',), False), ('ACT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('ACT_PILLAR_GND',), False), ('ACT_DC_GND', 'DC- GND', 'd', 'sum', ('ACT_DC_GND',), False), ('ACT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('ACT_DC_PROC_GND',), False), ('SE_WRK_WG', 'WG', 'd', 'sum', ('SE_WRK_WG',), False), ('SE_WRK_FG', 'FG', 'd', 'sum', ('SE_WRK_FG',), False), ('SE_WRK_TTL', 'TTL', 'd', 'sum', ('SE_WRK_TTL',), False), ('REV_TTL_FIX', 'TTL FIX', 'd', 'sum', ('REV_TTL_FIX',), False), ('REV_WG', 'WG', 'd', 'sum', ('REV_WG',), False), ('REV_FG', 'FG', 'd', 'sum', ('REV_FG',), False), ('REV_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('REV_IMPULSE_FIX',), False), ('REV_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('REV_DISC_TBL_TTL',), False), ('REV_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('REV_DISC_S1_QTY',), False), ('REV_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('REV_DISC_S2_QTY',), False), ('REV_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('REV_DISC_S3_QTY',), False), ('REV_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('REV_TINY_GLASS_CNTR',), False), ('REV_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('REV_PILLAR_GND',), False), ('REV_DC_GND', 'DC- GND', 'd', 'sum', ('REV_DC_GND',), False), ('REV_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('REV_DC_PROC_GND',), False), ('SE_REV_WG', 'WG', 'd', 'sum', ('SE_REV_WG',), False), ('SE_REV_FG', 'FG', 'd', 'sum', ('SE_REV_FG',), False), ('SE_REV_TTL', 'TTL', 'd', 'sum', ('SE_REV_TTL',), False), ('N_LINES', 'ST-FLR LINES', 'q', 'sum', ('N_LINES',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('N_LINES', 'ST-FLR lines')),
    'lo:lo-bgt': dict(
        view=f"{SCH}.V_PLN_LO_INST_VS_BGT", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 5 · PAN-INDIA INST VS BGT FIX - NSO portal upload BGT VS INSTALLED VS ALC FIX (PULSE.V_UR_NSO_BGT_VS_INSTALLED_VS_ALC_FIX__BGT_VS_INSTALL_VS_ALC) via PULSE.V_PLN_LO_INST_VS_BGT',
        note="PAN-INDIA INST VS BGT FIX: per store the installed fixtures (store master and ALC / MRST) against the month's BGT fixtures and the allocation, with the differences and remarks, from the NSO portal upload (refreshed with it). Stores not yet in the store master show as UPCOMING STORES.",
        extra=[('MONTH', 'Month', 'MONTH', None)],
        dims=[('MONTH', 'MONTH'), ('INSTALLED_VS_ALC_REMARKS', 'INSTALLED VS ALC REMARKS'), ('MRST_VS_ST_MASTER_REMARKS', 'INST MRST VS ST MASTER REMARKS'), ('BGT_VS_ALC_REMARKS', 'BGT VS ALC REMARKS')],
        meas=[('INSTALLED_FIX_AS_PER_ST_MASTER', 'INSTALLED FIX AS PER ST MASTER', 'd', 'sum', ('INSTALLED_FIX_AS_PER_ST_MASTER',), False), ('INSTALLED_FIX_AS_PER_ALC_MRST', 'INSTALLED FIX AS PER ALC MRST', 'd', 'sum', ('INSTALLED_FIX_AS_PER_ALC_MRST',), False), ('NOV_BGT', 'BGT', 'd', 'sum', ('NOV_BGT',), False), ('ALLOC', 'ALLOC', 'd', 'sum', ('ALLOC',), False), ('BGT_VS_ALLC', 'BGT VS ALLC', 'd', 'sum', ('BGT_VS_ALLC',), False), ('INSTALLED_VS_ALC', 'INSTALLED VS ALC', 'd', 'sum', ('INSTALLED_VS_ALC',), False), ('INST_MRST_VS_INST_ST_MASTER', 'INST AS PER MRST VS INST AS PER ST MASTER', 'd', 'sum', ('INST_MRST_VS_INST_ST_MASTER',), False), ('INST_ST_MASTER_VS_ALC', 'INST AS PER ST MASTER VS ALC', 'd', 'sum', ('INST_ST_MASTER_VS_ALC',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('STORES', 'Stores')),
    'lo:lo-alloc': dict(
        view=f"{SCH}.V_PLN_LO_INST_VS_ALLOC", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='MOTHER-DASHBOARD LAYOUT 6 · INSTALLED VS ALLOCATION - NSO upload INSTALLED VS ALLOC FIX GAP.xlsx Sheet2 (PULSE.V_NSF_INSTALLED_VS_ALLOC_FIX_GAP_D8A4FD) via PULSE.V_PLN_LO_INST_VS_ALLOC',
        note='INSTALLED VS ALLOCATION: per store the installed fixtures against the allocated fixtures (ALLOCATION VS INSTALLED FIX), from the NSO upload (refreshed with it).',
        extra=[],
        dims=[],
        meas=[('SR_NO', 'SR NO', 'q', 'sum', ('SR_NO',), False), ('INSTALLED', 'INSTALLED', 'd', 'sum', ('INSTALLED',), False), ('ALLC', 'ALLC', 'd', 'sum', ('ALLC',), False), ('INSTALL_VS_ALLC', 'INSTALL VS ALLC', 'd', 'sum', ('INSTALL_VS_ALLC',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('STORES', 'Stores')),
})
REPORTS.update([
    ('pln-lo-instd-1l', ('lo:lo-instd', 'LAYOUT VS INSTD · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['SE_WRK_WG', 'SE_WRK_FG', 'SE_WRK_TTL', 'SE_REV_WG', 'SE_REV_FG', 'SE_REV_TTL', 'DIFF_TTL_FIX_VS_INSTALLED', 'N_LINES', 'N_GAP', 'STORES'])),
    ('pln-lo-instd', ('lo:lo-instd', 'LAYOUT VS INSTD · ST-FLR-FIX DETAIL', 'report_detail', 'detail', ['ST', 'FL'],
     ['BGT_TTL_FIX', 'BGT_TTL_FIX_2', 'BGT_INSTALLED_GND_MRST', 'BGT_WG', 'BGT_FG', 'BGT_IMPULSE_FIX', 'BGT_DISC_TBL_TTL', 'BGT_DISC_S1_QTY', 'BGT_DISC_S2_QTY', 'BGT_DISC_S3_QTY', 'BGT_TINY_GLASS_CNTR', 'BGT_PILLAR_GND', 'BGT_DC_GND', 'BGT_DC_PROC_GND', 'ACT_TTL_FIX', 'ACT_WG', 'ACT_FG', 'ACT_IMPULSE_FIX', 'ACT_DISC_TBL_TTL', 'ACT_DISC_S1_QTY', 'ACT_DISC_S2_QTY', 'ACT_DISC_S3_QTY', 'ACT_TINY_GLASS_CNTR', 'ACT_PILLAR_GND', 'ACT_DC_GND', 'ACT_DC_PROC_GND', 'SE_WRK_WG', 'SE_WRK_FG', 'SE_WRK_TTL', 'REV_TTL_FIX', 'REV_WG', 'REV_FG', 'REV_IMPULSE_FIX', 'REV_DISC_TBL_TTL', 'REV_DISC_S1_QTY', 'REV_DISC_S2_QTY', 'REV_DISC_S3_QTY', 'REV_TINY_GLASS_CNTR', 'REV_PILLAR_GND', 'REV_DC_GND', 'REV_DC_PROC_GND', 'SE_REV_WG', 'SE_REV_FG', 'SE_REV_TTL', 'DIFF_TTL_FIX_VS_INSTALLED', 'N_LINES', 'STORES', 'N_GAP'])),
    ('pln-lo-blank-1l', ('lo:lo-blank', 'LAYOUT-BLANK · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['TTL_INSTALLED_FLR_FIX', 'STORES'])),
    ('pln-lo-blank', ('lo:lo-blank', 'LAYOUT-BLANK · BLANK LAYOUT ATTACHMENT DETAIL', 'report_detail', 'detail', ['ST'],
     ['TTL_INSTALLED_FLR_FIX', 'STORES'])),
    ('pln-lo-num-1l', ('lo:lo-num-sum', 'LAYOUT-NUMBERING · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['CURRENT_VETTED', 'INSTALL_GND_AS_PER_MRST', 'DIFF', 'STORES'])),
    ('pln-lo-num', ('lo:lo-num', 'LAYOUT-NUMBERING · NUMBERING LAYOUT FROM STORES DETAIL', 'report_detail', 'detail', ['ST'],
     ['TTL_INSTALLED_FLR_FIX', 'STORES'])),
    ('pln-lo-flrfix-1l', ('lo:lo-flrfix', 'PAN-INDIA FLR FIX · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['BGT_TTL_FIX', 'BGT_WG', 'BGT_FG', 'ACT_TTL_FIX', 'ACT_WG', 'ACT_FG', 'SE_WRK_WG', 'SE_WRK_FG', 'SE_WRK_TTL', 'SE_REV_WG', 'SE_REV_FG', 'SE_REV_TTL', 'N_LINES', 'STORES'])),
    ('pln-lo-flrfix', ('lo:lo-flrfix', 'PAN-INDIA FLR FIX · ST-FLR-FIX DETAIL', 'report_detail', 'detail', ['ST', 'FL'],
     ['BGT_TTL_FIX', 'BGT_WG', 'BGT_FG', 'BGT_IMPULSE_FIX', 'BGT_DISC_TBL_TTL', 'BGT_DISC_S1_QTY', 'BGT_DISC_S2_QTY', 'BGT_DISC_S3_QTY', 'BGT_TINY_GLASS_CNTR', 'BGT_PILLAR_GND', 'BGT_DC_GND', 'BGT_DC_PROC_GND', 'ACT_TTL_FIX', 'ACT_WG', 'ACT_FG', 'ACT_IMPULSE_FIX', 'ACT_DISC_TBL_TTL', 'ACT_DISC_S1_QTY', 'ACT_DISC_S2_QTY', 'ACT_DISC_S3_QTY', 'ACT_TINY_GLASS_CNTR', 'ACT_PILLAR_GND', 'ACT_DC_GND', 'ACT_DC_PROC_GND', 'SE_WRK_WG', 'SE_WRK_FG', 'SE_WRK_TTL', 'REV_TTL_FIX', 'REV_WG', 'REV_FG', 'REV_IMPULSE_FIX', 'REV_DISC_TBL_TTL', 'REV_DISC_S1_QTY', 'REV_DISC_S2_QTY', 'REV_DISC_S3_QTY', 'REV_TINY_GLASS_CNTR', 'REV_PILLAR_GND', 'REV_DC_GND', 'REV_DC_PROC_GND', 'SE_REV_WG', 'SE_REV_FG', 'SE_REV_TTL', 'N_LINES', 'STORES'])),
    ('pln-lo-bgt-1l', ('lo:lo-bgt', 'PAN-INDIA INST VS BGT FIX · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['INSTALLED_FIX_AS_PER_ST_MASTER', 'INSTALLED_FIX_AS_PER_ALC_MRST', 'NOV_BGT', 'ALLOC', 'BGT_VS_ALLC', 'INSTALLED_VS_ALC', 'INST_MRST_VS_INST_ST_MASTER', 'INST_ST_MASTER_VS_ALC', 'STORES'])),
    ('pln-lo-bgt', ('lo:lo-bgt', 'PAN-INDIA INST VS BGT FIX · STORE DETAIL', 'report_detail', 'detail', ['ST'],
     ['INSTALLED_FIX_AS_PER_ST_MASTER', 'INSTALLED_FIX_AS_PER_ALC_MRST', 'NOV_BGT', 'ALLOC', 'BGT_VS_ALLC', 'INSTALLED_VS_ALC', 'INST_MRST_VS_INST_ST_MASTER', 'INST_ST_MASTER_VS_ALC', 'STORES'])),
    ('pln-lo-alloc-1l', ('lo:lo-alloc', 'INSTALLED VS ALLOCATION · ONE LINER', 'report_one', 'tree', ['ZONE', 'REG', 'ST'],
     ['INSTALLED', 'ALLC', 'INSTALL_VS_ALLC', 'STORES'])),
    ('pln-lo-alloc', ('lo:lo-alloc', 'INSTALLED VS ALLOCATION · STORE DETAIL', 'report_detail', 'detail', ['ST'],
     ['SR_NO', 'INSTALLED', 'ALLC', 'INSTALL_VS_ALLC', 'STORES'])),
])

# ── OPT PR (25-Nov-2026, user: "under planning create folder OPT PR, under Detail a link to VW_OPT_PR_SEG_LIVE that opens
# the table with all filters and features"): DFS's OPT PR Live (SEG level) as a Detail explorer, one row per RDC x maj-cat
# x month x range seg x option. View V2RETAIL.PULSE.V_PLN_OPT_PR_SEG (deploy/pln_opt_pr_seg.sql) over
# AKS_GOLD.VW_OPT_PR_SEG_LIVE with SEG / DIV / SUB_DIV from the product master.
VIEWS["opt-pr-seg"] = dict(
    view=f"{SCH}.V_PLN_OPT_PR_SEG", month=False, asof="APPROVED_AT", grain=["RDC_CD", "MAJ_CAT", "MONTH_YEAR", "RNG_SEG", "OPT_NO"],
    stores=False, products=False,
    src="DFS › Akash sir module › Option PR › OPT PR Live (SEG) (AKS_GOLD.VW_OPT_PR_SEG_LIVE, approved months only) via PULSE.V_PLN_OPT_PR_SEG",
    note="OPT PR LIVE (SEG): the option purchase plan of each approved month (CO-OPT PR month approval), RDC x maj-cat x month "
         "x range segment x option no. PUR OP-QTY adds up; TTL OPT is the maj-cat's option count (shown as its average).",
    extra=[("RDC", "RDC", "RDC_CD", None), ("SEG", "SEG", "SEG", None), ("DIV", "DIV", "DIV", None), ("SUB_DIV", "SUB DIV", "SUB_DIV", None),
           ("MAJ_CAT", "MAJ-CAT", "MAJ_CAT", None), ("MONTH", "MONTH", "MONTH_YEAR", None), ("RNG_SEG", "RNG SEG", "RNG_SEG", None),
           ("OPT", "OPT NO", "OPT_NO", None)],
    dims=[("MONTH_DATE", "MONTH DATE")],
    meas=[S("PUR_Q", "PUR OP-QTY", "PUR_OP_QTY"), AV("TTL_OPT", "TTL OPT", "TTL_OPT"), S("N", "ROWS", "N_REC", "d")],
    tile=("PUR_Q", "PUR OP-QTY (approved months)"))
REPORTS["pln-opt-pr-seg"] = ("opt-pr-seg", "OPT PR LIVE (SEG) · RDC-MJ-MONTH-OPTION", "report_detail", "detail",
                             ["RDC", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "MONTH", "RNG_SEG", "OPT"], ["PUR_Q", "TTL_OPT", "N"])


# ── MRST C-ARTICLE 09-ST-MJ-SLAB (25-Nov-2026, user: "MRST-C-ARTICLE-MAJ-CAT-REPORT .xlsb - create new report, same as the
# Excel UI"): the Excel sheet 09-ST-MJ-SLAB as a Planning explorer, filed in Retail Operations > RETAIL PLANNING > TEST.
# Rows = BRONZE.C_ART_09_ST_MJ_SLAB via PULSE.V_PLN_MRST_C_ART_09; Excel order / headings seeded in PLN_X_CFG_PLN_MRST_C_ART_09.
# Generated by gen_mrst_09.py (Desktop\reports\v2pulse_mrst_c_art_09 on V65027); remove this block + the RPT entry to undo.
VIEWS.update({
    'mrst:09': dict(
        view=f"{SCH}.V_PLN_MRST_C_ART_09", month=False, asof="LOADED_AT", grain=['ST_CD', 'FL', 'MAJ_CAT', 'SSN', 'SLAB'],
        src='MRST C-ARTICLE MAJ-CAT REPORT sheet 09-ST-MJ-SLAB (Excel \\\\file\\01-CENTRAL- REPORTS\\01-DAILY\\16-C-ART-REPORT\\01-MRST\\01-ST-DSDMJ\\01-ST-MJ\\MRST-C-ARTICLE-MAJ-CAT-REPORT-<date>.xlsb) - BRONZE.C_ART_09_ST_MJ_SLAB via PULSE.V_PLN_MRST_C_ART_09',
        note='MRST C-ARTICLE 09-ST-MJ-SLAB as the Excel: one row per store x floor x MAJ-CAT x season x discount slab, every Excel column under its Excel heading. Values in Rs lakh, quantities in thousand (as the Excel). Totals add the value / quantity columns; ACH %, fill rate % and GM % are recomputed on the totals; STR, PSF, density and area columns show their average.',
        extra=[('FL', 'ST FLR', 'FL', None), ('SLAB', 'SLAB WISE DISC', 'SLAB', None)],
        dims=[('COMB', 'COMB'), ('ST_SLAB', 'ST-SLAB'), ('ST_FLR_SLAB', 'ST-FLR-SLAB'), ('ST_DIV', 'ST-DIV'), ('ST_SUB_DIV', 'ST-SUB-DIV'), ('ST_SSN', 'ST-SSN'), ('ST_MJ_CAT', 'ST-MJ-CAT'), ('ST_FLR_DIV', 'ST-FLR-DIV')],
        meas=[('C_ARTICLES', 'C-ARTICLES', 'q', 'sum', ('C_ARTICLES',), False), ('BGT_FIX_AS_PER_STK', 'BGT FIX AS PER STK', 'd', 'sum', ('BGT_FIX_AS_PER_STK',), False), ('GND', 'GND ACT', 'd', 'sum', ('GND',), False), ('REV_DENSITY', 'REV-DENISTY', 'd', 'avg', ('REV_DENSITY',), False), ('IROD', 'IROD DENST', 'd', 'avg', ('IROD',), False), ('STR_TD', 'TD', 'd', 'avg', ('STR_TD',), False), ('STR_MTD', 'MTD', 'd', 'avg', ('STR_MTD',), False), ('STR_L30D', 'L_30D AVG', 'd', 'avg', ('STR_L30D',), False), ('STR_L7D', 'L_7D AVG', 'd', 'avg', ('STR_L7D',), False), ('GP_PSF_TD', 'TD ACT', 'd', 'avg', ('GP_PSF_TD',), False), ('GP_PSF_MTD', 'MTD', 'd', 'avg', ('GP_PSF_MTD',), False), ('GP_PSF_L7D', 'L_7D AVG', 'd', 'avg', ('GP_PSF_L7D',), False), ('GP_PSF_L30D', 'L_30D AVG', 'd', 'avg', ('GP_PSF_L30D',), False), ('SALE_PSF_TD', 'TD ACT', 'd', 'avg', ('SALE_PSF_TD',), False), ('SALE_PSF_MTD', 'MTD', 'd', 'avg', ('SALE_PSF_MTD',), False), ('SALE_PSF_L7D', 'LW', 'd', 'avg', ('SALE_PSF_L7D',), False), ('SALE_PSF_L30D', 'L_30D', 'd', 'avg', ('SALE_PSF_L30D',), False), ('SALE_V_PD_AV', 'PD_AV BGT', 'd', 'sum', ('SALE_V_PD_AV',), False), ('TD_SALE_V', 'TD ACT', 'd', 'sum', ('TD_SALE_V',), False), ('R_SALE_V_ACH', 'MTD-PD ACH%', 'p', 'ratio', ('MTD_SALE_V', 'MTD_BGT_SALE_V', False, True), False), ('MTD_BGT_SALE_V', 'MTD BGT', 'd', 'sum', ('MTD_BGT_SALE_V',), False), ('MTD_SALE_V', 'MTD ACT', 'd', 'sum', ('MTD_SALE_V',), False), ('LW_SALE_V', 'LW', 'd', 'sum', ('LW_SALE_V',), False), ('L30D_SALE_V', 'L_30D', 'd', 'sum', ('L30D_SALE_V',), False), ('YTD_SALE_V', 'YTD', 'd', 'sum', ('YTD_SALE_V',), False), ('SALE_Q_PD_AV', 'PD_AVG BGT', 'd', 'sum', ('SALE_Q_PD_AV',), False), ('TD_SALE_Q', 'TD', 'd', 'sum', ('TD_SALE_Q',), False), ('SALE_Q_TD_PD_ACH_PCT', 'MTD-PD ACH%', 'd', 'avg', ('SALE_Q_TD_PD_ACH_PCT',), False), ('SALE_Q_MTD_PD', 'PD-AVG SALE', 'd', 'sum', ('SALE_Q_MTD_PD',), False), ('MTD_SALE_Q', 'MTD ACT', 'd', 'sum', ('MTD_SALE_Q',), False), ('LW_SALE_Q', 'LW', 'd', 'sum', ('LW_SALE_Q',), False), ('L30D_SALE_Q', 'L_30D', 'd', 'sum', ('L30D_SALE_Q',), False), ('YTD_SALE_Q', 'YTD', 'd', 'sum', ('YTD_SALE_Q',), False), ('MBV_0001_V', '0001 MBV', 'd', 'sum', ('MBV_0001_V',), False), ('STK_0001_V', '0001 ACT', 'd', 'sum', ('STK_0001_V',), False), ('R_FILL_V', '0001 FILL-RATE%', 'p', 'ratio', ('STK_0001_V', 'MBV_0001_V', False, True), False), ('SHORT_V', 'SHORT', 'd', 'sum', ('SHORT_V',), False), ('EXCESS_V', 'EXCESS', 'd', 'sum', ('EXCESS_V',), False), ('STK_V01_V', 'V01', 'd', 'sum', ('STK_V01_V',), False), ('STK_V04_V', 'V04', 'd', 'sum', ('STK_V04_V',), False), ('STK_V06_V', 'V06', 'd', 'sum', ('STK_V06_V',), False), ('STK_V07_V', 'V07', 'd', 'sum', ('STK_V07_V',), False), ('STK_V09_V', 'V09', 'd', 'sum', ('STK_V09_V',), False), ('STK_V11_V', 'V11', 'd', 'sum', ('STK_V11_V',), False), ('AVG_STK_0001_L7D_V', 'L_7D AVG', 'd', 'sum', ('AVG_STK_0001_L7D_V',), False), ('AVG_STK_0001_L30D_V', 'L_30D AVG', 'd', 'sum', ('AVG_STK_0001_L30D_V',), False), ('MBQ_0001_Q', '0001 MBQ', 'd', 'sum', ('MBQ_0001_Q',), False), ('STK_0001_Q', '0001 ACT', 'd', 'sum', ('STK_0001_Q',), False), ('R_FILL_Q', '0001 FILL-RATE%', 'p', 'ratio', ('STK_0001_Q', 'MBQ_0001_Q', False, True), False), ('STK_V01_Q', 'V01', 'd', 'sum', ('STK_V01_Q',), False), ('STK_V04_Q', 'V04', 'd', 'sum', ('STK_V04_Q',), False), ('STK_V06_Q', 'V06', 'd', 'sum', ('STK_V06_Q',), False), ('STK_V07_Q', 'V07', 'd', 'sum', ('STK_V07_Q',), False), ('STK_V09_Q', 'V09', 'd', 'sum', ('STK_V09_Q',), False), ('AVG_STK_0001_L7D_Q', 'L_7D AVG', 'd', 'sum', ('AVG_STK_0001_L7D_Q',), False), ('AVG_STK_0001_L30D_Q', 'L_30D AVG', 'd', 'sum', ('AVG_STK_0001_L30D_Q',), False), ('STK_0002_V', '0002', 'd', 'sum', ('STK_0002_V',), False), ('STK_0003_V', '0003', 'd', 'sum', ('STK_0003_V',), False), ('STK_0004_V', '0004', 'd', 'sum', ('STK_0004_V',), False), ('STK_0005_V', '0005', 'd', 'sum', ('STK_0005_V',), False), ('STK_0006_V', '0006', 'd', 'sum', ('STK_0006_V',), False), ('STK_0009_V', '0009', 'd', 'sum', ('STK_0009_V',), False), ('STK_0011_V', '0011', 'd', 'sum', ('STK_0011_V',), False), ('STK_0017_V', '0017', 'd', 'sum', ('STK_0017_V',), False), ('INTRA_STK_V', 'INTRA', 'd', 'sum', ('INTRA_STK_V',), False), ('PRD_STK_V', 'PRD', 'd', 'sum', ('PRD_STK_V',), False), ('STK_0006_0017_V', '0006+0017', 'd', 'sum', ('STK_0006_0017_V',), False), ('CL_STK_V', 'CL-STK', 'd', 'sum', ('CL_STK_V',), False), ('TTL_ST_STK_V', 'TTL_ST STK', 'd', 'sum', ('TTL_ST_STK_V',), False), ('TD_DO_V', 'TD', 'd', 'sum', ('TD_DO_V',), False), ('MTD_DO_V', 'MTD', 'd', 'sum', ('MTD_DO_V',), False), ('STK_0002_Q', '0002', 'd', 'sum', ('STK_0002_Q',), False), ('STK_0003_Q', '0003', 'd', 'sum', ('STK_0003_Q',), False), ('STK_0004_Q', '0004', 'd', 'sum', ('STK_0004_Q',), False), ('STK_0005_Q', '0005', 'd', 'sum', ('STK_0005_Q',), False), ('STK_0006_Q', '0006', 'd', 'sum', ('STK_0006_Q',), False), ('STK_0009_Q', '0009', 'd', 'sum', ('STK_0009_Q',), False), ('STK_0011_Q', '0011', 'd', 'sum', ('STK_0011_Q',), False), ('STK_0017_Q', '0017', 'd', 'sum', ('STK_0017_Q',), False), ('INTRA_STK_Q', 'INTRA', 'd', 'sum', ('INTRA_STK_Q',), False), ('PRD_STK_Q', 'PRD', 'd', 'sum', ('PRD_STK_Q',), False), ('STK_0006_0017_Q', '0006+0017', 'd', 'sum', ('STK_0006_0017_Q',), False), ('CL_STK_Q', 'CL-STK', 'd', 'sum', ('CL_STK_Q',), False), ('TTL_ST_STK_Q', 'TTL_ST STK', 'd', 'sum', ('TTL_ST_STK_Q',), False), ('MTD_GM_V', 'MTD', 'd', 'sum', ('MTD_GM_V',), False), ('TD_GM_V', 'TD', 'd', 'sum', ('TD_GM_V',), False), ('LW_GM_V', 'LW', 'd', 'sum', ('LW_GM_V',), False), ('L30D_GM_V', 'L_30D', 'd', 'sum', ('L30D_GM_V',), False), ('R_GM_TD', 'TD', 'p', 'ratio', ('TD_GM_V', 'TD_SALE_V', False, True), False), ('R_GM_MTD', 'MTD', 'p', 'ratio', ('MTD_GM_V', 'MTD_SALE_V', False, True), False), ('R_GM_LW', 'LW', 'p', 'ratio', ('LW_GM_V', 'LW_SALE_V', False, True), False), ('R_GM_L30D', 'L_30D', 'p', 'ratio', ('L30D_GM_V', 'L30D_SALE_V', False, True), False), ('OP_STK_0001_V', '0001-ST-OP STK-V', 'd', 'sum', ('OP_STK_0001_V',), False), ('AVG_DENSITY', 'AVG DENCITY', 'd', 'avg', ('AVG_DENSITY',), False), ('AVG_AREA_PER_FIX', 'AVG AREA /FIXT', 'd', 'avg', ('AVG_AREA_PER_FIX',), False), ('PER_PC_AREA', 'PER PC AREA', 'd', 'avg', ('PER_PC_AREA',), False), ('TTL_PER_PC_AREA', 'TTL PER PC AREA', 'd', 'sum', ('TTL_PER_PC_AREA',), False), ('N_ROWS', 'ROWS', 'q', 'sum', ('N_ROWS',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('MTD_SALE_V', 'MTD sale (Rs lakh)')),
})
REPORTS.update([
    ('pln-mrst-c-art-09', ('mrst:09', 'MRST C-ARTICLE · 09-ST-MJ-SLAB (EXCEL VIEW)', 'report_detail', 'detail', ['ST', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'SLAB'],
     ['C_ARTICLES', 'BGT_FIX_AS_PER_STK', 'GND', 'REV_DENSITY', 'IROD', 'STR_TD', 'STR_MTD', 'STR_L30D', 'STR_L7D', 'GP_PSF_TD', 'GP_PSF_MTD', 'GP_PSF_L7D', 'GP_PSF_L30D', 'SALE_PSF_TD', 'SALE_PSF_MTD', 'SALE_PSF_L7D', 'SALE_PSF_L30D', 'SALE_V_PD_AV', 'TD_SALE_V', 'R_SALE_V_ACH', 'MTD_BGT_SALE_V', 'MTD_SALE_V', 'LW_SALE_V', 'L30D_SALE_V', 'YTD_SALE_V', 'SALE_Q_PD_AV', 'TD_SALE_Q', 'SALE_Q_TD_PD_ACH_PCT', 'SALE_Q_MTD_PD', 'MTD_SALE_Q', 'LW_SALE_Q', 'L30D_SALE_Q', 'YTD_SALE_Q', 'MBV_0001_V', 'STK_0001_V', 'R_FILL_V', 'SHORT_V', 'EXCESS_V', 'STK_V01_V', 'STK_V04_V'])),
])


# ── LAYOUT GAP · ST FIX GAP-INST VS BGT VS ALLOC (25-Nov-2026, user: "check this data in Snowflake, create table/view
# and a GAP report inside the LAYOUT folder"): Excel ...\03-KIDS\...\AUTOMATION\LAYOUT\ST FIX GAP-INST VS BGT VS ALLOC.xlsx
# -> BRONZE.PLNG_LAYOUT_ST_FIX_GAP (loader Desktop\reports\plng_layout_st_fix_gap_load.py) -> PULSE.V_PLN_LO_ST_FIX_GAP.
# Generated by v2pulse_pln_lo_stfixgap\gen_stfixgap.py; remove this block + the pln-lo-stfixgap RPT entry to undo.
VIEWS.update({
    'lo:lo-stfixgap': dict(
        view=f"{SCH}.V_PLN_LO_ST_FIX_GAP", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='LAYOUT GAP · ST FIX GAP-INST VS BGT VS ALLOC - Excel \\\\File\\0-v2\\04-DEPARTMENT\\04-PLANNING\\02-CATEGORY PLANNING\\01-DIV PLANNING\\03-KIDS\\00-DIV- HEAD- KIDS (DEEPAK TIWARI)\\22-PROJECT\\AUTOMATION\\LAYOUT\\ST FIX GAP-INST VS BGT VS ALLOC.xlsx (sheet 00- ST_ONELINER) via BRONZE.PLNG_LAYOUT_ST_FIX_GAP / PULSE.V_PLN_LO_ST_FIX_GAP',
        note='ST FIX GAP - INST VS BGT VS ALLOC: per store the installed store fixtures (ST FIX) against the DEC budget (PURCHASE and ALLOCATION) and the gondola gap ST-INST VS BGT-FIX / ST-INST VS ALC-FIX, with GAP marked as in the Excel (gap of 10 or more). Store list as the Excel (ST LIST UPDATE TILL 05-OCT-26).',
        extra=[('BGT_GAP', 'INST VS BGT GAP', 'INST_VS_BGT_GAP_FLAG', None), ('ALC_GAP', 'INST VS ALC GAP', 'INST_VS_ALC_GAP_FLAG', None)],
        dims=[('ST_STAT', 'ST STAT'), ('OP_DATE', 'OP_DATE'), ('INST_VS_BGT_GAP_FLAG', 'GAP'), ('INST_VS_ALC_GAP_FLAG', 'GAP ')],
        meas=[('ST_FIX', 'ST FIX', 'd', 'sum', ('ST_FIX',), False), ('DEC_BGT_PURCHASE', 'PURCHASE', 'd', 'sum', ('DEC_BGT_PURCHASE',), False), ('DEC_BGT_ALLOCATION', 'ALLOCATION', 'd', 'sum', ('DEC_BGT_ALLOCATION',), False), ('INST_VS_BGT_FIX_GAP', 'ST-INST VS BGT- FIX', 'd', 'sum', ('INST_VS_BGT_FIX_GAP',), False), ('INST_VS_ALC_FIX_GAP', 'ST-INST VS ALC- FIX', 'd', 'sum', ('INST_VS_ALC_FIX_GAP',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False), ('N_BGT_GAP', 'BGT GAP STORES', 'q', 'sum', ('N_BGT_GAP',), False), ('N_ALC_GAP', 'ALC GAP STORES', 'q', 'sum', ('N_ALC_GAP',), False)],
        tile=('STORES', 'Stores')),
})
REPORTS.update([
    ('pln-lo-stfixgap', ('lo:lo-stfixgap', 'ST FIX GAP · INST VS BGT VS ALLOC · STORE DETAIL', 'report_detail', 'detail', ['ST'],
     ['ST_FIX', 'DEC_BGT_PURCHASE', 'DEC_BGT_ALLOCATION', 'INST_VS_BGT_FIX_GAP', 'INST_VS_ALC_FIX_GAP', 'STORES', 'N_BGT_GAP', 'N_ALC_GAP'])),
])


# ── LAYOUT GAP · ST FL FIX GAP-INST VS BGT VS ALLOC (25-Nov-2026, user: same as ST FIX GAP for the store-floor Excel):
# Excel ...\03-KIDS\...\AUTOMATION\LAYOUT\ST FL FIX GAP-INST VS BGT VS ALLOC.xlsx -> BRONZE.PLNG_LAYOUT_ST_FL_FIX_GAP
# (loader Desktop\reports\plng_layout_st_fl_fix_gap_load.py) -> PULSE.V_PLN_LO_ST_FL_FIX_GAP.
# Generated by v2pulse_pln_lo_stflfixgap\gen_stflfixgap.py; remove this block + the pln-lo-stflfixgap RPT entry to undo.
VIEWS.update({
    'lo:lo-stflfixgap': dict(
        view=f"{SCH}.V_PLN_LO_ST_FL_FIX_GAP", month=False, asof="LOADED_AT", grain=['ST_CD', 'FL'], products=False,
        src='LAYOUT GAP · ST FL FIX GAP-INST VS BGT VS ALLOC - Excel \\\\File\\0-v2\\04-DEPARTMENT\\04-PLANNING\\02-CATEGORY PLANNING\\01-DIV PLANNING\\03-KIDS\\00-DIV- HEAD- KIDS (DEEPAK TIWARI)\\22-PROJECT\\AUTOMATION\\LAYOUT\\ST FL FIX GAP-INST VS BGT VS ALLOC.xlsx (sheet 01- ST_FLR) via BRONZE.PLNG_LAYOUT_ST_FL_FIX_GAP / PULSE.V_PLN_LO_ST_FL_FIX_GAP',
        note='ST FL FIX GAP - INST VS BGT VS ALLOC: per store-floor the installed floor fixtures (ST FL FIX) against the DEC budget (PURCHASE and ALLOCATION) and the gondola gap ST-INST VS BGT-FIX / ST-INST VS ALC-FIX, with GAP marked as in the Excel (gap above 10 or below -10). ST FIX is the store total, repeated on each floor as in the Excel.',
        extra=[('FL', 'Floor', 'FL', None), ('BGT_GAP', 'INST VS BGT GAP', 'INST_VS_BGT_GAP_FLAG', None), ('ALC_GAP', 'INST VS ALC GAP', 'INST_VS_ALC_GAP_FLAG', None)],
        dims=[('ST_STAT', 'ST STAT'), ('COMBI', 'COMBI'), ('ST_FIX_TXT', 'ST FIX'), ('INST_VS_BGT_GAP_FLAG', 'GAP'), ('INST_VS_ALC_GAP_FLAG', 'GAP ')],
        meas=[('ST_FL_FIX', 'ST FL FIX', 'd', 'sum', ('ST_FL_FIX',), False), ('DEC_BGT_PURCHASE', 'PURCHASE', 'd', 'sum', ('DEC_BGT_PURCHASE',), False), ('DEC_BGT_ALLOCATION', 'ALLOCATION', 'd', 'sum', ('DEC_BGT_ALLOCATION',), False), ('INST_VS_BGT_FIX_GAP', 'ST-INST VS BGT- FIX', 'd', 'sum', ('INST_VS_BGT_FIX_GAP',), False), ('INST_VS_ALC_FIX_GAP', 'ST-INST VS ALC- FIX', 'd', 'sum', ('INST_VS_ALC_FIX_GAP',), False), ('N_LINES', 'ST-FLR LINES', 'q', 'sum', ('N_LINES',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False), ('N_BGT_GAP', 'BGT GAP LINES', 'q', 'sum', ('N_BGT_GAP',), False), ('N_ALC_GAP', 'ALC GAP LINES', 'q', 'sum', ('N_ALC_GAP',), False)],
        tile=('N_LINES', 'ST-FLR lines')),
})
REPORTS.update([
    ('pln-lo-stflfixgap', ('lo:lo-stflfixgap', 'ST FL FIX GAP · INST VS BGT VS ALLOC · ST-FLR DETAIL', 'report_detail', 'detail', ['ST', 'FL'],
     ['ST_FL_FIX', 'DEC_BGT_PURCHASE', 'DEC_BGT_ALLOCATION', 'INST_VS_BGT_FIX_GAP', 'INST_VS_ALC_FIX_GAP', 'N_LINES', 'STORES', 'N_BGT_GAP', 'N_ALC_GAP'])),
])


# ── LAYOUT · PAN-INDIA ST_FLR_FIX (KIDS) (25-Nov-2026, user: "create report inside layout folder report detailed"):
# Excel ...\03-KIDS\...\AUTOMATION\LAYOUT\PAN INIDA  ST_FLR_FIX DETAIL FINAL.xlsx -> BRONZE.PLNG_LAYOUT_KIDS_ST_SUMMARY /
# _ST_FLR_FIX (loader Desktop\reports\plng_layout_kids_flr_fix_load.py) -> PULSE.V_PLN_LO_KIDS_*.
# Generated by v2pulse_pln_lo_kids_flr\gen_kids_flr.py; remove this block + the pln-lo-kids-* RPT entries to undo.
VIEWS.update({
    'lo:lo-kids-sum': dict(
        view=f"{SCH}.V_PLN_LO_KIDS_ST_SUMMARY", month=False, asof="LOADED_AT", grain=['ST_CD'], products=False,
        src='LAYOUT · PAN-INDIA ST_FLR_FIX (KIDS) - Excel \\\\File\\0-v2\\04-DEPARTMENT\\04-PLANNING\\02-CATEGORY PLANNING\\01-DIV PLANNING\\03-KIDS\\00-DIV- HEAD- KIDS (DEEPAK TIWARI)\\22-PROJECT\\AUTOMATION\\LAYOUT\\PAN INIDA  ST_FLR_FIX DETAIL FINAL.xlsx (sheet ST_WISE_SUMMARY) via BRONZE.PLNG_LAYOUT_KIDS_ST_SUMMARY / PULSE.V_PLN_LO_KIDS_ST_SUMMARY',
        note="PAN-INDIA ST_FLR_FIX (KIDS) - ST WISE SUMMARY: per store the BGT fixtures as per layout (Retail working July-2026), the actual physical fixtures (ST-working), Retail revetting 04.08.2026 and short & excess, exactly as the Excel (work in progress - re-loaded with Desktop\\reports\\plng_layout_kids_flr_fix_load.py). BLANCK LAYOUT / ST-WORKING PATH are the Excel's shared-drive paths.",
        extra=[('FILLED', 'Filled', 'FILLED_STATUS', None)],
        dims=[('XL_ZONE', 'ZONE'), ('XL_REG', 'REG'), ('XL_CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('OP_DATE', 'ST_OP DATE'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT'), ('ST_WORKING_PATH', 'ST-WORKING PATH'), ('FILLED_STATUS', 'Filled'), ('BGT_DISC_S1_SIZE', 'DISC SIZE-1'), ('BGT_DISC_S2_SIZE', 'DISC SIZE-2'), ('BGT_DISC_S3_SIZE', 'DISC SIZE-3'), ('ACT_DISC_S1_SIZE', 'DISC SIZE-1'), ('ACT_DISC_S2_SIZE', 'DISC SIZE-2'), ('ACT_DISC_S3_SIZE', 'DISC SIZE-3'), ('REV_DISC_S1_SIZE', 'DISC SIZE-1'), ('REV_DISC_S2_SIZE', 'DISC SIZE-2'), ('REV_DISC_S3_SIZE', 'DISC SIZE-3'), ('ST_REMARKS', 'ST_REMARKS'), ('CM_REMARKS', 'CM_REMARKS'), ('RM_REMARKS', 'RM_REMARKS'), ('ZM_REMARKS', 'ZM_REMARKS')],
        meas=[('BGT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('BGT_TTL_FIX',), False), ('BGT_WG', 'WG', 'd', 'sum', ('BGT_WG',), False), ('BGT_FG', 'FG', 'd', 'sum', ('BGT_FG',), False), ('BGT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('BGT_IMPULSE_FIX',), False), ('BGT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('BGT_DISC_TBL_TTL',), False), ('BGT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('BGT_DISC_S1_QTY',), False), ('BGT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('BGT_DISC_S2_QTY',), False), ('BGT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('BGT_DISC_S3_QTY',), False), ('BGT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('BGT_TINY_GLASS_CNTR',), False), ('BGT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('BGT_PILLAR_GND',), False), ('BGT_DC_GND', 'DC- GND', 'd', 'sum', ('BGT_DC_GND',), False), ('BGT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('BGT_DC_PROC_GND',), False), ('ACT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('ACT_TTL_FIX',), False), ('ACT_WG', 'WG', 'd', 'sum', ('ACT_WG',), False), ('ACT_FG', 'FG', 'd', 'sum', ('ACT_FG',), False), ('ACT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('ACT_IMPULSE_FIX',), False), ('ACT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('ACT_DISC_TBL_TTL',), False), ('ACT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('ACT_DISC_S1_QTY',), False), ('ACT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('ACT_DISC_S2_QTY',), False), ('ACT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('ACT_DISC_S3_QTY',), False), ('ACT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('ACT_TINY_GLASS_CNTR',), False), ('ACT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('ACT_PILLAR_GND',), False), ('REV_TTL_FIX', 'TTL FIX', 'd', 'sum', ('REV_TTL_FIX',), False), ('REV_WG', 'WG', 'd', 'sum', ('REV_WG',), False), ('REV_FG', 'FG', 'd', 'sum', ('REV_FG',), False), ('REV_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('REV_IMPULSE_FIX',), False), ('REV_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('REV_DISC_TBL_TTL',), False), ('REV_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('REV_DISC_S1_QTY',), False), ('REV_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('REV_DISC_S2_QTY',), False), ('REV_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('REV_DISC_S3_QTY',), False), ('REV_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('REV_TINY_GLASS_CNTR',), False), ('REV_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('REV_PILLAR_GND',), False), ('REV_DC_GND', 'DC- GND', 'd', 'sum', ('REV_DC_GND',), False), ('REV_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('REV_DC_PROC_GND',), False), ('SE_WG', 'WG', 'd', 'sum', ('SE_WG',), False), ('SE_FG', 'FG', 'd', 'sum', ('SE_FG',), False), ('SE_TTL', 'TTL', 'd', 'sum', ('SE_TTL',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('STORES', 'Stores')),
    'lo:lo-kids-flr': dict(
        view=f"{SCH}.V_PLN_LO_KIDS_ST_FLR_FIX", month=False, asof="LOADED_AT", grain=['ST_CD', 'FL'], products=False,
        src='LAYOUT · PAN-INDIA ST_FLR_FIX (KIDS) - Excel \\\\File\\0-v2\\04-DEPARTMENT\\04-PLANNING\\02-CATEGORY PLANNING\\01-DIV PLANNING\\03-KIDS\\00-DIV- HEAD- KIDS (DEEPAK TIWARI)\\22-PROJECT\\AUTOMATION\\LAYOUT\\PAN INIDA  ST_FLR_FIX DETAIL FINAL.xlsx (sheet 02 ST_FLR_FIX) via BRONZE.PLNG_LAYOUT_KIDS_ST_FLR_FIX / PULSE.V_PLN_LO_KIDS_ST_FLR_FIX',
        note="PAN-INDIA ST_FLR_FIX (KIDS) - ST-FLR DETAIL: per store-floor the BGT fixtures as per layout (Retail working July-2026), exactly as the Excel's sheet 02 ST_FLR_FIX (work in progress - re-loaded with Desktop\\reports\\plng_layout_kids_flr_fix_load.py).",
        extra=[('FL', 'Floor', 'FL', None)],
        dims=[('XL_ZONE', 'ZONE'), ('XL_REG', 'REG'), ('XL_CLUSTER', 'CLUSTER'), ('CM', 'CM'), ('OP_DATE', 'ST_OP DATE'), ('COMB', 'COMB'), ('BLANK_LAYOUT_PATH', 'BLANCK LAYOUT'), ('ST_WORKING_PATH', 'ST_WORKING'), ('BGT_DISC_S1_SIZE', 'DISC SIZE-1'), ('BGT_DISC_S2_SIZE', 'DISC SIZE-2'), ('BGT_DISC_S3_SIZE', 'DISC SIZE-3'), ('ST_REMARKS', 'ST_REMARKS'), ('CM_REMARKS', 'CM_REMARKS'), ('RM_REMARKS', 'RM_REMARKS'), ('ZM_REMARKS', 'ZM_REMARKS')],
        meas=[('BGT_TTL_FIX', 'TTL FIX', 'd', 'sum', ('BGT_TTL_FIX',), False), ('BGT_WG', 'WG', 'd', 'sum', ('BGT_WG',), False), ('BGT_FG', 'FG', 'd', 'sum', ('BGT_FG',), False), ('BGT_IMPULSE_FIX', 'IMPULSE FIXTURE', 'd', 'sum', ('BGT_IMPULSE_FIX',), False), ('BGT_DISC_TBL_TTL', 'PERM DISC TABLE TTL', 'd', 'sum', ('BGT_DISC_TBL_TTL',), False), ('BGT_DISC_S1_QTY', 'DISC QTY-1', 'd', 'sum', ('BGT_DISC_S1_QTY',), False), ('BGT_DISC_S2_QTY', 'DISC QTY-2', 'd', 'sum', ('BGT_DISC_S2_QTY',), False), ('BGT_DISC_S3_QTY', 'DISC QTY-3', 'd', 'sum', ('BGT_DISC_S3_QTY',), False), ('BGT_TINY_GLASS_CNTR', 'TINY GLASS COUNTER', 'd', 'sum', ('BGT_TINY_GLASS_CNTR',), False), ('BGT_PILLAR_GND', 'PILLAR GONDOLA', 'd', 'sum', ('BGT_PILLAR_GND',), False), ('BGT_DC_GND', 'DC- GND', 'd', 'sum', ('BGT_DC_GND',), False), ('BGT_DC_PROC_GND', 'DC-PROCESSING GND', 'd', 'sum', ('BGT_DC_PROC_GND',), False), ('N_LINES', 'ST-FLR LINES', 'q', 'sum', ('N_LINES',), False), ('STORES', 'STORES', 'q', 'cd', ('ST_CD',), False)],
        tile=('N_LINES', 'ST-FLR lines')),
})
REPORTS.update([
    ('pln-lo-kids-sum', ('lo:lo-kids-sum', 'PAN-INDIA ST_FLR_FIX (KIDS) · ST WISE SUMMARY', 'report_detail', 'detail', ['ST'],
     ['BGT_TTL_FIX', 'BGT_WG', 'BGT_FG', 'BGT_IMPULSE_FIX', 'BGT_DISC_TBL_TTL', 'BGT_DISC_S1_QTY', 'BGT_DISC_S2_QTY', 'BGT_DISC_S3_QTY', 'BGT_TINY_GLASS_CNTR', 'BGT_PILLAR_GND', 'BGT_DC_GND', 'BGT_DC_PROC_GND', 'ACT_TTL_FIX', 'ACT_WG', 'ACT_FG', 'ACT_IMPULSE_FIX', 'ACT_DISC_TBL_TTL', 'ACT_DISC_S1_QTY', 'ACT_DISC_S2_QTY', 'ACT_DISC_S3_QTY', 'ACT_TINY_GLASS_CNTR', 'ACT_PILLAR_GND', 'REV_TTL_FIX', 'REV_WG', 'REV_FG', 'REV_IMPULSE_FIX', 'REV_DISC_TBL_TTL', 'REV_DISC_S1_QTY', 'REV_DISC_S2_QTY', 'REV_DISC_S3_QTY', 'REV_TINY_GLASS_CNTR', 'REV_PILLAR_GND', 'REV_DC_GND', 'REV_DC_PROC_GND', 'SE_WG', 'SE_FG', 'SE_TTL', 'STORES'])),
    ('pln-lo-kids-flr', ('lo:lo-kids-flr', 'PAN-INDIA ST_FLR_FIX (KIDS) · ST-FLR DETAIL', 'report_detail', 'detail', ['ST', 'FL'],
     ['BGT_TTL_FIX', 'BGT_WG', 'BGT_FG', 'BGT_IMPULSE_FIX', 'BGT_DISC_TBL_TTL', 'BGT_DISC_S1_QTY', 'BGT_DISC_S2_QTY', 'BGT_DISC_S3_QTY', 'BGT_TINY_GLASS_CNTR', 'BGT_PILLAR_GND', 'BGT_DC_GND', 'BGT_DC_PROC_GND', 'N_LINES', 'STORES'])),
])


# ── SALE PLAN GAPS (26-Nov-2026, user: "bgt sale vs lysp gap / bgt sale vs auto sale / sale bgt ssn vs lysp ssn gap /
# bgt sale ssn month gr dgr ... create in v2 pulse"): BGT = DFS Month Plan Live WITH STR FINAL, LYSP = LYSP SALE,
# AUTO = Auto Sale Live FINAL, V and Q. Views PULSE.V_PLN_GAP_* (deploy/pln_sale_gap.sql) over DFS AKS_GOLD.VW_GAP_*
# (sale-plan db-scripts/592) - live, follow every DFS approval. GR/DGR % = BGT / LYSP - 1 (+ growth / - de-growth),
# recomputed on the totals. Filed in Planning > SALE PLAN (Gap column) by deploy/add_sale_gap_reports.sql.
# Remove this block + the pln-gap-* RPT entries in stmj-explorer.js to undo.
# 27-Nov-2026 (user: "i want vertical month not horizontal in all 4"): MONTH is a row level (tree / detail), not month
# column groups - every report is month=False with MONTH (MONTH_DATE, shown as MONTH_YEAR) in its path. SSN GAP reads the
# store x SSN x month view too (FY > SSN > MONTH totals add up to the season).
_MONTH_LV = ("MONTH", "Month", "MONTH_DATE", "MONTH_YEAR")
VIEWS.update({
    "gap-lysp": dict(
        view=f"{SCH}.V_PLN_GAP_BGT_LYSP", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"],
        src="DFS › Sale Plan › Month Plan Live (WITH STR FINAL vs LYSP) - AKS_GOLD.VW_GAP_BGT_VS_LYSP via PULSE.V_PLN_GAP_BGT_LYSP",
        note="BGT SALE vs LYSP GAP: the approved DFS month plan's sale budget (WITH STR FINAL) against last year same period sale, "
             "store x maj-cat x month (months as rows), Q and V. GAP = BGT - LYSP; GR/DGR % = BGT / LYSP - 1 (positive = growth, negative = de-growth).",
        extra=[_MONTH_LV, ("FY", "Financial year", "FY", None)],
        meas=[S("BGT_Q", "BGT SALE-Q", "BGT_SALE_Q"), S("LYSP_Q", "LYSP SALE-Q", "LYSP_SALE_Q"),
              DF("GAP_Q", "GAP-Q (BGT - LYSP)", "BGT_SALE_Q", "LYSP_SALE_Q"),
              R("GR_Q", "GR/DGR % Q", "BGT_SALE_Q", "LYSP_SALE_Q", minus=True),
              S("BGT_V", "BGT SALE-V", "BGT_SALE_V", "v"), S("LYSP_V", "LYSP SALE-V", "LYSP_SALE_V", "v"),
              DF("GAP_V", "GAP-V (BGT - LYSP)", "BGT_SALE_V", "LYSP_SALE_V", "v"),
              R("GR_V", "GR/DGR % V", "BGT_SALE_V", "LYSP_SALE_V", minus=True)],
        tile=("GAP_V", "BGT vs LYSP gap (all months)")),
    "gap-auto": dict(
        view=f"{SCH}.V_PLN_GAP_BGT_AUTO", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"],
        src="DFS › Sale Plan › Month Plan Live (WITH STR FINAL) vs Auto Sale Plan Live (FINAL) - AKS_GOLD.VW_GAP_BGT_VS_AUTO via PULSE.V_PLN_GAP_BGT_AUTO",
        note="BGT SALE vs AUTO SALE GAP: the approved DFS month plan's sale budget (WITH STR FINAL) against the approved Auto Sale "
             "plan (FINAL), store x maj-cat x month (months as rows), Q and V, for months in both. GAP = AUTO - BGT; GAP % = AUTO / BGT - 1.",
        extra=[_MONTH_LV, ("FY", "Financial year", "FY", None)],
        meas=[S("BGT_Q", "BGT SALE-Q", "BGT_SALE_Q"), S("AUTO_Q", "AUTO SALE-Q", "AUTO_SALE_Q"),
              DF("GAP_Q", "GAP-Q (AUTO - BGT)", "AUTO_SALE_Q", "BGT_SALE_Q"),
              R("GAP_P_Q", "GAP % Q", "AUTO_SALE_Q", "BGT_SALE_Q", minus=True),
              S("BGT_V", "BGT SALE-V", "BGT_SALE_V", "v"), S("AUTO_V", "AUTO SALE-V", "AUTO_SALE_V", "v"),
              DF("GAP_V", "GAP-V (AUTO - BGT)", "AUTO_SALE_V", "BGT_SALE_V", "v"),
              R("GAP_P_V", "GAP % V", "AUTO_SALE_V", "BGT_SALE_V", minus=True)],
        tile=("GAP_V", "Auto vs BGT gap (all months)")),
    "gap-ssn": dict(
        view=f"{SCH}.V_PLN_GAP_SSN_MONTH_GR", month=False, asof=None, grain=["ST_CD", "SSN", "MONTH_DATE"], products=False,
        src="DFS › Sale Plan › Month Plan Live by season x month - AKS_GOLD.VW_GAP_SSN_MONTH_GR via PULSE.V_PLN_GAP_SSN_MONTH_GR",
        note="SALE BGT SSN vs LYSP SSN GAP: the sale budget (WITH STR FINAL) and LYSP sale per season (SSN), FY > SSN > month as rows "
             "(the FY / SSN rows are the season totals), Q and V. GAP = BGT - LYSP; GR/DGR % = BGT / LYSP - 1.",
        extra=[("FY", "FY", "FY", None), ("SSN", "Season", "SSN", None), _MONTH_LV],
        meas=[S("BGT_Q", "BGT SALE SSN-Q", "BGT_SALE_Q"), S("LYSP_Q", "LYSP SSN-Q", "LYSP_SALE_Q"),
              DF("GAP_Q", "GAP-Q (BGT - LYSP)", "BGT_SALE_Q", "LYSP_SALE_Q"),
              R("GR_Q", "GR/DGR % Q", "BGT_SALE_Q", "LYSP_SALE_Q", minus=True),
              S("BGT_V", "BGT SALE SSN-V", "BGT_SALE_V", "v"), S("LYSP_V", "LYSP SSN-V", "LYSP_SALE_V", "v"),
              DF("GAP_V", "GAP-V (BGT - LYSP)", "BGT_SALE_V", "LYSP_SALE_V", "v"),
              R("GR_V", "GR/DGR % V", "BGT_SALE_V", "LYSP_SALE_V", minus=True)],
        tile=("GAP_V", "Season BGT vs LYSP gap")),
    "gap-ssn-gr": dict(
        view=f"{SCH}.V_PLN_GAP_SSN_MONTH_GR", month=False, asof=None, grain=["ST_CD", "SSN", "MONTH_DATE"], products=False,
        src="DFS › Sale Plan › Month Plan Live by season x month - AKS_GOLD.VW_GAP_SSN_MONTH_GR via PULSE.V_PLN_GAP_SSN_MONTH_GR",
        note="BGT SALE SSN MONTH GR / DGR: per store, season and month (months as rows) the sale budget (WITH STR FINAL) against LYSP sale, Q and V. "
             "GR/DGR % = BGT / LYSP - 1: positive = growth (GR), negative = de-growth (DGR).",
        extra=[_MONTH_LV, ("FY", "Financial year", "FY", None), ("SSN", "Season", "SSN", None)],
        meas=[S("BGT_Q", "BGT SALE-Q", "BGT_SALE_Q"), S("LYSP_Q", "LYSP SALE-Q", "LYSP_SALE_Q"),
              R("GR_Q", "GR/DGR % Q", "BGT_SALE_Q", "LYSP_SALE_Q", minus=True),
              S("BGT_V", "BGT SALE-V", "BGT_SALE_V", "v"), S("LYSP_V", "LYSP SALE-V", "LYSP_SALE_V", "v"),
              R("GR_V", "GR/DGR % V", "BGT_SALE_V", "LYSP_SALE_V", minus=True)],
        tile=("BGT_V", "BGT sale (all months)")),
})
_GQ = ["BGT_Q", "LYSP_Q", "GAP_Q", "GR_Q", "BGT_V", "LYSP_V", "GAP_V", "GR_V"]
_GA = ["BGT_Q", "AUTO_Q", "GAP_Q", "GAP_P_Q", "BGT_V", "AUTO_V", "GAP_V", "GAP_P_V"]
REPORTS.update([
    ("pln-gap-lysp-1l", ("gap-lysp", "BGT SALE vs LYSP GAP · ONE LINER", "gap_one", "tree", ["MONTH", "ZONE", "REG", "ST"], _GQ)),
    ("pln-gap-lysp", ("gap-lysp", "BGT SALE vs LYSP GAP · ST-MJ", "gap_detail", "detail", ["MONTH", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"], _GQ)),
    ("pln-gap-auto-1l", ("gap-auto", "BGT SALE vs AUTO SALE GAP · ONE LINER", "gap_one", "tree", ["MONTH", "ZONE", "REG", "ST"], _GA)),
    ("pln-gap-auto", ("gap-auto", "BGT SALE vs AUTO SALE GAP · ST-MJ", "gap_detail", "detail", ["MONTH", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"], _GA)),
    ("pln-gap-ssn", ("gap-ssn", "SALE BGT SSN vs LYSP SSN GAP (FY › SEASON › ZONE)", "gap_one", "tree", ["FY", "SSN", "MONTH", "ZONE", "REG", "ST"], _GQ)),
    ("pln-gap-ssn-gr", ("gap-ssn-gr", "BGT SALE SSN MONTH GR / DGR · ST-SSN", "gap_detail", "detail", ["MONTH", "ST", "SSN"],
                        ["BGT_Q", "LYSP_Q", "GR_Q", "BGT_V", "LYSP_V", "GR_V"])),
])


# ── FESTIVAL · DAY WISE FESTIVAL SPLIT (27-Nov-2026, user: "create new report under planning folder, create new folder
# FESTIVAL, create report there with this snowflake view AKS_GOLD.VW_DAY_WISE_FESTIVAL_SPLIT"): the approved day-wise plan
# (GLD_MONTH_PLAN_DAY_WISE_LIVE WITH STR FINAL) split into FESTIVAL / NON-FESTIVAL days per store x maj-cat x month
# (festival days from AKS_SILVER.SLV_STORE_FESTIVAL). View PULSE.V_PLN_FEST_SPLIT (deploy/pln_fest_split.sql) = the DFS view
# + store hierarchy + FEST_* / NF_* split columns; live. Filed in Planning > FESTIVAL by deploy/add_festival_folder.sql.
# Remove this block + the pln-fest-split RPT entry in stmj-explorer.js to undo.
VIEWS["fest-split"] = dict(
    # 27-Nov-2026 13:45 (user: "taking lot of time in loading", approved a stored copy): reads PULSE.PLN_FEST_SPLIT, the view
    # stored by SP_REFRESH_PLN_FEST_SPLIT (task every 30 min 06-22 IST, rebuilds only when DFS plan / festival calendar changed)
    view=f"{SCH}.PLN_FEST_SPLIT", month=False, asof="LOADED_AT", grain=["ST_CD", "MAJ_CAT", "MONTH_DATE", "STATUS"], products=False,
    # 27-Nov-2026 (user: "change row order like DFS"): FESTIVAL, NON-FESTIVAL, then D GROWTH % (DFS STATUS_ORD), not A-Z
    grain_order={"STATUS": "CASE STATUS WHEN 'FESTIVAL' THEN 1 WHEN 'NON-FESTIVAL' THEN 2 ELSE 3 END"},
    src="DFS › Sale Plan › Day-wise plan festival split - AKS_GOLD.VW_DAY_WISE_FESTIVAL_SPLIT via PULSE.V_PLN_FEST_SPLIT, stored as PULSE.PLN_FEST_SPLIT (refreshed within 30 minutes of a DFS change)",
    note="DAY WISE FESTIVAL SPLIT: the approved DFS day-wise sale plan (BGT STR SALE = WITH STR FINAL Q / V) of each store x maj-cat "
         "x month split into its FESTIVAL days and NON-FESTIVAL days (store festival calendar, AKS_SILVER.SLV_STORE_FESTIVAL), "
         "months as rows, with the season (SSN) and its period (SSN PERIOD). DAYS = days of that status in the month (the most "
         "of any store when rolled up). AVG BGT SALE Q / V = this month's plan per day (BGT / DAYS; on totals the sum of the rows). SSN SALE Q / V = the season's plan for the same status (DFS SSN_SALE; on totals the sum of the rows). SSN AVG Q / V = the season's plan per day for the same status (season plan / season "
         "days; on totals the sum of the rows). D GROWTH % Q / V (both rows, as DFS) = this month's plan per day / SSN AVG - 1; "
         "on totals = plan / (SSN AVG x DAYS) - 1 over the rows, blank where the season plan is 0. "
         "FEST SHARE % = festival days' plan / month plan.",
    extra=[_MONTH_LV, ("FY", "Financial year", "FY", None), ("STATUS", "Status", "STATUS", None),
           ("FESTIVAL", "Festival", "FESTIVAL_NAME", None),
           ("SEG", "Segment", "SEG", None), ("DIV", "Division", "DIV", None), ("SUB_DIV", "Sub-division", "SUB_DIV", None),
           ("MAJ_CAT", "Maj-cat", "MAJ_CAT", None), ("SSN", "Season", "SSN", None),
           # 27-Nov-2026 14:50 (DFS reshape 14:30: SSN_PERIOD, SSN_AVG = season per-day, D_GROWTH on both rows)
           ("SSN_PERIOD", "SSN period", "SSN_PERIOD", None)],
    meas=[RAW("DAYS", "DAYS", "MAX(DAYS)", "q"),
          S("BGT_Q", "BGT STR SALE Q", "BGT_STR_SALE_Q"), S("BGT_V", "BGT STR SALE V", "BGT_STR_SALE_V", "v"),
          # 27-Nov-2026 15:10 DFS added AVG_BGT_SALE_Q / V = this month's plan per day (BGT / DAYS) - as DFS; totals = sum of rows
          S("AVG_BGT_Q", "AVG BGT SALE Q", "AVG_BGT_SALE_Q", "d"), S("AVG_BGT_V", "AVG BGT SALE V", "AVG_BGT_SALE_V", "d"),
          # 30-Nov-2026 DFS added SSN_SALE_Q / V = the season's plan, same status (season total; on totals the sum of the rows)
          S("SSN_SALE_Q", "SSN SALE Q", "SSN_SALE_Q"), S("SSN_SALE_V", "SSN SALE V", "SSN_SALE_V", "v"),
          # 27-Nov-2026 14:00 (DFS view reshaped: SSN, SSN_AVG = plan per day, D_GROWTH on the FESTIVAL row, no D GROWTH rows)
          S("SSN_AVG_Q", "SSN AVG Q", "SSN_AVG_Q", "d"), S("SSN_AVG_V", "SSN AVG V", "SSN_AVG_V", "d"),
          RAW("FEST_DAYS", "FESTIVAL DAYS", "MAX(FEST_DAYS)", "q"), RAW("NF_DAYS", "NON-FESTIVAL DAYS", "MAX(NF_DAYS)", "q"),
          S("FEST_Q", "FESTIVAL SALE Q", "FEST_Q"), S("NF_Q", "NON-FESTIVAL SALE Q", "NF_Q"),
          R("FEST_SH_Q", "FEST SHARE % Q", "FEST_Q", "BGT_STR_SALE_Q"),
          S("FEST_V", "FESTIVAL SALE V", "FEST_V", "v"), S("NF_V", "NON-FESTIVAL SALE V", "NF_V", "v"),
          R("FEST_SH_V", "FEST SHARE % V", "FEST_V", "BGT_STR_SALE_V"),
          R("DG_Q", "D GROWTH % Q", "GR_FD_Q", "GR_ND_Q", minus=True), R("DG_V", "D GROWTH % V", "GR_FD_V", "GR_ND_V", minus=True),
          ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
    tile=("BGT_V", "BGT STR SALE V (all months)"))
REPORTS["pln-fest-split"] = ("fest-split", "DAY WISE FESTIVAL SPLIT · ST-MJ", "report_detail", "detail",
                             ["MONTH", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "STATUS", "FESTIVAL", "SSN", "SSN_PERIOD"],
                             ["DAYS", "BGT_Q", "BGT_V", "AVG_BGT_Q", "AVG_BGT_V", "SSN_SALE_Q", "SSN_SALE_V", "SSN_AVG_Q", "SSN_AVG_V", "DG_Q", "DG_V"])


# ── SALE PLAN · GRID BGT SALE + DISP PLAN (27-Nov-2026, user: "i want to see in this in v2 pulse, hierarchy FY, MONTH_YEAR,
# MONTH_DATE, ST_CD, ST_NM, STATE, RDC_CD, DIV, SUB_DIV, MAJ_CAT, SSN and RNG_SEG, MVGR1, MVGR2, SZ, FIT, CLR or VND ... bgt sale
# V / Q and bgt disp V / Q ... grid bgt sale and disp plan under the report section"): one report per grid level over
# PULSE.V_PLN_GRID_<L> (deploy/pln_grid_sale_disp.sql) <- DFS AKS_GOLD.VW_GRID_SALE_DISP_<L>_LIVE (sale-plan db-scripts/591:
# Grid Sale Plan Live WITH STR FINAL + Grid Disp Plan Live DISP). Live - follows every Approve / Un-approve on the Grid Sale Plan
# page. Months as rows. Filed in Planning > SALE PLAN (Report column) by deploy/add_grid_sale_disp_reports.sql.
# Remove this block + the pln-grid-* RPT entries in stmj-explorer.js to undo.
_GRIDS = [("rng-seg", "RNG_SEG", "RNG_SEG", "Range segment", "RNG SEG"), ("mvgr1", "MVGR1", "MVGR1", "Fab MVGR-1", "FAB MVGR-1"),
          ("mvgr2", "MVGR2", "MVGR2", "Fab MVGR-2", "FAB MVGR-2"), ("sz", "SZ", "SZ", "Size", "SIZE"), ("fit", "FIT", "FIT", "Fit", "FIT"),
          ("clr", "CLR", "CLR", "Colour", "COLOUR"), ("vnd", "VND", "VND", "Vendor", "VENDOR")]
for _gk, _gv, _gc, _gl, _gt in _GRIDS:
    VIEWS["grid-" + _gk] = dict(
        view=f"{SCH}.V_PLN_GRID_{_gv}", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", _gc, "MONTH_DATE"], products=False,
        src=f"DFS › Sale Plan › Grid Sale Plan Live + Grid Disp Plan Live ({_gt}) - AKS_GOLD.VW_GRID_SALE_DISP_{_gv}_LIVE via PULSE.V_PLN_GRID_{_gv}",
        note=f"GRID BGT SALE + DISP PLAN · {_gt}: the approved DFS grid plan per store x maj-cat x {_gt.lower()} x month (months as rows). "
             "BGT SALE = Grid Sale Plan Live WITH STR FINAL (V / Q); BGT DISP = Grid Disp Plan Live DISP (V / Q). A row on one side only "
             "shows 0 on the other. NO CONT = maj-cat figure with no grid contribution % (not split).",
        extra=[("FY", "Financial year", "FY", None), _MONTH_LV,
               ("DIV", "Division", "DIV", None), ("SUB_DIV", "Sub-division", "SUB_DIV", None),
               ("MAJ_CAT", "Maj-cat", "MAJ_CAT", None), ("SSN", "Season", "SSN", None), (_gc, _gl, _gc, None)],
        meas=[S("SALE_V", "BGT SALE V", "BGT_SALE_V", "v"), S("SALE_Q", "BGT SALE Q", "BGT_SALE_Q"),
              S("DISP_V", "BGT DISP V", "BGT_DISP_V", "v"), S("DISP_Q", "BGT DISP Q", "BGT_DISP_Q"),
              ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
        tile=("SALE_V", "BGT SALE V (all months)"))
    REPORTS["pln-grid-" + _gk] = ("grid-" + _gk, f"GRID BGT SALE + DISP PLAN · {_gt}", "report_detail", "tree",
                                  ["FY", "MONTH", "STATE", "RDC", "ST", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", _gc],
                                  ["SALE_V", "SALE_Q", "DISP_V", "DISP_Q"])


# ── SALE PLAN · VW_GRID_MAJ_SALE_DISP_STK_LIVE as is (27-Nov-2026, user: "VW_GRID_SALE_DISP_RNG_SEG_LIVE ... create view in v2pulse,
# above the grid"; then "rng seg remove ... bgt cl st-stk from trf in, not op ... remove rng seg and add bgt cl st stk"): a flat
# Detail of the DFS view's own columns (store x maj-cat x month: grid sale + disp + TRF-IN BGT CL ST-STK), each column its own
# level in view order. View PULSE.V_PLN_GRID_MAJ_STK_VW (deploy/pln_grid_maj_stk_vw.sql) over sale-plan db-scripts/592.
# Filed above the 7 GRID links in Planning > SALE PLAN. (Replaced the RNG SEG pass-through report pln-grid-rng-seg-vw.)
_MSV_DIMS = ["FY", "MONTH_YEAR", "MONTH_DATE", "ST_CD", "ST_NM", "STATE", "RDC_CD", "DIV", "SUB_DIV", "MAJ_CAT"]
VIEWS["grid-maj-stk-vw"] = dict(
    view=f"{SCH}.V_PLN_GRID_MAJ_STK_VW", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"],
    stores=False, products=False,
    src="DFS › Sale Plan › Grid Sale + Disp Plan Live (RNG SEG summed) + Transfer-In Live BGT CL ST-STK - AKS_GOLD.VW_GRID_MAJ_SALE_DISP_STK_LIVE via PULSE.V_PLN_GRID_MAJ_STK_VW",
    note="VW_GRID_MAJ_SALE_DISP_STK_LIVE as it is: one row per month x store x maj-cat, the view's own columns. BGT SALE = Grid Sale "
         "Plan Live WITH STR FINAL and BGT DISP = Grid Disp Plan Live DISP (RNG SEG split summed to the maj-cat); BGT_CL_ST_STK_Q = "
         "Transfer-In Live BGT CL ST-STK (month closing stock), in pieces; BGT_CL_STK_V = that stock x the display value per piece "
         "(BGT_DISP_V / BGT_DISP_Q; no display plan -> sale value per piece; neither -> 0).",
    extra=[(k, k, k, None) for k in _MSV_DIMS],
    meas=[S("BGT_SALE_Q", "BGT_SALE_Q", "BGT_SALE_Q"), S("BGT_SALE_V", "BGT_SALE_V", "BGT_SALE_V", "v"),
          S("BGT_DISP_Q", "BGT_DISP_Q", "BGT_DISP_Q"), S("BGT_DISP_V", "BGT_DISP_V", "BGT_DISP_V", "v"),
          S("BGT_CL_ST_STK_Q", "BGT_CL_ST_STK_Q", "BGT_CL_ST_STK_Q"), S("BGT_CL_STK_V", "BGT_CL_STK_V", "BGT_CL_STK_V", "v")],
    tile=("BGT_SALE_V", "BGT_SALE_V (all months)"))
REPORTS["pln-grid-maj-stk-vw"] = ("grid-maj-stk-vw", "VW_GRID_SALE_DISP_STK_PLAN", "report_detail", "detail",
                                  list(_MSV_DIMS), ["BGT_SALE_Q", "BGT_SALE_V", "BGT_DISP_Q", "BGT_DISP_V", "BGT_CL_ST_STK_Q", "BGT_CL_STK_V"])

# ── SALE PLAN · GRID PLAN MONTH VS AVG · DETAIL (3-Dec-2026, V64150, user: "i need exact this format detailed report not a gap
# report overall report and keep the same columns and everything as the gap report ... gap & no gap combined full detailed
# report as same as the image" = VW_GRID_SALE_DISP_STK_PLAN's layout): every store x maj-cat x month of the Masters gap report
# dgap-grid-plan-avg-gap (gap and no gap), its columns: plan qty / value + SALE / DISP / STK VS AVG % (month qty vs its own
# average over the plan months above 0). View PULSE.V_PLN_GRID_AVG_GAP_DTL over BRONZE.GRID_PLAN_AVG_GAP (task every 30 min).
# % = SUM(*_PCT_N) / SUM(*_PCT_D) - 1: on a row = the gap report's value; on TOTAL / SUB TOTAL the same over the rows inside.
_GAD_DIMS = ["LEVEL", "FY", "MONTH_YEAR", "ST_CD", "ST_NM", "STATE", "RDC_CD", "DIV", "SUB_DIV", "MAJ_CAT"]   # 3-Dec: LEVEL shown as the first column (user: "mrst and mrdc level is not showing")
VIEWS["grid-avg-gap-dtl"] = dict(
    view=f"{SCH}.V_PLN_GRID_AVG_GAP_DTL2", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"],
    stores=False, products=False,
    src="VW_GRID_SALE_DISP_STK_PLAN (PULSE.V_PLN_GRID_MAJ_STK_VW) -> BRONZE.GRID_PLAN_AVG_GAP (every 30 min) via PULSE.V_PLN_GRID_AVG_GAP_DTL",
    note="Every store (MRST) / company (MRDC) x maj-cat x month of VW_GRID_SALE_DISP_STK_PLAN (gap and no gap). Q = qty in thousands, V = value. "
         "VS AVG % = (month qty / average qty of the plan months above 0 - 1) x 100, as on GRID PLAN MONTH VS AVG GAP.",
    extra=[(k, k, k, None) for k in _GAD_DIMS],
    meas=[S("SALE_Q", "SALE_Q", "BGT_SALE_Q"), S("DISP_Q", "DISP_Q", "BGT_DISP_Q"), S("STK_Q", "STK_Q", "BGT_CL_ST_STK_Q"),
          S("SALE_V", "SALE_V", "BGT_SALE_V", "v"), S("DISP_V", "DISP_V", "BGT_DISP_V", "v"), S("STK_V", "STK_V", "BGT_CL_STK_V", "v"),
          R("SALE_AVG_PCT", "SALE VS AVG %", "SALE_PCT_N", "SALE_PCT_D", minus=True, flow=False),
          R("DISP_AVG_PCT", "DISP VS AVG %", "DISP_PCT_N", "DISP_PCT_D", minus=True, flow=False),
          R("STK_AVG_PCT", "STK VS AVG %", "STK_PCT_N", "STK_PCT_D", minus=True, flow=False)],
    sort_as={"MONTH_YEAR": "TRY_TO_DATE({c}, 'MON-YYYY')"},
    # 3-Dec (user: "mrdc and mrst field is not showing and the qty will be divided by 1000"): view DTL2 has MRST (store) and
    # MRDC (company) rows, qty in thousands; LEVEL is a PICK - one level at a time (default MRST), so TOTAL never counts twice
    pick={"key": "LEVEL", "col": "LEVEL", "label": "LEVEL", "default": "MRST",
          "options": [{"value": "MRST", "label": "MRST (store)"}, {"value": "MRDC", "label": "MRDC (company)"}]},
    tile=("SALE_V", "SALE_V (all months)"))
REPORTS["pln-grid-avg-gap-dtl"] = ("grid-avg-gap-dtl", "GRID PLAN MONTH VS AVG · DETAIL", "report_detail", "detail",
                                   list(_GAD_DIMS), ["SALE_Q", "DISP_Q", "STK_Q", "SALE_V", "DISP_V", "STK_V",
                                                     "SALE_AVG_PCT", "DISP_AVG_PCT", "STK_AVG_PCT"])

# ── SALE PLAN · MRDC MJ GRID-WISE (1-Dec-2026, user: "MRDC-MJ-GRID-WISE-REPORT-2026-11-30 ... D E F G AL ... create one vw from
# grid and show in V2Pulse under Planning > Sale Plan"): the Excel's ALL_GRID columns D MAJ-CAT, E FATHER GRID, F CHILD GRID,
# G ALL GRID, AL CONT% SALE BGT, company level (all stores), every Live month. PULSE.V_PLN_MRDC_MJ_GRID over the dynamic table
# PULSE.DT_PLN_MRDC_MJ_GRID (deploy/pln_mrdc_mj_grid.sql) <- AKS_GOLD.VW_MRDC_MJ_GRID_LIVE (sale-plan db-scripts/596).
# CONT% = BGT_SALE_V / BASE_SALE_V: grid value share of its MAJ (per level), MAJ share of its SUB_DIV on the MAJ-CAT row.
_MRDC_DIMS = ["FY", "MONTH_YEAR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FATHER_GRID", "CHILD_GRID", "ALL_GRID"]
VIEWS["mrdc-mj-grid"] = dict(
    view=f"{SCH}.V_PLN_MRDC_MJ_GRID", month=False, asof=None, grain=["MAJ_CAT", "FATHER_GRID", "ALL_GRID", "MONTH_DATE"],
    stores=False, products=False,
    src="DFS › Sale Plan › Grid Sale Plan Live (7 levels) + Month Plan Live - AKS_GOLD.VW_MRDC_MJ_GRID_LIVE via PULSE.V_PLN_MRDC_MJ_GRID",
    note="MRDC MJ GRID-WISE: company (all stores) month x MAJ-CAT x FATHER GRID (MAJ-CAT row, RNG_SEG, FAB_MVGR_1, FAB_MVGR_2, SZ, FIT, "
         "CLR, VND) x ALL GRID value. SALE BGT CONT% = the grid value's share of its MAJ-CAT's grid Sale BGT value; on the MAJ-CAT "
         "row the MAJ-CAT's share of its SUB-DIV's Month Plan Live Sale BGT value. Updates within 30 min of a Grid / Month Plan approval.",
    extra=[(k, k.replace("_", " "), k, None) for k in _MRDC_DIMS],
    meas=[S("BGT_SALE_Q", "BGT SALE Q", "BGT_SALE_Q"), S("BGT_SALE_V", "BGT SALE V", "BGT_SALE_V", "v"),
          S("BASE_SALE_V", "BASE SALE V (MAJ / SUB-DIV)", "BASE_SALE_V", "v"),
          R("SALE_BGT_CONT", "SALE BGT CONT%", "BGT_SALE_V", "BASE_SALE_V")],
    tile=("BGT_SALE_V", "BGT SALE V (all months)"))
REPORTS["pln-mrdc-mj-grid"] = ("mrdc-mj-grid", "MRDC MJ GRID-WISE REPORT", "report_detail", "detail",
                               list(_MRDC_DIMS), ["BGT_SALE_Q", "BGT_SALE_V", "SALE_BGT_CONT"])


# ── AUTO SALE PLAN · AUTO SALE LIVE (AJAY) (7-Dec-2026, user: "add this report under planning folder" - DFS screen "Auto Sale
# Live (Ajay)"): DFS AKS_GOLD.VW_AUTO_SALE_AJAY_LIVE as it is (the APPROVED auto sale run per month, AKS_OPS.AUTO_SALE_AJAY_APPROVAL;
# a month nobody approved is absent), store x maj-cat x month, every DFS column under its own name. View PULSE.V_PLN_AUTO_SALE_AJAY
# (deploy/pln_auto_sale_ajay.sql) adds the store hierarchy. Amounts and per-day columns add up; ASP and GM% come back from their
# parts (BGT_V / BGT_Q, GM_V / V), so totals are weighted; PSF / ACH / GR / factors / days show the average. *_SALE_V style
# columns are in lakhs in DFS and stay so. DFS repeats the current MTD / L7 / L30 on every plan month.
_AJ_DIMS = ["MONTH", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN"]
VIEWS["auto-ajay"] = dict(
    view=f"{SCH}.V_PLN_AUTO_SALE_AJAY", month=False, asof="APPROVED_AT", grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"],
    src="DFS › Akash sir module › Planning › Auto Sale Live (Ajay) (AKS_GOLD.VW_AUTO_SALE_AJAY_LIVE) via PULSE.V_PLN_AUTO_SALE_AJAY",
    note="AUTO SALE LIVE (AJAY): the approved DFS auto sale plan - each month shows the run approved for it on Auto Sale Saved (a "
         "month nobody approved is absent), store x maj-cat x month, with DFS's own columns and names. Amounts add up; ASP and GM% "
         "are recalculated from their parts on every total; PSF, ACH%, GR%, factors and days show the average. Columns such as "
         "BGT_SALE_V / TTL_MONTH_SALE_V are in lakhs, as in DFS. MTD / L7 / L30 are the current actuals, repeated by DFS on every "
         "plan month - filter one month before adding them up.",
    extra=[_MONTH_LV] + [(k, k, k, None) for k in ['RUN_ID', 'STAT', 'ALGO_SSN', 'REF_USED', 'NEW_REF', 'REV_STS', 'OP_DATE', 'APPROVED_BY']],
    sort_as={"MONTH_YEAR": "TRY_TO_DATE({c}, 'MON-YYYY')"},
    meas=[R("ASP", "ASP", "BGT_V", "BGT_Q", x100=False),
          S("DISP_FIX", "DISP_FIX", "DISP_FIX", "d"),
          S("DISP_QTY", "DISP_QTY", "DISP_QTY"),
          S("BGT_Q", "BGT_Q", "BGT_Q"),
          S("BGT_V", "BGT_V", "BGT_V", "v"),
          S("BGT_PD", "BGT_PD", "BGT_PD", "d"),
          S("MTD_Q", "MTD_Q", "MTD_Q"),
          S("MTD_V", "MTD_V", "MTD_V", "v"),
          S("L7_REV_PD", "L7_REV_PD", "L7_REV_PD", "d"),
          S("L30_REV_PD", "L30_REV_PD", "L30_REV_PD", "d"),
          S("MTD_REV_PD", "MTD_REV_PD", "MTD_REV_PD", "d"),
          S("REF_LW", "REF_LW", "REF_LW", "d"),
          S("REF_BGT", "REF_BGT", "REF_BGT", "d"),
          S("REF_ALGO", "REF_ALGO", "REF_ALGO", "d"),
          S("REF_STR", "REF_STR", "REF_STR", "d"),
          AV("GR_PCT", "GR_PCT", "GR_PCT"),
          S("AUTO_PD", "AUTO_PD", "AUTO_PD", "d"),
          S("AUTO_Q", "AUTO_Q", "AUTO_Q"),
          S("AUTO_V", "AUTO_V", "AUTO_V", "v"),
          AV("RXL_L", "RXL_L", "RXL_L"),
          AV("STORE_AUTO_L", "STORE_AUTO_L", "STORE_AUTO_L"),
          S("FINAL_V", "FINAL_V", "FINAL_V", "v"),
          S("FINAL_Q", "FINAL_Q", "FINAL_Q"),
          S("L7_Q", "L7_Q", "L7_Q"),
          S("L7_V", "L7_V", "L7_V", "v"),
          S("L7_GM_V", "L7_GM_V", "L7_GM_V", "v"),
          R("L7_GM_PCT", "L7_GM_PCT", "L7_GM_V", "L7_V", x100=False),
          S("MTD_GM_V", "MTD_GM_V", "MTD_GM_V", "v"),
          R("MTD_GM_PCT", "MTD_GM_PCT", "MTD_GM_V", "MTD_V", x100=False),
          S("L30_Q", "L30_Q", "L30_Q"),
          S("L30_V", "L30_V", "L30_V", "v"),
          S("L30_GM_V", "L30_GM_V", "L30_GM_V", "v"),
          R("L30_GM_PCT", "L30_GM_PCT", "L30_GM_V", "L30_V", x100=False),
          S("AUTO_GM_V", "AUTO_GM_V", "AUTO_GM_V", "v"),
          AV("APF", "APF", "APF"),
          AV("FINAL_DENSITY", "FINAL_DENSITY", "FINAL_DENSITY"),
          S("STK_0001_Q", "STK_0001_Q", "STK_0001_Q"),
          S("INT_FIX", "INT_FIX", "INT_FIX", "d"),
          S("AREA", "AREA", "AREA", "d"),
          S("L7_AVG_V_PD", "L7_AVG_V_PD", "L7_AVG_V_PD", "v"),
          S("L7_AVG_Q_PD", "L7_AVG_Q_PD", "L7_AVG_Q_PD", "d"),
          AV("L7_SALE_PSF", "L7_SALE_PSF", "L7_SALE_PSF"),
          AV("L7_ACH_PCT", "L7_ACH_PCT", "L7_ACH_PCT"),
          S("L7_AUTO_FIX", "L7_AUTO_FIX", "L7_AUTO_FIX", "d"),
          S("MTD_AVG_V_PD", "MTD_AVG_V_PD", "MTD_AVG_V_PD", "v"),
          S("MTD_AVG_Q_PD", "MTD_AVG_Q_PD", "MTD_AVG_Q_PD", "d"),
          AV("MTD_SALE_PSF", "MTD_SALE_PSF", "MTD_SALE_PSF"),
          AV("MTD_ACH_PCT", "MTD_ACH_PCT", "MTD_ACH_PCT"),
          S("MTD_AUTO_FIX", "MTD_AUTO_FIX", "MTD_AUTO_FIX", "d"),
          S("L30_AVG_V_PD", "L30_AVG_V_PD", "L30_AVG_V_PD", "v"),
          S("L30_AVG_Q_PD", "L30_AVG_Q_PD", "L30_AVG_Q_PD", "d"),
          AV("L30_SALE_PSF", "L30_SALE_PSF", "L30_SALE_PSF"),
          AV("L30_ACH_PCT", "L30_ACH_PCT", "L30_ACH_PCT"),
          S("L30_AUTO_FIX", "L30_AUTO_FIX", "L30_AUTO_FIX", "d"),
          AV("MTD_DAYS", "MTD_DAYS", "MTD_DAYS"),
          AV("L7_DAYS", "L7_DAYS", "L7_DAYS"),
          AV("REM_DAYS", "REM_DAYS", "REM_DAYS"),
          AV("MNTH_DAYS", "MNTH_DAYS", "MNTH_DAYS"),
          S("BGT_SALE_V", "BGT_SALE_V", "BGT_SALE_V", "d"),
          S("BGT_SALE_Q", "BGT_SALE_Q", "BGT_SALE_Q"),
          S("BGT_SALE_V_PD", "BGT_SALE_V_PD", "BGT_SALE_V_PD", "d"),
          S("BGT_SALE_Q_PD", "BGT_SALE_Q_PD", "BGT_SALE_Q_PD", "d"),
          AV("LW_VS_REM", "LW_VS_REM", "LW_VS_REM"),
          S("LW_GR_SALE_Q", "LW_GR_SALE_Q", "LW_GR_SALE_Q", "d"),
          AV("BGT_FACTOR", "BGT_FACTOR", "BGT_FACTOR"),
          S("BGT_SALES_Q", "BGT_SALES_Q", "BGT_SALES_Q", "d"),
          S("REM_BGT_SALE_Q", "REM_BGT_SALE_Q", "REM_BGT_SALE_Q", "d"),
          S("REM_BGT_SALE_Q_CAP", "REM_BGT_SALE_Q_CAP", "REM_BGT_SALE_Q_CAP", "d"),
          S("REM_BGT_SALE_V", "REM_BGT_SALE_V", "REM_BGT_SALE_V", "d"),
          S("UPC_REM_BGT_Q", "UPC_REM_BGT_Q", "UPC_REM_BGT_Q", "d"),
          S("UPC_REM_BGT_V", "UPC_REM_BGT_V", "UPC_REM_BGT_V", "d"),
          S("FINAL_REM_AVG_Q", "FINAL_REM_AVG_Q", "FINAL_REM_AVG_Q", "d"),
          S("FINAL_REM_AVG_V", "FINAL_REM_AVG_V", "FINAL_REM_AVG_V", "d"),
          S("FINAL_MONTH_AVG_Q", "FINAL_MONTH_AVG_Q", "FINAL_MONTH_AVG_Q", "d"),
          S("FINAL_MONTH_AVG_V", "FINAL_MONTH_AVG_V", "FINAL_MONTH_AVG_V", "d"),
          S("TTL_REM_SALE_Q", "TTL_REM_SALE_Q", "TTL_REM_SALE_Q"),
          S("TTL_REM_SALE_V", "TTL_REM_SALE_V", "TTL_REM_SALE_V", "d"),
          S("TTL_MONTH_SALE_Q", "TTL_MONTH_SALE_Q", "TTL_MONTH_SALE_Q"),
          S("TTL_MONTH_SALE_V", "TTL_MONTH_SALE_V", "TTL_MONTH_SALE_V", "d"),
          AV("BTM_UP_RXL", "BTM_UP_RXL", "BTM_UP_RXL"),
          S("SALE_V_RXL_CAP", "SALE_V_RXL_CAP", "SALE_V_RXL_CAP", "d"),
          S("SALE_Q_RXL_CAP", "SALE_Q_RXL_CAP", "SALE_Q_RXL_CAP"),
          AV("L7_ST_PSF", "L7_ST_PSF", "L7_ST_PSF"),
          AV("MTD_ST_PSF", "MTD_ST_PSF", "MTD_ST_PSF"),
          AV("L30_ST_PSF", "L30_ST_PSF", "L30_ST_PSF"),
          S("MTD_AREA", "MTD_AREA", "MTD_AREA", "d"),
          S("L30_AREA", "L30_AREA", "L30_AREA", "d"),
          S("AUTO_SALE_Q_PD", "AUTO_SALE_Q_PD", "AUTO_SALE_Q_PD", "d"),
          S("AUTO_SALE_V_PD", "AUTO_SALE_V_PD", "AUTO_SALE_V_PD", "d"),
          AV("BGT_GR_PCT", "BGT_GR_PCT", "BGT_GR_PCT"),
          AV("FINAL_GR_PCT", "FINAL_GR_PCT", "FINAL_GR_PCT"),
          S("ALGO_SALES_Q", "ALGO_SALES_Q", "ALGO_SALES_Q"),
          S("BGT_DISP_CL", "BGT_DISP_CL", "BGT_DISP_CL"),
          AV("CM1_DAYS", "CM1_DAYS", "CM1_DAYS"),
          AV("CM2_DAYS", "CM2_DAYS", "CM2_DAYS"),
          S("COVER_SALE_QTY", "COVER_SALE_QTY", "COVER_SALE_QTY"),
          S("MBQ", "MBQ", "MBQ"),
          S("OP_STOCK", "OP_STOCK", "OP_STOCK"),
          S("NT_ACT_QTY", "NT_ACT_QTY", "NT_ACT_QTY"),
          S("NET_BGT_CF", "NET_BGT_CF", "NET_BGT_CF"),
          S("CM_SALE", "CM_SALE", "CM_SALE"),
          S("CM1_SALE", "CM1_SALE", "CM1_SALE"),
          S("CM2_SALE", "CM2_SALE", "CM2_SALE"),
          S("TRF_IN_QTY", "TRF_IN_QTY", "TRF_IN_QTY"),
          S("DC_MBQ", "DC_MBQ", "DC_MBQ"),
          S("BGT_CL_STOCK", "BGT_CL_STOCK", "BGT_CL_STOCK"),
          S("BGT_NT_ACT", "BGT_NT_ACT", "BGT_NT_ACT"),
          S("NET_CL_STOCK", "NET_CL_STOCK", "NET_CL_STOCK"),
          S("EXCESS", "EXCESS", "EXCESS"),
          S("SHORT", "SHORT", "SHORT"),
          S("REM_BGT_V_TTL", "REM_BGT_V_TTL", "REM_BGT_V_TTL", "d"),
          S("REM_BGT_Q_TTL", "REM_BGT_Q_TTL", "REM_BGT_Q_TTL"),
          S("REM_BGT_V_PD", "REM_BGT_V_PD", "REM_BGT_V_PD", "d"),
          S("REM_BGT_Q_PD", "REM_BGT_Q_PD", "REM_BGT_Q_PD", "d"),
          S("L7_AUTO_QTY", "L7_AUTO_QTY", "L7_AUTO_QTY"),
          S("L7_AUTO_VAL", "L7_AUTO_VAL", "L7_AUTO_VAL", "v"),
          S("MTD_AUTO_QTY", "MTD_AUTO_QTY", "MTD_AUTO_QTY"),
          S("MTD_AUTO_VAL", "MTD_AUTO_VAL", "MTD_AUTO_VAL", "v"),
          S("L30_AUTO_QTY", "L30_AUTO_QTY", "L30_AUTO_QTY"),
          S("L30_AUTO_VAL", "L30_AUTO_VAL", "L30_AUTO_VAL", "v")],
    tile=("FINAL_V", "FINAL_V (all months)"))
REPORTS["pln-auto-ajay"] = ("auto-ajay", "AUTO SALE LIVE (AJAY)", "report_detail", "detail", list(_AJ_DIMS),
                            ["BGT_Q", "BGT_V", "AUTO_Q", "AUTO_V", "FINAL_Q", "FINAL_V", "MTD_Q", "MTD_V", "TTL_MONTH_SALE_Q",
                             "ASP", "MTD_GM_PCT", "STK_0001_Q", "REF_USED"][:-1])


# ── AUTO SALE PLAN · AUTO SALE (AJAY) GRID LIVE + GEN-ART COLOUR LIVE (7-Dec-2026, user: "auto sale ajay you have done on
# store majcat i want grid and genric article clr as well", "live data only"): the DFS LIVE views (approved run only) as they
# are. Grid = AKS_GOLD.VW_AUTO_SALE_AJAY_GRID_LIVE via PULSE.V_PLN_AUTO_SALE_AJAY_GRID (one approved run per GRID_LEVEL x
# month; each level is a full split of the plan -> GRID_LEVEL is a PICK, one level at a time). Gen-art colour =
# AKS_GOLD.VW_AUTO_GENCLR_LIVE via PULSE.V_PLN_AUTO_GENCLR (+ MONTH_DATE). DDL deploy/pln_auto_sale_ajay_grid_genclr.sql.
_AJG_DIMS = ["GRID_LEVEL", "MONTH", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "GRID_VALUE"]
VIEWS["auto-ajay-grid"] = dict(
    view=f"{SCH}.V_PLN_AUTO_SALE_AJAY_GRID", month=False, asof="APPROVED_AT", grain=["ST_CD", "MAJ_CAT", "GRID_VALUE", "MONTH_DATE"],
    src="DFS › Akash sir module › Planning › Auto Sale Plan (Ajay) grid levels Live (AKS_GOLD.VW_AUTO_SALE_AJAY_GRID_LIVE) via PULSE.V_PLN_AUTO_SALE_AJAY_GRID",
    note="AUTO SALE (AJAY) GRID LIVE: the approved DFS auto sale plan split by grid (SEG = range segment, FIT, SZ, CLR, VND, WVE = weave, "
         "YRN = yarn), one approved run per grid level x month, store x maj-cat x grid value x month, DFS's own columns and names. "
         "Pick ONE grid level (each level is a full split of the plan - adding levels would count it again). Amounts add up; ASP "
         "and GM% are recalculated from their parts on every total; PSF, ACH%, GR%, factors and days show the average. Columns "
         "such as BGT_SALE_V / TTL_MONTH_SALE_V are in lakhs, as in DFS. MTD / L7 / L30 are the current actuals, repeated on every plan month.",
    extra=[("GRID_LEVEL", "GRID_LEVEL", "GRID_LEVEL", None), _MONTH_LV, ("GRID_VALUE", "GRID_VALUE", "GRID_VALUE", None)]
          + [(k, k, k, None) for k in ["RUN_ID", "STAT", "ALGO_SSN", "REF_USED", "NEW_REF", "REV_STS", "OP_DATE", "APPROVED_BY"]],
    pick={"key": "GRID_LEVEL", "col": "GRID_LEVEL", "label": "GRID_LEVEL", "default": "SEG",
          "options": [{"value": k, "label": k} for k in ("SEG", "FIT", "SZ", "CLR", "VND", "WVE", "YRN")]},
    meas=[R("ASP", "ASP", "BGT_V", "BGT_Q", x100=False),
          S("DISP_FIX", "DISP_FIX", "DISP_FIX", "d"),
          S("DISP_QTY", "DISP_QTY", "DISP_QTY"),
          S("BGT_Q", "BGT_Q", "BGT_Q"),
          S("BGT_V", "BGT_V", "BGT_V", "v"),
          S("BGT_PD", "BGT_PD", "BGT_PD", "d"),
          S("MTD_Q", "MTD_Q", "MTD_Q"),
          S("MTD_V", "MTD_V", "MTD_V", "v"),
          S("L7_REV_PD", "L7_REV_PD", "L7_REV_PD", "d"),
          S("L30_REV_PD", "L30_REV_PD", "L30_REV_PD", "d"),
          S("MTD_REV_PD", "MTD_REV_PD", "MTD_REV_PD", "d"),
          S("REF_LW", "REF_LW", "REF_LW", "d"),
          S("REF_BGT", "REF_BGT", "REF_BGT", "d"),
          S("REF_ALGO", "REF_ALGO", "REF_ALGO", "d"),
          S("REF_STR", "REF_STR", "REF_STR", "d"),
          AV("GR_PCT", "GR_PCT", "GR_PCT"),
          S("AUTO_PD", "AUTO_PD", "AUTO_PD", "d"),
          S("AUTO_Q", "AUTO_Q", "AUTO_Q"),
          S("AUTO_V", "AUTO_V", "AUTO_V", "v"),
          AV("RXL_L", "RXL_L", "RXL_L"),
          AV("STORE_AUTO_L", "STORE_AUTO_L", "STORE_AUTO_L"),
          S("FINAL_V", "FINAL_V", "FINAL_V", "v"),
          S("FINAL_Q", "FINAL_Q", "FINAL_Q"),
          S("L7_Q", "L7_Q", "L7_Q"),
          S("L7_V", "L7_V", "L7_V", "v"),
          S("L7_GM_V", "L7_GM_V", "L7_GM_V", "v"),
          R("L7_GM_PCT", "L7_GM_PCT", "L7_GM_V", "L7_V", x100=False),
          S("MTD_GM_V", "MTD_GM_V", "MTD_GM_V", "v"),
          R("MTD_GM_PCT", "MTD_GM_PCT", "MTD_GM_V", "MTD_V", x100=False),
          S("L30_Q", "L30_Q", "L30_Q"),
          S("L30_V", "L30_V", "L30_V", "v"),
          S("L30_GM_V", "L30_GM_V", "L30_GM_V", "v"),
          R("L30_GM_PCT", "L30_GM_PCT", "L30_GM_V", "L30_V", x100=False),
          S("AUTO_GM_V", "AUTO_GM_V", "AUTO_GM_V", "v"),
          AV("APF", "APF", "APF"),
          AV("FINAL_DENSITY", "FINAL_DENSITY", "FINAL_DENSITY"),
          S("STK_0001_Q", "STK_0001_Q", "STK_0001_Q"),
          S("INT_FIX", "INT_FIX", "INT_FIX", "d"),
          S("AREA", "AREA", "AREA", "d"),
          S("L7_AVG_V_PD", "L7_AVG_V_PD", "L7_AVG_V_PD", "v"),
          S("L7_AVG_Q_PD", "L7_AVG_Q_PD", "L7_AVG_Q_PD", "d"),
          AV("L7_SALE_PSF", "L7_SALE_PSF", "L7_SALE_PSF"),
          AV("L7_ACH_PCT", "L7_ACH_PCT", "L7_ACH_PCT"),
          S("L7_AUTO_FIX", "L7_AUTO_FIX", "L7_AUTO_FIX", "d"),
          S("MTD_AVG_V_PD", "MTD_AVG_V_PD", "MTD_AVG_V_PD", "v"),
          S("MTD_AVG_Q_PD", "MTD_AVG_Q_PD", "MTD_AVG_Q_PD", "d"),
          AV("MTD_SALE_PSF", "MTD_SALE_PSF", "MTD_SALE_PSF"),
          AV("MTD_ACH_PCT", "MTD_ACH_PCT", "MTD_ACH_PCT"),
          S("MTD_AUTO_FIX", "MTD_AUTO_FIX", "MTD_AUTO_FIX", "d"),
          S("L30_AVG_V_PD", "L30_AVG_V_PD", "L30_AVG_V_PD", "v"),
          S("L30_AVG_Q_PD", "L30_AVG_Q_PD", "L30_AVG_Q_PD", "d"),
          AV("L30_SALE_PSF", "L30_SALE_PSF", "L30_SALE_PSF"),
          AV("L30_ACH_PCT", "L30_ACH_PCT", "L30_ACH_PCT"),
          S("L30_AUTO_FIX", "L30_AUTO_FIX", "L30_AUTO_FIX", "d"),
          AV("MTD_DAYS", "MTD_DAYS", "MTD_DAYS"),
          AV("L7_DAYS", "L7_DAYS", "L7_DAYS"),
          AV("REM_DAYS", "REM_DAYS", "REM_DAYS"),
          AV("MNTH_DAYS", "MNTH_DAYS", "MNTH_DAYS"),
          S("BGT_SALE_V", "BGT_SALE_V", "BGT_SALE_V", "d"),
          S("BGT_SALE_Q", "BGT_SALE_Q", "BGT_SALE_Q"),
          S("BGT_SALE_V_PD", "BGT_SALE_V_PD", "BGT_SALE_V_PD", "d"),
          S("BGT_SALE_Q_PD", "BGT_SALE_Q_PD", "BGT_SALE_Q_PD", "d"),
          AV("LW_VS_REM", "LW_VS_REM", "LW_VS_REM"),
          S("LW_GR_SALE_Q", "LW_GR_SALE_Q", "LW_GR_SALE_Q", "d"),
          AV("BGT_FACTOR", "BGT_FACTOR", "BGT_FACTOR"),
          S("BGT_SALES_Q", "BGT_SALES_Q", "BGT_SALES_Q", "d"),
          S("REM_BGT_SALE_Q", "REM_BGT_SALE_Q", "REM_BGT_SALE_Q", "d"),
          S("REM_BGT_SALE_Q_CAP", "REM_BGT_SALE_Q_CAP", "REM_BGT_SALE_Q_CAP", "d"),
          S("REM_BGT_SALE_V", "REM_BGT_SALE_V", "REM_BGT_SALE_V", "d"),
          S("UPC_REM_BGT_Q", "UPC_REM_BGT_Q", "UPC_REM_BGT_Q", "d"),
          S("UPC_REM_BGT_V", "UPC_REM_BGT_V", "UPC_REM_BGT_V", "d"),
          S("FINAL_REM_AVG_Q", "FINAL_REM_AVG_Q", "FINAL_REM_AVG_Q", "d"),
          S("FINAL_REM_AVG_V", "FINAL_REM_AVG_V", "FINAL_REM_AVG_V", "d"),
          S("FINAL_MONTH_AVG_Q", "FINAL_MONTH_AVG_Q", "FINAL_MONTH_AVG_Q", "d"),
          S("FINAL_MONTH_AVG_V", "FINAL_MONTH_AVG_V", "FINAL_MONTH_AVG_V", "d"),
          S("TTL_REM_SALE_Q", "TTL_REM_SALE_Q", "TTL_REM_SALE_Q"),
          S("TTL_REM_SALE_V", "TTL_REM_SALE_V", "TTL_REM_SALE_V", "d"),
          S("TTL_MONTH_SALE_Q", "TTL_MONTH_SALE_Q", "TTL_MONTH_SALE_Q"),
          S("TTL_MONTH_SALE_V", "TTL_MONTH_SALE_V", "TTL_MONTH_SALE_V", "d"),
          AV("BTM_UP_RXL", "BTM_UP_RXL", "BTM_UP_RXL"),
          S("SALE_V_RXL_CAP", "SALE_V_RXL_CAP", "SALE_V_RXL_CAP", "d"),
          S("SALE_Q_RXL_CAP", "SALE_Q_RXL_CAP", "SALE_Q_RXL_CAP"),
          AV("L7_ST_PSF", "L7_ST_PSF", "L7_ST_PSF"),
          AV("MTD_ST_PSF", "MTD_ST_PSF", "MTD_ST_PSF"),
          AV("L30_ST_PSF", "L30_ST_PSF", "L30_ST_PSF"),
          S("MTD_AREA", "MTD_AREA", "MTD_AREA", "d"),
          S("L30_AREA", "L30_AREA", "L30_AREA", "d"),
          S("AUTO_SALE_Q_PD", "AUTO_SALE_Q_PD", "AUTO_SALE_Q_PD", "d"),
          S("AUTO_SALE_V_PD", "AUTO_SALE_V_PD", "AUTO_SALE_V_PD", "d"),
          AV("BGT_GR_PCT", "BGT_GR_PCT", "BGT_GR_PCT"),
          AV("FINAL_GR_PCT", "FINAL_GR_PCT", "FINAL_GR_PCT"),
          S("ALGO_SALES_Q", "ALGO_SALES_Q", "ALGO_SALES_Q"),
          S("REM_BGT_V_TTL", "REM_BGT_V_TTL", "REM_BGT_V_TTL", "d"),
          S("REM_BGT_Q_TTL", "REM_BGT_Q_TTL", "REM_BGT_Q_TTL"),
          S("REM_BGT_V_PD", "REM_BGT_V_PD", "REM_BGT_V_PD", "d"),
          S("REM_BGT_Q_PD", "REM_BGT_Q_PD", "REM_BGT_Q_PD", "d"),
          AV("TIE_FACTOR", "TIE_FACTOR", "TIE_FACTOR"),
          S("BGT_DISP_CL", "BGT_DISP_CL", "BGT_DISP_CL"),
          AV("CM1_DAYS", "CM1_DAYS", "CM1_DAYS"),
          AV("CM2_DAYS", "CM2_DAYS", "CM2_DAYS"),
          S("COVER_SALE_QTY", "COVER_SALE_QTY", "COVER_SALE_QTY"),
          S("MBQ", "MBQ", "MBQ"),
          S("OP_STOCK", "OP_STOCK", "OP_STOCK"),
          S("NT_ACT_QTY", "NT_ACT_QTY", "NT_ACT_QTY"),
          S("NET_BGT_CF", "NET_BGT_CF", "NET_BGT_CF"),
          S("CM_SALE", "CM_SALE", "CM_SALE"),
          S("CM1_SALE", "CM1_SALE", "CM1_SALE"),
          S("CM2_SALE", "CM2_SALE", "CM2_SALE"),
          S("TRF_IN_QTY", "TRF_IN_QTY", "TRF_IN_QTY"),
          S("DC_MBQ", "DC_MBQ", "DC_MBQ"),
          S("BGT_CL_STOCK", "BGT_CL_STOCK", "BGT_CL_STOCK"),
          S("BGT_NT_ACT", "BGT_NT_ACT", "BGT_NT_ACT"),
          S("NET_CL_STOCK", "NET_CL_STOCK", "NET_CL_STOCK"),
          S("EXCESS", "EXCESS", "EXCESS"),
          S("SHORT", "SHORT", "SHORT")],
    tile=("FINAL_V", "FINAL_V (all months)"))
REPORTS["pln-auto-ajay-grid"] = ("auto-ajay-grid", "AUTO SALE LIVE (AJAY) · GRID", "report_detail", "detail", list(_AJG_DIMS),
                                 ["BGT_Q", "BGT_V", "AUTO_Q", "AUTO_V", "FINAL_Q", "FINAL_V", "MTD_Q", "MTD_V", "TTL_MONTH_SALE_Q",
                                  "ASP", "MTD_GM_PCT", "STK_0001_Q"])
_AGC_DIMS = ["MONTH", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "GEN_ART", "CLR"]
VIEWS["auto-genclr"] = dict(
    view=f"{SCH}.V_PLN_AUTO_GENCLR", month=False, asof="APPROVED_AT", grain=["ST_CD", "GEN_ART_NUMBER", "CLR", "MONTH_DATE"],
    src="DFS › Akash sir module › Auto Sale Plan › Gen-Art Colour › Live (AKS_GOLD.VW_AUTO_GENCLR_LIVE) via PULSE.V_PLN_AUTO_GENCLR",
    note="AUTO SALE GEN-ART COLOUR LIVE: the approved DFS gen-art x colour auto sale plan - each month from the run approved for it "
         "(a month nobody approved is absent), store x gen-article x colour x month, DFS's own columns and names. AUTO_SALE_QTY = "
         "the plan. BGT_V, MAJ_DISP_QTY, APF, AVG_DEN, ACC_DEN and BGT_V_PREV are the store x maj-cat figure repeated by DFS on "
         "every article row, so they show the average, not a sum; GM% is recalculated from GM_V / SALE_V; PSF, ACH%, rates and "
         "days show the average. LW / MTD / L30 / LM = actual sale of the last week / month to date / last 30 days / last month.",
    extra=[_MONTH_LV, ("MC", "MC", "MC_CODE", None), ("GEN_ART", "GEN_ART_NUMBER", "GEN_ART_NUMBER", "GEN_ART_DESC"),
           ("CLR", "CLR", "CLR", None), ("MRP", "MRP", "MRP", None), ("RNG_SEG", "RNG_SEG", "RNG_SEG", None),
           ("MVGR", "MVGR", "MVGR", None), ("VND", "M_VND_CD", "M_VND_CD", "M_VND_NM")]
          + [(k, k, k, None) for k in ["RUN_ID", "RUN_DATE", "STAT", "REV_STS", "GROWTH_SRC", "OP_DATE", "APPROVED_BY"]],
    meas=[AV("STORE_AGE", "STORE_AGE", "STORE_AGE"),
          AV("MTD_DAYS", "MTD_DAYS", "MTD_DAYS"),
          AV("LW_DAYS", "LW_DAYS", "LW_DAYS"),
          AV("MNTH_DAYS", "MNTH_DAYS", "MNTH_DAYS"),
          AV("APF", "APF", "APF"),
          AV("AVG_DEN", "AVG_DEN", "AVG_DEN"),
          AV("PER_PC_AREA", "PER_PC_AREA", "PER_PC_AREA"),
          S("LISTED_FLAG", "LISTED_FLAG", "LISTED_FLAG"),
          AV("BGT_V", "BGT_V", "BGT_V"),
          AV("BGT_INDEX", "BGT_INDEX", "BGT_INDEX"),
          AV("BASE_RATE", "BASE_RATE", "BASE_RATE"),
          AV("AVG_RATE", "AVG_RATE", "AVG_RATE"),
          AV("FINAL_RATE", "FINAL_RATE", "FINAL_RATE"),
          S("AUTO_SALE_QTY", "AUTO_SALE_QTY", "AUTO_SALE_QTY"),
          S("AUTO_SALE_REM_QTY", "AUTO_SALE_REM_QTY", "AUTO_SALE_REM_QTY"),
          S("DISP_QTY", "DISP_QTY", "DISP_QTY"),
          AV("MAJ_DISP_QTY", "MAJ_DISP_QTY", "MAJ_DISP_QTY"),
          S("STK_0001_V", "STK_0001_V", "STK_0001_V", "v"),
          S("LW_SALE_V", "LW_SALE_V", "LW_SALE_V", "v"),
          S("LW_SALE_Q", "LW_SALE_Q", "LW_SALE_Q"),
          S("LW_GM_V", "LW_GM_V", "LW_GM_V", "v"),
          S("LW_PD_V", "LW_PD_V", "LW_PD_V", "v"),
          S("LW_PD_Q", "LW_PD_Q", "LW_PD_Q", "d"),
          S("LW_REV_Q", "LW_REV_Q", "LW_REV_Q", "d"),
          R("LW_GM_PCT", "LW_GM_PCT", "LW_GM_V", "LW_SALE_V", x100=False),
          S("LW_FIX", "LW_FIX", "LW_FIX", "d"),
          S("LW_AREA", "LW_AREA", "LW_AREA", "d"),
          AV("LW_PSF", "LW_PSF", "LW_PSF"),
          AV("LW_ST_PSF", "LW_ST_PSF", "LW_ST_PSF"),
          AV("LW_ACH_PCT", "LW_ACH_PCT", "LW_ACH_PCT"),
          S("LW_AUTO_FIX", "LW_AUTO_FIX", "LW_AUTO_FIX", "d"),
          S("MTD_SALE_V", "MTD_SALE_V", "MTD_SALE_V", "v"),
          S("MTD_SALE_Q", "MTD_SALE_Q", "MTD_SALE_Q"),
          S("MTD_GM_V", "MTD_GM_V", "MTD_GM_V", "v"),
          S("MTD_PD_V", "MTD_PD_V", "MTD_PD_V", "v"),
          S("MTD_PD_Q", "MTD_PD_Q", "MTD_PD_Q", "d"),
          S("MTD_REV_Q", "MTD_REV_Q", "MTD_REV_Q", "d"),
          R("MTD_GM_PCT", "MTD_GM_PCT", "MTD_GM_V", "MTD_SALE_V", x100=False),
          S("MTD_FIX", "MTD_FIX", "MTD_FIX", "d"),
          S("MTD_AREA", "MTD_AREA", "MTD_AREA", "d"),
          AV("MTD_PSF", "MTD_PSF", "MTD_PSF"),
          AV("MTD_ST_PSF", "MTD_ST_PSF", "MTD_ST_PSF"),
          AV("MTD_ACH_PCT", "MTD_ACH_PCT", "MTD_ACH_PCT"),
          S("MTD_AUTO_FIX", "MTD_AUTO_FIX", "MTD_AUTO_FIX", "d"),
          S("L30_SALE_V", "L30_SALE_V", "L30_SALE_V", "v"),
          S("L30_SALE_Q", "L30_SALE_Q", "L30_SALE_Q"),
          S("L30_GM_V", "L30_GM_V", "L30_GM_V", "v"),
          S("L30_PD_V", "L30_PD_V", "L30_PD_V", "v"),
          S("L30_PD_Q", "L30_PD_Q", "L30_PD_Q", "d"),
          S("L30_REV_Q", "L30_REV_Q", "L30_REV_Q", "d"),
          R("L30_GM_PCT", "L30_GM_PCT", "L30_GM_V", "L30_SALE_V", x100=False),
          S("L30_FIX", "L30_FIX", "L30_FIX", "d"),
          S("L30_AREA", "L30_AREA", "L30_AREA", "d"),
          AV("L30_PSF", "L30_PSF", "L30_PSF"),
          AV("L30_ST_PSF", "L30_ST_PSF", "L30_ST_PSF"),
          AV("L30_ACH_PCT", "L30_ACH_PCT", "L30_ACH_PCT"),
          S("L30_AUTO_FIX", "L30_AUTO_FIX", "L30_AUTO_FIX", "d"),
          S("LM_SALE_V", "LM_SALE_V", "LM_SALE_V", "v"),
          S("LM_SALE_Q", "LM_SALE_Q", "LM_SALE_Q"),
          S("LM_GM_V", "LM_GM_V", "LM_GM_V", "v"),
          S("LM_PD_V", "LM_PD_V", "LM_PD_V", "v"),
          S("LM_PD_Q", "LM_PD_Q", "LM_PD_Q", "d"),
          S("LM_REV_Q", "LM_REV_Q", "LM_REV_Q", "d"),
          R("LM_GM_PCT", "LM_GM_PCT", "LM_GM_V", "LM_SALE_V", x100=False),
          S("LM_FIX", "LM_FIX", "LM_FIX", "d"),
          S("LM_AREA", "LM_AREA", "LM_AREA", "d"),
          AV("LM_PSF", "LM_PSF", "LM_PSF"),
          AV("LM_ST_PSF", "LM_ST_PSF", "LM_ST_PSF"),
          AV("LM_ACH_PCT", "LM_ACH_PCT", "LM_ACH_PCT"),
          S("LM_AUTO_FIX", "LM_AUTO_FIX", "LM_AUTO_FIX", "d"),
          AV("LW_VS_REM", "LW_VS_REM", "LW_VS_REM"),
          S("STORE_STK_QTY", "STORE_STK_QTY", "STORE_STK_QTY"),
          S("STK_0001_Q", "STK_0001_Q", "STK_0001_Q"),
          S("STK_0002_Q", "STK_0002_Q", "STK_0002_Q"),
          S("STK_0004_Q", "STK_0004_Q", "STK_0004_Q"),
          S("STK_0005_Q", "STK_0005_Q", "STK_0005_Q"),
          S("STK_0006_Q", "STK_0006_Q", "STK_0006_Q"),
          S("STK_0008_Q", "STK_0008_Q", "STK_0008_Q"),
          S("STK_0009_Q", "STK_0009_Q", "STK_0009_Q"),
          S("STK_INT_Q", "STK_INT_Q", "STK_INT_Q"),
          S("STK_PRD_DH24_Q", "STK_PRD_DH24_Q", "STK_PRD_DH24_Q"),
          S("STK_PRD_DH26_Q", "STK_PRD_DH26_Q", "STK_PRD_DH26_Q"),
          S("STK_PRD_DW01_Q", "STK_PRD_DW01_Q", "STK_PRD_DW01_Q"),
          S("STK_STO_Q", "STK_STO_Q", "STK_STO_Q"),
          AV("REM_DAYS", "REM_DAYS", "REM_DAYS"),
          AV("ACC_DEN", "ACC_DEN", "ACC_DEN"),
          AV("ACC_PCT", "ACC_PCT", "ACC_PCT"),
          AV("SSN_FLOOR", "SSN_FLOOR", "SSN_FLOOR"),
          AV("PREV_AVG_RATE", "PREV_AVG_RATE", "PREV_AVG_RATE"),
          AV("BGT_V_PREV", "BGT_V_PREV", "BGT_V_PREV"),
          S("OP_STK_Q", "OP_STK_Q", "OP_STK_Q"),
          S("BGT_DISP_CL", "BGT_DISP_CL", "BGT_DISP_CL"),
          AV("CM1_DAYS", "CM1_DAYS", "CM1_DAYS"),
          AV("CM2_DAYS", "CM2_DAYS", "CM2_DAYS"),
          S("COVER_SALE_QTY", "COVER_SALE_QTY", "COVER_SALE_QTY"),
          S("MBQ", "MBQ", "MBQ"),
          S("OP_STOCK", "OP_STOCK", "OP_STOCK"),
          S("NT_ACT_QTY", "NT_ACT_QTY", "NT_ACT_QTY"),
          S("NET_BGT_CF", "NET_BGT_CF", "NET_BGT_CF"),
          S("CM_SALE", "CM_SALE", "CM_SALE"),
          S("CM1_SALE", "CM1_SALE", "CM1_SALE"),
          S("CM2_SALE", "CM2_SALE", "CM2_SALE"),
          S("TRF_IN_QTY", "TRF_IN_QTY", "TRF_IN_QTY"),
          S("DC_MBQ", "DC_MBQ", "DC_MBQ"),
          S("BGT_CL_STOCK", "BGT_CL_STOCK", "BGT_CL_STOCK"),
          S("BGT_NT_ACT", "BGT_NT_ACT", "BGT_NT_ACT"),
          S("NET_CL_STOCK", "NET_CL_STOCK", "NET_CL_STOCK"),
          S("EXCESS", "EXCESS", "EXCESS"),
          S("SHORT", "SHORT", "SHORT")],
    tile=("AUTO_SALE_QTY", "AUTO_SALE_QTY (all months)"))
REPORTS["pln-auto-genclr"] = ("auto-genclr", "AUTO SALE GEN-ART COLOUR LIVE", "report_detail", "detail", list(_AGC_DIMS),
                              ["AUTO_SALE_QTY", "AUTO_SALE_REM_QTY", "DISP_QTY", "BGT_V", "FINAL_RATE", "MTD_SALE_Q",
                               "MTD_SALE_V", "LW_SALE_Q", "L30_SALE_Q", "STK_0001_Q", "STORE_STK_QTY"])


# ── DFS BULK-UPLOAD MASTERS (17-Nov-2026, user: "PLANNING MASTER shows 2 only - check the bulk uploader in DFS"): every
# master the DFS "Bulk Uploads (All)" hub loads (space plan, transfer-in / purchase inputs, season, festival, algo configs,
# contribution masters ...) as a Detail report of its own columns. Specs from mis_pln_masters.json (generated from the
# tables' columns by scratch pln/gen_masters.py); views V2RETAIL.PULSE.V_PLN_M_<key> over AKS_SILVER.<table>.
def _load_masters():
    import json
    import os
    try:
        return json.load(open(os.path.join(os.path.dirname(__file__), "mis_pln_masters.json"), encoding="utf-8"))
    except (OSError, ValueError):
        return []


def _pretty(c):
    return c.replace("_", " ").strip().upper()


MASTERS = _load_masters()
for _m in MASTERS:
    _vk = "m:" + _m["key"]
    _avg = set(_m["avg"])
    VIEWS[_vk] = dict(
        view=_m["view"], month=False, asof=_m["asof"], grain=_m["text"][:12] or ["N_REC"], stores=False, products=False,
        src=f"DFS › Bulk Uploads (All) › {_m['title']} (AKS_SILVER.{_m['table']})",
        note=f"{_m['title']}: the master as uploaded in DFS (Akash sir module bulk uploader), one row per uploaded row, every "
             f"column as DFS holds it. ROWS = rows; number columns add up (rates, %, days and min / max show their average).",
        extra=[(c, _pretty(c), c, None) for c in _m["text"]],
        dims=[(c, _pretty(c)) for c in _m["text"]],
        meas=[S("N", "ROWS", "N_REC")] + [(AV if c in _avg else S)("C_" + c, _pretty(c), c, "d") for c in _m["num"]],
        tile=("N", "Rows"))
    REPORTS["pln-m-" + _m["key"]] = (_vk, _m["title"], "report_detail", "detail", _m["text"][:3],
                                     ["N"] + ["C_" + c for c in _m["num"]][:14])


def cfg_table(code):
    return f"{SCH}.PLN_X_CFG_" + code.upper().replace("-", "_")


def _levels(v):
    out = []
    if v.get("stores", True):
        out += STORE_LV
    if v.get("products", True):
        out += PROD_LV
    for e in v.get("extra", []):
        if e[0] not in [o[0] for o in out]:
            out.append(e)
    return collections.OrderedDict((k, (lab, col, lc)) for k, lab, col, lc in out)


def _ym(mid):
    return f"{MON[mid % 100 - 1]} {mid // 100}"


def _roll_months():
    """The rolling 12 months from this month: [(offset, yyyymm), ...]."""
    y, m = date.today().year, date.today().month
    out = []
    for n in range(12):
        mm = m - 1 + n
        out.append((n, (y + mm // 12) * 100 + mm % 12 + 1))
    return out


def _roll_ids(v):
    """Default columns of a rolling-12 view: each measure's 12 months then its 12-month total."""
    return [f"RM{n:02d}__{r}" for r in v.get("roll", []) for n in range(12)]


def _catalogue(v, cols, months):
    have = set(cols)
    groups = []
    ok = [m for m in v["meas"] if m[3] in ("cd", "raw") or all(re.sub(r"[^A-Z0-9_]", " ", str(a)).split()[0] in have or str(a) == "1"
                                                      for a in m[4][:2] if isinstance(a, str))]

    def item(m, f, pre):
        sql = f"COUNT(DISTINCT {f(m[4][0])})" if m[3] == "cd" else _sql(m, f)
        return {"id": pre + m[0], "label": m[1], "fmt": m[2], "sql": sql}

    if v.get("roll"):
        rm = _roll_months()
        for r in v["roll"]:
            m = next((x for x in ok if x[0] == r), None)
            if not m:
                continue
            cs = []
            for n, ym in rm:
                c = item(m, (lambda c, ym=ym: f"IFF(MONTH_ID = {ym}, {c}, NULL)"), f"RM{n:02d}__")
                c["label"] = f"{MON[ym % 100 - 1].upper()}-{str(ym // 100)[2:]} {m[1]}"
                cs.append(c)
            # 25-Nov-2026 14:05 user: "12M TOTAL PLAN QTY / 12M TOTAL PLAN VAL these columns are not required" - no total column
            groups.append({"group": f"Rolling 12 months · {m[1]}", "cols": cs})
    if v["month"]:
        tot = [item(m, lambda c: c, "T__") for m in ok if m[5]]
        if tot:
            groups.append({"group": "Total · all plan months", "cols": tot})
        for mid in months:
            groups.append({"group": f"Plan month · {_ym(mid)}",
                           "cols": [item(m, (lambda c, mid=mid: f"IFF(MONTH_ID = {mid}, {c}, NULL)"), f"L_{mid}__") for m in ok]})
    else:
        groups.append({"group": "Measures", "cols": [item(m, lambda c: c, "G__") for m in ok]})
    return {"groups": groups, "byId": {c["id"]: c for g in groups for c in g["cols"]}, "cols": list(cols)}


_VCACHE = {}
_VLOCK = threading.Lock()


def _vmeta(vk, refresh=False):
    """One read per view every 5 minutes: its columns, plan months, rows and newest approval - shared by its reports."""
    v = VIEWS[vk]
    with _VLOCK:
        c = _VCACHE.get(vk)
        if c and not refresh and time.time() - c["at"] < 300:
            return c
        name = v["view"].split(".")[-1]
        _n, cols = _read("SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'PULSE'"
                         " AND TABLE_NAME = %s ORDER BY ORDINAL_POSITION", [name])
        cols = [x for (x,) in cols]
        sel = ["COUNT(*)", (f"MAX({v['asof']})" if v.get("asof") else "NULL")]
        sel.append("ARRAY_AGG(DISTINCT MONTH_ID) WITHIN GROUP (ORDER BY MONTH_ID)" if v["month"] else "NULL")
        _n, rows = _read(f"SELECT {', '.join(sel)} FROM {v['view']}")
        n, asof, months = rows[0] if rows else (0, None, None)
        if isinstance(months, str):
            import json
            months = json.loads(months)
        months = sorted(int(m) for m in (months or []) if m is not None)
        c = {"at": time.time(), "cols": cols, "n": int(n or 0), "asof": asof, "months": months,
             "cat": _catalogue(v, cols, months)}
        _VCACHE[vk] = c
        return c


def _make(code, spec):
    vk, title, _matrix, _mode, path, dcols = spec
    v = VIEWS[vk]
    levels = _levels(v)

    def meta(refresh=False):
        c = _vmeta(vk, refresh)
        stamp = c["asof"].isoformat() if hasattr(c["asof"], "isoformat") else (str(c["asof"]) if c["asof"] else "")
        ready = {"run_id": stamp[:16].replace("T", " ") or None, "as_of": date.today().isoformat(), "status": "OK",
                 "started_at": None, "finished_at": stamp or None, "rows": c["n"], "error": None,
                 "build_id": f"{c['n']}@{stamp}@{','.join(map(str, c['months']))}"}
        notes = [v["note"], "Source: " + v["src"] + "."]
        if v.get("roll"):
            rm = _roll_months()
            notes.append(f"Rolling 12 months: {_ym(rm[0][1])} to {_ym(rm[-1][1])} as fixed columns (this month first; they move on by "
                         "themselves each month), month-wise LYSM SALE Q, PLAN QTY, WITH STR FINAL Q, WO STR FINAL Q, then LYSM SALE V, PLAN VAL, WITH STR FINAL V, WO STR FINAL V (DFS Month Plan Live columns). A month with "
                         "no approved plan in DFS is blank.")
        elif v["month"] and c["months"]:
            notes.append(f"Plan months in DFS: {_ym(c['months'][0])} to {_ym(c['months'][-1])}. M1 / M2 headings pick the "
                         "month (CM = this month); every month is also under Columns. The last months of DFS's planning horizon may be "
                         "only partly planned.")
        return {"ready": ready, "latest": ready, "history": [ready], "cat": c["cat"], "notices": notes}

    cur = date.today().year * 100 + date.today().month
    pre = (lambda m: f"L_{cur}__{m}") if v["month"] else (lambda m: f"G__{m}")
    default_cols = [pre(m) for m in dcols]
    if v.get("roll"):
        default_cols = _roll_ids(v)
    elif v["month"]:
        flow = {m[0] for m in v["meas"] if m[5]}
        default_cols += [f"T__{m}" for m in dcols[:2] if m in flow]
    tk, _tl = v["tile"]
    tm = next(m for m in v["meas"] if m[0] == tk)
    tile_sql = {"T_MAIN": f"COUNT(DISTINCT {tm[4][0]})" if tm[3] == "cd" else _sql(tm, lambda c: c)}
    store = [k for k in ("ZONE", "REG", "ST") if k in levels]
    prod = [k for k in ("SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FACO_DIV", "MC", "ART", "PLAN_AREA", "PLAN", "SECTION", "ITEM") if k in levels][:4]
    lead = [k for k in path if k in levels]
    first = []
    for k in lead:
        lab, col, lc = levels[k]
        first.append((col, lab))
        if lc:
            first.append((lc, lab + " name"))
    first += [d for d in v.get("dims", []) if d[0] not in [f[0] for f in first]]
    return Explorer(
        key="plnx-" + code, prefix=f"/api/v2pulse/mis/pln-x/{code}", name=title, read=_read, connect=_connect,
        meta=meta, source=lambda ready: v["view"], source_label=v["src"], levels=levels,
        presets={"store": (store + prod) or lead, "product": (prod + store) or lead},
        cfg_table=cfg_table(code), default_cols=default_cols, tile_sql=tile_sql,
        grain=v["grain"], first_dims=first, search=[k for k in levels if k in ("ZONE", "REG", "STATE", "CLUSTER", "RDC", "ST", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "FESTIVAL",
                                                                               "PERIOD", "FY_WK", "MC", "ART", "CLR", "PLAN_STATUS", "VND", "PLAN_AREA", "PLAN", "ITEM")] or lead,
        rank_sql=tile_sql["T_MAIN"], sort_re=r"^" + re.escape(default_cols[0]) + r"$", file_stem=code.upper().replace("-", "_"),
        rebuild=None, unique_grain=False, detail_levels=[], rollup=True, grain_order=v.get("grain_order"),
        level_order=v.get("level_order"), sort_as=v.get("sort_as"), pick=v.get("pick"))   # 3-Dec: pick (grid-avg-gap-dtl LEVEL)


# ── STK PLAN · ROLLING CURRENT vs LYSP GAP (30-Nov-2026, V65022, user: "the rolling report in this format" = the MIS explorer
# layout): the V2Pulse Masters report pln-rolling-lysp-fix-gap as a Planning Explorer. View PULSE.V_PLN_ROLLING_LYSP (= PULSE.
# V_RPT_ROLLING_LYSP_FIX_MO + store hierarchy), live: rolling FIX / DISP Q = DFS Store BGT Fix (AKS_GOLD.VW_STORE_BGT_FIX), SALE Q =
# DFS approved sale plan (GLD_MONTH_PLAN_APPROVED), LYSP FIX / DISP Q = store stock 0001+0006 at last-year month end
# (PULSE.ROLLING_LYSP_STK, task 07:00), season average of FIX (S1 Feb-Jun, S2 Jul-Aug, S3 Sep-Oct, S4 Nov-Jan). Heading bands
# FIX / DISP Q / SALE Q / SEASON AVG are seeded in PLN_X_CFG_PLN_ROLL_LYSP(_1L) (Desktop\reports\stk_plan\rolling_lysp\rl24.py).
# Remove this block + the 2 RPT entries in stmj-explorer.js to undo.
VIEWS["roll-lysp"] = dict(
    view=f"{SCH}.V_PLN_ROLLING_LYSP", month=False, asof=None, grain=["ST_CD", "MAJ_CAT", "MONTH_DATE"], products=False, stores=False,
    src="V2Pulse ROLLING CURRENT vs LYSP GAP - DFS Store BGT Fix (FIX, DISP Q), DFS approved sale plan (SALE Q), SAP store stock "
        "0001+0006 last-year month end (LYSP) via PULSE.V_PLN_ROLLING_LYSP",
    note="ROLLING CURRENT vs LYSP GAP: every future month (next month onwards, months as rows), store x maj-cat. FIX and DISP Q = DFS "
         "Store BGT Fix; SALE Q = DFS approved sale plan; LYSP FIX / DISP Q = store stock (0001 + 0006) at the end of the same month "
         "last year (LYSP FIX = qty / maj-cat density); LYSP SALE Q = DFS sale plan LYSP. GAP = rolling - LYSP (only where LYSP "
         "exists); GROWTH % = GAP / LYSP. SEASON AVG (FIX): seasons S1 Feb-Jun, S2 Jul-Aug, S3 Sep-Oct, S4 Nov-Jan; SSN AVG = the "
         "season's FIX sum / season months in the data; SSN GAP = SSN AVG - FIX; SSN GROWTH % = FIX / SSN AVG - 1. SALE V = DFS approved sale plan value. MODEL FIX = DFS store model fixtures; "
         "GAP BGT vs MODEL = FIX - MODEL; GROWTH % vs MODEL = FIX / MODEL - 1 (above 0 = growth, below 0 = de-growth).",
    # 1-Dec (user: hide ST-CD - a drill-path column cannot be hidden): the Store level groups on the store NAME (ST_NM_U: the code
    # is added only to names shared by 2+ stores); ST-CD is an ordinary column / optional level "Store code".
    extra=[("ZONE", "Zone", "ZONE", None), ("REG", "Region", "REG", None), ("STATE", "State", "STATE", None),
           ("CLUSTER", "Cluster", "CLUSTER", None), ("RDC", "RDC", "RDC_CD", "RDC_NM"), ("ST", "Store", "ST_NM_U", None),
           ("ST_CODE", "Store code", "ST_CD", None), ("ST_TYP", "Store type", "ST_TYP", None), ("ST_STAT", "Store status", "ST_STAT", None),
           ("OLD_NEW", "Old / new store", "OLD_NEW", None),
           ("SEG", "Segment", "SEG", None), ("DIV", "Division", "DIV", None), ("SUB_DIV", "Sub-division", "SUB_DIV", None),
           ("MAJ_CAT", "Maj-cat", "MAJ_CAT", None), ("SSN", "Product SSN", "SSN", None),   # 30-Nov user: DFS product season code
           _MONTH_LV, ("SSN_PLAN", "Season (1-4)", "SEASON", None),   # S1 Feb-Jun, S2 Jul-Aug, S3 Sep-Oct, S4 Nov-Jan
           ("MJ_ST", "Category status", "MAJ_CAT_ST", None)],
    # 2-Dec (user): names "BGT vs LYSP GAP" / "BGT vs LYSP GROWTH / DE-GROWTH %" in every section (the heading band = the section);
    # SSN TOTAL = the store x maj-cat's season total (V_PLN_ROLLING_LYSP.SSN_TOT_*; on grouped rows / COUNT(DISTINCT month) so a group
    # inside one season shows that season's total); BGT vs SSN AVG GAP = BGT - SSN AVG (was SSN AVG - BGT; same direction as vs LYSP)
    meas=[S("FIX", "BGT FIX", "FIX", "d", flow=False), S("LYSP_FIX", "LYSP FIX", "LYSP_FIX", "d", flow=False),
          S("GAP_FIX", "BGT vs LYSP GAP", "GAP_FIX", "d", flow=False), R("GR_FIX", "BGT vs LYSP GROWTH / DE-GROWTH %", "GAP_FIX", "LYSP_FIX", flow=False),
          S("MODEL_FIX", "MODEL FIX", "MODEL_FIX", "d", flow=False), S("GAP_MODEL", "BGT vs MODEL GAP", "GAP_MODEL_FIX", "d", flow=False),
          R("GR_MODEL", "BGT vs MODEL GROWTH / DE-GROWTH %", "GAP_MODEL_FIX", "MODEL_FIX", flow=False),
          S("DISP_Q", "BGT DISP Q", "DISP_Q", flow=False), S("LYSP_DISP_Q", "LYSP DISP Q", "LYSP_DISP_Q", flow=False),
          S("GAP_DISP_Q", "BGT vs LYSP GAP", "GAP_DISP_Q", flow=False), R("GR_DISP_Q", "BGT vs LYSP GROWTH / DE-GROWTH %", "GAP_DISP_Q", "LYSP_DISP_Q", flow=False),
          S("SALE_Q", "BGT SALE Q", "SALE_Q", flow=False), S("LYSP_SALE_Q", "LYSP SALE Q", "LYSP_SALE_Q", flow=False),
          S("GAP_SALE_Q", "BGT vs LYSP GAP", "GAP_SALE_Q", flow=False), R("GR_SALE_Q", "BGT vs LYSP GROWTH / DE-GROWTH %", "GAP_SALE_Q", "LYSP_SALE_Q", flow=False),
          S("SALE_V", "BGT SALE V", "SALE_V", "v", flow=False),
          RAW("SSN_TOT", "SSN TOTAL", "SUM(SSN_TOT_FIX) / NULLIF(COUNT(DISTINCT MONTH_DATE), 0)", "d"),
          S("SSN_AVG", "SSN AVG", "SSN_AVG_FIX", "d", flow=False), RAW("SSN_GAP", "BGT vs SSN AVG GAP", "-SUM(SSN_GAP_FIX)", "d"),
          RAW("SSN_GR", "BGT vs SSN AVG GROWTH / DE-GROWTH %", "(-SUM(SSN_GAP_FIX) / NULLIF(SUM(SSN_AVG_FIX), 0)) * 100", "p"),
          RAW("SSN_TOT_SQ", "SSN TOTAL", "SUM(SSN_TOT_SALE_Q) / NULLIF(COUNT(DISTINCT MONTH_DATE), 0)", "q"),
          S("SSN_AVG_SQ", "SSN AVG", "SSN_AVG_SALE_Q", flow=False), RAW("SSN_GAP_SQ", "BGT vs SSN AVG GAP", "-SUM(SSN_GAP_SALE_Q)", "q"),
          RAW("SSN_GR_SQ", "BGT vs SSN AVG GROWTH / DE-GROWTH %", "(-SUM(SSN_GAP_SALE_Q) / NULLIF(SUM(SSN_AVG_SALE_Q), 0)) * 100", "p"),
          RAW("SSN_TOT_SV", "SSN TOTAL", "SUM(SSN_TOT_SALE_V) / NULLIF(COUNT(DISTINCT MONTH_DATE), 0)", "v"),
          S("SSN_AVG_SV", "SSN AVG", "SSN_AVG_SALE_V", "v", flow=False), RAW("SSN_GAP_SV", "BGT vs SSN AVG GAP", "-SUM(SSN_GAP_SALE_V)", "v"),
          RAW("SSN_GR_SV", "BGT vs SSN AVG GROWTH / DE-GROWTH %", "(-SUM(SSN_GAP_SALE_V) / NULLIF(SUM(SSN_AVG_SALE_V), 0)) * 100", "p"),
          ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
    dims=[("ST_CD", "ST-CD")],   # 1-Dec: an ordinary column (tick / untick in Columns), not a drill-path column
    # 3-Dec (user: "remove the no and sort it month wisely"): MONTH_YEAR is now plain 'DEC-26' (was '01 DEC-26'); it sorts by its
    # date on a heading click / in its funnel list, and the Month filter lists months in date order (K = MONTH_DATE)
    sort_as={"MONTH_YEAR": "TRY_TO_DATE({c}, 'MON-YY')"}, level_order={"MONTH": "1"},
    tile=("FIX", "Rolling FIX (all months)"))
# bands (1-Dec): FIX (+ its season avg) | DISP Q | SALE Q (+ season avg) | SALE V (+ season avg, ST-MJ only)
_ROLL = ["FIX", "LYSP_FIX", "GAP_FIX", "GR_FIX", "MODEL_FIX", "GAP_MODEL", "GR_MODEL", "SSN_TOT", "SSN_AVG", "SSN_GAP", "SSN_GR",
         "DISP_Q", "LYSP_DISP_Q", "GAP_DISP_Q", "GR_DISP_Q",
         "SALE_Q", "LYSP_SALE_Q", "GAP_SALE_Q", "GR_SALE_Q", "SSN_TOT_SQ", "SSN_AVG_SQ", "SSN_GAP_SQ", "SSN_GR_SQ"]
_ROLL_V = _ROLL + ["SALE_V", "SSN_TOT_SV", "SSN_AVG_SV", "SSN_GAP_SV", "SSN_GR_SV"]
# 1-Dec (user: "remove drill so I can hide / unhide any column"): ST-MJ drill path = the minimum that names a row (Month > Store >
# Maj-cat); every other field is an ordinary column (tick / untick in Columns) and can still be added as a level or filter.
VIEWS["roll-lysp-mj"] = dict(VIEWS["roll-lysp"], dims=[("ST_CD", "ST-CD"), ("ZONE", "Zone"), ("REG", "Region"), ("SEG", "Segment"),
                                                     ("DIV", "Division"), ("SUB_DIV", "Sub-division"), ("SSN", "Product SSN"),
                                                     ("SEASON", "Season (1-4)"), ("MAJ_CAT_ST", "Category status")])
REPORTS.update([
    ("pln-roll-lysp-1l", ("roll-lysp", "ROLLING GAP · ONE LINER", "gap_one", "tree", ["MONTH", "ZONE", "REG", "ST"], _ROLL)),
    ("pln-roll-lysp", ("roll-lysp-mj", "PLANNING ROLLING GAP ST-MJ", "gap_detail", "detail",   # 08-Dec-2026 user: renamed
                       ["MONTH", "ST", "MAJ_CAT"], _ROLL_V)),
])


# 1-Dec-2026 (user: "DIV-MODEL CONTB% VS BGT CONTB% ... it's a gap report, so it should come under GAP DETAILED; -30% to +30%
# green else red"; parameter sheet "GAP REPORT PARAMETER FOR ALL COMPANY" S.NO 1-2, degree 30%): month x store x division from
# PULSE.V_RPT_DGAP_DIV_CONTB (over the MRST Display GAP rows = DFS Store BGT Fix). Contribution = division fix / store fix;
# GAP % = MODEL CONTB / BGT CONTB - 1. Green / red come from the report config (formats rules, PLN_X_CFG_PLN_DGAP_DIV_CONTB).
VIEWS["dcontb"] = dict(
    view=f"{SCH}.V_RPT_DGAP_DIV_CONTB", month=False, asof="BUILT_AT", grain=["ST_CD", "DIV", "MONTH_DT"], products=False, stores=False,
    src="DFS Store BGT Fix (AKS_GOLD.VW_STORE_BGT_FIX: BGT_FIX, ST_MODEL_FIX) via PULSE.V_RPT_DISPLAY_GAP -> PULSE.V_RPT_DGAP_DIV_CONTB",
    note="DIV-MODEL CONTB% VS BGT CONTB%: for each store and month, each division's share of the store's BGT FIX (BGT CONTB %) "
         "against its share of the store's MODEL FIX (MODEL CONTB %). GAP % = MODEL CONTB / BGT CONTB - 1 (+ = model share above "
         "the budget share). Green = within -30% .. +30%, red = beyond. GAP ROWS = store x division rows at or beyond +/-30%, or "
         "with model fixtures but no budget. Blank = the store has no model (or no budget) that month. Above row level the "
         "contribution columns are averages of the rows and GAP % uses those averages.",
    extra=[("MONTH", "Month", "MONTH_DT", "MONTH"), ("ZONE", "Zone", "ZONE", None), ("REG", "Region", "REG", None),
           ("STATE", "State", "STATE", None), ("RDC", "RDC", "RDC", None), ("ST", "Store", "ST_CD", "ST_NM"),
           ("HUB", "Hub", "HUB_NM", None), ("ST_STAT", "Store status", "ST_STATUS", None), ("DIV", "Division", "DIV", None),
           ("GAP_TYPE", "Gap type", "GAP_TYPE", None)],
    meas=[S("BGT_FIX", "DIV BGT FIX", "FIX_BGT", "d", flow=False), AV("ST_BGT", "STORE BGT FIX", "ST_FIX_BGT"),
          AV("C_BGT", "BGT CONTB %", "BGT_CONTB_PCT", "p"),
          S("MODEL_FIX", "DIV MODEL FIX", "FIX_MODEL", "d", flow=False), AV("ST_MODEL", "STORE MODEL FIX", "ST_FIX_MODEL"),
          AV("C_MODEL", "MODEL CONTB %", "MODEL_CONTB_PCT", "p"),
          AV("C_DIFF", "CONTB DIFF (MODEL - BGT, PTS)", "CONTB_DIFF_PP"),
          RAW("G_CONTB", "MODEL vs BGT CONTB %", "(SUM(MODEL_CONTB_PCT) / NULLIF(SUM(BGT_CONTB_PCT), 0) - 1) * 100", "p"),
          S("N_GAP", "GAP ROWS (+/-30%)", "N_GAP", flow=False),
          ("STORES", "STORES", "q", "cd", ("ST_CD",), False)],
    dims=[("ZONE", "Zone"), ("REG", "Region"), ("STATE", "State"), ("RDC", "RDC"), ("HUB_NM", "Hub"), ("ST_STATUS", "Store status"),
          ("GAP_TYPE", "Gap type")],
    tile=("STORES", "Stores"))
REPORTS.update([
    ("pln-dgap-div-contb", ("dcontb", "DIV-MODEL CONTB% VS BGT CONTB% · ST-DIV", "gap_detail", "detail", ["MONTH", "ST", "DIV"],
                            ["BGT_FIX", "ST_BGT", "C_BGT", "MODEL_FIX", "ST_MODEL", "C_MODEL", "C_DIFF", "G_CONTB", "N_GAP"])),
])


EXPLORERS = {code: _make(code, spec) for code, spec in REPORTS.items()}


def routers():
    return [e.router for e in EXPLORERS.values()]


def page_spec():
    """The page's per-report settings (stmj-explorer.js, PLN block): title, mode, levels and their names."""
    out = {}
    for code, (vk, title, matrix, mode, path, _d) in REPORTS.items():
        lv = _levels(VIEWS[vk])
        out[code] = {"t": title, "m": mode, "p": [k for k in path if k in lv],
                     "st": [k for k in ("ZONE", "REG", "STATE", "CLUSTER", "RDC", "ST") if k in lv],
                     "pr": [k for k in ("SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FACO_DIV", "MC", "ART", "CLR", "PLAN_AREA", "PLAN", "SECTION", "ITEM") if k in lv],
                     "at": [k for k in lv if k not in ("ZONE", "REG", "STATE", "CLUSTER", "RDC", "ST") + ("SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "FACO_DIV", "MC", "ART", "CLR", "PLAN_AREA", "PLAN", "SECTION", "ITEM")],
                     "dn": {k: lv[k][0] for k in lv}, "tl": VIEWS[vk]["tile"][1], "mx": matrix, "cm": vk in ("dst", "dmj", "sa") and code != "pln-art-plan",
                     "f0": "_d_" + lv[[k for k in path if k in lv][0]][1],
                     "tf": next(m[2] for m in VIEWS[vk]["meas"] if m[0] == VIEWS[vk]["tile"][0])}
    return out
