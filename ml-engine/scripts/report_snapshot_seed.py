"""Register example reports in Report Snapshots (idempotent: a report whose name exists is left alone).

    venv\\Scripts\\python -m scripts.report_snapshot_seed            (dry run: prints what would be added)
    venv\\Scripts\\python -m scripts.report_snapshot_seed --apply    (registers them)

1. STORE-MASTER-DAILY    the MIS store master TABLE AKS_SILVER.SLV_MIS_STORE_MASTER (632 rows), copied as is
                         as a daily snapshot kept 90 days. Cheap, ACTIVE.
2. DAY-WISE-RXL-SUMMARY  the Reports-builder view SILVER.VW_MIS_DAY_WISE_RXL_SUMMARY, snapshotted as is.
3. DC-MJ                 the Reports-builder view SILVER.VW_MIS_DC_MJ (631 columns), full refresh.

All three are EXISTING sources: this page copies what the builders and masters already keep and never
writes their SQL (09-Dec-2026, owner). 2 and 3 are registered INACTIVE: each re-aggregates the day-wise sale and stock facts, which costs warehouse credits
(AKS_RM). Switch one on in the page once its daily cost is agreed. Nothing here creates a view or table;
the first run does.
"""
from __future__ import annotations

import argparse

from app.report_snapshot import store as S


SEEDS = [
    {"REPORT_NAME": "STORE-MASTER-DAILY", "CATEGORY": "Masters",
     "DESCRIPTION": "Daily copy of the MIS store master table (AKS_SILVER.SLV_MIS_STORE_MASTER), kept 90 days.",
     "VIEW_MODE": "EXISTING", "VIEW_DATABASE": "V2RETAIL", "VIEW_SCHEMA": "AKS_SILVER",
     "VIEW_NAME": "SLV_MIS_STORE_MASTER", "TARGET_DATABASE": "V2RETAIL", "TARGET_SCHEMA": "REPORTING",
     "TARGET_TABLE": "T_MIS_STORE_MASTER", "LOAD_MODE": "DAILY_SNAPSHOT", "RETENTION_DAYS": 90,
     "RUN_ORDER": 10, "IS_ACTIVE": True},
    {"REPORT_NAME": "DAY-WISE-RXL-SUMMARY", "CATEGORY": "MIS Reports",
     "DESCRIPTION": "Reports-builder view, snapshotted as is. Inactive until its daily cost is agreed.",
     "VIEW_MODE": "EXISTING", "VIEW_DATABASE": "V2RETAIL", "VIEW_SCHEMA": "SILVER",
     "VIEW_NAME": "VW_MIS_DAY_WISE_RXL_SUMMARY", "TARGET_DATABASE": "V2RETAIL", "TARGET_SCHEMA": "REPORTING",
     "TARGET_TABLE": "T_MIS_DAY_WISE_RXL_SUMMARY", "LOAD_MODE": "DAILY_SNAPSHOT", "RETENTION_DAYS": 30,
     "RUN_ORDER": 20, "IS_ACTIVE": False},
    {"REPORT_NAME": "DC-MJ", "CATEGORY": "MIS Reports",
     "DESCRIPTION": "Reports-builder view, latest copy only. Inactive until its daily cost is agreed.",
     "VIEW_MODE": "EXISTING", "VIEW_DATABASE": "V2RETAIL", "VIEW_SCHEMA": "SILVER", "VIEW_NAME": "VW_MIS_DC_MJ",
     "TARGET_DATABASE": "V2RETAIL", "TARGET_SCHEMA": "REPORTING", "TARGET_TABLE": "T_MIS_DC_MJ",
     "LOAD_MODE": "FULL_REFRESH", "RETENTION_DAYS": 0, "RUN_ORDER": 30, "IS_ACTIVE": False},
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    S.ensure_tables()
    have = {r["REPORT_NAME"].upper() for r in S.list_reports()}
    for seed in SEEDS:
        name = seed["REPORT_NAME"]
        if name.upper() in have:
            print(f"  = {name} (already registered)")
            continue
        if not a.apply:
            S.normalise(seed, None)              # every check the API makes, without writing
            print(f"  + {name} -> {seed['TARGET_SCHEMA']}.{seed['TARGET_TABLE']} ({seed['LOAD_MODE']}, "
                  f"{'active' if seed['IS_ACTIVE'] else 'inactive'})")
            continue
        rep = S.create_report(seed, "seed-script")
        print(f"  + {name} registered as report {rep['REPORT_ID']}")
    if not a.apply:
        print("dry run - pass --apply to register")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
