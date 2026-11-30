# -*- coding: utf-8 -*-
"""
ars_cont_seed.py — one-off copy of the ARS Contribution % masters and settings into
Snowflake V2RETAIL.AKS_ARS_CONT, so the DFS module starts from what planners use today.

READ-ONLY on ARS (ARSDBPRO via the .28 linked server, OPENQUERY). After this, planners
maintain the masters through the module's Masters screen; re-running would overwrite
their uploads, so it refuses when any master already has rows unless --force.

    venv/Scripts/python.exe scripts/ars_cont_seed.py            # dry run: ARS row counts
    venv/Scripts/python.exe scripts/ars_cont_seed.py --yes      # copy
"""
from __future__ import annotations

import argparse
import os
import sys

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import db, sfdb  # noqa: E402
from app.ars_cont.constants import MASTER_KEYS, SCHEMA, VALID_GROUPING  # noqa: E402

# ARS table -> our table. ARS spells the hierarchy tables in two cases.
MASTERS = {"Master_STORE_PLAN": "MASTER_STORE_PLAN", "Master_AVG_DENSITY": "MASTER_AVG_DENSITY",
           "MASTER_REV_RNG_SEG": "MASTER_REV_RNG_SEG",
           **{f"Master_HIER_{g}": f"MASTER_HIER_{g}" for g in VALID_GROUPING}}
CONFIG = {"Cont_presets": "CONT_PRESETS", "Cont_mappings": "CONT_MAPPINGS",
          "Cont_mapping_assignments": "CONT_MAPPING_ASSIGNMENTS"}


def ars_frame(table: str) -> pd.DataFrame:
    conn = db.get_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT * FROM OPENQUERY(ARSDBPRO, 'SELECT * FROM Rep_Data.dbo.[{table}]')")
        cols = [c[0].upper() for c in cur.description]
        return pd.DataFrame.from_records([tuple(r) for r in cur.fetchall()], columns=cols)
    finally:
        conn.close()


def our_columns(table: str) -> dict:
    rows = sfdb.query("SELECT COLUMN_NAME, DATA_TYPE FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
                      "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = @t", {"t": table})
    return {r["COLUMN_NAME"]: str(r["DATA_TYPE"]).upper() for r in rows}


def shape(df: pd.DataFrame, cols: dict) -> pd.DataFrame:
    keep = [c for c in df.columns if c in cols]
    out = df[keep].copy()
    for c in keep:
        if cols[c] in ("NUMBER", "FLOAT"):
            out[c] = pd.to_numeric(out[c], errors="coerce")
        elif cols[c] == "BOOLEAN":
            out[c] = out[c].map(lambda v: None if v is None else bool(v))
        elif cols[c] == "DATE":
            out[c] = pd.to_datetime(out[c], errors="coerce").dt.date
        elif cols[c].startswith("TIMESTAMP"):
            out[c] = pd.to_datetime(out[c], errors="coerce").dt.strftime("%Y-%m-%d %H:%M:%S")
        else:
            out[c] = out[c].map(lambda v: None if v is None or (isinstance(v, float) and pd.isna(v)) else str(v))
    return out


def load(table: str, df: pd.DataFrame) -> int:
    from snowflake.connector.pandas_tools import write_pandas
    with sfdb.session(schema="AKS_ARS_CONT") as conn:
        cur = conn.cursor()
        cur.execute("BEGIN")
        cur.execute(f"DELETE FROM {SCHEMA}.{table}")
        if len(df):
            ok, _, n, _ = write_pandas(conn, df, table, database="V2RETAIL", schema="AKS_ARS_CONT",
                                       chunk_size=50_000, auto_create_table=False)
            if not ok or n != len(df):
                cur.execute("ROLLBACK")
                raise RuntimeError(f"{table}: wrote {n} of {len(df)}")
        cur.execute("COMMIT")
    return int(sfdb.scalar(f"SELECT COUNT(*) FROM {SCHEMA}.{table}"))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--yes", action="store_true")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    frames = {}
    for src, dst in {**MASTERS, **CONFIG}.items():
        df = ars_frame(src)
        frames[dst] = df
        print(f"{src:28s} -> {dst:28s} {len(df):>9,} row(s) in ARS")
    if not args.yes:
        print("\nDry run. Re-run with --yes to copy.")
        return 0

    filled = [t for t in MASTERS.values() if int(sfdb.scalar(f"SELECT COUNT(*) FROM {SCHEMA}.{t}") or 0) > 0]
    if filled and not args.force:
        print(f"\nRefusing: {', '.join(filled)} already have rows (planner uploads?). Pass --force to overwrite.")
        return 1

    bad = 0
    for dst, df in frames.items():
        cols = our_columns(dst)
        out = shape(df, cols)
        if dst == "CONT_MAPPING_ASSIGNMENTS" and "IS_ACTIVE" in out.columns:
            out["IS_ACTIVE"] = out["IS_ACTIVE"].fillna(False)
        if dst in MASTER_KEYS:
            dup = out.duplicated(subset=MASTER_KEYS[dst]).sum()
            if dup:
                print(f"WARN {dst}: {dup} duplicate key row(s) in ARS")
        n = load(dst, out)
        ok = n == len(df)
        bad += not ok
        print(f"{'OK  ' if ok else 'FAIL'} {dst}: ARS {len(df):,} -> Snowflake {n:,}")
    if "CONT_MAPPING_ASSIGNMENTS" in frames and len(frames["CONT_MAPPING_ASSIGNMENTS"]):
        mx = int(sfdb.scalar(f"SELECT COALESCE(MAX(ID), 0) FROM {SCHEMA}.CONT_MAPPING_ASSIGNMENTS"))
        sfdb.execute(f"CREATE OR REPLACE SEQUENCE {SCHEMA}.SEQ_CONT_ASSIGN START = {mx + 1}")
        sfdb.execute(f"ALTER TABLE {SCHEMA}.CONT_MAPPING_ASSIGNMENTS ALTER COLUMN ID "
                     f"SET DEFAULT {SCHEMA}.SEQ_CONT_ASSIGN.NEXTVAL")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
