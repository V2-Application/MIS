"""
aks_month_plan_finals.py — AKS monthly plan: Plan Qty and everything after it,
per the SALE REVIEW TEMPLATE of 07-Oct-2026 (sheet "Saved Plan", columns AZ..CA).

AKS ONLY. The shared month_plan* builders (also the SQL Server engine) still
compute their own values; every AKS path — save-rows, stage, month-plan-save and
both Excel exports — calls ``compute()`` on the WHOLE month it holds and takes
these values instead. A month is one call because half of these columns are
store or state aggregates (SUMIFS / AVERAGEIFS in the sheet): a partial month
would give a wrong share, not an error.

Inputs per row the engine already has: the BASE Plan Qty (MAX of B1..B4 Sale-Q,
Min LYSP Qty, MIN RXL GR% QTY — with UPC / Zero Plan / LISTING already applied)
and Min LYSP Qty. Everything below follows the sheet, column by column:

  Q   REV SSN            MW / HW -> 'W', else the season
  AZ  MIN LYSP VAL QTY   APP: MAX(LYSP Value / ASP, 0), else 0          (x LISTING)
  BA  Min LYSP Val       MAX(Min LYSP Qty, AZ) x ASP
  BB  Bn GR% QTY         OLD: REV LYSP QTY-2 x MIN(1 + Bn VAL GR%, Bn GR% tab %), else 0;
                         NULL when base n off
  BC  Plan Qty           MAX(base Plan Qty, AZ, Bn GR% QTY of the bases on), 1 dp — still 0 for
                         UPC / Zero Plan / unlisted
  BD  Plan Val           Plan Qty x ASP
  BE  AVG MIX VAL        STAT OLD -> 0; else AVG(Plan Val > 0) of rows with the same
                         month + category whose REF_GRP_OLD = this REF_GRP_NEW (no state)
  BF  AVG MIX CNT%       BE / SUM(BE) of the store
  BI  BGT Sale Avg Val   STAT OLD -> Plan Val; else MAX(Plan Val, BF x BGT RXL x lakh)   (x LISTING)
  BJ  BGT Sale Avg Qty   BI / ASP
  BK  Sale with Str Q    IF(BJ > 0, 0, 1) x DISP-QTY / STR-Q divisor x days in the month
  BL  Sale with Str V    BK x ASP
  BM  INTIAL SALE_V      BI if > 0 else BL                                   (x LISTING)
  BN  INTIAL SALE_Q      BJ if > 0 else BK                                   (x LISTING)
  BO  Retail Final V     MAX(BA, BI / SUM(BI of store) x BGT RXL x lakh)     (x LISTING)
  BP  Retail Final Q     BO / ASP
  BQ  BGT W CONT%        SUM(BO of store, W) / SUM(BO of store)
  BR  INT LYSM W CONT%   SUM(LYSM Value of store, W) / SUM(LYSM Value of store)
  BS  LYSM W CONT%       STAT OLD -> BR; else AVG(BR > 0) over the rows of the same state
  BT  W-SALES            W: MAX(BO / SUM(BO of store, W) x MAX(BGT RXL x lakh x MAX(BS, BQ), 0), 0)
                         else 0
  BU  SALE VAL W WINTER  W: MAX(BT, 0); else BO / SUM(BO of store, not W)
                         x MAX(MIN(BGT RXL x lakh, SUM(BO of store)) - SUM(BT of store), 0)
  BV  WO STR Final V     Oct / Nov / Dec -> MAX(BU, GR, MIN(BA, LYSP Value)); other months -> MAX(GR, BO)
                         GR = largest Bn GR% VAL of the bases on (= Bn GR% QTY x ASP,
                         template BC) x LISTING (06-Nov-2026)
                         (template 08-Oct-2026: the Min LYSP Val floor is capped at last
                         year's value; LYSP Value = the plan's Final LYSP)
  BW  WO STR Final Q     BV / ASP
  BX  With STR Final Q   BW <= 0 -> BK, else BW                              (x LISTING)
  BY  With STR Final V   BX x ASP
  BZ  AREA               APF / DENSITY_7FT x DISP-QTY (unchanged)
  CA  PSF                BY / AREA / 30

January only, on WO STR Final Q (BW) and on With STR Final Q (BX) — the four
"ADD" columns of V-0073 SALE SUMMARY W & PW (REV SSN W: 0.65 / 15%, PW: 0.70 / 20%):
      ACP      ASP x 0.65 | 0.70        REV-ASP  ACP / 0.85 | 0.80
      GM%      REV-ASP / ACP - 1        REV-QTY  Q x ASP / REV-ASP
  except 16 winter-accessory categories (REV_QTY_KEEP_MAJCATS): REV-QTY = Q.
  Other seasons (A / S / OC / SSNL) in January: REV-QTY = Q, ACP / REV-ASP / GM% blank.

Operator choices (07-Oct-2026): keep LISTING; actual days in the month (the
sheet writes 30); Oct / Nov / Dec fixed as the winter-split months.
"""
from __future__ import annotations

from typing import Callable, Dict, List

from . import aks_month_plan_algo as A
from .month_plan_rows import _days_for_row

WINTER_MONTHS = (10, 11, 12)            # calendar months: OCT, NOV, DEC
WINTER_SSNS = ('MW', 'HW')              # folded to REV SSN 'W'

# Columns this module REPLACES in the shared 87-column tuple ...
OVERRIDE_COLS = [
    'MIN_LYSP_VAL', 'PLAN_QTY', 'PLAN_VAL', 'AVG_MIX_VAL', 'AVG_MIX_CNT_PCT',
    'BGT_SALE_AVG_QTY', 'BGT_SALE_AVG_VAL', 'SALE_WITH_STR_Q', 'SALE_WITH_STR_V',
    'INTIAL_SALE_Q', 'INTIAL_SALE_V', 'RETAIL_FINAL_V', 'RETAIL_FINAL_Q',
    'WO_STR_FINAL_V', 'WO_STR_FINAL_Q', 'WITH_STR_FINAL_Q', 'WITH_STR_FINAL_V',
    'AREA', 'PSF',
]
# ... and the seven it ADDS after them (db-scripts/447).
EXTRA_COLS = [
    'REV_SSN', 'MIN_LYSP_VAL_QTY', 'BGT_W_CONT_PCT', 'INT_LYSM_W_CONT_PCT',
    'LYSM_W_CONT_PCT', 'W_SALES', 'SALE_VAL_WITH_WINTER',
    # V-0073 SALE SUMMARY W & PW "ADD" columns, January only (db-scripts/498)
    'WO_STR_ACP', 'WO_STR_REV_ASP', 'WO_STR_GM_PCT', 'WO_STR_REV_QTY',
    'WITH_STR_ACP', 'WITH_STR_REV_ASP', 'WITH_STR_GM_PCT', 'WITH_STR_REV_QTY',
    # STR SALE: DISP-QTY / the MAJ_CAT x month divisor of the STR SALE V tab x days (db-scripts/520)
    'STR_SALE_DIV', 'STR_SALE_Q', 'STR_SALE_V',
    # Bn GR% QTY, template BB for B1 (db-scripts/544) — filled by apply_to_tuples
    'B1_GR_PCT_QTY', 'B2_GR_PCT_QTY', 'B3_GR_PCT_QTY', 'B4_GR_PCT_QTY',
    # Bn GR% VAL = Bn GR% QTY x ASP (db-scripts/546) — filled by apply_to_tuples
    'B1_GR_PCT_VAL', 'B2_GR_PCT_VAL', 'B3_GR_PCT_VAL', 'B4_GR_PCT_VAL',
]

# ── Bn GR% QTY (template BB, extended to the four bases; db-scripts/544) ─────
# =IF(Status="OLD", REV LYSP QTY-2 x MIN(1 + Bn VAL GR%, Bn GR% tab %), 0)
# Bn VAL GR% is a ratio (0.25 = 25%). The value is NULL wherever base n is off
# for the row — the same gate as every other Bn column of the plan: the base was
# not picked for the run, or its Month Ref Config BASEn switch is off for the
# month. The shared builder writes Bn VAL GR% as NULL exactly then, so that NULL
# is the gate. Read from the finished tuple, so it is the value that is saved.
#
# Bn GR% Configuration tab (ref_pct.B1_GR..B4_GR, month x season, APP | GM,
# default 100%). Operator, 06-Nov-2026: the tab % is the CAP on 1 + Bn VAL GR%
# (it replaces the fixed 200%):
#   Bn GR% QTY = REV LYSP QTY-2 x MIN(1 + Bn VAL GR%, Bn GR tab %)
# e.g. QTY-2 = 100, VAL GR% +30%: tab 200 -> 130 · tab 120 -> 120 · tab 100 -> 100.
# A cell never set takes the tab's Default (100% unless changed).


def gr_pct_qty(status, rev_lysp_qty2, val_gr_pct, tab_pct=100.0):
    """Bn GR% QTY for one base; None when the base is off for the row.
    ``tab_pct`` is the row's Bn GR% tab value — the cap on 1 + Bn VAL GR%."""
    if val_gr_pct is None:
        return None
    if str(status or '').strip().upper() != 'OLD':
        return 0.0
    cap = (100.0 if tab_pct is None else _f(tab_pct)) / 100     # 0 is a valid cap
    return _f(rev_lysp_qty2) * min(1 + _f(val_gr_pct), cap)


def make_gr_tab_pct_fn(req):
    """fn(r, n) -> the row's Bn GR% tab % (ref_pct.B{n}_GR), APP / GM aware via
    plan_formulas.seg_pct exactly as Base 1-4 % and Min RXL GR % resolve. The
    row's year is its FY start ('2026-27' -> 2026), else the request's FY; the
    month is the FY ordinal (Apr = 1). Blank grid / never saved -> 100."""
    from ..utils.plan_formulas import seg_pct
    rp = getattr(req, 'ref_pct', None) or {}
    maps, fbs = {}, {}
    for n in (1, 2, 3, 4):
        sl = rp.get(f'B{n}_GR') or {}
        raw = sl.get('by_year_month_season') or {}
        maps[n] = {int(yr): {int(m): dict(s) for m, s in months.items()}
                   for yr, months in raw.items()}
        A.attach_gm(maps[n], sl.get('gm_by_year_month_season'), sl.get('gm_default_pct'))
        fbs[n] = float(sl.get('default_pct') if sl.get('default_pct') is not None else 100)
    if not any(maps.values()) and all(v == 100 for v in fbs.values()):
        return lambda r, n: 100.0                       # nothing configured -> old values
    fy = str(getattr(req, 'fy', '') or '')
    req_yr = int(fy.split('-')[0]) if fy[:4].isdigit() else 0

    def _fn(r, n):
        s = str(_g(r, 'FY', 'fy', default='') or '')
        yr = int(s.split('-')[0]) if s[:4].isdigit() else req_yr
        cal_m = int(_f(_g(r, 'FY_MONTH', 'fy_month')))
        ord_ = (cal_m - 3) if cal_m >= 4 else (cal_m + 9)
        ssn = _g(r, 'SSN', 'ssn', default='') or ''
        return seg_pct(maps[n], fbs[n], yr, ord_, ssn, _g(r, 'seg', 'SEG'))
    return _fn


def gr_pct_val(gr_qty, asp):
    """Bn GR% VAL = Bn GR% QTY x ASP (sheet: =BB5*R5). None when Bn GR% QTY is
    None (base n off for the row); 0 when ASP is missing or <= 0.
    e.g. GR% QTY 114.3, ASP 286.65 -> 32,764.1."""
    if gr_qty is None:
        return None
    return gr_qty * asp if asp and asp > 0 else 0.0


def gr_on(r, n, base_entries, ref_flags_fn=None):
    """Is Bn GR% QTY a Plan Qty candidate for the row? Base n picked for the run
    AND the month's Month Ref Config Bn GR% switch not explicitly off
    (db-scripts/545). A never-set cell (None) is ON — the default the AKASH save
    always had (GR% QTY counted whenever base n was picked, whatever BASEn said),
    so nobody has to tick it. Independent of BASEn, which gates only Bn Sale-Q.
    e.g. BASE-1 off + B1 GR% unset -> B1 GR% QTY counts; B1 GR% red -> it doesn't."""
    if not base_entries[n - 1]:
        return False
    f = (ref_flags_fn(r) if ref_flags_fn else None) or {}
    return f.get(f'b{n}_gr') is not False


def gr_val_fn(helpers, base_entries, ref_flags_fn=None):
    """fn(r, n) -> Bn VAL GR% when Bn GR% QTY is on for the row (gr_on), else None
    — what apply_to_tuples takes as ``gr_val``."""
    return lambda r, n: (helpers['gr_val_display_for_row'](r, n)
                         if gr_on(r, n, base_entries, ref_flags_fn) else None)


def gr_max_for_row(r, helpers, base_entries, ref_flags_fn=None, gr_tab_pct=None):
    """Largest Bn GR% QTY of the bases ON for the row — the Plan Qty (BC) term —
    for the paths that hold engine helpers instead of save tuples (the exports).
    'On' is gr_on: base n picked for the run AND its Month Ref Config Bn GR%
    switch not off (unset -> on). None when no base is on.
    ``gr_tab_pct(r, n)`` -> the Bn GR% tab % (None -> 100)."""
    on = [n for n in (1, 2, 3, 4) if gr_on(r, n, base_entries, ref_flags_fn)]
    if not on:
        return None
    status = _g(r, 'store_status', 'STORE_STATUS')
    rev2 = helpers['rev_lysp_qty2_for_row'](r)
    return max(gr_pct_qty(status, rev2, helpers['gr_val_display_for_row'](r, n),
                          gr_tab_pct(r, n) if gr_tab_pct else 100.0) for n in on)

# ── STR SALE V tab (db-scripts/520): divisor per MAJ_CAT x calendar month ─────
# STR_SALE_Q = DISP-QTY / divisor x actual days of the month, STR_SALE_V = x ASP.
# A blank cell falls back to the Str-Q Divisor of Algo Config (m_str_q_div, 120).
# A NEW column next to Sale with Str Q / V, which keep the single divisor.
STR_DIV_TABLE = 'V2RETAIL.AKS_OPS.MONTH_PLAN_STR_DIV'
_STR_DIV_TTL = 60.0
_str_div_memo = {'at': 0.0, 'val': {}}


def _str_div_map() -> Dict[tuple, float]:
    """{(MAJ_CAT, 'YYYY-MM'): divisor}, read at most once a minute. A missing table
    or a read error -> {} (every row then uses the Algo Config divisor)."""
    import time
    if time.time() - _str_div_memo['at'] < _STR_DIV_TTL:
        return _str_div_memo['val']
    val: Dict[tuple, float] = {}
    try:
        from .. import sfdb
        for row in sfdb.query(f"SELECT MAJ_CAT, YEAR_MONTH, DIVISOR FROM {STR_DIV_TABLE} WHERE DIVISOR > 0"):
            val[(str(row['MAJ_CAT'] or '').strip().upper(), str(row['YEAR_MONTH'] or '').strip())] = float(row['DIVISOR'])
    except Exception:   # noqa: BLE001 — the column falls back, the plan must not fail
        val = {}
    _str_div_memo.update(at=time.time(), val=val)
    return val


def _year_month(r) -> str:
    """'YYYY-MM' of the row: MONTH_DATE, else FY ('2026-27') + FY_MONTH (calendar month)."""
    md = r.get('MONTH_DATE')
    if md:
        if hasattr(md, 'year'):
            return f"{md.year:04d}-{md.month:02d}"
        s = str(md)[:7]
        if len(s) == 7 and s[4] == '-':
            return s
    m = int(_f(r.get('FY_MONTH')))
    fy = str(r.get('FY') or '')
    y0 = int(fy.split('-')[0]) if fy[:4].isdigit() else 0
    if not (m and y0):
        return ''
    return f"{y0 if m >= 4 else y0 + 1:04d}-{m:02d}"

# Revised-price columns (V-0073 SALE SUMMARY-MAJ-CAT-30-SEP-2026 W& PW, sheet ACT):
# REV SSN -> (ACP as a share of ASP, REV-ASP = ACP / this). W: 15% margin, PW: 20%.
REV_MARGIN_MONTHS = (1,)                # calendar months: JAN
REV_MARGIN = {'W': (0.65, 0.85), 'PW': (0.70, 0.80)}
# Winter accessories the sheet leaves at their own quantity: REV-QTY = Q, no
# revision (operator, 17-Oct-2026; the sheet's 16 REV-QTY = QTY rows).
REV_QTY_KEEP_MAJCATS = frozenset({
    'KBW_CAP', 'KBW_EAR_BAND', 'KBW_GLOVES', 'KGW_CAP', 'KGW_EAR_BAND', 'KGW_GLOVES',
    'KIW_BOOTY', 'KIW_CAP', 'KIW_GLOVES', 'LW_CAP', 'LW_EAR_BAND', 'LW_GLOVES',
    'MW_CAP', 'MW_EAR_CAP', 'MW_GLOVES', 'MW_MUFFLER',
})


def _rev_margin(month: int, rev_ssn: str, asp: float, q: float, maj_cat: str = ''):
    """(ACP, REV-ASP, GM%, REV-QTY) for one sale base. REV-QTY keeps the sale
    value at the revised price: Q x ASP / REV-ASP — except REV_QTY_KEEP_MAJCATS,
    whose REV-QTY stays Q. Base Q 0 -> 0s (the sheet's IFERROR); another
    season in January -> REV-QTY = Q, the rest NULL; another month -> NULLs."""
    if month not in REV_MARGIN_MONTHS:
        return None, None, None, None
    f = REV_MARGIN.get(rev_ssn)
    if not f:
        return None, None, None, q
    if q <= 0 or asp <= 0:
        return 0.0, 0.0, 0.0, 0.0
    acp = asp * f[0]
    rev_asp = acp / f[1]
    rev_qty = q if maj_cat in REV_QTY_KEEP_MAJCATS else q * asp / rev_asp
    return acp, rev_asp, rev_asp / acp - 1, rev_qty


def _g(r, *names, default=None):
    """First non-None of several spellings (the row dicts mix lower / upper keys)."""
    for n in names:
        v = r.get(n)
        if v is not None:
            return v
    return default


def _f(v) -> float:
    try:
        return float(v) if v is not None and v != '' else 0.0
    except (TypeError, ValueError):
        return 0.0


def _ref(v) -> str:
    """REF_GRP key as the template compares it: blank / 0 are one group."""
    s = str(v if v is not None else '').strip()
    return '' if s in ('', '0', '0.0', 'None') else s


def _div(a: float, b: float) -> float:
    return a / b if b else 0.0


def compute(rows: List[dict],
            base_plan_qty: Callable[[int, dict], float],
            min_lysp_qty: Callable[[int, dict], float],
            *, m_lakh: float, m_str_q_div: float, m_days: int,
            ref_flags_fn=None,
            min_lysp_pct: Callable[[int, dict], float] = None,
            gr_max: Callable[[int, dict], float] = None) -> List[Dict[str, object]]:
    """One dict per row (same order) with OVERRIDE_COLS + EXTRA_COLS.

    min_lysp_pct(i, r) -> the row's Min LYSP % (the same % Min LYSP Qty uses:
    month x season grid by STAT, 0 when the term is off). It scales MIN LYSP VAL
    QTY (AZ), so a 0% grid cell gives AZ = 0. None -> 100%, as before."""
    zero_plan = getattr(ref_flags_fn, 'zero_plan', None)
    n = len(rows)
    out = [dict() for _ in range(n)]

    str_div = _str_div_map()

    # ── pass 1: row-level ────────────────────────────────────────────────────
    base = []
    for i, r in enumerate(rows):
        asp = _f(_g(r, 'asp', 'ASP'))
        lst = A.listing_of(r)
        seg = str(_g(r, 'seg', 'SEG', default='') or '').strip().upper()
        ssn = str(_g(r, 'ssn', 'SSN', default='') or '').strip().upper()
        status = str(_g(r, 'store_status', 'STORE_STATUS', default='') or '').strip().upper()
        stat = str(_g(r, 'stat', 'STAT', default='') or '').strip().upper()
        disp = _f(_g(r, 'disp_value', 'DISP_VALUE'))
        rxl = _f(_g(r, 'rxl_value', 'BGT_RXL'))
        mlq = _f(min_lysp_qty(i, r))

        rev_ssn = 'W' if ssn in WINTER_SSNS else ssn
        az_pct = 100.0 if min_lysp_pct is None else _f(min_lysp_pct(i, r))
        az = (max(_f(r.get('LYSP_SALE_V')) / asp, 0.0) if (seg == 'APP' and asp > 0) else 0.0) * lst * az_pct / 100
        blocked = status == 'UPC' or (zero_plan is not None and zero_plan(r)) or not lst
        # BC: MAX(base Plan Qty, AZ, largest switched-on Bn GR% QTY)
        g = gr_max(i, r) if gr_max else None
        terms = (_f(base_plan_qty(i, r)), az) + ((g,) if g is not None else ())
        plan_qty = 0.0 if blocked else max(round(max(terms) * 10) / 10, 0.0)
        plan_val = plan_qty * asp if asp > 0 else 0.0
        min_lysp_val = max(mlq, az) * asp if asp > 0 else 0.0
        sale_str_q = (disp / m_str_q_div if (disp > 0 and m_str_q_div) else 0.0) * _days_for_row(r, m_days)
        mc_key = str(r.get('MAJ_CAT') or '').strip().upper()
        sdiv = str_div.get((mc_key, _year_month(r))) or m_str_q_div
        str_sale_q = (disp / sdiv if (disp > 0 and sdiv) else 0.0) * _days_for_row(r, m_days)

        base.append(dict(
            asp=asp, lst=lst, status=status, stat=stat, rxl=rxl, disp=disp, rev_ssn=rev_ssn,
            st=(r.get('FY_MONTH'), _g(r, 'ST_CD', 'st_cd')),
            month=int(_f(r.get('FY_MONTH'))),
            state=(r.get('FY_MONTH'), str(_g(r, 'state', 'STATE', default='') or '')),
            cat_new=(r.get('FY_MONTH'), r.get('MAJ_CAT'), _ref(r.get('REF_GRP_NEW'))),
            cat_old=(r.get('FY_MONTH'), r.get('MAJ_CAT'), _ref(r.get('REF_GRP_OLD'))),
            lysm_v=_f(r.get('LYSM_SALE_V')),
            lysp_v=_f(r.get('LYSP_SALE_V')),
            az=az, gr=g, plan_qty=plan_qty, plan_val=plan_val, min_lysp_val=min_lysp_val,
            sale_str_q=sale_str_q, sale_str_v=sale_str_q * asp,
            str_div=sdiv, str_sale_q=str_sale_q, str_sale_v=str_sale_q * asp,
        ))

    # ── BE / BF: peer mix (STAT OLD -> 0, no state in the match) ─────────────
    # BE and BI test the STAT column (vintage by OP_DATE vs the plan month), not
    # the store master STATUS (operator, 18-Nov-2026).
    peer: Dict[tuple, list] = {}
    for b in base:
        if b['plan_val'] > 0:
            acc = peer.setdefault(b['cat_old'], [0.0, 0])
            acc[0] += b['plan_val']; acc[1] += 1
    store_mix: Dict[tuple, float] = {}
    for b in base:
        if b['stat'] == 'OLD':
            b['avg_mix'] = 0.0
        else:
            acc = peer.get(b['cat_new'])
            b['avg_mix'] = acc[0] / acc[1] if acc and acc[1] else 0.0
        store_mix[b['st']] = store_mix.get(b['st'], 0.0) + b['avg_mix']

    # ── BI .. BN ─────────────────────────────────────────────────────────────
    store_bi: Dict[tuple, float] = {}
    for b in base:
        b['cnt'] = _div(b['avg_mix'], store_mix.get(b['st'], 0.0))
        bi = b['plan_val'] if b['stat'] == 'OLD' else max(b['plan_val'], b['cnt'] * b['rxl'] * m_lakh)
        b['bi'] = bi * b['lst']
        b['bj'] = _div(b['bi'], b['asp'])
        # BK gate: IF(BGT Sale Avg Qty > 0, 0, 1) x DISP-QTY / divisor x days
        if b['bj'] > 0:
            b['sale_str_q'] = 0.0
            b['sale_str_v'] = 0.0
        store_bi[b['st']] = store_bi.get(b['st'], 0.0) + b['bi']

    # ── BO / BP and the store sums the winter split needs ────────────────────
    s_bo, s_bo_w, s_lysm, s_lysm_w = {}, {}, {}, {}
    for b in base:
        share = _div(b['bi'], store_bi.get(b['st'], 0.0))
        b['bo'] = max(b['min_lysp_val'], share * b['rxl'] * m_lakh) * b['lst']
        w = b['rev_ssn'] == 'W'
        s_bo[b['st']] = s_bo.get(b['st'], 0.0) + b['bo']
        s_lysm[b['st']] = s_lysm.get(b['st'], 0.0) + b['lysm_v']
        if w:
            s_bo_w[b['st']] = s_bo_w.get(b['st'], 0.0) + b['bo']
            s_lysm_w[b['st']] = s_lysm_w.get(b['st'], 0.0) + b['lysm_v']

    # ── BQ / BR, then BS (state average of BR > 0, row-weighted) ─────────────
    state_br: Dict[tuple, list] = {}
    for b in base:
        b['bq'] = _div(s_bo_w.get(b['st'], 0.0), s_bo.get(b['st'], 0.0))
        b['br'] = _div(s_lysm_w.get(b['st'], 0.0), s_lysm.get(b['st'], 0.0))
        if b['br'] > 0:
            acc = state_br.setdefault(b['state'], [0.0, 0])
            acc[0] += b['br']; acc[1] += 1
    s_bt: Dict[tuple, float] = {}
    for b in base:
        if b['stat'] == 'OLD':
            b['bs'] = b['br']
        else:
            acc = state_br.get(b['state'])
            b['bs'] = acc[0] / acc[1] if acc and acc[1] else 0.0
        if b['rev_ssn'] == 'W':
            share_w = _div(b['bo'], s_bo_w.get(b['st'], 0.0))
            b['bt'] = max(share_w * max(b['rxl'] * m_lakh * max(b['bs'], b['bq']), 0.0), 0.0)
        else:
            b['bt'] = 0.0
        s_bt[b['st']] = s_bt.get(b['st'], 0.0) + b['bt']

    # ── BU .. CA ─────────────────────────────────────────────────────────────
    for i, (r, b) in enumerate(zip(rows, base)):
        st = b['st']
        if b['rev_ssn'] == 'W':
            bu = max(b['bt'], 0.0)
        else:
            non_w = s_bo.get(st, 0.0) - s_bo_w.get(st, 0.0)
            left = max(min(b['rxl'] * m_lakh, s_bo.get(st, 0.0)) - s_bt.get(st, 0.0), 0.0)
            bu = _div(b['bo'], non_w) * left
        # Template (06-Nov-2026): =IF(OR(OCT,NOV,DEC), MAX(BW, BC, MIN(BA, AM)), MAX(BC, BQ))
        # BW = SALE VAL WITH WINTER, BC = B1 GR% VAL, BA = Min LYSP Val, AM = LYSP Value,
        # BQ = Retail Final V. GR = largest Bn GR% VAL of the bases on (Bn GR% QTY x ASP,
        # gr_pct_val) x LISTING, like every other final term (operator, 06-Nov-2026):
        # a GM category with no display this month gets 0, not a GR% target.
        # BU / BO >= 0, never negative.
        gr_v = (gr_pct_val(b['gr'], b['asp']) or 0.0) * b['lst']
        bv = (max(bu, gr_v, min(b['min_lysp_val'], b['lysp_v'])) if b['month'] in WINTER_MONTHS
              else max(gr_v, b['bo']))
        bw = _div(bv, b['asp'])
        bx = (b['sale_str_q'] if bw <= 0 else bw) * b['lst']
        by = bx * b['asp']

        density = _f(_g(r, 'density_7ft', 'DENSITY_7FT'))
        apf = _f(_g(r, 'apf', 'APF'))
        area = (apf / density) * b['disp'] if (density > 0 and apf) else None
        psf = (by / area) / 30 if (area and area > 0) else None

        mc = str(r.get('MAJ_CAT') or '').strip().upper()
        wo_m = _rev_margin(b['month'], b['rev_ssn'], b['asp'], bw, mc)
        with_m = _rev_margin(b['month'], b['rev_ssn'], b['asp'], bx, mc)

        bm = b['bi'] if b['bi'] > 0 else b['sale_str_v'] * b['lst']
        bn = b['bj'] if b['bj'] > 0 else b['sale_str_q'] * b['lst']
        out[i] = {
            'MIN_LYSP_VAL': b['min_lysp_val'],
            'PLAN_QTY': b['plan_qty'], 'PLAN_VAL': b['plan_val'],
            'AVG_MIX_VAL': b['avg_mix'], 'AVG_MIX_CNT_PCT': b['cnt'],
            'BGT_SALE_AVG_QTY': b['bj'], 'BGT_SALE_AVG_VAL': b['bi'],
            'SALE_WITH_STR_Q': b['sale_str_q'], 'SALE_WITH_STR_V': b['sale_str_v'],
            'INTIAL_SALE_Q': bn, 'INTIAL_SALE_V': bm,
            'RETAIL_FINAL_V': b['bo'], 'RETAIL_FINAL_Q': _div(b['bo'], b['asp']),
            'WO_STR_FINAL_V': bv, 'WO_STR_FINAL_Q': bw,
            'WITH_STR_FINAL_Q': bx, 'WITH_STR_FINAL_V': by,
            'AREA': area, 'PSF': psf,
            'REV_SSN': b['rev_ssn'] or None, 'MIN_LYSP_VAL_QTY': b['az'],
            'BGT_W_CONT_PCT': b['bq'], 'INT_LYSM_W_CONT_PCT': b['br'],
            'LYSM_W_CONT_PCT': b['bs'], 'W_SALES': b['bt'],
            'SALE_VAL_WITH_WINTER': bu,
            'WO_STR_ACP': wo_m[0], 'WO_STR_REV_ASP': wo_m[1],
            'WO_STR_GM_PCT': wo_m[2], 'WO_STR_REV_QTY': wo_m[3],
            'WITH_STR_ACP': with_m[0], 'WITH_STR_REV_ASP': with_m[1],
            'WITH_STR_GM_PCT': with_m[2], 'WITH_STR_REV_QTY': with_m[3],
            'STR_SALE_DIV': b['str_div'], 'STR_SALE_Q': b['str_sale_q'], 'STR_SALE_V': b['str_sale_v'],
        }
    return out


def apply_to_tuples(rows, tuples, data_cols, *, m_lakh, m_str_q_div, m_days,
                    ref_flags_fn=None, to_cell=lambda v: v, col_fns=None, min_lysp_pct=None,
                    gr_tab_pct=None, gr_val=None):
    """Overwrite OVERRIDE_COLS in shared-builder tuples (``data_cols`` order) and
    append EXTRA_COLS. Base Plan Qty / Min LYSP Qty are read back from the tuple,
    so they are exactly what the shared builder computed.

    ``gr_val(r, n)`` -> Bn VAL GR% when Bn GR% QTY is on, else None (gr_val_fn).
    Needed because the tuple's Bn_VAL_GR_PCT follows BASEn, while the Bn GR%
    switch is independent of it. None -> read the tuple column, as before."""
    # A path that does not carry a column (month-plan-save has no AREA / PSF) is
    # simply not overridden there.
    idx = {c: data_cols.index(c) for c in OVERRIDE_COLS + ['PLAN_QTY', 'MIN_LYSP_QTY']
           if c in data_cols}
    # Bn GR% QTY per row, from the tuple — before compute(), whose Plan Qty MAX uses it.
    i_status, i_rev2 = data_cols.index('STORE_STATUS'), data_cols.index('REV_LYSP_QTY2')
    i_gr = {n: data_cols.index(f'B{n}_VAL_GR_PCT') for n in (1, 2, 3, 4)}
    _tab = gr_tab_pct or (lambda r, n: 100.0)
    grs = [{n: gr_pct_qty(t[i_status], t[i_rev2],
                          (gr_val(r, n) if gr_val else t[j]), _tab(r, n))
            for n, j in i_gr.items()}
           for r, t in zip(rows, tuples)]
    gr_top = [max((v for v in g.values() if v is not None), default=None) for g in grs]
    fin = compute(rows,
                  lambda i, r: tuples[i][idx['PLAN_QTY']],
                  lambda i, r: tuples[i][idx['MIN_LYSP_QTY']],
                  m_lakh=m_lakh, m_str_q_div=m_str_q_div, m_days=m_days,
                  ref_flags_fn=ref_flags_fn, min_lysp_pct=min_lysp_pct,
                  gr_max=lambda i, r: gr_top[i])
    # Extra per-column overrides, {COL: fn(row)} — e.g. REV_LYSP_QTY1 from the
    # helpers, which the shared builder writes with the non-template formula.
    extra = {data_cols.index(c): fn for c, fn in (col_fns or {}).items() if c in data_cols}
    out = []
    for r, t, f, g in zip(rows, tuples, fin, grs):
        lst = list(t)
        for j, fn in extra.items():
            lst[j] = to_cell(fn(r))
        asp = _f(_g(r, 'asp', 'ASP'))
        for n, v in g.items():
            f[f'B{n}_GR_PCT_QTY'] = v
            f[f'B{n}_GR_PCT_VAL'] = gr_pct_val(v, asp)
        for c in OVERRIDE_COLS:
            if c not in idx:
                continue
            v = f[c]
            # 0 -> NULL where the shared builder stored "nothing" as NULL.
            if c == 'BGT_SALE_AVG_VAL' and not v:
                v = None
            lst[idx[c]] = to_cell(v)
        out.append(tuple(lst) + tuple(to_cell(f[c]) if c != 'REV_SSN' else f[c] for c in EXTRA_COLS))
    return out
