"""rxl_sql.py — the SQL and the arithmetic behind the RxL Summary.

Port of mis-service/src/routes/akash/rxlSummarySql.js with exact output parity: every SQL string,
bind dict, error message and shaped structure is the same as the JS module produces for the same
input (proved by the parity harness, see the bottom of this docstring).

Pure functions only: no database, no web framework, stdlib only. Do NOT import app.api.env or
anything that needs secrets/Snowflake here.

NAME MAPPING (JS export -> Python). Constants keep their JS names; JS_NAMES at the bottom maps
every JS export name to its Python object.
    planMonthToId   -> plan_month_to_id        isMonthId       -> is_month_id
    spArmSql        -> sp_arm_sql              buildBaseSql    -> build_base_sql
    parseRead       -> parse_read              whereOf         -> where_of
    trendWindows    -> trend_windows           trendLabel      -> trend_label
    trendInfo       -> trend_info              trendCtes       -> trend_ctes
    cutDayCtes      -> cut_day_ctes            buildLevelSql   -> build_level_sql
    buildParentSql  -> build_parent_sql        derive          -> derive
    rangeTotal      -> range_total             floorSafeUpTo   -> floor_safe_up_to
    shapeLevel      -> shape_level             buildGapSql     -> build_gap_sql
    matDdl          -> mat_ddl                 matColumns      -> mat_columns
    buildInsertSql  -> build_insert_sql        composeSignature-> compose_signature
    constants: GOLD, MAT_NAME, T_MAT, T_STATE, T_DAY_REF, LEVELS, SUMS, FLOWS, STOCKS, TRENDS,
    GAP_BAND, GAP_MEASURES, MAT_COLS (list of tuples), STATE_DDL, MEASURES, LINEAGE_SQL,
    SIGNATURE_SQL, TREND_SIG_SQL, SP_SAVES_SQL, ALC_RUNS_SQL, BUILD_VERSION, CUT_LOOKBACK,
    CUT_COVERAGE.

CALLING CONVENTIONS (where JS took an options object, Python takes keyword arguments):
    parse_read(q, need_path=True)                       parseRead(q, { needPath })
    build_base_sql(sp_saves=, alc_runs=, stores=, trend=, day_ref=)
    trend_ctes(trend, day_ref=, st_in=, plan_stores=, plan_cats=)
    cut_day_ctes(from_=, to=, day_ref=, days=, cap=)    ({ from, to, dayRef, days, cap })
    mat_ddl(table, replace=False)                       matDdl(table, { replace })
  `q` is the request's query dict (str values, or lists for a repeated parameter). Rows are any
  Mapping read as row['UPPERCASE_KEY'] (plain dicts, or app.sfdb.Row); a missing key reads as JS
  `undefined`, None as JS `null`. Decimal values are read as numbers.

JS SEMANTICS CARRIED OVER: Number() / String() of numbers (helpers _js_number / _js_str), `||`
truthiness, UTF-16 lengths and slices (.length, .slice), JS `$` (= Python fullmatch), the `i` flag
(ASCII-only case folding here), Math.floor/% on NaN, left-to-right float sums (Python 3.12's
compensated sum() would differ), integer-like object keys ordering first (shape_level's `m`),
localeCompare (emulated, see _locale_key). Returned structures are JSON-safe the way
JSON.stringify would print them: NaN/Infinity -> None, integral floats -> int.

PARITY HARNESS: scratchpad\\rxl\\ (run_js.js / run_py.py / compare.py), see the port report.
"""
import calendar
import math
import re
import time
from collections.abc import Mapping
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import cmp_to_key

# ════════════════════════════════════════════════════════════════════════════
#  JS semantics helpers
# ════════════════════════════════════════════════════════════════════════════


class _Undefined:
    """JS `undefined` (a missing key), as opposed to None = JS `null`."""
    __slots__ = ()

    def __repr__(self):
        return 'UNDEFINED'

    def __bool__(self):
        return False


UNDEFINED = _Undefined()
_NAN = float('nan')

# String.prototype.trim's whitespace + line terminators.
_JS_WS = ('\t\n\x0b\x0c\r \xa0           '
          '     　﻿')


def _get(obj, key):
    """obj[key] the way JS reads a property: missing -> UNDEFINED."""
    if obj is None or obj is UNDEFINED:
        return UNDEFINED
    try:
        return obj[key]
    except (KeyError, IndexError, TypeError):
        return UNDEFINED


def _js_trim(s):
    return s.strip(_JS_WS)


def _truthy(v):
    if v is None or v is UNDEFINED:
        return False
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float, Decimal)):
        f = float(v)
        return not (f == 0 or f != f)
    if isinstance(v, str):
        return v != ''
    return True                                   # objects and arrays, even empty


def _js_num_str(x):
    """String(number) — Number::toString(10)."""
    x = float(x)
    if x != x:
        return 'NaN'
    if x == math.inf:
        return 'Infinity'
    if x == -math.inf:
        return '-Infinity'
    if x == 0:
        return '0'
    sign = '-' if x < 0 else ''
    d = Decimal(repr(abs(x)))                     # repr = shortest round-trip digits, as JS
    _, digs, exp = d.as_tuple()
    digits = ''.join(map(str, digs)).rstrip('0')
    exp += len(''.join(map(str, digs))) - len(digits)
    k = len(digits)
    n = k + exp                                   # value = 0.digits x 10^n
    if k <= n <= 21:
        s = digits + '0' * (n - k)
    elif 0 < n <= 21:
        s = digits[:n] + '.' + digits[n:]
    elif -6 < n <= 0:
        s = '0.' + '0' * (-n) + digits
    else:
        e = n - 1
        es = ('+' if e >= 0 else '-') + str(abs(e))
        s = (digits if k == 1 else digits[0] + '.' + digits[1:]) + 'e' + es
    return sign + s


def _js_str(v):
    """String(v)."""
    if v is None:
        return 'null'
    if v is UNDEFINED:
        return 'undefined'
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, (int, float, Decimal)):
        return _js_num_str(v)
    if isinstance(v, str):
        return v
    if isinstance(v, (list, tuple)):
        return ','.join('' if x is None or x is UNDEFINED else _js_str(x) for x in v)
    if isinstance(v, Mapping):
        return '[object Object]'
    if isinstance(v, datetime):                   # not JS's Date#toString: see the port report
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    return str(v)


_NUM_DEC_RE = re.compile(r'[+-]?(?:Infinity|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)')


def _str_to_number(s):
    t = _js_trim(s)
    if t == '':
        return 0.0
    if _NUM_DEC_RE.fullmatch(t):
        if t.endswith('Infinity'):
            return -math.inf if t[0] == '-' else math.inf
        return float(t)
    for pre, base, chars in (('0x', 16, '0-9a-fA-F'), ('0o', 8, '0-7'), ('0b', 2, '01')):
        if re.fullmatch(f'0[{pre[1]}{pre[1].upper()}][{chars}]+', t):
            return float(int(t[2:], base))
    return _NAN


def _js_number(v):
    """Number(v), always a Python float."""
    if v is None:
        return 0.0
    if v is UNDEFINED:
        return _NAN
    if isinstance(v, bool):
        return 1.0 if v else 0.0
    if isinstance(v, (int, float, Decimal)):
        try:
            return float(v)
        except OverflowError:
            return math.inf if v > 0 else -math.inf
    if isinstance(v, str):
        return _str_to_number(v)
    if isinstance(v, (list, tuple)):
        return _str_to_number(_js_str(v))
    return _NAN


def _is_integer(f):
    """Number.isInteger."""
    return isinstance(f, float) and math.isfinite(f) and f == math.floor(f)


def _js_floor(f):
    return f if not math.isfinite(f) else float(math.floor(f))


def _js_mod(a, b):
    if not math.isfinite(a) or b == 0 or b != b:
        return _NAN
    return math.fmod(a, b)


def _u16len(s):
    return len(s.encode('utf-16-le', 'surrogatepass')) // 2


def _u16slice(s, start, end=None):
    b = s.encode('utf-16-le', 'surrogatepass')
    n = len(b) // 2
    end = n if end is None else min(end, n)
    return b[2 * start:2 * end].decode('utf-16-le', 'surrogatepass')


def _pad2(v):
    return _js_str(v).rjust(2, '0')


def _out(v):
    """A value as JSON.stringify would print it: NaN/Infinity -> None, integral floats -> int."""
    if v is None or isinstance(v, (str, bool)):
        return v
    if isinstance(v, (int, float, Decimal)):
        f = float(v)
        if not math.isfinite(f):
            return None
        if f == 0:
            return 0
        return int(f) if f.is_integer() and abs(f) < 1e21 else f
    if isinstance(v, Mapping):
        return {k: _out(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_out(x) for x in v]
    return v


_INDEX_KEY_RE = re.compile(r'0|[1-9][0-9]*')


def _js_key_order(d):
    """Plain JS object key order: array-index keys ascending first, then the rest as inserted."""
    idx = [k for k in d if _INDEX_KEY_RE.fullmatch(k) and int(k) < 4294967295]
    rest = [k for k in d if k not in set(idx)]
    return {k: d[k] for k in sorted(idx, key=int) + rest}


# localeCompare: ICU root collation as Node's (en-*) default collator applies it. For ASCII it is
# exactly this: control chars ignorable, then primary weights in the order below (letters
# case-blind), ties broken by case (lower before upper) left to right. Measured from Node 78.3 ICU.
_COLL_ORDER = '\t\n\x0b\x0c\r _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz'
_PRIMARY = {c: i + 1 for i, c in enumerate(_COLL_ORDER)}


def _locale_key(s):
    prim, tert = [], []
    for ch in s:
        o = ord(ch)
        if o < 128:
            low = ch.lower()
            if low not in _PRIMARY:               # ignorable control characters
                continue
            prim.append(_PRIMARY[low])
            tert.append(1 if ch.isupper() else 0)
        else:                                     # approximation: after ASCII, by code point
            prim.append(1000 + ord(ch.lower()))
            tert.append(1 if ch != ch.lower() else 0)
    return prim, tert


def _locale_compare(a, b):
    ka, kb = _locale_key(a), _locale_key(b)
    return (ka > kb) - (ka < kb)


# ════════════════════════════════════════════════════════════════════════════
#  THE SNAPSHOT, ONE ROW PER  MONTH_ID x ST_CD x MAJ_CAT
# ════════════════════════════════════════════════════════════════════════════
# It puts the numbers that four modules already compute side by side, so a planner can see
# where sales and display disagree. Nothing is re-derived:
#   sale      VW_MONTH_PLAN_LIVE (plan) + GLD_MONTH_PLAN_APPROVED of the same session (LY =
#             LYSP_SALE_V, budget = BGT_SALE_AVG_VAL, STAT), the definitions the Month Plan
#             Vetting grid uses (full=1)
#   auto      VW_AUTO_SALE_LIVE (Auto Sale New, the live run)
#   display   D-Monthly, BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO, the latest saved row per
#             (FY, month, store, category): auto fix = FINAL_FIX_ROUNDOFF, model =
#             FINAL_ST_MODEL_FIX, LYSP fix = LY_SSN_F_ST_FIX, display stock = DISPLAY_STK,
#             STR = DISPLAY_STK / SALE_QTY_PD, budget fix / display from
#             ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET
#   space     the Space Plan save per month: latest ACCEPTED, else the latest WITH-FLOOR save,
#             flagged PENDING. Planned fixtures = FINAL FIX WITH INC (PUR); floor balance =
#             FLR BLNC PUR (a floor fact, kept once per floor)
#   gandola   ALC FIX: the latest DONE Allocation Gandola run covering the store, in the month
#             of its RUN_DATE
#   store     region and state from CRM_BRONZE.STORE_MASTER (state from the sale plan first)
#   trend     trailing ACTUAL sale, AKS_SILVER.SLV_FCT_DAY_REF: ACT_SALE_V this year against
#             LYSP_SALE_V on the same day rows (each store's own LY same period).
# THE FLOOR comes from the space plan, then D-Monthly, then ALC.
# FLOOR FACTS (floor balance) sit on one row per month x store x floor; meaningless for a group
# that splits a floor (a division, a category), and the reader nulls them there (floorSafe).
# Every ratio is computed from sums at the level being read, never averaged.
# OVER A RANGE OF MONTHS, sales and counts add up (FLOWS). Fixtures, display, floor balance and
# per-day rates are levels (STOCKS): a stock's range value is its average over the months that
# have it. A source with no data stays null, never 0.
# TRAILING SSSG (L3M / L6M) is measured, not planned: actual sale of comparable stores over the
# last 3 (6) CLOSED calendar months before the refresh date (IST), against the same stores' LY
# same period, minus 1. Comparable = the store sold in EVERY month of the window, this year AND
# last year. Both sides stop at the same cut day TR_ACT_TO. The ACT_L*_V columns are month
# invariant, so over a range they are TAKEN ONCE (averaged, like STOCKS), never added.
# HIERARCHY VALUES are trimmed when the snapshot is built.

GOLD = 'V2RETAIL.AKS_GOLD'
OPS = 'V2RETAIL.AKS_OPS'
SILVER = 'V2RETAIL.AKS_SILVER'

MAT_NAME = 'RXL_SUMMARY_MAT'
T_MAT = f'{GOLD}.{MAT_NAME}'
T_STATE = f'{OPS}.RXL_SUMMARY_STATE'
# Daily ST_CD x MAJ_CAT: ACT_SALE_V (this year) and LYSP_SALE_V (the store's LY same period) on
# one row, from BRONZE.SAP_VBRP FKART_ANA 'FP' net value. Clustered on (CAL_DATE, ST_CD).
T_DAY_REF = f'{SILVER}.SLV_FCT_DAY_REF'

# Levels a path may use. `col` is the snapshot column; nothing else is ever interpolated as an
# identifier. `floorSafe` = a group at this level holds whole floors, so floor balance means
# something there. No ZONE level for now (Akash, 30-Sep).
LEVELS = {
    'REGION': {'col': 'REGION', 'label': 'Region', 'floorSafe': True},
    'STATE': {'col': 'STATE', 'label': 'State', 'floorSafe': True},
    'ST_CD': {'col': 'ST_CD', 'label': 'Store', 'floorSafe': True, 'name': 'ST_NM'},
    'FLR': {'col': 'FLR', 'label': 'Floor', 'floorSafe': True},
    'SEG': {'col': 'SEG', 'label': 'Segment', 'floorSafe': False},
    'DIV': {'col': 'DIV', 'label': 'Division', 'floorSafe': False},
    'SUB_DIV': {'col': 'SUB_DIV', 'label': 'Sub-division', 'floorSafe': False},
    'MAJ_CAT': {'col': 'MAJ_CAT', 'label': 'Major category', 'floorSafe': False},
}

# JS: new RegExp(`\|(?=(?:KEYS):)`, 'i'). re.ASCII: JS (non-unicode) `i` never folds a non-ASCII
# character onto an ASCII letter (Kelvin sign, long s), Python's Unicode IGNORECASE would.
PARENT_SPLIT_RE = re.compile(r'\|(?=(?:' + '|'.join(LEVELS) + r'):)', re.IGNORECASE | re.ASCII)

# The additive columns of the snapshot. Within one month all of them add up across stores and
# categories. Across months FLOWS add up and STOCKS are averaged. N_* counts are category-months.
FLOWS = [
    'PLAN_V', 'PLAN_Q', 'LY_V', 'LY_Q', 'BGT_V', 'BGT_Q', 'OLD_PLAN_V', 'OLD_LY_V', 'OLD_BGT_V',
    'AUTO_V', 'AUTO_Q',
    'N_GAP_MODEL', 'N_GAP_BGT', 'N_GAP_LYSP', 'N_FLR_MOVED', 'N_ROWS',
]
STOCKS = [
    'DISP_Q', 'DISP_V', 'SALE_PD_Q', 'BGT_DISP_Q', 'SP_DISP_Q',
    'AUTO_FIX', 'MODEL_FIX', 'LYSP_FIX', 'BGT_FIX', 'PLANNED_FIX', 'GANDOLA_FIX',
    'FLR_BAL_PLANNED', 'FLR_PLANNED_FIX',
    'REF_SALE_PD_V', 'REF_GM_PD_V', 'REF_AREA',
]
# Trailing actuals: one fixed window, repeated on every month row. Over a range they are taken
# once (averaged over the months that have them, like STOCKS), never added.
TRENDS = ['ACT_L3M_V', 'ACT_L3M_LY_V', 'ACT_L6M_V', 'ACT_L6M_LY_V']
SUMS = [*FLOWS, *STOCKS, *TRENDS]

GAP_BAND = 0.3            # forecasthub's GAP REVIEW rule (sf_monthly.py _gap_rem)
STR_LOW, STR_HIGH = 15, 90

MONTH_ABBR = {'JAN': 1, 'FEB': 2, 'MAR': 3, 'APR': 4, 'MAY': 5, 'JUN': 6, 'JUL': 7, 'AUG': 8,
              'SEP': 9, 'OCT': 10, 'NOV': 11, 'DEC': 12}
DECODE_MON = ("'JAN',1,'FEB',2,'MAR',3,'APR',4,'MAY',5,'JUN',6,'JUL',7,'AUG',8,'SEP',9,'OCT',10,"
              "'NOV',11,'DEC',12")

# Per-save tables are named by the engine; checked before they reach DDL (used with fullmatch).
SP_TABLE_RE = re.compile(r'SPACE_PLAN_[0-9A-Za-z_]+')
# 'OCT-26' -> 202610. Anything else (e.g. 'OCT-26_NEW', a scratch label) is not a month.
PLAN_MONTH_RE = re.compile(r'([A-Z]{3})-([0-9]{2})')


def plan_month_to_id(pm):
    m = PLAN_MONTH_RE.fullmatch(_js_trim(_js_str(pm if _truthy(pm) else '')).upper())
    if not m or not MONTH_ABBR.get(m.group(1)):
        return None
    return (2000 + int(m.group(2))) * 100 + MONTH_ABBR[m.group(1)]


def is_month_id(n):
    v = _js_number(n)
    return (_is_integer(v) and 202001 <= v <= 209912
            and 1 <= _js_mod(v, 100) <= 12)


# ── Trailing windows ─────────────────────────────────────────────────────────
# The last 3 and 6 CLOSED calendar months before `now`, in India time: on 1-Oct-2026 (IST)
# L3M = Jul-Sep 26 and L6M = Apr-Sep 26, whatever the server's clock zone. Dates are
# 'YYYY-MM-DD' strings, ids YYYYMM.
MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
DATE_RE = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}')     # used with fullmatch (JS ^...$)


def _month_add(id_, k):
    i = (id_ // 100) * 12 + (id_ % 100 - 1) + k
    return (i // 12) * 100 + (i % 12) + 1


def _month_first(id_):
    return f'{id_ // 100}-{_pad2(id_ % 100)}-01'


def _month_last(id_):
    y, m = id_ // 100, id_ % 100
    return f'{y}-{_pad2(m)}-{_pad2(calendar.monthrange(y, m)[1])}'


def _date_id(s):
    s = _js_str(s)
    return _js_number(_u16slice(s, 0, 4)) * 100 + _js_number(_u16slice(s, 5, 7))


def _int_or_float(f):
    return int(f) if _is_integer(f) else f


def trend_label(from_id, to_id):
    """'Jul-Sep 26'; across a year end 'Nov 26-Jan 27'; one month 'Sep 26'."""
    a, b = _js_number(from_id), _js_number(to_id)

    def m(id_):
        i = _js_mod(id_, 100) - 1
        return MON3[int(i)] if _is_integer(i) and 0 <= i < 12 else 'undefined'

    def y(id_):
        return _pad2(_js_mod(_js_floor(id_ / 100), 100))

    if a == b:
        return f'{m(b)} {y(b)}'
    if _js_floor(a / 100) == _js_floor(b / 100):
        return f'{m(a)}-{m(b)} {y(b)}'
    return f'{m(a)} {y(a)}-{m(b)} {y(b)}'


# The string forms new Date(s) accepts that a caller could plausibly pass: ISO 8601 (date-only
# forms UTC, date-times without an offset local) and V8's lenient 'YYYY-M-D[ HH:MM[:SS]]' (local).
_ISO_DT_RE = re.compile(
    r'([0-9]{4})-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:([T ])([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?'
    r'(Z|[+-][0-9]{2}:?[0-9]{2})?)?')


def _epoch_ms(now):
    """new Date(now).getTime() for what a Python caller can pass; NaN when JS would say Invalid Date."""
    if now is None:
        return 0.0                                # new Date(null) is the epoch
    if isinstance(now, bool):
        return 1.0 if now else 0.0
    if isinstance(now, datetime):
        if now.tzinfo is None:                    # naive: taken as UTC (see the port report)
            now = now.replace(tzinfo=timezone.utc)
        delta = now - datetime(1970, 1, 1, tzinfo=timezone.utc)
        return float((delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000)
    if isinstance(now, (int, float, Decimal)):
        f = float(now)
        if not math.isfinite(f) or abs(f) > 8.64e15:
            return _NAN
        return float(math.trunc(f)) + 0.0
    if isinstance(now, str):
        m = _ISO_DT_RE.fullmatch(_js_trim(now))
        if not m:
            return _NAN
        yy, mo, dd, sep, hh, mi, ss, frac, tz = m.groups()
        strict = len(mo) == 2 and (dd is None or len(dd) == 2)
        y, mo_, d = int(yy), int(mo), int(dd or 1)
        h, mi_, se = int(hh or 0), int(mi or 0), int(ss or 0)
        ms = int(((frac or '') + '000')[:3])
        if ((sep == 'T' and not strict) or not 1 <= mo_ <= 12 or not 1 <= d <= 31 or mi_ > 59 or se > 59
                or h > 24 or (h == 24 and (mi_ or se or ms))):
            return _NAN
        try:   # day 29-31 past the month's end rolls over, as in V8
            dt = datetime(y, mo_, 1) + timedelta(days=d - 1, hours=h, minutes=mi_, seconds=se, milliseconds=ms)
        except (ValueError, OverflowError):
            return _NAN
        if tz == 'Z' or (strict and hh is None):  # 'Z', and the ISO date-only forms, are UTC
            dt = dt.replace(tzinfo=timezone.utc)
        elif tz:
            sign = 1 if tz[0] == '+' else -1
            off = tz[1:].replace(':', '')
            dt = dt.replace(tzinfo=timezone(sign * timedelta(hours=int(off[:2]), minutes=int(off[2:]))))
        else:                                     # no offset, or V8's lenient 'YYYY-M-D': server local time
            dt = datetime.fromtimestamp(time.mktime(dt.timetuple()), timezone.utc).replace(
                microsecond=dt.microsecond)
        return _epoch_ms(dt)
    return _NAN


def trend_windows(now=UNDEFINED):
    """`now` is either the India date itself as 'YYYY-MM-DD' (the refresh passes Snowflake's,
    read in the same query as the signature, so the windows and the signature can never
    disagree about the month) or an instant, converted here (aware datetime / epoch ms / ISO
    string; a naive datetime is taken as UTC). A datetime.date is taken as the India date."""
    if now is UNDEFINED:
        now = datetime.now(timezone.utc)
    if isinstance(now, str) and DATE_RE.fullmatch(now):
        as_of = now
    elif isinstance(now, date) and not isinstance(now, datetime):
        as_of = now.isoformat()
    else:
        ms = _epoch_ms(now)
        as_of = 'NaN-NaN-NaN'
        if ms == ms:
            try:
                ist = datetime(1970, 1, 1) + timedelta(milliseconds=ms + 330 * 60000)  # IST = UTC+5:30
                as_of = f'{ist.year}-{_pad2(ist.month)}-{_pad2(ist.day)}'
            except OverflowError:
                pass
    cur = _date_id(as_of)
    if not is_month_id(cur):
        raise ValueError(f'trendWindows: not a date: {_js_str(now)}')
    cur = int(cur)
    to_id = _month_add(cur, -1)

    def win(n):
        from_id = _month_add(cur, -n)
        return {'months': n, 'from': _month_first(from_id), 'to': _month_last(to_id),
                'from_id': from_id, 'to_id': to_id, 'label': trend_label(from_id, to_id)}

    return {'as_of': as_of, 'to': _month_last(to_id), 'l3m': win(3), 'l6m': win(6)}


def _month_list(v):
    """'YYYYMM,YYYYMM' (TR_NO_*_MONTHS) -> [YYYYMM, ...]; anything else is dropped."""
    if v is None or v is UNDEFINED:
        return []
    out = []
    for s in _js_str(v).split(','):
        f = _js_number(_js_trim(s))
        if is_month_id(f):
            out.append(f)
    return out


def trend_info(row):
    """What /rxl-months says about the windows the snapshot was built on, from one LINEAGE_SQL
    row (TR_* dates as 'YYYY-MM-DD'). `partial` = the source had complete actual sale only up to
    act_to, so both sides stop there. `status` says why a window's SSSG may be blank:
      no_actuals            the source had no complete day of actual sale at all
      no_comparable_stores  it had, but no store sold in every month of the window in both years
                            (months_without_ly / _actuals say which month was missing)
      ok                    comparable_stores > 0
      unknown               built before the counts were stored (refresh it)"""
    if (row is None or row is UNDEFINED or not _truthy(_get(row, 'TR_TO'))
            or not _truthy(_get(row, 'TR_L3M_FROM')) or not _truthy(_get(row, 'TR_L6M_FROM'))):
        return None
    to = _u16slice(_js_str(_get(row, 'TR_TO')), 0, 10)
    act_to = _u16slice(_js_str(_get(row, 'TR_ACT_TO')), 0, 10) if _truthy(_get(row, 'TR_ACT_TO')) else None
    no_act = _month_list(_get(row, 'TR_NO_ACT_MONTHS'))
    no_ly = _month_list(_get(row, 'TR_NO_LY_MONTHS'))

    def win(frm, stores):
        f = _u16slice(_js_str(frm), 0, 10)

        def in_win(ids):
            lo, hi = _date_id(f), _date_id(to)
            return [i for i in ids if i >= lo and i <= hi]

        comparable = None if stores is None or stores is UNDEFINED else _js_number(stores)
        status = 'ok'
        if act_to is None:
            status = 'no_actuals'
        elif comparable is None:
            status = 'unknown'
        elif comparable == 0:
            status = 'no_comparable_stores'
        return {
            'from': f, 'to': to, 'act_to': act_to, 'partial': act_to is not None and act_to < to,
            'label': trend_label(_date_id(f), _date_id(to)),
            'comparable_stores': comparable,
            'months_without_actuals': in_win(no_act),
            'months_without_ly': in_win(no_ly),
            'status': status,
        }

    return _out({
        'l3m': win(_get(row, 'TR_L3M_FROM'), _get(row, 'L3M_STORES')),
        'l6m': win(_get(row, 'TR_L6M_FROM'), _get(row, 'L6M_STORES')),
        'no_actuals': act_to is None,
    })


def sp_arm_sql(save):
    """One UNION ALL arm per month: the chosen space-plan save, at store x category."""
    tn = _get(save, 'TABLE_NAME')
    tbl = _js_str(tn if _truthy(tn) else '')
    month_id = plan_month_to_id(_get(save, 'PLAN_MONTH'))
    save_id = _js_number(_get(save, 'SAVE_ID'))
    if not SP_TABLE_RE.fullmatch(tbl) or not month_id or not _is_integer(save_id):
        return None
    st = _get(save, 'STATUS')
    status = 'ACCEPTED' if _js_str(st if _truthy(st) else 'ACCEPTED').upper() == 'ACCEPTED' else 'PENDING'
    return f"""SELECT {month_id} AS MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         MAX(NULLIF(NULLIF(TRIM(TO_VARCHAR(FL)), ''), 'NA')) AS FLR,
         SUM(NVL("FINAL FIX WITH INC (PUR)", 0)) AS PLANNED_FIX,
         SUM(NVL("FINAL DISP QTY", 0))           AS SP_DISP_Q,
         /* A row on floor 'NA' carries a balance of 0 that belongs to no floor; the
            category then takes D-Monthly's floor, and its 0 would outrank that
            floor's real (negative) balance in the MAX below (HA10 OCT-26 floor 1:
            -0.875 read as 0). So only rows with a real floor give a balance. */
         MAX(IFF(NULLIF(NULLIF(TRIM(TO_VARCHAR(FL)), ''), 'NA') IS NULL, NULL, "FLR BLNC PUR")) AS SP_FLR_BAL,
         {_js_num_str(save_id)} AS SP_SAVE_ID, '{status}' AS SP_STATUS
  FROM {GOLD}."{tbl}"
  GROUP BY TRIM(ST_CD), TRIM(MAJ_CAT)"""


EMPTY_SP = """SELECT CAST(NULL AS NUMBER) AS MONTH_ID, CAST(NULL AS VARCHAR) AS ST_CD,
         CAST(NULL AS VARCHAR) AS MAJ_CAT, CAST(NULL AS VARCHAR) AS FLR,
         CAST(NULL AS FLOAT) AS PLANNED_FIX, CAST(NULL AS FLOAT) AS SP_DISP_Q, CAST(NULL AS FLOAT) AS SP_FLR_BAL,
         CAST(NULL AS NUMBER) AS SP_SAVE_ID, CAST(NULL AS VARCHAR) AS SP_STATUS
  WHERE FALSE"""

# The cut day: the last day whose store coverage is near complete, i.e. the stores with actual
# sale that day are at least CUT_COVERAGE of the median of the CUT_LOOKBACK days before it (days
# with no actual sale at all are not part of that median). The loader runs a day behind and fills
# a day in passes, so the newest day can hold part of the stores; reading it would set part of a
# day's sale against a whole LY day. The newest day that passes is the cut; a day before it that
# failed (a holiday) does not move it. `from_` / `to` are SQL date expressions, `days` / `cap`
# the two CTE names.
CUT_LOOKBACK = 14
CUT_COVERAGE = 0.9


def cut_day_ctes(from_=UNDEFINED, to=UNDEFINED, day_ref=T_DAY_REF, days='tr_days', cap='tr_cap'):
    return f"""{_js_str(days)} AS (
  SELECT CAL_DATE, COUNT(DISTINCT IFF(ACT_SALE_V <> 0, ST_CD, NULL)) AS N
  FROM {_js_str(day_ref)}
  WHERE CAL_DATE BETWEEN DATEADD(day, -{CUT_LOOKBACK}, {_js_str(from_)}) AND {_js_str(to)}
  GROUP BY 1
),
{_js_str(cap)} AS (
  SELECT MAX(CAL_DATE) AS ACT_TO FROM (
    SELECT a.CAL_DATE
    FROM {_js_str(days)} a
    LEFT JOIN {_js_str(days)} b
      ON b.N > 0 AND b.CAL_DATE BETWEEN DATEADD(day, -{CUT_LOOKBACK}, a.CAL_DATE) AND DATEADD(day, -1, a.CAL_DATE)
    WHERE a.CAL_DATE BETWEEN {_js_str(from_)} AND {_js_str(to)} AND a.N > 0
    GROUP BY a.CAL_DATE, a.N
    HAVING MEDIAN(b.N) IS NULL OR a.N >= {_js_num_str(CUT_COVERAGE)} * MEDIAN(b.N)
  )
)"""


def trend_ctes(trend=UNDEFINED, day_ref=T_DAY_REF, st_in=None,
               plan_stores='SELECT ST_CD FROM mpr', plan_cats='SELECT MAJ_CAT FROM mpr'):
    """The trailing-actuals CTEs: tr_days, tr_cap, tr_day, tr_store, tr, tr_meta (no WITH, no
    trailing comma). `trend` from trend_windows; `day_ref` a relation with CAL_DATE, ST_CD,
    MAJ_CAT, ACT_SALE_V, LYSP_SALE_V; `st_in` the optional quoted store list; `plan_stores` /
    `plan_cats` relations of the stores and categories the snapshot carries trend on."""
    t = trend if _truthy(trend) else {}
    l3m, l6m = _get(t, 'l3m'), _get(t, 'l6m')
    ok = (_truthy(l3m) and _truthy(l6m)
          and all(DATE_RE.fullmatch(_js_str(d)) for d in (_get(l3m, 'from'), _get(l6m, 'from'), _get(t, 'to')))
          and is_month_id(_get(l3m, 'from_id')) and is_month_id(_get(l6m, 'from_id')))
    if not ok:
        raise ValueError('trendCtes: trend windows must come from trendWindows()')
    w3 = _js_number(_get(l3m, 'from_id'))
    n3 = _js_number(_get(l3m, 'months'))
    n3 = n3 if _truthy(n3) else 3.0
    n6 = _js_number(_get(l6m, 'months'))
    n6 = n6 if _truthy(n6) else 6.0
    l6_from, t_to = _js_str(_get(l6m, 'from')), _js_str(_get(t, 'to'))
    rng = f"CAL_DATE BETWEEN '{l6_from}'::DATE AND '{t_to}'::DATE"
    length = 0 if n6 < 0 else (int(min(n6, 2 ** 32)) if math.isfinite(n6) else None)
    if length is None:
        raise ValueError('Invalid array length')
    f6 = int(_js_number(_get(l6m, 'from_id')))
    window_months = ', '.join(f'({_month_add(f6, i)})' for i in range(length))
    cut = cut_day_ctes(day_ref=day_ref, from_=f"'{l6_from}'::DATE", to=f"'{t_to}'::DATE")
    st_part = f' AND TRIM(d.ST_CD) IN ({_js_str(st_in)})' if _truthy(st_in) else ''
    w3s, n3s, n6s = _js_num_str(w3), _js_num_str(n3), _js_num_str(n6)
    dr = _js_str(day_ref)
    return f"""{cut},
tr_day AS (
  /* Sale V only (SALE, never TAX). LY = LYSP_SALE_V on the same day row: the
     store's own LY same period, the month plan's definition of LY. Both sides
     stop at the cut day; no complete day at all (ACT_TO NULL) reads no rows, so
     every trend column is NULL: no data, not 0. Plan stores only. */
  SELECT TRIM(d.ST_CD) AS ST_CD, TRIM(d.MAJ_CAT) AS MAJ_CAT, YEAR(d.CAL_DATE) * 100 + MONTH(d.CAL_DATE) AS M,
         SUM(NVL(d.ACT_SALE_V, 0)) AS A, SUM(NVL(d.LYSP_SALE_V, 0)) AS L
  FROM {dr} d
  WHERE d.{rng} AND d.CAL_DATE <= (SELECT ACT_TO FROM tr_cap)
    AND TRIM(d.ST_CD) IN ({_js_str(plan_stores)}){st_part}
  GROUP BY 1, 2, 3
),
tr_store AS (
  /* Comparable per window: the store sold (> 0, all categories together) in
     every month of the window this year AND last year. */
  SELECT ST_CD,
         IFF(COUNT(DISTINCT IFF(M >= {w3s} AND A > 0 AND L > 0, M, NULL)) = {n3s}, 1, 0) AS C3,
         IFF(COUNT(DISTINCT IFF(A > 0 AND L > 0, M, NULL)) = {n6s}, 1, 0) AS C6
  FROM (SELECT ST_CD, M, SUM(A) AS A, SUM(L) AS L FROM tr_day GROUP BY 1, 2)
  GROUP BY 1
),
tr AS (
  /* Per store x category: comparable stores' sums, 0 for the rest. */
  SELECT t.ST_CD, t.MAJ_CAT,
         SUM(IFF(s.C3 = 1 AND t.M >= {w3s}, t.A, 0)) AS ACT_L3M_V,
         SUM(IFF(s.C3 = 1 AND t.M >= {w3s}, t.L, 0)) AS ACT_L3M_LY_V,
         SUM(IFF(s.C6 = 1, t.A, 0))                AS ACT_L6M_V,
         SUM(IFF(s.C6 = 1, t.L, 0))                AS ACT_L6M_LY_V
  FROM tr_day t
  JOIN tr_store s ON s.ST_CD = t.ST_CD
  WHERE t.MAJ_CAT IN ({_js_str(plan_cats)})
  GROUP BY 1, 2
),
tr_meta AS (
  /* One row: how many stores were comparable per window, and the window months
     with no actual or no LY at all (e.g. an LY month the loader never filled),
     so a blank L3M / L6M always comes with its reason. */
  SELECT c.L3M_STORES, c.L6M_STORES, g.NO_ACT_MONTHS, g.NO_LY_MONTHS
  FROM (SELECT COUNT_IF(C3 = 1) AS L3M_STORES, COUNT_IF(C6 = 1) AS L6M_STORES FROM tr_store) c
  CROSS JOIN (
    SELECT NULLIF(LISTAGG(IFF(NVL(s.A, 0) <= 0, TO_VARCHAR(w.M), NULL), ',') WITHIN GROUP (ORDER BY w.M), '') AS NO_ACT_MONTHS,
           NULLIF(LISTAGG(IFF(NVL(s.L, 0) <= 0, TO_VARCHAR(w.M), NULL), ',') WITHIN GROUP (ORDER BY w.M), '') AS NO_LY_MONTHS
    FROM (SELECT column1 AS M FROM VALUES {window_months}) w
    LEFT JOIN (SELECT M, SUM(A) AS A, SUM(L) AS L FROM tr_day GROUP BY 1) s ON s.M = w.M
  ) g
)"""


# ALC: the latest DONE run per store and run month. `alc_runs` is the SQL of a relation with
# RUN_ID, MONTH_ID, DONE_AT; the route passes the ALC_RUN one, a test harness can pass another.
ALC_RUNS_SQL = f"""SELECT RUN_ID, YEAR(RUN_DATE) * 100 + MONTH(RUN_DATE) AS MONTH_ID,
         COALESCE(COMPLETED_AT, STARTED_AT) AS DONE_AT
  FROM {OPS}.ALC_RUN
  WHERE STATUS = 'DONE' AND NOT COALESCE(IS_PARITY_RUN, FALSE)   -- parity runs check the engine, they are not a plan"""


def build_base_sql(sp_saves=None, alc_runs=ALC_RUNS_SQL, stores=None, trend=UNDEFINED, day_ref=T_DAY_REF):
    """The snapshot SELECT. `sp_saves`: rows {PLAN_MONTH, TABLE_NAME, SAVE_ID, STATUS}.
    `stores`: optional list of store codes (tests and spot checks only). `trend`: the trailing
    windows (trend_windows at refresh time; default: trend_windows() now). `day_ref`: the day ref
    relation (the table; a harness may pass another)."""
    if trend is UNDEFINED:
        trend = trend_windows()
    arms = [a for a in (sp_arm_sql(s) for s in (sp_saves or [])) if a]
    sp_body = '\n  UNION ALL\n  '.join(arms) if arms else EMPTY_SP
    st_in = (','.join("'" + re.sub(r'[^A-Za-z0-9_]', '', _js_str(s)) + "'" for s in stores)
             if stores else None)

    # `col` is the store expression the source is filtered on (trimmed where the source is raw).
    def f(col):
        return f' AND {col} IN ({st_in})' if st_in else ''

    # A hierarchy label, trimmed; blank is no label, so the next source answers.
    def lab(col):
        return f"NULLIF(TRIM({col}), '')"

    tc = trend_ctes(trend=trend, day_ref=day_ref, st_in=st_in)
    gb = _js_num_str(GAP_BAND)
    dbg_f = f' AND TRIM(b.ST_CD) IN ({st_in})' if st_in else ''
    l3m_from = _js_str(_get(_get(trend, 'l3m'), 'from'))
    l6m_from = _js_str(_get(_get(trend, 'l6m'), 'from'))
    t_to = _js_str(_get(trend, 'to'))

    return f"""WITH
horizon AS (
  /* The plan horizon: months the live sale plan or the live auto sale covers. */
  SELECT DISTINCT YEAR(TO_DATE(MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID
  FROM {GOLD}.VW_MONTH_PLAN_LIVE
  UNION
  SELECT DISTINCT YEAR(MONTH_DATE) * 100 + MONTH(MONTH_DATE) FROM {GOLD}.VW_AUTO_SALE_LIVE
),
mpl AS (
  SELECT YEAR(TO_DATE(l.MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(l.MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID,
         TRIM(l.ST_CD) AS ST_CD, TRIM(l.MAJ_CAT) AS MAJ_CAT,
         SUM(l.WITH_STR_FINAL_V) AS PLAN_V, SUM(l.WITH_STR_FINAL_Q) AS PLAN_Q,
         MAX(l.SESSION_ID) AS SALE_SESSION_ID, MAX(l.SESSION_STATUS) AS SALE_SESSION_STATUS
  FROM {GOLD}.VW_MONTH_PLAN_LIVE l
  WHERE 1 = 1{f('TRIM(l.ST_CD)')}
  GROUP BY 1, 2, 3
),
mpr AS (
  /* Same session and month as the live plan: GLD_MONTH_PLAN_APPROVED is the table
     VW_MONTH_PLAN_LIVE reads, carrying the LY / budget / store-status columns. */
  SELECT YEAR(TO_DATE(r.MONTH_YEAR, 'MON-YYYY')) * 100 + MONTH(TO_DATE(r.MONTH_YEAR, 'MON-YYYY')) AS MONTH_ID,
         TRIM(r.ST_CD) AS ST_CD, TRIM(r.MAJ_CAT) AS MAJ_CAT,
         SUM(r.LYSP_SALE_V) AS LY_V, SUM(r.LYSP_SALE_Q) AS LY_Q,
         SUM(r.BGT_SALE_AVG_VAL) AS BGT_V, SUM(r.BGT_SALE_AVG_QTY) AS BGT_Q,
         MAX(r.STAT) AS STAT, MAX({lab('r.STATE')}) AS STATE,
         MAX({lab('r.SEG')}) AS SEG, MAX({lab('r.DIV_CAT')}) AS DIV, MAX({lab('r.SUB_DIV')}) AS SUB_DIV
  FROM {GOLD}.GLD_MONTH_PLAN_APPROVED r
  WHERE 1 = 1{f('TRIM(r.ST_CD)')}
  GROUP BY 1, 2, 3
),
plan_st AS (
  /* The stores of each month's plan: a store carries trailing actuals only in
     the months whose plan has it. */
  SELECT MONTH_ID, ST_CD FROM mpr GROUP BY 1, 2
),
cat_map AS (
  /* Hierarchy of a plan category: the fallback for any row no module labels, so
     one store x category does not sit under 'NA' in one month and under its
     segment in the next. */
  SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV) AS DIV, MAX(SUB_DIV) AS SUB_DIV FROM mpr GROUP BY 1
),
{tc},
aut AS (
  SELECT YEAR(a.MONTH_DATE) * 100 + MONTH(a.MONTH_DATE) AS MONTH_ID, TRIM(a.ST_CD) AS ST_CD, TRIM(a.MAJ_CAT) AS MAJ_CAT,
         SUM(a.AUTO_V) AS AUTO_V, SUM(a.AUTO_Q) AS AUTO_Q,
         MAX({lab('a.SEG')}) AS SEG, MAX({lab('a.DIV')}) AS DIV, MAX({lab('a.SUB_DIV')}) AS SUB_DIV,
         MAX(a.RUN_ID) AS AUTO_RUN_ID
  FROM {GOLD}.VW_AUTO_SALE_LIVE a
  WHERE 1 = 1{f('TRIM(a.ST_CD)')}
  GROUP BY 1, 2, 3
),
dm_raw AS (
  SELECT d.*,
         TO_NUMBER(IFF(d.FY_MONTH IN ('JAN', 'FEB', 'MAR'), RIGHT(d.FY_YEAR, 4), LEFT(d.FY_YEAR, 4))) * 100
           + DECODE(d.FY_MONTH, {DECODE_MON}) AS MONTH_ID
  FROM V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO d
  WHERE d.FY_YEAR IN (SELECT DISTINCT TO_VARCHAR(IFF(MOD(MONTH_ID, 100) <= 3, FLOOR(MONTH_ID / 100) - 1, FLOOR(MONTH_ID / 100)))
                        || '-' || TO_VARCHAR(IFF(MOD(MONTH_ID, 100) <= 3, FLOOR(MONTH_ID / 100), FLOOR(MONTH_ID / 100) + 1))
                      FROM horizon){f('TRIM(d.ST_CD)')}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY d.FY_YEAR, d.FY_MONTH, TRIM(d.ST_CD), TRIM(d.MAJ_CAT)
                             ORDER BY d.SAVED_AT DESC, d.SESSION_ID DESC) = 1
),
dm AS (
  SELECT MONTH_ID, TRIM(ST_CD) AS ST_CD, TRIM(MAJ_CAT) AS MAJ_CAT,
         NULLIF(NULLIF(TRIM(TO_VARCHAR(FLR)), ''), 'NA') AS FLR,
         {lab('SEG')} AS SEG, {lab('DIV')} AS DIV, {lab('SUB_DIV')} AS SUB_DIV,
         NVL(FINAL_FIX_ROUNDOFF, 0) AS AUTO_FIX,
         NVL(FINAL_ST_MODEL_FIX, 0) AS MODEL_FIX,
         NVL(LY_SSN_F_ST_FIX, 0)    AS LYSP_FIX,
         NVL(DISPLAY_STK, 0)        AS DISP_Q,
         /* Display value = display stock x the category's average stock price over
            the last six months (stock value / stock qty on the same row). */
         NVL(DISPLAY_STK, 0) * NVL(L6M_AVG_STK_V / NULLIF(L6M_AVG_STK_Q, 0), 0) AS DISP_V,
         NVL(SALE_QTY_PD, 0)          AS SALE_PD_Q,
         NVL(LYSP_MONTH_AVG_SALE_V, 0) AS REF_SALE_PD_V,
         NVL(LYSP_MONTH_AVG_GM_V, 0)   AS REF_GM_PD_V,
         NVL(LYSP_MONTH_AREA, 0)       AS REF_AREA,
         SESSION_ID AS DM_SESSION_ID, SAVED_AT AS DM_SAVED_AT
  FROM dm_raw
  WHERE MONTH_ID IN (SELECT MONTH_ID FROM horizon)
),
dbg AS (
  SELECT TO_NUMBER(IFF(UPPER(TRIM(b.FY_MONTH)) IN ('JAN', 'FEB', 'MAR'), '20' || RIGHT(TRIM(b.FY), 2), LEFT(TRIM(b.FY), 4))) * 100
           + DECODE(UPPER(TRIM(b.FY_MONTH)), {DECODE_MON}) AS MONTH_ID,
         TRIM(b.ST_CD) AS ST_CD, TRIM(b.MAJ_CAT) AS MAJ_CAT,
         SUM(NVL(b.BGT_FIX, 0)) AS BGT_FIX, SUM(NVL(b.BGT_DISP_Q, 0)) AS BGT_DISP_Q
  FROM V2RETAIL.BRONZE.ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET b
  WHERE 1 = 1{dbg_f}
  GROUP BY 1, 2, 3
),
sp AS (
  SELECT * FROM (
  {sp_body}
  ) WHERE 1 = 1{f('ST_CD')}
),
alc_runs AS (
  {_js_str(alc_runs)}
),
alc_pick AS (
  /* Runs cover one or more RDCs, so "latest" is chosen per store. */
  SELECT a.ST_CD, r.MONTH_ID, r.RUN_ID
  FROM (SELECT RUN_ID, TRIM(ST_CD) AS ST_CD FROM {GOLD}.ALC_RESULT GROUP BY 1, 2) a
  JOIN alc_runs r ON r.RUN_ID = a.RUN_ID
  WHERE 1 = 1{f('a.ST_CD')}
  QUALIFY ROW_NUMBER() OVER (PARTITION BY a.ST_CD, r.MONTH_ID ORDER BY r.DONE_AT DESC, r.RUN_ID DESC) = 1
),
alc AS (
  SELECT p.MONTH_ID, TRIM(a.ST_CD) AS ST_CD, TRIM(a.MAJ_CAT) AS MAJ_CAT, MAX(a.FLR) AS FLR,
         MAX({lab('a.SEG')}) AS SEG, MAX({lab('a.DIV')}) AS DIV, MAX({lab('a.SUB_DIV')}) AS SUB_DIV,
         SUM(NVL(a.FINAL_FIX, 0)) AS GANDOLA_FIX, MAX(a.RUN_ID) AS ALC_RUN_ID
  FROM {GOLD}.ALC_RESULT a
  JOIN alc_pick p ON p.RUN_ID = a.RUN_ID AND p.ST_CD = TRIM(a.ST_CD)
  WHERE p.MONTH_ID IN (SELECT MONTH_ID FROM horizon)
  GROUP BY 1, 2, 3
),
spine AS (
  /* IS_SRC 1: a module has the row. IS_SRC 0: only the trailing actuals do (a
     plan category a comparable store lacks in some month). Those rows are added
     in the months whose plan has the store (plan_st), so a store holds the same
     trend set in every month it is planned and never appears as a store row
     with a blank plan; they hold nothing else, and N_ROWS 0 keeps them out of
     the category-month counts. */
  SELECT MONTH_ID, ST_CD, MAJ_CAT, MAX(IS_SRC) AS IS_SRC FROM (
    SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 AS IS_SRC FROM mpl
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM aut
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM dm
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM sp WHERE MONTH_ID IN (SELECT MONTH_ID FROM horizon)
    UNION ALL SELECT MONTH_ID, ST_CD, MAJ_CAT, 1 FROM alc
    UNION ALL SELECT ps.MONTH_ID, t.ST_CD, t.MAJ_CAT, 0 FROM tr t JOIN plan_st ps ON ps.ST_CD = t.ST_CD
              WHERE t.ACT_L3M_V <> 0 OR t.ACT_L3M_LY_V <> 0 OR t.ACT_L6M_V <> 0 OR t.ACT_L6M_LY_V <> 0
  ) GROUP BY 1, 2, 3
),
st AS (
  /* Zone and region: CRM store master, then the store plant master. V2 has two
     zones (EAST, NORTH); both masters carry the literal 'NA' for the rest (241 of
     666 plan stores, 30-Sep), which PST's own grids show as "(none)" too. */
  SELECT COALESCE(c.ST_CD, b.ST_CD) AS ST_CD,
         COALESCE(c.ZONE, b.ZONE) AS ZONE, c.REGION, COALESCE(c.STATE, b.STATE) AS STATE, c.ST_NM
  FROM (SELECT TRIM(STORE_CODE) AS ST_CD,
               MAX(NULLIF(NULLIF(TRIM(ZONE), ''), 'NA'))   AS ZONE,
               MAX(NULLIF(NULLIF(TRIM(REGION), ''), 'NA')) AS REGION,
               MAX(NULLIF(NULLIF(TRIM(STATE), ''), 'NA'))  AS STATE,
               MAX(NULLIF(TRIM(STORE_NAME), ''))           AS ST_NM
        FROM V2RETAIL.CRM_BRONZE.STORE_MASTER GROUP BY 1) c
  FULL JOIN (SELECT TRIM(ST_CD) AS ST_CD,
                    MAX(NULLIF(NULLIF(TRIM(ZONE), ''), 'NA'))  AS ZONE,
                    MAX(NULLIF(NULLIF(TRIM(STATE), ''), 'NA')) AS STATE
             FROM V2RETAIL.BRONZE.STORE_PLANT_MASTER GROUP BY 1) b ON b.ST_CD = c.ST_CD
),
state_map AS (
  /* The store master spells states its own way ('UTTAR PRADESH', 'W.B' vs 'WEST
     BENGAL'); the sale plan's spelling wins, so a store with no sale plan (display
     or fixtures only) lands in the same state row as its neighbours. */
  SELECT s.STATE AS M_STATE, MODE(p.STATE) AS P_STATE
  FROM (SELECT ST_CD, MAX(STATE) AS STATE FROM mpr WHERE STATE IS NOT NULL GROUP BY 1) p
  JOIN st s ON s.ST_CD = p.ST_CD
  WHERE s.STATE IS NOT NULL
  GROUP BY 1
),
joined AS (
  SELECT
    k.MONTH_ID, k.ST_CD, k.MAJ_CAT,
    COALESCE(st.ST_NM, k.ST_CD)                                          AS ST_NM,
    COALESCE(st.ZONE, 'NA')                                              AS ZONE,
    COALESCE(st.REGION, 'NA')                                            AS REGION,
    /* State and store status are STORE facts: taken once per store (and month),
       so a category the sale plan does not carry cannot split a store in two. */
    COALESCE(MAX(mpr.STATE) OVER (PARTITION BY k.ST_CD), sm.P_STATE, st.STATE, 'NA') AS STATE,
    COALESCE(MAX(mpr.STAT) OVER (PARTITION BY k.MONTH_ID, k.ST_CD), 'NA') AS STORE_STAT,
    /* The space plan's floor first: it is the layout the month is planned on, and
       it may move a category off the floor D-Monthly computed its fixtures on
       (HA10 OCT-26: 19 categories D-Monthly has on floor 0 sit on floor 1 in the
       plan). N_FLR_MOVED counts those. A floor of 'NA' or blank is no floor, so
       it falls through to the next source instead of hiding it. */
    COALESCE(sp.FLR, dm.FLR, NULLIF(NULLIF(TRIM(TO_VARCHAR(alc.FLR)), ''), 'NA'), 'NA') AS FLR,
    /* The modules' own hierarchy first; a row none of them labels takes its plan
       category's (cat_map) before 'NA', trend-only rows included, so a store x
       category never sits under 'NA' in one month and its segment in another. */
    COALESCE(dm.SEG, mpr.SEG, aut.SEG, alc.SEG, cm.SEG, 'NA')                 AS SEG,
    COALESCE(dm.DIV, mpr.DIV, aut.DIV, alc.DIV, cm.DIV, 'NA')                 AS DIV,
    COALESCE(dm.SUB_DIV, mpr.SUB_DIV, aut.SUB_DIV, alc.SUB_DIV, cm.SUB_DIV, 'NA') AS SUB_DIV,
    mpl.PLAN_V, mpl.PLAN_Q, mpr.LY_V, mpr.LY_Q, mpr.BGT_V, mpr.BGT_Q,
    aut.AUTO_V, aut.AUTO_Q,
    dm.DISP_Q, dm.DISP_V, dm.SALE_PD_Q, dbg.BGT_DISP_Q, sp.SP_DISP_Q,
    dm.AUTO_FIX, dm.MODEL_FIX, dm.LYSP_FIX, dbg.BGT_FIX, sp.PLANNED_FIX, alc.GANDOLA_FIX,
    sp.SP_FLR_BAL,
    dm.REF_SALE_PD_V, dm.REF_GM_PD_V, dm.REF_AREA,
    tr.ACT_L3M_V, tr.ACT_L3M_LY_V, tr.ACT_L6M_V, tr.ACT_L6M_LY_V,
    k.IS_SRC AS N_ROWS,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dm.MODEL_FIX, 0) - 1, 0)) > {gb}, 1, 0) AS N_GAP_MODEL,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dbg.BGT_FIX, 0) - 1, 0)) > {gb}, 1, 0) AS N_GAP_BGT,
    IFF(NVL(dm.AUTO_FIX, 0) > 0 AND ABS(NVL(dm.AUTO_FIX / NULLIF(dm.LYSP_FIX, 0) - 1, 0)) > {gb}, 1, 0) AS N_GAP_LYSP,
    IFF(sp.FLR IS NOT NULL AND dm.FLR IS NOT NULL AND sp.FLR <> dm.FLR, 1, 0) AS N_FLR_MOVED,
    mpl.SALE_SESSION_ID, mpl.SALE_SESSION_STATUS, aut.AUTO_RUN_ID, dm.DM_SESSION_ID, dm.DM_SAVED_AT,
    sp.SP_SAVE_ID, sp.SP_STATUS, alc.ALC_RUN_ID
  FROM spine k
  LEFT JOIN mpl ON mpl.MONTH_ID = k.MONTH_ID AND mpl.ST_CD = k.ST_CD AND mpl.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN mpr ON mpr.MONTH_ID = k.MONTH_ID AND mpr.ST_CD = k.ST_CD AND mpr.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN aut ON aut.MONTH_ID = k.MONTH_ID AND aut.ST_CD = k.ST_CD AND aut.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN dm  ON dm.MONTH_ID  = k.MONTH_ID AND dm.ST_CD  = k.ST_CD AND dm.MAJ_CAT  = k.MAJ_CAT
  LEFT JOIN dbg ON dbg.MONTH_ID = k.MONTH_ID AND dbg.ST_CD = k.ST_CD AND dbg.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN sp  ON sp.MONTH_ID  = k.MONTH_ID AND sp.ST_CD  = k.ST_CD AND sp.MAJ_CAT  = k.MAJ_CAT
  LEFT JOIN alc ON alc.MONTH_ID = k.MONTH_ID AND alc.ST_CD = k.ST_CD AND alc.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN plan_st ps ON ps.MONTH_ID = k.MONTH_ID AND ps.ST_CD = k.ST_CD
  -- Month-invariant, but only in the months whose plan has the store.
  LEFT JOIN tr  ON ps.ST_CD IS NOT NULL AND tr.ST_CD = k.ST_CD AND tr.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN cat_map cm ON cm.MAJ_CAT = k.MAJ_CAT
  LEFT JOIN st  ON st.ST_CD = k.ST_CD
  LEFT JOIN state_map sm ON sm.M_STATE = st.STATE
  WHERE k.MONTH_ID IN (SELECT MONTH_ID FROM horizon)
)
SELECT
  MONTH_ID, ZONE, REGION, STATE, ST_CD, ST_NM, STORE_STAT, FLR, SEG, DIV, SUB_DIV, MAJ_CAT,
  PLAN_V, PLAN_Q, LY_V, LY_Q, BGT_V, BGT_Q,
  /* SSSG base: the store-month status the snapshot shows, so SSSG and the
     STORE_STAT column always agree. Budget SSSG uses the same rows. */
  IFF(STORE_STAT = 'OLD', PLAN_V, NULL) AS OLD_PLAN_V, IFF(STORE_STAT = 'OLD', LY_V, NULL) AS OLD_LY_V,
  IFF(STORE_STAT = 'OLD', BGT_V, NULL) AS OLD_BGT_V,
  AUTO_V, AUTO_Q,
  DISP_Q, DISP_V, SALE_PD_Q, BGT_DISP_Q, SP_DISP_Q,
  AUTO_FIX, MODEL_FIX, LYSP_FIX, BGT_FIX, PLANNED_FIX, GANDOLA_FIX,
  /* Floor facts, once per month x store x floor. FLR_PLANNED_FIX is the planned
     fixtures of the whole floor, so installed = FLR_BAL_PLANNED + FLR_PLANNED_FIX.
     Module rows sort first (N_ROWS DESC), so the fact stays on the row it always
     sat on; a trend-only row never carries one. */
  IFF(N_ROWS = 1 AND ROW_NUMBER() OVER (PARTITION BY MONTH_ID, ST_CD, FLR ORDER BY N_ROWS DESC, MAJ_CAT) = 1,
      MAX(SP_FLR_BAL) OVER (PARTITION BY MONTH_ID, ST_CD, FLR), NULL)             AS FLR_BAL_PLANNED,
  IFF(N_ROWS = 1 AND ROW_NUMBER() OVER (PARTITION BY MONTH_ID, ST_CD, FLR ORDER BY N_ROWS DESC, MAJ_CAT) = 1,
      SUM(NVL(PLANNED_FIX, 0)) OVER (PARTITION BY MONTH_ID, ST_CD, FLR), NULL)    AS FLR_PLANNED_FIX,
  REF_SALE_PD_V, REF_GM_PD_V, REF_AREA,
  ACT_L3M_V, ACT_L3M_LY_V, ACT_L6M_V, ACT_L6M_LY_V,
  N_GAP_MODEL, N_GAP_BGT, N_GAP_LYSP, N_FLR_MOVED, N_ROWS,
  SALE_SESSION_ID, SALE_SESSION_STATUS, AUTO_RUN_ID, DM_SESSION_ID, DM_SAVED_AT, SP_SAVE_ID, SP_STATUS, ALC_RUN_ID,
  /* The trailing windows this build read (lineage; the same on every row). */
  '{l3m_from}'::DATE AS TR_L3M_FROM, '{l6m_from}'::DATE AS TR_L6M_FROM,
  '{t_to}'::DATE AS TR_TO, (SELECT ACT_TO FROM tr_cap) AS TR_ACT_TO,
  (SELECT L3M_STORES FROM tr_meta) AS TR_L3M_STORES, (SELECT L6M_STORES FROM tr_meta) AS TR_L6M_STORES,
  (SELECT NO_ACT_MONTHS FROM tr_meta) AS TR_NO_ACT_MONTHS, (SELECT NO_LY_MONTHS FROM tr_meta) AS TR_NO_LY_MONTHS
FROM joined"""


# The snapshot table's columns, in the order build_base_sql selects them. The DDL and the INSERT
# column list are both generated from this, so they cannot drift.
MAT_COLS = [
    ('MONTH_ID', 'NUMBER(6,0)'), ('ZONE', 'VARCHAR'), ('REGION', 'VARCHAR'), ('STATE', 'VARCHAR'),
    ('ST_CD', 'VARCHAR'), ('ST_NM', 'VARCHAR'), ('STORE_STAT', 'VARCHAR'), ('FLR', 'VARCHAR'),
    ('SEG', 'VARCHAR'), ('DIV', 'VARCHAR'), ('SUB_DIV', 'VARCHAR'), ('MAJ_CAT', 'VARCHAR'),
    ('PLAN_V', 'FLOAT'), ('PLAN_Q', 'FLOAT'), ('LY_V', 'FLOAT'), ('LY_Q', 'FLOAT'),
    ('BGT_V', 'FLOAT'), ('BGT_Q', 'FLOAT'), ('OLD_PLAN_V', 'FLOAT'), ('OLD_LY_V', 'FLOAT'), ('OLD_BGT_V', 'FLOAT'),
    ('AUTO_V', 'FLOAT'), ('AUTO_Q', 'FLOAT'),
    ('DISP_Q', 'FLOAT'), ('DISP_V', 'FLOAT'), ('SALE_PD_Q', 'FLOAT'), ('BGT_DISP_Q', 'FLOAT'), ('SP_DISP_Q', 'FLOAT'),
    ('AUTO_FIX', 'FLOAT'), ('MODEL_FIX', 'FLOAT'), ('LYSP_FIX', 'FLOAT'), ('BGT_FIX', 'FLOAT'),
    ('PLANNED_FIX', 'FLOAT'), ('GANDOLA_FIX', 'FLOAT'),
    ('FLR_BAL_PLANNED', 'FLOAT'), ('FLR_PLANNED_FIX', 'FLOAT'),
    ('REF_SALE_PD_V', 'FLOAT'), ('REF_GM_PD_V', 'FLOAT'), ('REF_AREA', 'FLOAT'),
    ('ACT_L3M_V', 'FLOAT'), ('ACT_L3M_LY_V', 'FLOAT'), ('ACT_L6M_V', 'FLOAT'), ('ACT_L6M_LY_V', 'FLOAT'),
    ('N_GAP_MODEL', 'NUMBER'), ('N_GAP_BGT', 'NUMBER'), ('N_GAP_LYSP', 'NUMBER'), ('N_FLR_MOVED', 'NUMBER'),
    ('N_ROWS', 'NUMBER'),
    ('SALE_SESSION_ID', 'VARCHAR'), ('SALE_SESSION_STATUS', 'VARCHAR'), ('AUTO_RUN_ID', 'VARCHAR'),
    ('DM_SESSION_ID', 'VARCHAR'), ('DM_SAVED_AT', 'TIMESTAMP_NTZ'), ('SP_SAVE_ID', 'NUMBER'),
    ('SP_STATUS', 'VARCHAR'), ('ALC_RUN_ID', 'NUMBER'),
    ('TR_L3M_FROM', 'DATE'), ('TR_L6M_FROM', 'DATE'), ('TR_TO', 'DATE'), ('TR_ACT_TO', 'DATE'),
    ('TR_L3M_STORES', 'NUMBER'), ('TR_L6M_STORES', 'NUMBER'), ('TR_NO_ACT_MONTHS', 'VARCHAR'), ('TR_NO_LY_MONTHS', 'VARCHAR'),
]
MAT_COMMENT = ('RxL Summary snapshot: MONTH_ID x ST_CD x MAJ_CAT, sale plan + auto sale + '
               'D-Monthly display/fixtures + space plan + ALC gandola + trailing L3M/L6M actuals side by side. Rebuilt by '
               'POST /api/aks-plan360/rxl-refresh (planning-service routes/akash/rxlSummary.js); see db-scripts/421.')


def mat_ddl(table, replace=False):
    """No CLUSTER BY: the table is rebuilt whole on every refresh and loaded in (MONTH_ID, ST_CD)
    order, which clusters it for free. TRANSIENT: every refresh drops the previous copy and the
    next refresh can rebuild it, so Time Travel and Fail-safe would only bill for dead copies."""
    cols = ',\n'.join(f'  {c} {t}' for c, t in MAT_COLS)
    kind = 'OR REPLACE TRANSIENT TABLE' if _truthy(replace) else 'TRANSIENT TABLE IF NOT EXISTS'
    comment = MAT_COMMENT.replace("'", "''")
    return f"""CREATE {kind} {_js_str(table)} (
{cols}
) COMMENT = '{comment}'"""


def mat_columns():
    """The columns as sf.ensureColumns takes them (from MAT_COLS, so it cannot drift from the DDL)."""
    return [{'name': name, 'type': typ} for name, typ in MAT_COLS]


def build_insert_sql(table, base_sql):
    """Fill `table` (made by mat_ddl) from the base SELECT, in read-key order."""
    cols = ', '.join(c for c, _ in MAT_COLS)
    return f"""INSERT INTO {_js_str(table)} ({cols})
SELECT {cols} FROM (
{_js_str(base_sql)}
) ORDER BY MONTH_ID, ST_CD, MAJ_CAT"""


STATE_DDL = f"""CREATE TABLE IF NOT EXISTS {T_STATE} (
  ID NUMBER PRIMARY KEY, STATUS VARCHAR, SIGNATURE VARCHAR, REFRESHED_AT TIMESTAMP_NTZ,
  REFRESHED_BY VARCHAR, DURATION_MS NUMBER, ROWS_MAT NUMBER, ERROR_MSG VARCHAR, STARTED_AT TIMESTAMP_NTZ
)"""


# ── Reading ───────────────────────────────────────────────────────────────

def _q(q, key):
    v = _get(q, key)
    return _js_str(v if _truthy(v) else '')


def parse_read(q, need_path=True):
    """Parse and validate the read parameters shared by /rxl-summary and /rxl-gaps.
    Returns {error} or {path, parent, level, months, search}.
      path    comma list of LEVELS keys, 1..8, no repeats
      parent  'KEY:value|KEY:value', each KEY one of the first levels of path, in order
      months  comma list of YYYYMM (1..24)"""
    path = [p for p in (_js_trim(s).upper() for s in _q(q, 'path').split(',')) if p]
    if need_path:
        if not path or len(path) > 8:
            return {'error': 'path must list 1 to 8 levels'}
        if len(set(path)) != len(path):
            return {'error': 'path repeats a level'}
        bad = next((p for p in path if p not in LEVELS), None)
        if bad is not None:
            return {'error': f"unknown level {bad}; allowed: {', '.join(LEVELS)}"}
    parent = []
    raw_parent = _js_trim(_q(q, 'parent'))
    if raw_parent:
        # Split only where a level key follows, so a value that itself holds '|' stays whole.
        for part in PARENT_SPLIT_RE.split(raw_parent):
            i = part.find(':')
            if i < 1:
                return {'error': f'bad parent item {part}'}
            key = _js_trim(part[:i]).upper()
            value = part[i + 1:]
            if key not in LEVELS:
                return {'error': f'unknown parent level {key}'}
            if _u16len(value) > 100:
                return {'error': 'parent value too long'}
            parent.append({'key': key, 'value': value})
    if need_path:
        if len(parent) >= len(path):
            return {'error': 'this row has no deeper level in the path'}
        for i, p in enumerate(parent):
            if p['key'] != path[i]:
                return {'error': f'parent must follow the path: expected {path[i]} at position {i + 1}'}
    months = [m for m in (_js_trim(s) for s in _q(q, 'months').split(',')) if m]
    if not months or len(months) > 24:
        return {'error': 'months must list 1 to 24 YYYYMM values'}
    if any(not is_month_id(m) for m in months):
        return {'error': 'months must be YYYYMM'}
    search = _u16slice(_js_trim(_q(q, 'q')), 0, 60)
    level = path[len(parent)] if need_path else None
    return {'path': path, 'parent': parent, 'level': level,
            'months': [int(_js_number(m)) for m in months], 'search': search}


def where_of(read):
    """WHERE clause + named binds for the month list, the parent filters and the search. Values
    are binds; identifiers come only from LEVELS."""
    parts = [f"MONTH_ID IN ({','.join(_js_num_str(_js_number(m)) for m in read['months'])})"]
    binds = {}
    for i, p in enumerate(read['parent']):
        parts.append(f"{LEVELS[p['key']]['col']} = @p{i}")
        binds[f'p{i}'] = p['value']
    search, level = read.get('search'), read.get('level')
    if _truthy(search) and _truthy(level):
        L = LEVELS[level]
        cols = [c for c in (L['col'], L.get('name')) if c]
        # Snowflake's ILIKE has no default escape character: without ESCAPE, '\_' matches nothing.
        parts.append('(' + ' OR '.join(f"{c} ILIKE @q ESCAPE '\\\\'" for c in cols) + ')')
        binds['q'] = '%' + re.sub(r'[\\%_]', lambda m: '\\' + m.group(0), search) + '%'
    return {'where': ' AND '.join(parts), 'binds': binds}


def _sum_list():
    return ', '.join(f'SUM({c}) AS {c}' for c in SUMS)


def build_level_sql(read):
    """Rows of the next level under one parent, per month."""
    L = LEVELS[read['level']]
    w = where_of(read)
    name_sel = f", MAX({L['name']}) AS NAME" if L.get('name') else ', NULL AS NAME'
    return {
        'sql': f"""SELECT {L['col']} AS K{name_sel}, MONTH_ID, {_sum_list()}
          FROM {T_MAT} WHERE {w['where']}
          GROUP BY {L['col']}, MONTH_ID""",
        'binds': w['binds'],
    }


def build_parent_sql(read):
    """The parent's own totals per month (the row the children add up to)."""
    w = where_of({**read, 'search': ''})
    return {
        'sql': f"SELECT MONTH_ID, {_sum_list()} FROM {T_MAT} WHERE {w['where']} GROUP BY MONTH_ID",
        'binds': w['binds'],
    }


def _n(v):
    return 0.0 if v is None or v is UNDEFINED or v == '' else _js_number(v)


# null = the source has no data here. It stays null through every measure that needs it, so a
# missing save never reads as 0.
def _val(v):
    return None if v is None or v is UNDEFINED or (isinstance(v, str) and v == '') else _js_number(v)


def _ratio(a, b):
    va, vb = _val(a), _val(b)
    return None if va is None or not _truthy(vb) else va / vb


def _growth(a, b):
    r = _ratio(a, b)
    return None if r is None else r - 1


def _minus(a, b):
    va, vb = _val(a), _val(b)
    return None if va is None or vb is None else va - vb


def _derive(s, parent, floor_safe):
    out = {}
    for c in SUMS:
        out[c.lower()] = _val(_get(s, c))
    g = lambda k: _get(s, k)  # noqa: E731
    out['plan_vs_ly'] = _growth(g('PLAN_V'), g('LY_V'))
    out['plan_q_vs_ly'] = _growth(g('PLAN_Q'), g('LY_Q'))
    out['plan_vs_bgt'] = _growth(g('PLAN_V'), g('BGT_V'))
    out['auto_vs_plan'] = _growth(g('AUTO_V'), g('PLAN_V'))
    out['sssg'] = _growth(g('OLD_PLAN_V'), g('OLD_LY_V'))
    out['bgt_sssg'] = _growth(g('OLD_BGT_V'), g('OLD_LY_V'))
    out['sssg_l3m'] = _growth(g('ACT_L3M_V'), g('ACT_L3M_LY_V'))
    out['sssg_l6m'] = _growth(g('ACT_L6M_V'), g('ACT_L6M_LY_V'))
    out['str_days'] = _ratio(g('DISP_Q'), g('SALE_PD_Q'))
    out['gp_psf'] = _ratio(g('REF_GM_PD_V'), g('REF_AREA'))
    out['planned_minus_auto'] = _minus(g('PLANNED_FIX'), g('AUTO_FIX'))
    auto_on = _n(g('AUTO_FIX')) > 0
    out['auto_vs_model'] = _growth(g('AUTO_FIX'), g('MODEL_FIX')) if auto_on else None
    out['auto_vs_bgt_fix'] = _growth(g('AUTO_FIX'), g('BGT_FIX')) if auto_on else None
    out['auto_vs_lysp'] = _growth(g('AUTO_FIX'), g('LYSP_FIX')) if auto_on else None

    def band(v):
        return v is not None and abs(v) > GAP_BAND

    out['gap_review'] = {
        'model': band(out['auto_vs_model']), 'bgt': band(out['auto_vs_bgt_fix']), 'lysp': band(out['auto_vs_lysp']),
    }
    if _truthy(floor_safe):
        # No space-plan save -> no balance, no installed count (not "installed 0").
        fb = _val(g('FLR_BAL_PLANNED'))
        installed = None if fb is None else fb + _n(g('FLR_PLANNED_FIX'))
        out['flr_bal_planned'] = fb
        out['flr_installed'] = installed
        out['flr_bal_auto'] = _minus(installed, g('AUTO_FIX'))
    else:
        out['flr_bal_planned'] = None
        out['flr_installed'] = None
        out['flr_bal_auto'] = None
    del out['flr_planned_fix']
    if parent is not None and parent is not UNDEFINED:
        out['fix_share'] = _ratio(g('AUTO_FIX'), _get(parent, 'AUTO_FIX'))
        out['sale_share'] = _ratio(g('PLAN_V'), _get(parent, 'PLAN_V'))
        out['share_gap_pts'] = (None if out['fix_share'] is None or out['sale_share'] is None
                                else (out['fix_share'] - out['sale_share']) * 100)
    else:
        out['fix_share'] = None
        out['sale_share'] = None
        out['share_gap_pts'] = None
    return out


def derive(s, parent, floor_safe):
    """Derived measures from one bucket of sums. `parent` = the parent's bucket for the same
    month (shares; None = no parent), `floor_safe` = floor balance may be shown."""
    return _out(_derive(s, parent, floor_safe))


def _range_total(month_rows):
    out = {}
    for c in FLOWS:
        vs = [v for v in (_val(_get(r, c)) for r in month_rows) if v is not None]
        tot = 0.0
        for v in vs:                       # left to right, as reduce(); not sum() (compensated in 3.12)
            tot += v
        out[c] = tot if vs else None
    for c in [*STOCKS, *TRENDS]:
        vs = [v for v in (_val(_get(r, c)) for r in month_rows) if v is not None]
        tot = 0.0
        for v in vs:
            tot += v
        out[c] = tot / len(vs) if vs else None
    return out


def range_total(month_rows):
    """Month buckets -> the range bucket: FLOWS add up, STOCKS and TRENDS are averaged over the
    months that have them (a trend is one fixed window repeated on every month, so this takes it
    once). A column no month has stays null. build_gap_sql applies the same rule in SQL."""
    return _out(_range_total(month_rows))


def floor_safe_up_to(path, depth_index):
    """True when every level from the root down to `level` keeps whole floors."""
    return all(LEVELS[k]['floorSafe'] for k in path[0:depth_index + 1])


def _month_key(v):
    return _js_num_str(_js_number(v))


def shape_level(read, child_rows, parent_rows):
    """Shape the response for one opened row: children rows with per-month and range-total
    derived measures, and the parent's totals. Month maps (`m`) are keyed by the month id as a
    string, in JS object key order."""
    depth = len(read['parent'])
    safe_child = floor_safe_up_to(read['path'], depth)
    safe_parent = True if depth == 0 else floor_safe_up_to(read['path'], depth - 1)
    p_by_month = {}
    for r in parent_rows:
        p_by_month[_month_key(_get(r, 'MONTH_ID'))] = r
    p_total = _range_total(parent_rows)

    by_key = {}
    for r in child_rows:
        kv = _get(r, 'K')
        k = 'NA' if kv is None or kv is UNDEFINED else _js_str(kv)
        if k not in by_key:
            nm = _get(r, 'NAME')
            by_key[k] = {'key': k, 'name': nm if _truthy(nm) else None, 'rows': []}
        by_key[k]['rows'].append(r)
    has_children = depth + 1 < len(read['path'])
    rows = []
    for g in by_key.values():
        m = {}
        for r in g['rows']:
            mid = _month_key(_get(r, 'MONTH_ID'))
            m[mid] = _derive(r, p_by_month.get(mid), safe_child)
        rows.append({
            'key': g['key'], 'name': g['name'], 'level': read['level'], 'has_children': has_children,
            'm': _js_key_order(m), 't': _derive(_range_total(g['rows']), p_total, safe_child),
        })

    def cmp(a, b):
        d = _n(b['t']['plan_v']) - _n(a['t']['plan_v'])
        if _truthy(d):
            return -1 if d < 0 else 1
        return _locale_compare(a['key'], b['key'])

    rows.sort(key=cmp_to_key(cmp))

    pm = {}
    for r in parent_rows:
        pm[_month_key(_get(r, 'MONTH_ID'))] = _derive(r, None, safe_parent)
    return _out({
        'level': read['level'],
        'level_label': LEVELS[read['level']]['label'],
        'path': read['path'],
        'parent': read['parent'],
        'months': read['months'],
        'range_rule': 'Over several months sales and counts add up; fixtures, display, floor balance and per-day '
                      'rates are the average of the months that have them. Trailing actuals (L3M / L6M) are one fixed '
                      'window, the same in every month, so they are taken once (that same average), never added.',
        'rows': rows,
        'parent_total': {'m': _js_key_order(pm), 't': _derive(p_total, None, safe_parent)},
    })


# ── Biggest gaps ─────────────────────────────────────────────────────────────
# One level, ranked by one gap, with the parent's filters. The ORDER BY and the returned GAP both
# come from this table, never from the request. `gap`, `pct`, `keep` and `order` read the range
# bucket per key (flows summed and stocks averaged over the months, as range_total). Window
# totals (display_ahead_of_sales) are taken over every key BEFORE `keep` drops any, so a share
# here is the same share /rxl-summary shows.
GAP_MEASURES = {
    'sales_short_of_budget': {
        'label': 'Sales plan short of budget (Rs)',
        'gap': 'PLAN_V - BGT_V', 'pct': 'PLAN_V / NULLIF(BGT_V, 0) - 1', 'order': 'GAP ASC',
        'keep': 'BGT_V > 0',
    },
    'display_ahead_of_sales': {
        'label': 'Display ahead of sales (fixture share - sale share, pts)',
        'gap': '(AUTO_FIX / NULLIF(SUM(AUTO_FIX) OVER (), 0) - PLAN_V / NULLIF(SUM(PLAN_V) OVER (), 0)) * 100',
        'pct': 'NULL', 'order': 'GAP DESC NULLS LAST', 'keep': 'AUTO_FIX > 0',
    },
    'auto_vs_model': {
        'label': 'Auto vs model fixtures',
        'gap': 'AUTO_FIX - MODEL_FIX', 'pct': 'AUTO_FIX / NULLIF(MODEL_FIX, 0) - 1',
        'order': 'ABS(GAP) DESC NULLS LAST', 'keep': 'AUTO_FIX > 0',
    },
    'auto_vs_budget_fix': {
        'label': 'Auto vs budget fixtures',
        'gap': 'AUTO_FIX - BGT_FIX', 'pct': 'AUTO_FIX / NULLIF(BGT_FIX, 0) - 1',
        'order': 'ABS(GAP) DESC NULLS LAST', 'keep': 'AUTO_FIX > 0',
    },
    'planned_vs_auto': {
        'label': 'Planned vs auto fixtures',
        'gap': 'PLANNED_FIX - AUTO_FIX', 'pct': 'PLANNED_FIX / NULLIF(AUTO_FIX, 0) - 1',
        'order': 'ABS(GAP) DESC NULLS LAST',
        # Both sides must exist: a store with no space-plan save is not "planned 0".
        'keep': 'PLANNED_FIX IS NOT NULL AND AUTO_FIX IS NOT NULL AND (PLANNED_FIX > 0 OR AUTO_FIX > 0)',
    },
    'str_out_of_band': {
        'label': f'Display cover outside {STR_LOW}-{STR_HIGH} days',
        'gap': 'DISP_Q / NULLIF(SALE_PD_Q, 0)', 'pct': 'NULL',
        'order': f'GREATEST(GAP - {STR_HIGH}, {STR_LOW} - GAP) DESC NULLS LAST',
        'keep': f'SALE_PD_Q > 0 AND (GAP > {STR_HIGH} OR GAP < {STR_LOW})',
    },
    'plan_vs_ly': {
        'label': 'Sales plan vs LY (Rs)',
        'gap': 'PLAN_V - LY_V', 'pct': 'PLAN_V / NULLIF(LY_V, 0) - 1', 'order': 'GAP ASC',
        'keep': 'LY_V > 0',
    },
    'floor_moved': {
        'label': 'Categories the space plan put on another floor than D-Monthly',
        'gap': 'N_FLR_MOVED', 'pct': 'N_FLR_MOVED / NULLIF(N_ROWS, 0)',
        'order': 'GAP DESC', 'keep': 'N_FLR_MOVED > 0',
    },
}

GAP_OUT = ['PLAN_V', 'BGT_V', 'LY_V', 'AUTO_FIX', 'MODEL_FIX', 'BGT_FIX', 'PLANNED_FIX', 'DISP_Q', 'SALE_PD_Q']


def build_gap_sql(q):
    level = _js_trim(_q(q, 'level')).upper()
    if level not in LEVELS:
        return {'error': f'unknown level {level}'}
    measure = _q(q, 'measure')
    # Own keys only: 'constructor' or '__proto__' must not pass as a measure.
    if measure not in GAP_MEASURES:
        return {'error': f"unknown measure; allowed: {', '.join(GAP_MEASURES)}"}
    G = GAP_MEASURES[measure]
    read = parse_read(q, need_path=False)
    if 'error' in read:
        return read
    if any(p['key'] == level for p in read['parent']):
        return {'error': 'level is already fixed by parent'}
    lf = _js_floor(_js_number(_get(q, 'limit')))
    limit = int(min(max(1.0, lf if _truthy(lf) else 20.0), 100.0))
    L = LEVELS[level]
    w = where_of({**read, 'level': level, 'search': ''})
    name_sel = f"MAX({L['name']})" if L.get('name') else 'NULL'
    flows = ', '.join(f'SUM({c}) AS {c}' for c in FLOWS)
    stocks = ', '.join(f'AVG({c}) AS {c}' for c in [*STOCKS, *TRENDS])
    return {
        'level': level, 'measure': measure, 'label': G['label'], 'limit': limit,
        'sql': f"""WITH m AS (
            SELECT {L['col']} AS K, {name_sel} AS NAME, MONTH_ID, {_sum_list()}
            FROM {T_MAT} WHERE {w['where']}
            GROUP BY {L['col']}, MONTH_ID
          ), r AS (
            SELECT K, MAX(NAME) AS NAME,
                   {flows},
                   {stocks}
            FROM m GROUP BY K
          ), g AS (
            SELECT r.*, {G['gap']} AS GAP, {G['pct']} AS PCT FROM r
          )
          SELECT K, NAME, GAP, PCT, {', '.join(GAP_OUT)}
          FROM g WHERE {G['keep']}
          ORDER BY {G['order']}, K
          LIMIT {limit}""",
        'binds': w['binds'],
    }


# Per-month provenance, read off the snapshot: which save of each module answered.
LINEAGE_SQL = f"""SELECT MONTH_ID,
    COUNT(*) AS ROWS_TOTAL, COUNT(DISTINCT ST_CD) AS STORES,
    MAX(SALE_SESSION_ID) AS SALE_SESSION_ID, MAX(SALE_SESSION_STATUS) AS SALE_SESSION_STATUS,
    COUNT(DISTINCT SALE_SESSION_ID) AS SALE_SESSIONS,
    MAX(AUTO_RUN_ID) AS AUTO_RUN_ID,
    COUNT(DISTINCT DM_SESSION_ID) AS DM_SESSIONS, MAX(DM_SAVED_AT) AS DM_SAVED_AT, MIN(DM_SAVED_AT) AS DM_SAVED_FROM,
    MAX(SP_SAVE_ID) AS SP_SAVE_ID, MAX(SP_STATUS) AS SP_STATUS,
    COUNT(DISTINCT ALC_RUN_ID) AS ALC_RUNS, MAX(ALC_RUN_ID) AS ALC_RUN_ID,
    SUM(IFF(PLAN_V IS NULL, 0, 1)) AS HAS_SALE, SUM(IFF(AUTO_FIX IS NULL, 0, 1)) AS HAS_DM,
    SUM(IFF(PLANNED_FIX IS NULL, 0, 1)) AS HAS_SP, SUM(IFF(GANDOLA_FIX IS NULL, 0, 1)) AS HAS_ALC,
    SUM(IFF(AUTO_V IS NULL, 0, 1)) AS HAS_AUTO,
    /* The trailing windows and what the build found in them, the same on every
       row: comparable stores per window (0 = the source had actual sale but no
       store passed, e.g. an LY month never loaded; see TR_NO_LY_MONTHS), and
       the window months with no actual or no LY at all. */
    TO_VARCHAR(MAX(TR_L3M_FROM), 'YYYY-MM-DD') AS TR_L3M_FROM, TO_VARCHAR(MAX(TR_L6M_FROM), 'YYYY-MM-DD') AS TR_L6M_FROM,
    TO_VARCHAR(MAX(TR_TO), 'YYYY-MM-DD') AS TR_TO, TO_VARCHAR(MAX(TR_ACT_TO), 'YYYY-MM-DD') AS TR_ACT_TO,
    MAX(TR_L3M_STORES) AS L3M_STORES, MAX(TR_L6M_STORES) AS L6M_STORES,
    MAX(TR_NO_ACT_MONTHS) AS TR_NO_ACT_MONTHS, MAX(TR_NO_LY_MONTHS) AS TR_NO_LY_MONTHS
  FROM {T_MAT} GROUP BY MONTH_ID ORDER BY MONTH_ID"""

# What changes the snapshot's inputs, cheap enough to check on every page load.
# SYSTEM$LAST_CHANGE_COMMIT_TIME is Snowflake's own last-DML token for a table (for a view, its
# tables'), so edits made IN PLACE count too (making a month live, a space-plan accept / reject /
# revert, a session review status). ALC keeps its high-water mark: parity runs write ALC_RUN /
# ALC_RESULT every few minutes and are not a plan. Left out on purpose: the store masters (a
# nightly sync rewrites them). The day ref table is not in the commit-time list either: the
# trailing windows are covered by the IST month (SIGNATURE_SQL) and TREND_SIG_SQL (the cut day of
# the last closed month by the build's own rule). TWO QUERIES, on purpose: SIGNATURE_SQL never
# touches the day ref table, so if that table cannot be read /rxl-months still answers ('-' in
# place of the trend part). SIGNATURE_SQL also returns Snowflake's own India date (IST_TODAY),
# which the refresh gives trend_windows.
SIGNATURE_SOURCES = [
    f'{GOLD}.VW_MONTH_PLAN_LIVE', f'{GOLD}.GLD_MONTH_PLAN_APPROVED', f'{OPS}.MONTH_PLAN_SAVE_LOG',
    f'{GOLD}.VW_AUTO_SALE_LIVE',
    'V2RETAIL.BRONZE.ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_MO', 'V2RETAIL.BRONZE.ST_MAJ_CAT_MONTH_WISE_DISP_BUDGET',
    f'{OPS}.SP_SAVE_LOG',
]
# Bump when the build's logic changes: it is part of the signature, so the page says "stale" and
# a refresh rebuilds with the new code instead of answering "nothing has changed".
BUILD_VERSION = '2026-10-01.2'
IST_TODAY = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE"
IST_MONTH = f"DATE_TRUNC('month', {IST_TODAY})"
_SIG_PARTS = " || '|' ||\n         ".join(
    f"COALESCE(TO_VARCHAR(SYSTEM$LAST_CHANGE_COMMIT_TIME('{t}')), '-')" for t in SIGNATURE_SOURCES)
SIGNATURE_SQL = f"""
  SELECT '{BUILD_VERSION}' || '|' || {_SIG_PARTS} || '|' ||
         COALESCE((SELECT TO_VARCHAR(MAX(COMPLETED_AT)) FROM {OPS}.ALC_RUN WHERE STATUS = 'DONE' AND NOT COALESCE(IS_PARITY_RUN, FALSE)), '-') || '|' ||
         TO_VARCHAR({IST_MONTH}, 'YYYYMM') AS SIG,
         TO_VARCHAR({IST_TODAY}, 'YYYY-MM-DD') AS IST_TODAY"""
# The cut day of the last closed month (IST), or '-' when it has none.
TREND_SIG_SQL = f"""WITH {cut_day_ctes(from_=f'DATEADD(month, -1, {IST_MONTH})', to=f'DATEADD(day, -1, {IST_MONTH})',
                                      days='sg_days', cap='sg_cap')}
SELECT COALESCE(TO_VARCHAR(ACT_TO, 'YYYY-MM-DD'), '-') AS TREND_SIG FROM sg_cap"""


def compose_signature(base, trend_sig):
    """SIG of SIGNATURE_SQL + TREND_SIG of TREND_SIG_SQL; '-' when the trend part could not be read.
    `base` None prints as JS null ('null'); pass UNDEFINED where JS would have had undefined
    (base?.SIG with no row) to get 'undefined'."""
    ts = '-' if trend_sig is None or trend_sig is UNDEFINED else _js_str(trend_sig)
    return f'{_js_str(base)}|{ts}'


# ── Measures ─────────────────────────────────────────────────────────────────
# The derived measures derive() returns, for the page's column picker. `unit`: pct (a growth or
# share, as a fraction), pts, days, rs_psf, fix (fixtures). `window` names the trailing window
# whose label /rxl-months adds. `range` is how a month range is read.
MEASURES = [
    {'key': 'plan_vs_ly', 'label': 'Plan vs LY', 'unit': 'pct', 'range': 'sum',
     'hint': 'Sale plan value / LY same-period sale - 1. All stores, new stores included.'},
    {'key': 'plan_q_vs_ly', 'label': 'Plan qty vs LY', 'unit': 'pct', 'range': 'sum',
     'hint': 'Sale plan quantity / LY same-period quantity - 1. All stores.'},
    {'key': 'plan_vs_bgt', 'label': 'Plan vs budget', 'unit': 'pct', 'range': 'sum',
     'hint': 'Sale plan value / budget - 1.'},
    {'key': 'auto_vs_plan', 'label': 'Auto vs plan', 'unit': 'pct', 'range': 'sum',
     'hint': 'Auto sale (live run) / sale plan - 1.'},
    {'key': 'sssg', 'label': 'SSSG plan', 'unit': 'pct', 'range': 'sum',
     'hint': 'Comparable stores only (STAT OLD for the month): plan / LY - 1.'},
    {'key': 'bgt_sssg', 'label': 'SSSG budget', 'unit': 'pct', 'range': 'sum',
     'hint': 'Comparable stores only (STAT OLD for the month): budget / LY - 1.'},
    {'key': 'sssg_l3m', 'label': 'SSSG L3M actual', 'unit': 'pct', 'range': 'once', 'window': 'l3m',
     'hint': 'Actual sale of stores that sold in every one of the last 3 closed months and in the same '
             'months last year, / the same stores\' LY same period - 1. The same in every month column.'},
    {'key': 'sssg_l6m', 'label': 'SSSG L6M actual', 'unit': 'pct', 'range': 'once', 'window': 'l6m',
     'hint': 'As L3M, over the last 6 closed months (a store must have sold in all six, both years).'},
    {'key': 'str_days', 'label': 'Display cover (days)', 'unit': 'days', 'range': 'avg',
     'hint': 'Display stock / sale per day (D-Monthly).'},
    {'key': 'gp_psf', 'label': 'GP PSF', 'unit': 'rs_psf', 'range': 'avg',
     'hint': 'LYSP GM per day / area (D-Monthly reference).'},
    {'key': 'planned_minus_auto', 'label': 'Planned - auto fixtures', 'unit': 'fix', 'range': 'avg',
     'hint': 'Space plan planned fixtures - D-Monthly auto fixtures.'},
    {'key': 'auto_vs_model', 'label': 'Auto vs model fixtures', 'unit': 'pct', 'range': 'avg',
     'hint': 'Auto fixtures / model fixtures - 1. Flagged past +/-30%.'},
    {'key': 'auto_vs_bgt_fix', 'label': 'Auto vs budget fixtures', 'unit': 'pct', 'range': 'avg',
     'hint': 'Auto fixtures / budget fixtures - 1. Flagged past +/-30%.'},
    {'key': 'auto_vs_lysp', 'label': 'Auto vs LYSP fixtures', 'unit': 'pct', 'range': 'avg',
     'hint': 'Auto fixtures / LY same-period fixtures - 1. Flagged past +/-30%.'},
    {'key': 'fix_share', 'label': 'Fixture share', 'unit': 'pct', 'range': 'avg',
     'hint': 'Share of the parent row\'s auto fixtures.'},
    {'key': 'sale_share', 'label': 'Sale share', 'unit': 'pct', 'range': 'sum',
     'hint': 'Share of the parent row\'s sale plan.'},
    {'key': 'share_gap_pts', 'label': 'Display ahead of sales (pts)', 'unit': 'pts', 'range': 'avg',
     'hint': 'Fixture share - sale share, in points.'},
    {'key': 'flr_bal_planned', 'label': 'Floor balance (planned)', 'unit': 'fix', 'range': 'avg',
     'hint': 'Installed - planned fixtures (space plan), whole floors only.'},
    {'key': 'flr_installed', 'label': 'Installed fixtures', 'unit': 'fix', 'range': 'avg',
     'hint': 'Floor balance + planned fixtures on the floor, whole floors only.'},
    {'key': 'flr_bal_auto', 'label': 'Floor balance (auto)', 'unit': 'fix', 'range': 'avg',
     'hint': 'Installed - auto fixtures, whole floors only.'},
]

# The space-plan save per month: latest ACCEPTED, else latest (PENDING), WITH FLOOR saves only,
# and only tables that carry the planned-fixture column.
SP_SAVES_SQL = f"""
  SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID, COALESCE(UPPER(TRIM(l.STATUS)), 'ACCEPTED') AS STATUS
  FROM (
    SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, STATUS,
           ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))
                              ORDER BY IFF(COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED', 0, 1),
                                       SAVED_AT DESC, ID DESC) AS RN
    FROM {OPS}.SP_SAVE_LOG
    WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
      AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') IN ('ACCEPTED', 'PENDING')
      AND COALESCE(TRY_PARSE_JSON(FILTER_JSON):with_floor::BOOLEAN, TRUE) = TRUE
  ) l
  JOIN V2RETAIL.INFORMATION_SCHEMA.COLUMNS c
    ON c.TABLE_SCHEMA = 'AKS_GOLD' AND c.TABLE_NAME = l.TABLE_NAME AND c.COLUMN_NAME = 'FINAL FIX WITH INC (PUR)'
  WHERE l.RN = 1
  ORDER BY l.PLAN_MONTH"""

# JS export name -> Python object, so a reader of the route port can match them.
JS_NAMES = {
    'GOLD': GOLD, 'MAT_NAME': MAT_NAME, 'T_MAT': T_MAT, 'T_STATE': T_STATE, 'T_DAY_REF': T_DAY_REF,
    'LEVELS': LEVELS, 'SUMS': SUMS, 'GAP_BAND': GAP_BAND, 'GAP_MEASURES': GAP_MEASURES, 'MAT_COLS': MAT_COLS,
    'STATE_DDL': STATE_DDL, 'MEASURES': MEASURES,
    'matDdl': mat_ddl, 'matColumns': mat_columns, 'buildInsertSql': build_insert_sql,
    'LINEAGE_SQL': LINEAGE_SQL, 'SIGNATURE_SQL': SIGNATURE_SQL, 'TREND_SIG_SQL': TREND_SIG_SQL,
    'composeSignature': compose_signature, 'SP_SAVES_SQL': SP_SAVES_SQL, 'ALC_RUNS_SQL': ALC_RUNS_SQL,
    'BUILD_VERSION': BUILD_VERSION,
    'planMonthToId': plan_month_to_id, 'isMonthId': is_month_id, 'spArmSql': sp_arm_sql,
    'buildBaseSql': build_base_sql, 'parseRead': parse_read, 'whereOf': where_of,
    'FLOWS': FLOWS, 'STOCKS': STOCKS, 'TRENDS': TRENDS,
    'trendWindows': trend_windows, 'trendLabel': trend_label, 'trendInfo': trend_info,
    'trendCtes': trend_ctes, 'cutDayCtes': cut_day_ctes, 'CUT_LOOKBACK': CUT_LOOKBACK,
    'CUT_COVERAGE': CUT_COVERAGE,
    'buildLevelSql': build_level_sql, 'buildParentSql': build_parent_sql, 'derive': derive,
    'rangeTotal': range_total, 'floorSafeUpTo': floor_safe_up_to, 'shapeLevel': shape_level,
    'buildGapSql': build_gap_sql,
}
