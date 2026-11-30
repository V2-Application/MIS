"""
Space Plan Algorithm  —  organised into clearly-separated STAGES.

Each stage below is marked in the code with a banner like:

    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # STAGE 08 · MIN / MAX / NAT_MODEL  — National Model match
    #   WHAT : ...     CHANGE HERE TO : ...
    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Search for "STAGE NN" to jump straight to the step you want to change.

────────────────────────── STAGE MAP ──────────────────────────────────
 SETUP (data → lookup maps)
   STAGE 01  National Model maps + MODEL_STATUS / DIM_KEY resolver
   STAGE 02  Build lookup maps (LYSP, min-max, PM universe, monthly, …)
   STAGE 03  BGT_FIX_FRAC  — budget fraction per store×div (+ NEW/UPC peer)
 PER STORE
   STAGE 04  Authoritative category list  (merge ALL PRODUCT_MASTER cats)
   STAGE 05  BGT_FIX_ABS / ADJ  — store×div budget + floor-area basis
 PER STORE → FLOOR
   STAGE 06  NEW_FIX per floor×div  (area-proportional split)
 PER STORE → FLOOR → DIV → SUB_DIV → MAJ_CAT → SSN  (one result row)
   STAGE 07  Sub-div & season share
   STAGE 08  MIN / MAX / NAT_MODEL  — National Model match (MAJ_CAT + MODEL_STATUS)
   STAGE 09  RAW_FIX → CONSTRAINED_FIX  (clamp to MIN/MAX)
 PER STORE → FLOOR  (after all sub-rows on the floor exist)
   STAGE 10  Floor balance  (make floor total = INSTALLED_FIX)
   STAGE 11  Store-capacity pass
   STAGE 12  Model-fitment floor
   STAGE 13  FINAL_ALGO_FIX / FINAL_FIX_ROFF  (Floor Fix)
   STAGE 14  Density & display quantity
   STAGE 15  Season analytics (S1 / S2 / S3)
 PER STORE  (after all floors)
   STAGE 16  Store totals + STORE_DIV_MODEL + floor GP-PSF
────────────────────────────────────────────────────────────────────────

Exact port of planning-service/src/routes/spacePlan.js POST /space-plan-export.
Algorithm logic is unchanged — management-verified values.
"""
import re
from datetime import date, datetime, timedelta

from ..utils.helpers import safe, safe_div


S1_FY = [5, 6, 7, 8, 9]    # Aug-Dec
S2_FY = [11, 12, 1, 2, 3]  # Feb-Jun
S3_FY = [4, 10]             # Jul+Jan


def season_avg(by_month, months):
    """Port of JS seasonAvg: average MQ, MV over given FY months."""
    d = [by_month[m] for m in months if m in by_month and by_month[m]]
    if not d:
        return {'MQ': 0.0, 'MV': 0.0}
    return {
        'MQ': sum(x['MQ'] for x in d) / len(d),
        'MV': sum(x['MV'] for x in d) / len(d),
    }


def collapse_floors_to_store(floor_records, layout_records):
    """WITHOUT FLOOR mode: plan the store as ONE floor, '0'.

    Every real floor token (0 / 1 / 2 / ...) in the layout becomes '0'; 'NA' is kept
    as-is (it means "not in this store" and has its own handling). The floor master
    is reduced to one record per store whose floor values are the STORE values:
    INSTALLED_FIX = ST_TTL_FIX and FL_AREA = ST_AREA. Everything downstream (floor
    balance, floor sums, PSF shares) is the unchanged with-floor algorithm run on
    that single floor.
    """
    one_floor = {}
    for r in floor_records or []:
        st = r.get('ST_CD')
        if st in one_floor or str(r.get('FL') or '').strip().upper() == 'NA':
            continue
        one_floor[st] = {**r, 'FL': '0',
                         'INSTALLED_FIX': safe(r.get('ST_TTL_FIX')),
                         'FL_AREA': safe(r.get('ST_AREA'))}
    layout, seen = [], set()
    for r in layout_records or []:
        fl = str(r.get('FINAL_FLR') or '').strip()
        tok = 'NA' if fl.upper() == 'NA' else ('0' if fl else fl)
        key = (r.get('ST_CD'), tok, r.get('DIV'), r.get('SUB_DIV'))
        if key in seen:
            continue
        seen.add(key)
        layout.append({**r, 'FINAL_FLR': tok})
    return list(one_floor.values()), layout


def compute_space_plan(
    lysp_records,       # from AUTO_DISP_PLAN_MONTH_WISE_REF_DATA join PRODUCT_MASTER
    floor_records,      # from SPACE_PLAN_STORE_FLOOR join ST_MASTER
    minmax_records,     # from SPACE_PLAN_MIN_MAX
    model_cons_records, # from SPACE_PLAN_MODEL_CONS
    store_cat_records,  # from SPACE_PLAN_STORE_CAT
    old_fix_records,    # from SPACE_PLAN_RESULT (previous plan)
    monthly_records,    # from AUTO_DISP_PLAN_MONTH_WISE_REF_DATA (all 12 months)
                        # — ignored when season_records is supplied; see STAGE 02
    pm_records,         # from PRODUCT_MASTER (ACP, ASP, density cols)
    plan_months,        # list of ints
    plan_dt,            # str 'YYYY-MM-DD'
    fy_clean,           # str
    app_divs=None,      # list, default ['MENS','LADIES','KIDS']
    preview_limit=0,
    # THE SAME THREE SEASON AVERAGES, COMPUTED IN SQL INSTEAD OF HERE.
    # monthly_records is one row per (store x div x sub-div x maj-cat x ssn x MONTH)
    # and the only thing ever read out of it is season_avg over S1/S2/S3 — twelve
    # rows collapsed to six numbers. MEASURED 2026-09-21: 1,446,913 rows, and
    # between 22s and 105s of a single load depending on what else the warehouse
    # was doing. Aggregated in SQL it is ~120k rows and the variance goes with it.
    #
    # OPTIONAL, AND THE OLD PATH IS KEPT, for one reason only: the MSSQL engine
    # calls this same function and cannot be exercised from here, so it keeps
    # supplying monthly_records and this stays byte-for-byte the function it
    # already ran. When both engines can be tested together the fallback should
    # go — two paths that compute one number are exactly what drifts.
    season_records=None,      # one row per key: S1_MQ/S1_MV/S2_.../S3_... pre-averaged
    nat_model_records=None,   # from SPACE_PLAN_NAT_MODEL (period, dimension-aware)
    store_attr_records=None,  # ST_MASTER STATE / WINTER_GROUP / PUJA_STAT
    pm_universe_records=None,  # PRODUCT_MASTER distinct DIV/SUB_DIV/MAJ_CAT/SSN (authoritative category list)
    store_model_status_records=None,  # SPACE_STORE_MODEL_STATUS: ST_CD -> MODEL_STATUS for the selected period
    layout_records=None,       # ST_FLR_SUBDIVISION: ST_CD -> FINAL_FLR -> (DIV, SUB_DIV) placement
    strcap_3m=None,            # STR CAP 3M reference: {ssn: [(fy, fiscal_month), …]}
    strcap_4m=None,            # STR CAP 4M reference: {ssn: [(fy, fiscal_month), …]}
    strcap_3m_vat=None,        # 3M per-month weight: {(ssn, fy, fiscal_month): percent}; absent = 100
    strcap_4m_vat=None,        # 4M per-month weight — a SEPARATE map: the same (ssn, fy, month)
                               # may carry a different weight in the 3M and 4M references
    strcap_mc=None,            # STR CAP MIN CAP reference: {ssn: [(fy, fiscal_month), …]}. The
                               # months a season MUST be budgeted in for the store cap to apply
                               # at all — see STAGE 17. No entry for a season = no gate.
    strcap_mc_vat=None,        # MIN CAP per-month weight: {(ssn, fy, fiscal_month): percent};
                               # default 100. A THIRD independent map — the same (ssn, fy, month)
                               # may carry a different percent in each of the three references.
                               # Scales each month BEFORE the min that forms the gate, so a box
                               # set to 0 deliberately fails that season.
    bgt_q_map=None,            # SALE_BGT_DATA sale Q: {(ST_CD, MAJ_CAT, fy, fiscal_month): SALE_Q}
    bgt_window=None,           # DISP & DNSTY months [(fy, fiscal_month)] = CURRENT / NEXT / NEXT+1,
                               # opening ON plan_dt's month (see _bgt_month_window)
    high_roi_records=None,     # MASTER_HIGH_ROI_CAT: MAJ_CAT -> HIGH_ROI_CAT window
    dimapur_model_records=None,  # Snowflake per-store model: ST_CD x MAJ_CAT x BK_FLD_STATUS -> NAT_MODEL
    gm_month_records=None,     # SPACE_PLAN_GM_MIN_MAX_MONTH, already filtered to the FIRST plan
                               # month: MAJ_CAT -> all four GM values. THE source of GM MIN,
                               # GM MAX, GM MIN DIMAPUR, GM MAX DIMAPUR.
    gm_minmax_from_nat_model=False,  # True (Snowflake engine): GM MIN / GM MAX = the matched
                               # SPACE_PLAN_NAT_MODEL row's MIN_FIX / MAX_FIX instead of
                               # gm_month_records; the two DIMAPUR columns still come from there.
    with_floor=True,          # False = WITHOUT FLOOR: every real floor collapses into
                               # floor '0' (see collapse_floors_to_store); 'NA' stays 'NA'.
):
    if app_divs is None:
        app_divs = ['MENS', 'LADIES', 'KIDS']

    if with_floor is False:
        floor_records, layout_records = collapse_floors_to_store(floor_records, layout_records)

    last_4_months = plan_months[-4:]

    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # STAGE 01 · National Model maps + MODEL_STATUS / DIM_KEY resolver
    #   WHAT : index SPACE_PLAN_NAT_MODEL by MAJ_CAT→DIM_KEY, and resolve
    #          which DIM_KEY a store uses (MODEL_STATUS first, then state/
    #          winter/puja attributes, then 'ALL').
    #   CHANGE HERE TO : alter how a store is matched to a model column.
    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    def _norm_dim_key(v):
        """Fold a DIM_KEY to its comparison form: upper-case, and every run of
        separator characters (space, hyphen, underscore) collapsed away entirely.

        The two sides of this match are maintained by different people in different
        files, and they do not agree on punctuation. OCT-2026 is the live example:
        SPACE_PLAN_NAT_MODEL carries DIM_KEY = 'NON PUJA' (space) while ST_MASTER
        carries PUJA_STAT = 'NON-PUJA' (hyphen). Because MODEL_STATUS is loaded for
        PERIOD='NOV' only, PUJA_STAT is the ONLY candidate that can match an OCT row —
        so that one character zeroed MIN_FIX/MAX_FIX/NAT_MODEL for all 276 NON-PUJA
        stores, every category, every floor, and STAGE 09's
        max(MIN_FIX, min(MAX_FIX, RAW_FIX)) then clamped them to zero fixtures.

        Folding rather than special-casing 'NON PUJA', because the next upload can spell
        it a third way. Note this fixes PUNCTUATION only. The table also disagrees on
        WORDS across periods — 'DIMAPUR' (OCT) vs 'DIMAPUR MODEL' (DEFAULT/FEB-JUN),
        'NAT MODEL' (JUL-SEP) vs 'NATIONAL MODEL' (DEFAULT) — and those still do NOT
        match here. They are harmless today only because no store attribute ever offers
        them as a candidate; if one ever does, it needs a real alias map, not more folding.

        Strictly additive — separators are the ONLY thing dropped, so two keys that
        differ in any other character still do not match and any period that resolves
        today resolves identically."""
        return re.sub(r'[\s_-]+', '', str(v or '').strip().upper())

    # Keyed by MAJ_CAT (matches COMB = PERIOD|MAJ_CAT|DIM_KEY):
    #   nat_model_map: MAJ_CAT(upper) → {dim_type, keys:{norm(DIM_KEY): {…, '_DIM_KEY': as stored}}}
    # Keys are stored FOLDED (see _norm_dim_key); the DIM_KEY exactly as it sits in
    # SPACE_PLAN_NAT_MODEL rides along in '_DIM_KEY' so the output column reports the
    # model column that was actually read, not the store attribute that reached it.
    nat_model_map = {}
    for r in (nat_model_records or []):
        mc = (r.get('MAJ_CAT') or '').strip().upper()
        if not mc:
            continue
        node = nat_model_map.setdefault(mc, {'dim_type': r.get('DIM_TYPE') or 'FLAT', 'keys': {}})
        _dk_raw = str(r.get('DIM_KEY') or 'ALL').strip().upper()
        node['keys'][_norm_dim_key(_dk_raw)] = {
            'MIN_FIX': r.get('MIN_FIX'), 'MAX_FIX': r.get('MAX_FIX'), 'NAT_MODEL': r.get('NAT_MODEL'),
            '_DIM_KEY': _dk_raw,
        }
    # PRODUCT_MASTER category universe: div → sub → ssn → {MAJ_CAT: SEG}
    pm_universe = {}
    for r in (pm_universe_records or []):
        div = r.get('DIV'); sub = r.get('SUB_DIV'); mc = r.get('MAJ_CAT'); ssn = r.get('SSN')
        if not div or not sub or not mc or not ssn:
            continue
        pm_universe.setdefault(div, {}).setdefault(sub, {}).setdefault(ssn, {})[mc] = r.get('SEG')

    # PRODUCT_MASTER sub-division → its categories: (DIV, SUB_DIV) → [(MAJ_CAT, SSN, SEG), …]
    # Used to expand each store-floor sub-division into its MAJ_CATs (the "Category" column).
    pm_subdiv = {}
    for div, subs in pm_universe.items():
        for sub, ssns in subs.items():
            for ssn, mcs in ssns.items():
                for mc, seg in mcs.items():
                    pm_subdiv.setdefault((div, sub), []).append((mc, ssn, seg))

    # ST_FLR_SUBDIVISION store-floor layout: ST_CD → FL(FINAL_FLR) → [(DIV, SUB_DIV), …]
    # This decides which sub-divisions physically sit on which floor of each store.
    layout = {}
    for r in (layout_records or []):
        st = r.get('ST_CD'); fl = r.get('FINAL_FLR'); div = r.get('DIV'); sub = r.get('SUB_DIV')
        if not st or fl is None or fl == '' or not div or not sub:
            continue
        layout.setdefault(st, {}).setdefault(str(fl).strip(), []).append((div, sub))

    store_attr = {}
    for r in (store_attr_records or []):
        store_attr[r['ST_CD']] = {
            'STATE': (r.get('STATE') or '').strip().upper(),
            'WINTER_GROUP': (r.get('WINTER_GROUP') or '').strip().upper(),
            'PUJA_STAT': (r.get('PUJA_STAT') or '').strip().upper(),
        }

    # SPACE_STORE_MODEL_STATUS: ST_CD -> MODEL_STATUS for the selected period.
    # This is the store's National-Model dimension key (e.g. winter band 'W>40%').
    store_model_status = {}
    for r in (store_model_status_records or []):
        ms = (r.get('MODEL_STATUS') or '').strip().upper()
        if r.get('ST_CD'):
            store_model_status[r['ST_CD']] = ms

    def _resolve_dim_key(dim_type, attr):
        """Return candidate DIM_KEYs (in priority order) for a store.

        PUJA_STAT is offered on the STATE branch too, not only on STATE_PUJA. The OCT
        National-Model file is tagged DIM_TYPE='STATE', but its five DIM_KEYs are the bare
        model variants — MIN, MAXI, PUJA, NON PUJA, DIMAPUR — with no state names and no
        'ALL'. This branch only ever offered [<store's STATE>, 'ALL'], so for OCT every
        candidate missed for every store: nat_model_lookup returned None, STAGE 08 set
        MIN_FIX = MAX_FIX = 0, and CONSTRAINED_FIX = max(0, min(0, RAW_FIX)) clamped the
        WHOLE PERIOD to zero fixtures. The matching key was in the table the entire time
        (all 666 stores carry PUJA_STAT = 'PUJA' / 'NON PUJA'); nothing ever asked for it.

        Note STATE_PUJA composes '<STATE>-<PUJA_STAT>', which is a different shape again —
        so re-tagging the OCT file STATE_PUJA would NOT have matched these bare keys.

        Additive by construction: the state-name candidate is still tried first, so any
        period that resolves today resolves identically. PUJA_STAT is only reached where
        the old code was about to return nothing and zero the row.

        Still unreachable for OCT, and a DATA gap rather than a code one: MIN / MAXI come
        from SPACE_STORE_MODEL_STATUS, which holds PERIOD = 'NOV' only, and DIMAPUR would
        need ST_MASTER.IS_DIMAPUR_MODEL, which is not among the three dimension attributes
        loaded here. Dimapur stores therefore resolve on PUJA_STAT like any other store.
        """
        state = attr.get('STATE', '')
        puja  = attr.get('PUJA_STAT', '')
        if dim_type == 'STATE':
            return [state, puja, 'ALL']
        if dim_type == 'WINTER':
            return [attr.get('WINTER_GROUP', ''), 'ALL']
        if dim_type == 'WINTER_PUJA':
            # The SEP-26 / OCT-26 shape: five winter bands under a NON PUJA banner and the
            # same five under PUJA, so the model column is '<band>-<puja status>'. Composed
            # first, then the bare band and the bare puja status, so a file that carries only
            # some of the combinations still resolves instead of zeroing the row.
            # Punctuation does not matter: _norm_dim_key strips separators entirely, so the
            # composed 'W>30%-NON-PUJA' (ST_MASTER hyphenates) reaches the stored
            # 'W>30%-NON PUJA' (the model file spaces it).
            winter = attr.get('WINTER_GROUP', '')
            return [f'{winter}-{puja}', winter, puja, 'ALL']
        if dim_type == 'STATE_PUJA':
            return [f"{state}-{puja}", state, puja, 'ALL']
        return ['ALL']

    def nat_model_lookup(mc, st_cd):
        """Resolve (cell, matched_dim_key, dim_type) for a store x major-category,
        or (None, None, None).
        Match on MAJ_CAT + DIM_KEY, where DIM_KEY is the store's MODEL_STATUS first
        (SPACE_STORE_MODEL_STATUS), then ST_MASTER attributes, then 'ALL'.
        dim_type is the category's dimensioning rule (STATE / WINTER / WINTER_PUJA /
        STATE_PUJA / FLAT) — i.e. HOW the matched DIM_KEY was chosen.
        If NONE of those keys exist for the category (e.g. a state with no column
        in this period's model — GUJRAT, MANIPUR, …), return (None, None, None) so
        the row gets MIN/MAX/NAT_MODEL = 0. We never borrow an arbitrary other key."""
        node = nat_model_map.get((mc or '').strip().upper())
        if not node:
            return None, None, None
        dim_type = node.get('dim_type') or 'FLAT'
        attr = store_attr.get(st_cd, {})
        # MODEL_STATUS (per store, this period) is the primary DIM_KEY candidate.
        candidates = []
        ms = store_model_status.get(st_cd)
        if ms:
            candidates.append(ms)
        candidates += _resolve_dim_key(node['dim_type'], attr)
        for dk in candidates:
            # Both sides folded — 'NON-PUJA' (ST_MASTER) reaches 'NON PUJA' (the model).
            cell = node['keys'].get(_norm_dim_key(dk)) if dk else None
            if cell is not None:
                return cell, cell.get('_DIM_KEY') or dk, dim_type
        # No matching DIM_KEY -> no model for this store/category -> 0 (handled in STAGE 08).
        return None, None, None

    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # STAGE 02 · Build lookup maps
    #   WHAT : turn the raw DB record lists into fast nested dict lookups
    #          (LYSP sales, min-max, monthly, old-fix, store-cat, floor-div,
    #          product-master density). Pure indexing — no business logic.
    #   CHANGE HERE TO : add a new input table / change how a source is keyed.
    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    # lyspMap: stCd→div→subDiv→ssn→majCat→{LYSP_SALE_V, LYSP_SALE_Q, SEG}
    lysp_map = {}
    lysp_div_v = {}   # stCd→div→total V
    lysp_app_v = {}   # stCd→total V (apparel divs only)
    lysp_all_v = {}   # stCd→total V (all divs)

    for r in lysp_records:
        st = r['ST_CD'];  div = r['DIV'];  sub = r['SUB_DIV']
        ssn = r['SSN'];   mc  = r['MAJ_CAT'] or '_ALL'
        v = safe(r.get('LYSP_SALE_V'))
        q = safe(r.get('LYSP_SALE_Q'))
        seg = r.get('SEG')
        stk_q = safe(r.get('LYSP_STK_Q'))
        stk_v = safe(r.get('LYSP_STK_V'))
        gm_v  = safe(r.get('LYSP_GM_V'))

        # nested map
        lysp_map.setdefault(st, {}).setdefault(div, {}).setdefault(sub, {}).setdefault(ssn, {})[mc] = {
            'LYSP_SALE_V': v, 'LYSP_SALE_Q': q, 'SEG': seg,
            'LYSP_STK_Q': stk_q, 'LYSP_STK_V': stk_v, 'LYSP_GM_V': gm_v,
        }
        # aggregation maps
        lysp_div_v.setdefault(st, {})[div] = lysp_div_v.get(st, {}).get(div, 0) + v
        if div in app_divs:
            lysp_app_v[st] = lysp_app_v.get(st, 0) + v
        lysp_all_v[st] = lysp_all_v.get(st, 0) + v

    # minMaxMap: div→subDiv→majCat→ssn→{MIN_FIX,MAX_FIX,...}
    min_max_map = {}
    for r in minmax_records:
        div = r['DIV'];  sub = r['SUB_DIV']
        mc  = r.get('MAJ_CAT') or '_ALL'
        ssn = r['SSN']
        min_max_map.setdefault(div, {}).setdefault(sub, {}).setdefault(mc, {})[ssn] = {
            'MIN_FIX': safe(r.get('MIN_FIX'), 0),
            'MAX_FIX': safe(r.get('MAX_FIX'), 9999),
            'GM_MIN':  r.get('GM_MIN'), 'GM_MAX': r.get('GM_MAX'),
            'GM_MIN_DIMAPUR': r.get('GM_MIN_DIMAPUR'), 'GM_MAX_DIMAPUR': r.get('GM_MAX_DIMAPUR'),
            'GM_LISTING': r.get('GM_LISTING') or '',
            'NAT_MODEL':    safe(r.get('NAT_MODEL'), 0),
            'NAT_MODEL_VAL': r.get('NAT_MODEL_VAL'),
            'MAJ_STAT': r.get('MAJ_STAT'),
            'DIMAPUR_MODEL': safe(r.get('DIMAPUR_MODEL'), 0),
            'NAT_NEW_MODEL': safe(r.get('NAT_NEW_MODEL'), 0),
            'REV_MIN_FIX_1': r.get('REV_MIN_FIX_1'), 'REV_MAX_FIX_1': r.get('REV_MAX_FIX_1'),
            'REV_MIN_FIX_2': r.get('REV_MIN_FIX_2'), 'REV_MAX_FIX_2': r.get('REV_MAX_FIX_2'),
        }

    # modelConsMap: stCd→ssn→PCT
    model_cons_map = {}
    for r in model_cons_records:
        model_cons_map.setdefault(r['ST_CD'], {})[r['SSN']] = safe(r.get('MODEL_CONS_PCT'), 0.5)

    # floorsByStore: stCd→[floor rows]; storeTotals: stCd→{totalFlArea,totalInstFix}
    floors_by_store = {}
    store_totals = {}
    for r in floor_records:
        st = r['ST_CD']
        floors_by_store.setdefault(st, []).append(r)
        t = store_totals.setdefault(st, {'totalFlArea': 0, 'totalInstFix': 0})
        t['totalFlArea']  += safe(r.get('FL_AREA'))
        t['totalInstFix'] += safe(r.get('INSTALLED_FIX'))

    # storeInfo: stCd→{STATE, STORE_STATUS}
    store_info = {}
    for r in floor_records:
        st = r['ST_CD']
        store_info[st] = {'STATE': r.get('STATE') or r.get('STAT'), 'STORE_STATUS': r.get('STORE_STATUS', 'OLD')}

    # storeCatMap: stCd→flags
    store_cat_map = {r['ST_CD']: r for r in store_cat_records}

    # highRoiMap: majCat→HIGH_ROI_CAT window ('FEB TO JUN' / 'FEB TO OCT' / 'JUL TO OCT').
    # Category-grain, from MASTER_HIGH_ROI_CAT. Previously read from SPACE_PLAN_STORE_CAT,
    # which is store-grain and has never been loaded.
    high_roi_map = {}
    for r in (high_roi_records or []):
        mc = (r.get('MAJ_CAT') or '').strip()
        if mc:
            high_roi_map[mc] = r.get('HIGH_ROI_CAT') or ''

    # dimapurModelMap: majCat -> DIMAPUR_MODEL, from Snowflake
    # ST_MAJ_CAT_MONTH_WISE_DIMAPUR_MODEL_MASTER, matched on MAJ_CAT + FY + FY_MONTH
    # (SSN dropped — one SSN per category there, so it adds nothing), MAX across the selected
    # plan months — no averaging. No store dimension in the source, so every store reads the
    # same value. Replaces SPACE_PLAN_MIN_MAX.DIMAPUR_MODEL, a BIT column that never held a
    # usable value.
    dimapur_model_map = {}
    for r in (dimapur_model_records or []):
        mc = (r.get('MAJ_CAT') or '').strip()
        if mc:
            dimapur_model_map[mc] = safe(r.get('DIMAPUR_MODEL'), 0)

    # gmMonthMap: majCat(upper) -> all FOUR GM values, from SPACE_PLAN_GM_MIN_MAX_MONTH for the
    # FIRST plan month (the route selects the month; this is already filtered to it).
    #   THE ONLY source of GM MIN / GM MAX / GM MIN DIMAPUR / GM MAX DIMAPUR. It fully replaces
    #   MAJ_CAT_MIN_MAX_MASTER (no month, no Dimapur columns — no longer read at all) and
    #   SPACE_PLAN_MIN_MAX, whose four GM columns are 0 on every row, which is why the two
    #   DIMAPUR columns could never be non-zero before this.
    #   Values are used RAW, not scaled by floor-area share: they are per-fixture allotments that
    #   already apply to any floor, and dividing a 0.25 across three floors left ~0.08, small
    #   enough that GM MAX / GM MAX DIMAPUR could never win the MAX() in REV MAX-FIX 2.
    gm_month_map = {}
    for r in (gm_month_records or []):
        mc = (r.get('MAJ_CAT') or '').strip().upper()
        if mc:
            gm_month_map[mc] = {
                'GM_MIN': r.get('MIN_FIX'), 'GM_MAX': r.get('MAX_FIX'),
                'GM_MIN_DIMAPUR': r.get('MIN_FIX_DIMAPUR'),
                'GM_MAX_DIMAPUR': r.get('MAX_FIX_DIMAPUR'),
            }

    def _gm_vals(maj_cat):
        """All four GM values for a category — SPACE_PLAN_GM_MIN_MAX_MONTH and nothing else.

        There is deliberately NO cross-source fallback. Backfilling GM MIN / GM MAX from
        MAJ_CAT_MIN_MAX_MASTER (which has no month and no Dimapur columns) produced a grid
        where GM MIN / GM MAX carried numbers while GM MIN DIMAPUR / GM MAX DIMAPUR sat at
        exactly 0 on every row — the signature of a half-populated row, with nothing on screen
        to say the two halves came from different tables and different months. A month with no
        rows here now blanks all four together, which is visible, and the route logs the months
        that ARE loaded so the miss is one glance away.
        """
        return gm_month_map.get((maj_cat or '').strip().upper()) or {}

    # oldFixMap: stCd→fl→div→subDiv→majCat→ssn→value
    old_fix_map = {}
    for r in old_fix_records:
        st = r['ST_CD'];  fl = r['FL'];  div = r['DIV'];  sub = r['SUB_DIV']
        mc  = r.get('MAJ_CAT') or '_ALL';  ssn = r['SSN']
        old_fix_map.setdefault(st, {}).setdefault(fl, {}).setdefault(div, {}).setdefault(sub, {}).setdefault(mc, {})[ssn] = safe(r.get('OLD_FIX'))

    # seasonMap: (stCd, div, subDiv, majCat, ssn) → (s1, s2, s3), each {MQ, MV}.
    #
    # TWO WAYS IN, ONE MAP OUT. season_records arrives already averaged per season
    # (the SQL does what season_avg does); monthly_records arrives per month and is
    # averaged here exactly as before. Everything downstream reads season_map and
    # cannot tell which engine filled it.
    #
    # THE DIVISOR IS THE MONTHS PRESENT, not the months asked for — a season whose
    # months are half missing averages over the half that exist. SQL AVG() skips
    # NULLs, which is the same rule season_avg applies by only taking months the
    # map has, so the two agree without either side special-casing it.
    # monthlyMap: stCd→div→subDiv→majCat→ssn→fyMonth→{MQ,MV}
    #
    # STILL BUILT, AND STILL PER MONTH, because two things downstream need actual
    # months and not a season mean: TTL_SALES_4M sums plan_months[-4:], and
    # `_MONTHLY` carries the per-month figures that a save_month_wise run writes to
    # SPACE_PLAN_MONTH_RESULT. Both read ONLY months within plan_months, which is
    # why the caller is free to fetch just those — see the season note below.
    monthly_map = {}
    for r in monthly_records or []:
        st  = r['ST_CD'];  div = r['DIV'];  sub = r['SUB_DIV']
        mc  = r.get('MAJ_CAT') or '_ALL';  ssn = r['SSN']
        m   = r['FY_MONTH']
        monthly_map.setdefault(st, {}).setdefault(div, {}).setdefault(sub, {}).setdefault(mc, {}).setdefault(ssn, {})[m] = {
            'MQ': safe(r.get('MQ')), 'MV': safe(r.get('MV'))
        }

    # seasonMap: (stCd, div, subDiv, majCat, ssn) → (s1, s2, s3), each {MQ, MV}.
    #
    # THE SEASONS SPAN ALL TWELVE MONTHS — S1, S2 and S3 between them name every
    # one — so they cannot be answered from the plan months alone. They are the
    # ONLY reason the twelve were ever read, and a caller that can average them in
    # SQL passes them in already averaged; one that cannot passes the months and
    # they are averaged here, exactly as before.
    #
    # THE DIVISOR IS THE MONTHS PRESENT, not the months asked for: a season half
    # of whose months are missing averages over the half that exist. SQL AVG()
    # skips NULLs, which is the same rule season_avg applies by iterating only the
    # months its map holds, so the two agree without either side special-casing it.
    _ZERO_SSN = ({'MQ': 0.0, 'MV': 0.0}, {'MQ': 0.0, 'MV': 0.0}, {'MQ': 0.0, 'MV': 0.0})
    season_map = {}
    if season_records is not None:
        for r in season_records:
            key = (r['ST_CD'], r['DIV'], r['SUB_DIV'],
                   r.get('MAJ_CAT') or '_ALL', r['SSN'])
            season_map[key] = (
                {'MQ': safe(r.get('S1_MQ')), 'MV': safe(r.get('S1_MV'))},
                {'MQ': safe(r.get('S2_MQ')), 'MV': safe(r.get('S2_MV'))},
                {'MQ': safe(r.get('S3_MQ')), 'MV': safe(r.get('S3_MV'))},
            )
    else:
        for st, a in monthly_map.items():
            for div, b in a.items():
                for sub, c in b.items():
                    for mc, d in c.items():
                        for ssn, by_month in d.items():
                            season_map[(st, div, sub, mc, ssn)] = (
                                season_avg(by_month, S1_FY),
                                season_avg(by_month, S2_FY),
                                season_avg(by_month, S3_FY),
                            )

    # pmMap: majCat→ssn→{ACP,ASP,DENSITY_7FT,ACC_DENSITY,MAJ_CAT_ST,BOOK_FOLD_CAT}
    # BOOK_FOLD_CAT is category-grain ('NO' / 'YES-NEW' / 'YES-OLD') and lives on
    # PRODUCT_MASTER — not on the store-grain SPACE_PLAN_STORE_CAT it used to be read from.
    pm_map = {}
    for r in pm_records:
        mc  = r.get('MAJ_CAT') or ''
        ssn = r.get('SSN') or ''
        pm_map.setdefault(mc, {})[ssn] = {
            'ACP': safe(r.get('ACP')), 'ASP': safe(r.get('ASP')),
            'DENSITY_7FT': safe(r.get('DENSITY_7FT')), 'ACC_DENSITY': safe(r.get('ACC_DENSITY')),
            'BOOK_FOLD_DENSITY': safe(r.get('BOOK_FOLD_DENSITY')),
            'MAJ_CAT_ST': r.get('MAJ_CAT_ST') or '',
            'BOOK_FOLD_CAT': r.get('BOOK_FOLD_CAT') or '',
        }

    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # STAGE 03 · BGT_FIX_FRAC — budget fraction per store × div
    #   WHAT : frac = LYSP_V_div / LYSP_V_app (apparel) or / LYSP_V_all (GM).
    #          NEW/UPC stores (no own sales) borrow the peer average of OLD
    #          stores in the same STATE × DIV.
    #   CHANGE HERE TO : change how each division's share of the store is set.
    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # ── BGT_FIX_FRAC per stCd × div ───────────────────────────────
    bgt_frac = {}
    old_frac_by_state_div = {}  # state→div→[fracs] (OLD stores only)

    for st, div_v in lysp_div_v.items():
        info = store_info.get(st, {})
        app_v = lysp_app_v.get(st, 0)
        all_v = lysp_all_v.get(st, 0)
        bgt_frac.setdefault(st, {})
        for div, dv in div_v.items():
            frac = safe_div(dv, app_v) if div in app_divs else safe_div(dv, all_v)
            bgt_frac[st][div] = frac
            if info.get('STORE_STATUS') == 'OLD' and div in app_divs:
                state = info.get('STATE') or '_ALL'
                old_frac_by_state_div.setdefault(state, {}).setdefault(div, []).append(frac)

    peer_frac_avg = {}
    for state, dm in old_frac_by_state_div.items():
        peer_frac_avg[state] = {}
        for div, fracs in dm.items():
            peer_frac_avg[state][div] = sum(fracs) / len(fracs) if fracs else 0

    for st in floors_by_store:
        info = store_info.get(st, {})
        if info.get('STORE_STATUS') == 'OLD':
            continue
        state = info.get('STATE') or '_ALL'
        bgt_frac.setdefault(st, {})
        for div in app_divs:
            if div not in bgt_frac[st]:
                bgt_frac[st][div] = (peer_frac_avg.get(state, {}).get(div) or
                                     peer_frac_avg.get('_ALL', {}).get(div) or
                                     (1.0 / len(app_divs)))

    # Adjusted National Model (drives the STORE_* model columns):
    #   NAT MODEL       = IF(SEG=GM AND DIMAPUR_MODEL_ST<>0, DIMAPUR_MODEL, NAT_MODEL_VAL)
    #   FINAL NAT MODEL = IF(FL='NA', 0, IF(DIV=KIDS AND SSN='W', 0, NAT MODEL))
    def _adj_nat_model(r):
        if str(r.get('FL') or '').strip().upper() == 'NA':
            return 0.0
        if (r.get('DIV') or '').strip().upper() == 'KIDS' and (r.get('SSN') or '').strip().upper() == 'W':
            return 0.0
        # The Dimapur swap only applies when there is a real value to swap IN. Guarding on
        # > 0 matters: the previous source (SPACE_PLAN_MIN_MAX.DIMAPUR_MODEL) is a BIT column
        # that is 0/NULL on every row, so an unguarded swap zeroed NAT MODEL for every GM row
        # in a Dimapur store — and through STORE_DIV_MODEL, zeroed their fixtures entirely.
        if (r.get('SEG') or '').strip().upper() == 'GM' and safe(r.get('DIMAPUR_MODEL_ST')) != 0:
            _dm = safe(r.get('DIMAPUR_MODEL'))
            if _dm > 0:
                return _dm
        return safe(r.get('NAT_MODEL_VAL'))

    # ── Build result rows ──────────────────────────────────────────
    result_rows = []
    store_entries = list(floors_by_store.items())
    total_stores = len(store_entries)
    if preview_limit > 0:
        store_entries = store_entries[:preview_limit]

    for st_cd, floors in store_entries:
        totals       = store_totals.get(st_cd, {'totalFlArea': 0, 'totalInstFix': 0})
        st_div_v     = lysp_div_v.get(st_cd, {})
        st_frac_map  = bgt_frac.get(st_cd, {})
        st_all_v     = lysp_all_v.get(st_cd, 0)
        first_floor  = floors[0]
        APF          = safe_div(safe(first_floor.get('ST_AREA')), safe(first_floor.get('ST_TTL_FIX')))
        store_cat    = store_cat_map.get(st_cd, {})

        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        # STAGE 04 · Category source = store-floor layout (ST_FLR_SUBDIVISION)
        #   WHAT : the rows for this store come from its real floor layout —
        #          ST_FLR_SUBDIVISION says which (DIV, SUB_DIV) sit on which
        #          floor; each SUB_DIV is then expanded into its MAJ_CATs via
        #          PRODUCT_MASTER (pm_subdiv). LYSP is looked up per category
        #          (0 if unsold, so it still gets MIN/model fixtures).
        #          → a sub-division appears ONLY on the floor it's placed on
        #            (no more repeating across every floor).
        #   CHANGE HERE TO : change which categories land on which floor
        #          (this is built per floor inside STAGE 06 as floor_cat_map).
        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        st_layout = layout.get(st_cd, {})

        # ── UNPLACED FLOOR TOKENS — the rows the floor master cannot produce ────
        # The loop below iterates `floors`, which comes from SPACE_PLAN_STORE_FLOOR. So a
        # layout entry whose FINAL_FLR is not a floor in that master produced NO ROWS AT
        # ALL — the category silently disappeared from the plan. The dominant case is
        # FINAL_FLR = 'NA', which the layout uses for "this sub-division is not in this
        # store this month": 4,969 layout rows across ALL 497 stores for OCT-2026, which is
        # 15,952 output rows once expanded into categories.
        #
        # That the rows are wanted is not an assumption — the engine ALREADY carries NA
        # handling that could never fire, including a formula lifted from the workbook:
        #     FINAL NAT MODEL = IF(FL='NA', 0, IF(DIV=KIDS AND SSN='W', 0, NAT MODEL))
        # plus `INSTALLED_FIX treated as 0 when FL='NA'` and two more in the export pass.
        # The workbook expects these rows; only the row universe excluded them.
        #
        # A synthetic floor record is appended per unplaced token, carrying:
        #   * STORE-level values unchanged — ST_TTL_FIX, ST_AREA, STAT, STATE, ST_NM. These
        #     are genuinely known: ST_TTL_FIX is constant across every floor of all 497
        #     stores, so an NA row's store total is real, not invented.
        #   * FLOOR-level values ZERO — INSTALLED_FIX and FL_AREA. There is no floor.
        #
        # Appended, never prepended: `first_floor` above must stay a REAL floor, since APF
        # and the store attributes are read from it. `store_totals` is built from the floor
        # records, so zero-area entries cannot move totalFlArea / totalInstFix either.
        _real_fls = {str(f.get('FL')) for f in floors}
        _unplaced = [str(tok) for tok in st_layout if str(tok) not in _real_fls]
        if _unplaced:
            floors = floors + [
                {**first_floor, 'FL': tok, 'INSTALLED_FIX': 0, 'FL_AREA': 0, '_UNPLACED': True}
                for tok in _unplaced
            ]

        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        # STAGE 05 · BGT_FIX_ABS / ADJ — store×div budget + floor-area basis
        #   WHAT : BGT_FIX_ABS = (LYSP_V_div / LYSP_V_all) × total installed
        #          fixtures; BGT_FIX_ADJ = same (planner INPUT_FIX seeded
        #          later). Also pre-compute the floor-area denominator each
        #          div is distributed over.
        #   CHANGE HERE TO : change the absolute fixture budget per division.
        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        # BGT_FIX_ABS per div
        div_bgt_abs = {}
        div_bgt_adj = {}
        for div, frac in st_frac_map.items():
            unified_frac = safe_div(st_div_v.get(div, 0), st_all_v)
            div_bgt_abs[div] = unified_frac * totals['totalInstFix']
            div_bgt_adj[div] = div_bgt_abs[div]

        # Floors each DIV occupies come from the LAYOUT (ST_FLR_SUBDIVISION), so a
        # div's budget spreads only over the floors it is actually placed on.
        # SPACE_PLAN_FLOOR_DIV used to be read here and was REMOVED 2026-08-19: it was
        # already dead (indexed into div_floors_map, never consulted), and its content was
        # a complete cartesian product — all 11 divisions on all 1,061 store-floors — so
        # it asserted "every division is on every floor" and carried no information. The
        # table is still in the database; nothing reads it.
        st_div_floors = {}
        for _fl, _entries in st_layout.items():
            for (_d, _s) in _entries:
                st_div_floors.setdefault(_d, set()).add(_fl)
        div_fl_area_sum = {}
        for div in div_bgt_adj:
            assigned = st_div_floors.get(div)
            if assigned:
                div_fl_area_sum[div] = sum(safe(f.get('FL_AREA')) for f in floors if f['FL'] in assigned)
            else:
                div_fl_area_sum[div] = totals['totalFlArea']
            if not div_fl_area_sum[div]:
                div_fl_area_sum[div] = totals['totalFlArea']

        def get_new_fix_at_fl(div, fl):
            assigned = st_div_floors.get(div)
            if assigned and fl not in assigned:
                return 0
            fl_area = safe(next((f.get('FL_AREA') for f in floors if f['FL'] == fl), 0))
            return safe_div((div_bgt_adj.get(div, 0)) * fl_area,
                            div_fl_area_sum.get(div) or totals['totalFlArea'])

        st_lysp_mens   = st_div_v.get('MENS', 0)
        st_lysp_ladies = st_div_v.get('LADIES', 0)
        st_lysp_kids   = st_div_v.get('KIDS', 0)
        st_lysp_gm     = st_div_v.get('GM', 0)
        st_lysp_main   = st_lysp_mens + st_lysp_ladies + st_lysp_kids + st_lysp_gm

        st_rows = []

        for floor in floors:
            FL           = floor['FL']
            INSTALLED_FIX = safe(floor.get('INSTALLED_FIX'))
            FL_AREA      = safe(floor.get('FL_AREA'))
            ST_AREA      = safe(floor.get('ST_AREA'))
            ST_TTL_FIX   = safe(floor.get('ST_TTL_FIX'))
            fl_frac      = FL_AREA / totals['totalFlArea'] if totals['totalFlArea'] else 1

            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            # STAGE 06 · NEW_FIX per floor × div  (area-proportional)
            #   WHAT : split each div's BGT_FIX_ADJ across its assigned
            #          floors by floor area:
            #          new_fix = BGT_FIX_ADJ × FL_AREA / Σ(assigned FL_AREA).
            #   CHANGE HERE TO : change how a division spreads over floors.
            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            fl_mens   = get_new_fix_at_fl('MENS', FL)
            fl_ladies = get_new_fix_at_fl('LADIES', FL)
            fl_kids   = get_new_fix_at_fl('KIDS', FL)
            fl_gm     = get_new_fix_at_fl('GM', FL)
            fl_main   = fl_mens + fl_ladies + fl_kids + fl_gm

            floor_sub_rows = []
            lysp_store_map = lysp_map.get(st_cd, {})

            # Categories on THIS floor = layout (DIV, SUB_DIV) on this floor,
            # each expanded into its PRODUCT_MASTER MAJ_CATs. Same nested shape
            # as lysp_map (div→sub→ssn→maj_cat) so the loop below is unchanged.
            floor_cat_map = {}
            for (_div, _sub) in st_layout.get(FL, []):
                _src = lysp_store_map.get(_div, {}).get(_sub, {})
                for (_mc, _ssn, _seg) in pm_subdiv.get((_div, _sub), []):
                    _ld = (_src.get(_ssn, {}) or {}).get(_mc)
                    if _ld is None:
                        _ld = {'LYSP_SALE_V': 0, 'LYSP_SALE_Q': 0, 'SEG': _seg,
                               'LYSP_STK_Q': 0, 'LYSP_STK_V': 0, 'LYSP_GM_V': 0}
                    floor_cat_map.setdefault(_div, {}).setdefault(_sub, {}).setdefault(_ssn, {})[_mc] = _ld

            for div, sub_div_map in floor_cat_map.items():
                bgt_abs_div = div_bgt_abs.get(div, 0)
                bgt_adj_div = div_bgt_adj.get(div, 0)
                div_total_v = st_div_v.get(div, 0)
                new_fix_fl_div = safe_div(bgt_adj_div * FL_AREA,
                                          div_fl_area_sum.get(div) or totals['totalFlArea'])

                for sub_div, ssn_map in sub_div_map.items():
                    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                    # STAGE 07 · Sub-div & season share
                    #   WHAT : each sub-division's / category-season's share
                    #          of its division's LYSP value. Drives RAW_FIX.
                    #   CHANGE HERE TO : change how the div budget splits down
                    #                    to sub-div / season / category.
                    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                    sub_div_total_v = sum(
                        d['LYSP_SALE_V']
                        for mc_map in ssn_map.values()
                        for d in mc_map.values()
                    )
                    lysp_subdiv_share = safe_div(sub_div_total_v, div_total_v)

                    for ssn, maj_cat_map in ssn_map.items():
                        for maj_cat, lysp_data in maj_cat_map.items():
                            LYSP_SALE_V = lysp_data['LYSP_SALE_V']
                            LYSP_SALE_Q = lysp_data['LYSP_SALE_Q']
                            LYSP_STK_Q  = lysp_data.get('LYSP_STK_Q', 0)
                            LYSP_STK_V  = lysp_data.get('LYSP_STK_V', 0)
                            LYSP_GM_V   = lysp_data.get('LYSP_GM_V', 0)
                            SEG         = lysp_data.get('SEG')
                            MAJ_CAT     = None if maj_cat == '_ALL' else maj_cat
                            mc          = maj_cat
                            ssn_share   = safe_div(LYSP_SALE_V, div_total_v)

                            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                            # STAGE 08 · MIN / MAX / NAT_MODEL  (National Model match)
                            #   WHAT : if a period is selected, MIN_FIX/MAX_FIX/
                            #          NAT_MODEL come ONLY from SPACE_PLAN_NAT_MODEL,
                            #          matched by MAJ_CAT + the store's DIM_KEY
                            #          (MODEL_STATUS → state/winter/puja → 'ALL'),
                            #          used exactly as stored (no scaling). With no
                            #          period, fall back to SPACE_PLAN_MIN_MAX × fl_frac.
                            #   CHANGE HERE TO : change where bounds/model come from.
                            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                            # Base min-max row — still needed for the GM/model/REV auxiliary columns
                            mm_by_cat = (min_max_map.get(div, {}).get(sub_div, {}).get(mc) or
                                         min_max_map.get(div, {}).get(sub_div, {}).get('_ALL'))
                            mm_raw = (mm_by_cat.get(ssn) or mm_by_cat.get('A') or
                                      {'MIN_FIX': 0, 'MAX_FIX': 9999}) if mm_by_cat else {'MIN_FIX': 0, 'MAX_FIX': 9999}

                            row_nat_model = None
                            row_dim_key = None
                            row_dim_type = None
                            _nm = None
                            if nat_model_map:
                                # Period selected -> bounds come ONLY from SPACE_PLAN_NAT_MODEL (no min-max fallback).
                                _nm, _dk, _dt = nat_model_lookup(mc, st_cd)
                                if _nm is not None:
                                    # Use the National Model MIN/MAX exactly as in SPACE_PLAN_NAT_MODEL (no floor-scaling)
                                    mm_fl = {
                                        'MIN_FIX': safe(_nm.get('MIN_FIX'), 0),
                                        'MAX_FIX': safe(_nm.get('MAX_FIX'), 0),
                                    }
                                    row_nat_model = safe(_nm.get('NAT_MODEL'), 0)
                                    row_dim_key = _dk
                                    row_dim_type = _dt
                                else:
                                    # category not in this period's National Model -> no fixtures
                                    mm_fl = {'MIN_FIX': 0, 'MAX_FIX': 0}
                                    row_nat_model = 0
                            else:
                                # No period selected -> use the base SPACE_PLAN_MIN_MAX master
                                mm_fl = {
                                    'MIN_FIX': mm_raw['MIN_FIX'] * fl_frac,
                                    'MAX_FIX': mm_raw['MAX_FIX'] * fl_frac,
                                }

                            # An unplaced row has no floor to fit anything on, so its
                            # bounds are zero. Without this, STAGE 09's
                            # max(MIN_FIX, min(MAX_FIX, RAW_FIX)) would hand it MIN_FIX
                            # fixtures on a floor that does not exist, and STAGE 10 would
                            # then balance a phantom floor down toward that same MIN.
                            # Zeroing the BOUNDS rather than patching the result keeps one
                            # rule: this is the same form STAGE 08 already uses for a
                            # category absent from the period's National Model.
                            if floor.get('_UNPLACED'):
                                mm_fl = {'MIN_FIX': 0, 'MAX_FIX': 0}
                                row_nat_model = 0

                            pm_data = (pm_map.get(MAJ_CAT or '', {}).get(ssn) or
                                       pm_map.get('', {}).get(ssn) or
                                       {'ACP': 0, 'ASP': 0, 'DENSITY_7FT': 0, 'ACC_DENSITY': 0,
                                        'BOOK_FOLD_DENSITY': 0,
                                        'MAJ_CAT_ST': '', 'BOOK_FOLD_CAT': ''})

                            # Per month, for TTL_SALES_4M and `_MONTHLY` below;
                            # the seasons come ready-averaged.
                            row_monthly = (monthly_map.get(st_cd, {}).get(div, {})
                                          .get(sub_div, {}).get(mc, {}).get(ssn, {}))
                            s1, s2, s3 = season_map.get((st_cd, div, sub_div, mc, ssn),
                                                        _ZERO_SSN)

                            # Old fix
                            old_fix_st = old_fix_map.get(st_cd, {}).get(FL, {}).get(div, {}).get(sub_div, {})
                            OLD_FIX = safe(
                                (old_fix_st.get(mc) or {}).get(ssn) or
                                (old_fix_st.get('_ALL') or {}).get(ssn),
                                0
                            )

                            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                            # STAGE 09 · RAW_FIX → CONSTRAINED_FIX
                            #   WHAT : RAW_FIX = floor div budget × season share
                            #          (unconstrained); then clamp to MIN/MAX.
                            #          A 0-sales category → RAW 0 → clamps up to MIN.
                            #   CHANGE HERE TO : change the raw allocation or the
                            #                    clamp rule.
                            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                            # MODEL CONSUMPTION % — UPC stores consume the FULL model.
                            # A store still under construction has no trading history for a
                            # consumption share to be measured from, so it is fitted to 100%
                            # of the national model rather than a fraction of it.
                            #
                            # Set HERE, at the single point where model_cons is resolved, so
                            # every consumer follows: MODEL_PCT and MODEL_CONS_PCT on the row,
                            # FIX_MODEL_CONS below, min_fit_fix (-> REV-1), and the MODEL %
                            # column in attach_derived_columns. Overriding it in only one of
                            # those would leave a UPC store consuming the whole model in one
                            # calculation and half of it in the next.
                            #
                            # Overrides the master deliberately: SPACE_PLAN_MODEL_CONS holds
                            # 0.5 for every one of its 2,532 rows, and a share is meaningless
                            # until the store trades. Same STAT test as UPC_NEW_STORE below.
                            if (floor.get('STAT') or '').strip().upper() == 'UPC':
                                model_cons = 1.0
                            else:
                                model_cons = model_cons_map.get(st_cd, {}).get(ssn, 0.5)
                            RAW_FIX         = new_fix_fl_div * ssn_share
                            CONSTRAINED_FIX = max(mm_fl['MIN_FIX'], min(mm_fl['MAX_FIX'], RAW_FIX))

                            _min_fix_row = mm_fl['MIN_FIX']
                            _max_fix_row = mm_fl['MAX_FIX']
                            _nat_model_val = safe(row_nat_model, 0)
                            _ssn_u = (ssn or '').strip().upper()
                            _div_u = (div or '').strip().upper()
                            _seg_u = (SEG or '').strip().upper()

                            # The GM bounds — all four REV columns below read them, so they are
                            # resolved once here. From SPACE_PLAN_GM_MIN_MAX_MONTH (see _gm_vals),
                            # used RAW: the old × fl_frac scaling shrank them below MIN/MAX_FIX on
                            # every multi-floor store, so they never bound.
                            _gm_mm          = _gm_vals(MAJ_CAT)
                            if gm_minmax_from_nat_model:
                                # GM MIN / GM MAX = this row's SPACE_PLAN_NAT_MODEL MIN_FIX /
                                # MAX_FIX (same MAJ_CAT x DIM_KEY match as STAGE 08, raw).
                                # Blank when the category has no National Model row. The two
                                # DIMAPUR values stay from SPACE_PLAN_GM_MIN_MAX_MONTH.
                                _gm_mm = dict(_gm_mm)
                                _gm_mm['GM_MIN'] = None if _nm is None else _nm.get('MIN_FIX')
                                _gm_mm['GM_MAX'] = None if _nm is None else _nm.get('MAX_FIX')
                            _gm_min_row     = safe(_gm_mm.get('GM_MIN'), 0)
                            _gm_min_dim_row = safe(_gm_mm.get('GM_MIN_DIMAPUR'), 0)

                            # REV_MIN_FIX_1 — FixtureCore_2026-07-30_AUG-26_V2 col AQ:
                            #   =IF(OR(SSN="OC", DIV="GM_W"), MAX(MIN_FIX, GM_MIN_DIMAPUR),
                            #      IF(SEG="GM",              MAX(MIN_FIX, GM_MIN_DIMAPUR),
                            #         IF(ST_TTL_FIX>=300, 1, 0.5) * MAX(MIN_FIX, GM_MIN_DIMAPUR)))
                            #   V2 lifted the base from plain MIN_FIX to MAX(MIN_FIX, GM MIN
                            #   DIMAPUR) in EVERY branch — the Dimapur minimum now floors the row
                            #   before the <300-store halving, so a small store can no longer be
                            #   halved below the Dimapur bound.
                            #   The sheet's nested IF($T<=0.0625,$T,$T) still collapses to MIN_FIX,
                            #   so MAX($T,AK,$T) is just MAX(MIN_FIX, GM_MIN_DIMAPUR) and both GM
                            #   sub-branches are identical.
                            _min_fix_base = max(_min_fix_row, _gm_min_dim_row)
                            if _ssn_u == 'OC' or _div_u == 'GM_W' or _seg_u == 'GM':
                                REV_MIN_FIX_1 = _min_fix_base
                            else:
                                REV_MIN_FIX_1 = (1 if ST_TTL_FIX >= 300 else 0.5) * _min_fix_base

                            # REV_MIN_FIX_2 — FixtureCore_2026-07-30_AUG-26 col AS:
                            #   =MAX(Min Fix, GM MIN, GM MIN DIMAPUR)
                            #   The exact MIN-side mirror of REV MAX-FIX 2 below (AT = MAX(Max Fix,
                            #   GM MAX, GM MAX DIMAPUR)) — the workbook interleaves the four GM
                            #   columns AI..AL as MIN, MAX, MIN_DIM, MAX_DIM precisely so the two
                            #   formulas are one column apart.
                            #   REPLACES the previous expression, which was a duplicate of
                            #   REV MAX-FIX 1 (IF SEG=GM -> MAX_FIX, else MAX(NAT_MODEL, MAX_FIX,
                            #   floor-of-2)) and so keyed off MAX_FIX and the model rather than the
                            #   MIN side at all. NOTE: the AUG-26 sheet's own pasted values still
                            #   carry that old output (they match it on 1950/1950 rows) — the
                            #   formula in its row 6 is the newer statement of intent, exactly as
                            #   with the EL/ES rounding step.
                            REV_MIN_FIX_2 = max(_min_fix_row, _gm_min_row, _gm_min_dim_row)

                            # REV_MAX_FIX_1 — FixtureCore_2026-07-30_AUG-26_V2 col AR:
                            #   =IF(SEG="GM", MAX(MAX_FIX, GM_MAX_DIMAPUR),
                            #      MAX( IF(NAT>10,1,IF(NAT>5,1,1)) * NAT,   # ladder is 1× either way
                            #           MAX_FIX,
                            #           MAX(,IF(ST_AREA>=13500,100%,100%)) * MAX_FIX,   # = MAX_FIX again
                            #           IF(MAX_FIX+NAT>0, 0, 2) ))
                            #   The floor of 2 applies only when the category has NEITHER a max
                            #   NOR a model. (Was keyed off NAT_MODEL>0 alone, which wrongly
                            #   lifted rows that had a real MAX_FIX below 2 up to 2.)
                            #   V2 lifted the GM branch to MAX(MAX_FIX, GM MAX DIMAPUR). Note the
                            #   asymmetry with REV MIN-FIX 1, which takes its Dimapur bound in ALL
                            #   branches: here only the GM branch does. That is what the sheet says
                            #   — the non-GM branch already maxes against the national model.
                            _gm_max_dim_row = safe(_gm_mm.get('GM_MAX_DIMAPUR'), 0)
                            if _seg_u == 'GM':
                                REV_MAX_FIX_1 = max(_max_fix_row, _gm_max_dim_row)
                            else:
                                _floormx = 0 if (_max_fix_row + _nat_model_val) > 0 else 2
                                REV_MAX_FIX_1 = max(_nat_model_val, _max_fix_row, _floormx)

                            # REV_MAX_FIX_2 — computed (Excel-ported, ST-MAJCAT col BP):
                            #   =MAX(MAX_FIX, GM_MAX, GM_MAX_DIMAPUR)
                            #   The base max lifted to whichever GM override is largest; no SEG
                            #   branch and no model term. A category with no GM override reads
                            #   NULL -> 0, so this degrades to plain MAX_FIX.
                            #   Same source and same RAW treatment as the MIN pair above.
                            #   _gm_max_dim_row is already resolved for REV MAX-FIX 1's GM branch.
                            _gm_max_row     = safe(_gm_mm.get('GM_MAX'), 0)
                            REV_MAX_FIX_2 = max(_max_fix_row, _gm_max_row, _gm_max_dim_row)

                            ttl_sales_4m = sum((row_monthly.get(m) or {}).get('MQ', 0) for m in last_4_months)

                            floor_sub_rows.append({
                                'PLAN_DT': plan_dt, 'ST_CD': st_cd,
                                # per-month {FY_MONTH: {MQ, MV}} — used to emit month-wise rows on save; stripped before JSON
                                '_MONTHLY': {m: {'MQ': d.get('MQ', 0), 'MV': d.get('MV', 0)} for m, d in (row_monthly or {}).items()},
                                'ST_NM': floor.get('ST_NM', ''),
                                'ST_OP_DATE': floor.get('OP_DT'),
                                'FL': FL, 'STAT': floor.get('STAT', ''),
                                'STATE': floor.get('STATE', ''), 'SEG': SEG,
                                'MODEL_STATUS': store_model_status.get(st_cd),
                                'DIV': div, 'SUB_DIV': sub_div, 'MAJ_CAT': MAJ_CAT, 'SSN': ssn,
                                'LYSP_SALE_Q': LYSP_SALE_Q, 'LYSP_SALE_V': LYSP_SALE_V,
                                'LYSP_STK_Q': LYSP_STK_Q, 'LYSP_STK_V': LYSP_STK_V, 'LYSP_GM_V': LYSP_GM_V,
                                'INSTALLED_FIX': INSTALLED_FIX, 'FL_AREA': FL_AREA,
                                'ST_AREA': ST_AREA, 'ST_TTL_FIX': ST_TTL_FIX,
                                'MIN_FIX': mm_fl['MIN_FIX'], 'MAX_FIX': mm_fl['MAX_FIX'],
                                'MODEL_CONS_PCT': model_cons, 'APF': APF,
                                'BGT_FIX_FRAC': st_frac_map.get(div, 0),
                                'BGT_FIX_ABS': bgt_abs_div, 'INPUT_FIX': None,
                                'BGT_FIX_ADJ': bgt_adj_div,
                                'NEW_FIX_MENS': fl_mens, 'NEW_FIX_LADIES': fl_ladies,
                                'NEW_FIX_KIDS': fl_kids, 'NEW_FIX_GM': fl_gm,
                                'TAG_FIX_PRE_ADJ': 0, 'BAL_FIX_PRE_ADJ': 0,
                                'BAL_FIX_PRE_ADJ_PCT': 0, 'BAL_FIX_PRE_ADJ_NEG': 0,
                                'BAL_FIX_PRE_ADJ_POS': 0, 'TAG_FIX_ADJ': 0,
                                'BAL_FIX_ADJ': 0, 'BAL_FIX_ADJ_PCT': 0, 'DIFF': None,
                                'FIX_CONT_PCT_MENS':   safe_div(fl_mens,   fl_main),
                                'FIX_CONT_PCT_LADIES': safe_div(fl_ladies, fl_main),
                                'FIX_CONT_PCT_KIDS':   safe_div(fl_kids,   fl_main),
                                'FIX_CONT_PCT_GM':     safe_div(fl_gm,     fl_main),
                                'SALE_CONT_PCT_MENS':   safe_div(st_lysp_mens,   st_lysp_main),
                                'SALE_CONT_PCT_LADIES': safe_div(st_lysp_ladies, st_lysp_main),
                                'SALE_CONT_PCT_KIDS':   safe_div(st_lysp_kids,   st_lysp_main),
                                'SALE_CONT_PCT_GM':     safe_div(st_lysp_gm,     st_lysp_main),
                                'LYSP_SUBDIV_SHARE': lysp_subdiv_share,
                                'RAW_FIX': RAW_FIX, 'CONSTRAINED_FIX': CONSTRAINED_FIX,
                                'FIX_SUBDIV': 0, 'FIX_MODEL_CONS': 0,
                                'ACP': pm_data['ACP'], 'ASP': pm_data['ASP'],
                                'DENSITY_7FT': pm_data['DENSITY_7FT'],
                                'ACC_DENSITY': pm_data['ACC_DENSITY'],
                                'BOOK_FOLD_DENSITY': pm_data.get('BOOK_FOLD_DENSITY', 0),
                                'MAJ_CAT_ST': pm_data['MAJ_CAT_ST'], 'FINAL_FLR': FL,
                                'NON_GM_ST': store_cat.get('NON_GM_ST', 0),
                                'NON_GM_ST_CAT': store_cat.get('NON_GM_ST_CAT'),
                                'MO_ST_ONLY': store_cat.get('MO_ST_ONLY', 0),
                                'MO_ST_CAT_LIST': store_cat.get('MO_ST_CAT_LIST'),
                                'DIMAPUR_MODEL_ST': store_cat.get('DIMAPUR_MODEL_ST', 0),
                                # Category-grain — from MASTER_HIGH_ROI_CAT by MAJ_CAT.
                                'HIGH_ROI_CAT': high_roi_map.get(MAJ_CAT or '') or None,
                                # Store-grain flag — from ST_MASTER.BK_FLD_STATUS (merged into
                                # store_cat_records by the caller).
                                'BOOK_FOLD_ST': store_cat.get('BOOK_FOLD_ST', 0),
                                # Category-grain flag — from PRODUCT_MASTER.BOOK_FOLD_CAT.
                                'BOOK_FOLD_CAT': pm_data.get('BOOK_FOLD_CAT') or None,
                                'NON_STR_CAP_ST': store_cat.get('NON_STR_CAP_ST', 0),
                                'BGT_STR': store_cat.get('BGT_STR'),
                                # All FOUR GM values: SPACE_PLAN_GM_MIN_MAX_MONTH by MAJ_CAT for
                                # the first plan month (_gm_vals above). Used RAW — no fl_frac —
                                # see the note on gm_month_map. None is preserved (blank) rather
                                # than collapsing to 0, so "no bound" still reads differently
                                # from "a bound of 0"; safe() converts the DECIMAL to float.
                                'GM_MIN': None if _gm_mm.get('GM_MIN') is None else safe(_gm_mm['GM_MIN'], 0),
                                'GM_MAX': None if _gm_mm.get('GM_MAX') is None else safe(_gm_mm['GM_MAX'], 0),
                                'GM_MIN_DIMAPUR': None if _gm_mm.get('GM_MIN_DIMAPUR') is None else safe(_gm_mm['GM_MIN_DIMAPUR'], 0),
                                'GM_MAX_DIMAPUR': None if _gm_mm.get('GM_MAX_DIMAPUR') is None else safe(_gm_mm['GM_MAX_DIMAPUR'], 0),
                                'GM_LISTING': mm_raw.get('GM_LISTING'),
                                'NAT_MODEL': mm_raw.get('NAT_MODEL', 0),
                                'NAT_MODEL_VAL': row_nat_model,
                                'DIM_KEY': row_dim_key,
                                'DIM_TYPE': row_dim_type,
                                # Matched on MAJ_CAT (+ plan year/months in the query).
                                # Populated for EVERY store — the source has no store dimension;
                                # only the IS_DIMAPUR_MODEL='Y' stores consume it in NAT MODEL.
                                # Falls back to the (unusable) min-max BIT only when the
                                # master has no row for this category.
                                'DIMAPUR_MODEL': dimapur_model_map.get(
                                    MAJ_CAT or '', safe(mm_raw.get('DIMAPUR_MODEL'), 0)),
                                'NAT_NEW_MODEL': mm_raw.get('NAT_NEW_MODEL', 0),
                                'REV_MIN_FIX_1': REV_MIN_FIX_1,
                                'REV_MAX_FIX_1': REV_MAX_FIX_1,
                                'REV_MIN_FIX_2': REV_MIN_FIX_2,
                                'REV_MAX_FIX_2': REV_MAX_FIX_2,
                                'OLD_FIX': OLD_FIX,
                                'TTL_SALES_Q_4M': ttl_sales_4m,
                                'S1_SALE_Q_AVG': s1['MQ'], 'S1_SALE_V_AVG': s1['MV'],
                                'S1_GM_V_AVG': 0, 'S1_GM_PCT': 0,
                                'S2_SALE_Q_AVG': s2['MQ'], 'S2_SALE_V_AVG': s2['MV'],
                                'S2_GM_V_AVG': 0, 'S2_GM_PCT': 0,
                                'S3_SALE_Q_AVG': s3['MQ'], 'S3_SALE_V_AVG': s3['MV'],
                                'S3_GM_V_AVG': 0, 'S3_GM_PCT': 0,
                                'ALGO_1': RAW_FIX, 'ALGO_2': CONSTRAINED_FIX,
                                'INT_FIX_1': 0, 'INT_FIX_2': 0, 'FINAL_FIX_WO_GM': 0,
                                'FINAL_ST_MODEL_FIX': 0, 'FLR_BLC_APP': 0,
                                'DISP_PCT': 0, 'STR_FIX_4M': None, 'ALGO_FIX': 0,
                                'ALGO_FIX_STR_CAP': 0, 'FIX_DEC_STR_CAP': 0,
                                'FIX_INC': 0, 'FIX_DEC': 0,
                                'DNSTY_BOOK_FOLD': 0, 'DNSTY_NRML': 0, 'FINAL_DNSTY': 0,
                                'BASE_PSF_ACH_PCT': 0, 'PER_FIX_STK_PSF': 0,
                                'MIN_FLR_PSF_ACH_PCT': 0,
                                'MODEL_PCT': model_cons, 'MIN_ST_FITMENT_FIX': 0,
                                'MIN_ST_FITMENT_FIX_ROFF': 0, 'MIN_ST_FITMENT_WITH_MIN': 0,
                                'REV_0': None, 'REV_1': None, 'REV_2': None, 'REV_3': None,
                                'MIN_FIX_AT_FLR': mm_fl['MIN_FIX'], 'FLR_FIX_DIFF': 0,
                                'FINAL_ALGO_FIX': 0, 'BM_INPUT': None, 'REMARKS': None,
                                'SUBDIV_FIX_FINAL': 0, 'FINAL_FIX_INT': 0, 'FINAL_FIX_ROFF': 0,
                                'ALGO_FIX_MAX_CAP': 0, 'ALGO_FIX_STR_CAP_V2': 0,
                                'ALGO_4_FIX': 0, 'ADD_FIX_TAGGED': 0,
                                'MIN_FIX_TO_ALLOT': mm_fl['MIN_FIX'],
                                'TAGGED_FIX': 0, 'FINAL_FIX_GM_INC': 0, 'FINAL_FIX_WITH_INC': 0,
                                'INITIAL_DISP_Q': 0, 'INITIAL_DENSITY_CONS_PCT': 0,
                                'DISP_PCT_NM_SALES': 0, 'FINAL_DENSITY_CONS_PCT': 0,
                                'FINAL_DISP_QTY': 0, 'OLD_VS_NEW': 0, 'OLD_VS_NEW_PCT': 0,
                                'OLD_FIX_ST': 0, 'NEW_FIX_ST': 0,
                                'S1_FIX_CONT_PCT': 0, 'S1_SALE_CONT_PCT': 0,
                                'S1_GP_PSF': 0, 'S1_FLR_GP_PSF': 0,
                                'S1_ALGO_INI': RAW_FIX, 'S1_ALGO_FIN': CONSTRAINED_FIX, 'S1_AUTO_FIX': 0,
                                'S2_FIX_CONT_PCT': 0, 'S2_SALE_CONT_PCT': 0,
                                'S2_GP_PSF': 0, 'S2_FLR_GP_PSF': 0,
                                'S2_ALGO_INI': RAW_FIX, 'S2_ALGO_FIN': CONSTRAINED_FIX, 'S2_AUTO_FIX': 0,
                                'S3_FIX_CONT_PCT': 0, 'S3_SALE_CONT_PCT': 0,
                                'S3_GP_PSF': 0, 'S3_FLR_GP_PSF': 0,
                                'S3_ALGO_INI': RAW_FIX, 'S3_ALGO_FIN': CONSTRAINED_FIX, 'S3_AUTO_FIX': 0,
                            })

            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            # STAGE 10 · Floor balance  (floor total = INSTALLED_FIX)
            #   WHAT : BAL_PRE = INSTALLED_FIX − Σ CONSTRAINED_FIX.
            #          Surplus → add toward MAX (∝ RAW_FIX); deficit → remove
            #          from rows with slack above MIN. Result = FIX_SUBDIV.
            #   CHANGE HERE TO : change how a floor is balanced to capacity.
            # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
            # ── Balance adjustment per floor ───────────────────────────
            TAG_PRE = sum(r['CONSTRAINED_FIX'] for r in floor_sub_rows)
            BAL_PRE = INSTALLED_FIX - TAG_PRE
            BAL_NEG = min(0, BAL_PRE)
            BAL_POS = max(0, BAL_PRE)
            fix_subdiv_arr = [r['CONSTRAINED_FIX'] for r in floor_sub_rows]

            if abs(BAL_PRE) > 0.001:
                if BAL_PRE > 0:
                    total_raw = sum(r['RAW_FIX'] for r in floor_sub_rows)
                    if total_raw > 0:
                        rem = BAL_PRE
                        for i, r in enumerate(floor_sub_rows):
                            target = r['CONSTRAINED_FIX'] + BAL_PRE * (r['RAW_FIX'] / total_raw)
                            fix_subdiv_arr[i] = min(r['MAX_FIX'], target)
                            rem -= (fix_subdiv_arr[i] - r['CONSTRAINED_FIX'])
                        if rem > 0.001:
                            el = [(i, r['MAX_FIX'] - fix_subdiv_arr[i])
                                  for i, r in enumerate(floor_sub_rows)
                                  if r['MAX_FIX'] - fix_subdiv_arr[i] > 0]
                            tc = sum(cap for _, cap in el)
                            if tc > 0:
                                for i, cap in el:
                                    fix_subdiv_arr[i] += min(cap, rem * (cap / tc))
                else:
                    abs_bal = abs(BAL_PRE)
                    el = [(i, r['CONSTRAINED_FIX'] - r['MIN_FIX'])
                          for i, r in enumerate(floor_sub_rows)
                          if r['CONSTRAINED_FIX'] - r['MIN_FIX'] > 0]
                    ts = sum(slack for _, slack in el)
                    if ts > 0:
                        for i, slack in el:
                            fix_subdiv_arr[i] = (floor_sub_rows[i]['CONSTRAINED_FIX']
                                                  - min(slack, abs_bal * (slack / ts)))

            TAG_ADJ = sum(fix_subdiv_arr)
            BAL_ADJ = INSTALLED_FIX - TAG_ADJ

            # ── Post-balance: fill all computed columns (STAGES 11–15) ──
            for i, r in enumerate(floor_sub_rows):
                r['TAG_FIX_PRE_ADJ']     = TAG_PRE
                r['BAL_FIX_PRE_ADJ']     = BAL_PRE
                r['BAL_FIX_PRE_ADJ_PCT'] = safe_div(BAL_PRE, INSTALLED_FIX)
                r['BAL_FIX_PRE_ADJ_NEG'] = BAL_NEG
                r['BAL_FIX_PRE_ADJ_POS'] = BAL_POS
                r['TAG_FIX_ADJ']         = TAG_ADJ
                r['BAL_FIX_ADJ']         = BAL_ADJ
                r['BAL_FIX_ADJ_PCT']     = safe_div(BAL_ADJ, INSTALLED_FIX)
                r['FIX_SUBDIV']          = fix_subdiv_arr[i]
                r['FIX_MODEL_CONS']      = fix_subdiv_arr[i] * r['MODEL_CONS_PCT']

                r['INT_FIX_1']           = r['FIX_SUBDIV']
                r['INT_FIX_2']           = round(r['FIX_SUBDIV'])
                r['FLR_BLC_APP']         = BAL_ADJ

                # ━━━ STAGE 11 · Store-capacity pass ━━━━━━━━━━━━━━━━━━━━
                #   WHAT : ALGO_FIX = round(FIX_SUBDIV); if the store has a
                #          BGT_STR cap (and isn't NON_STR_CAP_ST), cap it at
                #          round(BGT_STR × row LYSP share).
                #   CHANGE HERE TO : change the demand/budget capacity limit.
                ALGO_FIX                 = round(r['FIX_SUBDIV'])
                r['ALGO_FIX']            = ALGO_FIX
                bgt_str                  = safe(r.get('BGT_STR'))
                row_share                = safe_div(r['LYSP_SALE_V'], st_all_v)
                str_cap = (ALGO_FIX if (r.get('NON_STR_CAP_ST') or not bgt_str)
                           else min(ALGO_FIX, round(bgt_str * row_share)))
                r['ALGO_FIX_STR_CAP']    = str_cap
                r['STR_FIX_4M']          = round(bgt_str * row_share) if bgt_str else None
                r['FIX_DEC_STR_CAP']     = ALGO_FIX - str_cap
                r['FIX_INC']             = max(0, ALGO_FIX - r['CONSTRAINED_FIX'])
                r['FIX_DEC']             = max(0, r['CONSTRAINED_FIX'] - ALGO_FIX)
                r['FINAL_FIX_WO_GM']     = ALGO_FIX

                # ━━━ STAGE 12 · Model-fitment floor ━━━━━━━━━━━━━━━━━━━━
                #   WHAT : ensure enough fixtures to display the model range:
                #          MIN_ST_FITMENT_WITH_MIN = max(MIN_FIX,
                #            round(ALGO_FIX × MODEL_CONS_PCT × 2)).  (= REV_1)
                #   CHANGE HERE TO : change the model-display minimum.
                min_fit_fix              = ALGO_FIX * r['MODEL_CONS_PCT'] * 2
                r['MIN_ST_FITMENT_FIX']      = min_fit_fix
                r['MIN_ST_FITMENT_FIX_ROFF'] = round(min_fit_fix)
                r['MIN_ST_FITMENT_WITH_MIN'] = max(r['MIN_FIX'], r['MIN_ST_FITMENT_FIX_ROFF'])
                r['FINAL_ST_MODEL_FIX']  = r['MIN_ST_FITMENT_WITH_MIN']
                r['REV_0']               = r['CONSTRAINED_FIX']
                r['REV_1']               = r['MIN_ST_FITMENT_WITH_MIN']
                r['REV_2']               = str_cap
                r['FLR_FIX_DIFF']        = ALGO_FIX - r['MIN_FIX_AT_FLR']
                # ━━━ STAGE 13 · FINAL_ALGO_FIX / FINAL_FIX_ROFF (Floor Fix) ━
                #   WHAT : the recommendation = max(model-fitment, store-cap).
                #          FINAL_FIX_ROFF = round(FINAL_ALGO_FIX) is the headline
                #          "Floor Fix"; INPUT_FIX is seeded to it for planners.
                #   CHANGE HERE TO : change how the final fixture count is chosen.
                r['FINAL_ALGO_FIX']      = max(r['MIN_ST_FITMENT_WITH_MIN'], str_cap)
                r['REV_3']               = r['FINAL_ALGO_FIX']
                r['INPUT_FIX']           = r['FINAL_ALGO_FIX']

                r['SUBDIV_FIX_FINAL']    = r['FIX_SUBDIV']
                r['FINAL_FIX_INT']       = r['FINAL_ALGO_FIX']
                r['FINAL_FIX_ROFF']      = round(r['FINAL_ALGO_FIX'])
                r['ALGO_FIX_MAX_CAP']    = min(ALGO_FIX, r['MAX_FIX'])
                r['ALGO_FIX_STR_CAP_V2'] = str_cap
                r['ALGO_4_FIX']          = str_cap
                r['ADD_FIX_TAGGED']      = max(0, r['FINAL_ALGO_FIX'] - ALGO_FIX)
                r['TAGGED_FIX']          = r['FINAL_ALGO_FIX']
                r['FINAL_FIX_GM_INC']    = r['FINAL_ALGO_FIX']
                r['FINAL_FIX_WITH_INC']  = r['FINAL_ALGO_FIX']

                # ━━━ STAGE 14 · Density & display quantity ━━━━━━━━━━━━━
                #   WHAT : the density block (ST-MAJCAT cols BA / AZ / BC / BD / BE),
                #          PSF achievement, and display qty.
                #   CHANGE HERE TO : change density / display-qty maths.
                #
                # Density block — ported from the workbook:
                #   DNSTY NRML      (BA) = PRODUCT_MASTER.DENSITY_7FT        <- the normal density
                #   DNSTY BOOK FOLD (AZ) = PRODUCT_MASTER.BOOK_FOLD_DENSITY
                #   FINAL DNSTY     (BC) = IF(AND(ST_AREA<10000, BOOK FOLD="YES"), AZ, BA)
                #   PER FIX STK-PSF (BD) = FINAL DNSTY x ACP / APF
                #   MIN FLR-PSF ACH%(BE) = banded on PER FIX STK-PSF x HIGH_ROI_CAT
                # Previously DNSTY_NRML was ACC_DENSITY and DNSTY_BOOK_FOLD a hardcoded
                # ACC_DENSITY x 1.2 — neither appears anywhere in the workbook.
                r['DNSTY_NRML']      = r['DENSITY_7FT']
                r['DNSTY_BOOK_FOLD'] = r.get('BOOK_FOLD_DENSITY', 0)
                r['FINAL_DNSTY']     = (r['DNSTY_BOOK_FOLD']
                                        if (ST_AREA < 10000 and r.get('BOOK_FOLD_ST'))
                                        else r['DNSTY_NRML'])
                r['PER_FIX_STK_PSF'] = safe_div(r['FINAL_DNSTY'] * r['ACP'], APF)
                _psf  = r['PER_FIX_STK_PSF']
                _hroi = (r.get('HIGH_ROI_CAT') or '').strip().upper()
                if _hroi in ('FEB TO JUN', 'FEB TO OCT'):
                    r['MIN_FLR_PSF_ACH_PCT'] = 1.10 if _psf > 1800 else (1.00 if _psf > 1600 else 0.90)
                else:
                    r['MIN_FLR_PSF_ACH_PCT'] = 1.20 if _psf > 1800 else (1.10 if _psf > 1600 else 1.00)

                # Display quantity / GP-PSF stay on the ACCESSORIES density they have always
                # used. Their workbook sources (HY / IB / IE) are not yet verified, so the
                # FINAL_DNSTY redefinition above is deliberately NOT allowed to leak into
                # them — that would silently move the headline display-plan output.
                _disp_dnsty = (r['ACC_DENSITY'] * 1.2 if r.get('BOOK_FOLD_ST') else r['ACC_DENSITY'])
                r['DISP_DNSTY']                = _disp_dnsty
                r['BASE_PSF_ACH_PCT']          = safe_div(ALGO_FIX * _disp_dnsty, FL_AREA)
                r['INITIAL_DISP_Q']            = r['FINAL_ALGO_FIX'] * _disp_dnsty
                r['INITIAL_DENSITY_CONS_PCT']  = _disp_dnsty
                r['DISP_PCT']                  = safe_div(r['FINAL_ALGO_FIX'] * _disp_dnsty, FL_AREA)
                r['DISP_PCT_NM_SALES']         = (safe_div(r['INITIAL_DISP_Q'], r['TTL_SALES_Q_4M'])
                                                   if r.get('TTL_SALES_Q_4M') else 0)
                r['FINAL_DENSITY_CONS_PCT']    = _disp_dnsty
                r['FINAL_DISP_QTY']            = r['INITIAL_DISP_Q']

                r['OLD_VS_NEW']          = r['FINAL_FIX_ROFF'] - safe(r.get('OLD_FIX'))
                r['OLD_VS_NEW_PCT']      = safe_div(r['OLD_VS_NEW'], safe(r.get('OLD_FIX')) or 1)

                # ━━━ STAGE 15 · Season analytics (S1 / S2 / S3) ━━━━━━━━
                #   WHAT : per-season auto-fix + GP-PSF using the season
                #          windows S1=Aug–Dec, S2=Feb–Jun, S3=Jul+Jan.
                #   CHANGE HERE TO : change season windows / season metrics.
                r['S1_ALGO_FIN'] = r['ALGO_2'];  r['S1_AUTO_FIX'] = r['FINAL_ALGO_FIX']
                r['S2_ALGO_FIN'] = r['ALGO_2'];  r['S2_AUTO_FIX'] = r['FINAL_ALGO_FIX']
                r['S3_ALGO_FIN'] = r['ALGO_2'];  r['S3_AUTO_FIX'] = r['FINAL_ALGO_FIX']

                fa = r['FINAL_ALGO_FIX'] or 1
                fd = r.get('DISP_DNSTY') or 1     # accessories density — see STAGE 14 note
                r['S1_GP_PSF'] = safe_div(r['S1_SALE_V_AVG'], fa * fd)
                r['S2_GP_PSF'] = safe_div(r['S2_SALE_V_AVG'], fa * fd)
                r['S3_GP_PSF'] = safe_div(r['S3_SALE_V_AVG'], fa * fd)

            st_rows.extend(floor_sub_rows)

        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        # STAGE 16 · Store totals + STORE_DIV_MODEL + floor GP-PSF
        #   WHAT : runs after every floor of the store is built.
        #          NEW_FIX_ST / OLD_FIX_ST totals; and
        #          STORE_DIV_MODEL = (row NAT_MODEL / floor Σ NAT_MODEL)
        #                            × floor INSTALLED_FIX  (sums to INSTALLED_FIX).
        #   CHANGE HERE TO : change store-level rollups / STORE_DIV_MODEL.
        # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        # ── Post-store: store-level totals + floor-level GP PSF ──
        st_new_fix = sum(safe(r.get('FINAL_FIX_ROFF')) for r in st_rows)
        st_old_fix = sum(safe(r.get('OLD_FIX')) for r in st_rows)

        floor_gp_map = {}
        for floor in floors:
            fl = floor['FL']
            fl_area = safe(floor.get('FL_AREA')) or 1
            fl_rows = [r for r in st_rows if r['FL'] == fl]
            floor_gp_map[fl] = {
                's1v': sum(safe(r.get('S1_SALE_V_AVG')) for r in fl_rows),
                's2v': sum(safe(r.get('S2_SALE_V_AVG')) for r in fl_rows),
                's3v': sum(safe(r.get('S3_SALE_V_AVG')) for r in fl_rows),
                'totalFix': sum(safe(r.get('FINAL_ALGO_FIX')) for r in fl_rows),
                'natSum': sum(_adj_nat_model(r) for r in fl_rows),   # Σ FINAL NAT MODEL on the floor
                'area': fl_area,
            }

        for r in st_rows:
            r['NEW_FIX_ST'] = st_new_fix
            r['OLD_FIX_ST'] = st_old_fix

            # ST-FLR FIX = (FINAL NAT MODEL / floor's Σ FINAL NAT MODEL) × floor INSTALLED_FIX
            #   FINAL NAT MODEL already zeroes NA floors, KIDS-Winter, and swaps GM-Dimapur stores.
            _fg = floor_gp_map.get(r['FL'], {})
            _anm = _adj_nat_model(r)
            if _anm > 0:
                r['STORE_DIV_MODEL'] = safe_div(_anm, _fg.get('natSum', 0)) * safe(r.get('INSTALLED_FIX'))
            else:
                r['STORE_DIV_MODEL'] = 0

            # STORE_MIN_MAX_MODEL (NAT MODEL INT FIX-1) = clamp STORE_DIV_MODEL (ST-FLR FIX) into
            # the band — but 0 when STORE_DIV_MODEL is 0, so a row with no model allocation is
            # never lifted up to the minimum.
            #   =IF(ST-FLR FIX = 0, 0, MAX(REV MIN-FIX 1, MIN(REV MAX-FIX 1, ST-FLR FIX)))
            # The band is the REV-1 pair, NOT raw MIN_FIX / MAX_FIX. REV MIN-FIX 1 already carries
            # the <300-store halving and the GM/OC/GM_W exemptions, and (since AUG-26_V2) the
            # GM MIN DIMAPUR floor; REV MAX-FIX 1 carries the national-model lift and the GM MAX
            # DIMAPUR ceiling. Clamping to the raw pair ignored all of that and could hold a row
            # below a minimum the REV rules had already raised.
            if safe(r.get('STORE_DIV_MODEL')) == 0:
                r['STORE_MIN_MAX_MODEL'] = 0
            else:
                r['STORE_MIN_MAX_MODEL'] = max(safe(r.get('REV_MIN_FIX_1')),
                                             min(safe(r.get('REV_MAX_FIX_1')), safe(r.get('STORE_DIV_MODEL'))))

            # STORE_FINAL_ROFF_MODEL = STORE_MIN_MAX_MODEL rounded to the nearest step,
            #   where the step widens with size (round half up):
            #     0        -> 0
            #     < 0.125  -> MIN_FIX
            #     < 0.25   -> nearest 0.125
            #     < 0.50   -> nearest 0.25
            #     < 3      -> nearest 0.50
            #     >= 3     -> nearest 1
            # Rounds the CLAMPED figure (STORE_MIN_MAX_MODEL), not raw STORE_DIV_MODEL, so the
            # result respects the band. Rounding the unclamped value let this land outside it
            # (e.g. DIV 1.2813 with a max of 1.00 rounded to 1.50).
            # STORE_MIN_MAX_MODEL is computed just above and is 0 exactly when STORE_DIV_MODEL
            # is 0, so the zero guard below still short-circuits the same rows.
            # NOTE: that band is now [REV MIN-FIX 1, REV MAX-FIX 1], but the < 0.125 rung below
            # still returns raw MIN_FIX — deliberately left as-is, since it belongs to ST-NAT
            # MODEL rather than to this column. It is the one path that can now land outside the
            # band (raw MIN_FIX may sit either side of REV MIN-FIX 1); revisit together with
            # ST-NAT MODEL if the two should be consistent.
            _sdm = safe(r.get('STORE_MIN_MAX_MODEL'))
            def _rstep(v, step):
                import math
                return math.floor(v / step + 0.5) * step
            if _sdm == 0:
                r['STORE_FINAL_ROFF_MODEL'] = 0
            elif _sdm < 0.125:
                r['STORE_FINAL_ROFF_MODEL'] = safe(r.get('MIN_FIX'))
            elif _sdm < 0.25:
                r['STORE_FINAL_ROFF_MODEL'] = _rstep(_sdm, 0.125)
            elif _sdm < 0.50:
                r['STORE_FINAL_ROFF_MODEL'] = _rstep(_sdm, 0.25)
            elif _sdm < 3:
                r['STORE_FINAL_ROFF_MODEL'] = _rstep(_sdm, 0.50)
            else:
                r['STORE_FINAL_ROFF_MODEL'] = _rstep(_sdm, 1)

            fg = floor_gp_map.get(r['FL'], {'s1v': 0, 's2v': 0, 's3v': 0, 'totalFix': 1, 'area': 1})
            fd = r.get('DISP_DNSTY') or 1     # accessories density — see STAGE 14 note
            r['S1_FLR_GP_PSF'] = safe_div(fg['s1v'], (fg['totalFix'] or 1) * fd)
            r['S2_FLR_GP_PSF'] = safe_div(fg['s2v'], (fg['totalFix'] or 1) * fd)
            r['S3_FLR_GP_PSF'] = safe_div(fg['s3v'], (fg['totalFix'] or 1) * fd)

            total_sale_v = safe(r.get('S1_SALE_V_AVG')) + safe(r.get('S2_SALE_V_AVG')) + safe(r.get('S3_SALE_V_AVG'))
            r['S1_SALE_CONT_PCT'] = safe_div(r['S1_SALE_V_AVG'], total_sale_v)
            r['S2_SALE_CONT_PCT'] = safe_div(r['S2_SALE_V_AVG'], total_sale_v)
            r['S3_SALE_CONT_PCT'] = safe_div(r['S3_SALE_V_AVG'], total_sale_v)
            r['S1_FIX_CONT_PCT']  = safe_div(r['FINAL_ALGO_FIX'], fg['totalFix'] or 1)
            r['S2_FIX_CONT_PCT']  = r['S1_FIX_CONT_PCT']
            r['S3_FIX_CONT_PCT']  = r['S1_FIX_CONT_PCT']

        # STORE_FLOOR_BALANCE = floor INSTALLED_FIX − Σ STORE_FINAL_ROFF_MODEL on that floor.
        #   A pure Store × Floor figure, so it reads the SAME on every row of the floor — it does
        #   NOT depend on whether the row itself has a model. It used to be forced to 0 wherever
        #   STORE_DIV_MODEL was 0, which made one floor report two different balances: the real
        #   figure on modelled rows and 0 on rows whose category simply has no National Model
        #   value for the period. That 0 read as "this floor balances" when it meant "this row has
        #   no model". ST-FLR BAL (the final-allocation balance) never had the guard, so dropping
        #   it here also makes the two balance columns consistent.
        #   Nothing downstream consumes this column — it is a diagnostic on the model stage.
        floor_sfm_sum = {}
        for r in st_rows:
            floor_sfm_sum[r['FL']] = floor_sfm_sum.get(r['FL'], 0) + safe(r.get('STORE_FINAL_ROFF_MODEL'))
        for r in st_rows:
            r['STORE_FLOOR_BALANCE'] = safe(r.get('INSTALLED_FIX')) - floor_sfm_sum.get(r['FL'], 0)

        result_rows.extend(st_rows)

    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    # STAGE 17 · NEXT_4_TTL_BGT_SALE_BGT_Q  (STR CAP season-aware budget floor)
    #   WHAT : per row, for EVERY season including W —
    #            A = the season's CURRENT MONTH BGT sale Q × that month's % (default 50)
    #            B = Σ over the season's 4M months of max(BGT sale Q × VAT%, 0)
    #            value = MAX(A, B), BUT ONLY IF THE MIN CAP GATE PASSES — see below.
    #
    #          THE MIN CAP GATE (the modal's first tab, reference SOURCE 'MC'):
    #            g = MIN over the season's MIN CAP months of MAX(BGT sale Q × that month's %, 0)
    #            value = MAX(A, B) if g > 0 else 0
    #          The season ticks the months it must be selling in, each with its own % box
    #          (default 100). If ANY of them comes out at 0 for this store × category — no
    #          SALE_BGT_DATA row, a budget of 0, or a % of 0 — the store cap is not applied
    #          to the row and the column is 0. Tick Oct and Nov and a row needs both.
    #          IT IS A GATE, NOT A CEILING: g never becomes the value, so the % cannot
    #          scale the column down — it only decides whether MAX(A, B) survives. The
    #          per-month MAX(…, 0) mirrors B, so a negative budget cannot pass the gate.
    #          A season with NO MIN CAP months is NOT gated: g is undefined, and the column
    #          is MAX(A, B) exactly as it was before this tab existed. The gate is therefore
    #          off in TWO independent ways, and both are the pre-MIN-CAP behaviour:
    #            · the run picks no MIN CAP reference at all (strcap_mc_id null => this map
    #              is empty; the route does NOT fall back to "the latest MC", unlike 3M/4M);
    #            · a reference IS picked but ticks nothing for this row's season.
    #          Careful: 0 is NOT the same as "no gate". An empty season list means no gate;
    #          a ticked month that comes out at 0 means the gate FAILS.
    #          BGT sale Q = SALE_BGT_DATA.SALE_Q by ST_CD × MAJ_CAT × FY × FY_MONTH.
    #          CURRENT MONTH is whichever month the season has ticked on the 3M STR CAP
    #          grid — the planner picks it there from every month the budget table holds.
    #          More than one ticked → the largest wins (so a legacy multi-month 3M
    #          reference still resolves), which is why this is still a max over the list.
    #          THE PERCENTAGE *IS* THAT MONTH'S VAT BOX. There is no separate field: the
    #          per-month weight under the ticked month carries it, and _load_strcap gives
    #          the 3M grid a DEFAULT OF 50 where the 4M grid still defaults to 100. So A
    #          needs no extra factor here — _bqv has already applied it.
    #          A reference saved before this carried `mult` / `pct`; both are IGNORED, and
    #          its months resolve at the 50 default rather than reading 4 as 4%.
    #   WAS : MIN(A, B) with A = max_3m × MULT (default 4) and a flat 200 when max_3m ≤ 0.
    #         The column capped the store; it now floors it, so STR FIX NEXT 4MNTH binds
    #         on fewer rows. The 200 could not survive the flip — under MAX it returned
    #         200 on essentially every row.
    #   CHANGE HERE TO : alter the store-cap budget-sale formula.
    # ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    _bgt = bgt_q_map or {}
    _3m = strcap_3m or {}
    _4m = strcap_4m or {}
    _vat3 = strcap_3m_vat or {}
    _vat4 = strcap_4m_vat or {}
    _mc = strcap_mc or {}
    _vatmc = strcap_mc_vat or {}

    def _bq(st, cat, fm):
        return safe(_bgt.get((st, cat, str(fm[0]), int(fm[1]))))

    def _bqv(st, cat, fm, ssn, vmap):
        """The month's BGT sale Q scaled by its VAT. Absent from vmap → factor 1.0, so a
        reference saved before VAT existed behaves exactly as it always did. The 3M and 4M
        maps are passed in separately — they are independent references."""
        pct = safe(vmap.get((ssn, str(fm[0]), int(fm[1])), 100.0), 100.0)
        return _bq(st, cat, fm) * (pct / 100.0)

    # NOTE: the scaling lives here, NOT in _bq / bgt_q_map — the same map is read below for
    # BGT_M1_SALE_Q / BGT_M2_SALE_Q (feeding BGT STR and DISP% OF NM SALES), which must stay
    # raw. Baking VAT into the map would silently move those two columns as well.

    for r in result_rows:
        ssn = (r.get('SSN') or '').strip()
        # W IS NOT SHORT-CIRCUITED TO 0. Winter used to be excluded from the store cap
        # outright; it runs the same A / B / MAX as every other season.
        st = r.get('ST_CD'); cat = r.get('MAJ_CAT')
        # A = the CURRENT MONTH's BGT sale Q × its own %. The 'current month' is whichever
        #     month the season has ticked on the 3M STR CAP grid — chosen by the planner,
        #     NOT derived from plan_dt. Tick several and the largest wins, which is what
        #     keeps a multi-month 3M reference meaningful; tick one (the normal case) and
        #     the max IS that month. VAT still scales each month first.
        #     NO 200 FLOOR: it existed to stop a zero 3M max collapsing a MIN, and under
        #     MAX it would instead swamp every row (B runs ~1 on real data).
        #     _bqv already multiplies by the month's own weight — on the 3M grid that box
        #     IS the percentage (default 50), so there is nothing further to apply.
        A = max((_bqv(st, cat, fm, ssn, _vat3) for fm in (_3m.get(ssn) or [])), default=0)
        # B = Σ over the season's 4M months of max(BGT sale Q × VAT, 0)
        B = sum(max(_bqv(st, cat, fm, ssn, _vat4), 0) for fm in (_4m.get(ssn) or []))
        # THE MIN CAP GATE, each month scaled by its own % box first. `default=None` is
        # what separates "no months ticked" (no gate, keep MAX(A, B)) from "a ticked month
        # is 0" (gate fails, column 0) — a default of 0 would collapse the two and zero
        # every season that is not configured.
        _gate = min((max(_bqv(st, cat, fm, ssn, _vatmc), 0) for fm in (_mc.get(ssn) or [])),
                    default=None)
        # MAX, not MIN — the column is the LARGER of the current-month share and the
        # 4-month total, so it floors the store cap rather than capping it. The gate only
        # chooses between that value and 0; it never scales it.
        r['NEXT_4_TTL_BGT_SALE_BGT_Q'] = (
            max(A, B) if (_gate is None or _gate > 0) else 0)

    # ── The DISP & DNSTY window: CURRENT / NEXT / NEXT+1 month BGT sale Q ─────
    #   V3 cols FA / FB / FC. `bgt_window` is [(fy, fiscal_month), …] resolved from plan_dt by
    #   the route (_bgt_month_window), and it OPENS ON the plan month: running OCT reads OCT
    #   as CURRENT, NOV as NEXT, DEC as NEXT+1. (It used to sit one month behind, so an OCT
    #   run read SEP as CURRENT.) The FY comes with each month, so a window straddling the
    #   fiscal year (a Feb or Mar plan) is still correct.
    #
    #   This REPLACES a lookup keyed on (fy_clean, plan_months[0..1]). Those are the selected
    #   REFERENCE's fy and months, not the plan's: an LYSP reference made fy_clean '2025-26',
    #   an FY with zero rows in SALE_BGT_DATA, so every lookup missed and BGT STR /
    #   DISP% OF NM SALES were 0 on every row. plan_months was also unsorted, so [0] was not
    #   even the earliest month.
    #
    #   BGT_M1/M2_SALE_Q are kept as aliases for CURRENT / NEXT so the existing consumers
    #   (BGT STR, DISP% OF NM SALES) pick up the corrected months without further change.
    _win = list(bgt_window or [])
    _wc = _win[0] if len(_win) > 0 else None      # CURRENT  = plan month
    _wn = _win[1] if len(_win) > 1 else None      # NEXT     = plan month + 1
    _wn1 = _win[2] if len(_win) > 2 else None     # NEXT+1   = plan month + 2

    def _bgt_at(st, cat, key):
        return safe(_bgt.get((st, cat, str(key[0]), int(key[1])))) if key else 0

    for r in result_rows:
        st, cat = r.get('ST_CD'), r.get('MAJ_CAT')
        cur, nxt, nxt1 = (_bgt_at(st, cat, _wc), _bgt_at(st, cat, _wn), _bgt_at(st, cat, _wn1))
        r['BGT_CUR_MNTH_SALE_Q']  = cur
        r['BGT_NEXT_MNTH_SALE_Q'] = nxt
        r['BGT_NEXT1_MNTH_SALE_Q'] = nxt1
        r['BGT_M1_SALE_Q'] = cur
        r['BGT_M2_SALE_Q'] = nxt

    # ── UPC_NEW_STORE — the density-consumption exemption ─────────────────────
    #   The workbook gates INITIAL / FINAL DENSITY CONS% on
    #       AND(STAT="UPC", EOMONTH(OP DATE, 1) >= <a fixed month cell>)
    #   i.e. a just-opened UPC store keeps 100% density because it has no sales history to
    #   consume against. In the sheet that cell held Apr-26 for a Jul-to-Aug-26 plan — three
    #   months before the plan window and exactly the FY start, so the cutoff is read as
    #   "opened during the current financial year", derived here from the plan date.
    #   Date maths lives here, where plan_dt is in scope; the derived block just reads the flag.
    def _eomonth(d, add=1):
        m = d.month + add
        y = d.year + (m - 1) // 12
        m = (m - 1) % 12 + 1
        return (date(y + 1, 1, 1) if m == 12 else date(y, m + 1, 1)) - timedelta(days=1)

    def _as_date(v):
        if isinstance(v, datetime):
            return v.date()
        if isinstance(v, date):
            return v
        try:
            return datetime.strptime(str(v)[:10], '%Y-%m-%d').date()
        except (TypeError, ValueError):
            return None

    _pdt = _as_date(plan_dt)
    # Fiscal year starts in April: a plan dated Jan-Mar belongs to the FY that began last April.
    _fy_start = date(_pdt.year if _pdt and _pdt.month >= 4 else (_pdt.year - 1), 4, 1) if _pdt else None
    for r in result_rows:
        _op = _as_date(r.get('ST_OP_DATE'))
        r['UPC_NEW_STORE'] = bool(
            (r.get('STAT') or '').strip().upper() == 'UPC'
            and _op is not None and _fy_start is not None
            and _eomonth(_op, 1) >= _fy_start)

    return result_rows, total_stores
