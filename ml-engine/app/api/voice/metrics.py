"""Voice Call timings and usage, one JSON line per event in ml-engine/logs/voice.log (rotating, 2 MB x 3).

Never written here: audio, transcripts, captions or any other words the caller or the assistant said
(VAPT). Only who, when, how long, how many - enough to see latency per turn and cost per call.
Cost estimate: STT audio seconds, Claude tokens (Phase 3), TTS characters (Phase 3), each priced by the
optional VOICE_COST_* settings (rupees per unit); without them only the units are logged.
"""
import json
import logging
import os
import time
from logging.handlers import RotatingFileHandler

_log = logging.getLogger("voice.calls")
if not _log.handlers:
    try:
        _dir = os.getenv("VOICE_LOG_DIR") or os.path.join(   # tests point it elsewhere
            os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))), "logs")
        os.makedirs(_dir, exist_ok=True)
        _h = RotatingFileHandler(os.path.join(_dir, "voice.log"), maxBytes=2_000_000, backupCount=3, encoding="utf-8")
        _h.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        _log.addHandler(_h)
        _log.setLevel(logging.INFO)
        _log.propagate = False
    except OSError:
        pass


def _rate(name: str) -> float | None:
    try:
        v = os.getenv(name)
        return float(v) if v else None
    except ValueError:
        return None


def event(kind: str, **fields) -> None:
    try:
        _log.info(json.dumps({"ev": kind, **fields}, default=str, separators=(",", ":")))
    except Exception:  # noqa: BLE001 - logging must never break a call
        pass


class CallMetrics:
    def __init__(self, call_id: str, user: str, provider: str):
        self.call_id, self.user, self.provider = call_id, user, provider
        self.t0 = time.monotonic()
        self.turns = 0
        self.tokens_in = 0
        self.tokens_out = 0
        self.cache_read = 0            # prompt-cache reads (the system prompt, tools, earlier turns)
        self.cache_write = 0
        self.tts_chars = 0
        self._speech_start: float | None = None

    def speech_start(self) -> None:
        self._speech_start = time.monotonic()

    def turn_final(self, words: int, stt_ms: int | None) -> None:
        self.turns += 1
        spoke = int((time.monotonic() - self._speech_start) * 1000) if self._speech_start else None
        self._speech_start = None
        event("turn", call=self.call_id, n=self.turns, words=words, spoke_ms=spoke, stt_final_ms=stt_ms)

    def end(self, reason: str, stt_seconds: float) -> dict:
        secs = round(time.monotonic() - self.t0, 1)
        c = cost(stt_seconds, self.tokens_in, self.tokens_out, self.cache_read, self.cache_write, self.tts_chars)
        out = {"call": self.call_id, "user": self.user, "stt": self.provider, "reason": reason, "seconds": secs,
               "turns": self.turns, "stt_audio_s": round(stt_seconds, 1), "tokens_in": self.tokens_in,
               "tokens_out": self.tokens_out, "cache_read": self.cache_read, "cache_write": self.cache_write,
               "tts_chars": self.tts_chars, **c}
        event("call_end", **out)
        return out


# Claude Sonnet 5.5 list prices, USD per million tokens (07-Dec-2026): input 2, output 10, cache read 0.10,
# 5-minute cache write 2.50. VOICE_LLM_USD_* override them (another VOICE_MODEL has other prices).
_LLM_USD = {"IN": 2.0, "OUT": 10.0, "CACHE_READ": 0.10, "CACHE_WRITE": 2.50}


def cost(stt_seconds: float, tok_in: int, tok_out: int, cache_read: int, cache_write: int, tts_chars: int) -> dict:
    """llm_usd always (token counts x prices); stt_inr / tts_inr when the Sarvam rates are set
    (VOICE_COST_STT_PER_MIN, VOICE_COST_TTS_PER_KCHAR, rupees); cost_inr adds them up when
    VOICE_USD_INR is set too."""
    p = {k: (_rate(f"VOICE_LLM_USD_{k}_PER_MTOK") if _rate(f"VOICE_LLM_USD_{k}_PER_MTOK") is not None else v)
         for k, v in _LLM_USD.items()}
    llm = (tok_in * p["IN"] + tok_out * p["OUT"] + cache_read * p["CACHE_READ"] + cache_write * p["CACHE_WRITE"]) / 1e6
    r_stt, r_tts, fx = _rate("VOICE_COST_STT_PER_MIN"), _rate("VOICE_COST_TTS_PER_KCHAR"), _rate("VOICE_USD_INR")
    out = {"llm_usd": round(llm, 4),
           "stt_inr": round(r_stt * stt_seconds / 60, 2) if r_stt is not None else None,
           "tts_inr": round(r_tts * tts_chars / 1000, 2) if r_tts is not None else None}
    out["cost_inr"] = (round(llm * fx + (out["stt_inr"] or 0) + (out["tts_inr"] or 0), 2)
                       if fx is not None and r_stt is not None and r_tts is not None else None)
    return out
