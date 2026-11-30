"""
Fixture Core FORMULA WORKBOOK — one store of a saved Space Plan as a live Excel model.
-----------------------------------------------------------------------------------------
GET /aks/space-plan/formula-workbook?save_id=…&st_cd=…
GET /aks/space-plan/formula-workbook/stores?save_id=…

Every column of the saved plan, in the Fixture Core export order (the save's own
LAYOUT_JSON, so the reference blocks sit exactly where that run put them). Source
columns carry the saved values; every column the engine DERIVES carries a real Excel
formula instead, written from the engine code — not from the column descriptions:

    attach_derived_columns          routes/space_plan_compute.py
    attach_compare_refs             routes/aks_space_plan_compute.py   (reference blocks)
    compute_space_plan, STAGE 16    algorithms/space_plan.py           (REV / ST-NAT MODEL)

Each formula cell is written WITH the engine's saved value as its cached result, so
the sheet shows the plan's own numbers the moment it opens; Excel then recalculates
(fullCalcOnLoad) and, because the formulas replicate the engine, lands on the same
numbers. Change an input — Installed Fix, B&M INPUT, a Min Fix — and the whole chain
re-flows as the engine would.

WHAT STAYS A VALUE, AND WHY
  * Master / lookup columns (Min Fix, densities, National Model, budgets, …) — they
    are inputs to the algorithm, not outputs of it.
  * Reference Sale / Stock / GM figures — aggregates of history read from Snowflake.
  * {ref} Ref GM V% — an average across EVERY store of the run (MAJ_CAT x STATE); one
    store's sheet cannot see the other stores, so it is carried as the engine's value.
  * ALGO FIX, APF and a BGT block's GM V are formulas only when the saved numbers prove
    which configuration produced them (see _resolve_*); otherwise they stay values and
    the header comment says so, rather than showing a formula that disagrees.

ENGINE INPUTS band (far right): the few inputs the engine reads that the Fixture Core
grid never displays — the store's book-fold flag, the ALGO FIX percentages, and the
engine's MAJ_CAT tie-break order for the top-up passes. Without them some formulas
could not be written at all.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import tempfile
from datetime import date, datetime, timedelta

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from .. import sfdb
from .space_plan_compute import (
    CURATED_HEADERS, _SPR_METRIC_LABEL, attach_derived_columns,
)

logger = logging.getLogger(__name__)
router = APIRouter()

_SAVE_LOG = f'{sfdb.OPS}.SP_SAVE_LOG'
_STORE = f'{sfdb.SILVER}.VW_DIM_STORE_PLANNING'
_TABLE_RE = re.compile(r'^SPACE_PLAN_[0-9A-Za-z_]+$')
_MAX_ROWS = 5000                       # one store is a few hundred; guards a bad st_cd

HEAD_ROW, FIRST = 1, 2                 # 0-based: row 0 bands, row 1 headers, data from row 2


def _q(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


def _num(v) -> float:
    try:
        return 0.0 if v is None or v == '' else float(v)
    except (TypeError, ValueError):
        return 0.0


def _col_letter(i: int) -> str:
    s = ''
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _close(a, b, tol=1e-6) -> bool:
    return abs(a - b) <= tol * max(1.0, abs(a), abs(b))


# ── Load the save ──────────────────────────────────────────────────────────────
def _load_save(save_id: int):
    log = sfdb.query_one(
        f'SELECT ID, PLAN_DT, PLAN_MONTH, TABLE_NAME, LAYOUT_JSON, FILTER_JSON, STATUS '
        f'FROM {_SAVE_LOG} WHERE ID = @id', {'id': int(save_id)})
    if not log:
        raise HTTPException(404, f'Save {save_id} not found')
    table = str(log['TABLE_NAME'] or '')
    if not _TABLE_RE.match(table.upper()):
        raise HTTPException(409, f'Save {save_id} has no per-save table to export from')
    try:
        bands = json.loads(log['LAYOUT_JSON'] or '[]')
    except ValueError:
        bands = []
    if not bands:
        raise HTTPException(409, f'Save {save_id} has no saved column layout (LAYOUT_JSON)')
    return log, table, bands


@router.get('/space-plan/formula-workbook/stores')
def formula_workbook_stores(save_id: int):
    """Stores in a save, for the export picker."""
    _log, table, _b = _load_save(save_id)
    rows = sfdb.query(
        f'SELECT ST_CD, MAX(ST_NM) AS ST_NM, COUNT(*) AS N FROM {sfdb.GOLD}.{_q(table)} '
        f'GROUP BY ST_CD ORDER BY ST_CD')
    return {'save_id': save_id, 'stores': [
        {'st_cd': r['ST_CD'], 'st_nm': r['ST_NM'], 'rows': int(r['N'] or 0)} for r in rows]}


# ── Column map: physical name -> semantic key ──────────────────────────────────
_LABEL_TO_METRIC = {v: k for k, v in _SPR_METRIC_LABEL.items()}
_LABEL_TO_METRIC['Flr GP PSF ACH%'] = 'FLR_GP_PSF_ACH'


def _derived_headers():
    lay = attach_derived_columns([], [])
    h = {}
    for lst in (lay.get('after') or {}).values():
        for c in lst:
            h[c['k']] = c['h']
    return h


def _plan_columns(bands):
    """[{band, phys, key, header, ref}] in saved order. `key` is the engine row key;
    reference columns get key '{REFn}_{METRIC}' with REFn numbered by band."""
    dh = _derived_headers()
    out, refs = [], []
    for b in bands:
        band = b.get('band') or ''
        m = re.match(r'^REF-(\d+)\s+(.*)$', band)
        if m:
            rk = f'REF{m.group(1)}'
            name = m.group(2).strip()
            ref = {'key': rk, 'name': name, 'band': band, 'bgt': False, 'cols': {}}
            refs.append(ref)
            for phys in b.get('cols') or []:
                if phys == 'OLD_BGT FIX' or phys.endswith('_OLD_BGT_FIX'):
                    ref['bgt'] = True
                    metric = 'OLD_BGT_FIX'
                    header = 'OLD_BGT FIX'
                else:
                    label = phys[len(name):].strip() if phys.startswith(name) else phys
                    metric = _LABEL_TO_METRIC.get(label)
                    header = phys
                    if metric is None:        # unknown metric: carried as a value
                        metric = 'X_' + re.sub(r'\W+', '_', label).upper()
                key = f'{rk}_{metric}'
                ref['cols'][metric] = key
                out.append({'band': band, 'phys': phys, 'key': key, 'header': header, 'ref': rk})
            continue
        for phys in b.get('cols') or []:
            header = CURATED_HEADERS.get(phys) or dh.get(phys) or phys
            out.append({'band': band, 'phys': phys, 'key': phys, 'header': header, 'ref': None})
    return out, refs


# ── Configuration the save does not record: prove it from the numbers ──────────
def _resolve_apf(rows):
    return all(_close(_num(r.get('APF')),
                      (_num(r.get('ST_AREA')) / _num(r.get('ST_TTL_FIX'))) if _num(r.get('ST_TTL_FIX')) else 0.0)
               for r in rows)


def _resolve_algo_fix(rows, refs):
    """Which references at which % produced ALGO FIX = MAX(AutoFix x %, 0).
    Returns [(ref_key, pct)] or None when no candidate reproduces every row."""
    af = {rf['key']: rf['cols'].get('AUTOFIX') for rf in refs if rf['cols'].get('AUTOFIX')}
    if not af:
        return None

    def fits(combo):
        for r in rows:
            want = _num(r.get('ALGO FIX'))
            got = max([_num(r.get(af[k])) * p / 100.0 for k, p in combo] + [0.0])
            if not _close(want, got, 1e-6):
                return False
        return True

    keys = list(af)
    cands = []
    bgt = [rf['key'] for rf in refs if rf['bgt'] and rf['key'] in af]
    if bgt:
        cands.append([(bgt[0], 100.0)])                    # the engine's default
    for k in keys:
        cands.append([(k, 100.0)])
        # a single reference at its own % — infer it from any row with AutoFix > 0
        for r in rows:
            a = _num(r.get(af[k]))
            if a > 1e-9 and _num(r.get('ALGO FIX')) > 0:
                cands.append([(k, round(_num(r.get('ALGO FIX')) / a * 100.0, 6))])
                break
    n = len(keys)
    for mask in range(3, 1 << n):
        combo = [(keys[i], 100.0) for i in range(n) if mask >> i & 1]
        if len(combo) > 1:
            cands.append(combo)
    for c in cands:
        if fits(c):
            return c
    return None


def _resolve_bgt_margin(rows, rf, refs):
    """The LYSP-type block a BGT reference took its margin from, 'NONE' for the 20% floor,
    or None when nothing reproduces its GM V."""
    gm, sv = rf['cols'].get('GM_V'), rf['cols'].get('SALE_V')
    if not gm or not sv:
        return None
    cands = [x for x in refs if not x['bgt'] and x['cols'].get('GM_V_PCT') and x['cols'].get('REF_GM_V_PCT')]

    def fits(src):
        for r in rows:
            if src is None:
                m = 0.0
            else:
                p = _num(r.get(src['cols']['GM_V_PCT']))
                m = p if p > 0 else _num(r.get(src['cols']['REF_GM_V_PCT']))
            if not _close(_num(r.get(gm)), _num(r.get(sv)) * min(0.5, max(0.2, m))):
                return False
        return True

    for src in cands:
        if fits(src):
            return src['key']
    return 'NONE' if fits(None) else None


def _resolve_book_fold(rows, st_cd):
    """BOOK_FOLD_ST (ST_MASTER.BK_FLD_STATUS = 'BOOK-FOLD'). Read from the saved numbers
    wherever they decide it (ST Area < 10000 and the two densities differ); the store
    master only when they cannot."""
    for r in rows:
        bfd, d7, fd = _num(r.get('BOOK_FOLD_DENSITY')), _num(r.get('DENSITY_7FT')), _num(r.get('FINAL DENSITY'))
        if _num(r.get('ST_AREA')) < 10000 and not _close(bfd, d7):
            return 1 if _close(fd, bfd) else 0
    try:
        v = sfdb.scalar(
            f"SELECT CASE WHEN UPPER(TRIM(IFNULL(BK_FLD_STATUS,''))) = 'BOOK-FOLD' THEN 1 ELSE 0 END "
            f'FROM {_STORE} WHERE ST_CD = @s', {'s': st_cd})
        return int(v or 0)
    except Exception as exc:                     # the flag cannot matter for this store
        logger.warning('[sp-fx-wb] book-fold flag read failed: %s', exc)
        return 0


# ── Formula definitions ────────────────────────────────────────────────────────
def _formulas(ctx):
    """key -> (template, kind) for every column written as a formula. Templates use
    {K} for this row's cell of column K and [K] for K's whole data range (absolute)."""
    T = lambda s: f'TRIM({{{s}}})'                                       # noqa: E731
    ROFF = lambda v: (f'IF({v}=0,0,IF({v}<0.125,{{MIN_FIX}},IF({v}<0.25,INT({v}/0.125+0.5)*0.125,'
                      f'IF({v}<0.5,INT({v}/0.25+0.5)*0.25,IF({v}<3,INT({v}/0.5+0.5)*0.5,INT({v}+0.5))))))')
    def MR(v, m):                     # Excel MROUND, half away from zero; MROUND(x, 0) = 0
        if m == '1':
            return f'INT({v}+0.5)'
        if re.fullmatch(r'[0-9.]+', m):
            return f'INT({v}/{m}+0.5)*{m}'
        return f'IF({m}=0,0,INT({v}/{m}+0.5)*{m})'
    # The GM step is built first, not nested: an f-string inside an f-string's {} that
    # reuses its quotes or holds a backslash is Python 3.12+ only, and the server runs
    # 3.11 — the nested form was a SyntaxError that stopped ml-engine from starting.
    def WBROFF(v, step):
        gm_step = f'IF({T("SEG")}="GM",{step},0.125)'
        return (f'IF({v}<0.5,{MR(v, gm_step)},'
                f'IF({v}<1,{MR(v, "0.25")},IF({v}<2,{MR(v, "0.5")},{MR(v, "1")})))')
    FLOOR = lambda k: f'SUMIFS([{k}],[ST_CD],{{ST_CD}},[FL],{{FL}})'
    FLDIV = lambda k: f'SUMIFS([{k}],[ST_CD],{{ST_CD}},[FL],{{FL}},[DIV],{{DIV}})'
    FLRINST = f'IF({T("FL")}="NA",0,{{INSTALLED_FIX}})'
    # Running total in the engine's order: demand ascending, then MAJ_CAT (tie key).
    CUM = lambda d: (f'SUMPRODUCT(([ST_CD]={{ST_CD}})*([FL]={{FL}})*'
                     f'(([{d}]<{{{d}}})+([{d}]={{{d}}})*([_TIE]<={{_TIE}}))*[{d}])')
    TAG = lambda d, cum, bal: (f'IF({{{cum}}}<={{{bal}}},{{{d}}},'
                               f'MIN(MAX({{{bal}}}-({{{cum}}}-{{{d}}}),0),{{{d}}}))')
    APP_CAP = f'IF(AND({T("SEG")}="APP",{{ST_AREA}}>=13500),1.35,1)'
    bgt = ctx['bgt_key']                                                 # first BGT block
    f = {}

    # PART B / C
    f['REV DIV'] = (f'IF({T("SEG")}="GM",IF({T("DIV")}="LS",{{DIV}},{{SEG}}),{{DIV}})', 'algo')
    f['REV SUB-DIV'] = (f'IF({T("SEG")}="GM",IF({T("DIV")}="LS",{{DIV}},{{SEG}}),{{SUB_DIV}})', 'algo')
    if ctx['apf_formula']:
        f['APF'] = ('IF({ST_TTL_FIX}=0,0,{ST_AREA}/{ST_TTL_FIX})', 'algo')
    f['Max Fix REV'] = ('IF(AND({GM_MAX_DIMAPUR}>0,{DIMAPUR_MODEL_ST}<>0),MAX({GM_MAX_DIMAPUR},{GM_MAX}),'
                        'IF({GM_MAX}>0,{GM_MAX},{MAX_FIX}))', 'algo')
    f['FINAL DENSITY'] = ('IF(AND({ST_AREA}<10000,{_BOOK_FOLD_ST}<>0),{BOOK_FOLD_DENSITY},{DENSITY_7FT})', 'algo')
    f['PER FIX STK-PSF'] = ('IF({APF}=0,0,{FINAL DENSITY}*{ACP}/{APF})', 'algo')
    f['MIN FLR-PSF ACH%'] = (f'IF(OR({T("HIGH_ROI_CAT")}="FEB TO JUN",{T("HIGH_ROI_CAT")}="FEB TO OCT"),'
                             'IF({PER FIX STK-PSF}>1800,1.1,IF({PER FIX STK-PSF}>1600,1,0.9)),'
                             'IF({PER FIX STK-PSF}>1800,1.2,IF({PER FIX STK-PSF}>1600,1.1,1)))', 'algo')
    # NAT MODEL
    f['NAT NEW MODEL'] = (f'IF(AND({T("SEG")}="GM",{{DIMAPUR_MODEL_ST}}<>0,{{DIMAPUR_MODEL}}>0),'
                          '{DIMAPUR_MODEL},{NAT_MODEL_VAL})', 'algo')
    f['NAT MODEL'] = (f'IF({T("FL")}="NA",0,IF(AND({T("DIV")}="KIDS",{T("SSN")}="W"),0,{{NAT NEW MODEL}}))', 'algo')
    f['REV MAX-FIX 2 GM INC'] = ('MAX({GM_MAX_DIMAPUR},{GM_MAX},{Max Fix REV})', 'algo')
    # ST-NAT MODEL FITMENT (space_plan.py STAGE 12 + 16)
    f['REV_MIN_FIX_1'] = (f'IF(OR({T("SSN")}="OC",{T("DIV")}="GM_W",{T("SEG")}="GM"),'
                          'MAX({MIN_FIX},{GM_MIN_DIMAPUR}),'
                          'IF({ST_TTL_FIX}>=300,1,0.5)*MAX({MIN_FIX},{GM_MIN_DIMAPUR}))', 'algo')
    f['REV_MAX_FIX_1'] = (f'IF({T("SEG")}="GM",MAX({{MAX_FIX}},{{GM_MAX_DIMAPUR}}),'
                          'MAX({NAT_MODEL_VAL},{MAX_FIX},IF({MAX_FIX}+{NAT_MODEL_VAL}>0,0,2)))', 'algo')
    f['REV_MIN_FIX_2'] = ('MAX({MIN_FIX},{GM_MIN},{GM_MIN_DIMAPUR})', 'algo')
    f['REV_MAX_FIX_2'] = ('MAX({MAX_FIX},{GM_MAX},{GM_MAX_DIMAPUR})', 'algo')
    f['STORE_DIV_MODEL'] = (f'IF({{NAT MODEL}}>0,IFERROR({{NAT MODEL}}/{FLOOR("NAT MODEL")},0)*{{INSTALLED_FIX}},0)', 'algo')
    f['STORE_MIN_MAX_MODEL'] = ('IF({STORE_DIV_MODEL}=0,0,MAX({REV_MIN_FIX_1},MIN({REV_MAX_FIX_1},{STORE_DIV_MODEL})))', 'algo')
    f['STORE_FINAL_ROFF_MODEL'] = (ROFF('{STORE_MIN_MAX_MODEL}'), 'algo')
    f['STORE_FLOOR_BALANCE'] = (f'{{INSTALLED_FIX}}-{FLOOR("STORE_FINAL_ROFF_MODEL")}', 'algo')

    # Reference blocks (attach_compare_refs)
    for rf in ctx['refs']:
        c = rf['cols']
        k = lambda m: c.get(m)                                          # noqa: E731
        if not k('FIX'):
            continue
        gate = f'OR({T("MAJ_CAT_ST")}="ACT",{T("MAJ_CAT_ST")}="T-ACT")'
        if rf['bgt']:
            ms = ctx['bgt_margin'].get(rf['key'])
            if ms and k('GM_V') and k('SALE_V'):
                if ms == 'NONE':
                    f[k('GM_V')] = (f'{{{k("SALE_V")}}}*0.2', 'algo')
                else:
                    src = next(x for x in ctx['refs'] if x['key'] == ms)['cols']
                    p, pr = src['GM_V_PCT'], src['REF_GM_V_PCT']
                    f[k('GM_V')] = (f'{{{k("SALE_V")}}}*MIN(0.5,MAX(0.2,IF({{{p}}}>0,{{{p}}},{{{pr}}})))', 'algo')
            f[k('FIX')] = ('{STORE_FINAL_ROFF_MODEL}', 'algo')
            f[k('REV_AREA')] = (f'{{{k("FIX")}}}*{{APF}}', 'algo')
            inner = 'IF({APF}<>0,1/{APF},0)'
        else:
            f[k('FIX')] = (f'IF(AND({gate},{{DENSITY_7FT}}<>0),{{{k("STK_Q")}}}/{{DENSITY_7FT}},0)', 'algo')
            f[k('REV_AREA')] = (f'IF({gate},{{{k("FIX")}}}*{{APF}},0)', 'algo')
            inner = f'IF(AND({gate},{{APF}}<>0),1/{{APF}},0)'
        if k('GM_V_PCT'):
            f[k('GM_V_PCT')] = (f'IF({{{k("SALE_V")}}}=0,0,{{{k("GM_V")}}}/{{{k("SALE_V")}}})', 'algo')
        f[k('GP_PSF')] = (f'IF({{{k("REV_AREA")}}}=0,0,{{{k("GM_V")}}}/{{{k("REV_AREA")}}})', 'algo')
        f[k('FIX_CONT_PCT')] = (f'IFERROR({{{k("FIX")}}}/{FLOOR(k("FIX"))},0)', 'algo')
        f[k('SALE_CONT_PCT')] = (f'IFERROR({{{k("SALE_V")}}}/{FLOOR(k("SALE_V"))},0)', 'algo')
        f[k('ST_FLR_GP_PSF')] = (f'IFERROR({FLOOR(k("GM_V"))}/{FLOOR(k("REV_AREA"))},0)', 'algo')
        f[k('FLR_GP_PSF_ACH')] = (f'{{{k("GP_PSF")}}}/MAX(3,{{{k("ST_FLR_GP_PSF")}}}*{{MIN FLR-PSF ACH%}})', 'algo')
        f[k('AUTOFIX')] = (f'MAX({{{k("FLR_GP_PSF_ACH")}}},0)*MAX({{{k("FIX")}}},{inner})', 'algo')
        ach, auto, fx = k('FLR_GP_PSF_ACH'), k('AUTOFIX'), k('FIX')
        f[k('AUTOFIX_FIN')] = (f'IF(OR({T("SEG")}="GM",{T("SEG")}="APP"),'
                               f'IF(AND({{{ach}}}>=0.8,{{{ach}}}<=1.3),{{{fx}}},'
                               f'IFERROR({{{auto}}}/IF({{{ach}}}>1.3,1.3,0.8),{{{fx}}})),{{{fx}}})', 'algo')
        f[k('AUTOFIX_CONT_PCT')] = (f'IFERROR({{{k("AUTOFIX_FIN")}}}/{FLOOR(k("AUTOFIX_FIN"))},0)', 'algo')

    # NEXT-4 MNTH ATR CAP
    f['STR FIX NEXT 4MNTH'] = ('IF({DENSITY_7FT}=0,0,{NEXT_4_TTL_BGT_SALE_BGT_Q}*1000/{DENSITY_7FT})', 'algo')
    if ctx['algo_fix']:
        terms = ','.join(f'{{{rk}_AUTOFIX}}*{{_ALGO_PCT_{rk}}}/100' for rk, _p in ctx['algo_fix'])
        f['ALGO FIX'] = (f'MAX({terms},0)', 'algo')
    f['ALGO FIX WITH STR CAP'] = (f'IF({T("SEG")}="GM",{{ALGO FIX}},MIN({{STR FIX NEXT 4MNTH}},{{ALGO FIX}}))', 'algo')
    f['FIX DEC DUE TO STR CAP'] = ('{ALGO FIX}-{ALGO FIX WITH STR CAP}', 'algo')
    # MIN MODEL CONS FITMENT
    f['MIN ST-FITMENT MODEL FIX'] = ('{STORE_FINAL_ROFF_MODEL}*{MODEL %}', 'algo')
    f['MIN ST-FITMENT MODEL FIX (R OFF)'] = (ROFF('{MIN ST-FITMENT MODEL FIX}'), 'algo')
    f['MIN ST-FITMENT FIX (WITH MIN)'] = ('IF({STORE_FINAL_ROFF_MODEL}=0,0,MAX({REV_MIN_FIX_1},{MIN ST-FITMENT MODEL FIX},0))', 'algo')
    f['REV-0'] = (f'IF({{STORE_FINAL_ROFF_MODEL}}>0,MAX({{MIN ST-FITMENT FIX (WITH MIN)}},MIN({{REV_MAX_FIX_1}},'
                  f'MAX({{REV_MIN_FIX_1}}*IF(AND({T("SEG")}="GM",{{ST_AREA}}>=13000),1,0.5),'
                  '{MIN ST-FITMENT FIX (WITH MIN)},{ALGO FIX WITH STR CAP}))),{ALGO FIX WITH STR CAP})', 'algo')
    f['MIN FIX @ FLR'] = (FLOOR('MIN ST-FITMENT FIX (WITH MIN)'), 'algo')
    f['FLR FIX-DIFF'] = ('{INSTALLED_FIX}-{MIN FIX @ FLR}', 'algo')
    f['REV-1'] = ('MAX({REV-0}-{MIN ST-FITMENT FIX (WITH MIN)},0)', 'algo')
    f['REV-2'] = (f'IFERROR({{REV-1}}/{FLOOR("REV-1")},0)*MAX(MIN({{INSTALLED_FIX}}-'
                  f'{FLOOR("MIN ST-FITMENT FIX (WITH MIN)")},{FLOOR("REV-1")}),0)', 'algo')
    f['FINAL ALGO FIX'] = ('IF({STORE_FINAL_ROFF_MODEL}>0,MIN({REV_MAX_FIX_1},{MIN ST-FITMENT FIX (WITH MIN)}+{REV-2}),'
                           'MAX({REV-2},0))', 'out')
    # B&M INPUT CONS
    f['ST SUB-DIV BTM UP'] = (FLDIV('FINAL ALGO FIX'), 'algo')
    f['INPUT ST SUB-DIV BTM UP'] = (f'IF({T("DIV")}="NA",0,{{ST SUB-DIV BTM UP}})', 'algo')
    f['ALGO-1'] = ('IF({B&M INPUT}>0,0,MAX({FINAL ALGO FIX}-{B&M INPUT},0))', 'algo')
    f['ALGO-2'] = (f'IFERROR({{ALGO-1}}/{FLDIV("ALGO-1")},0)*MAX({{ST SUB-DIV BTM UP}}-{FLDIV("B&M INPUT")},0)', 'algo')
    f['INT FIX'] = ('{B&M INPUT}+{ALGO-2}', 'algo')
    f['FINAL ALGO FIX (ROFF)'] = (ROFF('{INT FIX}'), 'out')
    f['ST-FLR BAL'] = (f'{{INSTALLED_FIX}}-{FLOOR("FINAL ALGO FIX (ROFF)")}', 'out')
    # Top-up pass 7
    f['INITIAL ALGO FIX WITH MAX CAP'] = (f'MIN({APP_CAP}*{{REV_MAX_FIX_1}},MAX({{FINAL ALGO FIX (ROFF)}},'
                                          'IF({B&M INPUT}>0,0,{ALGO FIX}),{B&M INPUT}))', 'algo')
    f['ALGO FIX WITH STR CAP P1'] = ('MIN({INITIAL ALGO FIX WITH MAX CAP},{STR FIX NEXT 4MNTH})', 'algo')
    f['RMN FIX S TO L'] = ('MAX({ALGO FIX WITH STR CAP P1}-{FINAL ALGO FIX (ROFF)},0)', 'algo')
    f['SORT A TO Z P1'] = ('{ST_CD}&{FL}', 'hier')
    f['ALGO-4 FIX P1'] = (CUM('RMN FIX S TO L'), 'algo')
    f['ADD FIX TAGGED'] = (TAG('RMN FIX S TO L', 'ALGO-4 FIX P1', 'ST-FLR BAL'), 'out')
    f['ST-FLR BAL P1'] = (f'{{ST-FLR BAL}}-{FLOOR("ADD FIX TAGGED")}', 'algo')
    f['FINAL FIX-INT'] = ('{FINAL ALGO FIX (ROFF)}+{ADD FIX TAGGED}', 'algo')
    f['FINAL FIX (R-OFF)'] = (WBROFF('{FINAL FIX-INT}', '{REV_MIN_FIX_1}'), 'out')
    f['FLR BLNC P1'] = (f'{FLRINST}-{FLOOR("FINAL FIX (R-OFF)")}', 'algo')
    f['BGT STR P1'] = ((f'IF({{{bgt}_SALE_Q}}=0,0,{{FINAL FIX (R-OFF)}}*{{FINAL DENSITY}}/{{{bgt}_SALE_Q}})', 'algo')
                       if bgt else ('0', 'algo'))
    # Top-up pass 8
    f['MIN FIX TO BE ALLOT'] = (f'IF(AND({T("SEG")}="GM",{{STORE_FINAL_ROFF_MODEL}}>0),'
                                'MAX({REV_MAX_FIX_2}-{FINAL FIX (R-OFF)},0),0)', 'algo')
    f['SORT P2'] = ('{ST_CD}&{FL}', 'hier')
    f['ALGO-4 FIX P2'] = (CUM('MIN FIX TO BE ALLOT'), 'algo')
    f['TAGGED FIX P2'] = (TAG('MIN FIX TO BE ALLOT', 'ALGO-4 FIX P2', 'FLR BLNC P1'), 'out')
    f['ALGO FIX P2'] = ('{TAGGED FIX P2}+{FINAL FIX (R-OFF)}', 'algo')
    f['FINAL FIX P2'] = (WBROFF('{ALGO FIX P2}', '{REV_MAX_FIX_2}'), 'out')
    f['FLR BLNC P2'] = (f'{FLRINST}-{FLOOR("FINAL FIX P2")}', 'algo')
    # Top-up pass 9
    f['REM FIX TO BE ALLOT'] = (f'IF({{B&M INPUT}}>0,0,IF(AND({{FINAL FIX P2}}>0,{T("FL")}<>"NA"),'
                                'MAX({STORE_FINAL_ROFF_MODEL}-{FINAL FIX P2},0),0))', 'algo')
    f['SORT A TO Z P3'] = ('{ST_CD}&{FL}', 'hier')
    f['ALGO-4 FIX P3'] = (CUM('REM FIX TO BE ALLOT'), 'algo')
    f['TAGGED FIX P3'] = (TAG('REM FIX TO BE ALLOT', 'ALGO-4 FIX P3', 'FLR BLNC P2'), 'out')
    f['ALGO FIX P3'] = ('{FINAL FIX P2}+{TAGGED FIX P3}', 'algo')
    f['FINAL-FIX GM INC'] = (WBROFF('{ALGO FIX P3}', '{REV_MAX_FIX_2}'), 'out')
    f['FLR BLNC P3'] = (f'{FLRINST}-{FLOOR("FINAL-FIX GM INC")}', 'algo')
    # Final fix & display quantity
    f['FINAL FIX WITH INC (PUR)'] = (f'IF({T("FL")}="NA",0,{{FINAL-FIX GM INC}})', 'out')
    f['FLR BLNC PUR'] = (f'{FLRINST}-{FLOOR("FINAL FIX WITH INC (PUR)")}', 'out')
    f['INITIAL DISP-Q'] = ('{FINAL FIX WITH INC (PUR)}*{FINAL DENSITY}', 'algo')
    if bgt:
        f['BGT FLR ACH%'] = (f'IF(AND({{FINAL FIX WITH INC (PUR)}}<>0,{{APF}}<>0),'
                             f'{{{bgt}_GM_V}}/({{FINAL FIX WITH INC (PUR)}}*{{APF}}),0)'
                             f'/MAX(3,{{{bgt}_ST_FLR_GP_PSF}}*{{MIN FLR-PSF ACH%}})', 'algo')
    else:
        f['BGT FLR ACH%'] = ('0', 'algo')
    f['BGT STR PUR'] = ('IF({BGT_CUR_MNTH_SALE_Q}=0,0,{FINAL FIX WITH INC (PUR)}*{FINAL DENSITY}/'
                        '({BGT_CUR_MNTH_SALE_Q}/31*1000))', 'algo')
    f['INITIAL DENSITY CONS%'] = ('IF({_UPC_NEW_STORE},1,IF({BGT STR PUR}>80,0.65,IF({BGT STR PUR}>65,0.8,1)))', 'algo')
    f['DISP% OF NM SALES'] = ('IF({INITIAL DISP-Q}=0,0,({BGT_CUR_MNTH_SALE_Q}*1000+{BGT_NEXT_MNTH_SALE_Q}*1000*1.5)'
                              '/{INITIAL DISP-Q})', 'algo')
    f['FINAL DENSITY CONS%'] = (f'IF({{_UPC_NEW_STORE}},1,IF(OR({T("SSN")}="W",{T("SSN")}="PW"),'
                                'MIN(1,MAX(0.35,IF({DISP% OF NM SALES}<=0.4,0.35,IF({DISP% OF NM SALES}<=0.57,0.5,'
                                'IF({DISP% OF NM SALES}<=0.72,0.65,IF({DISP% OF NM SALES}<=0.85,0.8,1)))))),'
                                '{INITIAL DENSITY CONS%}))', 'algo')
    f['FINAL DISP QTY'] = ('{FINAL FIX WITH INC (PUR)}*{FINAL DENSITY}*{FINAL DENSITY CONS%}', 'out')
    # Engine inputs band
    f['_UPC_NEW_STORE'] = ('AND(TRIM({STAT})="UPC",ISNUMBER({ST_OP_DATE}),EOMONTH({ST_OP_DATE},1)>='
                           'DATE(IF(MONTH({PLAN_DT})>=4,YEAR({PLAN_DT}),YEAR({PLAN_DT})-1),4,1))', 'algo')
    return f


_BLANK_COLS = {'BOOK-FOLD DENSITY', 'B&M INPUT', 'REMARKS', 'DIFF'}
_DATE_COLS = {'PLAN_DT', 'ST_OP_DATE'}
_PCT_COLS = {'MIN FLR-PSF ACH%', 'MODEL %', 'BGT FLR ACH%', 'INITIAL DENSITY CONS%',
             'DISP% OF NM SALES', 'FINAL DENSITY CONS%'}
_PCT_METRICS = ('_GM_V_PCT', '_REF_GM_V_PCT', '_FIX_CONT_PCT', '_SALE_CONT_PCT', '_AUTOFIX_CONT_PCT')
_TPL = re.compile(r'\{([^{}]+)\}|\[([^\[\]]+)\]')


def _as_date(v):
    if isinstance(v, datetime):
        return v
    if isinstance(v, date):
        return datetime(v.year, v.month, v.day)
    try:
        return datetime.strptime(str(v)[:10], '%Y-%m-%d')
    except (TypeError, ValueError):
        return None


@router.get('/space-plan/formula-workbook')
def formula_workbook(save_id: int, st_cd: str):
    import xlsxwriter

    log, table, bands = _load_save(save_id)
    st_cd = str(st_cd or '').strip()
    if not st_cd:
        raise HTTPException(400, 'st_cd is required')
    cols, refs = _plan_columns(bands)
    phys = [c['phys'] for c in cols]
    have = {r['COLUMN_NAME'] for r in sfdb.query(
        'SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS '
        "WHERE TABLE_SCHEMA = 'AKS_GOLD' AND TABLE_NAME = @t", {'t': table})}
    # '%' is doubled because the connector binds pyformat-style: "MIN FLR-PSF ACH%" would
    # otherwise read as a placeholder. The ST_CD is inlined (validated) for the same reason.
    if not re.match(r'^[A-Za-z0-9_\-]{1,20}$', st_cd):
        raise HTTPException(400, 'bad st_cd')
    sel = ', '.join(_q(p) if p in have else f'NULL AS {_q(p)}' for p in phys)
    raw = sfdb.query(f"SELECT {sel} FROM {sfdb.GOLD}.{_q(table)} WHERE ST_CD = '{st_cd}' "
                     f'ORDER BY FL, DIV, SUB_DIV, MAJ_CAT LIMIT {_MAX_ROWS + 1}')
    if not raw:
        raise HTTPException(404, f'Store {st_cd} is not in save {save_id}')
    if len(raw) > _MAX_ROWS:
        raise HTTPException(413, f'Store {st_cd} has more than {_MAX_ROWS} rows')
    # physical -> key
    rows = []
    for r in raw:
        d = r.as_dict()
        rows.append({c['key']: d.get(c['phys']) for c in cols})

    bgt_refs = [rf for rf in refs if rf['bgt']]
    ctx = {
        'refs': refs,
        'bgt_key': bgt_refs[0]['key'] if bgt_refs else None,
        'apf_formula': _resolve_apf(rows),
        'algo_fix': _resolve_algo_fix(rows, refs),
        'bgt_margin': {rf['key']: _resolve_bgt_margin(rows, rf, refs) for rf in bgt_refs},
    }
    book_fold = _resolve_book_fold(rows, st_cd)
    # MAJ_CAT tie order exactly as Python sorts it (Excel collates '_' differently).
    maj_rank = {m: i + 1 for i, m in enumerate(sorted({str(r.get('MAJ_CAT') or '') for r in rows}))}

    # ENGINE INPUTS band
    extra = [{'band': 'ENGINE INPUTS (used by the formulas)', 'key': '_BOOK_FOLD_ST', 'header': 'BOOK FOLD STORE'},
             {'band': 'ENGINE INPUTS (used by the formulas)', 'key': '_UPC_NEW_STORE', 'header': 'UPC NEW STORE'},
             {'band': 'ENGINE INPUTS (used by the formulas)', 'key': '_TIE', 'header': 'MAJ CAT SORT ORDER'}]
    for rk, pct in (ctx['algo_fix'] or []):
        name = next(rf['name'] for rf in refs if rf['key'] == rk)
        extra.append({'band': 'ENGINE INPUTS (used by the formulas)', 'key': f'_ALGO_PCT_{rk}',
                      'header': f'ALGO FIX % — {name}', 'const': pct})
    for e in extra:
        e['phys'] = e['key']
        e['ref'] = None
    allcols = cols + extra
    def _upc_new(r):
        # space_plan.py UPC_NEW_STORE: STAT = UPC and EOMONTH(OP DATE, 1) >= FY start of the plan.
        op, pdt = _as_date(r.get('ST_OP_DATE')), _as_date(r.get('PLAN_DT'))
        if str(r.get('STAT') or '').strip().upper() != 'UPC' or not op or not pdt:
            return False
        fy0 = date(pdt.year if pdt.month >= 4 else pdt.year - 1, 4, 1)
        k = op.year * 12 + (op.month - 1) + 2          # first day of the month AFTER next
        eomonth_1 = date(k // 12, k % 12 + 1, 1) - timedelta(days=1)
        return eomonth_1 >= fy0

    for r in rows:
        r['_BOOK_FOLD_ST'] = book_fold
        r['_UPC_NEW_STORE'] = _upc_new(r)
        r['_TIE'] = maj_rank.get(str(r.get('MAJ_CAT') or ''), 0)
        for e in extra:
            if 'const' in e:
                r[e['key']] = e['const']

    formulas = _formulas(ctx)
    idx = {}
    for i, c in enumerate(allcols):
        idx.setdefault(c['key'], i)
    n = len(rows)
    last = FIRST + n                                   # 1-based last data row

    def render(tpl, r1):
        def sub(m):
            k = m.group(1) or m.group(2)
            if k not in idx:
                raise KeyError(k)
            L = _col_letter(idx[k])
            return f'{L}{r1}' if m.group(1) else f'${L}${FIRST + 1}:${L}${last}'
        return '=' + _TPL.sub(sub, tpl)

    # ── write ──
    tmpdir = tempfile.mkdtemp(prefix='aks_sp_fx_wb_')
    fname = f'FixtureCore_Formulas_{log["PLAN_MONTH"] or save_id}_{st_cd}_save{save_id}.xlsx'
    path = os.path.join(tmpdir, re.sub(r'[^\w.\-]+', '_', fname))
    wb = xlsxwriter.Workbook(path, {'strings_to_numbers': False, 'strings_to_formulas': False,
                                    'nan_inf_to_errors': True})
    F = lambda **k: wb.add_format({'font_name': 'Calibri', 'font_size': 10, **k})   # noqa: E731
    band_f = F(bold=True, font_color='#FFFFFF', bg_color='#1F4E79', align='center', valign='vcenter', border=1)
    band_x = F(bold=True, font_color='#FFFFFF', bg_color='#7F6000', align='center', valign='vcenter', border=1)
    hdr = {'src': F(bold=True, bg_color='#E7E6E6', text_wrap=True, valign='top', border=1),
           'algo': F(bold=True, bg_color='#D9E1F2', text_wrap=True, valign='top', border=1),
           'out': F(bold=True, bg_color='#C6EFCE', text_wrap=True, valign='top', border=1),
           'hier': F(bold=True, bg_color='#D9E1F2', text_wrap=True, valign='top', border=1),
           'inp': F(bold=True, bg_color='#FFF2CC', text_wrap=True, valign='top', border=1)}
    num_src, num_fx = F(num_format='0.00##'), F(num_format='0.00##', font_color='#1F3864')
    pct_src, pct_fx = F(num_format='0.00%'), F(num_format='0.00%', font_color='#1F3864')
    txt, txt_fx = F(), F(font_color='#1F3864')
    date_f = F(num_format='dd-mmm-yyyy')
    inp_f = F(bg_color='#FFF2CC', num_format='0.00##')

    ws = wb.add_worksheet('Fixture Core')
    ws.freeze_panes(FIRST, 9)
    # band row
    start = 0
    while start < len(allcols):
        end = start
        while end + 1 < len(allcols) and allcols[end + 1]['band'] == allcols[start]['band']:
            end += 1
        fmt = band_x if allcols[start]['band'].startswith('ENGINE INPUTS') else band_f
        if end > start:
            ws.merge_range(0, start, 0, end, allcols[start]['band'], fmt)
        else:
            ws.write(0, start, allcols[start]['band'], fmt)
        start = end + 1
    ws.set_row(HEAD_ROW, 42)

    n_fx = 0
    kept_values = []
    for ci, c in enumerate(allcols):
        k = c['key']
        spec = formulas.get(k)
        is_pct = k in _PCT_COLS or any(k.endswith(s) for s in _PCT_METRICS)
        if k.startswith('_') and k != '_UPC_NEW_STORE':
            kind = 'inp'
        elif spec:
            kind = spec[1]
        else:
            kind = 'src'
        ws.write(HEAD_ROW, ci, c['header'], hdr[kind])
        ws.set_column(ci, ci, max(9, min(22, len(str(c['header'])) * 0.9)))
        # say why a derivable column stayed a value
        note = None
        if k == 'ALGO FIX' and not spec:
            note = ('Engine value. The ALGO FIX references / % of this run could not be matched to the '
                    'reference blocks in this save, so no formula is shown for it.')
        elif k == 'APF' and not spec:
            note = 'Engine value (APF is not ST Area / ST TTL Fix on every row of this store).'
        elif k.endswith('_REF_GM_V_PCT'):
            note = ('Engine value: the average GM V% (> 10%) of this category across EVERY store of the run '
                    '(MAJ_CAT x STATE). A one-store sheet cannot see the other stores.')
        elif k.endswith('_GM_V') and any(rf['bgt'] and rf['cols'].get('GM_V') == k for rf in refs) and not spec:
            note = 'Engine value: the LYSP reference this BGT margin came from is not in this save.'
        if note:
            ws.write_comment(HEAD_ROW, ci, note, {'x_scale': 2, 'y_scale': 1.4})
            kept_values.append(c['header'])
        for ri, r in enumerate(rows):
            R = FIRST + ri
            v = r.get(k)
            if spec:
                try:
                    formula = render(spec[0], R + 1)
                except KeyError as miss:
                    logger.warning('[sp-fx-wb] %s: column %s missing, kept as value', k, miss)
                    spec = None
                else:
                    cached = v if isinstance(v, (int, float)) and not (isinstance(v, float) and math.isnan(v)) else (
                        v if isinstance(v, str) else 0)
                    if k == '_UPC_NEW_STORE':
                        cached = bool(v)
                    ws.write_formula(R, ci, formula, pct_fx if is_pct else (txt_fx if isinstance(cached, str) else num_fx),
                                     cached)
                    n_fx += 1
                    continue
            if k in _BLANK_COLS:
                continue
            if k in _DATE_COLS:
                dv = _as_date(v)
                if dv:
                    ws.write_datetime(R, ci, dv, date_f)
                elif v not in (None, ''):
                    ws.write(R, ci, str(v), txt)
                continue
            if v is None or v == '':
                continue
            if kind == 'inp':
                ws.write_number(R, ci, float(v), inp_f)
            elif isinstance(v, bool):
                ws.write_number(R, ci, int(v), num_src)
            elif isinstance(v, (int, float)):
                ws.write_number(R, ci, float(v), pct_src if is_pct else num_src)
            else:
                try:                                   # DECIMAL from Snowflake
                    ws.write_number(R, ci, float(v), pct_src if is_pct else num_src)
                except (TypeError, ValueError):
                    ws.write_string(R, ci, str(v), txt)
    ws.autofilter(HEAD_ROW, 0, FIRST + n - 1, len(allcols) - 1)

    # Read me
    rd = wb.add_worksheet('Read me')
    rd.set_column(0, 0, 110)
    lines = [
        ('Fixture Core — formula workbook', F(bold=True, font_size=14, font_color='#1F4E79')),
        (f'Save {save_id} · plan month {log["PLAN_MONTH"] or "—"} · plan date {log["PLAN_DT"]} · store {st_cd} · {n} rows', None),
        ('', None),
        ('Columns are in the Fixture Core export order. Header colours:', F(bold=True)),
        ('  Grey    — source value (master, lookup or reference history), exactly as saved.', hdr['src']),
        ('  Blue    — calculated: a real Excel formula replicating the engine code. Click a cell to see it.', hdr['algo']),
        ('  Green   — result: a formula for one of the answers the plan delivers.', hdr['out']),
        ('  Yellow  — engine input the grid does not show (book-fold flag, ALGO FIX %, sort order).', hdr['inp']),
        ('', None),
        ('Every formula cell opens with the engine\'s saved value; Excel then recalculates it from the formula.', None),
        ('B&M INPUT is blank, as the engine emits it — type an override there and the chain re-flows.', None),
        ('Floor sums use SUMIFS on Store x Floor (x DIV where the engine groups by division).', None),
        ('The top-up passes rank rows by demand, ties broken by MAJ CAT SORT ORDER (the engine\'s own order).', None),
        (f'{n_fx:,} formula cells written.', None),
    ]
    if kept_values:
        lines += [('', None), ('Kept as engine values (see the header comment for why):', F(bold=True))]
        lines += [(f'  {h}', None) for h in kept_values]
    for i, (t, fmt) in enumerate(lines):
        rd.write(i, 0, t, fmt) if fmt else rd.write(i, 0, t)
    wb.close()
    logger.info('[sp-fx-wb] save %s store %s: %d rows, %d cols, %d formulas, algo_fix=%s margin=%s',
                save_id, st_cd, n, len(allcols), n_fx, ctx['algo_fix'], ctx['bgt_margin'])
    return FileResponse(path, filename=os.path.basename(path),
                        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
