"""Plan Store Live (/api/aks-plan-store-live). Port of mis-service/src/routes/akash/planStoreLive.js
plus the apply step of db/spFixOverride.js.

One store x MAJ_CAT x month surface of the LIVE plans (db-scripts/505):
  Sale         AKS_GOLD.VW_MONTH_PLAN_LIVE (approved): WITH / WITHOUT STR qty, value
  Fixture core the ACCEPTED Space Plan save per month (AKS_OPS.SP_SAVE_LOG), summed over floors
  Transfer in  MTF_IN_PLAN_SAVED of the approved session: TRF_IN_STK_Q x 1000
  Purchase     MTF_PP_PLAN_SAVED, same approval: BGT_PUR_Q_INIT x 1000, split to stores by TRF share
  RDC_CD       the store's RDC from AKS_SILVER.SLV_MIS_STORE_MASTER
  Auto fix     AKS_GOLD.VW_AUTO_SALE_LIVE L7 / MTD / L30 AUTO_FIX (db-scripts/553)

POST /sync rebuilds AKS_GOLD.PLAN_STORE_LIVE (INSERT OVERWRITE: atomic, keeps the grants);
AKS_GOLD.VW_PLAN_STORE_LIVE reads it. A plan with no row leaves its columns NULL, never 0.
"""
import json
import logging
import re
import threading
import time

from fastapi import APIRouter, Depends, Request

from .. import sfdb
from .common import APP_WH, esc, json_param, parallel, parse_int, q, q1
from .jsjson import JsRouter, stream_envelope, to_js, variant
from .security import require_permission

log = logging.getLogger(__name__)
router = JsRouter()

# Its own page module since 03-Dec-2026 (was Plan Live 360's): view, export, sync.
PERM = "aks_plan_store_live:view"
PERM_SYNC = "aks_plan_store_live:sync"
G = "V2RETAIL.AKS_GOLD"
OPS = "V2RETAIL.AKS_OPS"
T_LIVE = f"{G}.PLAN_STORE_LIVE"
V_LIVE = f"{G}.VW_PLAN_STORE_LIVE"
T_STATE = f"{OPS}.PLAN_STORE_LIVE_STATE"
T_OVR = "V2RETAIL.AKS_SILVER.SLV_SP_FIX_OVERRIDE"
NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"


def _actor(user):
    return user.get("username") or user.get("email") or "unknown"


# What the snapshot was built from: moves when a month plan, an MTF month or a space save is
# approved / accepted / changed.
SIGNATURE_SQL = f"""
  SELECT COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(COUNT(*)) FROM {OPS}.MONTH_PLAN_APPROVAL), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(COUNT(*)) FROM {OPS}.MTF_MONTH_APPROVAL), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(SAVED_AT)) || '#' || TO_VARCHAR(MAX(ID)) || '#' || TO_VARCHAR(COUNT_IF(UPPER(TRIM(STATUS)) = 'ACCEPTED'))
                   FROM {OPS}.SP_SAVE_LOG), '-') || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(APPROVED_AT)) || '#' || TO_VARCHAR(SUM(RUN_ID)) FROM {OPS}.AUTO_SALE_NEW_APPROVAL), '-') AS SIG"""


def fixture_saves():
    """The accepted Fixture Core save per month: with-floor mode, newest; PLAN_MONTH 'OCT-26' only."""
    rows = q(f"""
    WITH L AS (
      SELECT UPPER(TRIM(PLAN_MONTH)) AS PM, TABLE_NAME, SAVED_AT, ID
      FROM {OPS}.SP_SAVE_LOG
      WHERE COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED'
        AND COALESCE(TRY_PARSE_JSON(FILTER_JSON):with_floor::BOOLEAN, TRUE) = TRUE
        AND REGEXP_LIKE(UPPER(TRIM(PLAN_MONTH)), '^[A-Z]{{3}}-[0-9]{{2}}$')
      QUALIFY ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH)) ORDER BY SAVED_AT DESC, ID DESC) = 1
    )
    SELECT L.PM, L.TABLE_NAME, TO_NUMBER(TO_CHAR(TO_DATE(L.PM, 'MON-YY'), 'YYYYMM')) AS MONTH_ID
    FROM L
    JOIN V2RETAIL.INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = 'AKS_GOLD' AND t.TABLE_NAME = L.TABLE_NAME
    ORDER BY 3""")
    return [{"planMonth": r["PM"], "table": r["TABLE_NAME"], "monthId": int(r["MONTH_ID"])} for r in rows]


def build_select(saves, by):
    """The SELECT behind the snapshot, in PLAN_STORE_LIVE column order. Byte-identical to the Node
    buildSelect, which the parity check compares."""
    if saves:
        fix_arms = "\n      UNION ALL".join(f"""
      SELECT {s['monthId']} AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
             SUM(NVL("FINAL FIX WITH INC (PUR)", 0)) AS FIX, SUM(NVL("FINAL DISP QTY", 0)) AS DISP,
             '{esc(s['table'])}' AS SP_TABLE
      FROM {G}."{s['table'].replace('"', '')}"
      WHERE ST_CD IS NOT NULL AND MAJ_CAT IS NOT NULL
      GROUP BY 2, 3""" for s in saves)
    else:
        fix_arms = """SELECT NULL::NUMBER AS MONTH_ID, NULL::VARCHAR AS ST_CD, NULL::VARCHAR AS MAJ_CAT, NULL::FLOAT AS FIX,
              NULL::FLOAT AS DISP, NULL::VARCHAR AS SP_TABLE WHERE FALSE"""
    return f"""
WITH SALE AS (
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, TRIM(ST_CD) AS ST_CD,
         MAX(ST_NM) AS ST_NM, TRIM(MAJ_CAT) AS MAJ_CAT,
         SUM(WITH_STR_FINAL_Q) AS WQ, SUM(WITH_STR_FINAL_V) AS WV, SUM(WO_STR_FINAL_Q) AS OQ, SUM(WO_STR_FINAL_V) AS OV,
         MAX(SESSION_ID) AS SALE_SESSION
  FROM {G}.VW_MONTH_PLAN_LIVE
  GROUP BY 1, 2, 4
), FIX AS ({fix_arms}
), TRF AS (
  SELECT s.MONTH_ID, TRIM(s.ST_CD) AS ST_CD, MAX(s.ST_NM) AS ST_NM, TRIM(s.MAJ_CAT) AS MAJ_CAT, MAX(TRIM(s.RDC_CD)) AS RDC_CD,
         SUM(s.TRF_IN_STK_Q) * 1000 AS TRF, MAX(s.SESSION_ID) AS MTF_SESSION
  FROM {G}.MTF_IN_PLAN_SAVED s
  JOIN {OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  GROUP BY 1, 2, 4
), TS AS (
  SELECT TRF.*,
         SUM(TRF) OVER (PARTITION BY MONTH_ID, RDC_CD, MAJ_CAT) AS RDC_TRF,
         COUNT(*) OVER (PARTITION BY MONTH_ID, RDC_CD, MAJ_CAT) AS RDC_N
  FROM TRF
), PP AS (
  SELECT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, SUM(s.BGT_PUR_Q_INIT) * 1000 AS PP
  FROM {G}.MTF_PP_PLAN_SAVED s
  JOIN {OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
  GROUP BY 1, 2, 3
), ASL AS (
  /* Auto Sale Live AUTO FIX per reference block (db-scripts/553) */
  SELECT TO_NUMBER(TO_CHAR(TO_DATE(MONTH_YEAR, 'MON-YYYY'), 'YYYYMM')) AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         SUM(L7_AUTO_FIX) AS FIX_L7, SUM(MTD_AUTO_FIX) AS FIX_MTD, SUM(L30_AUTO_FIX) AS FIX_L30
  FROM {G}.VW_AUTO_SALE_LIVE
  GROUP BY 1, 2, 3
), K AS (
  SELECT MONTH_ID, ST_CD, MAJ_CAT FROM SALE
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM FIX
  UNION SELECT MONTH_ID, ST_CD, MAJ_CAT FROM TRF
), SM AS (
  /* the store's own RDC (DH24 / DW01 ...) by store code (user, 19-Oct-2026): the MTF plans carry one
     combined RDC ('CO') for every store, and sale / fixture rows carry none. The purchase split
     below still runs on the plan's RDC. */
  SELECT TRIM(ST_CD) AS ST_CD, ST_NM, NULLIF(TRIM(RDC_CD), '') AS RDC_CD
  FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
  QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1
)
SELECT K.MONTH_ID,
       UPPER(TO_CHAR(TO_DATE(TO_VARCHAR(K.MONTH_ID), 'YYYYMM'), 'MON-YYYY')) AS MONTH_YEAR,
       K.ST_CD, COALESCE(S.ST_NM, M.ST_NM, T.ST_NM) AS ST_NM, M.RDC_CD, K.MAJ_CAT,
       S.WQ, S.WV, S.OQ, S.OV,
       F.FIX, F.DISP,
       T.TRF,
       IFF(P.PP IS NULL, NULL, P.PP * IFF(T.RDC_TRF > 0, T.TRF / T.RDC_TRF, 1 / T.RDC_N)) AS BGT_PUR_INIT,
       P.PP AS RDC_BGT_PUR_INIT,
       IFF(P.PP IS NULL, NULL, IFF(T.RDC_TRF > 0, T.TRF / T.RDC_TRF, 1 / T.RDC_N)) AS PUR_SHARE,
       S.ST_CD IS NOT NULL, F.ST_CD IS NOT NULL, T.ST_CD IS NOT NULL, P.PP IS NOT NULL,
       S.SALE_SESSION, F.SP_TABLE, T.MTF_SESSION,
       {NOW_IST}, '{esc(by)}',
       A.FIX_L7, A.FIX_MTD, A.FIX_L30
FROM K
LEFT JOIN SALE S ON S.MONTH_ID = K.MONTH_ID AND S.ST_CD = K.ST_CD AND S.MAJ_CAT = K.MAJ_CAT
LEFT JOIN FIX F  ON F.MONTH_ID = K.MONTH_ID AND F.ST_CD = K.ST_CD AND F.MAJ_CAT = K.MAJ_CAT
LEFT JOIN TS T   ON T.MONTH_ID = K.MONTH_ID AND T.ST_CD = K.ST_CD AND T.MAJ_CAT = K.MAJ_CAT
LEFT JOIN PP P   ON P.MONTH_ID = T.MONTH_ID AND P.RDC_CD = T.RDC_CD AND P.MAJ_CAT = T.MAJ_CAT
LEFT JOIN ASL A  ON A.MONTH_ID = K.MONTH_ID AND A.ST_CD = K.ST_CD AND A.MAJ_CAT = K.MAJ_CAT
LEFT JOIN SM M   ON M.ST_CD = K.ST_CD"""


# ── SP Masters "ST-MAJ CAT Fix Override" re-apply (spFixOverride.js) ──────────
# Only PLAN_STORE_LIVE rows that already exist are touched; GANDOLA <- FIX, DISPLAY <- DISPLAY_Q,
# else FIX x FINAL_DENSITY; a blank override value leaves the column as it was.
def _reapply_fix_override():
    t = q1("""SELECT COUNT(*) AS N FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
               WHERE TABLE_SCHEMA = 'AKS_SILVER' AND TABLE_NAME = 'SLV_SP_FIX_OVERRIDE'""")
    if not int((t or {}).get("N") or 0):
        return {"updated": 0, "skipped": 0, "skippedSample": []}
    updated = sfdb.execute(f"""
  UPDATE {T_LIVE} p
     SET FINAL_FIX_WITH_INC_PUR = COALESCE(o.FIX, p.FINAL_FIX_WITH_INC_PUR),
         FINAL_DISP_QTY = COALESCE(o.DISPLAY_Q, o.FIX * o.FINAL_DENSITY, p.FINAL_DISP_QTY)
    FROM {T_OVR} o
   WHERE p.MONTH_ID = o.MONTH_ID AND TRIM(p.ST_CD) = o.ST_CD AND TRIM(p.MAJ_CAT) = o.MAJ_CAT
     AND (o.FIX IS NOT NULL OR o.DISPLAY_Q IS NOT NULL)
     """, warehouse=sfdb.COMPUTE_WH)
    miss = q(f"""
    SELECT o.MONTH_ID, o.ST_CD, o.MAJ_CAT
      FROM {T_OVR} o
     WHERE NOT EXISTS (
           SELECT 1 FROM {T_LIVE} p
            WHERE p.MONTH_ID = o.MONTH_ID AND TRIM(p.ST_CD) = o.ST_CD AND TRIM(p.MAJ_CAT) = o.MAJ_CAT)
     ORDER BY 1, 2, 3""")
    return {"updated": int(updated or 0), "skipped": len(miss),
            "skippedSample": [f"{to_js(r['MONTH_ID'])} {r['ST_CD']} {r['MAJ_CAT']}" for r in miss[:25]]}


def _republish_mis_views():
    """The MIS report builder's Plan Store Live blocks have DYNAMIC months; a published SILVER
    view's columns are fixed at CREATE, so every Sync republishes them. In the background: a view
    that fails to republish must not fail the Sync."""
    def run():
        try:
            from ..routes.sf_mis_report import mis_publish_live
            r = mis_publish_live()
            log.info("[plan-store-live] MIS views republished: %s", json.dumps(to_js(r))[:500])
        except Exception as e:  # noqa: BLE001
            log.warning("[plan-store-live] MIS view republish failed: %s", e)
    threading.Thread(target=run, name="psl-republish", daemon=True).start()


def run_sync(by: str) -> dict:
    t0 = time.monotonic()
    sig = (q1(SIGNATURE_SQL) or {}).get("SIG") or "-"
    sfdb.execute(f"UPDATE {T_STATE} SET STATUS = 'RUNNING', ERROR_MSG = NULL WHERE ID = 1", warehouse=APP_WH)
    try:
        saves = fixture_saves()
        sfdb.execute(f"INSERT OVERWRITE INTO {T_LIVE} {build_select(saves, by)}", warehouse=sfdb.COMPUTE_WH)
        override = _reapply_fix_override()
        cnt = q1(f"SELECT COUNT(*) AS N FROM {T_LIVE}")
        lost = q1(f"""
      WITH PP AS (
        SELECT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT, SUM(s.BGT_PUR_Q_INIT) * 1000 AS PP
        FROM {G}.MTF_PP_PLAN_SAVED s
        JOIN {OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID
        GROUP BY 1, 2, 3),
      TR AS (  -- the plan's RDC, not the snapshot's RDC_CD (that one is the store master's)
        SELECT DISTINCT s.MONTH_ID, TRIM(s.RDC_CD) AS RDC_CD, TRIM(s.MAJ_CAT) AS MAJ_CAT
        FROM {G}.MTF_IN_PLAN_SAVED s
        JOIN {OPS}.MTF_MONTH_APPROVAL a ON a.SESSION_ID = s.SESSION_ID AND a.MONTH_ID = s.MONTH_ID)
      SELECT COUNT(*) AS N, SUM(PP.PP) AS Q, (SELECT SUM(PP) FROM PP) AS TOT FROM PP
      WHERE NOT EXISTS (SELECT 1 FROM TR WHERE TR.MONTH_ID = PP.MONTH_ID AND TR.RDC_CD = PP.RDC_CD AND TR.MAJ_CAT = PP.MAJ_CAT)""") or {}
        n_rows = int(to_js((cnt or {}).get("N")) or 0)
        sources = {
            "signature": sig,
            "fixture": [{"month": s["planMonth"], "table": s["table"]} for s in saves],
            "purchaseUnallocated": {"keys": to_js(lost.get("N")) or 0, "qty": to_js(lost.get("Q")) or 0,
                                    "total": to_js(lost.get("TOT")) or 0},
            "fixOverride": {"updated": override["updated"], "skipped": override["skipped"]},
        }
        ms = int((time.monotonic() - t0) * 1000)
        sfdb.execute(f"""UPDATE {T_STATE} SET STATUS = 'DONE', SYNCED_AT = {NOW_IST}, SYNCED_BY = @by, DURATION_MS = {ms},
        ROWS_SAVED = {n_rows}, SOURCES = PARSE_JSON(@s), ERROR_MSG = NULL WHERE ID = 1""",
                     {"by": by, "s": json.dumps(sources, separators=(",", ":"))}, warehouse=APP_WH)
        _republish_mis_views()
        return {"ok": True, "rows": n_rows, "ms": ms, "sources": sources}
    except Exception as e:
        try:
            sfdb.execute(f"UPDATE {T_STATE} SET STATUS = 'FAILED', ERROR_MSG = @e WHERE ID = 1",
                         {"e": str(e)[:3900]}, warehouse=APP_WH)
        except Exception:  # noqa: BLE001
            pass
        raise


# Single flight: a second Sync (button or Auto Sale approval) joins the one already running.
_sync_lock = threading.Lock()
_sync_state: dict = {"event": None, "result": None, "error": None}


def _single_flight(by: str) -> dict:
    with _sync_lock:
        ev = _sync_state["event"]
        owner = ev is None
        if owner:
            ev = threading.Event()
            _sync_state.update(event=ev, result=None, error=None)
    if owner:
        try:
            _sync_state["result"] = run_sync(by)
        except Exception as e:  # noqa: BLE001
            _sync_state["error"] = e
        finally:
            with _sync_lock:
                _sync_state["event"] = None
            ev.set()
    else:
        ev.wait()
    if _sync_state["error"] is not None:
        raise _sync_state["error"]
    return _sync_state["result"]


@router.post("/sync")
def sync(user: dict = Depends(require_permission(PERM_SYNC))):
    return _single_flight(_actor(user))


@router.get("/status")
def status(user: dict = Depends(require_permission(PERM))):
    st, sig, months = parallel(
        lambda: q1(f"""SELECT STATUS, TO_VARCHAR(SYNCED_AT, 'YYYY-MM-DD HH24:MI') AS SYNCED_AT, SYNCED_BY, DURATION_MS, ROWS_SAVED, SOURCES, ERROR_MSG
                 FROM {T_STATE} WHERE ID = 1"""),
        lambda: q1(SIGNATURE_SQL),
        lambda: q(f"""SELECT MONTH_ID, MONTH_YEAR, COUNT(*) AS N, COUNT_IF(HAS_SALE) AS SALE, COUNT_IF(HAS_FIX) AS FIX,
                     COUNT_IF(HAS_TRF) AS TRF, COUNT_IF(HAS_PUR) AS PUR
              FROM {T_LIVE} GROUP BY 1, 2 ORDER BY 1"""),
    )
    src = variant(st.get("SOURCES")) if st else None
    return {
        "view": V_LIVE, "table": T_LIVE,
        "status": (st or {}).get("STATUS") or "NEVER", "syncedAt": (st or {}).get("SYNCED_AT") or None,
        "syncedBy": (st or {}).get("SYNCED_BY") or None,
        "durationMs": to_js((st or {}).get("DURATION_MS")) or None, "rows": to_js((st or {}).get("ROWS_SAVED")) or 0,
        "error": (st or {}).get("ERROR_MSG") or None,
        "sources": src or None,
        "stale": (not st or st["STATUS"] != "DONE"
                  or ((src or {}).get("signature") or "") != ((sig or {}).get("SIG") or "")),
        "months": [{**dict(m), "MONTH_ID": to_js(m["MONTH_ID"])} for m in months],
    }


# ── grid ── reads the view, so it shows the view's names (db-scripts/506).
COLS = ["MONTH_YEAR", "MONTH_ID", "ST_CD", "ST_NM", "RDC_CD", "MAJ_CAT",
        "SALE_BGT_Q", "SALE_BGT_V", "GANDOLA", "DISPLAY", "DISPLAY_V", "ST_MODEL_FIX", "TRANSFER_QTY", "PURCHASE_QTY",
        "AUTO_FIX_L7D", "AUTO_FIX_MTD", "AUTO_FIX_L30D"]
NUM = {"MONTH_ID", "SALE_BGT_Q", "SALE_BGT_V", "GANDOLA", "DISPLAY", "DISPLAY_V", "ST_MODEL_FIX", "TRANSFER_QTY",
       "PURCHASE_QTY", "AUTO_FIX_L7D", "AUTO_FIX_MTD", "AUTO_FIX_L30D"}


def qid(c):
    return f'"{c}"'


def shown(c):
    return f"ROUND({qid(c)}, 2)" if c in NUM and c not in ("MONTH_ID", "PUR_SHARE") else qid(c)


def filter_key(c):
    return f"TO_VARCHAR({shown(c)}::FLOAT)" if c in NUM else f"TO_VARCHAR({qid(c)})"


_MONTH_RE = re.compile(r"^[A-Z]{3}-\d{4}$")


def where(qs):
    parts = ["TRUE"]
    ms = [m for m in (x.strip().upper() for x in str(qs.get("months") or "").split(",")) if _MONTH_RE.match(m)]
    if ms:
        parts.append(f"MONTH_YEAR IN ({', '.join(chr(39) + m + chr(39) for m in ms)})")
    s = str(qs.get("search") or "").strip()
    if s:
        lit = f"'%{esc(s, 100)}%'"
        parts.append(f"(ST_CD ILIKE {lit} OR ST_NM ILIKE {lit} OR MAJ_CAT ILIKE {lit} OR RDC_CD ILIKE {lit})")
    f = json_param(qs.get("filters")) if qs.get("filters") else {}
    if not isinstance(f, dict):
        f = {}
    for col, vals in f.items():
        if col not in COLS or not isinstance(vals, list) or not vals:
            continue
        names = [f"'{esc(v)}'" for v in vals if v != "" and v is not None]
        ors = []
        if names:
            ors.append(f"{filter_key(col)} IN ({', '.join(names)})")
        if any(v == "" or v is None for v in vals):
            ors.append(f"{qid(col)} IS NULL")
        if ors:
            parts.append(f"({' OR '.join(ors)})")
    return f"WHERE {' AND '.join(parts)}"


@router.get("/rows")
def rows(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    w = where(qs)
    all_ = qs.get("all") == "true"
    limit = 2000000 if all_ else min(5000, max(1, parse_int(qs.get("limit")) or 100))
    page = 1 if all_ else max(1, parse_int(qs.get("page")) or 1)
    dir_ = "DESC" if str(qs.get("dir") or "").lower() == "desc" else "ASC"
    sort = f"{qid(qs.get('sort'))} {dir_} NULLS LAST" if qs.get("sort") in COLS else "MONTH_ID, ST_CD, MAJ_CAT"
    rows_sql = (f"SELECT {', '.join(f'{shown(c)} AS {qid(c)}' for c in COLS)} FROM {V_LIVE} {w}\n"
                f"              ORDER BY {sort} LIMIT {limit} OFFSET {(page - 1) * limit}")
    count_sql = f"SELECT COUNT(*) AS N FROM {V_LIVE} {w}"

    def envelope(data, cnt):
        return {"data": data, "total": int(to_js((cnt or {}).get("N")) or 0), "page": page, "limit": limit,
                "columns": COLS, "naCols": [], "totals": None}
    if all_:
        return stream_envelope(envelope(None, q1(count_sql)), "data", sfdb.iter_rows(rows_sql, warehouse=APP_WH))
    data, cnt = parallel(lambda: q(rows_sql), lambda: q1(count_sql))
    return envelope(data, cnt)


@router.get("/distinct")
def distinct(request: Request, user: dict = Depends(require_permission(PERM))):
    qs = request.query_params
    col = qs.get("col")
    if col not in COLS:
        return {"values": [], "capped": False}
    w = where({**dict(qs), "filters": None, "search": None})
    s = str(qs.get("search") or "").strip()
    extra = f"AND {filter_key(col)} ILIKE '%{esc(s, 100)}%'" if s else ""
    vals = q(f"""SELECT DISTINCT {filter_key(col)} AS V FROM {V_LIVE} {w}
      {extra} ORDER BY 1 NULLS FIRST LIMIT 1000""")
    return {"values": ["" if r["V"] is None else str(r["V"]) for r in vals], "capped": len(vals) == 1000}
