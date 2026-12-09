"""Google Gemini text-to-speech - VOICE_TTS_PROVIDER=gemini (09-Dec-2026).

Gemini has no speech websocket like Sarvam's: each sentence is one streamed HTTPS request to the Interactions
API (docs checked 09-Dec-2026, aistudio.google.com/docs/speech-generation):
    POST https://generativelanguage.googleapis.com/v1beta/interactions      header x-goog-api-key
    {"model": "gemini-3.8-flash-lite-tts",
     "input": [{"type": "user_input", "content": [{"type": "text", "text": "...",
                "annotations": [{"type": "speech_metadata", "style": "..."}]}]}],
     "response_format": {"type": "audio", "mime_type": "audio/l16", "sample_rate": 24000},
     "generation_config": {"speech_config": [{"voice": "Kore"}]},
     "stream": true}
    -> SSE: data: {"event_type": "step.delta", "delta": {"type": "audio", "data": <base64 PCM16 LE, 24 kHz mono>}}
The language is detected from the text (Hindi in Roman letters included); there is no language code.

A reply's sentences are requested as soon as they are written (at most VOICE_GEMINI_PARALLEL at once) and
played strictly in order, so sentence 2 is usually ready when sentence 1 ends. One shared HTTP client keeps
the TLS connection open between sentences and calls.

Settings: GEMINI_API_KEY; GEMINI_TTS_MODEL (default gemini-3.8-flash-lite-tts; gemini-3.8-flash-tts sounds
richer and costs more); VOICE_GEMINI_STYLE (how to speak; "-" = none); VOICE_GEMINI_PARALLEL (default 2).
The voice list is config.voices() (VOICE_GEMINI_VOICES).
"""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os

import httpx

from .tts_base import ITtsProvider, TtsError, TtsStream

log = logging.getLogger(__name__)
URL = "https://generativelanguage.googleapis.com/v1beta/interactions"
RATE = 24000
DEFAULT_MODEL = "gemini-3.8-flash-lite-tts"
DEFAULT_STYLE = ("A friendly Indian business assistant on a phone call. Natural Indian accent; words of Hindi "
                 "written in Roman letters are spoken as Hindi; amounts in lakh and crore. Brisk, not slow.")

_client: httpx.AsyncClient | None = None
_client_loop = None
_style_refused = False   # the service refused the style note once: send plain text from then on
_last_used = 0.0         # monotonic time of the last request: the connection is kept 60 s

# Measured 09-Dec-2026 (this laptop, India): first audio ~2.6 s after a sentence on a warm connection, ~3.9 s cold,
# for flash and flash-lite alike, style note or not (Sarvam: ~0.3 s). So: warm the connection when a stream is
# opened, and keep short lines (fillers, hellos, limits - said again and again) as audio: they play at once.
CACHE_MAX_CHARS = 120
CACHE_SIZE = 200
_cache: "dict[tuple, list[bytes]]" = {}


def key() -> str:
    return (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or "").strip()


def model() -> str:
    return (os.getenv("GEMINI_TTS_MODEL") or DEFAULT_MODEL).strip()


def _style() -> str | None:
    s = os.getenv("VOICE_GEMINI_STYLE")
    if s is None:
        s = DEFAULT_STYLE
    s = s.strip()
    return None if not s or s == "-" or _style_refused else s[:400]


def _parallel() -> int:
    try:
        return max(1, min(4, int(os.getenv("VOICE_GEMINI_PARALLEL") or 2)))
    except ValueError:
        return 2


def client() -> httpx.AsyncClient:
    """One client per event loop (tests run several loops)."""
    global _client, _client_loop
    loop = asyncio.get_running_loop()
    if _client is None or _client_loop is not loop or _client.is_closed:
        _client = httpx.AsyncClient(timeout=httpx.Timeout(20.0, connect=6.0),
                                    limits=httpx.Limits(max_keepalive_connections=8, keepalive_expiry=60))
        _client_loop = loop
    return _client


def body(text: str, voice: str, style: str | None) -> dict:
    part: dict = {"type": "text", "text": text}
    if style:
        part["annotations"] = [{"type": "speech_metadata", "style": style}]
    return {
        "model": model(),
        "input": [{"type": "user_input", "content": [part]}],
        "response_format": {"type": "audio", "mime_type": "audio/l16", "sample_rate": RATE},
        "generation_config": {"speech_config": [{"voice": voice}]},
        "stream": True,
    }


def audio_of(event: dict) -> bytes | None:
    """The PCM in one SSE event (step.delta with an audio delta), else None."""
    d = event.get("delta") if isinstance(event, dict) else None
    if isinstance(d, dict) and d.get("type") == "audio" and d.get("data"):
        return base64.b64decode(d["data"])
    return None


def strip_wav(pcm: bytes) -> bytes:
    """A WAV header (if the service ignored audio/l16) is not sound: skip to the data chunk."""
    if pcm[:4] != b"RIFF":
        return pcm
    i = pcm.find(b"data", 12)
    return pcm[i + 8:] if i >= 0 else pcm[44:]


def why(status: int, text: str) -> str:
    """Words for the log and the caller. No 'credit'/'quota' words for a rate limit: credit.py would take
    them for the Sarvam account running dry."""
    msg = ""
    try:
        e = json.loads(text)
        e = e.get("error", e) if isinstance(e, dict) else {}
        msg = str(e.get("message") or "")[:200] if isinstance(e, dict) else ""
    except ValueError:
        msg = (text or "")[:200]
    if status in (401, 403):
        return "The Gemini key was refused - check GEMINI_API_KEY."
    if status == 429:
        return "Gemini voice is busy (rate limit) - try again in a moment."
    return f"Gemini voice refused the text ({status}): {msg}"


async def warm() -> None:
    """Open (or keep) the TLS connection, so the first sentence does not wait for the handshake."""
    global _last_used
    import time
    if time.monotonic() - _last_used < 45:
        return
    _last_used = time.monotonic()
    try:
        await client().get("https://generativelanguage.googleapis.com/", timeout=5.0)
    except Exception:  # noqa: BLE001 - only a head start
        pass


async def fetch(text: str, voice: str, out: asyncio.Queue) -> None:
    """Speak one sentence: PCM chunks into out, then None. Raises TtsError. Short lines come from the cache."""
    import time
    global _last_used
    _last_used = time.monotonic()
    ck = (model(), voice, _style(), text) if len(text) <= CACHE_MAX_CHARS else None
    if ck and ck in _cache:
        _cache[ck] = _cache.pop(ck)   # most recent last
        for c in _cache[ck]:
            await out.put(c)
        await out.put(None)
        return
    got: list[bytes] = []

    class Tee:
        @staticmethod
        async def put(item):
            if isinstance(item, bytes):
                got.append(item)
            await out.put(item)
    await _fetch(text, voice, Tee if ck else out)
    if ck and got:
        _cache[ck] = got
        while len(_cache) > CACHE_SIZE:
            _cache.pop(next(iter(_cache)))


async def _fetch(text: str, voice: str, out) -> None:
    global _style_refused
    style = _style()
    headers = {"x-goog-api-key": key(), "Content-Type": "application/json", "Accept": "text/event-stream"}
    for attempt in (0, 1):
        async with client().stream("POST", URL, headers=headers, json=body(text, voice, style)) as r:
            if r.status_code != 200:
                raw = (await r.aread()).decode("utf-8", "replace")
                if r.status_code == 400 and style and attempt == 0:
                    # Most likely the style note: once more without it, and never send it again.
                    log.warning("gemini tts 400 with a style note - retrying without: %s", raw[:200])
                    _style_refused, style = True, None
                    continue
                log.warning("gemini tts %s: %s", r.status_code, raw[:300])
                raise TtsError(why(r.status_code, raw))
            first = True
            async for line in r.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if not data or data == "[DONE]":
                    continue
                try:
                    ev = json.loads(data)
                except ValueError:
                    continue
                if isinstance(ev, dict) and ev.get("error"):
                    raise TtsError(why(500, json.dumps(ev)))
                pcm = audio_of(ev)
                if pcm:
                    if first:
                        pcm, first = strip_wav(pcm), False
                    await out.put(pcm)
            await out.put(None)
            return


class GeminiTtsStream(TtsStream):
    rate = RATE

    def __init__(self, voice: str):
        super().__init__()
        self.voice = voice
        self._pieces: list[asyncio.Queue] = []
        self._tasks: list[asyncio.Task] = []
        self._more = asyncio.Event()      # a sentence was added, or end() / cancel()
        self._gate = asyncio.Semaphore(_parallel())
        self._used = self._ended = self._dead = False

    def usable(self) -> bool:
        return not self._used and not self._dead

    async def say(self, text: str) -> None:
        text = (text or "").strip()
        if not text or self._dead:
            return
        self._used = True
        self.chars += len(text)
        q: asyncio.Queue = asyncio.Queue()
        self._pieces.append(q)
        self._tasks.append(asyncio.create_task(self._one(text[:2400], q)))
        self._more.set()

    async def _one(self, text: str, q: asyncio.Queue) -> None:
        async with self._gate:
            try:
                await fetch(text, self.voice, q)
            except asyncio.CancelledError:
                raise
            except TtsError as e:
                await q.put(e)
            except Exception as e:  # noqa: BLE001 - network: the caller gets text instead
                log.warning("gemini tts failed: %s", e)
                await q.put(TtsError(f"Could not reach Gemini ({type(e).__name__})."))

    async def end(self) -> None:
        self._used = self._ended = True
        self._more.set()

    async def audio(self):
        self._used = True
        i = 0
        try:
            while True:
                if i < len(self._pieces):
                    q = self._pieces[i]
                    while True:
                        item = await q.get()
                        if item is None:
                            break
                        if isinstance(item, Exception):
                            raise item
                        yield item
                    i += 1
                    continue
                if self._ended or self._dead:
                    return
                self._more.clear()
                await self._more.wait()
        finally:
            self._dead = True

    async def cancel(self) -> None:
        self._dead = True
        for t in self._tasks:
            if not t.done():
                t.cancel()
        self._more.set()


# Voices offered on the call screen when VOICE_TTS_PROVIDER=gemini (VOICE_GEMINI_VOICES overrides):
# Gemini's prebuilt voices, picked for a calm phone voice; m / f as Google's voice samples sound.
DEFAULT_VOICES = "kore:f:Kore,aoede:f:Aoede,leda:f:Leda,charon:m:Charon,orus:m:Orus,puck:m:Puck"


class GeminiTts(ITtsProvider):
    name = "gemini"

    async def open(self, lang: str) -> TtsStream:
        if not key():
            raise TtsError("GEMINI_API_KEY is not set on this server.")
        v = (self.speaker or os.getenv("VOICE_TTS_SPEAKER") or "kore").strip()
        asyncio.create_task(warm())
        return GeminiTtsStream(v[:1].upper() + v[1:].lower())
