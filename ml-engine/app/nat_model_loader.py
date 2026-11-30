"""nat_model_loader.py — load the NATIONAL MAJ_CAT MODEL workbook into Snowflake.

    python -m app.nat_model_loader "<path to .xlsx>" --period "2026-2027 JUL-SEP"

WHAT THIS WRITES, AND WHAT IT NEVER TOUCHES
    writes  AKS_BRONZE.BRZ_NAT_MODEL_IMPORT   raw landing, one row per sheet row
            AKS_SILVER.SLV_NAT_MODEL_DIM      the model, one row per DIM_TYPE x row
    never   AKS_SILVER.SLV_SP_NAT_MODEL       the existing four-DIM_TYPE model.
            It is read by other things and is not this loader's to change. The
            new table carries the same column shape so a cutover is a copy.

THE SHEET
    '03-SSN-2 MODEL MAJ'. Header row 16, sub-header 17, data from row 18.
    Columns are located BY HEADER TEXT, not by position — the three model sheets
    in this workbook already differ in where the same column sits (the STATE-SSN
    sheet has no 'W CONT%', so everything after it shifts by two), and next
    quarter's file will differ again.

SEASONS
    LW and HW are dropped (198 rows each). That is a stated planning decision,
    so the count is reported rather than silently applied.

THE TWO BANDS
    Row 14 carries band titles: 'FOR NON POOJA' above c29-c30 and 'FOR POOJA'
    above c38-c39. Both bands have the SAME header text ('BGT AUTO INT FIX',
    'BGT AUTO FINAL FIX'), so header text alone cannot tell them apart — they
    are disambiguated by which band title they fall under, reading row 14 left
    to right. Getting this wrong silently swaps puja and non-puja allocations,
    which is why it is done positionally against the band boundaries rather than
    by taking the first or last match.
"""
from __future__ import annotations

import argparse
import logging
import os
import sys
from collections import defaultdict

from . import sfdb

logger = logging.getLogger(__name__)

SHEET = "03-SSN-2 MODEL MAJ"
HEADER_ROW = 16
BAND_ROW = 14
DATA_ROW = 18
DROP_SSN = {"LW", "HW"}

BRZ = f"{sfdb.BRONZE}.BRZ_NAT_MODEL_IMPORT" if hasattr(sfdb, "BRONZE") else "V2RETAIL.AKS_BRONZE.BRZ_NAT_MODEL_IMPORT"
SLV = "V2RETAIL.AKS_SILVER.SLV_NAT_MODEL_DIM"


def _norm(v) -> str:
    return " ".join(str(v).split()).upper() if v is not None else ""


def _num(v):
    return float(v) if isinstance(v, (int, float)) else None


def _txt(v):
    s = " ".join(str(v).split()) if v is not None else ""
    return s or None


def resolve_columns(header: tuple, band: tuple) -> dict:
    """Map header text -> 1-based column index, with the two puja bands separated.

    The band row gives the boundaries: everything at or after 'FOR POOJA' belongs
    to the puja band, everything between 'FOR NON POOJA' and it to the non-puja
    band.
    """
    np_at = pj_at = None
    for i, v in enumerate(band, start=1):
        t = _norm(v)
        if t == "FOR NON POOJA":
            np_at = i
        elif t == "FOR POOJA":
            pj_at = i
    if np_at is None or pj_at is None:
        raise SystemExit(
            f"Row {BAND_ROW} does not carry both band titles "
            f"('FOR NON POOJA' at {np_at}, 'FOR POOJA' at {pj_at}). The sheet layout "
            "has changed; fix the loader rather than guessing which band is which.")

    idx: dict[str, int] = {}
    for i, v in enumerate(header, start=1):
        t = _norm(v)
        if not t:
            continue
        if t in ("BGT AUTO INT FIX", "BGT AUTO FINAL FIX"):
            side = "PJ" if i >= pj_at else "NP"
            idx[f"{side} {t}"] = i
        else:
            idx.setdefault(t, i)
    return idx


def _need(idx: dict, *names: str) -> int:
    for n in names:
        if n in idx:
            return idx[n]
    raise SystemExit(f"Column not found in row {HEADER_ROW}: {names[0]!r}. "
                     f"Present: {sorted(idx)[:40]}")


def parse(path: str, period: str) -> tuple[list[dict], list[dict], dict]:
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    if SHEET not in wb.sheetnames:
        raise SystemExit(f"Sheet {SHEET!r} not in {wb.sheetnames}")
    ws = wb[SHEET]

    header = band = None
    for r, row in enumerate(ws.iter_rows(min_row=1, max_row=HEADER_ROW, values_only=True), start=1):
        if r == BAND_ROW:
            band = row
        elif r == HEADER_ROW:
            header = row
    idx = resolve_columns(header, band)

    c = lambda row, n: row[n - 1] if len(row) >= n else None
    C_SEG = _need(idx, "SEG"); C_DIV = _need(idx, "DIV")
    C_REVDIV = idx.get("REV DIV"); C_NSD = idx.get("NEW SUB DIV"); C_RSD = idx.get("REV SUB DIV")
    C_MC = _need(idx, "NEW MAJCAT", "MAJ_CAT"); C_SSN = _need(idx, "SSN"); C_ST = _need(idx, "STATE")
    C_W = idx.get("W CONT%"); C_GRP = idx.get("STATE GRP W CONT%")
    C_APF = idx.get("APF"); C_DNS = idx.get("AVG DNSTY (7 FT)"); C_PPA = idx.get("PER PC AREA")
    C_ASP = idx.get("ASP"); C_ACP = idx.get("ACP"); C_STK = idx.get("STK PSF")
    C_MINP = idx.get("MIN PSF ACH%"); C_MCS = idx.get("MAJ CAT STATUS")
    C_PJC = idx.get("POOJA CATEGORY BY B&M")
    C_MIN = idx.get("NEW (MIN)"); C_MAX = idx.get("NEW (MAX)")
    C_NP_I = _need(idx, "NP BGT AUTO INT FIX"); C_NP_F = _need(idx, "NP BGT AUTO FINAL FIX")
    C_PJ_I = _need(idx, "PJ BGT AUTO INT FIX"); C_PJ_F = _need(idx, "PJ BGT AUTO FINAL FIX")
    C_FMF = idx.get("FINAL MODEL FIX"); C_FMFC = idx.get("FINAL MODEL FIX CONT%")

    src = os.path.basename(path)
    bronze: list[dict] = []
    silver: list[dict] = []
    dropped = 0
    seasons: dict[str, int] = defaultdict(int)

    for rno, row in enumerate(ws.iter_rows(min_row=DATA_ROW, values_only=True), start=DATA_ROW):
        if c(row, C_SEG) is None or not str(c(row, C_SEG)).strip():
            continue
        ssn = _norm(c(row, C_SSN))
        if ssn in DROP_SSN:
            dropped += 1
            continue
        seasons[ssn] += 1
        state = _norm(c(row, C_ST))
        majcat = _norm(c(row, C_MC))
        sub_div = _txt(c(row, C_NSD)) if C_NSD else None
        div = _txt(c(row, C_DIV))
        seg = _txt(c(row, C_SEG))
        grp = _num(c(row, C_GRP)) if C_GRP else None
        wct = _num(c(row, C_W)) if C_W else None
        pjc = _txt(c(row, C_PJC)) if C_PJC else None
        mn = _num(c(row, C_MIN)) if C_MIN else None
        mx = _num(c(row, C_MAX)) if C_MAX else None
        fmf = _num(c(row, C_FMF)) if C_FMF else None
        np_i, np_f = _num(c(row, C_NP_I)), _num(c(row, C_NP_F))
        pj_i, pj_f = _num(c(row, C_PJ_I)), _num(c(row, C_PJ_F))

        bronze.append({
            "PERIOD": period, "SRC_ROW_NO": rno, "SEG": seg, "DIV": div,
            "REV_DIV": _txt(c(row, C_REVDIV)) if C_REVDIV else None,
            "NEW_SUB_DIV": sub_div,
            "REV_SUB_DIV": _txt(c(row, C_RSD)) if C_RSD else None,
            "MAJ_CAT": majcat, "SSN": ssn, "STATE": state,
            "W_CONT_PCT": wct, "STATE_GRP_W_CONT_PCT": grp,
            "APF": _num(c(row, C_APF)) if C_APF else None,
            "AVG_DNSTY_7FT": _num(c(row, C_DNS)) if C_DNS else None,
            "PER_PC_AREA": _num(c(row, C_PPA)) if C_PPA else None,
            "ASP": _num(c(row, C_ASP)) if C_ASP else None,
            "ACP": _num(c(row, C_ACP)) if C_ACP else None,
            "STK_PSF": _num(c(row, C_STK)) if C_STK else None,
            "MIN_PSF_ACH_PCT": _num(c(row, C_MINP)) if C_MINP else None,
            "MAJ_CAT_STATUS": _txt(c(row, C_MCS)) if C_MCS else None,
            "POOJA_CATEGORY_BM": pjc,
            "NEW_MIN": mn, "NEW_MAX": mx,
            "NP_BGT_AUTO_INT_FIX": np_i, "NP_BGT_AUTO_FINAL_FIX": np_f,
            "PJ_BGT_AUTO_INT_FIX": pj_i, "PJ_BGT_AUTO_FINAL_FIX": pj_f,
            "FINAL_MODEL_FIX": fmf,
            "FINAL_MODEL_FIX_CONT": _num(c(row, C_FMFC)) if C_FMFC else None,
            "SRC_FILE": src,
        })

        base = {
            "PERIOD": period, "DIV": div, "SUB_DIV": sub_div, "MAJ_CAT": majcat,
            "SSN": ssn, "MIN_FIX": mn, "MAX_FIX": mx, "SEG": seg, "STATE": state,
            "WINTER_BAND": grp, "W_CONT_PCT": wct, "POOJA_CATEGORY_BM": pjc,
            "FINAL_MODEL_FIX": fmf, "SRC_ROW_NO": rno, "SRC_FILE": src,
        }
        # STATE = the FOR NON POOJA band, which is the plain state model.
        silver.append({**base, "DIM_TYPE": "STATE", "DIM_KEY": state,
                       "COMB": f"{period}|{majcat}|{state}",
                       "NAT_MODEL": np_f, "BGT_AUTO_INT_FIX": np_i})
        # STATE_PUJA = both bands, as two keys, matching SLV_SP_NAT_MODEL's
        # existing '<STATE>-PUJA' / '<STATE>-NON PUJA' convention.
        silver.append({**base, "DIM_TYPE": "STATE_PUJA", "DIM_KEY": f"{state}-NON PUJA",
                       "COMB": f"{period}|{majcat}|{state}-NON PUJA",
                       "NAT_MODEL": np_f, "BGT_AUTO_INT_FIX": np_i})
        silver.append({**base, "DIM_TYPE": "STATE_PUJA", "DIM_KEY": f"{state}-PUJA",
                       "COMB": f"{period}|{majcat}|{state}-PUJA",
                       "NAT_MODEL": pj_f, "BGT_AUTO_INT_FIX": pj_i})

    wb.close()
    stats = {"bronze_rows": len(bronze), "silver_rows": len(silver),
             "dropped_lw_hw": dropped, "seasons": dict(sorted(seasons.items()))}
    return bronze, silver, stats


def load(path: str, period: str, dry_run: bool = False) -> dict:
    bronze, silver, stats = parse(path, period)
    print(f"parsed: {stats}")
    if dry_run:
        print("dry run — nothing written")
        return stats

    # write_rows takes an EXPLICIT column list and row tuples — never dicts and
    # never positional-by-accident. Column-order drift is the failure mode that
    # produces plausible wrong numbers instead of an error, so the order is
    # derived from the dict keys once and both sides use it.
    def _cols_and_rows(recs):
        cols = list(recs[0].keys())
        return cols, [tuple(r.get(c) for c in cols) for r in recs]

    with sfdb.session(warehouse=sfdb.COMPUTE_WH) as conn:
        for tbl, recs in ((BRZ, bronze), (SLV, silver)):
            cols, tuples = _cols_and_rows(recs)
            # Period-scoped delete, handed to write_rows so the delete and the
            # load are one operation. NEVER truncate: another period must survive.
            res = sfdb.write_rows(
                tbl, cols, tuples,
                delete_where="PERIOD = @p",
                delete_params={"p": period},
                conn=conn)
            print(f"  {tbl}: {res}")

    stats["loaded"] = True
    return stats


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("path")
    ap.add_argument("--period", required=True)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.WARNING)
    print(load(a.path, " ".join(a.period.split()).upper()[:40], a.dry_run))


if __name__ == "__main__":
    main()
