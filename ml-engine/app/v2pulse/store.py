"""The V2PULSE_* tables: catalogue reads (cached), per-user lists, and the admin writes.

All SQL here uses the app's one Snowflake pool (app/sfdb.py) with @name binds. Table names come
from a validated schema name, never from a request.
"""
import json
import os
import re
import uuid

from .. import sfdb
from ..api.env import DATABASE
from ..ttl_cache import TTLCache

_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$")

SCHEMA = os.getenv("V2PULSE_SF_SCHEMA") or f"{DATABASE}.APP_PREFS"
if not _IDENT.match(SCHEMA):
    raise RuntimeError("V2PULSE_SF_SCHEMA must be a plain DATABASE.SCHEMA name")

T = {k: f"{SCHEMA}.V2PULSE_{k}" for k in (
    "DATASET", "DASHBOARD", "MASTER", "REPORT", "TREE", "FOLDER", "ITEM",
    "FAVORITE", "RECENT", "MASTER_VIEW", "IMPORT_LOG")}

# Catalogue reads are small lookups: the read warehouse. Report / master data: WH (configurable).
META_WH = sfdb.READ_WH
WH = os.getenv("V2PULSE_SF_WAREHOUSE") or sfdb.READ_WH

# The catalogue changes only through the import script or the admin page (which invalidates).
_CACHE = TTLCache(max_entries=2000, enabled=True)
_TTL = int(os.getenv("V2PULSE_META_TTL_S", "300"))


def invalidate() -> None:
    _CACHE.invalidate("")


def _q(sql: str, params: dict | None = None) -> list[dict]:
    return [{str(k).lower(): v for k, v in r.items()} for r in sfdb.query(sql, params or {}, warehouse=META_WH)]


def _x(sql: str, params: dict | None = None) -> int:
    return sfdb.execute(sql, params or {}, warehouse=META_WH)


def _json(v, default):
    if v is None or v == "":
        return default
    if isinstance(v, (list, dict)):
        return v
    try:
        return json.loads(v)
    except (TypeError, ValueError):
        return default


def _iso(v):
    return v.isoformat() if hasattr(v, "isoformat") else v


# ── datasets / dashboards / masters ──────────────────────────────────────────────────────────────
def dataset(code: str) -> dict | None:
    def load():
        rows = _q(f"SELECT * FROM {T['DATASET']} WHERE code = @c", {"c": code})
        if not rows:
            return None
        d = rows[0]
        d["dimensions"] = _json(d.get("dimensions"), [])
        d["measures"] = _json(d.get("measures"), [])
        d["updated_at"] = _iso(d.get("updated_at"))
        d["source_updated_at"] = _iso(d.get("source_updated_at"))
        return d
    return _CACHE.get_or_compute("ds:" + code, load, _TTL, cacheable=lambda v: v is not None)


def dashboard(rid: str) -> dict | None:
    def load():
        rows = _q(f"SELECT * FROM {T['DASHBOARD']} WHERE id = @i", {"i": rid})
        if not rows:
            return None
        r = rows[0]
        r["definition"] = _json(r.get("definition"), {"pages": []})
        r["updated_at"] = _iso(r.get("updated_at"))
        r["source_updated_at"] = _iso(r.get("source_updated_at"))
        return r
    return _CACHE.get_or_compute("db:" + rid, load, _TTL, cacheable=lambda v: v is not None)


def master(code: str) -> dict | None:
    def load():
        rows = _q(f"SELECT * FROM {T['MASTER']} WHERE code = @c", {"c": code})
        if not rows:
            return None
        m = rows[0]
        m["columns"] = _json(m.get("columns"), [])
        m["tags"] = _json(m.get("tags"), [])
        for k in ("updated_at", "source_updated_at", "profiled_at"):
            m[k] = _iso(m.get(k))
        return m
    return _CACHE.get_or_compute("ms:" + code, load, _TTL, cacheable=lambda v: v is not None)


# ── trees ────────────────────────────────────────────────────────────────────────────────────────
def trees(section: str) -> list[dict]:
    def load():
        rows = _q(f"""SELECT t.tree, t.name, t.sort_order,
                             (SELECT COUNT(*) FROM {T['FOLDER']} f WHERE f.section = t.section AND f.tree = t.tree) AS folder_count,
                             (SELECT COUNT(*) FROM {T['ITEM']} i JOIN {T['FOLDER']} f ON f.id = i.folder_id
                               WHERE f.section = t.section AND f.tree = t.tree) AS item_count
                        FROM {T['TREE']} t WHERE t.section = @s ORDER BY t.sort_order, t.name""", {"s": section})
        return [{"tree": r["tree"], "name": r["name"], "folder_count": int(r["folder_count"] or 0),
                 "item_count": int(r["item_count"] or 0)} for r in rows]
    return _CACHE.get_or_compute("trees:" + section, load, _TTL)


def tree(section: str, tree_id: str) -> dict:
    """Folders and items of one tree, each item with what it opens."""
    def load():
        folders = _q(f"""SELECT id, parent_id, name, description, sort_order FROM {T['FOLDER']}
                          WHERE section = @s AND tree = @t ORDER BY sort_order, name""", {"s": section, "t": tree_id})
        items = _q(f"""SELECT i.id, i.folder_id, i.kind, i.ref_code, i.url, i.title, i.sort_order,
                              r.name AS r_name, r.description AS r_desc, r.target_type AS r_tt, r.target_ref AS r_ref,
                              r.status AS r_status, m.name AS m_name, m.description AS m_desc, m.row_count AS m_rows,
                              m.status AS m_status
                         FROM {T['ITEM']} i JOIN {T['FOLDER']} f ON f.id = i.folder_id
                         LEFT JOIN {T['REPORT']} r ON i.kind = 'report' AND r.code = i.ref_code
                         LEFT JOIN {T['MASTER']} m ON i.kind = 'master' AND m.code = i.ref_code
                        WHERE f.section = @s AND f.tree = @t ORDER BY i.sort_order, i.title""",
                   {"s": section, "t": tree_id})
        counts: dict = {}
        out_items = []
        for i in items:
            counts[i["folder_id"]] = counts.get(i["folder_id"], 0) + 1
            out_items.append(_shape_item(i))
        return {"tree": tree_id, "section": section,
                "folders": [{"id": f["id"], "parent_id": f["parent_id"], "name": f["name"],
                             "description": f["description"] or "", "sort_order": int(f["sort_order"] or 0),
                             "item_count": counts.get(f["id"], 0)} for f in folders],
                "items": out_items}
    return _CACHE.get_or_compute(f"tree:{section}:{tree_id}", load, _TTL)


def _shape_item(i: dict) -> dict:
    """One folder entry as the page draws it: title, what it is, where it opens."""
    from .links import resolve
    kind = i["kind"]
    if kind == "report":
        title = i["title"] or i["r_name"] or i["ref_code"]
        target = {"type": i["r_tt"] or "external", "ref": i["r_ref"]}
        desc, status = i["r_desc"] or "", i["r_status"] or "live"
    elif kind == "master":
        title = i["title"] or i["m_name"] or i["ref_code"]
        target = {"type": "master", "ref": i["ref_code"]} if i["m_name"] else {"type": "missing", "ref": None}
        desc, status = i["m_desc"] or "", i["m_status"] or "live"
    else:
        tt, ref = resolve(i["url"], _known_dashboards(), _known_masters())
        title, target, desc, status = i["title"] or i["url"], {"type": tt, "ref": ref}, "", "live"
    if target["type"] == "external" and target["ref"]:
        from .links import mis_target
        mt = mis_target(target["ref"])
        if mt:                                   # a V2Pulse MIS explorer report: opens in this app (app/v2pulse/mis)
            target = {"type": "mis", "ref": mt}
    if target["type"] == "external" and not target["ref"]:
        target = {"type": "missing", "ref": None}
    return {"id": i["id"], "folder_id": i["folder_id"], "kind": kind, "ref_code": i["ref_code"], "title": title,
            "description": desc, "status": status, "sort_order": int(i["sort_order"] or 0), "target": target,
            "rows": int(i["m_rows"]) if i.get("m_rows") is not None else None}


def _known_dashboards() -> set:
    return set(_CACHE.get_or_compute("known:db", lambda: [r["id"] for r in _q(f"SELECT id FROM {T['DASHBOARD']}")], _TTL))


def _known_masters() -> set:
    return set(_CACHE.get_or_compute("known:ms", lambda: [r["code"] for r in _q(f"SELECT code FROM {T['MASTER']}")], _TTL))


def search(q: str, limit: int = 60) -> list[dict]:
    """Folders and entries whose name contains q, across every tree of both sections."""
    s = q.strip().lower()
    if len(s) < 2:
        return []
    like = "%" + s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    rows = _q(f"""SELECT 'folder' AS type, f.section, f.tree, f.id AS folder_id, f.name AS title, NULL AS item_id
                    FROM {T['FOLDER']} f WHERE LOWER(f.name) LIKE @l ESCAPE '\\\\'
                  UNION ALL
                  SELECT 'item', f.section, f.tree, i.folder_id, COALESCE(i.title, r.name, m.name, i.url), i.id
                    FROM {T['ITEM']} i JOIN {T['FOLDER']} f ON f.id = i.folder_id
                    LEFT JOIN {T['REPORT']} r ON i.kind = 'report' AND r.code = i.ref_code
                    LEFT JOIN {T['MASTER']} m ON i.kind = 'master' AND m.code = i.ref_code
                   WHERE LOWER(COALESCE(i.title, r.name, m.name, '')) LIKE @l ESCAPE '\\\\'
                      OR LOWER(COALESCE(i.ref_code, '')) LIKE @l ESCAPE '\\\\'
                  LIMIT @n""", {"l": like, "n": limit})
    return rows


# ── per-user lists ───────────────────────────────────────────────────────────────────────────────
FAV_KINDS = ("dashboard", "master", "report")


def favorites(user_id: int) -> list[dict]:
    return [{"kind": r["kind"], "ref": r["ref"], "title": r["title"], "created_at": _iso(r["created_at"])}
            for r in _q(f"SELECT kind, ref, title, created_at FROM {T['FAVORITE']} WHERE user_id = @u"
                        " ORDER BY created_at DESC", {"u": user_id})]


def add_favorite(user_id: int, kind: str, ref: str, title: str) -> None:
    _x(f"""MERGE INTO {T['FAVORITE']} t USING (SELECT @u AS user_id, @k AS kind, @r AS ref, @t AS title) s
             ON t.user_id = s.user_id AND t.kind = s.kind AND t.ref = s.ref
           WHEN MATCHED THEN UPDATE SET title = s.title
           WHEN NOT MATCHED THEN INSERT (user_id, kind, ref, title) VALUES (s.user_id, s.kind, s.ref, s.title)""",
       {"u": user_id, "k": kind, "r": ref, "t": title[:300]})


def remove_favorite(user_id: int, kind: str, ref: str) -> None:
    _x(f"DELETE FROM {T['FAVORITE']} WHERE user_id = @u AND kind = @k AND ref = @r", {"u": user_id, "k": kind, "r": ref})


def recent(user_id: int, limit: int = 20) -> list[dict]:
    return [{"kind": r["kind"], "ref": r["ref"], "title": r["title"], "opened_at": _iso(r["opened_at"])}
            for r in _q(f"SELECT kind, ref, title, opened_at FROM {T['RECENT']} WHERE user_id = @u"
                        " ORDER BY opened_at DESC LIMIT @n", {"u": user_id, "n": limit})]


def touch_recent(user_id: int, kind: str, ref: str, title: str) -> None:
    _x(f"""MERGE INTO {T['RECENT']} t USING (SELECT @u AS user_id, @k AS kind, @r AS ref, @t AS title) s
             ON t.user_id = s.user_id AND t.kind = s.kind AND t.ref = s.ref
           WHEN MATCHED THEN UPDATE SET title = s.title, opened_at = CURRENT_TIMESTAMP()
           WHEN NOT MATCHED THEN INSERT (user_id, kind, ref, title) VALUES (s.user_id, s.kind, s.ref, s.title)""",
       {"u": user_id, "k": kind, "r": ref, "t": (title or "")[:300]})


def master_views(user_id: int, code: str) -> list[dict]:
    return [{"id": r["id"], "name": r["name"], "state": _json(r["state"], {}), "created_at": _iso(r["created_at"])}
            for r in _q(f"SELECT id, name, state, created_at FROM {T['MASTER_VIEW']}"
                        " WHERE user_id = @u AND master_code = @c ORDER BY name", {"u": user_id, "c": code})]


def save_master_view(user_id: int, code: str, name: str, state: dict) -> str:
    vid = str(uuid.uuid4())
    _x(f"DELETE FROM {T['MASTER_VIEW']} WHERE user_id = @u AND master_code = @c AND LOWER(name) = LOWER(@n)",
       {"u": user_id, "c": code, "n": name})
    _x(f"INSERT INTO {T['MASTER_VIEW']} (id, user_id, master_code, name, state) VALUES (@i, @u, @c, @n, @s)",
       {"i": vid, "u": user_id, "c": code, "n": name, "s": json.dumps(state)[:16000]})
    return vid


def delete_master_view(user_id: int, code: str, vid: str) -> int:
    return _x(f"DELETE FROM {T['MASTER_VIEW']} WHERE id = @i AND user_id = @u AND master_code = @c",
              {"i": vid, "u": user_id, "c": code})


# ── admin writes (v2pulse:admin) ─────────────────────────────────────────────────────────────────
def folder(fid: str) -> dict | None:
    rows = _q(f"SELECT * FROM {T['FOLDER']} WHERE id = @i", {"i": fid})
    return rows[0] if rows else None


def create_folder(section: str, tree_id: str, parent_id: str | None, name: str, who: str) -> str:
    fid = str(uuid.uuid4())
    so = _q(f"SELECT COALESCE(MAX(sort_order), 0) + 10 AS n FROM {T['FOLDER']} WHERE section = @s AND tree = @t"
            " AND COALESCE(parent_id, '') = COALESCE(@p, '')", {"s": section, "t": tree_id, "p": parent_id})[0]["n"]
    _x(f"INSERT INTO {T['FOLDER']} (id, section, tree, parent_id, name, sort_order, updated_by)"
       " VALUES (@i, @s, @t, @p, @n, @o, @w)",
       {"i": fid, "s": section, "t": tree_id, "p": parent_id, "n": name, "o": int(so), "w": who})
    invalidate()
    return fid


def rename_folder(fid: str, name: str, who: str) -> None:
    _x(f"UPDATE {T['FOLDER']} SET name = @n, updated_at = CURRENT_TIMESTAMP(), updated_by = @w WHERE id = @i",
       {"n": name, "w": who, "i": fid})
    invalidate()


def delete_folder(fid: str) -> int:
    """A folder, its sub-folders and their entries (the catalogue rows themselves stay)."""
    f = folder(fid)
    if not f:
        return 0
    all_rows = _q(f"SELECT id, parent_id FROM {T['FOLDER']} WHERE section = @s AND tree = @t",
                  {"s": f["section"], "t": f["tree"]})
    kids: dict = {}
    for r in all_rows:
        kids.setdefault(r["parent_id"], []).append(r["id"])
    ids, stack = [], [fid]
    while stack:
        x = stack.pop()
        ids.append(x)
        stack.extend(kids.get(x, []))
    n = 0
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        binds = {f"f{j}": v for j, v in enumerate(part)}
        marks = ", ".join(f"@f{j}" for j in range(len(part)))
        _x(f"DELETE FROM {T['ITEM']} WHERE folder_id IN ({marks})", binds)
        n += _x(f"DELETE FROM {T['FOLDER']} WHERE id IN ({marks})", binds)
    invalidate()
    return n


def add_item(folder_id: str, kind: str, ref_code: str | None, url: str | None, title: str | None, who: str) -> str:
    iid = str(uuid.uuid4())
    so = _q(f"SELECT COALESCE(MAX(sort_order), 0) + 10 AS n FROM {T['ITEM']} WHERE folder_id = @f", {"f": folder_id})[0]["n"]
    _x(f"INSERT INTO {T['ITEM']} (id, folder_id, kind, ref_code, url, title, sort_order, updated_by)"
       " VALUES (@i, @f, @k, @r, @u, @t, @o, @w)",
       {"i": iid, "f": folder_id, "k": kind, "r": ref_code, "u": url, "t": title, "o": int(so), "w": who})
    invalidate()
    return iid


def delete_item(iid: str) -> int:
    n = _x(f"DELETE FROM {T['ITEM']} WHERE id = @i", {"i": iid})
    invalidate()
    return n


def set_status(table: str, key_col: str, key: str, status: str, who: str) -> int:
    """Hide / show a dataset, dashboard or master (status column). table/key_col are fixed by the caller."""
    n = _x(f"UPDATE {T[table]} SET status = @s, updated_at = CURRENT_TIMESTAMP(), updated_by = @w WHERE {key_col} = @k",
           {"s": status, "w": who, "k": key})
    invalidate()
    return n


def admin_summary() -> dict:
    counts = {}
    for k in ("DATASET", "DASHBOARD", "MASTER", "REPORT", "TREE", "FOLDER", "ITEM"):
        counts[k.lower()] = int(_q(f"SELECT COUNT(*) AS n FROM {T[k]}")[0]["n"])
    last = _q(f"SELECT exported_at, counts, applied_at, applied_by FROM {T['IMPORT_LOG']} ORDER BY id DESC LIMIT 1")
    hidden = {
        "dashboards": _q(f"SELECT id, name, status FROM {T['DASHBOARD']} WHERE status <> 'published' ORDER BY name LIMIT 500"),
        "masters": _q(f"SELECT code, name, status FROM {T['MASTER']} WHERE status <> 'live' ORDER BY name LIMIT 500"),
    }
    li = last[0] if last else None
    if li:
        li["applied_at"] = _iso(li["applied_at"])
        li["counts"] = _json(li["counts"], {})
    return {"counts": counts, "last_import": li, "hidden": hidden, "schema": SCHEMA}


def list_dashboards(q: str = "", limit: int = 100) -> list[dict]:
    like = "%" + q.strip().lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    return _q(f"""SELECT id, name, category, status, dataset_code FROM {T['DASHBOARD']}
                   WHERE LOWER(name) LIKE @l ESCAPE '\\\\' OR LOWER(category) LIKE @l ESCAPE '\\\\'
                   ORDER BY category, name LIMIT @n""", {"l": like, "n": limit})


def list_masters(q: str = "", limit: int = 100) -> list[dict]:
    like = "%" + q.strip().lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    return _q(f"""SELECT code, name, owner_dept, status, row_count FROM {T['MASTER']}
                   WHERE LOWER(name) LIKE @l ESCAPE '\\\\' OR LOWER(code) LIKE @l ESCAPE '\\\\'
                   ORDER BY name LIMIT @n""", {"l": like, "n": limit})
