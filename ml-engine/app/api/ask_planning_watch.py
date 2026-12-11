"""Daily check: has the code behind V2 Ask's written references changed since they were written? (11-Dec-2026)

Two references (KBS below), each checked against its own repo:
- planning: ask_knowledge/planning.md <- DFS portal, repo V2-Application/sale-plan (env DFS_*)
- v2pulse:  ask_knowledge/v2pulse.md  <- V2Pulse,     repo V2-Application/v2-pulse  (env PULSE_*; the token falls
            back to DFS_GITHUB_TOKEN when one token covers the whole V2-Application org)
The rest of this note describes planning; v2pulse works the same with its own files and settings.

ask_knowledge/planning.md explains the DFS portal's (repo V2-Application/sale-plan) planning algorithms. Each
"## " section ends with a "Sources:" line naming the DFS files it was written from. planning_sources.json holds
the SHA-256 of each of those files as they were when the reference was written (the baseline).

Once a day this module reads the same files again, compares, and records in logs/ask_planning_status.json which
files changed and when the change was first seen. planning_logic then adds a warning to every section whose
sources changed, so Ask says the explanation may be out of date instead of quietly giving an old formula.
Numbers are never affected - Ask reads plan figures live; only the written explanation can go stale.

The reference describes branch main of https://github.com/V2-Application/sale-plan (what the DFS runner deploys;
DFS_GITHUB_REF changes the branch). Where that branch is read from (first that works):
- DFS_REPO_PATH: a DFS git clone (on this PC E:\\AKASH\\SALE_PLAN, used when it exists). The check runs
  `git fetch origin main` and reads origin/main - never the checked-out branch, so a local feature branch
  (e.g. NIKHIL) cannot raise false warnings. A folder without .git is read as it is;
- DFS_GITHUB_TOKEN: GitHub API, repo DFS_GITHUB_REPO (default V2-Application/sale-plan).
Neither available -> status "not configured", no warnings (no false alarms).

After the reference is rewritten for a change, run `python -m app.api.ask_planning_watch --baseline` (from
ml-engine; add `v2pulse` for that reference) to store the new fingerprints; the warnings for those files then clear.
"""
from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import json
import logging
import os
import re
import subprocess
import urllib.parse

import httpx

log = logging.getLogger(__name__)
_HERE = os.path.dirname(__file__)
KNOW = os.path.join(_HERE, "ask_knowledge")
_LOGS = os.path.join(_HERE, "..", "..", "logs")
DOC = os.path.join(KNOW, "planning.md")
BASELINE = os.path.join(KNOW, "planning_sources.json")
STATUS = os.path.join(_LOGS, "ask_planning_status.json")
LOCAL_DEFAULT = r"E:\AKASH\SALE_PLAN"
PULSE_DOC = os.path.join(KNOW, "v2pulse.md")
PULSE_BASELINE = os.path.join(KNOW, "v2pulse_sources.json")
PULSE_STATUS = os.path.join(_LOGS, "ask_v2pulse_ref_status.json")
PULSE_LOCAL_DEFAULT = r"E:\AKASH\V2pulse"

# Per reference: module globals holding its files (read at call time, so tests can patch them), env prefix,
# default GitHub repo and the name used in warnings.
KBS = {
    "planning": {"doc": "DOC", "baseline": "BASELINE", "status": "STATUS", "local": "LOCAL_DEFAULT",
                 "env": "DFS", "repo": "V2-Application/sale-plan", "what": "DFS planning"},
    "v2pulse": {"doc": "PULSE_DOC", "baseline": "PULSE_BASELINE", "status": "PULSE_STATUS",
                "local": "PULSE_LOCAL_DEFAULT", "env": "PULSE", "repo": "V2-Application/v2-pulse", "what": "V2Pulse"},
}


def _f(kb: str, what: str) -> str:
    return globals()[KBS[kb][what]]


def _env(kb: str, name: str) -> str:
    v = (os.getenv(f"{KBS[kb]['env']}_{name}") or "").strip()
    if not v and kb != "planning" and name == "GITHUB_TOKEN":
        v = (os.getenv("DFS_GITHUB_TOKEN") or "").strip()
    return v
CHECK_AT_IST = (6, 30)          # daily, before the working day starts
_IST = dt.timezone(dt.timedelta(hours=5, minutes=30))


def _now() -> dt.datetime:
    return dt.datetime.now(_IST)


def _digest(data: bytes) -> str:
    # CRLF vs LF must not count as a change (Windows checkout vs GitHub)
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()


def section_sources(text: str | None = None, kb: str = "planning") -> dict[str, list[str]]:
    """{section key: [repo file paths]} from the "Sources:" line of each "## " section of the reference."""
    if text is None:
        try:
            with open(_f(kb, "doc"), encoding="utf-8") as f:
                text = f.read()
        except OSError:
            return {}
    out = {}
    for part in re.split(r"(?m)^## ", text)[1:]:
        title = part.partition("\n")[0].strip()
        key = re.sub(r"[^a-z0-9]+", "_", title.lower()).strip("_")
        m = re.search(r"(?mi)^\s*\**Sources:?\**:?\s*(.+)$", part)
        paths = re.findall(r"`([^`]+)`", m.group(1)) if m else []
        out[key] = [p.replace("\\", "/").lstrip("./") for p in paths]
    return out


def all_paths(kb: str = "planning") -> list[str]:
    return sorted({p for ps in section_sources(kb=kb).values() for p in ps})


# ── reading the DFS code ───────────────────────────────────────────────────────────────────────
def _source(kb: str = "planning"):
    """(kind, label) of where the repo code is read from, or (None, reason)."""
    e = KBS[kb]["env"]
    p = _env(kb, "REPO_PATH")
    if p:
        return ("path", p) if os.path.isdir(p) else (None, f"{e}_REPO_PATH {p} not found")
    if _env(kb, "GITHUB_TOKEN"):
        return "github", f"{_env(kb, 'GITHUB_REPO') or KBS[kb]['repo']}@{_ref(kb)}"
    if os.path.isdir(_f(kb, "local")):
        return "path", _f(kb, "local")
    return None, f"not configured (set {e}_REPO_PATH or {e}_GITHUB_TOKEN)"


def _ref(kb: str = "planning") -> str:
    return _env(kb, "GITHUB_REF") or "main"


def _git(repo: str, *args, timeout=120) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, timeout=timeout)


def _read_git(repo: str, ref: str, paths: list[str]) -> tuple[dict, str]:
    """Fingerprints of origin/<ref> in a local clone, after a fetch (a failed fetch reads the last fetched copy)."""
    f = _git(repo, "fetch", "-q", "origin", ref)
    note = "" if f.returncode == 0 else " (fetch failed - last fetched copy)"
    head = _git(repo, "rev-parse", "--short", f"origin/{ref}")
    if head.returncode != 0:
        raise RuntimeError(f"origin/{ref} not found in {repo}")
    out = {}
    for p in paths:
        r = _git(repo, "show", f"origin/{ref}:{p}", timeout=30)
        out[p] = _digest(r.stdout) if r.returncode == 0 else None
    return out, f"git {repo} origin/{ref} @ {head.stdout.decode().strip()}{note}"


async def _read_all(paths: list[str], kb: str = "planning") -> tuple[dict, str]:
    """({path: sha256 or None when missing}, source label). Raises when the source cannot be read at all."""
    kind, label = _source(kb)
    if kind is None:
        raise RuntimeError(label)
    out: dict = {}
    ref = _ref(kb)
    if kind == "path" and os.path.exists(os.path.join(label, ".git")):
        return await asyncio.to_thread(_read_git, label, ref, paths)
    if kind == "path":
        for p in paths:
            try:
                with open(os.path.join(label, p), "rb") as f:
                    out[p] = _digest(f.read())
            except OSError:
                out[p] = None
        return out, f"folder {label}"
    repo = label.partition("@")[0]
    headers = {"Authorization": f"Bearer {_env(kb, 'GITHUB_TOKEN')}", "Accept": "application/vnd.github+json",
               "User-Agent": "mis-ask-planning-watch"}
    async with httpx.AsyncClient(timeout=30, headers=headers) as c:
        for p in paths:
            r = await c.get(f"https://api.github.com/repos/{repo}/contents/{urllib.parse.quote(p)}", params={"ref": ref})
            if r.status_code == 404:
                out[p] = None
                continue
            if r.status_code in (401, 403):
                raise RuntimeError(f"GitHub refused ({r.status_code}) - check {KBS[kb]['env']}_GITHUB_TOKEN")
            r.raise_for_status()
            j = r.json()
            if j.get("encoding") == "base64" and j.get("content") is not None:
                data = base64.b64decode(j["content"])
            else:   # files over 1 MB come without content
                raw = await c.get(j["download_url"])
                raw.raise_for_status()
                data = raw.content
            out[p] = _digest(data)
    return out, f"GitHub {label}"


# ── baseline and status files ──────────────────────────────────────────────────────────────────
def _load(path: str, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _save(path: str, obj) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=1, ensure_ascii=False)
    os.replace(tmp, path)


async def write_baseline(kb: str = "planning") -> dict:
    paths = all_paths(kb)
    cur, src = await _read_all(paths, kb)
    base = {"written": _now().strftime("%Y-%m-%d %H:%M IST"), "source": src, "files": cur}
    _save(_f(kb, "baseline"), base)
    _save(_f(kb, "status"), {"checked_at": base["written"], "baseline_written": base["written"], "source": src,
                   "changed": {}, "missing": [], "error": None})
    return base


async def check(kb: str = "planning") -> dict:
    """Compare the repo files with the baseline; keep the first-seen date of each change. Never raises."""
    base = _load(_f(kb, "baseline"), {})
    old = _load(_f(kb, "status"), {})
    st = {"checked_at": _now().strftime("%Y-%m-%d %H:%M IST"), "baseline_written": base.get("written"),
          "source": None, "changed": {}, "missing": [], "error": None}
    try:
        paths = all_paths(kb)
        cur, st["source"] = await _read_all(paths, kb)
        files = base.get("files", {})
        today = _now().strftime("%d-%b-%Y")
        for p in paths:
            if cur.get(p) is None:
                st["missing"].append(p)
            elif p not in files or files[p] != cur[p]:
                st["changed"][p] = (old.get("changed") or {}).get(p) or today
    except Exception as e:  # noqa: BLE001 - a failed check must not break Ask
        st["error"] = str(e)[:300]
        st["changed"] = old.get("changed") or {}   # keep what was already known
        st["missing"] = old.get("missing") or []
    _save(_f(kb, "status"), st)
    if st["changed"] or st["missing"]:
        log.warning("[ask-planning] %s code changed since the reference: %s; missing: %s", KBS[kb]["what"],
                    ", ".join(st["changed"]) or "-", ", ".join(st["missing"]) or "-")
    return st


def status(kb: str = "planning") -> dict:
    return _load(_f(kb, "status"), {})


def warning_for(section_key: str, kb: str = "planning") -> str | None:
    """A warning when a source file of this section changed (or vanished) in its repo after the reference was written."""
    st = status(kb)
    srcs = section_sources(kb=kb).get(section_key, [])
    changed = {p: d for p, d in (st.get("changed") or {}).items() if p in srcs}
    gone = [p for p in (st.get("missing") or []) if p in srcs]
    if not changed and not gone:
        return None
    since = min((dt.datetime.strptime(d, "%d-%b-%Y") for d in changed.values()), default=None)
    when = f" on or before {since:%d-%b-%Y}" if since else ""
    numbers, team = ("Plan numbers", "planning / MIS team") if kb == "planning" else ("Report numbers", "MIS team")
    return (f"The {KBS[kb]['what']} code behind this section changed{when}, after this explanation was written "
            f"({(st.get('baseline_written') or '?')[:10]}): {', '.join(list(changed) + gone)}. {numbers} are live and "
            f"current, but this explanation may be out of date - tell the user so, and suggest confirming with the "
            f"{team}.")


# ── the daily loop ─────────────────────────────────────────────────────────────────────────────
def _seconds_to_next() -> float:
    n = _now()
    t = n.replace(hour=CHECK_AT_IST[0], minute=CHECK_AT_IST[1], second=0, microsecond=0)
    if t <= n:
        t += dt.timedelta(days=1)
    return (t - n).total_seconds()


async def _loop():
    await asyncio.sleep(90)          # once shortly after start, then every day at 06:30 IST
    while True:
        for kb in KBS:
            if not os.path.exists(_f(kb, "doc")):
                continue
            try:
                await check(kb)
            except Exception:  # noqa: BLE001
                log.exception("[ask-planning] %s check failed", kb)
        await asyncio.sleep(_seconds_to_next())


def start() -> None:
    """Startup hook. ASK_PLANNING_WATCH=false turns it off."""
    if (os.getenv("ASK_PLANNING_WATCH") or "true").strip().lower() in ("0", "false", "no", "off"):
        return
    if not any(os.path.exists(_f(kb, "doc")) for kb in KBS):
        return
    asyncio.get_event_loop().create_task(_loop())


if __name__ == "__main__":
    import sys
    # python -m app.api.ask_planning_watch [--baseline] [planning|v2pulse]   (default: planning)
    k = next((a for a in sys.argv[1:] if a in KBS), "planning")
    r = asyncio.run(write_baseline(k) if "--baseline" in sys.argv else check(k))
    print(json.dumps(r, indent=1))
