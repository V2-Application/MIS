"""
Shared helper functions — direct ports of planning-service JS helpers.
Do NOT change these without also updating the corresponding JS originals.
"""
import re


def safe(v, default=0):
    """Port of JS: const safe = (v, def=0) => isNaN(Number(v)) ? def : Number(v)"""
    try:
        if v is None:
            return default
        n = float(v)
        return default if (n != n) else n  # NaN check
    except (TypeError, ValueError):
        return default


def safe_div(num, denom, default=0.0):
    """
    Port of JS: const safeDiv = (num, denom, def=0) => (!denom || denom===0) ? def : (num||0)/denom
    Used by: space_plan, transfer_in_plan, purchase_plan
    NOTE: raw ratio (NOT ×100). sale_budget uses safe_pct instead.
    """
    if not denom or denom == 0:
        return default
    return (num or 0) / denom


def safe_pct(num, denom, default=0.0):
    """
    Port of sale_budget.py safe_div: (a / b) * 100
    Used by: sale_budget algorithm only.
    """
    if not denom or denom == 0:
        return default
    return ((num or 0) / denom) * 100


def san_str(s):
    """Port of JS: const sanStr = (s) => String(s||'').replace(/'/g, \"''\")"""
    return str(s or '').replace("'", "''")


def period_predicate(col, period, allow_null_fallback=True):
    """SQL predicate matching a National-Model period label written in EITHER style.

    The two masters that feed the National Model disagree on the label, and one
    `req.period` string filters both:

        SPACE_PLAN_NAT_MODEL   'OCT'      'DEC-JAN'      'JUL-SEP'     — no year
        SPACE_PLAN_MIN_MAX     'OCT-26'   'DEC-JAN-27'   'JUL-SEP-26'  — with year

    So exactly one of them could ever match, whichever style the caller passed. The
    period dropdown is populated from SPACE_PLAN_NAT_MODEL, so real runs passed 'OCT'
    and SPACE_PLAN_MIN_MAX returned ZERO rows — emptying min_max_map and zeroing
    GM_MIN/GM_MAX, GM_*_DIMAPUR, GM_LISTING, DIMAPUR_MODEL, NAT_NEW_MODEL and all four
    REV MIN/MAX-FIX columns on every row of every run.

    Matching on both styles fixes it WITHOUT a data migration or a re-import, and keeps
    the fiscal year on the MIN_MAX rows (FEB-JUN-27 and a future FEB-JUN-28 stay
    distinguishable — stripping the year would have collided them).

    A trailing '-<2 digits>' is the year suffix, so 'OCT' also matches 'OCT-26' and
    'OCT-26' also matches 'OCT'. Multi-month labels are safe: the suffix is anchored to
    the end, so 'DEC-JAN' -> 'DEC-JAN-27' only, never 'DEC-JAN' -> 'DEC'.

    allow_null_fallback: with no period, SPACE_PLAN_MIN_MAX legacy rows carry
    PERIOD = NULL. Callers pass a falsy period to mean "the base master", which is those
    NULL rows — NOT an unfiltered read. Unfiltered was the old behaviour and it is a bug:
    every DIV/SUB_DIV/MAJ_CAT/SSN key exists in all 7 periods, the read has no ORDER BY,
    and min_max_map assigns rather than merges — so an arbitrary period won each key and
    the result changed between runs on identical inputs.
    """
    import re
    p = ' '.join(str(period or '').split()).strip().upper()
    if not p:
        return f"{col} IS NULL" if allow_null_fallback else '1=1'
    variants = {p}
    base = re.sub(r'-\d{2}$', '', p)          # 'OCT-26'  -> 'OCT'
    if base != p:
        variants.add(base)
    else:                                      # 'OCT'     -> 'OCT-%'
        return (f"({col} = '{san_str(p)}' OR {col} LIKE '{san_str(p)}-__')")
    return '(' + ' OR '.join(f"{col} = '{san_str(v)}'" for v in sorted(variants)) + ')'


def period_order_by(col, period):
    """Deterministic tie-break for a two-style period match.

    A predicate that accepts both label styles can return two rows for one key, and the
    map builders assign rather than merge — so without an explicit order the winner is
    whatever order the storage engine happened to return. Rank the EXACT label last so
    it is written last and therefore wins; with no period, rank the NULL (legacy base
    master) rows last for the same reason.
    """
    p = ' '.join(str(period or '').split()).strip().upper()
    if not p:
        return f"CASE WHEN {col} IS NULL THEN 1 ELSE 0 END"
    return f"CASE WHEN {col} = '{san_str(p)}' THEN 1 ELSE 0 END"


_MONTH3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
           'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']


def layout_month_of(plan_month, plan_dt):
    """The month whose store-floor layout a run should read, as 'YYYY-MM-01'.

    Returns (month_date, source) — source names where it came from, for the log.

    THE MONTH BEING PLANNED, not the National Model period's first month. Those are two
    different questions: the period asks "what band constrains this window", the layout
    asks "where does this sub-division physically sit right now". Deriving the layout from
    the period is wrong whenever a period spans months, and the live
    SPACE_PLAN_MONTH_CONFIG proves it — the AUG-26 and SEP-26 setups BOTH carry
    PERIOD='JUL-SEP', so a period-derived layout would read July for all three, and July
    is not even inside the uploaded span.

    plan_month ('OCT-26') is preferred over plan_dt because it carries its own year
    explicitly: no fiscal-year inference, and it cannot be knocked a year out the way the
    source workbook's own mmm-yy headers were.

    Lives HERE rather than in either engine because both need it and a second copy is how
    the MSSQL and Snowflake space plans would answer the same question differently — which
    is exactly what happened while only one of them filtered the layout by month at all.
    """
    m = re.match(r'\s*([A-Za-z]{3})[^0-9A-Za-z]*(\d{2,4})\s*$', str(plan_month or ''))
    if m and m.group(1).upper() in _MONTH3:
        i = _MONTH3.index(m.group(1).upper()) + 1
        y = int(m.group(2))
        y = y + 2000 if y < 100 else y
        return f'{y:04d}-{i:02d}-01', f'plan_month {plan_month!r}'
    # plan_dt is the month's first day for every saved setup; truncate anyway.
    try:
        s = str(plan_dt)
        if len(s) >= 7 and s[4] == '-':
            return f'{s[:7]}-01', f'plan_dt {plan_dt}'
    except Exception:
        pass
    return None, None
