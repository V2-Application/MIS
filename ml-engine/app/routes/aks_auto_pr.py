"""aks_auto_pr.py — Auto PR (02-Nov-2026): the MONTHLY Purchase Plan on Auto Sale's data.

The monthly Purchase Plan algorithm (``algorithms.purchase_plan_month``, imported, not
copied) at RDC × MAJ_CAT × month, fed from Auto Sale's own Transfer In columns instead
of ``AKS_GOLD.MTF_IN_PLAN``. Everything else is read exactly as
``aks_purchase_plan_month.py`` reads it: DC / GRT stock, GRT contribution %, delivery
pending, bin capacity, the Algo Config parameters and the slot window.

  reads   AKS_GOLD.AUTO_SALE_NEW_PLAN (the (run, month) pairs the caller names)
          + the Purchase Plan's AKS_SILVER inputs
  writes  AKS_GOLD.AUTO_PR_PLAN (RUN_ID = the Auto PR run; db-scripts/533)
  caller  planning-service routes/akash/autoPr.js (owns AKS_OPS.AUTO_PR_RUN)

INPUT MAP (Purchase Plan input -> Auto Sale, Σ over the RDC's stores)
  trf       TRF_IN_STK_Q    -> TRF_IN_QTY
  disp      BGT_DISP_CL_Q   -> BGT_DISP_CL
  mbq       BGT_ST_CL_MBQ   -> MBQ
  net_cl    NET_ST_CL_STK_Q -> NET_CL_STOCK
  excess    ST_CL_EXCESS_Q  -> EXCESS
  short     ST_CL_SHORT_Q   -> SHORT
  net_op    NET_BGT_CF      -> NET_BGT_CF
  dc_mbq    DC_MBQ          -> DC_MBQ
  summer    SUMMER_GRT_Q    -> 0 (Auto Sale has no summer-GRT column)
  DC / GRT  the MSA GRT upload (SLV_MTF_DC_STOCK), or - DC stock date picked - that date rebuilt
            from Open Stock > DC Stock's source for the picked locations (AUTO_PR_DCSTK)
  sale      SLV_MTF_SALE_QTY CM series -> each month's CM_SALE; past the last month the
            last month's CM1_SALE / CM2_SALE (the next months' SALE-Q RXL CAP)
The month after the last has no Transfer In, so the last month's CM+1 TRF OUT is 0.

GRID LEVELS (03-Nov-2026): ``gridLevel`` set (SZ, SEG, VND, YRN, WVE, FIT, CLR) reads
AKS_GOLD.AUTO_SALE_GRID_PLAN of that level instead, RDC x MAJ_CAT x GRID_VALUE x month. The
algorithm is the same function: each (MAJ_CAT, GRID_VALUE) pair is one "category" key to it.
  combos    the (category, value) pairs the Auto Sale grid rows carry, plus any DC-stock pair;
            BIN CAP / SSN / hierarchy off the category's product-master row
  DC / GRT  DC stock date picked: exact, the DC articles grouped by the level's product-master
            column (AUTO_PR_DCSTK.GRID_VALUE)  -> dc_alloc 'EXACT'
            MSA GRT upload (category only): split over the category's values by their share of
            the run's CM sale (else TRF IN + MBQ, else equally); a category with no grid row
            keeps its stock on value 'NA'    -> dc_alloc 'SALE_SHARE'
  DEL PEND  category only (SLV_MTF_DEL_PEND): split by the same share.
GEN-ART COLOUR LEVELS (04-Nov-2026): ``gridLevel`` GC_MAJ / GC_ART / GC_CLR / GC_AC reads the Gen-Art
Colour run's Transfer In columns (AKS_GOLD.VW_AUTO_GENCLR_LONG, store x gen-art x colour x month).
GC_MAJ sums them to RDC x MAJ_CAT exactly as MAJ does; the others are grid-style with GRID_VALUE =
the gen-art, the colour, or "gen-art | colour".
UNITS: the Purchase Plan's inputs and output are in THOUSANDS (SLV_MTF_DC_STOCK, _DEL_PEND,
MTF_PP_PLAN); Auto Sale is in pieces, so every Auto Sale sum is / 1000 and AUTO_PR_PLAN is in
thousands like MTF_PP_PLAN.
"""
from __future__ import annotations

import logging
import time
from datetime import date
from typing import Optional

from fastapi import APIRouter
from pydantic import BaseModel

from .. import sfdb
from ..algo_params import load_algo_params
from ..algorithms.purchase_plan_month import compute_purchase_plan_month
from ..utils.mtf_window import WINDOW_SLOTS, load_window_start, months_between
from .aks_purchase_plan_month import MTF_PP_COLS
from .aks_transfer_in import (GLD, SLV, MissingSourceError, as_float, as_int, assert_no_duplicates, gold_delete,
                              gold_write, normalise_months, require_object, rows_to_dicts, ssn_out)
from .aks_transfer_in_month import CM_COLS, CM_NUMS

logger = logging.getLogger(__name__)
router = APIRouter()

T_ASN = f'{GLD}.AUTO_SALE_NEW_PLAN'
OUT = 'AUTO_PR_PLAN'
OUT_COLS = ['RUN_ID'] + MTF_PP_COLS[:4] + ['SEG', 'DIV', 'SUB_DIV', 'GRID_LEVEL', 'GRID_VALUE'] + MTF_PP_COLS[4:]
T_GRID = f'{GLD}.AUTO_SALE_GRID_PLAN'
GRID_LEVELS = {'SZ', 'SEG', 'VND', 'YRN', 'WVE', 'FIT', 'CLR', 'GAC'}   # GAC = Gen-Art x Colour (04-Nov-2026): a Sub-Grid level like the others
# Gen-Art Colour: level -> the long view's grid-value expression (None = MAJ_CAT only); autoPr.js GC_LEVELS
GC_LEVELS = {'GC_MAJ': None, 'GC_ART': 'TRIM(a.GEN_ART_NUMBER)', 'GC_CLR': 'a.CLR',
             'GC_AC': "TRIM(a.GEN_ART_NUMBER) || ' | ' || a.CLR"}
T_GC = (f"(SELECT RUN_ID, ST_CD, MAJ_CAT, GEN_ART_NUMBER, CLR, TRY_TO_DATE(MONTH_YEAR, 'MON-YYYY') AS MONTH_DATE, "
        f"TRF_IN_QTY, BGT_DISP_CL, MBQ, NET_CL_STOCK, EXCESS, SHORT, NET_BGT_CF, DC_MBQ, CM_SALE, CM1_SALE, CM2_SALE "
        f"FROM {GLD}.VW_AUTO_GENCLR_LONG)")
SEP = '\x1f'          # (MAJ_CAT, GRID_VALUE) -> one algorithm key


def _key(cat: str, gv) -> str:
    return f'{cat}{SEP}{gv}'


def _split(key: str):
    cat, _, gv = str(key).partition(SEP)
    return cat, gv
MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']


class AutoPrPair(BaseModel):
    runId: int
    monthDate: str          # 'YYYY-MM-01'


class AutoPrRequest(BaseModel):
    prRunId: int
    pairs: list[AutoPrPair]
    createdBy: Optional[str] = 'system'
    useDelPend: Optional[bool] = True
    # DC stock date (Open Stock > DC Stock): AKS_GOLD.AUTO_PR_DCSTK rows of this run, written by
    # autoPr.js for the picked date and locations. None = the MSA GRT upload, as the Purchase Plan.
    dcStkRunId: Optional[int] = None
    # Sub-Grid level (SZ, SEG, ...): read AUTO_SALE_GRID_PLAN of it, RDC x MAJ_CAT x GRID_VALUE. None = MAJ_CAT.
    gridLevel: Optional[str] = None


def _mid(d: str) -> int:
    y, m = int(d[:4]), int(d[5:7])
    return y * 100 + m


def _next_mid(mid: int) -> int:
    y, m = divmod(mid, 100)
    return (y + 1) * 100 + 1 if m == 12 else mid + 1


def _month_row(mid: int) -> dict:
    """A month the calendar does not hold, built the way the calendar holds one."""
    y, m = divmod(mid, 100)
    nxt = _next_mid(mid)
    end = date.fromordinal(date(nxt // 100, nxt % 100, 1).toordinal() - 1)
    return {'MONTH_ID': mid, 'CAL_YEAR': y, 'CAL_MONTH': m, 'MONTH_NM': MON[m - 1],
            'MN_ST_DT': date(y, m, 1), 'MN_END_DT': end}


def load_auto_pr_inputs(req: AutoPrRequest, conn) -> dict:
    for obj in ('SLV_MTF_MONTH_CALENDAR', 'SLV_TRF_STORE_MASTER', 'SLV_DIM_PRODUCT',
                'SLV_MTF_BIN_CAPACITY', 'SLV_MTF_DC_STOCK', 'SLV_MTF_GRT_CONTRIBUTION',
                'SLV_MTF_DEL_PEND'):
        require_object(obj)
    level = (req.gridLevel or '').upper().strip() or None
    gc = level in GC_LEVELS
    if level and level not in GRID_LEVELS and not gc:
        raise ValueError(f'Unknown grid level {req.gridLevel!r}.')
    grid = None if level in (None, 'GC_MAJ') else level      # grid-style keys (MAJ_CAT x value)
    require_object('VW_AUTO_GENCLR_LONG' if gc else 'AUTO_SALE_GRID_PLAN' if grid else 'AUTO_SALE_NEW_PLAN', schema='AKS_GOLD')

    pairs = sorted({(int(p.runId), p.monthDate[:10]) for p in req.pairs}, key=lambda x: x[1])
    mids = [_mid(d) for _, d in pairs]
    if len(set(mids)) != len(mids):
        raise ValueError('Each month may come from one Auto Sale run only.')
    for a, b in zip(mids, mids[1:]):
        if b != _next_mid(a):
            raise ValueError('The months must be consecutive (the purchase plan chains month to month).')

    # 1. Months — the Transfer In calendar's rows, or built for a month it does not hold.
    cal = {m['MONTH_ID']: m for m in normalise_months(sfdb.query(f"""
        SELECT MONTH_ID, CAL_YEAR, CAL_MONTH, MONTH_NM, MN_ST_DT, MN_END_DT
        FROM {SLV}.SLV_MTF_MONTH_CALENDAR WHERE MONTH_ID IN ({', '.join(str(m) for m in mids)})
    """, conn=conn))}
    months = [cal.get(m) or _month_row(m) for m in mids]
    window_start = load_window_start(sfdb, SLV, conn) or mids[0]
    if months_between(window_start, mids[0]) < 0:
        raise ValueError(f'{mids[0]} is before the Transfer In calendar window (starts {window_start}): '
                         f'GRT % and delivery pending have no slot for it.')

    # 2. Auto Sale's Transfer In columns, Σ per RDC × MAJ_CAT × month in THOUSANDS (stores as the
    #    Purchase Plan takes them: an RDC, and not CLOSED / INACTIVE).
    vals = ', '.join(f"({r}, '{d}'::DATE)" for r, d in pairs)
    trf_agg_map: dict = {}
    sale_by: dict = {}          # (rdc, cat) -> {mid: (cm, cm1, cm2)}
    rdc_nm: dict = {}
    src = T_GC if gc else T_GRID if grid else T_ASN
    gv_expr = GC_LEVELS[level] if gc else 'a.GRID_VALUE'
    gv_sel = f"COALESCE(NULLIF(UPPER(TRIM({gv_expr})), ''), 'NA')" if grid else "''"
    grid_where = f"AND a.GRID_LEVEL = '{grid}'" if grid and not gc else ''
    # Bulk (Arrow) fetch, not a Row mapping per result row (04-Nov-2026): Gen-Art x Colour returns ~0.9M
    # rows (RDC x MAJ_CAT x gen-art x colour x month) and the per-row path took 2+ min of the Purchase stage.
    agg = sfdb.read_dataframe(f"""
        WITH P (RUN_ID, MONTH_DATE) AS (SELECT * FROM VALUES {vals})
        SELECT s.RDC_CD, MAX(s.RDC_NM) AS RDC_NM, a.MAJ_CAT, {gv_sel} AS GV,
               YEAR(a.MONTH_DATE) * 100 + MONTH(a.MONTH_DATE) AS MONTH_ID,
               SUM(IFNULL(a.TRF_IN_QTY,    0)) / 1000 AS TRF,
               SUM(IFNULL(a.BGT_DISP_CL,   0)) / 1000 AS DISP,
               SUM(IFNULL(a.MBQ,           0)) / 1000 AS MBQ,
               SUM(IFNULL(a.NET_CL_STOCK,  0)) / 1000 AS NET_CL,
               SUM(IFNULL(a.EXCESS,        0)) / 1000 AS EXCESS,
               SUM(IFNULL(a.SHORT,         0)) / 1000 AS SHORT,
               SUM(IFNULL(a.NET_BGT_CF,    0)) / 1000 AS NET_OP,
               SUM(IFNULL(a.DC_MBQ,        0)) / 1000 AS DC_MBQ,
               SUM(IFNULL(a.CM_SALE,       0)) / 1000 AS CM_SALE,
               SUM(IFNULL(a.CM1_SALE,      0)) / 1000 AS CM1_SALE,
               SUM(IFNULL(a.CM2_SALE,      0)) / 1000 AS CM2_SALE
        FROM {src} a
        JOIN P ON P.RUN_ID = a.RUN_ID AND P.MONTH_DATE = a.MONTH_DATE
        JOIN {SLV}.SLV_TRF_STORE_MASTER s ON s.ST_CD = a.ST_CD
        WHERE s.RDC_CD IS NOT NULL {grid_where}
          AND (s.STATUS IS NULL OR s.STATUS NOT IN ('CLOSED','INACTIVE'))
        GROUP BY s.RDC_CD, a.MAJ_CAT, GV, MONTH_ID
    """, conn=conn)
    agg_cols = {str(c).upper(): agg[c].tolist() for c in agg.columns}
    del agg
    for i in range(len(agg_cols.get('MONTH_ID', []))):
        row = {c: v[i] for c, v in agg_cols.items()}
        rdc, mid = row['RDC_CD'] or '', as_int(row['MONTH_ID'])
        cat = _key(str(row['MAJ_CAT']).strip().upper(), row['GV']) if grid else row['MAJ_CAT']
        rdc_nm[rdc] = row.get('RDC_NM') or rdc_nm.get(rdc) or ''
        trf_agg_map.setdefault(rdc, {}).setdefault(cat, {})[mid] = {
            'trf': as_float(row.get('TRF')), 'disp': as_float(row.get('DISP')),
            'mbq': as_float(row.get('MBQ')), 'net_cl': as_float(row.get('NET_CL')),
            'excess': as_float(row.get('EXCESS')), 'short': as_float(row.get('SHORT')),
            'net_op': as_float(row.get('NET_OP')), 'dc_mbq': as_float(row.get('DC_MBQ')),
            'summer_grt': 0.0,
        }
        sale_by.setdefault((rdc, cat), {})[mid] = (
            as_float(row.get('CM_SALE')), as_float(row.get('CM1_SALE')), as_float(row.get('CM2_SALE')))
    del agg_cols

    # 3. The sale series on the slot window the algorithm indexes (slot 0 = window_start).
    n_slots = max(WINDOW_SLOTS, months_between(window_start, mids[-1]) + 4)
    sale_rdc_map: dict = {}
    for (rdc, cat), by_mid in sale_by.items():
        arr = [0.0] * n_slots
        for mid, (cm, _, _) in by_mid.items():
            arr[months_between(window_start, mid)] = cm
        last = by_mid.get(mids[-1])
        if last:
            s = months_between(window_start, mids[-1])
            arr[s + 1], arr[s + 2] = last[1], last[2]
        sale_rdc_map.setdefault(rdc, {})[cat] = arr

    # 4. RDC × category combos: the RDCs Auto Sale's stores sit under × the product
    #    master (the Purchase Plan's universe), SSN and hierarchy off the master row.
    prod = rows_to_dicts(sfdb.query(f"""
        SELECT p.MAJ_CAT, p.SSN, p.SEG, p.DIV, p.SUB_DIV, b.BIN_CAP, b.BIN_CAP_DC_TEAM
        FROM {SLV}.SLV_DIM_PRODUCT p
        LEFT JOIN {SLV}.SLV_MTF_BIN_CAPACITY b ON b.MAJ_CAT = p.MAJ_CAT
    """, conn=conn))
    hier = {p['MAJ_CAT']: p for p in prod}
    hier_u = {str(p['MAJ_CAT']).strip().upper(): p for p in prod}
    combos = []
    if not grid:
        for rdc in sorted(rdc_nm):
            for p in prod:
                combos.append({'RDC_CD': rdc, 'RDC_NM': rdc_nm[rdc], 'MAJ_CAT': p['MAJ_CAT'],
                               'SSN': ssn_out(p.get('SSN')), 'BIN_CAP': p.get('BIN_CAP'),
                               'BIN_CAP_DC_TEAM': p.get('BIN_CAP_DC_TEAM')})

    # 5-7. As aks_purchase_plan_month.load_pp_month_inputs reads them.
    dc_stk_map: dict = {}
    dc_alloc = None
    if grid:
        dc_alloc = _grid_dc_and_combos(req, conn, prod, hier_u, rdc_nm, trf_agg_map, sale_by, mids, dc_stk_map, combos)
    elif req.dcStkRunId:
        # the picked date's stock, every active DC added together: it is each RDC's DC / GRT stock
        # (one RDC today, CO), matched to the product master's category case-insensitively
        by_cat = {str(r['MAJ_CAT']).strip().upper(): {'dc': as_float(r.get('DC_STK_Q')), 'grt': as_float(r.get('GRT_STK_Q'))}
                  for r in sfdb.query(f"SELECT MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM {GLD}.AUTO_PR_DCSTK WHERE RUN_ID = @r",
                                      {'r': int(req.dcStkRunId)}, conn=conn)}
        for rdc in rdc_nm:
            dc_stk_map[rdc] = {p['MAJ_CAT']: by_cat[str(p['MAJ_CAT']).strip().upper()]
                               for p in prod if str(p['MAJ_CAT']).strip().upper() in by_cat}
    else:
        for row in sfdb.query(f"""
            SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM {SLV}.SLV_MTF_DC_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_DC_STOCK)
        """, conn=conn):
            dc_stk_map.setdefault(row['RDC_CD'] or '', {})[row['MAJ_CAT']] = {
                'dc': as_float(row.get('DC_STK_Q')), 'grt': as_float(row.get('GRT_STK_Q'))}

    grt_map: dict = {}
    for row in sfdb.query(f"SELECT SSN, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_GRT_CONTRIBUTION", conn=conn):
        grt_map[(ssn_out(row['SSN']) or '').strip().upper()] = [as_float(row.get(f'CM_{n}')) for n in CM_NUMS]

    del_pend_map: dict = {}
    if req.useDelPend is not False:
        for row in sfdb.query(f"SELECT RDC_CD, MAJ_CAT, {', '.join(CM_COLS)} FROM {SLV}.SLV_MTF_DEL_PEND", conn=conn):
            del_pend_map.setdefault(row['RDC_CD'] or '', {})[row['MAJ_CAT']] = [
                as_float(row.get(f'CM_{n}')) for n in CM_NUMS]
        if grid:
            del_pend_map = _split_by_share(del_pend_map, combos)

    return {'months': months, 'combos': combos, 'hier': hier, 'trf_agg_map': trf_agg_map,
            'next_month_id': _next_mid(mids[-1]), 'sale_rdc_map': sale_rdc_map,
            'dc_stk_map': dc_stk_map, 'grt_map': grt_map, 'del_pend_map': del_pend_map,
            'window_start': window_start, 'grid': grid, 'level': level, 'dc_alloc': dc_alloc, 'hier_u': hier_u}


def _shares(combos: list) -> dict:
    """{(rdc, CAT_UPPER): {key: share}} — each value's share of its category (combo['_W'])."""
    by: dict = {}
    for c in combos:
        cat, _ = _split(c['MAJ_CAT'])
        by.setdefault((c['RDC_CD'], str(cat).strip().upper()), []).append(c)
    out: dict = {}
    for k, cs in by.items():
        tot = sum(max(c.get('_W', 0.0), 0.0) for c in cs)
        out[k] = {c['MAJ_CAT']: (max(c.get('_W', 0.0), 0.0) / tot if tot > 0 else 1.0 / len(cs)) for c in cs}
    return out


def _split_by_share(cat_map: dict, combos: list) -> dict:
    """{rdc: {MAJ_CAT: [12 values]}} at category level -> {rdc: {key: [..]}} split by the value shares."""
    sh = _shares(combos)
    out: dict = {}
    for rdc, cats in cat_map.items():
        for cat, arr in cats.items():
            for key, f in (sh.get((rdc, str(cat).strip().upper())) or {}).items():
                out.setdefault(rdc, {})[key] = [v * f for v in arr]
    return out


def _grid_dc_and_combos(req, conn, prod, hier_u, rdc_nm, trf_agg_map, sale_by, mids, dc_stk_map, combos) -> str:
    """Grid level: build the (rdc, category x value) combos and their DC / GRT stock. Returns dc_alloc."""
    def combo(rdc, cat_u, gv, w=0.0):
        p = hier_u.get(cat_u) or {}
        return {'RDC_CD': rdc, 'RDC_NM': rdc_nm.get(rdc, ''), 'MAJ_CAT': _key(cat_u, gv),
                'SSN': ssn_out(p.get('SSN')), 'BIN_CAP': p.get('BIN_CAP'),
                'BIN_CAP_DC_TEAM': p.get('BIN_CAP_DC_TEAM'), '_W': w}

    seen: dict = {}
    for rdc, cats in trf_agg_map.items():
        for key, by_mid in cats.items():
            cat, gv = _split(key)
            sale = sum(v[0] for v in (sale_by.get((rdc, key)) or {}).values())
            alt = sum(m.get('trf', 0.0) + m.get('mbq', 0.0) for m in by_mid.values())
            seen[(rdc, cat, gv)] = sale if sale > 0 else alt * 1e-6
    if req.dcStkRunId:
        # exact: the DC articles grouped by the level's column, every active DC added (one RDC today)
        rows = sfdb.query(f"SELECT MAJ_CAT, GRID_VALUE, DC_STK_Q, GRT_STK_Q FROM {GLD}.AUTO_PR_DCSTK WHERE RUN_ID = @r",
                          {'r': int(req.dcStkRunId)}, conn=conn)
        for rdc in rdc_nm:
            for r in rows:
                cat_u = str(r['MAJ_CAT']).strip().upper()
                if cat_u not in hier_u:
                    continue
                gv = str(r.get('GRID_VALUE') or 'NA').strip().upper() or 'NA'
                seen.setdefault((rdc, cat_u, gv), 0.0)
                key = _key(cat_u, gv)
                dc_stk_map.setdefault(rdc, {})[key] = {'dc': as_float(r.get('DC_STK_Q')), 'grt': as_float(r.get('GRT_STK_Q'))}
        alloc = 'EXACT'
    else:
        alloc = 'SALE_SHARE'
    # combos: the grid rows (+ the DC-stock pairs); keys are UPPER(category) x value throughout
    for (rdc, cat_u, gv), w in sorted(seen.items()):
        combos.append(combo(rdc, cat_u, gv, w))
    if alloc == 'SALE_SHARE':
        cat_stk: dict = {}
        for row in sfdb.query(f"""
            SELECT RDC_CD, MAJ_CAT, DC_STK_Q, GRT_STK_Q FROM {SLV}.SLV_MTF_DC_STOCK
            WHERE SNAP_DATE = (SELECT MAX(SNAP_DATE) FROM {SLV}.SLV_MTF_DC_STOCK)
        """, conn=conn):
            cat_stk.setdefault(row['RDC_CD'] or '', {})[str(row['MAJ_CAT']).strip().upper()] = (
                as_float(row.get('DC_STK_Q')), as_float(row.get('GRT_STK_Q')))
        have = {(c['RDC_CD'], str(_split(c['MAJ_CAT'])[0]).strip().upper()) for c in combos}
        for rdc in rdc_nm:
            for cat_u, _ in (cat_stk.get(rdc) or {}).items():
                if cat_u in hier_u and (rdc, cat_u) not in have:
                    combos.append(combo(rdc, cat_u, 'NA'))      # stock with no grid row stays on 'NA'
        sh = _shares(combos)
        for rdc, cats in cat_stk.items():
            for cat_u, (dc, grt) in cats.items():
                for key, f in (sh.get((rdc, cat_u)) or {}).items():
                    dc_stk_map.setdefault(rdc, {})[key] = {'dc': dc * f, 'grt': grt * f}
    return alloc


@router.post('/auto-pr')
def execute_auto_pr(req: AutoPrRequest):
    t0 = time.time()
    if not req.pairs:
        return {'ok': False, 'error': 'No Auto Sale months to read.'}
    try:
        with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
            inp = load_auto_pr_inputs(req, conn)
            if not inp['trf_agg_map']:
                return {'ok': False, 'error': 'The picked Auto Sale months have no rows for any RDC store.'}
            rows = compute_purchase_plan_month(
                months=inp['months'], combos=inp['combos'], trf_agg_map=inp['trf_agg_map'],
                next_month_id=inp['next_month_id'], sale_rdc_map=inp['sale_rdc_map'],
                dc_stk_map=inp['dc_stk_map'], grt_map=inp['grt_map'],
                del_pend_map=inp['del_pend_map'], created_by=req.createdBy,
                params=load_algo_params(conn), window_start=inp['window_start'],
            )
            grid = inp['grid']
            for r in rows:
                if grid:
                    cat_u, r['GRID_VALUE'] = _split(r['MAJ_CAT'])
                    h = inp['hier_u'].get(cat_u) or {}
                    r['MAJ_CAT'] = h.get('MAJ_CAT') or cat_u
                else:
                    r['GRID_VALUE'] = None
                    h = inp['hier'].get(r['MAJ_CAT']) or {}
                r['GRID_LEVEL'] = inp['level'] or 'MAJ'
                r['RUN_ID'] = req.prRunId
                r['SEG'], r['DIV'], r['SUB_DIV'] = h.get('SEG'), h.get('DIV'), h.get('SUB_DIV')
            where, dp = 'RUN_ID = @r', {'r': req.prRunId}
            gold_delete(conn, OUT, where, dp)
            total = gold_write(conn, OUT, OUT_COLS, rows, ssn_col=None)
            assert_no_duplicates(conn, OUT, ['RUN_ID', 'RDC_CD', 'MAJ_CAT', 'GRID_VALUE', 'MONTH_ID'], where, dp)
    except (ValueError, MissingSourceError) as exc:
        return {'ok': False, 'error': str(exc)}
    elapsed = int((time.time() - t0) * 1000)
    logger.info('[aks-auto-pr] run %s: %s rows in %sms', req.prRunId, total, elapsed)
    return {'ok': True, 'rows': total, 'combos': len(inp['combos']),
            'months': len(inp['months']), 'elapsed_ms': elapsed, 'dc_alloc': inp['dc_alloc']}
