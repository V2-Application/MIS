"""
Snowflake D-MONTHLY AUTO GANDOLA — the month-grain sibling of auto_gandola_sf.py.

Same algorithm, 204 output columns (the weekly 196 + REV_FLR, ST_SEG_GND_FIX, NATIONAL_REV_MODEL,
REV_NAT_FIX, REV_NAT_FIX_ROUNDOFF, MODEL_STK_QTY, REV_DIV_RANKING, REV_ST_FIX, less FY_WEEK),
one axis changed: the plan is
computed per FISCAL MONTH
(APR…MAR) instead of per fiscal week. The algorithm itself is NOT forked — `auto_gandola_fast.
build_setbased_statements(grain="month", …)` swaps only the period-shaped fragments, and the
Snowflake dialect translation is reused verbatim from auto_gandola_sf.to_snowflake().

WHAT DIFFERS FROM D-WEEKLY (and why it matters to a planner)

  input                     weekly source                        monthly source
  ───────────────────────── ──────────────────────────────────── ──────────────────────────────
  KPI references            ST_MAJ_CAT_SAL_STK_FIX_     MONTH_WISE_ST_MJ_FIX_KPI_DATA
                            KPI_DATA  (B_FY_WEEK)                (MONTH_NO — CALENDAR month)
  store floor (FLR)         WEEK_WISE_ST_FLOOR_MASTER            MONTH_WISE_ST_FLOOR_MASTER
                            (per week)                           (MODE of the month's weeks)
  weightage                 WK_WISE_WEIGHTAGE_REF (WEEK)         MONTH_WISE_WEIGHTAGE_REF
                                                                 (FY_MONTH; MAX of the weeks)
  national model            ..._WK_WISE_NAT_MODEL_MASTER         ..._MONTH_WISE_NAT_MODEL_MASTER
                            (WIDE WK_1..WK_53)                   (LONG, FY_MONTH)
  dimapur model             ..._WK_WISE_DIMAPUR_MODEL_MASTER     ..._MONTH_WISE_DIMAPUR_MODEL_...
  budgets (report-time)     ..._WK_WISE_{SALE,DISP}_BUDGET       ..._MONTH_WISE_{SALE,DISP}_BUDGET
  period column             FY_WEEK INT                          FY_MONTH VARCHAR(10)
  BGT_SALE_QTY multiplier   7 days                               days in the month (28 or 35)

THE KPI GAP — read this before trusting a monthly number

The month-wise KPI procedure emits SIX references the ALGORITHM consumes (LW, L30D,
SSN_AVG_LAST_MONTH, LYSP_MONTH, LYSP_SSN and — month-only — L6M) where the weekly engine consumes
TEN, plus TWO it does NOT: TD (today − 1) and QTR_TD (fiscal quarter till date), added by
db-script 123 as RAW report columns only. Those two get six pass-through columns each
(TD_AVG_STK_Q … TD_GM_PCT, same for QTR_TD) and nothing else — no family, no fixture math, no seat
in the reference GREATEST. See auto_gandola_fast._MONTH_RAW_FAMS. L6M (LAST 6 MONTH AVERAGE,
db-scripts/117) is the one reference with NO weekly counterpart: it drives its own L6M_* column
family, competes in the MAX_FIX / REF_REMARKS GREATEST as 'LAST 6 MONTH REF', and is weighted by
MONTH_WISE_WEIGHTAGE_REF."L-6MTH AVG" (blank weight -> 0 -> it simply never wins; set to 0.80 for
every month of FY 2026-27 on 2026-08-11, so MAX_FIX considers 80% of L6M_REVISED_FIX). Its
MAX_FIX_WO_CAP twin carries the SAME 80% as a hardcoded literal (auto_gandola_fast._L6M_WO_CAP_WGT)
— the only weighted term in an otherwise un-weighted GREATEST.
Consequences of the remaining gaps, all accepted:

  * The FIXTURE / DISPLAY chain is FULLY COMPUTED. NAT_MODEL → FINAL_ST_MODEL_FIX →
    MIN_FIX/MAX_FIX → REVISED_FIX → FINAL_FIX_ROUNDOFF → DISPLAY_STK all feed off the five
    families above. D-Monthly's actual deliverable — the gandola allocation — is real.
  * TRULY ZERO (verified on FY 2026-2027 / JUL): the four ST_*_YTD_AVG_WK_* families, both
    *_GR_PCT growth ratios, and the whole LYSP_WK_* family. 'LYSP WK REF' can therefore never
    win the reference selector.
  * NOT zero, but stripped of their growth uplift — REV_SALE_Q_BASE_ON_ST_GR and
    REV_SALE_Q_BASE_ON_ST_MAJ_CAT. Each is
    `REV_LYSP_AVG_WK_SALE_Q * LEAST(3.0, 1 + <GR%> * 0.70)`; with GR% = 0 the factor collapses to
    exactly 1.0, so both equal the un-uplifted LYSP base (and become identical to each other —
    measured max difference 0.0000). MIN_LYSP_WK_AVG_SALE_Q stays live at 80% of that base.
  * FINAL SALE-Q does NOT collapse. It is GREATEST(SALE_QTY_PD, REV_GR, REV_MAJ_CAT,
    MIN_LYSP_WK_AVG_SALE_Q, 0); SALE_QTY_PD = DISPLAY_STK / MIN_STR comes off the fixture chain,
    so three of the five terms stay live (202,701 of 259,740 rows positive in the JUL run).
  * The LSAW remap below is what keeps that last group alive — see _LSAW_TAG in
    auto_gandola_fast.py. Without it REV_LYSP_AVG_WK_SALE_Q would zero and drag the
    REV_SALE_Q_BASE_ON_* pair and MIN_LYSP_WK_AVG_SALE_Q down with it.

FISCAL VS CALENDAR MONTH — the sharpest trap in this module

  FY_MONTH  is the 3-letter FISCAL month, APR = fiscal month 1 … MAR = 12. Used by the plan
            axis, the floor master, the weightage ref, the models and the budgets.
  MONTH_NO  on MONTH_WISE_ST_MJ_FIX_KPI_DATA is the CALENDAR month number: 7 = July, and April
            is 4. Its B_FY_YEAR is the LONG 'YYYY-YYYY' form.

MONTH_TO_CAL below is the only sanctioned bridge. Getting it wrong shifts a store's whole plan by
three months with no error anywhere.

Note the two are the same STRING even though they are different NUMBERS: fiscal 'JUL' and calendar
'JUL' both mean July. That is why the KPI loader proc (SP_MONTH_WISE_ST_MJ_FIX_KPI_LOAD, whose
P_MONTH is a VARCHAR month NAME) can be handed a month name directly, while THIS engine still needs
MONTH_TO_CAL — it filters the loaded table on the numeric MONTH_NO column, not through the proc.
"""
import logging
import os
import re
import uuid

from .auto_gandola_fast import build_setbased_statements, _target_cols
from .auto_gandola_sf import (SF_SCHEMA, PFX, to_snowflake, get_sf_connection,
                              _tgt_col_type, input_ddl)

logger = logging.getLogger(__name__)

# ── table names ───────────────────────────────────────────────────────────────
# Outputs get their own D_MONTHLY_ family; INPUTS stay on the shared D_WEEKLY_ prefix (they are
# the same masters, month-grain siblings sitting beside the weekly ones), so PFX is re-exported.
# See auto_gandola_sf.PFX — prefixes are gone (db-script 260); month OUTPUTS end in _MO.
MPFX = ""
TARGET = MPFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_MO"
SAVED = MPFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO"
SCRATCH = MPFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SCRATCH_MO"
SAVE_LOG = MPFX + "GANDOLA_SAVE_LOG_MO"

MONTH_KPI_TABLE = "MONTH_WISE_ST_MJ_FIX_KPI_DATA"      # no D_WEEKLY_ prefix — the proc owns it

# Fiscal order, APR = 1 (matches sf_month.py's _FY_MONTHS and the derived month masters).
FY_MONTHS = ["APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC", "JAN", "FEB", "MAR"]
# Fiscal 3-letter month -> CALENDAR month number, for the KPI table's MONTH_NO. See the module
# docstring: this is the only place the two numbering schemes are allowed to meet.
MONTH_TO_CAL = {"APR": 4, "MAY": 5, "JUN": 6, "JUL": 7, "AUG": 8, "SEP": 9,
                "OCT": 10, "NOV": 11, "DEC": 12, "JAN": 1, "FEB": 2, "MAR": 3}


def assert_month(m):
    """Validate a fiscal month before it is inlined into SQL. Callers take month names from HTTP."""
    mm = str(m or "").strip().upper()
    if mm not in MONTH_TO_CAL:
        raise ValueError(f"bad fiscal month {m!r} — expected one of {', '.join(FY_MONTHS)}")
    return mm


def _q(v):
    return "'" + str(v).replace("\\", "\\\\").replace("'", "''") + "'"


# ══════════════════════════════════════════════════════════════════════════════
# Calendar helpers — a fiscal month is a whole number of fiscal weeks
# ══════════════════════════════════════════════════════════════════════════════
def month_weeks(conn, fy_short, month):
    """The FY_WEEK numbers making up one fiscal month, from STG_ST_CALENDAR (a week
    belongs to the month its START date falls in — the same rule sf_month.py and the derived
    month masters use, so the grains agree)."""
    month = assert_month(month)
    cur = conn.cursor()
    try:
        rows = cur.execute(
            f"SELECT FY_FY_WK FROM {PFX}STG_ST_CALENDAR "
            "WHERE TRIM(FY)=%s AND FY_FY_WK IS NOT NULL GROUP BY FY_FY_WK "
            "HAVING UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3))=%s ORDER BY FY_FY_WK",
            (fy_short, month)).fetchall()
    finally:
        cur.close()
    return [int(r[0]) for r in rows]


def month_days(conn, fy_short, month):
    """Days in the fiscal month = weeks × 7 (28 for a 4-week month, 35 for a 5-week one).

    This feeds BGT_SALE_QTY, which is a PER-DAY rate × days-in-period. The weekly engine hard-codes
    7; leaving that at 7 for a month would report one week's budget sale qty on a monthly plan.
    Falls back to 28 if the calendar has no rows for that FY+month (rather than silently 7)."""
    wks = month_weeks(conn, fy_short, month)
    if not wks:
        logger.warning("[sfm] no calendar weeks for FY=%s month=%s — BGT_SALE_QTY days defaults to 28",
                       fy_short, month)
        return 28
    return len(wks) * 7


# ══════════════════════════════════════════════════════════════════════════════
# Statement builders
# ══════════════════════════════════════════════════════════════════════════════
def build_month_statements(MONTH, FY, MONTH_NO, FYS, DAYS, STFILT=""):
    """MSSQL fast-engine statements at MONTH grain, each translated to Snowflake.

    MONTH / FY / FYS arrive already quoted as SQL literals (or as sentinel tokens when the native
    procedure is being generated), mirroring build_sf_statements' contract."""
    ms_stmts = build_setbased_statements(
        None, FY, None, FYS, "'FEB-JUN'", STFILT,
        target=TARGET, has_wknat=True, has_mm=True, ssn_from_product=True, bk_fld=True,
        grain="month", MONTH=MONTH, MONTH_NO=MONTH_NO, DAYS=DAYS)
    out = []
    for st in ms_stmts:
        out.extend(to_snowflake(st))
    return out


# ══════════════════════════════════════════════════════════════════════════════
# Native Snowflake procedures
# ══════════════════════════════════════════════════════════════════════════════
# Same sentinel-token trick as auto_gandola_sf._proc_pipeline_sql: generate the pipeline with
# improbable literals, then rewrite them to the procedure's bound parameters. The wide
# `CASE :WK WHEN 1..53 THEN WK_n` national-model selector has no month analogue — the month nat
# master is LONG, so the join already carries FY_MONTH and no selector is needed.
_T_MONTH, _T_MONTH_NO, _T_DAYS = "'__MONTH__'", "9990007", "9990028"
_T_FY, _T_FYS = "'__FY__'", "'__FYS__'"


def _proc_pipeline_sql():
    stmts = build_month_statements(_T_MONTH, _T_FY, _T_MONTH_NO, _T_FYS, _T_DAYS, "")
    stmts = [s for s in stmts if not s.strip().upper().startswith("DROP TABLE")]

    def b(s):
        s = s.replace(_T_MONTH, ":MONTH").replace(_T_MONTH_NO, ":MONTH_NO")
        s = s.replace(_T_DAYS, ":DAYS")
        s = s.replace(_T_FY, ":FY_YEAR").replace(_T_FYS, ":FYS")
        return s
    return ";\n".join(b(s) for s in stmts)


def build_procedures():
    """Return {proc_name: CREATE OR REPLACE PROCEDURE DDL}."""
    pipe = _proc_pipeline_sql()
    cols = ", ".join(_target_cols(True, "month"))
    run = f"""CREATE OR REPLACE PROCEDURE AUTO_GANDOLA_RUN_MO(FY_YEAR VARCHAR, MONTH VARCHAR, MONTH_NO NUMBER, DAYS NUMBER, SAVED_BY VARCHAR, SESSION_ID VARCHAR, DO_LOG BOOLEAN, FILTER_SQL VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
COMMENT = 'Snowflake D-MONTHLY AUTO GANDOLA — compute one FY + fiscal month (APR..MAR) into {TARGET}, snapshot matching rows into {SAVED} under SESSION_ID (auto if blank). MONTH_NO is the CALENDAR month number for the KPI table (7=July); DAYS is days-in-month for BGT_SALE_QTY. FILTER_SQL is an optional WHERE fragment (leading AND ...) scoping the snapshot; blank = whole month. Returns SESSION_ID.'
AS
$$
DECLARE
  FYS VARCHAR;
  SID VARCHAR;
  N INTEGER;
  INS VARCHAR;
BEGIN
  FYS := LEFT(:FY_YEAR, 4) || '-' || RIGHT(:FY_YEAR, 2);
  SID := IFF(:SESSION_ID IS NULL OR :SESSION_ID = '', 'sfm_' || LEFT(REPLACE(UUID_STRING(), '-', ''), 20), :SESSION_ID);
  DELETE FROM {TARGET} WHERE FY_MONTH = :MONTH AND FY_YEAR = :FY_YEAR;
{pipe};
  -- Snapshot into SAVED. FILTER_SQL (built by the router's grid-filter helper — sanitised, no
  -- quotes/semicolons) narrows the snapshot so a filtered run replaces only matching rows;
  -- non-matching store x maj-cat keep their prior snapshot (reads take latest per key).
  INS := 'INSERT INTO {SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {cols}) '
      || 'SELECT ?, ?, CURRENT_TIMESTAMP(), {cols} FROM {TARGET} '
      || 'WHERE FY_MONTH = ? AND FY_YEAR = ?' || NVL(:FILTER_SQL, '');
  EXECUTE IMMEDIATE :INS USING (SID, SAVED_BY, MONTH, FY_YEAR);
  N := SQLROWCOUNT;
  IF (:DO_LOG) THEN
    INSERT INTO {SAVE_LOG} (SESSION_ID, FY, MONTHS, ROW_COUNT, SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS)
      VALUES (:SID, :FY_YEAR, :MONTH, :N, :SAVED_BY, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run', 'done');
  END IF;
  RETURN :SID;
END;
$$"""
    # RUN_ALL walks the 12 fiscal months in fiscal order. Deliberately a counted `FOR i IN 1 TO 12`
    # over an ARRAY_CONSTRUCT rather than a cursor loop: Snowflake Scripting's supported cursor form
    # is `DECLARE c CURSOR FOR …; FOR r IN c DO`, and an inline `FOR x IN (SELECT …) DO` is accepted
    # by CREATE PROCEDURE but not dependable at run time. The counted form is exactly what the proven
    # RUN_ALL uses (`FOR i IN 1 TO 53`).
    #
    # Each month needs its own MONTH_NO (calendar) and DAYS (weeks x 7), both derived in-proc so the
    # caller passes only the FY.
    _months_arr = ", ".join(f"'{m}'" for m in FY_MONTHS)
    _mno_case = " ".join(f"WHEN '{m}' THEN {MONTH_TO_CAL[m]}" for m in FY_MONTHS)
    run_all = f"""CREATE OR REPLACE PROCEDURE AUTO_GANDOLA_RUN_ALL_MO(FY_YEAR VARCHAR, SAVED_BY VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
COMMENT = 'Snowflake D-MONTHLY — run all 12 fiscal months (APR..MAR) of a FY under one SESSION_ID by calling AUTO_GANDOLA_RUN_MO. MONTH_NO (calendar) and DAYS (weeks x 7) are derived per month.'
AS
$$
DECLARE
  SID VARCHAR;
  FYS VARCHAR;
  TOT INTEGER DEFAULT 0;
  MN VARCHAR;
  MNO INTEGER;
  DYS INTEGER;
BEGIN
  SID := 'sfm_' || LEFT(REPLACE(UUID_STRING(), '-', ''), 20);
  FYS := LEFT(:FY_YEAR, 4) || '-' || RIGHT(:FY_YEAR, 2);
  FOR i IN 1 TO 12 DO
    SELECT GET(ARRAY_CONSTRUCT({_months_arr}), :i - 1)::VARCHAR INTO :MN;
    SELECT CASE :MN {_mno_case} END INTO :MNO;
    SELECT NVL(COUNT(*), 0) * 7 INTO :DYS
      FROM (SELECT FY_FY_WK FROM {PFX}STG_ST_CALENDAR
            WHERE TRIM(FY) = :FYS AND FY_FY_WK IS NOT NULL GROUP BY FY_FY_WK
            HAVING UPPER(LEFT(MONTHNAME(MIN(FY_WK_ST_DT)),3)) = :MN);
    IF (:DYS = 0) THEN
      DYS := 28;
    END IF;
    CALL AUTO_GANDOLA_RUN_MO(:FY_YEAR, :MN, :MNO, :DYS, :SAVED_BY, :SID, FALSE, '');
  END FOR;
  SELECT COUNT(*) INTO :TOT FROM {SAVED} WHERE SESSION_ID = :SID;
  INSERT INTO {SAVE_LOG} (SESSION_ID, FY, MONTHS, ROW_COUNT, SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS)
    VALUES (:SID, :FY_YEAR, 'APR-MAR', :TOT, :SAVED_BY, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run-all', 'done');
  RETURN :SID;
END;
$$"""
    return {"RUN": run, "RUN_ALL": run_all}


def ensure_procedures(conn):
    """Create/refresh the native AUTO_GANDOLA_RUN_MO / _RUN_ALL_MO procedures. Idempotent."""
    cur = conn.cursor()
    try:
        for ddl in build_procedures().values():
            cur.execute(ddl)
    finally:
        cur.close()


# ══════════════════════════════════════════════════════════════════════════════
# DDL
# ══════════════════════════════════════════════════════════════════════════════
def _tgt_col_type_m(col: str) -> str:
    """Same type map as D-Weekly, except the period column is a 3-letter month, not an INT."""
    if col == "FY_MONTH":
        return "VARCHAR(10)"
    # INT FIX-1 carries a raw GM MODEL contribution on SEG='GM' rows (CONT, as low as ~3.5e-05),
    # so it needs the same scale as GM_MODEL itself — NUMBER(18,4) would store those as 0.0000.
    # D-Weekly keeps scale 4: its INT FIX-1 is always the NAT-model fixture allocation.
    if col == "INT_FIX_1":
        return "NUMBER(18,10)"
    return _tgt_col_type(col)


def _target_ddl(name: str, with_tags: bool = False) -> str:
    cols = []
    if with_tags:
        cols += ["SESSION_ID VARCHAR(60)", "SAVED_BY VARCHAR(100)", "SAVED_AT TIMESTAMP_NTZ"]
    cols += [f"{c} {_tgt_col_type_m(c)}" for c in _target_cols(True, "month")]
    return f"CREATE TABLE IF NOT EXISTS {name} (\n  " + ",\n  ".join(cols) + "\n)"


def all_ddl():
    """Every D_MONTHLY_* DDL statement, idempotent. The INPUT tables are the shared D_WEEKLY_*
    ones (including the month-grain masters), so input_ddl() is reused from auto_gandola_sf —
    running either engine's ensure_tables creates every input."""
    stmts = list(input_ddl())
    stmts.append(_target_ddl(TARGET))
    stmts.append(_target_ddl(SCRATCH))
    stmts.append(_target_ddl(SAVED, with_tags=True))
    # Mirrors GANDOLA_SAVE_LOG_WK with MONTHS in place of WEEKS.
    stmts.append(f"""CREATE TABLE IF NOT EXISTS {SAVE_LOG} (
  ID           NUMBER AUTOINCREMENT,
  SESSION_ID   VARCHAR(60),
  FY           VARCHAR(20),
  MONTHS       VARCHAR(1000),
  FILTER_JSON  VARCHAR,
  ROW_COUNT    NUMBER,
  DURATION_MS  NUMBER,
  SAVED_BY     VARCHAR(100),
  SAVED_AT     TIMESTAMP_NTZ,
  GEN_START    TIMESTAMP_NTZ,
  GEN_END      TIMESTAMP_NTZ,
  RUN_KIND     VARCHAR(20),
  STATUS       VARCHAR(20)
)""")
    return stmts


def ensure_columns(conn):
    """Self-heal: ADD any output column missing from the live D_MONTHLY_* tables (CREATE TABLE IF
    NOT EXISTS will not ALTER an existing table). Idempotent; a no-op once every column exists."""
    want = {c: _tgt_col_type_m(c) for c in _target_cols(True, "month")}
    cur = conn.cursor()
    try:
        def _have(tbl):
            return {r[0].upper() for r in cur.execute(
                "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, tbl)).fetchall()}
        for tbl in (TARGET, SCRATCH, SAVED):
            have = _have(tbl)
            for col, typ in want.items():
                if col.upper() not in have:
                    logger.info("[sfm] ensure_columns: ALTER %s ADD %s %s", tbl, col, typ)
                    cur.execute(f"ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {col} {typ}")
    finally:
        cur.close()


def ensure_tables(conn):
    cur = conn.cursor()
    try:
        for ddl in all_ddl():
            cur.execute(ddl)
    finally:
        cur.close()
    ensure_columns(conn)


def assert_kpi_data(conn, fy_year, months):
    """Fail fast (with an actionable message) when the month-wise KPI table has nothing for the
    requested FY + months. MONTH_NO is the CALENDAR month, hence MONTH_TO_CAL."""
    mons = [assert_month(m) for m in months]
    cal = sorted({MONTH_TO_CAL[m] for m in mons})
    inlist = ",".join(str(c) for c in cal)
    cur = conn.cursor()
    try:
        n = cur.execute(
            f"SELECT COUNT(*) FROM {MONTH_KPI_TABLE} "
            f"WHERE B_FY_YEAR=%s AND MONTH_NO IN ({inlist})", (fy_year,)).fetchone()[0]
    finally:
        cur.close()
    if not n:
        raise ValueError(
            f"No KPI source data in {MONTH_KPI_TABLE} for FY={fy_year} month(s) "
            f"{', '.join(mons)} (calendar {inlist}) — run 'Load from proc' on the "
            f"Gandola Bulk Upload → KPI Data → Month-wise Sale/Stock KPI Data tab for that month first.")


def short_fy(fy_year):
    """'2026-2027' -> '2026-27'. Same rule as the procedure's LEFT(FY,4)||'-'||RIGHT(FY,2)."""
    fy_year = str(fy_year).strip()
    return fy_year[:4] + "-" + fy_year[-2:]


def assert_month_inputs(conn, fy_short, months):
    """Fail fast when the DERIVED month masters are empty for the requested months. Without the
    month floor master every row resolves FLR='NA' and the whole plan computes to zeros — a silent
    all-zero plan is far worse than an error naming the button that fixes it."""
    mons = [assert_month(m) for m in months]
    inlist = ", ".join(_q(m) for m in mons)
    checks = [
        (PFX + "MONTH_WISE_ST_FLOOR_MASTER",
         f"TRIM(FY)={_q(fy_short)} AND TRIM(FY_MONTH) IN ({inlist})",
         'Month-wise Store Floor'),
        (PFX + "MONTH_WISE_WEIGHTAGE_REF",
         f'TRIM("FISCAL YEAR")={_q(fy_short)} AND TRIM(FY_MONTH) IN ({inlist})',
         'Month-wise Weightage Ref'),
    ]
    cur = conn.cursor()
    try:
        for tbl, where, label in checks:
            try:
                n = cur.execute(f"SELECT COUNT(*) FROM {tbl} WHERE {where}").fetchone()[0]
            except Exception:
                n = 0
            if not n:
                raise ValueError(
                    f"{tbl} has no rows for FY={fy_short} month(s) {', '.join(mons)} — press "
                    f"'Build from weeks' on the Gandola Bulk Upload → Reference → {label} tab first.")
    finally:
        cur.close()


# ══════════════════════════════════════════════════════════════════════════════
# Run — the PYTHON path (the alternative to CALL RUN)
# ══════════════════════════════════════════════════════════════════════════════
# Two ways to run the SAME algorithm, chosen per run by the Plan page's Engine radio:
#
#   python     — this function. The pipeline is generated here, and ml-engine sends each
#                statement over the connection itself. Whatever build_month_statements()
#                produces RIGHT NOW is what runs, so an edit to auto_gandola_fast.py takes
#                effect on the next run with no proc redeploy. Every statement is visible in
#                Snowflake's QUERY_HISTORY as its own query, which is what makes a slow or
#                wrong step findable.
#   procedure  — CALL AUTO_GANDOLA_RUN_MO, i.e. the same statements compiled into a Snowflake SQL
#                procedure by build_procedures(). One round trip, one QUERY_HISTORY entry for
#                the whole pipeline, and it keeps running if ml-engine restarts mid-run.
#
# They are generated from ONE source (build_month_statements) and must stay numerically
# identical. The only deliberate differences are mechanical:
#   * the proc strips DROP TABLE (its temp tables are proc-scoped); the python path keeps them,
#     because a pooled connection can carry a previous run's T_* temp tables;
#   * the proc binds :MONTH/:FY_YEAR/…, the python path inlines the same values as literals.
# Neither path wraps the pipeline in an explicit transaction: the pipeline creates temp tables,
# and DDL implicitly commits in Snowflake, so a BEGIN/COMMIT around it would buy nothing. A
# failure part-way therefore leaves the month DELETEd from TARGET — the same exposure the
# procedure has always had. Re-running the month fixes it.
def run_month_python(conn, fy_year, month, month_no=None, days=None, saved_by="system",
                     session_id=None, do_log=True, filter_sql="", stfilt=""):
    """Compute one FY + fiscal month into TARGET and snapshot it into SAVED, from Python.

    Line-for-line equivalent of RUN. `filter_sql` is the router's grid filter (a
    leading-AND fragment) and scopes ONLY the snapshot — the whole month always computes into
    TARGET, so non-matching store×maj-cat keep their prior snapshot, exactly as the proc does.
    `stfilt` is the (rarely used) compute-time filter, mirroring build_month_statements' STFILT.

    Returns {"session_id", "rows", "days", "month"}.
    """
    month = assert_month(month)
    fy_year = str(fy_year or "").strip()
    if not re.match(r"^\d{4}-\d{2,4}$", fy_year):
        raise ValueError(f"fy_year looks wrong: {fy_year!r}")
    fys = short_fy(fy_year)
    month_no = int(month_no if month_no else MONTH_TO_CAL[month])
    days = int(days) if days else int(month_days(conn, fys, month))
    if days <= 0:
        raise ValueError(f"no calendar weeks for {fy_year} {month} — day count is 0")
    sid = session_id or ("sfm_" + uuid.uuid4().hex[:20])

    stmts = build_month_statements(_q(month), _q(fy_year), month_no, _q(fys), days, stfilt)
    cols = ", ".join(_target_cols(True, "month"))

    cur = conn.cursor()
    try:
        cur.execute(f"DELETE FROM {TARGET} WHERE FY_MONTH={_q(month)} AND FY_YEAR={_q(fy_year)}")
        logger.info("[sfm] python pipeline — FY=%s month=%s (%d statements, days=%d)",
                    fy_year, month, len(stmts), days)
        for i, s in enumerate(stmts, 1):
            try:
                cur.execute(s)
            except Exception as e:
                raise RuntimeError(f"statement {i}/{len(stmts)} failed: {e}\n{s[:400]}") from e
        cur.execute(
            f"INSERT INTO {SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {cols}) "
            f"SELECT {_q(sid)}, {_q(saved_by or 'system')}, CURRENT_TIMESTAMP(), {cols} "
            f"FROM {TARGET} WHERE FY_MONTH={_q(month)} AND FY_YEAR={_q(fy_year)}{filter_sql or ''}")
        rows = int(cur.rowcount or 0)
        if do_log:
            cur.execute(
                f"INSERT INTO {SAVE_LOG} (SESSION_ID, FY, MONTHS, ROW_COUNT, SAVED_BY, SAVED_AT, "
                f"GEN_START, GEN_END, RUN_KIND, STATUS) VALUES ({_q(sid)}, {_q(fy_year)}, "
                f"{_q(month)}, {rows}, {_q(saved_by or 'system')}, CURRENT_TIMESTAMP(), "
                f"CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run', 'done')")
    finally:
        cur.close()
    logger.info("[sfm] python pipeline done — FY=%s month=%s snapshot=%s rows session=%s",
                fy_year, month, rows, sid)
    return {"session_id": sid, "rows": rows, "days": days, "month": month}
