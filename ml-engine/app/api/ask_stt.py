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
import json
import logging
import os
import time
from logging.handlers import RotatingFileHandler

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
    ok = {"sarvam": configured() and not credit.is_out(), "gemini": gemini_stt.configured()}
    return [e for e in order if ok[e]]


def engine_name(e: str) -> str:
    return f"gemini {gemini_stt.model()}" if e == "gemini" else ENGINE_NAMES[e]


def _client():
    from sarvamai import SarvamAI
    return SarvamAI(api_subscription_key=os.environ["SARVAM_API_KEY"], timeout=30)


def _err(status: int, msg: str):
    return JSONResponse({"error": msg}, status_code=status)


@router.get("/status")
async def status(user: dict = Depends(view)):
    # Sarvam out of credit (voice/credit.py): the screens use the phone's own recogniser until it is back.
    es = engines()
    out = not es and configured() and credit.is_out()
    return {"configured": bool(es), "engine": engine_name(es[0]) if es else None,
            "maxSeconds": 28, **({"down": "credit", "message": credit.MESSAGE} if out else {})}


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
