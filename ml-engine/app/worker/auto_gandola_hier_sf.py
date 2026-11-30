"""
Snowflake Store-Hierarchy plans — Division / Seg / FLR-Subdivision, natively on Snowflake.

Sibling of auto_gandola_sf.py for the hierarchy family. Reuses the SAME translator
(to_snowflake / SRC_TABLE_MAP) and the SAME already-loaded D_WEEKLY_* input tables,
so no new data load. Each level's MSSQL statement builder (auto_gandola_division /
auto_gandola_subdiv) is tokenized then translated to Snowflake and wrapped in a native
stored procedure (DIV_RUN / SEG_RUN / SUBDIV_RUN) that
computes one FY+week into a D_WEEKLY_* target, snapshots into its SAVED table under a
SESSION_ID, and optionally writes a SAVE_LOG row.
"""
import logging
import uuid
import re

from .auto_gandola_sf import (get_sf_connection, to_snowflake, PFX, SF_SCHEMA)  # noqa: F401
from . import auto_gandola_division as _div
from . import auto_gandola_subdiv as _sub
from . import auto_gandola_bkfld as _bk

logger = logging.getLogger(__name__)

# ── per-level config: target/saved/scratch/log + statement builder + col spec ──
def _div_build(level):
    def b(WK, FY, WKCAL, FYS, STFILT, tgt):
        return _div.build_setbased_statements(WK, FY, WKCAL, FYS, STFILT, target=tgt,
                                              has_wknat=True, has_mm=True, level=level, bk_fld=True)
    return b


def _sub_build(level="SUB_DIV"):
    def b(WK, FY, WKCAL, FYS, STFILT, tgt):
        return _sub.build_setbased_statements(WK, FY, WKCAL, FYS, STFILT, target=tgt,
                                              has_wknat=True, has_mm=True, bk_fld=True, level=level)
    return b


def _bk_build():
    def b(WK, FY, WKCAL, FYS, STFILT, tgt):
        return _bk.build_setbased_statements(WK, FY, WKCAL, FYS, STFILT, target=tgt,
                                             has_wknat=True, has_mm=True, bk_fld=True)
    return b


LEVELS = {
    "DIV": {
        "proc": "AUTO_GANDOLA_DIV_RUN_WK",
        "target":  PFX + "ST_DIV_AUTO_GANDOLA_WK",
        "saved":   PFX + "ST_DIV_AUTO_GANDOLA_SAVED_WK",
        "scratch": PFX + "ST_DIV_AUTO_GANDOLA_SCRATCH_WK",
        "log":     PFX + "DIV_GANDOLA_SAVE_LOG_WK",
        "cols":  lambda: _div._target_cols("DIV", bk_fld=True),
        "ctype": _div._col_type,
        "build": _div_build("DIV"),
    },
    "SEG": {
        "proc": "AUTO_GANDOLA_SEG_RUN_WK",
        "target":  PFX + "ST_SEG_AUTO_GANDOLA_WK",
        "saved":   PFX + "ST_SEG_AUTO_GANDOLA_SAVED_WK",
        "scratch": PFX + "ST_SEG_AUTO_GANDOLA_SCRATCH_WK",
        "log":     PFX + "SEG_GANDOLA_SAVE_LOG_WK",
        "cols":  lambda: _div._target_cols("SEG"),
        "ctype": _div._col_type,
        "build": _div_build("SEG"),
    },
    "SUBDIV": {
        "proc": "AUTO_GANDOLA_SUBDIV_RUN_WK",
        "target":  PFX + "ST_FLR_SUBDIV_AUTO_GANDOLA_WK",
        "saved":   PFX + "ST_FLR_SUBDIV_AUTO_GANDOLA_SAVED_WK",
        "scratch": PFX + "ST_FLR_SUBDIV_AUTO_GANDOLA_SCRATCH_WK",
        "log":     PFX + "SUBDIV_GANDOLA_SAVE_LOG_WK",
        "cols":  lambda: _sub._target_cols(bk_fld=True),
        "ctype": _sub._col_type,
        "build": _sub_build(),
    },
    # Store × FLR × Division — floor-keeping Division grain (subdiv engine coarsened SUB_DIV→DIV).
    "FLRDIV": {
        "proc": "AUTO_GANDOLA_FLR_DIV_RUN_WK",
        "target":  PFX + "ST_FLR_DIV_AUTO_GANDOLA_WK",
        "saved":   PFX + "ST_FLR_DIV_AUTO_GANDOLA_SAVED_WK",
        "scratch": PFX + "ST_FLR_DIV_AUTO_GANDOLA_SCRATCH_WK",
        "log":     PFX + "FLR_DIV_GANDOLA_SAVE_LOG_WK",
        "cols":  lambda: _sub._target_cols(bk_fld=True, level="DIV"),
        "ctype": _sub._col_type,
        "build": _sub_build(level="DIV"),
    },
    # Bookfold × Maj-Cat — national grain (no store); one run computes BOTH bookfold segments.
    "BKFLD": {
        "proc": "AUTO_GANDOLA_BKFLD_MAJCAT_RUN_WK",
        "target":  PFX + "ST_BKFLD_MAJCAT_AUTO_GANDOLA_WK",
        "saved":   PFX + "ST_BKFLD_MAJCAT_AUTO_GANDOLA_SAVED_WK",
        "scratch": PFX + "ST_BKFLD_MAJCAT_AUTO_GANDOLA_SCRATCH_WK",
        "log":     PFX + "BKFLD_MAJCAT_GANDOLA_SAVE_LOG_WK",
        "cols":  lambda: _bk._target_cols(),
        "ctype": _bk._col_type,
        "build": _bk_build(),
    },
}


# ── DDL ───────────────────────────────────────────────────────────────────────
def _sf_type(t):
    return t.replace("DATETIME", "TIMESTAMP_NTZ")


def _target_ddl(name, cols, ctype, with_tags=False):
    defs = []
    if with_tags:
        defs += ["SESSION_ID VARCHAR(60)", "SAVED_BY VARCHAR(100)", "SAVED_AT TIMESTAMP_NTZ"]
    defs += [f"{c} {_sf_type(ctype(c))}" for c in cols]
    return f"CREATE TABLE IF NOT EXISTS {name} (\n  " + ",\n  ".join(defs) + "\n)"


def _log_ddl(name):
    return f"""CREATE TABLE IF NOT EXISTS {name} (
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
)"""


def all_ddl():
    out = []
    for lv, cfg in LEVELS.items():
        cols = cfg["cols"](); ctype = cfg["ctype"]
        out.append(_target_ddl(cfg["target"], cols, ctype))
        out.append(_target_ddl(cfg["scratch"], cols, ctype))
        out.append(_target_ddl(cfg["saved"], cols, ctype, with_tags=True))
        out.append(_log_ddl(cfg["log"]))
    return out


def ensure_columns(conn):
    """Self-heal: ALTER any output columns missing from the live per-level target/scratch/saved
    tables (CREATE TABLE IF NOT EXISTS won't add columns to an existing table). Idempotent —
    checks INFORMATION_SCHEMA and only ADDs what's absent. Covers the WK16 DIV/SUBDIV columns
    so the native procedures' INSERT (target cols) doesn't fail on pre-existing tables."""
    cur = conn.cursor()
    try:
        def _have(tbl):
            return {r[0].upper() for r in cur.execute(
                "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                "WHERE TABLE_SCHEMA=%s AND TABLE_NAME=%s", (SF_SCHEMA, tbl)).fetchall()}
        for lv, cfg in LEVELS.items():
            want = {c: _sf_type(cfg["ctype"](c)) for c in cfg["cols"]()}
            for tbl in (cfg["target"], cfg["scratch"], cfg["saved"]):
                have = _have(tbl)
                for col, typ in want.items():
                    if col.upper() not in have:
                        logger.info("[hier_sf] ensure_columns: ALTER %s ADD %s %s", tbl, col, typ)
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


# ── native stored procedures (tokenize → translate → bind to :WK/:WK_CAL/:FY_YEAR/:FYS) ──

# ══════════════════════════════════════════════════════════════════════════════
# Run — the PYTHON path (replaces the five AUTO_GANDOLA_*_RUN_WK procedures)
# ══════════════════════════════════════════════════════════════════════════════
# ONE runner serves all five levels because LEVELS already describes each one completely
# (build / target / saved / log / cols). It does exactly what the retired procedure did:
# DELETE the week from the level's target, run the pipeline, snapshot into SAVED under a
# SESSION_ID, and optionally write the SAVE_LOG row.
#
# Simpler than the proc it replaces: the proc had to tokenize WK / WK_CAL / FY into sentinel
# literals and rewrite them to bound parameters (_proc_pipeline_sql), including a 53-branch
# CASE to pick WK_n. Python passes the real values straight into the builder, so `WK_{n}`
# resolves directly and that whole substitution layer disappears.
#
# DROP TABLE statements are KEPT here (the proc stripped them, because its temp tables were
# proc-scoped). A pooled connection can carry a previous run's T_* temp tables, so dropping
# them first is what makes a second run on the same connection correct.
def run_level_python(conn, level, fy_year, week, wk_cal=13, saved_by="system",
                     session_id=None, do_log=True):
    """Compute one FY+week for one hierarchy level, snapshot it, log it. Returns a summary."""
    cfg = LEVELS.get(level)
    if cfg is None:
        raise ValueError(f"unknown level {level!r} — expected one of {', '.join(LEVELS)}")
    WK, WKCAL = int(week), int(wk_cal)
    if not re.match(r"^\d{4}-\d{2,4}$", str(fy_year)):
        raise ValueError(f"fy_year looks wrong: {fy_year!r}")
    FY = f"'{fy_year}'"
    FYS = f"'{fy_year[:4]}-{fy_year[-2:]}'"
    sid = session_id or (level.lower() + "_" + uuid.uuid4().hex[:20])
    who = saved_by or "system"
    tgt, saved, log = cfg["target"], cfg["saved"], cfg["log"]
    cols = ", ".join(cfg["cols"]())

    raw = cfg["build"](WK, FY, WKCAL, FYS, "", tgt)
    stmts = []
    for r in raw:
        stmts.extend(to_snowflake(r))

    cur = conn.cursor()
    try:
        cur.execute(f"DELETE FROM {tgt} WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}")
        logger.info("[hier_sf] python pipeline %s — FY=%s week=%s (%d statements)",
                    level, fy_year, WK, len(stmts))
        for i, stmt in enumerate(stmts, 1):
            try:
                cur.execute(stmt)
            except Exception as e:
                raise RuntimeError(
                    "%s statement %d/%d failed: %s | %s" % (level, i, len(stmts), e, stmt[:400])) from e
        cur.execute(
            f"INSERT INTO {saved} (SESSION_ID, SAVED_BY, SAVED_AT, {cols}) "
            f"SELECT '{sid}', '{who}', CURRENT_TIMESTAMP(), {cols} "
            f"FROM {tgt} WHERE FY_WEEK = {WK} AND FY_YEAR = {FY}")
        rows = int(cur.rowcount or 0)
        if do_log:
            cur.execute(
                f"INSERT INTO {log} (SESSION_ID, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT, "
                f"GEN_START, GEN_END, RUN_KIND, STATUS) VALUES ('{sid}', {FY}, '{WK}', {rows}, "
                f"'{who}', CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), "
                f"'run', 'done')")
    finally:
        cur.close()
    logger.info("[hier_sf] python pipeline done %s — FY=%s week=%s snapshot=%s rows session=%s",
                level, fy_year, WK, rows, sid)
    return {"session_id": sid, "rows": rows, "week": WK, "level": level}

def _proc_pipeline_sql(cfg):
    TWK, TWKC, TFY, TFYS = "9990001", "9990002", "'__FY__'", "'__FYS__'"
    raw = cfg["build"](TWK, TFY, TWKC, TFYS, "", cfg["target"])
    stmts = []
    for s in raw:
        stmts.extend(to_snowflake(s))
    stmts = [s for s in stmts if not s.strip().upper().startswith("DROP TABLE")]
    nat_case = "CASE :WK " + " ".join(f"WHEN {i} THEN WK_{i}" for i in range(1, 54)) + " END"

    def b(s):
        s = s.replace("WK_" + TWK, nat_case)
        s = s.replace(TWK, ":WK").replace(TWKC, ":WK_CAL")
        s = s.replace(TFY, ":FY_YEAR").replace(TFYS, ":FYS")
        return s
    return ";\n".join(b(s) for s in stmts)


def build_procedures():
    procs = {}
    for lv, cfg in LEVELS.items():
        pipe = _proc_pipeline_sql(cfg)
        cols = ", ".join(cfg["cols"]())
        tgt, saved, log = cfg["target"], cfg["saved"], cfg["log"]
        procs[cfg["proc"]] = f"""CREATE OR REPLACE PROCEDURE {cfg['proc']}(FY_YEAR VARCHAR, WK NUMBER, WK_CAL NUMBER, SAVED_BY VARCHAR, SESSION_ID VARCHAR, DO_LOG BOOLEAN)
RETURNS VARCHAR
LANGUAGE SQL
COMMENT = 'Snowflake Store-{lv} plan — compute one FY+week into {tgt}, snapshot into {saved} under SESSION_ID, optionally log. Returns SESSION_ID.'
AS
$$
DECLARE
  FYS VARCHAR;
  SID VARCHAR;
  N INTEGER;
BEGIN
  FYS := LEFT(:FY_YEAR, 4) || '-' || RIGHT(:FY_YEAR, 2);
  SID := IFF(:SESSION_ID IS NULL OR :SESSION_ID = '', '{cfg['proc'][:8].lower()}_' || LEFT(REPLACE(UUID_STRING(), '-', ''), 20), :SESSION_ID);
  DELETE FROM {tgt} WHERE FY_WEEK = :WK AND FY_YEAR = :FY_YEAR;
{pipe};
  N := SQLROWCOUNT;
  INSERT INTO {saved} (SESSION_ID, SAVED_BY, SAVED_AT, {cols})
    SELECT :SID, :SAVED_BY, CURRENT_TIMESTAMP(), {cols}
    FROM {tgt} WHERE FY_WEEK = :WK AND FY_YEAR = :FY_YEAR;
  IF (:DO_LOG) THEN
    INSERT INTO {log} (SESSION_ID, FY, WEEKS, ROW_COUNT, SAVED_BY, SAVED_AT, GEN_START, GEN_END, RUN_KIND, STATUS)
      VALUES (:SID, :FY_YEAR, :WK::VARCHAR, :N, :SAVED_BY, CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 'run', 'done');
  END IF;
  RETURN :SID;
END;
$$"""
    return procs


def ensure_procedures(conn):
    cur = conn.cursor()
    try:
        for ddl in build_procedures().values():
            cur.execute(ddl)
    finally:
        cur.close()
