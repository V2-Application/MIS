"""Ask voice -> text with Sarvam AI (04-Dec-2026). Mounted at /api/saleplan/ceo/chat/stt.

The phone records the question (MediaRecorder: webm/opus on Android, mp4/aac on iPhone) and posts it here;
Sarvam saaras:v4 writes it down. mode="translit" returns Roman script, so Hinglish arrives as
"kal ki sale" - the form the Ask screen shows and ceo_chat.py reads (via: 'voice' = read it by sound).
Before this the browser's own recogniser was used (Apple on iPhone, Google on Android): free, but it heard
store codes and Hinglish badly and behaved differently on every phone. That recogniser stays as the
fallback when SARVAM_API_KEY is missing or a call fails.

Setup: SARVAM_API_KEY in ml-engine/.env. Sync API limit: 30 s of audio (the page stops at 28 s).

09-Dec-2026: Google Gemini is the second engine (voice/gemini_stt.py, GEMINI_API_KEY). ASK_STT_PROVIDER picks
the first one tried (sarvam, the default, or gemini); the other is used when the first is out of credit, not
set up or fails on this recording. Only with neither does the page fall back to the phone's recogniser.
"""
import asyncio
import io
import json
import logging
import os
import time
import wave
from logging.handlers import RotatingFileHandler
from pathlib import Path

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .security import require_permission
from .voice import credit, gemini_stt

log = logging.getLogger(__name__)
# One line per recording (who, phone, length, size, level, what came back) - to compare iPhone with Android.
_rec_log = logging.getLogger("ask_stt.recordings")
if not _rec_log.handlers:
    try:
        _dir = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "logs")
        os.makedirs(_dir, exist_ok=True)
        _h = RotatingFileHandler(os.path.join(_dir, "ask_stt.log"), maxBytes=2_000_000, backupCount=2, encoding="utf-8")
        _h.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        _rec_log.addHandler(_h)
        _rec_log.setLevel(logging.INFO)
        _rec_log.propagate = False
    except OSError:
        pass
router = APIRouter()
view = require_permission("sfwg_mis_ceo:view")
run = require_permission("sfwg_mis_ceo:run")

MAX_BYTES = 6 * 1024 * 1024   # 30 s of phone audio is well under 1 MB
LANGS = {"hi-IN", "en-IN"}
# Words the recogniser should expect (Sarvam allows 50): MIS short forms and the places the stores are in.
KEYTERMS = [
    "LYSP", "LFL", "MTD", "YTD", "LTL", "GM", "ATV", "ASP", "UPT", "sale", "margin", "plan", "store", "stores",
    "zone", "region", "area", "division", "sub division", "major category", "article", "stock", "inventory",
    "footfall", "conversion", "yesterday", "last year", "same period", "month to date", "lakh", "crore",
    "Bihar", "Jharkhand", "Uttar Pradesh", "West Bengal", "Odisha", "Assam", "Madhya Pradesh", "Delhi",
    "Patna", "Ranchi", "Lucknow", "Kolkata", "Bhubaneswar", "Guwahati", "V2", "kids", "men", "ladies",
]


def configured() -> bool:
    return bool(os.getenv("SARVAM_API_KEY"))


ENGINE_NAMES = {"sarvam": "sarvam saaras:v4", "gemini": "gemini"}


def engines() -> list[str]:
    """The engines to try for one recording, in order (Sarvam left out while it is out of credit)."""
    first = (os.getenv("ASK_STT_PROVIDER") or "sarvam").strip().lower()
    order = ["gemini", "sarvam"] if first == "gemini" else ["sarvam", "gemini"]
    ok = {"sarvam": configured() and not credit.is_out() and not sarvam_key_refused(), "gemini": gemini_stt.configured()}
    return [e for e in order if ok[e]]


# ---- Sarvam key check (10-Dec-2026): shown on the Ask screen when it loads -------------------------------------
# The page asks /status?check=1; one real 1-second request (silence) tells whether the key the server is USING
# works, is refused, or is out of credit. The result is kept PROBE_TTL_S, so many page loads cost one request.
# ml-engine reads .env only at start: when the key in the file differs from the running one, the file's key is
# checked too and "restart" says a restart is needed to use it.
PROBE_TTL_S = 600
_ENV_FILE = Path(__file__).resolve().parents[2] / ".env"
_probe: dict = {"at": 0.0, "res": None}
_probe_lock = asyncio.Lock()


def _silence_wav() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\x00\x00" * 16000)
    return buf.getvalue()


def _file_key() -> str:
    try:
        from dotenv import dotenv_values
        return (dotenv_values(_ENV_FILE).get("SARVAM_API_KEY") or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _try_key(key: str) -> str:
    """ok | bad_key | credit | busy | error - one tiny transcription with this key."""
    from sarvamai import SarvamAI
    try:
        SarvamAI(api_subscription_key=key, timeout=15).speech_to_text.transcribe(
            file=("probe.wav", _silence_wav(), "audio/wav"), model="saaras:v4", mode="translit")
        return "ok"
    except Exception as e:  # noqa: BLE001
        code = getattr(e, "status_code", None)
        text = f"{e} {getattr(e, 'body', '')}"
        if code == 402 or credit.looks_out(text):
            return "credit"
        if code in (401, 403) or "invalid_api_key" in text:
            return "bad_key"
        if code == 429:
            return "busy"
        log.warning("sarvam key check failed (%s): %s", code, str(e)[:200])
        return "error"


def sarvam_key_refused() -> bool:
    r = _probe["res"]
    return bool(r and r["state"] == "bad_key" and time.monotonic() - _probe["at"] < PROBE_TTL_S)


async def sarvam_check(force: bool = False) -> dict:
    async with _probe_lock:
        if not force and _probe["res"] and time.monotonic() - _probe["at"] < PROBE_TTL_S:
            return _probe["res"]
        running, in_file = (os.getenv("SARVAM_API_KEY") or "").strip(), _file_key()
        state = await asyncio.to_thread(_try_key, running) if running else "missing"
        res = {"state": state, "restart": bool(in_file and in_file != running), "checkedAt": int(time.time())}
        if res["restart"]:   # a new key was saved in .env but this server still uses the old one
            res["fileState"] = await asyncio.to_thread(_try_key, in_file)
        if state == "credit":
            credit.mark_out("key check")
        elif state == "ok" and credit.is_out():
            credit.clear()   # recharged: use Sarvam again now, not after the retry window
        _probe.update(at=time.monotonic(), res=res)
        log.info("sarvam key check: %s", res)
        return res


def engine_name(e: str) -> str:
    return f"gemini {gemini_stt.model()}" if e == "gemini" else ENGINE_NAMES[e]


def _client():
    from sarvamai import SarvamAI
    return SarvamAI(api_subscription_key=os.environ["SARVAM_API_KEY"], timeout=30)


def _err(status: int, msg: str):
    return JSONResponse({"error": msg}, status_code=status)


@router.get("/status")
async def status(check: bool = False, user: dict = Depends(view)):
    # Sarvam out of credit (voice/credit.py): the screens use the phone's own recogniser until it is back.
    # check=1 (page load): also say whether the Sarvam key works - see sarvam_check().
    sarvam = await sarvam_check() if check else None
    es = engines()
    out = not es and configured() and credit.is_out()
    return {"configured": bool(es), "engine": engine_name(es[0]) if es else None,
            "maxSeconds": 28, **({"down": "credit", "message": credit.MESSAGE} if out else {}),
            **({"sarvam": sarvam, "gemini": gemini_stt.configured()} if sarvam else {})}


@router.post("")
async def transcribe(request: Request, user: dict = Depends(run)):
    if not engines():
        if configured() and credit.is_out():   # known to be out of credit: the screen switches to the phone's recogniser
            return JSONResponse({"error": credit.MESSAGE, "code": "credit"}, status_code=402)
        return _err(503, "Speech-to-text is not set up on this server (SARVAM_API_KEY or GEMINI_API_KEY).")
    from starlette.datastructures import UploadFile
    try:
        form = await request.form()
    except Exception:  # noqa: BLE001
        return _err(400, "Send the recording as multipart form data (field: audio).")
    f = form.get("audio")
    if not isinstance(f, UploadFile):
        return _err(400, "No recording received.")
    data = await f.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        return _err(413, "The recording is too long - keep a question under 30 seconds.")
    if len(data) < 1000:
        return _err(400, "The recording is empty - hold the mic and speak.")
    lang = str(form.get("lang") or "")
    name = f.filename or "question.webm"
    ctype = (f.content_type or "audio/webm").split(";")[0]

    def call():
        kw = {"file": (name, data, ctype), "model": "saaras:v4", "mode": "translit", "keyterms": KEYTERMS}
        if lang in LANGS:
            kw["language_code"] = lang
        return _client().speech_to_text.transcribe(**kw)

    try:
        diag = json.loads(str(form.get("diag") or "{}"))
    except ValueError:
        diag = {}
    who = user.get("username") if isinstance(user, dict) else None
    ua = (request.headers.get("user-agent") or "")[:120]
    t0 = time.time()
    resp = None
    for i, eng in enumerate(engines()):
        last = i == len(engines()) - 1
        resp = await (_sarvam(call) if eng == "sarvam" else _gemini(data, ctype, lang))
        if isinstance(resp, dict):
            _rec_log.info("OK user=%s engine=%s bytes=%d type=%s lang=%s->%s ms=%d diag=%s text=%r ua=%s", who, eng, len(data),
                          ctype, lang, resp.get("language"), int((time.time() - t0) * 1000), json.dumps(diag),
                          resp["text"][:200], ua)
            return resp
        _rec_log.info("FAIL user=%s engine=%s bytes=%d type=%s lang=%s diag=%s err=%s ua=%s", who, eng, len(data), ctype,
                      lang, json.dumps(diag), resp.body.decode("utf-8", "replace")[:160], ua)
        if not last:
            log.info("ask stt: %s failed - trying the next engine", eng)
    return resp


async def _sarvam(call):
    """Sarvam's answer as {text, language}, or the error response for the page."""
    try:
        r = await asyncio.to_thread(call)
    except Exception as e:  # noqa: BLE001
        code = getattr(e, "status_code", None)
        log.warning("sarvam stt failed (%s): %s", code, str(e)[:300])
        if credit.looks_out(e) or code == 402:
            credit.mark_out(str(e))
            return JSONResponse({"error": credit.MESSAGE, "code": "credit"}, status_code=402)
        if code == 403:
            return _err(502, "The Sarvam key was refused - check SARVAM_API_KEY.")
        if code == 429:
            return _err(429, "Too many voice questions at once - wait a moment and try again.")
        return _err(502, f"The speech service did not answer ({code or type(e).__name__}). Try again or type the question.")
    return {"text": (r.transcript or "").strip(), "language": r.language_code}


async def _gemini(data: bytes, ctype: str, lang: str):
    try:
        text = await gemini_stt.transcribe(data, ctype, KEYTERMS)
    except gemini_stt.GeminiSttError as e:
        if e.status == 429:
            return _err(429, "Too many voice questions at once - wait a moment and try again.")
        return _err(502, str(e))
    except Exception as e:  # noqa: BLE001 - network
        log.warning("gemini stt failed: %s", e)
        return _err(502, f"The speech service did not answer ({type(e).__name__}). Try again or type the question.")
    return {"text": text, "language": lang if lang in LANGS else None}
