"""MIS-wide "Ask" - live data through guarded, read-only SQL. Port of mis-service/src/routes/misAskSql.js.

The Command Center snapshot tools answer the headline KPIs. Everything else in the MIS module (PO, TNA,
SCM, bins, inventory movement, allocation gaps, plans, masters, day-level sale/stock) lives in the tables
below, so the assistant may write ONE read-only SELECT against them.

Safety layers, each one sufficient against a different mistake:
  1. Allowlist. Every table reference must be a fully qualified name from CATALOG (or a CTE of the query).
     Dotted names of 3+ parts anywhere in the text must be allowlisted, so a UDF, INFORMATION_SCHEMA,
     SNOWFLAKE.ACCOUNT_USAGE or another database cannot be reached.
  2. Read-only text. One statement, starting SELECT / WITH; no DML / DDL keyword, no stage (@), no $,
     no SYSTEM$ / RESULT_SCAN / IDENTIFIER() / TABLE() - checked on the text with strings and comments masked.
  3. Its own connection: CC_SQL_ROLE (a read-only role - recommended) and CC_SQL_WAREHOUSE when set,
     a 120 s statement timeout, QUERY_TAG 'MIS_ASK', one statement per call (Snowflake default).
  4. Rows are fetched in batches and cut at the cap, so a missing filter cannot pull a billion rows into memory.

The guard reproduces the JS one exactly (same allow / refuse decisions, same messages): the text is
handled as UTF-16 code units and every regex uses JS's \\s / ASCII \\b / ASCII case-insensitivity.
"""
import asyncio
import os
import re
import threading
import time
from datetime import date, datetime, time as dtime
from decimal import Decimal

from . import jscompat as js
from .jscompat import NS, S

DB = "V2RETAIL"


def _stmt_timeout_s():
    return js.to_number(os.getenv("CC_SQL_TIMEOUT_S") or 120)


STMT_TIMEOUT_S = _stmt_timeout_s()
MODEL_ROWS = 200        # rows handed to the model per query
EXCEL_ROWS = 200000     # rows written to an Excel export of a query

# ── catalog: what the assistant may read, and how to read it right ──────────────────────────
# `date` = the column every query on a big table should filter on. Store stock = KPI IN ('0001','0006').
CATALOG = [
    {"name": "AKS_SILVER.SLV_MIS_STORE_MASTER",
     "area": "Masters",
     "page": "Store Master",
     "about": "Store master, one row per store/DC: ZONE, REG, AREA, STATE, ST_CD, ST_NM, ST_FULL_NM, RDC_CD/RDC_NM, ST_TYP (STORE/DC/HUB), ST_STAT (ACT = active), ST_FIX fixtures, ST_AREA sq ft, ST_OP_DT opening date, ST_CL_DT, ZONE_RETAIL, OLD_NEW.",
     "grain": "store",
     "notes": "Use ST_TYP = 'STORE' AND ST_STAT = 'ACT' for live stores. Join with TRIM(ST_CD)."},
    {"name": "SILVER.VW_PRODUCT_MASTER",
     "area": "Masters",
     "page": "Product Master",
     "about": "Article master, one row per 13-digit variant article: ARTICLE_NUMBER (TEXT), GEN_ARTICLE_NUMBER (style), descriptions, SEGMENT, DIVISION, SUB_DIVISION, MAJOR_CATEGORY_CODE, COLOR, SIZE1, MRP (TEXT), RANGE_SEGMENT, VENDOR_CODE/NAME, ARTICLE_CREATION_DATE, M_FAB, M_FIT and other M_* attributes.",
     "grain": "variant article",
     "notes": "A view over SAP - filter it. ARTICLE_NUMBER is TEXT here but NUMBER in the DAY_WISE tables: join on TO_VARCHAR(x.ARTICLE_NUMBER) = p.ARTICLE_NUMBER. MRP is TEXT - TRY_TO_NUMBER(MRP)."},
    {"name": "BRONZE.DAY_WISE_ST_VAR_SALE",
     "area": "Sale & Stock",
     "page": "Variant Article Data / Day Wise Trend / Sale Trend",
     "about": "Daily net sale per store x variant article: DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, GEN_ART_DESC, COLOR, SIZE_1, MAJ_CAT, SEG, SALE_V (Rs), SALE_Q (units), GM_V, DISCOUNT_V.",
     "grain": "day x store x variant",
     "date": "DT",
     "rows": "155 M",
     "notes": "ALWAYS filter DT. join V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER m ON TRIM(m.ST_CD) = TRIM(x.ST_CD) for zone / region / area / state / store name. GM % = SUM(GM_V)/SUM(SALE_V)."},
    {"name": "BRONZE.DAY_WISE_ST_VAR_STOCK",
     "area": "Sale & Stock",
     "page": "Variant Article Data / Day Wise Trend / Stock Trend",
     "about": "Daily closing stock per store x variant x KPI: DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, COLOR, SIZE_1, MAJ_CAT, SEG, KPI (storage location: '0001' store floor, '0006' store second location, '0099' in transit; LQ_* = WM bins), SRC, STOCK_V, STOCK_Q.",
     "grain": "day x store x variant x KPI",
     "date": "DT",
     "rows": "1.8 B",
     "notes": "ALWAYS filter ONE DT (or a few) - never scan all dates. Store stock = KPI IN ('0001','0006'), as on the Command Center."},
    {"name": "BRONZE.DAY_WISE_ST_VAR_SALE_KPI",
     "area": "Sale & Stock",
     "page": "Variant Article Data",
     "about": "Pre-built sale windows per store x variant for one DT: columns S_<WIN>__SALE_V / __SALE_Q / __GM_V / __DISCOUNT_V / __AVG_SALE_V / __SAL_DAYS with WIN in TD, MTD, QTR, LAST_7DAYS, LAST_4WEEK, YTD, LAST_6MONTH, LYSP_SSN, LYSP_MONTH.",
     "grain": "DT x store x variant",
     "date": "DT",
     "rows": "21 M",
     "notes": "Filter DT = the latest date (SELECT MAX(DT))."},
    {"name": "BRONZE.MONTH_WISE_ST_VAR_STOCK",
     "area": "Sale & Stock",
     "page": "Day Wise Trend (month mode)",
     "about": "Month-end / monthly stock per store x variant x KPI: DT, ST_CD, ARTICLE_NUMBER, MAJ_CAT, SEG, KPI, STOCK_V, STOCK_Q, DAYS.",
     "grain": "month x store x variant x KPI",
     "date": "DT",
     "rows": "373 M",
     "notes": "Filter DT and KPI IN ('0001','0006')."},
    {"name": "AKS_SILVER.SLV_FCT_DAY_REF",
     "area": "Sale & Stock",
     "page": "Plans / LYSP reference",
     "about": "Day x store x MAJ_CAT actuals with last-year references: FY_YEAR, FY_MONTH, CAL_DATE, LYSP_DATE, LYSM_DATE, ST_CD, MAJ_CAT, ACT_SALE_Q/V, ACT_GM_VAL, ACT_AVG_STK_Q/V, LYSP_SALE_Q/V, LYSP_GM_VAL, LYSM_SALE_Q/V.",
     "grain": "day x store x category",
     "date": "CAL_DATE",
     "rows": "81 M",
     "notes": "Best table for this-year vs LYSP at category level."},
    {"name": "AKS_SILVER.SLV_LYSP_MASTER_PLANNING",
     "area": "Sale & Stock",
     "page": "Calendar",
     "about": "Store calendar: ST_CD, CAL_DATE, FY, FY_FY_WK, FY_WK_ST_DT/END_DT, SSN (season), FESTIVAL / FEST_1..3, LYS_DATE (festival-aligned last-year date), LY_* columns.",
     "grain": "store x day",
     "date": "CAL_DATE"},
    {"name": "BRONZE.MIS_CEO_KPI",
     "area": "Command Center (stored)",
     "page": "Command Center",
     "about": "The nightly Command Center snapshot: AS_OF, WIN (TD/MTD/QTR/YTD/L7D/L30D), COHORT (ALL/LFL/NEW), GEO_LEVEL/GEO_KEY/GEO_LABEL, MERCH_LEVEL/MERCH_KEY, SALE_V/Q, GM_V, DISC_V, LYSP_*, LY_*, LW_*, LM_*, PLAN_V/Q, STK_V/Q, EXCESS_V, NOSALE_STK_V, AREA_SQFT, FIXTURES.",
     "grain": "as_of x window x cohort x geo node x merch node",
     "date": "AS_OF",
     "rows": "8 M",
     "notes": "Prefer the Command Center tools for these numbers; use SQL only for a cut they do not offer."},
    {"name": "BRONZE.MIS_CEO_TREND",
     "area": "Command Center (stored)",
     "page": "Command Center",
     "about": "Daily / monthly trend per node: AS_OF, GRAIN (D/M), PERIOD, GEO_LEVEL/KEY, MERCH_LEVEL/KEY, SALE_V/Q, GM_V, DISC_V, LY_SALE_V, PLAN_V, STK_V.",
     "grain": "as_of x grain x period x node",
     "date": "AS_OF"},
    {"name": "BRONZE.MIS_CEO_PO",
     "area": "Command Center (stored)",
     "page": "Command Center",
     "about": "Open PO summary by segment / division: AS_OF, MERCH_LEVEL/KEY, OPEN_PO_Q/V, DC_PO_V, STORE_PO_V, OVERDUE_V, DUE_CM_V, DUE_NM_V, DUE_LATER_V.",
     "grain": "as_of x merch node",
     "date": "AS_OF"},
    {"name": "BRONZE.MIS_LOAD_RUN",
     "area": "Monitor",
     "page": "MIS Monitor",
     "about": "Data-load runs: RUN_GROUP, KIND, FROM_DT, TO_DT, STATUS, ROWS_INSERTED, ERROR_MSG, STARTED_AT, FINISHED_AT. Use for \"data kab tak load hua\", failed loads.",
     "grain": "load run",
     "date": "STARTED_AT"},
    {"name": "GOLD.VW_PO_PENDING_DAILY_SNAP",
     "area": "Purchase & Supply",
     "page": "PO Variant Article / PO Pending",
     "about": "OPEN PO lines (PEND_QTY > 0) per store/DC x variant as of last night snapshot: PO_DATE, DELIVERY_DATE, ST_CD, PO_NUMBER, PO_ITEM, ARTICLE_NUMBER, GEN_ARTICLE, PGR, VENDOR_CODE, VENDOR_NAME, PO_STATUS, PO_QTY, PO_VAL, NET_PRICE, GR_QTY, PEND_QTY, PEND_VAL, LOADED_AT, SNAP_DATE. PO_TYPE / MC_CODE / UOM are NULL.",
     "grain": "open PO line",
     "date": "PO_DATE",
     "rows": "0.12 M",
     "notes": "Holds only pending lines - fully received / closed POs are not here. Overdue = DELIVERY_DATE < CURRENT_DATE."},
    {"name": "GOLD.VW_GRC_DAILY_SNAP",
     "area": "Purchase & Supply",
     "page": "PO Variant Article (GRC)",
     "about": "Goods receipts against POs: GRC_DATE, GRC_NUMBER, GRC_YEAR, GRC_LINE, MOVEMENT, PO_NUMBER, PO_ITEM, ST_CD, ARTICLE_NUMBER, VENDOR_CODE, MC_CODE, UOM, GRC_QTY, GRC_VAL (returns / reversals negative). VENDOR_NAME / PO_TYPE / PO_DATE are NULL.",
     "grain": "GRC line",
     "date": "GRC_DATE",
     "rows": "1.5 M"},
    {"name": "SILVER.VW_PO_PENDING_NEW",
     "area": "Purchase & Supply",
     "page": "PO Pending",
     "about": "Pending PO detail with process stage: STORE_CODE, ARTICLE_NUMBER, PO_NUMBER, MAJOR_CATEGORY, DOC_DT, EX_FAC_DT, GRC_DEL_DT, DC_DEL_DT (TEXT dates), PO_STATS, PGR, ACTUAL_PO_QUANTITY/VALUE, PENDING_PO_QUANTITY/VALUE, VENDOR_NAME, ZCURRENT_PROCESS, ZONE_ID, STATE, TA_NAME, REMARKS.",
     "grain": "PO line",
     "notes": "Date columns are TEXT - TRY_TO_DATE()."},
    {"name": "SILVER.VW_GRC_REPORT_AKA",
     "area": "Purchase & Supply",
     "page": "GRC report",
     "about": "GRC postings: POSTING_DATE_DT, ARTICLE_NUMBER, STORE_CODE, LGORT, VENDOR_CODE, GRC_QTY, GRC_VALUE, MAJOR_CATEGORY, PO_NUMBER.",
     "grain": "GRC line",
     "date": "POSTING_DATE_DT"},
    {"name": "BRONZE.SRM_TNA_REPORT",
     "area": "Purchase & Supply",
     "page": "TNA Report",
     "about": "Time-and-action tracker, one row per pending PO line: PO_NUMBER, ARTICLE_NUMBER, VENDOR_NAME/CODE, SEGMENT, DIVISION, MAJOR_CATEGORY, DELIVERY_DATE, BUDGETED_DATE, PEND_PO_QTY, PEND_PO_VALUE, DEL_OVR_AGING, CRNT_STAT (current stage), CRNT_STAT_AGEING, PRODUCTION_STATUS, PP_STATUS, and STG_<stage> / STG_<stage>_BUDGETED / STG_<stage>_STATUS per production stage (PO_ACKNOWLEDGED, YARDAGE_RECEIVED, PP_MAKING, PP_APPROVED, FABRIC_ORDERED, ...). Delivery-date extensions: DEL_APPROVED_COUNT and DEL_APPROVED_<1..12>_DATE/_REASON/_REMARK/_ON; LATEST_DELAY_REASON, LATEST_DELAY_BY; revalidation LATEST_REVAL_STATUS/_REQUESTED_DATE/_APPROVED_DATE/_REASON/_REMARK/_AT; SRM_ASN_REMARKS, ROUTING_IMAGES.",
     "grain": "pending PO line",
     "rows": "28 K",
     "notes": "Delayed = stage actual later than budgeted, or STATUS columns. DELIVERY_DATE is TEXT."},
    {"name": "BRONZE.MIS_VERT_INV_ART",
     "area": "Inventory",
     "page": "Vertical Inventory (Article)",
     "about": "Inventory movement per plant x article x storage location for one AS_OF_DATE: ST_CD, SEG, DIV, SUB_DIV, MJ, GEN_ART, CLR, ART, SLOC, SRC, OP_Q/OP_V (opening), IN_Q, OUT_Q, CL_Q/CL_V (closing), NEG_Q/NEG_V, MAP (moving avg price), ART_TYPE, GI201_Q/GI241_Q (net goods issue to cost centre / asset since 01-Jun-2025, on their own rows SLOC 'GI-201'/'GI-241', SRC 'VW_STORE_AGEING_201_241'; the same qty is the CL_Q/CL_V of those rows, so exclude SLOC GI-201/GI-241 for physical stock).",
     "grain": "as_of x plant x article x sloc",
     "date": "AS_OF_DATE",
     "rows": "1 B",
     "notes": "ALWAYS filter AS_OF_DATE (latest = MAX(AS_OF_DATE))."},
    {"name": "BRONZE.MIS_INV_DASH_OPT",
     "area": "Inventory",
     "page": "Inventory Dashboard",
     "about": "Store x option (style + colour) inventory health for one AS_OF_DATE: ST_CD, ST_TYP, GEN_ART, CLR, CLR_FAM, SEG, DIV, SUB_DIV, MJ, N_VAR, CL_Q/CL_V, SHELF_Q/V, TR_Q/V (in transit), PIPE_Q/V, WH_Q/V, S7_Q, S30_Q/V/GM, S90_Q/V/GM (sale last 7/30/90 days), LAST_SALE, MAP.",
     "grain": "as_of x store x option",
     "date": "AS_OF_DATE",
     "rows": "355 M",
     "notes": "ALWAYS filter AS_OF_DATE. Ageing / no-sale stock: LAST_SALE."},
    {"name": "BRONZE.MIS_INV_DASH_SZ",
     "area": "Inventory",
     "page": "Inventory Dashboard (size)",
     "about": "Same as MIS_INV_DASH_OPT plus SZ (size): size-level stock and 7/30/90-day sale.",
     "grain": "as_of x store x option x size",
     "date": "AS_OF_DATE",
     "rows": "731 M",
     "notes": "ALWAYS filter AS_OF_DATE and a store or category."},
    {"name": "BRONZE.MIS_INV_DASH_WK",
     "area": "Inventory",
     "page": "Inventory Dashboard (weeks)",
     "about": "Weekly sale per store x category: AS_OF_DATE, ST_CD, SEG, DIV, SUB_DIV, MJ, WK, WK_END, S_Q, S_V, S_GM.",
     "grain": "as_of x store x category x week",
     "date": "AS_OF_DATE"},
    {"name": "BRONZE.ET_ZPBI_ZWM_BIN_MOC",
     "area": "Inventory",
     "page": "Bin Wise",
     "about": "Warehouse bins: WERKS (plant), NAME1, LGORT, FLR, SEC, ROW, LGTYP, LGPLA (bin), STATUS, BIN_TYEP, CURR_STK, OP_STK, CL_STK, PICK_PEN, TOT_PEN, TD_IN_Q, TD_OUT_Q, AGING, LAST_MOV, PUR_DATE.",
     "grain": "snapshot x bin",
     "date": "PUR_DATE",
     "rows": "26 M",
     "notes": "Filter the latest PUR_DATE."},
    {"name": "SILVER.V_MSA_SCANNING_PER_HOURS",
     "area": "SCM",
     "page": "SCM Report",
     "about": "DC scanning productivity per device per day: SCAN_DATE, CARD, DEVICE_NAME, FLOOR, BENCH_MARK, BGT_QTY_<hh> / ACT_QTY_<hh> by hour, ACT_QTY_DAY, ACH_PCT_1700.",
     "grain": "day x device",
     "date": "SCAN_DATE"},
    {"name": "SILVER.V_HU_CLEARANCE_REPORT",
     "area": "SCM",
     "page": "SCM Report",
     "about": "Handling units awaiting clearance at stores: HU_CREATION_DT, REC_SITE, ST_NAME, DELIVERY, EX_HU, SAP_HU, QTY, HU_HANDOVER_DATE, LEAD_TIME_FOR_HU, STATUS, HU_AGEING.",
     "grain": "HU",
     "date": "HU_CREATION_DT"},
    {"name": "SILVER.V_PRD_REPORT",
     "area": "SCM",
     "page": "SCM Report",
     "about": "Packed-ready-to-dispatch HUs: REPORT_DATE, SHIP_POINT, STORE, STORE_DESC, SEG, NEW_HU_NO, HU_COUNT, PKD_QTY, TRF_VAL, STATUS, AGING, HU_STATUS.",
     "grain": "HU, per daily run",
     "date": "REPORT_DATE",
     "notes": "ONE RUN AT A TIME: RUN_DATE (YYYYMMDD) is the daily outstanding-HU list; use the latest RUN_DATE only - summing runs counts an open HU once per day."},
    {"name": "SILVER.V_IN_TRANSIT_SIT1",
     "area": "SCM",
     "page": "SCM Report",
     "about": "Stock in transit DC -> store: RUN_DATE, GOODS_ISSUE_DATE, SHIP_POINT, SHIP_TO_PARTY (store), VIA_HUB, HANDLING_UNIT_NO, HU_COUNT, NET_QTY, TRANSFER_VALUE, GOODS_ISSUE_AGEING.",
     "grain": "HU / delivery, per daily run",
     "date": "GOODS_ISSUE_DATE",
     "notes": "ONE RUN AT A TIME: each RUN_DATE (YYYYMMDD) is that day's whole in-transit position, so filter RUN_DATE = (SELECT MAX(RUN_DATE) ...) - summing runs counts a HU once per day. The Command Center Operations card uses the latest run."},
    {"name": "SILVER.V_WAZIRPUR_DISPATCH_IN_TRANSIT",
     "area": "SCM",
     "page": "SCM Report",
     "about": "Wazirpur dispatches by vehicle: ACT_DISP_DATE, EXIT_DATE, INTRANSIT_DAYS, SHIP_TO_PARTY, STR_CODE, TOT_PKT_HU, QTY, INV_VAL, STATUS, VEH_NO, TPT_NM.",
     "grain": "dispatch",
     "date": "ACT_DISP_DATE"},
    {"name": "SILVER.V_V01_STK_REPORT",
     "area": "SCM",
     "page": "SCM Report",
     "about": "DC bin stock: PLANT, SLOC, STORAGE_TYPE, BIN, FLOOR, ARTICLE, SEG, DIV, MC_CODE, MRP, TOTAL_QTY, AVAILABLE_QTY, QTY_TO_PICK, STOCK_VALUE_MRP, GR_DATE, AGEING_DAYS.",
     "grain": "bin x article"},
    # 08-Dec-2026: the three newer SCM Report views and the festival split (they had no catalog row, so Ask could not read them).
    {"name": "SILVER.V_GRC_VS_PUTAWAY",
     "area": "SCM",
     "page": "SCM Report (GRC vs Putaway)",
     "about": "One row per vendor GRC at DH24 (STOs excluded): \"GRC DATE\", \"GRC-NO\", \"PO-NO\", \"VEND-NAME\", DIV, \"NO.OF CRT\", \"GRC QTY\", VALLU (value), \"V01 PEND QTY AFTER PUTAWAY\", \"PENDING CRATE\", \"PUTAWAY DONE QTY\", STATUS, \"GRC vs PUTAWAY AGEING\".",
     "grain": "GRC document",
     "date": '"GRC DATE"',
     "rows": "134 K",
     "notes": "Column names contain spaces and dots - always double-quote them exactly as shown. V01 PEND is today's LIVE balance, not as of the GRC date. The Operations card sums V01 pending over the last 30 days of GRC DATE."},
    {"name": "SILVER.V_DH24_BIN_MVMT_DAILY",
     "area": "SCM",
     "page": "SCM Report (DH24 Bin Movement)",
     "about": "Each DH24 bin's closing position per day: \"DATA DATE\", FLR, SEC, \"STORAGE BIN\", \"BIN STATUS\" (FULL/EMPTY), \"STK STATUS\", \"BIN-TYPE (WALL/MSA)\", \"CRNT STOCK\", \"OP-STK\", \"CL-STK\", \"PICKING PEND\", \"TTL QTY\", \"TD-IN\", \"TD-OUT\", AGING (text).",
     "grain": "bin x day",
     "date": '"DATA DATE"',
     "notes": "~217 K bins per day: ALWAYS filter one \"DATA DATE\" (summing days counts every bin once per day). Double-quote every column name."},
    {"name": "SILVER.V_REC4_PURCHASE_REPORT",
     "area": "SCM",
     "page": "SCM Report (REC-4 Purchase)",
     "about": "One row per vendor GRC at DH24 (STOs excluded), the REC-4 purchase register: \"Date\", \"GRC NO\", \"GRC DATE\", \"GRC QTY\", \"GRC AMT\", \"PI AMT\", \"DISC AMT\", \"NET PI AMT\", \"TAX AMT\", \"TAX%\", \"VEND CD\", \"VEND NM\", \"VEND LOC\", \"SEG.\", DIV, \"PO NO\", \"PO TYPE\", \"PUR TYPE\", \"BILL NO\", \"BILL AMT\".",
     "grain": "GRC document",
     "date": '"Date"',
     "notes": "Mixed-case names with spaces and dots - double-quote exactly (\"Date\" not DATE). PI AMT / TAX AMT are derived from GRC AMT and the tax code. BILL AMT repeats on every GRC of a PO - never SUM it."},
    {"name": "PULSE.PLN_FEST_SPLIT",
     "area": "Plans",
     "page": "Day Wise Festival Split",
     "about": "Festival split of the sale plan per month x store x category: MONTH_ID (YYYYMM), MONTH_YEAR, FY, ZONE, REG, STATE, ST_CD, ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT, SSN, FESTIVAL_NAME, DAYS, BGT_STR_SALE_Q / _V (plan), FEST_DAYS, NF_DAYS, FEST_Q / FEST_V (plan on festival days), NF_Q / NF_V (non-festival days), SSN_SALE_Q / _V, GR_FD_* / GR_ND_* (day growth inputs), LOADED_AT.",
     "grain": "month x store x category",
     "date": "MONTH_ID",
     "notes": "Filter MONTH_ID. Festival share = SUM(FEST_V) / SUM(BGT_STR_SALE_V). DAYS / FEST_DAYS / NF_DAYS are per month - take MAX, never SUM. FESTIVAL_NAME lists that store's festivals."},
    {"name": "SILVER.V_PICKING_VS_PENDING",
     "area": "SCM",
     "page": "SCM Report",
     "about": "DC picking against delivery orders: PLANT, SOURCE_BIN, FLOOR, ARTICLE, SEG, DIV, DO_QTY, PICKED_QTY, PENDING_QTY, ACH_PCT, STATUS.",
     "grain": "bin x article"},
    {"name": "SILVER.V_ARS_ST_MJ_GAP",
     "area": "Allocation",
     "page": "Allocation (category)",
     "about": "Allocation run result per store x category: SESSION_ID (run), C01_WERKS (store), C03_STORE_NAME, C04_RDC, C07_SEG..C10_MAJ_CAT, C22_L7D sale, C24_PD_SALE_BGT_Q, C26_STK_0001.., C61_MBQ_ST_TTL, C64_ST_TTL_STK_BEFORE, C65_ST_MJ_FR_BEFORE (fill rate), C66_ST_MJ_REQ_BEFORE, C67_ALC_Q (allocated), C68_ST_TTL_STK_AFT.",
     "grain": "run x store x category",
     "notes": "Filter the latest SESSION_ID: (SELECT MAX(SESSION_ID) FROM ...) unless the user names a run."},
    {"name": "SILVER.V_ARS_ST_GEN_CLR_GAP",
     "area": "Allocation",
     "page": "Allocation (style-colour)",
     "about": "Allocation per store x style x colour: SESSION_ID, C01_ST_CD, C09_MAJ_CAT, C12_GEN_ART, C14_CLR, C15_MRP, C31_OPT_MBQ, C35_BEFORE_ST_TTL, C38_SHORT_BEFORE, C39_SHORT_AFTER, C41_EXCESS_BEFORE, C46_ALC_Q_MACHINE, C48/C49_FILL_RATE_BEFORE/AFTER.",
     "grain": "run x store x option",
     "notes": "Filter SESSION_ID."},
    {"name": "SILVER.V_ARS_ST_VAR_ART_GAP",
     "area": "Allocation",
     "page": "Allocation (variant)",
     "about": "Allocation per store x variant: SESSION_ID, C01_ST_CD, C09_MAJ_CAT, C11_GEN_ART, C13_VAR_ART, C15_SZ, C16_CLR, C17_MRP, C32_STK_BFR_ALC, C33_STK_AFT_ALC, C35/C36_SHORT_BEFORE/AFTER, C37/C38_EXCESS_BEFORE/AFTER, C40_ALC_Q, C41/C42_FR_PCT_BEFORE/AFTER, C52_ALLOC_STATUS, C54_SKIP_REASON.",
     "grain": "run x store x variant",
     "notes": "Filter SESSION_ID and a store or category - large."},
    {"name": "SILVER.V_ARS_MSA_STOCK",
     "area": "Allocation",
     "page": "Allocation Gaps",
     "about": "DC (MSA) stock long format: DATE, WERKS, MATNR, PARTICULARS_NAME, PARTICULARS_VALUE.",
     "grain": "day x plant x article x particular",
     "date": "DATE"},
    {"name": "AKS_GOLD.PLAN_LIVE_360_MAT",
     "area": "Plans",
     "page": "Plan Live 360",
     "about": "Plan 360 per month x store x category: MONTH_ID (YYYYMM), MONTH_LABEL, ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN, SALE_WO_Q/V (sale plan without), SALE_W_Q/V (with), SPACE_DISP_Q, TRF_SALE_Q, TRF_OP_STK, TRF_IN_STK_Q (transfer-in plan), TRF_CL_STK, TRF_SHORT_Q, TRF_EXCESS_Q, TRF_COVER_DAY.",
     "grain": "month x store x category",
     "date": "MONTH_ID",
     "rows": "3.7 M",
     "notes": "Materialised copy of AKS_GOLD.VW_PLAN_LIVE_360 - prefer this one."},
    {"name": "AKS_GOLD.VW_PLAN_LIVE_360_RDC",
     "area": "Plans",
     "page": "Plan Live 360 (RDC)",
     "about": "Plan 360 per month x RDC x category with purchase plan: MONTH_ID, RDC_CD, MAJ_CAT, STORES, SALE_W_Q/V, TRF_IN_STK_Q, PP_BGT_PUR_Q, PP_POS_PO_RAISED, PP_DC_STK_Q, PP_DC_SHORT_Q, PP_DC_EXCESS_Q, PP_DEL_PEND_Q.",
     "grain": "month x RDC x category",
     "date": "MONTH_ID"},
    {"name": "AKS_GOLD.VW_PLAN_STORE_LIVE",
     "area": "Plans",
     "page": "Plan Store Live",
     "about": "Live store plan: MONTH_ID, MONTH_YEAR, ST_CD, ST_NM, RDC_CD, MAJ_CAT, SALE_BGT_Q, SALE_BGT_V, GANDOLA, DISPLAY, TRANSFER_QTY, PURCHASE_QTY.",
     "grain": "month x store x category",
     "date": "MONTH_ID"},
    {"name": "AKS_GOLD.GLD_MONTH_PLAN_DAY_WISE",
     "area": "Plans",
     "page": "Sale plan (day-wise)",
     "about": "Day-wise sale plan per store x category: SESSION_ID, FY, FY_MONTH, CAL_DATE, ST_CD, SEG, DIV_CAT, SUB_DIV, MAJ_CAT, PLAN_QTY, WITH_STR_FINAL_V/Q (final plan), BUDGET_WITH_STR_FINAL_V/Q, LYSP_SALE_V, DISP_VALUE.",
     "grain": "plan session x day x store x category",
     "date": "CAL_DATE",
     "rows": "1.1 B",
     "notes": "Holds MANY plan sessions - always filter SESSION_ID (the Command Center uses the session in BRONZE.MIS_CEO_KPI build log; else the latest by UPDATE_DT) and CAL_DATE."},
    {"name": "AKS_GOLD.VW_AUTO_SALE_LIVE",
     "area": "Plans",
     "page": "Auto Sale / Disp vs Sale",
     "about": "Auto sale budget per month x store x category: RUN_ID, MONTH_YEAR, ST_CD, MAJ_CAT, SEG, DIV, BGT_Q/V, MTD_Q/V, L7_Q/V, L30_Q/V, AUTO_Q/V, FINAL_Q/V, FINAL_DENSITY, MTD_ACH_PCT, GM %, PSF columns.",
     "grain": "run x month x store x category",
     "notes": "Filter MONTH_YEAR (and the latest RUN_ID)."},
    {"name": "AKS_GOLD.MTF_IN_PLAN_SAVED",
     "area": "Plans",
     "page": "Transfer In plan",
     "about": "Saved transfer-in plan per store x category x month: SESSION_ID, MONTH_ID, ST_CD, MAJ_CAT, SSN, OP_STK, CM_SALE_Q, BGT_DISP_CL_Q, BGT_ST_CL_MBQ, TRF_IN_STK_Q, BGT_CL_STK, ST_CL_EXCESS_Q, ST_CL_SHORT_Q, COVER_DAY.",
     "grain": "session x month x store x category",
     "date": "MONTH_ID",
     "rows": "60 M",
     "notes": "Filter SESSION_ID (latest by CREATED_AT) and MONTH_ID."},
    {"name": "AKS_GOLD.VW_MIS_DISP_VS_SALE",
     "area": "Plans",
     "page": "Disp vs Sale",
     "about": "Display (fixtures) vs sale per month x store x category: MONTH_ID, ST_CD, SEG, DIV, MAJ_CAT, CURR_FIX, MODEL_FIX, AUTO_FIX, LYSP_FIX, *_GAP / *_GAP_PCT, CURR_DISP_Q, BGT_DISP_Q, BGT_SALE_Q/V, AUTO_SALE_Q/V, SALE_GAP_Q/V.",
     "grain": "month x store x category",
     "date": "MONTH_ID"},
]
ALLOW = {f"{DB}.{t['name']}".upper(): t for t in CATALOG}


def list_datasets(area):
    a = js.trim(js.js_str(js.or_(area, ""))).lower()
    rows = [t for t in CATALOG if not a or a in t["area"].lower() or a in t["page"].lower()]
    return {
        "rule": "Write table names fully qualified exactly as listed (V2RETAIL.<SCHEMA>.<TABLE>). Filter the date column on big tables.",
        "datasets": [{"table": f"{DB}.{t['name']}", "area": t["area"], "page": t["page"], "grain": t.get("grain", js.UNDEF),
                      "dateColumn": t.get("date") or None, "approxRows": t.get("rows") or None, "about": t["about"],
                      "notes": t.get("notes") or None} for t in rows],
    }


# ── the read-only guard ────────────────────────────────────────────────────────────────────
class SqlError(Exception):
    """An Error whose message is shown to the model / user."""


def mask(sql: str) -> str:
    """Strings, quoted identifiers and comments blanked (same length) so the checks read only SQL.
    `sql` is in UTF-16 code units (jscompat.u16)."""
    out = []
    i = 0
    n = len(sql)

    def at(k):
        return sql[k] if 0 <= k < n else ""

    while i < n:
        c = sql[i]
        d = at(i + 1)
        if c == "-" and d == "-":
            while i < n and sql[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if c == "/" and d == "/":
            while i < n and sql[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if c == "/" and d == "*":
            end = sql.find("*/", i + 2)
            stop = n if end < 0 else end + 2
            out.append(" " * (stop - i))
            i = stop
            continue
        if c == "'":
            j = i + 1
            while j < n:
                if sql[j] == "\\":
                    j += 2
                    continue
                if sql[j] == "'":
                    if at(j + 1) == "'":
                        j += 2
                        continue
                    break
                j += 1
            out.append("'" + " " * max(0, min(j, n - 1) - i - 1) + "'")
            i = j + 1
            continue
        if c == '"':
            # A quoted identifier is kept as Q (or QQ...) so "A"."B" still shows up as a dotted name below.
            j = i + 1
            while j < n and sql[j] != '"':
                j += 1
            out.append('"' + "Q" * max(0, j - i - 1) + '"')
            i = j + 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


_F = re.I | re.A
BANNED_WORDS = re.compile(r"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|EXECUTE|EXEC|COPY|PUT|GET"
                          r"|REMOVE|UNDROP|USE|SET|UNSET|BEGIN|COMMIT|ROLLBACK|DESCRIBE|DESC" + S + r"+TABLE|SHOW|LIST)\b", _F)
BANNED_FUNCS = re.compile(r"\b(RESULT_SCAN|IDENTIFIER|TABLE|SYSTEM|GETVARIABLE|EXTERNAL_FUNCTION|INFER_SCHEMA|VALIDATE"
                          # Metadata / file functions (VAPT 03-Dec-2026): GET_DDL('DATABASE','V2RETAIL') returned
                          # the DDL of every object in the account - its arguments are string literals, so the
                          # dotted-name allowlist below never saw them.
                          r"|GET_DDL|GET_OBJECT_REFERENCES|GET_LINEAGE|GET_PRESIGNED_URL|GET_STAGE_LOCATION"
                          r"|GET_ABSOLUTE_PATH|GET_RELATIVE_PATH|BUILD_SCOPED_FILE_URL|BUILD_STAGE_FILE_URL"
                          r"|TO_FILE|POLICY_CONTEXT|SYSTIMESTAMP_FROM_QUERY)"
                          + S + r"*[($]", _F)
# A quoted name called as a function ("GET_DDL"(...)) would slip past the word lists above.
_QUOTED_CALL = re.compile(r'"Q*"' + S + r"*\(")
# db..object is db.PUBLIC.object to Snowflake, but the dotted-name check below sees no 3-part name in
# it (VAPT 03-Dec-2026: WITH V2RETAIL AS (...) SELECT * FROM V2RETAIL..ANY_TABLE got through).
_EMPTY_PART = re.compile(r"\." + S + r"*\.")
IDENT = r'[A-Za-z_][A-Za-z0-9_$]*|"Q*"'
# A FROM list stays open through its JOIN ... ON parts (a comma there is a comma-join, checked as a
# table); only these words end it.
END_FROM = {"WHERE", "GROUP", "HAVING", "QUALIFY", "ORDER", "LIMIT", "UNION", "EXCEPT", "INTERSECT", "MINUS", "WINDOW",
            "FETCH", "OFFSET", "SELECT"}
_LEAD = re.compile(r"\A" + S + r"*\(*" + S + r"*(SELECT|WITH)\b", _F)
_DOLLAR_D = re.compile(r"\$[0-9]")
_SYS_D = re.compile(r"SYSTEM\$", _F)
_DOTTED = re.compile(f"(?:{IDENT})(?:{S}*\\.{S}*(?:{IDENT}))+", _F)
_CTE = re.compile(f"(?:\\bWITH{S}+(?:RECURSIVE{S}+)?|,{S}*)({IDENT}){S}*(?:\\([^()]*\\))?{S}+AS{S}*\\(", _F)
_TOKENS = re.compile(f"(?:{IDENT})(?:{S}*\\.{S}*(?:{IDENT}))*|[(),]|'[^']*'|{NS}", re.A)
_FLATTEN = re.compile("FLATTEN", _F)
_WS = re.compile(S + "+")


def _up(s16: str) -> str:
    return js.u16(js.from_u16(s16).upper())


def _err(msg16: str):
    return SqlError(js.from_u16(msg16))


def check_sql(raw):
    sql = js.u16(js.trim(js.js_str(js.or_(raw, ""))))
    while sql.endswith(";"):
        sql = js.trim(sql[:-1])
    if not sql:
        raise SqlError("Empty SQL.")
    if len(sql) > 20000:
        raise SqlError("SQL is too long (20,000 characters max).")
    m = mask(sql)
    if ";" in m:
        raise SqlError("Only ONE statement is allowed.")
    if not _LEAD.match(m):
        raise SqlError("Only a SELECT (or WITH ... SELECT) query is allowed.")
    if "@" in m:
        raise SqlError("Stages and @ references are not allowed.")
    if "$$" in m:
        raise SqlError("$$ blocks are not allowed.")
    if _DOLLAR_D.search(m) or _SYS_D.search(m):
        raise SqlError("$ columns and SYSTEM$ functions are not allowed.")
    bw = BANNED_WORDS.search(m)
    if bw:
        raise _err(f'"{_up(bw.group(1))}" is not allowed - read-only SELECT only.')
    bf = BANNED_FUNCS.search(m)
    if bf:
        raise _err(f"{_up(bf.group(1))}() is not allowed.")
    if _QUOTED_CALL.search(m):
        raise SqlError("Quoted function names are not allowed.")
    if _EMPTY_PART.search(m):
        raise SqlError("Names with an empty part (db..table) are not allowed - write V2RETAIL.SCHEMA.TABLE in full.")

    # Every dotted name of 3+ parts (db.schema.object, also inside expressions) must be allowlisted.
    for hit in _DOTTED.findall(m):
        parts = [js.trim(p) for p in hit.split(".")]
        if len(parts) >= 3:
            if any(p.startswith('"') for p in parts):
                raise SqlError("Quoted identifiers in table names are not allowed - write V2RETAIL.SCHEMA.TABLE plainly.")
            obj = _up(".".join(parts[:3]))
            if obj not in ALLOW:
                raise _err(f"{obj} is not one of the MIS datasets this assistant may read. Call list_datasets.")
    # Every FROM / JOIN target (and each comma-separated item of a FROM list) must be an allowlisted
    # table, a CTE of this query, a sub-query, or LATERAL FLATTEN.
    ctes = set()
    for c in _CTE.finditer(m):
        ctes.add(_up(c.group(1)))
    tokens = _TOKENS.findall(m)
    used: dict = {}

    def check_ref(tok):
        name = _up(_WS.sub("", tok))
        if name == "(":
            return
        if name == "LATERAL":
            return
        parts = name.split(".")
        if len(parts) == 1:
            if name in ctes:
                return
            raise _err(f'"{name}" is not a known table - write the full name V2RETAIL.<SCHEMA>.<TABLE> from list_datasets.')
        if len(parts) != 3 or name not in ALLOW:
            raise _err(f"{name} is not one of the MIS datasets this assistant may read - use the full V2RETAIL.<SCHEMA>.<TABLE> name from list_datasets.")
        used[name] = True

    def tok(k):
        return tokens[k] if 0 <= k < len(tokens) else None

    from_depth: list = []   # stack: paren depths at which a FROM list is open
    depth = 0
    for i, t in enumerate(tokens):
        up = _up(t)
        if t == "(":
            depth += 1
            continue
        if t == ")":
            depth -= 1
            while from_depth and from_depth[-1] > depth:
                from_depth.pop()
            continue
        if up in ("FROM", "JOIN"):
            nx = tok(i + 1)
            if not nx:
                raise SqlError("Incomplete FROM / JOIN.")
            if _up(nx) == "LATERAL":
                if not _FLATTEN.fullmatch(tok(i + 2) or ""):
                    raise SqlError("Only LATERAL FLATTEN is allowed.")
            else:
                check_ref(nx)
            if up == "FROM":
                while from_depth and from_depth[-1] >= depth:
                    from_depth.pop()
                from_depth.append(depth)
            continue
        if from_depth and from_depth[-1] == depth:
            if up in END_FROM:
                from_depth.pop()
                continue
            if t == ",":
                nx = tok(i + 1)
                if not nx:
                    raise SqlError("Incomplete FROM list.")
                if _up(nx) == "LATERAL":
                    if not _FLATTEN.fullmatch(tok(i + 2) or ""):
                        raise SqlError("Only LATERAL FLATTEN is allowed.")
                else:
                    check_ref(nx)
    if not used:
        raise SqlError("The query reads no MIS dataset - name a table from list_datasets.")
    return {"sql": js.from_u16(sql), "tables": list(used)}


# ── its own connection ─────────────────────────────────────────────────────────────────────
_conn = None
_conn_lock = threading.Lock()


def _connect():
    import snowflake.connector

    from .. import sfdb
    from ..sf_auth import credentials
    from ..sf_connect import LOGIN_TIMEOUT_S, connect_with_deadline

    role = os.getenv("CC_SQL_ROLE") or os.getenv("AKS_SF_ROLE") or None
    warehouse = os.getenv("CC_SQL_WAREHOUSE") or os.getenv("AKS_SF_WAREHOUSE") or "AKS_WH_XS"
    sfdb._assert_config()

    def open_():
        # No database / schema on purpose: a 1- or 2-part name cannot resolve, only V2RETAIL.SCHEMA.TABLE.
        return snowflake.connector.connect(
            account=sfdb._ACCOUNT, **credentials(sfdb._USER, sfdb._PASSWORD), login_timeout=LOGIN_TIMEOUT_S,
            warehouse=warehouse, role=role, client_session_keep_alive=True,
            # Node's session asked for Asia/Kolkata too, but the driver never applied it: its sessions
            # run in the account zone, America/Los_Angeles (checked with SHOW PARAMETERS). Same zone
            # here, so CURRENT_TIMESTAMP(), LTZ literals and the printed offsets match.
            timezone="America/Los_Angeles")

    conn = connect_with_deadline(open_, what="Snowflake (Ask SQL)")
    cur = conn.cursor()
    try:
        cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {js.js_str(STMT_TIMEOUT_S)}")
        cur.execute("ALTER SESSION SET QUERY_TAG = 'MIS_ASK'")
        cur.execute("ALTER SESSION SET MULTI_STATEMENT_COUNT = 1")
    finally:
        cur.close()
    return conn


def _get_conn():
    global _conn
    with _conn_lock:
        if _conn is None or _conn.is_closed():
            _conn = None
            _conn = _connect()
        return _conn


def _drop_conn():
    global _conn
    with _conn_lock:
        c, _conn = _conn, None
    if c is not None:
        try:
            c.close()
        except Exception:  # noqa: BLE001
            pass


class SqlTs:
    """A TIMESTAMP value: written to Excel as a date (ExcelJS got a JS Date), to JSON as the text the
    Node driver's Date printed (toJSON = ISO UTC)."""
    __slots__ = ("utc",)

    def __init__(self, utc_naive: datetime):
        self.utc = utc_naive

    def to_json_value(self):
        v = self.utc
        return f"{v:%Y-%m-%dT%H:%M:%S}.{v.microsecond // 1000:03d}Z"

    def __eq__(self, o):
        return isinstance(o, SqlTs) and o.utc == self.utc

    def __repr__(self):
        return f"SqlTs({self.to_json_value()})"


def node_value(v):
    """A connector value as snowflake-sdk (fetchAsString: ['Date']) handed it to the Node code."""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, Decimal):
        if not v.is_finite():
            return None
        if v == v.to_integral_value():
            i = int(v)
            return i if abs(i) <= 2 ** 53 else float(i)
        return float(v)
    if isinstance(v, int):
        return v if abs(v) <= 2 ** 53 else float(v)
    if isinstance(v, float):
        return v
    if isinstance(v, datetime):
        if v.tzinfo is not None:
            from datetime import timezone
            v = v.astimezone(timezone.utc).replace(tzinfo=None)
        return SqlTs(v)
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, dtime):
        return v.strftime("%H:%M:%S")
    if isinstance(v, (bytes, bytearray)):
        return {"type": "Buffer", "data": list(v)}
    return str(v)


# snowflake-sdk with fetchAsString: ['Date'] handed DATE / TIME / TIMESTAMP_* values to the Node
# code as the session's display text, and a NULL in such a column as the STRING "NULL".
# type_code: 3 DATE, 4 TIMESTAMP, 6 TIMESTAMP_LTZ, 7 TIMESTAMP_TZ, 8 TIMESTAMP_NTZ, 12 TIME.
_DATE_TYPES = {3, 4, 6, 7, 8, 12}


def _date_cols(desc):
    return {i: d.type_code for i, d in enumerate(desc) if getattr(d, "type_code", None) in _DATE_TYPES}


def date_text(v, type_code):
    if v is None:
        return "NULL"
    if type_code == 3:
        return v.isoformat() if isinstance(v, date) else str(v)
    if type_code == 12:
        return v.strftime("%H:%M:%S") if isinstance(v, dtime) else str(v)
    if not isinstance(v, datetime):
        return str(v)
    base = f"{v:%Y-%m-%d %H:%M:%S}.{v.microsecond // 1000:03d}"
    if type_code == 8 or v.tzinfo is None:          # NTZ: wall time, no offset
        return base
    if type_code in (4, 6):                         # LTZ: printed in the session zone
        import pytz
        v = v.astimezone(pytz.timezone("America/Los_Angeles"))
        base = f"{v:%Y-%m-%d %H:%M:%S}.{v.microsecond // 1000:03d}"
    return f"{base} {v:%z}"                          # TZ keeps its own offset


def _variant_cols(desc):
    # type_code 5 = VARIANT, 9 = OBJECT, 10 = ARRAY (snowflake.connector.constants.FIELD_TYPES)
    return {i for i, d in enumerate(desc) if getattr(d, "type_code", None) in (5, 9, 10)}


def _run_blocking(sql: str, cap: int):
    conn = _get_conn()
    cur = conn.cursor()
    try:
        cur.execute(sql)
        desc = cur.description or []
        cols = [d[0] for d in desc]
        var = _variant_cols(desc)
        dts = _date_cols(desc)
        total = cur.rowcount or 0
        rows = []
        if not total:
            return {"cols": cols, "rows": rows, "total": 0}
        want = min(total, cap)
        while len(rows) < want:
            chunk = cur.fetchmany(min(10000, want - len(rows)))
            if not chunk:
                break
            for r in chunk:
                # snowflake-sdk rows are objects keyed by column name: a repeated name keeps its last value.
                byname = {}
                for i, v in enumerate(r):
                    byname[cols[i]] = (i, v)
                r = [byname[c][1] for c in cols]
                out = []
                for i, v in enumerate(r):
                    if i in dts:
                        out.append(date_text(v, dts[i]))
                    elif i in var and isinstance(v, str):
                        try:
                            v = js.loads(v)
                        except ValueError:
                            pass
                        out.append(v)
                    else:
                        out.append(node_value(v))
                rows.append(out)
        return {"cols": cols, "rows": rows, "total": total}
    finally:
        cur.close()


def _msg(e) -> str:
    m = getattr(e, "msg", None)
    return str(m if isinstance(m, str) and m else (str(e) or repr(e)))


_RECONNECT = re.compile(r"terminated|not connected|socket|ECONNRESET|session.*(expired|gone)", re.I)
_TIMEOUT = re.compile(r"timeout|cancel", re.I)


async def run_checked(raw_sql, cap):
    """Runs a checked query and reads at most `cap` rows: column names, rows (lists), the total row
    count Snowflake reports, and how long it took."""
    chk = check_sql(raw_sql)
    sql, tables = chk["sql"], chk["tables"]
    t0 = time.time()
    try:
        out = await asyncio.to_thread(_run_blocking, sql, cap)
    except SqlError:
        raise
    except Exception as e:  # noqa: BLE001
        msg = _msg(e)
        if _RECONNECT.search(msg):
            _drop_conn()
            out = await asyncio.to_thread(_run_blocking, sql, cap)
        elif _TIMEOUT.search(msg):
            raise SqlError(f"The query ran past {js.js_str(STMT_TIMEOUT_S)} s and was stopped - filter the date column / a store / a category, or aggregate first.")
        else:
            raise SqlError(f"Snowflake: {js.slice_(msg, 0, 600)}")
    return {**out, "sql": sql, "tables": tables, "ms": int(round((time.time() - t0) * 1000))}


def _num(v):
    return js.to_precision(v, 8) if isinstance(v, float) and not v.is_integer() and v == v and abs(v) != float("inf") else v


async def run_sql_tool(inp):
    r = await run_checked(js.get(inp, "sql"), MODEL_ROWS)
    out = {
        "columns": r["cols"],
        "rows": [[_num(x) for x in row] for row in r["rows"]],
        "rowCount": r["total"],
        "shown": len(r["rows"]),
    }
    if js.gt(r["total"], len(r["rows"])):
        out["note"] = (f"Only the first {len(r['rows'])} of {js.js_str(r['total'])} rows are shown - aggregate or add "
                       "ORDER BY ... LIMIT, or export to Excel for all rows.")
    out["tables"] = r["tables"]
    out["ms"] = r["ms"]
    return out


def _columns_blocking(schema: str, table: str):
    """INFORMATION_SCHEMA read with the Node call's 60 s statement timeout."""
    from .. import sfdb
    text, binds = sfdb.bind_named(f"""SELECT COLUMN_NAME, DATA_TYPE FROM {DB}.INFORMATION_SCHEMA.COLUMNS
                                WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION""", {"s": schema, "t": table})
    with sfdb._borrow(text, warehouse=sfdb.READ_WH) as c:
        cur = c.cursor()
        try:
            cur.execute(text, binds, timeout=60)
            cols = [d[0] for d in cur.description]
            return [sfdb.Row(dict(zip(cols, r))) for r in cur.fetchall()]
        finally:
            cur.close()


async def describe_table(inp):
    raw = js.get(inp, "table")
    name = re.sub(r"\AV2RETAIL\.", "", js.trim(js.js_str(js.or_(raw, ""))).upper())
    t = next((x for x in CATALOG if x["name"].upper() == name), None)
    if not t:
        raise SqlError(f"{js.js_str(raw)} is not an MIS dataset - call list_datasets.")
    schema, table = t["name"].split(".")[:2]
    cols = await asyncio.to_thread(_columns_blocking, schema, table)
    fresh = None
    if t.get("date"):
        try:
            r = await run_checked(f"SELECT MIN({t['date']}) FIRST_DATE, MAX({t['date']}) LAST_DATE FROM {DB}.{t['name']}", 1)
            first = r["rows"][0] if r["rows"] else None
            fresh = {"column": t["date"], "from": js.nn(first[0] if first and len(first) > 0 else js.UNDEF, None),
                     "to": js.nn(first[1] if first and len(first) > 1 else js.UNDEF, None)}
        except Exception as e:  # noqa: BLE001
            fresh = {"column": t["date"], "error": js.slice_(str(e), 0, 200)}
    return {"table": f"{DB}.{t['name']}", "about": t["about"], "grain": t.get("grain", js.UNDEF), "notes": t.get("notes") or None,
            "dataRange": fresh,
            "columns": [f"{js.js_str(c.get('COLUMN_NAME', js.UNDEF))} {js.js_str(c.get('DATA_TYPE', js.UNDEF))}" for c in cols]}
