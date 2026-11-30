"""
Monthly Transfer In Plan Algorithm
Based on algorithm sheet: ST TRF-IN PR FORMULA.xlsx — Sheet "ST TRF-IN"

Column order follows the algorithm file exactly:
  BGT_DISP_CL_Q, BGT_DISP_OPT, COVER_DAYS_CM1, COVER_DAYS_CM2,
  COVER_SALE_QTY, BGT_ST_CL_MBQ, BGT_DISP_OPT_MBQ,
  OP_STK, NT_ACT_Q, NET_BGT_CF,
  CM_SALE_Q, CM1_SALE_Q, CM2_SALE_Q,
  TRF_IN_STK_Q, TRF_IN_OPT_CNT, TRF_IN_OPT_MBQ, DC_MBQ,
  BGT_CL_STK, BGT_NT_ACT_Q, NET_ST_CL_STK_Q,
  ST_CL_EXCESS_Q, ST_CL_SHORT_Q
"""
import re
import calendar
from datetime import datetime, date
from ..utils.helpers import safe
from ..utils.ist import now_ist
from ..utils.mtf_window import months_between

MONTH_NUMS = list(range(0, 12))   # CM_0 … CM_11


# Convert calendar month (1=Jan..12=Dec) to fiscal index (JUN=0, JUL=1, ..., MAY=11)
def _cal_to_fiscal(cal_month):
    return (cal_month - 6) % 12


# ---- Tunable constants -----------------------------------------------------
# Every value here was a literal in the loop below until the Algo Config page
# existed. They are the numbers a planner argues about - which month is special,
# how many days of cover it buys, which seasons count as winter - as opposed to
# the SHAPE of the algorithm, which stays in code because it is the spec.
#
# DEFAULTS ARE THE SHIPPED BEHAVIOUR. An absent or unreadable key falls back to
# its entry here, so an empty AKS_OPS.MTF_ALGO_PARAMS computes exactly what this
# module computed before it existed. That is what makes "delete the row" a safe
# revert rather than a leap.
TRF_DEFAULTS = {
    # DC MBQ - the September special case
    'dc_mbq_special_month': 9,        # calendar month taking the special branch (0 = none)
    'dc_mbq_days':          15.0,     # numerator of the days factor
    'dc_mbq_days_base':     30.0,     # denominator
    'dc_mbq_source':        'CM2',    # 'CM1' | 'CM2' - which sale the special branch reads
    'dc_mbq_zero_status':   'UPC',    # store STATUS forcing DC MBQ to 0 ('' = none)
    # Extra special-month lines (2026-11-23). Each {month, source, days, base}
    # is one more month that takes the days-factor branch, on top of the line
    # above. [] = only the line above, i.e. the shipped behaviour.
    'dc_mbq_extra_rules':   [],
    # Cover
    'cover_day_default':    60.0,     # used when the store's slot is 0/NULL
    'cover_day_missing':    30.0,     # used when the store has NO cover-days row at all
    'cover_month_days':     30.0,     # flat month length the CM+1 / CM+2 terms divide by
    # Cover Sale rule (2026-11-23: OFF until a planner sets it). In this month,
    # for these seasons, COVER_SALE_QTY = the whole sale of the chosen month
    # (CM, CM1 .. CM11) instead of the days-weighted cover. All three must be
    # set for the rule to apply; any one blank = rule off.
    'full_cover_month':     0,        # calendar month (0 = rule off)
    'full_cover_seasons':   [],       # seasons the rule applies to
    'full_cover_source':    '',       # 'CM' | 'CM1' .. 'CM11' - which month's sale
    # Display
    'density_factor':       1000.0,   # BGT_DISP_OPT = disp x factor / ACC_DENSITY
    # Non-active stock. nt_enabled is False because the algorithm multiplies
    # NT_ACT_Q by zero - the season factor is computed and discarded. Turning it
    # on is a real behaviour change, which is why it is a switch and not a silent
    # removal of the "* 0".
    # 2026-11-23: default 0% for every season and the switch on - so NT_ACT_Q
    # is still 0 on every row (same numbers as the old "off"), and a % typed
    # in the Algo Config season table applies without a separate switch.
    'nt_enabled':           True,
    'nt_factor_in_season':  0.0,      # SSN in nt_in_season_ssns
    'nt_factor_off_season': 0.0,
    'nt_in_season_ssns':    ['S', 'PS'],
    # Per-season % (2026-11-23), {SSN: percent}. Wins over the in/off factor
    # for the seasons it names; {} = the rule above for every season.
    'nt_pct_by_ssn':        {},
    # Season-end excess drop (2026-10-10; one rule with lines since 2026-11-24).
    # NO default: off until a planner adds a line on Algo Config. Each line is
    # {month, segs, cats, ssns, use}; empty segs / cats / ssns = all, use =
    # month the Purchase Plan starts using the returned stock (blank = next
    # month). On a matching
    # store x category in that month:
    #   OP_STK       = MAX(prev BGT_CL_STK - prev ST_CL_EXCESS_Q, 0)
    #   SUMMER_GRT_Q = prev BGT_CL_STK - OP_STK        (ST TO DC GRT)
    # Every other row chains OP_STK = prev BGT_CL_STK and SUMMER_GRT_Q = 0.
    'op_excess_rules':      [],
}


def _dc_rules(params, month, source, days, base):
    """{calendar month: (source, factor)} for the DC MBQ special branch.

    Line 1 is the four scalar parameters; dc_mbq_extra_rules adds more months.
    Read here rather than through _p because _p's list handling upper-cases
    strings, and these items are objects. A malformed line is skipped, never
    raised - same rule as _p: a bad parameter must not kill a run. A month that
    appears twice takes the LAST line, as the config page warns.
    """
    def _line(m, src, d, b):
        try:
            m = int(m)
        except (TypeError, ValueError):
            return None
        if not 1 <= m <= 12:
            return None
        src = 'CM1' if str(src or '').strip().upper() == 'CM1' else 'CM2'
        try:
            d, b = float(d), float(b)
        except (TypeError, ValueError):
            return None
        return m, (src, (d / b) if b else 0.0)

    out = {}
    first = _line(month, source, days, base)
    if first:
        out[first[0]] = first[1]
    extra = (params or {}).get('dc_mbq_extra_rules') or []
    if isinstance(extra, list):
        for it in extra:
            if isinstance(it, dict):
                r = _line(it.get('month'), it.get('source'), it.get('days'), it.get('base'))
                if r:
                    out[r[0]] = r[1]
    return out


def excess_rules(params):
    """[(month, {segs}, {cats}, {ssns}, use)] from op_excess_rules; empty set = all.

    `use` = calendar month (1-12) in which the Purchase Plan starts using the
    returned stock (TTL_GRT_STK_Q / OP_GRT_STK_Q), or None = the next month.

    A line without a valid month (1-12) is skipped, never raised - a bad
    parameter must not kill a run.
    """
    out = []
    lines = (params or {}).get('op_excess_rules') or []
    if not isinstance(lines, list):
        return out
    for it in lines:
        if not isinstance(it, dict):
            continue
        try:
            m = int(it.get('month'))
        except (TypeError, ValueError):
            continue
        if not 1 <= m <= 12:
            continue
        def _set(k):
            v = it.get(k) or []
            if not isinstance(v, (list, tuple)):
                v = str(v).split(',')
            return {str(x).strip().upper() for x in v if str(x).strip()}
        try:
            use = int(it.get('use'))
        except (TypeError, ValueError):
            use = None
        if use is not None and not 1 <= use <= 12:
            use = None
        out.append((m, _set('segs'), _set('cats'), _set('ssns'), use))
    return out


def full_cover_rule(params):
    """(month, {seasons}, sale offset) for the Cover Sale rule, or None when off.

    Shared with the sub-level plan so the two never disagree about which rows
    take the full sale. 'CM' = offset 0, 'CM1' = 1 ... 'CM11' = 11.
    """
    month = _p(params, 'full_cover_month')
    ssns = set(_p(params, 'full_cover_seasons'))
    src = str(_p(params, 'full_cover_source') or '').strip().upper().replace('+', '')
    m = re.fullmatch(r'CM(\d{0,2})', src)
    if not (month and ssns and m):
        return None
    off = int(m.group(1) or 0)
    if not 0 <= off <= 11:
        return None
    return month, ssns, off


def pct_by_ssn(params, key):
    """{SSN: fraction} from a {SSN: percent} parameter (10 -> 0.10).

    A per-season override typed on the Algo Config table. A season missing
    from the map keeps the in/off-season rule, so an empty map is exactly the
    shipped behaviour. Bad entries are skipped, never raised.
    """
    raw = (params or {}).get(key)
    out = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if v is None or v == '':
                continue
            try:
                out[str(k).strip().upper()] = float(v) / 100.0
            except (TypeError, ValueError):
                continue
    return out


def _p(params, key):
    """One parameter, falling back to the shipped default.

    None and '' both mean "not set" - the config page sends a cleared numeric
    field as an empty string, and treating that as 0 would quietly zero a
    divisor. A value that will not parse falls back too rather than raising: a
    bad parameter must not be able to kill a 2.3M-row run mid-flight.
    """
    if params:
        v = params.get(key)
        if v is not None and v != '':
            d = TRF_DEFAULTS[key]
            try:
                if isinstance(d, bool):
                    if isinstance(v, bool):
                        return v
                    return str(v).strip().lower() in ('1', 'true', 'yes', 'on')
                if isinstance(d, float):
                    return float(v)
                if isinstance(d, int):
                    return int(v)
                if isinstance(d, list):
                    if isinstance(v, (list, tuple)):
                        return [str(x).strip().upper() for x in v if str(x).strip()]
                    return [x.strip().upper() for x in str(v).split(',') if x.strip()]
                return v
            except (TypeError, ValueError):
                pass
    return TRF_DEFAULTS[key]


def compute_transfer_in_month(
    months,          # list of month dicts ordered by MONTH_ID
    combos,          # list of {ST_CD, ST_NM, RDC_CD, MAJ_CAT, SSN, BIN_CAP, BIN_CAP_DC_TEAM, ACC_DENSITY, AVG_DENSITY}
    sale_map,        # {ST_CD: {MAJ_CAT: [cm0, cm1, …, cm11]}}
    disp_map,        # {ST_CD: {MAJ_CAT: [cm0, cm1, …, cm11]}}
    stk_map,         # {ST_CD: {MAJ_CAT: opening_qty}}
    cover_map,       # {ST_CD: [cd_jun, cd_jul, …, cd_may]}  — 12 fiscal-month cover days per store
    created_by,
    params=None,     # AKS_OPS.MTF_ALGO_PARAMS — None/{} = the shipped defaults
    window_start=None,  # AKS: YYYYMM of slot 0 (utils/mtf_window). None = the June rule.
):
    """
    Returns list of row dicts (one per store × category × month).
    Column names match MTF_IN_PLAN table exactly per ST TRF-IN PR FORMULA.xlsx.
    """
    results = []
    created_at = now_ist()

    # Resolved ONCE. A run is ~2.3M rows; re-reading a dict per row per column is
    # the kind of cost that turns an 8-minute job into a 20-minute one.
    P_DC_MONTH   = _p(params, 'dc_mbq_special_month')
    P_DC_DAYS    = _p(params, 'dc_mbq_days')
    P_DC_BASE    = _p(params, 'dc_mbq_days_base')
    P_DC_SOURCE  = str(_p(params, 'dc_mbq_source')).upper()
    P_DC_ZERO    = str(_p(params, 'dc_mbq_zero_status')).upper()
    P_DC_RULES   = _dc_rules(params, P_DC_MONTH, P_DC_SOURCE, P_DC_DAYS, P_DC_BASE)
    P_CD_DEFAULT = _p(params, 'cover_day_default')
    P_CD_MISSING = _p(params, 'cover_day_missing')
    P_CD_MONTH   = _p(params, 'cover_month_days')
    P_FULL_RULE  = full_cover_rule(params)   # (month, ssns, offset) or None
    P_DENSITY    = _p(params, 'density_factor')
    P_NT_ON      = _p(params, 'nt_enabled')
    P_NT_IN      = _p(params, 'nt_factor_in_season')
    P_NT_OFF     = _p(params, 'nt_factor_off_season')
    P_NT_SSNS    = set(_p(params, 'nt_in_season_ssns'))
    P_NT_PCT     = pct_by_ssn(params, 'nt_pct_by_ssn')
    P_XS_RULES   = excess_rules(params)    # [(month, segs, cats, ssns, use)]

    # Fiscal offset of first planning month
    first_fiscal = _cal_to_fiscal(months[0]['CAL_MONTH']) if months else 0
    # AKS window: slot 0 is the calendar's first month and slots run on, with no
    # wrap — so a run past May reads its own year, not last June's slot.
    if window_start:
        first_fiscal = months_between(window_start, months[0]['MONTH_ID']) if months else 0

    for combo in combos:
        ST_CD       = combo['ST_CD']
        ST_NM       = combo.get('ST_NM') or ''
        RDC_CD      = combo.get('RDC_CD')
        MAJ_CAT     = combo['MAJ_CAT']
        ssn         = combo.get('SSN') or 'OC'
        acc_density = safe(combo.get('ACC_DENSITY'), 1) or 1

        # Season factor for NT_ACT_Q (non-active stock)
        nt_factor = P_NT_PCT[ssn] if ssn in P_NT_PCT else (P_NT_IN if ssn in P_NT_SSNS else P_NT_OFF)
        # Does the season-end excess drop apply to this category?
        # Months whose Season-End Excess line matches this SEG x MAJ_CAT x SSN.
        seg = str(combo.get('SEG') or '').strip().upper()
        cat = str(MAJ_CAT or '').strip().upper()
        ssn_u = str(ssn or '').strip().upper()
        xs_months = {m for m, segs, cats, ssns, _use in P_XS_RULES
                     if (not segs or seg in segs) and (not cats or cat in cats)
                     and (not ssns or ssn_u in ssns)}

        # Map key: MAJ_CAT on the MAJ CAT plan; (MAJ_CAT, SUB_VALUE) when the
        # sub-level plan runs this same engine (sub_level_plan_month). Rules
        # (Season-End Excess, Cover Sale, NOT ACT %) still match on MAJ_CAT/SSN.
        KEY       = combo.get('_KEY', MAJ_CAT)
        sale_arr  = sale_map.get(ST_CD, {}).get(KEY, [0.0] * 12)
        disp_arr  = disp_map.get(ST_CD, {}).get(KEY, [0.0] * 12)
        # NOTE two different fallbacks, and they are not the same number: a
        # store MISSING from the cover table gets cover_day_missing, while a store
        # that HAS a row with a 0/NULL slot gets cover_day_default below.
        cover_arr = cover_map.get(ST_CD, [P_CD_MISSING] * 12)
        if len(cover_arr) < 12:
            cover_arr = list(cover_arr) + [P_CD_MISSING] * (12 - len(cover_arr))

        # Opening stock chains from previous month's BGT_CL_STK
        prev_cl_stk = safe(stk_map.get(ST_CD, {}).get(KEY, 0))
        SUB = combo.get('SUB_VALUE')          # None on the MAJ CAT plan
        prev_excess = 0.0     # last month's ST_CL_EXCESS (none before the first month)

        for mi, month in enumerate(months):
            MONTH_ID  = month['MONTH_ID']
            CAL_YEAR  = month['CAL_YEAR']
            CAL_MONTH = month['CAL_MONTH']
            MONTH_NM  = month.get('MONTH_NM', '')
            MN_ST_DT  = month.get('MN_ST_DT')
            MN_END_DT = month.get('MN_END_DT')

            # Index sale/disp by the ABSOLUTE fiscal slot (CM_0=JUN), not the run-relative
            # loop counter — sale_arr/disp_arr are fiscal-indexed. (first_fiscal=0 for June-start
            # runs, so this is unchanged for them; it only corrects non-June Start Months.)
            def get_sale(offset, _mi=mi, _ff=first_fiscal):
                idx = _ff + _mi + offset
                return safe(sale_arr[idx]) if 0 <= idx < len(sale_arr) else 0.0

            def get_disp(offset, _mi=mi, _ff=first_fiscal):
                idx = _ff + _mi + offset
                return safe(disp_arr[idx]) if 0 <= idx < len(disp_arr) else 0.0

            # ── Algorithm (ST TRF-IN sheet) ────────────────────────────

            # Row 6: BGT-DISP-CL-Q — next month display plan
            BGT_DISP_CL_Q = get_disp(1)

            # Row 7: BGT-DISP-CL-OPT — MROUND(DISP*1000/ACC_DENSITY, 1)
            try:
                BGT_DISP_OPT = round(BGT_DISP_CL_Q * P_DENSITY / acc_density)
            except (ZeroDivisionError, TypeError):
                BGT_DISP_OPT = 0.0

            # Rows 8-9: cover days for CM, CM+1 and CM+2
            if window_start:
                # Linear slot; past the window reads as a missing slot (the loader's 30).
                _ci = first_fiscal + mi
                _cv = cover_arr[_ci] if 0 <= _ci < len(cover_arr) else P_CD_MISSING
                COVER_DAY = safe(_cv, P_CD_DEFAULT) or P_CD_DEFAULT
            else:
                fiscal_mi = (first_fiscal + mi) % 12
                COVER_DAY = safe(cover_arr[fiscal_mi % 12], P_CD_DEFAULT) or P_CD_DEFAULT

            # COVER_DAYS_CM1 = MAX(MIN(EOMONTH(MONTH_NM,1) - OP_DATE + 1, COVER_DAY), 0)
            # OP_DATE from TRF_STORE_MASTER: for new stores opening in CM+1, this limits
            # how many CM+1 days are available (remainder spills into CM+2).
            # For existing stores OP_DATE is in the past → large number → equals COVER_DAY.
            _cm1_month   = CAL_MONTH % 12 + 1
            _cm1_year    = CAL_YEAR + (1 if CAL_MONTH == 12 else 0)
            _days_cm1    = calendar.monthrange(_cm1_year, _cm1_month)[1]
            _cm1_end     = date(_cm1_year, _cm1_month, _days_cm1)
            _op_date     = combo.get('OP_DATE')
            if _op_date:
                if isinstance(_op_date, datetime):
                    _op_date = _op_date.date()
                if isinstance(_op_date, date):
                    _window  = (_cm1_end - _op_date).days + 1
                else:
                    _window  = _days_cm1
            else:
                _window  = _days_cm1          # fallback: full CM+1 days
            COVER_CM1    = max(min(_window, COVER_DAY), 0.0)

            # COVER_DAYS_CM2 = IF(COVER_DAYS_CM1>0, MAX(COVER_DAY - COVER_DAYS_CM1, 0), 0)
            COVER_CM2  = max(COVER_DAY - COVER_CM1, 0.0) if COVER_CM1 > 0 else 0.0

            # Row 10: COVER SALE QTY
            # Dec + Winter (PW/W): full CM1 sale; else: weighted by cover days
            CM1_SALE = get_sale(1)
            CM2_SALE = get_sale(2)
            if P_FULL_RULE and CAL_MONTH == P_FULL_RULE[0] and ssn in P_FULL_RULE[1]:
                COVER_SALE_QTY = get_sale(P_FULL_RULE[2])
            else:
                # CM1 divisor: a store opening DURING the CM+1 month only sells for
                # OP_DATE→month-end, so normalise CM1_SALE by those days instead of a flat
                # 30 (else it under-counts). EOMONTH(OP_DATE,0) == EOMONTH(MN_ST_DT,1)
                # ⇔ OP_DATE falls in the CM+1 month.
                if (_op_date and isinstance(_op_date, date)
                        and _op_date.year == _cm1_year and _op_date.month == _cm1_month):
                    cm1_div = (_cm1_end - _op_date).days + 1
                else:
                    cm1_div = P_CD_MONTH
                cm1_term = (CM1_SALE / cm1_div * COVER_CM1) if cm1_div else 0.0   # IFERROR → 0
                cm2_term = (CM2_SALE / P_CD_MONTH * COVER_CM2) if P_CD_MONTH else 0.0
                COVER_SALE_QTY = cm1_term + cm2_term

            # Row 11: BGT-ST-CL-MBQ = cover buffer + next month display
            BGT_ST_CL_MBQ = COVER_SALE_QTY + BGT_DISP_CL_Q

            # Row 12: BGT-DISP-CL-OPT-MBQ = MROUND(BGT_ST_CL_MBQ*1000/BGT_DISP_OPT, 1)
            try:
                BGT_DISP_OPT_MBQ = round(BGT_ST_CL_MBQ * P_DENSITY / BGT_DISP_OPT)
            except (ZeroDivisionError, TypeError):
                BGT_DISP_OPT_MBQ = 0.0

            # Row 13: BGT-TTL-CF-OP-STK-Q — opening stock (chained)
            # Season-End Excess line matches: last month's closing less last
            # month's store excess (both PREVIOUS month).
            if CAL_MONTH in xs_months:
                OP_STK = max(prev_cl_stk - prev_excess, 0.0)
            else:
                OP_STK = prev_cl_stk
            # SUMMER GRT QTY — the stock that rule took out (0 on every other row)
            SUMMER_GRT_Q = max(prev_cl_stk - OP_STK, 0.0)

            # Row 14: NT-ACT-Q — non-active stock (zeroed out)
            NT_ACT_Q = (OP_STK * nt_factor) if P_NT_ON else 0.0

            # Row 15: NET-BGT-CF-STK-Q — effective carry-forward
            NET_BGT_CF = max(OP_STK - NT_ACT_Q, 0.0)

            # Rows 16-18: current and future month sales
            CM_SALE = get_sale(0)

            # Row 19: TRF-IN-STK-Q = MAX(MBQ + CM_SALE - NET_BGT_CF, 0)
            TRF_IN_STK_Q = max(0.0, BGT_ST_CL_MBQ + CM_SALE - NET_BGT_CF)

            # Row 20: TRF-IN OPT CNT = MROUND(TRF_IN_STK_Q*1000/BGT_DISP_OPT_MBQ, 1)
            try:
                TRF_IN_OPT_CNT = round(TRF_IN_STK_Q * P_DENSITY / BGT_DISP_OPT_MBQ)
            except (ZeroDivisionError, TypeError):
                TRF_IN_OPT_CNT = 0.0

            # Row 21: TRF-IN OPT MBQ = TRF_IN_STK_Q*1000/TRF_IN_OPT_CNT
            try:
                TRF_IN_OPT_MBQ = TRF_IN_STK_Q * P_DENSITY / TRF_IN_OPT_CNT
            except (ZeroDivisionError, TypeError):
                TRF_IN_OPT_MBQ = 0.0

            # Row 22: DC-MBQ — SEP special case: CM2*15/30; else MAX(CM1-COVER,0)
            # STATUS="UPC" (upcoming store) → zero out DC_MBQ
            upc_factor = 0 if (P_DC_ZERO and (combo.get('STATUS') or '').upper() == P_DC_ZERO) else 1
            _dc_rule = P_DC_RULES.get(CAL_MONTH)
            if _dc_rule:
                _src = CM1_SALE if _dc_rule[0] == 'CM1' else CM2_SALE
                DC_MBQ = max(_src * _dc_rule[1], 0.0) * upc_factor
            else:
                DC_MBQ = max(CM1_SALE - COVER_SALE_QTY, 0.0) * upc_factor

            # Row 23: BGT-TTL-CF-CL-STK-Q = MAX((TRF_IN + NET_BGT_CF) - CM_SALE, 0)
            BGT_CL_STK = max(TRF_IN_STK_Q + NET_BGT_CF - CM_SALE, 0.0)

            # Row 24: BGT-NT-ACT-Q = 0 (closing non-active stock)
            BGT_NT_ACT_Q = 0.0

            # Row 25: NET-ST-CL-STK-Q
            NET_ST_CL_STK = max(BGT_CL_STK, 0.0)

            # Rows 26-27: excess / short
            ST_CL_EXCESS = max(NET_ST_CL_STK - BGT_ST_CL_MBQ, 0.0)
            ST_CL_SHORT  = max(BGT_ST_CL_MBQ - NET_ST_CL_STK, 0.0)

            # ── End algorithm ──────────────────────────────────────────

            row = {
                'ST_CD':            ST_CD,
                'ST_NM':            ST_NM,
                'RDC_CD':           RDC_CD,
                'MAJ_CAT':          MAJ_CAT,
                'SSN':              ssn,
                'MONTH_ID':         MONTH_ID,
                'MN_ST_DT':         MN_ST_DT,
                'MN_END_DT':        MN_END_DT,
                'CAL_YEAR':         CAL_YEAR,
                'CAL_MONTH':        CAL_MONTH,
                'MONTH_NM':         MONTH_NM,
                'COVER_DAY':        COVER_DAY,
                'BGT_DISP_CL_Q':    BGT_DISP_CL_Q,
                'BGT_DISP_OPT':     BGT_DISP_OPT,
                'COVER_DAYS_CM1':   COVER_CM1,
                'COVER_DAYS_CM2':   COVER_CM2,
                'COVER_SALE_QTY':   COVER_SALE_QTY,
                'BGT_ST_CL_MBQ':    BGT_ST_CL_MBQ,
                'BGT_DISP_OPT_MBQ': BGT_DISP_OPT_MBQ,
                'OP_STK':           OP_STK,
                'NT_ACT_Q':         NT_ACT_Q,
                'NET_BGT_CF':       NET_BGT_CF,
                'CM_SALE_Q':        CM_SALE,
                'CM1_SALE_Q':       CM1_SALE,
                'CM2_SALE_Q':       CM2_SALE,
                'TRF_IN_STK_Q':     TRF_IN_STK_Q,
                'TRF_IN_OPT_CNT':   TRF_IN_OPT_CNT,
                'TRF_IN_OPT_MBQ':   TRF_IN_OPT_MBQ,
                'DC_MBQ':           DC_MBQ,
                'BGT_CL_STK':       BGT_CL_STK,
                'BGT_NT_ACT_Q':     BGT_NT_ACT_Q,
                'NET_ST_CL_STK_Q':  NET_ST_CL_STK,
                'ST_CL_EXCESS_Q':   ST_CL_EXCESS,
                'ST_CL_SHORT_Q':    ST_CL_SHORT,
                'SUMMER_GRT_Q':     SUMMER_GRT_Q,
                'CREATED_AT':       created_at,
                'CREATED_BY':       created_by or 'system',
            }
            if SUB is not None:
                row['LEVEL'] = combo.get('LEVEL')
                row['SUB_VALUE'] = SUB
            results.append(row)

            # Chain closing stock to next month
            prev_cl_stk = BGT_CL_STK
            prev_excess = ST_CL_EXCESS

    return results


def build_month_maps(sale_records, disp_records, n_slots=12):
    """
    Convert flat DB records (ST_CD, MAJ_CAT, SSN, CM_0…CM_<n-1>) into nested arrays.
    Returns (sale_map, disp_map) where map[ST_CD][MAJ_CAT] = [cm0, …, cm<n-1>].
    `n_slots` is 12 for the June window; AKS passes mtf_window.WINDOW_SLOTS.
    """
    def _build(records):
        m = {}
        for row in records:
            st  = row['ST_CD']
            cat = row['MAJ_CAT']
            if st not in m:
                m[st] = {}
            m[st][cat] = [float(row.get(f'CM_{n}') or 0) for n in range(n_slots)]
        return m

    return _build(sale_records), _build(disp_records)
