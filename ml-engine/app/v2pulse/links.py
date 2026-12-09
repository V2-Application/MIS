"""Where a V2Pulse library entry opens: inside this app, or in V2Pulse itself.

V2Pulse's library entries are mostly links. Two kinds point at screens this module rebuilds:
    /reports/dynamic/<uuid>   a dynamic report  -> /v2pulse/dashboards/<uuid>
    /masters/view/<code>      a master          -> /v2pulse/masters/<code>
Everything else (the MIS workspace /mis/*, the workbook pages, table / file / control-tower reports,
help pages) stays in V2Pulse and opens there in a new tab. Links were saved with several hosts over
time (datacenter.v2rd.com:8875, http://v2pulse...); they are all sent to one base address.

Only http(s) targets are ever returned, so a stored link can never become a javascript: URL.
"""
import os
import re
from urllib.parse import urlsplit

EXTERNAL_BASE = (os.getenv("V2PULSE_EXTERNAL_BASE") or "https://v2pulse.v2retail.com").rstrip("/")

# Hosts V2Pulse itself has been reached on; their links are re-pointed at EXTERNAL_BASE.
_PULSE_HOSTS = re.compile(r"^(v2pulse\.v2retail\.com|datacenter\.v2rd\.com|localhost|127\.0\.0\.1)(:\d+)?$", re.I)
_DYN = re.compile(r"/reports/dynamic/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)
_MST = re.compile(r"/masters/view/([a-z0-9][a-z0-9_.-]{1,60})(?:[/?#]|$)", re.I)


def external(url: str | None) -> str | None:
    """An absolute http(s) URL for a V2Pulse link, or None when it cannot be one."""
    u = (url or "").strip()
    if not u:
        return None
    if u.startswith("/") and not u.startswith("//"):
        return EXTERNAL_BASE + u
    try:
        p = urlsplit(u)
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or not p.netloc:
        return None
    if _PULSE_HOSTS.match(p.netloc):
        return EXTERNAL_BASE + (p.path or "/") + ("?" + p.query if p.query else "") + ("#" + p.fragment if p.fragment else "")
    return u


def resolve(url: str | None, dashboards: set, masters: set) -> tuple[str, str | None]:
    """(target_type, target_ref) for a link: ('dashboard', id) / ('master', code) when this module has
    that screen, else ('external', absolute url) - ref None when the link is unusable."""
    u = url or ""
    m = _DYN.search(u)
    if m and m.group(1).lower() in dashboards:
        return "dashboard", m.group(1).lower()
    m = _MST.search(u)
    if m and m.group(1) in masters:
        return "master", m.group(1)
    return "external", external(u)


def report_target(r: dict, dashboards: set, masters: set) -> tuple[str, str | None]:
    """Target of a V2Pulse rpt.report row (kind link / table / file / portal / control_tower)."""
    kind = r.get("kind")
    if kind == "link":
        return resolve(r.get("url"), dashboards, masters)
    if kind == "control_tower":
        return "external", EXTERNAL_BASE + "/control-tower"
    # table / file / portal: their data or file is served by V2Pulse; open the entry there.
    code = re.sub(r"[^A-Za-z0-9_.-]", "", str(r.get("code") or ""))
    return "external", (EXTERNAL_BASE + "/reports/view/" + code) if code else None


# ── Phase 2: V2Pulse MIS explorers now run in this app (app/v2pulse/mis) ─────────────────────────────────
_MISX = re.compile(r"/mis/(pln-explorer|alc-explorer)\?((?:[^#\s]*&)?rpt=([A-Za-z0-9_-]{1,80})[^#\s]*)", re.I)


def mis_target(url: str | None) -> str | None:
    """'/mis/pln-explorer?rpt=<code>[&div=..]' when the link is a V2Pulse MIS explorer report this app has, else None."""
    m = _MISX.search(url or "")
    if not m:
        return None
    try:
        from .mis.routes import known_codes
        codes = _known_cache.get("v") or _known_cache.setdefault("v", known_codes())
    except Exception:  # noqa: BLE001 - explorers not loaded: the link keeps opening on V2Pulse
        return None
    page, code = m.group(1).lower(), m.group(3).lower()
    if code not in codes.get(page, ()):
        return None
    keep = [p for p in m.group(2).split("&") if re.match(r"^(rpt|div|preset)=[A-Za-z0-9_.%-]{1,80}$", p, re.I)]
    return f"/mis/{page}?" + "&".join(keep)


_known_cache: dict = {}
