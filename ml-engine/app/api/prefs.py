"""Per-user grid prefs, column presets and admin shared views (/api/prefs/*), in Snowflake
APP_PREFS. Port of mis-service routes tablePrefs.js / colPresets.js / sharedViews.js and
db/prefsStore.js - same tables, same SQL, same response bodies.
"""
import json
import threading

from fastapi import APIRouter, Body, Depends

from .. import sfdb
from .env import PREFS_SCHEMA
from .jsjson import JsRouter, iso_z
from .http import ApiError
from .security import require_auth

T = {
    "TABLE_PREFS": f"{PREFS_SCHEMA}.USER_TABLE_PREFS",
    "COL_PRESETS": f"{PREFS_SCHEMA}.USER_COL_PRESETS",
    "SHARED_VIEWS": f"{PREFS_SCHEMA}.SHARED_VIEWS",
    "HOME_EVENTS": f"{PREFS_SCHEMA}.HOME_EVENTS",
}
SEQ = {"COL_PRESETS": f"{PREFS_SCHEMA}.SEQ_USER_COL_PRESETS", "HOME_EVENTS": f"{PREFS_SCHEMA}.SEQ_HOME_EVENTS"}
TODAY_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE"
_WH = sfdb.READ_WH

_DDL = {
    "TABLE_PREFS": """USER_ID NUMBER(38,0) NOT NULL, PAGE_ID VARCHAR(100) NOT NULL, COL_ORDER VARCHAR,
        COL_WIDTHS VARCHAR, HIDDEN_COLS VARCHAR, UPDATED_AT TIMESTAMP_LTZ DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (USER_ID, PAGE_ID)""",
    "COL_PRESETS": f"""ID NUMBER(38,0) NOT NULL DEFAULT {SEQ['COL_PRESETS']}.NEXTVAL, USER_ID NUMBER(38,0) NOT NULL,
        PAGE_ID VARCHAR(100) NOT NULL, NAME VARCHAR(100) NOT NULL, COLS VARCHAR NOT NULL,
        CREATED_AT TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
        UPDATED_AT TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(), PRIMARY KEY (ID)""",
    "SHARED_VIEWS": """VIEW_ID VARCHAR(150) NOT NULL, VIEW_JSON VARCHAR NOT NULL, SAVED_BY VARCHAR(100),
        SAVED_AT TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(), PRIMARY KEY (VIEW_ID)""",
    "HOME_EVENTS": f"""ID NUMBER(38,0) NOT NULL DEFAULT {SEQ['HOME_EVENTS']}.NEXTVAL, TITLE VARCHAR(120) NOT NULL,
        KIND VARCHAR(20) NOT NULL DEFAULT 'info', START_DATE DATE NOT NULL, END_DATE DATE, ROLES VARCHAR(400),
        CREATED_BY VARCHAR(100), CREATED_AT TIMESTAMP_LTZ NOT NULL DEFAULT CURRENT_TIMESTAMP(),
        UPDATED_AT TIMESTAMP_LTZ, PRIMARY KEY (ID)""",
}

_ready = False
_ready_lock = threading.Lock()


def ensure_tables() -> None:
    """Create schema, sequences and tables if missing - once per process; retried after a failure."""
    global _ready
    if _ready:
        return
    with _ready_lock:
        if _ready:
            return
        sfdb.execute(f"CREATE SCHEMA IF NOT EXISTS {PREFS_SCHEMA}", warehouse=_WH)
        for s in SEQ.values():
            sfdb.execute(f"CREATE SEQUENCE IF NOT EXISTS {s} START = 1 INCREMENT = 1", warehouse=_WH)
        for k, ddl in _DDL.items():
            sfdb.execute(f"CREATE TABLE IF NOT EXISTS {T[k]} ({ddl})", warehouse=_WH)
        _ready = True


def query(sql, params=None):
    ensure_tables()
    return sfdb.query(sql, params, warehouse=_WH)


def execute(sql, params=None) -> int:
    ensure_tables()
    return sfdb.execute(sql, params, warehouse=_WH)


def next_id(seq: str) -> int:
    ensure_tables()
    return int(sfdb.scalar(f"SELECT {seq}.NEXTVAL AS ID", warehouse=_WH))


def _js(v) -> str:
    """JSON.stringify's exact text (compact, non-ASCII kept), so rows read the same from either side."""
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)




# ── /api/prefs/table ─────────────────────────────────────────────────────────
table_router = JsRouter()


@table_router.get("/{page_id}")
def get_table_prefs(page_id: str, user: dict = Depends(require_auth)):
    rows = query(f"SELECT COL_ORDER, COL_WIDTHS, HIDDEN_COLS FROM {T['TABLE_PREFS']} "
                 "WHERE USER_ID = @uid AND PAGE_ID = @pid", {"uid": user["id"], "pid": page_id[:100]})
    if not rows:
        return {}
    r = rows[0]
    return {k: (json.loads(r[c]) if r[c] else None)
            for k, c in (("col_order", "COL_ORDER"), ("col_widths", "COL_WIDTHS"), ("hidden_cols", "HIDDEN_COLS"))}


@table_router.put("/{page_id}")
def put_table_prefs(page_id: str, body: dict = Body(default={}), user: dict = Depends(require_auth)):
    execute(f"""
        MERGE INTO {T['TABLE_PREFS']} t
        USING (SELECT @uid AS USER_ID, @pid AS PAGE_ID) s
           ON t.USER_ID = s.USER_ID AND t.PAGE_ID = s.PAGE_ID
        WHEN MATCHED THEN UPDATE SET COL_ORDER = @ord, COL_WIDTHS = @widths, HIDDEN_COLS = @hidden,
             UPDATED_AT = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT (USER_ID, PAGE_ID, COL_ORDER, COL_WIDTHS, HIDDEN_COLS)
             VALUES (@uid, @pid, @ord, @widths, @hidden)""",
            {"uid": user["id"], "pid": page_id[:100],
             "ord": _js(body.get("col_order")), "widths": _js(body.get("col_widths")),
             "hidden": _js(body.get("hidden_cols"))})
    return {"ok": True}


# ── /api/prefs/col-presets ───────────────────────────────────────────────────
presets_router = JsRouter()


@presets_router.get("/{page_id}")
def get_presets(page_id: str, user: dict = Depends(require_auth)):
    rows = query(f"SELECT ID, NAME, COLS, UPDATED_AT FROM {T['COL_PRESETS']} "
                 "WHERE USER_ID = @uid AND PAGE_ID = @pid ORDER BY UPDATED_AT DESC",
                 {"uid": user["id"], "pid": page_id[:100]})

    def cols(raw):
        try:
            return json.loads(raw) or []
        except Exception:  # noqa: BLE001 - a mangled row degrades to an empty list
            return []
    return {"presets": [{"id": int(r["ID"]), "name": r["NAME"], "cols": cols(r["COLS"]),
                         "updated_at": iso_z(r["UPDATED_AT"])} for r in rows]}


@presets_router.put("/{page_id}")
def put_preset(page_id: str, body: dict = Body(default={}), user: dict = Depends(require_auth)):
    name = str(body.get("name") or "").strip()[:100]
    cols = [str(c) for c in body["cols"]] if isinstance(body.get("cols"), list) else None
    if not name:
        raise ApiError(400, "name is required")
    if not cols:
        raise ApiError(400, "cols must be a non-empty array")
    execute(f"""
        MERGE INTO {T['COL_PRESETS']} t
        USING (SELECT @uid AS USER_ID, @pid AS PAGE_ID, @name AS NAME) s
           ON t.USER_ID = s.USER_ID AND t.PAGE_ID = s.PAGE_ID AND t.NAME = s.NAME
        WHEN MATCHED THEN UPDATE SET COLS = @cols, UPDATED_AT = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT (USER_ID, PAGE_ID, NAME, COLS) VALUES (@uid, @pid, @name, @cols)""",
            {"uid": user["id"], "pid": page_id[:100], "name": name, "cols": _js(cols)})
    return {"ok": True, "name": name, "count": len(cols)}


@presets_router.delete("/{page_id}/{preset_id}")
def delete_preset(page_id: str, preset_id: str, user: dict = Depends(require_auth)):
    try:
        pid_num = int(float(preset_id))
    except ValueError:
        pid_num = 0
    n = execute(f"DELETE FROM {T['COL_PRESETS']} WHERE ID = @id AND USER_ID = @uid AND PAGE_ID = @pid",
                {"id": pid_num, "uid": user["id"], "pid": page_id[:100]})
    return {"ok": True, "deleted": n}


# ── /api/prefs/view (admin-saved shared views) ───────────────────────────────
views_router = JsRouter()
_SAVE_ROLES = {"ADMIN", "SUPER_ADMIN"}
_MAX_JSON = 200 * 1024


def _can_save(user: dict) -> bool:
    return any(r in _SAVE_ROLES for r in (user.get("roles") or []))


@views_router.get("/{view_id}")
def get_view(view_id: str, user: dict = Depends(require_auth)):
    rows = query(f"""SELECT VIEW_JSON, SAVED_BY,
                        TO_CHAR(CONVERT_TIMEZONE('Asia/Kolkata', SAVED_AT), 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT
                       FROM {T['SHARED_VIEWS']} WHERE VIEW_ID = @vid""", {"vid": view_id[:150]})
    if not rows:
        return {"canSave": _can_save(user)}
    r = rows[0]
    try:
        view = json.loads(r["VIEW_JSON"])
    except Exception:  # noqa: BLE001
        view = None
    return {"view": view, "savedBy": r["SAVED_BY"], "savedAt": r["SAVED_AT"], "canSave": _can_save(user)}


@views_router.put("/{view_id}")
def put_view(view_id: str, body: dict = Body(default={}), user: dict = Depends(require_auth)):
    if not _can_save(user):
        raise ApiError(403, "Only ADMIN or SUPER_ADMIN can save a view")
    view = body.get("view")
    if view is None:
        raise ApiError(400, "view is required")
    js = _js(view)
    if len(js) > _MAX_JSON:
        raise ApiError(413, "view is too large")
    by = user.get("username") or str(user.get("id"))
    execute(f"""
        MERGE INTO {T['SHARED_VIEWS']} t
        USING (SELECT @vid AS VIEW_ID) s ON t.VIEW_ID = s.VIEW_ID
        WHEN MATCHED THEN UPDATE SET VIEW_JSON = @json, SAVED_BY = @by, SAVED_AT = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED THEN INSERT (VIEW_ID, VIEW_JSON, SAVED_BY) VALUES (@vid, @json, @by)""",
            {"vid": view_id[:150], "json": js, "by": by})
    return {"ok": True, "savedBy": by}
