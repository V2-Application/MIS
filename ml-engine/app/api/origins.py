"""WHERE THIS APP IS SERVED FROM - port of mis-service/src/config/appOrigins.js.

One rule shared by CORS and the mailed password-reset link: any host under a COMPANY DOMAIN
(COMPANY_DOMAINS, default v2retail.net - a suffix list matched on the dot boundary)
is ours over https; private/LAN addresses are ours on any scheme. A reset link is stricter: a
private origin must be THIS machine, so a forged origin naming another LAN host (an attacker's
laptop) cannot get a victim mailed a link to it (VAPT, 30-Nov-2026).
"""
import os
import re
import socket
from urllib.parse import urlsplit

DEFAULT_COMPANY_DOMAINS = "v2retail.net"   # MIS is served at v2pulse.v2retail.net (forecasthub .com removed 03-Dec-2026)


def company_domains() -> list[str]:
    raw = os.getenv("COMPANY_DOMAINS") or DEFAULT_COMPANY_DOMAINS
    return [d.strip().lower().lstrip(".") for d in raw.split(",") if d.strip().lower().lstrip(".")]


def normalize_origin(value):
    """An origin/URL/host string -> {"origin", "hostname"}, or None when it is not one."""
    if not value:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    try:
        u = urlsplit(raw if re.match(r"^https?://", raw, re.I) else f"http://{raw}")
        scheme = u.scheme.lower()
        if scheme not in ("http", "https") or not u.hostname:
            return None
        host = u.hostname.lower()
        port = u.port                                     # raises on a bad port, like new URL()
        default = 443 if scheme == "https" else 80
        shown = f"[{host}]" if ":" in host else host
        origin = f"{scheme}://{shown}" + (f":{port}" if port and port != default else "")
        return {"origin": origin, "hostname": host.strip("[]")}
    except ValueError:
        return None


_IPV4 = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")


def is_private_host(hostname) -> bool:
    """Loopback, RFC1918, CGNAT, link-local - an address that can only be us or the LAN."""
    if not hostname:
        return False
    h = str(hostname).lower()
    if h == "localhost" or h.endswith(".localhost") or h == "::1":
        return True
    m = _IPV4.match(h)
    if not m:
        return False
    a, b = int(m.group(1)), int(m.group(2))
    return (a in (127, 10) or (a == 192 and b == 168) or (a == 172 and 16 <= b <= 31)
            or (a == 100 and 64 <= b <= 127) or (a == 169 and b == 254))


def is_company_host(hostname) -> bool:
    if not hostname:
        return False
    h = str(hostname).lower()
    if h.endswith("."):
        h = h[:-1]
    return any(h == d or h.endswith(f".{d}") for d in company_domains())


def is_own_origin(value) -> bool:
    """CORS: private on any scheme, a company host over https only."""
    n = normalize_origin(value)
    if not n:
        return False
    if is_private_host(n["hostname"]):
        return True
    return is_company_host(n["hostname"]) and n["origin"].startswith("https://")


def _local_addresses() -> set[str]:
    out = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            out.add(str(info[4][0]).lower().split("%")[0])
    except OSError:
        pass
    return out


def is_this_machine(hostname) -> bool:
    h = str(hostname or "").lower().strip("[]")
    if not h:
        return False
    if h in ("localhost", "::1") or h.endswith(".localhost") or h.startswith("127."):
        return True
    return h in _local_addresses()


def is_reset_link_origin(value) -> bool:
    """May a mailed reset link point here? A company host over https, or this machine itself."""
    n = normalize_origin(value)
    if not n:
        return False
    if is_private_host(n["hostname"]):
        return is_this_machine(n["hostname"])
    return is_company_host(n["hostname"]) and n["origin"].startswith("https://")
