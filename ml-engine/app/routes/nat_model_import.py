"""
National Model importer — POST /nat-model/import
Reads a NAT-MODEL period file (any of the 6 shapes), detects its dimension
(FLAT / STATE / WINTER / STATE_PUJA), unpivots the model columns to long form,
and loads dbo.SPACE_PLAN_NAT_MODEL tagged with the period.
"""
import math
import os
import logging
import zipfile
from typing import List, Optional
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
import openpyxl

from ..db import get_connection

logger = logging.getLogger(__name__)
router = APIRouter()

DIMSTART = 8   # columns 0..7 = SEG,DIV,SUB DIV,MAJ CAT,SSN,MAJ-STS,MIN,MAXI; model dims start at 8
FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR']


class NMReq(BaseModel):
    file_path: str
    period: str = ''
    # Fiscal months this file covers. PERIOD is stored AS THE MONTH (one copy of the parsed
    # model per month), so two files can cover one quarter — JUL+AUG from one, SEP from another —
    # without the second DELETE wiping the first. `period` stays for legacy single-code callers.
    months: Optional[List[str]] = None


def _norm(v):
    return ' '.join(str(v).split()).strip().upper() if v is not None else ''


def _num(v):
    if v is None or v == '':
        return None
    try:
        if isinstance(v, bool):
            return None
        if isinstance(v, (int, float)):
            f = float(v)
            return None if (math.isnan(f) or math.isinf(f)) else f
        return float(str(v).replace(',', ''))
    except Exception:
        return None


def _sniff_workbook(path):
    """What the file ACTUALLY is, decided from its bytes rather than its name.

    THE NAME CANNOT BE TRUSTED HERE, AND THAT IS NOT A THEORY. Every caller spools the
    upload with multer's `dest` option, whose default filename is
    crypto.randomBytes(16).toString('hex') — SIXTEEN HEX BYTES AND NO EXTENSION
    (multer/storage/disk.js). So os.path.splitext(path)[1] is '' for every file that
    reaches this module, from the AKS importer and from the live upload.js route alike.
    Dispatching on that extension meant the .xlsb branch below was UNREACHABLE: a Binary
    Workbook went to openpyxl, which cannot open one, and the planner was told
        openpyxl does not support file format ... Supported formats are: .xlsx,.xlsm,...
    while the message underneath it offered .xlsb as a supported input. pyxlsb was
    installed and in requirements the whole time.

    .XLSX AND .XLSB ARE BOTH ZIP PACKAGES, so the first four bytes cannot separate them —
    both are PK\\x03\\x04. What differs is the workbook part inside: .xlsb keeps it as
    xl/workbook.bin, .xlsx/.xlsm as xl/workbook.xml. That is the discriminator, and it is
    read from the archive directory without inflating anything.

    Legacy .xls is an OLE2 compound file with its own signature and is NOT readable by
    either library here (xlrd is not installed), so it is detected in order to be REFUSED
    with a sentence that says what to do, rather than surfacing as the same opaque
    openpyxl error this function exists to prevent."""
    try:
        with open(path, 'rb') as fh:
            head = fh.read(8)
    except OSError as e:
        raise HTTPException(status_code=422, detail=f'Could not open the uploaded file ({e}).')

    if head[:4] == b'PK\x03\x04':
        try:
            with zipfile.ZipFile(path) as z:
                names = set(z.namelist())
        except zipfile.BadZipFile:
            return 'unknown'
        if 'xl/workbook.bin' in names:
            return 'xlsb'
        if 'xl/workbook.xml' in names:
            return 'xlsx'
        return 'zip'
    if head == b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1':
        return 'xls'
    return 'unknown'


def _read_sheet(path):
    """First worksheet of `path` as a list of row tuples — .xlsx/.xlsm via openpyxl, .xlsb via
    pyxlsb. Both are supported because the planners' workbooks are routinely saved as Binary
    Workbook (.xlsb); openpyxl cannot open those at all, and the resulting unhandled
    InvalidFileException used to surface in the browser as
        Unexpected token 'I', "Internal S"... is not valid JSON
    — a 500 with a plain-text body, which said nothing about the real cause.

    WHICH READER IS CHOSEN BY CONTENT, not by extension — see _sniff_workbook for why the
    path's extension is always empty by the time it gets here.

    Raises HTTPException(422) with a readable message for anything unreadable."""
    kind = _sniff_workbook(path)

    if kind == 'xls':
        raise HTTPException(status_code=422, detail=(
            'This is a legacy .xls workbook (Excel 97-2003), which the engine cannot read. '
            'Open it in Excel and Save As "Excel Workbook (.xlsx)" or '
            '"Excel Binary Workbook (.xlsb)", then re-upload.'))
    if kind in ('unknown', 'zip'):
        raise HTTPException(status_code=422, detail=(
            'The uploaded file is not an Excel workbook — its contents do not look like '
            '.xlsx, .xlsm or .xlsb. Check the file opens in Excel, and that a .csv was not '
            'renamed to .xlsx, then re-upload.'))

    try:
        if kind == 'xlsb':
            from pyxlsb import open_workbook
            wb = open_workbook(path)
            with wb.get_sheet(1) as sh:
                return [tuple(c.v for c in row) for row in sh.rows()]
        # OPENED AS A FILE OBJECT, NOT BY NAME, AND THAT IS THE SECOND HALF OF THE BUG.
        # openpyxl.load_workbook() validates the FILENAME EXTENSION before it looks at a
        # single byte: given a path it checks os.path.splitext(...)[-1] against
        # {.xlsx,.xlsm,.xltx,.xltm} and raises InvalidFileException for anything else —
        # INCLUDING the empty extension every multer temp file has. So a perfectly valid
        # .xlsx was refused with
        #     openpyxl does not support file format, please check you can open it with
        #     Excel first. Supported formats are: .xlsx,.xlsm,.xltx,.xltm
        # which reads as "your file is broken" and is really "your file has no name".
        # MEASURED: a known-good .xlsx copied to an extension-less path fails by name and
        # reads fine by handle. Passing an open handle skips that check entirely and
        # openpyxl then decides from the content, which is what it should have done.
        # The rows are materialised INSIDE the with-block because read_only=True keeps
        # the handle open and iterates lazily.
        with open(path, 'rb') as fh:
            wb = openpyxl.load_workbook(fh, read_only=True, data_only=True)
            try:
                return list(wb[wb.sheetnames[0]].iter_rows(values_only=True))
            finally:
                wb.close()
    except HTTPException:
        raise
    except ImportError:
        raise HTTPException(status_code=422, detail=(
            'Cannot read .xlsb — the pyxlsb package is not installed on the engine. '
            'Save the file as .xlsx and re-upload.'))
    except Exception as e:
        raise HTTPException(status_code=422, detail=(
            f'Could not read the workbook ({type(e).__name__}: {e}). '
            'Expected an .xlsx / .xlsb NAT-MODEL file with two header rows.'))


@router.post('/import')
def nat_model_import(req: NMReq):
    months = [str(m).strip().upper()[:3] for m in (req.months or []) if str(m).strip()]
    months = [m for m in dict.fromkeys(months) if m in FY_MONTHS]
    periods = months or [' '.join((req.period or '').split()).strip().upper()[:30] or 'DEFAULT']

    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=422, detail='Uploaded file not found on the engine host.')
    rows = _read_sheet(req.file_path)
    if len(rows) < 3:
        raise HTTPException(status_code=422, detail=(
            f'The sheet has only {len(rows)} row(s). A NAT-MODEL file needs two header rows '
            'followed by data.'))
    # ── ONE header row or two? ───────────────────────────────────────────────────────
    # Assuming two unconditionally is what broke the OCT-2026 load. That file has a SINGLE
    # header row, so row 1 is its first DATA row — and the importer read that row's VALUES
    # as the column labels. The model columns were therefore keyed 0.125 / 0.125 / 0.25 /
    # 0.25 (LS_FACE SCRUB's numbers) instead of PUJA / NON PUJA / DIMAPUR / NAT NEW MODEL.
    # Because those numbers REPEAT, the de-dupe further down then dropped every column after
    # the first of each value — which is why uploading puja AND non-puja only landed puja.
    # The first data row was eaten as a header on top of that.
    #
    # Row 1 is a second header row when it is blank across the fixed columns (the planners'
    # files put a group banner on row 0 and the keys on row 1) or when it repeats the fixed
    # column NAMES (the shape /national-model/template emits). Anything else is data.
    _FIXED_NAMES = {'SEG', 'DIV', 'SUB DIV', 'NEW SUB DIV', 'SUBDIV', 'MAJ CAT', 'MAJCAT',
                    'MAJ_CAT', 'SSN', 'MAJ-STS', 'MAJ STS', 'MIN', 'MAXI', 'MAX', 'FEST'}
    h0 = list(rows[0])
    _r1 = list(rows[1])
    _two_headers = (all(v is None or str(v).strip() == '' for v in _r1[:5])
                    or any(_norm(v) in _FIXED_NAMES for v in _r1[:DIMSTART]))
    if _two_headers:
        h1, data = _r1, rows[2:]
    else:
        h1, data = [], rows[1:]
    logger.info('[nat-model] header rows=%d (row 1 read as %s)',
                2 if _two_headers else 1, 'a header' if _two_headers else 'the first data row')
    h0 = h0 or []; h1 = h1 or []
    maxcol = max(len(h0), len(h1))

    def hat(arr, i):
        return arr[i] if i < len(arr) else None

    # ── Locate MIN / MAXI and the start of the model block BY HEADER NAME ────────────
    # DIMSTART's fixed positions describe the TEMPLATE (SEG, DIV, SUB DIV, MAJ CAT, SSN,
    # MAJ-STS, MIN, MAXI). Real planner workbooks drift from it: the OCT-2026 file has no
    # MAJ-STS column and carries a FEST column instead, so MIN/MAX sit one to the left and
    # position 7 holds text. Read blind, that loaded the file's MAX into MIN_FIX and the word
    # 'PUJA' into MAX_FIX — which is why every OCT row came back with MAX_FIX = NULL.
    # Names first, documented positions only as the fallback, so both shapes load correctly.
    _MIN_NAMES = {'MIN', 'MIN FIX', 'MIN_FIX', 'MINI'}
    _MAX_NAMES = {'MAXI', 'MAX', 'MAX FIX', 'MAX_FIX'}

    def _find_col(names, default):
        """(index, found_by_name). The flag matters — see dim_start below."""
        for i in range(0, min(maxcol, DIMSTART + 2)):
            for row in (h1, h0):
                if _norm(hat(row, i)) in names:
                    return i, True
        return default, False

    min_i, _min_named = _find_col(_MIN_NAMES, 6)
    max_i, _max_named = _find_col(_MAX_NAMES, 7)

    # The model block starts immediately after MAXI — NOT at DIMSTART.
    # Flooring this at DIMSTART (8) was wrong the moment the fixed columns were located by
    # name: the OCT-2026 file has MIN at 6 and MAX at 7 (no MAJ-STS), so its model block
    # opens at column 8 — PUJA — and the floor stepped straight over it. Only NON PUJA and
    # DIMAPUR loaded, which is precisely "why is there no PUJA key?". DIMSTART is the
    # fallback for a file whose MIN/MAXI headings we could NOT read, nothing more.
    if _min_named and _max_named:
        dim_start = max(min_i, max_i) + 1
    else:
        dim_start = DIMSTART

    def _dim_label(i):
        """The DIM_KEY for model column `i`: the first header cell that reads as a LABEL.

        Preferring h1 outright was the defect. The template puts the keys on row 1 (state
        names) under a group banner on row 0, so h1-wins is right THERE — but the OCT-2026
        file inverts it: row 0 carries PUJA / NON PUJA / DIMAPUR / NAT NEW MODEL and row 1
        carries the numbers 0.125 / 0.125 / 0.25 / 0.25. Those numbers became the DIM_KEY,
        and because they REPEAT across columns the (majcat, key) de-dupe below then threw
        away every column after the first of each value — NON PUJA and NAT NEW MODEL were
        silently dropped, so an upload of both puja and non-puja only ever landed puja.
        A number is never a dimension key, so skip past one to the row that has a name.
        """
        for row in (h1, h0):
            lab = hat(row, i)
            if lab is None or str(lab).strip() == '':
                continue
            if _num(lab) is not None:      # a value, not a key — try the other header row
                continue
            return _norm(lab)
        return ''

    dimcols = []
    for i in range(dim_start, maxcol):
        lab = _dim_label(i)
        if lab:
            dimcols.append((i, lab))

    present = [i for i in range(dim_start, maxcol) if (hat(h0, i) or hat(h1, i))]
    flat = len(present) <= 1
    labels_join = ' '.join(k for _, k in dimcols)
    # WINTER AND PUJA ARE NOT EXCLUSIVE. The SEP-26 / OCT-26 workbooks carry the five
    # winter bands TWICE — once under a 'NON PUJA' banner, once under 'PUJA' — so the file
    # is dimensioned by both at once. The winter test used to run first and win outright,
    # which tagged those files WINTER; the banner-split below then produced composite keys
    # ('W>30%-PUJA') that the WINTER resolver never asks for, so every store missed, every
    # MIN/MAX/NAT_MODEL came back 0, and the load still reported success. Test for the
    # combination BEFORE either single dimension.
    has_winter = 'W>' in labels_join or 'W<=' in labels_join or 'W <' in labels_join
    has_puja = any('PUJA' in _norm(hat(h0, i) or '') or 'PUJA' in _norm(hat(h1, i) or '')
                   for i in range(dim_start, maxcol))
    if flat:
        dim_type = 'FLAT'
        dimcols = [(dim_start, 'ALL')]
    elif has_winter and has_puja:
        dim_type = 'WINTER_PUJA'
    elif has_winter:
        dim_type = 'WINTER'
    elif has_puja:
        dim_type = 'STATE_PUJA'
    else:
        dim_type = 'STATE'

    # ── A state that appears TWICE is split by its row-0 banner ─────────────────────────
    # THE puja bug. OCT-2026 lists KARNATAKA twice — col 19 under the banner 'PUJA' (16) and
    # col 20 under 'NON PUJA' (15). Row 1 alone labels both 'KARNATAKA', so the de-dupe below
    # kept the first and threw the second away: the non-puja figure never loaded, for that
    # state only. The banner is what separates them, and the file already spells the composite
    # out by hand where the planners remembered to — BIHAR-PUJA / BIHAR-NON PUJA sit in row 1
    # with a blank banner above.
    #
    # So compose the banner in ONLY where the bare label would collide. Doing it everywhere
    # would be wrong: most states carry a banner too ('MADHYA PRADESH' under 'NON PUJA'),
    # but they appear once, and turning that into 'MADHYA PRADESH-NON PUJA' would strand
    # every MP store — _resolve_dim_key tries '<STATE>-<PUJA_STAT>' then falls back to the
    # BARE state, which must still be there. Split only what is actually split.
    _by_label = {}
    for ci, dk in dimcols:
        _by_label.setdefault(dk, []).append(ci)
    _split = {k: v for k, v in _by_label.items() if len(v) > 1}
    if _split:
        _fixed = []
        for ci, dk in dimcols:
            if dk in _split:
                banner = _norm(hat(h0, ci))
                if banner and banner != dk and banner not in dk:
                    dk = f'{dk}-{banner}'
            _fixed.append((ci, dk))
        dimcols = _fixed
        logger.info('[nat-model] banner-split duplicated columns: %s -> %s',
                    sorted(_split), sorted({k for _, k in dimcols if '-' in k}))

    # Anything still colliding cannot be unpivoted without losing a column. Refuse rather
    # than silently keep the first — that silence is what hid the Karnataka drop.
    _still = {}
    for ci, dk in dimcols:
        _still.setdefault(dk, []).append(ci)
    _collide = {k: v for k, v in _still.items() if len(v) > 1}
    if _collide:
        _d = '; '.join(f"'{k}' from columns {', '.join(str(c + 1) for c in v)}"
                       for k, v in list(_collide.items())[:5])
        raise HTTPException(status_code=422, detail=(
            f'Two or more model columns carry the same name and no banner separates them — '
            f'{_d}. Give each column a distinct heading (or a PUJA / NON PUJA banner in the '
            'row above), or one would overwrite the other. Nothing was changed; '
            f'the existing {", ".join(periods)} data is untouched.'))

    # unpivot + dedupe by MAJ_CAT|DIM_KEY (the unique key within a period; SSN is an attribute)
    base = []
    seen = set()
    for r in data:
        div = str(hat(r, 1) or '').strip()
        sub = str(hat(r, 2) or '').strip()
        ssn = str(hat(r, 4) or '').strip()
        if not div or not sub or not ssn:
            continue
        majcat = str(hat(r, 3) or '').strip()
        mn = _num(hat(r, min_i)); mx = _num(hat(r, max_i))
        for ci, dk in dimcols:
            if (majcat, dk) in seen:
                continue
            seen.add((majcat, dk))
            base.append((dim_type, dk, div, sub, majcat, ssn, mn, mx, _num(hat(r, ci))))

    # Refuse to proceed on an empty parse: the DELETE below wipes the whole period, so a file
    # whose columns didn't line up would otherwise silently destroy a good load.
    if not base:
        raise HTTPException(status_code=422, detail=(
            f'No usable rows found ({len(data)} data row(s) read). Every row needs DIV, SUB DIV '
            'and SSN filled in columns 2, 3 and 5. Nothing was changed — '
            f'the existing {", ".join(periods)} data is untouched.'))

    # A whole column of NULLs means that column is not the one we think it is. The OCT-2026
    # load landed 878 rows with MAX_FIX NULL on every single one and MIN_FIX holding the
    # file's MAX — a misread the row count alone could never reveal, and the DELETE above had
    # already wiped a good period by then. Cheap to check, and it fails BEFORE the delete.
    _blank = [nm for nm, ix in (('MIN', 6), ('MAXI', 7))
              if all(b[ix] is None for b in base)]
    if _blank:
        _hdr = ' | '.join(f'{i + 1}:{_norm(hat(h1, i)) or _norm(hat(h0, i)) or "-"}'
                          for i in range(0, min(maxcol, dim_start + 4)))
        raise HTTPException(status_code=422, detail=(
            f'{" and ".join(_blank)} came back empty on all {len(base):,} rows — the fixed '
            f'columns do not line up. Reading MIN from column {min_i + 1} and MAXI from column '
            f'{max_i + 1}; headers found were [{_hdr}]. Rename those headings to MIN and MAXI '
            f'(or MAX) and re-upload. Nothing was changed — the existing '
            f'{", ".join(periods)} data is untouched.'))

    conn = get_connection(); cur = conn.cursor()
    cols = ['COMB', 'PERIOD', 'DIM_TYPE', 'DIM_KEY', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'MIN_FIX', 'MAX_FIX', 'NAT_MODEL']
    sql = f"INSERT INTO dbo.SPACE_PLAN_NAT_MODEL ({','.join(cols)}) VALUES ({','.join(['?'] * len(cols))})"
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    inserted = 0
    B = 5000
    for p in periods:
        cur.execute("DELETE FROM dbo.SPACE_PLAN_NAT_MODEL WHERE PERIOD = ?", p)
        conn.commit()
        recs = [(f"{p}|{b[4]}|{b[1]}", p, b[0], b[1], b[2], b[3], (b[4] or None), b[5], b[6], b[7], b[8])
                for b in base]
        for i in range(0, len(recs), B):
            chunk = recs[i:i + B]
            cur.executemany(sql, chunk); conn.commit(); inserted += len(chunk)
    cur.close(); conn.close()

    cats = len(set((x[2], x[3], x[4], x[5]) for x in base))
    dimkeys = sorted(set(x[1] for x in base))
    logger.info(f"[nat-model] {'+'.join(periods)} dim={dim_type} rows={inserted} cats={cats} keys={len(dimkeys)}")
    warning = _unresolvable_warning(dim_type, dimkeys)
    if warning:
        logger.warning('[nat-model] %s', warning)
    return {'ok': True, 'period': '+'.join(periods), 'periods': periods, 'dim_type': dim_type,
            'rows': inserted, 'rows_per_period': len(base),
            'categories': cats, 'dim_keys': dimkeys[:60], 'warning': warning}


def _fold_key(v):
    """Mirror of _norm_dim_key in algorithms/space_plan.py — separators dropped entirely."""
    import re as _re
    return _re.sub(r'[\s_-]+', '', str(v or '').strip().upper())


def _unresolvable_warning(dim_type, dimkeys):
    """'Loaded fine, matches nobody' is the worst outcome this importer can produce, and it
    is invisible: the rows are there, the row count looks healthy, and every store quietly
    takes MIN_FIX = MAX_FIX = 0 because no candidate key ever hits. That is exactly what the
    SEP-26 / OCT-26 winter x puja files did while they were being tagged WINTER.

    So after a load, ask the question the compute will ask: for each store, would any of the
    candidate keys _resolve_dim_key offers actually be present? Report the answer instead of
    leaving it to be discovered as a zeroed plan.

    Returns a message, or None when at least one store resolves. Never raises — a warning
    that broke a good load would be worse than the silence it replaces."""
    try:
        have = {_fold_key(k) for k in dimkeys}
        if not have:
            return None
        conn = get_connection(); cur = conn.cursor()
        try:
            cur.execute("""
                SELECT name FROM sys.columns
                WHERE object_id = OBJECT_ID('dbo.ST_MASTER')
                  AND name IN ('STATE','WINTER_GROUP','PUJA_STAT')""")
            cols = {r[0].upper() for r in cur.fetchall()}
            sel = ', '.join(c if c in cols else f"CAST('' AS NVARCHAR(50)) AS {c}"
                            for c in ('STATE', 'WINTER_GROUP', 'PUJA_STAT'))
            cur.execute(f'SELECT {sel} FROM dbo.ST_MASTER WITH (NOLOCK)')
            stores = cur.fetchall()
        finally:
            cur.close(); conn.close()
        if not stores:
            return None

        hit = 0
        for state, winter, puja in stores:
            state = (state or '').strip(); winter = (winter or '').strip(); puja = (puja or '').strip()
            if dim_type == 'FLAT':
                cands = ['ALL']
            elif dim_type == 'STATE':
                cands = [state, puja, 'ALL']
            elif dim_type == 'WINTER':
                cands = [winter, 'ALL']
            elif dim_type == 'WINTER_PUJA':
                cands = [f'{winter}-{puja}', winter, puja, 'ALL']
            elif dim_type == 'STATE_PUJA':
                cands = [f'{state}-{puja}', state, puja, 'ALL']
            else:
                cands = ['ALL']
            if any(_fold_key(c) in have for c in cands if c):
                hit += 1
        if hit:
            return (f'{len(stores) - hit} of {len(stores)} stores match no {dim_type} DIM_KEY in this '
                    f'file and will take MIN/MAX/NAT_MODEL = 0.') if hit < len(stores) else None
        return (f'LOADED BUT UNUSABLE: none of the {len(stores)} stores match any of the '
                f'{len(dimkeys)} {dim_type} DIM_KEY(s) in this file ({", ".join(dimkeys[:6])}'
                f'{"…" if len(dimkeys) > 6 else ""}), so every store would take '
                f'MIN/MAX/NAT_MODEL = 0. Check the model column headings against '
                f'ST_MASTER.STATE / WINTER_GROUP / PUJA_STAT.')
    except Exception as _e:
        logger.warning('[nat-model] resolvability check skipped: %s', _e)
        return None


@router.get('/periods')
def nat_model_periods():
    conn = get_connection(); cur = conn.cursor()
    out = []
    try:
        # A month is imported as REPLACE (its rows are deleted, then re-inserted), so
        # MAX(CREATED_AT) within a PERIOD is when that month was last loaded. Probed
        # rather than assumed: db-scripts/24 declares CREATED_AT, but on a database
        # that predates it an "invalid column name" would take the whole period list
        # down instead of just losing the timestamp.
        cur.execute("SELECT COL_LENGTH('dbo.SPACE_PLAN_NAT_MODEL','CREATED_AT')")
        has_ts = cur.fetchone()[0] is not None
        cur.execute(f"""
            SELECT PERIOD, MAX(DIM_TYPE) AS DIM_TYPE, COUNT(*) AS n,
                   COUNT(DISTINCT DIM_KEY) AS dimkeys,
                   COUNT(DISTINCT CONCAT(DIV,'|',SUB_DIV,'|',ISNULL(MAJ_CAT,''),'|',SSN)) AS cats
                   {', MAX(CREATED_AT) AS LOADED_AT' if has_ts else ''}
            FROM dbo.SPACE_PLAN_NAT_MODEL GROUP BY PERIOD ORDER BY PERIOD""")
        # Sent as a formatted string, not a datetime: FastAPI's JSON encoder emits a
        # naive datetime without a zone, and the browser then reads it as UTC — a
        # 09:41 IST load would render 5h30m early.
        out = [{'period': r.PERIOD, 'dim_type': r.DIM_TYPE, 'rows': r.n,
                'dimKeys': r.dimkeys, 'categories': r.cats,
                'loadedAt': (r.LOADED_AT.strftime('%Y-%m-%d %H:%M:%S')
                             if has_ts and r.LOADED_AT else None)}
               for r in cur.fetchall()]
    except Exception as e:
        logger.warning(f"[nat-model] periods failed: {e}")
    cur.close(); conn.close()
    return out
