"""Sarvam saaras:v4 realtime speech-to-text (wss://api.sarvam.ai/speech-to-text-realtime/ws).

The same model the Ask mic already uses (ask_stt.py), streamed: partial transcripts while the caller
speaks, Sarvam's own VAD ends the turn after VOICE_ENDPOINT_MS of silence, and the final transcript
comes in Roman script (mode=translit) - Hinglish as "kal ki sale kitni thi", the form ceo_chat.py reads.
Partials are always plain transcription (Devanagari for Hindi); the page shows them in Roman.

Raw `websockets` rather than the sarvamai SDK's socket client: the SDK's async connect uses the legacy
`extra_headers` API of websockets < 14, and this server has websockets 17.
Protocol (sarvamai 0.1.50 types/realtime_*): send {"event":"audio_input","audio":<base64 PCM16>},
{"event":"ping"}, {"event":"end"}; receive session.begin, vad.speech_start, transcript.partial,
transcript.final, vad.speech_end, pong, session.end, error {code, message, is_fatal}.
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import urllib.parse

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import config
from .stt_base import ISttProvider, OnEvent, SttError, SttEvent
from ..ask_stt import KEYTERMS

log = logging.getLogger(__name__)
URL = "wss://api.sarvam.ai/speech-to-text-realtime/ws"
LANGS = {"hi-IN", "en-IN", "auto"}
QUEUE_MAX = 150   # 150 x 40 ms = 6 s of audio waiting; beyond that the oldest is dropped


class SarvamStt(ISttProvider):
    name = "sarvam"

    def __init__(self) -> None:
        super().__init__()
        self._ws = None
        self._q: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_MAX)
        self._tasks: list[asyncio.Task] = []
        self._on: OnEvent | None = None
        self._closed = False

    async def start(self, lang: str, on_event: OnEvent) -> None:
        key = os.getenv("SARVAM_API_KEY")
        if not key:
            raise SttError("SARVAM_API_KEY is not set on this server.")
        self._on = on_event
        q = {
            "language_code": lang if lang in LANGS else "hi-IN",
            "model": "saaras:v4",
            "mode": "translit",
            "stream_type": "fast",
            "endpointing": "vad",
            "encoding": "linear16",
            "sample_rate": "16000",
            "silence_duration_ms": str(config.endpoint_ms()),
            "min_speech_duration_ms": "250",
            "prefix_padding_ms": "300",
            "keyterms": json.dumps(KEYTERMS[:50]),
        }
        url = f"{URL}?{urllib.parse.urlencode(q)}"
        try:
            self._ws = await connect(url, additional_headers={"api-subscription-key": key}, open_timeout=8,
                                     ping_interval=20, ping_timeout=20, max_size=2 ** 20)
        except InvalidStatus as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            raise SttError("The Sarvam key was refused." if code in (401, 403) else f"Sarvam refused the stream ({code}).") from e
        except (OSError, asyncio.TimeoutError) as e:
            raise SttError(f"Could not reach Sarvam ({type(e).__name__}).") from e
        self._tasks = [asyncio.create_task(self._reader()), asyncio.create_task(self._writer())]

    async def send(self, pcm: bytes) -> None:
        if self._closed or not self._ws:
            return
        if self._q.full():
            try:
                self._q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        self._q.put_nowait(pcm)
        self.audio_bytes += len(pcm)

    async def keepalive(self) -> None:
        if self._ws and not self._closed:
            try:
                await self._ws.send(json.dumps({"event": "ping"}))
            except ConnectionClosed:
                pass

    async def _writer(self) -> None:
        try:
            while True:
                pcm = await self._q.get()
                await self._ws.send(json.dumps({"event": "audio_input", "audio": base64.b64encode(pcm).decode("ascii")}))
        except (ConnectionClosed, asyncio.CancelledError):
            pass

    async def _reader(self) -> None:
        on = self._on
        try:
            async for raw in self._ws:
                if not isinstance(raw, str):
                    continue
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                ev = m.get("event")
                utt = int(m.get("utterance_idx") or 0)
                if ev == "vad.speech_start":
                    await on(SttEvent("speech_start", utt=utt))
                elif ev == "transcript.partial":
                    await on(SttEvent("partial", text=str(m.get("text") or ""), utt=utt, lang=m.get("language")))
                elif ev == "transcript.final":
                    await on(SttEvent("final", text=str(m.get("text") or "").strip(), utt=utt, lang=m.get("language")))
                elif ev == "vad.speech_end":
                    await on(SttEvent("speech_end", utt=utt))
                elif ev == "error":
                    fatal = bool(m.get("is_fatal"))
                    log.warning("sarvam realtime error %s: %s", m.get("code"), str(m.get("message"))[:200])
                    await on(SttEvent("error", text=str(m.get("message") or m.get("code") or "error")[:200], fatal=fatal))
                    if fatal:
                        return
        except ConnectionClosed as e:
            if not self._closed:
                await on(SttEvent("error", text=f"speech stream closed ({e.code})", fatal=True))
        except asyncio.CancelledError:
            pass

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        ws = self._ws
        if ws:
            try:
                await asyncio.wait_for(ws.send(json.dumps({"event": "end"})), 1)
            except Exception:  # noqa: BLE001
                pass
        for t in self._tasks:
            t.cancel()
        if ws:
            try:
                await asyncio.wait_for(ws.close(), 2)
            except Exception:  # noqa: BLE001
                pass
