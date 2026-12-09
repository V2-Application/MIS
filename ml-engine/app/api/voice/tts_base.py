"""ITtsProvider - streaming text-to-speech behind one interface (VOICE_TTS_PROVIDER = sarvam | gemini | elevenlabs).

One TtsStream speaks one reply:
    s = await provider.open(lang)      # connect + configure (done ahead of time: see TtsPool)
    await s.say("First sentence.")     # each sentence as soon as the model has written it
    await s.say("Second one.")
    await s.end()                      # no more text
    async for pcm in s.audio(): ...    # PCM16 mono at s.rate, ends after the last sentence's audio
    await s.cancel()                   # barge-in: stop now, drop the socket

TtsPool keeps one stream connected and configured before it is needed, so a reply does not wait for
a TLS handshake (Sarvam: ~150-300 ms) - the first audio comes ~270 ms after the first sentence.
"""
from __future__ import annotations

import abc
import asyncio
import logging

log = logging.getLogger(__name__)


class TtsError(Exception):
    pass


class TtsStream(abc.ABC):
    rate: int = 24000

    def __init__(self) -> None:
        self.chars = 0          # what was sent, for the usage line

    @abc.abstractmethod
    async def say(self, text: str) -> None: ...

    @abc.abstractmethod
    async def end(self) -> None: ...

    @abc.abstractmethod
    def audio(self):
        """Async iterator of PCM16 chunks."""

    @abc.abstractmethod
    async def cancel(self) -> None: ...

    @abc.abstractmethod
    def usable(self) -> bool:
        """Still connected and unused."""

    async def ping(self) -> None:
        """Keep an idle pre-opened stream alive."""


class ITtsProvider(abc.ABC):
    name = "tts"
    speaker: str | None = None   # the caller's voice choice (Sarvam speaker id); None: the server default

    @abc.abstractmethod
    async def open(self, lang: str) -> TtsStream: ...


class TtsPool:
    """One ready stream per call. take() hands it over (or opens one) and starts warming the next."""

    def __init__(self, provider: ITtsProvider, lang: str):
        self.provider, self.lang = provider, lang
        self._next: asyncio.Task | None = None
        self.chars = 0
        self._closed = False

    def warm(self) -> None:
        if self._closed or (self._next and not self._next.done()):
            return
        self._next = asyncio.create_task(self.provider.open(self.lang))

    async def take(self) -> TtsStream:
        s = None
        if self._next:
            try:
                s = await self._next
            except Exception as e:  # noqa: BLE001 - open a fresh one below
                log.info("tts prewarm failed: %s", e)
            self._next = None
        if s is None or not s.usable():
            if s is not None:
                await s.cancel()
            s = await self.provider.open(self.lang)
        self.warm()
        return s

    async def set_speaker(self, speaker: str | None) -> None:
        """A new voice from the next stream on: the one warmed for the old voice is dropped."""
        if getattr(self.provider, "speaker", None) == speaker:
            return
        self.provider.speaker = speaker
        t, self._next = self._next, None
        if t:
            if not t.done():
                t.cancel()
            elif not t.cancelled() and not t.exception():
                try:
                    await t.result().cancel()
                except Exception:  # noqa: BLE001
                    pass
        self.warm()

    async def ping(self) -> None:
        if self._next and self._next.done() and not self._next.cancelled() and not self._next.exception():
            s = self._next.result()
            if s.usable():
                await s.ping()
            else:
                self._next = None
                self.warm()

    async def close(self) -> None:
        self._closed = True
        t, self._next = self._next, None
        if t:
            if not t.done():
                t.cancel()
            else:
                try:
                    await t.result().cancel()
                except Exception:  # noqa: BLE001
                    pass


def make_tts() -> ITtsProvider:
    from . import config
    p = config.tts_provider()
    if p == "sarvam":
        from .tts_sarvam import SarvamTts
        return SarvamTts()
    if p == "elevenlabs":
        from .tts_elevenlabs import ElevenLabsTts
        return ElevenLabsTts()
    if p == "gemini":
        from .tts_gemini import GeminiTts
        return GeminiTts()
    raise TtsError(f"Unknown VOICE_TTS_PROVIDER '{p}' (use sarvam, gemini or elevenlabs).")
