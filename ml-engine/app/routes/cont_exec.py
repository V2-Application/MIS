"""Contribution Execution — combine Sale (BGT), Display (weekly) and sub-dimension Contribution.

Select FY + Week + a sub-dimension; produces one row per Store x Maj-Cat x dimension-value:
  - SALE_Q / SALE_V        from SALE_BGT_DATA for the MONTH the week falls in
  - DISP_Q / DISP_V        from WEEK_WISE_DISP_Q_WIDE / _V_WIDE, the selected WK_<n> column
  - CONTRI                 the sub-dimension's contribution % for that month, from MASTER_HIER_*_CONT
  - SALE_CONTRI_Q/V        = SALE_* x CONTRI   (the dimension-value's allocated sale)
  - DISP_CONTRI_Q/V        = DISP_* x CONTRI   (the dimension-value's allocated display)

Week -> month uses the majority-of-days rule (STORE_WEEK_MASTER grouped by BGT_MNTH_DT month;
the month owning the most days of the week wins) — the same fiscal-week->month convention the
sale budget uses. Contribution month columns are 'MMM-YYYY' (e.g. [OCT-2026]); the display
column is 'WK_<n>'. Both are resolved dynamically per request.
"""
import datetime
import threading
import time
import uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..db import get_connection

router = APIRouter()

RESULT_TABLE = 'CONT_EXEC_RESULT'
_jobs = {}
_JOB_TTL = 3600

MONTHS3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

# dim code -> (contribution tables to UNION, dim-value column). Multi-sheet dims union their
# per-sheet tables (same schema); a store's maj-cats live across the gender-split sheets.
DIM_TABLES = {
    'FIT':        (['MASTER_HIER_FIT_CONT'], 'FIT'),
    'SZ':         (['MASTER_HIER_SZ_KIDS_CONT', 'MASTER_HIER_SZ_MENS_LADIES_GM_CONT'], 'SZ'),
    'CLR':        (['MASTER_HIER_CLR_CONT'], 'CLR'),
    'SEG':        (['MASTER_HIER_SEG_CONT'], 'SEG'),
    'VND':        (['MASTER_HIER_VND_KIDS_CONT', 'MASTER_HIER_VND_LADIES_GM_CONT', 'MASTER_HIER_VND_MENS_CONT'], 'M_VND_CD'),
    'FABRIC2':    (['MASTER_HIER_FABRIC2_MENS_LADIES_GM_CONT', 'MASTER_HIER_FABRIC2_KIDS_CONT'], 'FABRIC_2'),
    'FAB_MVGR_1': (['MASTER_HIER_FAB_MVGR_1_CONT'], 'FAB_MAIN_MVGR_1'),
    'FAB_MVGR_2': (['MASTER_HIER_FAB_MVGR_2_CONT'], 'FAB_MAIN_MVGR_2'),
}
DIM_LABELS = {
    'FIT': 'FIT', 'SZ': 'Size (SZ)', 'CLR': 'Colour (CLR)', 'SEG': 'Segment (SEG)',
    'VND': 'Vendor (M_VND_CD)', 'FABRIC2': 'Fabric-2', 'FAB_MVGR_1': 'Fabric MVGR-1', 'FAB_MVGR_2': 'Fabric MVGR-2',
}

OUT_COLS = ['ST_CD', 'MAJ_CAT', 'DIM_VAL', 'SALE_Q', 'SALE_V', 'DISP_Q', 'DISP_V',
            'CONTRI', 'SALE_CONTRI_Q', 'SALE_CONTRI_V', 'DISP_CONTRI_Q', 'DISP_CONTRI_V']


def _table_cols(cur, table):
    cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=?", table)
    return {r[0].upper() for r in cur.fetchall()}


def _week_num(week):
    s = str(week).strip().upper().replace('WK-', '').replace('WK_', '').replace('WK', '')
    return int(s)


def _majority_month(st_dt, end_dt):
    """Month owning the most days of the [st_dt, end_dt] week span -> (year, month)."""
    counts = {}
    d = st_dt
    while d <= end_dt:
        counts[(d.year, d.month)] = counts.get((d.year, d.month), 0) + 1
        d += datetime.timedelta(days=1)
    return max(counts.items(), key=lambda kv: kv[1])[0]


def _resolve_month(cur, fy, week):
    """Majority-of-days month for (FY, FY_WEEK) -> (year, month) or None.

    Primary: STORE_WEEK_MASTER (per-store BGT_MNTH_DT, the official month tagging).
    Fallback (FYs it doesn't cover, e.g. 2027-28): the master week calendar
    TRF_WEEK_CALENDAR — use the nearest available FY_YEAR's week dates and shift the
    result by the year difference (fiscal week N sits in the same month each year).
    """
    wk = week if str(week).upper().startswith('WK') else f'WK-{_week_num(week)}'
    cur.execute("""
        SELECT TOP 1 YEAR(BGT_MNTH_DT) y, MONTH(BGT_MNTH_DT) m
        FROM dbo.STORE_WEEK_MASTER WHERE FY=? AND FY_WEEK=?
        GROUP BY YEAR(BGT_MNTH_DT), MONTH(BGT_MNTH_DT)
        ORDER BY COUNT(*) DESC""", fy, wk)
    r = cur.fetchone()
    if r:
        return int(r[0]), int(r[1])

    # Fallback: TRF_WEEK_CALENDAR (FY_YEAR = first year of the FY string, e.g. '2027-28' -> 2027).
    try:
        target_year = int(str(fy).split('-')[0])
    except Exception:
        return None
    wk_n = _week_num(week)
    cur.execute("SELECT MIN(FY_YEAR), MAX(FY_YEAR) FROM dbo.TRF_WEEK_CALENDAR")
    rng = cur.fetchone()
    if not rng or rng[0] is None:
        return None
    lo, hi = int(rng[0]), int(rng[1])
    use_year = min(max(target_year, lo), hi)          # clamp to available calendar
    cur.execute("SELECT WK_ST_DT, WK_END_DT FROM dbo.TRF_WEEK_CALENDAR WHERE FY_YEAR=? AND FY_WEEK=?",
                use_year, wk_n)
    row = cur.fetchone()
    if not row or row[0] is None:
        return None
    y, m = _majority_month(row[0], row[1])
    return y + (target_year - use_year), m            # shift year for out-of-range FYs


@router.get('/options')
def options():
    cn = get_connection(); cur = cn.cursor()
    try:
        fys = []
        try:
            cur.execute('SELECT DISTINCT FY FROM dbo.WEEK_WISE_DISP_Q_WIDE ORDER BY FY')
            fys = [r[0] for r in cur.fetchall()]
        except Exception:
            pass
        if not fys:
            cur.execute('SELECT DISTINCT FY FROM dbo.STORE_WEEK_MASTER ORDER BY FY')
            fys = [r[0] for r in cur.fetchall()]
        dims = [{'value': k, 'label': DIM_LABELS[k]} for k in DIM_TABLES]
        return {'fys': fys, 'weeks': list(range(1, 54)), 'dims': dims}
    finally:
        cn.close()


@router.get('/run')
def run(fy: str, week: str, dim: str, page: int = 1, limit: int = 100, search: str = ''):
    if dim not in DIM_TABLES:
        raise HTTPException(status_code=400, detail=f'Unknown dim: {dim}')
    tables, dim_col = DIM_TABLES[dim]
    try:
        wk_n = _week_num(week)
    except Exception:
        raise HTTPException(status_code=400, detail=f'Bad week: {week}')
    wk_col = f'WK_{wk_n}'

    cn = get_connection(); cur = cn.cursor()
    try:
        ym = _resolve_month(cur, fy, week)
        if not ym:
            raise HTTPException(status_code=400, detail=f'No calendar month found for {fy} {week}')
        y, m = ym
        month_date = datetime.date(y, m, 1)
        month_col = f'{MONTHS3[m - 1]}-{y}'

        # display columns present?
        dq_cols = _table_cols(cur, 'WEEK_WISE_DISP_Q_WIDE')
        dv_cols = _table_cols(cur, 'WEEK_WISE_DISP_V_WIDE')
        has_dq = wk_col.upper() in dq_cols
        has_dv = wk_col.upper() in dv_cols

        # contribution tables that actually have this month column
        parts = []
        for t in tables:
            cols = _table_cols(cur, t)
            if not cols:
                continue
            if month_col.upper() not in cols:
                continue
            parts.append(f"SELECT ST_CD, MAJ_CAT_CD, [{dim_col}] AS DIM_VAL, [{month_col}] AS CONTRI "
                         f"FROM dbo.[{t}] WHERE [{month_col}] IS NOT NULL")
        if not parts:
            return {'rows': [], 'total': 0, 'columns': OUT_COLS,
                    'resolved': {'month': month_col, 'month_date': month_date.isoformat(),
                                 'week_col': wk_col, 'fy': fy, 'dim': dim},
                    'note': f'No contribution data for month {month_col} in {dim} table(s).'}
        union = ' UNION ALL '.join(parts)

        dqsel = f'dq.[{wk_col}]' if has_dq else 'CAST(NULL AS DECIMAL(18,6))'
        dvsel = f'dv.[{wk_col}]' if has_dv else 'CAST(NULL AS DECIMAL(18,6))'
        dqjoin = ('LEFT JOIN dbo.WEEK_WISE_DISP_Q_WIDE dq ON dq.ST_CD=H.ST_CD AND dq.MAJ_CAT=H.MAJ_CAT_CD AND dq.FY=?'
                  if has_dq else '')
        dvjoin = ('LEFT JOIN dbo.WEEK_WISE_DISP_V_WIDE dv ON dv.ST_CD=H.ST_CD AND dv.MAJ_CAT=H.MAJ_CAT_CD AND dv.FY=?'
                  if has_dv else '')

        where, wparams = '', []
        if search and search.strip():
            like = f'%{search.strip()}%'
            where = 'WHERE (H.ST_CD LIKE ? OR H.MAJ_CAT_CD LIKE ? OR H.DIM_VAL LIKE ?)'
            wparams = [like, like, like]

        base = f"""
FROM ( {union} ) H
LEFT JOIN dbo.SALE_BGT_DATA s ON s.ST_CD=H.ST_CD AND s.MAJ_CAT=H.MAJ_CAT_CD AND s.MONTH_DATE=?
{dqjoin}
{dvjoin}
{where}"""
        # param order must match the ? placeholders in `base`: union(none) -> s.MONTH_DATE -> dq.FY -> dv.FY -> search
        base_params = [month_date]
        if has_dq:
            base_params.append(fy)
        if has_dv:
            base_params.append(fy)
        base_params += wparams

        total = cur.execute(f'SELECT COUNT(*) {base}', base_params).fetchone()[0]

        page = max(1, int(page)); limit = min(5000, max(1, int(limit)))
        sel = f"""
SELECT H.ST_CD, H.MAJ_CAT_CD AS MAJ_CAT, H.DIM_VAL,
       s.SALE_Q, s.SALE_V,
       {dqsel} AS DISP_Q, {dvsel} AS DISP_V,
       H.CONTRI,
       s.SALE_Q * H.CONTRI AS SALE_CONTRI_Q,
       s.SALE_V * H.CONTRI AS SALE_CONTRI_V,
       {dqsel} * H.CONTRI AS DISP_CONTRI_Q,
       {dvsel} * H.CONTRI AS DISP_CONTRI_V
{base}
ORDER BY H.ST_CD, H.MAJ_CAT_CD, H.DIM_VAL
OFFSET {(page - 1) * limit} ROWS FETCH NEXT {limit} ROWS ONLY"""
        rows = cur.execute(sel, base_params).fetchall()
        out = []
        for r in rows:
            out.append({OUT_COLS[i]: (float(v) if isinstance(v, (int, float)) else v) for i, v in enumerate(r)})
        return {'rows': out, 'total': int(total), 'columns': OUT_COLS,
                'resolved': {'month': month_col, 'month_date': month_date.isoformat(),
                             'week_col': wk_col, 'fy': fy, 'dim': dim,
                             'display_present': has_dq or has_dv}}
    finally:
        cn.close()


# ═══════════════════════════════════════════════════════════════════════════════
# Run-All — background compute of many (week x dimension) combos into CONT_EXEC_RESULT
# ═══════════════════════════════════════════════════════════════════════════════

RESULT_COLS = ['FY', 'WEEK', 'MONTH_YEAR', 'DIMENSION', 'ST_CD', 'MAJ_CAT', 'DIM_VAL',
               'SALE_Q', 'SALE_V', 'DISP_Q', 'DISP_V', 'CONTRI',
               'SALE_CONTRI_Q', 'SALE_CONTRI_V', 'DISP_CONTRI_Q', 'DISP_CONTRI_V']


class RunAllReq(BaseModel):
    fy: str
    weeks: list = []      # empty => all 1..53
    dims: list = []       # empty => all dimensions


def _ensure_result_table(cur, cn):
    cur.execute(f"""
IF OBJECT_ID('dbo.{RESULT_TABLE}','U') IS NULL
BEGIN
  CREATE TABLE dbo.{RESULT_TABLE} (
    FY NVARCHAR(10) NOT NULL, WEEK INT NOT NULL, MONTH_YEAR NVARCHAR(10) NULL,
    DIMENSION NVARCHAR(20) NOT NULL,
    ST_CD NVARCHAR(20) NOT NULL, MAJ_CAT NVARCHAR(100) NOT NULL, DIM_VAL NVARCHAR(150) NULL,
    SALE_Q DECIMAL(18,6) NULL, SALE_V DECIMAL(18,6) NULL,
    DISP_Q DECIMAL(18,6) NULL, DISP_V DECIMAL(18,6) NULL,
    CONTRI DECIMAL(18,10) NULL,
    SALE_CONTRI_Q DECIMAL(18,6) NULL, SALE_CONTRI_V DECIMAL(18,6) NULL,
    DISP_CONTRI_Q DECIMAL(18,6) NULL, DISP_CONTRI_V DECIMAL(18,6) NULL,
    CREATED_AT DATETIME DEFAULT GETDATE()
  );
  CREATE INDEX IX_{RESULT_TABLE}_SEL ON dbo.{RESULT_TABLE} (FY, WEEK, DIMENSION);
  CREATE INDEX IX_{RESULT_TABLE}_KEY ON dbo.{RESULT_TABLE} (ST_CD, MAJ_CAT);
END""")
    cn.commit()


def _combo_insert(cur, cn, fy, week, dim):
    """INSERT one (fy, week, dim) combo into CONT_EXEC_RESULT. Returns rows inserted (0 if skipped)."""
    tables, dim_col = DIM_TABLES[dim]
    wk_n = _week_num(week)
    wk_col = f'WK_{wk_n}'
    ym = _resolve_month(cur, fy, week)
    if not ym:
        return 0
    y, m = ym
    month_date = datetime.date(y, m, 1)
    month_col = f'{MONTHS3[m - 1]}-{y}'

    dq_cols = _table_cols(cur, 'WEEK_WISE_DISP_Q_WIDE')
    dv_cols = _table_cols(cur, 'WEEK_WISE_DISP_V_WIDE')
    has_dq = wk_col.upper() in dq_cols
    has_dv = wk_col.upper() in dv_cols

    parts = []
    for t in tables:
        cols = _table_cols(cur, t)
        if cols and month_col.upper() in cols:
            parts.append(f"SELECT ST_CD, MAJ_CAT_CD, [{dim_col}] AS DIM_VAL, [{month_col}] AS CONTRI "
                         f"FROM dbo.[{t}] WHERE [{month_col}] IS NOT NULL")
    if not parts:
        return 0
    union = ' UNION ALL '.join(parts)

    dqsel = f'dq.[{wk_col}]' if has_dq else 'CAST(NULL AS DECIMAL(18,6))'
    dvsel = f'dv.[{wk_col}]' if has_dv else 'CAST(NULL AS DECIMAL(18,6))'
    dqjoin = ('LEFT JOIN dbo.WEEK_WISE_DISP_Q_WIDE dq ON dq.ST_CD=H.ST_CD AND dq.MAJ_CAT=H.MAJ_CAT_CD AND dq.FY=?'
              if has_dq else '')
    dvjoin = ('LEFT JOIN dbo.WEEK_WISE_DISP_V_WIDE dv ON dv.ST_CD=H.ST_CD AND dv.MAJ_CAT=H.MAJ_CAT_CD AND dv.FY=?'
              if has_dv else '')

    sql = f"""
INSERT INTO dbo.{RESULT_TABLE}
  (FY, WEEK, MONTH_YEAR, DIMENSION, ST_CD, MAJ_CAT, DIM_VAL,
   SALE_Q, SALE_V, DISP_Q, DISP_V, CONTRI, SALE_CONTRI_Q, SALE_CONTRI_V, DISP_CONTRI_Q, DISP_CONTRI_V)
SELECT ?, ?, ?, ?, H.ST_CD, H.MAJ_CAT_CD, H.DIM_VAL,
       s.SALE_Q, s.SALE_V, {dqsel}, {dvsel}, H.CONTRI,
       s.SALE_Q * H.CONTRI, s.SALE_V * H.CONTRI, {dqsel} * H.CONTRI, {dvsel} * H.CONTRI
FROM ( {union} ) H
LEFT JOIN dbo.SALE_BGT_DATA s ON s.ST_CD=H.ST_CD AND s.MAJ_CAT=H.MAJ_CAT_CD AND s.MONTH_DATE=?
{dqjoin}
{dvjoin}
WHERE (s.SALE_Q IS NOT NULL OR s.SALE_V IS NOT NULL
       OR {dqsel} IS NOT NULL OR {dvsel} IS NOT NULL)"""
    params = [fy, wk_n, month_col, dim, month_date]
    if has_dq:
        params.append(fy)
    if has_dv:
        params.append(fy)
    cur.execute(sql, params)
    n = cur.rowcount
    cn.commit()
    return n


def _run_all(job, req: RunAllReq):
    state = {'cn': None, 'cur': None}

    def connect(retries=10):
        last = None
        for attempt in range(retries):
            try:
                cn = get_connection(); cur = cn.cursor()
                state['cn'], state['cur'] = cn, cur
                return
            except Exception as e:
                last = e; time.sleep(min(30, 3 * (attempt + 1)))
        raise last

    try:
        weeks = req.weeks or list(range(1, 54))
        dims = [d for d in (req.dims or list(DIM_TABLES)) if d in DIM_TABLES]
        combos = [(d, w) for d in dims for w in weeks]
        job['total'] = len(combos)

        connect()
        _ensure_result_table(state['cur'], state['cn'])
        state['cur'].execute(f'DELETE FROM dbo.{RESULT_TABLE} WHERE FY=?', req.fy)
        state['cn'].commit()

        job['stage'] = 'running'
        inserted = 0
        for i, (d, w) in enumerate(combos):
            for attempt in range(3):
                try:
                    inserted += _combo_insert(state['cur'], state['cn'], req.fy, w, d)
                    break
                except Exception:
                    try: state['cn'].close()
                    except Exception: pass
                    time.sleep(2 * (attempt + 1)); connect()
            job['done'] = i + 1
            job['inserted'] = inserted
            job['current'] = f'{d} WK-{w}'

        job['stage'] = 'done'; job['status'] = 'completed'
        job['result'] = {'inserted': inserted, 'combos': len(combos), 'fy': req.fy,
                         'weeks': len(weeks), 'dims': len(dims)}
    except Exception as e:
        job['status'] = 'failed'; job['error'] = str(e)
    finally:
        if state['cn'] is not None:
            try: state['cn'].close()
            except Exception: pass
        threading.Timer(_JOB_TTL, lambda: _jobs.pop(job['job_id'], None)).start()


@router.post('/run-all')
def run_all(req: RunAllReq):
    if not req.fy:
        raise HTTPException(status_code=400, detail='fy is required')
    job_id = f'contx_{uuid.uuid4().hex[:12]}'
    job = {'job_id': job_id, 'fy': req.fy, 'stage': 'queued', 'status': 'running',
           'total': 0, 'done': 0, 'inserted': 0, 'current': '', 'result': None, 'error': None}
    _jobs[job_id] = job
    threading.Thread(target=_run_all, args=(job, req), daemon=True).start()
    return {'job_id': job_id}


@router.get('/run-all/status/{job_id}')
def run_all_status(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail='Job not found')
    return job


@router.get('/result')
def result(fy: str = '', week: str = '', dim: str = '', page: int = 1, limit: int = 100, search: str = ''):
    cn = get_connection(); cur = cn.cursor()
    try:
        cur.execute(f"SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME='{RESULT_TABLE}'")
        if not cur.fetchone():
            return {'rows': [], 'total': 0, 'columns': RESULT_COLS}
        clauses, params = [], []
        if fy:
            clauses.append('FY=?'); params.append(fy)
        if week:
            clauses.append('WEEK=?'); params.append(_week_num(week))
        if dim:
            clauses.append('DIMENSION=?'); params.append(dim)
        if search and search.strip():
            like = f'%{search.strip()}%'
            clauses.append('(ST_CD LIKE ? OR MAJ_CAT LIKE ? OR DIM_VAL LIKE ?)'); params += [like, like, like]
        where = ('WHERE ' + ' AND '.join(clauses)) if clauses else ''
        page = max(1, int(page)); limit = min(5000, max(1, int(limit)))
        sel = ', '.join(f'[{c}]' for c in RESULT_COLS)
        total = cur.execute(f'SELECT COUNT(*) FROM dbo.{RESULT_TABLE} {where}', params).fetchone()[0]
        rows = cur.execute(
            f'SELECT {sel} FROM dbo.{RESULT_TABLE} {where} '
            f'ORDER BY DIMENSION, WEEK, ST_CD, MAJ_CAT, DIM_VAL '
            f'OFFSET {(page - 1) * limit} ROWS FETCH NEXT {limit} ROWS ONLY', params).fetchall()
        out = [{RESULT_COLS[i]: (float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else v)
                for i, v in enumerate(r)} for r in rows]
        return {'rows': out, 'total': int(total), 'columns': RESULT_COLS}
    finally:
        cn.close()
