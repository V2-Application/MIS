"""BGT Data loader — SALE V-Q.xlsx (wide, sheets SALE-Q + SALE-V) -> dbo.SALE_BGT_DATA (long).

Background-job port of _bgt_load.py so the load can be triggered from the frontend
(SP Masters page). planning-service saves the upload to its uploads/ dir and POSTs
the file_path here (shared filesystem, same pattern as /parse/excel and
/nat-model/import). The ~3M-row unpivot + insert runs in a thread; the frontend
polls /bgt-data/progress/{job_id}.

Semantics (same as _bgt_load.py):
- Reads both wide sheets (ST-CD, ST-NM, MAJ-CAT, then 12 month-end date columns),
  merges Q + V by (ST_CD, MAJ_CAT), unpivots to one row per key per month.
- FULL REPLACE: truncates SALE_BGT_DATA when it holds rows outside this file's
  month range; resumes (skips already-loaded keys) after a crashed run of the
  same file's period.
- FY_YEAR is Apr–Mar fiscal ('2026-27'); FY_MONTH is 'Jan'..'Dec'.
"""
import datetime
import os
import threading
import time
import uuid

import openpyxl
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..db import get_connection

router = APIRouter()

_jobs = {}          # job_id -> dict (in-memory, mirrors optPrProgress in upload.js)
_JOB_TTL = 3600     # seconds a finished job stays queryable

SHEET_Q_DEFAULT = 'SALE-Q'
SHEET_V_DEFAULT = 'SALE-V'
BATCH = 12000       # rows per executemany flush (multiple of 12 -> whole keys)
MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

# Matches the live table. The PK must carry FY_YEAR: FY_MONTH is a bare month name ('Jul'),
# so keying on (ST_CD, MAJ_CAT, FY_MONTH) alone caps the table at 12 months and rejects any
# file spanning a repeated month — a 13-month 2026-07..2027-07 load has 'Jul' twice and dies
# on a duplicate key in its first batch, after the truncate has already emptied the table.
DDL = """
IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='SALE_BGT_DATA' AND schema_id=SCHEMA_ID('dbo'))
CREATE TABLE dbo.SALE_BGT_DATA (
  ST_CD      NVARCHAR(50)  NOT NULL,
  MAJ_CAT    NVARCHAR(50)  NOT NULL,
  MONTH_DATE DATE          NULL,
  FY_YEAR    NVARCHAR(50)  NOT NULL,
  FY_MONTH   NVARCHAR(50)  NOT NULL,
  SALE_Q     FLOAT         NULL,
  SALE_V     FLOAT         NULL,
  CONSTRAINT PK_SALE_BGT_DATA PRIMARY KEY CLUSTERED (ST_CD, MAJ_CAT, FY_YEAR, FY_MONTH)
)
"""


class LoadRequest(BaseModel):
    file_path: str
    sheet_q: str = SHEET_Q_DEFAULT
    sheet_v: str = SHEET_V_DEFAULT
    file_name: str = ''


def _hkey(h):
    """Header -> comparable token: upper-case, alphanumerics only. So 'MAJ-CAT',
    'MAJ CAT' and 'maj_cat' all collapse to 'MAJCAT'."""
    return ''.join(ch for ch in str(h or '').upper() if ch.isalnum())


def _sheet_layout(hdr, sheet):
    """Where the month block starts, and which columns hold ST-CD / MAJ-CAT.

    DETECTED, never assumed. This used to hardcode `hdr[3:]` for the month block and
    `row[0], row[2]` for the key, i.e. exactly three fixed columns (ST-CD, ST-NM,
    MAJ-CAT). The planners' workbook also ships WITHOUT ST-NM — 'SALE.xlsx' is
    ST-CD | MAJ-CAT | 12 month dates — and on that shape the old code silently took
    the FIRST MONTH'S VALUE as MAJ_CAT and dropped that month from the block. The
    resulting Q keys never matched the V keys (different numbers), so every SALE_V
    landed NULL, MAJ_CAT held a float, and the run truncated the live table first.
    Nothing raised, because 11 date headers still validate as dates.

    The month block therefore starts at the first header cell that IS a date, and the
    key columns are found by name among the headers before it.
    """
    first_month = next((i for i, h in enumerate(hdr)
                        if isinstance(h, (datetime.datetime, datetime.date))), None)
    if first_month is None:
        raise ValueError(
            f"Sheet '{sheet}': no date headers found. Expected the key columns "
            f"followed by month-end dates; got: {[str(h) for h in hdr[:6]]}")
    idx = {}
    for i, h in enumerate(hdr[:first_month]):
        idx.setdefault(_hkey(h), i)
    i_st = next((idx[k] for k in ('STCD', 'STORECD', 'STORE') if k in idx), None)
    i_cat = next((idx[k] for k in ('MAJCAT', 'MAJORCAT', 'MAJCATEGORY') if k in idx), None)
    if i_st is None or i_cat is None:
        raise ValueError(
            f"Sheet '{sheet}': could not find ST-CD and MAJ-CAT among the key columns "
            f"{[str(h) for h in hdr[:first_month]]}")
    return first_month, i_st, i_cat


def _read_sheet(path, sheet):
# Opened as a HANDLE, not by name: openpyxl validates the filename EXTENSION before
    # reading a byte, and every uploaded file reaches us as a multer temp path with NO
    # extension - so a valid .xlsx was refused as an unsupported format. See the long
    # note in nat_model_import._read_sheet.
    _fh = open(path, 'rb')
    wb = openpyxl.load_workbook(_fh, read_only=True, data_only=True)
    if sheet not in wb.sheetnames:
        wb.close()
        raise ValueError(f"Sheet '{sheet}' not found — workbook has: {', '.join(wb.sheetnames)}")
    ws = wb[sheet]
    it = ws.iter_rows(values_only=True)
    hdr = next(it)
    first_month, i_st, i_cat = _sheet_layout(hdr, sheet)
    months = list(hdr[first_month:])
    data = {}
    for row in it:
        st = row[i_st] if i_st < len(row) else None
        cat = row[i_cat] if i_cat < len(row) else None
        if st is None or cat is None:
            continue
        data[(str(st).strip(), str(cat).strip())] = row[first_month:]
    wb.close()
    return months, data


def _run_load(job, req: LoadRequest):
    state = {'cn': None, 'cur': None}

    def connect(retries=10):
        last = None
        for attempt in range(retries):
            try:
                cn = get_connection()
                cur = cn.cursor()
                cur.fast_executemany = True
                state['cn'], state['cur'] = cn, cur
                return
            except Exception as e:
                last = e
                time.sleep(min(30, 3 * (attempt + 1)))
        raise last

    ins = ("INSERT INTO dbo.SALE_BGT_DATA "
           "(ST_CD, MAJ_CAT, MONTH_DATE, FY_YEAR, FY_MONTH, SALE_Q, SALE_V) "
           "VALUES (?,?,?,?,?,?,?)")

    def flush(rows, retries=5):
        for attempt in range(retries):
            try:
                state['cur'].executemany(ins, rows)
                state['cn'].commit()
                return
            except Exception:
                try:
                    state['cn'].close()
                except Exception:
                    pass
                time.sleep(2 * (attempt + 1))
                connect()
        raise RuntimeError('batch failed after retries')

    try:
        job['stage'] = 'reading'
        mq, dq = _read_sheet(req.file_path, req.sheet_q)
        mv, dv = _read_sheet(req.file_path, req.sheet_v)
        if not mq:
            raise ValueError('No month columns found after MAJ-CAT')
        # Q and V are zipped together positionally per month below, so a shape difference
        # between the two sheets would silently pair the wrong months.
        if mq != mv:
            raise ValueError(
                f"'{req.sheet_q}' and '{req.sheet_v}' have different month columns "
                f"({len(mq)} vs {len(mv)}) — they must match column for column.")

        meta = []
        for d in mq:
            if not isinstance(d, (datetime.date, datetime.datetime)):
                raise ValueError(f'Month header is not a date: {d!r}')
            first = datetime.date(d.year, d.month, 1)
            fy_start = d.year if d.month >= 4 else d.year - 1   # fiscal year = Apr..Mar
            fy = f"{fy_start}-{(fy_start + 1) % 100:02d}"
            meta.append((first, fy, MON[d.month - 1]))
        job['months'] = len(meta)
        job['total_keys'] = len(dq)

        connect()
        state['cur'].execute(DDL)
        state['cn'].commit()

        job['stage'] = 'preparing'
        lo_hi = (meta[0][0], meta[-1][0])
        # Full replace: truncate unless the table already holds EXACTLY this file's month set.
        # Only an identical month set can be a resumable crashed run of this same load; the
        # skip-completed-keys pass below is keyed on (ST_CD, MAJ_CAT) alone, so it cannot tell
        # "this key is fully loaded" from "this key is loaded for FEWER months than the file has".
        #
        # Range-containment was the old test, and it fails exactly when a file EXTENDS the loaded
        # period: a 13-month file 2026-07..2027-07 over a table holding 2026-07..2027-06 leaves
        # nothing outside the range, so nothing truncated, and then every existing key counted as
        # done -> the extra month silently never landed and the job still reported success.
        outside = state['cur'].execute(
            'SELECT COUNT(*) FROM dbo.SALE_BGT_DATA WHERE MONTH_DATE NOT BETWEEN ? AND ?',
            lo_hi).fetchone()[0]
        state['cur'].execute(
            'SELECT DISTINCT MONTH_DATE FROM dbo.SALE_BGT_DATA WHERE MONTH_DATE BETWEEN ? AND ?',
            lo_hi)
        have_months = {r[0] for r in state['cur'].fetchall()}
        want_months = {m[0] for m in meta}
        stale = bool(have_months) and have_months != want_months
        old = 0
        if outside or stale:
            old = state['cur'].execute('SELECT COUNT(*) FROM dbo.SALE_BGT_DATA').fetchone()[0]
            try:
                state['cur'].execute('TRUNCATE TABLE dbo.SALE_BGT_DATA')
            except Exception:
                state['cur'].execute('DELETE FROM dbo.SALE_BGT_DATA')
            state['cn'].commit()
            job['truncated'] = int(old)

        state['cur'].execute(
            'SELECT DISTINCT ST_CD, MAJ_CAT FROM dbo.SALE_BGT_DATA '
            'WHERE MONTH_DATE BETWEEN ? AND ?', lo_hi)
        done = {(str(r[0]).strip(), str(r[1]).strip()) for r in state['cur'].fetchall()}

        job['stage'] = 'inserting'
        buf, total, skipped = [], 0, 0
        for (st, cat), qvals in dq.items():
            if (st, cat) in done:
                skipped += 1
                continue
            vvals = dv.get((st, cat))
            for i, (mdate, fy, fmth) in enumerate(meta):
                q = qvals[i] if i < len(qvals) else None
                v = vvals[i] if (vvals and i < len(vvals)) else None
                buf.append((st, cat, mdate, fy, fmth, q, v))
            if len(buf) >= BATCH:
                flush(buf)
                total += len(buf)
                buf.clear()
                job['inserted'] = total
                job['skipped'] = skipped
        if buf:
            flush(buf)
            total += len(buf)
        job['inserted'] = total
        job['skipped'] = skipped

        final = state['cur'].execute('SELECT COUNT(*) FROM dbo.SALE_BGT_DATA').fetchone()[0]
        job['stage'] = 'done'
        job['status'] = 'completed'
        job['result'] = {
            'inserted': total, 'skipped_keys': skipped, 'table_rows': int(final),
            'q_keys': len(dq), 'v_keys': len(dv), 'months': len(meta),
            'period': f'{lo_hi[0].isoformat()} .. {lo_hi[1].isoformat()}',
        }
    except Exception as e:
        job['status'] = 'failed'
        job['error'] = str(e)
    finally:
        if state['cn'] is not None:
            try:
                state['cn'].close()
            except Exception:
                pass
        try:
            os.remove(req.file_path)   # uploaded temp file — done with it either way
        except Exception:
            pass
        threading.Timer(_JOB_TTL, lambda: _jobs.pop(job['job_id'], None)).start()


@router.post('/load')
def start_load(req: LoadRequest):
    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=400, detail=f'File not found: {req.file_path}')
    job_id = f'bgt_{uuid.uuid4().hex[:12]}'
    job = {
        'job_id': job_id, 'file_name': req.file_name or os.path.basename(req.file_path),
        'stage': 'queued', 'status': 'running',
        'months': 0, 'total_keys': 0, 'inserted': 0, 'skipped': 0, 'truncated': 0,
        'result': None, 'error': None,
    }
    _jobs[job_id] = job
    threading.Thread(target=_run_load, args=(job, req), daemon=True).start()
    return {'job_id': job_id}


@router.get('/progress/{job_id}')
def progress(job_id: str, ack_log: bool = False):
    """ack_log=true: atomically claim the 'needs UPLOAD_LOG entry' flag — the
    response's `logged` field is the PRE-claim value, so exactly one poller
    (planning-service) writes the log row for a finished job."""
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail='Job not found')
    out = dict(job)
    if ack_log and job['status'] in ('completed', 'failed'):
        out['logged'] = job.get('logged', False)
        job['logged'] = True
    return out
