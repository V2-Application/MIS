"""Deepgram nova-3 live speech-to-text - the alternative to Sarvam (VOICE_STT_PROVIDER=deepgram).

wss://api.deepgram.com/v1/listen, raw PCM16 16 kHz frames in, JSON out:
  SpeechStarted                      -> speech_start
  Results is_final=false             -> partial
  Results is_final=true              -> appended to the turn
  Results speech_final=true / UtteranceEnd -> final (the whole turn)
Keep-alive {"type":"KeepAlive"} while muted; {"type":"CloseStream"} at the end.
Setup: DEEPGRAM_API_KEY, optional DEEPGRAM_MODEL (default nova-3), DEEPGRAM_LANGUAGE (default en-IN;
"multi" for Hindi-English code-switching).
NOT exercised against the live service yet (no key on this server); Sarvam is the tested default.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import urllib.parse

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from . import config
from .stt_base import ISttProvider, OnEvent, SttError, SttEvent

log = logging.getLogger(__name__)
URL = "wss://api.deepgram.com/v1/listen"
QUEUE_MAX = 150


class DeepgramStt(ISttProvider):
    name = "deepgram"

    def __init__(self) -> None:
        super().__init__()
        self._ws = None
        self._q: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_MAX)
        self._tasks: list[asyncio.Task] = []
        self._on: OnEvent | None = None
        self._closed = False
        self._utt = 0
        self._turn: list[str] = []
        self._in_speech = False

    async def start(self, lang: str, on_event: OnEvent) -> None:
        key = os.getenv("DEEPGRAM_API_KEY")
        if not key:
            raise SttError("DEEPGRAM_API_KEY is not set on this server.")
        self._on = on_event
        q = {
            "model": os.getenv("DEEPGRAM_MODEL") or "nova-3",
            "language": os.getenv("DEEPGRAM_LANGUAGE") or ("en-IN" if lang != "hi-IN" else "multi"),
            "encoding": "linear16", "sample_rate": "16000", "channels": "1",
            "interim_results": "true", "punctuate": "true", "smart_format": "true",
            "endpointing": str(config.endpoint_ms()), "utterance_end_ms": "1000", "vad_events": "true",
        }
        url = f"{URL}?{urllib.parse.urlencode(q)}"
        try:
            self._ws = await connect(url, additional_headers={"Authorization": f"Token {key}"}, open_timeout=8,
                                     ping_interval=20, ping_timeout=20, max_size=2 ** 20)
        except InvalidStatus as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            raise SttError("The Deepgram key was refused." if code in (401, 403) else f"Deepgram refused the stream ({code}).") from e
        except (OSError, asyncio.TimeoutError) as e:
            raise SttError(f"Could not reach Deepgram ({type(e).__name__}).") from e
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
                await self._ws.send(json.dumps({"type": "KeepAlive"}))
            except ConnectionClosed:
                pass

    async def _writer(self) -> None:
        try:
            while True:
                await self._ws.send(await self._q.get())
        except (ConnectionClosed, asyncio.CancelledError):
            pass

    async def _finish_turn(self) -> None:
        text = " ".join(t for t in self._turn if t).strip()
        self._turn = []
        self._in_speech = False
        if text:
            await self._on(SttEvent("final", text=text, utt=self._utt))
            self._utt += 1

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
                kind = m.get("type")
                if kind == "SpeechStarted":
                    if not self._in_speech:
                        self._in_speech = True
                        await on(SttEvent("speech_start", utt=self._utt))
                elif kind == "Results":
                    alts = ((m.get("channel") or {}).get("alternatives") or [{}])
                    text = str(alts[0].get("transcript") or "").strip()
                    if m.get("is_final"):
                        if text:
                            self._turn.append(text)
                        if m.get("speech_final"):
                            await self._finish_turn()
                    elif text:
                        if not self._in_speech:
                            self._in_speech = True
                            await on(SttEvent("speech_start", utt=self._utt))
                        await on(SttEvent("partial", text=" ".join([*self._turn, text]), utt=self._utt))
                elif kind == "UtteranceEnd":
                    await self._finish_turn()
                elif kind == "Error" or m.get("err_code"):
                    await on(SttEvent("error", text=str(m.get("description") or m.get("err_msg") or "error")[:200], fatal=True))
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
                await asyncio.wait_for(ws.send(json.dumps({"type": "CloseStream"})), 1)
            except Exception:  # noqa: BLE001
                pass
        for t in self._tasks:
            t.cancel()
        if ws:
            try:
                await asyncio.wait_for(ws.close(), 2)
            except Exception:  # noqa: BLE001
                pass
