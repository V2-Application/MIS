"""Contribution (month-wise) loader — ST_MAJ_CAT_<DIM>_PLAN.xlsx/.csv -> dbo.MASTER_HIER_<DIM>[_<SEGMENT>]_CONT.

One uploader, 8 sub-dimensions (FIT / SZ / CLR / SEG / VND / FABRIC2 / FAB MVGR-1 /
FAB MVGR-2) — one dropdown entry per source FILE. Each source file is WIDE: cols ST_CD,
MAJ_CAT_CD, <dim> then one column per MONTH (Apr-2025 .. ~2030, datetime headers).

SZ / VND / FABRIC2 files have MULTIPLE sheets (split by segment: KIDS / MENS_LADIES_GM /
LADIES_GM / MENS). ONE upload loads EVERY sheet, each into its own table
MASTER_HIER_<DIM>_<SEGMENT>_CONT — the same tables cont_exec.DIMS reads and
load_cont_hier.py creates. Single-sheet files load into MASTER_HIER_<DIM>_CONT.

Stored WIDE / AS-IS (horizontal): each target table is (re)created on every upload from its
own sheets' month headers — one DECIMAL column per month, named 'MMM-YYYY' (e.g. [APR-2025]) —
plus the three dimension columns. One row per source row, so a table stays ~1-2M rows (no
long-form explosion). FULL REPLACE: every table the file maps to is DROPped and recreated.

planning-service saves the upload to its uploads/ dir and POSTs the file_path here (shared
filesystem, same handoff as /bgt-data/load); this route deletes the temp file when done.
"""
import csv as _csv
import datetime
import os
import re
import threading
import time
import uuid

import openpyxl
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..db import get_connection

router = APIRouter()

_jobs = {}
_JOB_TTL = 3600
BATCH = 5000

MONTHS3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
MONTH_NO = {m: i + 1 for i, m in enumerate(MONTHS3)}

# Sub-dimension registry: code (URL/dropdown, one per source file) -> SQL column for the dim
# value. 'split': the file is multi-sheet — each sheet loads to MASTER_HIER_<DIM>_<SEG>_CONT.
DIMS = {
    'FIT':        {'dim_col': 'FIT'},
    'SZ':         {'dim_col': 'SZ',              'split': True},
    'CLR':        {'dim_col': 'CLR'},
    'SEG':        {'dim_col': 'SEG'},
    'VND':        {'dim_col': 'M_VND_CD',        'split': True},
    'FABRIC2':    {'dim_col': 'FABRIC_2',        'split': True},
    'FAB_MVGR_1': {'dim_col': 'FAB_MAIN_MVGR_1'},
    'FAB_MVGR_2': {'dim_col': 'FAB_MAIN_MVGR_2'},
}

# Known segment suffixes per split dim — whitelist for the /data grid's seg param
# (must match the source files' sheet-name tokens and cont_exec.DIMS tables).
SEGS = {
    'SZ':      ['KIDS', 'MENS_LADIES_GM'],
    'VND':     ['KIDS', 'LADIES_GM', 'MENS'],
    'FABRIC2': ['KIDS', 'MENS_LADIES_GM'],
}

SEG_TOKENS = ('KIDS', 'MENS', 'LADIES', 'GM')


def _table_name(dim, suffix=''):
    return f'MASTER_HIER_{dim}' + (f'_{suffix}' if suffix else '') + '_CONT'


def _seg_suffix(sheet):
    """Sheet name -> segment suffix, e.g. 'SZ Mens Ladies GM' -> 'MENS_LADIES_GM' (same rule as load_cont_hier.py)."""
    s = re.sub(r'[^A-Z0-9]+', ' ', str(sheet).upper())
    found = [(s.find(tok), tok) for tok in SEG_TOKENS if re.search(rf'(^|\s){tok}(\s|$)', s)]
    found.sort()
    return '_'.join(t for _, t in found)


class LoadRequest(BaseModel):
    file_path: str
    dim: str
    file_name: str = ''


def _month_key(h):
    """Header (datetime / 'YYYY-MM-DD' / 'Mon-YY' / 'Mon-YYYY' / 'YYYY-MM') -> (date, 'JUN-2026') or None."""
    if isinstance(h, (datetime.datetime, datetime.date)):
        return datetime.date(h.year, h.month, 1), f'{MONTHS3[h.month - 1]}-{h.year}'
    if h is None:
        return None
    s = str(h).strip().upper()
    if not s:
        return None
    m = re.match(r'^(\d{4})-(\d{2})-\d{2}', s)
    if m:
        y, mo = int(m.group(1)), int(m.group(2))
        return datetime.date(y, mo, 1), f'{MONTHS3[mo - 1]}-{y}'
    m = re.match(r'^([A-Z]{3})[-/ ](\d{2}|\d{4})$', s)
    if m and m.group(1) in MONTH_NO:
        y = int(m.group(2)); y = y + 2000 if y < 100 else y
        return datetime.date(y, MONTH_NO[m.group(1)], 1), f'{m.group(1)}-{y}'
    m = re.match(r'^(\d{4})-(\d{2})$', s)
    if m:
        y, mo = int(m.group(1)), int(m.group(2))
        return datetime.date(y, mo, 1), f'{MONTHS3[mo - 1]}-{y}'
    return None


def _num(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace(',', '')
    if not s or s == '-':
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _iter_sheets(path):
    """Yield (sheet_name, header_list, row_iterator) per sheet — csv: the single stream (sheet_name None)."""
    if path.lower().endswith('.csv'):
        f = open(path, newline='', encoding='utf-8-sig', errors='ignore')
        rdr = _csv.reader(f)
        header = next(rdr, [])
        yield None, header, rdr
        f.close()
        return
# Opened as a HANDLE, not by name: openpyxl validates the filename EXTENSION before
    # reading a byte, and every uploaded file reaches us as a multer temp path with NO
    # extension - so a valid .xlsx was refused as an unsupported format. See the long
    # note in nat_model_import._read_sheet.
    _fh = open(path, 'rb')
    wb = openpyxl.load_workbook(_fh, read_only=True, data_only=True)
    for sn in wb.sheetnames:
        ws = wb[sn]
        it = ws.iter_rows(values_only=True)
        header = list(next(it, []))
        yield sn, header, it
    wb.close()


def _run_load(job, req: LoadRequest):
    cfg = DIMS[req.dim]
    dim_col, split = cfg['dim_col'], cfg.get('split', False)
    state = {'cn': None, 'cur': None}

    def connect(retries=10):
        last = None
        for attempt in range(retries):
            try:
                cn = get_connection(); cur = cn.cursor(); cur.fast_executemany = True
                state['cn'], state['cur'] = cn, cur
                return
            except Exception as e:
                last = e; time.sleep(min(30, 3 * (attempt + 1)))
        raise last

    def flush(sql, rows, retries=5):
        for attempt in range(retries):
            try:
                state['cur'].executemany(sql, rows); state['cn'].commit(); return
            except Exception:
                try: state['cn'].close()
                except Exception: pass
                time.sleep(2 * (attempt + 1)); connect()
        raise RuntimeError('batch failed after retries')

    try:
        job['stage'] = 'reading'
        # Pass 1 — headers only: map each sheet to its target table, union month cols per table.
        heads = [(sn, header) for sn, header, _ in _iter_sheets(req.file_path)]
        multi = len(heads) > 1

        def target(sheet_name):
            suffix = _seg_suffix(sheet_name) if (split and multi and sheet_name) else ''
            return _table_name(req.dim, suffix)

        schemas, order = {}, []   # table -> {date: 'MMM-YYYY'}; tables in first-seen order
        for sn, header in heads:
            tbl = target(sn)
            if tbl not in schemas:
                schemas[tbl] = {}; order.append(tbl)
            for i in range(3, len(header)):
                mk = _month_key(header[i])
                if mk:
                    schemas[tbl][mk[0]] = mk[1]
        order = [t for t in order if schemas[t]]
        if not order:
            raise ValueError('No month columns detected after the 3 dimension columns')
        date_names = {}
        for t in order:
            date_names.update(schemas[t])
        job['months'] = len(date_names)

        connect()
        job['stage'] = 'preparing'
        # Recreate each target table from ITS sheets' month headers (dynamic columns).
        tinfo = {}
        for tbl in order:
            dates = sorted(schemas[tbl])
            names = [schemas[tbl][d] for d in dates]
            month_defs = ',\n  '.join(f'[{n}] DECIMAL(18,10) NULL' for n in names)
            state['cur'].execute(f"IF OBJECT_ID('dbo.[{tbl}]','U') IS NOT NULL DROP TABLE dbo.[{tbl}]")
            state['cn'].commit()
            state['cur'].execute(f"""
CREATE TABLE dbo.[{tbl}] (
  ST_CD      NVARCHAR(20)  NOT NULL,
  MAJ_CAT_CD NVARCHAR(100) NOT NULL,
  [{dim_col}] NVARCHAR(150) NULL,
  {month_defs},
  CREATED_AT DATETIME DEFAULT GETDATE()
);
CREATE INDEX IX_{tbl}_KEY ON dbo.[{tbl}] (ST_CD, MAJ_CAT_CD);""")
            state['cn'].commit()
            all_cols = ['ST_CD', 'MAJ_CAT_CD', dim_col] + names
            colnames = ','.join(f'[{c}]' for c in all_cols)
            placeholders = ','.join('?' * len(all_cols))
            tinfo[tbl] = {'pos': {d: i for i, d in enumerate(dates)}, 'n_months': len(names),
                          'ins': f"INSERT INTO dbo.[{tbl}] ({colnames}) VALUES ({placeholders})",
                          'rows': 0}

        job['stage'] = 'inserting'
        total = 0
        for sn, header, it in _iter_sheets(req.file_path):
            info = tinfo.get(target(sn))
            if info is None:
                continue
            # this sheet's month columns -> its table's column positions
            sheet_map = []
            for i in range(3, len(header)):
                mk = _month_key(header[i])
                if mk and mk[0] in info['pos']:
                    sheet_map.append((i, info['pos'][mk[0]]))
            buf = []
            for row in it:
                if not row or len(row) < 3:
                    continue
                st, maj, dimv = row[0], row[1], row[2]
                if st is None or maj is None:
                    continue
                st = str(st).strip(); maj = str(maj).strip()
                if not st or not maj:
                    continue
                vals = [None] * info['n_months']
                for ridx, pos in sheet_map:
                    vals[pos] = _num(row[ridx]) if ridx < len(row) else None
                buf.append((st[:20], maj[:100],
                            (str(dimv).strip()[:150] if dimv is not None else None), *vals))
                if len(buf) >= BATCH:
                    flush(info['ins'], buf); total += len(buf); info['rows'] += len(buf); buf.clear()
                    job['inserted'] = total
            if buf:
                flush(info['ins'], buf); total += len(buf); info['rows'] += len(buf)
        job['inserted'] = total

        final = 0
        for tbl in order:
            final += state['cur'].execute(f'SELECT COUNT(*) FROM dbo.[{tbl}]').fetchone()[0]
        all_dates = sorted(date_names)
        job['stage'] = 'done'; job['status'] = 'completed'
        job['result'] = {'inserted': total, 'table': ' + '.join(order), 'dim': req.dim,
                         'tables': [{'table': t, 'rows': tinfo[t]['rows'], 'months': tinfo[t]['n_months']}
                                    for t in order],
                         'months': len(all_dates), 'table_rows': int(final),
                         'month_range': f'{date_names[all_dates[0]]} .. {date_names[all_dates[-1]]}'}
    except Exception as e:
        job['status'] = 'failed'; job['error'] = str(e)
    finally:
        if state['cn'] is not None:
            try: state['cn'].close()
            except Exception: pass
        try: os.remove(req.file_path)
        except Exception: pass
        threading.Timer(_JOB_TTL, lambda: _jobs.pop(job['job_id'], None)).start()


@router.post('/load')
def start_load(req: LoadRequest):
    if req.dim not in DIMS:
        raise HTTPException(status_code=400, detail=f'Unknown dim: {req.dim}. Expected one of {list(DIMS)}')
    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=400, detail=f'File not found: {req.file_path}')
    job_id = f'cont_{uuid.uuid4().hex[:12]}'
    job = {'job_id': job_id, 'dim': req.dim, 'file_name': req.file_name or os.path.basename(req.file_path),
           'stage': 'queued', 'status': 'running', 'inserted': 0, 'months': 0,
           'result': None, 'error': None}
    _jobs[job_id] = job
    threading.Thread(target=_run_load, args=(job, req), daemon=True).start()
    return {'job_id': job_id}


@router.get('/progress/{job_id}')
def progress(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail='Job not found')
    return job


@router.get('/data')
def data(dim: str, page: int = 1, limit: int = 100, search: str = '', seg: str = ''):
    cfg = DIMS.get(dim)
    if not cfg:
        raise HTTPException(status_code=400, detail='Unknown dim')
    seg = (seg or '').strip().upper()
    if cfg.get('split'):
        allowed = SEGS.get(dim, [])
        if seg not in allowed:                 # whitelist — also picks a default when empty
            seg = allowed[0] if allowed else ''
    else:
        seg = ''
    table, dim_col = _table_name(dim, seg), cfg['dim_col']
    cn = get_connection(); cur = cn.cursor()
    try:
        cur.execute("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS "
                    "WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=? ORDER BY ORDINAL_POSITION", table)
        cols = [r[0] for r in cur.fetchall() if r[0].upper() != 'CREATED_AT']
        if not cols:
            return {'rows': [], 'total': 0, 'columns': ['ST_CD', 'MAJ_CAT_CD', dim_col]}
        page = max(1, int(page)); limit = min(5000, max(1, int(limit)))
        sel = ', '.join(f'[{c}]' for c in cols)
        where, params = '', []
        if search and search.strip():
            like = f'%{search.strip()}%'
            where = f'WHERE ST_CD LIKE ? OR MAJ_CAT_CD LIKE ? OR [{dim_col}] LIKE ?'
            params = [like, like, like]
        total = cur.execute(f'SELECT COUNT(*) FROM dbo.[{table}] {where}', params).fetchone()[0]
        rows = cur.execute(
            f'SELECT {sel} FROM dbo.[{table}] {where} '
            f'ORDER BY ST_CD, MAJ_CAT_CD, [{dim_col}] '
            f'OFFSET {(page - 1) * limit} ROWS FETCH NEXT {limit} ROWS ONLY', params).fetchall()
        out = [dict(zip(cols, [float(c) if isinstance(c, (int, float)) else c for c in r])) for r in rows]
        return {'rows': out, 'total': int(total), 'columns': cols}
    finally:
        cn.close()
