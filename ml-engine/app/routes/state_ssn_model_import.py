"""
STATE-SSN MODEL CONT% importer — POST /state-ssn-model/import

Reads the planners' "STATE-SSN MODEL CONT%.xlsb" (sheet "03-SSN-2 STATE-SSN MODEL"),
loads the 132 STATE x SSN model rows into dbo.STATE_SSN_MODEL and the four 32-measure
reference blocks into dbo.STATE_SSN_MODEL_REF, both tagged with a caller-supplied
PERIOD, and returns a STRUCTURED VALIDATION SUMMARY the UI renders as a panel.

Conventions are lifted from nat_model_import.py deliberately — same _read_sheet
(pyxlsb for .xlsb, openpyxl for .xlsx/.xlsm, readable 422 rather than a bare 500),
same PERIOD-tagged DELETE-then-bulk-insert, same fast_executemany + 5000-row
batching, and the same habit of REFUSING THE LOAD BEFORE THE DELETE whenever the
parse looks wrong, so a mis-shaped file cannot destroy a good period.

The tables are deliberately NOT named SPACE_PLAN_* and nothing in the space plan
reads them — see the isolation note at the top of db-scripts/315_state_ssn_model.sql.

Specification: docs/STATE_SSN_MODEL_SPEC.md.
"""
import os
import re
import logging
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..db import get_connection
from ..algorithms.state_ssn_model import (compute_all, validate_all, reconcile,
                                          OUTPUT_COLS, SSN_ORDER)
from .nat_model_import import _read_sheet, _norm, _num   # shared workbook reader — see module docstring

logger = logging.getLogger(__name__)
router = APIRouter()

MODEL_TABLE = 'STATE_SSN_MODEL'
REF_TABLE = 'STATE_SSN_MODEL_REF'
INSERT_BATCH = 5000

# ── Sheet geometry, all located BY CONTENT, never by a fixed index ──────────────
# The 29-08-2026 file puts the main header on row 15 and the sub-header on row 16,
# but the sheet is 19,226 rows tall with only 133 carrying data, so nothing here may
# be sized off the row count or pinned to a row number. The anchor is the literal
# 'STATE' in column 7 of the main header row.
STATE_COL = 7          # main header cell reads 'STATE'
SSN_COL = 6            # the season. Col 8 repeats it but is ALSO filled on the
                       # all-zero scaffold row, so col 6 is the one to read.
COMB_COL = 16          # STATE||SSN join key. Rebuilt on load, never trusted.
MODEL_FIRST_COL = 17   # 'NAT-DIV MODEL'
HDR_SCAN_ROWS = 60     # the header is on row 15; scan generously, then give up loudly.

# ── PART-B product hierarchy (sheet cols 0-5) ──────────────────────────────────
# Empty on all 132 rows of this extract — it is the STATE x SSN slice of a larger
# maj-cat model — but carried so the same importer loads a MAJ_CAT-grain file later.
HIER_COLS = [(0, 'SEG'), (1, 'DIV'), (2, 'REV_DIV'), (3, 'SUB_DIV'),
             (4, 'REV_SUB_DIV'), (5, 'MAJ_CAT')]

# ── Model columns 17-38: (sheet column, DB column, verbatim Excel label) ────────
# The label is what the UI shows and what a planner searches for in the workbook.
# Note FINAL MODEL FIX CONT% (34): the name says percentage, the data is an absolute
# hand-vetted fix. Neither the column name nor the label is "corrected" here.
MODEL_COLS = [
    (17, 'NAT_DIV_MODEL',                'NAT-DIV MODEL'),
    (18, 'STATE_SSN_AUTO_FIX',           'STATE-SSN AUTO FIX'),
    (19, 'STATE_SSN_AUTO_CONT_PCT',      'STATE-SSN AUTO CONT%'),
    (20, 'MANUAL_W_CONT_PCT',            'MANUAL W CONT% BY GAURAV SIR'),
    (21, 'RMN_STATE_SSN_CONT_PCT',       'RMN STATE SSN CONT%'),
    (22, 'FINAL_REV_STATE_SSN_CONT_PCT', 'FINAL REV STATE SSN CONT%'),
    (23, 'DIV_MODEL_CONT_PCT',           'DIV MODEL CONT%'),
    (24, 'NEW_MIN',                      'NEW (MIN)'),
    (25, 'NEW_MAX',                      'NEW (MAX)'),
    (26, 'SUB_DIV_BTM_UP',               'SUB-DIV BTM-UP'),
    (27, 'STATE_SSN_FIX',                'STATE SSN FIX'),
    (28, 'BGT_AUTO_INT_FIX',             'BGT AUTO INT FIX'),
    (29, 'BGT_AUTO_FINAL_FIX',           'BGT AUTO FINAL FIX'),
    (30, 'MANUAL_VS_AUTO_FIX',           'MANUAL VS AUTO FIX'),
    (31, 'FINAL_VETT',                   'FINAL VETT'),
    (32, 'INT_FIX',                      'INT FIX'),
    (33, 'MODEL_VS_AUTO_PCT',            'MODEL VS AUTO %'),
    (34, 'FINAL_MODEL_FIX_CONT_PCT',     'FINAL MODEL FIX CONT%'),
    (35, 'BTM_UP_FINAL_NAT_MODEL',       'BTM-UP FINAL NAT MODEL'),
    (36, 'DIV_MODLE_DIFF',               'DIV MODLE DIFF'),
    (38, 'CHECK_SUB_DIV',                'CHECK SUB DIV'),
]

# ── The 32 reference measures, in sheet order (row 16) ─────────────────────────
# Four names begin with '0001', which cannot start a SQL identifier, so the prefix
# becomes a suffix. See db-scripts/316_state_ssn_model_ref.sql.
REF_MEASURES = [
    ('FIX', 'FIX'), ('DISP_AREA', 'DISP AREA'),
    ('AVG_Q_0001', '0001 AVG-Q'), ('AVG_V_0001', '0001 AVG-V'),
    ('OP_Q_0001', '0001 OP-Q'), ('OP_V_0001', '0001 OP-V'),
    ('CL_Q_0001', '0001 CL-Q'), ('CL_V_0001', '0001 CL-V'),
    ('SALES_Q', 'SALES-Q'), ('SALES_V', 'SALES-V'), ('GM_V', 'GM-V'), ('GM_PCT', 'GM%'),
    ('STR', 'STR'), ('STK_PSF_VAL', 'STK PSF-VAL'),
    ('FIX_CONT_PCT', 'FIX CONT%'), ('STOCK_CONT_PCT', 'STOCK CONT%'),
    ('SALE_CONT_PCT', 'SALE CONT%'), ('ST_CNT_PER_STATE', 'ST-CNT PER STATE'),
    ('AVG_FIX', 'AVG FIX'), ('AREA_PER_STORE', 'AREA PER STORE'),
    ('SALE_V_PER_STORE', 'SALE-V PER STORE'), ('GM_V_PER_STORE', 'GM-V PER STORE'),
    ('GP_PSF', 'GP PSF'), ('CO_GP_PSF', 'CO-GP PSF'), ('GP_PSF_ACH_PCT', 'GP-PSF ACH%'),
    ('SALE_PSF', 'SALE PSF'), ('CO_SALE_PSF', 'CO-SALE PSF'),
    ('SALE_PSF_ACH_PCT', 'SALE-PSF ACH%'),
    ('AUTO_FIX', 'AUTO-FIX'), ('AUTO_FIX_CONT_PCT', 'AUTO-FIX CONT%'),
    ('REV_FIX', 'REV-FIX'), ('REV_CONT_PCT', 'REV CONT%'),
]

# A block title: "REF-1 LYSP (SEP-25)". The month is NOT hardcoded anywhere — next
# quarter's file says (DEC-25) and must parse without a code change.
REF_TITLE_RE = re.compile(r'^REF\s*-?\s*(\d+)\s+([A-Z]+)\s*\(\s*([^)]+?)\s*\)\s*$')


# ══════════════════════════════════════════════════════════════════════════════
# STATE ALIASES — one named constant, and the import FAILS on any unmapped state
# ══════════════════════════════════════════════════════════════════════════════
# WHY THIS MATTERS MORE THAN ANY OTHER CHECK HERE: a state that does not resolve is
# a state that silently vanishes, taking its entire 500-unit allocation — 4.5% of the
# 11,000 national budget — with it, and the load still reports "ok". That is the most
# expensive failure mode in this module, so an unmapped state is a hard error.
#
# MEASURED CORRECTION TO THE SPEC. The specification states that MAHARASTRA (one H),
# MEGHALYA (missing A) and W.B (abbreviated) "do not match dbo.ST_MASTER". Against
# this database they DO: ST_MASTER holds 30 distinct STATE values and MAHARASTRA,
# MEGHALYA, W.B and UP are all present verbatim — ST_MASTER carries the planners'
# spellings, not the textbook ones. All 22 workbook states resolve untranslated.
#
# The map is kept, and points the OTHER way, because that is the drift that can
# actually happen: someone tidies next quarter's workbook to MAHARASHTRA / WEST
# BENGAL / UTTAR PRADESH and the load must still find the state. Everything is
# resolved against a live SELECT DISTINCT STATE FROM dbo.ST_MASTER rather than a
# frozen list, so the day ST_MASTER is re-spelled this keeps working.
STATE_ALIASES = {
    # textbook spelling (a tidied future file) -> the spelling ST_MASTER uses
    'MAHARASHTRA': 'MAHARASTRA',
    'MEGHALAYA': 'MEGHALYA',
    'WEST BENGAL': 'W.B',
    'WB': 'W.B',
    'W B': 'W.B',
    'W.B.': 'W.B',
    'UTTAR PRADESH': 'UP',
    'U.P': 'UP',
    'U.P.': 'UP',
    'UTTARANCHAL': 'UTTARAKHAND',
    'ORISSA': 'ODISHA',
    'CHATTISGARH': 'CHHATTISGARH',
    'JAMMU AND KASHMIR': 'JAMMU & KASHMIR',
    'J&K': 'JAMMU & KASHMIR',
    'PONDICHERRY': 'PUDUCHERRY',
    'GUJARAT': 'GUJRAT',        # ST_MASTER's own spelling
    'DELHI NCR': 'DELHI',
    'NEW DELHI': 'DELHI',
}


class SSMImportReq(BaseModel):
    file_path: str
    period: str = ''
    # 'reconcile_only': parse, compute, validate and report — write nothing. The card's
    # dry-run, so a planner can see the validation panel before touching a live period.
    reconcile_only: bool = False
    saved_by: Optional[str] = None


def _cell(row, i):
    return row[i] if i < len(row) else None


def _val(v):
    """A model/reference cell as a float, or None.

    '0x17' and friends are Excel ERROR SENTINELS as pyxlsb surfaces them (cols 35-38
    carry them on the scaffold row). Any '0x..' string is data-absent, not a number."""
    if isinstance(v, str):
        s = v.strip()
        if not s or re.fullmatch(r'0x[0-9A-Fa-f]{1,4}', s):
            return None
    return _num(v)


def _txt(v):
    s = _norm(v)
    return s or None


def _find_header(rows):
    """(header_row_index, sub_header_row_index). Located by content: the first row whose
    column 7 is the literal 'STATE'. Never by a fixed index — the banner rows above it
    move between files."""
    for i, r in enumerate(rows[:HDR_SCAN_ROWS]):
        if _norm(_cell(r, STATE_COL)) == 'STATE':
            return i, i + 1
    raise HTTPException(status_code=422, detail=(
        f"Could not find the header row: no row in the first {HDR_SCAN_ROWS} has the "
        f"word 'STATE' in column {STATE_COL + 1}. This does not look like a "
        "STATE-SSN MODEL CONT% workbook. Nothing was changed."))


def _find_ref_blocks(hdr, sub):
    """The reference blocks, located by their row-15 titles.

    Returns [{slot, label, kind, period, col, n}] — `col` is the block's first column
    and `n` how many measures it actually carries, counted off the sub-header row
    rather than assumed to be 32. Hardcoding 40/73/106/139 (or the month names) is what
    breaks on next quarter's file."""
    blocks = []
    for c in range(len(hdr)):
        m = REF_TITLE_RE.match(_norm(_cell(hdr, c)))
        if not m:
            continue
        slot, kind, period = int(m.group(1)), m.group(2), m.group(3)
        n = 0
        while c + n < len(sub) and _norm(_cell(sub, c + n)):
            n += 1
        blocks.append({'slot': slot, 'label': ' '.join(str(_cell(hdr, c)).split()),
                       'kind': kind, 'period': period, 'col': c, 'n': n})
    return blocks


def _period_from_title(rows, hdr_ix):
    """The plan period as the title banner states it, e.g. 'MAJ_CAT MODEL JUL TO SEP
    2026' -> 'JUL-SEP-2026'. There is NO period column in this sheet, so this is only a
    SUGGESTION returned to the caller and used as the default when none is supplied —
    the authority is always the caller, exactly as in nat_model_import."""
    for r in rows[:hdr_ix]:
        t = _norm(_cell(r, 0))
        m = re.search(r'([A-Z]{3})\s+TO\s+([A-Z]{3})\s+(\d{4})', t)
        if m:
            return f'{m.group(1)}-{m.group(2)}-{m.group(3)}'
    return ''


def _st_master_states(cur):
    """The canonical STATE spellings, live from dbo.ST_MASTER. Returns None (not an
    empty set) if the table cannot be read, so 'ST_MASTER is unavailable' is never
    mistaken for 'every state is unknown' and does not fail an otherwise good load."""
    try:
        cur.execute("SELECT DISTINCT LTRIM(RTRIM(STATE)) FROM dbo.ST_MASTER "
                    "WHERE STATE IS NOT NULL AND LTRIM(RTRIM(STATE)) <> ''")
        return {str(r[0]).strip().upper() for r in cur.fetchall()}
    except Exception as e:
        logger.warning('[state-ssn-model] ST_MASTER unreadable, alias check degraded: %s', e)
        return None


def _resolve_state(raw, known):
    """(resolved, ok). The alias map first, then ST_MASTER membership.

    `known` is None when ST_MASTER could not be read — the alias map still applies and
    nothing is rejected, because refusing a load on a metadata outage would be worse
    than the risk it guards against."""
    s = _norm(raw)
    s = STATE_ALIASES.get(s, s)
    if known is None:
        return s, True
    return s, s in known


def parse_workbook(path):
    """Parse the sheet into (model_rows, ref_rows, meta). Pure — touches no database.

    Every guard that can fire runs HERE, before the caller opens a transaction, because
    the load DELETEs the whole period before inserting: a file that parses wrong must be
    refused while the existing period is still intact."""
    rows = _read_sheet(path)
    if len(rows) < 3:
        raise HTTPException(status_code=422, detail=(
            f'The sheet has only {len(rows)} row(s). A STATE-SSN MODEL file needs a '
            'header row, a sub-header row and data.'))

    hdr_ix, sub_ix = _find_header(rows)
    hdr, sub = list(rows[hdr_ix]), list(rows[sub_ix] if sub_ix < len(rows) else ())
    blocks = _find_ref_blocks(hdr, sub)
    title_period = _period_from_title(rows, hdr_ix)

    # Data begins after the sub-header. Rows 17-18 are grand-total rows with no STATE
    # and row 19 is the all-zero scaffold whose STATE cell holds a single space — both
    # fall out of the "column 7 holds a real state name" test. That test is the filter,
    # not a row offset, so an extra banner row does not shift the load by one.
    model_rows, ref_rows = [], []
    seen = set()
    dupes = []
    for r in rows[sub_ix + 1:]:
        raw_state = _cell(r, STATE_COL)
        if not isinstance(raw_state, str) or not raw_state.strip():
            continue
        st = _norm(raw_state)
        if st == 'STATE':                       # a repeated header band
            continue
        ssn = _norm(_cell(r, SSN_COL))
        if not ssn:
            continue
        key = (st, ssn)
        if key in seen:
            dupes.append(f'{st} / {ssn}')
            continue
        seen.add(key)

        row = {'SRC_STATE': st, 'STATE': st, 'SSN': ssn,
               'COMB_KEY': f'{st}{ssn}',        # rebuilt; the file's col 16 is not trusted
               'SRC_COMB_KEY': _txt(_cell(r, COMB_COL))}
        for ci, name in HIER_COLS:
            row[name] = _txt(_cell(r, ci))
        for ci, name, _label in MODEL_COLS:
            row[name] = _val(_cell(r, ci))
        model_rows.append(row)

        for b in blocks:
            rr = {'STATE': st, 'SSN': ssn, 'REF_SLOT': b['slot'], 'REF_KIND': b['kind'],
                  'REF_PERIOD': b['period'], 'REF_LABEL': b['label']}
            for k, (name, _lbl) in enumerate(REF_MEASURES):
                rr[name] = _val(_cell(r, b['col'] + k)) if k < b['n'] else None
            ref_rows.append(rr)

    # ── refuse an empty or mis-shaped parse BEFORE anything is deleted ────────────
    if not model_rows:
        raise HTTPException(status_code=422, detail=(
            f'No data rows found. Read the header from sheet row {hdr_ix + 1} and looked '
            f'for a state name in column {STATE_COL + 1} of every row below it, and found '
            'none. Nothing was changed.'))
    if dupes:
        raise HTTPException(status_code=422, detail=(
            f'{len(dupes)} duplicate STATE / SSN row(s) — {", ".join(dupes[:5])}'
            f'{" ..." if len(dupes) > 5 else ""}. The grain is one row per state per '
            'season; loading this would silently drop one of each pair. Nothing was changed.'))

    # A whole model column of NULLs means the columns do not line up — the same class of
    # misread that landed 878 OCT-2026 nat-model rows with MAX_FIX NULL on every one,
    # after the DELETE had already run. Checked on the three columns that are never
    # blank in a real file; NEW (MIN)/(MAX), FINAL VETT and INT FIX legitimately are.
    blank = [lbl for ci, nm, lbl in MODEL_COLS
             if nm in ('NAT_DIV_MODEL', 'STATE_SSN_AUTO_FIX', 'FINAL_REV_STATE_SSN_CONT_PCT')
             and all(r[nm] is None for r in model_rows)]
    if blank:
        peek = ' | '.join(f'{i + 1}:{_norm(_cell(hdr, i)) or "-"}'
                          for i in range(MODEL_FIRST_COL, min(len(hdr), MODEL_FIRST_COL + 8)))
        raise HTTPException(status_code=422, detail=(
            f'{" and ".join(blank)} came back empty on all {len(model_rows)} rows — the '
            f'model columns do not line up. Reading them from column {MODEL_FIRST_COL + 1} '
            f'onward, where the headers are [{peek}]. Nothing was changed.'))
    if not blocks:
        logger.warning('[state-ssn-model] no REF-n blocks found in the header row')

    meta = {'header_row': hdr_ix + 1, 'sub_header_row': sub_ix + 1,
            'sheet_rows': len(rows), 'title_period': title_period,
            'ref_blocks': [{'slot': b['slot'], 'label': b['label'], 'kind': b['kind'],
                            'period': b['period'], 'first_column': b['col'] + 1,
                            'measures': b['n']} for b in blocks]}
    return model_rows, ref_rows, meta


def _findings_summary(findings):
    errors = [f for f in findings if f['level'] == 'error']
    warnings = [f for f in findings if f['level'] == 'warn']
    return {'ok': not errors, 'error_count': len(errors), 'warning_count': len(warnings),
            'errors': errors[:200], 'warnings': warnings[:200]}


@router.post('/import')
def state_ssn_model_import(req: SSMImportReq):
    period = ' '.join((req.period or '').split()).strip().upper()[:30]

    if not os.path.exists(req.file_path):
        raise HTTPException(status_code=422, detail='Uploaded file not found on the engine host.')

    src_rows, ref_rows, meta = parse_workbook(req.file_path)
    period = period or meta['title_period'] or 'DEFAULT'

    # ── state resolution — the hard gate ─────────────────────────────────────────
    conn = get_connection()
    cur = conn.cursor()
    try:
        known = _st_master_states(cur)
        unmapped, aliased = {}, {}
        for r in src_rows:
            resolved, ok = _resolve_state(r['SRC_STATE'], known)
            r['STATE'] = resolved
            r['COMB_KEY'] = f"{resolved}{r['SSN']}"
            if resolved != r['SRC_STATE']:
                aliased[r['SRC_STATE']] = resolved
            if not ok:
                unmapped[r['SRC_STATE']] = unmapped.get(r['SRC_STATE'], 0) + 1
        if unmapped:
            names = ', '.join(f'{k} ({v} row(s))' for k, v in sorted(unmapped.items()))
            raise HTTPException(status_code=422, detail=(
                f'{len(unmapped)} state(s) in this file do not match dbo.ST_MASTER and '
                f'have no entry in STATE_ALIASES: {names}. Each unmatched state would '
                'silently lose its entire 500-unit allocation, so the load is refused. '
                'Add the spelling to STATE_ALIASES in state_ssn_model_import.py (or fix '
                f'it in the workbook) and re-upload. Nothing was changed — the existing '
                f'{period} data is untouched.'))
        # The reference rows carry the same raw spellings; resolve them the same way.
        alias_of = {r['SRC_STATE']: r['STATE'] for r in src_rows}
        for rr in ref_rows:
            rr['STATE'] = alias_of.get(rr['STATE'], rr['STATE'])

        # ── run the engine and reconcile against the workbook's own values ───────
        computed = compute_all(src_rows)
        by_key = {(r['STATE'], r['SSN']): r for r in src_rows}
        source_aligned = [by_key[(c['STATE'], c['SSN'])] for c in computed]
        recon = reconcile(computed, source_aligned, OUTPUT_COLS)
        label_of = {nm: lbl for _ci, nm, lbl in MODEL_COLS}
        for x in recon:
            x['label'] = label_of.get(x['column'], x['column'])

        # The workbook's own values are what gets stored: this file IS the source of
        # truth, and `recon` is the evidence that the engine agrees with it. The engine
        # takes over on the save/recompute path, where a planner has changed an override
        # and there is no longer a workbook value to store.
        findings = validate_all(src_rows)
        # Any column the engine could not reproduce is an ERROR finding, reported with
        # its size and location. It is never hidden by widening the tolerance.
        for x in recon:
            if not x['ok']:
                findings.append({
                    'level': 'error', 'code': 'RECONCILE', 'state': x['at_state'],
                    'message': (f"{x['label']}: the engine does not reproduce the "
                                f"workbook's value — worst row {x['at_state']} / "
                                f"{x['at_ssn']} differs by {x['max_abs_diff']:.3e}."),
                    'column': x['label'], 'max_abs_diff': x['max_abs_diff']})

        summary = _findings_summary(findings)
        seasons = sorted({r['SSN'] for r in src_rows})
        odd_seasons = [s for s in seasons if s not in SSN_ORDER]
        if odd_seasons:
            summary['warnings'].append({
                'level': 'warn', 'code': 'UNKNOWN_SSN', 'state': None,
                'message': f'Season code(s) not in the known domain: {", ".join(odd_seasons)}.'})
            summary['warning_count'] += 1

        result = {
            'ok': summary['ok'], 'period': period, 'file': os.path.basename(req.file_path),
            'states': len(alias_of), 'seasons': seasons,
            'model_rows': len(src_rows), 'ref_rows': len(ref_rows),
            'aliased_states': aliased, 'validation': summary, 'reconciliation': recon,
            'sheet': meta, 'written': False,
        }
        if req.reconcile_only:
            return result
        if not summary['ok']:
            raise HTTPException(status_code=422, detail={
                'message': (f"{summary['error_count']} validation error(s) — the load was "
                            f'refused and the existing {period} data is untouched.'),
                **result})

        # ── write: DELETE this PERIOD only, then bulk insert ─────────────────────
        try:
            cur.fast_executemany = True
        except Exception:
            pass
        mcols = (['PERIOD', 'STATE', 'SSN', 'SRC_STATE', 'COMB_KEY']
                 + [n for _c, n in HIER_COLS] + [n for _c, n, _l in MODEL_COLS] + ['SRC_FILE'])
        msql = (f"INSERT INTO dbo.{MODEL_TABLE} ({','.join(mcols)}) "
                f"VALUES ({','.join(['?'] * len(mcols))})")
        rcols = (['PERIOD', 'STATE', 'SSN', 'REF_SLOT', 'REF_KIND', 'REF_PERIOD', 'REF_LABEL']
                 + [n for n, _l in REF_MEASURES] + ['SRC_FILE'])
        rsql = (f"INSERT INTO dbo.{REF_TABLE} ({','.join(rcols)}) "
                f"VALUES ({','.join(['?'] * len(rcols))})")
        src = req.file_path[-400:]

        cur.execute(f"DELETE FROM dbo.{MODEL_TABLE} WHERE PERIOD = ?", period)
        cur.execute(f"DELETE FROM dbo.{REF_TABLE} WHERE PERIOD = ?", period)
        conn.commit()

        mrecs = [tuple([period, r['STATE'], r['SSN'], r['SRC_STATE'], r['COMB_KEY']]
                       + [r[n] for _c, n in HIER_COLS]
                       + [r[n] for _c, n, _l in MODEL_COLS] + [src]) for r in src_rows]
        rrecs = [tuple([period, r['STATE'], r['SSN'], r['REF_SLOT'], r['REF_KIND'],
                        r['REF_PERIOD'], r['REF_LABEL']]
                       + [r[n] for n, _l in REF_MEASURES] + [src]) for r in ref_rows]
        for sql, recs in ((msql, mrecs), (rsql, rrecs)):
            for i in range(0, len(recs), INSERT_BATCH):
                cur.executemany(sql, recs[i:i + INSERT_BATCH])
                conn.commit()
    finally:
        try:
            cur.close(); conn.close()
        except Exception:
            pass

    result['written'] = True
    logger.info('[state-ssn-model] %s loaded: %d model rows, %d ref rows, %d states, '
                '%d warning(s)', period, len(src_rows), len(ref_rows), len(alias_of),
                summary['warning_count'])
    return result


@router.get('/periods')
def state_ssn_model_periods():
    """Loaded periods, for the page's period picker. Mirrors /nat-model/periods."""
    conn = get_connection(); cur = conn.cursor()
    out = []
    try:
        cur.execute(f"""
            SELECT PERIOD, COUNT(*) AS n, COUNT(DISTINCT STATE) AS states,
                   COUNT(DISTINCT SSN) AS seasons, MAX(CREATED_AT) AS loaded_at,
                   MAX(SRC_FILE) AS src_file
            FROM dbo.{MODEL_TABLE} GROUP BY PERIOD ORDER BY PERIOD""")
        out = [{'period': r[0], 'rows': r[1], 'states': r[2], 'seasons': r[3],
                'loadedAt': str(r[4]) if r[4] else None,
                'srcFile': os.path.basename(r[5]) if r[5] else None} for r in cur.fetchall()]
    except Exception as e:
        logger.warning('[state-ssn-model] periods failed: %s', e)
    cur.close(); conn.close()
    return out
