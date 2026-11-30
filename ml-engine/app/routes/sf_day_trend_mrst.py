"""
Day Wise Trend - the MRST PSF layout (layout = "mrst"), user 2026-11-12.

The workbook MRST_MAJ_GEN_ART-CLR-PSF, column for column, at STORE x VARIANT ARTICLE: one row per
ST_CD x VAR_ART, read from the same two day-wise facts the Day Wise Trend reads. Its row 2 names the
raw columns, row 7 the formulas (DRAG = per row / per day, DRAG_2 = the TD / 7-DAYS / 30-DAYS / MTD
summary). Column order, as the workbook has it:

  ST_CD ST_NM SEG DIV SUB_DIV MAJ_CAT MC_CODE SSN VAR_ART GEN_ART_NUMBER GEN_ART_DESC MRP
  NEW_COLOR_CODE SIZE_1 ST_OP_DT WORKING_DAYS AVG_FIXTURE AVG_DENSITY PER_PC_AREA
  | AVG-STK-Q x4 | AVG-STK-V x4 | AVG FIX (PER PC) | TTL-AREA x4 | TTL-GM-V x4 | AVG-GP-PSF x4
  | TTL-SALES-V x4 | AVG SALE-PSF x4 | PER-AVG-SALE-V x4 | TTL-SALES-Q x4 | PER-AVG-SALE-Q x4
  | AVG-STK-PSF x4 | AVG-STR x4 | ST_CL_DAYS 30 | ST_CL_DAYS 7
  | one block per day, OLDEST FIRST (the workbook's TD block is its last):
        STR SALE-PSF STK-PSF GP-PSF AREA SALE-Q SALE-V STK-Q STK-V GM-V
  | PER-AVG-GM-V 7-DAYS / 30-DAYS
  (x4 = TD, 7-DAYS, 30-DAYS, MTD)

THE MASTERS (user: "use existing masters"), each checked against the workbook's own sample row
(HA10 x CLN_FLOOR CLEANER: 21.643894 / 308 / 2017-02-04):
  AVG FIXTURE  = SLV_MIS_STORE_MASTER.AVG_AREA_PER_FIX (sq ft per fixture, per store)
  AVG DENSITY  = SLV_DIM_PRODUCT.DENSITY_7FT            (pieces per fixture, per MAJ_CAT)
  ST_OP_DT     = SLV_MIS_STORE_MASTER.ST_OP_DT
  PER PC-AREA  = AVG FIXTURE / AVG DENSITY               (sq ft per piece)
  L-STAT, IROD DENST and the COM.B key are not carried: their lookups are #REF! in the workbook and
  no master here holds them.

STOCK = the picked stock tags added up per day (default 0001 + 0006 - the workbook's "1+6"
AREA). As-of date (the workbook's A1) = the To date. WORKING_DAYS = As-of - ST_OP_DT (the
workbook's TODAY() - O7; the as-of date is used so an old run reads the same tomorrow).

UNITS AS THE WORKBOOK: the summary's Q columns / 1,000, V columns / 1,00,000; the PSF, AREA, STR
and FIX columns and every day-block column are full figures.

THE FORMULAS (window W; N = 7 or 30; P = WORKING_DAYS; NE = MIN(N, P); "avg>0" = mean of the days
the value was above 0, as AVERAGEIFS(...,">0") does):
  day   AREA = (SALE-Q + STK-Q) x PER PC-AREA; SALE/STK/GP-PSF = SALE-V / STK-V / GM-V / AREA;
        STR = 0 when STK-V <= 0, 'K' when SALE-V <= 0, else STK-V / (SALE-V - GM-V)
  AVG-STK-Q/V    TD = the day's; W = avg>0
  AVG FIX        30-DAYS AVG-STK-Q (full) / AVG DENSITY
  TTL-AREA       TD = the day's; 7/30 = avg>0 from MAX(window start, ST_OP_DT); MTD = avg>0
  TTL-*          sums
  AVG-GP/SALE-PSF TD = day / AREA; 7/30 = (sum / NE) / TTL-AREA; MTD = sum / sum of AREA>0
  PER-AVG-SALE   TD = the day's; 7/30 = sum / NE; MTD = sum / days with AREA > 0
  AVG-STK-PSF    W = AVG-STK-V (avg>0) / TTL-AREA
  AVG-STR        'K' when stock (avg>0) but no day with a sale, else
                 AVG-STK-V / ((SALE-V - GM-V) / MIN(days AREA>0, MAX(N - ST_CL_DAYS, days SALE-Q>0, 0)))
                 (MTD uses 30 and ST_CL_DAYS 30, exactly as the workbook's BR column does)
  ST_CL_DAYS     MAX(N - P, 0)
  PER-AVG-GM-V   sum / NE
Any division by 0 reads 0 (the workbook's IFERROR(...,0)). 30-DAYS is the 30 days ending on the
as-of date for every column (the workbook mixes 31 blocks for its sums with X1-29 for its area).
"""
from datetime import datetime, timedelta

from fastapi import HTTPException

from . import sf_var_combined as base
from . import sf_day_trend as dt

LAYOUT = "mrst"
DIM_PRODUCT = "V2RETAIL.AKS_SILVER.SLV_DIM_PRODUCT"

# The leading columns: (name, SQL over the aggregated row `a`). Text, sorted as text.
INFO = ["ST_CD", "ST_NM", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "MC_CODE", "SSN", "VAR_ART",
        "GEN_ART_NUMBER", "GEN_ART_DESC", "MRP", "NEW_COLOR_CODE", "SIZE_1", "ST_OP_DT",
        "WORKING_DAYS", "AVG_FIXTURE", "AVG_DENSITY", "PER_PC_AREA"]
WINS = ("TD", "7-DAYS", "30-DAYS", "MTD")
WKEY = {"7-DAYS": "W7", "30-DAYS": "W30", "MTD": "WM"}
WN = {"7-DAYS": 7, "30-DAYS": 30, "MTD": 30}
DAY_BLOCK = ["STR", "SALE-PSF", "STK-PSF", "GP-PSF", "AREA", "SALE-Q", "SALE-V", "STK-Q", "STK-V",
             "GM-V"]
Q, V = 1000, 100000


def is_mrst(req):
    return str(getattr(req, "layout", "") or "").strip().lower() == LAYOUT


def _z(x):
    return f"NVL({x},0)"


def _r(x, n=4):
    return f"ROUND({x},{n})"


def build(req):
    """(sql, count_sql, layout, str_cols, days oldest first, stock tags).

    layout = [{"label": band text, "cols": [column names], "heads": [header-row text]}] in sheet
    order; the INFO columns come first as one band with an empty label. str_cols = the STR columns,
    which carry 'K' and so are text - the export writes their numbers back as numbers."""
    a, b, days = dt._days(req.from_date, req.to_date)          # days newest first
    tags = dt._tags(req.stock_tags)
    store_only = bool(getattr(req, "store_only", False))
    dc_only = bool(getattr(req, "dc_only", False))
    v2r = getattr(req, "v2r_plants", None)
    bd = datetime.fromisoformat(b).date()
    B = f"{base._q(b)}::DATE"
    w_lo = {"TD": bd, "7-DAYS": bd - timedelta(days=6), "30-DAYS": bd - timedelta(days=29),
            "MTD": bd.replace(day=1)}
    lo = min(datetime.fromisoformat(a).date(), *w_lo.values()).isoformat()

    need = {"sm": False, "pm": False}
    conds = (dt._filter_sql(req.filters, need) + dt._dim_cond_sql(req.dim_conds, need)
             + dt._search_sql(req.search))
    if not conds:
        raise HTTPException(
            400, "This layout is one row per store x article. Add a filter - a store, a category, "
                 "a division: unfiltered, the estate is about 1.52 crore rows over 30 days.")
    cond_sql = " AND " + " AND ".join(conds)
    joins = dt._lookups(need)
    where = f"f.DT BETWEEN {base._q(lo)}::DATE AND {B}"
    attrs = ("ANY_VALUE(f.MAJ_CAT) MAJ_CAT, ANY_VALUE(f.SEG) SEG, "
             "ANY_VALUE(f.GEN_ART_NUMBER) GEN_ART_NUMBER, ANY_VALUE(f.GEN_ART_DESC) GEN_ART_DESC, "
             "ANY_VALUE(f.SIZE_1) SIZE_1")

    sale = (f"SELECT TRIM(f.ST_CD) ST_CD, f.ARTICLE_NUMBER AN, f.DT, {attrs}, "
            f"SUM(f.SALE_Q) SQ, SUM(f.SALE_V) SV, SUM(f.GM_V) GM "
            f"FROM {base.SALE_TBL} f{joins} WHERE {where}{cond_sql} GROUP BY 1, 2, 3")

    def tag_sql(t, col):
        return base.tag_measure_sql(t, col, "f.KPI", store_only, multi_store=True,
                                    dc_only=dc_only, v2r_plants=v2r)

    def tag_total(col):
        ex = [tag_sql(t, col) for t in tags]
        if len(ex) == 1:
            return ex[0]
        return f"IFF(COALESCE({', '.join(ex)}) IS NULL, NULL, {' + '.join(_z(e) for e in ex)})"

    needs_plant = any(base.tag_needs_plant(t, store_only, dc_only, v2r) for t in tags)
    pt_join = (f" LEFT JOIN {base.plant_lookup_sql()} pt ON pt.ST_CD = TRIM(f.ST_CD)"
               if needs_plant else "")
    stock = (f"SELECT TRIM(f.ST_CD) ST_CD, f.ARTICLE_NUMBER AN, f.DT, {attrs}, "
             f"{tag_total('STOCK_Q')} STQ, {tag_total('STOCK_V')} STV "
             f"FROM {base.STOCK_TBL} f{joins}{pt_join} WHERE {where}"
             f"{base.scan_filter(tags, 'f.KPI')}{cond_sql} GROUP BY 1, 2, 3")

    sm = (f"(SELECT TRIM(ST_CD) ST_CD, ST_NM, ST_OP_DT, AVG_AREA_PER_FIX APF FROM {base.STORE_TBL} "
          f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) "
          f"ORDER BY UPDATED_AT DESC NULLS LAST) = 1)")
    pm = (f"(SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, DIVISION, SUB_DIVISION, "
          f"MERCHANDISE_CATEGORY_CODE, MRP, NEW_COLOR_CODE, SSN FROM {base.PROD_TBL} "
          f"WHERE TRY_TO_NUMBER(ARTICLE_NUMBER) IS NOT NULL "
          f"QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) "
          f"ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)")
    dp = (f"(SELECT UPPER(TRIM(MAJ_CAT)) MK, MAX(DENSITY_7FT) DEN FROM {DIM_PRODUCT} "
          f"WHERE NULLIF(TRIM(MAJ_CAT),'') IS NOT NULL GROUP BY 1)")

    # One row per store x article x day, with the row's constants and the day's AREA.
    daily = (
        "SELECT COALESCE(s.ST_CD, k.ST_CD) ST_CD, COALESCE(s.AN, k.AN) AN, "
        "COALESCE(s.DT, k.DT) DT, COALESCE(s.MAJ_CAT, k.MAJ_CAT) MAJ_CAT, "
        "COALESCE(s.SEG, k.SEG) SEG, COALESCE(s.GEN_ART_NUMBER, k.GEN_ART_NUMBER) GEN_ART_NUMBER, "
        "COALESCE(s.GEN_ART_DESC, k.GEN_ART_DESC) GEN_ART_DESC, "
        "COALESCE(s.SIZE_1, k.SIZE_1) SIZE_1, s.SQ, s.SV, s.GM, k.STQ, k.STV "
        "FROM s FULL OUTER JOIN k ON s.ST_CD = k.ST_CD AND EQUAL_NULL(s.AN, k.AN) AND s.DT = k.DT")
    c = ("SELECT d.*, st.ST_NM, st.ST_OP_DT OPDT, st.APF, dp.DEN, "
         "NVL(DIV0(st.APF, dp.DEN), 0) PPC, "
         "(NVL(d.SQ,0) + NVL(d.STQ,0)) * NVL(DIV0(st.APF, dp.DEN), 0) AREA "
         f"FROM d LEFT JOIN {sm} st ON st.ST_CD = d.ST_CD "
         f"LEFT JOIN {dp} dp ON dp.MK = UPPER(TRIM(d.MAJ_CAT))")

    # ── the aggregated row: window aggregates + one pivot per day ──────────────────────────
    agg = ["c.ST_CD", "c.AN",
           "ANY_VALUE(c.ST_NM) ST_NM", "ANY_VALUE(c.SEG) SEG", "ANY_VALUE(c.MAJ_CAT) MAJ_CAT",
           "ANY_VALUE(c.GEN_ART_NUMBER) GEN_ART_NUMBER", "ANY_VALUE(c.GEN_ART_DESC) GEN_ART_DESC",
           "ANY_VALUE(c.SIZE_1) SIZE_1", "ANY_VALUE(c.OPDT) OPDT", "ANY_VALUE(c.APF) APF",
           "ANY_VALUE(c.DEN) DEN", "ANY_VALUE(c.PPC) PPC"]
    for w, k in WKEY.items():
        inw = f"c.DT BETWEEN {base._q(w_lo[w].isoformat())}::DATE AND {B}"
        # 7 / 30-DAYS area counts from MAX(window start, store opening) - the workbook's AF / AG.
        op = " AND (c.OPDT IS NULL OR c.DT >= c.OPDT)" if w != "MTD" else ""
        agg += [f"SUM(IFF({inw}, c.SQ, 0)) {k}_SQ", f"SUM(IFF({inw}, c.SV, 0)) {k}_SV",
                f"SUM(IFF({inw}, c.GM, 0)) {k}_GM",
                f"AVG(IFF({inw} AND c.STQ > 0, c.STQ, NULL)) {k}_STQ",
                f"AVG(IFF({inw} AND c.STV > 0, c.STV, NULL)) {k}_STV",
                f"AVG(IFF({inw} AND c.SV > 0, c.SV, NULL)) {k}_SVP",
                f"AVG(IFF({inw} AND c.AREA > 0{op}, c.AREA, NULL)) {k}_AREA",
                f"SUM(IFF({inw} AND c.AREA > 0, c.AREA, 0)) {k}_ASUM",
                f"COUNT_IF({inw} AND c.AREA > 0) {k}_ADAYS",
                f"COUNT_IF({inw} AND c.SQ > 0) {k}_SQD"]
    key = {d: d.replace("-", "") for d in days}
    for d in days:
        on = f"c.DT = {base._q(d)}::DATE"
        for m in ("SQ", "SV", "GM", "STQ", "STV", "AREA"):
            agg.append(f"SUM(IFF({on}, c.{m}, NULL)) D{key[d]}_{m}")

    # ── the projection, in the workbook's order ────────────────────────────────────────────
    P = f"DATEDIFF(day, a.OPDT, {B})"
    ne = {7: f"GREATEST(LEAST(7, NVL({P}, 7)), 0)", 30: f"GREATEST(LEAST(30, NVL({P}, 30)), 0)"}
    cl = {7: f"IFF(NVL({P}, 99999) < 7, 7 - {P}, 0)", 30: f"IFF(NVL({P}, 99999) < 30, 30 - {P}, 0)"}
    t = key[b]

    def D(m, d=None):
        return f"a.D{key[d] if d else t}_{m}"

    def day_str(d):
        stv, sv, gm = _z(D("STV", d)), _z(D("SV", d)), _z(D("GM", d))
        return (f"IFF({stv} <= 0, '0', IFF({sv} <= 0, 'K', "
                f"TO_VARCHAR(ROUND(DIV0({stv}, {sv} - {gm}), 2))))")

    def win_str(w):
        k, n = WKEY[w], WN[w]
        days_n = f"LEAST(a.{k}_ADAYS, GREATEST({n} - {cl[n]}, a.{k}_SQD, 0))"
        cogs_day = f"DIV0(a.{k}_SV - a.{k}_GM, {days_n})"
        return (f"IFF({_z(f'a.{k}_STV')} > 0 AND {_z(f'a.{k}_SVP')} <= 0, 'K', "
                f"TO_VARCHAR(ROUND(DIV0({_z(f'a.{k}_STV')}, {cogs_day}), 2)))")

    def psf(num_sum, w, td_num):
        """AVG-GP-PSF / AVG SALE-PSF for one window."""
        if w == "TD":
            return f"DIV0({_z(td_num)}, {_z(D('AREA'))})"
        k = WKEY[w]
        if w == "MTD":
            return f"DIV0(a.{k}_{num_sum}, a.{k}_ASUM)"
        return f"DIV0(DIV0(a.{k}_{num_sum}, {ne[WN[w]]}), {_z(f'a.{k}_AREA')})"

    def per_avg(col, w, div):
        if w == "TD":
            return f"{_z(D(col))} / {div}"
        k = WKEY[w]
        den = f"a.{k}_ADAYS" if w == "MTD" else ne[WN[w]]
        return f"DIV0(a.{k}_{col} / {div}, {den})"

    def win(td, f):
        """{window: expr}: TD from `td`, the rest from f(window key)."""
        return {w: (td if w == "TD" else f(w, WKEY[w])) for w in WINS}

    metrics = [
        ("AVG-STK-Q", win(f"{_z(D('STQ'))} / {Q}", lambda w, k: f"{_z(f'a.{k}_STQ')} / {Q}")),
        ("AVG-STK-V", win(f"{_z(D('STV'))} / {V}", lambda w, k: f"{_z(f'a.{k}_STV')} / {V}")),
        ("AVG FIX (PER PC)", {"30-DAYS": f"DIV0({_z('a.W30_STQ')}, a.DEN)"}),
        ("TTL-AREA", win(_z(D("AREA")), lambda w, k: _z(f"a.{k}_AREA"))),
        ("TTL-GM-V", win(f"{_z(D('GM'))} / {V}", lambda w, k: f"a.{k}_GM / {V}")),
        ("AVG-GP-PSF", {w: psf("GM", w, D("GM")) for w in WINS}),
        ("TTL-SALES-V", win(f"{_z(D('SV'))} / {V}", lambda w, k: f"a.{k}_SV / {V}")),
        ("AVG SALE-PSF", {w: psf("SV", w, D("SV")) for w in WINS}),
        ("PER-AVG-SALE-V", {w: per_avg("SV", w, V) for w in WINS}),
        ("TTL-SALES-Q", win(f"{_z(D('SQ'))} / {Q}", lambda w, k: f"a.{k}_SQ / {Q}")),
        ("PER-AVG-SALE-Q", {w: per_avg("SQ", w, Q) for w in WINS}),
        ("AVG-STK-PSF", win(f"DIV0({_z(D('STV'))}, {_z(D('AREA'))})",
                            lambda w, k: f"DIV0({_z(f'a.{k}_STV')}, {_z(f'a.{k}_AREA')})")),
        ("AVG-STR", {w: (day_str(b) if w == "TD" else win_str(w)) for w in WINS}),
        ("ST_CL_DAYS (in last 30 days)", {"": cl[30]}),
        ("ST_CL_DAYS (in last 7 days)", {"": cl[7]}),
    ]

    info = {
        "ST_CD": "a.ST_CD", "ST_NM": "a.ST_NM", "SEG": "a.SEG", "DIV": "pm.DIVISION",
        "SUB_DIV": "pm.SUB_DIVISION", "MAJ_CAT": "a.MAJ_CAT", "MC_CODE": "pm.MERCHANDISE_CATEGORY_CODE",
        "SSN": "pm.SSN", "VAR_ART": "a.AN", "GEN_ART_NUMBER": "a.GEN_ART_NUMBER",
        "GEN_ART_DESC": "a.GEN_ART_DESC", "MRP": "pm.MRP", "NEW_COLOR_CODE": "pm.NEW_COLOR_CODE",
        "SIZE_1": "a.SIZE_1", "ST_OP_DT": "TO_VARCHAR(a.OPDT, 'YYYY-MM-DD')",
        "WORKING_DAYS": P, "AVG_FIXTURE": _r("a.APF"), "AVG_DENSITY": _r("a.DEN"),
        "PER_PC_AREA": _r("a.PPC", 6),
    }
    proj, layout, str_cols, num_cols = [], [], set(), {"WORKING_DAYS", "AVG_FIXTURE",
                                                       "AVG_DENSITY", "PER_PC_AREA"}
    for n in INFO:
        proj.append(f'{info[n]} AS "{n}"')
    layout.append({"label": "", "cols": list(INFO), "heads": list(INFO)})

    def add(name, expr, is_str=False):
        # 6 places: a summary Q / V is in thousands / lakhs, so one article's sale is 0.00xx.
        proj.append(f'{expr if is_str else _r(expr, 6)} AS "{name}"')
        (str_cols if is_str else num_cols).add(name)
        return name

    for label, exprs in metrics:
        cols, heads = [], []
        for w, e in exprs.items():
            name = f"{label} {w}".strip()
            cols.append(add(name, e, label == "AVG-STR"))
            heads.append(w or label)
        layout.append({"label": label, "cols": cols, "heads": heads})

    for d in reversed(days):                                     # oldest first, TD last
        dexpr = {
            "STR": day_str(d),
            "SALE-PSF": f"DIV0({_z(D('SV', d))}, {_z(D('AREA', d))})",
            "STK-PSF": f"DIV0({_z(D('STV', d))}, {_z(D('AREA', d))})",
            "GP-PSF": f"DIV0({_z(D('GM', d))}, {_z(D('AREA', d))})",
            "AREA": D("AREA", d), "SALE-Q": D("SQ", d), "SALE-V": D("SV", d),
            "STK-Q": D("STQ", d), "STK-V": D("STV", d), "GM-V": D("GM", d),
        }
        cols = [add(dt.day_col(d, m), dexpr[m], m == "STR") for m in DAY_BLOCK]
        layout.append({"label": dt._fmt_day(d), "cols": cols, "heads": list(DAY_BLOCK), "day": d})

    layout.append({"label": "PER-AVG-GM-V",
                   "cols": [add(f"PER-AVG-GM-V {w}", f"DIV0(a.{WKEY[w]}_GM / {V}, {ne[WN[w]]})")
                            for w in ("7-DAYS", "30-DAYS")],
                   "heads": ["7-DAYS", "30-DAYS"]})

    body = (f"WITH s AS ({sale}), k AS ({stock}), d AS ({daily}), c AS ({c}), "
            f"a AS (SELECT {', '.join(agg)} FROM c GROUP BY c.ST_CD, c.AN) "
            f"SELECT {', '.join(proj)} FROM a LEFT JOIN {pm} pm ON pm.AN = a.AN")

    def ref(col):
        """A column of the finished row as a number - STR's 'K' (stock, no sale) sorts as the
        longest cover."""
        q = f'q."{col}"'
        return f"IFF({q} = 'K', 1e18, TRY_TO_DOUBLE({q}))" if col in str_cols else q

    # Conditions on any summary / day column, tested as shown.
    from .sf_vert_inv_art import _cond
    cw = []
    for cnd in req.meas_conds or []:
        col = str((cnd or {}).get("col") or "").strip()
        if col not in num_cols and col not in str_cols:
            raise HTTPException(400, f"A condition names '{col}', which is not a column of this layout")
        sql = _cond(ref(col), cnd, True)
        if sql:
            cw.append(f"({sql})")
    where_q = (" WHERE " + " AND ".join(cw)) if cw else ""

    sc = str(req.sort_col or "")
    direction = "DESC" if str(req.sort_dir or "").lower() == "desc" else "ASC"
    base_order = 'q."ST_CD", q."VAR_ART"'
    if sc in num_cols or sc in str_cols:
        order = f"{ref(sc)} {direction} NULLS LAST, {base_order}"
    elif sc in INFO:
        order = f'q."{sc}" {direction} NULLS LAST, {base_order}'
    else:
        order = base_order
    sql = f"SELECT * FROM ({body}) q{where_q} ORDER BY {order}"
    count_sql = f"SELECT COUNT(*) FROM ({body}) q{where_q}"
    return sql, count_sql, layout, str_cols, list(reversed(days)), tags


def cond_ids(layout):
    """Every summary / day column a condition may name: [(id, label)]."""
    out = []
    for band in layout[1:]:
        for col, h in zip(band["cols"], band["heads"]):
            out.append((col, col if band.get("day") or h == band["label"] else f"{band['label']} {h}"))
    return out


def header_rows(layout):
    """(band row, head row, [(first col, width, text)] merges) for the two-row sheet header."""
    band, head, merges, c0 = [], [], [], 0
    for b in layout:
        w = len(b["cols"])
        band += [b["label"]] + [""] * (w - 1)
        head += b["heads"]
        if b["label"]:
            merges.append((c0, w, b["label"]))
        c0 += w
    return band, head, merges


def xl_value(v, is_str):
    """STR cells come back as text ('K' or a number); a number goes to Excel as a number."""
    if is_str and isinstance(v, str) and v != "K":
        try:
            return float(v)
        except ValueError:
            return v
    return v
