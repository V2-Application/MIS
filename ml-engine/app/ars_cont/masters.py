"""
masters.py — the planner-uploaded masters of the Contribution % (ARS) module.

ARS keeps Master_HIER_<GC>, Master_STORE_PLAN, Master_AVG_DENSITY and MASTER_REV_RNG_SEG
in Rep_Data and planners load them through its generic Upload page: upsert (or delete) by
the table's primary key, stamped with UPLOAD_DATETIME. Same here, against
V2RETAIL.AKS_ARS_CONT, with the keys fixed per table (constants.MASTER_KEYS) instead of
typed by the planner.

Rows arrive already mapped to column names (planning-service parses the workbook). The
whole upload is validated before anything is written; one bad row refuses the file.
"""
from __future__ import annotations

import logging
from typing import Optional

import pandas as pd

from .. import sfdb
from .constants import MASTER_KEYS, SCHEMA
from .jobstate import now_ist

logger = logging.getLogger(__name__)

_NUMERIC_TYPES = {"NUMBER", "FLOAT", "DECIMAL", "INT", "INTEGER", "BIGINT", "DOUBLE", "REAL"}
MAX_ERRORS = 20
# Text columns that hold a NUMBER and are matched as one. ARS stores MRP as text and joins it
# with CAST(... AS decimal(18,2)); the seeded values read '100.0'. An Excel re-save gives
# '100', which a text MERGE would add as a SECOND row for the same price — and the product
# view would then list every article at that MRP twice, doubling its history. So the value
# is stored in the seeded form (Python float text) and compared as a number.
NUMERIC_TEXT = {("MASTER_REV_RNG_SEG", "MRP")}


def _canon_num(v):
    """'100' / '100.00' / 100 -> '100.0'; anything not a number is returned stripped."""
    s = "" if v is None else str(v).strip().replace(",", "")
    try:
        return repr(float(s)) if s else s
    except ValueError:
        return s


def _numberish(spec: dict, col: str) -> bool:
    return col in spec.get("numeric", []) or (spec.get("table"), col) in NUMERIC_TEXT


def _num_ok(v) -> bool:
    if v is None or str(v).strip() == "":
        return True
    try:
        float(str(v).replace(",", ""))
        return True
    except ValueError:
        return False


def validate_master(spec: Optional[dict], rows: list[dict]) -> list[str]:
    """Problems that refuse the upload; [] when it may be written. Pure — no I/O."""
    if not spec:
        return ["Unknown master table"]
    errs: list[str] = []
    cols = set(spec["columns"])
    if not rows:
        return ["The file has no data rows"]
    present = set(rows[0].keys())
    missing = [k for k in spec["keys"] if k not in present]
    if missing:
        return [f"Missing key column(s): {', '.join(missing)}"]
    unknown = sorted(c for c in present if c not in cols and c != "UPLOAD_DATETIME")
    if unknown:
        errs.append(f"Column(s) not in {spec['table']}: {', '.join(unknown)}")
    seen: dict = {}
    for i, r in enumerate(rows, start=2):           # row 1 is the header
        key = tuple(_canon_num(r.get(k)) if _numberish(spec, k) else str(r.get(k) if r.get(k) is not None else "").strip()
                    for k in spec["keys"])
        if any(k == "" for k in key):
            errs.append(f"Row {i}: blank key ({', '.join(spec['keys'])})")
        elif key in seen:
            errs.append(f"Row {i}: duplicate key {' / '.join(key)} (first on row {seen[key]})")
        else:
            seen[key] = i
        for c in spec["numeric"]:
            if c in r and not _num_ok(r[c]):
                errs.append(f"Row {i}: {c} = {r[c]!r} is not a number")
        if len(errs) >= MAX_ERRORS:
            errs.append("… further problems not listed")
            break
    return errs


def master_spec(table: str) -> Optional[dict]:
    """Columns, keys and numeric columns of one master, from Snowflake."""
    table = (table or "").upper()
    if table not in MASTER_KEYS:
        return None
    rows = sfdb.query("SELECT COLUMN_NAME, DATA_TYPE FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
                      "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION",
                      {"t": table}, warehouse="AKS_WH_XS")
    if not rows:
        return None
    cols = [r["COLUMN_NAME"] for r in rows if r["COLUMN_NAME"] != "UPLOAD_DATETIME"]
    numeric = [r["COLUMN_NAME"] for r in rows
               if str(r["DATA_TYPE"]).upper() in _NUMERIC_TYPES and r["COLUMN_NAME"] in cols]
    return {"table": table, "keys": list(MASTER_KEYS[table]), "columns": cols, "numeric": numeric}


def list_masters() -> list[dict]:
    rows = sfdb.query("SELECT TABLE_NAME, ROW_COUNT FROM V2RETAIL.INFORMATION_SCHEMA.TABLES "
                      "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_TYPE = 'BASE TABLE'", warehouse="AKS_WH_XS")
    counts = {r["TABLE_NAME"]: int(r["ROW_COUNT"] or 0) for r in rows}
    out = []
    for t in MASTER_KEYS:
        if t not in counts:
            continue
        last = sfdb.scalar(f"SELECT MAX(UPLOAD_DATETIME) FROM {SCHEMA}.{t}", warehouse="AKS_WH_XS")
        out.append({"table": t, "rows": counts[t], "keys": MASTER_KEYS[t], "last_upload": last})
    return out


def _frame(spec: dict, rows: list[dict]) -> pd.DataFrame:
    cols = [c for c in spec["columns"] if c in rows[0]]
    df = pd.DataFrame([{c: r.get(c) for c in cols} for r in rows], columns=cols)
    for c in cols:
        if c in spec["numeric"]:
            df[c] = pd.to_numeric(df[c].map(lambda v: None if v is None or str(v).strip() == ""
                                            else str(v).replace(",", "")), errors="coerce")
        elif (spec["table"], c) in NUMERIC_TEXT:
            df[c] = df[c].map(lambda v: None if v is None or str(v).strip() == "" else _canon_num(v))
        else:
            df[c] = df[c].map(lambda v: None if v is None or str(v).strip() == "" else str(v).strip())
    return df


def with_keys(spec: Optional[dict], keys: Optional[list]) -> Optional[dict]:
    """``spec`` matched on the planner's chosen key columns instead of the fixed ones.
    None / [] keeps the table's own key. Raises ValueError for a column the table lacks."""
    if not spec or not keys:
        return spec
    ks = list(dict.fromkeys(str(k).strip().upper() for k in keys if str(k).strip()))
    bad = [k for k in ks if k not in spec["columns"]]
    if bad:
        raise ValueError([f"Key column(s) not in {spec['table']}: {', '.join(bad)}"])
    return {**spec, "keys": ks} if ks else spec


def write_master(table: str, rows: list[dict], mode: str = "upsert", keys: Optional[list] = None) -> dict:
    """Upsert or delete ``rows`` by the table's key, or replace the whole table with
    them, in one transaction. Raises
    ValueError with the problems when the upload does not validate."""
    from snowflake.connector.pandas_tools import write_pandas

    spec = with_keys(master_spec(table), keys)
    errs = validate_master(spec, rows)
    if errs:
        raise ValueError(errs)
    if mode not in ("upsert", "delete", "replace"):
        raise ValueError([f"Unknown mode {mode!r}"])
    df = _frame(spec, rows)
    keys = spec["keys"]
    tgt = f"{SCHEMA}.{spec['table']}"
    stamp = now_ist().strftime("%Y-%m-%d %H:%M:%S")
    on = " AND ".join(f"t.{k} = s.{k}" for k in keys)
    with sfdb.session(schema="AKS_ARS_CONT") as conn:
        cur = conn.cursor()
        cur.execute(f"CREATE TEMPORARY TABLE TMP_UPLOAD_{spec['table']} LIKE {tgt}")
        tmp = f"TMP_UPLOAD_{spec['table']}"
        ok, _, n, _ = write_pandas(conn, df, tmp, database="V2RETAIL", schema="AKS_ARS_CONT", chunk_size=50_000)
        if not ok or n != len(df):
            raise RuntimeError(f"staging load wrote {n} of {len(df)} rows")
        cur.execute("BEGIN")
        try:
            if mode == "delete":
                cur.execute(f"DELETE FROM {tgt} t USING {tmp} s WHERE {on}")
                affected = cur.rowcount
            elif mode == "replace":
                # The file becomes the whole table: every old row goes, the file's rows go in.
                # Same transaction, so a failure leaves the old table untouched.
                cur.execute(f"DELETE FROM {tgt}")
                ins_cols = list(df.columns) + ["UPLOAD_DATETIME"]
                cur.execute(f"INSERT INTO {tgt} ({', '.join(ins_cols)}) "
                            f"SELECT {', '.join(df.columns)}, '{stamp}' FROM {tmp}")
                affected = cur.rowcount
            else:
                data_cols = [c for c in df.columns if c not in keys]
                set_sql = ", ".join([f"{c} = s.{c}" for c in data_cols] + [f"UPLOAD_DATETIME = '{stamp}'"])
                ins_cols = list(df.columns) + ["UPLOAD_DATETIME"]
                ins_vals = [f"s.{c}" for c in df.columns] + [f"'{stamp}'"]
                cur.execute(f"MERGE INTO {tgt} t USING {tmp} s ON {on} "
                            f"WHEN MATCHED THEN UPDATE SET {set_sql} "
                            f"WHEN NOT MATCHED THEN INSERT ({', '.join(ins_cols)}) VALUES ({', '.join(ins_vals)})")
                affected = cur.rowcount
            cur.execute("COMMIT")
        except Exception:
            cur.execute("ROLLBACK")
            raise
    logger.info(f"[ars-cont] {mode} {spec['table']} on {'+'.join(keys)}: {len(df)} row(s) in file, {affected} affected")
    return {"table": spec["table"], "mode": mode, "keys": keys, "rows_in_file": len(df), "affected": affected}


def export_master(table: str) -> pd.DataFrame:
    spec = master_spec(table)
    if not spec:
        raise KeyError(table)
    return sfdb.read_dataframe(f"SELECT * FROM {SCHEMA}.{spec['table']} ORDER BY {', '.join(spec['keys'])}")
