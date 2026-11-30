"""
ALLOCATION GANDOLA — step 7: parity with the Excel workbook.

    load_excel(path)   read sheet ST-MJ (rows 1011+, read only) and write
                       * an EXCEL snapshot: ALC_SNAPSHOT (SOURCE_KIND='EXCEL'),
                         ALC_SNAP_INPUT and ALC_SNAP_INPUT_MJ from the sheet's
                         INPUT columns — so the engine runs on exactly the
                         workbook's inputs
                       * ALC_PARITY_EXCEL: the sheet's CALCULATED columns
    compare(run_id)    engine result of a run on that snapshot vs the workbook,
                       column by column -> ALC_PARITY_RUN / ALC_PARITY_REPORT
    parity(path)       load + run_strategy + compare

Units: the sheet keeps MRST stock, pending allocation, hold and MSA in
thousands ('000) and multiplies by 1000 inside its formulas; the engine works in
pieces, so those inputs are multiplied by 1000 on load. The workbook is opened
read only and never saved. Writes go only to AKS_OPS ALC_* tables.

CLI:  python -m app.worker.alc_gandola_parity parity --file "C:\\...\\MSA-STK-BASED-FIX-22-09-DH24.xlsb"
      python -m app.worker.alc_gandola_parity compare --run 205
"""
import datetime as _dt
import json
import logging
import time

from .auto_gandola_sf import get_sf_connection

logger = logging.getLogger(__name__)
OPS = "V2RETAIL.AKS_OPS"
GOLD = "V2RETAIL.AKS_GOLD"
FIRST_DATA_ROW = 1011           # Excel row number (1-based)
SHEET = "ST-MJ"


def col_idx(letters):
    n = 0
    for ch in letters:
        n = n * 26 + (ord(ch) - 64)
    return n - 1


# snapshot field -> (sheet column, kind, factor). kind: t=text, n=number, d=date(serial)
ST_MJ_INPUTS = {
    "ST_NM": ("B", "t"), "STATE": ("D", "t"), "ST_STAT": ("AA", "t"), "ST_OP_DT": ("AC", "d"), "ST_AREA": ("AG", "n"),
    "BGT_FIX_CAP": ("AB", "t"), "BK_FLD": ("AI", "t"), "FEST_STAT": ("AS", "t"),
    "SEG": ("J", "t"), "DIV": ("K", "t"), "SUB_DIV": ("M", "t"), "SSN": ("N", "t"), "MJ_TYP": ("AD", "t"),
    "MJ_STAT": ("AX", "t"), "PRIORITY": ("BT", "t"),
    "FITMENT_FLR": ("E", "t"), "MRST_FLR": ("F", "t"), "INACT_FLR": ("G", "t"), "INPUT_FLR": ("H", "t"), "FLR": ("I", "t"),
    "FLR_FIX": ("AE", "n"), "FLR_AREA": ("AF", "n"),
    "ACC_DENSITY": ("AO", "n"), "DISP_Q_PER_FIX": ("AP", "n"), "DISP_PCT": ("AU", "n"), "MIN_FIX_ACC": ("AW", "n"),
    "GM_MODEL_INACT": ("AY", "n"), "MIN_FIX": ("AZ", "n"), "MAX_FIX": ("BB", "n"), "CART_REMOVAL": ("BC", "t"),
    "DISC_AREA_PCT": ("EV", "n"), "TS_DISP_Q": ("BV", "n"), "IG_DISP_Q": ("BW", "n"), "TW_DISP_Q": ("BX", "n"),
    "DISC_TABLE_DISP_Q": ("EP", "n"),
    "OLD_ALC_FIX": ("BM", "n"), "BGT_FIX_RAW": ("BO", "n"), "AUTO_FIX_L7": ("BQ", "n"), "STR_CAP_FIX": ("BR", "n"),
    "STR_30D": ("CC", "n"),
    "STK_0001": ("CD", "k"), "STK_0002": ("CE", "k"), "STK_0005": ("CF", "k"), "STK_0006": ("CG", "k"),
    "STK_PTL": ("CH", "k"), "STK_INTRA": ("CI", "k"), "STK_V07": ("CJ", "k"), "STK_PRD_DW01": ("CK", "k"),
    "STK_STO_DH24": ("CL", "k"), "STK_STO_DW01": ("CM", "k"), "STK_INTRA_PRD": ("CN", "k"), "STK_HUB_PRD": ("CO", "k"),
    "GRT_ALLOC_Q": ("CQ", "k"), "PEND1_ALLOC_Q": ("CR", "k"), "PEND2_ALLOC_Q": ("CS", "k"), "NB_STK": ("CT", "k"),
    "CART_STK_Q": ("CU", "k"), "PROJ_GRT_STK": ("CV", "k"), "STK_CONS_PCT": ("CB", "n"), "HOLD_Q": ("DT", "k"),
    "INT_PRD_DAYS": ("CZ", "n"), "SALE_COVER_DAYS": ("DA", "n"), "FLAT_DAYS": ("DB", "n"),
    "CM_BGT_DAYS": ("DD", "n"), "NM_BGT_DAYS": ("DE", "n"), "CM_RMN_DAYS": ("DF", "n"), "NM_RMN_DAYS": ("DG", "n"),
    "CM_AUTO_PD": ("DH", "n"), "NM_AUTO_PD": ("DI", "n"), "CM_SALES_PCT": ("DJ", "n"), "NM_SALES_PCT": ("DK", "n"),
}
# RDC x MJ inputs (the sheet repeats them on every row; the first row of the MJ is taken)
MJ_INPUTS = {
    "MSA_V02_Q": ("DQ", "k"), "MSA_V01_Q": ("DR", "k"), "HOLD_Q_MJ": ("DU", "k"), "PROC_GRT_Q": ("DW", "n"),
    "GRT_MBQ_PCT": ("DX", "n"), "PEND_ALLOC_Q_MJ": ("EB", "n"), "PO_PEND_Q": ("EC", "n"),
}
# sheet columns whose VALUES are stored for comparison (ALC_PARITY_EXCEL.C_<col>)
EXCEL_CALC = ["BP", "BS", "FB", "FE", "FF", "FR", "EK", "EN", "DC", "DN", "DO", "AV", "BY", "EH", "EI", "ED",
              "FH", "FI", "FJ", "FK", "FL", "FM", "FN", "FT", "FY", "FZ", "GA", "GC", "FD", "GE",
              "GO", "HA", "HM", "HY", "IL", "IZ", "JQ", "JR", "KC", "KO", "LA", "LM", "MG", "MW", "NI", "NU",
              "OG", "OT", "PS", "QI", "QU", "RG", "RS", "SE", "SQ", "TD", "TN", "UH", "UZ", "VS", "WG",
              "XA", "XI", "XJ", "XK", "XM", "XN", "ZC", "ZU"]
# sheet column -> engine column, in engine order. Pass columns come from the run's pass log.
COMPARE = [
    ("BP", "BGT_FIX", "Budget fix"), ("BS", "AUTO_FIX", "Auto fix"), ("FB", "CART_FIX", "C-ART fix"),
    ("FE", "BGT_FIX_AFT_CART", "Budget after C-ART"), ("FF", "AUTO_FIX_AFT_CART", "Auto after C-ART"),
    ("FR", "AUTO_BLEND_FIX", "Auto blend"), ("EN", "ST_STK_Q", "Store stock"), ("DC", "DAYS_COVER", "Cover days"),
    ("DN", "SALES_PD", "Sales / day"), ("DO", "SALES_PD_N15", "Sales / day next 15"),
    ("AV", "DISP_Q_PER_FIX", "Disp qty / gondola"), ("BY", "DISP_Q", "Display qty"), ("EH", "MBQ", "MBQ"),
    ("EI", "MBQ_PER_FIX", "MBQ / gondola"), ("ED", "MSA_LEFT_Q_MJ", "MSA available (MJ)"),
    ("FH", "STK_FIX", "Stock fix"), ("FI", "EXCESS_STK_Q", "Excess stock"), ("FJ", "REV_MAX_FIX", "Revised max"),
    ("FK", "N15_SALES_FIX", "Next-15 sales fix"), ("FL", "MAX_FIX_CAP", "Fix cap"),
    ("FM", "STK_FIX_CAPPED", "Stock fix capped"), ("FN", "STK_FIX_ROUND", "Stock fix rounded"),
    ("FT", "SHORT_VS_BGT", "Short vs budget"), ("FY", "MBQ_PER_FIX_MJ", "MBQ / gondola (MJ)"),
    ("FZ", "MSA_FIX_MJ", "MSA fix (MJ)"), ("GA", "CEILING_FIX", "Ceiling"), ("GC", "START_FIX", "Start fix"),
    ("FD", "FLR_FIX_AFT_CART", "Floor fixtures"), ("GE", "FLR_BAL_START", "Floor balance at start"),
    ("JQ", "MSA_HOLD_Q_MJ", "MSA held (MJ)"),
    ("TD", "FIX_AFT_PASSES", "After passes"), ("TN", "LEFTOVER_FIX", "After leftover"),
    ("UH", "GM_INACT_FIX", "After GM inactive"), ("WG", "ALGO_FIX", "Algo fix"),
    ("XA", "FINAL_FIX", "FINAL FIX"), ("XI", "BRK_STK", "From store stock"), ("XJ", "BRK_CART", "From C-ART"),
    ("XK", "BRK_ST_EXCESS", "Store excess"), ("XM", "BRK_MSA", "MSA to budget"), ("XN", "BRK_MSA_EXCESS", "MSA over budget"),
    ("ZC", "FULL_FLR_FIX", "Full-floor fix"), ("ZU", "REV_ALC_FIX", "Revised ALC fix"),
]


def _num(v):
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return float(v)
    try:
        return float(str(v).strip())
    except ValueError:
        return None


def _txt(v):
    if v is None:
        return None
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v).strip()
    return s or None


def _date(v):
    n = _num(v)
    if not n or n < 1000:
        return None
    return (_dt.date(1899, 12, 30) + _dt.timedelta(days=int(n))).isoformat()


def _conv(v, kind):
    if kind == "t":
        return _txt(v)
    if kind == "d":
        return _date(v)
    n = _num(v)
    if n is None:
        return None
    return n * 1000.0 if kind == "k" else n


def read_sheet(path, rdc_default="DH24", log=print):
    """Rows of the ST-MJ sheet as dicts (inputs, mj inputs, excel values)."""
    from pyxlsb import open_workbook

    idx = {k: col_idx(c) for k, (c, _) in ST_MJ_INPUTS.items()}
    kind = {k: t for k, (_, t) in ST_MJ_INPUTS.items()}
    mj_idx = {k: col_idx(c) for k, (c, _) in MJ_INPUTS.items()}
    mj_kind = {k: t for k, (_, t) in MJ_INPUTS.items()}
    calc_idx = {c: col_idx(c) for c in EXCEL_CALC}
    a, o, c_rdc = col_idx("A"), col_idx("O"), col_idx("C")
    rows, mj, seen, t0 = [], {}, set(), time.time()
    with open_workbook(path) as wb, wb.get_sheet(SHEET) as sh:
        for row in sh.rows(sparse=True):
            if not row:
                continue
            r = row[0].r
            if r < FIRST_DATA_ROW - 1:
                continue
            vals = {cell.c: cell.v for cell in row}
            st, mjc = _txt(vals.get(a)), _txt(vals.get(o))
            if not st or not mjc or st in ("0", "#N/A") or mjc in ("0", "#N/A"):
                continue
            st, mjc = st.upper(), mjc.upper()
            if (st, mjc) in seen:
                continue
            seen.add((st, mjc))
            rdc = _txt(vals.get(c_rdc))
            rdc = rdc if rdc and rdc not in ("0", "0.0") else rdc_default
            rec = {"RDC_CD": rdc, "ST_CD": st, "MAJ_CAT": mjc, "EXCEL_ROW": r + 1}
            for k, i in idx.items():
                rec[k] = _conv(vals.get(i), kind[k])
            rec["_calc"] = {c: _num(vals.get(i)) for c, i in calc_idx.items()}
            rows.append(rec)
            key = (rdc, mjc)
            if key not in mj:
                mj[key] = {k: _conv(vals.get(i), mj_kind[k]) for k, i in mj_idx.items()}
            if len(rows) % 20000 == 0:
                log(f"  read {len(rows):,} rows ({time.time() - t0:.0f}s)")
    log(f"  read {len(rows):,} rows, {len(mj):,} RDC x MJ in {time.time() - t0:.0f}s")
    return rows, mj


def _insert_many(cur, table, cols, rows, batch=10000):
    ph = ", ".join(["%s"] * len(cols))
    col_sql = ", ".join('"DIV"' if c == "DIV" else c for c in cols)
    for i in range(0, len(rows), batch):
        cur.executemany(f"INSERT INTO {table} ({col_sql}) VALUES ({ph})", rows[i:i + batch])


def load_excel(path, run_date="2026-09-22", rdc="DH24", user="parity", conn=None, log=print):
    """Workbook -> EXCEL snapshot + ALC_PARITY_EXCEL. Returns snapshot id and counts."""
    rows, mj = read_sheet(path, rdc, log)
    own = conn is None
    conn = conn or get_sf_connection()
    cur = conn.cursor()
    try:
        sid = int(cur.execute(f"SELECT {OPS}.ALC_SNAPSHOT_SEQ.NEXTVAL").fetchone()[0])
        rdcs = sorted({r["RDC_CD"] for r in rows})
        cur.execute(
            f"""INSERT INTO {OPS}.ALC_SNAPSHOT (SNAPSHOT_ID, RDC_CD, RUN_DATE, RDC_LIST, STATUS, SOURCE_KIND, SOURCE_FILE,
                                                NOTE, CREATED_BY, CREATED_AT)
                SELECT %(s)s, %(r)s, %(d)s::DATE, PARSE_JSON(%(l)s)::ARRAY, 'BUILDING', 'EXCEL', %(f)s,
                       'Inputs read from the workbook (sheet ST-MJ rows 1011+) for parity.', %(u)s,
                       CURRENT_TIMESTAMP()::TIMESTAMP_NTZ""",
            {"s": sid, "r": rdcs[0] if len(rdcs) == 1 else "ALL", "d": run_date, "l": json.dumps(rdcs),
             "f": str(path)[:500], "u": user})
        fields = list(ST_MJ_INPUTS.keys())
        cols = ["SNAPSHOT_ID", "RDC_CD", "ST_CD", "MAJ_CAT"] + fields
        log("  writing ALC_SNAP_INPUT …")
        _insert_many(cur, f"{OPS}.ALC_SNAP_INPUT", cols,
                     [[sid, r["RDC_CD"], r["ST_CD"], r["MAJ_CAT"]] + [r[f] for f in fields] for r in rows])
        mcols = ["SNAPSHOT_ID", "RDC_CD", "MAJ_CAT"] + list(MJ_INPUTS.keys())
        _insert_many(cur, f"{OPS}.ALC_SNAP_INPUT_MJ", mcols,
                     [[sid, k[0], k[1]] + [v[f] for f in MJ_INPUTS] for k, v in mj.items()])
        log("  writing ALC_PARITY_EXCEL …")
        pcols = ["SNAPSHOT_ID", "ST_CD", "MAJ_CAT", "EXCEL_ROW"] + [f"C_{c}" for c in EXCEL_CALC]
        _insert_many(cur, f"{OPS}.ALC_PARITY_EXCEL", pcols,
                     [[sid, r["ST_CD"], r["MAJ_CAT"], r["EXCEL_ROW"]] + [r["_calc"][c] for c in EXCEL_CALC] for r in rows])
        cur.execute(f"""UPDATE {OPS}.ALC_SNAPSHOT SET STATUS = 'READY', ROWS_ST_MJ = %(a)s, ROWS_MJ = %(b)s
                        WHERE SNAPSHOT_ID = %(s)s""", {"a": len(rows), "b": len(mj), "s": sid})
        return {"snapshot_id": sid, "rows": len(rows), "rows_mj": len(mj), "rdc_list": rdcs}
    finally:
        cur.close()
        if own:
            conn.close()


def compare(run_id, tolerance=0.01, user="parity", conn=None):
    """Engine run on an EXCEL snapshot vs the workbook values, per column."""
    run_id = int(run_id)
    own = conn is None
    conn = conn or get_sf_connection()
    cur = conn.cursor()
    try:
        cur.execute(f"SELECT SNAPSHOT_ID, STRATEGY_ID, STRATEGY_VERSION FROM {OPS}.ALC_RUN WHERE RUN_ID = {run_id}")
        sid, strat, ver = cur.fetchone()
        cur.execute(f"SELECT PASS_CODE, SEQ, RESULT_SHEET_COL, LABEL FROM {OPS}.ALC_STRATEGY_PASS "
                    f"WHERE STRATEGY_ID = %(i)s AND VERSION = %(v)s AND RESULT_SHEET_COL IS NOT NULL ORDER BY SEQ",
                    {"i": strat, "v": ver})
        passes = cur.fetchall()
        # engine fix after each pass: pivot the pass log, then forward-fill from the start fix
        seqs = [(int(seq), col) for _c, seq, col, _l in passes if col != "JR"]
        piv = ", ".join(f"MAX(IFF(SEQ = {s}, FIX_AFTER, NULL)) AS S{s}" for s, _ in seqs)
        cur.execute(f"""CREATE OR REPLACE TEMPORARY TABLE T_PLOG AS
            SELECT ST_CD, MAJ_CAT, {piv} FROM {GOLD}.ALC_RUN_PASS_LOG WHERE RUN_ID = {run_id} GROUP BY ST_CD, MAJ_CAT""")
        # forward-fill: fix after pass s = latest non-null S<=s, else the start fix
        ff = []
        for i, (s, col) in enumerate(seqs):
            chain = ", ".join(f"l.S{x}" for x, _ in reversed(seqs[: i + 1]))
            ff.append(f"COALESCE({chain}, r.START_FIX) AS P_{col}")
        cur.execute(f"""CREATE OR REPLACE TEMPORARY TABLE T_PAR AS
            SELECT r.*, {', '.join(ff)}
            FROM {GOLD}.ALC_RESULT r LEFT JOIN T_PLOG l ON l.ST_CD = r.ST_CD AND l.MAJ_CAT = r.MAJ_CAT
            WHERE r.RUN_ID = {run_id}""")

        comps = [(c, e, l) for c, e, l in COMPARE]
        pass_comps = [(col, f"P_{col}", f"Pass {seq}: {lab}") for _code, seq, col, lab in passes if col not in ("JR",)]
        order = {c: i for i, (c, _, _) in enumerate(comps)}
        # passes sit between the start fix and the outputs in engine order
        allc = comps[:order["JQ"]] + pass_comps + [x for x in comps[order["JQ"]:] if x[0] not in {p[0] for p in pass_comps}]

        pid = int(cur.execute(f"SELECT {OPS}.ALC_PARITY_SEQ.NEXTVAL").fetchone()[0])
        cur.execute(f"""SELECT (SELECT COUNT(*) FROM {OPS}.ALC_PARITY_EXCEL WHERE SNAPSHOT_ID = {sid}),
                               (SELECT COUNT(*) FROM T_PAR),
                               (SELECT COUNT(*) FROM T_PAR p JOIN {OPS}.ALC_PARITY_EXCEL x
                                  ON x.SNAPSHOT_ID = {sid} AND x.ST_CD = p.ST_CD AND x.MAJ_CAT = p.MAJ_CAT)""")
        n_x, n_e, n_j = cur.fetchone()
        report = []
        for ordn, (sc, ec, label) in enumerate(allc):
            cur.execute(f"""
              WITH j AS (
                SELECT p.ST_CD, p.MAJ_CAT, x.EXCEL_ROW, NVL(x.C_{sc}, 0) AS XV, NVL(p.{ec}, 0) AS EV
                FROM T_PAR p JOIN {OPS}.ALC_PARITY_EXCEL x
                  ON x.SNAPSHOT_ID = {sid} AND x.ST_CD = p.ST_CD AND x.MAJ_CAT = p.MAJ_CAT)
              SELECT COUNT(*), COUNT_IF(ABS(EV - XV) <= {tolerance}), SUM(XV), SUM(EV), MAX(ABS(EV - XV)),
                     ARRAY_AGG(OBJECT_CONSTRUCT('st', ST_CD, 'mj', MAJ_CAT, 'row', EXCEL_ROW, 'excel', XV, 'engine', EV))
                       WITHIN GROUP (ORDER BY ABS(EV - XV) DESC)
              FROM j""")
            n, nm, sx, se, mx, samples = cur.fetchone()
            samples = (json.loads(samples) if isinstance(samples, str) else samples or [])[:10]
            report.append({"ord": ordn, "sheet": sc, "col": ec, "label": label, "n": int(n), "match": int(nm),
                           "mismatch": int(n) - int(nm), "match_pct": (nm / n) if n else None,
                           "sum_excel": sx, "sum_engine": se, "max_abs_diff": mx,
                           "samples": [s for s in samples if abs(float(s["engine"]) - float(s["excel"])) > tolerance]})
        for r in report:
            cur.execute(f"""INSERT INTO {OPS}.ALC_PARITY_REPORT (PARITY_ID, ORD, SHEET_COL, RESULT_COL, LABEL, N_ROWS, N_MATCH,
                              N_MISMATCH, MATCH_PCT, SUM_EXCEL, SUM_ENGINE, MAX_ABS_DIFF, SAMPLES)
                           SELECT %(p)s, %(o)s, %(s)s, %(c)s, %(l)s, %(n)s, %(m)s, %(mm)s, %(pc)s, %(sx)s, %(se)s, %(mx)s, PARSE_JSON(%(j)s)""",
                        {"p": pid, "o": r["ord"], "s": r["sheet"], "c": r["col"], "l": r["label"], "n": r["n"],
                         "m": r["match"], "mm": r["mismatch"], "pc": r["match_pct"], "sx": r["sum_excel"],
                         "se": r["sum_engine"], "mx": r["max_abs_diff"], "j": json.dumps(r["samples"], default=float)})
        first_bad = next((r for r in report if r["mismatch"]), None)
        summary = {"columns": len(report), "fully_matched": sum(1 for r in report if not r["mismatch"]),
                   "first_mismatch": first_bad["sheet"] if first_bad else None}
        cur.execute(f"""INSERT INTO {OPS}.ALC_PARITY_RUN (PARITY_ID, RUN_ID, SNAPSHOT_ID, ROWS_EXCEL, ROWS_ENGINE, ROWS_JOINED,
                          TOLERANCE, SUMMARY, CREATED_BY, CREATED_AT)
                       SELECT %(p)s, %(r)s, %(s)s, %(a)s, %(b)s, %(c)s, %(t)s, PARSE_JSON(%(j)s), %(u)s, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ""",
                    {"p": pid, "r": run_id, "s": sid, "a": n_x, "b": n_e, "c": n_j, "t": tolerance,
                     "j": json.dumps(summary), "u": user})
        return {"parity_id": pid, "run_id": run_id, "snapshot_id": sid, "rows_excel": n_x, "rows_engine": n_e,
                "rows_joined": n_j, "summary": summary, "report": report}
    finally:
        cur.close()
        if own:
            conn.close()


def parity(path, strategy_id="DH24_DEFAULT", version=1, run_date="2026-09-22", user="parity", log=print):
    from .alc_gandola_sf import run_strategy
    snap = load_excel(path, run_date=run_date, user=user, log=log)
    log(f"  snapshot {snap['snapshot_id']}: {snap['rows']:,} rows — running the engine …")
    res = run_strategy(snap["snapshot_id"], strategy_id, version, user)
    log(f"  run {res['run_id']} done — comparing …")
    return compare(res["run_id"], user=user)


if __name__ == "__main__":  # pragma: no cover
    import argparse

    ap = argparse.ArgumentParser(description="Allocation Gandola parity with Excel")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("parity"); a.add_argument("--file", required=True); a.add_argument("--date", default="2026-09-22")
    b = sub.add_parser("load"); b.add_argument("--file", required=True); b.add_argument("--date", default="2026-09-22")
    c = sub.add_parser("compare"); c.add_argument("--run", type=int, required=True)
    d = sub.add_parser("rerun", help="run the engine again on an existing EXCEL snapshot, then compare")
    d.add_argument("--snapshot", type=int, required=True)
    args = ap.parse_args()
    logging.basicConfig(level=logging.WARNING)
    if args.cmd == "load":
        print(json.dumps(load_excel(args.file, run_date=args.date), indent=2, default=str))
    else:
        if args.cmd == "parity":
            out = parity(args.file, run_date=args.date)
        elif args.cmd == "rerun":
            from .alc_gandola_sf import run_strategy
            out = compare(run_strategy(args.snapshot, user="parity")["run_id"])
        else:
            out = compare(args.run)
        print(f"\nparity {out['parity_id']} · run {out['run_id']} · snapshot {out['snapshot_id']} · "
              f"excel rows {out['rows_excel']:,} · engine rows {out['rows_engine']:,} · joined {out['rows_joined']:,}")
        print(f"{'col':<5} {'label':<34} {'match %':>8} {'mismatch':>9} {'sum excel':>14} {'sum engine':>14} {'max diff':>10}")
        for r in out["report"]:
            print(f"{r['sheet']:<5} {r['label'][:34]:<34} {100 * (r['match_pct'] or 0):>7.2f}% {r['mismatch']:>9,} "
                  f"{(r['sum_excel'] or 0):>14,.2f} {(r['sum_engine'] or 0):>14,.2f} {(r['max_abs_diff'] or 0):>10,.3f}")
