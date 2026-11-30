"""
STATE-SSN MODEL CONT% — read / save / export router (mounted under /state-ssn-model).

Reads dbo.STATE_SSN_MODEL and dbo.STATE_SSN_MODEL_REF (db-scripts/315, /316), lets a
planner edit the MANUAL W CONT% override and re-runs app/algorithms/state_ssn_model.py
over the affected states, and exports the grid as CSV / XLSX. The importer lives next
door in state_ssn_model_import.py and mounts under the same prefix.

── WHY THIS IS NOT _plan_routes.make_router ────────────────────────────────────
df_division.py is ~30 lines because make_router supplies its whole endpoint set from
a config dict, and that was the first thing tried here. It does not fit, and forcing
it would have meant faking most of the config:

  * make_router's grain is (FY_YEAR, FY_WEEK, <key_cols>) and it is FY/week-driven end
    to end — RunReq/ResultReq/ExportReq all require `fy`, `_wk_clause` injects
    FY_WEEK IN (...), `_ensure_tables` builds indexes on (FY_YEAR, FY_WEEK), and
    `_CAL_JOIN` joins STG_ST_CALENDAR for WK_STRT/WK_END. This plane has no FY, no
    week and no calendar: its period axis is a single opaque PERIOD string, exactly as
    SPACE_PLAN_NAT_MODEL's is.
  * It is snapshot-only over a compute engine: `run` must be a callable that
    materialises a week into a SCRATCH clone, snapshots to SAVED under a SESSION_ID
    and writes a SAVE_LOG row. This plane has no engine run — its rows arrive from an
    Excel import and are edited in place.
  * Its columns come from `_report_columns`, the 175-column D-Weekly report layout
    keyed to store/floor/maj-cat labels. This plane's columns are the workbook's own
    21 model labels, which must render verbatim.
  * Its filters and aggregations are keyed on ST_CD / SEG / DIV / RDC / CLUSTER via
    ST_MASTER. This plane's only dimensions are STATE and SSN.

So the handlers below are bespoke, but the SHAPE is kept identical to the factory's on
purpose, because planning-service's registerPlanRoutes and the frontend both depend on
it: /params, /result -> {columns, rows, total, page, shown}, /result-export (CSV),
/result-export-xlsx, /saved-col-values. `_xl_col` and `_cleanup_bg` are imported from
_plan_routes rather than copied.
"""
import csv
import io
import logging
import tempfile
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.state_ssn_model import (compute_state, validate_all, OUTPUT_COLS,
                                          SSN_ORDER)
from ._plan_routes import _xl_col, _cleanup_bg          # shared, not re-implemented
from .state_ssn_model_import import (MODEL_TABLE, REF_TABLE, MODEL_COLS, HIER_COLS,
                                     REF_MEASURES)

logger = logging.getLogger(__name__)
router = APIRouter()

EXPORT_NAME = 'state_ssn_model'

# ── The grid, in workbook order, LABELLED EXACTLY AS THE WORKBOOK LABELS IT ────
# A planner reads this grid with the .xlsb open beside it. "STATE-SSN AUTO CONT%"
# with the hyphen and the % is the string they search for; a tidied "State Season
# Auto Contribution %" costs them that check, so the labels below are the sheet's
# own, punctuation and all — including FINAL MODEL FIX CONT%, which is an absolute
# fix rather than a percentage (see db-scripts/315).
GRID_COLS = ([('STATE', 'STATE'), ('SSN', 'SSN'), ('COMB_KEY', 'STATE-SSN')]
             + [(n, n.replace('_', ' ')) for _c, n in HIER_COLS]
             + [(n, lbl) for _c, n, lbl in MODEL_COLS])
GRID_BY_DB = {n: lbl for n, lbl in GRID_COLS}

# Columns a planner may filter on. Numeric model columns are excluded deliberately:
# an exact-match filter on a 10-decimal contribution is never what anyone wants.
FILTER_COLS = {'STATE', 'SSN', 'MAJ_CAT', 'SEG', 'DIV', 'REV_DIV', 'REF_SRC'}

# The ONE editable column. Everything else is either an upstream input (imported) or
# derived by the engine, and letting the UI post it would put the grid out of step
# with its own formulas with no way to tell which value was right.
EDITABLE_COLS = {'MANUAL_W_CONT_PCT'}

# Inputs the engine needs to recompute a state, plus the key.
_ENGINE_READ_COLS = ['STATE', 'SSN', 'NAT_DIV_MODEL', 'STATE_SSN_AUTO_FIX',
                     'MANUAL_W_CONT_PCT', 'BGT_AUTO_INT_FIX', 'FINAL_MODEL_FIX_CONT_PCT']


class PeriodReq(BaseModel):
    period: str


class ResultReq(BaseModel):
    period: str
    page: int = 1
    limit: int = 500
    sort_col: Optional[str] = None
    sort_dir: Optional[str] = 'asc'
    col_filters: Optional[dict] = None
    view: Optional[str] = 'model'          # 'model' | 'ref'
    ref_slot: Optional[int] = None         # view='ref': 1..4, or None for all slots


class ExportReq(BaseModel):
    period: str
    col_filters: Optional[dict] = None
    view: Optional[str] = 'model'
    ref_slot: Optional[int] = None


class ColValuesReq(BaseModel):
    period: str
    col: str
    # Which grid the filter belongs to. It matters: REF_SRC exists only on the
    # reference table, and MAJ_CAT has 927 values there against 633 here, so
    # answering from the wrong table offers a planner values that filter to
    # nothing.
    view: str = 'model' 


class Edit(BaseModel):
    state: str
    ssn: str
    MANUAL_W_CONT_PCT: float


class SaveReq(BaseModel):
    period: str
    edits: List[Edit] = []
    saved_by: Optional[str] = None


def _q(v):
    return "'" + str(v).replace("'", "''") + "'"


def _period(v):
    p = ' '.join(str(v or '').split()).strip().upper()[:30]
    if not p:
        raise HTTPException(400, 'period is required')
    return p


def _where(period, col_filters):
    """WHERE for the grid. Filters are exact-match value LISTS (the shape OutputGridPro
    posts) on STATE / SSN only; anything else is ignored rather than injected."""
    w = f"WHERE A.PERIOD = {_q(period)}"
    for k, vals in (col_filters or {}).items():
        col = str(k).strip().upper()
        if col not in FILTER_COLS:
            continue
        vs = [v for v in (vals if isinstance(vals, (list, tuple)) else [vals])
              if str(v).strip() != '']
        if vs:
            w += f" AND A.[{col}] IN ({','.join(_q(v) for v in vs)})"
    return w


def _order_by(sort_col, sort_dir):
    """Season order is the workbook's (A, OC, PW, S, SSNL, W), not alphabetical — a
    planner comparing the grid to the sheet must see the same six rows in the same
    order under each state."""
    ssn_case = 'CASE A.SSN ' + ' '.join(
        f'WHEN {_q(s)} THEN {i}' for i, s in enumerate(SSN_ORDER)) + f' ELSE {len(SSN_ORDER)} END'
    default = f'A.STATE, {ssn_case}'
    sc = str(sort_col or '').strip().upper()
    if sc in GRID_BY_DB:
        d = 'DESC' if str(sort_dir or 'asc').lower() == 'desc' else 'ASC'
        return f'A.[{sc}] {d}, {default}'
    return default


def _model_sql(period, col_filters, order_by):
    cols = ', '.join(f'A.[{n}] AS [{lbl}]' for n, lbl in GRID_COLS)
    return (f"SELECT {cols} FROM dbo.{MODEL_TABLE} A WITH (NOLOCK) "
            f"{_where(period, col_filters)} ORDER BY {order_by}")


# The reference grid's key columns. MAJ_CAT and the hierarchy sit right after SSN
# because the blocks are no longer one row per (STATE, SSN): the Snowflake-sourced
# rows (REF_SRC='SF') are per (STATE, MAJ_CAT), so ASSAM / A / REF-2 alone is 378
# rows. Without MAJ_CAT on screen every one of them reads as a duplicate of the
# others. REF_SRC is shown for the same reason — it is what distinguishes the one
# workbook row (which carries FIX / DISP AREA / the stock measures) from the
# Snowflake rows (which carry sales and margin per category).
REF_HEAD = [('STATE', 'STATE'), ('SSN', 'SSN'), ('MAJ_CAT', 'MAJ CAT'),
            ('SEG', 'SEG'), ('DIV', 'DIV'), ('REV_DIV', 'REV DIV'),
            ('REF_SRC', 'SOURCE'), ('REF_SLOT', 'REF SLOT'),
            ('REF_LABEL', 'REF BLOCK'), ('REF_KIND', 'REF KIND'),
            ('REF_PERIOD', 'REF PERIOD')]


def _ref_sql(period, col_filters, ref_slot, order_by):
    cols = ', '.join([f'A.[{n}] AS [{lbl}]' for n, lbl in REF_HEAD]
                     + [f'A.[{n}] AS [{lbl}]' for n, lbl in REF_MEASURES])
    w = _where(period, col_filters)
    if ref_slot:
        w += f' AND A.REF_SLOT = {int(ref_slot)}'
    # MAJ_CAT last in the sort, so the workbook row (MAJ_CAT NULL) sorts to the
    # top of its state-season and the maj-cat rows follow alphabetically under it.
    return (f"SELECT {cols} FROM dbo.{REF_TABLE} A WITH (NOLOCK) {w} "
            f"ORDER BY A.REF_SLOT, {order_by}, A.MAJ_CAT")


def _sql_for(req, order_by=None):
    period = _period(req.period)
    ob = order_by or _order_by(getattr(req, 'sort_col', None), getattr(req, 'sort_dir', None))
    if (req.view or 'model').lower() == 'ref':
        return period, _ref_sql(period, req.col_filters, req.ref_slot, ob)
    return period, _model_sql(period, req.col_filters, ob)


@router.get('/params')
def params():
    """Everything the page's pickers need, in one call — mirrors the factory's /params."""
    conn = get_connection(); cur = conn.cursor()
    out = {'periods': [], 'states': [], 'ssns': list(SSN_ORDER), 'refBlocks': [],
           'columns': [{'key': lbl, 'db': n} for n, lbl in GRID_COLS],
           'editable': sorted(GRID_BY_DB[c] for c in EDITABLE_COLS if c in GRID_BY_DB)}
    try:
        cur.execute(f"""SELECT PERIOD, COUNT(*) AS n, COUNT(DISTINCT STATE) AS states,
                               MAX(CREATED_AT) AS loaded_at
                        FROM dbo.{MODEL_TABLE} GROUP BY PERIOD ORDER BY PERIOD""")
        out['periods'] = [{'period': r[0], 'rows': r[1], 'states': r[2],
                           'loadedAt': str(r[3]) if r[3] else None} for r in cur.fetchall()]
        cur.execute(f"SELECT DISTINCT STATE FROM dbo.{MODEL_TABLE} ORDER BY STATE")
        out['states'] = [r[0] for r in cur.fetchall()]
        cur.execute(f"""SELECT DISTINCT REF_SLOT, REF_LABEL, REF_KIND, REF_PERIOD
                        FROM dbo.{REF_TABLE} ORDER BY REF_SLOT""")
        out['refBlocks'] = [{'slot': r[0], 'label': r[1], 'kind': r[2], 'period': r[3]}
                            for r in cur.fetchall()]
    except Exception as e:
        # A missing table must not blank the page — say so in the payload instead.
        logger.warning('[state-ssn-model] params: %s', e)
        out['error'] = (f'{type(e).__name__}: {e}. Run db-scripts/315_state_ssn_model.sql '
                        'and 316_state_ssn_model_ref.sql, then import a workbook.')
    cur.close(); conn.close()
    return out


@router.post('/result')
def result(req: ResultReq):
    page = max(1, int(req.page or 1))
    limit = max(1, min(int(req.limit or 500), 5000))
    period, base = _sql_for(req)
    sql = f"{base} OFFSET {(page - 1) * limit} ROWS FETCH NEXT {limit} ROWS ONLY"
    tbl = REF_TABLE if (req.view or 'model').lower() == 'ref' else MODEL_TABLE
    conn = get_connection(); cur = conn.cursor()
    try:
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        cnt_w = _where(period, req.col_filters)
        if tbl == REF_TABLE and req.ref_slot:
            cnt_w += f' AND A.REF_SLOT = {int(req.ref_slot)}'
        total = cur.execute(f"SELECT COUNT(*) FROM dbo.{tbl} A WITH (NOLOCK) {cnt_w}").fetchone()[0]
    finally:
        conn.close()
    # Decimal -> float: the grid is JSON and NUMERIC(18,10) comes back as Decimal,
    # which json cannot encode.
    rows = [[float(v) if hasattr(v, 'as_tuple') else v for v in r] for r in rows]
    return {'columns': cols, 'rows': rows, 'total': total, 'page': page, 'shown': len(rows)}


@router.post('/saved-col-values')
def col_values(req: ColValuesReq):
    """Distinct values for one filterable column — feeds the grid's column filter."""
    period = _period(req.period)
    col = str(req.col or '').strip().upper()
    # Accept either the DB name or the verbatim Excel label the grid shows.
    if col not in FILTER_COLS:
        col = next((n for n, lbl in GRID_COLS if lbl.upper() == col and n in FILTER_COLS), '')
    if col not in FILTER_COLS:
        raise HTTPException(400, f'Column {req.col!r} is not filterable. '
                                 f'Filterable: {", ".join(sorted(FILTER_COLS))}.')
    is_ref = (req.view or 'model').lower() == 'ref'
    table = REF_TABLE if is_ref else MODEL_TABLE
    if not is_ref and col == 'REF_SRC':
        raise HTTPException(400, "REF_SRC exists only on the reference blocks; "
                                 "pass view='ref'.")
    conn = get_connection(); cur = conn.cursor()
    try:
        cur.execute(f"SELECT DISTINCT A.[{col}] FROM dbo.{table} A WITH (NOLOCK) "
                    f"WHERE A.PERIOD = {_q(period)} AND A.[{col}] IS NOT NULL ORDER BY 1")
        return {'col': col, 'view': 'ref' if is_ref else 'model',
                'values': [r[0] for r in cur.fetchall()]}
    finally:
        conn.close()


@router.post('/summary')
def summary(req: PeriodReq):
    """Per-state totals — the page's validation panel.

    `finalModelFixVariance` is EXPECTED to be non-zero and is surfaced as information,
    never as a failure: FINAL MODEL FIX CONT% is a hand-vetted absolute fix quantised to
    1/16 and is deliberately not renormalised onto the 500 budget. Every other total
    here should reconcile."""
    period = _period(req.period)
    conn = get_connection(); cur = conn.cursor()
    try:
        cur.execute(f"""
            SELECT STATE, COUNT(*),
                   SUM(STATE_SSN_AUTO_CONT_PCT), SUM(FINAL_REV_STATE_SSN_CONT_PCT),
                   SUM(STATE_SSN_FIX), SUM(BGT_AUTO_FINAL_FIX), SUM(FINAL_MODEL_FIX_CONT_PCT),
                   MAX(NAT_DIV_MODEL)
            FROM dbo.{MODEL_TABLE} WITH (NOLOCK) WHERE PERIOD = {_q(period)}
            GROUP BY STATE ORDER BY STATE""")
        fl = lambda v: float(v) if v is not None else None
        states = []
        for r in cur.fetchall():
            budget = fl(r[7]) or 0.0
            fmf = fl(r[6]) or 0.0
            states.append({
                'state': r[0], 'rows': r[1], 'budget': budget,
                'sumAutoContPct': fl(r[2]), 'sumFinalContPct': fl(r[3]),
                'sumStateSsnFix': fl(r[4]), 'sumBgtAutoFinalFix': fl(r[5]),
                'sumFinalModelFix': fmf, 'finalModelFixVariance': fmf - budget})
        grand = sum(s['sumFinalModelFix'] for s in states)
        budget_total = sum(s['budget'] for s in states)
        return {'period': period, 'states': states, 'stateCount': len(states),
                'finalModelFixGrandTotal': grand, 'budgetGrandTotal': budget_total,
                'finalModelFixGrandVariance': grand - budget_total,
                'note': ('FINAL MODEL FIX CONT% is an absolute hand-vetted fix quantised to '
                         '1/16, not a percentage, and is intentionally not renormalised — a '
                         'per-state and grand-total variance against the budget is expected.')}
    finally:
        conn.close()


def _load_states(cur, period, states=None):
    """The engine inputs for whole states, keyed by state. Always loads a state's FULL
    six rows even when only one was edited: every output column is a share of the
    state's own total, so recomputing a single row in isolation is meaningless."""
    w = f"WHERE PERIOD = {_q(period)}"
    if states:
        w += f" AND STATE IN ({','.join(_q(s) for s in states)})"
    cur.execute(f"SELECT {', '.join(_ENGINE_READ_COLS)} FROM dbo.{MODEL_TABLE} "
                f"WITH (NOLOCK) {w}")
    cols = [c[0] for c in cur.description]
    out = {}
    for r in cur.fetchall():
        d = {c: (float(v) if hasattr(v, 'as_tuple') else v) for c, v in zip(cols, r)}
        out.setdefault(d['STATE'], []).append(d)
    return out


def _write_back(cur, period, rows, saved_by):
    """Persist the engine's seven derived columns (plus the edited override)."""
    sets = ', '.join(f'[{c}] = ?' for c in ['MANUAL_W_CONT_PCT'] + OUTPUT_COLS)
    sql = (f"UPDATE dbo.{MODEL_TABLE} SET {sets}, UPDATED_BY = ?, UPDATED_AT = GETDATE() "
           f"WHERE PERIOD = ? AND STATE = ? AND SSN = ?")
    recs = [tuple([r.get('MANUAL_W_CONT_PCT')] + [r.get(c) for c in OUTPUT_COLS]
                  + [saved_by, period, r['STATE'], r['SSN']]) for r in rows]
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    cur.executemany(sql, recs)
    return len(recs)


def _recompute(period, states, edits, saved_by):
    """Apply `edits`, re-run the engine over each affected state, write back, validate.
    Returns the structured summary the UI renders. One transaction: a state either gets
    a complete consistent set of six recomputed rows or none."""
    conn = get_connection(); cur = conn.cursor()
    try:
        by_state = _load_states(cur, period, states)
        if not by_state:
            raise HTTPException(404, f'No rows for period {period}'
                                     + (f' and state(s) {", ".join(states)}' if states else '')
                                     + '. Import the workbook first.')
        for e in edits:
            st = ' '.join(str(e.state).split()).strip().upper()
            ssn = ' '.join(str(e.ssn).split()).strip().upper()
            row = next((r for r in by_state.get(st, []) if str(r['SSN']).upper() == ssn), None)
            if row is None:
                raise HTTPException(422, f'No {st} / {ssn} row in period {period}. '
                                         'Nothing was changed.')
            row['MANUAL_W_CONT_PCT'] = float(e.MANUAL_W_CONT_PCT)

        # Reject an override set that cannot produce a valid split BEFORE writing:
        # a state whose overrides total >= 1 leaves nothing (or less than nothing) for
        # its remaining seasons, and would silently emit negative contributions.
        for st, rows in by_state.items():
            tot = sum(float(r.get('MANUAL_W_CONT_PCT') or 0) for r in rows)
            if tot >= 1.0 or tot < 0.0:
                raise HTTPException(422, (
                    f'{st}: MANUAL W CONT% totals {tot:g} across the state. It must be at '
                    'least 0 and less than 1 — the remaining seasons share what is left of '
                    'the 100%. Nothing was changed.'))

        computed = []
        for st in sorted(by_state):
            computed.extend(compute_state(by_state[st]))
        n = _write_back(cur, period, computed, saved_by or 'system')
        conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        conn.close()

    findings = validate_all(computed)
    errors = [f for f in findings if f['level'] == 'error']
    warnings = [f for f in findings if f['level'] == 'warn']
    logger.info('[state-ssn-model] %s recomputed %d row(s) over %d state(s) by %s',
                period, n, len(by_state), saved_by or 'system')
    return {'ok': not errors, 'period': period, 'states': sorted(by_state),
            'rows': n, 'validation': {'ok': not errors, 'error_count': len(errors),
                                      'warning_count': len(warnings),
                                      'errors': errors[:200], 'warnings': warnings[:200]}}


@router.post('/save')
def save(req: SaveReq):
    """Apply MANUAL W CONT% edits and re-run the model over the states they touch.

    Only the states carrying an edit are recomputed — each state's 500 budget is its
    own and no column is shared across states, so touching one cannot move another."""
    period = _period(req.period)
    for e in req.edits:
        # Defence in depth against a UI that starts posting derived columns.
        extra = set(e.model_dump().keys()) - {'state', 'ssn'} - EDITABLE_COLS
        if extra:
            raise HTTPException(422, f'Only {", ".join(sorted(EDITABLE_COLS))} is editable; '
                                     f'got {", ".join(sorted(extra))}. Nothing was changed.')
    states = sorted({' '.join(str(e.state).split()).strip().upper() for e in req.edits})
    if not states:
        raise HTTPException(400, 'No edits supplied.')
    return _recompute(period, states, req.edits, req.saved_by)


@router.post('/recompute')
def recompute(req: PeriodReq):
    """Re-run the model over the WHOLE period from its stored inputs, changing no
    override. Use after a schema fix or an engine change to prove the stored derived
    columns still agree with the formulas."""
    return _recompute(_period(req.period), None, [], 'recompute')


def _stream_csv(sql):
    def _gen():
        conn = get_connection(); cur = conn.cursor()
        try:
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    w.writerow(['' if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()
    return _gen


@router.post('/result-export')
def result_export(req: ExportReq):
    period, sql = _sql_for(req, order_by=_order_by(None, None))
    fn = f'{EXPORT_NAME}_{req.view or "model"}_{period}.csv'
    return StreamingResponse(_stream_csv(sql)(), media_type='text/csv',
                             headers={'Content-Disposition': f'attachment; filename="{fn}"'})


@router.post('/result-export-xlsx')
def result_export_xlsx(req: ExportReq):
    from openpyxl import Workbook
    period, sql = _sql_for(req, order_by=_order_by(None, None))
    tmp = tempfile.NamedTemporaryFile(prefix=f'{EXPORT_NAME}_', suffix='.xlsx', delete=False)
    tmp.close()
    conn = get_connection(); cur = conn.cursor()
    try:
        cur.execute(sql)
        cols = [c[0] for c in cur.description]
        wb = Workbook(write_only=True)
        ws = wb.create_sheet('STATE-SSN MODEL')
        ws.append(cols)
        while True:
            batch = cur.fetchmany(4000)
            if not batch:
                break
            for r in batch:
                ws.append(['' if v is None else (float(v) if hasattr(v, 'as_tuple') else v)
                           for v in r])
        ws.freeze_panes = 'A2'
        ws.auto_filter.ref = f'A1:{_xl_col(len(cols))}1'
        wb.save(tmp.name)
    finally:
        conn.close()
    fn = f'{EXPORT_NAME}_{req.view or "model"}_{period}.xlsx'
    return FileResponse(tmp.name, filename=fn,
                        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        background=_cleanup_bg(tmp.name))
