"""Live checks of a custom report against Snowflake, and Verify for the catalogue and the key map.

validate(): static model checks first (model.validate); if they pass, the generated SQL is compiled
(LIMIT 0, no rows read), then per join the FAN-OUT (does the joined side repeat the key?) and the MATCH
RATE (how many base keys find a partner), the scan size (EXPLAIN) and a 100-row preview. Every query has a
time budget; a check that runs out of time becomes a warning ("could not measure"), never a hang.
All read-only, on the read warehouse.
"""
from __future__ import annotations

import json
import time

from .. import sfdb
from ..report_snapshot import engine as RE
from . import compiler as C
from . import model as M
from . import store as S

CHECK_TIMEOUT_S = 90
COMPILE_TIMEOUT_S = 300
PREVIEW_TIMEOUT_S = 120
PREVIEW_ROWS = 100
MATCH_WARN = 0.95
SCAN_WARN_GB = 50


def _session_timeout(cur, seconds: int) -> None:
    cur.execute(f"ALTER SESSION SET STATEMENT_TIMEOUT_IN_SECONDS = {int(seconds)}")


def _timed_out(e) -> bool:
    s = str(e).lower()
    return "timeout" in s or "canceled" in s or "cancelled" in s


def _key_list(cols) -> str:
    return ", ".join(C.q(c) for c in cols)


def fanout(cur, source: str, cols: list[str]) -> dict:
    """{keys, dupKeys, maxRows}: how often each key combination repeats in `source`."""
    cur.execute(f"""SELECT COUNT(*), COUNT_IF(N > 1), MAX(N) FROM
                    (SELECT COUNT(*) AS N FROM {source} X GROUP BY {_key_list(cols)})""")
    k, d, mx = cur.fetchone()
    return {"keys": int(k or 0), "dupKeys": int(d or 0), "maxRows": int(mx or 0), "queryId": cur.sfqid}


def match_rate(cur, left_src: str, left_cols: list[str], right_src: str, right_cols: list[str],
               left_fams=None, right_fams=None) -> dict:
    """{leftKeys, matched, rate}: distinct non-empty left keys that find a partner on the right. With the
    families given, a text/number pair is compared as text (model.key_sql), as the report does."""
    lf = left_fams or [None] * len(left_cols)
    rf = right_fams or [None] * len(right_cols)
    lsel = ", ".join(f"{M.key_sql(C.q(c), lf[n], rf[n])} AS K{n}" for n, c in enumerate(left_cols))
    rsel = ", ".join(f"{M.key_sql(C.q(c), rf[n], lf[n])} AS K{n}" for n, c in enumerate(right_cols))
    lnn = " AND ".join(f"{C.q(c)} IS NOT NULL" for c in left_cols)
    on = " AND ".join(f"L.K{n} = R.K{n}" for n in range(len(left_cols)))
    cur.execute(f"""SELECT COUNT(*), COUNT(R.K0) FROM (SELECT DISTINCT {lsel} FROM {left_src} X WHERE {lnn}) L
                    LEFT JOIN (SELECT DISTINCT {rsel}, TRUE AS P FROM {right_src} Y) R ON {on}""")
    t, m = cur.fetchone()
    t, m = int(t or 0), int(m or 0)
    return {"leftKeys": t, "matched": m, "rate": (m / t) if t else None, "queryId": cur.sfqid}


def _scan_gb(cur, sql: str):
    try:
        cur.execute(f"EXPLAIN USING JSON {sql}")
        plan = json.loads(cur.fetchone()[0])
        stats = plan.get("GlobalStats") or {}
        return round((stats.get("bytesAssigned") or 0) / 1e9, 2), stats.get("partitionsAssigned"), stats.get("partitionsTotal")
    except Exception:  # noqa: BLE001 - the size is advice, never a reason to fail
        return None, None, None


def validate(mdl: dict, user: str, rid=None, quick: bool = False) -> dict:
    """{ok, validationId, modelHash, issues, sql, preview}. Saves the run (CR_VALIDATION_RUN).
    quick=True: static checks + Snowflake compile only (seconds); fan-out, match rate, scan size and preview
    are skipped and that is recorded as a warning, so publishing asks for a reason like any other warning."""
    t0 = time.time()
    m = M.normalise(mdl)
    ids = [m["base"]["dataset"]] + [j["dataset"] for j in m["joins"]]
    meta = S.meta_for(ids)
    issues = M.validate(m, meta)
    for f in m["filters"]:
        j = next((x for x in m["joins"] if x["alias"] == f["alias"]), None)
        if j and j["type"] == "LEFT":
            issues.append(M.issue("FILTER_ON_LEFT_JOIN", "WARNING", "filters",
                                  f"A filter on {meta.get(j['dataset'], {}).get('label', f['alias'])} ({f['alias']}, a LEFT join) also drops "
                                  "base rows that have no partner there.",
                                  "Fine if that is intended; otherwise filter on the base dataset."))
            break
    sql, preview = None, None
    if not M.errors(issues) and quick:
        # no Snowflake at all: names/types are already checked against the catalogue (model.validate);
        # the real compile happens when Publish creates the view
        sql = C.compile_sql(m, meta)
        issues.append(M.issue("QUICK_CHECK", "WARNING", "validate",
                              "Quick check: Snowflake compile, key repeat (fan-out), match rate, scan size and the preview were skipped "
                              "(Snowflake compiles the view when it is published).",
                              "Run the full validation if the joins or keys are new or unsure."))
    elif not M.errors(issues):
        sql = C.compile_sql(m, meta)
        with sfdb.session(warehouse=sfdb.READ_WH) as conn:
            cur = conn.cursor()
            _session_timeout(cur, COMPILE_TIMEOUT_S)
            try:
                # compile only (describe-only), never executed. 18-Dec ST-GEN-ART: the VW_DT_*_TR views take
                # 33-43 s each just to compile, the whole report 108 s - over the old 90 s budget
                cols = cur.describe(sql) or []
                issues.append(M.issue("COMPILE_OK", "INFO", "validate", f"Snowflake compiles the report: {len(cols)} columns.",
                                      queryId=cur.sfqid))
            except Exception as e:  # noqa: BLE001
                issues.append(M.issue("COMPILE", "ERROR", "validate", f"Snowflake could not compile the report: {RE._short(e)}",
                                      "Usually a dataset changed since it was picked - reload the columns and check the mapping."))
            _session_timeout(cur, CHECK_TIMEOUT_S)
            if not M.errors(issues):
                al = {m["base"]["alias"]: m["base"]["dataset"], **{j["alias"]: j["dataset"] for j in m["joins"]}}
                for n, j in enumerate(m["joins"], start=1):
                    d = meta[j["dataset"]]
                    rcols = [p["right"] for p in j["on"]]
                    name = f"Join {n} ({d['label']})"
                    # fan-out: declared + verified grain covered by the join keys = unique, no query needed
                    if d["keys"] and d.get("keyUnique") and set(d["keys"]) <= set(rcols):
                        issues.append(M.issue("FANOUT_OK", "INFO", "joins", f"{name}: one row per key (grain {', '.join(d['keys'])}, verified).", join=n))
                    else:
                        try:
                            fo = fanout(cur, C.alias_source(m, meta, j["alias"]), rcols)
                            if fo["maxRows"] > 1:
                                issues.append(M.issue("FANOUT", "WARNING", "joins",
                                                      f"{name}: {fo['dupKeys']:,} of {fo['keys']:,} keys repeat, up to {fo['maxRows']:,} rows each - "
                                                      f"one row of the report can become {fo['maxRows']:,} rows and totals would count it several times.",
                                                      f"Join on more key columns{(' (its grain is ' + ', '.join(d['keys']) + ')') if d['keys'] else ''}, "
                                                      "add a filter that leaves one row per key, or pick a dataset at the right level.",
                                                      join=n, queryId=fo["queryId"]))
                            else:
                                issues.append(M.issue("FANOUT_OK", "INFO", "joins", f"{name}: one row per key ({fo['keys']:,} keys).",
                                                      join=n, queryId=fo["queryId"]))
                        except Exception as e:  # noqa: BLE001
                            issues.append(M.issue("FANOUT_UNKNOWN", "WARNING", "joins",
                                                  f"{name}: could not check whether keys repeat ({'over ' + str(CHECK_TIMEOUT_S) + ' s' if _timed_out(e) else RE._short(e)}).",
                                                  "Add filters on that dataset, or ask the admin to verify its key in the catalogue.", join=n))
                    # match rate, per left alias of the mapping
                    left_alias = j["on"][0]["leftAlias"]
                    if all(p["leftAlias"] == left_alias for p in j["on"]):
                        try:
                            mr = match_rate(cur, C.alias_source(m, meta, left_alias), [p["left"] for p in j["on"]],
                                            C.alias_source(m, meta, j["alias"]), rcols,
                                            [meta[al[left_alias]]["columns"][p["left"]] for p in j["on"]],
                                            [meta[j["dataset"]]["columns"][p["right"]] for p in j["on"]])
                            if mr["rate"] is None:
                                issues.append(M.issue("MATCH_EMPTY", "WARNING", "joins", f"{name}: the left side has no rows to match.", join=n))
                            elif mr["matched"] == 0:
                                issues.append(M.issue("MATCH_NONE", "ERROR", "joins",
                                                      f"{name}: none of {mr['leftKeys']:,} keys of {meta[al[left_alias]]['label']} is found - the key mapping is almost certainly wrong.",
                                                      "Check the mapped columns hold the same codes (e.g. store code vs store name, leading zeros).",
                                                      join=n, queryId=mr["queryId"]))
                            elif mr["rate"] < MATCH_WARN:
                                lost = "those rows are dropped (INNER join)" if j["type"] == "INNER" else f"their {d['label']} columns stay empty"
                                issues.append(M.issue("MATCH_LOW", "WARNING", "joins",
                                                      f"{name}: {mr['rate']:.1%} of keys match ({mr['matched']:,} of {mr['leftKeys']:,}); for the rest {lost}.",
                                                      "Check the key mapping, or accept it if those keys are expected to be missing.",
                                                      join=n, queryId=mr["queryId"]))
                            else:
                                issues.append(M.issue("MATCH_OK", "INFO", "joins", f"{name}: {mr['rate']:.1%} of keys match.", join=n, queryId=mr["queryId"]))
                        except Exception as e:  # noqa: BLE001
                            issues.append(M.issue("MATCH_UNKNOWN", "WARNING", "joins",
                                                  f"{name}: could not measure the match rate ({'over ' + str(CHECK_TIMEOUT_S) + ' s' if _timed_out(e) else RE._short(e)}).",
                                                  "Add filters to make the check smaller.", join=n))
                gb, pa, pt = _scan_gb(cur, sql)
                if gb is not None:
                    sev = "WARNING" if gb > SCAN_WARN_GB else "INFO"
                    issues.append(M.issue("SCAN", sev, "validate",
                                          f"Each read scans about {gb:,} GB" + (f" ({pa:,} of {pt:,} partitions)" if pa is not None and pt else "") + ".",
                                          "Add filters (dates, divisions) to read less." if sev == "WARNING" else ""))
                _session_timeout(cur, PREVIEW_TIMEOUT_S)
                try:
                    cur.execute(f"SELECT * FROM (\n{sql}\n) LIMIT {PREVIEW_ROWS}")
                    rows = cur.fetchall()
                    preview = {"columns": [d.name for d in cur.description], "rows": [[S.RS.plain(v) for v in r] for r in rows],
                               "queryId": cur.sfqid}
                    if not rows:
                        issues.append(M.issue("NO_ROWS", "WARNING", "validate", "The report returns no rows today.",
                                              "Check the filters and the INNER joins."))
                    else:
                        issues.append(M.issue("PREVIEW_OK", "INFO", "validate", f"Preview: first {len(rows)} rows read.", queryId=cur.sfqid))
                except Exception as e:  # noqa: BLE001
                    issues.append(M.issue("PREVIEW", "ERROR" if not _timed_out(e) else "WARNING", "validate",
                                          f"Preview failed: {('over ' + str(PREVIEW_TIMEOUT_S) + ' s') if _timed_out(e) else RE._short(e)}",
                                          "Add filters so the report is quicker to read."))
    mh = M.model_hash(m)
    vid = S.save_validation(rid, mh, issues, time.time() - t0, user)
    return {"ok": not M.errors(issues), "validationId": vid, "modelHash": mh, "issues": issues, "sql": sql,
            "preview": preview, "seconds": round(time.time() - t0, 1)}


# ── Verify (catalogue admin) ─────────────────────────────────────────────────────────────────────
def verify_dataset(ds_id: int) -> dict:
    d = S.dataset(ds_id)
    kc = S.keys(d.get("KEY_COLUMNS"))
    if not kc:
        raise S.CrError(400, "Declare the key columns (the grain) of this dataset first.")
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        _session_timeout(cur, 300)
        try:
            fo = fanout(cur, S.fqn(d), kc)
        except Exception as e:  # noqa: BLE001
            raise S.CrError(400, f"Could not verify: {RE._short(e)}") from None
    unique = fo["maxRows"] <= 1
    note = (f"unique: {fo['keys']:,} keys, one row each" if unique else
            f"NOT unique: {fo['dupKeys']:,} of {fo['keys']:,} keys repeat, up to {fo['maxRows']:,} rows")
    S.set_dataset_verify(ds_id, unique, note)
    return {"unique": unique, "note": note, **fo}


def verify_relationship(rel_id: int) -> dict:
    r = S.relationship(rel_id)
    left, right = S.dataset(r["LEFT_DATASET_ID"]), S.dataset(r["RIGHT_DATASET_ID"])
    lk, rk = S.keys(r["LEFT_COLUMNS"]), S.keys(r["RIGHT_COLUMNS"])
    with sfdb.session(warehouse=sfdb.READ_WH) as conn:
        cur = conn.cursor()
        _session_timeout(cur, 300)
        try:
            lf, rf = fanout(cur, S.fqn(left), lk), fanout(cur, S.fqn(right), rk)
            lc = {c["name"]: c["family"] for c in S.columns_of(left)}
            rc = {c["name"]: c["family"] for c in S.columns_of(right)}
            mr = match_rate(cur, S.fqn(left), lk, S.fqn(right), rk, [lc.get(k) for k in lk], [rc.get(k) for k in rk])
        except Exception as e:  # noqa: BLE001
            raise S.CrError(400, f"Could not verify: {RE._short(e)}") from None
    lu, ru = lf["maxRows"] <= 1, rf["maxRows"] <= 1
    card = {(True, True): "ONE_TO_ONE", (False, True): "MANY_TO_ONE", (True, False): "ONE_TO_MANY", (False, False): "MANY_TO_MANY"}[(lu, ru)]
    rate = mr["rate"]
    note = (f"{card.replace('_', ' ').lower()}; {('%.1f%%' % (rate * 100)) if rate is not None else 'n/a'} of "
            f"{left['LABEL']} keys found in {right['LABEL']}")
    S.set_relationship_verify(rel_id, card, rate, note)
    return {"cardinality": card, "matchRate": rate, "note": note}
