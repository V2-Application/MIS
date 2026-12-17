"""Custom Report Builder: catalogue, key map, reports, versions, validations and audit (V2RETAIL.APP_OPS.CR_*).

Every value is a bind parameter. Object names placed into SQL are the constant table names below, or
catalogue objects checked by sqlguard.ident() when they were added (and again in fqn()).
"""
from __future__ import annotations

import json
import logging
import os
import threading
from pathlib import Path

from .. import sfdb
from ..report_snapshot import sqlguard as G
from ..report_snapshot import store as RS
from . import CrError
from . import model as M

log = logging.getLogger("custom-report")

SCHEMA = os.getenv("CUSTOM_REPORT_SCHEMA") or "V2RETAIL.APP_OPS"
T = {k: f"{SCHEMA}.CR_{k}" for k in ("DATASET", "RELATIONSHIP", "REPORT", "REPORT_VERSION", "VALIDATION_RUN", "AUDIT")}
SEQ = f"{SCHEMA}.SEQ_CR"
_WH = sfdb.READ_WH
_DDL_FILE = Path(__file__).resolve().parents[3] / "deploy" / "snowflake" / "custom_reports.sql"
_ready = False
_ready_lock = threading.Lock()

# Columns that mean the same thing wherever they appear: suggested as join keys by name.
BUSINESS_KEYS = ("ST_CD", "STORE_CODE", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "GEN_ART", "MAJ_CAT", "DIV", "SUB_DIV",
                 "SEG", "CLR", "SZ", "VENDOR_CODE", "PO_NO", "DC_CD", "HUB_CD", "ZONE", "REG", "STATE", "CITY",
                 "MACRO_MVGR", "MVGR", "BRAND", "DATE", "BILL_DATE", "SALE_DATE")


def ensure_tables() -> None:
    global _ready
    if _ready:
        return
    with _ready_lock:
        if _ready:
            return
        text = _DDL_FILE.read_text(encoding="utf-8")
        if SCHEMA != "V2RETAIL.APP_OPS":
            text = text.replace("V2RETAIL.APP_OPS.", f"{SCHEMA}.")
        body = "\n".join(ln for ln in text.splitlines() if not ln.lstrip().startswith("--"))
        for stmt in (s.strip() for s in body.split(";")):
            if stmt:
                sfdb.execute(stmt, warehouse=_WH)
        _ready = True
        log.info("[custom-report] tables ready in %s", SCHEMA)


def _q(sql, params=None):
    ensure_tables()
    return [RS.as_dict(r) for r in sfdb.query(sql, params or {}, warehouse=_WH)]


def _x(sql, params=None) -> int:
    ensure_tables()
    return sfdb.execute(sql, params or {}, warehouse=_WH)


def _next_id() -> int:
    ensure_tables()
    return int(sfdb.scalar(f"SELECT {SEQ}.NEXTVAL AS ID", warehouse=_WH))


def keys(value) -> list[str]:
    """'A, B' -> ['A', 'B'] (column names as Snowflake returns them; spaces inside names are kept)."""
    return [k.strip() for k in str(value or "").split(",") if k.strip()]


# ── audit ────────────────────────────────────────────────────────────────────────────────────────
def audit(obj_type: str, obj_id, action: str, user: str, ip=None, detail=None) -> None:
    try:
        _x(f"""INSERT INTO {T['AUDIT']} (OBJECT_TYPE, OBJECT_ID, ACTION, ACTED_BY, IP, DETAIL_JSON)
               SELECT @t, @o, @a, @u, @ip, @d""",
           {"t": obj_type, "o": int(obj_id) if obj_id is not None else None, "a": action[:40], "u": user,
            "ip": (ip or "")[:64] or None, "d": json.dumps(detail, default=str)[:100000] if detail is not None else None})
    except Exception as e:  # noqa: BLE001
        log.error("[custom-report] audit %s %s %s failed: %s", obj_type, obj_id, action, e)


def audit_trail(obj_type: str, obj_id: int, limit: int = 100) -> list[dict]:
    return _q(f"""SELECT AUDIT_ID, ACTION, ACTED_BY, ACTED_ON, DETAIL_JSON FROM {T['AUDIT']}
                  WHERE OBJECT_TYPE = @t AND OBJECT_ID = @o ORDER BY ACTED_ON DESC LIMIT {int(limit)}""",
              {"t": obj_type, "o": int(obj_id)})


# ── catalogue ────────────────────────────────────────────────────────────────────────────────────
def datasets(include_inactive: bool = False) -> list[dict]:
    where = "" if include_inactive else "WHERE IS_ACTIVE = TRUE"
    return _q(f"SELECT * FROM {T['DATASET']} {where} ORDER BY GROUP_NAME, LABEL")


def dataset(ds_id: int) -> dict:
    rows = _q(f"SELECT * FROM {T['DATASET']} WHERE DATASET_ID = @i", {"i": int(ds_id)})
    if not rows:
        raise CrError(404, f"Dataset {ds_id} not found.")
    return rows[0]


def fqn(d: dict) -> str:
    return G.fqn(d["OBJ_DATABASE"], d["OBJ_SCHEMA"], d["OBJ_NAME"])


def columns_of(d: dict) -> list[dict]:
    """[{name, type, family}] of a catalogue object, in its column order (INFORMATION_SCHEMA: no warehouse
    compile, fast). Validation compiles the report anyway, so a stale view is still caught there."""
    db = G.database(d["OBJ_DATABASE"])
    rows = sfdb.query(f"""SELECT COLUMN_NAME, DATA_TYPE FROM {db}.INFORMATION_SCHEMA.COLUMNS
                          WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @n ORDER BY ORDINAL_POSITION""",
                      {"s": d["OBJ_SCHEMA"], "n": d["OBJ_NAME"]}, warehouse=_WH)
    return [{"name": r["COLUMN_NAME"], "type": r["DATA_TYPE"], "family": M.family(r["DATA_TYPE"])} for r in rows]


def meta_for(ids, cache: dict | None = None) -> dict:
    """{dataset_id: {fqn, label, heavy, keys, keyUnique, columns: {name: family}}} for the model's datasets.
    Inactive or unknown ids are left out, so the model check reports them. `cache` (one request) avoids
    reading a dataset's columns twice."""
    out = {}
    for i in {int(x) for x in ids if x is not None}:
        if cache is not None and i in cache:
            if cache[i] is not None:
                out[i] = cache[i]
            continue
        if cache is not None:
            cache[i] = None
        try:
            d = dataset(i)
        except CrError:
            continue
        if not d.get("IS_ACTIVE"):
            continue
        out[i] = {"fqn": fqn(d), "label": d["LABEL"], "heavy": bool(d.get("HEAVY")), "keys": keys(d.get("KEY_COLUMNS")),
                  "keyUnique": d.get("KEY_UNIQUE"), "columns": {c["name"]: c["family"] for c in columns_of(d)}}
        if cache is not None:
            cache[i] = out[i]
    return out


def search_objects(text: str, limit: int = 50) -> list[dict]:
    """Admin 'Add dataset': V2RETAIL tables / views whose name contains the text."""
    s = str(text or "").strip().upper()
    if len(s) < 3:
        raise CrError(400, "Type at least 3 letters of the table or view name.")
    return _q(f"""SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ROW_COUNT, LAST_ALTERED FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
                  WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA' AND CONTAINS(TABLE_NAME, @s)
                  ORDER BY IFF(TABLE_SCHEMA IN ('SILVER','AKS_SILVER','GOLD','AKS_GOLD','REPORTING'), 0, 1), TABLE_NAME
                  LIMIT {max(1, min(int(limit), 200))}""", {"s": s})


def save_dataset(body: dict, user: str, ip=None, ds_id: int | None = None) -> dict:
    old = dataset(ds_id) if ds_id else {}
    pick = lambda k, d=None: body.get(k) if body.get(k) is not None else old.get(k, d)  # noqa: E731
    label = str(pick("LABEL", "") or "").strip()
    if not label or len(label) > 120:
        raise CrError(400, "Label is required (up to 120 characters).")
    db = G.database(pick("OBJ_DATABASE", "V2RETAIL"))
    sch = G.ident(pick("OBJ_SCHEMA"), "Schema")
    name = G.ident(pick("OBJ_NAME"), "Object name")
    if RS.object_type(db, sch, name) is None:
        raise CrError(400, f"{db}.{sch}.{name} does not exist (or this app cannot see it).")
    dup = _q(f"""SELECT LABEL FROM {T['DATASET']} WHERE OBJ_DATABASE = @d AND OBJ_SCHEMA = @s AND OBJ_NAME = @n
                 AND (@x IS NULL OR DATASET_ID <> @x)""", {"d": db, "s": sch, "n": name, "x": ds_id})
    if dup:
        raise CrError(409, f"{db}.{sch}.{name} is already in the catalogue as '{dup[0]['LABEL']}'.")
    cols = {c["name"] for c in columns_of({"OBJ_DATABASE": db, "OBJ_SCHEMA": sch, "OBJ_NAME": name})}
    kc = keys(pick("KEY_COLUMNS", ""))
    bad = [k for k in kc if k not in cols]
    if bad:
        raise CrError(400, "Key column(s) not in the object: " + ", ".join(bad))
    vals = {"LABEL": label, "GROUP_NAME": (str(pick("GROUP_NAME", "") or "").strip()[:60] or None),
            "DESCRIPTION": (str(pick("DESCRIPTION", "") or "").strip()[:1000] or None),
            "OBJ_DATABASE": db, "OBJ_SCHEMA": sch, "OBJ_NAME": name, "KEY_COLUMNS": ", ".join(kc) or None,
            "HEAVY": bool(pick("HEAVY", False)), "IS_ACTIVE": bool(pick("IS_ACTIVE", True))}
    keys_changed = ds_id and (kc != keys(old.get("KEY_COLUMNS")) or (db, sch, name) != (old.get("OBJ_DATABASE"), old.get("OBJ_SCHEMA"), old.get("OBJ_NAME")))
    if ds_id:
        sets = ", ".join(f"{k} = @{k}" for k in vals)
        extra = ", KEY_UNIQUE = NULL, VERIFIED_ON = NULL, VERIFY_NOTE = NULL" if keys_changed else ""
        _x(f"UPDATE {T['DATASET']} SET {sets}{extra}, UPDATED_BY = @BY, UPDATED_ON = CURRENT_TIMESTAMP() WHERE DATASET_ID = @ID",
           {**vals, "BY": user, "ID": int(ds_id)})
        audit("DATASET", ds_id, "UPDATE", user, ip, vals)
        return dataset(ds_id)
    new_id = _next_id()
    cols_sql = ", ".join(["DATASET_ID", *vals, "CREATED_BY"])
    _x(f"INSERT INTO {T['DATASET']} ({cols_sql}) SELECT @ID, {', '.join('@' + k for k in vals)}, @BY",
       {**vals, "ID": new_id, "BY": user})
    audit("DATASET", new_id, "CREATE", user, ip, vals)
    return dataset(new_id)


def set_dataset_verify(ds_id: int, unique, note: str) -> None:
    _x(f"""UPDATE {T['DATASET']} SET KEY_UNIQUE = @u, VERIFIED_ON = CURRENT_TIMESTAMP(), VERIFY_NOTE = @n
           WHERE DATASET_ID = @i""", {"u": unique, "n": note[:2000], "i": int(ds_id)})


# ── key map ──────────────────────────────────────────────────────────────────────────────────────
def relationships(ds_ids=None, include_inactive: bool = False) -> list[dict]:
    where, p = ["1 = 1" if include_inactive else "r.IS_ACTIVE = TRUE"], {}
    if ds_ids:
        ids = [int(i) for i in ds_ids]
        p.update({f"i{n}": v for n, v in enumerate(ids)})
        inl = ", ".join(f"@i{n}" for n in range(len(ids)))
        where.append(f"(r.LEFT_DATASET_ID IN ({inl}) OR r.RIGHT_DATASET_ID IN ({inl}))")
    return _q(f"""SELECT r.*, l.LABEL AS LEFT_LABEL, rt.LABEL AS RIGHT_LABEL FROM {T['RELATIONSHIP']} r
                  JOIN {T['DATASET']} l ON l.DATASET_ID = r.LEFT_DATASET_ID
                  JOIN {T['DATASET']} rt ON rt.DATASET_ID = r.RIGHT_DATASET_ID
                  WHERE {' AND '.join(where)} ORDER BY l.LABEL, rt.LABEL""", p)


def relationship(rel_id: int) -> dict:
    rows = _q(f"SELECT * FROM {T['RELATIONSHIP']} WHERE REL_ID = @i", {"i": int(rel_id)})
    if not rows:
        raise CrError(404, f"Relationship {rel_id} not found.")
    return rows[0]


def save_relationship(body: dict, user: str, ip=None, rel_id: int | None = None) -> dict:
    old = relationship(rel_id) if rel_id else {}
    pick = lambda k: body.get(k) if body.get(k) is not None else old.get(k)  # noqa: E731
    left, right = dataset(int(pick("LEFT_DATASET_ID"))), dataset(int(pick("RIGHT_DATASET_ID")))
    if left["DATASET_ID"] == right["DATASET_ID"]:
        raise CrError(400, "Pick two different datasets.")
    lk, rk = keys(pick("LEFT_COLUMNS")), keys(pick("RIGHT_COLUMNS"))
    if not lk or len(lk) != len(rk):
        raise CrError(400, "Map the same number of key columns on both sides (at least one).")
    lc = {c["name"]: c["family"] for c in columns_of(left)}
    rc = {c["name"]: c["family"] for c in columns_of(right)}
    for a, b in zip(lk, rk):
        if a not in lc or b not in rc:
            raise CrError(400, f"{a if a not in lc else b} is not a column of its dataset.")
        if M.key_compat(lc[a], rc[b]) is None:
            raise CrError(400, f"{left['LABEL']}.{a} is {lc[a]} but {right['LABEL']}.{b} is {rc[b]} - keys must be the same type "
                               "(text with a number is allowed: compared as text).")
    vals = {"LEFT_DATASET_ID": int(left["DATASET_ID"]), "LEFT_COLUMNS": ", ".join(lk),
            "RIGHT_DATASET_ID": int(right["DATASET_ID"]), "RIGHT_COLUMNS": ", ".join(rk),
            "NOTE": (str(pick("NOTE") or "").strip()[:500] or None),
            "IS_ACTIVE": bool(body.get("IS_ACTIVE", old.get("IS_ACTIVE", True)))}
    if rel_id:
        sets = ", ".join(f"{k} = @{k}" for k in vals)
        _x(f"""UPDATE {T['RELATIONSHIP']} SET {sets}, CARDINALITY = NULL, MATCH_RATE = NULL, VERIFIED_ON = NULL,
               VERIFY_NOTE = NULL WHERE REL_ID = @ID""", {**vals, "ID": int(rel_id)})
        audit("RELATIONSHIP", rel_id, "UPDATE", user, ip, vals)
        return relationship(rel_id)
    new_id = _next_id()
    _x(f"""INSERT INTO {T['RELATIONSHIP']} (REL_ID, {', '.join(vals)}, CREATED_BY)
           SELECT @ID, {', '.join('@' + k for k in vals)}, @BY""", {**vals, "ID": new_id, "BY": user})
    audit("RELATIONSHIP", new_id, "CREATE", user, ip, vals)
    return relationship(new_id)


MASTER_GROUP = "Masters"   # catalogue group of the two MIS masters (Store Master: ST_CD, Product Master: ARTICLE_NUMBER)


def is_master(d: dict) -> bool:
    return str(d.get("GROUP_NAME") or "").strip().lower() == MASTER_GROUP.lower() and bool(keys(d.get("KEY_COLUMNS")))


def link_masters(ds_id: int, user: str, ip=None) -> list[str]:
    """Every report starts from the two masters: link a dataset to each master whose key columns it carries
    (same name, same type), as dataset -> master (many to one). Adding a master links every dataset that has its
    key. Existing links between the pair (either direction) are left alone. Returns what was linked."""
    d = dataset(ds_id)
    if not d.get("IS_ACTIVE"):
        return []
    others = [x for x in datasets() if x["DATASET_ID"] != d["DATASET_ID"]]
    pairs = [(x, d) for x in others if not is_master(x)] if is_master(d) else []
    pairs += [(d, m) for m in others if is_master(m)]
    if not pairs:
        return []
    linked_pairs = {frozenset((r["LEFT_DATASET_ID"], r["RIGHT_DATASET_ID"])) for r in relationships(include_inactive=True)}
    cols, done = {}, []
    fam = lambda x: cols.setdefault(x["DATASET_ID"], {c["name"]: c["family"] for c in columns_of(x)})  # noqa: E731
    for child, master in pairs:
        if frozenset((child["DATASET_ID"], master["DATASET_ID"])) in linked_pairs:
            continue
        mk = keys(master["KEY_COLUMNS"])
        try:
            cf, mf = fam(child), fam(master)
        except Exception:  # noqa: BLE001 - an object that cannot be read is simply not linked
            continue
        if all(k in cf and k in mf and M.key_compat(cf[k], mf[k]) for k in mk):
            save_relationship({"LEFT_DATASET_ID": child["DATASET_ID"], "RIGHT_DATASET_ID": master["DATASET_ID"],
                               "LEFT_COLUMNS": ", ".join(mk), "RIGHT_COLUMNS": ", ".join(mk),
                               "NOTE": f"linked to the master automatically on {', '.join(mk)} - run Verify"}, user, ip)
            done.append(f"{child['LABEL']} -> {master['LABEL']} on {', '.join(mk)}")
    return done


def set_relationship_verify(rel_id: int, cardinality, match_rate, note: str) -> None:
    _x(f"""UPDATE {T['RELATIONSHIP']} SET CARDINALITY = @c, MATCH_RATE = @m, VERIFIED_ON = CURRENT_TIMESTAMP(),
           VERIFY_NOTE = @n WHERE REL_ID = @i""", {"c": cardinality, "m": match_rate, "n": note[:2000], "i": int(rel_id)})


def suggest_keys(model: dict, meta: dict, new_ds: int) -> list[dict]:
    """Key suggestions for joining dataset `new_ds` to the datasets already in the model: the key map
    first (verified ones on top), then same-name business keys of the same type."""
    al = {model["base"]["alias"]: model["base"]["dataset"], **{j["alias"]: j["dataset"] for j in model["joins"]}}
    if new_ds not in meta:
        return []
    out = []
    rels = relationships([new_ds])
    for alias, ds in al.items():
        for r in rels:
            pair = None
            if int(r["LEFT_DATASET_ID"]) == ds and int(r["RIGHT_DATASET_ID"]) == new_ds:
                pair = list(zip(keys(r["LEFT_COLUMNS"]), keys(r["RIGHT_COLUMNS"])))
            elif int(r["RIGHT_DATASET_ID"]) == ds and int(r["LEFT_DATASET_ID"]) == new_ds:
                pair = list(zip(keys(r["RIGHT_COLUMNS"]), keys(r["LEFT_COLUMNS"])))
            if pair:
                out.append({"leftAlias": alias, "on": [{"leftAlias": alias, "left": a, "right": b} for a, b in pair],
                            "source": "key map", "relId": r["REL_ID"], "cardinality": r.get("CARDINALITY"),
                            "matchRate": r.get("MATCH_RATE"), "verifiedOn": r.get("VERIFIED_ON"), "note": r.get("NOTE")})
        lc, rc = meta[ds]["columns"], meta[new_ds]["columns"]
        same = [c for c in rc if c in lc and lc[c] == rc[c] and (c in BUSINESS_KEYS or c in meta[new_ds]["keys"])]
        if same and not any(s["leftAlias"] == alias and s["source"] == "key map" for s in out):
            grain = [k for k in meta[new_ds]["keys"] if k in same]
            use = grain if grain and len(grain) == len(meta[new_ds]["keys"]) else same
            out.append({"leftAlias": alias, "on": [{"leftAlias": alias, "left": c, "right": c} for c in use],
                        "source": "same column name", "cardinality": None, "matchRate": None})
    return out


# ── reports ──────────────────────────────────────────────────────────────────────────────────────
REPORT_COLS = """REPORT_ID, REPORT_NAME, CATEGORY, DESCRIPTION, OUTPUT_TYPE, STATUS, DRAFT_HASH, VIEW_NAME,
    PUBLISHED_VERSION, SNAPSHOT_REPORT_ID, CREATED_BY, CREATED_ON, UPDATED_BY, UPDATED_ON"""


def reports() -> list[dict]:
    # Joins, not correlated subqueries: Snowflake refuses a correlated scalar subquery without an
    # aggregate (002031 "Unsupported subquery type"), which broke the page's list (17-Dec-2026).
    cols = ", ".join(f"r.{c.strip()}" for c in REPORT_COLS.split(","))
    return _q(f"""SELECT {cols}, v.LAST_VALIDATED, p.PUBLISHED_ON
                    FROM {T['REPORT']} r
                    LEFT JOIN (SELECT REPORT_ID, MAX(RUN_ON) AS LAST_VALIDATED FROM {T['VALIDATION_RUN']}
                                GROUP BY REPORT_ID) v ON v.REPORT_ID = r.REPORT_ID
                    LEFT JOIN (SELECT REPORT_ID, VERSION_NO, MAX(PUBLISHED_ON) AS PUBLISHED_ON
                                 FROM {T['REPORT_VERSION']} GROUP BY REPORT_ID, VERSION_NO) p
                           ON p.REPORT_ID = r.REPORT_ID AND p.VERSION_NO = r.PUBLISHED_VERSION
                   WHERE r.IS_DELETED = FALSE ORDER BY r.REPORT_NAME""")


def report(rid: int) -> dict:
    rows = _q(f"SELECT {REPORT_COLS}, DRAFT_MODEL FROM {T['REPORT']} WHERE REPORT_ID = @i AND IS_DELETED = FALSE", {"i": int(rid)})
    if not rows:
        raise CrError(404, f"Custom report {rid} not found.")
    r = rows[0]
    r["DRAFT_MODEL"] = json.loads(r["DRAFT_MODEL"]) if r.get("DRAFT_MODEL") else None
    return r


def _check_header(body: dict, rid) -> dict:
    name = str(body.get("REPORT_NAME") or "").strip()
    if not name or len(name) > 120:
        raise CrError(400, "Report name is required (up to 120 characters).")
    if not any(ch.isalnum() for ch in name):
        raise CrError(400, "The report name needs letters or digits.")
    taken = _q(f"""SELECT REPORT_ID FROM {T['REPORT']} WHERE IS_DELETED = FALSE AND UPPER(REPORT_NAME) = UPPER(@n)
                   AND (@x IS NULL OR REPORT_ID <> @x)""", {"n": name, "x": rid})
    if taken:
        raise CrError(409, f"A custom report called '{name}' already exists.")
    out_type = str(body.get("OUTPUT_TYPE") or "VIEW").upper()
    if out_type not in ("VIEW", "TABLE"):
        raise CrError(400, "Output must be VIEW or TABLE.")
    return {"REPORT_NAME": name, "CATEGORY": str(body.get("CATEGORY") or "").strip()[:60] or None,
            "DESCRIPTION": str(body.get("DESCRIPTION") or "").strip()[:1000] or None, "OUTPUT_TYPE": out_type}


def save_draft(body: dict, user: str, ip=None, rid: int | None = None) -> dict:
    """Header + model, as typed so far (a draft may be incomplete; Validate says what is missing)."""
    head = _check_header(body, rid)
    mdl = M.normalise(body.get("model"))
    text = json.dumps(mdl, sort_keys=True)
    if len(text) > 2_000_000:
        raise CrError(400, "The report definition is too large.")
    vals = {**head, "DRAFT_MODEL": text, "DRAFT_HASH": M.model_hash(mdl)}
    if rid:
        old = report(rid)
        if old["STATUS"] == "PUBLISHED" and old.get("VIEW_NAME") and head["REPORT_NAME"] != old["REPORT_NAME"]:
            pass   # the view keeps its name; renaming the report does not move the published view
        sets = ", ".join(f"{k} = @{k}" for k in vals)
        _x(f"UPDATE {T['REPORT']} SET {sets}, UPDATED_BY = @BY, UPDATED_ON = CURRENT_TIMESTAMP() WHERE REPORT_ID = @ID",
           {**vals, "BY": user, "ID": int(rid)})
        audit("REPORT", rid, "SAVE_DRAFT", user, ip, head)
        return report(rid)
    new_id = _next_id()
    _x(f"""INSERT INTO {T['REPORT']} (REPORT_ID, {', '.join(vals)}, CREATED_BY, UPDATED_BY, UPDATED_ON)
           SELECT @ID, {', '.join('@' + k for k in vals)}, @BY, @BY, CURRENT_TIMESTAMP()""", {**vals, "ID": new_id, "BY": user})
    audit("REPORT", new_id, "CREATE", user, ip, head)
    return report(new_id)


def delete_report(rid: int, user: str, ip=None) -> dict:
    r = report(rid)
    _x(f"UPDATE {T['REPORT']} SET IS_DELETED = TRUE, UPDATED_BY = @by, UPDATED_ON = CURRENT_TIMESTAMP() WHERE REPORT_ID = @i",
       {"by": user, "i": int(rid)})
    audit("REPORT", rid, "DELETE", user, ip, {"name": r["REPORT_NAME"], "view": r.get("VIEW_NAME")})
    return r


def save_validation(rid, mhash: str, issues: list[dict], seconds: float, user: str) -> int:
    vid = _next_id()
    errs = sum(1 for i in issues if i["severity"] == "ERROR")
    warns = sum(1 for i in issues if i["severity"] == "WARNING")
    _x(f"""INSERT INTO {T['VALIDATION_RUN']} (VALIDATION_ID, REPORT_ID, MODEL_HASH, OK, ERRORS, WARNINGS, CHECKS_JSON,
               DURATION_SEC, RUN_BY) SELECT @v, @r, @h, @ok, @e, @w, @j, @d, @u""",
       {"v": vid, "r": int(rid) if rid else None, "h": mhash, "ok": errs == 0, "e": errs, "w": warns,
        "j": json.dumps(issues, default=str)[:4_000_000], "d": round(seconds, 3), "u": user})
    return vid


def validation(vid: int) -> dict:
    rows = _q(f"SELECT * FROM {T['VALIDATION_RUN']} WHERE VALIDATION_ID = @v", {"v": int(vid)})
    if not rows:
        raise CrError(404, f"Validation {vid} not found.")
    v = rows[0]
    v["CHECKS"] = json.loads(v.pop("CHECKS_JSON") or "[]")
    return v


def versions(rid: int) -> list[dict]:
    return _q(f"""SELECT VERSION_NO, MODEL_HASH, VALIDATION_ID, CHANGE_NOTE, PUBLISHED_BY, PUBLISHED_ON, ACK_JSON
                  FROM {T['REPORT_VERSION']} WHERE REPORT_ID = @i ORDER BY VERSION_NO DESC""", {"i": int(rid)})


def version(rid: int, ver: int) -> dict:
    rows = _q(f"SELECT * FROM {T['REPORT_VERSION']} WHERE REPORT_ID = @i AND VERSION_NO = @v", {"i": int(rid), "v": int(ver)})
    if not rows:
        raise CrError(404, f"Version {ver} not found.")
    r = rows[0]
    r["MODEL"] = json.loads(r.pop("MODEL_JSON"))
    return r


def add_version(rid: int, mdl: dict, sql: str, vid: int, acks: list, note: str, user: str) -> int:
    last = _q(f"SELECT MAX(VERSION_NO) AS V FROM {T['REPORT_VERSION']} WHERE REPORT_ID = @i", {"i": int(rid)})
    ver = int(last[0]["V"] or 0) + 1 if last else 1
    _x(f"""INSERT INTO {T['REPORT_VERSION']} (REPORT_ID, VERSION_NO, MODEL_JSON, GENERATED_SQL, MODEL_HASH, VALIDATION_ID,
               ACK_JSON, CHANGE_NOTE, PUBLISHED_BY) SELECT @i, @v, @m, @s, @h, @vid, @a, @n, @u""",
       {"i": int(rid), "v": ver, "m": json.dumps(mdl, sort_keys=True), "s": sql, "h": M.model_hash(mdl), "vid": vid,
        "a": json.dumps(acks), "n": (note or "")[:500] or None, "u": user})
    return ver


def mark_published(rid: int, view_name: str, ver: int, snap_id, user: str) -> None:
    _x(f"""UPDATE {T['REPORT']} SET STATUS = 'PUBLISHED', VIEW_NAME = @vn, PUBLISHED_VERSION = @v, SNAPSHOT_REPORT_ID = @s,
           UPDATED_BY = @u, UPDATED_ON = CURRENT_TIMESTAMP() WHERE REPORT_ID = @i""",
       {"vn": view_name, "v": ver, "s": snap_id, "u": user, "i": int(rid)})


def view_owner(view_name: str, exclude_rid) -> dict | None:
    rows = _q(f"""SELECT REPORT_ID, REPORT_NAME FROM {T['REPORT']} WHERE IS_DELETED = FALSE AND VIEW_NAME = @v
                  AND (@x IS NULL OR REPORT_ID <> @x)""", {"v": view_name, "x": exclude_rid})
    return rows[0] if rows else None
