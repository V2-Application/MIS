"""Voice Call gateway (app/api/voice) - sign-in, origin, message checks and the turn flow.
No network: speech-to-text, the assistant (voice_llm), the voice (TTS) and the chat store are fakes -
the STT "hears" a fixed sentence, the assistant answers with fixed text, the voice returns silence.

Run:  venv\\Scripts\\python -m unittest tests.test_voice_gateway -v   (from ml-engine)
"""
import json
import os
import time
import unittest

os.environ.setdefault("JWT_SECRET", "unit-test-only")
os.environ["VOICE_CALL_ENABLED"] = "1"
os.environ["VOICE_STT_PROVIDER"] = "sarvam"
os.environ.setdefault("SARVAM_API_KEY", "unit-test-only")
# config.missing() also wants a voice (TTS) and an assistant key. Set here so the tests do not depend on
# a real ml-engine/.env: the CI runner has none, and every call would be refused with 4503 "switched off".
os.environ["VOICE_TTS_PROVIDER"] = "sarvam"
os.environ.setdefault("CC_ANTHROPIC_API_KEY", "unit-test-only")
os.environ["CC_SDK_PRELOAD"] = "0"   # no background SDK import in unit tests
os.environ["VOICE_LOG_DIR"] = __import__("tempfile").mkdtemp(prefix="voice-test-")   # keep fake calls out of logs/voice.log
os.environ["VOICE_GEMINI_EARS"] = "0"   # these tests cover the phone fallback; Gemini ears: test_gemini_ears.py

from fastapi import FastAPI  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402
from starlette.websockets import WebSocketDisconnect  # noqa: E402

import asyncio  # noqa: E402

from app.api import ceo_chat as cc  # noqa: E402
from app.api.voice import credit, prefs, config, gateway, metrics, tickets, voice_llm  # noqa: E402
from app.api.voice.stt_base import ISttProvider, SttEvent  # noqa: E402
from app.api.voice.tts_base import ITtsProvider, TtsError, TtsStream  # noqa: E402

ORIGIN = {"origin": "http://localhost:5174"}
USER = {"id": 1, "username": "unit"}


class FakeStt(ISttProvider):
    name = "fake"
    last = None

    async def start(self, lang, on_event):
        self.on, self.lang, self.got, self.fired = on_event, lang, b"", False
        FakeStt.last = self

    async def send(self, pcm):
        self.audio_bytes += len(pcm)
        self.got += pcm
        if len(self.got) >= 3200 and not self.fired:
            self.fired = True
            await self.on(SttEvent("speech_start"))
            await self.on(SttEvent("partial", text="kal ki"))
            await self.on(SttEvent("final", text="kal ki sale kitni thi"))

    async def keepalive(self):
        pass

    async def close(self):
        pass


class FakeTtsStream(TtsStream):
    rate = 16000

    def __init__(self):
        super().__init__()
        self.q: asyncio.Queue = asyncio.Queue()
        self.used = False

    def usable(self):
        return not self.used

    async def say(self, text):
        self.used = True
        self.chars += len(text)
        await self.q.put(b"\0\0" * 1600)   # 100 ms of silence per sentence

    async def end(self):
        await self.q.put(None)

    async def audio(self):
        while (pcm := await self.q.get()) is not None:
            yield pcm

    async def cancel(self):
        await self.q.put(None)


class FakeTts(ITtsProvider):
    name = "fake"

    async def open(self, lang):
        return FakeTtsStream()


class FakeLlm:
    """Stands in for voice_llm: answers in two sentences; slow=True keeps talking until cancelled."""
    slow = False
    data = False
    questions: list = []
    genders: list = []

    @staticmethod
    async def answer(conv, user_text, ctx, *, on_text, on_tool_start=None, on_tools=None, on_visual=None, usage=None,
                     marks=None, gender=None):
        FakeLlm.questions.append(user_text)
        FakeLlm.genders.append(gender)
        if FakeLlm.data:   # goes for data first, as a real sale question does
            await on_tool_start(0)
            await on_tools(["get_yesterday"])
            await on_visual({"kind": "kpis", "title": "Headline KPIs", "items": []})
        await on_text("Kal ki total sale lagbhag 20 crore")
        await on_text(" thi. Pichhle hafte se 5 percent zyada.")
        if FakeLlm.slow:
            await asyncio.sleep(30)
        conv["messages"].append({"role": "assistant", "content": [{"type": "text", "text": "ok"}]})
        return {"stop": "end_turn", "tools": []}

    @staticmethod
    async def build_ctx(question, asof=None):
        return {"asof": asof}

    @staticmethod
    async def prewarm():
        return {}


async def _conv(conv_id, who):
    return {"conv": {"id": conv_id or "new-conv", "messages": []}, "lost": False}


async def _none(*a, **k):
    return None


class FakePrefs:
    """Stands in for the Snowflake table behind prefs.load / prefs.save."""
    rows: dict = {}

    @staticmethod
    async def load(user):
        prefs._cache[user] = {"voice": FakePrefs.rows[user]} if user in FakePrefs.rows else {}
        return prefs._cache[user]

    @staticmethod
    async def save(user, key, voice):
        prefs._cache.setdefault(user, {})[key] = voice
        FakePrefs.rows[user] = voice


def _app():
    app = FastAPI()
    app.include_router(gateway.router, prefix="/api/saleplan/ceo/voice")
    return app


class Tickets(unittest.TestCase):
    def test_single_use(self):
        t = tickets.issue(USER, "1.2.3.4")
        self.assertEqual(tickets.redeem(t, "1.2.3.4")["username"], "unit")
        self.assertIsNone(tickets.redeem(t, "1.2.3.4"))

    def test_other_address_refused_and_burnt(self):
        t = tickets.issue(USER, "1.2.3.4")
        self.assertIsNone(tickets.redeem(t, "5.6.7.8"))
        self.assertIsNone(tickets.redeem(t, "1.2.3.4"))

    def test_expired(self):
        t = tickets.issue(USER, "1.2.3.4")
        tickets._tickets[tickets._h(t)]["exp"] = time.monotonic() - 1
        self.assertIsNone(tickets.redeem(t, "1.2.3.4"))

    def test_junk(self):
        self.assertIsNone(tickets.redeem(None, "x"))
        self.assertIsNone(tickets.redeem("x" * 500, "x"))


class Socket(unittest.TestCase):
    PATCHES = [(gateway, "make_stt", lambda: FakeStt()), (gateway, "make_tts", lambda: FakeTts()),
               (voice_llm, "answer", FakeLlm.answer), (voice_llm, "build_ctx", FakeLlm.build_ctx),
               (voice_llm, "prewarm", FakeLlm.prewarm), (cc, "get_conv", _conv), (cc, "save_conv", _none),
               (cc, "latest_asof", _none), (cc, "voice_store_hint", _none), (cc, "guard", lambda u: None),
               (prefs, "load", FakePrefs.load), (prefs, "save", FakePrefs.save)]

    def setUp(self):
        self._saved = [(m, n, getattr(m, n)) for m, n, _ in self.PATCHES]
        for m, n, v in self.PATCHES:
            setattr(m, n, v)
        FakeLlm.slow, FakeLlm.data, FakeLlm.questions, FakeLlm.genders = False, False, [], []
        FakePrefs.rows = {}
        prefs._cache.clear()
        credit.clear()
        self.client = TestClient(_app())

    def tearDown(self):
        for m, n, v in self._saved:
            setattr(m, n, v)
        os.environ["VOICE_CALL_ENABLED"] = "1"
        credit.clear()

    def closed_with(self, url, headers, code, first=None):
        with self.client.websocket_connect(url, headers=headers) as ws:
            if first is not None:
                ws.send_text(first)
            with self.assertRaises(WebSocketDisconnect) as cm:
                while True:
                    ws.receive_text()
        self.assertEqual(cm.exception.code, code)

    def url(self):
        return f"/api/saleplan/ceo/voice/ws?t={tickets.issue(USER, 'testclient')}"

    def test_no_ticket(self):
        self.closed_with("/api/saleplan/ceo/voice/ws", ORIGIN, 4401)

    def test_forged_ticket(self):
        self.closed_with("/api/saleplan/ceo/voice/ws?t=forged", ORIGIN, 4401)

    def test_foreign_origin(self):
        self.closed_with(self.url(), {"origin": "https://evil.example.com"}, 4403)

    def test_switched_off(self):
        os.environ["VOICE_CALL_ENABLED"] = "0"
        self.closed_with(self.url(), ORIGIN, 4503)

    def test_audio_before_start_refused(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            ws.send_bytes(b"\0" * 640)
            with self.assertRaises(WebSocketDisconnect) as cm:
                while True:
                    ws.receive_text()
        self.assertEqual(cm.exception.code, 4400)

    def _started(self, ws):
        ws.send_text(json.dumps({"type": "start", "lang": "hi-IN", "conv_id": "abc-123"}))
        # "conv" (the conversation loading in the background) may come at any point around these two.
        got = [m for m in self.collect(ws, lambda m: m.get("type") == "state") if m.get("type") != "conv"]
        self.assertEqual([m["type"] for m in got], ["ready", "state"])
        self.assertEqual(got[1]["state"], "listening")

    @staticmethod
    def collect(ws, until):
        """Messages (dicts) and audio (bytes) until until(msg) is true for a text message."""
        out = []
        for _ in range(200):
            m = ws.receive()
            if m.get("bytes") is not None:
                out.append(m["bytes"])
                continue
            msg = json.loads(m["text"])
            out.append(msg)
            if until(msg):
                return out
        raise AssertionError("never came")

    def speak(self, ws):
        for _ in range(3):
            ws.send_bytes(b"\1\0" * 640)   # 3 x 40 ms: the fake STT "hears" its sentence

    def test_turn_flow(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            got = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            msgs = [m for m in got if isinstance(m, dict)]
            final = next(m for m in msgs if m["type"] == "caption" and m.get("who") == "user" and m["final"])
            self.assertEqual(final["text"], "kal ki sale kitni thi")
            self.assertIn({"type": "state", "state": "thinking"}, msgs)
            self.assertIn({"type": "audio_format", "rate": 16000, "encoding": "pcm16"}, msgs)
            self.assertEqual(sum(len(b) for b in got if isinstance(b, bytes)), 2 * 3200)   # two sentences spoken
            self.assertEqual(msgs[-1]["text"], "Kal ki total sale lagbhag 20 crore thi. Pichhle hafte se 5 percent zyada.")
            self.assertEqual(FakeLlm.questions, ["kal ki sale kitni thi"])
            self.assertEqual(FakeStt.last.lang, "hi-IN")
            self.assertEqual(self.collect(ws, lambda m: m.get("type") == "state")[-1]["state"], "listening")
            ws.send_text('{"type":"ping"}')
            self.assertEqual(json.loads(ws.receive_text()), {"type": "pong"})
            ws.send_text('{"type":"end"}')
            ended = self.collect(ws, lambda m: m.get("type") == "ended")[-1]
            self.assertEqual(ended["reason"], "hangup")

    def test_filler_before_data(self):
        FakeLlm.data = True
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            got = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            msgs = [m for m in got if isinstance(m, dict)]
            filler = next(m for m in msgs if m.get("filler"))
            self.assertIn(filler["text"], gateway._FILLERS["hi"])
            self.assertFalse(filler["final"])
            self.assertTrue(any(m["type"] == "visual" for m in msgs))
            # the filler is heard (3 sentences of audio) but is not part of the answer's caption
            self.assertEqual(sum(len(b) for b in got if isinstance(b, bytes)), 3 * 3200)
            self.assertTrue(msgs[-1]["text"].startswith("Kal ki total sale"))

    def test_barge_in_during_filler(self):
        FakeLlm.data, FakeLlm.slow = True, True
        orig = FakeLlm.answer

        async def silent(conv, user_text, ctx, **kw):   # data first, then nothing said before the interrupt
            await kw["on_tool_start"](0)
            await asyncio.sleep(30)
        voice_llm.answer = silent
        try:
            with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
                self._started(ws)
                self.speak(ws)
                self.collect(ws, lambda m: m.get("filler"))
                ws.send_text('{"type":"interrupt"}')
                got = self.collect(ws, lambda m: m.get("type") == "caption_clear" and m.get("who") == "ai")
                self.assertFalse(any(isinstance(m, dict) and m.get("who") == "ai" and m.get("final") for m in got))
        finally:
            voice_llm.answer = orig

    def test_barge_in(self):
        FakeLlm.slow = True
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            self.collect(ws, lambda m: m.get("type") == "audio_format")
            ws.send_text('{"type":"interrupt"}')
            got = self.collect(ws, lambda m: m.get("type") == "state" and m["state"] == "listening")
            cut = [m for m in got if isinstance(m, dict) and m.get("who") == "ai" and m.get("final")]
            self.assertTrue(cut and cut[-1]["text"].endswith("…"))
            # The next question carries what was said before the interruption.
            FakeLlm.slow = False
            FakeStt.last.fired, FakeStt.last.got = False, b""
            self.speak(ws)
            self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            self.assertTrue(FakeLlm.questions[-1].startswith("[The user interrupted your previous answer"))

    def test_muted_audio_not_forwarded(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            ws.send_text('{"type":"mute"}')
            ws.send_bytes(b"\1\0" * 640)
            ws.send_text('{"type":"ping"}')
            self.assertEqual(json.loads(ws.receive_text()), {"type": "pong"})
            self.assertEqual(FakeStt.last.audio_bytes, 0)

    def bad_after_start(self, send, code):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            send(ws)
            with self.assertRaises(WebSocketDisconnect) as cm:
                while True:
                    ws._raise_on_close(ws.receive())   # skips text and audio alike
        self.assertEqual(cm.exception.code, code)

    def test_frame_too_large(self):
        self.bad_after_start(lambda ws: ws.send_bytes(b"\0" * 9000), 4413)

    def test_odd_length_audio(self):
        self.bad_after_start(lambda ws: ws.send_bytes(b"\0" * 641), 4400)

    def test_not_json(self):
        self.bad_after_start(lambda ws: ws.send_text("{nope"), 4400)

    def test_unknown_type(self):
        self.bad_after_start(lambda ws: ws.send_text('{"type":"sql","q":"select 1"}'), 4400)

    def test_text_too_large(self):
        self.bad_after_start(lambda ws: ws.send_text(json.dumps({"type": "ping", "pad": "x" * 3000})), 4400)

    def test_audio_flood(self):
        def flood(ws):
            for _ in range(40):   # 40 x 8 KB = 320 KB at once: 10 s of audio, burst allows 5 s
                ws.send_bytes(b"\0" * 8192)
        self.bad_after_start(flood, 4429)


class BrokenTtsStream(FakeTtsStream):
    async def say(self, text):
        raise TtsError("voice service down")


class FlakyStt(FakeStt):
    """The first stream drops (fatal) on the first audio; the reconnected one works."""
    made = 0

    async def start(self, lang, on_event):
        await super().start(lang, on_event)
        FlakyStt.made += 1
        self.first = FlakyStt.made == 1

    async def send(self, pcm):
        if self.first:
            self.first = False
            await self.on(SttEvent("error", text="speech stream closed (1011)", fatal=True))
            return
        await super().send(pcm)


class Hardening(Socket):
    """Phase 5: server-wide call limit, answer time limit, voice loss, speech-to-text reconnect."""

    def test_server_full(self):
        os.environ["VOICE_MAX_CALLS"] = "1"
        gateway._active["someone-else"] = object()
        try:
            self.closed_with(self.url(), ORIGIN, 4503)
        finally:
            gateway._active.pop("someone-else", None)
            os.environ.pop("VOICE_MAX_CALLS", None)

    def test_answer_time_limit(self):
        FakeLlm.slow = True
        orig = config.answer_timeout_s
        config.answer_timeout_s = lambda: 0.3
        try:
            with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
                self._started(ws)
                self.speak(ws)
                got = self.collect(ws, lambda m: m.get("type") == "error" and m.get("code") == "reply")
                self.assertFalse(got[-1]["fatal"])
                sorry = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))[-1]
                self.assertIn("Sorry", sorry["text"])
        finally:
            config.answer_timeout_s = orig

    def test_voice_lost_answer_still_shown(self):
        class BrokenTts(FakeTts):
            async def open(self, lang):
                return BrokenTtsStream()
        gateway.make_tts = lambda: BrokenTts()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            got = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            warn = [m for m in got if isinstance(m, dict) and m.get("type") == "error"]
            self.assertTrue(warn and warn[0]["code"] == "tts" and not warn[0]["fatal"])
            self.assertFalse(any(isinstance(m, bytes) for m in got))
            self.assertEqual(got[-1]["text"], "Kal ki total sale lagbhag 20 crore thi. Pichhle hafte se 5 percent zyada.")

    def test_stt_reconnects_once(self):
        FlakyStt.made = 0
        gateway.make_stt = lambda: FlakyStt()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            ws.send_bytes(b"\1\0" * 640)      # the first stream drops on this
            ws.send_text('{"type":"ping"}')
            self.collect(ws, lambda m: m.get("type") == "pong")
            for _ in range(20):                  # the reconnect runs as its own task
                if FlakyStt.made == 2:
                    break
                time.sleep(0.05)
            self.assertEqual(FlakyStt.made, 2)
            self.speak(ws)
            got = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            self.assertFalse(any(isinstance(m, dict) and m.get("type") in ("ended", "error") for m in got))

    def test_out_of_credit_ends_at_once(self):
        """08-Dec-2026: the speech account out of credit - no reconnect, a plain reason."""
        made = []

        class BrokeStt(FakeStt):
            async def start(self, lang, on_event):
                await super().start(lang, on_event)
                made.append(1)

            async def send(self, pcm):
                await self.on(SttEvent("error", fatal=True,
                                       text="Credits exhausted. Visit the API Dashboard to review and manage your subscription."))

        gateway.make_stt = lambda: BrokeStt()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            ws.send_bytes(b"\1\0" * 640)
            got = self.collect(ws, lambda m: m.get("type") == "ended")
        self.assertEqual(got[-1]["reason"], "service-credit")
        self.assertTrue(any(m.get("code") == "stt_credit" for m in got if isinstance(m, dict)))
        self.assertEqual(len(made), 1)


class BrokeStt(FakeStt):
    """Sarvam out of credit: the stream opens, then the first audio gets the credit error."""
    made = 0

    async def start(self, lang, on_event):
        await super().start(lang, on_event)
        BrokeStt.made += 1

    async def send(self, pcm):
        await self.on(SttEvent("error", fatal=True,
                               text="Credits exhausted. Visit the API Dashboard to review and manage your subscription."))


class BrowserVoice(Socket):
    """08-Dec-2026: Sarvam out of credit - the phone hears and speaks, the server still answers."""

    def start(self, ws, browser=True):
        ws.send_text(json.dumps({"type": "start", "lang": "hi-IN", "conv_id": "abc-123", "browser_ok": browser}))
        return [m for m in self.collect(ws, lambda m: m.get("type") in ("state", "ended")) if m.get("type") != "conv"]

    def ask(self, ws, text="kal ki sale kitni thi"):
        ws.send_text(json.dumps({"type": "heard", "text": text}))
        return self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))

    def test_mid_call_switch(self):
        BrokeStt.made = 0
        gateway.make_stt = lambda: BrokeStt()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start(ws)
            ws.send_bytes(b"\1\0" * 640)
            fb = self.collect(ws, lambda m: m.get("type") == "fallback")[-1]
            self.assertTrue(fb["ears"] and fb["mouth"])
            self.assertIn("credit", fb["message"])
            got = self.ask(ws)
        self.assertEqual(BrokeStt.made, 1)   # no reconnect
        self.assertTrue(credit.is_out())
        self.assertEqual(FakeLlm.questions, ["kal ki sale kitni thi"])
        texts = [m for m in got if isinstance(m, dict)]
        self.assertTrue(any(m.get("type") == "caption" and m.get("who") == "user" and m.get("final") for m in texts))
        said = " ".join(m["text"] for m in texts if m.get("type") == "speak")
        self.assertIn("20 crore", said)
        self.assertFalse(any(isinstance(m, bytes) for m in got))   # no Sarvam audio
        self.assertFalse(any(m.get("type") in ("ended", "error") for m in texts))

    def test_known_out_at_start(self):
        credit.mark_out("test")
        BrokeStt.made = 0
        gateway.make_stt = lambda: BrokeStt()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            got = self.start(ws)
            self.assertEqual(got[0]["type"], "ready")
            self.assertTrue(got[0]["fallback"]["ears"])
            ws.send_bytes(b"\1\0" * 640)   # audio is ignored now
            got = self.ask(ws)
        self.assertEqual(BrokeStt.made, 0)   # Sarvam not even tried
        self.assertTrue(any(isinstance(m, dict) and m.get("type") == "speak" for m in got))

    def _gemini_voice(self):
        os.environ["VOICE_TTS_PROVIDER"] = "gemini"
        os.environ.setdefault("GEMINI_API_KEY", "unit-test-only")
        self.addCleanup(os.environ.__setitem__, "VOICE_TTS_PROVIDER", "sarvam")

    def test_gemini_voice_stays_on_server_when_sarvam_out(self):
        """09-Dec-2026: the voice is Gemini's, so only the ears move to the phone; answers still come as audio."""
        self._gemini_voice()
        credit.mark_out("test")
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            got = self.start(ws)
            fb = got[0]["fallback"]
            self.assertTrue(fb["ears"])
            self.assertFalse(fb["mouth"])
            self.assertIn("listens", fb["message"])
            self.assertEqual([v["id"] for v in got[0]["voices"]][:2], ["kore", "aoede"])
            got = self.ask(ws)
            got += self.collect(ws, lambda m: m.get("type") == "state" and m.get("state") == "listening")
        self.assertEqual(FakeLlm.questions, ["kal ki sale kitni thi"])
        self.assertTrue(any(isinstance(m, bytes) for m in got))   # the server's voice
        self.assertFalse(any(isinstance(m, dict) and m.get("type") == "speak" for m in got))

    def test_gemini_mid_call_switch_keeps_voice(self):
        self._gemini_voice()
        BrokeStt.made = 0
        gateway.make_stt = lambda: BrokeStt()
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start(ws)
            ws.send_bytes(b"\1\0" * 640)
            fb = self.collect(ws, lambda m: m.get("type") == "fallback")[-1]
            self.assertTrue(fb["ears"])
            self.assertFalse(fb["mouth"])
            got = self.ask(ws)
        self.assertFalse(any(isinstance(m, dict) and m.get("type") == "speak" for m in got))

    def test_gemini_voice_lost_moves_voice_to_phone(self):
        """Gemini fails while the phone listens: the phone reads the answers too, Sarvam's flag is not touched."""
        self._gemini_voice()

        class BrokenTts(FakeTts):
            async def open(self, lang):
                raise TtsError("Gemini voice is busy (rate limit) - try again in a moment.")
        gateway.make_tts = lambda: BrokenTts()
        credit.mark_out("test")
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start(ws)
            got = self.ask(ws)
            got += self.collect(ws, lambda m: m.get("type") == "state" and m.get("state") == "listening")
        texts = [m for m in got if isinstance(m, dict)]
        fb = [m for m in texts if m.get("type") == "fallback"]
        self.assertTrue(fb and fb[-1]["mouth"])
        self.assertIn("20 crore", " ".join(m["text"] for m in texts if m.get("type") == "speak"))

    def test_heard_ignored_with_sarvam_working(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start(ws)
            ws.send_text(json.dumps({"type": "heard", "text": "kal ki sale"}))
            ws.send_text('{"type":"ping"}')
            self.collect(ws, lambda m: m.get("type") == "pong")
        self.assertEqual(FakeLlm.questions, [])

    def test_reading_is_not_silence(self):
        """The phone reading a long answer keeps the call alive; a barge-in cancels the reply."""
        credit.mark_out("test")
        os.environ["VOICE_IDLE_SECONDS"] = "15"
        try:
            with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
                self.start(ws)
                ws.send_text('{"type":"speaking","on":true}')
                sess = next(iter(gateway._active.values()))
                self.assertTrue(sess._page_speaking)
                ws.send_text('{"type":"speaking","on":false}')
                ws.send_text('{"type":"ping"}')
                self.collect(ws, lambda m: m.get("type") == "pong")
                self.assertFalse(sess._page_speaking)
                FakeLlm.slow = True
                ws.send_text(json.dumps({"type": "heard", "text": "kal ki sale"}))
                self.collect(ws, lambda m: m.get("type") == "speak")
                ws.send_text('{"type":"interrupt"}')
                ws.send_text(json.dumps({"type": "heard", "text": "ruko top store batao"}))
                self.collect(ws, lambda m: m.get("type") == "caption" and m.get("who") == "user" and "store" in m.get("text", ""))
            self.assertTrue(FakeLlm.questions[-1].endswith("ruko top store batao"))
            self.assertIn("interrupted", FakeLlm.questions[-1])   # the model is told what was already said
        finally:
            os.environ.pop("VOICE_IDLE_SECONDS", None)

    def test_known_out_page_cannot_hear(self):
        credit.mark_out("test")
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            got = self.start(ws, browser=False)
        self.assertEqual(got[-1]["reason"], "service-credit")
        self.assertTrue(any(m.get("code") == "stt_credit" for m in got))


class ScriptStt(FakeStt):
    """Each 3200 bytes of audio "hear" the next scripted step: ("final", text) or ("partial", text)."""
    script: list = []

    async def start(self, lang, on_event):
        await super().start(lang, on_event)
        self.step = 0

    async def send(self, pcm):
        self.audio_bytes += len(pcm)
        self.got += pcm
        if len(self.got) >= 3200 and self.step < len(ScriptStt.script):
            self.got = b""
            kind, text = ScriptStt.script[self.step]
            self.step += 1
            await self.on(SttEvent("speech_start", utt=self.step))
            await self.on(SttEvent(kind, text=text, utt=self.step))


class Noise(Socket):
    """Background noise: a turn whose words stop changing ends without Sarvam's final; while the
    assistant talks, its own words heard back are ignored and different words interrupt it."""

    def setUp(self):
        super().setUp()
        gateway.make_stt = lambda: ScriptStt()
        os.environ["VOICE_STABLE_END_MS"] = "800"

    def tearDown(self):
        os.environ.pop("VOICE_STABLE_END_MS", None)
        super().tearDown()

    def test_stable_words_end_the_turn(self):
        ScriptStt.script = [("partial", "kal ki sale kitni thi")]   # noise: no final ever comes
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            got = self.collect(ws, lambda m: m.get("who") == "user" and m.get("final"))
            self.assertEqual(got[-1]["text"], "kal ki sale kitni thi")
            self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            self.assertEqual(FakeLlm.questions, ["kal ki sale kitni thi"])

    def test_own_voice_ignored_other_words_interrupt(self):
        FakeLlm.slow = True   # the answer keeps "talking"
        ScriptStt.script = [("final", "kal ki sale kitni thi"),
                            ("final", "Kal ki total sale lagbhag 20 crore thi"),   # its own voice, heard back
                            ("final", "Patna ka batao abhi")]                     # the caller, softly
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self._started(ws)
            self.speak(ws)
            self.collect(ws, lambda m: m.get("type") == "audio_format")
            ws.send_bytes(b"\1\0" * 1600)            # the echo
            ws.send_text('{"type":"ping"}')
            self.collect(ws, lambda m: m.get("type") == "pong")
            self.assertEqual(len(FakeLlm.questions), 1)
            FakeLlm.slow = False
            ws.send_bytes(b"\1\0" * 1600)            # the caller
            got = self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final") and not m["text"].endswith("…"))
            self.assertEqual(FakeLlm.questions[-1].split("\n")[-1], "Patna ka batao abhi")


class Cost(unittest.TestCase):
    def test_llm_cost_counts_cache(self):
        c = metrics.cost(60, tok_in=1000, tok_out=2000, cache_read=100_000, cache_write=20_000, tts_chars=500)
        # 1000*2 + 2000*10 + 100000*0.10 + 20000*2.50 = 82000 per million
        self.assertAlmostEqual(c["llm_usd"], 0.082)
        self.assertIsNone(c["cost_inr"])

    def test_rupees_when_rates_set(self):
        os.environ.update(VOICE_COST_STT_PER_MIN="0.5", VOICE_COST_TTS_PER_KCHAR="2", VOICE_USD_INR="85")
        try:
            c = metrics.cost(120, 0, 0, 0, 0, 1500)
            self.assertEqual((c["stt_inr"], c["tts_inr"], c["cost_inr"]), (1.0, 3.0, 4.0))
        finally:
            for k in ("VOICE_COST_STT_PER_MIN", "VOICE_COST_TTS_PER_KCHAR", "VOICE_USD_INR"):
                os.environ.pop(k, None)


class FloodCheck(unittest.TestCase):
    def call(self, age_s):
        c = object.__new__(gateway.VoiceCall)
        c._t0, c._audio_in = time.monotonic() - age_s, 0
        return c

    def test_backlog_after_stall_accepted(self):
        c = self.call(12)   # 12 s into the call, 10 s of audio held up by a stall arrives at once
        self.assertTrue(all(c._take_audio(1280) for _ in range(250)))

    def test_faster_than_real_time_refused(self):
        c = self.call(2)    # 2 s into the call: 10 s of audio is a flood
        self.assertFalse(all(c._take_audio(1280) for _ in range(250)))


class Voices(Socket):
    """The caller picks the voice: on start, and mid-call; only voices on the server's list."""

    def start_with(self, ws, voice):
        ws.send_text(json.dumps({"type": "start", "lang": "hi-IN", "voice": voice}))
        got = [m for m in self.collect(ws, lambda m: m.get("type") == "state") if m.get("type") != "conv"]
        return got[0]

    def test_choice_on_start(self):
        tts = FakeTts()
        gateway.make_tts = lambda: tts
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            ready = self.start_with(ws, "priya")
            self.assertEqual(ready["voice"], "priya")
            self.assertIn({"id": "priya", "gender": "female", "name": "Priya"}, ready["voices"])
            self.assertEqual(tts.speaker, "priya")
            self.speak(ws)
            self.collect(ws, lambda m: m.get("who") == "ai" and m.get("final"))
            self.assertEqual(FakeLlm.genders, ["female"])

    def test_unknown_voice_gets_default(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.assertEqual(self.start_with(ws, "zzz; drop")["voice"], "shubh")

    def test_switch_mid_call(self):
        tts = FakeTts()
        gateway.make_tts = lambda: tts
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start_with(ws, "shubh")
            ws.send_text('{"type":"voice","voice":"ritu"}')
            got = self.collect(ws, lambda m: m.get("type") == "caption" and m.get("who") == "ai")
            self.assertIn({"type": "voice", "voice": "ritu"}, got)
            hello = got[-1]
            self.assertTrue(hello["filler"] and "karungi" in hello["text"], hello)   # kept out of the chat thread
            self.assertEqual(tts.speaker, "ritu")
            ws.send_text('{"type":"voice","voice":"not-a-voice"}')   # ignored
            ws.send_text('{"type":"ping"}')
            self.assertEqual(self.collect(ws, lambda m: m.get("type") == "pong")[-1], {"type": "pong"})
            self.assertEqual(tts.speaker, "ritu")

    def test_last_pick_follows_the_user(self):
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            self.start_with(ws, "shubh")
            ws.send_text('{"type":"voice","voice":"neha"}')
            self.collect(ws, lambda m: m.get("type") == "voice")
        self.assertEqual(FakePrefs.rows, {"unit": "neha"})
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:   # another device remembers shubh
            self.assertEqual(self.start_with(ws, "shubh")["voice"], "neha")

    def test_saved_voice_swapped_in_when_not_in_memory(self):
        FakePrefs.rows = {"unit": "ritu"}   # saved earlier, server restarted since (memory empty)
        tts = FakeTts()
        gateway.make_tts = lambda: tts
        with self.client.websocket_connect(self.url(), headers=ORIGIN) as ws:
            ws.send_text(json.dumps({"type": "start", "lang": "hi-IN", "voice": "shubh"}))
            got = self.collect(ws, lambda m: m.get("type") == "state")
            # The saved voice arrives as ready.voice or a "voice" message right after, whichever is first.
            if not any(m.get("type") == "voice" for m in got) and next(m for m in got if m["type"] == "ready")["voice"] != "ritu":
                got += self.collect(ws, lambda m: m.get("type") == "voice")
            voice_now = [m["voice"] for m in got if m.get("type") in ("ready", "voice")][-1]
            self.assertEqual(voice_now, "ritu")
            self.assertEqual(tts.speaker, "ritu")

    def test_female_fillers(self):
        for _ in range(20):
            self.assertRegex(gateway.filler("hi-IN", "female"), r"rahi|karti|nikaalti")
            self.assertNotRegex(gateway.filler("hi-IN", "male"), r"rahi |karti|nikaalti")


def load_tests(loader, tests, pattern):
    """Hardening reuses Socket's helpers; run only its own tests, not Socket's a second time."""
    suite = unittest.TestSuite()
    for cls in (Tickets, Socket, Hardening, BrowserVoice, Noise, Voices, Cost, FloodCheck):
        names = [n for n in loader.getTestCaseNames(cls) if cls not in (Hardening, BrowserVoice, Noise, Voices) or n in vars(cls)]
        suite.addTests(cls(n) for n in names)
    return suite


if __name__ == "__main__":
    unittest.main()
