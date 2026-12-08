"""Sarvam out of credit (08-Dec-2026): one flag for the whole server.

Speech-to-text (the Ask mic, Voice Call) and the call's voice all use the one Sarvam account. When it runs out
of credit every request fails at once ("Credits exhausted ..."), so the first failure sets this flag and, while
it is set, the screens use the phone's own speech recognition and voice instead of losing questions:
  - ask_stt /status reports it, so the Ask mic goes straight to the browser recogniser;
  - a Voice Call switches to "browser voice" (gateway: the phone hears and speaks, the server still answers).
The flag clears itself after RETRY_S, so a recharge is picked up without a restart (the next request tries
Sarvam again and sets it again if the account is still empty).
"""
from __future__ import annotations

import logging
import os
import re
import time

log = logging.getLogger(__name__)

# A provider error that means the account is out of credit or over its plan, not a passing fault.
_OUT = re.compile(r"credit|quota|subscription|insufficient (?:balance|funds)|payment required|billing|\b402\b", re.I)
MESSAGE = "The Sarvam voice service has run out of credit."

_until = 0.0


def retry_s() -> int:
    try:
        return max(60, int(os.getenv("VOICE_CREDIT_RETRY_S", "900")))
    except ValueError:
        return 900


def looks_out(text) -> bool:
    return bool(_OUT.search(str(text or "")))


def mark_out(why: str = "") -> None:
    global _until
    first = not is_out()
    _until = time.monotonic() + retry_s()
    if first:
        log.warning("Sarvam out of credit - using the browser's speech for %ds: %s", retry_s(), str(why)[:160])


def is_out() -> bool:
    return time.monotonic() < _until


def clear() -> None:
    global _until
    _until = 0.0
