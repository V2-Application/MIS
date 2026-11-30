"""
GM MIN/MAX month-wise importer — POST /gm-min-max/import

Loads dbo.SPACE_PLAN_GM_MIN_MAX_MONTH, the single source of all four GM columns in Fixture Core:
GM MIN, GM MAX, GM MIN DIMAPUR, GM MAX DIMAPUR.

Before this, the pair came from two different places and the Dimapur pair was dead:
  * GM MIN / GM MAX      <- MAJ_CAT_MIN_MAX_MASTER (one snapshot, no month)
  * GM MIN/MAX DIMAPUR   <- SPACE_PLAN_MIN_MAX, whose four GM columns are 0 on all 3,108 rows,
                            because the loader that fed it dropped the Dimapur columns entirely.

Two file shapes are accepted:

  WIDE (the planners' "GM MIN MAX" workbook)
      row 1 : a month date over each block of four columns (merged -> forward-filled here)
      row 2 : SEG | REV DIV | NEW SUB DIV | MAJ CAT | SSN | GM MIN | GM MAX | GM MIN DIMAPUR |
              GM MAX DIMAPUR | ...repeating per month
      row 3+: data, one row per category

  LONG (the ALL_MONTHS reference export)
      row 1 : MAJ_CAT | MONTH | MONTH_DT | MIN_FIX | MAX_FIX | MIN_FIX_DIMAPUR |
              MAX_FIX_DIMAPUR | SEG | DIV | SUB_DIV | SSN
      row 2+: data, one row per category x month

  DIMAPUR ONLY (no month)
      row 1 : SEG | DIV | SUB_DIV | MAJ_CAT | SSN | MIN_FIX_DIMAPUR | MAX_FIX_DIMAPUR
              (GM MIN DIMAPUR / GM MAX DIMAPUR accepted as labels too)
      row 2+: data, one row per category
      Updates ONLY the two Dimapur columns, with the same values in EVERY month already in the
      table. MIN_FIX / MAX_FIX are left as they are (Allocation Gandola still reads them).
      A category not in the table gets a new row per month with MIN_FIX / MAX_FIX blank; a
      category in the table but not in the file is left untouched.

Only the months present in the file are replaced, so a single-month correction cannot wipe the
other eleven.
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

TABLE = 'SPACE_PLAN_GM_MIN_MAX_MONTH'
FIXED = 5          # wide shape: SEG, REV DIV, NEW SUB DIV, MAJ CAT, SSN then the month blocks

# row-2 label -> target column. Checked longest-first so "GM MIN DIMAPUR" is never matched by
# the "GM MIN" rule.
LABELS = [
    ('GM MIN DIMAPUR', 'MIN_FIX_DIMAPUR'),
    ('GM MAX DIMAPUR', 'MAX_FIX_DIMAPUR'),
    ('GM MIN',         'MIN_FIX'),
    ('GM MAX',         'MAX_FIX'),
]
VALUE_COLS = ['MIN_FIX', 'MAX_FIX', 'MIN_FIX_DIMAPUR', 'MAX_FIX_DIMAPUR']


class GMReq(BaseModel):
    file_path: str


def _norm(v):
    return ' '.join(str(v).split()).strip().upper() if v is not None else ''


def _num(v):
    if v is None or v == '':
        return None
    try:
        if isinstance(v, bool):
            return None
        f = float(v) if isinstance(v, (int, float)) else float(str(v).replace(',', ''))
        return None if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return None


def _as_date(v):
    """A month cell -> the first of that month. Accepts datetimes, ISO strings and Excel serials."""
    if isinstance(v, datetime):
        return date(v.year, v.month, 1)
    if isinstance(v, date):
        return date(v.year, v.month, 1)
    if isinstance(v, (int, float)) and 1000 < float(v) < 100000:
        # Excel serial: day 1 is 1900-01-01, and the fictitious 1900-02-29 costs two days.
        d = date(1899, 12, 30).toordinal() + int(v)
        dd = date.fromordinal(d)
        return date(dd.year, dd.month, 1)
    s = str(v or '').strip()
    for fmt in ('%Y-%m-%d', '%d-%m-%Y', '%Y/%m/%d', '%b-%y', '%b-%Y', '%B-%Y'):
        try:
            d = datetime.strptime(s[:10] if '-' in s[:5] or '/' in s else s, fmt)
            return date(d.year, d.month, 1)
        except ValueError:
            continue
    return None


def _read_sheet(path):
    """First worksheet as a list of row tuples. .xlsb via pyxlsb, .xlsx/.xlsm via openpyxl —
    the planners' workbooks arrive in both. Raises a readable 422, never a bare 500."""
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == '.xlsb':
            from pyxlsb import open_workbook
            wb = open_workbook(path)
            with wb.get_sheet(1) as sh:
                return [tuple(c.v for c in row) for row in sh.rows()]
# Opened as a HANDLE, not by name: openpyxl validates the filename EXTENSION before
        # reading a byte, and every uploaded file reaches us as a multer temp path with NO
        # extension - so a valid .xlsx was refused as an unsupported format. See the long
        # note in nat_model_import._read_sheet.
        _fh = open(path, 'rb')
        wb = openpyxl.load_workbook(_fh, read_only=True, data_only=True)
        try:
            return list(wb[wb.sheetnames[0]].iter_rows(values_only=True))
        finally:
            wb.close()
    except ImportError:
        raise HTTPException(status_code=422, detail=(
            'Cannot read .xlsb — pyxlsb is not installed on the engine. Save as .xlsx.'))
    except Exception as e:
        raise HTTPException(status_code=422, detail=(
            f'Could not read the workbook ({type(e).__name__}: {e}).'))


def _hat(row, i):
    return row[i] if i < len(row) else None


def _parse_long(rows):
    """The ALL_MONTHS shape: one row per category x month, all four values already in columns."""
    hdr = [_norm(v) for v in rows[0]]
    ix = {name: hdr.index(name) for name in hdr if name}
    need = ('MAJ_CAT', 'MONTH_DT')
    for n in need:
        if n not in ix:
            raise HTTPException(status_code=422,
                                detail=f'Long-form file is missing the {n} column.')
    out = []
    for r in rows[1:]:
        mc = str(_hat(r, ix['MAJ_CAT']) or '').strip()
        md = _as_date(_hat(r, ix['MONTH_DT']))
        if not mc or md is None:
            continue
        vals = {c: _num(_hat(r, ix[c])) for c in VALUE_COLS if c in ix}
        out.append({
            'MAJ_CAT': mc, 'MONTH_DT': md,
            'SEG': str(_hat(r, ix.get('SEG', -1)) or '').strip() if 'SEG' in ix else '',
            'DIV': str(_hat(r, ix.get('DIV', -1)) or '').strip() if 'DIV' in ix else '',
            'SUB_DIV': str(_hat(r, ix.get('SUB_DIV', -1)) or '').strip() if 'SUB_DIV' in ix else '',
            'SSN': str(_hat(r, ix.get('SSN', -1)) or '').strip() if 'SSN' in ix else '',
            **{c: vals.get(c) for c in VALUE_COLS},
        })
    return out


def _parse_wide(rows):
    """The planners' shape: five key columns, then one four-column block per month. Row 1 carries
    the month only in the first cell of each merged block, so it is forward-filled."""
    band, hdr, data = list(rows[0]), list(rows[1]), rows[2:]
    maxcol = max(len(band), len(hdr))

    # (target column, month) per sheet column
    plan = {}
    month = None
    for i in range(FIXED, maxcol):
        m = _as_date(_hat(band, i))
        if m is not None:
            month = m                      # a new block starts here
        lab = _norm(_hat(hdr, i))
        if not lab or month is None:
            continue
        for text, target in LABELS:
            if lab == text or lab.replace(' ', '') == text.replace(' ', ''):
                plan[i] = (target, month)
                break

    if not plan:
        raise HTTPException(status_code=422, detail=(
            'No month blocks recognised. Expected month dates in row 1 and '
            'GM MIN / GM MAX / GM MIN DIMAPUR / GM MAX DIMAPUR labels in row 2 '
            f'from column {FIXED + 1} onwards.'))

    # category x month -> the four values
    acc = {}
    for r in data:
        mc = str(_hat(r, 3) or '').strip()          # MAJ CAT
        if not mc:
            continue
        seg = str(_hat(r, 0) or '').strip()
        div = str(_hat(r, 1) or '').strip()
        sub = str(_hat(r, 2) or '').strip()
        ssn = str(_hat(r, 4) or '').strip()
        for i, (target, month) in plan.items():
            k = (mc.upper(), month)
            rec = acc.setdefault(k, {'MAJ_CAT': mc, 'MONTH_DT': month, 'SEG': seg, 'DIV': div,
                                     'SUB_DIV': sub, 'SSN': ssn,
                                     **{c: None for c in VALUE_COLS}})
            rec[target] = _num(_hat(r, i))
    return list(acc.values())


DIM_LABELS = {
    'MIN_FIX_DIMAPUR': 'MIN_FIX_DIMAPUR', 'GM MIN DIMAPUR': 'MIN_FIX_DIMAPUR', 'GM_MIN_DIMAPUR': 'MIN_FIX_DIMAPUR',
    'MAX_FIX_DIMAPUR': 'MAX_FIX_DIMAPUR', 'GM MAX DIMAPUR': 'MAX_FIX_DIMAPUR', 'GM_MAX_DIMAPUR': 'MAX_FIX_DIMAPUR',
}


def _is_dimapur_only(rows):
    hdr = {_norm(v) for v in rows[0]}
    return (('MAJ_CAT' in hdr or 'MAJ CAT' in hdr) and 'MONTH_DT' not in hdr
            and any(h in DIM_LABELS for h in hdr))


def _parse_dimapur_only(rows):
    """One row per category, no month: SEG, DIV, SUB_DIV, MAJ_CAT, SSN + the two Dimapur columns."""
    hdr = [_norm(v) for v in rows[0]]
    ix = {}
    for i, h in enumerate(hdr):
        key = DIM_LABELS.get(h) or {'MAJ CAT': 'MAJ_CAT', 'REV DIV': 'DIV', 'NEW SUB DIV': 'SUB_DIV',
                                    'SUB DIV': 'SUB_DIV'}.get(h, h)
        ix.setdefault(key, i)
    out, seen, dups = [], set(), []
    for r in rows[1:]:
        mc = str(_hat(r, ix['MAJ_CAT']) or '').strip()
        if not mc:
            continue
        if mc.upper() in seen:
            dups.append(mc)
            continue
        seen.add(mc.upper())
        txt = lambda k: (str(_hat(r, ix[k]) or '').strip() or None) if k in ix else None
        out.append({'MAJ_CAT': mc, 'SEG': txt('SEG'), 'DIV': txt('DIV'),
                    'SUB_DIV': txt('SUB_DIV'), 'SSN': txt('SSN'),
                    'MIN_FIX_DIMAPUR': _num(_hat(r, ix['MIN_FIX_DIMAPUR'])) if 'MIN_FIX_DIMAPUR' in ix else None,
                    'MAX_FIX_DIMAPUR': _num(_hat(r, ix['MAX_FIX_DIMAPUR'])) if 'MAX_FIX_DIMAPUR' in ix else None})
    if dups:
        raise HTTPException(status_code=422, detail=(
            f'{len(dups)} MAJ_CAT(s) repeat in the file, nothing loaded: {", ".join(dups[:8])}'))
    if not out:
        raise HTTPException(status_code=422, detail='No MAJ_CAT rows found in the file.')
    return out, [c for c in ('MIN_FIX_DIMAPUR', 'MAX_FIX_DIMAPUR') if c in ix]


def _import_dimapur_only(rows):
    recs, cols = _parse_dimapur_only(rows)
    conn = get_connection(); cur = conn.cursor()
    try:
        _ensure_table(cur); conn.commit()
        cur.execute(f"SELECT DISTINCT MONTH_DT FROM dbo.{TABLE} ORDER BY MONTH_DT")
        months = [r[0] for r in cur.fetchall()]
        if not months:
            raise HTTPException(status_code=422, detail=(
                'No months are loaded yet, so there is nothing to apply the Dimapur values to. '
                'Upload a month-wise GM MIN/MAX file first.'))
        cur.execute("""
            CREATE TABLE #DIM (MAJ_CAT NVARCHAR(200) NOT NULL, SEG NVARCHAR(50), DIV NVARCHAR(100),
                               SUB_DIV NVARCHAR(100), SSN NVARCHAR(20),
                               MIN_D DECIMAL(18,4), MAX_D DECIMAL(18,4))""")
        cur.executemany("INSERT INTO #DIM VALUES (?,?,?,?,?,?,?)",
                        [(r['MAJ_CAT'], r['SEG'], r['DIV'], r['SUB_DIV'], r['SSN'],
                          r['MIN_FIX_DIMAPUR'], r['MAX_FIX_DIMAPUR']) for r in recs])
        # Only the Dimapur column(s) the file carries are written.
        upd = ', '.join({'MIN_FIX_DIMAPUR': 't.MIN_FIX_DIMAPUR = s.MIN_D',
                         'MAX_FIX_DIMAPUR': 't.MAX_FIX_DIMAPUR = s.MAX_D'}[c] for c in cols)
        cur.execute(f"""
            SET NOCOUNT ON;
            DECLARE @out TABLE (ACT NVARCHAR(10));
            MERGE dbo.{TABLE} AS t
            USING (SELECT d.*, m.MONTH_DT FROM #DIM d
                   CROSS JOIN (SELECT DISTINCT MONTH_DT FROM dbo.{TABLE}) m) AS s
               ON t.MAJ_CAT = s.MAJ_CAT AND t.MONTH_DT = s.MONTH_DT
            WHEN MATCHED THEN UPDATE SET {upd}
            WHEN NOT MATCHED THEN INSERT
                 (MAJ_CAT, MONTH_DT, CAL_YEAR, CAL_MONTH, SEG, DIV, SUB_DIV, SSN,
                  MIN_FIX, MAX_FIX, MIN_FIX_DIMAPUR, MAX_FIX_DIMAPUR)
                 VALUES (s.MAJ_CAT, s.MONTH_DT, YEAR(s.MONTH_DT), MONTH(s.MONTH_DT),
                         s.SEG, s.DIV, s.SUB_DIV, s.SSN, NULL, NULL, s.MIN_D, s.MAX_D)
            OUTPUT $action INTO @out;
            SELECT SUM(CASE WHEN ACT = 'UPDATE' THEN 1 ELSE 0 END),
                   SUM(CASE WHEN ACT = 'INSERT' THEN 1 ELSE 0 END) FROM @out;""")
        updated, inserted = (int(x or 0) for x in cur.fetchone())
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cur.close(); conn.close()
    nz = {c: sum(1 for r in recs if (r.get(c) or 0) != 0) for c in ('MIN_FIX_DIMAPUR', 'MAX_FIX_DIMAPUR')}
    logger.info('[gm-min-max] DIMAPUR cats=%d months=%d updated=%d inserted=%d non-zero=%s',
                len(recs), len(months), updated, inserted, nz)
    return {'ok': True, 'shape': 'DIMAPUR', 'rows': updated + inserted, 'updated': updated,
            'inserted': inserted, 'categories': len(recs),
            'months': [m.strftime('%Y-%m-%d') if hasattr(m, 'strftime') else str(m) for m in months],
            'non_zero': {'MIN_FIX': '-', 'MAX_FIX': '-', **nz}}


def _ensure_table(cur):
    cur.execute(f"""
        IF OBJECT_ID('dbo.{TABLE}', 'U') IS NULL
        CREATE TABLE dbo.{TABLE} (
          MAJ_CAT          NVARCHAR(200)  NOT NULL,
          MONTH_DT         DATE           NOT NULL,
          CAL_YEAR         INT            NOT NULL,
          CAL_MONTH        INT            NOT NULL,
          SEG              NVARCHAR(50)   NULL,
          DIV              NVARCHAR(100)  NULL,
          SUB_DIV          NVARCHAR(100)  NULL,
          SSN              NVARCHAR(20)   NULL,
          MIN_FIX          DECIMAL(18,4)  NULL,
          MAX_FIX          DECIMAL(18,4)  NULL,
          MIN_FIX_DIMAPUR  DECIMAL(18,4)  NULL,
          MAX_FIX_DIMAPUR  DECIMAL(18,4)  NULL,
          CONSTRAINT PK_{TABLE} PRIMARY KEY (MAJ_CAT, MONTH_DT)
        )
    """)


@router.post('/import')
def gm_min_max_import(req: GMReq):
    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=422, detail='Uploaded file not found on the engine host.')
    rows = _read_sheet(req.file_path)
    if len(rows) >= 2 and _is_dimapur_only(rows):
        return _import_dimapur_only(rows)
    if len(rows) < 3:
        raise HTTPException(status_code=422, detail=(
            f'The sheet has only {len(rows)} row(s); a GM MIN/MAX file needs headers plus data.'))

    long_form = any(_norm(v) == 'MONTH_DT' for v in rows[0])
    recs = _parse_long(rows) if long_form else _parse_wide(rows)
    # A row with no value at all in any of the four columns carries no information.
    recs = [r for r in recs if any(r.get(c) is not None for c in VALUE_COLS)]

    if not recs:
        raise HTTPException(status_code=422, detail=(
            'No usable rows found — every row had all four GM values empty. Nothing was '
            'changed; the existing data is untouched.'))

    months = sorted({r['MONTH_DT'] for r in recs})
    conn = get_connection(); cur = conn.cursor()
    _ensure_table(cur); conn.commit()

    # Replace only the months this file carries.
    for m in months:
        cur.execute(f"DELETE FROM dbo.{TABLE} WHERE MONTH_DT = ?", m)
    conn.commit()

    cols = ['MAJ_CAT', 'MONTH_DT', 'CAL_YEAR', 'CAL_MONTH', 'SEG', 'DIV', 'SUB_DIV', 'SSN',
            'MIN_FIX', 'MAX_FIX', 'MIN_FIX_DIMAPUR', 'MAX_FIX_DIMAPUR']
    sql = f"INSERT INTO dbo.{TABLE} ({','.join(cols)}) VALUES ({','.join(['?'] * len(cols))})"
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    payload = [(r['MAJ_CAT'], r['MONTH_DT'], r['MONTH_DT'].year, r['MONTH_DT'].month,
                r.get('SEG') or None, r.get('DIV') or None, r.get('SUB_DIV') or None,
                r.get('SSN') or None,
                r.get('MIN_FIX'), r.get('MAX_FIX'),
                r.get('MIN_FIX_DIMAPUR'), r.get('MAX_FIX_DIMAPUR')) for r in recs]
    inserted = 0
    B = 5000
    for i in range(0, len(payload), B):
        chunk = payload[i:i + B]
        cur.executemany(sql, chunk); conn.commit(); inserted += len(chunk)
    cur.close(); conn.close()

    cats = len({r['MAJ_CAT'].upper() for r in recs})
    nz = {c: sum(1 for r in recs if (r.get(c) or 0) != 0) for c in VALUE_COLS}
    logger.info('[gm-min-max] %s rows=%d cats=%d months=%s non-zero=%s',
                'LONG' if long_form else 'WIDE', inserted, cats,
                ','.join(m.strftime('%b-%y') for m in months), nz)
    return {'ok': True, 'shape': 'LONG' if long_form else 'WIDE', 'rows': inserted,
            'categories': cats, 'months': [m.strftime('%Y-%m-%d') for m in months],
            'non_zero': nz}


@router.get('/months')
def gm_min_max_months():
    """Months currently loaded, for the SP Masters card's LOADED strip."""
    try:
        conn = get_connection(); cur = conn.cursor()
        _ensure_table(cur); conn.commit()
        cur.execute(f"""
            SELECT MONTH_DT, COUNT(*) AS n,
                   SUM(CASE WHEN ISNULL(MAX_FIX,0)<>0 THEN 1 ELSE 0 END) AS max_nz,
                   SUM(CASE WHEN ISNULL(MAX_FIX_DIMAPUR,0)<>0 THEN 1 ELSE 0 END) AS dim_nz
            FROM dbo.{TABLE} WITH (NOLOCK)
            GROUP BY MONTH_DT ORDER BY MONTH_DT
        """)
        out = [{'month': r[0].strftime('%b-%y').upper(), 'month_dt': r[0].strftime('%Y-%m-%d'),
                'rows': r[1], 'max_non_zero': r[2], 'dimapur_non_zero': r[3]}
               for r in cur.fetchall()]
        cur.close(); conn.close()
        return {'ok': True, 'months': out}
    except Exception as e:
        logger.warning('[gm-min-max] months failed: %s', e)
        return {'ok': False, 'months': [], 'error': str(e)}
