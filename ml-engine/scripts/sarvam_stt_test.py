"""First Sarvam speech-to-text call (04-Dec-2026): python scripts/sarvam_stt_test.py <audio file>.

Reads SARVAM_API_KEY from ml-engine/.env. saaras:v4 with mode="translit" returns Roman script, so Hinglish
comes back as "kal ki sale" - the form the Ask screen shows. Sync API: 30 s of audio at most.
"""
import os
import sys
from pathlib import Path

from dotenv import load_dotenv
from sarvamai import SarvamAI

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

audio = sys.argv[1] if len(sys.argv) > 1 else "audio.wav"
client = SarvamAI(api_subscription_key=os.environ["SARVAM_API_KEY"])
with open(audio, "rb") as f:
    r = client.speech_to_text.transcribe(file=f, model="saaras:v4", mode="translit")
print("transcript:", r.transcript)
print("language  :", r.language_code, r.language_probability)
print("request_id:", r.request_id)
