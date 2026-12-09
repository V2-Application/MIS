"""Gemini voice (09-Dec-2026): tts_gemini (Voice Call voice), gemini_stt + ask_stt engine order (Ask mic).
No network: httpx.MockTransport plays the Gemini Interactions API.

Run:  venv\\Scripts\\python -m unittest tests.test_gemini_voice -v   (from ml-engine)
"""
import asyncio
import base64
import json
import os
import unittest

os.environ.setdefault("JWT_SECRET", "unit-test-only")
os.environ["GEMINI_API_KEY"] = "unit-test-only"

import httpx  # noqa: E402

from app.api import ask_stt  # noqa: E402
from app.api.voice import config, credit, gemini_stt, tts_gemini  # noqa: E402
from app.api.voice.tts_base import TtsError  # noqa: E402


def sse(*chunks: bytes) -> bytes:
    lines = [f"data: {json.dumps({'event_type': 'step.start'})}"]
    for c in chunks:
        ev = {"event_type": "step.delta", "delta": {"type": "audio", "data": base64.b64encode(c).decode()}}
        lines.append(f"data: {json.dumps(ev)}")
    lines.append(f"data: {json.dumps({'event_type': 'interaction.complete'})}")
    return ("\n\n".join(lines) + "\n\n").encode()


class Mock:
    """Installs a MockTransport client; handler(request, body) -> httpx.Response."""

    def __init__(self, handler):
        self.requests = []

        def h(req):
            body = json.loads(req.content)
            self.requests.append((req, body))
            return handler(req, body)
        self.client = httpx.AsyncClient(transport=httpx.MockTransport(h))

    def __enter__(self):
        self._old = tts_gemini.client
        tts_gemini.client = lambda: self.client
        gemini_stt.client = tts_gemini.client
        return self

    def __exit__(self, *a):
        tts_gemini.client = self._old
        gemini_stt.client = self._old


async def play(stream, sentences):
    for s in sentences:
        await stream.say(s)
    await stream.end()
    return [c async for c in stream.audio()]


class Tts(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tts_gemini._style_refused = False
        tts_gemini._cache.clear()
        tts_gemini._last_used = 1e12   # no warm-up GET in tests
        os.environ.pop("VOICE_GEMINI_STYLE", None)

    async def test_short_lines_cached(self):
        with Mock(lambda r, b: httpx.Response(200, content=sse(b"ek", b"sec"))) as m:
            for _ in range(3):
                s = await tts_gemini.GeminiTts().open("hi-IN")
                self.assertEqual(await play(s, ["Ek second, dekh raha hoon."]), [b"ek", b"sec"])
            s = await tts_gemini.GeminiTts().open("hi-IN")
            await play(s, ["x" * 200])   # long: never cached
            s = await tts_gemini.GeminiTts().open("hi-IN")
            await play(s, ["x" * 200])
        self.assertEqual(len(m.requests), 3)

    async def test_request_and_order(self):
        def handler(req, body):
            text = body["input"][0]["content"][0]["text"]
            return httpx.Response(200, content=sse(text.encode()[:4], b"..."),
                                  headers={"content-type": "text/event-stream"})
        with Mock(handler) as m:
            p = tts_gemini.GeminiTts()
            p.speaker = "charon"
            s = await p.open("hi-IN")
            got = await play(s, ["Pehla vakya.", "Doosra vakya."])
        self.assertEqual(got, [b"Pehl", b"...", b"Doos", b"..."])   # in order
        req, body = m.requests[0]
        self.assertEqual(str(req.url), tts_gemini.URL)
        self.assertEqual(req.headers["x-goog-api-key"], "unit-test-only")
        self.assertEqual(body["generation_config"]["speech_config"], [{"voice": "Charon"}])
        self.assertEqual(body["response_format"], {"type": "audio", "mime_type": "audio/l16", "sample_rate": 24000})
        self.assertTrue(body["stream"])
        self.assertEqual(body["input"][0]["content"][0]["annotations"][0]["type"], "speech_metadata")
        self.assertEqual(s.chars, len("Pehla vakya.") + len("Doosra vakya."))

    async def test_later_sentence_waits_for_earlier(self):
        """The second sentence answers first, but plays second."""
        gate = asyncio.Event()

        class Slow(httpx.AsyncBaseTransport):
            async def handle_async_request(self, req):
                text = json.loads(req.content)["input"][0]["content"][0]["text"]
                if text == "one":
                    await gate.wait()
                else:
                    gate.set()
                return httpx.Response(200, content=sse(text.encode()))
        client = httpx.AsyncClient(transport=Slow())
        old = tts_gemini.client
        tts_gemini.client = lambda: client
        try:
            s = await tts_gemini.GeminiTts().open("hi-IN")
            got = await asyncio.wait_for(play(s, ["one", "two"]), 5)
        finally:
            tts_gemini.client = old
        self.assertEqual(got, [b"one", b"two"])

    async def test_style_refused_once_then_plain(self):
        def handler(req, body):
            if "annotations" in body["input"][0]["content"][0]:
                return httpx.Response(400, json={"error": {"message": "Unknown field annotations"}})
            return httpx.Response(200, content=sse(b"ok"))
        with Mock(handler) as m:
            s = await tts_gemini.GeminiTts().open("hi-IN")
            self.assertEqual(await play(s, ["Namaste."]), [b"ok"])
            s = await tts_gemini.GeminiTts().open("hi-IN")
            self.assertEqual(await play(s, ["Phir se."]), [b"ok"])
        self.assertEqual(len(m.requests), 3)   # 400, retry, then plain from the start

    async def test_wav_header_stripped(self):
        wav = b"RIFF\0\0\0\0WAVEfmt " + b"\0" * 20 + b"data\4\0\0\0" + b"\1\2\3\4"
        with Mock(lambda r, b: httpx.Response(200, content=sse(wav, b"\5\6"))):
            s = await tts_gemini.GeminiTts().open("hi-IN")
            self.assertEqual(await play(s, ["x"]), [b"\1\2\3\4", b"\5\6"])

    async def test_rate_limit_is_not_out_of_credit(self):
        with Mock(lambda r, b: httpx.Response(429, json={"error": {"message": "Resource exhausted: quota"}})):
            s = await tts_gemini.GeminiTts().open("hi-IN")
            with self.assertRaises(TtsError) as e:
                await play(s, ["x"])
        self.assertIn("rate limit", str(e.exception))
        self.assertFalse(credit.looks_out(e.exception))   # Sarvam's flag must not trip on Gemini's limit

    async def test_bad_key(self):
        with Mock(lambda r, b: httpx.Response(403, json={"error": {"message": "API key not valid"}})):
            s = await tts_gemini.GeminiTts().open("hi-IN")
            with self.assertRaises(TtsError) as e:
                await play(s, ["x"])
        self.assertIn("GEMINI_API_KEY", str(e.exception))

    async def test_cancel_stops_requests(self):
        started = asyncio.Event()

        class Hang(httpx.AsyncBaseTransport):
            async def handle_async_request(self, req):
                started.set()
                await asyncio.sleep(30)
        client = httpx.AsyncClient(transport=Hang())
        old = tts_gemini.client
        tts_gemini.client = lambda: client
        try:
            s = await tts_gemini.GeminiTts().open("hi-IN")
            await s.say("x")
            await started.wait()
            await s.cancel()
            await asyncio.sleep(0.05)
            self.assertTrue(all(t.done() for t in s._tasks))
            self.assertFalse(s.usable())
        finally:
            tts_gemini.client = old

    async def test_nothing_to_say(self):
        s = await tts_gemini.GeminiTts().open("hi-IN")
        await s.end()
        self.assertEqual([c async for c in s.audio()], [])

    async def test_no_key(self):
        os.environ.pop("GEMINI_API_KEY")
        try:
            with self.assertRaises(TtsError):
                await tts_gemini.GeminiTts().open("hi-IN")
        finally:
            os.environ["GEMINI_API_KEY"] = "unit-test-only"


class Voices(unittest.TestCase):
    def tearDown(self):
        os.environ["VOICE_TTS_PROVIDER"] = "sarvam"

    def test_gemini_list_and_default(self):
        os.environ["VOICE_TTS_PROVIDER"] = "gemini"
        ids = [v["id"] for v in config.voices()]
        self.assertIn("kore", ids)
        self.assertEqual(config.pick_voice("priya")["id"], "kore")   # a saved Sarvam voice falls back
        self.assertEqual(config.pick_voice("charon")["gender"], "male")
        self.assertTrue(config.tts_configured())
        self.assertFalse(config.voice_on_sarvam())

    def test_sarvam_unchanged(self):
        os.environ["VOICE_TTS_PROVIDER"] = "sarvam"
        self.assertIn("shubh", [v["id"] for v in config.voices()])
        self.assertTrue(config.voice_on_sarvam())


class Stt(unittest.IsolatedAsyncioTestCase):
    async def test_request_and_text(self):
        def handler(req, body):
            return httpx.Response(200, json={"output_text": ' "kal ki sale kitni thi"\n'})
        with Mock(handler) as m:
            t = await gemini_stt.transcribe(b"x" * 2000, "audio/mp4", ["LFL", "Patna"])
        self.assertEqual(t, "kal ki sale kitni thi")
        req, body = m.requests[0]
        self.assertEqual(req.headers["api-revision"], gemini_stt.DEFAULT_REVISION)
        audio = body["input"][0]
        self.assertEqual(audio["mime_type"], "audio/m4a")   # iPhone's mp4 is sent as m4a
        self.assertEqual(base64.b64decode(audio["data"]), b"x" * 2000)
        self.assertIn("LFL, Patna", body["input"][1]["text"])

    async def test_empty_answer_asked_again_and_no_speech_marker(self):
        answers = [{"output_text": ""}, {"output_text": "[no speech]"}]
        with Mock(lambda r, b: httpx.Response(200, json=answers.pop(0))) as m:
            self.assertEqual(await gemini_stt.transcribe(b"x" * 2000, "audio/webm", []), "")
        self.assertEqual(len(m.requests), 2)

    def test_text_from_steps(self):
        r = {"steps": [{"type": "user_input", "content": [{"type": "text", "text": "prompt"}]},
                       {"type": "thought", "content": [{"type": "text", "text": "hmm"}]},
                       {"type": "model_output", "content": [{"type": "text", "text": "Patna ka margin"}]}]}
        self.assertEqual(gemini_stt.text_of(r), "Patna ka margin")

    async def test_error(self):
        with Mock(lambda r, b: httpx.Response(429, json={"error": {"message": "slow down"}})):
            with self.assertRaises(gemini_stt.GeminiSttError) as e:
                await gemini_stt.transcribe(b"x" * 2000, "audio/webm", [])
        self.assertEqual(e.exception.status, 429)


class AskEngines(unittest.TestCase):
    def setUp(self):
        self.old = {k: os.environ.get(k) for k in ("SARVAM_API_KEY", "ASK_STT_PROVIDER", "GEMINI_API_KEY")}
        os.environ["SARVAM_API_KEY"] = "unit-test-only"
        os.environ["GEMINI_API_KEY"] = "unit-test-only"
        os.environ.pop("ASK_STT_PROVIDER", None)
        credit.clear()

    def tearDown(self):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        credit.clear()

    def test_order(self):
        self.assertEqual(ask_stt.engines(), ["sarvam", "gemini"])
        os.environ["ASK_STT_PROVIDER"] = "gemini"
        self.assertEqual(ask_stt.engines(), ["gemini", "sarvam"])

    def test_sarvam_out_of_credit_uses_gemini(self):
        credit.mark_out("test")
        self.assertEqual(ask_stt.engines(), ["gemini"])

    def test_neither(self):
        os.environ.pop("GEMINI_API_KEY")
        credit.mark_out("test")
        self.assertEqual(ask_stt.engines(), [])


if __name__ == "__main__":
    unittest.main()
