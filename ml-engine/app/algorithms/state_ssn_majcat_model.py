"""
STATE x SSN x MAJ_CAT contribution engine — the maj-cat plane of the STATE-SSN
model, from sheet '03-SSN-2 MODEL MAJ' of

    NATIONAL MAJ_CAT MODEL (SEP-2026) 30-08-2026.xlsx

Companion to `state_ssn_model.py`, which computes the STATE x SSN plane. That
module answers "how much of a state's 500 goes to each season"; this one answers
"how does one state-season's fix spread across its maj-cats".

Pure functions over plain dicts, no database, so the whole thing is testable
against the workbook alone. See docs/STATE_SSN_MODEL_SPEC.md section 7.

WHAT LINKS THE TWO PLANES
-------------------------
Sheet col 22 'STATE SSN MODEL' is the budget for a maj-cat row, and it is
constant within each (STATE, SSN) group. It equals STATE_SSN_FIX from the
STATE x SSN plane: of the 198 groups in the 30-08-2026 file, 132 match the
loaded STATE-SSN values to 5.0e-10, and the 66 that do not are exactly the
HW/LW/MW rows, which have no STATE-SSN counterpart and carry a zero budget.
So this engine reads the budget off the row (STATE_SSN_FIX) rather than
recomputing it — the STATE-SSN plane owns that number.

WHAT IS AN INPUT AND MUST NOT BE RE-DERIVED
-------------------------------------------
- `BGT_AUTO_INT_FIX` and `BGT_AUTO_INT_FIX_POOJA` (cols 28 / 37) — upstream.
- `BM_VETT` (col 30, 'B&M VETT SEP') — hand-entered by B&M.
- `FINAL_VETT` (col 32) — hand-vetted.
- `FINAL_MODEL_FIX` (col 35) — hand-vetted, quantised to 1/16. Every non-zero
  value in the file is a multiple of 0.0625, but `round(ALGO_1 * 16) / 16`
  reproduces only 17,279 of 20,394 rows, so it is NOT a rounding of ALGO-1.
  Import it. This is the same lesson as col 34 on the STATE-SSN sheet.
"""
from typing import Dict, List, Sequence, Tuple

# The nine seasons this sheet carries: the STATE-SSN model's six, plus the three
# winter sub-seasons. Order is for a stable sort only — no season plays a special
# role in any formula here.
SSN_ORDER = ['A', 'OC', 'PW', 'S', 'SSNL', 'W', 'HW', 'LW', 'MW']
_SSN_IX = {s: i for i, s in enumerate(SSN_ORDER)}

# The three winter sub-seasons have no STATE-SSN counterpart. In the 30-08-2026
# file all 22 x 3 = 66 of their groups carry a zero budget, which is why the
# per-state total over nine seasons is still exactly 500. They are NOT dropped:
# the file lists them, the planners see them, and a future file may fund them.
WINTER_SUB_SSN = frozenset({'HW', 'LW', 'MW'})

# FINAL MODEL FIX CONT% normalises within (STATE, REV_DIV).
#
# REV_DIV is the sheet's own rolled-up division and carries exactly four values:
# KIDS, LADIES, MENS, and GM — the last pooling all twelve general-merchandise
# divisions (CLN, FW, GM_W, HF, HH, LS, MA, SF, SSNL, ST, TA, TG). That is why
# SUM(FINAL_MODEL_FIX_CONT_PCT) per state is 4.0 and not 1.0.
#
# Measured, not assumed: grouping by (STATE, DIV) leaves 792 of 20,394 rows
# wrong, and by (STATE, SEG) leaves 17 of 34 groups inconsistent. (STATE, REV_DIV)
# reproduces all 20,394 rows to 0.0e+00.
#
# An earlier cut of this engine expressed the same partition as "SEG='APP' -> per
# DIV, else pooled per SEG". It produces a byte-identical grouping on this file —
# verified, the two partitions are set-equal — but it hardcodes the segment name
# to get there. REV_DIV is the mechanism the workbook actually uses, so it is
# what we read: a file that adds an apparel division, or splits GM in two, keeps
# working here and would have broken the SEG rule.
NORM_GROUP_COL = 'REV_DIV'

INPUT_COLS = ['STATE_SSN_FIX', 'BGT_AUTO_INT_FIX', 'BGT_AUTO_INT_FIX_POOJA',
              'BM_VETT', 'FINAL_VETT', 'FINAL_MODEL_FIX']
OUTPUT_COLS = ['BGT_AUTO_FINAL_FIX', 'BGT_AUTO_FINAL_FIX_POOJA', 'INT_FIX',
               'RMN_FIX', 'ALGO_1', 'FINAL_MODEL_FIX_CONT_PCT']


def _f(v) -> float:
    """A cell as a float. None, '', text and the sheet's 0x17 error sentinel all
    read as 0.0 — the same convention as state_ssn_model._f, so a row that has
    been through either engine behaves identically."""
    if v is None or isinstance(v, bool):
        return 0.0
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace(',', '')
    if not s or s.startswith('0x') or s.startswith('#'):
        return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


def _s(v) -> str:
    return ' '.join(str(v).split()).strip().upper() if v is not None else ''


def norm_group_key(row: dict) -> Tuple[str, str]:
    """The group FINAL MODEL FIX CONT% normalises within: (STATE, REV_DIV).

    Falls back to DIV if REV_DIV is blank. That fallback is a last resort, not a
    supported shape — it keeps a partly-filled row in a plausible group rather
    than collecting every blank into one bucket, and `validate_all` still checks
    each group sums to 1.0, so a file that leans on it fails loudly instead of
    quietly renormalising against the wrong denominator.
    """
    rev = _s(row.get(NORM_GROUP_COL)) or _s(row.get('DIV'))
    return (_s(row.get('STATE')), rev)


def sort_rows(rows: Sequence[dict]) -> List[dict]:
    return sorted(rows, key=lambda r: (_s(r.get('STATE')),
                                       _SSN_IX.get(_s(r.get('SSN')), 99),
                                       _s(r.get('DIV')),
                                       _s(r.get('MAJ_CAT'))))


def _renormalise(rows: Sequence[dict], src: str, dst: str, budget: float) -> None:
    """dst = src / sum(src) * budget, over `rows`.

    A zero divisor writes zeros rather than raising: a state-season whose whole
    auto-fix column is empty is a real shape in this file (every HW/LW/MW group,
    and any season a state does not stock), not an error. The invariant check
    catches it if the budget was non-zero, which would make it one.
    """
    total = sum(_f(r.get(src)) for r in rows)
    for r in rows:
        r[dst] = (_f(r.get(src)) / total * budget) if total else 0.0


def compute_group(rows: Sequence[dict]) -> List[dict]:
    """One (STATE, SSN) group — every maj-cat sharing a state-season budget.

    Verified against all 198 groups of the 30-08-2026 file:
      BGT_AUTO_FINAL_FIX       = BGT_AUTO_INT_FIX       / sum(..) * budget  2.1e-14
      BGT_AUTO_FINAL_FIX_POOJA = BGT_AUTO_INT_FIX_POOJA / sum(..) * budget  2.1e-14
      INT_FIX                  = FINAL_VETT                                 3.6e-15

    The two auto-fix pairs are the sheet's 'FOR NON POOJA' (cols 28/29) and
    'FOR POOJA' (cols 37/38) banners on row 13. They renormalise independently
    against the same budget, so each sums to the state's 500 on its own.
    """
    out = list(rows)
    budget = _f(out[0].get('STATE_SSN_FIX')) if out else 0.0
    _renormalise(out, 'BGT_AUTO_INT_FIX', 'BGT_AUTO_FINAL_FIX', budget)
    _renormalise(out, 'BGT_AUTO_INT_FIX_POOJA', 'BGT_AUTO_FINAL_FIX_POOJA', budget)
    for r in out:
        r['INT_FIX'] = _f(r.get('FINAL_VETT'))
    return out


def compute_state(rows: Sequence[dict]) -> List[dict]:
    """One state — all seasons, all maj-cats.

    RMN_FIX (col 31) is the state total of INT_FIX, repeated on every row of the
    state; verified to 3.4e-13, and constant within all 22 states.

    ALGO_1 (col 34) = BM_VETT + INT_FIX, forced to zero where the state-season
    carries no budget. Exact on all 20,394 rows. The zeroing is what the plain
    sum misses: HW/LW/MW rows do carry a hand-entered BM_VETT (ANDHRA PRADESH /
    IBW_B_SUIT holds 3.0) but no budget to spend it against, and the file leaves
    ALGO-1 at zero there. Without the guard those rows are wrong by the whole
    BM_VETT — up to 12 units.
    """
    out = list(rows)
    by_ssn: Dict[str, List[dict]] = {}
    for r in out:
        by_ssn.setdefault(_s(r.get('SSN')), []).append(r)
    for grp in by_ssn.values():
        compute_group(grp)

    rmn = sum(_f(r.get('INT_FIX')) for r in out)
    for r in out:
        r['RMN_FIX'] = rmn
        budget = _f(r.get('STATE_SSN_FIX'))
        r['ALGO_1'] = 0.0 if budget == 0 else _f(r.get('BM_VETT')) + _f(r.get('INT_FIX'))
    return out


def compute_all(rows: Sequence[dict]) -> List[dict]:
    """Every state. Returns the same dicts, mutated in place and sorted.

    FINAL_MODEL_FIX_CONT_PCT is done last and across states, because its
    normalisation group is not a subset of one state-season — it spans every
    season within a division (APP) or a segment (GM).
    """
    out = list(rows)
    by_state: Dict[str, List[dict]] = {}
    for r in out:
        by_state.setdefault(_s(r.get('STATE')), []).append(r)
    for grp in by_state.values():
        compute_state(grp)

    by_norm: Dict[Tuple[str, str], List[dict]] = {}
    for r in out:
        by_norm.setdefault(norm_group_key(r), []).append(r)
    for grp in by_norm.values():
        total = sum(_f(r.get('FINAL_MODEL_FIX')) for r in grp)
        for r in grp:
            r['FINAL_MODEL_FIX_CONT_PCT'] = (
                _f(r.get('FINAL_MODEL_FIX')) / total) if total else 0.0
    return sort_rows(out)


# ── invariants ──────────────────────────────────────────────────────────────────
# Structured findings, never raised — the caller decides what fails a load. Same
# contract as state_ssn_model.validate_all. `level` is 'error' or 'warn'.

TOL_CONT = 1e-9      # contribution sums
TOL_FIX = 1e-6       # fix sums
STATE_BUDGET = 500.0


def _finding(level, code, state, message, **extra):
    d = {'level': level, 'code': code, 'state': state, 'message': message}
    d.update(extra)
    return d


def validate_state(state: str, rows: Sequence[dict]) -> List[dict]:
    out: List[dict] = []

    # The budget totals 500 across the state's SEASONS, counted once each — not
    # once per maj-cat. Summing STATE_SSN_FIX over the rows gives ~174,896 for a
    # single state, which is why this de-duplicates by season first.
    by_ssn: Dict[str, float] = {}
    for r in rows:
        by_ssn.setdefault(_s(r.get('SSN')), _f(r.get('STATE_SSN_FIX')))
    budget_total = sum(by_ssn.values())
    if abs(budget_total - STATE_BUDGET) > TOL_FIX:
        out.append(_finding('error', 'budget_not_500', state,
                            f'Season budgets total {budget_total:.6f}, expected '
                            f'{STATE_BUDGET}. The maj-cat load does not agree with '
                            f'the STATE-SSN plane for this state.',
                            actual=budget_total))

    # A season whose budget is non-zero must have something to spend it on.
    for ssn, budget in by_ssn.items():
        if budget == 0:
            continue
        grp = [r for r in rows if _s(r.get('SSN')) == ssn]
        if sum(_f(r.get('BGT_AUTO_INT_FIX')) for r in grp) == 0:
            out.append(_finding('warn', 'auto_fix_empty', state,
                                f"Season {ssn} carries a budget of {budget:.4f} but "
                                f"every BGT AUTO INT FIX is zero, so the whole "
                                f"non-pooja allocation lands on nothing.", ssn=ssn))

    for col in ('BGT_AUTO_FINAL_FIX', 'BGT_AUTO_FINAL_FIX_POOJA'):
        tot = sum(_f(r.get(col)) for r in rows)
        # Only seasons that actually funded the column contribute.
        want = sum(b for s, b in by_ssn.items()
                   if sum(_f(r.get(col.replace('FINAL', 'INT')))
                          for r in rows if _s(r.get('SSN')) == s))
        if abs(tot - want) > TOL_FIX:
            out.append(_finding('error', 'auto_fix_sum', state,
                                f'{col} totals {tot:.6f}, expected {want:.6f}.',
                                actual=tot, expected=want))

    rmn = {round(_f(r.get('RMN_FIX')), 9) for r in rows}
    if len(rmn) > 1:
        out.append(_finding('error', 'rmn_not_constant', state,
                            f'RMN FIX is not constant within the state: {sorted(rmn)[:4]}'))
    return out


def validate_all(rows: Sequence[dict]) -> List[dict]:
    out: List[dict] = []
    by_state: Dict[str, List[dict]] = {}
    for r in rows:
        by_state.setdefault(_s(r.get('STATE')), []).append(r)
    for st in sorted(by_state):
        out.extend(validate_state(st, by_state[st]))

    # Each normalisation group sums to 1.0 — or to 0.0, which is a real state in
    # this file: 5 of the 22 states are not yet vetted and carry no FINAL MODEL
    # FIX at all. That is reported as a warning, because it is the planners'
    # progress and not a defect in the load.
    by_norm: Dict[Tuple[str, str], List[dict]] = {}
    for r in rows:
        by_norm.setdefault(norm_group_key(r), []).append(r)
    for key in sorted(by_norm):
        tot = sum(_f(r.get('FINAL_MODEL_FIX_CONT_PCT')) for r in by_norm[key])
        if abs(tot) < TOL_CONT:
            out.append(_finding('warn', 'model_fix_unvetted', key[0],
                                f'{key[1]} has no FINAL MODEL FIX yet — not vetted.',
                                group=key[1]))
        elif abs(tot - 1.0) > TOL_CONT:
            out.append(_finding('error', 'model_fix_cont_sum', key[0],
                                f'FINAL MODEL FIX CONT% over {key[1]} sums to '
                                f'{tot:.12f}, expected 1.0. The normalisation group '
                                f'is wrong for this segment.',
                                group=key[1], actual=tot))
    return out


def check_against_state_plane(maj_rows: Sequence[dict],
                              state_rows: Sequence[dict],
                              tol: float = 1e-6) -> List[dict]:
    """Every (STATE, SSN) budget on the maj-cat plane must equal STATE_SSN_FIX on
    the STATE x SSN plane. Disagreement means the two were loaded from different
    files, or from the same file at different times — the single most damaging
    thing that can go wrong here, and invisible in row counts.

    The winter sub-seasons are exempt: they have no STATE-SSN counterpart by
    design. They are reported only if they carry a non-zero budget, which no file
    has yet shown and which would mean the STATE-SSN plane needs to grow.
    """
    ref = {(_s(r.get('STATE')), _s(r.get('SSN'))): _f(r.get('STATE_SSN_FIX'))
           for r in state_rows}
    seen: Dict[Tuple[str, str], float] = {}
    for r in maj_rows:
        seen.setdefault((_s(r.get('STATE')), _s(r.get('SSN'))),
                        _f(r.get('STATE_SSN_FIX')))
    out: List[dict] = []
    for (st, ssn), budget in sorted(seen.items()):
        if (st, ssn) in ref:
            if abs(ref[(st, ssn)] - budget) > tol:
                out.append(_finding('error', 'budget_mismatch', st,
                                    f'{st} / {ssn}: maj-cat budget {budget:.10f} but the '
                                    f'STATE-SSN plane holds {ref[(st, ssn)]:.10f}.',
                                    ssn=ssn, actual=budget, expected=ref[(st, ssn)]))
        elif ssn in WINTER_SUB_SSN:
            if budget != 0:
                out.append(_finding('error', 'winter_sub_funded', st,
                                    f'{st} / {ssn} carries a budget of {budget:.10f} but '
                                    f'has no STATE-SSN row to source it from. The '
                                    f'STATE-SSN plane must carry {ssn} before this loads.',
                                    ssn=ssn, actual=budget))
        else:
            out.append(_finding('error', 'ssn_not_in_state_plane', st,
                                f'{st} / {ssn} has no row on the STATE-SSN plane.',
                                ssn=ssn))
    return out
