"""
ALLOCATION GANDOLA — step 6: the strategy passes and the outputs.

Runs on the session table T_FIX that alc_gandola_sf.run_presteps builds (one
row per RDC x Store x MAJ_CAT, pre-step columns BP .. GF, FIX = start fix GC).
Every pass is one row of AKS_OPS.ALC_STRATEGY_PASS; its TEMPLATE picks the SQL
below, its other fields fill the template's values. Nothing here takes free SQL
from config: filters come from a whitelist (build_filter), numbers are cast.

State carried between passes (columns of T_FIX):
  FIX          the current (rounded) fix
  FLOOR_BAL    FD - floor total of FIX            partition (RDC_CD, ST_CD, FLR)
  MSA_USED_MJ  fix added by MSA-backed passes     partition (RDC_CD, MAJ_CAT)
  HOLD_FIX_MJ  MSA fix held for the next N days   (MSA_HOLD pass)
  MSA_LEFT_MJ  GREATEST(FZ - HOLD_FIX_MJ - MSA_USED_MJ, 0)
Store-stock passes (EXCESS, LEFTOVER_STOCK, GM_INACTIVE) do not use MSA.

Templates (sheet blocks):
  TOPUP            GH-GR style: target = MIN(cap, basis x %), short rationed by
                   MSA left at MJ, then by floor balance, rounded
  EXCESS           IF-IR / LS-MN / PE-PS: extra fix from store surplus stock up
                   to basis + headroom; PRORATA, or GREEDY_SMALL_FIRST (pro-rata,
                   then the remaining steps smallest first while the floor lasts)
  MSA_HOLD         JI-JT: hold MSA for the next N days of sales, less excess
  LEFTOVER_STOCK   TJ-TN: spare floor to rows still holding surplus stock
  GM_INACTIVE      UB-UJ: inactive GM MJs get MIN(stock fix, GM model)
  LEVEL_SHORTFALL  UL-WJ: budget shortfall at sub-division / division / floor

After every pass check_invariants() stops the run if a floor that was within
capacity goes over it, if an MJ uses more MSA than it has, or if a fix < 0.
"""
import json
import re
import time

EPS = 0.0005
ROUND = "V2RETAIL.AKS_OPS.ALC_ROUND_DH24"
FLOOR_P = "PARTITION BY RDC_CD, ST_CD, FLR"
MJ_P = "PARTITION BY RDC_CD, MAJ_CAT"
LEVEL_P = {
    "SUB_DIV": 'PARTITION BY RDC_CD, ST_CD, FLR, SEG, "DIV", SUB_DIV',
    "DIV": 'PARTITION BY RDC_CD, ST_CD, FLR, SEG, "DIV"',
    "FLOOR": FLOOR_P,
}
BASIS = {
    "BUDGET": "FE",
    "AUTO": "FF",
    "AUTO_BLEND": "FR",
    "MAX_BUDGET_OLD": "GREATEST(FE, NVL(OLD_ALC_FIX, 0))",
    "MAX_FIX_BUDGET": "GREATEST(FIX, FE)",
}
CAP = {"CEILING_GA": "GA", "STK_FIX_FM": "FM", "NONE": "1e9"}
STEP_COLS = ("TARGET_FIX", "SHORT_FIX", "MSA_SHARE", "ADD_FIX", "NEW_FIX", "ELIG")

_TXT = re.compile(r"^[A-Za-z0-9 _.&\-/]{1,60}$")


def _lits(values):
    vals = values if isinstance(values, list) else [values]
    out = []
    for v in vals:
        s = str(v)
        if not _TXT.match(s):
            raise ValueError(f"filter value not allowed: {s!r}")
        out.append("'" + s.upper() + "'")
    return ", ".join(out)


def build_filter(f):
    """Whitelisted FILTER_JSON -> SQL condition over T_FIX columns."""
    if not f:
        return "TRUE"
    if isinstance(f, str):
        f = json.loads(f)
    conds = []
    for k, v in f.items():
        if k == "headroom_zero_if":
            continue                                   # EXCESS only, handled there
        if k == "any_of":
            conds.append("(" + " OR ".join(build_filter(x) for x in v) + ")")
        elif k == "priority":
            conds.append(f"UPPER(NVL(PRIORITY, '')) IN ({_lits(v)})")
        elif k == "priority_not":
            conds.append(f"UPPER(NVL(PRIORITY, '')) NOT IN ({_lits(v)})")
        elif k == "season":
            conds.append(f"UPPER(NVL(SSN, '')) IN ({_lits(v)})")
        elif k == "store_status":
            conds.append(f"UPPER(NVL(ST_STAT, '')) IN ({_lits(v)})")
        elif k == "store_status_not":
            conds.append(f"UPPER(NVL(ST_STAT, '')) NOT IN ({_lits(v)})")
        elif k in ("seg", "div", "sub_div", "maj_cat"):
            col = '"DIV"' if k == "div" else k.upper()
            conds.append(f"UPPER(NVL({col}, '')) IN ({_lits(v)})")
        elif k == "maj_cat_suffix":
            conds.append("(" + " OR ".join(f"ENDSWITH(UPPER(MAJ_CAT), {x})" for x in _lits(v).split(", ")) + ")")
        elif k == "area_lte":
            conds.append(f"NVL(ST_AREA, 0) <= {float(v)}")
        elif k == "area_gt":
            conds.append(f"NVL(ST_AREA, 0) > {float(v)}")
        elif k == "bgt_zero":
            conds.append("FE = 0" if v else "FE > 0")
        elif k == "bgt_fix_cap":
            conds.append(f"UPPER(NVL(BGT_FIX_CAP, 'N')) IN ({_lits(v)})")
        elif k == "is_gm":
            conds.append("IS_GM = 1" if v else "IS_GM = 0")
        elif k == "not_ssnl":
            conds.append("UPPER(NVL(SSN, '')) <> 'SSNL'" if v else "TRUE")
        else:
            raise ValueError(f"unknown filter key: {k}")
    return " AND ".join(conds) if conds else "TRUE"


def _num(v, default=0.0):
    return float(default if v is None else v)


def _new_fix(expr, keep_max=True):
    r = f"{ROUND}({expr}, IS_GM, MIN_FIX)"
    return f"GREATEST(FIX, {r})" if keep_max else r


# ── template SQL: each builds T_STEP = T_FIX + the six step columns ─────────

def sql_topup(p):
    elig = build_filter(p["FILTER_JSON"])
    pct = _num(p["PCT"])
    if p.get("ALT_PCT") is not None and p.get("ALT_FILTER_JSON"):
        pct_x = f"IFF({build_filter(p['ALT_FILTER_JSON'])}, {_num(p['ALT_PCT'])}, {pct})"
    else:
        pct_x = str(pct)
    basis = BASIS[p["BASIS"] or "BUDGET"]
    cap = CAP[p["CAP_RULE"] or "CEILING_GA"]
    need_msa = "AND MSA_LEFT_MJ >= 1" if p["NEED_MSA_LEFT"] else ""
    min_free = _num(p["MIN_FLOOR_FREE"], 1)
    msa = (f"SHORT_FIX * LEAST(1, GREATEST(MSA_LEFT_MJ, 0) / NULLIF(SUM(SHORT_FIX) OVER ({MJ_P}), 0))"
           if p["MSA_RATION"] else "SHORT_FIX")
    flr = (f"MSA_SHARE * LEAST(1, GREATEST(FLOOR_BAL, 0) / NULLIF(SUM(MSA_SHARE) OVER ({FLOOR_P}), 0))"
           if p["FLOOR_PRORATA"] else "MSA_SHARE")
    return f"""
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT f.*, IFF({elig}, 1, 0) AS ELIG, LEAST({cap}, {basis} * {pct_x}) AS TARGET_FIX FROM T_FIX f
    ), b AS (
      SELECT a.*, IFF(ELIG = 1 AND FLOOR_BAL > {min_free} {need_msa}, GREATEST(TARGET_FIX - FIX, 0), 0) AS SHORT_FIX FROM a
    ), c AS (SELECT b.*, NVL({msa}, 0) AS MSA_SHARE FROM b
    ), d AS (SELECT c.*, NVL({flr}, 0) AS ADD_FIX FROM c)
    SELECT d.*, {_new_fix('FIX + ADD_FIX', p['KEEP_MAX_PREV'])} AS NEW_FIX FROM d"""


def sql_excess(p):
    elig = build_filter(p["FILTER_JSON"])
    f = p["FILTER_JSON"] or {}
    if isinstance(f, str):
        f = json.loads(f)
    hz = f.get("headroom_zero_if")
    zero = build_filter(hz) if hz else "FALSE"
    base = BASIS[p["BASIS"] or "MAX_FIX_BUDGET"]
    h, ms, dm = _num(p["HEADROOM_PCT"]), _num(p["MIN_STEP"]), _num(p["DISP_MBQ_PCT"], 1)
    min_free = _num(p["MIN_FLOOR_FREE"], 1)
    mbq_fix = f"(EI + ({dm} - 1) * NVL(AV, 0))"
    ih = f"""GREATEST(LEAST(
               GREATEST(LEAST(FM, {base} + IFF({zero}, 0, GREATEST({base} * {h}, {ms}))) - FIX, 0),
               GREATEST((EN - {mbq_fix} * FIX) / NULLIF({mbq_fix}, 0), 0)), 0)"""
    greedy = (p["FILL_MODE"] or "PRORATA") == "GREEDY_SMALL_FIRST"
    prorata = f"""
    CREATE OR REPLACE TEMPORARY TABLE {'T_STEP0' if greedy else 'T_STEP'} AS
    WITH a AS (
      SELECT f.*, IFF({elig}, 1, 0) AS ELIG, FM AS TARGET_FIX FROM T_FIX f
    ), b AS (
      SELECT a.*, IFF(ELIG = 1 AND FLOOR_BAL > {min_free}, NVL({ih}, 0), 0) AS SHORT_FIX FROM a
    ), c AS (SELECT b.*, SHORT_FIX AS MSA_SHARE,
                    NVL(SHORT_FIX * LEAST(1, GREATEST(FLOOR_BAL, 0) / NULLIF(SUM(SHORT_FIX) OVER ({FLOOR_P}), 0)), 0) AS ADD_FIX
             FROM b)
    SELECT c.*, {_new_fix('FIX + ADD_FIX', p['KEEP_MAX_PREV'])} AS NEW_FIX FROM c"""
    if not greedy:
        return prorata
    # Greedy second stage on what the pro-rata stage left (sheet MC-MG / PO-PS):
    # rounded steps, smallest first within the floor, granted while they fit.
    return prorata + f""";
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT s.*, FD - SUM(NEW_FIX) OVER ({FLOOR_P}) AS BAL1,
             GREATEST(SHORT_FIX - (NEW_FIX - FIX), 0) AS REM
      FROM T_STEP0 s
    ), b AS (
      SELECT a.*, GREATEST({ROUND}(REM + NEW_FIX, IS_GM, MIN_FIX) - NEW_FIX, 0) AS STEP_ FROM a
    ), c AS (
      SELECT b.*, SUM(STEP_) OVER ({FLOOR_P} ORDER BY STEP_, MAJ_CAT ROWS UNBOUNDED PRECEDING) AS CUM FROM b
    )
    SELECT c.* EXCLUDE (NEW_FIX, ADD_FIX, BAL1, REM, STEP_, CUM),
           ADD_FIX + IFF(STEP_ > 0 AND BAL1 > 0 AND CUM <= BAL1, STEP_, 0) AS ADD_FIX,
           NEW_FIX + IFF(STEP_ > 0 AND BAL1 > 0 AND CUM <= BAL1, STEP_, 0) AS NEW_FIX
    FROM c"""


def sql_msa_hold(p):
    days = _num(p["HOLD_DAYS"], 15)
    return f"""
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT f.*, GREATEST(DO_ * {days} - FI, 0) AS HOLD_NEED,                   -- JL - FI  (JO)
             V2RETAIL.AKS_OPS.XL_ROUND(GREATEST(MSA_LEFT_MJ, 0) * NVL(FY, 0)) AS MSA_Q_LEFT          -- JK
      FROM T_FIX f
    ), b AS (
      SELECT a.*, LEAST(SUM(HOLD_NEED) OVER ({MJ_P}), MSA_Q_LEFT) AS HOLD_QTY_JQ FROM a  -- JQ
    )
    SELECT b.* EXCLUDE (HOLD_NEED, MSA_Q_LEFT, HOLD_FIX_MJ, HOLD_Q_MJ_JQ, HOLD_QTY_JQ),
           1 AS ELIG, 0 AS TARGET_FIX, 0 AS SHORT_FIX, 0 AS MSA_SHARE, 0 AS ADD_FIX, FIX AS NEW_FIX,
           NVL(V2RETAIL.AKS_OPS.XL_ROUND(HOLD_QTY_JQ / NULLIF(FY, 0) / 0.125) * 0.125, 0) AS HOLD_FIX_MJ,  -- JR
           HOLD_QTY_JQ AS HOLD_Q_MJ_JQ
    FROM b"""


def sql_leftover(p):
    elig = build_filter(p["FILTER_JSON"])
    return f"""
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT f.*, IFF({elig}, 1, 0) AS ELIG, FM AS TARGET_FIX,
             IFF({elig} AND FLOOR_BAL > 0, GREATEST(FM - FIX, 0), 0) AS SHORT_FIX     -- TJ
      FROM T_FIX f
    ), b AS (
      SELECT a.*, SHORT_FIX AS MSA_SHARE,
             NVL(SHORT_FIX * LEAST(1, GREATEST(FLOOR_BAL, 0) / NULLIF(SUM(SHORT_FIX) OVER ({FLOOR_P}), 0)), 0) AS ADD_FIX
      FROM a
    )
    SELECT b.*, {_new_fix('FIX + ADD_FIX', p['KEEP_MAX_PREV'])} AS NEW_FIX FROM b"""


def sql_gm_inactive(p):
    elig = build_filter(p["FILTER_JSON"])
    return f"""
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT f.*, IFF({elig}, 1, 0) AS ELIG, LEAST(FH, NVL(GM_MODEL_INACT, 0)) AS TARGET_FIX FROM T_FIX f
    ), b AS (
      SELECT a.*, IFF(ELIG = 1 AND FLOOR_BAL > 0, GREATEST(TARGET_FIX - FIX, 0), 0) AS SHORT_FIX FROM a
    ), c AS (
      SELECT b.*, SHORT_FIX AS MSA_SHARE,
             NVL(SHORT_FIX * LEAST(1, GREATEST(FLOOR_BAL, 0) / NULLIF(SUM(SHORT_FIX) OVER ({FLOOR_P}), 0)), 0) AS ADD_FIX
      FROM b
    )
    SELECT c.*, {_new_fix('FIX + ADD_FIX', p['KEEP_MAX_PREV'])} AS NEW_FIX FROM c"""


def sql_level_shortfall(p):
    elig = build_filter(p["FILTER_JSON"])
    lvl = LEVEL_P[p["LEVEL_CODE"] or "FLOOR"]
    return f"""
    CREATE OR REPLACE TEMPORARY TABLE T_STEP AS
    WITH a AS (
      SELECT f.*, IFF({elig}, 1, 0) AS ELIG, GA AS TARGET_FIX,
             IFF({elig} AND FLOOR_BAL > 0, GREATEST(GA - FIX, 0), 0) AS SHORT_FIX,        -- UP
             GREATEST(SUM(FE) OVER ({lvl}) - SUM(FIX) OVER ({lvl}), 0) AS LVL_SHORT
      FROM T_FIX f
    ), b AS (
      SELECT a.*, NVL(SHORT_FIX * LEAST(1, GREATEST(MSA_LEFT_MJ, 0)
                      / NULLIF(SUM(SHORT_FIX) OVER ({MJ_P}), 0)), 0) AS MSA_SHARE         -- UR
      FROM a
    ), c AS (
      SELECT b.*, NVL(MSA_SHARE * LEAST(1, LVL_SHORT / NULLIF(SUM(MSA_SHARE) OVER ({lvl}), 0)), 0) AS LVL_SHARE
      FROM b
    ), d AS (
      SELECT c.*, NVL(LVL_SHARE * LEAST(1, GREATEST(FLOOR_BAL, 0)
                      / NULLIF(SUM(LVL_SHARE) OVER ({FLOOR_P}), 0)), 0) AS ADD_FIX              -- UW
      FROM c
    )
    SELECT d.* EXCLUDE (LVL_SHORT, LVL_SHARE), {_new_fix('FIX + ADD_FIX', p['KEEP_MAX_PREV'])} AS NEW_FIX FROM d"""


TEMPLATES = {
    "TOPUP": (sql_topup, True),
    "EXCESS": (sql_excess, False),
    "MSA_HOLD": (sql_msa_hold, False),
    "LEFTOVER_STOCK": (sql_leftover, False),
    "GM_INACTIVE": (sql_gm_inactive, False),
    "LEVEL_SHORTFALL": (sql_level_shortfall, True),
}
MARK_AFTER = {"LEFTOVER_STOCK": "FIX_TN", "GM_INACTIVE": "FIX_UH"}   # remembered for ALC_RESULT


def init_state(cur):
    """Add the carried state to T_FIX (built by presteps.sql)."""
    cur.execute(f"""
      CREATE OR REPLACE TEMPORARY TABLE T_FIX AS
      SELECT f.*, GE AS FLOOR_BAL, 0::FLOAT AS MSA_USED_MJ, 0::FLOAT AS HOLD_FIX_MJ, 0::FLOAT AS HOLD_Q_MJ_JQ,
             GREATEST(FZ, 0) AS MSA_LEFT_MJ, GE AS FLOOR_BAL_START_, NULL::FLOAT AS FIX_TD,
             NULL::FLOAT AS FIX_TN, NULL::FLOAT AS FIX_UH
      FROM T_FIX f""")


def advance(cur, uses_msa, template, fill_mode=None, used_override=None):
    """T_STEP -> new T_FIX: take NEW_FIX, recompute floor balance and MSA left.

    Floor balance is FD - floor total of the ROUNDED fix, except after a PRORATA
    store-stock EXCESS pass: there the sheet totals the UNROUNDED fix (IK -> IM /
    IN), which the pro-rata fills exactly, so the next pass sees a full floor
    (parity: IN = 0 on HC02 while FD - sum(IL) = 2.6)."""
    mark = MARK_AFTER.get(template)
    unrounded = template == "EXCESS" and (fill_mode or "PRORATA") == "PRORATA"
    floor_sum = f"SUM(FIX + ADD_FIX) OVER ({FLOOR_P})" if unrounded else f"SUM(NEW_FIX) OVER ({FLOOR_P})"
    marks = ", ".join(f"{'NEW_FIX' if c == mark else c} AS {c}" for c in ("FIX_TN", "FIX_UH"))
    used = used_override or (f"MSA_USED_MJ + SUM(NEW_FIX - FIX) OVER ({MJ_P})" if uses_msa else "MSA_USED_MJ")
    cur.execute(f"""
      CREATE OR REPLACE TEMPORARY TABLE T_FIX AS
      WITH s AS (SELECT t.*, {used} AS USED2 FROM T_STEP t)
      SELECT s.* EXCLUDE (FIX, FLOOR_BAL, MSA_USED_MJ, MSA_LEFT_MJ, FIX_TN, FIX_UH, USED2,
                          {', '.join(STEP_COLS)}),
             NEW_FIX AS FIX,
             FD - {floor_sum} AS FLOOR_BAL,
             USED2 AS MSA_USED_MJ,
             GREATEST(FZ - HOLD_FIX_MJ - USED2, 0) AS MSA_LEFT_MJ,
             {marks}
      FROM s""")


def check_invariants(cur, seq, code):
    """After a pass: a negative fix stops the run. Floor and MSA overshoot is
    measured and returned as a warning — rounding each row to the 0.125 grid can
    push a floor or an MJ a fraction over, exactly as the sheet's own floor
    balance goes slightly negative (ST-FLR BAL FIX -0.068). Floors that were
    already over capacity at the start only count if the pass made them worse."""
    cur.execute(f"""
      WITH fl AS (
        SELECT RDC_CD, ST_CD, FLR, MAX(FLOOR_BAL) AS BAL, MAX(FLOOR_BAL_START_) AS BAL0
        FROM T_FIX WHERE FLR IS NOT NULL AND FD IS NOT NULL GROUP BY 1, 2, 3
      ), mj AS (
        SELECT RDC_CD, MAJ_CAT, MAX(MSA_USED_MJ) - GREATEST(MAX(FZ - HOLD_FIX_MJ), 0) AS OVER_
        FROM T_FIX GROUP BY 1, 2
      )
      SELECT (SELECT COUNT(*) FROM fl WHERE BAL < -{EPS} AND BAL < LEAST(BAL0, 0) - {EPS}),
             (SELECT NVL(MAX(LEAST(BAL0, 0) - BAL), 0) FROM fl WHERE BAL < LEAST(BAL0, 0) - {EPS}),
             (SELECT COUNT(*) FROM mj WHERE OVER_ > {EPS}),
             (SELECT NVL(MAX(OVER_), 0) FROM mj WHERE OVER_ > {EPS}),
             (SELECT COUNT(*) FROM T_FIX WHERE FIX < -{EPS})""")
    floors, floor_max, mjs, mj_max, neg = cur.fetchone()
    if neg:
        raise RuntimeError(f"invariant failed after pass {seq} {code}: {neg} negative fixes")
    if floors or mjs:
        return {"seq": seq, "pass": code, "floors_over": int(floors), "floor_max_over": float(floor_max),
                "mjs_over_msa": int(mjs), "mj_max_over": float(mj_max)}
    return None


def run_passes(cur, run_id, passes, log=lambda *_: None):
    """Execute the enabled passes in SEQ order; write pass log + summary."""
    init_state(cur)
    warnings = []
    hold_done = False
    last_msa_pass_seq = max((p["SEQ"] for p in passes
                             if p["ENABLED"] and p["TEMPLATE"] in ("TOPUP", "EXCESS")), default=None)
    for p in passes:
        if not p["ENABLED"]:
            continue
        t0 = time.time()
        builder, uses_msa = TEMPLATES[p["TEMPLATE"]]
        # The sheet's MSA bookkeeping (parity, snapshot 301):
        #  store-stock EXCESS passes use no MSA (tested: counting pass 5 as MSA use made
        #    pass 6 and the hold worse — parity 103);
        #  at the hold, the baseline becomes the stock-backed part of the fix (JG
        #    "TAG FIX @ MJ (ST-STK-ONLY)"), so MSA used = MJ total fix - total MIN(fix, FN).
        used_override = None
        if p["TEMPLATE"] == "MSA_HOLD":
            used_override = f"GREATEST(SUM(NEW_FIX) OVER ({MJ_P}) - SUM(LEAST(NEW_FIX, FN)) OVER ({MJ_P}), 0)"
            hold_done = True
        for stmt in [s for s in builder(p).split(";") if s.strip()]:
            cur.execute(stmt)
        cur.execute(f"""
          INSERT INTO V2RETAIL.AKS_GOLD.ALC_RUN_PASS_LOG
            (RUN_ID, SEQ, PASS_CODE, ST_CD, MAJ_CAT, FLR, TARGET_FIX, FIX_BEFORE, SHORT_FIX, MSA_SHARE,
             ADD_FIX, FIX_AFTER, MSA_LEFT_MJ, FLOOR_BAL)
          WITH s AS (
            SELECT t.*, FD - SUM(NEW_FIX) OVER ({FLOOR_P}) AS BAL_AFTER,
                   GREATEST(FZ - HOLD_FIX_MJ - (MSA_USED_MJ
                            + {f'SUM(NEW_FIX - FIX) OVER ({MJ_P})' if uses_msa else '0'}), 0) AS MSA_AFTER
            FROM T_STEP t)
          SELECT {int(run_id)}, {int(p['SEQ'])}, '{p['PASS_CODE']}', ST_CD, MAJ_CAT, FLR, TARGET_FIX, FIX,
                 SHORT_FIX, MSA_SHARE, ADD_FIX, NEW_FIX, MSA_AFTER, BAL_AFTER
          FROM s WHERE SHORT_FIX > 0 OR NEW_FIX <> FIX""")
        cur.execute(f"""
          SELECT RDC_CD, COUNT_IF(ELIG = 1), COUNT_IF(NEW_FIX <> FIX), SUM(NEW_FIX - FIX),
                 SUM(GREATEST(SHORT_FIX - (NEW_FIX - FIX), 0))
          FROM T_STEP GROUP BY RDC_CD""")
        per_rdc = cur.fetchall()
        advance(cur, uses_msa, p["TEMPLATE"], p.get("FILL_MODE"), used_override)
        if p["SEQ"] == last_msa_pass_seq:
            cur.execute("UPDATE T_FIX SET FIX_TD = FIX")
        w = check_invariants(cur, p["SEQ"], p["PASS_CODE"])
        if w:
            warnings.append(w)
        ms = int((time.time() - t0) * 1000)
        for rdc, elig, changed, added, short_left in per_rdc:
            cur.execute(
                """INSERT INTO V2RETAIL.AKS_GOLD.ALC_PASS_SUMMARY
                     (RUN_ID, SEQ, PASS_CODE, TEMPLATE, RDC_CD, ROWS_ELIGIBLE, ROWS_CHANGED, FIX_ADDED,
                      MSA_FIX_USED, SHORT_LEFT, DURATION_MS)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (run_id, p["SEQ"], p["PASS_CODE"], p["TEMPLATE"], rdc, elig, changed, float(added or 0),
                 float(added or 0) if uses_msa else 0.0, float(short_left or 0), ms))
        cur.execute(f"UPDATE V2RETAIL.AKS_OPS.ALC_RUN SET CURRENT_STEP = %s WHERE RUN_ID = {int(run_id)}",
                    (f"PASS {p['SEQ']} {p['PASS_CODE']}",))
        log(p["SEQ"], p["PASS_CODE"], per_rdc, ms)
    return warnings


OUTPUT_SQL = """
CREATE OR REPLACE TEMPORARY TABLE T_OUT AS
WITH a AS (
  SELECT t.*, FIX AS WG, FE AS WX, FB AS WY, FIX + FB AS WZ, NVL(MIN_FIX_ACC, 0) AS AW FROM T_FIX t
), b AS (
  SELECT a.*,
    GREATEST(WG, CASE
      WHEN WX = 0 AND WG = 0 AND WY > 0 THEN WZ
      WHEN AW > 0 THEN CASE WHEN WZ >= 0.5 THEN WZ
                            WHEN WZ < 0.25 THEN IFF(WG > 0 OR WX > 0, CEIL(WZ / AW) * AW, V2RETAIL.AKS_OPS.XL_ROUND(WZ / AW) * AW)
                            ELSE V2RETAIL.AKS_OPS.XL_ROUND(WZ / AW) * AW END
      ELSE WZ END)                                                            AS XA
  FROM a
), c AS (
  SELECT b.*, GREATEST(GC, LEAST(FN, XA, WX)) AS XI FROM b                     -- store stock
), d AS (
  SELECT c.*, WY AS XJ,                                                        -- C-ART
         GREATEST(LEAST(GREATEST(FH, FN), XA) - XI, 0) AS XK                   -- store excess
  FROM c
), e AS (
  SELECT d.*, 0 AS XL,                                                         -- min accessory (AW source pending)
         GREATEST(LEAST(BP, XA) - XI - XJ, 0) AS XM                            -- MSA up to budget
  FROM d
), f AS (
  SELECT e.*, GREATEST(XA - XI - XJ - XK - XM, 0) AS XN FROM e                 -- MSA beyond budget
), g AS (
  SELECT f.*, XI + XJ + XM + XN AS YX,
         IFF(RIGHT(NVL(SSN, ''), 1) = 'W', LEAST(WX, XA),
             IFF(XI + XK > WX AND XI + XK = XA, XA, GREATEST(LEAST(WX, XA), XI + XK))) AS ZU
  FROM f
)
SELECT g.*, YX AS ZC,                                                          -- gap correction ZB pending
       V2RETAIL.AKS_OPS.XL_ROUND(YX * NVL(DISP_Q_PER_FIX, 0) + NVL(TS_DISP_Q, 0) + NVL(IG_DISP_Q, 0) + NVL(TW_DISP_Q, 0)) AS ZG,
       V2RETAIL.AKS_OPS.XL_ROUND(ZU * NVL(DISP_Q_PER_FIX, 0) + NVL(TS_DISP_Q, 0) + NVL(IG_DISP_Q, 0) + NVL(TW_DISP_Q, 0))
         * IFF(UPPER(NVL(FEST_STAT, '')) = 'PUJA', P_FEST_DISP_UPLIFT_PCT, 1) AS ZX
FROM g
"""


def write_outputs(cur, run_id):
    cur.execute(OUTPUT_SQL)
    cur.execute(f"""
      MERGE INTO V2RETAIL.AKS_GOLD.ALC_RESULT r
      USING T_OUT o ON r.RUN_ID = {int(run_id)} AND r.ST_CD = o.ST_CD AND r.MAJ_CAT = o.MAJ_CAT
      WHEN MATCHED THEN UPDATE SET
        FIX_AFT_PASSES = o.FIX_TD, LEFTOVER_FIX = o.FIX_TN, GM_INACT_FIX = o.FIX_UH, ALGO_FIX = o.WG,
        MSA_HOLD_Q_MJ = o.HOLD_Q_MJ_JQ,
        FINAL_FIX = o.XA, BRK_STK = o.XI, BRK_CART = o.XJ, BRK_ST_EXCESS = o.XK, BRK_MIN_ACC = o.XL,
        BRK_MSA = o.XM, BRK_MSA_EXCESS = o.XN, FULL_FLR_FIX = o.ZC, FULL_FLR_DISP_Q = o.ZG,
        REV_ALC_FIX = o.ZU, REV_ALC_DISP_Q = o.ZX""")


KPI_SQL = """
WITH r AS (SELECT * FROM T_OUT),
fl AS (SELECT RDC_CD, ST_CD, FLR, MAX(FD) AS FD, SUM(XA) AS XA FROM r WHERE FLR IS NOT NULL AND FD IS NOT NULL GROUP BY 1, 2, 3),
mj AS (SELECT RDC_CD, MAJ_CAT, MAX(FZ) AS FZ, MAX(MSA_USED_MJ) AS USED, MAX(HOLD_FIX_MJ) AS HOLD FROM r GROUP BY 1, 2)
SELECT r.RDC_CD, COUNT(*), SUM(BP), SUM(GC), SUM(XA), SUM(XI), SUM(XM + XN), SUM(ZU),
       COUNT_IF(BP > 0 AND XA < P_KPI_SHORT_STORE_PCT * BP), COUNT_IF(BP > 0),
       (SELECT SUM(USED) FROM mj WHERE mj.RDC_CD = r.RDC_CD), (SELECT SUM(FZ) FROM mj WHERE mj.RDC_CD = r.RDC_CD),
       (SELECT SUM(HOLD) FROM mj WHERE mj.RDC_CD = r.RDC_CD),
       (SELECT SUM(XA) FROM fl WHERE fl.RDC_CD = r.RDC_CD), (SELECT SUM(FD) FROM fl WHERE fl.RDC_CD = r.RDC_CD)
FROM r GROUP BY r.RDC_CD ORDER BY r.RDC_CD
"""


def kpis(cur):
    cur.execute(KPI_SQL)
    out = {}
    for (rdc, rows, bp, gc, xa, xi, msa, zu, short, bgt_rows, used, fz, hold, fl_xa, fl_fd) in cur.fetchall():
        f = lambda v: float(v or 0)
        out[rdc] = {
            "rows": int(rows), "budget_fix": f(bp), "start_fix": f(gc), "final_fix": f(xa), "rev_alc_fix": f(zu),
            "budget_adherence": f(xa) / f(bp) if f(bp) else None,
            "stock_backed_share": f(xi) / f(xa) if f(xa) else None,
            "msa_fix_tagged": f(msa), "msa_fix_used_by_passes": f(used), "msa_fix_available": f(fz),
            "msa_fix_held": f(hold),
            "msa_utilisation": f(used) / f(fz) if f(fz) else None,
            "short_rows": int(short or 0), "budget_rows": int(bgt_rows or 0),
            "floor_utilisation": f(fl_xa) / f(fl_fd) if f(fl_fd) else None,
        }
    return out
