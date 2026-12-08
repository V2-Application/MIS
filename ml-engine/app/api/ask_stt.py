"""Ask voice -> text with Sarvam AI (04-Dec-2026). Mounted at /api/saleplan/ceo/chat/stt.

The phone records the question (MediaRecorder: webm/opus on Android, mp4/aac on iPhone) and posts it here;
Sarvam saaras:v4 writes it down. mode="translit" returns Roman script, so Hinglish arrives as
"kal ki sale" - the form the Ask screen shows and ceo_chat.py reads (via: 'voice' = read it by sound).
Before this the browser's own recogniser was used (Apple on iPhone, Google on Android): free, but it heard
store codes and Hinglish badly and behaved differently on every phone. That recogniser stays as the
fallback when SARVAM_API_KEY is missing or a call fails.

Setup: SARVAM_API_KEY in ml-engine/.env. Sync API limit: 30 s of audio (the page stops at 28 s).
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
from .voice import credit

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


def _client():
    from sarvamai import SarvamAI
    return SarvamAI(api_subscription_key=os.environ["SARVAM_API_KEY"], timeout=30)


def _err(status: int, msg: str):
    return JSONResponse({"error": msg}, status_code=status)


@router.get("/status")
async def status(user: dict = Depends(view)):
    # Sarvam out of credit (voice/credit.py): the screens use the phone's own recogniser until it is back.
    out = configured() and credit.is_out()
    return {"configured": configured() and not out, "engine": "sarvam saaras:v4" if configured() and not out else None,
            "maxSeconds": 28, **({"down": "credit", "message": credit.MESSAGE} if out else {})}


@router.post("")
async def transcribe(request: Request, user: dict = Depends(run)):
    if not configured():
        return _err(503, "Sarvam speech-to-text is not set up on this server (SARVAM_API_KEY).")
    if credit.is_out():   # known to be out of credit: the screen switches to the phone's recogniser
        return JSONResponse({"error": credit.MESSAGE, "code": "credit"}, status_code=402)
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
    try:
        r = await asyncio.to_thread(call)
    except Exception as e:  # noqa: BLE001
        code = getattr(e, "status_code", None)
        log.warning("sarvam stt failed (%s): %s", code, str(e)[:300])
        _rec_log.info("FAIL user=%s bytes=%d type=%s lang=%s diag=%s err=%s ua=%s", who, len(data), ctype, lang,
                      json.dumps(diag), f"{code} {str(e)[:150]}", ua)
        if credit.looks_out(e) or code == 402:
            credit.mark_out(str(e))
            return JSONResponse({"error": credit.MESSAGE, "code": "credit"}, status_code=402)
        if code == 403:
            return _err(502, "The Sarvam key was refused - check SARVAM_API_KEY.")
        if code == 429:
            return _err(429, "Too many voice questions at once - wait a moment and try again.")
        return _err(502, f"The speech service did not answer ({code or type(e).__name__}). Try again or type the question.")
    text = (r.transcript or "").strip()
    _rec_log.info("OK user=%s bytes=%d type=%s lang=%s->%s ms=%d diag=%s text=%r ua=%s", who, len(data), ctype, lang,
                  r.language_code, int((time.time() - t0) * 1000), json.dumps(diag), text[:200], ua)
    return {"text": text, "language": r.language_code}
