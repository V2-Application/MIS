"""Sarvam bulbul:v3 streaming text-to-speech (wss://api.sarvam.ai/text-to-speech/ws).

Measured 07-Dec-2026: Roman-script Hinglish with numbers ("12.4 lakh", "8 percent") is read correctly
with language hi-IN; linear16 comes back as raw PCM (audio/pcm); first audio ~270 ms after a sentence
on an open socket. Every {"type":"flush"} produces one {"type":"event","data":{"event_type":"final"}}
after its audio, so a reply is complete when every flush has its final.
Protocol (sarvamai 0.1.50): send config {type:"config", data:{...}} first, then {type:"text", data:{text}},
{type:"flush"}, {type:"ping"}; receive {type:"audio", data:{audio: base64, content_type}}, events, errors.
The socket closes itself after a minute without traffic (TtsPool pings an idle one).

Settings: VOICE_TTS_SPEAKER (default shubh; the caller's pick from config.voices() wins), VOICE_TTS_PACE (default 1.05), VOICE_TTS_RATE (default 24000).
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.protocol import State

from .tts_base import ITtsProvider, TtsError, TtsStream

log = logging.getLogger(__name__)
URL = "wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v3&send_completion_event=true"
_RATES = {8000, 16000, 22050, 24000}


def _rate() -> int:
    try:
        r = int(os.getenv("VOICE_TTS_RATE") or 24000)
    except ValueError:
        r = 24000
    return r if r in _RATES else 24000


def _pace() -> float:
    try:
        return max(0.6, min(1.6, float(os.getenv("VOICE_TTS_PACE") or 1.05)))
    except ValueError:
        return 1.05


class SarvamTtsStream(TtsStream):
    def __init__(self, ws, rate: int):
        super().__init__()
        self.ws, self.rate = ws, rate
        self._flushes = 0
        self._finals = 0
        self._ended = False
        self._used = False
        self._dead = False

    def usable(self) -> bool:
        return not self._used and not self._dead and self.ws.state == State.OPEN

    async def say(self, text: str) -> None:
        text = (text or "").strip()
        if not text or self._dead:
            return
        self._used = True
        self.chars += len(text)
        try:
            await self.ws.send(json.dumps({"type": "text", "data": {"text": text[:2400]}}))
            await self.ws.send('{"type":"flush"}')
            self._flushes += 1
        except ConnectionClosed as e:
            self._dead = True
            raise TtsError("the speech stream closed") from e

    async def end(self) -> None:
        self._used = True
        self._ended = True
        if self._flushes == 0:
            # Nothing to say: wake the reader so audio() ends.
            self._dead = True
            try:
                await self.ws.close()
            except Exception:  # noqa: BLE001
                pass

    async def audio(self):
        self._used = True
        try:
            async for raw in self.ws:
                if not isinstance(raw, str):
                    continue
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                t = m.get("type")
                if t == "audio":
                    b64 = (m.get("data") or {}).get("audio")
                    if b64:
                        yield base64.b64decode(b64)
                elif t == "event" and (m.get("data") or {}).get("event_type") == "final":
                    self._finals += 1
                    if self._ended and self._finals >= self._flushes:
                        break
                elif t == "error":
                    log.warning("sarvam tts error: %s", str(m.get("data"))[:200])
                    raise TtsError(f"the speech service refused the text: {str(m.get('data'))[:160]}")   # credit.looks_out reads it
        except ConnectionClosed:
            if not self._dead and not (self._ended and self._finals >= self._flushes):
                raise TtsError("the speech stream closed")
        finally:
            self._dead = True
            asyncio.create_task(self._close())

    async def _close(self) -> None:
        try:
            await asyncio.wait_for(self.ws.close(), 2)
        except Exception:  # noqa: BLE001
            pass

    async def cancel(self) -> None:
        self._dead = True
        await self._close()

    async def ping(self) -> None:
        try:
            await self.ws.send('{"type":"ping"}')
        except ConnectionClosed:
            self._dead = True


class SarvamTts(ITtsProvider):
    name = "sarvam"

    async def open(self, lang: str) -> TtsStream:
        key = os.getenv("SARVAM_API_KEY")
        if not key:
            raise TtsError("SARVAM_API_KEY is not set on this server.")
        try:
            ws = await connect(URL, additional_headers={"api-subscription-key": key}, open_timeout=8,
                               ping_interval=20, ping_timeout=20, max_size=2 ** 22)
        except InvalidStatus as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            raise TtsError("The Sarvam key was refused." if code in (401, 403) else f"Sarvam refused the voice ({code}).") from e
        except (OSError, asyncio.TimeoutError) as e:
            raise TtsError(f"Could not reach Sarvam ({type(e).__name__}).") from e
        rate = _rate()
        await ws.send(json.dumps({"type": "config", "data": {
            "language_code": "en-IN" if lang == "en-IN" else "hi-IN",
            "speaker": (self.speaker or os.getenv("VOICE_TTS_SPEAKER") or "shubh").strip().lower(),
            "pace": _pace(),
            "speech_sample_rate": rate,
            "output_audio_codec": "linear16",
            "enable_preprocessing": True,
            "min_buffer_size": 30,
            "max_chunk_length": 150,
        }}))
        return SarvamTtsStream(ws, rate)
