"""Google Gemini writes down one recorded Ask question (09-Dec-2026) - the Ask mic's second engine after Sarvam.

Not a live stream: the phone records the question, ask_stt.py posts the clip here in one request
(Interactions API, docs checked 09-Dec-2026, aistudio.google.com/docs/audio):
    POST https://generativelanguage.googleapis.com/v1beta/interactions   x-goog-api-key, Api-Revision
    {"model": ..., "input": [{"type": "text", "text": <prompt>},
                             {"type": "audio", "data": <base64>, "mime_type": "audio/webm"}]}
    -> the text in output_text (or in the model_output step's text content).
Accepted types include audio/webm, audio/ogg, audio/aac, audio/m4a (an iPhone's audio/mp4 is sent as m4a);
20 MB a request. Cost: audio in at 32 tokens a second - a 10 s question is ~320 tokens.

Settings: GEMINI_API_KEY; GEMINI_STT_MODEL (default gemini-3.5-flash-lite); GEMINI_API_REVISION.
"""
from __future__ import annotations

import base64
import json
import logging
import os

from .tts_gemini import URL, client, key, why

log = logging.getLogger(__name__)
DEFAULT_MODEL = "gemini-3.5-flash-lite"
DEFAULT_REVISION = "2026-05-20"
_MIME = {"audio/mp4": "audio/m4a", "audio/x-m4a": "audio/m4a", "video/mp4": "audio/m4a", "audio/mpeg": "audio/mp3",
         "video/webm": "audio/webm", "audio/x-wav": "audio/wav", "audio/wave": "audio/wav"}

# Measured 09-Dec-2026 (gemini-3.5-flash-lite): "reply with an empty line" when silent made it answer with NOTHING
# for 1 in 3 real questions; a marker instead: 16 of 16 written down. Audio before the text: ~0.4 s faster.
NO_SPEECH = "[no speech]"
PROMPT = """Transcribe the audio clip: a spoken question from a manager of an Indian fashion retail chain (V2 stores).
Write exactly the words spoken, in Roman (Latin) letters - Hindi the way people type Hinglish on a phone
("kal ki sale kitni thi"), English words in English, numbers as digits. Terms that may occur: {terms}.
Output only the transcript. If the clip has no speech at all, output exactly: [no speech]"""


class GeminiSttError(Exception):
    def __init__(self, msg: str, status: int | None = None):
        super().__init__(msg)
        self.status = status


def configured() -> bool:
    return bool(key())


def model() -> str:
    return (os.getenv("GEMINI_STT_MODEL") or DEFAULT_MODEL).strip()


def text_of(resp: dict) -> str:
    """output_text, else the text parts of the model's output steps."""
    t = resp.get("output_text") if isinstance(resp, dict) else None
    if isinstance(t, str):
        return t
    out: list[str] = []
    for step in (resp.get("steps") or resp.get("outputs") or []) if isinstance(resp, dict) else []:
        if not isinstance(step, dict) or step.get("type") in ("user_input", "thought"):
            continue
        content = step.get("content")
        if isinstance(content, dict):
            content = [content]
        if step.get("type") == "text" and isinstance(step.get("text"), str):
            out.append(step["text"])
        for c in content or []:
            if isinstance(c, dict) and c.get("type") == "text" and isinstance(c.get("text"), str):
                out.append(c["text"])
    return "".join(out)


def clean(t: str) -> str:
    t = " ".join((t or "").split())
    if t.lower().strip(" .") == NO_SPEECH or t.lower() == NO_SPEECH.strip("[]"):
        return ""
    if len(t) >= 2 and t[0] == t[-1] and t[0] in "\"'":
        t = t[1:-1].strip()
    return t


async def transcribe(data: bytes, ctype: str, terms: list[str]) -> str:
    if not key():
        raise GeminiSttError("GEMINI_API_KEY is not set on this server.")
    mime = _MIME.get(ctype, ctype or "audio/webm")
    body = {"model": model(), "input": [
        {"type": "audio", "data": base64.b64encode(data).decode("ascii"), "mime_type": mime},
        {"type": "text", "text": PROMPT.format(terms=", ".join(terms))},
    ]}
    headers = {"x-goog-api-key": key(), "Content-Type": "application/json",
               "Api-Revision": (os.getenv("GEMINI_API_REVISION") or DEFAULT_REVISION).strip()}
    for attempt in (0, 1):
        r = await client().post(URL, headers=headers, json=body, timeout=30.0)
        if r.status_code != 200:
            log.warning("gemini stt %s: %s", r.status_code, r.text[:300])
            raise GeminiSttError(why(r.status_code, r.text).replace("voice refused the text", "speech-to-text refused the clip"),
                                 r.status_code)
        try:
            raw = text_of(r.json())
        except (ValueError, json.JSONDecodeError) as e:
            raise GeminiSttError("Gemini sent back something that is not JSON.") from e
        if raw.strip() or attempt:
            return clean(raw)
        # No output at all (not even the no-speech marker): the model skipped it - ask once more.
        log.info("gemini stt: empty answer - asking once more")
    return ""
