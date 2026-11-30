"""Refuse every request that does not come from this machine.

The ML engine has no login of its own. Its only callers are planning-service and the
api-gateway on the same host, which reach it on 127.0.0.1:8088. On 30-Sep-2026 it
answered from the internet (https://dfs.v2retail.net/api/ml/) and, bound to 0.0.0.0,
from the LAN on :8088, and its /aks/compute/* routes write AKS_GOLD.

The launchers now bind 127.0.0.1 and the gateway no longer forwards /api/ml. This
check is the third lock, for the day a launcher says 0.0.0.0 again.

ML_ENGINE_ALLOW_REMOTE=1 turns it off, for a deliberate split-host setup only.
"""
import ipaddress
import os


def is_local_client(host):
    """True only for a loopback address (IPv4, IPv6, or IPv4-mapped IPv6) or 'localhost'."""
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    if ip.is_loopback:
        return True
    mapped = getattr(ip, "ipv4_mapped", None)
    return bool(mapped is not None and mapped.is_loopback)


def remote_allowed(env=None):
    """True only when ML_ENGINE_ALLOW_REMOTE is exactly '1'."""
    env = os.environ if env is None else env
    return str(env.get("ML_ENGINE_ALLOW_REMOTE", "")).strip() == "1"
