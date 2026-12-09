"""Gemini ears for Voice Call (stt_gemini.GeminiStt) - 09-Dec-2026."""
import asyncio
import math
import os
import struct
import unittest
from unittest import mock

os.environ.setdefault("JWT_SECRET", "unit-test-only")

from app.api.voice import credit, gemini_stt, stt_base, stt_gemini  # noqa: E402


def tone(ms, amp=0.3):
    n = 16 * ms
    return b"".join(struct.pack("<h", int(amp * 32767 * math.sin(2 * math.pi * 220 * i / 16000))) for i in range(n))


def quiet(ms):
    return b"\x00\x00" * 16 * ms


class Ears(unittest.IsolatedAsyncioTestCase):
    async def run_audio(self, chunks, reply="kal ki sale kitni thi"):
        got = []

        async def on(ev):
            got.append(ev)

        calls = []

        async def fake(data, ctype, terms):
            calls.append((data[:4], ctype))
            return reply

        with mock.patch.object(gemini_stt, "configured", return_value=True), \
                mock.patch.object(gemini_stt, "transcribe", side_effect=fake):
            s = stt_gemini.GeminiStt()
            await s.start("hi-IN", on)
            for c in chunks:
                for i in range(0, len(c), 1280):
                    await s.send(c[i:i + 1280])
            await asyncio.sleep(0.05)
            await s.close()
        return got, calls

    async def test_one_turn(self):
        got, calls = await self.run_audio([quiet(500), tone(900), quiet(900)])
        kinds = [e.kind for e in got]
        self.assertEqual(kinds, ["speech_start", "speech_end", "final"])
        self.assertEqual(got[-1].text, "kal ki sale kitni thi")
        self.assertEqual(calls, [(b"RIFF", "audio/wav")])

    async def test_two_turns_in_order(self):
        got, calls = await self.run_audio([tone(700), quiet(800), tone(700), quiet(800)])
        self.assertEqual([e.utt for e in got if e.kind == "final"], [1, 2])
        self.assertEqual(len(calls), 2)

    async def test_knock_not_sent(self):
        got, calls = await self.run_audio([quiet(300), tone(160), quiet(900)])
        self.assertEqual(calls, [])
        self.assertEqual([e.text for e in got if e.kind == "final"], [""])

    async def test_silence_nothing(self):
        got, calls = await self.run_audio([quiet(3000)])
        self.assertEqual((got, calls), ([], []))

    async def test_bad_key_is_fatal(self):
        got = []

        async def on(ev):
            got.append(ev)

        async def bad(*a):
            raise gemini_stt.GeminiSttError("The Gemini key was refused - check GEMINI_API_KEY.", 403)

        with mock.patch.object(gemini_stt, "configured", return_value=True), \
                mock.patch.object(gemini_stt, "transcribe", side_effect=bad):
            s = stt_gemini.GeminiStt()
            await s.start("hi-IN", on)
            await s.send(tone(700) + quiet(900))
            await asyncio.sleep(0.05)
            await s.close()
        err = [e for e in got if e.kind == "error"]
        self.assertTrue(err and err[0].fatal)
        self.assertFalse(credit.looks_out(err[0].text))   # not mistaken for Sarvam's credit


class Factory(unittest.TestCase):
    def test_choice(self):
        env = {"VOICE_STT_PROVIDER": "sarvam", "VOICE_GEMINI_EARS": "1", "GEMINI_API_KEY": "x"}
        with mock.patch.dict(os.environ, env):
            with mock.patch.object(credit, "is_out", return_value=False):
                self.assertEqual(stt_base.make_stt().name, "sarvam")
            with mock.patch.object(credit, "is_out", return_value=True):
                self.assertEqual(stt_base.make_stt().name, "gemini")
                with mock.patch.dict(os.environ, {"VOICE_GEMINI_EARS": "0"}):
                    self.assertEqual(stt_base.make_stt().name, "sarvam")
        with mock.patch.dict(os.environ, {"VOICE_STT_PROVIDER": "gemini"}):
            self.assertEqual(stt_base.make_stt().name, "gemini")


if __name__ == "__main__":
    unittest.main()
