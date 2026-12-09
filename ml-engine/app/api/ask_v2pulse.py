"""V2 Ask <-> V2Pulse (09-Dec-2026): the assistant reads the V2Pulse library the way its pages do.

The V2Pulse module holds ~600 governed datasets, ~750 dynamic reports, ~2,900 masters and ~1,700 report-library
entries, and the owner keeps adding more - far too many to hand-list in mis_ask_sql.CATALOG. So Ask reads the
catalogue live (the V2PULSE_* tables) and queries through the module's own engines:

    v2pulse_find      keyword search over report-library entries, dynamic reports, datasets and masters
    v2pulse_describe  the fields of one dataset (dimensions / measures, plus the report's own visuals when a
                      report was named) or the columns of one master
    v2pulse_query     bi_query.run_query - SQL built only from the dataset definition, snapshot datasets
                      default to their latest date: the same figures the report shows
    v2pulse_master    masters_query.rows - search / filter one master

Nothing new reaches Snowflake that the V2Pulse pages cannot already run. A report or master added in the
catalogue is available to Ask at once (catalogue reads are cached for V2PULSE_META_TTL_S). Access: the same
v2pulse:view permission as the pages; a user without it gets a note, not data.
"""
from __future__ import annotations

import asyncio
import json
import re

ROWS_TO_MODEL = 200
_WORD = re.compile(r"[a-z0-9]{2,}")
_STOP = {"the", "of", "and", "for", "in", "report", "reports", "data", "dashboard", "ka", "ki", "ke", "me", "mein",
         "wala", "wali", "show", "dikhao", "batao", "kya", "hai", "v2pulse", "pulse"}


def _words(text: str) -> list[str]:
    seen = []
    for w in _WORD.findall((text or "").lower()):
        if w not in _STOP and w not in seen:
            seen.append(w)
    return seen[:6]


async def allowed(ctx) -> str | None:
    """None when this user may read V2Pulse; otherwise the note the model gets."""
    from ..v2pulse import enabled
    if not enabled():
        return "The V2Pulse module is switched off on this server."
    user = ctx.get("user") or {}
    perms = user.get("permissions")
    if perms is None and user.get("id") is not None:
        from .security import _permissions_of
        try:
            perms = await asyncio.to_thread(_permissions_of, user["id"])
        except Exception:  # noqa: BLE001
            perms = []
    if "v2pulse:view" not in (perms or []):
        return "This user has no access to the V2Pulse reports (permission v2pulse:view) - say so, and answer from the MIS data instead if it can."
    return None


def _like(words: list[str], cols: str) -> tuple[str, dict]:
    parts, binds = [], {}
    for i, w in enumerate(words):
        binds[f"w{i}"] = f"%{w}%"
        parts.append(f"LOWER({cols}) LIKE @w{i}")
    return " AND ".join(parts) or "TRUE", binds


def _find_sync(text: str, kind: str | None) -> dict:
    from ..v2pulse import store
    words = _words(text)
    if not words:
        return {"error": "Give one or more key words (e.g. 'allocation gap', 'dg service', 'vendor master')."}
    T = store.T
    hay = "COALESCE(name,'') || ' ' || COALESCE(description,'') || ' ' || COALESCE({k},'')"
    sources = {
        "report": (f"SELECT 'report' AS kind, code AS ref, name, description, target_type AS tt, target_ref AS tr "
                   f"FROM {T['REPORT']} WHERE COALESCE(status,'live') = 'live' AND {{w}}", hay.format(k="code")),
        "dashboard": (f"SELECT 'dashboard' AS kind, id AS ref, name, description, 'dataset' AS tt, dataset_code AS tr "
                      f"FROM {T['DASHBOARD']} WHERE COALESCE(status,'published') = 'published' AND {{w}}", hay.format(k="category")),
        "dataset": (f"SELECT 'dataset' AS kind, code AS ref, name, description, NULL AS tt, NULL AS tr "
                    f"FROM {T['DATASET']} WHERE COALESCE(status,'live') = 'live' AND {{w}}", hay.format(k="code")),
        "master": (f"SELECT 'master' AS kind, code AS ref, name, description, NULL AS tt, NULL AS tr "
                   f"FROM {T['MASTER']} WHERE COALESCE(status,'live') = 'live' AND {{w}}", hay.format(k="code")),
    }
    kinds = [kind] if kind in sources else list(sources)

    def run(ws):
        out = []
        for k in kinds:
            sql, cols = sources[k]
            where, binds = _like(ws, cols)
            out += store._q(sql.format(w=where) + " LIMIT 40", binds)
        return out

    rows = run(words)
    loose = False
    if not rows and len(words) > 1:   # no entry has every word: the ones with most of them
        loose = True
        rows = []
        for w in words:
            rows += run([w])

    def score(r):
        name = (r.get("name") or "").lower()
        allt = name + " " + (r.get("description") or "").lower()
        return (sum(2 for w in words if w in name) + sum(1 for w in words if w in allt),
                {"dataset": 3, "dashboard": 2, "master": 2, "report": 1}.get(r["kind"], 0))
    seen, hits = set(), []
    for r in sorted(rows, key=score, reverse=True):
        key = (r["kind"], r["ref"])
        if key in seen:
            continue
        seen.add(key)
        hits.append(r)
        if len(hits) >= 15:
            break
    out = []
    for r in hits:
        item = {"kind": r["kind"], "name": r["name"], "about": (r.get("description") or "")[:220]}
        if r["kind"] == "dataset":
            item["dataset"] = r["ref"]
        elif r["kind"] == "dashboard":
            item.update(report_id=r["ref"], dataset=r.get("tr"))
        elif r["kind"] == "master":
            item["master"] = r["ref"]
        else:   # report-library entry
            tt, tr = r.get("tt"), r.get("tr")
            if tt == "dashboard":
                d = store.dashboard(tr) if tr else None
                item.update(report_id=tr, dataset=(d or {}).get("dataset_code"))
            elif tt == "master":
                item["master"] = tr
            else:
                item["opens_in_v2pulse"] = True
                item["note"] = "Opens in V2Pulse itself - its data cannot be read here; point the user to it."
        out.append(item)
    res = {"matches": out}
    if loose:
        res["note"] = "No entry had every word - these match some of them."
    if not out:
        res["note"] = "Nothing in the V2Pulse library matches - try other words, or answer from the MIS data."
    return res


def _describe_sync(dataset: str | None, master: str | None, report_id: str | None) -> dict:
    from ..v2pulse import bi_query, masters_query, store
    if master:
        m = store.master(master)
        if not m:
            return {"error": f"No V2Pulse master '{master}'."}
        cols = [{"name": c["name"], "label": c.get("label") or c["name"], "type": c.get("type", "text")}
                for c in masters_query.cols(m) if not c.get("hidden")]
        return {"master": m["code"], "name": m["name"], "about": (m.get("description") or "")[:600],
                "rows": m.get("row_count"), "refresh": m.get("refresh_note") or "", "columns": cols[:150]}
    visuals = None
    if report_id:
        r = store.dashboard(report_id)
        if not r:
            return {"error": f"No V2Pulse report '{report_id}'."}
        dataset = r["dataset_code"]
        visuals = []
        for p in (r.get("definition") or {}).get("pages") or []:
            for v in p.get("visuals") or []:
                visuals.append({"page": p.get("name"), "title": v.get("title"), "type": v.get("type"),
                                "dims": v.get("dims") or [], "measures": v.get("measures") or []})
        visuals = visuals[:40]
    d = store.dataset(dataset or "")
    if not d:
        return {"error": f"No V2Pulse dataset '{dataset}'."}
    s = bi_query.shape_dataset(d)
    out = {"dataset": s["code"], "name": s["name"], "about": s["description"][:600],
           "refresh": s.get("refresh_note") or "",
           "snapshot_dim": s.get("snapshot_dim"),
           "dimensions": [{k: x.get(k) for k in ("key", "label", "type") if x.get(k)} for x in s["dimensions"]][:150],
           "measures": [{k: x.get(k) for k in ("key", "label", "agg", "format") if x.get(k)} for x in s["measures"]][:120]}
    if s.get("snapshot_dim"):
        out["snapshot_note"] = ("Each date of the snapshot field is a full picture: queries default to the latest one. "
                                "Never add up several snapshot dates.")
    if visuals is not None:
        out["report_visuals"] = visuals
    return out


def _query_sync(inp: dict) -> dict:
    from ..v2pulse import bi_query, store
    from .http import ApiError
    d = store.dataset(str(inp.get("dataset") or ""))
    if not d or (d.get("status") or "live") != "live":
        return {"error": f"No live V2Pulse dataset '{inp.get('dataset')}' - use v2pulse_find."}
    sort = None
    if inp.get("sort_by"):
        sort = {"by": inp["sort_by"], "dir": "asc" if inp.get("descending") is False else "desc"}
    try:
        q = bi_query.Query(dataset=d["code"], dims=list(inp.get("dims") or [])[:25],
                           measures=list(inp.get("measures") or [])[:40],
                           filters=[bi_query.Filter(**f) for f in (inp.get("filters") or [])[:30]],
                           sort=sort, limit=max(1, min(int(inp.get("limit") or 50), ROWS_TO_MODEL)))
        res = bi_query.run_query(d, q)
    except ApiError as e:
        return {"error": str(e) or "The query was refused.", "hint": "Check the keys with v2pulse_describe."}
    except (ValueError, TypeError) as e:
        return {"error": f"Bad query: {str(e)[:300]}"}
    cols = [c.get("label") or c.get("key") for c in res["columns"]]
    return {"source": f"V2Pulse - {d['name']}", "as_of": res.get("snapshot"), "refresh": d.get("refresh_note") or "",
            "columns": cols, "rows": res["rows"][:ROWS_TO_MODEL], "truncated": res.get("truncated")}


def _master_sync(inp: dict) -> dict:
    from ..v2pulse import masters_query, store
    from .http import ApiError
    m = store.master(str(inp.get("master") or ""))
    if not m or (m.get("status") or "live") != "live":
        return {"error": f"No live V2Pulse master '{inp.get('master')}' - use v2pulse_find."}
    size = 100 if int(inp.get("limit") or 50) > 50 else 50
    try:
        fl = masters_query.parse_filters(json.dumps(inp.get("filters") or []), m)
        res = masters_query.rows(m, str(inp.get("search") or "")[:100], fl, "", "asc", 1, size)
    except ApiError as e:
        return {"error": str(e) or "The lookup was refused.", "hint": "Check the column names with v2pulse_describe."}
    return {"source": f"V2Pulse master - {m['name']}", "total_rows": res["total"], "rows": res["data"][:size],
            "refresh": m.get("refresh_note") or ""}


async def run(name: str, inp: dict, ctx) -> dict:
    no = await allowed(ctx)
    if no:
        return {"note": no}
    if name == "v2pulse_find":
        return await asyncio.to_thread(_find_sync, str(inp.get("text") or ""), inp.get("kind"))
    if name == "v2pulse_describe":
        return await asyncio.to_thread(_describe_sync, inp.get("dataset"), inp.get("master"), inp.get("report_id"))
    if name == "v2pulse_query":
        return await asyncio.to_thread(_query_sync, inp)
    if name == "v2pulse_master":
        return await asyncio.to_thread(_master_sync, inp)
    return {"error": f"Unknown tool {name}"}


NAMES = {"v2pulse_find", "v2pulse_describe", "v2pulse_query", "v2pulse_master"}
