"""Voice Call settings, read from the environment (ml-engine/.env) on every use, so a changed .env
needs only a restart, never a code change. Defaults are the safe ones: the feature is OFF."""
import os


def _int(name: str, default: int, lo: int, hi: int) -> int:
    try:
        v = int(str(os.getenv(name) or default).strip())
    except ValueError:
        v = default
    return max(lo, min(hi, v))


def _on(name: str) -> bool:
    return (os.getenv(name) or "").strip().lower() in ("1", "true", "yes", "on")


def enabled() -> bool:
    return _on("VOICE_CALL_ENABLED")


def max_call_seconds() -> int:
    return _int("VOICE_MAX_CALL_MINUTES", 15, 1, 60) * 60


def idle_seconds() -> int:
    """No speech for this long: the call ends (Phase 4 adds "Are you still there?" first)."""
    return _int("VOICE_IDLE_SECONDS", 60, 15, 600)


def endpoint_ms() -> int:
    """Silence that ends the caller's turn."""
    return _int("VOICE_ENDPOINT_MS", 600, 300, 2000)


def stable_end_ms() -> int:
    """In background noise the speech-to-text never hears the silence that ends a turn. A turn whose
    words have not changed for this long is taken as finished anyway."""
    return _int("VOICE_STABLE_END_MS", 1400, 800, 5000)


def calls_per_hour() -> int:
    return _int("VOICE_CALLS_PER_HOUR", 20, 1, 500)


def max_calls() -> int:
    """Live calls on this server at once (every call holds two provider streams and a model turn)."""
    return _int("VOICE_MAX_CALLS", 10, 1, 200)


def answer_timeout_s() -> int:
    """One spoken answer, data calls included, gives up after this and says sorry."""
    return _int("VOICE_ANSWER_TIMEOUT_S", 45, 10, 180)


def stt_provider() -> str:
    return (os.getenv("VOICE_STT_PROVIDER") or "sarvam").strip().lower()


def stt_configured() -> bool:
    p = stt_provider()
    if p == "sarvam":
        return bool(os.getenv("SARVAM_API_KEY"))
    if p == "deepgram":
        return bool(os.getenv("DEEPGRAM_API_KEY"))
    if p == "gemini":
        return bool(gemini_key())
    return False


def tts_provider() -> str:
    return (os.getenv("VOICE_TTS_PROVIDER") or "sarvam").strip().lower()


# The voices a caller may pick on the call screen (Sarvam bulbul:v3 speakers; 37 exist, checked 08-Dec-2026).
# With VOICE_TTS_PROVIDER=gemini the list is VOICE_GEMINI_VOICES (tts_gemini.DEFAULT_VOICES), default VOICE_GEMINI_SPEAKER.
# VOICE_TTS_VOICES = "id:m|f:Name,...". The page sends an id; only ids on this list are used.
_DEFAULT_VOICES = "shubh:m:Shubh,aditya:m:Aditya,rahul:m:Rahul,priya:f:Priya,ritu:f:Ritu,neha:f:Neha"


def voices() -> list[dict]:
    p = tts_provider()
    if p == "sarvam":
        spec = os.getenv("VOICE_TTS_VOICES") or _DEFAULT_VOICES
    elif p == "gemini":
        from .tts_gemini import DEFAULT_VOICES
        spec = os.getenv("VOICE_GEMINI_VOICES") or DEFAULT_VOICES
    else:
        return []   # ElevenLabs: the one ELEVENLABS_VOICE_ID, no choice
    out, seen = [], set()
    for item in spec.split(","):
        parts = [p.strip() for p in item.split(":")]
        vid = parts[0].lower()
        if not vid.isalpha() or not 2 <= len(vid) <= 20 or vid in seen:
            continue
        seen.add(vid)
        g = parts[1].lower() if len(parts) > 1 else "m"
        name = (parts[2] if len(parts) > 2 and parts[2] else vid.capitalize())[:20]
        out.append({"id": vid, "gender": "female" if g == "f" else "male", "name": name})
    return out[:12]


def pick_voice(wanted) -> dict | None:
    """The caller's choice if it is on the list, else VOICE_TTS_SPEAKER (default shubh), else the first."""
    vs = voices()
    if not vs:
        return None
    by_id = {v["id"]: v for v in vs}
    if isinstance(wanted, str) and wanted.lower() in by_id:
        return by_id[wanted.lower()]
    default = os.getenv("VOICE_GEMINI_SPEAKER") if tts_provider() == "gemini" else os.getenv("VOICE_TTS_SPEAKER")
    return by_id.get((default or "shubh").strip().lower(), vs[0])


def tts_configured() -> bool:
    p = tts_provider()
    if p == "sarvam":
        return bool(os.getenv("SARVAM_API_KEY"))
    if p == "elevenlabs":
        return bool(os.getenv("ELEVENLABS_API_KEY") and os.getenv("ELEVENLABS_VOICE_ID"))
    if p == "gemini":
        return bool(gemini_key())
    return False


def gemini_key() -> str:
    return (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()


def voice_on_sarvam() -> bool:
    """The call's voice uses the Sarvam account (so Sarvam running out of credit silences it too)."""
    return tts_provider() == "sarvam"


def llm_configured() -> bool:
    return bool(os.getenv("CC_ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_API_KEY"))


def missing() -> str | None:
    """What stops a call on this server, in words, or None."""
    if not stt_configured():
        return f"the speech-to-text key ({stt_provider()})"
    if not tts_configured():
        return f"the voice key ({tts_provider()})"
    if not llm_configured():
        return "the assistant key (CC_ANTHROPIC_API_KEY)"
    return None
