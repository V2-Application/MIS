"""Voice Call gateway. Mounted at /api/saleplan/ceo/voice (07-Dec-2026).

    POST /ticket   Bearer auth + sfwg_mis_ceo:run -> {ticket, path, ttl, maxSeconds}  (tickets.py)
    WS   /ws?t=    the call: PCM16 16 kHz mono up, JSON events down        (docs/VOICE_CALL.md)

A call: the caller's speech streams to speech-to-text (stt_base.make_stt), captions come back live; each
finished turn goes to Claude (voice_llm.answer, streamed, the chat's own tools and conversation), whose
text is cut into sentences (chunker.py) and spoken by the TTS provider (tts_base.make_tts) as it arrives;
the voice goes back to the page as PCM16 binary frames, announced by {"type":"audio_format","rate":...}.
Barge-in: the page's "interrupt" (or a new turn) cancels the reply - model stream and voice - at once.

Security (VAPT):
- No provider key ever reaches the page; the browser talks only to this socket.
- Sign-in is a single-use ticket bound to the caller's address; Origin must be our own (frontdoor rule).
- One live call per user: a second call (another tab or phone, or a reconnect) replaces the first.
- Calls per user per hour are capped (VOICE_CALLS_PER_HOUR).
- Every message is checked: binary = PCM16 (even length, <= 8 KB, in total never more than ~1.25x the
  call's running time plus 5 s - so audio held up by a slow server or network still counts as real time,
  a flood does not); text = JSON <= 2 KB with a known "type". Anything else closes the call.
- Audio and words are never logged (metrics.py logs timings and counts only).

Close codes the page acts on: 4401 ticket refused, 4403 origin refused, 4409 replaced by a newer call,
4400 bad message, 4413 frame too large, 4429 too much audio, 4503 switched off / not configured,
4408 time limit or idle, 1000 normal end.
"""
from __future__ import annotations

import asyncio
import collections
import json
import logging
import re
import threading
import time
import uuid

from fastapi import APIRouter, Depends, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.websockets import WebSocketDisconnect, WebSocketState

from . import config, metrics, tickets
from .chunker import SentenceChunker, speakable
from . import stt_base
from .stt_base import SttError, SttEvent, make_stt
from . import credit, prefs
from .tts_base import TtsError, TtsPool, make_tts
from ..http import client_ip, real_client_ip
from ..security import require_permission

log = logging.getLogger(__name__)
router = APIRouter()
run = require_permission("sfwg_mis_ceo:run")

WS_PATH = "/api/saleplan/ceo/voice/ws"
MAX_FRAME = 8192
MAX_TEXT = 2048
AUDIO_RATE = 32000 * 1.25       # bytes / s allowed on average (real time is 32000)
AUDIO_BURST = 32000 * 5         # head start (audio before the clock is fair)
START_TIMEOUT_S = 6
IDLE_GRACE_S = 15               # after "are you still there?"
LANGS = {"hi-IN", "en-IN", "auto"}
CLIENT_TYPES = {"start", "mute", "unmute", "interrupt", "end", "ping", "voice", "heard", "speaking"}
_CONV_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_active: dict[str, "VoiceCall"] = {}
_recent: dict[str, collections.deque] = {}
_lock = threading.Lock()


def _who(user: dict) -> str:
    return str(user.get("username") or user.get("id") or "unknown")


def _rate_ok(who: str) -> bool:
    now = time.monotonic()
    with _lock:
        q = _recent.setdefault(who, collections.deque())
        while q and now - q[0] > 3600:
            q.popleft()
        if len(q) >= config.calls_per_hour():
            return False
        q.append(now)
        return True


def _err(status: int, msg: str, **extra):
    return JSONResponse({"error": msg, **extra}, status_code=status)


@router.post("/ticket")
async def ticket(request: Request, user: dict = Depends(run)):
    if not config.enabled():
        return _err(503, "Voice calls are switched off on this server.", notConfigured=True)
    gap = config.missing()
    if gap:
        return _err(503, f"Voice calls are not set up yet: {gap} is missing on the server.", notConfigured=True)
    who = _who(user)
    with _lock:
        busy = len(_active) >= config.max_calls() and who not in _active
    if busy:
        metrics.event("refused", why="busy", live=len(_active))
        return _err(503, "Too many calls on the server right now - please try again in a few minutes.")
    if not _rate_ok(who):
        return _err(429, "Too many calls in the last hour - please try again later.")
    try:
        t = tickets.issue({"id": user.get("id"), "username": user.get("username")}, client_ip(request))
    except RuntimeError:
        return _err(503, "The voice service is busy - try again in a minute.")
    return {"ticket": t, "path": WS_PATH, "ttl": tickets.TTL_S, "maxSeconds": config.max_call_seconds(),
            "idleSeconds": config.idle_seconds()}


@router.websocket("/ws")
async def ws_call(ws: WebSocket):
    # Accept first, then refuse with a code: a refusal before accept reaches the page as a bare 403 with
    # no reason, and the call screen could not tell "sign in again" from "switched off".
    await ws.accept()
    if not config.enabled() or config.missing():
        await ws.close(code=4503, reason="voice calls are off")
        return
    from ...frontdoor import origin_allowed
    origin = ws.headers.get("origin")
    if not origin or not origin_allowed(origin):
        metrics.event("refused", why="origin")
        await ws.close(code=4403, reason="origin not allowed")
        return
    ip = real_client_ip(ws.client.host if ws.client else "", ws.headers.get("x-forwarded-for"))
    user = tickets.redeem(ws.query_params.get("t"), ip)
    if not user:
        metrics.event("refused", why="ticket")
        await ws.close(code=4401, reason="ticket refused")
        return
    await VoiceCall(ws, user).run()


class _Close(Exception):
    def __init__(self, code: int, reason: str):
        super().__init__(reason)
        self.code, self.reason = code, reason


class VoiceCall:
    def __init__(self, ws: WebSocket, user: dict):
        self.ws = ws
        self.user = user
        self.who = _who(user)
        self.id = uuid.uuid4().hex[:12]
        self.state = "connecting"
        self.muted = False
        self.conv_id: str | None = None
        self.lang = "hi-IN"
        self.stt = None
        self.m: metrics.CallMetrics | None = None
        self._send_lock = asyncio.Lock()
        self._audio_in = 0             # bytes received this call (the flood check)
        self._stt_audio_s = 0.0        # speech-to-text audio of streams replaced by a reconnect
        self._stt_restarts = 0
        self._t0 = time.monotonic()
        self._last_activity = time.monotonic()
        self._last_keepalive = time.monotonic()
        self._idle_warned = False
        self._speech_end_t: float | None = None
        self._last_partial = ""
        self._last_partial_t = 0.0
        # Stable-words endpoint (noise): the latest partial of the open utterance, when its words last
        # changed, and how many of its words a forced end already used.
        self._p_utt = None
        self._p_words: list[str] = []
        self._p_at = 0.0
        self._used_utt = None
        self._used_words = 0
        self._ai_words: set[str] = set()   # what the assistant is saying - the echo check compares with it
        self._want_voice = None            # the voice the page asked for in start
        self.voice: dict | None = None     # config.voices() entry in use: {id, gender, name}
        self._picked = False               # the caller chose a voice on this call (beats the saved one)
        self._voice_task: asyncio.Task | None = None   # loading this user's saved voice
        self._closing: tuple[int, str] | None = None
        self._ended_reason = "disconnect"
        self.tts: TtsPool | None = None
        self._conv_task: asyncio.Task | None = None
        self._reply: asyncio.Task | None = None
        self._interrupted_note: str | None = None
        self._speaking_until = 0.0     # when the page will have played the audio sent so far (estimate)
        self._barged = False           # the page reported the caller talking over this reply
        self._prep: asyncio.Task | None = None
        self._stable_task: asyncio.Task | None = None
        self._asof_task: asyncio.Task | None = None
        # Browser voice (08-Dec-2026): Sarvam out of credit - the phone hears (ears) and/or speaks (mouth) instead.
        self._browser_ok = False       # the page can do it (sent in start: it has speech recognition)
        self._stay_browser = False
        self._page_speaking = False    # browser voice: the phone is reading an answer (not silence)
        self.ears_browser = False      # the caller's words arrive as text ("heard"), not audio
        self.mouth_browser = False     # answers go to the page as text to speak ("speak"), not audio

    # ── sending ──
    async def send(self, obj: dict) -> None:
        if self.ws.application_state != WebSocketState.CONNECTED:
            return
        async with self._send_lock:
            try:
                await self.ws.send_text(json.dumps(obj, separators=(",", ":")))
            except Exception:  # noqa: BLE001 - the socket is going; the receive loop ends the call
                pass

    async def send_bytes(self, b: bytes) -> None:
        if self.ws.application_state != WebSocketState.CONNECTED:
            return
        async with self._send_lock:
            try:
                await self.ws.send_bytes(b)
            except Exception:  # noqa: BLE001
                pass

    async def set_state(self, s: str) -> None:
        self.state = s
        await self.send({"type": "state", "state": s})

    async def kick(self, code: int, reason: str, why: str) -> None:
        """End this call from outside (replaced by a newer one)."""
        self._ended_reason = why
        self._closing = (code, reason)
        await self.send({"type": "ended", "reason": why})
        try:
            await self.ws.close(code=code, reason=reason)
        except Exception:  # noqa: BLE001
            pass

    # ── the call ──
    async def run(self) -> None:
        with _lock:
            old = _active.get(self.who)
            full = old is None and len(_active) >= config.max_calls()
            if not full:
                _active[self.who] = self
        if full:   # the ticket was issued just before the server filled up
            metrics.event("refused", why="busy", live=len(_active))
            await self.ws.close(code=4503, reason="too many calls")
            return
        if old:
            await old.kick(4409, "replaced by a newer call", "replaced")
        watchdog = None
        try:
            await self._await_start()
            self.stt = make_stt()
            self.m = metrics.CallMetrics(self.id, self.who, self.stt.name)
            if (credit.is_out() and self.stt.name != "gemini") or self._stay_browser:
                # Sarvam is known to be out of credit: the phone's own voice from the start, or no call.
                if not self._browser_ok:
                    await self._refuse_credit()
                self._phone_ears()
            else:
                try:
                    await self.stt.start(self.lang, self.on_stt)
                except SttError as e:
                    if credit.looks_out(e):
                        credit.mark_out(str(e))
                        if not self._browser_ok:
                            await self._refuse_credit()
                        self._phone_ears()
                    else:
                        await self.send({"type": "error", "code": "stt_unavailable", "message": str(e), "fatal": True})
                        raise _Close(4503, "speech service unavailable")
            try:
                self.tts = TtsPool(make_tts(), self.lang)
            except TtsError as e:
                await self.send({"type": "error", "code": "tts_unavailable", "message": str(e), "fatal": True})
                raise _Close(4503, "voice service unavailable")
            # The voice this user picked last (any device) beats the one this device remembers; when it is not
            # in memory yet the call starts with the device's and _load_voice() swaps it in, without waiting.
            mine = prefs.cached(self.who)
            known, saved = mine is not None, (mine or {}).get("voice")
            self.voice = config.pick_voice(saved if known and saved else self._want_voice)
            if self.voice:
                self.tts.provider.speaker = self.voice["id"]
            if not self.mouth_browser:
                self.tts.warm()
            if not known and self.voice:
                self._voice_task = asyncio.create_task(self._load_voice())
            self._conv_task = asyncio.create_task(self._load_conv())
            from .. import ceo_chat as cc
            self._asof_task = asyncio.create_task(cc.latest_asof(None))   # cold Snowflake: ~5 s, then cached
            self._prep = asyncio.create_task(self._prepare())
            metrics.event("call_start", call=self.id, user=self.who, stt=self.stt.name, tts=self.tts.provider.name, lang=self.lang,
                          voice=self.voice["id"] if self.voice else None)
            await self.send({"type": "ready", "callId": self.id, "maxSeconds": config.max_call_seconds(),
                             "idleSeconds": config.idle_seconds(), "stt": self.stt.name,
                             "voices": config.voices(), "voice": self.voice["id"] if self.voice else None,
                             **({"fallback": self._fallback_msg()} if self.ears_browser else {})})
            if self.ears_browser:
                metrics.event("browser_voice", call=self.id, at="start")
            await self.set_state("listening")
            watchdog = asyncio.create_task(self._watchdog())
            await self._receive_loop()
        except _Close as c:
            self._closing = self._closing or (c.code, c.reason)
            if self._ended_reason == "disconnect":
                self._ended_reason = "protocol" if c.code in (4400, 4413, 4429) else "unavailable"
                metrics.event("closed", call=self.id, code=c.code, why=c.reason)
        except WebSocketDisconnect:
            pass
        except Exception:  # noqa: BLE001
            log.exception("voice call %s failed", self.id)
            self._closing = self._closing or (1011, "internal error")
            await self.send({"type": "error", "code": "internal", "message": "The call hit a server error.", "fatal": True})
        finally:
            if watchdog:
                watchdog.cancel()
            await self._cancel_reply()
            for t in (self._prep, self._asof_task):
                if t and not t.done():
                    t.cancel()
            if self.tts:
                await self.tts.close()
            if self.stt:
                await self.stt.close()
            await self._save_conv()
            with _lock:
                if _active.get(self.who) is self:
                    _active.pop(self.who, None)
            stt_s = self._stt_audio_s + (self.stt.audio_seconds if self.stt else 0)
            usage = self.m.end(self._ended_reason, stt_s) if self.m else None
            if self._ended_reason != "replaced":
                await self.send({"type": "ended", "reason": self._ended_reason,
                                 "seconds": usage["seconds"] if usage else 0})
            if self.ws.application_state == WebSocketState.CONNECTED:
                code, reason = self._closing or (1000, "call ended")
                try:
                    await self.ws.close(code=code, reason=reason)
                except Exception:  # noqa: BLE001
                    pass

    async def _await_start(self) -> None:
        try:
            msg = await asyncio.wait_for(self.ws.receive(), START_TIMEOUT_S)
        except asyncio.TimeoutError:
            raise _Close(4400, "no start message")
        if msg.get("type") == "websocket.disconnect":
            raise WebSocketDisconnect()
        m = self._parse_text(msg)
        if not m or m.get("type") != "start":
            raise _Close(4400, "the first message must be start")
        lang = m.get("lang")
        self.lang = lang if lang in LANGS else "hi-IN"
        self._want_voice = m.get("voice") if isinstance(m.get("voice"), str) else None
        self._browser_ok = m.get("browser_ok") is True
        # A reconnect of a call already on the phone's voice stays on it (its own mic capture has stopped).
        self._stay_browser = self._browser_ok and m.get("browser") is True
        cid = m.get("conv_id")
        self.conv_id = cid if isinstance(cid, str) and _CONV_RE.match(cid) else None

    def _parse_text(self, msg: dict) -> dict | None:
        t = msg.get("text")
        if t is None:
            return None
        if len(t) > MAX_TEXT:
            raise _Close(4400, "message too large")
        try:
            m = json.loads(t)
        except ValueError:
            raise _Close(4400, "not JSON")
        if not isinstance(m, dict) or m.get("type") not in CLIENT_TYPES:
            raise _Close(4400, "unknown message")
        return m

    def _take_audio(self, n: int) -> bool:
        """A microphone cannot send more audio than time has passed. Measured over the whole call (not a
        refilling bucket) so a burst after a stall - the server busy, a slow network - is accepted: 07-Dec a
        10 s event-loop stall on a busy server closed a real call with the old 5 s bucket."""
        allowed = (time.monotonic() - self._t0) * AUDIO_RATE + AUDIO_BURST
        if self._audio_in + n > allowed:
            return False
        self._audio_in += n
        return True

    async def _receive_loop(self) -> None:
        while True:
            msg = await self.ws.receive()
            kind = msg.get("type")
            if kind == "websocket.disconnect":
                raise WebSocketDisconnect(msg.get("code", 1000))
            b = msg.get("bytes")
            if b is not None:
                if len(b) > MAX_FRAME:
                    raise _Close(4413, "audio frame too large")
                if len(b) % 2:
                    raise _Close(4400, "audio must be PCM16")
                if not self._take_audio(len(b)):
                    raise _Close(4429, "too much audio")
                if not self.muted and not self.ears_browser:
                    await self.stt.send(b)
                continue
            m = self._parse_text(msg)
            if not m:
                raise _Close(4400, "empty message")
            t = m["type"]
            if t == "ping":
                await self.send({"type": "pong"})
            elif t == "mute":
                self.muted = True
            elif t == "unmute":
                self.muted = False
            elif t == "interrupt":
                # The caller talked over the answer: the page has already silenced its playback.
                self._barged = True
                self._speaking_until = 0.0
                await self._cancel_reply()
                await self.set_state("listening")
            elif t == "voice":
                await self._set_voice(m.get("voice"))
            elif t == "speaking":
                # Browser voice: the phone started / finished reading; reading time is not silence.
                self._page_speaking = self.mouth_browser and m.get("on") is True
                self._activity()
            elif t == "heard":
                # Browser voice: the phone's recogniser wrote the caller's question down.
                text = m.get("text")
                if self.ears_browser and isinstance(text, str) and text.strip():
                    text = " ".join(text.split())[:800]
                    self._activity()
                    self.m.turn_final(len(text.split()), None)
                    await self.send({"type": "caption", "who": "user", "text": text, "final": True})
                    await self.on_turn(text)
            elif t == "end":
                self._ended_reason = "hangup"
                return
            elif t == "start":
                raise _Close(4400, "already started")

    async def _watchdog(self) -> None:
        maxs = config.max_call_seconds()
        idle = config.idle_seconds()
        while True:
            await asyncio.sleep(1)
            now = time.monotonic()
            if now - self._t0 >= maxs:
                await self._end_from_server("max-duration", 4408)
                return
            if (self._reply and not self._reply.done()) or now < self._speaking_until or self._page_speaking:
                self._last_activity = now   # the assistant is talking - that is not silence
            quiet = now - self._last_activity
            if quiet >= idle and not self._idle_warned:
                self._idle_warned = True
                await self.send({"type": "idle_warning", "seconds": IDLE_GRACE_S})
            elif self._idle_warned and quiet >= idle + IDLE_GRACE_S:
                await self._end_from_server("idle", 4408)
                return
            if self.muted and not self.ears_browser and now - self._last_keepalive >= 8:
                self._last_keepalive = now
                await self.stt.keepalive()
            if int(now - self._t0) % 25 == 0 and self.tts and not self.mouth_browser:
                await self.tts.ping()

    async def _end_from_server(self, why: str, code: int) -> None:
        self._ended_reason = why
        self._closing = (code, why)
        await self.send({"type": "ended", "reason": why, "seconds": round(time.monotonic() - self._t0, 1)})
        try:
            await self.ws.close(code=code, reason=why)   # ends the receive loop; run() cleans up
        except Exception:  # noqa: BLE001
            pass

    def _activity(self) -> None:
        self._last_activity = time.monotonic()
        self._idle_warned = False

    # ── speech-to-text events ──
    async def on_stt(self, ev: SttEvent) -> None:
        if ev.kind == "speech_start":
            self._activity()
            self.m.speech_start()
            await self.send({"type": "vad", "speech": True, "utt": ev.utt})
        elif ev.kind == "partial":
            # Sarvam sends ~30 partials a second, most of them repeats: pass on a change, at most every 120 ms.
            self._activity()
            now = time.monotonic()
            words = self._new_words(ev.utt, ev.text)
            if words != self._p_words or ev.utt != self._p_utt:
                self._p_utt, self._p_words, self._p_at = ev.utt, words, now
            if self._stable_task is None or self._stable_task.done():
                self._stable_task = asyncio.create_task(self._stable_watch())
            text = " ".join(words)
            if text and text != self._last_partial and now - self._last_partial_t >= 0.12:
                self._last_partial, self._last_partial_t = text, now
                await self.send({"type": "caption", "who": "user", "text": text[:500], "final": False, "utt": ev.utt})
        elif ev.kind == "speech_end":
            self._speech_end_t = time.monotonic()
        elif ev.kind == "final":
            self._activity()
            stt_ms = int((time.monotonic() - self._speech_end_t) * 1000) if self._speech_end_t else None
            self._speech_end_t = None
            self._last_partial = ""
            text = ev.text.strip()
            if ev.utt == self._used_utt:
                # The stable-words endpoint already answered the start of this utterance: only words that
                # came after it (seen in the partials too, so not a noise artefact) are a new question.
                pending = self._p_words if self._p_utt == ev.utt else []
                rest = text.split()[self._used_words:]
                self._used_utt, self._used_words, self._p_words = None, 0, []
                if len(rest) < 2 or len(pending) < 2:
                    await self.send({"type": "caption_clear", "who": "user", "utt": ev.utt})
                    return
                text = " ".join(rest)
            self._p_words = []
            if not text:
                await self.send({"type": "caption_clear", "who": "user", "utt": ev.utt})
                return
            self.m.turn_final(len(text.split()), stt_ms)
            await self.send({"type": "caption", "who": "user", "text": text[:2000], "final": True, "utt": ev.utt})
            await self.on_turn(text)
        elif ev.kind == "error":
            metrics.event("stt_error", call=self.id, fatal=ev.fatal, why=str(ev.text)[:120],
                          audio_s=round(getattr(self.stt, "audio_bytes", 0) / 32000, 1))
            if ev.fatal and credit.looks_out(ev.text):
                # The speech account is out of credit / over its plan (08-Dec-2026): a reconnect cannot help.
                # The call carries on with the phone's own voice when the page can; otherwise it ends and says why.
                credit.mark_out(ev.text)
                metrics.event("stt_out_of_credit", call=self.id, browser=self._browser_ok)
                if self.stt.name != "gemini" and stt_base._sarvam_out_gemini_on():
                    # Gemini ears take over (they keep the call's own microphone and the server's voice).
                    asyncio.create_task(self._recover_stt())
                    return
                if self._browser_ok:
                    asyncio.create_task(self._go_browser())   # not from here: this runs on the stream's reader
                    return
                await self.send({"type": "error", "code": "stt_credit", "fatal": True, "message": credit.MESSAGE})
                await self._end_from_server("service-credit", 1011)
                return
            if ev.fatal and self._stt_restarts < 1:
                # One silent reconnect per call. Not from here: this runs on the old stream's reader,
                # which closing that stream cancels.
                self._stt_restarts += 1
                asyncio.create_task(self._recover_stt())
                return
            await self.send({"type": "error", "code": "stt", "message": "The speech service had a problem." if ev.fatal else ev.text,
                             "fatal": ev.fatal})
            if ev.fatal:
                await self._end_from_server("stt-lost", 1011)

    def _phone_ears(self) -> None:
        """Sarvam is out of credit: the phone's recogniser hears the caller. The voice goes to the phone too only
        when it is Sarvam's (VOICE_TTS_PROVIDER=gemini keeps speaking from the server, 09-Dec-2026)."""
        self.ears_browser = True
        if config.voice_on_sarvam():
            self.mouth_browser = True

    def _fallback_msg(self) -> dict:
        if self.ears_browser and not self.mouth_browser:
            msg = "Sarvam voice credit is used up - your phone listens for now; the answers still come in the call's voice."
        elif self.mouth_browser and not config.voice_on_sarvam():
            msg = "The call's voice is not available right now - your phone reads the answers for now."
        else:
            msg = "Sarvam voice credit is used up - this call uses your phone's own voice for now."
        return {"why": "credit", "ears": self.ears_browser, "mouth": self.mouth_browser, "message": msg}

    async def _refuse_credit(self) -> None:
        """Sarvam out of credit and this page cannot hear by itself: no call, and say why."""
        metrics.event("refused", call=self.id, why="credit")
        self._ended_reason = "service-credit"
        await self.send({"type": "error", "code": "stt_credit", "fatal": True, "message": credit.MESSAGE})
        raise _Close(1011, "service-credit")

    async def _go_browser(self) -> None:
        """Mid-call: Sarvam ran out of credit - the phone hears and speaks from now on."""
        if self.ears_browser:
            return
        self._phone_ears()
        metrics.event("browser_voice", call=self.id, at="mid-call")
        await self.send({"type": "fallback", **self._fallback_msg()})
        try:
            await self.stt.close()
        except Exception:  # noqa: BLE001
            pass

    async def _recover_stt(self) -> None:
        old = self.stt
        t0 = time.monotonic()
        try:
            new = make_stt()
            await new.start(self.lang, self.on_stt)
        except Exception as e:  # noqa: BLE001
            metrics.event("stt_reconnect", call=self.id, ok=False, why=type(e).__name__)
            await self.send({"type": "error", "code": "stt", "message": "The speech service had a problem.", "fatal": True})
            await self._end_from_server("stt-lost", 1011)
            return
        self._stt_audio_s += old.audio_seconds if old else 0
        self.stt = new
        metrics.event("stt_reconnect", call=self.id, ok=True, ms=int((time.monotonic() - t0) * 1000))
        if old:
            try:
                await old.close()
            except Exception:  # noqa: BLE001
                pass

    def _new_words(self, utt, text: str) -> list[str]:
        """The words of this partial not yet used by a stable-words end of the same utterance."""
        words = (text or "").split()
        if utt != self._used_utt:
            if self._used_utt is not None and utt is not None:
                self._used_utt, self._used_words = None, 0   # a new utterance: nothing of it is used
            return words
        return words[self._used_words:]

    async def _stable_watch(self) -> None:
        """End a turn whose words stopped changing, when noise keeps the speech-to-text from hearing
        the silence it waits for. Sarvam's own final, when it comes first, ends the turn as usual."""
        limit = config.stable_end_ms() / 1000
        while self._p_words:
            await asyncio.sleep(0.1)
            playing = time.monotonic() < self._speaking_until + 0.3 and not self._barged
            if playing:
                # The words may be the assistant's own voice (partials are Devanagari, its words Roman,
                # so the echo check cannot tell): Sarvam's final decides while it is talking.
                continue
            if self._p_words and time.monotonic() - self._p_at >= limit:
                words, utt = self._p_words, self._p_utt
                self._used_utt = utt
                self._used_words += len(words)
                self._p_words = []
                self._last_partial = ""
                text = " ".join(words)
                metrics.event("stable_end", call=self.id, words=len(words), ms=int(limit * 1000))
                self.m.turn_final(len(words), None)
                await self.send({"type": "caption", "who": "user", "text": text[:2000], "final": True, "utt": utt})
                await self.on_turn(text)
                return

    @staticmethod
    def _norm(text: str) -> list[str]:
        import re
        return re.findall(r"[a-z0-9\u0900-\u097f]+", (text or "").lower())

    def _sounds_like_echo(self, text: str) -> bool:
        """The assistant's own voice picked up by the mic comes back as (mostly) its own words.
        Words that are not in what it is saying are the caller - or someone near them - talking."""
        words = self._norm(text)
        if not words or not self._ai_words:
            return True
        return sum(1 for w in words if w in self._ai_words) / len(words) >= 0.5

    async def on_turn(self, text: str) -> None:
        """One finished turn of the caller."""
        text = text[:800]   # a minute of speech; anything longer is not a question
        busy = self._reply is not None and not self._reply.done()
        playing = (busy or time.monotonic() < self._speaking_until) and time.monotonic() < self._speaking_until + 0.3
        if playing and not self._barged:
            if len(self._norm(text)) < 2 or self._sounds_like_echo(text):
                # Heard while the assistant's voice is still playing, the page did not report a barge-in,
                # and it repeats the assistant's words: its own voice coming back through the speaker.
                metrics.event("echo_ignored", call=self.id, words=len(text.split()))
                return
            # Different words: the caller talked over the answer too softly for the page to notice.
            metrics.event("barge_in_heard", call=self.id, words=len(text.split()))
        await self._cancel_reply()
        g = cc_guard(self.user)
        if g:
            await self._say_only(str((g[1] or {}).get("error") or "The assistant is not available right now."))
            return
        self._barged = False
        self._reply = asyncio.create_task(self._run_reply(text))

    async def _cancel_reply(self) -> None:
        t, self._reply = self._reply, None
        if t and not t.done():
            t.cancel()
            try:
                await t
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass

    async def _load_conv(self):
        from .. import ceo_chat as cc
        gc = await cc.get_conv(self.conv_id, self.who)
        await self.send({"type": "conv", "conv_id": gc["conv"]["id"], "lost": bool(gc["lost"])})
        return gc["conv"]

    async def _prepare(self) -> None:
        """While the caller says hello: warm the prompt cache and load the store list (the store-code hint
        reads it); the data date is its own task (_asof_task), which the first answer awaits."""
        from .. import ceo_chat as cc
        from . import voice_llm
        t0 = time.monotonic()
        res = await asyncio.gather(voice_llm.prewarm(), cc.voice_store_hint("HB05"), self._asof_task,
                                   return_exceptions=True)
        if self.m and isinstance(res[0], dict):   # the warm-up is billed too
            self.m.cache_write += res[0].get("written", 0)
            self.m.cache_read += res[0].get("read", 0)
            self.m.tokens_in += res[0].get("input", 0)
        metrics.event("prepared", call=self.id, ms=int((time.monotonic() - t0) * 1000),
                      cache=None if isinstance(res[0], BaseException) else res[0],
                      errors=[type(r).__name__ for r in res if isinstance(r, BaseException)] or None)

    async def _save_conv(self) -> None:
        t = self._conv_task
        if not t or not t.done() or t.cancelled() or t.exception():
            return
        from .. import ceo_chat as cc
        try:
            await cc.save_conv(t.result())
        except Exception:  # noqa: BLE001
            log.warning("voice call %s: conversation save failed", self.id)

    async def _voice_lost(self, e: Exception) -> None:
        metrics.event("tts_error", call=self.id, why=str(e)[:120])
        if not config.voice_on_sarvam():
            # Gemini / ElevenLabs: their failure says nothing about the Sarvam account. A call already on the
            # phone's ears moves the voice to the phone as well; otherwise the answers come as text.
            if self.ears_browser and self._browser_ok and not self.mouth_browser:
                self.mouth_browser = True
                await self.send({"type": "fallback", **self._fallback_msg()})
                return
            await self.send({"type": "error", "code": "tts", "fatal": False,
                             "message": "The voice is not available right now - answers are shown as text."})
            return
        if (credit.looks_out(e) or credit.is_out()) and self._browser_ok:
            credit.mark_out(str(e))
            if not self.mouth_browser:
                self.mouth_browser = True
                await self.send({"type": "fallback", **self._fallback_msg()})
            return
        await self.send({"type": "error", "code": "tts", "fatal": False,
                         "message": "The voice is not available right now - answers are shown as text."})

    async def _load_voice(self) -> None:
        saved = (await prefs.load(self.who)).get("voice")
        v = config.pick_voice(saved) if saved else None
        if not v or v["id"] != saved or self._picked or self._closing or (self.voice and v["id"] == self.voice["id"]):
            return
        try:
            self.voice = v
            if self.mouth_browser:
                self.tts.provider.speaker = v["id"]   # no Sarvam stream to warm
            else:
                await self.tts.set_speaker(v["id"])
            await self.send({"type": "voice", "voice": v["id"]})
        except Exception:  # noqa: BLE001 - the call ended meanwhile
            pass

    def _gender(self) -> str | None:
        return self.voice["gender"] if self.voice else None

    async def _set_voice(self, wanted) -> None:
        """The caller picked another voice: it speaks from the next line on; a short line in it now, when idle."""
        v = config.pick_voice(wanted)
        if not v or not isinstance(wanted, str) or v["id"] != wanted.lower() or (self.voice and v["id"] == self.voice["id"]):
            return
        self.voice = v
        self._picked = True
        if self.mouth_browser:
            self.tts.provider.speaker = v["id"]
        else:
            await self.tts.set_speaker(v["id"])
        asyncio.create_task(prefs.save(self.who, "voice", v["id"]))   # this user's voice from now on, on any device
        metrics.event("voice", call=self.id, voice=v["id"])
        await self.send({"type": "voice", "voice": v["id"]})
        if (self._reply and not self._reply.done()) or time.monotonic() < self._speaking_until:
            return   # an answer is playing: the new voice takes over at the next one
        line = voice_hello(self.lang, v)
        self._ai_words = set(self._norm(line))
        self._reply = asyncio.create_task(self._say_only(line, filler=True))

    async def _say_only(self, text: str, filler: bool = False) -> None:
        """Speak a fixed line (limits, errors) - no model. filler: kept out of the chat thread."""
        await self.send({"type": "caption", "who": "ai", "text": text, "final": True, **({"filler": True} if filler else {})})
        if self.mouth_browser:
            await self.send({"type": "speak", "text": speakable(text)})
            return
        try:
            tts = await self.tts.take()
            await tts.say(speakable(text))
            await tts.end()
            await self._pump_audio(tts, {})
        except Exception:  # noqa: BLE001 - the caption is there
            pass

    async def _pump_audio(self, tts, marks: dict) -> None:
        first = True
        carry = b""   # the page reads Int16 samples: a chunk with an odd byte keeps it for the next one
        async for pcm in tts.audio():
            pcm, carry = carry + pcm, b""
            if len(pcm) % 2:
                pcm, carry = pcm[:-1], pcm[-1:]
            if not pcm:
                continue
            if first:
                first = False
                marks.setdefault("tts_first", time.monotonic())
                await self.send({"type": "audio_format", "rate": tts.rate, "encoding": "pcm16"})
            now = time.monotonic()
            self._speaking_until = max(now, self._speaking_until) + len(pcm) / (2.0 * tts.rate)
            for i in range(0, len(pcm), 16384):
                await self.send_bytes(pcm[i:i + 16384])

    async def _run_reply(self, text: str) -> None:
        from . import voice_llm
        t_final = time.monotonic()
        marks: dict = {}
        usage: dict = {}
        spoken: list[str] = []
        tts = None
        pump = None
        holder = None
        await self.set_state("thinking")
        self._ai_words = set()
        try:
            conv = await self._conv_task
            asof = None
            try:
                asof = await asyncio.shield(self._asof_task) if self._asof_task else None
            except Exception:  # noqa: BLE001 - build_ctx reads it again
                pass
            ctx = await voice_llm.build_ctx(text, asof)
            ctx["user"] = self.user        # get_operations: only the cards this caller's pages allow
            note, self._interrupted_note = self._interrupted_note, None
            if not self.mouth_browser:
                try:
                    tts = await self.tts.take()
                except TtsError as e:   # no voice for this answer: it still comes as a caption
                    await self._voice_lost(e)
            voice_ok = tts is not None
            pump = asyncio.create_task(self._pump_audio(tts, marks)) if tts else None
            chunker = SentenceChunker()

            async def tts_say(line: str) -> None:
                nonlocal voice_ok
                if self.mouth_browser:   # Sarvam out of credit: the page speaks it
                    await self.send({"type": "speak", "text": line})
                    return
                if not voice_ok:
                    return
                try:
                    await tts.say(line)
                except TtsError as e:
                    voice_ok = False
                    await self._voice_lost(e)
            fillers: list[str] = []
            holder: asyncio.Task | None = None

            async def say(piece: str) -> None:
                p = speakable(piece).strip()
                if not p:
                    return
                spoken.append(p)
                self._ai_words.update(self._norm(p))
                await tts_say(p)
                await self.send({"type": "caption", "who": "ai", "text": " ".join(spoken), "final": False})

            async def on_text(delta: str) -> None:
                if holder and not holder.done():
                    holder.cancel()
                for piece in chunker.feed(delta):
                    await say(piece)

            async def on_tool_start(rnd: int) -> None:
                # Whatever the model said before the data call is spoken first, then (if it said nothing)
                # a short "one moment" line, so the caller is not left in silence while the data loads.
                rest = chunker.flush()
                if rest:
                    await say(rest)
                if rnd == 0 and not spoken:
                    line = filler(self.lang, self._gender())
                    fillers.append(line)
                    self._ai_words.update(self._norm(line))
                    await tts_say(line)
                    await self.send({"type": "caption", "who": "ai", "text": line, "final": False, "filler": True})

            async def hold_line() -> None:
                await asyncio.sleep(HOLD_AFTER_S)
                line = hold(self.lang)
                fillers.append(line)
                self._ai_words.update(self._norm(line))
                await tts_say(line)

            async def on_tools(names) -> None:
                nonlocal holder
                await self.set_state("thinking")
                if holder is None:   # one "still loading" line per reply, if the data is slow
                    holder = asyncio.create_task(hold_line())

            async def on_visual(vis) -> None:
                body = json.dumps({"type": "visual", "visual": vis}, default=str, separators=(",", ":"))
                if len(body) <= 400_000:
                    async with self._send_lock:
                        try:
                            await self.ws.send_text(body)
                        except Exception:  # noqa: BLE001
                            pass

            res = await asyncio.wait_for(
                voice_llm.answer(conv, f"{note}\n{text}" if note else text, ctx, on_text=on_text,
                                 on_tool_start=on_tool_start, on_tools=on_tools, on_visual=on_visual,
                                 usage=usage, marks=marks, gender=self._gender()),
                config.answer_timeout_s())
            if holder and not holder.done():
                holder.cancel()
            rest = chunker.flush()
            if rest:
                await say(rest)
            if not spoken:
                await say("Sorry, I don't have an answer for that.")
            if tts and voice_ok:
                try:
                    await tts.end()
                    await pump
                except TtsError as e:   # the voice dropped mid-answer: the caption below still has it all
                    await self._voice_lost(e)
            elif pump:
                pump.cancel()
            await self.send({"type": "caption", "who": "ai", "text": " ".join(spoken), "final": True})
            self._turn_metrics(t_final, marks, usage, tts, res.get("tools") or [], "ok")
        except asyncio.CancelledError:
            if holder and not holder.done():
                holder.cancel()
            if pump:
                pump.cancel()
            if tts:
                await tts.cancel()
            said = " ".join(spoken)
            self._interrupted_note = (f'[The user interrupted your previous answer after you had said: "{said[:400]}"]'
                                      if said else "[The user interrupted before you answered the previous question.]")
            if said:
                await self.send({"type": "caption", "who": "ai", "text": said + " …", "final": True})
            else:   # only the "one moment" line (or nothing) was said: take its caption away
                await self.send({"type": "caption_clear", "who": "ai"})
            self._turn_metrics(t_final, marks, usage, tts, [], "interrupted")
            raise
        except Exception as e:  # noqa: BLE001
            log.warning("voice call %s: reply failed: %s %s", self.id, type(e).__name__, e)
            if holder and not holder.done():
                holder.cancel()
            if pump:
                pump.cancel()
            if tts:
                await tts.cancel()
            self._turn_metrics(t_final, marks, usage, tts, [], f"error:{type(e).__name__}")
            await self.send({"type": "error", "code": "reply", "message": "The answer could not be fetched.", "fatal": False})
            await self._say_only("Sorry, I couldn't get that answer just now. Please ask again.")
        finally:
            if self.state != "listening":
                await self.set_state("listening")
            if self._conv_task and self._conv_task.done() and not self._conv_task.cancelled():
                asyncio.create_task(self._save_conv())

    def _turn_metrics(self, t_final, marks, usage, tts, tools, outcome) -> None:
        def ms(k):
            return int((marks[k] - t_final) * 1000) if k in marks else None
        if self.m:
            self.m.tokens_in += usage.get("input", 0)
            self.m.tokens_out += usage.get("output", 0)
            self.m.cache_read += usage.get("cacheRead", 0)
            self.m.cache_write += usage.get("cacheWrite", 0)
            self.m.tts_chars += tts.chars if tts else 0
        metrics.event("reply", call=self.id, outcome=outcome, llm_first_ms=ms("llm_first"), tts_first_ms=ms("tts_first"),
                      total_ms=int((time.monotonic() - t_final) * 1000), tools=tools, tokens_in=usage.get("input", 0),
                      tokens_out=usage.get("output", 0), cache_read=usage.get("cacheRead", 0),
                      cache_write=usage.get("cacheWrite", 0), tts_chars=tts.chars if tts else 0)


HOLD_AFTER_S = 5.0   # data still loading this long after the calls went out: one more short line
_FILLERS = {"hi": ["Ek second, dekh raha hoon.", "Haan, ek minute, check karta hoon.", "Theek hai, data dekh raha hoon.",
                   "Ek pal, nikaalta hoon."],
            "en": ["One moment, let me check.", "Sure, pulling that up.", "Give me a second, checking the numbers."]}
_FILLERS_F = {"hi": ["Ek second, dekh rahi hoon.", "Haan, ek minute, check karti hoon.", "Theek hai, data dekh rahi hoon.",
                     "Ek pal, nikaalti hoon."],
              "en": _FILLERS["en"]}
_HOLD = {"hi": ["Bas thoda sa aur, data aa raha hai.", "Ek moment aur, nikal raha hai."],
         "en": ["Almost there, the numbers are coming in.", "Just a moment more."]}


def _pick(table: dict, lang: str) -> str:
    import random
    return random.choice(table["en" if lang == "en-IN" else "hi"])


def filler(lang: str, gender: str | None = None) -> str:
    """Said the moment the model starts a data call, when it has said nothing yet (in the voice's gender)."""
    return _pick(_FILLERS_F if gender == "female" else _FILLERS, lang)


def voice_hello(lang: str, v: dict) -> str:
    """One line in a newly picked voice, so the caller hears it."""
    if lang == "en-IN":
        return f"Hi, this is {v['name']}. I'll speak in this voice now."
    return f"Namaste, main {v['name']}. Ab main is awaaz mein baat {'karungi' if v['gender'] == 'female' else 'karunga'}."


def hold(lang: str) -> str:
    return _pick(_HOLD, lang)


def cc_guard(user: dict):
    """The text chat's per-user daily question limit, shared with voice turns."""
    from .. import ceo_chat as cc
    return cc.guard(user)
