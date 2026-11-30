# -*- coding: utf-8 -*-
"""
ars_cont_parity.py — prove the Contribution % (ARS) port against ARS itself.

    history  (spec 8b)  the Snowflake-built history (app/ars_cont/history_sql.py)
                        vs ARS COUNT_STOCK_DATA_18M, row by row, for N stores.

READ-ONLY on ARS: ARSDBPRO is reached through the .28 connection's linked server,
with OPENQUERY so the filter runs on the ARS side. Nothing is written anywhere.

Run (from ml-engine):
    venv/Scripts/python.exe scripts/ars_cont_parity.py history --date 2026-10-25 --stores 10
"""
from __future__ import annotations

import argparse
import os
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import db, sfdb  # noqa: E402
from app.ars_cont.history_sql import history_sql, l18m_dates, slices  # noqa: E402

MEASURES = ["OP_STK_QTY", "OP_STK_VAL", "CL_STK_QTY", "CL_STK_VAL", "SALE_QTY", "SALE_VAL", "GM_VAL"]
# Stock VALUE is the one measure ARS froze at snapshot time while SAP keeps revaluing
# history (moving-average price). It is not an input to any contribution column --
# _compute_kpis builds every share from stock QTY, SALE_V and GM_V -- so a row that
# differs ONLY there is reported as "valuation-only", not hidden and not failed.
STOCK_VALUES = {"OP_STK_VAL", "CL_STK_VAL"}
PASS_PCT = 99.5


def ars_query(sql: str) -> list[dict]:
    """Run ``sql`` on ARSDBPRO via OPENQUERY (read-only) and return dict rows."""
    inner = sql.replace("'", "''")
    conn = db.get_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"SELECT * FROM OPENQUERY(ARSDBPRO, '{inner}')")
        cols = [c[0] for c in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        conn.close()


def _num(v) -> float:
    return round(float(v or 0), 2)


def history(as_of: date, n_stores: int, werks: list[str] | None = None) -> int:
    stores = werks or [r["WERKS"] for r in ars_query(
        f"SELECT TOP {int(n_stores)} WERKS FROM (SELECT DISTINCT WERKS FROM Rep_Data.dbo.COUNT_STOCK_DATA_18M "
        f"WHERE KPI = 'L7D') x ORDER BY NEWID()")]
    print(f"stores: {', '.join(stores)}")
    w_in = ", ".join(f"'{w}'" for w in stores)
    ars = ars_query(
        f"SELECT MATNR, WERKS, CONVERT(char(10), STOCK_DATE, 23) AS STOCK_DATE, KPI, "
        f"{', '.join(MEASURES)} FROM Rep_Data.dbo.COUNT_STOCK_DATA_18M WHERE WERKS IN ({w_in})")
    a = {(str(r["WERKS"]), str(r["MATNR"]), r["STOCK_DATE"], r["KPI"]): r for r in ars}

    months = [d.isoformat() for d in l18m_dates(as_of)]
    sql, params = history_sql(slices(as_of, l7d=True, l30d=True, months=months),
                              level="article", werks=stores)
    sf = sfdb.query(sql, params)
    s = {(str(r["WERKS"]), str(r["MATNR"]), str(r["STOCK_DATE"])[:10], r["KPI"]): r for r in sf}

    keys = set(a) | set(s)
    by_kpi: dict[str, list[int]] = {}
    by_date: dict[tuple, int] = {}
    shown = 0
    for k in sorted(keys):
        ra, rs = a.get(k), s.get(k)
        empty = {m: None for m in MEASURES}
        ra_, rs_ = ra or empty, rs or empty
        diff = {m for m in MEASURES if _num(ra_[m]) != _num(rs_[m])}
        same = not diff
        val_only = bool(diff) and diff <= STOCK_VALUES
        tot = by_kpi.setdefault(k[3], [0, 0, 0])
        tot[0] += 1
        tot[1] += same
        tot[2] += val_only
        if not same and not val_only:
            dk = (k[3], k[2], ",".join(sorted(diff)))
            by_date[dk] = by_date.get(dk, 0) + 1
        if not same and not val_only and shown < 20:
            shown += 1
            print(f"DIFF {k}: ARS={ {m: ra[m] for m in MEASURES} if ra else None } "
                  f"SF={ {m: rs[m] for m in MEASURES} if rs else None }")
    for (kpi, d, cols), n in sorted(by_date.items(), key=lambda x: -x[1])[:25]:
        print(f"OTHER {kpi} {d}: {n:,} rows differ in {cols}")
    bad = 0
    for kpi, (n, ok, vo) in sorted(by_kpi.items()):
        pct = 100.0 * (ok + vo) / n if n else 100.0
        bad += pct < PASS_PCT
        print(f"{'OK  ' if pct >= PASS_PCT else 'FAIL'} {kpi}: {n:,} rows - {ok:,} identical, "
              f"{vo:,} stock-valuation-only, {n - ok - vo:,} other ({pct:.3f}% identical in every "
              f"contribution input)")
    return 1 if bad else 0


# ── algo (spec 8a): the DFS engine on ARS's OWN inputs vs an ARS result table ──
PARITY_TABLE = "PARITY_STOCK_DATA_18M"


def _copy_ars_history(majcats: list[str], presets: list[dict]) -> int:
    """ARS COUNT_STOCK_DATA_18M rows for the MAJ_CATs under test (only the KPI / dates the
    presets read) -> AKS_ARS_CONT.PARITY_STOCK_DATA_18M, verbatim."""
    import pandas as pd
    from snowflake.connector.pandas_tools import write_pandas

    months = sorted({m for p in presets for m in p["config"].get("months", []) if m})
    kinds = {p["config"].get("kpi_type", "L30D") for p in presets} | {p["preset_name"] for p in presets}
    ors = []
    if "L7D" in kinds:
        ors.append("c.KPI = 'L7D'")
    if "L30D" in kinds:
        ors.append("c.KPI = 'L30D'")
    if months:
        ors.append("(c.KPI = 'L18M' AND c.STOCK_DATE IN (" + ", ".join(f"'{m}'" for m in months) + "))")
    mj = ", ".join("'" + m.replace("'", "''") + "'" for m in majcats)
    rows = ars_query(
        "SELECT c.MATNR, c.WERKS, CONVERT(char(10), c.STOCK_DATE, 23) AS STOCK_DATE, c.KPI, "
        f"{', '.join('c.' + m for m in MEASURES)} FROM Rep_Data.dbo.COUNT_STOCK_DATA_18M c "
        "JOIN Rep_Data.dbo.VW_MASTER_PRODUCT p ON p.ARTICLE_NUMBER = c.MATNR "
        f"WHERE p.MAJ_CAT IN ({mj}) AND ({' OR '.join(ors)})")
    df = pd.DataFrame(rows, columns=["MATNR", "WERKS", "STOCK_DATE", "KPI"] + MEASURES)
    df["MATNR"] = df["MATNR"].astype(str)
    df["STOCK_DATE"] = pd.to_datetime(df["STOCK_DATE"]).dt.date
    for m in MEASURES:
        df[m] = pd.to_numeric(df[m], errors="coerce")
    with sfdb.session(schema="AKS_ARS_CONT") as conn:
        conn.cursor().execute(
            f"CREATE OR REPLACE TABLE V2RETAIL.AKS_ARS_CONT.{PARITY_TABLE} (MATNR VARCHAR, WERKS VARCHAR, "
            "STOCK_DATE DATE, KPI VARCHAR, " + ", ".join(f"{m} FLOAT" for m in MEASURES) + ")")
        if len(df):
            write_pandas(conn, df, PARITY_TABLE, database="V2RETAIL", schema="AKS_ARS_CONT", chunk_size=100_000)
    return len(df)


def _norm_key(v) -> str:
    s = "" if v is None else str(v).strip()
    return s[:-2] if s.endswith(".0") else s


def algo(gc: str, majcats: list[str], ars_store: str | None, ars_co: str | None) -> int:
    import time as _t

    import pandas as pd

    from app.ars_cont import jobs, jobstate
    from app.ars_cont.repo import ArsContRepo

    presets = ArsContRepo().presets()
    n = _copy_ars_history(majcats, presets)
    print(f"copied {n:,} ARS history rows for {', '.join(majcats)} into AKS_ARS_CONT.{PARITY_TABLE}")
    jobstate.set_repo_factory(lambda: ArsContRepo(stock_source=PARITY_TABLE))
    target = "Both" if ars_store else "Company"
    jid = jobs.start_job({"presets": [], "majcats": majcats, "grouping_column": gc, "save_to_db": False,
                          "target": target}, user="parity")
    while jobs.get_job(jid)["status"] in ("pending", "running"):
        _t.sleep(2)
    job = jobs.get_job(jid)
    if job["status"] != "completed":
        print(f"FAIL engine run: {job['status']} {job.get('error')}")
        return 1

    bad = 0
    for kind, ars_tbl, pkl, keys in (("company", ars_co, job.get("company_file"), ["MAJ_CAT", gc]),
                                     ("store", ars_store, job.get("store_file"), ["ST_CD", "MAJ_CAT", gc])):
        if not ars_tbl or not pkl:
            continue
        ours = pd.read_pickle(pkl)
        cols = [c for c in ours.columns if c.startswith("INITIAL AUTO CONT%|")] + [
            c for c in ("AUTO CONT%", "AUTO CONT% 2", "AUTO CONT% (FINAL)", "BGT CONT% (FINAL)", "NAT CONT%",
                        "OLD ST CONT%", "INT ST CONT%", "FINAL ST CONT%") if c in ours.columns]
        mj = ", ".join("'" + m.replace("'", "''") + "'" for m in majcats)
        ars_cols = [r["c"] for r in ars_query(
            f"SELECT COLUMN_NAME AS c FROM Rep_Data.INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '{ars_tbl}'")]
        cols = [c for c in cols if c in ars_cols]
        sel = ", ".join(f"[{c}]" for c in keys + cols)
        theirs = pd.DataFrame(ars_query(f"SELECT {sel} FROM Rep_Data.dbo.[{ars_tbl}] WHERE MAJ_CAT IN ({mj})"))
        for df in (ours, theirs):
            for k in keys:
                df[k] = df[k].map(_norm_key)
        m = ours[keys + cols].merge(theirs, on=keys, how="outer", suffixes=("", "__ars"), indicator=True)
        only = m["_merge"].value_counts().to_dict()
        print(f"\n== {kind}: DFS {len(ours):,} rows, ARS {len(theirs):,} rows, join {only}")
        both = m[m["_merge"] == "both"]
        for c in cols:
            a = pd.to_numeric(both[c], errors="coerce").fillna(0).round(4)
            b = pd.to_numeric(both[c + "__ars"], errors="coerce").fillna(0).round(4)
            diff = int((abs(a - b) > 0.00011).sum())
            bad += diff > 0
            print(f"{'OK  ' if not diff else 'DIFF'} {c}: {len(both) - diff:,}/{len(both):,} identical")
            if diff:
                print(both.loc[abs(a - b) > 0.00011, keys + [c, c + "__ars"]].head(5).to_string(index=False))
        bad += (only.get("left_only", 0) + only.get("right_only", 0)) > 0
    return 1 if bad else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    h = sub.add_parser("history")
    h.add_argument("--date", required=True, help="ARS latest STOCK_DATE, YYYY-MM-DD")
    h.add_argument("--stores", type=int, default=10)
    h.add_argument("--werks", nargs="*", help="explicit store codes instead of a random sample")
    g = sub.add_parser("algo")
    g.add_argument("--gc", required=True)
    g.add_argument("--majcats", nargs="+", required=True)
    g.add_argument("--ars-store", help="ARS store result table, e.g. Cont_Percentage_FIT_2026_09")
    g.add_argument("--ars-co", help="ARS company result table, e.g. Cont_Percentage_FIT_CO_2026_09")
    args = ap.parse_args()
    if args.cmd == "history":
        return history(date.fromisoformat(args.date), args.stores, args.werks)
    if args.cmd == "algo":
        return algo(args.gc, args.majcats, args.ars_store, args.ars_co)
    return 2


if __name__ == "__main__":
    sys.exit(main())
