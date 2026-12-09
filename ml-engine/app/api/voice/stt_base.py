"""ISttProvider - streaming speech-to-text behind one interface, so the provider is a setting
(VOICE_STT_PROVIDER = sarvam | deepgram; Azure Speech can be added the same way).

Audio in: PCM16 little-endian, 16 kHz, mono, in small chunks (the call sends 40 ms at a time).
Events out, through the on_event callback, in this order for each utterance:
    speech_start  -> partial* -> [speech_end] -> final
(speech_end is optional - only for the latency log.)
`final` is the end of the caller's turn: the provider's own endpointing (about VOICE_ENDPOINT_MS of
silence) decided it. `error` with fatal=True means the stream is gone.
"""
from __future__ import annotations

import abc
import os
from dataclasses import dataclass, field
from typing import Awaitable, Callable


@dataclass
class SttEvent:
    kind: str                 # speech_start | partial | speech_end | final | error
    text: str = ""
    utt: int = 0              # utterance number within the call
    lang: str | None = None
    fatal: bool = False
    extra: dict = field(default_factory=dict)


OnEvent = Callable[[SttEvent], Awaitable[None]]


class SttError(Exception):
    pass


class ISttProvider(abc.ABC):
    name: str = "stt"

    def __init__(self) -> None:
        self.audio_bytes = 0   # what was sent - for the per-call usage line (16 kHz PCM16: 32000 bytes = 1 s)

    @property
    def audio_seconds(self) -> float:
        return self.audio_bytes / 32000.0

    @abc.abstractmethod
    async def start(self, lang: str, on_event: OnEvent) -> None:
        """Open the stream. Raises SttError when the provider cannot be reached or refuses the key."""

    @abc.abstractmethod
    async def send(self, pcm: bytes) -> None:
        """Queue audio. Never blocks the call for long; drops audio if the provider stream is gone."""

    @abc.abstractmethod
    async def keepalive(self) -> None:
        """Called while no audio flows (caller muted) so the provider does not close an idle stream."""

    @abc.abstractmethod
    async def close(self) -> None:
        """End the stream and release it. Safe to call twice."""


def make_stt() -> ISttProvider:
    from . import config
    p = config.stt_provider()
    if p == "gemini" or (p == "sarvam" and _sarvam_out_gemini_on()):
        # Gemini ears: always when chosen; with Sarvam out of credit they beat the phone's own recogniser,
        # which on an iPhone silences the server's voice (09-Dec-2026).
        from .stt_gemini import GeminiStt
        return GeminiStt()
    if p == "sarvam":
        from .stt_sarvam import SarvamStt
        return SarvamStt()
    if p == "deepgram":
        from .stt_deepgram import DeepgramStt
        return DeepgramStt()
    raise SttError(f"Unknown VOICE_STT_PROVIDER '{p}' (use sarvam, gemini or deepgram).")


def _sarvam_out_gemini_on() -> bool:
    from . import credit, gemini_stt
    off = (os.getenv("VOICE_GEMINI_EARS") or "1").strip().lower() in ("0", "false", "no", "off")
    return not off and credit.is_out() and gemini_stt.configured()
