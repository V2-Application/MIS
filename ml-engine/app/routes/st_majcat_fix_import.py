"""ST-MAJ CAT FIX importer  ->  dbo.SPACE_PLAN_ST_MAJCAT_FIX

Source: the SUMMARY sheet of the planners' workbook
        "V-0060.ST-MAJ_CAT DISP-<date> NEW ST LIST-PURCHASE-USED IN PR.xlsb"

Sheet shape (verified against the 04-08-2026 file, 291,935 data rows):

    row 5 (1-based 6)  ST CD | MAJ-CAT | SSN | <14 month cells, as Excel date serials>
    row 6, 7           two numeric filler rows the planners keep above the data
    row 8 onwards      the data

Only the SUMMARY sheet is read. The workbook's other sheets (ST-MAJ CAT, UPC STORES,
INTERACTION-FOR-PURCHASE-DISP) are working areas — ST-MAJ CAT alone is 137 columns of
intermediate calculation — and none of them is wanted here.

Stored LONG (one row per store x category x season x month) rather than 14 wide columns,
which is what every other month-wise master here does (SPACE_PLAN_GM_MIN_MAX_MONTH,
SALE_BGT_DATA) and what lets a plan join on a single month without naming a column.

The month header cells are month-END dates in this file (46265 = 2026-08-31); they are
normalised to the FIRST of the month so the key matches every other month-wise table.
"""

import math
import os
import logging
from datetime import datetime, date

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
import openpyxl

from ..db import get_connection

logger = logging.getLogger(__name__)
router = APIRouter()

TABLE = 'SPACE_PLAN_ST_MAJCAT_FIX'
SHEET = 'SUMMARY'          # matched case-insensitively, trailing spaces tolerated
KEY_HDRS = ('ST CD', 'MAJ-CAT', 'SSN')
INSERT_BATCH = 10_000      # 4 M rows / 10 k = ~400 round trips


class STMajCatFixReq(BaseModel):
    file_path: str


def _norm(v):
    return ' '.join(str(v).split()).strip().upper() if v is not None else ''


def _num(v):
    """Blank -> None so the caller can tell 'no data' from a real 0. Kept rows write 0."""
    if v is None or v == '':
        return None
    try:
        if isinstance(v, bool):
            return None
        f = float(v) if isinstance(v, (int, float)) else float(str(v).replace(',', ''))
        return None if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return None


def _month_start(v):
    """A month header cell -> the FIRST of that month. This file carries month-END serials."""
    if isinstance(v, datetime):
        return date(v.year, v.month, 1)
    if isinstance(v, date):
        return date(v.year, v.month, 1)
    if isinstance(v, (int, float)) and 1000 < float(v) < 100000:
        dd = date.fromordinal(date(1899, 12, 30).toordinal() + int(v))
        return date(dd.year, dd.month, 1)
    s = str(v or '').strip()
    for fmt in ('%b-%y', '%b-%Y', '%B-%Y', '%Y-%m-%d', '%d-%m-%Y'):
        try:
            d = datetime.strptime(s, fmt)
            return date(d.year, d.month, 1)
        except ValueError:
            continue
    return None


def _read_summary(path):
    """The SUMMARY sheet as a list of row tuples. .xlsb via pyxlsb, .xlsx/.xlsm via openpyxl.
    Raises a readable 422 rather than a bare 500 — a planner picking the wrong file is the
    single most likely failure here, and the card shows this text verbatim."""
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == '.xlsb':
            from pyxlsb import open_workbook
            wb = open_workbook(path)
            names = wb.sheets
            match = next((n for n in names if _norm(n) == SHEET), None)
            if match is None:
                raise HTTPException(status_code=422, detail=(
                    f"No '{SHEET}' sheet in this workbook. Sheets found: "
                    f"{', '.join(names) or '(none)'}."))
            with wb.get_sheet(match) as sh:
                return [tuple(c.v for c in row) for row in sh.rows()]
# Opened as a HANDLE, not by name: openpyxl validates the filename EXTENSION before
        # reading a byte, and every uploaded file reaches us as a multer temp path with NO
        # extension - so a valid .xlsx was refused as an unsupported format. See the long
        # note in nat_model_import._read_sheet.
        _fh = open(path, 'rb')
        wb = openpyxl.load_workbook(_fh, read_only=True, data_only=True)
        try:
            match = next((n for n in wb.sheetnames if _norm(n) == SHEET), None)
            if match is None:
                raise HTTPException(status_code=422, detail=(
                    f"No '{SHEET}' sheet in this workbook. Sheets found: "
                    f"{', '.join(wb.sheetnames) or '(none)'}."))
            return list(wb[match].iter_rows(values_only=True))
        finally:
            wb.close()
    except HTTPException:
        raise
    except ImportError:
        raise HTTPException(status_code=422, detail=(
            'Cannot read .xlsb — pyxlsb is not installed on the engine. Save the file as .xlsx.'))
    except Exception as e:
        raise HTTPException(status_code=422, detail=(
            f'Could not read the workbook ({type(e).__name__}: {e}).'))


def _at(row, i):
    return row[i] if i < len(row) else None


def _parse(rows):
    """Locate the header row by its own labels, then unpivot every month column.

    The header is FOUND, not assumed to be row 6: the planners add and remove filler rows
    above the data between revisions, and a hardcoded index would silently read a filler row
    as headers and import nothing.
    """
    hdr_ix = next((i for i, r in enumerate(rows[:40])
                   if _norm(_at(r, 0)) == 'ST CD' and _norm(_at(r, 1)) == 'MAJ-CAT'), None)
    if hdr_ix is None:
        raise HTTPException(status_code=422, detail=(
            f"Could not find the header row on '{SHEET}' — expected "
            f"{' | '.join(KEY_HDRS)} in the first three columns of one of the first 40 rows."))

    hdr = rows[hdr_ix]
    months = []                                  # [(col_index, date)]
    for j in range(3, len(hdr)):
        md = _month_start(_at(hdr, j))
        if md is not None:
            months.append((j, md))
    if not months:
        raise HTTPException(status_code=422, detail=(
            'No month columns found to the right of SSN. Row '
            f'{hdr_ix + 1} of SUMMARY should carry a month date over each FIX column.'))

    recs = []
    skipped_blank = 0
    for r in rows[hdr_ix + 1:]:
        st = str(_at(r, 0) or '').strip()
        mc = str(_at(r, 1) or '').strip()
        if not st or not mc:
            continue                             # filler rows + the blank tail
        ssn = str(_at(r, 2) or '').strip()
        vals = [(md, _num(_at(r, j))) for j, md in months]
        # Every month blank => the row carries nothing. Inside a kept row a blank IS a zero.
        if all(v is None for _, v in vals):
            skipped_blank += 1
            continue
        for md, v in vals:
            recs.append((st, mc, ssn or None, md, md.strftime('%b-%Y').upper(),
                         0.0 if v is None else v))
    return recs, [m for _, m in months], skipped_blank


def _ensure_table(cur):
    cur.execute(f"""
        IF OBJECT_ID('dbo.{TABLE}', 'U') IS NULL
        CREATE TABLE dbo.{TABLE} (
          ST_CD      NVARCHAR(20)   NOT NULL,
          MAJ_CAT    NVARCHAR(200)  NOT NULL,
          SSN        NVARCHAR(20)   NULL,
          MONTH_DT   DATE           NOT NULL,
          -- Human label ('AUG-2026'). MONTH_DT stays the key and the sort order, but a DATE
          -- reaches the browser as UTC midnight and renders an IST day EARLIER
          -- (2026-08-01 -> "2026-07-31T18:30Z"), so the grid needs a column that cannot be
          -- misread. Built in Python, not by DATENAME(), which is server-language dependent.
          MONTH_YEAR NVARCHAR(20)   NOT NULL,
          FIX_Q      DECIMAL(18,4)  NULL,
          CONSTRAINT PK_{TABLE} PRIMARY KEY (ST_CD, MAJ_CAT, MONTH_DT)
        )
    """)
    # Month-scoped replace and every consumer read filter on MONTH_DT first.
    cur.execute(f"""
        IF NOT EXISTS (SELECT 1 FROM sys.indexes
                       WHERE name='IX_{TABLE}_MONTH' AND object_id=OBJECT_ID('dbo.{TABLE}'))
        CREATE INDEX IX_{TABLE}_MONTH ON dbo.{TABLE} (MONTH_DT, MAJ_CAT) INCLUDE (FIX_Q)
    """)
    cur.execute(f"""
        IF COL_LENGTH('dbo.{TABLE}', 'MONTH_YEAR') IS NULL
        ALTER TABLE dbo.{TABLE} ADD MONTH_YEAR NVARCHAR(20) NULL
    """)


def _migrate_month_label(conn, cur):
    """First release stored CAL_YEAR / CAL_MONTH as integers. Backfill the MONTH_YEAR label
    and drop them — MONTH_DT already encodes both, and a bare month number in the grid is
    what this replaces. Idempotent, and one UPDATE per month rather than one 4 M-row
    statement, so it never escalates to a table lock."""
    try:
        cur.execute(f"SELECT DISTINCT MONTH_DT FROM dbo.{TABLE} WITH (NOLOCK) WHERE MONTH_YEAR IS NULL")
        pending = [r[0] for r in cur.fetchall()]
        for m in pending:
            cur.execute(f"UPDATE dbo.{TABLE} SET MONTH_YEAR = ? WHERE MONTH_DT = ? AND MONTH_YEAR IS NULL",
                        m.strftime('%b-%Y').upper(), m)
            conn.commit()
        if pending:
            logger.info('[st-majcat-fix] backfilled MONTH_YEAR for %d month(s)', len(pending))
        for dead in ('CAL_YEAR', 'CAL_MONTH'):
            cur.execute(f"""
                IF COL_LENGTH('dbo.{TABLE}', '{dead}') IS NOT NULL
                ALTER TABLE dbo.{TABLE} DROP COLUMN {dead}
            """)
            conn.commit()
    except Exception as e:
        logger.warning('[st-majcat-fix] MONTH_YEAR migration skipped: %s', e)


@router.post('/import')
def st_majcat_fix_import(req: STMajCatFixReq):
    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=422, detail='Uploaded file not found on the engine host.')
    rows = _read_summary(req.file_path)
    if len(rows) < 3:
        raise HTTPException(status_code=422, detail=(
            f'SUMMARY has only {len(rows)} row(s); it needs a header row plus data.'))

    recs, months, skipped_blank = _parse(rows)
    if not recs:
        raise HTTPException(status_code=422, detail=(
            'No usable rows — every data row had all its month cells empty. Nothing was '
            'changed; the existing data is untouched.'))

    conn = get_connection(); cur = conn.cursor()
    _ensure_table(cur); conn.commit()
    _migrate_month_label(conn, cur)

    # Replace only the months this file carries, so a one-month correction cannot wipe
    # the rest. Same rule as the GM MIN/MAX importer.
    for m in months:
        cur.execute(f"DELETE FROM dbo.{TABLE} WHERE MONTH_DT = ?", m)
    conn.commit()

    cols = ['ST_CD', 'MAJ_CAT', 'SSN', 'MONTH_DT', 'MONTH_YEAR', 'FIX_Q']
    sql = f"INSERT INTO dbo.{TABLE} ({','.join(cols)}) VALUES ({','.join(['?'] * len(cols))})"
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    inserted = 0
    for i in range(0, len(recs), INSERT_BATCH):
        chunk = recs[i:i + INSERT_BATCH]
        cur.executemany(sql, chunk); conn.commit(); inserted += len(chunk)
    cur.close(); conn.close()

    stores = len({r[0] for r in recs})
    cats   = len({r[1].upper() for r in recs})
    non_zero = sum(1 for r in recs if (r[5] or 0) != 0)
    logger.info('[st-majcat-fix] rows=%d stores=%d cats=%d months=%s non_zero=%d blank_rows_skipped=%d',
                inserted, stores, cats, ','.join(m.strftime('%b-%y') for m in months),
                non_zero, skipped_blank)
    return {'ok': True, 'rows': inserted, 'stores': stores, 'categories': cats,
            'months': [m.strftime('%Y-%m-%d') for m in months],
            'non_zero': non_zero, 'blank_rows_skipped': skipped_blank}


@router.get('/months')
def st_majcat_fix_months():
    """Months currently loaded, for the SP Masters card's LOADED strip."""
    try:
        conn = get_connection(); cur = conn.cursor()
        _ensure_table(cur); conn.commit()
        _migrate_month_label(conn, cur)
        cur.execute(f"""
            SELECT MONTH_DT, COUNT_BIG(*) AS n, COUNT(DISTINCT ST_CD) AS stores,
                   SUM(CASE WHEN ISNULL(FIX_Q,0)<>0 THEN 1 ELSE 0 END) AS nz
            FROM dbo.{TABLE} WITH (NOLOCK)
            GROUP BY MONTH_DT ORDER BY MONTH_DT
        """)
        out = [{'month': r[0].strftime('%b-%y').upper(), 'month_dt': r[0].strftime('%Y-%m-%d'),
                'rows': int(r[1]), 'stores': int(r[2]), 'non_zero': int(r[3])}
               for r in cur.fetchall()]
        cur.close(); conn.close()
        return {'ok': True, 'months': out}
    except Exception as e:
        logger.warning('[st-majcat-fix] months failed: %s', e)
        return {'ok': False, 'months': [], 'error': str(e)}
