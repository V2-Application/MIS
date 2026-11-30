"""
AUTO GANDOLA — **Snowflake** port of the D-Weekly fast engine.

This is the "Snowflake D-Weekly" compute. It is a purely-Snowflake sibling of
app/worker/auto_gandola_fast.py: same math, same column names, same output, but
it reads/writes NEW self-contained tables (all prefixed `D_WEEKLY_`) in the
Snowflake database V2RETAIL, schema BRONZE, and runs on the Snowflake engine via
snowflake.connector — no MSSQL / DEMANFORCASTING dependency at all.

How it stays faithful to the MSSQL engine
------------------------------------------
Rather than re-deriving the algorithm, we REUSE the proven statement builder
`auto_gandola_fast.build_setbased_statements` (T-SQL) and run every statement
through `to_snowflake()`, a small, well-defined dialect translator:

  * source table names  →  their D_WEEKLY_* equivalents
  * `WITH (NOLOCK)`      →  removed (Snowflake has no locking hints)
  * `ISNULL(a,b)`        →  `NVL(a,b)`
  * `GREATEST(...)`      →  `GREATEST_IGNORE_NULLS(...)`   (SQL Server GREATEST
  * `LEAST(...)`         →  `LEAST_IGNORE_NULLS(...)`       ignores NULLs; the
                            plain Snowflake forms return NULL if ANY arg is NULL,
                            which would break e.g. MIN_FIX flooring to NAT_MIN.)
  * `[Ident With Space]` →  `"Ident With Space"`           (WK_WISE_WEIGHTAGE_REF)
  * `#tmp` temp tables   →  session TEMP tables `T_*` via CREATE OR REPLACE …
  * `SELECT … INTO #x`   →  `CREATE OR REPLACE TEMPORARY TABLE T_X AS SELECT …`
  * `CREATE INDEX … #x`  →  dropped (Snowflake auto-micro-partitions)
  * the final `;WITH msx … INSERT` → materialise T_MSX, then INSERT (Snowflake
                            INSERT does not accept a leading WITH clause).

`decimal(18,s)`, `CAST(… AS FLOAT/INT/VARCHAR)`, `TRY_CAST`, `ROUND`, `FLOOR`,
`NULLIF`, `COALESCE`, `LEFT/RIGHT/CONCAT`, `LTRIM/RTRIM`, and `SUM() OVER()` are
all valid Snowflake as-is.

All D_WEEKLY_* inputs are fed by the "Snowflake D-Weekly — Gandola Bulk Upload"
page (sfGandolaUpload.js), so this pipeline is entirely self-contained.
"""
import os
import re
import logging
import uuid

try:
    import snowflake.connector  # noqa: F401
except Exception:  # pragma: no cover - import guarded so the module still loads
    snowflake = None

from .auto_gandola_fast import build_setbased_statements, _target_cols, _S2, _S10
from .auto_gandola import build_grid_filter, _short_fy
from .. import sf_wh as _WH

logger = logging.getLogger(__name__)

SF_SCHEMA = os.getenv("SNOWFLAKE_SCHEMA", "BRONZE")

# ── D_WEEKLY_* table names (all live in V2RETAIL.<SF_SCHEMA>, connection default schema) ──
# Table names no longer carry a family prefix (db-script 260). The old "D_WEEKLY_" claimed
# "weekly" for tables BOTH engines share, which is why it went. PFX is kept as an empty
# string so the ~100 `PFX + "<INPUT>"` call sites need no churn and still read as "this is a
# Gandola input table". OUTPUT tables carry their real grain as a _WK / _MO SUFFIX instead,
# spelled out at each site, because the weekly and monthly variants are different tables.
PFX = ""
TARGET   = PFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_WK"
SAVED    = PFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_WK"
SCRATCH  = PFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SCRATCH_WK"
SAVE_LOG = PFX + "GANDOLA_SAVE_LOG_WK"

# MSSQL source table  →  D_WEEKLY_ Snowflake table (whole-word replace, longest-safe).
SRC_TABLE_MAP = {
    "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA":        PFX + "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA",
    "ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER":    PFX + "ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER",
    "ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER": PFX + "ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER",
    "ST_DIV_FIX_MASTER":                       PFX + "ST_DIV_FIX_MASTER",
    "WEEK_WISE_ST_FLOOR_MASTER":              PFX + "WEEK_WISE_ST_FLOOR_MASTER",
    "SPACE_PLAN_STORE_FLOOR":                 PFX + "SPACE_PLAN_STORE_FLOOR",
    "MAJ_CAT_MIN_MAX_MASTER":                 PFX + "MAJ_CAT_MIN_MAX_MASTER",
    "MAJ_CAT_GM_MODEL_MASTER":                PFX + "MAJ_CAT_GM_MODEL_MASTER",
    "MAJ_CAT_CLUBBED_DIV_MASTER":             PFX + "MAJ_CAT_CLUBBED_DIV_MASTER",
    "MAJ_CAT_REV_NAT_CONT_MASTER":            PFX + "MAJ_CAT_REV_NAT_CONT_MASTER",
    "MAJ_CAT_DIV_WISE_GM_RANKING_MASTER":     PFX + "MAJ_CAT_DIV_WISE_GM_RANKING_MASTER",
    "WK_WISE_WEIGHTAGE_REF":                  PFX + "WK_WISE_WEIGHTAGE_REF",
    "STG_ST_CALENDAR":                        PFX + "STG_ST_CALENDAR",
    "PRODUCT_MASTER":                         PFX + "PRODUCT_MASTER",
    "ST_MASTER":                              PFX + "ST_MASTER",
}

# Month-grain inputs, for the D-MONTHLY engine (auto_gandola_month_sf.py). Kept in a separate dict
# only for documentation — they are merged into SRC_TABLE_MAP below so the ONE translator handles
# both grains. Adding them cannot affect the weekly path: the weekly SQL never mentions these
# names, and the replace is whole-word.
#
# NOTE the deliberate omission: MONTH_WISE_ST_MJ_FIX_KPI_DATA is NOT listed, because it genuinely
# has no D_WEEKLY_ prefix in Snowflake (the loader proc owns the name). It must pass through the
# translator untouched — mapping it would produce a table that does not exist.
MONTH_SRC_TABLE_MAP = {
    "ST_MAJ_CAT_MONTH_WISE_NAT_MODEL_MASTER":     PFX + "ST_MAJ_CAT_MONTH_WISE_NAT_MODEL_MASTER",
    "ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER": PFX + "ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER",
    "MONTH_WISE_ST_FLOOR_MASTER":                 PFX + "MONTH_WISE_ST_FLOOR_MASTER",
    "MONTH_WISE_WEIGHTAGE_REF":                   PFX + "MONTH_WISE_WEIGHTAGE_REF",
}
SRC_TABLE_MAP.update(MONTH_SRC_TABLE_MAP)

# All the source (input) tables the Bulk Upload must populate + which of the fast
# engine's optional joins they enable. The compute always treats these as present
# (empty table → the relevant term resolves to 0 via NVL, exactly like the MSSQL
# "table absent → 0" fallback).
INPUT_TABLES = list(SRC_TABLE_MAP.values())


# ══════════════════════════════════════════════════════════════════════════════
# Dialect translator
# ══════════════════════════════════════════════════════════════════════════════
_NOLOCK_RE = re.compile(r"\s*WITH\s*\(\s*NOLOCK\s*\)", re.IGNORECASE)
_NOLOCK2_RE = re.compile(r"\s*\(\s*NOLOCK\s*\)", re.IGNORECASE)
_TABLE_RES = [(re.compile(r"\b" + re.escape(src) + r"\b"), dst)
              for src, dst in SRC_TABLE_MAP.items()]


def _tokens(sql: str) -> str:
    """Token-level (non-structural) T-SQL → Snowflake substitutions."""
    s = sql
    s = _NOLOCK_RE.sub("", s)
    s = _NOLOCK2_RE.sub("", s)
    for rx, dst in _TABLE_RES:
        s = rx.sub(dst, s)
    s = re.sub(r"\bISNULL\s*\(", "NVL(", s, flags=re.IGNORECASE)
    # SQL Server GREATEST/LEAST ignore NULLs; Snowflake plain forms do not.
    s = re.sub(r"\bGREATEST\s*\(", "GREATEST_IGNORE_NULLS(", s, flags=re.IGNORECASE)
    s = re.sub(r"\bLEAST\s*\(", "LEAST_IGNORE_NULLS(", s, flags=re.IGNORECASE)
    s = s.replace("[", '"').replace("]", '"')          # [Ident] → "Ident"
    # session temp-table handles
    for h in ("k", "g", "c", "d", "e"):
        s = s.replace("#" + h, "T_" + h.upper())
    return s


_INTO_RE = re.compile(r"\bINTO\s+(T_[A-Z]+)\b")
_FINAL_RE = re.compile(
    r"^\s*;?\s*(?P<withblock>WITH\b.*?)\s+INSERT\s+INTO\s+(?P<tgt>\S+)\s*\((?P<cols>[^)]*)\)\s*(?P<sel>SELECT\b.*)$",
    re.IGNORECASE | re.DOTALL)


def to_snowflake(stmt: str):
    """Translate one MSSQL statement. Returns a list of Snowflake statements
    (0 for dropped CREATE INDEX, 1 normally, 2 for the final INSERT split)."""
    s = _tokens(stmt).strip()

    # 1) CREATE INDEX on a temp table → dropped (Snowflake needs no manual index).
    if re.match(r"^\s*CREATE\s+INDEX\b", s, re.IGNORECASE):
        return []

    # 2) `IF OBJECT_ID('tempdb..T_K') IS NOT NULL DROP TABLE T_K` → DROP … IF EXISTS.
    if "OBJECT_ID(" in s and re.search(r"\bDROP\s+TABLE\b", s, re.IGNORECASE):
        name = re.search(r"DROP\s+TABLE\s+(T_[A-Z]+)", s, re.IGNORECASE)
        return [f"DROP TABLE IF EXISTS {name.group(1)}"] if name else []

    # 3) final `;WITH <ctes> INSERT INTO tgt (cols) SELECT …` — Snowflake can't put WITH
    #    before INSERT, so materialise the WITH+SELECT into a temp table then INSERT from it.
    #    General across engines: fast (WITH msx …) and hierarchy (WITH m1 …, m2 … ).
    m = _FINAL_RE.match(s)
    if m:
        withblock = m.group("withblock").strip()
        tgt = m.group("tgt").strip()
        cols = m.group("cols").strip()
        sel = m.group("sel").strip()
        return [f"CREATE OR REPLACE TEMPORARY TABLE T_MSX AS {withblock} {sel}",
                f"INSERT INTO {tgt} ({cols}) SELECT * FROM T_MSX"]

    # 4) `… SELECT … INTO T_X FROM …` → CTAS temp table.
    mi = _INTO_RE.search(s)
    if mi:
        name = mi.group(1)
        s2 = _INTO_RE.sub("", s, count=1)
        s2 = s2.lstrip(";").strip()
        return [f"CREATE OR REPLACE TEMPORARY TABLE {name} AS {s2}"]

    return [s]


def build_sf_statements(WK, FY, WKCAL, FYS, PERIOD, STFILT=""):
    """MSSQL fast-engine statements, each translated to Snowflake."""
    ms_stmts = build_setbased_statements(
        WK, FY, WKCAL, FYS, PERIOD, STFILT,
        target=TARGET, has_wknat=True, has_mm=True, ssn_from_product=True, bk_fld=True)
    out = []
    for st in ms_stmts:
        out.extend(to_snowflake(st))
    return out


# ══════════════════════════════════════════════════════════════════════════════
# Native Snowflake stored procedures — the AUTO GANDOLA algorithm as a first-class
# Snowflake object (no Python in the compute loop). The pipeline is generated with
# sentinel tokens then bound to the procedure's :WK / :WK_CAL / :FY_YEAR / :FYS
# parameters; the wide WK_<n> national-model column becomes a `CASE :WK` selector.
# ══════════════════════════════════════════════════════════════════════════════
def _proc_pipeline_sql():
    TWK, TWKC, TFY, TFYS = "9990001", "9990002", "'__FY__'", "'__FYS__'"
    stmts = build_sf_statements(TWK, TFY, TWKC, TFYS, "'FEB-JUN'", "")
    stmts = [s for s in stmts if not s.strip().upper().startswith("DROP TABLE")]
    nat_case = "CASE :WK " + " ".join(f"WHEN {i} THEN WK_{i}" for i in range(1, 54)) + " END"

    def b(s):
        s = s.replace("WK_" + TWK, nat_case)          # nat-model week selector (before bare WK)
        s = s.replace(TWK, ":WK").replace(TWKC, ":WK_CAL")
        s = s.replace(TFY, ":FY_YEAR").replace(TFYS, ":FYS")
        return s
    return ";\n".join(b(s) for s in stmts)


def build_procedures():
    """Return {proc_name: CREATE OR REPLACE PROCEDURE DDL}."""
    pipe = _proc_pipeline_sql()
    cols = ", ".join(_target_cols(True))
    run = f"""CREATE OR REPLACE PROCEDURE AUTO_GANDOLA_RUN_WK(FY_YEAR VARCHAR, WK NUMBER, WK_CAL NUMBER, SAVED_BY VARCHAR, SESSION_ID VARCHAR, DO_LOG BOOLEAN, FILTER_SQL VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
COMMENT = 'Snowflake D-Weekly AUTO GANDOLA — compute one FY+week into {TARGET}, snapshot matching rows into {SAVED} under SESSION_ID (auto if blank). FILTER_SQL is an optional WHERE fragment (leading AND …) that scopes the snapshot; blank = whole week. A filtered run replaces only matching store×maj-cat rows — the rest keep their prior snapshot. Returns SESSION_ID.'
AS
$$
DECLARE
  FYS VARCHAR;
  SID VARCHAR;
  N INTEGER;
  INS VARCHAR;
BEGIN
  FYS := LEFT(:FY_YEAR, 4) || '-' || RIGHT(:FY_YEAR, 2);
  SID := IFF(:SESSION_ID IS NULL OR :SESSION_ID = '', 'sfg_' || LEFT(REPLACE(UUID_STRING(), '-', ''), 20), :SESSION_ID);
  DELETE FROM {TARGET} WHERE FY_WEEK = :WK AND FY_YEAR = :FY_YEAR;
{pipe};
  -- Snapshot into SAVED. FILTER_SQL (built by build_grid_filter — sanitised, no quotes/semicolons)
  -- narrows the snapshot to the optional store/category/hierarchy filter so a filtered run replaces
  -- only matching rows; non-matching store×maj-cat keep their prior snapshot (report reads latest
  -- per key). SID/SAVED_BY/WK/FY_YEAR are bound (?) — never string-concatenated.
  INS := 'INSERT INTO {SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {cols}) '
      || 'SELECT ?, ?, CURRENT_TIMESTAMP(), {cols} FROM {TARGET} '
      || 'WHERE FY_WEEK = ? AND FY_YEAR = ?' || NVL(:FILTER_SQL, '');
  EXECUTE IMMEDIATE :INS USING (SID, SAVED_BY, WK, FY_YEAR);
  N := SQLROWCOUNT;
  IF (:DO_LOG) THEN
    INSERT INTO {SAVE_LOG} (SESSION_ID, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS)
      VALUES (:SID, :FY_YEAR, :WK::VARCHAR, :N, :SAVED_BY, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run', 'done');
  END IF;
  RETURN :SID;
END;
$$"""
    run_all = f"""CREATE OR REPLACE PROCEDURE AUTO_GANDOLA_RUN_ALL_WK(FY_YEAR VARCHAR, WK_CAL NUMBER, SAVED_BY VARCHAR)
RETURNS VARCHAR
LANGUAGE SQL
COMMENT = 'Snowflake D-Weekly — run every week (1..53) of a FY under one SESSION_ID by calling AUTO_GANDOLA_RUN_WK.'
AS
$$
DECLARE
  SID VARCHAR;
  i INTEGER;
  TOT INTEGER DEFAULT 0;
BEGIN
  SID := 'sfg_' || LEFT(REPLACE(UUID_STRING(), '-', ''), 20);
  FOR i IN 1 TO 53 DO
    CALL AUTO_GANDOLA_RUN_WK(:FY_YEAR, :i, :WK_CAL, :SAVED_BY, :SID, FALSE, '');
  END FOR;
  SELECT COUNT(*) INTO :TOT FROM {SAVED} WHERE SESSION_ID = :SID;
  INSERT INTO {SAVE_LOG} (SESSION_ID, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS)
    VALUES (:SID, :FY_YEAR, '1-53', :TOT, :SAVED_BY, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run-all', 'done');
  RETURN :SID;
END;
$$"""
    return {"RUN": run, "RUN_ALL": run_all}


def ensure_procedures(conn):
    """Create/refresh the native AUTO_GANDOLA_RUN_WK / _RUN_ALL_WK procedures. Idempotent."""
    cur = conn.cursor()
    try:
        for ddl in build_procedures().values():
            cur.execute(ddl)
    finally:
        cur.close()


# ══════════════════════════════════════════════════════════════════════════════
# DDL — every D_WEEKLY_* table (idempotent CREATE TABLE IF NOT EXISTS)
# ══════════════════════════════════════════════════════════════════════════════
_TEXT_COLS = {"ST_CD", "ST_NM", "FLR", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN",
              "REF_REMARKS", "REF_REMARKS_WO_CAP", "FY_YEAR",
              "BK_FLD_STATUS", "BOOK_FOLD_CAT",
              # REV_FLR is a D-MONTHLY-only placeholder that must carry FLR's own type
              # (VARCHAR): a text '0'. Listing it here is inert for D-Weekly, whose column
              # list never includes it.
              "REV_FLR",
              # REV_DIV_RANKING is a D-MONTHLY-only column that holds EITHER a rank or the text
              # 'NA' (apparel rows are not ranked), so it cannot be numeric. Inert for D-Weekly,
              # whose column list never includes it.
              "REV_DIV_RANKING",
              "DIMAPUR_MODEL_STORES"}


def _tgt_col_type(col: str) -> str:
    if col in _TEXT_COLS:
        return "VARCHAR(200)"
    if col == "FY_WEEK":
        return "INT"
    if col in _S10:                      # raw contribution fractions (GM MODEL) — keep the tail
        return "NUMBER(18,10)"
    return "NUMBER(18,2)" if col in _S2 else "NUMBER(18,4)"


def _target_ddl(name: str, with_tags: bool = False) -> str:
    cols = []
    if with_tags:
        cols += ["SESSION_ID VARCHAR(60)", "SAVED_BY VARCHAR(100)", "SAVED_AT TIMESTAMP_NTZ"]
    cols += [f"{c} {_tgt_col_type(c)}" for c in _target_cols(True)]
    return f"CREATE TABLE IF NOT EXISTS {name} (\n  " + ",\n  ".join(cols) + "\n)"


def _weightage_cols():
    # Quoted spaced names mirror the MSSQL WK_WISE_WEIGHTAGE_REF columns exactly, so the
    # translated `"NAT MODEL"` etc. resolve. Bulk Upload matches Excel headers by name.
    #
    # "L-6MTH AVG" is the odd one out: it weights the L6M (LAST 6 MONTH AVERAGE) family, which
    # exists ONLY at month grain, so the WEEKLY engine never reads this column. It is carried here
    # anyway because MONTH_WISE_WEIGHTAGE_REF is REBUILT (TRUNCATE + INSERT) from this table by the
    # "Build from weeks (MAX)" button — see buildWeightageMaxSql in sfGandolaUpload.js. Were the
    # weight month-table-only, every rebuild would silently wipe it. One weight, one upload sheet,
    # no wipe. Left blank it is NULL -> 0, i.e. the reference is simply never picked.
    return ['"WEEK" INT', '"FISCAL YEAR" VARCHAR(20)', '"LW" NUMBER(18,6)',
            '"L-4WK AVG" NUMBER(18,6)', '"SSN-TL-WK AVG" NUMBER(18,6)',
            '"LYSP-SSN-WK-AVG" NUMBER(18,6)', '"NAT MODEL" NUMBER(18,6)',
            '"LYSP WK" NUMBER(18,6)', '"L-6MTH AVG" NUMBER(18,6)']


def input_ddl():
    """CREATE TABLE IF NOT EXISTS for every D_WEEKLY_* input table."""
    d = {}
    # NOTE: no entry for PFX + "ST_MASTER". ST_MASTER is a VIEW over
    # AKS_SILVER.SLV_DIM_STORE, the single store master (db-script 256). A view and a table share
    # one namespace in Snowflake, so CREATE TABLE IF NOT EXISTS on that name is an error, not a
    # no-op — it would break ensure_tables() for every D-Weekly run. The view is created by the
    # db-script; the engine only reads it.
    # No entry for PFX + "PRODUCT_MASTER" either, for the same reason as ST_MASTER above:
    # PRODUCT_MASTER is a VIEW over AKS_SILVER.SLV_DIM_PRODUCT, the single product
    # master (db-script 258). CREATE TABLE IF NOT EXISTS on a name held by a view is an error,
    # so leaving it here would break ensure_tables() for every D-Weekly and D-Monthly run.
    # NRML_DENSITY is the view's alias for the master's DENSITY_7FT — same measure.
    # No entry for PFX + "SPACE_PLAN_STORE_FLOOR" either, same reason again (db-script 262):
    # it is now a VIEW over AKS_SILVER.SLV_SP_STORE_FLOOR, the single store-floor master.
    # That collapse also FIXES a live grain bug: this engine reads ST_TTL_FIX as "store total,
    # repeated per floor" (st_flr_fix_src in auto_gandola_fast.py, and MAX(...) GROUP BY ST_CD
    # in the STT join / bkfld / division), but the old BRONZE table stored a per-FLOOR total —
    # constant across floors for only 114 of 492 stores. The AKS master stores the store total
    # on every floor row, which is what every consumer already assumes.
    d[PFX + "WEEK_WISE_ST_FLOOR_MASTER"] = (
        "ST_CD VARCHAR(50), SEG VARCHAR(100), DIV VARCHAR(100), SUB_DIV VARCHAR(100), "
        "FY VARCHAR(20), FY_WEEK INT, FLR VARCHAR(50)")
    # No entry for PFX + "STG_ST_CALENDAR" either (db-script 264): it is now a VIEW over
    # AKS_SILVER.SLV_LYSP_MASTER_PLANNING, the SINGLE store calendar. Three copies of one
    # calendar existed (Store Calendar / LYSP Master Planning / this one); LYSP won because it
    # is the only one whose LYS_DATE maps sequentially — the retired STG copy's last-year dates
    # jumped around by +/-14 days. SSN was dead in every copy (real NULL here, the literal TEXT
    # 'NULL' in the old STG table), which is why SSN comes from PRODUCT_MASTER instead.
    d[PFX + "ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA"] = (
        "ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), KPI VARCHAR(50), B_FY_WEEK INT, "
        "B_FY_YEAR VARCHAR(20), AVG_STK_Q NUMBER(18,4), AVG_STK_V NUMBER(18,4), "
        "AVG_SAL_Q NUMBER(18,4), AVG_SAL_V NUMBER(18,4), AVG_GM_V NUMBER(18,4)")
    wk_cols = ", ".join(f"WK_{i} NUMBER(18,4)" for i in range(1, 54))
    d[PFX + "ST_MAJ_CAT_WK_WISE_NAT_MODEL_MASTER"] = (
        f"ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), "
        f"BK_FLD_STATUS VARCHAR(50), {wk_cols}")
    # DIMAPUR week-wise model — store-less national curve keyed by MAJ_CAT (carries
    # SSN), one WK_1..WK_53 value per major-category, for Dimapur-model stores
    # (ST_MASTER.IS_DIMAPUR_MODEL). Upload-only for now (not yet read by
    # the compute); populated via the Gandola Bulk Upload tab.
    d[PFX + "ST_MAJ_CAT_WK_WISE_DIMAPUR_MODEL_MASTER"] = (
        f"MAJ_CAT VARCHAR(100), SSN VARCHAR(100), {wk_cols}")
    # Store × FLR × REV-DIV fixture master — uploaded capacity that the Dimapur re-allocation chain
    # distributes by NAT MODEL CONT% (INT FIX-1 = MIN(MAX-FIX REV, MAX(CONT% × ST_DIV_FIX, 0))).
    # Keyed by ST_CD + FLR + REV_DIV (FLR = the store's floor, REV_DIV = its REV-DIV as in the plan).
    d[PFX + "ST_DIV_FIX_MASTER"] = "ST_CD VARCHAR(50), FLR VARCHAR(50), REV_DIV VARCHAR(100), ST_DIV_FIX NUMBER(18,4)"
    d[PFX + "MAJ_CAT_MIN_MAX_MASTER"] = "MAJ_CAT VARCHAR(100), MIN_FIX NUMBER(18,4), MAX_FIX NUMBER(18,4)"
    # GM MODEL — store-less national curve keyed by MAJ_CAT + GND_RNG (the gandola-range
    # bucket, e.g. 50/70/100/150/177 fixtures). CONT is that major-category's share of the
    # range's fixtures and sums to 1.0 within each GND_RNG. Populated via the Gandola Bulk
    # Upload "Maj-Cat GM Model" tab. Read by the compute as the GM_MODEL column: D-Weekly
    # bands on the row's own ST-DIV FIX (display/reference only), while D-MONTHLY bands on
    # the store's ST_SEG_GND_FIX total and feeds INT_FIX_1 for SEG='GM'
    # (see auto_gandola_fast._gm_model_bands / the #c chain).
    d[PFX + "MAJ_CAT_GM_MODEL_MASTER"] = (
        "MAJ_CAT VARCHAR(100), GND_RNG NUMBER(18,4), CONT NUMBER(18,10)")
    # Major-category -> clubbed-division lookup. Store-less, one row per MAJ_CAT, mapping the
    # major category onto the clubbed division head (LADIES/MENS/KIDS) it reports under.
    # MAJ_CAT is VARCHAR(100) to match every other MAJ_CAT column so the lookup joins without
    # a cast. Populated via the Gandola Bulk Upload "Maj-Cat -> Clubbed Div" tab (source file
    # Master_div.xlsx). Upload-only for now — not yet read by the compute.
    d[PFX + "MAJ_CAT_CLUBBED_DIV_MASTER"] = (
        "MAJ_CAT VARCHAR(100), CLUBBED_DIV VARCHAR(100)")
    # REV NAT CONT — store-less national contribution share per major category, one row per
    # MAJ_CAT. Source file NATIONAL_REV_CONT.xlsx (headers MAJ_CAT | REV_NAT_CONT).
    # The share is taken WITHIN THE MAJ-CAT'S SEGMENT-LEVEL GROUP, not within REV-DIV:
    # each apparel DIV (MENS / LADIES / KIDS) sums to 1.0, and the whole GM SEGMENT sums to 1.0
    # across both its REV-DIVs (GM 0.327 + LS 0.673) — 4 groups, so the file totals exactly 4.0.
    # Verified on the 03-08-2026 file: 873 rows / 873 distinct MAJ_CAT, 230 carrying a share and
    # 643 at zero (every maj-cat absent from PRODUCT_MASTER is one of the zeros, which is why the
    # groups still total 1.0). Smallest non-zero share ~0.00105, hence NUMBER(18,10).
    # Upload-only for now — no engine reads it yet.
    d[PFX + "MAJ_CAT_REV_NAT_CONT_MASTER"] = (
        "MAJ_CAT VARCHAR(100), REV_NAT_CONT NUMBER(18,10)")
    # REVISED NATIONAL MODEL — store-less national model curve per major category AND model state.
    # Source file "NATIONAL_MODEL_REV AS PER PRATIK SIR.xlsx" (headers MAJ_CAT | MODEL_STATE |
    # MODEL_CONT). 1,746 rows = 873 maj-cats x 2 states, i.e. EVERY maj-cat carries both a NRLM and
    # a BOOKFOLD row over the same 873-category universe as MAJ_CAT_REV_NAT_CONT_MASTER above.
    # MODEL_CONT is a MODEL VALUE despite the name — not a 0..1 share: it totals 502.0 for NRLM and
    # 447.9363 for BOOKFOLD, with single rows up to 28. 460 of the 1,746 rows are non-zero; the rest
    # are unstocked categories that legitimately carry 0. Workbook formulas leave long fractions
    # (0.35714285714285715), hence NUMBER(18,10).
    # MODEL_STATE keeps the FILE'S OWN spelling — 'NRLM' (transposed L/M) and 'BOOKFOLD' — which does
    # NOT match ST_MASTER.BK_FLD_STATUS ('NRML' / 'BOOK-FOLD'). Not rewritten on load on purpose:
    # nothing joins this table yet, and silently renaming would hide the mismatch from whoever wires
    # it up. Upload-only for now — no engine reads it.
    d[PFX + "MAJ_CAT_NAT_MODEL_REV_MASTER"] = (
        "MAJ_CAT VARCHAR(100), MODEL_STATE VARCHAR(50), MODEL_CONT NUMBER(18,10)")
    # DIV-WISE GM RANKING — store-less merchandising rank per major category WITHIN its REV-DIV.
    # Source file "DIV-WISE GM RANKING BY PA_<date>.xlsx" (headers ' REV-DIV' | 'MAJ-CAT' | 'SSN' |
    # 'DIV-WSIE RANKING' — note the leading space and the WSIE typo, both handled by headerAlias).
    # GM-segment only: REV_DIV is 'GM' or 'LS', i.e. the same REV-DIV split the engine derives with
    # CASE WHEN SEG='GM' THEN (DIV='LS' ? DIV : SEG) END. Apparel divisions are not ranked.
    # Verified on the 07-08-2026 file: 127 rows, MAJ_CAT unique on its own (so REV_DIV is an
    # attribute, not part of the key) — LS 51 rows ranked 0..70, GM 76 rows ranked 0..58.
    # The rank is NOT a contiguous 1..N sequence: values repeat and skip within a division, and 3
    # GM seasonal rows (SSNL_HOLI GULAL / PICHKARI / BALLOON) carry NO rank at all. So it is a
    # sort weight, not a dense position — NULL is kept as NULL rather than coerced to 0, because 0
    # is itself a real rank here and would sort those three to the top.
    # Upload-only — no engine reads it yet.
    d[PFX + "MAJ_CAT_DIV_WISE_GM_RANKING_MASTER"] = (
        "REV_DIV VARCHAR(100), MAJ_CAT VARCHAR(100), SSN VARCHAR(20), "
        "DIV_WISE_RANKING NUMBER(18,0)")
    d[PFX + "WK_WISE_WEIGHTAGE_REF"] = ", ".join(_weightage_cols())
    # Week-wise budget masters (report-time joins; keyed ST_CD+MAJ_CAT+FY, one column per week).
    sale_bgt = ", ".join(f"WK_{i}_QTY NUMBER(18,4), WK_{i}_VALUE NUMBER(18,4)" for i in range(1, 54))
    d[PFX + "ST_MAJ_CAT_WK_WISE_SALE_BUDGET"] = f"ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), {sale_bgt}"
    disp_bgt = ", ".join(f"WK_{i}_BGT_FIX NUMBER(18,4), WK_{i}_BGT_DISP_Q NUMBER(18,4)" for i in range(1, 54))
    d[PFX + "ST_MAJ_CAT_WK_WISE_DISP_BUDGET"] = f"ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), {disp_bgt}"
    # Month-wise budget masters — LONG layout (one row per ST_CD × MAJ_CAT × FY × month) instead
    # of the week tables' wide WK_<n>_* columns. The month figure is the MAX of that month's weeks
    # (its peak week), NOT a sum or an average — a month with 5 weeks must not read 5x the store's
    # capacity. FY_MONTH is the 3-letter fiscal month (APR…MAR, APR = fiscal month 1), normalised
    # on upload. Upload-only for now — not yet read by the compute or any report.
    d[PFX + "ST_MAJ_CAT_MONTH_WISE_SALE_BUDGET"] = (
        "ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), FY_MONTH VARCHAR(10), "
        "QTY NUMBER(18,4), VALUE NUMBER(18,4)")
    d[PFX + "ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET"] = (
        "ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), FY_MONTH VARCHAR(10), "
        "BGT_FIX NUMBER(18,4), BGT_DISP_Q NUMBER(18,4)")
    # Month-grain MODEL masters — the same MAX-of-the-month's-weeks rollup applied to the two
    # WEEK-WISE model masters (NUMBER(18,6): model values are fractions like 0.125). NAT keeps the
    # store + book-fold grain. The DIMAPUR curve is store-less and has no FY of its own, so its FY
    # comes from the calendar and one MAJ_CAT fans out to every FY the calendar covers.
    d[PFX + "ST_MAJ_CAT_MONTH_WISE_NAT_MODEL_MASTER"] = (
        "ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), FY VARCHAR(20), BK_FLD_STATUS VARCHAR(50), "
        "FY_MONTH VARCHAR(10), NAT_MODEL NUMBER(18,6)")
    d[PFX + "ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER"] = (
        "MAJ_CAT VARCHAR(100), SSN VARCHAR(100), FY VARCHAR(20), FY_MONTH VARCHAR(10), "
        "DIMAPUR_MODEL NUMBER(18,6)")
    # ── Month-grain inputs for the D-MONTHLY engine (auto_gandola_month_sf.py) ──
    # Both are DERIVED from their week-wise siblings by the Gandola Bulk Upload "Build from weeks"
    # button, because the monthly engine needs exactly ONE row per month where the weekly engine
    # has one per week. Same shape as the week masters minus FY_WEEK, plus FY_MONTH.
    #
    # FLOOR: the month's floor is the MODE of that month's weeks (the floor the section occupied
    # longest), ties to the latest week. Non-floor markers ('NA'/'-1') are excluded from the vote,
    # so a section with no real floor all month simply has no row → FLR='NA' → zeros. '0' is the
    # GROUND FLOOR (real fixtures in SPACE_PLAN_STORE_FLOOR) and votes like any other floor.
    d[PFX + "MONTH_WISE_ST_FLOOR_MASTER"] = (
        "ST_CD VARCHAR(50), SEG VARCHAR(100), DIV VARCHAR(100), SUB_DIV VARCHAR(100), "
        "FY VARCHAR(20), FY_MONTH VARCHAR(10), FLR VARCHAR(50)")
    # WEIGHTAGE: keyed (FISCAL YEAR, FY_MONTH) and deliberately keeping the WEEKLY weight column
    # names, so the GREATEST / REF_REMARKS blocks in auto_gandola_fast.py need no column edits.
    # At month grain each weight multiplies the corresponding MONTHLY family:
    #     "LW"              -> LW                    (monthly tag LW)
    #     "L-4WK AVG"       -> LW4                   (monthly tag L30D)
    #     "SSN-TL-WK AVG"   -> STW                   (monthly tag SSN_AVG_LAST_MONTH)
    #     "LYSP-SSN-WK-AVG" -> LY_SSN                (monthly tag LYSP_SSN)
    #     "NAT MODEL"       -> FINAL_ST_MODEL_FIX    (also the MIN_FIX floor weight)
    #     "LYSP WK"         -> LYSP_WK               (NO monthly tag -> always 0, never wins)
    #     "L-6MTH AVG"      -> L6M                   (monthly tag L6M — MONTH-ONLY family)
    # "L-6MTH AVG" is the one weight whose NAME is already month-worded, because the family it
    # scales has no weekly counterpart to be consistent with. It still exists on the WEEK table
    # (see _weightage_cols) purely so the week->month MAX rollup can carry it.
    d[PFX + "MONTH_WISE_WEIGHTAGE_REF"] = ", ".join(
        ['"FISCAL YEAR" VARCHAR(20)', '"FY_MONTH" VARCHAR(10)']
        + [f'"{c}" NUMBER(18,6)' for c in
           ("LW", "L-4WK AVG", "SSN-TL-WK AVG", "LYSP-SSN-WK-AVG", "NAT MODEL", "LYSP WK",
            "L-6MTH AVG")])
    # Sub-Level contribution masters — one per sub-level dimension (FABRIC_2 / FIT / SZ / M_VND_CD /
    # CLR / FAB_MAIN MVGR_1 / FAB_MAIN MVGR_2 / SEG). Each row = ST_CD × MAJ_CAT × SUB_VALUE with a
    # CONT fraction that sums to 1.0 per (ST_CD, MAJ_CAT). The sub-level dimension value is normalised
    # into the generic SUB_VALUE column on upload (the file's 3rd column). Read by the Sub-Level Plan
    # (routes/sf_sublevel.py) to distribute the store×maj-cat plan; uploaded via Gandola Bulk Upload.
    for _sub in ("FABRIC_2", "FIT", "SZ", "VND", "CLR", "FAB_MAIN_MVGR_1", "FAB_MAIN_MVGR_2", "SEG"):
        d[PFX + f"ST_MAJ_CAT_{_sub}_CONT"] = (
            "ST_CD VARCHAR(50), MAJ_CAT VARCHAR(100), SUB_VALUE VARCHAR(200), CONT NUMBER(18,10)")
    return [f"CREATE TABLE IF NOT EXISTS {name} (\n  {cols}\n)" for name, cols in d.items()]


def all_ddl():
    """Every D_WEEKLY_* DDL statement (inputs + outputs + save-log), idempotent."""
    stmts = list(input_ddl())
    stmts.append(_target_ddl(TARGET))
    stmts.append(_target_ddl(SCRATCH))
    stmts.append(_target_ddl(SAVED, with_tags=True))
    stmts.append(f"""CREATE TABLE IF NOT EXISTS {SAVE_LOG} (
  ID           NUMBER AUTOINCREMENT,
  SESSION_ID   VARCHAR(60),
  FY           VARCHAR(20),
  WEEKS        VARCHAR(1000),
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


# ══════════════════════════════════════════════════════════════════════════════
# Connection
# ══════════════════════════════════════════════════════════════════════════════
def get_sf_connection(warehouse=None):
    """Snowflake connection for the Gandola family.

    `warehouse` defaults to the COMPUTE warehouse, which is the safe default: a plan run on the
    read warehouse would be wrong, whereas a dropdown on the compute warehouse is merely
    unisolated. Endpoints that are PURELY interactive reads (dropdowns, filter lists, split-level
    menus) pass `_WH.READ_WH` — or call `get_sf_read_connection()` — so they cannot queue behind a
    multi-minute compute. Never V2_WH either way; see app/sf_wh.py.
    """
    if snowflake is None:
        raise RuntimeError("snowflake-connector-python is not installed in this environment.")
    acct = os.getenv("SNOWFLAKE_ACCOUNT")
    if not acct:
        raise RuntimeError("SNOWFLAKE_ACCOUNT not set — configure ml-engine/.env (Snowflake D-Weekly).")
    wh = warehouse or _WH.COMPUTE_WH
    from ..sf_connect import connect_with_deadline
    from ..sf_pool import pooled_connect
    # Deadline-bound: this is the connect behind every sf_* route's _conn(), and a stalled
    # login here once hung the whole service for 80 minutes. See app/sf_connect.py.
    # Pooled: close() hands a clean session back for the next request instead of logging out;
    # a session that changed state (USE, ALTER SESSION, temp objects, BEGIN ...) is closed as
    # before. See app/sf_pool.py.
    key = ("gandola", acct, os.getenv("SNOWFLAKE_USER"), os.getenv("SNOWFLAKE_DATABASE", "V2RETAIL"),
           SF_SCHEMA, str(wh).upper())
    return pooled_connect(key, lambda: connect_with_deadline(lambda: _open_sf_connection(acct, wh)))


def _open_sf_connection(acct, wh):
    from ..sf_auth import credentials  # key-pair when configured, password otherwise
    from ..sf_connect import LOGIN_TIMEOUT_S
    conn = snowflake.connector.connect(
        account=acct,
        **credentials(os.getenv("SNOWFLAKE_USER"), os.getenv("SNOWFLAKE_PASSWORD")),
        login_timeout=LOGIN_TIMEOUT_S,
        database=os.getenv("SNOWFLAKE_DATABASE", "V2RETAIL"),
        schema=SF_SCHEMA,
        warehouse=wh,
    )
    # No explicit ALTER WAREHOUSE ... RESUME here (removed 16-Nov-2026): every warehouse has
    # AUTO_RESUME = TRUE, so the first query wakes it anyway. The explicit resume ran on EVERY
    # connection (~3,300 a day on AKS_WH_L) and woke the warehouse - billing its 60-second
    # minimum - even for requests that then needed no compute.
    # Stamp the session with the calling module/endpoint so Snowflake's own QUERY_HISTORY can
    # attribute credits per feature (Cost Monitor → "Cost by module"). Best-effort by design:
    # sf_query_tag.apply never raises. See app/sf_query_tag.py.
    try:
        from ..sf_query_tag import apply as _apply_tag
        _apply_tag(conn)
    except Exception:
        pass
    return conn



def get_sf_read_connection():
    """Interactive-read connection: grids, dropdowns, filter lists, split-level menus.
    Runs on the READ warehouse so a UI click never shares a warehouse with a plan run."""
    return get_sf_connection(_WH.READ_WH)


def ensure_columns(conn):
    """Self-heal: ADD any output columns missing from the live AUTO_GANDOLA tables
    (CREATE TABLE IF NOT EXISTS won't ALTER an existing table), plus IS_DIMAPUR_MODEL on
    ST_MASTER. Idempotent — checks INFORMATION_SCHEMA first and only ALTERs what's absent,
    so the Plan runs without needing the manual ALTER db-scripts (81/82) to be applied first.
    Covers newly-added bk_fld/Dimapur columns; a no-op once every column exists."""
    want = {c: _tgt_col_type(c) for c in _target_cols(True)}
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
                    logger.info("[sf] ensure_columns: ALTER %s ADD %s %s", tbl, col, typ)
                    cur.execute(f"ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {col} {typ}")
        # ST_MASTER is a VIEW over AKS_SILVER.SLV_DIM_STORE (db-script 256), and ALTER TABLE on a
        # view fails. Safe as written: _have() reads INFORMATION_SCHEMA.COLUMNS, which lists VIEW
        # columns too, and the view projects IS_DIMAPUR_MODEL — so the guard is always true and the
        # ALTER never runs. Left in place as the self-heal for a pre-256 deployment.
        stm = PFX + "ST_MASTER"
        if "IS_DIMAPUR_MODEL" not in _have(stm):
            cur.execute(f"ALTER TABLE {stm} ADD COLUMN IF NOT EXISTS IS_DIMAPUR_MODEL VARCHAR(10)")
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


def assert_kpi_data(conn, fy_year, weeks):
    wks = ",".join(str(int(w)) for w in sorted({int(w) for w in weeks}))
    cur = conn.cursor()
    try:
        n = cur.execute(
            f"SELECT COUNT(*) FROM {PFX}ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA "
            f"WHERE B_FY_YEAR=%s AND B_FY_WEEK IN ({wks})", (fy_year,)).fetchone()[0]
    finally:
        cur.close()
    if not n:
        raise ValueError(f"No KPI source data in {PFX}ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA for "
                         f"FY={fy_year} week(s) {wks} — upload data on the Snowflake D-Weekly Bulk Upload first.")


# ══════════════════════════════════════════════════════════════════════════════
# Run
# ══════════════════════════════════════════════════════════════════════════════


# ══════════════════════════════════════════════════════════════════════════════
# Run — the PYTHON path (replaces CALL AUTO_GANDOLA_RUN_WK)
# ══════════════════════════════════════════════════════════════════════════════
# The weekly twin of run_month_python. It computes the week into TARGET, snapshots the matching
# rows into SAVED under a SESSION_ID and writes the SAVE_LOG row — i.e. all three things the
# stored procedure did, so nothing downstream (the Saved page, the Report, the run history)
# loses its input.
#
# Why Python rather than the procedure: whatever build_sf_statements() produces RIGHT NOW is what
# runs, so an edit to the algorithm takes effect on the next run with no proc redeploy, and every
# statement appears as its own row in QUERY_HISTORY — which is what makes a slow or wrong step
# findable. The trade-off the procedure bought (one round trip, and surviving an ml-engine restart
# mid-run) is given up deliberately.
#
# Semantics copied from the retired proc so the numbers cannot drift:
#   * DELETE the whole week from TARGET, then recompute it — FILTER_SQL never scopes the compute.
#   * FILTER_SQL scopes ONLY the snapshot, so non-matching store × maj-cat keep their previous
#     snapshot rows rather than vanishing from SAVED.
#   * SAVED is append-per-session (no DELETE) — a session is a point-in-time snapshot.
#   * ROW_COUNT in the log is the rows actually snapshotted, not the rows computed.
def run_week_python(conn, fy_year, week, wk_cal=13, period="FEB-JUN", saved_by="system",
                    session_id=None, do_log=True, filter_sql="", st_cd="", filters=None):
    """Compute one FY+week into TARGET, snapshot into SAVED, write SAVE_LOG. Returns a summary."""
    WK, WKCAL = int(week), int(wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(fy_year)):
        raise ValueError(f"fy_year looks wrong: {fy_year!r}")
    FY, FYS = f"'{fy_year}'", f"'{_short_fy(fy_year)}'"
    if not re.match(r"^[A-Za-z0-9_\- ]+$", str(period)):
        raise ValueError(f"nat_model_period looks wrong: {period!r}")
    st_cd = (st_cd or "").strip()
    if st_cd and not re.match(r"^[A-Za-z0-9_\-]+$", st_cd):
        raise ValueError(f"st_cd looks wrong: {st_cd!r}")
    STFILT = (f" AND A.ST_CD = '{st_cd}'" if st_cd else "") + build_grid_filter(filters, "A.")
    sid = session_id or ("sfg_" + uuid.uuid4().hex[:20])
    who = saved_by or "system"
    cols = ", ".join(_target_cols(True))
    stmts = build_sf_statements(WK, FY, WKCAL, FYS, f"'{period}'", STFILT)

    cur = conn.cursor()
    try:
        cur.execute(f"DELETE FROM {TARGET} WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}")
        logger.info("[sf] python pipeline — FY=%s week=%s (%d statements)", fy_year, WK, len(stmts))
        for i, stmt in enumerate(stmts, 1):
            try:
                cur.execute(stmt)
            except Exception as e:
                raise RuntimeError(
                    "statement %d/%d failed: %s | %s" % (i, len(stmts), e, stmt[:400])) from e
        cur.execute(
            f"INSERT INTO {SAVED} (SESSION_ID, SAVED_BY, SAVED_AT, {cols}) "
            f"SELECT '{sid}', '{who}', CURRENT_TIMESTAMP(), {cols} "
            f"FROM {TARGET} WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}{filter_sql or ''}")
        rows = int(cur.rowcount or 0)
        if do_log:
            cur.execute(
                f"INSERT INTO {SAVE_LOG} (SESSION_ID, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT, "
                f"GEN_START, GEN_END, RUN_KIND, STATUS) VALUES ('{sid}', {FY}, '{WK}', {rows}, "
                f"'{who}', CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), "
                f"'run', 'done')")
    finally:
        cur.close()
    logger.info("[sf] python pipeline done — FY=%s week=%s snapshot=%s rows session=%s",
                fy_year, WK, rows, sid)
    return {"session_id": sid, "rows": rows, "week": WK}

def run_auto_gandola_sf(base_week: int,
                        base_fy_year: str = "2026-2027",
                        st_cd: str = "",
                        base_wk_cal: int = 13,
                        fy_year_short: str | None = None,
                        nat_model_period: str = "FEB-JUN",
                        clear_existing: bool = True,
                        target: str | None = None,
                        filters: dict | None = None,
                        conn=None):
    """Snowflake equivalent of run_auto_gandola_fast — same output, D_WEEKLY_* tables."""
    WK = int(base_week)
    WKCAL = int(base_wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(base_fy_year)):
        raise ValueError(f"base_fy_year looks wrong: {base_fy_year!r}")
    FY = f"'{base_fy_year}'"
    FYS = f"'{fy_year_short or _short_fy(base_fy_year)}'"
    st_cd = (st_cd or "").strip()
    if st_cd and not re.match(r"^[A-Za-z0-9_\-]+$", st_cd):
        raise ValueError(f"st_cd looks wrong: {st_cd!r}")
    st_grid = f" AND A.ST_CD = '{st_cd}'" if st_cd else ""
    st_del  = f" AND ST_CD = '{st_cd}'" if st_cd else ""
    STFILT  = st_grid + build_grid_filter(filters, "A.")
    DELFILT = _tokens(st_del + build_grid_filter(filters, ""))   # ST_MASTER→ST_MASTER
    if not re.match(r"^[A-Za-z0-9_\- ]+$", str(nat_model_period)):
        raise ValueError(f"nat_model_period looks wrong: {nat_model_period!r}")
    PERIOD = f"'{nat_model_period}'"
    tgt = target or TARGET

    stmts = build_sf_statements(WK, FY, WKCAL, FYS, PERIOD, STFILT)
    # If a non-default target (e.g. SCRATCH) is requested, retarget the INSERT.
    if tgt != TARGET:
        stmts = [s.replace(f"INSERT INTO {TARGET} ", f"INSERT INTO {tgt} ") for s in stmts]

    own = conn is None
    if own:
        conn = get_sf_connection()
    cur = conn.cursor()
    try:
        ensure_tables(conn)
        assert_kpi_data(conn, base_fy_year, {WK, WKCAL})
        cur.execute("BEGIN")
        if clear_existing:
            logger.info("[sf] clearing %s for FY=%s week=%s (filtered=%s)", tgt, base_fy_year, WK, bool(DELFILT))
            cur.execute(f"DELETE FROM {tgt} WHERE FY_WEEK={WK} AND FY_YEAR={FY}{DELFILT}")
        logger.info("[sf] set-based pipeline — FY=%s week=%s (%d statements)", base_fy_year, WK, len(stmts))
        for s in stmts:
            cur.execute(s)
        cur.execute("COMMIT")
        logger.info("[sf] done — committed.")
    except Exception:
        try:
            cur.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        cur.close()
        if own:
            conn.close()
