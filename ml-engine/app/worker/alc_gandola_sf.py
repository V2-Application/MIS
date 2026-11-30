"""
ALLOCATION GANDOLA — the dynamic ALC FIX engine (Snowflake).

Stock-based gondola fix per Store x MAJ_CAT, rebuilt from sheet ST-MJ of
MSA-STK-BASED-FIX-22-09-DH24.xlsb. Config lives in V2RETAIL.AKS_OPS.ALC_*
(db-scripts/412-414); this module runs it.

Step 4 (this file today): the SNAPSHOT — freeze every engine input for one RDC
or ALL RDCs and a run date, so any number of runs (strategies, re-runs) work on
identical data.

    build_snapshot(rdc="ALL" | "DH24" | ..., run_date="2026-09-28", user="...")

      1. resolve the RDCs in scope and the latest APPROVED ARS session of each
         (BRONZE.ARS_GRID_MJ; rows with no SESSION_ID are unapproved working
         rows and are ignored)
      2. write AKS_OPS.ALC_SNAPSHOT (status BUILDING)
      3. run alc_gandola_sql/snapshot_st_mj.sql  -> ALC_SNAP_INPUT     (ST x MJ)
             alc_gandola_sql/snapshot_mj.sql     -> ALC_SNAP_INPUT_MJ  (RDC x MJ)
      4. record source freshness (ALC_SOURCE_MAP date columns) and data-quality
         counts per RDC in ALC_SNAPSHOT.SOURCE_VERSIONS, status READY

Every source is READ ONLY — including the Store Master (AKS_SILVER.SLV_DIM_STORE)
and the Product Master (AKS_SILVER.SLV_DIM_PRODUCT). The only writes are to the
module's own AKS_OPS.ALC_SNAPSHOT / ALC_SNAP_INPUT / ALC_SNAP_INPUT_MJ.

CLI (for testing):
    python -m app.worker.alc_gandola_sf snapshot --rdc ALL --date 2026-09-28
"""
import datetime as _dt
import json
import logging
import os
import re

from .auto_gandola_sf import get_sf_connection

logger = logging.getLogger(__name__)

SQL_DIR = os.path.join(os.path.dirname(__file__), "alc_gandola_sql")
OPS = "V2RETAIL.AKS_OPS"

# Input columns whose NULL / zero share is reported per RDC after a snapshot —
# the ones the engine cannot do without. A high share points at a source gap.
QUALITY_COLS = {
    "no_budget_fix":   "NVL(BGT_FIX_RAW, 0) = 0",
    "no_floor":        "FLR IS NULL",
    "no_floor_fix":    "FLR_FIX IS NULL",
    "no_disp_per_fix": "DISP_Q_PER_FIX IS NULL",
    "no_cm_sales_pd":  "CM_AUTO_PD IS NULL",
    "no_min_max":      "MAX_FIX IS NULL",
    "no_store_master": "ST_STAT IS NULL",
    "no_product":      "SEG IS NULL",
    "no_auto_fix":     "NVL(AUTO_FIX_L7, 0) = 0",
    "no_cover_days":   "INT_PRD_DAYS IS NULL",
}

_RDC_RE = re.compile(r"^[A-Z0-9]{2,10}$")


def _sql(name):
    with open(os.path.join(SQL_DIR, name), encoding="utf-8") as f:
        return f.read()


def _one(cur, sql, params=None):
    cur.execute(sql, params or {})
    return cur.fetchone()


def resolve_rdcs(cur, rdc, run_date):
    """[(RDC_CD, SESSION_ID)] — the latest approved ARS session per RDC on or
    before the run date. rdc = 'ALL' or one RDC code."""
    cur.execute(
        """
        SELECT RDC, MAX(SESSION_ID)
        FROM V2RETAIL.BRONZE.ARS_GRID_MJ
        WHERE SESSION_ID IS NOT NULL AND APPROVED_AT IS NOT NULL
          AND LEFT(SESSION_ID, 8) <= TO_CHAR(%(rd)s::DATE, 'YYYYMMDD')
          AND (%(rdc)s = 'ALL' OR RDC = %(rdc)s)
        GROUP BY RDC ORDER BY RDC
        """,
        {"rd": run_date, "rdc": rdc},
    )
    return [(r[0], r[1]) for r in cur.fetchall()]


def _freshness(cur):
    """{INPUT_CODE: {object, column, max_date}} for active v1 sources with a date column."""
    cur.execute(
        f"""SELECT INPUT_CODE, VERSION, SOURCE_OBJECT, DATE_COLUMN, MAX_AGE_DAYS, REQUIRED
            FROM {OPS}.ALC_SOURCE_MAP
            WHERE ACTIVE AND SOURCE_OBJECT IS NOT NULL AND DATE_COLUMN IS NOT NULL
            QUALIFY ROW_NUMBER() OVER (PARTITION BY INPUT_CODE ORDER BY VERSION DESC) = 1"""
    )
    rows = cur.fetchall()
    out, cache = {}, {}
    for code, ver, obj, col, max_age, required in rows:
        key = (obj, col)
        if key not in cache:
            # obj / col come from our own config table; still, accept identifiers only.
            if not re.fullmatch(r"[A-Z0-9_.]+", obj or "") or not re.fullmatch(r"[A-Z0-9_]+", col or ""):
                cache[key] = None
            else:
                try:
                    cache[key] = _one(cur, f"SELECT MAX({col})::DATE FROM {obj}")[0]
                except Exception as e:  # a view we cannot read should not kill the snapshot
                    logger.warning("freshness %s.%s: %s", obj, col, e)
                    cache[key] = None
        d = cache[key]
        out[code] = {"version": ver, "object": obj, "column": col,
                     "max_date": d.isoformat() if d else None,
                     "max_age_days": max_age, "required": bool(required)}
    return out


def _quality(cur, snapshot_id):
    sel = ", ".join(f"COUNT_IF({cond}) AS {name}" for name, cond in QUALITY_COLS.items())
    cur.execute(
        f"""SELECT RDC_CD, COUNT(*) AS ROWS_, COUNT(DISTINCT ST_CD) AS STORES,
                   COUNT(DISTINCT MAJ_CAT) AS MJS, SUM(BGT_FIX_RAW) AS BGT_FIX, {sel}
            FROM {OPS}.ALC_SNAP_INPUT WHERE SNAPSHOT_ID = %(sid)s GROUP BY RDC_CD ORDER BY RDC_CD""",
        {"sid": snapshot_id},
    )
    cols = [c[0].lower() for c in cur.description]
    res = {}
    for row in cur.fetchall():
        rec = dict(zip(cols, row))
        rdc = rec.pop("rdc_cd")
        res[rdc] = {k: (float(v) if isinstance(v, (int, float)) or hasattr(v, "as_tuple") else v)
                    for k, v in rec.items()}
    return res


def build_snapshot(rdc="ALL", run_date=None, user="system", note=None, conn=None):
    """Freeze all engine inputs for `rdc` ('ALL' or a code) on `run_date` (YYYY-MM-DD).
    Returns {snapshot_id, rdc_list, sessions, rows_st_mj, rows_mj, quality, stale}."""
    rdc = (rdc or "ALL").strip().upper()
    if rdc != "ALL" and not _RDC_RE.match(rdc):
        raise ValueError(f"bad RDC code: {rdc!r}")
    run_date = _dt.date.fromisoformat(str(run_date or _dt.date.today()))  # validates the date
    rd = run_date.isoformat()

    own = conn is None
    conn = conn or get_sf_connection()
    cur = conn.cursor()
    snapshot_id = None
    try:
        rdcs = resolve_rdcs(cur, rdc, rd)
        if not rdcs:
            raise RuntimeError(f"No approved ARS session for {rdc} on or before {rd}.")
        rdc_list = [r for r, _ in rdcs]
        sessions = {r: s for r, s in rdcs}

        snapshot_id = int(_one(cur, f"SELECT {OPS}.ALC_SNAPSHOT_SEQ.NEXTVAL")[0])
        cur.execute(
            f"""INSERT INTO {OPS}.ALC_SNAPSHOT
                  (SNAPSHOT_ID, RDC_CD, RUN_DATE, ARS_SESSION_ID, RDC_LIST, ARS_SESSIONS, STATUS, NOTE, CREATED_BY, CREATED_AT)
                SELECT %(sid)s, %(rdc)s, %(rd)s::DATE, %(one_sess)s, PARSE_JSON(%(rl)s)::ARRAY, PARSE_JSON(%(ss)s),
                       'BUILDING', %(note)s, %(user)s, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ""",
            {"sid": snapshot_id, "rdc": rdc, "rd": rd,
             "one_sess": sessions[rdc_list[0]] if len(rdc_list) == 1 else None,
             "rl": json.dumps(rdc_list), "ss": json.dumps(sessions), "note": note, "user": user},
        )

        # Session inputs for the two snapshot statements.
        cur.execute("CREATE OR REPLACE TEMPORARY TABLE T_ALC_RDC (RDC_CD VARCHAR(20), SESSION_ID VARCHAR(100))")
        cur.executemany("INSERT INTO T_ALC_RDC (RDC_CD, SESSION_ID) VALUES (%s, %s)", rdcs)
        cur.execute(f"SET (ALC_RD, ALC_SID) = ('{rd}'::DATE, {snapshot_id})")  # both validated above

        cur.execute(_sql("snapshot_st_mj.sql"))
        rows_st_mj = cur.rowcount
        cur.execute(_sql("snapshot_mj.sql"))
        rows_mj = cur.rowcount

        fresh = _freshness(cur)
        stale = [c for c, f in fresh.items()
                 if f["required"] and f["max_age_days"] is not None and f["max_date"]
                 and (run_date - _dt.date.fromisoformat(f["max_date"])).days > f["max_age_days"]]
        quality = _quality(cur, snapshot_id)

        cur.execute(
            f"""UPDATE {OPS}.ALC_SNAPSHOT
                   SET STATUS = 'READY', ROWS_ST_MJ = %(a)s, ROWS_MJ = %(b)s,
                       SOURCE_VERSIONS = PARSE_JSON(%(sv)s)
                 WHERE SNAPSHOT_ID = %(sid)s""",
            {"a": rows_st_mj, "b": rows_mj, "sid": snapshot_id,
             "sv": json.dumps({"sources": fresh, "stale_required": stale, "quality": quality})},
        )
        return {"snapshot_id": snapshot_id, "rdc": rdc, "rdc_list": rdc_list, "sessions": sessions,
                "rows_st_mj": rows_st_mj, "rows_mj": rows_mj, "quality": quality, "stale": stale}
    except Exception as e:
        if snapshot_id is not None:
            try:
                cur.execute(f"UPDATE {OPS}.ALC_SNAPSHOT SET STATUS = 'FAILED', NOTE = %(m)s WHERE SNAPSHOT_ID = %(sid)s",
                            {"m": str(e)[:1000], "sid": snapshot_id})
            except Exception:
                pass
        raise
    finally:
        cur.close()
        if own:
            conn.close()


# ── Step 5: parameters + pre-steps ───────────────────────────────────────────

def _statements(sql_text):
    """Split a .sql file on ';' at line ends. Our engine files keep ';' out of
    comments and literals, so this is safe for them (not a general parser)."""
    out = []
    for chunk in sql_text.split(";"):
        body = "\n".join(l for l in chunk.splitlines() if not l.strip().startswith("--")).strip()
        if body:
            out.append(chunk.strip())
    return out


def resolve_params(cur, rdc_list, run_date):
    """{rdc: {PARAM_CODE: value}} — GLOBAL override > definition default, then
    an RDC override on top, among values valid on the run date. Row-level scopes
    (SEG / DIV / MJ / STORE / STORE_MJ) are applied by the pass templates (step 6);
    if any exist they are reported in the run's warnings."""
    cur.execute(f"SELECT PARAM_CODE, DATA_TYPE, DEFAULT_VALUE FROM {OPS}.ALC_PARAM_DEF")
    defs = {c: (t, json.loads(v) if isinstance(v, str) else v) for c, t, v in cur.fetchall()}
    cur.execute(
        f"""SELECT PARAM_CODE, SCOPE_TYPE, SCOPE_KEY, RDC_CD, VALUE
            FROM {OPS}.ALC_PARAM_VALUE
            WHERE VALID_FROM <= %(rd)s::DATE AND (VALID_TO IS NULL OR VALID_TO >= %(rd)s::DATE)
            QUALIFY ROW_NUMBER() OVER (PARTITION BY PARAM_CODE, SCOPE_TYPE, SCOPE_KEY, RDC_CD
                                       ORDER BY VALID_FROM DESC) = 1""",
        {"rd": run_date},
    )
    overrides = cur.fetchall()
    out, row_level = {}, []
    for rdc in rdc_list:
        vals = {c: v for c, (t, v) in defs.items()}
        for code, scope, key, o_rdc, value in overrides:
            v = json.loads(value) if isinstance(value, str) else value
            if scope == "GLOBAL":
                vals[code] = v
        for code, scope, key, o_rdc, value in overrides:
            v = json.loads(value) if isinstance(value, str) else value
            if scope == "RDC" and key == rdc:
                vals[code] = v
            elif scope not in ("GLOBAL", "RDC"):
                row_level.append(f"{code}:{scope}:{key}")
        out[rdc] = vals
    return out, sorted(set(row_level)), defs


def _param_columns(defs, values):
    """Flatten one RDC's values into T_PARAM columns: P_<CODE>, and REV_MAX_BANDS
    into P_RM_UP1..4 / P_RM_P1..5."""
    cols = {}
    for code, (dtype, _) in sorted(defs.items()):
        v = values.get(code)
        if dtype == "TABLE":
            if code == "REV_MAX_BANDS":
                bands = list(v or [])
                for i in range(5):
                    b = bands[i] if i < len(bands) else {"upto": None, "pct": 0}
                    if i < 4:
                        cols[f"P_RM_UP{i + 1}"] = ("FLOAT", float(b["upto"]) if b.get("upto") is not None else 1e9)
                    cols[f"P_RM_P{i + 1}"] = ("FLOAT", float(b.get("pct") or 0))
            continue
        if dtype in ("NUMBER", "PCT"):
            cols[f"P_{code}"] = ("FLOAT", None if v is None else float(v))
        else:
            cols[f"P_{code}"] = ("VARCHAR(200)", None if v is None else str(v))
    return cols


def run_presteps(snapshot_id, strategy_id="DH24_DEFAULT", strategy_version=1, user="system", conn=None):
    """Create a run on a READY snapshot and compute pre-steps 1-5 (sheet A .. GF)
    into AKS_GOLD.ALC_RESULT. The run stays PARTIAL until the passes (step 6) run."""
    import hashlib

    snapshot_id = int(snapshot_id)
    strategy_version = int(strategy_version)
    if not re.fullmatch(r"[A-Z0-9_]{1,60}", strategy_id or ""):
        raise ValueError(f"bad strategy id: {strategy_id!r}")

    own = conn is None
    conn = conn or get_sf_connection()
    cur = conn.cursor()
    run_id = None
    try:
        snap = _one(cur, f"""SELECT RDC_CD, RUN_DATE, STATUS, RDC_LIST FROM {OPS}.ALC_SNAPSHOT
                             WHERE SNAPSHOT_ID = %(s)s""", {"s": snapshot_id})
        if not snap:
            raise RuntimeError(f"snapshot {snapshot_id} not found")
        rdc, run_date, status, rdc_list = snap
        if status != "READY":
            raise RuntimeError(f"snapshot {snapshot_id} is {status}, not READY")
        rdc_list = json.loads(rdc_list) if isinstance(rdc_list, str) else list(rdc_list)
        strat = _one(cur, f"""SELECT STATUS FROM {OPS}.ALC_STRATEGY
                              WHERE STRATEGY_ID = %(i)s AND VERSION = %(v)s""",
                     {"i": strategy_id, "v": strategy_version})
        if not strat:
            raise RuntimeError(f"strategy {strategy_id} v{strategy_version} not found")

        params, row_level, defs = resolve_params(cur, rdc_list, run_date.isoformat())
        resolved_json = json.dumps(params, sort_keys=True, default=str)
        run_id = int(_one(cur, f"SELECT {OPS}.ALC_RUN_SEQ.NEXTVAL")[0])
        cur.execute(
            f"""INSERT INTO {OPS}.ALC_RUN
                  (RUN_ID, RDC_CD, RUN_DATE, SNAPSHOT_ID, STRATEGY_ID, STRATEGY_VERSION, RDC_LIST,
                   PARAMS_RESOLVED, PARAM_SET_HASH, STATUS, CURRENT_STEP, STARTED_BY, STARTED_AT)
                SELECT %(r)s, %(rdc)s, %(rd)s::DATE, %(s)s, %(si)s, %(sv)s, PARSE_JSON(%(rl)s)::ARRAY,
                       PARSE_JSON(%(p)s), %(h)s, 'RUNNING', 'PRE-STEPS', %(u)s, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ""",
            {"r": run_id, "rdc": rdc, "rd": run_date.isoformat(), "s": snapshot_id, "si": strategy_id,
             "sv": strategy_version, "rl": json.dumps(rdc_list), "p": resolved_json,
             "h": hashlib.sha256(resolved_json.encode()).hexdigest(), "u": user},
        )

        # T_PARAM: one row per RDC.
        first = _param_columns(defs, params[rdc_list[0]])
        col_sql = ", ".join(f"{c} {t}" for c, (t, _) in first.items())
        cur.execute(f"CREATE OR REPLACE TEMPORARY TABLE T_PARAM (RDC_CD VARCHAR(20), {col_sql})")
        names = list(first.keys())
        rows = []
        for r in rdc_list:
            cols = _param_columns(defs, params[r])
            rows.append([r] + [cols[n][1] for n in names])
        ph = ", ".join(["%s"] * (len(names) + 1))
        cur.executemany(f"INSERT INTO T_PARAM (RDC_CD, {', '.join(names)}) VALUES ({ph})", rows)

        cur.execute(f"SET (ALC_SID, ALC_RUN) = ({snapshot_id}, {run_id})")  # ints, validated
        for stmt in _statements(_sql("presteps.sql")):
            cur.execute(stmt)

        cur.execute(
            f"""SELECT RDC_CD, COUNT(*), SUM(BGT_FIX), SUM(AUTO_FIX), SUM(STK_FIX), SUM(STK_FIX_ROUND),
                       SUM(START_FIX), SUM(CEILING_FIX), COUNT_IF(MBQ_PER_FIX = 0 AND BGT_FIX > 0),
                       COUNT_IF(FLR_BAL_START < 0)
                FROM V2RETAIL.AKS_GOLD.ALC_RESULT WHERE RUN_ID = %(r)s GROUP BY RDC_CD ORDER BY RDC_CD""",
            {"r": run_id},
        )
        keys = ["rows", "bgt_fix", "auto_fix", "stk_fix", "stk_fix_round", "start_fix", "ceiling_fix",
                "bgt_rows_no_mbq", "rows_floor_over"]
        kpis = {r[0]: {k: (float(v) if v is not None else None) for k, v in zip(keys, r[1:])} for r in cur.fetchall()}
        cur.execute(
            f"""SELECT RDC_CD, MAJ_CAT, MAX(MSA_LEFT_Q_MJ), MAX(MSA_FIX_MJ) FROM V2RETAIL.AKS_GOLD.ALC_RESULT
                WHERE RUN_ID = %(r)s GROUP BY 1, 2""", {"r": run_id})
        msa = {}
        for r_, _mj, q, f in cur.fetchall():
            m = msa.setdefault(r_, {"msa_q": 0.0, "msa_fix": 0.0})
            m["msa_q"] += float(q or 0)
            m["msa_fix"] += float(f or 0)
        for r_, m in msa.items():
            kpis.setdefault(r_, {}).update(m)

        cur.execute(
            f"""UPDATE {OPS}.ALC_RUN SET STATUS = 'PARTIAL', CURRENT_STEP = 'PRE-STEPS DONE (passes pending)',
                       ROWS_OUT = %(n)s, KPIS = PARSE_JSON(%(k)s), NOTE = %(w)s
                 WHERE RUN_ID = %(r)s""",
            {"n": int(sum(v.get("rows", 0) for v in kpis.values())), "k": json.dumps({"pre_steps": kpis}),
             "w": ("row-level overrides not yet applied: " + ", ".join(row_level)) if row_level else None,
             "r": run_id},
        )
        return {"run_id": run_id, "snapshot_id": snapshot_id, "rdc_list": rdc_list, "kpis": kpis,
                "row_level_overrides_pending": row_level}
    except Exception as e:
        if run_id is not None:
            try:
                cur.execute(f"UPDATE {OPS}.ALC_RUN SET STATUS = 'FAILED', ERROR_MSG = %(m)s WHERE RUN_ID = %(r)s",
                            {"m": str(e)[:4000], "r": run_id})
            except Exception:
                pass
        raise
    finally:
        cur.close()
        if own:
            conn.close()


# ── Step 6: full run = pre-steps + strategy passes + outputs ─────────────────

def load_passes(cur, strategy_id, version):
    cur.execute(
        f"""SELECT * FROM {OPS}.ALC_STRATEGY_PASS
            WHERE STRATEGY_ID = %(i)s AND VERSION = %(v)s ORDER BY SEQ""",
        {"i": strategy_id, "v": int(version)},
    )
    cols = [c[0] for c in cur.description]
    passes = []
    for row in cur.fetchall():
        p = dict(zip(cols, row))
        for k in ("FILTER_JSON", "ALT_FILTER_JSON"):
            if isinstance(p.get(k), str):
                p[k] = json.loads(p[k]) if p[k].strip() else None
        if not re.fullmatch(r"[A-Z0-9_]{1,40}", p["PASS_CODE"] or ""):
            raise ValueError(f"bad pass code: {p['PASS_CODE']!r}")
        passes.append(p)
    return passes


def run_strategy(snapshot_id, strategy_id="DH24_DEFAULT", strategy_version=1, user="system", verbose=False):
    """One complete run: pre-steps 1-5, every enabled pass of the strategy in SEQ
    order, then outputs (XA, breakup, ZC, ZU) into AKS_GOLD.ALC_RESULT.
    Status DONE with KPIs; rounding overshoot is recorded as warnings."""
    from . import alc_gandola_passes as P

    conn = get_sf_connection()
    run_id = None
    try:
        pre = run_presteps(snapshot_id, strategy_id, strategy_version, user, conn=conn)
        run_id = pre["run_id"]
        cur = conn.cursor()
        try:
            passes = load_passes(cur, strategy_id, strategy_version)
            log = (lambda seq, code, per, ms: print(f"  pass {seq:>2} {code:<18} {ms:>6} ms  "
                   + "  ".join(f"{r}: +{float(a or 0):,.2f} ({c} rows)" for r, _e, c, a, _s in per))) if verbose else (lambda *_: None)
            warnings = P.run_passes(cur, run_id, passes, log)
            P.write_outputs(cur, run_id)
            k = P.kpis(cur)
            cur.execute(
                f"""UPDATE {OPS}.ALC_RUN
                       SET STATUS = 'DONE', CURRENT_STEP = 'DONE', COMPLETED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ,
                           KPIS = PARSE_JSON(%(k)s), INVARIANT_ERRORS = PARSE_JSON(%(w)s)
                     WHERE RUN_ID = %(r)s""",
                {"k": json.dumps({"pre_steps": pre["kpis"], "final": k}), "w": json.dumps(warnings), "r": run_id},
            )
            return {"run_id": run_id, "snapshot_id": int(snapshot_id), "rdc_list": pre["rdc_list"],
                    "passes_run": sum(1 for p in passes if p["ENABLED"]), "kpis": k, "warnings": warnings}
        finally:
            cur.close()
    except Exception as e:
        if run_id is not None:
            try:
                c2 = conn.cursor()
                c2.execute(f"UPDATE {OPS}.ALC_RUN SET STATUS = 'FAILED', ERROR_MSG = %(m)s WHERE RUN_ID = %(r)s",
                           {"m": str(e)[:4000], "r": run_id})
                c2.close()
            except Exception:
                pass
        raise
    finally:
        conn.close()


if __name__ == "__main__":  # pragma: no cover - manual testing
    import argparse

    ap = argparse.ArgumentParser(description="Allocation Gandola engine")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("snapshot", help="freeze inputs for one RDC or ALL")
    s.add_argument("--rdc", default="ALL")
    s.add_argument("--date", default=_dt.date.today().isoformat())
    s.add_argument("--user", default="cli")
    p = sub.add_parser("presteps", help="create a run on a snapshot and compute pre-steps 1-5")
    p.add_argument("--snapshot", type=int, required=True)
    p.add_argument("--strategy", default="DH24_DEFAULT")
    p.add_argument("--version", type=int, default=1)
    p.add_argument("--user", default="cli")
    r = sub.add_parser("run", help="full run on a snapshot: pre-steps + passes + outputs")
    r.add_argument("--snapshot", type=int, required=True)
    r.add_argument("--strategy", default="DH24_DEFAULT")
    r.add_argument("--version", type=int, default=1)
    r.add_argument("--user", default="cli")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO)
    if args.cmd == "run":
        print(json.dumps(run_strategy(args.snapshot, args.strategy, args.version, args.user, verbose=True),
                         indent=2, default=str))
    if args.cmd == "snapshot":
        print(json.dumps(build_snapshot(args.rdc, args.date, args.user), indent=2, default=str))
    elif args.cmd == "presteps":
        print(json.dumps(run_presteps(args.snapshot, args.strategy, args.version, args.user), indent=2, default=str))
