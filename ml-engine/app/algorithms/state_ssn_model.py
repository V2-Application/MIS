"""
STATE-SSN MODEL CONT% — the contribution engine.

Pure functions over ONE state's six season rows. No database, no FastAPI, no I/O:
`compute_state()` takes plain dicts and returns plain dicts, so the whole model is
unit-testable against the workbook without a connection. The importer
(routes/state_ssn_model_import.py) and the save/recompute routes
(routes/state_ssn_model.py) are the only callers.

Specification: docs/STATE_SSN_MODEL_SPEC.md section 3. Every formula below was
re-verified numerically against the 132 data rows of the 29-08-2026 workbook;
where the measurement disagreed with the spec that is called out in a comment and
the spec has been corrected in the same change.

── INPUTS (never derived) ──────────────────────────────────────────────────────
    NAT_DIV_MODEL            sheet col 17 — the per-state fix budget, 500.0
    STATE_SSN_AUTO_FIX       sheet col 18 — upstream national/division model output
    MANUAL_W_CONT_PCT        sheet col 20 — the planner's override
    BGT_AUTO_INT_FIX         sheet col 28 — budget-side auto fix

STATE_SSN_AUTO_FIX is NOT reconstructible from this workbook. It is not any of the
four reference blocks' REV-FIX or AUTO-FIX columns, and no linear blend reproduces
it — the best 4-way fit over the REV-FIX columns still leaves a 19.4-unit row error
out of 500, i.e. ~4% of a state's whole budget. It is flattened to values in this
extract by the upstream model. Import it; never fit it.

── OUTPUTS ─────────────────────────────────────────────────────────────────────
    STATE_SSN_AUTO_CONT_PCT       col 19
    RMN_STATE_SSN_CONT_PCT        col 21
    FINAL_REV_STATE_SSN_CONT_PCT  col 22
    STATE_SSN_FIX                 col 27   <- the model's answer
    BGT_AUTO_FINAL_FIX            col 29
    MANUAL_VS_AUTO_FIX            col 30
    MODEL_VS_AUTO_PCT             col 33
"""
from typing import Dict, List, Sequence

# The six seasons, in the order the workbook lists them. Same domain as
# db-scripts/19_fix_mtf_schemas.sql. Used only for a stable sort — the engine never
# assumes a particular season plays a particular role.
SSN_ORDER = ['A', 'OC', 'PW', 'S', 'SSNL', 'W']
_SSN_IX = {s: i for i, s in enumerate(SSN_ORDER)}

# Inputs the engine reads off each row, and the outputs it writes back.
INPUT_COLS = ['NAT_DIV_MODEL', 'STATE_SSN_AUTO_FIX', 'MANUAL_W_CONT_PCT', 'BGT_AUTO_INT_FIX']
OUTPUT_COLS = ['STATE_SSN_AUTO_CONT_PCT', 'RMN_STATE_SSN_CONT_PCT',
               'FINAL_REV_STATE_SSN_CONT_PCT', 'STATE_SSN_FIX',
               'BGT_AUTO_FINAL_FIX', 'MANUAL_VS_AUTO_FIX', 'MODEL_VS_AUTO_PCT']


def _f(v) -> float:
    """A cell as a float. None / '' / text / bool -> 0.0.

    Deliberately total rather than raising: the workbook leaves whole model columns
    blank in this extract (NEW (MIN), FINAL VETT) and carries the '0x17' Excel error
    sentinel in cols 35-38. A row that trips one of those must still compute, and the
    invariant checks in `validate_state` are what catch a genuinely broken row."""
    if v is None or isinstance(v, bool):
        return 0.0
    if isinstance(v, (int, float)):
        f = float(v)
        return 0.0 if (f != f or f in (float('inf'), float('-inf'))) else f   # NaN / Inf -> 0
    try:
        return float(str(v).replace(',', '').strip())
    except (TypeError, ValueError):
        return 0.0


def sort_rows(rows: Sequence[dict]) -> List[dict]:
    """One state's rows in workbook season order. Unknown seasons sort last, by name,
    so a seventh season appearing in a future file is carried rather than dropped."""
    return sorted(rows, key=lambda r: (_SSN_IX.get(str(r.get('SSN') or '').strip().upper(),
                                                   len(SSN_ORDER)),
                                       str(r.get('SSN') or '')))


def compute_state(rows: Sequence[dict]) -> List[dict]:
    """Run the model over ONE state's rows. Returns NEW dicts (inputs copied through,
    the seven derived columns written); the caller's dicts are not mutated.

    `rows` is normally the state's 6 season rows but the engine does not require 6 —
    it requires at least one row, and everything below is expressed over "the set S of
    this state's rows".
    """
    src = sort_rows(rows)
    if not src:
        return []
    out = [dict(r) for r in src]

    nat = [_f(r.get('NAT_DIV_MODEL')) for r in src]
    auto_fix = [_f(r.get('STATE_SSN_AUTO_FIX')) for r in src]
    override = [_f(r.get('MANUAL_W_CONT_PCT')) for r in src]
    bgt_int = [_f(r.get('BGT_AUTO_INT_FIX')) for r in src]

    # ── 1. STATE-SSN AUTO CONT%  (col 19) ────────────────────────────────────────
    # THE SPEC SAID col19 = col18 / col17 (i.e. AUTO_FIX / 500). MEASURED, THAT IS
    # WRONG. sum_S(col18) is NOT 500 for every state: on the 29-08-2026 file eight of
    # the 22 states come in at 498.999999 / 499.0 / 501.0 instead — HARYANA, JAMMU &
    # KASHMIR, MADHYA PRADESH, MAHARASTRA, PUNJAB, RAJASTHAN, UTTARAKHAND, W.B.
    # Dividing by 500 there reproduces the file's col 19 only to 1.2e-3 (worst row
    # JAMMU & KASHMIR / A) and makes sum_S(col19) = 0.998, breaking the spec's own
    # invariant 5.2. Dividing by sum_S(col18) reproduces every one of the 132 values
    # to 1.1e-16 and sums to exactly 1.0 on all 22 states.
    #
    # The two definitions differ by a constant factor per state, and that factor
    # CANCELS in step 4 (numerator and denominator are both AUTO_CONT_PCT), which is
    # why the five verified downstream columns reconcile under either reading and why
    # the error stayed invisible. It does NOT cancel in the stored col-19 column, so
    # the sum denominator is the correct one and is what is used here.
    tot_auto_fix = sum(auto_fix)
    if tot_auto_fix:
        auto_cont = [a / tot_auto_fix for a in auto_fix]
    else:
        # No auto fix at all for this state — every share is 0. Step 4 then falls back
        # to an equal split of RMN across the non-overridden rows (see below), which is
        # the only defensible answer and beats a ZeroDivisionError mid-import.
        auto_cont = [0.0] * len(src)

    # ── 2. Partition: overridden vs the rest ─────────────────────────────────────
    # KEYED ON "THE OVERRIDE IS NON-ZERO", NEVER ON SSN == 'W'. On this file the
    # overridden row is the W row in all 22 states and nowhere else (verified: the 22
    # non-zero values of col 20 are exactly the 22 W rows, 0.05..0.40). But the column
    # is a free-text planner input; the quarter someone overrides SSNL instead, an
    # SSN-keyed partition returns a silently wrong answer for that state with no error
    # anywhere. The spec's invariant 4 ("col20 non-zero only where SSN='W'") is
    # therefore asserted as a WARNING by the importer, not baked in here.
    ov_ix = [i for i, v in enumerate(override) if v != 0.0]
    free_ix = [i for i in range(len(src)) if i not in ov_ix]

    # ── 3. RMN STATE SSN CONT%  (col 21) ─────────────────────────────────────────
    # 1 - the override, held on EVERY row of the state (not just the overridden one).
    # With no override the whole 1.0 is free. With more than one overridden row — which
    # this file never shows — the remainder is 1 - the total overridden share, which
    # generalises the single-override case exactly.
    rmn = 1.0 - sum(override[i] for i in ov_ix)

    # ── 4. FINAL REV STATE SSN CONT%  (col 22) ───────────────────────────────────
    den = sum(auto_cont[i] for i in free_ix)
    final_cont = [0.0] * len(src)
    for i in ov_ix:
        final_cont[i] = override[i]
    for i in free_ix:
        if den:
            final_cont[i] = auto_cont[i] / den * rmn
        else:
            # Every non-overridden row has a zero auto share: split RMN evenly rather
            # than divide by zero. Never happens on this file; the importer's
            # sum(col22) == 1.0 check is what would surface it if it ever did.
            final_cont[i] = rmn / len(free_ix) if free_ix else 0.0

    # ── 5-8. the fix columns ─────────────────────────────────────────────────────
    tot_bgt_int = sum(bgt_int)
    for i, o in enumerate(out):
        o['STATE_SSN_AUTO_CONT_PCT'] = auto_cont[i]
        o['RMN_STATE_SSN_CONT_PCT'] = rmn
        o['FINAL_REV_STATE_SSN_CONT_PCT'] = final_cont[i]

        # 5. STATE SSN FIX (col 27) = the state's share of its own budget.
        state_ssn_fix = final_cont[i] * nat[i]
        o['STATE_SSN_FIX'] = state_ssn_fix

        # 6. BGT AUTO FINAL FIX (col 29) = BGT AUTO INT FIX renormalised onto the same
        #    500 budget, so that the two allocations are comparable row for row.
        bgt_final = (bgt_int[i] / tot_bgt_int * nat[i]) if tot_bgt_int else 0.0
        o['BGT_AUTO_FINAL_FIX'] = bgt_final

        # 7. MANUAL VS AUTO FIX (col 30) — how far the vetted model moved the budget.
        manual_vs_auto = state_ssn_fix - bgt_final
        o['MANUAL_VS_AUTO_FIX'] = manual_vs_auto

        # 8. MODEL VS AUTO % (col 33). THE DENOMINATOR IS THE **AUTO** FIX (col 29),
        #    not the model fix (col 27) — verified to 8.9e-16 on all 132 rows, and the
        #    two differ by up to 13x on rows where the override moved a lot. Guarded:
        #    a season with no budget-side fix at all would divide by zero, and 0 is the
        #    honest answer there (no auto baseline to be a percentage of).
        o['MODEL_VS_AUTO_PCT'] = (manual_vs_auto / bgt_final) if bgt_final else 0.0
    return out


def compute_all(rows: Sequence[dict]) -> List[dict]:
    """Run the model over many states at once. Groups by STATE, calls `compute_state`
    per group, and returns the rows ordered by (STATE, season). Each state is
    independent — its 500 budget is never shared — so this is exactly a per-state loop
    and nothing is normalised across states."""
    groups: Dict[str, List[dict]] = {}
    for r in rows:
        groups.setdefault(str(r.get('STATE') or '').strip(), []).append(r)
    out: List[dict] = []
    for st in sorted(groups):
        out.extend(compute_state(groups[st]))
    return out


# ── invariants (spec section 5) ─────────────────────────────────────────────────
# Reported as structured findings, never raised: the caller decides which severity
# fails a load. `level` is 'error' or 'warn'.

TOL_CONT = 1e-9      # contribution sums — spec 5.2
TOL_FIX = 1e-6       # fix sums — spec 5.3


def validate_state(state: str, rows: Sequence[dict], expect_rows: int = 6) -> List[dict]:
    """Check one state's computed rows against the spec's invariants.
    Returns a list of {level, code, state, message, ...} findings; empty means clean."""
    f: List[dict] = []

    def add(level, code, message, **kw):
        f.append(dict(level=level, code=code, state=state, message=message, **kw))

    # 5.1 — exactly 6 rows per state, one per (STATE, SSN).
    if len(rows) != expect_rows:
        add('error', 'ROW_COUNT',
            f'{state}: {len(rows)} row(s), expected {expect_rows} (one per season).',
            rows=len(rows))
    ssns = [str(r.get('SSN') or '').strip().upper() for r in rows]
    dup = sorted({s for s in ssns if ssns.count(s) > 1})
    if dup:
        add('error', 'DUP_SSN', f'{state}: season(s) {", ".join(dup)} appear more than once.',
            ssns=dup)

    # 5.2 — both contribution columns sum to 1.0 over the state.
    for col, label in (('STATE_SSN_AUTO_CONT_PCT', 'STATE-SSN AUTO CONT%'),
                       ('FINAL_REV_STATE_SSN_CONT_PCT', 'FINAL REV STATE SSN CONT%')):
        s = sum(_f(r.get(col)) for r in rows)
        if abs(s - 1.0) > TOL_CONT:
            add('error', 'CONT_SUM',
                f'{state}: {label} sums to {s!r}, expected 1.0.', column=label, total=s)

    # 5.3 — both fix columns sum to the state's budget.
    budget = _f(rows[0].get('NAT_DIV_MODEL')) if rows else 0.0
    for col, label in (('STATE_SSN_FIX', 'STATE SSN FIX'),
                       ('BGT_AUTO_FINAL_FIX', 'BGT AUTO FINAL FIX')):
        s = sum(_f(r.get(col)) for r in rows)
        if abs(s - budget) > TOL_FIX:
            add('error', 'FIX_SUM',
                f'{state}: {label} sums to {s!r}, expected {budget!r} (NAT-DIV MODEL).',
                column=label, total=s, expected=budget)

    # 5.4 — the override lands on W. A warning, NOT an error: the engine partitions on
    # "override is non-zero" precisely so that overriding another season is a supported
    # planner action. This finding exists to make that visible, not to block it.
    odd = sorted({str(r.get('SSN') or '').strip().upper() for r in rows
                  if _f(r.get('MANUAL_W_CONT_PCT')) != 0.0} - {'W'})
    if odd:
        add('warn', 'OVERRIDE_NOT_W',
            f'{state}: MANUAL W CONT% is non-zero on season(s) {", ".join(odd)}, not W. '
            'The model honours it; check it was intended.', ssns=odd)

    # 5.5 — RMN = 1 - the total override, and is the same on every row of the state.
    expect_rmn = 1.0 - sum(_f(r.get('MANUAL_W_CONT_PCT')) for r in rows)
    bad = [str(r.get('SSN')) for r in rows
           if abs(_f(r.get('RMN_STATE_SSN_CONT_PCT')) - expect_rmn) > TOL_CONT]
    if bad:
        add('error', 'RMN',
            f'{state}: RMN STATE SSN CONT% is not 1 - MANUAL W CONT% ({expect_rmn!r}) '
            f'on season(s) {", ".join(bad)}.', ssns=bad, expected=expect_rmn)

    # 5.6 — FINAL MODEL FIX CONT% missing the budget is NORMAL. Warn, never fail.
    # It is an absolute hand-vetted fix quantised to 1/16, deliberately un-normalised;
    # on the 29-08-2026 file the per-state totals run 469.3125 to 519.8125 and the
    # grand total is 11,010.625 against 11,000.
    fmf = sum(_f(r.get('FINAL_MODEL_FIX_CONT_PCT')) for r in rows)
    if budget and abs(fmf - budget) > TOL_FIX:
        add('warn', 'FINAL_MODEL_FIX_VARIANCE',
            f'{state}: FINAL MODEL FIX CONT% totals {round(fmf, 4)} against a budget of '
            f'{round(budget, 4)} ({fmf - budget:+.4f}). This column is an absolute vetted '
            'fix, not a percentage, and is intentionally not renormalised.',
            total=fmf, expected=budget, variance=fmf - budget)
    return f


def validate_all(rows: Sequence[dict], expect_rows: int = 6) -> List[dict]:
    """Every state's findings, plus the cross-state duplicate-key check."""
    groups: Dict[str, List[dict]] = {}
    for r in rows:
        groups.setdefault(str(r.get('STATE') or '').strip(), []).append(r)
    out: List[dict] = []
    for st in sorted(groups):
        out.extend(validate_state(st, groups[st], expect_rows=expect_rows))
    return out


def reconcile(computed: Sequence[dict], source: Sequence[dict], cols: Sequence[str] = (),
              tol: float = 1e-9) -> List[dict]:
    """Compare the engine's output against the workbook's own values, row for row.

    Returns one summary per column: {column, max_abs_diff, at_state, at_ssn, rows, ok}.
    This is what the importer reports so a mismatch is stated with its size and its
    location instead of being hidden by a widened tolerance. `computed` and `source`
    must be the same length and in the same order."""
    cols = list(cols) or list(OUTPUT_COLS)
    out = []
    for c in cols:
        worst, at = 0.0, (None, None)
        n = 0
        for a, b in zip(computed, source):
            if b.get(c) is None:
                continue
            n += 1
            d = abs(_f(a.get(c)) - _f(b.get(c)))
            if d > worst:
                worst, at = d, (a.get('STATE'), a.get('SSN'))
        out.append({'column': c, 'max_abs_diff': worst, 'at_state': at[0], 'at_ssn': at[1],
                    'rows': n, 'ok': worst <= tol})
    return out
