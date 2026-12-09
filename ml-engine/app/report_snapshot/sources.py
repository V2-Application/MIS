"""Snapshot sources: the views the Report Builders already keep, plus the MIS masters.

Report Snapshots copies these objects as they are - it never writes their SQL (09-Dec-2026, owner). Each
builder keeps its saved reports in a BRONZE.*_DEF table and publishes one view per report in
V2RETAIL.SILVER, named from the report's slug by that builder's own view_name(). The names below mirror
those functions, and every candidate is then checked against INFORMATION_SCHEMA, so the picker only offers
objects that really exist.

TNA reports have no view (every run is computed by sf_tna), so they cannot be snapshotted here.
Read only: nothing in this module writes to Snowflake.
"""
import re

from .. import sfdb

DB = "V2RETAIL"
VIEW_SCHEMA = "SILVER"


def _lower_ident(slug: str) -> str:          # sf_mis_report._view_name / sf_inv_report._view_name
    return re.sub(r"[^A-Za-z0-9_]", "_", str(slug or "").strip().lower()).upper()[:100]


def _upper_ident(slug: str) -> str:          # sf_day_trend / sf_var_po_report / sf_var_po_pend_report / sf_alloc_report
    return re.sub(r"[^A-Z0-9]+", "_", str(slug or "").upper()).strip("_")


# key, label (as in the sidebar), definition table, view prefix, slug -> identifier, heavy (re-aggregates facts)
BUILDERS = (
    ("mis", "MIS Reports", f"{DB}.BRONZE.MIS_REPORT_DEF", "VW_MIS_", _lower_ident, True),
    ("inv", "Inventory Reports", f"{DB}.BRONZE.MIS_INV_REPORT_DEF", "VW_INV_", _lower_ident, True),
    ("dt", "Day Wise Trend Reports", f"{DB}.BRONZE.MIS_DAY_TREND_REPORT_DEF", "VW_DT_", _upper_ident, True),
    ("var_po", "PO Variant Reports", f"{DB}.BRONZE.MIS_VAR_PO_REPORT_DEF", "VW_VAR_PO_", _upper_ident, False),
    ("po_pend", "PO Pending Reports", f"{DB}.BRONZE.MIS_VAR_PO_PEND_REPORT_DEF", "VW_PO_PEND_", _upper_ident, False),
    ("alloc", "Allocation Reports", f"{DB}.BRONZE.MIS_ALLOC_REPORT_DEF", "VW_ALC_", _upper_ident, False),
)

# The MIS masters (Masters & Admin). Store Master is a table; Product Master a view over SAP (every article).
MASTERS = (
    {"name": "STORE-MASTER", "label": "Store Master", "schema": "AKS_SILVER", "object": "SLV_MIS_STORE_MASTER",
     "description": "MIS store master (Masters & Admin > Store Master)", "heavy": False},
    {"name": "PRODUCT-MASTER", "label": "Product Master", "schema": "SILVER", "object": "VW_PRODUCT_MASTER",
     "description": "One row per 13-digit article (Masters & Admin > Product Master) - large", "heavy": True},
)


def target_for(name: str) -> str:
    """Static table name for a report name: T_<NAME> with every non-identifier run as one underscore."""
    return ("T_" + re.sub(r"[^A-Z0-9]+", "_", str(name or "").upper()).strip("_"))[:255]


def catalogue(registered: list[dict], warehouse: str | None = None) -> dict:
    """Every snapshot-able source, grouped as in the sidebar, each marked with the report already copying it."""
    used = {(r["VIEW_DATABASE"], r["VIEW_SCHEMA"], r["VIEW_NAME"]): r["REPORT_NAME"] for r in registered}

    objects = sfdb.query(
        f"""SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ROW_COUNT, LAST_ALTERED
              FROM {DB}.INFORMATION_SCHEMA.TABLES
             WHERE (TABLE_SCHEMA = @vs AND TABLE_TYPE = 'VIEW'
                    AND (STARTSWITH(TABLE_NAME, 'VW_MIS_') OR STARTSWITH(TABLE_NAME, 'VW_INV_')
                         OR STARTSWITH(TABLE_NAME, 'VW_DT_') OR STARTSWITH(TABLE_NAME, 'VW_VAR_PO_')
                         OR STARTSWITH(TABLE_NAME, 'VW_PO_PEND_') OR STARTSWITH(TABLE_NAME, 'VW_ALC_')
                         OR TABLE_NAME = 'VW_PRODUCT_MASTER'))
                OR (TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = 'SLV_MIS_STORE_MASTER')""",
        {"vs": VIEW_SCHEMA}, warehouse=warehouse)
    exists = {(o["TABLE_SCHEMA"], o["TABLE_NAME"]): o for o in objects}

    def item(name, label, desc, schema, obj, heavy, builder, slug=None, owner=None, shared=None):
        o = exists.get((schema, obj))
        return {"name": name, "label": label, "description": desc or "", "builder": builder, "slug": slug,
                "database": DB, "schema": schema, "object": obj, "objectType": (o or {}).get("TABLE_TYPE"),
                "exists": o is not None, "rows": (o or {}).get("ROW_COUNT"),
                "lastAltered": str((o or {}).get("LAST_ALTERED") or "") or None,
                "heavy": heavy, "owner": owner, "shared": shared,
                "registeredAs": used.get((DB, schema, obj)), "target": target_for(name)}

    groups = []
    for key, label, tbl, prefix, ident, heavy in BUILDERS:
        try:
            defs = sfdb.query(f"""SELECT SLUG, NAME, DESCRIPTION, IS_SHARED, CREATED_BY FROM {tbl}
                                   WHERE IS_DELETED = FALSE ORDER BY UPPER(NAME)""", warehouse=warehouse)
        except Exception as e:  # noqa: BLE001 - a builder whose table is missing just shows nothing
            groups.append({"key": key, "label": label, "items": [], "error": str(e).splitlines()[0][:200]})
            continue
        items = []
        for d in defs:
            obj = prefix + ident(d["SLUG"])
            items.append(item(str(d["NAME"] or d["SLUG"]).upper(), d["NAME"], d["DESCRIPTION"], VIEW_SCHEMA, obj,
                              heavy, key, slug=d["SLUG"], owner=d["CREATED_BY"], shared=bool(d["IS_SHARED"])))
        groups.append({"key": key, "label": label, "items": items})
    groups.append({"key": "masters", "label": "Masters", "items": [
        item(m["name"], m["label"], m["description"], m["schema"], m["object"], m["heavy"], "masters")
        for m in MASTERS]})
    return {"groups": groups,
            "note": "TNA reports have no Snowflake view (each run is calculated live), so they are not listed."}
