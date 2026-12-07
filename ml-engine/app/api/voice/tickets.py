"""Single-use tickets: how the voice WebSocket signs in.

A browser WebSocket cannot send an Authorization header, and the access token must not go in the URL
(URLs are written to proxy and server logs). So the page first asks for a ticket over a normal
authenticated POST (Bearer token + permission check), then opens the socket with ?t=<ticket>.

A ticket is 256 random bits, lives 30 s, works once, and only from the address that asked for it.
Only its SHA-256 is kept, so a memory dump does not hold usable tickets. In memory: the ml-engine is one
process (uvicorn on 127.0.0.1:3101); with several workers this would move to a shared store.
"""
import hashlib
import secrets
import threading
import time

TTL_S = 30
_MAX = 5000
_lock = threading.Lock()
_tickets: dict[str, dict] = {}


def _h(t: str) -> str:
    return hashlib.sha256(t.encode("utf-8")).hexdigest()


def _sweep(now: float) -> None:
    for k in [k for k, v in _tickets.items() if v["exp"] < now]:
        _tickets.pop(k, None)


def issue(user: dict, ip: str) -> str:
    t = secrets.token_urlsafe(32)
    now = time.monotonic()
    with _lock:
        _sweep(now)
        if len(_tickets) >= _MAX:
            raise RuntimeError("too many pending voice tickets")
        _tickets[_h(t)] = {"user": user, "ip": ip, "exp": now + TTL_S}
    return t


def redeem(t: str | None, ip: str) -> dict | None:
    """The user the ticket was issued to, or None. The ticket is gone after this call either way."""
    if not t or not isinstance(t, str) or len(t) > 100:
        return None
    with _lock:
        rec = _tickets.pop(_h(t), None)
    if not rec or rec["exp"] < time.monotonic():
        return None
    if rec["ip"] != ip:
        return None
    return rec["user"]
