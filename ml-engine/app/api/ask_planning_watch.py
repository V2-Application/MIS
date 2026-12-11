"""Daily check: has the DFS portal's planning code changed since V2 Ask's planning reference was written?
(11-Dec-2026)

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
ml-engine) to store the new fingerprints; the warnings for those files then clear.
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
DOC = os.path.join(KNOW, "planning.md")
BASELINE = os.path.join(KNOW, "planning_sources.json")
STATUS = os.path.join(_HERE, "..", "..", "logs", "ask_planning_status.json")
LOCAL_DEFAULT = r"E:\AKASH\SALE_PLAN"
CHECK_AT_IST = (6, 30)          # daily, before the working day starts
_IST = dt.timezone(dt.timedelta(hours=5, minutes=30))


def _now() -> dt.datetime:
    return dt.datetime.now(_IST)


def _digest(data: bytes) -> str:
    # CRLF vs LF must not count as a change (Windows checkout vs GitHub)
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()


def section_sources(text: str | None = None) -> dict[str, list[str]]:
    """{section key: [DFS file paths]} from the "Sources:" line of each "## " section of planning.md."""
    if text is None:
        try:
            with open(DOC, encoding="utf-8") as f:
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


def all_paths() -> list[str]:
    return sorted({p for ps in section_sources().values() for p in ps})


# ── reading the DFS code ───────────────────────────────────────────────────────────────────────
def _source():
    """(kind, label) of where the DFS code is read from, or (None, reason)."""
    p = (os.getenv("DFS_REPO_PATH") or "").strip()
    if p:
        return ("path", p) if os.path.isdir(p) else (None, f"DFS_REPO_PATH {p} not found")
    if os.getenv("DFS_GITHUB_TOKEN"):
        return "github", f"{os.getenv('DFS_GITHUB_REPO') or 'V2-Application/sale-plan'}@{_ref()}"
    if os.path.isdir(LOCAL_DEFAULT):
        return "path", LOCAL_DEFAULT
    return None, "not configured (set DFS_REPO_PATH or DFS_GITHUB_TOKEN)"


def _ref() -> str:
    return (os.getenv("DFS_GITHUB_REF") or "main").strip()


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


async def _read_all(paths: list[str]) -> tuple[dict, str]:
    """({path: sha256 or None when missing}, source label). Raises when the source cannot be read at all."""
    kind, label = _source()
    if kind is None:
        raise RuntimeError(label)
    out: dict = {}
    ref = _ref()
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
    headers = {"Authorization": f"Bearer {os.environ['DFS_GITHUB_TOKEN']}", "Accept": "application/vnd.github+json",
               "User-Agent": "mis-ask-planning-watch"}
    async with httpx.AsyncClient(timeout=30, headers=headers) as c:
        for p in paths:
            r = await c.get(f"https://api.github.com/repos/{repo}/contents/{urllib.parse.quote(p)}", params={"ref": ref})
            if r.status_code == 404:
                out[p] = None
                continue
            if r.status_code in (401, 403):
                raise RuntimeError(f"GitHub refused ({r.status_code}) - check DFS_GITHUB_TOKEN")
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


async def write_baseline() -> dict:
    paths = all_paths()
    cur, src = await _read_all(paths)
    base = {"written": _now().strftime("%Y-%m-%d %H:%M IST"), "source": src, "files": cur}
    _save(BASELINE, base)
    _save(STATUS, {"checked_at": base["written"], "baseline_written": base["written"], "source": src,
                   "changed": {}, "missing": [], "error": None})
    return base


async def check() -> dict:
    """Compare the DFS files with the baseline; keep the first-seen date of each change. Never raises."""
    base = _load(BASELINE, {})
    old = _load(STATUS, {})
    st = {"checked_at": _now().strftime("%Y-%m-%d %H:%M IST"), "baseline_written": base.get("written"),
          "source": None, "changed": {}, "missing": [], "error": None}
    try:
        paths = all_paths()
        cur, st["source"] = await _read_all(paths)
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
    _save(STATUS, st)
    if st["changed"] or st["missing"]:
        log.warning("[ask-planning] DFS planning code changed since the reference: %s; missing: %s",
                    ", ".join(st["changed"]) or "-", ", ".join(st["missing"]) or "-")
    return st


def status() -> dict:
    return _load(STATUS, {})


def warning_for(section_key: str) -> str | None:
    """A warning when a source file of this section changed (or vanished) in DFS after the reference was written."""
    st = status()
    srcs = section_sources().get(section_key, [])
    changed = {p: d for p, d in (st.get("changed") or {}).items() if p in srcs}
    gone = [p for p in (st.get("missing") or []) if p in srcs]
    if not changed and not gone:
        return None
    since = min((dt.datetime.strptime(d, "%d-%b-%Y") for d in changed.values()), default=None)
    when = f" on or before {since:%d-%b-%Y}" if since else ""
    return (f"The DFS planning code behind this section changed{when}, after this explanation was written "
            f"({(st.get('baseline_written') or '?')[:10]}): {', '.join(list(changed) + gone)}. Plan numbers are live and "
            "current, but this explanation may be out of date - tell the user so, and suggest confirming with the "
            "planning / MIS team.")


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
        try:
            await check()
        except Exception:  # noqa: BLE001
            log.exception("[ask-planning] check failed")
        await asyncio.sleep(_seconds_to_next())


def start() -> None:
    """Startup hook. ASK_PLANNING_WATCH=false turns it off."""
    if (os.getenv("ASK_PLANNING_WATCH") or "true").strip().lower() in ("0", "false", "no", "off"):
        return
    if not os.path.exists(DOC):
        return
    asyncio.get_event_loop().create_task(_loop())


if __name__ == "__main__":
    import sys
    r = asyncio.run(write_baseline() if "--baseline" in sys.argv else check())
    print(json.dumps(r, indent=1))
