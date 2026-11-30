"""
floor_gap_report.py — diagnose D-Weekly FLR='NA' rows and list WEEK_WISE floor gaps.

An AUTO GANDOLA row shows FLR='NA' (and 0 in the floor-gated columns) when the
store x seg/div/sub_div has no matching row in WEEK_WISE_ST_FLOOR_MASTER for that
FY/week. This splits the stored NA rows into two buckets:

  * STALE   -> a floor DOES exist in WEEK_WISE now; the snapshot just predates it.
              Fixed by RE-RUNNING the week (Run All Weeks / Execute).
  * GENUINE -> still no floor row even with today's data. The floor master must be
              completed (upload the missing store x sub_div floors), then re-run.

It writes the GENUINE gaps (collapsed to distinct store x sub-div, with week coverage)
to a CSV for the merchandising / space team, and prints a verification summary.

Run with the ml-engine venv (has pyodbc + python-dotenv):

    ml-engine\\venv\\Scripts\\python.exe ml-engine\\scripts\\floor_gap_report.py
    # options:
    #   --fy-year 2026-2027   (value stored in ST_FLR_MAJ_CAT_AUTO_GANDOLA.FY_YEAR)
    #   --fy-short 2026-27    (value stored in WEEK_WISE_ST_FLOOR_MASTER.FY)
    #   --store HB05          (optional: focus the printed verification on one store)
    #   --week 14             (optional: restrict the gap CSV + summary to one week)
    #   --out path\\to\\gaps.csv
"""
import argparse
import csv
import os
import sys

try:
    import pyodbc
except ImportError:
    sys.exit("pyodbc not found — run this with ml-engine\\venv\\Scripts\\python.exe")

try:
    from dotenv import load_dotenv
except ImportError:
    load_dotenv = None


def build_conn_str():
    # Load ml-engine/.env (DB_SERVER / DB_DATABASE / DB_USER / DB_PASSWORD), same as the app.
    here = os.path.dirname(os.path.abspath(__file__))
    env_path = os.path.join(here, os.pardir, ".env")
    if load_dotenv and os.path.exists(env_path):
        load_dotenv(env_path)
    server = os.getenv("DB_SERVER")
    database = os.getenv("DB_DATABASE")
    user = os.getenv("DB_USER")
    pwd = os.getenv("DB_PASSWORD")
    if not (server and database):
        sys.exit("DB_SERVER / DB_DATABASE not set — check ml-engine/.env")
    cs = ("DRIVER={ODBC Driver 17 for SQL Server};"
          f"SERVER={server};DATABASE={database};"
          "TrustServerCertificate=Yes;")
    if user and pwd:
        cs += f"UID={user};PWD={pwd};"
    else:
        cs += "Trusted_Connection=Yes;"
    return cs


# The unmatched-floor join, shared by every query below. `A.` = stored target row,
# `C.` = current WEEK_WISE floor. C.FLR IS NULL => this stored NA is a GENUINE gap.
def _gap_join(fy_year, fy_short, week=None, store=None):
    where = [f"T.FY_YEAR='{fy_year}'", "T.FLR='NA'"]
    if week is not None:
        where.append(f"T.FY_WEEK={int(week)}")
    if store:
        where.append(f"T.ST_CD='{store}'")
    return f"""
        FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA T
        LEFT JOIN WEEK_WISE_ST_FLOOR_MASTER C
               ON LTRIM(RTRIM(C.ST_CD))  = LTRIM(RTRIM(T.ST_CD))
              AND LTRIM(RTRIM(C.SEG))    = LTRIM(RTRIM(T.SEG))
              AND LTRIM(RTRIM(C.DIV))    = LTRIM(RTRIM(T.DIV))
              AND LTRIM(RTRIM(C.SUB_DIV))= LTRIM(RTRIM(T.SUB_DIV))
              AND LTRIM(RTRIM(C.FY))     = '{fy_short}'
              AND C.FY_WEEK             = T.FY_WEEK
        WHERE {' AND '.join(where)}"""


def main():
    ap = argparse.ArgumentParser(description="D-Weekly FLR='NA' floor-gap report")
    ap.add_argument("--fy-year", default="2026-2027", help="ST_FLR_MAJ_CAT_AUTO_GANDOLA.FY_YEAR")
    ap.add_argument("--fy-short", default="2026-27", help="WEEK_WISE_ST_FLOOR_MASTER.FY")
    ap.add_argument("--store", default=None, help="focus verification on one store code (e.g. HB05)")
    ap.add_argument("--week", type=int, default=None, help="restrict to one FY_WEEK")
    ap.add_argument("--out", default=None, help="output CSV path for the genuine gaps")
    args = ap.parse_args()

    out = args.out or os.path.join(
        os.path.dirname(os.path.abspath(__file__)),
        f"week_wise_floor_gaps_FY{args.fy_year}.csv")

    cn = pyodbc.connect(build_conn_str(), autocommit=True)
    cur = cn.cursor()

    # 1) Two-bucket split (STALE vs GENUINE) over the stored NA rows.
    print(f"\n=== NA split for FY_YEAR={args.fy_year}"
          + (f" week={args.week}" if args.week else "")
          + (f" store={args.store}" if args.store else "") + " ===")
    cur.execute(
        "SELECT SUM(CASE WHEN C.FLR IS NOT NULL THEN 1 ELSE 0 END) AS stale_now_matched, "
        "       SUM(CASE WHEN C.FLR IS NULL THEN 1 ELSE 0 END)      AS genuine_gap, "
        "       COUNT(*) AS total_stored_na "
        + _gap_join(args.fy_year, args.fy_short, args.week, args.store))
    r = cur.fetchone()
    print(f"  STALE (re-run fixes)     : {r.stale_now_matched or 0:,}")
    print(f"  GENUINE (floor missing)  : {r.genuine_gap or 0:,}")
    print(f"  total stored NA          : {r.total_stored_na or 0:,}")

    # 2) Per-store focus (optional).
    if args.store:
        print(f"\n=== {args.store} stored FLR distribution"
              + (f" week={args.week}" if args.week else "") + " ===")
        w = f"AND FY_WEEK={int(args.week)}" if args.week else ""
        cur.execute(
            "SELECT FLR, COUNT(*) c FROM ST_FLR_MAJ_CAT_AUTO_GANDOLA "
            f"WHERE ST_CD='{args.store}' AND FY_YEAR='{args.fy_year}' {w} "
            "GROUP BY FLR ORDER BY FLR")
        for row in cur.fetchall():
            print(f"  FLR={row.FLR!s:<4} : {row.c:,}")

    # 3) Write the GENUINE gaps, collapsed to distinct store x sub-div with week coverage.
    print(f"\n=== writing genuine gaps -> {out} ===")
    cur.execute(
        "SELECT T.ST_CD, MAX(T.ST_NM) AS ST_NM, T.SEG, T.DIV, T.SUB_DIV, "
        "       COUNT(DISTINCT T.FY_WEEK) AS weeks_missing, "
        "       MIN(T.FY_WEEK) AS min_wk, MAX(T.FY_WEEK) AS max_wk "
        + _gap_join(args.fy_year, args.fy_short, args.week, args.store)
        + " AND C.FLR IS NULL "
        + " GROUP BY T.ST_CD, T.SEG, T.DIV, T.SUB_DIV "
        + " ORDER BY T.ST_CD, T.SEG, T.DIV, T.SUB_DIV")
    rows = cur.fetchall()
    hdr = ["ST_CD", "ST_NM", "SEG", "DIV", "SUB_DIV", "weeks_missing", "min_wk", "max_wk"]
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(hdr)
        for row in rows:
            w.writerow([row.ST_CD, row.ST_NM, row.SEG, row.DIV, row.SUB_DIV,
                        row.weeks_missing, row.min_wk, row.max_wk])
    print(f"  wrote {len(rows):,} distinct store x sub-div gap combos")

    cn.close()


if __name__ == "__main__":
    main()
