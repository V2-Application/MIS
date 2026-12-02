"""RxL Sales Summary (read side for PST /pst/rxl), mounted with Plan Live 360 on /api/aks-plan360.
Port of mis-service/src/routes/akash/rxlSummary.js; the SQL and arithmetic are app/api/rxl_sql.py
(byte-for-byte parity with rxlSummarySql.js, 993 cases).

    GET  /rxl-months   snapshot state, staleness, per-month lineage, levels, measures, gap measures
    POST /rxl-refresh  rebuild the snapshot (202, runs in the background)
    GET  /rxl-summary  one opened row: its children per month + range total
    GET  /rxl-gaps     one level ranked by one gap measure

WHY THE REFRESH ANSWERS 202: a full rebuild is ~4.4M rows; PST calls through a tunnel that cuts a
request at ~100 s, so the call returns at once and the page polls /rxl-months. When nothing the
snapshot reads has changed it answers 200 {unchanged: true} and builds nothing.
WHY BUILD-AND-SWAP: each refresh builds a fresh table from MAT_COLS and swaps it in atomically;
readers see the old snapshot until the swap.
"""
import logging
import re
import threading
import time
from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, Request

from .. import sfdb
from . import rxl_sql as X
from .common import parallel, q, q1, scalar
from .http import ApiError
from .jsjson import JsRouter, to_js
from .security import require_permission

log = logging.getLogger(__name__)
router = JsRouter()

PERM_VIEW = "aks_plan360:view"
T_NEXT = f"{X.T_MAT}_NEXT"
import os  # noqa: E402
REFRESH_WAREHOUSE = os.getenv("AKS_RXL_WAREHOUSE") or os.getenv("AKS_SF_LOAD_WAREHOUSE") or "AKS_WH_L"
FORCE_AFTER_S = 60 * 60


def _old_shape(err) -> bool:
    """A column the code reads that the stored table does not have."""
    return bool(re.search(r"invalid identifier", str(err), re.I))


def _old_shape_error():
    return ApiError(409, {"error": "The summary was built by an older version of this page. Refresh it to read it again.",
                          "refresh_needed": True})


def _public_error(msg):
    """Readers get Snowflake's message, not the SQL appended to it."""
    return str(msg).split("\n  SQL:")[0][:300] if msg else None


def _num(v):
    return None if v is None else to_js(v)


def _utc_iso(v):
    """REFRESHED_AT / STARTED_AT come from SYSDATE() (UTC, stored without a zone). Sent as ISO 'Z'."""
    if v is None or v == "":
        return None
    if isinstance(v, datetime):
        if v.tzinfo is not None:
            v = v.astimezone(timezone.utc).replace(tzinfo=None)
        return f"{v:%Y-%m-%dT%H:%M:%S}.{v.microsecond // 1000:03d}Z"
    try:
        d = datetime.fromisoformat(str(v).strip().replace(" ", "T"))
        return _utc_iso(d.replace(tzinfo=None) if d.tzinfo is None else d)
    except ValueError:
        return str(v)


def _q(sql, params=None):
    return sfdb.query(sql, params, warehouse=sfdb.READ_WH)


# ── Tables exist before anything reads them (memoised; a failure retries next time) ──────────
_ensured = False
_ensure_lock = threading.Lock()
_heal_failed_at = 0.0
HEAL_RETRY_S = 10 * 60


def _heal_mat_columns():
    """A snapshot built by an older version lacks the columns added since: add them (NULL) so it
    stays readable after a deploy. Not fatal; retried after HEAL_RETRY_S."""
    global _heal_failed_at
    if time.monotonic() - _heal_failed_at < HEAL_RETRY_S and _heal_failed_at:
        return
    try:
        have = {r["COLUMN_NAME"].upper() for r in sfdb.columns_of(X.GOLD, X.MAT_NAME)}
        added = []
        for c in X.mat_columns():
            if c["name"].upper() not in have:
                sfdb.execute(f"ALTER TABLE {X.GOLD}.{X.MAT_NAME} ADD COLUMN IF NOT EXISTS {c['name']} {c['type']}",
                             warehouse=sfdb.READ_WH)
                added.append(c["name"])
        if added:
            log.info("[rxl] added %d column(s) to %s: %s", len(added), X.T_MAT, ", ".join(added))
    except Exception as e:  # noqa: BLE001
        log.warning("[rxl] could not add the new columns to %s: %s", X.T_MAT, e)
        _heal_failed_at = time.monotonic()


_healed_at = 0.0


def ensure_tables():
    global _ensured, _healed_at
    if not _ensured:
        with _ensure_lock:
            if not _ensured:
                sfdb.execute(X.STATE_DDL, warehouse=sfdb.READ_WH)
                sfdb.execute(X.mat_ddl(X.T_MAT), warehouse=sfdb.READ_WH)
                sfdb.execute(f"""MERGE INTO {X.T_STATE} s USING (SELECT 1 AS ID) v ON s.ID = v.ID
                      WHEN NOT MATCHED THEN INSERT (ID, STATUS) VALUES (1, 'NEVER')""", warehouse=sfdb.READ_WH)
                _ensured = True
    # The column check costs an INFORMATION_SCHEMA read; once per 10 minutes is enough.
    if time.monotonic() - _healed_at > HEAL_RETRY_S or not _healed_at:
        _heal_mat_columns()
        _healed_at = time.monotonic()


def read_signature(strict=False):
    """Base signature + the day-ref read, in parallel. If the day ref cannot be read, `strict` (the
    refresh) stops with a message naming it; otherwise its part becomes '-' and the page is told why."""
    def trend():
        try:
            return {"v": scalar(X.TREND_SIG_SQL)}
        except Exception as e:  # noqa: BLE001
            return {"err": e}
    base, tr = parallel(lambda: q1(X.SIGNATURE_SQL), trend)
    if "err" in tr and strict:
        raise RuntimeError(f"The trailing-actuals source {X.T_DAY_REF} cannot be read, so the summary was not rebuilt "
                           f"(the previous snapshot is still shown). Snowflake said: {_public_error(tr['err'])}")
    return {
        "sig": X.compose_signature(base["SIG"] if base else X.UNDEFINED, None if "err" in tr else tr["v"]),
        "istToday": (base or {}).get("IST_TODAY") or None,
        "trendError": _public_error(tr["err"]) if "err" in tr else None,
    }


_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def month_label(i):
    m = i % 100
    return f"{_NAMES[m - 1] if 1 <= m <= 12 else m}-{i // 100}"


# ── Refresh (single flight in this process) ──────────────────────────────────
_refreshing = threading.Event()        # set while a build runs in this process
_refresh_lock = threading.Lock()


def run_refresh(username):
    t0 = time.monotonic()
    try:
        sg = read_signature(strict=True)    # captured BEFORE the build
        sfdb.execute(f"""UPDATE {X.T_STATE} SET STATUS = 'RUNNING', REFRESHED_BY = @who, STARTED_AT = SYSDATE(), ERROR_MSG = NULL
        WHERE ID = 1""", {"who": str(username or "unknown")[:200]}, warehouse=sfdb.READ_WH)
        saves = _q(X.SP_SAVES_SQL)
        trend = X.trend_windows(sg["istToday"] or datetime.now(timezone.utc))
        base = X.build_base_sql(sp_saves=saves, trend=trend)
        sfdb.execute(X.mat_ddl(T_NEXT, replace=True), warehouse=REFRESH_WAREHOUSE)
        sfdb.execute(X.build_insert_sql(T_NEXT, base), warehouse=REFRESH_WAREHOUSE)
        rows = int(sfdb.scalar(f"SELECT COUNT(*) FROM {T_NEXT}", warehouse=sfdb.READ_WH) or 0)
        sfdb.execute(f"ALTER TABLE {X.T_MAT} SWAP WITH {T_NEXT}", warehouse=sfdb.READ_WH)
        try:
            sfdb.execute(f"DROP TABLE IF EXISTS {T_NEXT}", warehouse=sfdb.READ_WH)
        except Exception:  # noqa: BLE001
            pass
        ms = int((time.monotonic() - t0) * 1000)
        sfdb.execute(f"""
      UPDATE {X.T_STATE}
         SET STATUS = 'DONE', SIGNATURE = @sig, REFRESHED_AT = SYSDATE(), DURATION_MS = @ms,
             ROWS_MAT = @rows, ERROR_MSG = NULL
       WHERE ID = 1""", {"sig": sg["sig"], "ms": ms, "rows": rows}, warehouse=sfdb.READ_WH)
        log.info("[rxl refresh] %s rows, %s space-plan month(s), L3M %s, L6M %s, %s ms, by %s", rows, len(saves),
                 trend["l3m"]["label"], trend["l6m"]["label"], ms, username)
    except Exception as e:  # noqa: BLE001 - the live table is untouched until the SWAP
        log.error("[rxl refresh] failed: %s", e)
        for sql, p in ((f"DROP TABLE IF EXISTS {T_NEXT}", None),
                       (f"UPDATE {X.T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @msg WHERE ID = 1", {"msg": str(e)[:2000]})):
            try:
                sfdb.execute(sql, p, warehouse=sfdb.READ_WH)
            except Exception:  # noqa: BLE001
                pass
    finally:
        _refreshing.clear()


def _accepted(content: dict):
    from .jsjson import JsJSONResponse
    return JsJSONResponse(content, status_code=202)


@router.post("/rxl-refresh")
def rxl_refresh(body: dict = Body(default=None), user: dict = Depends(require_permission(PERM_VIEW))):
    ensure_tables()
    if _refreshing.is_set():
        return _accepted({"status": "RUNNING", "joined": True})
    # Every viewer may refresh, so a rebuild with nothing new to read is refused.
    state, sg = parallel(
        lambda: q1(f"SELECT STATUS, SIGNATURE, REFRESHED_AT, ROWS_MAT FROM {X.T_STATE} WHERE ID = 1"),
        lambda: read_signature())
    current = (bool(state) and state["STATUS"] == "DONE" and (_num(state["ROWS_MAT"]) or 0) > 0
               and state["SIGNATURE"] == sg["sig"] and not sg["trendError"])
    age = float("inf")
    if state and state["REFRESHED_AT"]:
        ra = state["REFRESHED_AT"]
        ra = ra.replace(tzinfo=timezone.utc) if ra.tzinfo is None else ra
        age = (datetime.now(timezone.utc) - ra).total_seconds()
    if current and not ((body or {}).get("force") is True and age > FORCE_AFTER_S):
        return {"status": "DONE", "unchanged": True, "refreshed_at": _utc_iso(state["REFRESHED_AT"])}
    with _refresh_lock:          # another request may have started a build while this one read the state
        if _refreshing.is_set():
            return _accepted({"status": "RUNNING", "joined": True})
        _refreshing.set()
    threading.Thread(target=run_refresh, args=(user.get("username"),), name="rxl-refresh", daemon=True).start()
    return _accepted({"status": "RUNNING", "joined": False})


@router.get("/rxl-months")
def rxl_months(user: dict = Depends(require_permission(PERM_VIEW))):
    ensure_tables()

    def lineage():
        try:
            return _q(X.LINEAGE_SQL)
        except Exception as e:  # noqa: BLE001 - a table that could not be altered lists no months
            if _old_shape(e):
                return None
            raise
    state, sg, lin = parallel(lambda: q1(f"SELECT * FROM {X.T_STATE} WHERE ID = 1"),
                              lambda: read_signature(), lineage)
    st = state or {}
    status = st.get("STATUS") or "NEVER"
    if status == "RUNNING" and not _refreshing.is_set():
        status = "INTERRUPTED"
    has_data = (_num(st.get("ROWS_MAT")) or 0) > 0
    trend = X.trend_info(next((r for r in (lin or []) if r.get("TR_TO")), X.UNDEFINED))
    months = []
    for r in lin or []:
        mid = int(r["MONTH_ID"])
        months.append({
            "month_id": mid, "label": month_label(mid), "rows": _num(r["ROWS_TOTAL"]), "stores": _num(r["STORES"]),
            "sale": {"session_id": r["SALE_SESSION_ID"], "status": r["SALE_SESSION_STATUS"],
                     "sessions": _num(r["SALE_SESSIONS"]), "rows": _num(r["HAS_SALE"])},
            "auto": {"run_id": r["AUTO_RUN_ID"], "rows": _num(r["HAS_AUTO"])},
            "dm": {"sessions": _num(r["DM_SESSIONS"]), "saved_from": r["DM_SAVED_FROM"],
                   "saved_to": r["DM_SAVED_AT"], "rows": _num(r["HAS_DM"])},
            "space": {"save_id": _num(r["SP_SAVE_ID"]), "status": r["SP_STATUS"] or None, "rows": _num(r["HAS_SP"])},
            "alc": {"run_id": _num(r["ALC_RUN_ID"]), "runs": _num(r["ALC_RUNS"]), "rows": _num(r["HAS_ALC"])},
        })
    return {
        "snapshot": {
            "status": status,
            "refreshing": _refreshing.is_set(),
            "refreshed_at": _utc_iso(st.get("REFRESHED_AT")),
            "refreshed_by": st.get("REFRESHED_BY") or None,
            "started_at": _utc_iso(st.get("STARTED_AT")),
            "duration_ms": _num(st.get("DURATION_MS")),
            "rows": _num(st.get("ROWS_MAT")),
            "error": _public_error(st.get("ERROR_MSG")),
            "stale": (not has_data) or st.get("SIGNATURE") != sg["sig"] or lin is None or bool(sg["trendError"]),
            "refresh_needed": lin is None,
            "trend_source_error": sg["trendError"],
        },
        "months": months,
        "levels": [{"key": k, "label": L["label"], "floor_safe": L["floorSafe"]} for k, L in X.LEVELS.items()],
        "trend": trend,
        "measures": [{**m, "window_label": ((trend or {}).get(m["window"]) or {}).get("label") if m.get("window") else None}
                     for m in X.MEASURES],
        "gap_measures": [{"key": k, "label": G["label"]} for k, G in X.GAP_MEASURES.items()],
    }


def _plain_query(request: Request) -> dict:
    """Express req.query: a repeated key becomes an array."""
    out = {}
    for k in request.query_params.keys():
        vals = request.query_params.getlist(k)
        out[k] = vals if len(vals) > 1 else vals[0]
    return out


@router.get("/rxl-summary")
def rxl_summary(request: Request, user: dict = Depends(require_permission(PERM_VIEW))):
    read = X.parse_read(_plain_query(request))
    if read.get("error"):
        raise ApiError(400, read["error"])
    ensure_tables()
    lv, pr = X.build_level_sql(read), X.build_parent_sql(read)
    try:
        children, parent = parallel(lambda: _q(lv["sql"], lv["binds"]), lambda: _q(pr["sql"], pr["binds"]))
    except Exception as e:  # noqa: BLE001
        if _old_shape(e):
            raise _old_shape_error()
        raise
    return X.shape_level(read, children, parent)


@router.get("/rxl-gaps")
def rxl_gaps(request: Request, user: dict = Depends(require_permission(PERM_VIEW))):
    g = X.build_gap_sql(_plain_query(request))
    if g.get("error"):
        raise ApiError(400, g["error"])
    ensure_tables()
    try:
        rows = _q(g["sql"], g["binds"])
    except Exception as e:  # noqa: BLE001
        if _old_shape(e):
            raise _old_shape_error()
        raise
    return {
        "level": g["level"], "measure": g["measure"], "label": g["label"], "limit": g["limit"],
        "rows": [{"key": "NA" if r["K"] is None else str(to_js(r["K"])), "name": r["NAME"] or None,
                  "gap": _num(r["GAP"]), "pct": _num(r["PCT"]), "plan_v": _num(r["PLAN_V"]), "bgt_v": _num(r["BGT_V"]),
                  "ly_v": _num(r["LY_V"]), "auto_fix": _num(r["AUTO_FIX"]), "model_fix": _num(r["MODEL_FIX"]),
                  "bgt_fix": _num(r["BGT_FIX"]), "planned_fix": _num(r["PLANNED_FIX"]), "disp_q": _num(r["DISP_Q"]),
                  "sale_pd_q": _num(r["SALE_PD_Q"])} for r in rows],
    }
