"""Load the V2Pulse V2-workspace catalogue into the V2PULSE_* tables.

    cd ml-engine
    venv\\Scripts\\python -m scripts.v2pulse_import <catalog.json> <report_details.json>            (dry run)
    venv\\Scripts\\python -m scripts.v2pulse_import <catalog.json> <report_details.json> --apply    (writes)

Input: the two files exported from v2pulse.v2retail.com by a signed-in admin (09-Dec-2026):
    catalog.json         datasets (admin), masters (admin), report_catalog, report_trees, master_trees,
                         bi_reports (every library report with its definition)
    report_details.json  the rpt.report rows the catalogue endpoint did not return (it stops at 500)

What it writes: the CATALOGUE tables only - DATASET, DASHBOARD, MASTER, REPORT, TREE, FOLDER, ITEM -
each replaced as a whole, all in ONE transaction (a failure leaves the previous catalogue as it was).
Per-user tables (FAVORITE, RECENT, MASTER_VIEW) are never touched. Re-running with a newer export is
the way to refresh the catalogue; folders / entries added in the app's admin page are replaced too.

Run deploy/snowflake/v2pulse_migrate.sql first (it creates the tables).
"""
from __future__ import annotations

import argparse
import csv
import gzip
import json
import re
import sys
import tempfile
import uuid
from pathlib import Path

from app.api import env  # noqa: F401  (loads ml-engine/.env)
from app import sfdb
from app.v2pulse import links, store

COL = re.compile(r"^[A-Z_][A-Z0-9_]*$")
SRC = re.compile(r"^V2RETAIL\.PULSE\.[A-Z0-9_]+$")
J = lambda v: json.dumps(v, ensure_ascii=False, separators=(",", ":"))  # noqa: E731


def _ok_dataset(d: dict) -> bool:
    return bool(SRC.match(d.get("source_object") or "")) and all(COL.match(x.get("col", "")) for x in d["dimensions"]) \
        and all(m.get("agg") in ("ratio", "growth") or COL.match(m.get("col", "")) for m in d["measures"])


def build(cat: dict, details: list[dict]) -> tuple[dict, dict]:
    """Rows per table + a summary of what was skipped and why."""
    skipped: dict = {}

    def skip(why):
        skipped[why] = skipped.get(why, 0) + 1

    datasets = []
    for d in cat["datasets"]:
        if not _ok_dataset(d):
            skip("dataset with a bad source / column name")
            continue
        datasets.append([d["code"], d["name"], d.get("description") or "", d["source_object"], J(d["dimensions"]),
                         J(d["measures"]), d.get("snapshot_dim"), d.get("refresh_note") or "", d.get("status") or "live",
                         int(d.get("cache_seconds") or 900), d.get("updated_at")])
    ds_codes = {r[0] for r in datasets}

    dashboards = []
    for r in cat["bi_reports"]:
        if r.get("dataset") not in ds_codes:
            skip("report whose dataset was skipped")
            continue
        dashboards.append([r["id"].lower(), r["name"], r.get("description") or "", r.get("category") or "General",
                           r.get("status") or "published", r["dataset"], J(r["definition"]), r.get("updated_at")])
    db_ids = {r[0] for r in dashboards}

    masters = []
    for m in cat["masters"]:
        if not SRC.match(m.get("source_object") or ""):
            skip("master with a bad source")
            continue
        cols = [c for c in m.get("columns") or [] if COL.match(str(c.get("name", "")))]
        masters.append([m["code"], m["name"], m.get("description") or "", m.get("layer") or "department",
                        m.get("owner_dept"), m.get("steward_name"), m["source_object"], J(cols), m.get("default_sort"),
                        m.get("refresh_note") or "", m.get("status") or "live", J(m.get("tags") or []),
                        int(m.get("cache_seconds") or 900), m.get("row_count"), m.get("profiled_at"), m.get("updated_at")])
    m_codes = {r[0] for r in masters}

    rep_rows: dict = {}
    for r in list(cat["report_catalog"]) + list(details):
        if r.get("__err") or not r.get("code"):
            skip("report entry that could not be read")
            continue
        tt, ref = links.report_target(r, db_ids, m_codes)
        rep_rows[r["code"]] = [r["code"], r.get("name") or r["code"], r.get("description") or "", r.get("layer"),
                               r.get("owner_dept"), r.get("kind"), r.get("url"), r.get("status") or "live",
                               r.get("matrix"), tt, ref]
    reports = list(rep_rows.values())

    trees, folders, items = [], [], []
    for section, key, meta in (("reports", "report_trees", "report_trees_meta"), ("masters", "master_trees", "master_trees_meta")):
        order = {t["tree"]: (i, t.get("name") or t["tree"]) for i, t in enumerate(cat.get(meta) or [])}
        for tree_id, t in (cat.get(key) or {}).items():
            if not t:
                continue
            if tree_id == "custom:central-reports" or tree_id.lower().endswith("central-reports"):
                skip("CENTRAL-REPORTS tree (MIS workspace presets)")
                continue
            so, name = order.get(tree_id, (999, tree_id))
            trees.append([section, tree_id, name, (so + 1) * 10])
            fids = set()
            for f in t["folders"]:
                fids.add(f["id"])
                folders.append([f["id"], section, tree_id, f.get("parent_id"), f["name"], f.get("description") or "",
                                int(f.get("sort_order") or 100)])
            for i in t["items"]:
                if i["folder_id"] not in fids:
                    skip("entry in a folder that is not in the tree")
                    continue
                kind = i["kind"]
                if kind == "report":
                    code = (i.get("report") or {}).get("code")
                    if code not in rep_rows:
                        skip("report entry without its catalogue row")
                        continue
                    items.append([i["id"], i["folder_id"], "report", code, None, i.get("title"), int(i.get("sort_order") or 100)])
                elif kind == "master":
                    code = (i.get("master") or {}).get("code")
                    if code not in m_codes:
                        skip("master entry without its master")
                        continue
                    items.append([i["id"], i["folder_id"], "master", code, None, i.get("title"), int(i.get("sort_order") or 100)])
                elif kind == "link" and i.get("url"):
                    items.append([i["id"], i["folder_id"], "link", None, i["url"], i.get("title"), int(i.get("sort_order") or 100)])
                else:
                    skip("entry of kind %s" % kind)
    tables = {
        "DATASET": (["CODE", "NAME", "DESCRIPTION", "SOURCE_OBJECT", "DIMENSIONS", "MEASURES", "SNAPSHOT_DIM",
                     "REFRESH_NOTE", "STATUS", "CACHE_SECONDS", "SOURCE_UPDATED_AT"], datasets),
        "DASHBOARD": (["ID", "NAME", "DESCRIPTION", "CATEGORY", "STATUS", "DATASET_CODE", "DEFINITION", "SOURCE_UPDATED_AT"],
                      dashboards),
        "MASTER": (["CODE", "NAME", "DESCRIPTION", "LAYER", "OWNER_DEPT", "STEWARD_NAME", "SOURCE_OBJECT", "COLUMNS",
                    "DEFAULT_SORT", "REFRESH_NOTE", "STATUS", "TAGS", "CACHE_SECONDS", "ROW_COUNT", "PROFILED_AT",
                    "SOURCE_UPDATED_AT"], masters),
        "REPORT": (["CODE", "NAME", "DESCRIPTION", "LAYER", "OWNER_DEPT", "KIND", "URL", "STATUS", "MATRIX",
                    "TARGET_TYPE", "TARGET_REF"], reports),
        "TREE": (["SECTION", "TREE", "NAME", "SORT_ORDER"], trees),
        "FOLDER": (["ID", "SECTION", "TREE", "PARENT_ID", "NAME", "DESCRIPTION", "SORT_ORDER"], folders),
        "ITEM": (["ID", "FOLDER_ID", "KIND", "REF_CODE", "URL", "TITLE", "SORT_ORDER"], items),
    }
    return tables, skipped


def _load(cur, table: str, columns: list[str], rows: list[list]) -> int:
    """Replace a table's rows: DELETE + PUT + COPY on the caller's transaction. Every field quoted, so the
    file format's unenclosed-field escaping never touches JSON text (backslashes stay as they are)."""
    token = f"v2pulse_{table.split('.')[-1].lower()}_{uuid.uuid4().hex[:8]}"
    tmp = Path(tempfile.gettempdir()) / f"{token}.csv.gz"
    with gzip.open(tmp, "wt", compresslevel=1, newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, quoting=csv.QUOTE_ALL, lineterminator="\n")
        w.writerow(columns)
        for r in rows:
            w.writerow(["" if v is None else v for v in r])
    try:
        cur.execute(f"DELETE FROM {table}")
        if not rows:
            return 0
        cur.execute(f"PUT 'file://{str(tmp).replace(chr(92), '/')}' {sfdb.STAGE_UPLOAD}/{token}/ AUTO_COMPRESS = FALSE OVERWRITE = TRUE")
        cur.execute(f"COPY INTO {table} ({', '.join(columns)}) FROM {sfdb.STAGE_UPLOAD}/{token}/ "
                    f"FILE_FORMAT = (FORMAT_NAME = {sfdb._FILE_FORMAT}) ON_ERROR = ABORT_STATEMENT PURGE = TRUE")
        res = cur.fetchall()
        cols = [d[0].upper() for d in cur.description]
        loaded = sum(int(r[cols.index("ROWS_LOADED")] or 0) for r in res) if "ROWS_LOADED" in cols else 0
        if loaded != len(rows):
            raise RuntimeError(f"{table}: staged {len(rows)} rows but COPY loaded {loaded}")
        return loaded
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("catalog")
    ap.add_argument("details")
    ap.add_argument("--apply", action="store_true", help="write (default: dry run)")
    a = ap.parse_args(argv)
    cat = json.loads(Path(a.catalog).read_text(encoding="utf-8"))
    details = json.loads(Path(a.details).read_text(encoding="utf-8")).get("report_details") or []
    tables, skipped = build(cat, details)
    counts = {k: len(v[1]) for k, v in tables.items()}
    targets: dict = {}
    for r in tables["REPORT"][1]:
        targets[r[9]] = targets.get(r[9], 0) + 1
    print("Export taken:", cat.get("exported_at"))
    print("Rows per table:", json.dumps(counts))
    print("Report entries open in:", json.dumps(targets))
    print("Skipped:", json.dumps(skipped) if skipped else "nothing")
    if not a.apply:
        print("\nDry run - nothing written. Add --apply to load.")
        return 0
    conn = sfdb.connect(warehouse=sfdb.READ_WH)
    cur = conn.cursor()
    try:
        cur.execute("BEGIN")
        for k, (cols, rows) in tables.items():
            n = _load(cur, store.T[k], cols, rows)
            print(f"  {store.T[k]}: {n} rows")
        cur.execute(f"INSERT INTO {store.T['IMPORT_LOG']} (exported_at, counts, applied_by) SELECT %s, %s, CURRENT_USER()",
                    (str(cat.get("exported_at") or ""), json.dumps({"rows": counts, "skipped": skipped})))
        cur.execute("COMMIT")
    except BaseException:
        try:
            cur.execute("ROLLBACK")
        except Exception:  # noqa: BLE001
            pass
        raise
    finally:
        cur.close()
        conn.close()
    print("\nLoaded. The app picks the new catalogue up within 5 minutes (or Admin -> Clear cache).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
