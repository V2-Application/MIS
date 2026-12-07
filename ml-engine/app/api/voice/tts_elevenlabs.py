"""ElevenLabs streaming text-to-speech - the alternative to Sarvam (VOICE_TTS_PROVIDER=elevenlabs).

wss://api.elevenlabs.io/v1/text-to-speech/{voice}/stream-input, PCM16 out (output_format pcm_16000):
  send {"text": " ", "voice_settings": {...}}      open the stream
       {"text": "<sentence> ", "flush": true}       each sentence
       {"text": ""}                                 end of input
  receive {"audio": base64 | null, "isFinal": bool}
Setup: ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, optional ELEVENLABS_MODEL (default eleven_flash_v2_5).
NOT exercised against the live service yet (no key on this server); Sarvam is the tested default.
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
from websockets.protocol import State

from .tts_base import ITtsProvider, TtsError, TtsStream

log = logging.getLogger(__name__)


class ElevenLabsStream(TtsStream):
    rate = 16000

    def __init__(self, ws):
        super().__init__()
        self.ws = ws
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
            await self.ws.send(json.dumps({"text": text + " ", "flush": True}))
        except ConnectionClosed as e:
            self._dead = True
            raise TtsError("the speech stream closed") from e

    async def end(self) -> None:
        self._used = True
        try:
            await self.ws.send('{"text":""}')
        except ConnectionClosed:
            self._dead = True

    async def audio(self):
        self._used = True
        try:
            async for raw in self.ws:
                try:
                    m = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                if m.get("audio"):
                    yield base64.b64decode(m["audio"])
                if m.get("isFinal"):
                    break
                if m.get("error"):
                    raise TtsError(str(m.get("message") or m.get("error"))[:200])
        except ConnectionClosed:
            pass
        finally:
            self._dead = True

    async def cancel(self) -> None:
        self._dead = True
        try:
            await asyncio.wait_for(self.ws.close(), 2)
        except Exception:  # noqa: BLE001
            pass

    async def ping(self) -> None:
        try:
            await self.ws.send('{"text":" "}')
        except ConnectionClosed:
            self._dead = True


class ElevenLabsTts(ITtsProvider):
    name = "elevenlabs"

    async def open(self, lang: str) -> TtsStream:
        key, voice = os.getenv("ELEVENLABS_API_KEY"), os.getenv("ELEVENLABS_VOICE_ID")
        if not key or not voice:
            raise TtsError("ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID are not set on this server.")
        q = urllib.parse.urlencode({"model_id": os.getenv("ELEVENLABS_MODEL") or "eleven_flash_v2_5",
                                    "output_format": "pcm_16000", "auto_mode": "true"})
        url = f"wss://api.elevenlabs.io/v1/text-to-speech/{urllib.parse.quote(voice)}/stream-input?{q}"
        try:
            ws = await connect(url, additional_headers={"xi-api-key": key}, open_timeout=8, max_size=2 ** 22)
        except InvalidStatus as e:
            code = getattr(getattr(e, "response", None), "status_code", None)
            raise TtsError("The ElevenLabs key was refused." if code in (401, 403) else f"ElevenLabs refused the voice ({code}).") from e
        except (OSError, asyncio.TimeoutError) as e:
            raise TtsError(f"Could not reach ElevenLabs ({type(e).__name__}).") from e
        await ws.send(json.dumps({"text": " ", "voice_settings": {"stability": 0.5, "similarity_boost": 0.8}}))
        return ElevenLabsStream(ws)
