"""
plan_formulas.py — Exact port of planning-service/src/helpers/planFormulas.js

Single source of truth for monthly sale-plan formula helpers used by
month-plan-export and month-plan-save routes.
Zero algorithm changes — same formulas, same variable names.
"""
import math


def rev_qty1_excel(q, v, gm):
    """SALE REVIEW TEMPLATE REV LYSP / LYSM QTY-1, cell for cell:
        =MAX(IF(IFERROR(GM/V,0)>=30%, Q, Q*MAX(30%, IFERROR(V/((V-GM)/(1-30%)),0))), 0)
    Differs from rev_lysp_qty_for_row in two places: the whole result is floored
    at 0 (a return row with GM% >= 30% gives 0, not its negative qty), and V = 0
    is not short-circuited — it falls to the < 30% branch, i.e. Q x 30%."""
    q, v, gm = float(q or 0), float(v or 0), float(gm or 0)
    ratio = gm / v if v else 0.0
    if ratio >= 0.30:
        res = q
    else:
        den = (v - gm) / 0.70
        adj = v / den if den else 0.0
        res = q * max(0.30, adj)
    return max(res, 0.0)


def rev_qty2_excel(q1, v, asp, cat_v, cat_q1):
    """SALE REVIEW TEMPLATE REV LYSP / LYSM QTY-2, cell for cell:
        =IF(AND(Q1>0, V>0),
            IFERROR(V / IFERROR((IFERROR(SUMIFS(V,cat,month)/SUMIFS(Q1,cat,month),0) + ASP)/2, 0), 0),
            Q1)"""
    q1, v = float(q1 or 0), float(v or 0)
    if not (q1 > 0 and v > 0):
        return q1
    ly_asp = (float(cat_v or 0) / float(cat_q1)) if cat_q1 else 0.0
    den = (ly_asp + float(asp or 0)) / 2
    return v / den if den else 0.0


def rev_lysp_qty_for_row(r):
    """Port of revLyspQtyForRow — standalone, needed to build mCatRevLyspQ before createPlanHelpers."""
    lysp_v  = r.get('LYSP_SALE_V') or 0
    lysp_gm = r.get('LYSP_GM_VAL') or 0
    lysp_q  = r.get('LYSP_SALE_Q') or 0
    if lysp_v == 0:
        return 0
    gm_pct = lysp_gm / lysp_v
    if gm_pct >= 0.30:
        return lysp_q
    adj = lysp_v * 0.70 / (lysp_v - lysp_gm)
    return max(lysp_q * max(0.30, adj), 0)


# Sale Growth % Cap, per segment (AKS monthly only). The GM grid travels INSIDE
# the cap map under this string key — the real keys are int years, so it cannot
# collide, and the shared lookups need no new parameters. A map without it (every
# SQL Server request) resolves exactly as before: APP and GM share one cap.
GM_CAP_KEY = '_GM'


def seg_pct(yms_map, fallback, yr, fy_ord, ssn, seg):
    """A Month x Season % for one row, APP / GM aware — Sale Growth % Cap and,
    on AKS, Min LYSP %, Base 1-4 % and Min RXL GR % (each map may carry a GM
    grid under GM_CAP_KEY; see aks_month_plan_algo.attach_gm).
         APP (and any other segment) -> the Month x Season grid, else its Default.
         GM -> the GM cell; blank -> the GM Default; GM Default blank -> the APP
               value for that same cell, so an untouched GM grid changes nothing.
    A map without the GM key (every SQL Server one) resolves exactly as the
    plain .get(yr).get(ord).get(ssn, fallback) chain it replaced.
    """
    app = yms_map.get(yr, {}).get(fy_ord, {}).get(ssn, fallback)
    gm = yms_map.get(GM_CAP_KEY)
    if not gm or str(seg or '').upper() != 'GM':
        return app
    v = gm['by_ym'].get(yr, {}).get(fy_ord, {}).get(ssn)
    if v is not None:
        return v
    return gm['default'] if gm['default'] is not None else app


def seg_cap_pct(cap_yms_map, cap_fallback, yr, fy_ord, ssn, seg):
    """Sale Growth % Cap for one row — seg_pct on the cap map (kept by name)."""
    return seg_pct(cap_yms_map, cap_fallback, yr, fy_ord, ssn, seg)


OLD1_MIN_LYSP_PCT = 80


def stat_min_lysp_pct(r, ms_pct):
    """Monthly Min LYSP % by STAT (operator rule, 2026-09-26):
         STAT = 'OLD'   -> the Month x Season grid %  (ms_pct)
         STAT = 'OLD-1' -> flat 80 %, but 0 when the grid % is 0 (a 0% cell
                           switches the floor off for every store)
         anything else  -> 0  (NEW: no usable LYSP month, so no LYSP floor)
    Feeds the Min LYSP Qty / Val columns AND every place that floor is applied
    (Plan Qty, BGT Sale Avg Qty, WO STR Final V), so the column always equals
    the floor that was used. Monthly only — weekly keeps its flat %.
    """
    stat = r.get('stat')
    if stat == 'OLD':
        return ms_pct
    if stat == 'OLD-1':
        return 0 if ms_pct is not None and ms_pct == 0 else OLD1_MIN_LYSP_PCT
    return 0


_ALL_FLAGS_ON ={'b1': True, 'b2': True, 'b3': True, 'b4': True, 'min_rxl': True, 'min_lysp': True}


def create_plan_helpers(rg_map, cat_lysp_v, cat_rev_lysp_q,
                        b1e, b2e, b3e, b4e,
                        lysp_pct_fn, rg_key_fn, cat_key_fn,
                        cap_pct_fn=None, base_pct_fn=None, ref_flags_fn=None,
                        min_rxl_pct_fn=None, rows=None):
    """
    Port of createPlanHelpers — returns dict of per-row formula helpers.

    rg_map         : ref-group avg map, keyed by rg_key_fn(r)
    cat_lysp_v     : SUM(LYSP_SALE_V) keyed by cat_key_fn(r)
    cat_rev_lysp_q : SUM(rev_lysp_qty_for_row) keyed by cat_key_fn(r)
    b1e..b4e       : base-period entry arrays
    lysp_pct_fn(r) : callable r -> float, returns per-row min LYSP % (e.g. lambda r: 80)
                     Use per-row lookup for monthly plans; lambda r: flat_val for weekly.
    rg_key_fn(r)   : lambda returning rgMap lookup key
      export route (per-month loop):   lambda r: f"{r['REF_GRP_NEW']}|{r['MAJ_CAT']}"
      save route  (all rows at once):  lambda r: f"{r['FY_MONTH']}|{r['REF_GRP_NEW']}|{r['MAJ_CAT']}"
    cat_key_fn(r)  : lambda returning catLyspV/Q lookup key
      export route: lambda r: r['MAJ_CAT']
      save route:   lambda r: f"{r['FY_MONTH']}|{r['MAJ_CAT']}"
    cap_pct_fn(r)  : callable r -> float, per-row Sale-Q cap % (Year × FY_Month × Season).
                     None → flat 200 (preserves the legacy hardcoded 200% growth cap).
    base_pct_fn(r, b_idx) : callable -> float, per-(row, base) season multiplier %.
                     None → flat 100 (×1.0, no change). Monthly only; weekly passes neither.
    ref_flags_fn(r) : callable -> dict {'b1','b2','b3','b4','min_rxl','min_lysp': bool},
                     Month Ref Config per-(plan-month) gating. None → all terms active.
    min_rxl_pct_fn(r) : callable -> float, per-row Min RXL GR% season multiplier %
                     (ref_pct.MIN_RXL_GR). None → flat 100 (×1.0, no change).
    rows           : every row of the plan month(s). Only read when ref_flags_fn
                     carries .subdiv_blend (AKS) — feeds the sub-division x season
                     growth that the AH Internal GR blend needs.
    """
    if cap_pct_fn is None:
        cap_pct_fn = lambda r: 200            # preserve hardcoded 200% cap
    if base_pct_fn is None:
        base_pct_fn = lambda r, b_idx: 100    # preserve ×1.0
    if ref_flags_fn is None:
        ref_flags_fn = lambda r: _ALL_FLAGS_ON  # Month Ref Config gating off → all terms active
    if min_rxl_pct_fn is None:
        min_rxl_pct_fn = lambda r: 100        # preserve ×1.0 on the Min RXL GR floor

    # AKS: MIN RXL GR% QTY, Min LYSP, Bx Sale-Q and Plan Qty never go below 0
    # (a negative LYSP from returns would otherwise flow through as a negative
    # plan). Flag rides on ref_flags_fn as .nonneg, like .zero_plan; absent -> as before.
    _pos = (lambda v: max(v, 0)) if getattr(ref_flags_fn, 'nonneg', False) else (lambda v: v)
    # AKS LISTING (SALE REVIEW TEMPLATE col AO): 1 = APP, or GM with DISP-QTY > 0;
    # else 0. MIN RXL GR% QTY, Min LYSP, Bx Sale-Q and so Plan Qty are x LISTING.
    _listing = getattr(ref_flags_fn, 'listing', None) or (lambda r: 1)
    # AKS Internal GR (SALE REVIEW TEMPLATE col AH): APP rows blend the store x
    # category growth (AB) with the store x sub-division x season growth (AG).
    # Flag rides on ref_flags_fn as .subdiv_blend; absent -> Internal GR as before.
    _blend = bool(getattr(ref_flags_fn, 'subdiv_blend', False)) and rows is not None
    # AKS monthly MIN RXL GR% QTY: the Min RXL GR% season % replaces the fixed 50%
    # share of RXL growth (flag .rxl_share); absent -> 50% x season multiplier, as before.
    _rxl_share = bool(getattr(ref_flags_fn, 'rxl_share', False))
    # AKS: REV LYSP QTY-1 / QTY-2 exactly as the SALE REVIEW TEMPLATE writes them
    # (flag .excel_rev). The category LY ASP is then rebuilt here from `rows`,
    # per (FY_MONTH, MAJ_CAT) — the sheet's SUMIFS(category, Month-Year) — so the
    # caller's maps (built with the old QTY-1) are not used. Absent -> as before.
    _excel_rev = bool(getattr(ref_flags_fn, 'excel_rev', False)) and rows is not None
    if _excel_rev:
        _xkey = lambda r: (r.get('FY_MONTH'), r.get('MAJ_CAT'))
        _x_q1 = lambda r: rev_qty1_excel(r.get('LYSP_SALE_Q'), r.get('LYSP_SALE_V'), r.get('LYSP_GM_VAL'))
        _x_cat_v, _x_cat_q = {}, {}
        for _r in rows:
            _k = _xkey(_r)
            _x_cat_v[_k] = _x_cat_v.get(_k, 0.0) + float(_r.get('LYSP_SALE_V') or 0)
            _x_cat_q[_k] = _x_cat_q.get(_k, 0.0) + _x_q1(_r)

    # ── SALE REVIEW TEMPLATE growth columns (AKS only: _blend) ────────────────
    # Growth terms (ratio - 1), each capped by the Sale Growth % Cap grid:
    #   cap = grid % (month x season x segment) as growth: 400 -> +400%, -100 -> -100%
    #   Z  = MIN(cap, LYSP / Bn LYSP - 1 when both > 0, else -100%)
    #   AA = MIN(cap, AVG(peer LYSP > 0) / AVG(peer Bn LYSP > 0) - 1, else 0)
    #   AB = OLD store -> Z, else AA
    #   AC = SUM(Bn LYSP VAL), AD = SUM(LYSP_SALE_V)      store x sub-div x season
    #        (template: SUMIFS of cols S and AL; shown in lakh, ratios unaffected)
    #   AE = MIN(cap, AD / AC - 1, else 0)
    #   AF = MIN(cap, AVG(peer rows' AD > 0) / AVG(peer rows' AC > 0) - 1, else 0)
    #   AG = OLD store -> AE, else AF
    # peers = rows of OLD stores whose REF_GRP_OLD = this row's REF_GRP_NEW, same
    # month (+ category for AA, + sub-div x season for AF) — the template's
    # AVERAGEIFS. planning-service fillMonthPlanGrowth stores the same values.
    def _sd_key(r, grp):
        return (r.get('FY_MONTH'), grp,
                r.get('sub_div') or r.get('SUB_DIV'), r.get('ssn') or r.get('SSN'))

    def _valid_ref(v):
        return str(v if v is not None else '').strip() not in ('', '0')

    def _num(v):
        return None if v is None else float(v)

    def _is_old(r):
        return r.get('store_status') == 'OLD'

    # sd_own  : own sums, index 1..4 = Bn lysp (AC), 5..8 = LYSP_SALE_V (AD,
    #           same for every base; slot 0 unused)
    # cat_peer: (FY_MONTH, REF_GRP_OLD, MAJ_CAT) -> {i: (sum, n)} of positives,
    #           i = 0 LYSP_SALE_V, 1..4 Bn_LYSP_VAL
    # sd_peer : _sd_key with REF_GRP_OLD -> {i: (sum, n)} of positive peer AC / AD
    sd_own, sd_peer, cat_peer = {}, {}, {}

    def _avg_add(m, k, i, v):
        if v is not None and v > 0:
            acc = m.setdefault(k, {})
            s, n = acc.get(i, (0.0, 0))
            acc[i] = (s + v, n + 1)

    def _avg(m, k, i):
        s, n = (m.get(k) or {}).get(i, (0.0, 0))
        return s / n if n else None

    if _blend:
        for r in rows:
            acc = sd_own.setdefault(_sd_key(r, r.get('ST_CD')), [None] * 9)
            lysp = _num(r.get('LYSP_SALE_V'))
            vals = ([None] + [_num(r.get(f'b{n}_lysp_val')) for n in (1, 2, 3, 4)]
                           + [lysp] * 4)
            for i, v in enumerate(vals):
                if v is not None:
                    acc[i] = (acc[i] or 0.0) + v
        for r in rows:
            if not (_is_old(r) and _valid_ref(r.get('REF_GRP_OLD'))):
                continue
            ck = (r.get('FY_MONTH'), r.get('REF_GRP_OLD'), r.get('MAJ_CAT'))
            _avg_add(cat_peer, ck, 0, _num(r.get('LYSP_SALE_V')))
            own = sd_own[_sd_key(r, r.get('ST_CD'))]
            sk = _sd_key(r, r.get('REF_GRP_OLD'))
            for n in (1, 2, 3, 4):
                _avg_add(cat_peer, ck, n, _num(r.get(f'b{n}_lysp_val')))
                _avg_add(sd_peer, sk, n, own[n])          # peer row's AC
                _avg_add(sd_peer, sk, 4 + n, own[4 + n])  # peer row's AD

    def _cap_gr(r):
        c = cap_pct_fn(r)                     # 0 is a valid cap — don't use `or`
        return (200 if c is None else c) / 100

    def z_gr(r, b_idx):
        lysp, bl = _num(r.get('LYSP_SALE_V')), _num(r.get(f'b{b_idx}_lysp_val'))
        g = (lysp / bl - 1) if (lysp is not None and bl is not None and lysp > 0 and bl > 0) else -1
        return min(_cap_gr(r), g)

    def aa_gr(r, b_idx):
        ck = (r.get('FY_MONTH'), r.get('REF_GRP_NEW'), r.get('MAJ_CAT'))
        pl, pb = _avg(cat_peer, ck, 0), _avg(cat_peer, ck, b_idx)
        return min(_cap_gr(r), (pl / pb - 1) if (pl is not None and pb) else 0)

    def ae_gr(r, b_idx):
        own = sd_own.get(_sd_key(r, r.get('ST_CD'))) or [None] * 9
        ac, ad = own[b_idx], own[4 + b_idx]
        return min(_cap_gr(r), ((ad or 0) / ac - 1) if ac else 0)

    def af_gr(r, b_idx):
        sk = _sd_key(r, r.get('REF_GRP_NEW'))
        sc, sd = _avg(sd_peer, sk, b_idx), _avg(sd_peer, sk, 4 + b_idx)
        return min(_cap_gr(r), (sd / sc - 1) if (sd is not None and sc) else 0)

    # ── Pure stateless ────────────────────────────────────────────────────────

    def internal_gr_calc(lysp_val, b_lysp_val):
        return (lysp_val / b_lysp_val) if b_lysp_val and b_lysp_val != 0 else 1

    def gr_qty_for_row(r, b_idx):
        b_lysp_qty = r.get(f'b{b_idx}_lysp_qty')
        b_act_qty  = r.get(f'b{b_idx}_act_qty')
        return ((b_act_qty or 0) / b_lysp_qty - 1) if b_lysp_qty and b_lysp_qty != 0 else 0

    def gr_val_display_for_row(r, b_idx):
        b_act_val  = r.get(f'b{b_idx}_act_val')
        b_lysp_val = r.get(f'b{b_idx}_lysp_val')
        return ((b_act_val or 0) / b_lysp_val - 1) if b_lysp_val and b_lysp_val != 0 else 0

    def st_majcat_gr_for_row(r, b_idx):
        """Store x category growth as a ratio (template AB = this - 1)."""
        if _blend:
            return 1 + (z_gr(r, b_idx) if _is_old(r) else aa_gr(r, b_idx))
        if r.get('store_status') == 'NEW':
            a = rg_map.get(rg_key_fn(r)) or {}
            b_lysp_avg = a.get(f'b{b_idx}_lysp')
            lysp       = a.get('lysp')
            return (lysp / b_lysp_avg) if (b_lysp_avg and lysp is not None) else 1
        return internal_gr_calc(r.get('LYSP_SALE_V') or 0, r.get(f'b{b_idx}_lysp_val'))

    def subdiv_gr_for_row(r, b_idx):
        """Store x sub-division x season growth as a ratio (template AG = this - 1).
        AKS only; 1 elsewhere."""
        if not _blend:
            return 1
        return 1 + (ae_gr(r, b_idx) if _is_old(r) else af_gr(r, b_idx))

    def internal_gr_for_row(r, b_idx):
        ab_ratio = st_majcat_gr_for_row(r, b_idx)
        if not _blend or str(r.get('seg') or r.get('SEG') or '').strip().upper() != 'APP':
            return ab_ratio
        # Template AH, in growth terms (ratio - 1). Rounded so 0.8 - 1 compares as -20%.
        ab = round(ab_ratio - 1, 12)
        ag = round(subdiv_gr_for_row(r, b_idx) - 1, 12)
        if not (ab > 0 or ag > -0.05):
            return ab_ratio
        hi1  = max(1000 if ab >= ag else ag - 0.30, ag + 0.35)
        mult = 0.5 if ab <= -0.20 else (0 if ab <= 0 else 1)
        hi2  = max(1000 if ab >= ag else ag + 0.30, ag - 0.20)
        return 1 + max(min(ab, hi1), min(ab * mult, hi2))

    # ── Map-dependent helpers ─────────────────────────────────────────────────

    def rev_lysp_qty2_for_row(r):
        if _excel_rev:
            k = _xkey(r)
            return rev_qty2_excel(_x_q1(r), r.get('LYSP_SALE_V'), r.get('asp'),
                                  _x_cat_v.get(k), _x_cat_q.get(k))
        lysp_v  = r.get('LYSP_SALE_V') or 0
        cat_v   = cat_lysp_v.get(cat_key_fn(r)) or 0
        cat_q   = cat_rev_lysp_q.get(cat_key_fn(r)) or 0
        lysp_asp = cat_v / cat_q if cat_q > 0 else 0
        if lysp_asp <= 0:
            return rev_lysp_qty_for_row(r)
        avg_asp = ((r.get('asp') or 0) + lysp_asp) / 2
        if avg_asp <= 0:
            return rev_lysp_qty_for_row(r)
        res = lysp_v / avg_asp
        return res if math.isfinite(res) else rev_lysp_qty_for_row(r)

    def min_rxl_gr_qty_for_row(r):
        # Applies only to stores operational before the LYSP period (STAT='OLD'); else 0.
        if r.get('stat') != 'OLD':
            return 0
        rev_lysp = rev_lysp_qty2_for_row(r)
        lysp_rxl = r.get('lysp_rxl_value') or 0
        rxl_gr   = ((r.get('rxl_value') or 0) / lysp_rxl - 1) if lysp_rxl > 0 else 0
        pct      = min_rxl_pct_fn(r)                    # Min RXL GR% season % (ref_pct.MIN_RXL_GR)
        if _rxl_share:
            # AKS monthly: the season % IS the share of RXL growth taken (was a
            # hard-coded 50%); no outer multiplier. Blank -> 50 = the old result.
            # 0 -> the floor is 0: a 0% season switches the term off for that cell.
            if pct is not None and pct == 0:
                return 0
            share = (pct if pct is not None else 50) / 100
            return _pos(max(rev_lysp * (1 + rxl_gr * share), 0)) * _listing(r)
        pct      = pct if pct is not None else 100      # 0 is a valid multiplier — don't use `or`
        return _pos(max(rev_lysp * (rxl_gr * 0.5 + 1), 0) * (pct / 100)) * _listing(r)   # RXL-growth floor × season % × LISTING

    def rev_bx_act_qty_for_row(r, b_idx):
        act_val = r.get(f'b{b_idx}_act_val') or 0
        act_gm  = r.get(f'b{b_idx}_act_gm')  or 0
        act_qty = r.get(f'b{b_idx}_act_qty') or 0
        gm_pct  = act_gm / act_val if act_val > 0 else 0
        if gm_pct >= 0.30:
            return max(act_qty, 0)
        denom = (act_val - act_gm) / 0.70
        adj   = act_val / denom if denom != 0 else 0
        return max(act_qty * max(0.30, adj), 0)

    def sale_q_for_row(r, b_idx):
        if r.get('store_status') == 'UPC':
            return 0
        qty = rev_bx_act_qty_for_row(r, b_idx)
        if not qty:
            return 0
        internal_gr = internal_gr_for_row(r, b_idx)
        cap_raw  = cap_pct_fn(r)                           # 0 is a valid cap — don't use `or`
        base_raw = base_pct_fn(r, b_idx)                  # 0 is a valid multiplier — don't use `or`
        cap       = (cap_raw  if cap_raw  is not None else 200) / 100  # Sale-Q cap % (was hardcoded 2.0)
        base_mult = (base_raw if base_raw is not None else 100) / 100  # Base{n} season % multiplier
        # AKS: Sale-Q = (1 + AH) x REV Bn Act Qty x Base %. The Sale Growth % Cap is
        # already applied inside Z / AA / AE / AF (growth terms), so no second cap here.
        growth = internal_gr if _blend else min(cap, internal_gr)
        return _pos(round(growth * qty * base_mult * 10) / 10) * _listing(r)

    # AKS "Zero Plan" store x division pairs (Algo Config): a predicate attached to
    # ref_flags_fn as .zero_plan, so no shared signature changes. Absent -> no-op.
    zero_plan = getattr(ref_flags_fn, 'zero_plan', None)

    def plan_qty_for_row(r):
        if r.get('store_status') == 'UPC':
            return 0
        if zero_plan is not None and zero_plan(r):
            return 0
        if not _listing(r):
            return 0
        f = ref_flags_fn(r) or _ALL_FLAGS_ON   # Month Ref Config gating (per plan month)
        vals = []
        if f.get('min_rxl', True):
            vals.append(min_rxl_gr_qty_for_row(r))
        if f.get('min_lysp', True):
            vals.append(_pos(rev_lysp_qty2_for_row(r) * (lysp_pct_fn(r) / 100)) * _listing(r))
        if b1e and f.get('b1', True): vals.append(sale_q_for_row(r, 1))
        if b2e and f.get('b2', True): vals.append(sale_q_for_row(r, 2))
        if b3e and f.get('b3', True): vals.append(sale_q_for_row(r, 3))
        if b4e and f.get('b4', True): vals.append(sale_q_for_row(r, 4))
        return _pos(round(max(vals) * 10) / 10) if vals else 0

    return {
        'internal_gr_calc':               internal_gr_calc,
        'internal_gr_for_row':            internal_gr_for_row,
        'st_majcat_gr_for_row':  st_majcat_gr_for_row,
        'subdiv_gr_for_row':     subdiv_gr_for_row,
        # template Z / AA / AE / AF in growth terms (AKS only)
        'z_gr': z_gr, 'aa_gr': aa_gr, 'ae_gr': ae_gr, 'af_gr': af_gr,
        # template AC / AD for display: (SUM Bn LYSP Val, SUM LYSP Value) of the
        # row's store x sub-div x season x month, in rupees (AKS only; else None).
        'subdiv_ac_ad': lambda r, b_idx: (
            tuple((sd_own.get(_sd_key(r, r.get('ST_CD'))) or [None] * 9)[i] for i in (b_idx, 4 + b_idx))
            if _blend else (None, None)),
        'gr_qty_for_row':        gr_qty_for_row,
        'gr_val_display_for_row': gr_val_display_for_row,
        # AKS (.excel_rev): the template's QTY-1; otherwise the shared one.
        'rev_lysp_qty_for_row':  (_x_q1 if _excel_rev else rev_lysp_qty_for_row),
        'rev_lysp_qty2_for_row': rev_lysp_qty2_for_row,
        'rev_bx_act_qty_for_row': rev_bx_act_qty_for_row,
        'sale_q_for_row':        sale_q_for_row,
        'plan_qty_for_row':      plan_qty_for_row,
        'min_rxl_gr_qty_for_row': min_rxl_gr_qty_for_row,
        # the row's Min LYSP % (grid by STAT) — also scales AKS MIN LYSP VAL QTY
        'lysp_pct_for_row':      lysp_pct_fn,
    }
