"""Bronze -> Silver promote - a port of the part of mis-service/src/db/aksPromote.js the MIS
Store Master uploader uses: the REGISTRY entry for MIS_STORE_MASTER, promote() with a loadId and
loadedCols in MODE.MERGE, and assertQuality().

Only MERGE is ported because it is the only mode a ported caller uses; any other mode raises
rather than guessing. Statements, their order, the report shape and the error texts are Node's.

One promote per logical table at a time (Node's promoteQueue), here a per-table lock: two
overlapping uploads of the same table apply one after the other instead of both inserting.
"""
import threading
import time

from .. import sfdb
from .jsjson import dumps

LOAD_WH = sfdb.COMPUTE_WH          # AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L', as in Node

MERGE, REPLACE_ALL, REPLACE_SCOPE, APPEND, DERIVED = "MERGE", "REPLACE_ALL", "REPLACE_SCOPE", "APPEND", "DERIVED"

REGISTRY = {
    "MIS_STORE_MASTER": {
        "bronze": "BRZ_MIS_STORE_MASTER", "silver": "SLV_MIS_STORE_MASTER",
        "key": ["ST_CD"], "mode": MERGE,
        "upper": ["ST_CD"],
        "verify": {"minRows": 1},
    },
}

LOAD_META = ["LOAD_ID", "LOAD_TS", "SRC_FILE", "LOADED_BY"]

_RESERVED = {
    'ALL', 'ALTER', 'AND', 'ANY', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST',
    'CHECK', 'COLUMN', 'CONNECT', 'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT',
    'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'DELETE',
    'DESC', 'DISTINCT', 'DROP', 'ELSE', 'END', 'EXISTS', 'FALSE', 'FOLLOWING',
    'FOR', 'FROM', 'FULL', 'GRANT', 'GROUP', 'HAVING', 'ILIKE', 'IN', 'INCREMENT',
    'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'LATERAL', 'LEFT',
    'LIKE', 'LOCALTIME', 'LOCALTIMESTAMP', 'MINUS', 'NATURAL', 'NOT', 'NULL',
    'OF', 'ON', 'OR', 'ORDER', 'QUALIFY', 'REGEXP', 'REVOKE', 'RIGHT', 'RLIKE',
    'ROW', 'ROWS', 'SAMPLE', 'SELECT', 'SET', 'SOME', 'START', 'TABLE',
    'TABLESAMPLE', 'THEN', 'TO', 'TRIGGER', 'TRUE', 'TRY_CAST', 'UNION', 'UNIQUE',
    'UPDATE', 'USING', 'VALUES', 'WHEN', 'WHENEVER', 'WHERE', 'WINDOW', 'WITH',
}


def qid(name) -> str:
    """db/snowflake.js q(): quote an identifier only when it cannot be written bare."""
    import re
    n = str(name)
    bare = re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*", n) is not None and n.upper() not in _RESERVED
    return n.upper() if bare else '"' + n.replace('"', '""') + '"'


class PromoteError(Exception):
    def __init__(self, msg, report=None):
        super().__init__(msg)
        self.report = report


def spec(logical: str) -> dict:
    key = str(logical).upper()
    s = REGISTRY.get(key)
    if not s:
        raise RuntimeError(
            f'aksPromote: no registry entry for "{logical}". Add it to REGISTRY in '
            f'planning-service/src/db/aksPromote.js — do NOT write a bespoke MERGE in a route handler.')
    return {"name": key, **s}


_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def promote(logical: str, *, load_id=None, by=None, loaded_cols=None) -> dict:
    k = str(logical or "").upper()
    with _locks_guard:
        lock = _locks.setdefault(k, threading.Lock())
    with lock:
        return _promote_now(logical, load_id=load_id, by=by, loaded_cols=loaded_cols)


def _sc(sql, params=None):
    return sfdb.scalar(sql, params or None, warehouse=LOAD_WH)


def _promote_now(logical, *, load_id, by, loaded_cols):
    s = spec(logical)
    started = time.time()
    loaded_set = {str(c).upper() for c in loaded_cols} if loaded_cols else None
    mode = s["mode"]
    if mode != MERGE:
        raise RuntimeError(f"aksPromote (python): mode {mode} is not ported for {s['name']}")

    bronze_fq = f"{sfdb.BRONZE}.{s['bronze']}"
    silver_fq = f"{sfdb.SILVER}.{s['silver']}"
    from .common import parallel
    bronze_cols, silver_cols = parallel(lambda: sfdb.columns_of("AKS_BRONZE", s["bronze"]),
                                        lambda: sfdb.columns_of("AKS_SILVER", s["silver"]))
    if not bronze_cols:
        raise RuntimeError(f"aksPromote: {bronze_fq} does not exist or has no columns")
    if not silver_cols:
        raise RuntimeError(f"aksPromote: {silver_fq} does not exist or has no columns")

    bronze_set = {c["COLUMN_NAME"].upper() for c in bronze_cols}
    exclude = {c.upper() for c in LOAD_META + list(s.get("exclude") or [])}
    cols = [c["COLUMN_NAME"].upper() for c in silver_cols
            if c["COLUMN_NAME"].upper() in bronze_set and c["COLUMN_NAME"].upper() not in exclude]
    if not cols:
        raise RuntimeError(f"aksPromote: {s['name']} — no common columns between {bronze_fq} and {silver_fq}")
    for k in s["key"]:
        if k.upper() not in cols:
            raise RuntimeError(
                f"aksPromote: {s['name']} — key column {k} is not present in both Bronze and Silver. "
                f"A promote whose key is missing cannot be asserted, so it is refused.")

    TEXT = {"TEXT", "VARCHAR", "CHAR", "STRING"}
    is_text = {c["COLUMN_NAME"].upper(): str(c["DATA_TYPE"]).upper() in TEXT for c in silver_cols}
    trim_cols = {c.upper() for c in (s.get("trim") or s["key"]) if is_text.get(c.upper())}
    upper_cols = {c.upper() for c in (s.get("upper") or []) if is_text.get(c.upper())}
    null_cols = {c.upper() for c in (s.get("blankToNull") or list(trim_cols)) if is_text.get(c.upper())}

    select_list = []
    for c in cols:
        i = qid(c)
        e = f"src.{i}"
        if c in trim_cols:
            e = f"TRIM({e})"
        if c in upper_cols:
            e = f"UPPER({e})"
        if c in null_cols:
            e = f"NULLIF({e}, '')"
        select_list.append(i if e == f"src.{i}" else f"{e} AS {i}")

    q_cols = [qid(c) for c in cols]
    STAMP, STAMP_ALIAS = "UPDATED_AT", "_AKS_STAMP"
    stamp_it = (mode == MERGE and any(c["COLUMN_NAME"].upper() == STAMP for c in silver_cols)
                and STAMP not in bronze_set)
    stamp_expr = "src.LOAD_TS" if "LOAD_TS" in bronze_set else "CURRENT_TIMESTAMP()"
    if stamp_it:
        select_list.append(f"{stamp_expr} AS {STAMP_ALIAS}")

    binds = {}
    if load_id:
        binds["loadId"] = load_id
        source = f"""
      SELECT {', '.join(select_list)}
      FROM {bronze_fq} src
      WHERE src.LOAD_ID = @loadId"""
    else:
        key_ref = ", ".join(qid(k.upper()) for k in s["key"])
        source = f"""
      SELECT {', '.join(select_list)}
      FROM (
        SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY {key_ref}
                    ORDER BY LOAD_TS DESC NULLS LAST) AS _AKS_RN
        FROM {bronze_fq}
      ) src
      WHERE src._AKS_RN = 1"""

    report = {
        "table": s["name"], "mode": mode, "registryMode": s["mode"], "truncatedFirst": False,
        "bronze": bronze_fq, "silver": silver_fq,
        "columns": len(cols), "loadId": load_id, "scope": {},
        "sourceRows": 0, "silverRowsAfter": 0, "assertions": [], "ms": 0,
    }
    report["sourceRows"] = int(_sc(f"SELECT COUNT(*) FROM ({source})", binds) or 0)

    # Pre-apply validation (MERGE: duplicates are de-duplicated, so only NULL keys refuse).
    if report["sourceRows"] > 0:
        pre = []
        for k in (qid(k.upper()) for k in s["key"]):
            n = int(_sc(f"SELECT COUNT(*) FROM ({source}) WHERE {k} IS NULL", binds) or 0)
            if n > 0:
                pre.append(f"{n} incoming row(s) have NULL {k}")
        if pre:
            raise PromoteError(
                f"aksPromote: {s['name']} REJECTED before applying — {'; '.join(pre)}. "
                f"{silver_fq} was NOT modified.",
                {**report, "assertions": [{"name": "pre_apply", "ok": False, "detail": d} for d in pre]})

    key_cols = [c.upper() for c in s["key"]]
    upd_cols = [c for c in cols if c not in key_cols and (loaded_set is None or c in loaded_set)]
    set_cols = [qid(c) for c in upd_cols]
    report["updatedColumns"] = len(upd_cols)
    report["preservedColumns"] = ([c for c in cols if c not in key_cols and c not in loaded_set]
                                  if loaded_set is not None else [])
    q_key = [qid(c) for c in key_cols]
    proj = q_cols + [STAMP_ALIAS] if stamp_it else q_cols
    deduped = f"""
        SELECT {', '.join(proj)} FROM (
          SELECT {', '.join(proj)},
                 ROW_NUMBER() OVER (PARTITION BY {', '.join(q_key)}
                                    ORDER BY 1) AS _RN
          FROM ({source})
        ) WHERE _RN = 1"""
    set_list = [f"tgt.{c} = s.{c}" for c in set_cols] + ([f"tgt.{qid(STAMP)} = s.{STAMP_ALIAS}"] if stamp_it else [])
    ins_cols = q_cols + [qid(STAMP)] if stamp_it else q_cols
    ins_vals = [f"s.{c}" for c in q_cols] + ([f"s.{STAMP_ALIAS}"] if stamp_it else [])
    sfdb.execute(f"""
        MERGE INTO {silver_fq} tgt
        USING ({deduped}) s
          ON {' AND '.join(f'tgt.{k} = s.{k}' for k in q_key)}
        WHEN MATCHED THEN UPDATE SET {', '.join(set_list) or f'tgt.{q_key[0]} = s.{q_key[0]}'}
        WHEN NOT MATCHED THEN INSERT ({', '.join(ins_cols)}) VALUES ({', '.join(ins_vals)})""",
                 binds, warehouse=LOAD_WH)

    report["silverRowsAfter"] = int(_sc(f"SELECT COUNT(*) FROM {silver_fq}") or 0)
    text_cols = {c for c, t in is_text.items() if t}
    report["assertions"].extend(assert_quality(s, silver_fq, report, text_cols))
    failed = [a for a in report["assertions"] if not a["ok"]]
    if failed:
        raise PromoteError(
            f"aksPromote: {s['name']} promoted but FAILED data-quality assertions — "
            + "; ".join(f"{f['name']}: {f['detail']}" for f in failed)
            + ". Snowflake does not enforce UNIQUE, so this assertion IS the constraint. "
              "Treat this as a FAILED upload, not a warning.", report)
    report["ms"] = int((time.time() - started) * 1000)
    return report


def assert_quality(s, silver_fq, report, text_cols):
    out = []
    keys = [c.upper() for c in s["key"]]
    qk = [qid(k) for k in keys]
    dup = sfdb.query(f"""
    SELECT {', '.join(qk)}, COUNT(*) AS N
    FROM {silver_fq}
    GROUP BY {', '.join(qk)}
    HAVING COUNT(*) > 1
    ORDER BY N DESC
    LIMIT 5""", None, warehouse=LOAD_WH)
    out.append({"name": "unique_key", "ok": False,
                "detail": f"{len(dup)}+ duplicate key group(s) on ({', '.join(keys)}), worst N={dup[0]['N']}: "
                          + dumps(dict(dup[0]))}
               if dup else {"name": "unique_key", "ok": True, "detail": f"({', '.join(keys)}) is unique"})
    for k in keys:
        n = int(_sc(f"SELECT COUNT(*) FROM {silver_fq} WHERE {qid(k)} IS NULL ") or 0)
        out.append({"name": f"key_not_null:{k}", "ok": False, "detail": f"{n} row(s) have NULL {k}"} if n > 0
                   else {"name": f"key_not_null:{k}", "ok": True, "detail": "no NULL key values"})
    for k in [c.upper() for c in (s.get("trim") or s["key"]) if c.upper() in (text_cols or set())]:
        n = int(_sc(f"SELECT COUNT(*) FROM {silver_fq} WHERE {qid(k)} <> TRIM({qid(k)}) ") or 0)
        out.append({"name": f"trimmed:{k}", "ok": False, "detail": f"{n} row(s) still have leading/trailing spaces in {k}"}
                   if n > 0 else {"name": f"trimmed:{k}", "ok": True, "detail": "no padded values"})
    v = s.get("verify") or {}
    if v.get("minRows") is not None:
        m = v["minRows"]
        got = report["silverRowsAfter"]
        out.append({"name": "min_rows", "ok": True, "detail": f"{got} >= {m}"} if got >= m
                   else {"name": "min_rows", "ok": False, "detail": f"only {got} row(s) in Silver, expected at least {m}"})
    return out
