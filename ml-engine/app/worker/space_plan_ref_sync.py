"""MSSQL SPACE PLAN -> Snowflake ref table, so the D-Monthly report can join two space-plan columns.

    "FINAL FIX WITH INC (PUR)"  ->  FINAL_FIX_WITH_INC_PUR
    "INITIAL DISP-Q"            ->  INITIAL_DISP_Q

WHY THIS EXISTS
The D-Monthly plan is in Snowflake; dbo.SPACE_PLAN_SAVE_LOG and the per-save SPACE_PLAN_* tables
are in MSSQL DEMANDFORCASTING. No single statement spans both, and every D-Monthly surface (grid,
Export CSV, Download All (Raw), Download All (STOCK Format), the Dump Scheduler) is built from ONE
Snowflake statement in sf_monthly._report_spec. So the values are landed in
SPACE_PLAN_REF (db-script 116) and LEFT JOINed there — one join, every surface.

THE LOOKUP, per month, exactly as specified by the business:

    SELECT TOP 1 TABLE_NAME FROM dbo.SPACE_PLAN_SAVE_LOG
     WHERE PLAN_MONTH = 'AUG-26' ORDER BY SAVED_AT DESC;
    SELECT DISTINCT ST_CD, MAJ_CAT, [FINAL FIX WITH INC (PUR)], [INITIAL DISP-Q]
      FROM dbo.[<that table>];

'Latest save wins' is the whole rule — no session/status filter — because that is what the
planners read when they open the month. A month with no save log row is reported as skipped rather
than silently leaving the columns blank.

LOAD PATH
CSV -> PUT to the user stage -> COPY INTO. Not row-by-row INSERTs: a month is ~184k rows and 12
months ~2.2M, which chunked INSERT VALUES would crawl through. The month is deleted and re-inserted
inside one transaction-less sequence (DELETE then COPY), so a month is never half-replaced by a
failed COPY — the DELETE only runs once the staged file is confirmed uploaded.
"""
import csv
import logging
import os
import tempfile

from .auto_gandola import build_conn_str
from .auto_gandola_sf import SF_SCHEMA, get_sf_connection

logger = logging.getLogger(__name__)

REF_TABLE = "SPACE_PLAN_REF"
SAVE_LOG = "dbo.SPACE_PLAN_SAVE_LOG"
STAGE = "@~/sp_ref"

# Fiscal months in FY order. JAN/FEB/MAR fall in the FY's SECOND calendar year.
FY_MONTHS = ["APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC", "JAN", "FEB", "MAR"]
_YEAR2_FROM_SECOND = {"JAN", "FEB", "MAR"}

# The two measures, MSSQL column name -> Snowflake column name. Bracketed on the MSSQL side
# because both names carry spaces (and one carries parentheses).
MEASURES = [("FINAL FIX WITH INC (PUR)", "FINAL_FIX_WITH_INC_PUR"),
            ("INITIAL DISP-Q", "INITIAL_DISP_Q")]


def plan_month(fy_year: str, month: str) -> str:
    """('2026-2027', 'AUG') -> 'AUG-26'   ·   ('2026-2027', 'JAN') -> 'JAN-27'.

    Mirrors how the Space Plan page stamps PLAN_MONTH, so the lookup matches its own rows.
    Accepts the long FY ('2026-2027') or the short one ('2026-27')."""
    m = str(month or "").strip().upper()[:3]
    if m not in FY_MONTHS:
        raise ValueError(f"bad fiscal month {month!r} — expected one of {', '.join(FY_MONTHS)}")
    fy = str(fy_year or "").strip()
    y1 = fy[:4]
    y2 = fy[-2:] if len(fy) >= 6 else f"{int(y1) + 1:04d}"[-2:]
    return f"{m}-{y2 if m in _YEAR2_FROM_SECOND else y1[-2:]}"


def latest_save_table(cur, pm: str):
    """The newest saved space-plan table for that PLAN_MONTH, or None."""
    return cur.execute(
        f"SELECT TOP 1 TABLE_NAME FROM {SAVE_LOG} WHERE PLAN_MONTH = ? ORDER BY SAVED_AT DESC",
        pm).fetchval()


def _read_mssql(pm: str):
    """(src_table, rows) for one PLAN_MONTH; rows are (ST_CD, MAJ_CAT, fix, disp_q)."""
    import pyodbc
    cn = pyodbc.connect(build_conn_str())
    try:
        cur = cn.cursor()
        src = latest_save_table(cur, pm)
        if not src:
            return None, []
        # The table name comes from SAVE_LOG, not from a caller, but it is still bracketed and
        # length-checked — it is interpolated, and SAVE_LOG is writable by the app.
        if not src.replace("_", "").isalnum() or len(src) > 128:
            raise ValueError(f"refusing to read implausible table name {src!r} from {SAVE_LOG}")
        sel = ", ".join(f"[{c}]" for c, _ in MEASURES)
        rows = cur.execute(f"SELECT DISTINCT ST_CD, MAJ_CAT, {sel} FROM dbo.[{src}]").fetchall()
        return src, [tuple(r) for r in rows]
    finally:
        cn.close()


def _copy_into(sf_cur, pm: str, src: str, rows):
    """Replace one PLAN_MONTH in the Snowflake ref table from `rows`."""
    tmp = tempfile.mkdtemp(prefix="sp_ref_")
    path = os.path.join(tmp, f"sp_ref_{pm.replace('-', '_')}.csv")
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["PLAN_MONTH", "ST_CD", "MAJ_CAT", "FINAL_FIX_WITH_INC_PUR",
                    "INITIAL_DISP_Q", "SRC_TABLE"])
        for st_cd, maj_cat, fix, dq in rows:
            w.writerow([pm, st_cd, maj_cat, fix, dq, src])
    stage_path = path.replace("\\", "/")
    sf_cur.execute(f"PUT 'file://{stage_path}' {STAGE} AUTO_COMPRESS=TRUE OVERWRITE=TRUE")
    # Only now is the month cleared: a PUT that failed above leaves the previous month intact.
    sf_cur.execute(f"DELETE FROM {REF_TABLE} WHERE PLAN_MONTH = '{pm}'")
    fname = os.path.basename(path) + ".gz"
    sf_cur.execute(
        f"COPY INTO {REF_TABLE} (PLAN_MONTH, ST_CD, MAJ_CAT, FINAL_FIX_WITH_INC_PUR, "
        f"INITIAL_DISP_Q, SRC_TABLE, SYNCED_AT) "
        f"FROM (SELECT $1, $2, $3, TRY_TO_NUMBER($4, 18, 4), TRY_TO_NUMBER($5, 18, 4), $6, "
        f"       CURRENT_TIMESTAMP() FROM {STAGE}/{fname}) "
        f"FILE_FORMAT = (TYPE = CSV FIELD_OPTIONALLY_ENCLOSED_BY = '\"' SKIP_HEADER = 1) "
        f"ON_ERROR = ABORT_STATEMENT")
    try:
        sf_cur.execute(f"REMOVE {STAGE}/{fname}")
    except Exception:
        pass                                   # stage litter is harmless; the load already landed
    try:
        os.remove(path)
        os.rmdir(tmp)
    except OSError:
        pass


def ensure_table(sf_cur):
    """db-script 116, applied in code so a fresh environment needs no manual step."""
    sf_cur.execute(f"""CREATE TABLE IF NOT EXISTS {REF_TABLE} (
        PLAN_MONTH VARCHAR(10), ST_CD VARCHAR(50), MAJ_CAT VARCHAR(200),
        FINAL_FIX_WITH_INC_PUR NUMBER(18,4), INITIAL_DISP_Q NUMBER(18,4),
        SRC_TABLE VARCHAR(200), SYNCED_AT TIMESTAMP_NTZ)""")


def sync(fy_year: str, months=None, conn=None):
    """Refresh the ref table for `months` (default: all 12) of `fy_year`.

    Returns {'fy': …, 'months': [{month, plan_month, src_table, rows, status}], 'rows': total}.
    A month whose PLAN_MONTH has no SAVE_LOG row is reported status='no-save' and left as it was,
    so a partially-planned FY syncs the months that exist instead of failing outright."""
    mons = [str(m).strip().upper()[:3] for m in (months or FY_MONTHS)]
    bad = [m for m in mons if m not in FY_MONTHS]
    if bad:
        raise ValueError(f"bad fiscal month(s) {', '.join(bad)}")

    own = conn is None
    sf = conn or get_sf_connection()
    cur = sf.cursor()
    out, total = [], 0
    try:
        ensure_table(cur)
        for m in mons:
            pm = plan_month(fy_year, m)
            src, rows = _read_mssql(pm)
            if not src:
                logger.info("[sp-ref] %s: no SPACE_PLAN_SAVE_LOG row — skipped", pm)
                out.append({"month": m, "plan_month": pm, "src_table": None, "rows": 0,
                            "status": "no-save"})
                continue
            if not rows:
                logger.info("[sp-ref] %s: %s held no rows — skipped", pm, src)
                out.append({"month": m, "plan_month": pm, "src_table": src, "rows": 0,
                            "status": "empty"})
                continue
            _copy_into(cur, pm, src, rows)
            total += len(rows)
            logger.info("[sp-ref] %s: %s rows from %s", pm, f"{len(rows):,}", src)
            out.append({"month": m, "plan_month": pm, "src_table": src, "rows": len(rows),
                        "status": "ok"})
    finally:
        cur.close()
        if own:
            try:
                sf.close()
            except Exception:
                pass
    return {"fy": fy_year, "months": out, "rows": total, "table": f"{SF_SCHEMA}.{REF_TABLE}"}


def status(conn=None):
    """What is currently loaded, per PLAN_MONTH."""
    own = conn is None
    sf = conn or get_sf_connection()
    cur = sf.cursor()
    try:
        ensure_table(cur)
        rows = cur.execute(
            f"SELECT PLAN_MONTH, COUNT(*), MAX(SRC_TABLE), MAX(SYNCED_AT) "
            f"FROM {REF_TABLE} GROUP BY PLAN_MONTH ORDER BY PLAN_MONTH").fetchall()
        return [{"plan_month": r[0], "rows": r[1], "src_table": r[2],
                 "synced_at": str(r[3]) if r[3] else None} for r in rows]
    finally:
        cur.close()
        if own:
            try:
                sf.close()
            except Exception:
                pass
