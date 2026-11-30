"""
constants.py — names shared by the Contribution % (ARS) port.

The port of ars_prod/backend/app/api/v1/endpoints/contrib.py. Everything it owns is in
V2RETAIL.AKS_ARS_CONT (db-script 521); the existing Contribution % module
(aks_cont_any_grid.py) is a different algorithm and shares nothing with this one.
"""
DB = "V2RETAIL"
SCHEMA = f"{DB}.AKS_ARS_CONT"

# ── the facts that stand in for ARS COUNT_STOCK_DATA_18M (see history_sql.py) ──
SALE_FACT = f"{DB}.BRONZE.DAY_WISE_ST_VAR_SALE"
STOCK_FACT = f"{DB}.BRONZE.ET_STOCK_DATA"
STOCK_LGORTS = ("0001", "0006", "0017")

# ── stock rule of a run (Execute "Stock rule") ─────────────────────────────────
#   ars     STOCK_LGORTS above, netted — ARS's own rule, kept for parity runs
#   stotal  the S.TOTAL locations saved on Planning > Open Stock > Store / DC Stock
#           (Monthly) — sum of max(location, 0), the pages' own S.TOTAL rule. DC stock
#           is added to the COMPANY row only (a DC belongs to no store).
STOCK_RULES = ("stotal", "ars")
ST_STOTAL_SETTINGS = f"{DB}.AKS_SILVER.SLV_ST_STOCK_MTH_SETTINGS"   # planning-service storeStockMth.js
DC_STOTAL_SETTINGS = f"{DB}.AKS_SILVER.SLV_DC_STOCK_MTH_SETTINGS"   # planning-service dcStockMth.js
STORE_MASTER = f"{DB}.AKS_SILVER.SLV_MIS_STORE_MASTER"

# ── segments of a run (Execute "Segments") ─────────────────────────────────────
#   all  every segment; an article missing from the ARS product master takes MAJ_CAT /
#        SEG from FALLBACK_PROD (the master the sale fact is built on), grouping 'NA'.
#        The company sale then equals the sale fact (user, 29-Oct-2026).
#   ars  APP + GM, ARS master articles only — ARS's own rule, kept for parity runs
SEGMENT_SCOPES = ("all", "ars")
FALLBACK_PROD = f"{DB}.SILVER.VW_PRODUCT_MASTER"

# ── MAJ_CAT source of a run (Execute "MAJ_CAT source") ─────────────────────────
#   planning  article -> MAJ_CAT from FALLBACK_PROD, the planning product master the sale
#             fact and AKS_SILVER.SLV_DIM_PRODUCT use (user, 29-Oct-2026); the ARS master's
#             MAJ_CAT only where planning has none. Grouping values stay the ARS master's.
#   ars       the ARS product master's MAJ_CAT — ARS's own, kept for parity runs
MAJCAT_SOURCES = ("planning", "ars")

# ── sale averaging of a run (Execute "Average over", user 28-Nov-2026) ─────────
#   sold  ARS: a store x MAJ_CAT x grouping row's SALE_Q / SALE_V / GM_V are averaged over the
#         months it SOLD in (AVG(CASE WHEN SALE_Q <> 0 ...)) - a row selling in 1 of 3 months
#         keeps its whole sale, so the company total runs above sale / months.
#   all   true average: the row's total sale over the preset's months / the number of months.
#         L3M Sep-Nov 2026 RNG_SEG company sale: 401.63 cr (sold) vs 382.07 cr (all = sale fact / 3).
AVG_MODES = ("sold", "all")
# DC Stock (Monthly)'s named locations; any other location at a DC is its OTHER column
DC_NAMED_LGORTS = ("0001", "0014", "0031", "0032", "0033", "0036", "0044", "0099")
DC_PREFIX = "DC:"   # history rows of a DC carry ST_CD 'DC:<code>' (algo adds them to the company row)

# ── ARS VW_MASTER_PRODUCT, rebuilt column for column in db-script 521 ─────────
# Built on ARS_BRONZE.MASTER_PRODUCT (the daily mirror of ARS's own product master),
# so the grouping columns carry ARS's names and values: no GC -> column map needed.
PROD_MASTER = f"{SCHEMA}.VW_MASTER_PRODUCT"
PROD_ARTICLE = "ARTICLE_NUMBER"
PROD_MAJ_CAT = "MAJ_CAT"
PROD_SEG = "SEG"

# ── grouping columns (contrib.py VALID_GROUPING) ───────────────────────────────
VALID_GROUPING = ("CLR", "SZ", "RNG_SEG", "M_VND_CD", "MACRO_MVGR", "MICRO_MVGR", "FAB",
                  "WEAVE_2", "M_YARN_02", "FIT", "BODY")
DEFAULT_GROUPING = "MACRO_MVGR"
# ARS VW_MASTER_PRODUCT types M_VND_CD bigint and every other one varchar; that type is
# what decides numeric vs text merge keys (contrib.py:773) and the 'NA' blank rule.
NUMERIC_GROUPING = frozenset({"M_VND_CD"})
NUMERIC_SQL_TYPES = {"int", "bigint", "smallint", "tinyint", "numeric", "decimal", "float", "real",
                     "money", "smallmoney"}

# ── per-run result tables (contrib.py TABLE_PREFIX) ────────────────────────────
import re as _re

TABLE_PREFIX = "CONT_PERCENTAGE"
RESULT_TABLE_RE = _re.compile(r"^CONT_PERCENTAGE_[A-Z0-9_]+$")

# ── planner-uploaded masters and their keys (ARS Rep_Data primary keys) ───────
MASTER_KEYS: dict[str, list[str]] = {
    "MASTER_STORE_PLAN": ["ST_CD"],
    "MASTER_AVG_DENSITY": ["MAJ_CAT"],
    "MASTER_REV_RNG_SEG": ["MAJ_CAT", "MRP"],
    **{f"MASTER_HIER_{g}": ["MAJ_CAT", g] for g in VALID_GROUPING},
}
