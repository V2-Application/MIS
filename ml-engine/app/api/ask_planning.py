"""V2 Ask - planning-module knowledge (11-Dec-2026).

The planning algorithms live in the separate DFS portal (E:\\AKASH\\SALE_PLAN): sale plan, budget, transfer-in,
purchase plan, sub-level grids, contribution %, space / display plan, NAT / State SSN models. Their logic was
written up from that code into ask_knowledge/planning.md, one "## " section per topic. Ask reads a section on
demand with the planning_logic tool instead of carrying ~all of it in SYSTEM (prompt size, cost, and voice
answers grow when SYSTEM grows - see CHAT_STYLE in ceo_chat.py).

Same for V2Pulse (E:\\AKASH\\V2pulse, repo V2-Application/v2-pulse): its MIS explorers, gap reports, cockpits and
dashboards are written up in ask_knowledge/v2pulse.md and read with the v2pulse_logic tool. Both references are
watched daily by ask_planning_watch.py.
"""
from __future__ import annotations

import os
import re

from . import ask_planning_watch as watch

_KNOW = os.path.join(os.path.dirname(__file__), "ask_knowledge")
_PATH = os.path.join(_KNOW, "planning.md")
_PULSE_PATH = os.path.join(_KNOW, "v2pulse.md")
_CACHE: dict = {}                       # kb -> {"mtime", "sections"}
TOOL_KB = {"planning_logic": "planning", "v2pulse_logic": "v2pulse"}
NAMES = set(TOOL_KB)
MAX_CHARS = 30000
_MISSING = {"planning": "The planning reference is not installed on this server.",
            "v2pulse": "The V2Pulse reference is not installed on this server."}


def _path(kb: str) -> str:
    return _PATH if kb == "planning" else _PULSE_PATH


def _sections(kb: str = "planning") -> list[dict]:
    """[{key, title, text}] from the reference file, re-read when the file changes."""
    try:
        mt = os.path.getmtime(_path(kb))
    except OSError:
        return []
    c = _CACHE.setdefault(kb, {"mtime": None, "sections": []})
    if c["mtime"] != mt:
        with open(_path(kb), encoding="utf-8") as f:
            raw = f.read()
        out = []
        for part in re.split(r"(?m)^## ", raw)[1:]:
            title, _, body = part.partition("\n")
            title = title.strip()
            key = re.sub(r"[^a-z0-9]+", "_", title.lower()).strip("_")
            out.append({"key": key, "title": title, "text": f"## {title}\n{body.strip()}"})
        c.update(mtime=mt, sections=out)
    return c["sections"]


def topics(kb: str = "planning") -> list[dict]:
    return [{"topic": s["key"], "title": s["title"]} for s in _sections(kb)]


def _score(sec: dict, words: list[str]) -> int:
    t, body = sec["title"].lower(), sec["text"].lower()
    return sum(5 * (w in t) + min(body.count(w), 5) for w in words)


def lookup(topic: str | None, text: str | None, kb: str = "planning") -> dict:
    secs = _sections(kb)
    if not secs:
        return {"error": _MISSING[kb]}
    topic = (topic or "").strip().lower()
    if topic in ("", "index", "list"):
        if not (text or "").strip():
            st = watch.status(kb)
            return {"topics": topics(kb), "note": "Call again with one topic, or with text to search.",
                    "freshness": {"reference_written": st.get("baseline_written"), "last_check": st.get("checked_at"),
                                  "source_files_changed_since": st.get("changed") or {},
                                  "check_error": st.get("error")}}
    hit = next((s for s in secs if s["key"] == topic), None)
    if hit:
        return _with_warning({"topic": hit["key"], "text": hit["text"][:MAX_CHARS]}, [hit["key"]], kb)
    words = [w for w in re.findall(r"[a-z0-9_%]+", f"{topic} {text or ''}".lower()) if len(w) > 2]
    ranked = sorted(((_score(s, words), s) for s in secs), key=lambda x: -x[0])
    best = [s for sc, s in ranked if sc > 0][:2]
    if not best:
        return {"topics": topics(kb), "note": "No section matched - pick a topic from the list."}
    text_out = "\n\n".join(s["text"] for s in best)[:MAX_CHARS]
    return _with_warning({"topics_returned": [s["key"] for s in best], "text": text_out,
                          "other_topics": [s["key"] for s in secs if s not in best]}, [s["key"] for s in best], kb)


def _with_warning(out: dict, keys: list[str], kb: str = "planning") -> dict:
    warns = [w for w in (watch.warning_for(k, kb) for k in keys) if w]
    if warns:
        out["warning"] = " ".join(warns)
    return out


async def run(name: str, inp: dict, ctx) -> dict:
    if name in TOOL_KB:
        return lookup(inp.get("topic"), inp.get("text"), TOOL_KB[name])
    return {"error": f"Unknown tool {name}"}
