"""GeminiStt - the call's ears on Gemini (09-Dec-2026).

Gemini has no streaming speech-to-text, so this provider finds the caller's turns itself and sends each one,
once the caller stops, to gemini_stt.transcribe() (the same call the Ask mic uses). Why it exists: with Sarvam
out of credit the call's listening moved to the phone's own recogniser, and on an iPhone that recogniser takes
the audio session - the server's (Gemini) voice then plays silently. With these ears the phone keeps its normal
microphone capture and the server voice plays as in a Sarvam call.

Turn finding: 20 ms frames, loudness against a noise floor that follows the room. Speech starts after
START_MS of loud frames (with PREFIX_MS of audio before it kept), ends after VOICE_ENDPOINT_MS of quiet.
No partial captions: the caller's words appear once the turn is transcribed (about 2-4 s after they stop).

VOICE_STT_PROVIDER=gemini uses it always; with sarvam it takes over when Sarvam is out of credit and
GEMINI_API_KEY is set (stt_base.make_stt).
"""
from __future__ import annotations

import array
import asyncio
import io
import logging
import math
import wave

from . import config, gemini_stt
from .stt_base import ISttProvider, OnEvent, SttError, SttEvent

log = logging.getLogger(__name__)

RATE = 16000
FRAME = 320 * 2            # 20 ms of PCM16 mono at 16 kHz
START_MS = 120             # loud this long (within the last 200 ms) = the caller started
PREFIX_MS = 300            # audio kept from before the start, so the first word is not clipped
MIN_SPEECH_MS = 300        # shorter than this = a knock / cough, not sent
MAX_TURN_S = 30            # a turn this long is sent as it is
ABS_MIN = 0.012            # quietest level that can count as speech (0..1 RMS)
FLOOR_X = 3.0              # speech = this many times the room's noise floor


def _rms(frame: bytes) -> float:
    a = array.array("h")
    a.frombytes(frame)
    if not a:
        return 0.0
    return math.sqrt(sum(s * s for s in a) / len(a)) / 32768.0


def wav_of(pcm: bytes, rate: int = RATE) -> bytes:
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return b.getvalue()


class GeminiStt(ISttProvider):
    name = "gemini"

    def __init__(self) -> None:
        super().__init__()
        self._on: OnEvent | None = None
        self._closed = False
        self._buf = b""                 # bytes not yet cut into frames
        self._prefix: list[bytes] = []
        self._turn: list[bytes] = []
        self._loud: list[bool] = []     # the last 10 frames
        self._in_speech = False
        self._quiet_ms = 0
        self._speech_ms = 0
        self._floor = 0.004
        self._utt = 0
        self._q: asyncio.Queue = asyncio.Queue()
        self._task: asyncio.Task | None = None
        self._terms: list[str] = []

    async def start(self, lang: str, on_event: OnEvent) -> None:
        if not gemini_stt.configured():
            raise SttError("GEMINI_API_KEY is not set on this server.")
        from ..ask_stt import KEYTERMS
        self._terms = list(KEYTERMS[:50])
        self._on = on_event
        self._task = asyncio.create_task(self._worker())

    async def send(self, pcm: bytes) -> None:
        if self._closed or not self._on:
            return
        self.audio_bytes += len(pcm)
        self._buf += pcm
        while len(self._buf) >= FRAME:
            f, self._buf = self._buf[:FRAME], self._buf[FRAME:]
            await self._frame(f)

    async def _frame(self, f: bytes) -> None:
        lvl = _rms(f)
        loud = lvl >= max(ABS_MIN, self._floor * FLOOR_X)
        if not loud:   # the floor follows the room: quickly down, slowly up
            self._floor = lvl if lvl < self._floor else self._floor * 0.995 + lvl * 0.005
        self._loud = (self._loud + [loud])[-10:]
        if not self._in_speech:
            self._prefix = (self._prefix + [f])[-(PREFIX_MS // 20):]
            if sum(self._loud) * 20 >= START_MS:
                self._in_speech = True
                self._utt += 1
                self._turn = list(self._prefix)
                self._prefix = []
                self._quiet_ms = 0
                self._speech_ms = sum(self._loud) * 20
                await self._on(SttEvent("speech_start", utt=self._utt))
            return
        self._turn.append(f)
        if loud:
            self._quiet_ms = 0
            self._speech_ms += 20
        else:
            self._quiet_ms += 20
        if self._quiet_ms >= config.endpoint_ms() or len(self._turn) * 20 >= MAX_TURN_S * 1000:
            await self._cut()

    async def _cut(self) -> None:
        pcm, utt, speech_ms = b"".join(self._turn), self._utt, self._speech_ms
        self._in_speech, self._turn, self._loud, self._quiet_ms, self._speech_ms = False, [], [], 0, 0
        await self._on(SttEvent("speech_end", utt=utt))
        if speech_ms < MIN_SPEECH_MS:
            await self._on(SttEvent("final", text="", utt=utt))
            return
        self._q.put_nowait((utt, pcm))

    async def _worker(self) -> None:
        """Transcribes the turns one at a time, in order."""
        fails = 0
        try:
            while True:
                utt, pcm = await self._q.get()
                try:
                    text = await gemini_stt.transcribe(wav_of(pcm), "audio/wav", self._terms)
                    fails = 0
                except Exception as e:  # noqa: BLE001
                    fails += 1
                    log.warning("gemini call stt: %s", e)
                    status = getattr(e, "status", None)
                    fatal = status in (401, 403) or fails >= 3
                    await self._on(SttEvent("error", text=str(e)[:200] or "Gemini speech-to-text failed", fatal=fatal))
                    if fatal:
                        return
                    await self._on(SttEvent("final", text="", utt=utt))
                    continue
                await self._on(SttEvent("final", text=text, utt=utt))
        except asyncio.CancelledError:
            pass

    async def keepalive(self) -> None:
        return None

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._task:
            self._task.cancel()
