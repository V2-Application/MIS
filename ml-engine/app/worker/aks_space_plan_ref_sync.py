"""aks_space_plan_ref_sync.py — AKASH SIR MODULE (P3) : Space Plan -> month-plan ref table.

Snowflake sibling of ``app/worker/space_plan_ref_sync.py``. Lands two saved
Space Plan measures per (PLAN_MONTH, ST_CD, MAJ_CAT) so the month-plan report can
LEFT JOIN them in ONE statement, on every surface, instead of each surface
re-deriving them:

    "FINAL FIX WITH INC (PUR)"  ->  FINAL_FIX_WITH_INC_PUR
    "INITIAL DISP-Q"            ->  INITIAL_DISP_Q

═══ WHY THIS IS 60% SHORTER THAN THE ORIGINAL ════════════════════════════════

The original exists because the two halves lived in different engines: the plan
was in Snowflake, ``SPACE_PLAN_SAVE_LOG`` and the per-save ``SPACE_PLAN_*``
tables were in MSSQL, and no single statement spans both. So it read MSSQL over
ODBC, wrote a CSV, PUT it to a user stage, DELETEd the month and COPYed the file
back in — a full round trip through the client for data that never needed to
leave the warehouse.

Here both halves are in Snowflake. The entire CSV / PUT / COPY / REMOVE path
collapses to one ``INSERT ... SELECT`` that never materialises a row in this
process. That is a consequence of the port, not a rewrite of it: the LOOKUP RULE,
the month naming, the per-month replace semantics and the four reported statuses
are unchanged.

═══ THE LOOKUP RULE, unchanged ═══════════════════════════════════════════════

    SELECT TABLE_NAME FROM AKS_OPS.SP_SAVE_LOG
     WHERE PLAN_MONTH = 'AUG-26' ORDER BY SAVED_AT DESC LIMIT 1;
    SELECT DISTINCT ST_CD, MAJ_CAT, "FINAL FIX WITH INC (PUR)", "INITIAL DISP-Q"
      FROM AKS_GOLD."<that table>";

'Latest save wins' is the whole rule — no session or status filter — because
that is what the planners read when they open the month. A month with no save-log
row is REPORTED as skipped, never silently left blank.

NOTE this is deliberately NOT filtered to STATUS='ACCEPTED' even though the
Snowflake save log has that column and every new save parks as PENDING. Adding
that filter would be a behaviour change disguised as an improvement: it would
make months that the original syncs vanish here. Flagged for the business, not
decided in a worker.

═══ TWO REAL DIFFERENCES, both forced by the target ══════════════════════════

  * **The measure columns are quoted identifiers.** In MSSQL ``[FINAL FIX WITH
    INC (PUR)]`` is a name with spaces and nothing more. In Snowflake the
    per-save table was created with ``sf.q()``, so that column is
    ``"FINAL FIX WITH INC (PUR)"`` and is CASE-SENSITIVE FOREVER. Read with the
    wrong case it does not resolve, and read bare it is a syntax error. Both
    names go through the same ``q()`` the writer used.

  * **A per-save table may not have the column at all.** The per-save layout is
    derived per run, so an older save can be missing a measure. The original
    would fail the whole month on that; here the column list is intersected with
    INFORMATION_SCHEMA and a missing measure lands NULL, with a warning naming
    the table. A month that is 50% present is more useful than a month that
    errors, and the warning is what stops it being silent.

DELETE-then-INSERT is kept in that order and un-transacted, exactly as the
original: the DELETE only runs once the source table has been resolved and
verified to exist, so a lookup failure leaves the previous month intact.
"""

from __future__ import annotations

import logging

from .. import sfdb
from ..routes.aks_space_plan_compute import SP_TABLE_RE, q

logger = logging.getLogger(__name__)

REF_TABLE = f'{sfdb.GOLD}.GLD_SP_MONTH_PLAN_REF'
SAVE_LOG = f'{sfdb.OPS}.SP_SAVE_LOG'

# Fiscal months in FY order. JAN/FEB/MAR fall in the FY's SECOND calendar year.
FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR']
_YEAR2_FROM_SECOND = {'JAN', 'FEB', 'MAR'}

# The two measures: per-save physical name -> ref-table column name. The physical
# names are the Fixture Core DISPLAY headers, which is how the per-save table
# names its columns (see _persave_column_plan).
MEASURES = [('FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC_PUR'),
            ('INITIAL DISP-Q', 'INITIAL_DISP_Q')]


def plan_month(fy_year: str, month: str) -> str:
    """('2026-2027', 'AUG') -> 'AUG-26'   ·   ('2026-2027', 'JAN') -> 'JAN-27'.

    Mirrors how the Space Plan page stamps PLAN_MONTH, so the lookup matches its
    own rows. Accepts the long FY ('2026-2027') or the short one ('2026-27').
    Unchanged from the original — the naming is the join key and must not drift.
    """
    m = str(month or '').strip().upper()[:3]
    if m not in FY_MONTHS:
        raise ValueError(f"bad fiscal month {month!r} — expected one of {', '.join(FY_MONTHS)}")
    fy = str(fy_year or '').strip()
    y1 = fy[:4]
    y2 = fy[-2:] if len(fy) >= 6 else f'{int(y1) + 1:04d}'[-2:]
    return f"{m}-{y2 if m in _YEAR2_FROM_SECOND else y1[-2:]}"


def ensure_table(conn=None):
    """Applied in code so a fresh environment needs no manual step.

    CLUSTER BY PLAN_MONTH: every read of this table filters on it, and the
    per-month replace deletes on it.
    """
    sfdb.execute(f"""
        CREATE TABLE IF NOT EXISTS {REF_TABLE} (
          PLAN_MONTH             VARCHAR(10),
          ST_CD                  VARCHAR(50),
          MAJ_CAT                VARCHAR(200),
          FINAL_FIX_WITH_INC_PUR NUMBER(18,4),
          INITIAL_DISP_Q         NUMBER(18,4),
          SRC_TABLE              VARCHAR(200),
          SYNCED_AT              TIMESTAMP_NTZ
        ) CLUSTER BY (PLAN_MONTH)
    """, conn=conn)


def latest_save_table(pm: str, conn=None):
    """The newest saved space-plan table for that PLAN_MONTH, or None.

    ``TOP 1 ... ORDER BY`` becomes ``ORDER BY ... LIMIT 1``. NULLS LAST is added
    because a row whose SAVED_AT never got written would otherwise sort FIRST in
    Snowflake's DESC (where NULLs lead) and win the 'latest save' race against
    every real save. MSSQL sorts NULLs last on DESC, so this preserves the
    original's behaviour rather than changing it.
    """
    return sfdb.scalar(
        f'SELECT TABLE_NAME FROM {SAVE_LOG} WHERE PLAN_MONTH = @pm '
        'ORDER BY SAVED_AT DESC NULLS LAST LIMIT 1', {'pm': pm}, conn=conn)


def _measure_exprs(src: str, conn=None):
    """SELECT expressions for the two measures, NULL for any the table lacks.

    Also the table-exists check: an empty column list means the name in the save
    log points at nothing, which the caller reports as 'missing' rather than
    letting the DELETE run.
    """
    have = {str(c['COLUMN_NAME']) for c in sfdb.columns_of('AKS_GOLD', src)}
    if not have:
        return None, []
    exprs, missing = [], []
    for phys, target in MEASURES:
        # q() reproduces exactly how the writer named the column: bare+UPPER when
        # that is possible, quoted verbatim when it is not.
        want = q(phys)
        key = want[1:-1].replace('""', '"') if want.startswith('"') else want
        if key in have:
            exprs.append(f'TRY_TO_NUMBER(TO_VARCHAR({want}), 18, 4) AS {target}')
        else:
            exprs.append(f'CAST(NULL AS NUMBER(18,4)) AS {target}')
            missing.append(phys)
    return exprs, missing


def sync(fy_year: str, months=None, conn=None):
    """Refresh the ref table for `months` (default: all 12) of `fy_year`.

    Returns ``{'fy', 'months': [{month, plan_month, src_table, rows, status}],
    'rows', 'table'}``. A month whose PLAN_MONTH has no save-log row is reported
    ``status='no-save'`` and LEFT AS IT WAS, so a partially-planned FY syncs the
    months that exist instead of failing outright.

    Statuses: ``ok`` · ``no-save`` (no save-log row) · ``empty`` (save exists but
    the table held no rows) · ``missing`` (the save log names a table that is not
    there — an orphan, which V_SP_PERSAVE_ORPHAN also reports).
    """
    mons = [str(m).strip().upper()[:3] for m in (months or FY_MONTHS)]
    bad = [m for m in mons if m not in FY_MONTHS]
    if bad:
        raise ValueError(f"bad fiscal month(s) {', '.join(bad)}")

    own = conn is None
    c = conn or sfdb.connect(warehouse=sfdb.COMPUTE_WH)
    out, total = [], 0
    try:
        ensure_table(conn=c)
        for m in mons:
            pm = plan_month(fy_year, m)
            src = latest_save_table(pm, conn=c)
            if not src:
                logger.info('[aks-sp-ref] %s: no SP_SAVE_LOG row — skipped', pm)
                out.append({'month': m, 'plan_month': pm, 'src_table': None,
                            'rows': 0, 'status': 'no-save'})
                continue

            # The name comes from the save log, not from a caller — but the save
            # log is app-writable and this name IS interpolated, so it is held to
            # the same pattern the writer is held to.
            if not SP_TABLE_RE.match(str(src).upper()):
                raise ValueError(f'refusing to read implausible table name {src!r} '
                                 f'from {SAVE_LOG}')

            exprs, missing = _measure_exprs(src, conn=c)
            if exprs is None:
                logger.warning('[aks-sp-ref] %s: %s named by the save log does not exist '
                               '— skipped, month left as it was', pm, src)
                out.append({'month': m, 'plan_month': pm, 'src_table': src,
                            'rows': 0, 'status': 'missing'})
                continue
            if missing:
                logger.warning('[aks-sp-ref] %s: %s has no %s column(s) — those measures '
                               'land NULL for this month', pm, src, ', '.join(missing))

            fq = f'{sfdb.GOLD}.{q(src)}'
            n = sfdb.scalar(f'SELECT COUNT(*) AS N FROM {fq}', conn=c)
            if not int(n or 0):
                logger.info('[aks-sp-ref] %s: %s held no rows — skipped', pm, src)
                out.append({'month': m, 'plan_month': pm, 'src_table': src,
                            'rows': 0, 'status': 'empty'})
                continue

            # Only now is the month cleared: everything that could fail the
            # lookup has already run, so a failure leaves the previous month
            # intact — the same guarantee the original's PUT-before-DELETE gave.
            sfdb.execute(f'DELETE FROM {REF_TABLE} WHERE PLAN_MONTH = @pm',
                         {'pm': pm}, conn=c)
            rows = sfdb.execute(f"""
                INSERT INTO {REF_TABLE}
                  (PLAN_MONTH, ST_CD, MAJ_CAT, FINAL_FIX_WITH_INC_PUR,
                   INITIAL_DISP_Q, SRC_TABLE, SYNCED_AT)
                SELECT DISTINCT @pm, ST_CD, MAJ_CAT, {exprs[0]}, {exprs[1]}, @src,
                       CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
                FROM {fq}
            """, {'pm': pm, 'src': src}, conn=c)

            total += int(rows or 0)
            logger.info('[aks-sp-ref] %s: %s rows from %s', pm, f'{int(rows or 0):,}', src)
            out.append({'month': m, 'plan_month': pm, 'src_table': src,
                        'rows': int(rows or 0), 'status': 'ok'})
    finally:
        if own:
            try:
                c.close()
            except Exception:
                pass
    return {'fy': fy_year, 'months': out, 'rows': total, 'table': REF_TABLE}


def status(conn=None):
    """What is currently loaded, per PLAN_MONTH."""
    own = conn is None
    c = conn or sfdb.connect(warehouse=sfdb.READ_WH)
    try:
        ensure_table(conn=c)
        # N_ROWS, not ROWS: ROWS is a Snowflake reserved word and a bare alias of
        # that name is a compile error. (Found the hard way, by writing it.)
        return [
            {'plan_month': r['PLAN_MONTH'], 'rows': int(r['N_ROWS'] or 0),
             'src_table': r['SRC_TABLE'],
             'synced_at': str(r['SYNCED_AT']) if r['SYNCED_AT'] else None}
            for r in sfdb.query(
                f'SELECT PLAN_MONTH, COUNT(*) AS N_ROWS, MAX(SRC_TABLE) AS SRC_TABLE, '
                f'MAX(SYNCED_AT) AS SYNCED_AT FROM {REF_TABLE} '
                'GROUP BY PLAN_MONTH ORDER BY PLAN_MONTH', conn=c)
        ]
    finally:
        if own:
            try:
                c.close()
            except Exception:
                pass
