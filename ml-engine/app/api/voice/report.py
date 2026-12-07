"""Voice Call usage and cost report, from logs/voice.log (and its rotated copies).

    venv\\Scripts\\python -m app.api.voice.report             (last 7 days)
    venv\\Scripts\\python -m app.api.voice.report --days 30
    venv\\Scripts\\python -m app.api.voice.report --user someone

Calls, minutes, turns, how calls ended, speed (time from the caller's final transcript to the first audio
of the answer or filler; add VOICE_ENDPOINT_MS for "from the end of speech"), errors, and cost: the model's
in USD from token counts, Sarvam's in rupees when its rates are set (see metrics.cost). The log holds no
words or audio, so neither does this report.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
from collections import Counter
from datetime import datetime, timedelta

from . import config, metrics


def _log_files() -> list[str]:
    d = os.getenv("VOICE_LOG_DIR") or os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))), "logs")
    return sorted(glob.glob(os.path.join(d, "voice.log*")), reverse=True)   # oldest rotation first


def read_events(since: datetime, user: str | None = None) -> list[dict]:
    out = []
    for f in _log_files():
        with open(f, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    when = datetime.strptime(line[:19], "%Y-%m-%d %H:%M:%S")
                    ev = json.loads(line[24:])
                except (ValueError, IndexError):
                    continue
                if when >= since:
                    ev["_at"] = when
                    out.append(ev)
    if user:
        calls = {e["call"] for e in out if e.get("ev") == "call_start" and e.get("user") == user}
        out = [e for e in out if e.get("call") in calls]
    return out


def _pct(vals: list, p: float):
    vals = sorted(v for v in vals if isinstance(v, (int, float)))
    if not vals:
        return None
    return vals[min(len(vals) - 1, int(round(p / 100 * (len(vals) - 1))))]


def summarize(events: list[dict]) -> dict:
    ends = [e for e in events if e.get("ev") == "call_end" and e.get("user") != "unit"]
    calls = {e["call"] for e in ends}
    replies = [e for e in events if e.get("ev") == "reply" and e.get("call") in calls]
    turns = [e for e in events if e.get("ev") == "turn" and e.get("call") in calls]
    tot = lambda k: sum(e.get(k) or 0 for e in ends)  # noqa: E731
    stt_s, tts_chars = tot("stt_audio_s"), tot("tts_chars")
    c = metrics.cost(stt_s, tot("tokens_in"), tot("tokens_out"), tot("cache_read"), tot("cache_write"), tts_chars)
    ok = [r for r in replies if r.get("outcome") == "ok"]
    return {
        "calls": len(ends),
        "callers": len({e.get("user") for e in ends}),
        "minutes": round(tot("seconds") / 60, 1),
        "turns": tot("turns"),
        "ended": dict(Counter(e.get("reason") for e in ends)),
        "answers": dict(Counter((r.get("outcome") or "").split(":")[0] for r in replies)),
        "with_data_pct": round(100 * sum(1 for r in ok if r.get("tools")) / len(ok)) if ok else None,
        "stt_final_ms_p50": _pct([t.get("stt_final_ms") for t in turns], 50),
        "first_audio_ms_p50": _pct([r.get("tts_first_ms") for r in ok], 50),
        "first_audio_ms_p90": _pct([r.get("tts_first_ms") for r in ok], 90),
        "endpoint_ms": config.endpoint_ms(),
        "errors": dict(Counter(e.get("ev") for e in events
                               if e.get("ev") in ("stt_error", "tts_error", "stt_reconnect", "refused", "closed"))),
        "tokens": {"in": tot("tokens_in"), "out": tot("tokens_out"), "cache_read": tot("cache_read"),
                   "cache_write": tot("cache_write")},
        "stt_minutes": round(stt_s / 60, 1),
        "tts_chars": tts_chars,
        **c,
        "llm_usd_per_call": round(c["llm_usd"] / len(ends), 4) if ends else None,
        "llm_usd_per_minute": round(c["llm_usd"] / (tot("seconds") / 60), 4) if tot("seconds") else None,
    }


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description="Voice Call usage and cost, from logs/voice.log")
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--user")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    s = summarize(read_events(datetime.now() - timedelta(days=a.days), a.user))
    if a.json:
        print(json.dumps(s, indent=2, default=str))
        return
    print(f"Voice calls, last {a.days} day(s){' for ' + a.user if a.user else ''}")
    print(f"  calls {s['calls']} by {s['callers']} people, {s['minutes']} min, {s['turns']} questions")
    print(f"  ended: {s['ended']}")
    print(f"  answers: {s['answers']}  (needed data: {s['with_data_pct']}%)")
    print(f"  speed: transcript {s['stt_final_ms_p50']} ms after the end of speech (+{s['endpoint_ms']} ms silence); "
          f"first audio p50 {s['first_audio_ms_p50']} ms, p90 {s['first_audio_ms_p90']} ms after the transcript")
    print(f"  problems: {s['errors'] or 'none'}")
    print(f"  usage: {s['stt_minutes']} min speech-to-text, {s['tts_chars']} characters spoken, tokens {s['tokens']}")
    print(f"  cost: model ${s['llm_usd']} (${s['llm_usd_per_call']} per call, ${s['llm_usd_per_minute']} per minute)"
          f"; Sarvam speech-to-text Rs {s['stt_inr'] if s['stt_inr'] is not None else '? (VOICE_COST_STT_PER_MIN)'}"
          f", voice Rs {s['tts_inr'] if s['tts_inr'] is not None else '? (VOICE_COST_TTS_PER_KCHAR)'}"
          f"{'; total Rs ' + str(s['cost_inr']) if s['cost_inr'] is not None else ''}")


if __name__ == "__main__":
    main()
