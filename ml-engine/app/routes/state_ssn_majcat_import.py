"""
STATE x SSN x MAJ_CAT importer — POST /state-ssn-model/import-majcat

Loads sheet '03-SSN-2 MODEL MAJ' of

    NATIONAL MAJ_CAT MODEL (SEP-2026) 30-08-2026.xlsx

into dbo.STATE_SSN_MODEL with GRAIN='STATE_MAJ_CAT', beside the STATE x SSN rows
that state_ssn_model_import.py loads with GRAIN='STATE_SSN'. See
db-scripts/318_state_ssn_model_majcat.sql for the schema and
docs/STATE_SSN_MODEL_SPEC.md section 7 for the verified formulas.

WHY THIS IS A SEPARATE MODULE AND NOT A FLAG ON THE STATE-SSN IMPORTER
---------------------------------------------------------------------
The two sheets share a family resemblance and nothing else. Measured against the
30-08-2026 file:

  - The column layout is SHIFTED and EXTENDED. Col 30 is 'MANUAL VS AUTO FIX' on
    the STATE-SSN sheet and 'B&M VETT SEP' here. Reading this sheet with the
    other's fixed indices lands B&M's hand-entered vetting in the variance column.
  - Four labels appear TWICE in the same header row: 'STATE SSN MODEL' (20, 22),
    'DIV MODEL CONT%' (21, 23), 'BGT AUTO INT FIX' (28, 37) and
    'BGT AUTO FINAL FIX' (29, 38). A label->index dict silently keeps one of each.
    The pair at 37/38 is the POOJA variant, separated only by a banner on row 13.
  - The season domain is NINE (A OC PW S SSNL W + HW LW MW), not six.
  - The grain is (STATE, MAJ_CAT); SSN is an attribute, not part of the key.

Conventions still come from nat_model_import: the same reader, the same
'refuse before the DELETE' discipline, the same 422-with-a-readable-message.
"""
import logging
import os
import re
from typing import Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms import state_ssn_majcat_model as engine
from .nat_model_import import _norm, _num
from .state_ssn_model_import import STATE_ALIASES

logger = logging.getLogger(__name__)
router = APIRouter()

MODEL_TABLE = 'STATE_SSN_MODEL'
GRAIN = 'STATE_MAJ_CAT'
INSERT_BATCH = 5000

SHEET_NAME = '03-SSN-2 MODEL MAJ'
HDR_SCAN_ROWS = 60          # the header sits on row 15; scan generously, fail loudly
STATE_COL = 7               # header cell reads 'STATE'
MAJ_CAT_COL = 5             # header cell reads 'NEW MAJCAT'

# Row 13 banners that split the two auto-fix pairs. Matched on a NORMALISED
# header cell, so 'FOR POOJA' / 'FOR PUJA' both land.
POOJA_BANNER = re.compile(r'\bP[OU]+JA\b')
NON_POOJA_BANNER = re.compile(r'\bNON\s+P[OU]+JA\b')

# (label, which occurrence, column name). Occurrence is 0-based and only matters
# for the four duplicated labels; everything else is a single hit and asserts so.
# Labels are normalised (whitespace collapsed, upper-cased) before matching, which
# is what makes the embedded newlines in the real header ('W\nCONT%') harmless.
HIER_COLS = [
    ('SEG', 0, 'SEG'),
    ('DIV', 0, 'DIV'),
    ('REV DIV', 0, 'REV_DIV'),
    ('NEW SUB DIV', 0, 'SUB_DIV'),
    ('REV SUB DIV', 0, 'REV_SUB_DIV'),
    ('NEW MAJCAT', 0, 'MAJ_CAT'),
    ('SSN', 0, 'SSN'),
    ('STATE', 0, 'STATE'),
]

TEXT_COLS = ['MAJ_CAT_STATUS', 'POOJA_CATEGORY']

MODEL_COLS = [
    ('W CONT%', 0, 'W_CONT_PCT'),
    ('STATE GRP W CONT%', 0, 'STATE_GRP_W_CONT_PCT'),
    ('APF', 0, 'APF'),
    ('AVG DNSTY (7 FT)', 0, 'AVG_DNSTY_7FT'),
    ('PER PC AREA', 0, 'PER_PC_AREA'),
    ('ASP', 0, 'ASP'),
    ('ACP', 0, 'ACP'),
    ('STK PSF', 0, 'STK_PSF'),
    ('MIN PSF ACH%', 0, 'MIN_PSF_ACH_PCT'),
    ('MAJ CAT STATUS', 0, 'MAJ_CAT_STATUS'),
    ('POOJA CATEGORY BY B&M', 0, 'POOJA_CATEGORY'),
    # First 'STATE SSN MODEL' is the DIVISION budget (500 x DIV MODEL CONT%);
    # the SECOND is this row's state-season budget and equals STATE_SSN_FIX on
    # the STATE-SSN plane. Getting these the wrong way round silently rescales
    # every allocation, so both are mapped explicitly rather than by first-hit.
    ('STATE SSN MODEL', 0, 'DIV_FIX_BUDGET'),
    ('DIV MODEL CONT%', 0, 'DIV_MODEL_CONT_PCT'),
    ('STATE SSN MODEL', 1, 'STATE_SSN_FIX'),
    ('NEW (MIN)', 0, 'NEW_MIN'),
    ('NEW (MAX)', 0, 'NEW_MAX'),
    ('SUB-DIV BTM-UP', 0, 'SUB_DIV_BTM_UP'),
    ('SUB-DIV % IN DIV', 0, 'SUB_DIV_PCT_IN_DIV'),
    ('BGT AUTO INT FIX', 0, 'BGT_AUTO_INT_FIX'),          # NON POOJA
    ('BGT AUTO FINAL FIX', 0, 'BGT_AUTO_FINAL_FIX'),      # NON POOJA
    ('RMN FIX', 0, 'RMN_FIX'),
    ('FINAL VETT', 0, 'FINAL_VETT'),
    ('INT FIX', 0, 'INT_FIX'),
    ('ALGO-1', 0, 'ALGO_1'),
    ('FINAL MODEL FIX', 0, 'FINAL_MODEL_FIX'),
    ('FINAL MODEL FIX CONT%', 0, 'FINAL_MODEL_FIX_CONT_PCT'),
    ('BGT AUTO INT FIX', 1, 'BGT_AUTO_INT_FIX_POOJA'),    # POOJA
    ('BGT AUTO FINAL FIX', 1, 'BGT_AUTO_FINAL_FIX_POOJA'),  # POOJA
    ('CHECK SUB DIV', 0, 'CHECK_SUB_DIV'),
]

# 'B&M VETT SEP' carries the month in the label, so it is matched on a prefix
# rather than a literal — next quarter's file says 'B&M VETT DEC'. Same reason
# the REF block titles are parsed and not hardcoded.
BM_VETT_PREFIX = 'B&M VETT'

# Columns the engine derives. Parsed from the file only to reconcile against;
# what gets stored is always the recomputed value.
DERIVED = ['BGT_AUTO_FINAL_FIX', 'BGT_AUTO_FINAL_FIX_POOJA', 'INT_FIX',
           'RMN_FIX', 'ALGO_1', 'FINAL_MODEL_FIX_CONT_PCT']

DB_COLS = (['PERIOD', 'GRAIN', 'STATE', 'SRC_STATE', 'SSN', 'COMB_KEY',
            'SEG', 'DIV', 'REV_DIV', 'SUB_DIV', 'REV_SUB_DIV', 'MAJ_CAT',
            'W_CONT_PCT', 'STATE_GRP_W_CONT_PCT', 'APF', 'AVG_DNSTY_7FT',
            'PER_PC_AREA', 'ASP', 'ACP', 'STK_PSF', 'MIN_PSF_ACH_PCT',
            'MAJ_CAT_STATUS', 'POOJA_CATEGORY', 'DIV_FIX_BUDGET',
            'DIV_MODEL_CONT_PCT', 'STATE_SSN_FIX', 'NEW_MIN', 'NEW_MAX',
            'SUB_DIV_BTM_UP', 'SUB_DIV_PCT_IN_DIV', 'BGT_AUTO_INT_FIX',
            'BGT_AUTO_FINAL_FIX', 'BM_VETT', 'RMN_FIX', 'FINAL_VETT', 'INT_FIX',
            'ALGO_1', 'FINAL_MODEL_FIX', 'FINAL_MODEL_FIX_CONT_PCT',
            'BGT_AUTO_INT_FIX_POOJA', 'BGT_AUTO_FINAL_FIX_POOJA',
            'CHECK_SUB_DIV', 'SRC_FILE'])


class MajImportReq(BaseModel):
    file_path: str
    period: str = ''
    sheet: Optional[str] = None
    # Refuse the load when the maj-cat budgets disagree with the STATE-SSN plane.
    # On by default: a mismatch means the two planes came from different files,
    # which is the one failure here that row counts cannot reveal.
    require_state_plane: bool = True


def _read_named_sheet(path: str, sheet: str):
    """The named worksheet as a list of row tuples.

    nat_model_import._read_sheet reads the FIRST sheet, which is right for the
    single-sheet STATE-SSN extract and wrong here: this workbook has nine sheets
    and '03-SSN-2 MODEL MAJ' is the third. Reading sheet 0 would silently load
    '01-SSN-2 MODEL DIV' — a real sheet, with plausible numbers, at the wrong
    grain. Same .xlsb/.xlsx dispatch and the same readable 422 otherwise.
    """
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == '.xlsb':
            from pyxlsb import open_workbook
            wb = open_workbook(path)
            names = wb.sheets
            if sheet not in names:
                raise HTTPException(status_code=422, detail=(
                    f'The workbook has no sheet named {sheet!r}. It contains: '
                    f'{", ".join(names[:12])}.'))
            with wb.get_sheet(names.index(sheet) + 1) as sh:
                return [tuple(c.v for c in row) for row in sh.rows()]
        import openpyxl
# Opened as a HANDLE, not by name: openpyxl validates the filename EXTENSION before
        # reading a byte, and every uploaded file reaches us as a multer temp path with NO
        # extension - so a valid .xlsx was refused as an unsupported format. See the long
        # note in nat_model_import._read_sheet.
        _fh = open(path, 'rb')
        wb = openpyxl.load_workbook(_fh, read_only=True, data_only=True)
        try:
            if sheet not in wb.sheetnames:
                raise HTTPException(status_code=422, detail=(
                    f'The workbook has no sheet named {sheet!r}. It contains: '
                    f'{", ".join(wb.sheetnames[:12])}.'))
            return list(wb[sheet].iter_rows(values_only=True))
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
            f'Could not read the workbook ({type(e).__name__}: {e}). Expected the '
            f'NATIONAL MAJ_CAT MODEL file with a {sheet!r} sheet.'))


def _cell(row, i):
    return row[i] if row is not None and i < len(row) else None


def _find_header(rows):
    """(header_row_index, first_data_row_index).

    Located by CONTENT: the header is the first row carrying 'STATE' in col 7 and
    'NEW MAJCAT' in col 5. In the 30-08-2026 file that is row 15, with the
    sub-header on 16, two summary rows on 17-18 and an all-zero scaffold row on
    19 — but none of those positions are assumed. The data start is found by
    scanning forward for the first row with a real STATE and MAJ_CAT, which skips
    all four regardless of how many there are next quarter.
    """
    hdr_ix = None
    for i, r in enumerate(rows[:HDR_SCAN_ROWS]):
        if _norm(_cell(r, STATE_COL)) == 'STATE' and 'MAJCAT' in _norm(_cell(r, MAJ_CAT_COL)):
            hdr_ix = i
            break
    if hdr_ix is None:
        raise HTTPException(status_code=422, detail=(
            f'No header row found in the first {HDR_SCAN_ROWS} rows — expected a row '
            f"with 'STATE' in column {STATE_COL + 1} and 'NEW MAJCAT' in column "
            f'{MAJ_CAT_COL + 1}. Is this the {SHEET_NAME!r} sheet?'))

    for i in range(hdr_ix + 1, min(len(rows), hdr_ix + HDR_SCAN_ROWS)):
        st, mc = _cell(rows[i], STATE_COL), _cell(rows[i], MAJ_CAT_COL)
        if (isinstance(st, str) and st.strip() and isinstance(mc, str) and mc.strip()):
            return hdr_ix, i
    raise HTTPException(status_code=422, detail=(
        f'Found the header on row {hdr_ix + 1} but no data row after it.'))


def _index_labels(hdr, sub) -> Dict[str, List[int]]:
    """label -> [column indices, in order]. The sub-header fills in only where the
    main header is blank, so a label never shadows a different one below it."""
    out: Dict[str, List[int]] = {}
    width = max(len(hdr or ()), len(sub or ()))
    for i in range(width):
        lab = _norm(_cell(hdr, i)) or _norm(_cell(sub, i))
        if lab:
            out.setdefault(lab, []).append(i)
    return out


def _resolve(labels: Dict[str, List[int]], spec, what: str) -> Dict[str, int]:
    """Map column names to indices, failing loudly on anything missing.

    Reporting every missing label at once matters: a planner who renamed two
    headings should not have to re-upload four times to discover that.
    """
    out, missing = {}, []
    for label, occ, name in spec:
        hits = labels.get(label, [])
        if len(hits) <= occ:
            missing.append(f'{label!r}' + (f' (occurrence {occ + 1})' if occ else ''))
            continue
        out[name] = hits[occ]
    if missing:
        raise HTTPException(status_code=422, detail=(
            f'{what} column(s) not found in the header: {", ".join(missing)}. '
            f'Nothing was changed. Rename the heading(s) back, or update '
            f'state_ssn_majcat_import.MODEL_COLS if the file has genuinely changed shape.'))
    return out


def _resolve_pooja(rows, hdr_ix, idx: Dict[str, int]) -> None:
    """Confirm the second BGT AUTO pair really is the POOJA one.

    Row 13 of the file banners cols 28-29 'FOR NON POOJA' and col 37 'FOR POOJA'.
    Occurrence order alone would put POOJA second by luck; this checks it. If a
    future file swaps the blocks, this raises instead of quietly inverting the
    pooja and non-pooja allocations — which nothing downstream would catch, since
    both renormalise to the same 500.
    """
    banner_row = None
    for i in range(max(0, hdr_ix - 4), hdr_ix):
        cells = [_norm(c) for c in (rows[i] or ()) if c is not None]
        if any(POOJA_BANNER.search(c) for c in cells):
            banner_row = rows[i]
            break
    if banner_row is None:
        logger.warning('[state-ssn-maj] no POOJA banner row found above the header; '
                       'trusting occurrence order for the auto-fix pairs')
        return

    pooja_at, non_pooja_at = [], []
    for i in range(len(banner_row)):
        c = _norm(_cell(banner_row, i))
        if not c:
            continue
        if NON_POOJA_BANNER.search(c):
            non_pooja_at.append(i)
        elif POOJA_BANNER.search(c):
            pooja_at.append(i)
    if not pooja_at:
        return
    first_pooja = min(pooja_at)
    if idx['BGT_AUTO_INT_FIX_POOJA'] < first_pooja:
        raise HTTPException(status_code=422, detail=(
            f"The POOJA banner starts at column {first_pooja + 1} but the second "
            f"'BGT AUTO INT FIX' sits at column {idx['BGT_AUTO_INT_FIX_POOJA'] + 1}, "
            f'before it. The pooja and non-pooja blocks appear to have been swapped; '
            f'refusing rather than loading them the wrong way round. Nothing was changed.'))
    if non_pooja_at and idx['BGT_AUTO_INT_FIX'] < min(non_pooja_at):
        logger.warning('[state-ssn-maj] non-pooja auto-fix (col %d) sits before its '
                       'banner (col %d)', idx['BGT_AUTO_INT_FIX'] + 1, min(non_pooja_at) + 1)


def parse_workbook(path: str, sheet: Optional[str] = None):
    """(rows, meta). Pure — touches no database.

    Every guard runs here, before the caller opens a transaction, because the load
    DELETEs the whole period+grain before inserting. A file that parses wrong must
    be refused while the existing rows are still intact.
    """
    sheet = sheet or SHEET_NAME
    raw = _read_named_sheet(path, sheet)
    if len(raw) < 3:
        raise HTTPException(status_code=422, detail=(
            f'Sheet {sheet!r} has only {len(raw)} row(s).'))

    hdr_ix, data_ix = _find_header(raw)
    hdr = raw[hdr_ix]
    sub = raw[hdr_ix + 1] if hdr_ix + 1 < len(raw) else ()
    labels = _index_labels(hdr, sub)

    idx = _resolve(labels, HIER_COLS, 'Hierarchy')
    idx.update(_resolve(labels, MODEL_COLS, 'Model'))

    # 'B&M VETT SEP' -> matched on its prefix, so the month can move.
    bm = [ix for lab, hits in labels.items() if lab.startswith(BM_VETT_PREFIX)
          for ix in hits]
    if not bm:
        raise HTTPException(status_code=422, detail=(
            f"No column starting {BM_VETT_PREFIX!r} found in the header. That is the "
            f"hand-entered B&M vetting, and ALGO-1 is wrong without it. Nothing was "
            f'changed.'))
    idx['BM_VETT'] = bm[0]
    _resolve_pooja(raw, hdr_ix, idx)

    out: List[dict] = []
    unmapped: Dict[str, int] = {}
    for r in raw[data_ix:]:
        st_raw = _cell(r, idx['STATE'])
        mc_raw = _cell(r, idx['MAJ_CAT'])
        if not (isinstance(st_raw, str) and st_raw.strip()):
            continue
        if not (isinstance(mc_raw, str) and mc_raw.strip()):
            continue
        src_state = st_raw.strip()
        state = STATE_ALIASES.get(_norm(src_state), _norm(src_state))
        d = {'SRC_STATE': src_state, 'STATE': state,
             'MAJ_CAT': mc_raw.strip(),
             'SSN': _norm(_cell(r, idx['SSN']))}
        for name, i in idx.items():
            if name in ('STATE', 'MAJ_CAT', 'SSN'):
                continue
            v = _cell(r, i)
            if name in ('SEG', 'DIV', 'REV_DIV', 'SUB_DIV', 'REV_SUB_DIV') or name in TEXT_COLS:
                d[name] = (str(v).strip() or None) if v is not None else None
            else:
                d[name] = _num(v)
        # Rebuilt, never trusted from the file — same rule as the STATE-SSN plane.
        d['COMB_KEY'] = f"{state}{d['MAJ_CAT']}"
        out.append(d)

    if not out:
        raise HTTPException(status_code=422, detail=(
            f'No usable rows found below row {data_ix + 1}. Every row needs a STATE '
            f'and a NEW MAJCAT. Nothing was changed.'))

    dupes = {}
    for d in out:
        k = (d['STATE'], d['MAJ_CAT'])
        dupes[k] = dupes.get(k, 0) + 1
    collide = {k: n for k, n in dupes.items() if n > 1}
    if collide:
        sample = '; '.join(f'{s} / {m} x{n}' for (s, m), n in list(collide.items())[:5])
        raise HTTPException(status_code=422, detail=(
            f'(STATE, MAJ_CAT) is not unique — {len(collide)} duplicated key(s): '
            f'{sample}. That key is the table\'s unique index, so the load would '
            f'fail halfway. Nothing was changed.'))

    meta = {'sheet': sheet, 'header_row': hdr_ix + 1, 'data_start_row': data_ix + 1,
            'columns': {k: v + 1 for k, v in sorted(idx.items())},
            'rows_parsed': len(out), 'unmapped_states': unmapped}
    return out, meta


def _resolve_states(rows) -> Dict[str, str]:
    """Validate every STATE against a live ST_MASTER, and fail the import on a miss.

    A dropped state silently loses its entire allocation — the most expensive
    failure mode here — so this is an error, never a filter.
    """
    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.execute('SELECT DISTINCT STATE FROM dbo.ST_MASTER WHERE STATE IS NOT NULL')
        known = {_norm(r[0]) for r in cur.fetchall() if r[0]}
    finally:
        cur.close()
        conn.close()
    if not known:
        raise HTTPException(status_code=422, detail=(
            'dbo.ST_MASTER returned no STATE values, so no state could be validated. '
            'Nothing was changed.'))
    seen = {}
    for r in rows:
        seen.setdefault(r['STATE'], r['SRC_STATE'])
    missing = {st: src for st, src in seen.items() if st not in known}
    if missing:
        sample = '; '.join(f'{src!r} -> {st!r}' for st, src in list(missing.items())[:8])
        raise HTTPException(status_code=422, detail=(
            f'{len(missing)} state(s) in the file do not match dbo.ST_MASTER: {sample}. '
            f'Add them to state_ssn_model_import.STATE_ALIASES. Nothing was changed — '
            f'a dropped state would lose its whole allocation silently.'))
    return seen


def _state_plane(period: str) -> List[dict]:
    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.execute(f"""SELECT STATE, SSN, STATE_SSN_FIX FROM dbo.{MODEL_TABLE}
                         WHERE PERIOD = ? AND GRAIN = 'STATE_SSN'""", period)
        return [{'STATE': r[0], 'SSN': r[1],
                 'STATE_SSN_FIX': float(r[2]) if r[2] is not None else 0.0}
                for r in cur.fetchall()]
    finally:
        cur.close()
        conn.close()


@router.post('/import-majcat')
def state_ssn_majcat_import(req: MajImportReq):
    period = ' '.join((req.period or '').split()).strip().upper()[:30] or 'DEFAULT'
    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=422, detail='Uploaded file not found on the engine host.')

    rows, meta = parse_workbook(req.file_path, req.sheet)
    _resolve_states(rows)

    # Keep the file's own answers so the response can report how far the engine
    # drifted from them, then recompute from inputs alone.
    from_file = [{c: engine._f(r.get(c)) for c in DERIVED} for r in rows]
    order = {id(r): i for i, r in enumerate(rows)}
    computed = engine.compute_all(rows)

    recon = {}
    for c in DERIVED:
        worst, where = 0.0, None
        for r in computed:
            d = abs(engine._f(r.get(c)) - from_file[order[id(r)]][c])
            if d > worst:
                worst, where = d, f"{r['STATE']} / {r['SSN']} / {r['MAJ_CAT']}"
        recon[c] = {'max_abs_diff': worst, 'worst_row': where}

    findings = engine.validate_all(computed)

    state_rows = _state_plane(period)
    if state_rows:
        findings.extend(engine.check_against_state_plane(computed, state_rows))
    else:
        findings.append({'level': 'error' if req.require_state_plane else 'warn',
                         'code': 'state_plane_missing', 'state': None,
                         'message': (f'No GRAIN=STATE_SSN rows for period {period!r}. '
                                     f'Load the STATE-SSN workbook first, or the maj-cat '
                                     f'budgets cannot be checked against anything.')})

    errors = [f for f in findings if f['level'] == 'error']
    if errors and req.require_state_plane:
        raise HTTPException(status_code=422, detail={
            'message': (f'{len(errors)} invariant error(s); nothing was changed. The '
                        f'existing {period} data is untouched.'),
            'errors': errors[:20], 'reconciliation': recon, 'meta': meta})

    conn = get_connection()
    cur = conn.cursor()
    try:
        cur.fast_executemany = True
    except Exception:
        pass
    sql = (f"INSERT INTO dbo.{MODEL_TABLE} ({','.join(DB_COLS)}) "
           f"VALUES ({','.join(['?'] * len(DB_COLS))})")
    inserted = 0
    try:
        cur.execute(f"DELETE FROM dbo.{MODEL_TABLE} WHERE PERIOD = ? AND GRAIN = ?",
                    period, GRAIN)
        conn.commit()
        recs = []
        for r in computed:
            r['PERIOD'] = period
            r['GRAIN'] = GRAIN
            r['SRC_FILE'] = req.file_path[:400]
            recs.append(tuple(r.get(c) for c in DB_COLS))
        for i in range(0, len(recs), INSERT_BATCH):
            chunk = recs[i:i + INSERT_BATCH]
            cur.executemany(sql, chunk)
            conn.commit()
            inserted += len(chunk)
    finally:
        cur.close()
        conn.close()

    logger.info('[state-ssn-maj] %s rows=%d states=%d majcats=%d errors=%d warns=%d',
                period, inserted, len({r['STATE'] for r in computed}),
                len({r['MAJ_CAT'] for r in computed}),
                len(errors), len(findings) - len(errors))
    return {
        'ok': True, 'period': period, 'grain': GRAIN, 'rows': inserted,
        'states': len({r['STATE'] for r in computed}),
        'maj_cats': len({r['MAJ_CAT'] for r in computed}),
        'seasons': sorted({r['SSN'] for r in computed}),
        'norm_groups': len({engine.norm_group_key(r) for r in computed}),
        'reconciliation': recon,
        'errors': [f for f in findings if f['level'] == 'error'],
        'warnings': [f for f in findings if f['level'] == 'warn'],
        'meta': meta,
    }
