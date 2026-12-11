"""One spoken answer: Claude, streamed, with the same data tools, data access and conversation as the
text Ask (ceo_chat.py) - only the model, effort and the voice rules differ.

- Model: VOICE_MODEL (default claude-sonnet-5-5), effort VOICE_EFFORT (default low): a phone call needs the
  first words fast. Text chat keeps CC_CHAT_MODEL. Server-side fallbacks as in ceo_chat (a safety-classifier
  decline is retried on the fallback model instead of failing the turn).
- System prompt: the chat's SYSTEM (what the data is and the rules for using it) plus VOICE_STYLE, which
  replaces its formatting guidance for speech. Prompt caching as in ceo_chat (top-level cache_control).
- Tools: ceo_chat.DATA_TOOLS only (no Excel export / template fill on a call), run by ceo_chat.run_data_tool -
  the same read-only engine reads and guarded SQL, so a voice user can read exactly what a text user can.
- History: the call shares the chat's conversation (conv_id) and appends to it, never edits it.
  A cancelled answer (barge-in) leaves no assistant message behind; what was already said is noted in
  the next user turn instead ("[Interrupted ...]").
"""
from __future__ import annotations

import asyncio
import logging
import os
import time

from .. import ceo_chat as cc
from ..jscompat import get

log = logging.getLogger(__name__)
MAX_ROUNDS = 5

VOICE_STYLE = """[Live voice call - these rules replace every formatting and length instruction above]
You are talking with the user on a live phone-style call. Everything you write is turned into speech and played
to them; they see it only as a caption. So:
- The first sentence is the answer itself, under 25 words. The whole reply stays under 60 words - this is a hard
  limit, also for "why", ranking and breakdown questions: give only the top one or two contributors and offer the
  rest. Only when the caller says "more detail" / "aur batao" may you go longer. A greeting gets a one-line reply.
  Offer at most one follow-up. No tables, no store or article codes - say the store or city name.
- Plain sentences only. No markdown, lists, bullets, tables, headings, emoji, links or code. Write symbols as words:
  "percent", "rupees". No brackets or abbreviations a voice would stumble on.
- Reply in the user's language: Hinglish written in Roman script when they speak Hindi or Hinglish, English when
  they speak English. Never write Devanagari.
- Say numbers the way people say them in India, rounded for the ear: "12.4 lakh", "3.2 crore", "8 percent",
  "minus 5 percent". No more than two or three numbers in one reply.
- If the question is ambiguous (which store, which period, which measure), ask one short clarifying question
  instead of guessing.
- Keep the caller waiting as little as possible: at most three data calls, made together in one step where you can.
  Do not say that you are checking or fetching - the call already plays a short "one moment" line while data loads.
- When you fetched a breakdown, say the one or two points that matter; offer more if they want it.
- Answer only the latest question. Do not go back to correct or restate an earlier answer unless the caller asks.
- Never mention tools, SQL, tables, columns or other internals. No dashboards, files or exports on a call.
- If you cannot answer from the data, say so in one sentence and suggest what they could ask instead."""


def MODEL() -> str:
    return (os.getenv("VOICE_MODEL") or "claude-sonnet-5-5").strip()


def EFFORT() -> str:
    e = (os.getenv("VOICE_EFFORT") or "low").strip().lower()
    return e if e in ("low", "medium", "high") else "low"


def _system():
    # The breakpoint on the last system block caches tools + system for every call (prewarm() writes it);
    # the request's top-level cache_control caches the conversation as it grows.
    return [{"type": "text", "text": cc.SYSTEM}, {"type": "text", "text": VOICE_STYLE, "cache_control": {"type": "ephemeral"}}]


async def prewarm() -> dict:
    """Write the prompt cache when the call starts (max_tokens 0: prefill only, nothing generated), so the
    first answer does not pay a cold ~30k-token prefill (measured 07-Dec: ~12 s cold vs ~0.8 s to first word
    warm). Same model, tools, system and effort as answer(), or the entry would not be hit."""
    api = cc.client()
    if api is None:
        return {}
    r = await api.beta.messages.create(model=MODEL(), max_tokens=0, system=_system(), tools=cc.DATA_TOOLS,
                                       messages=[{"role": "user", "content": "warmup"}],
                                       output_config={"effort": EFFORT()}, betas=["server-side-fallback-2026-07-01"])
    u = getattr(r, "usage", None)
    return {"written": getattr(u, "cache_creation_input_tokens", 0) or 0, "read": getattr(u, "cache_read_input_tokens", 0) or 0,
            "input": getattr(u, "input_tokens", 0) or 0}


def voice_note(gender: str | None) -> str | None:
    """Hindi verbs follow the speaker's gender: the answer must match the voice the caller hears. Sent with
    each question (not in the system prompt), so both voices share one prompt cache and a switch mid-call
    applies from the next answer."""
    if gender == "female":
        return ("[Your voice on this call is a woman's. In Hinglish use feminine first-person forms: "
                "karti hoon, rahi hoon, sakti hoon, dekhti hoon.]")
    if gender == "male":
        return ("[Your voice on this call is a man's. In Hinglish use masculine first-person forms: "
                "karta hoon, raha hoon, sakta hoon, dekhta hoon.]")
    return None


async def answer(conv: dict, user_text: str, ctx: dict, *, on_text, on_tool_start=None, on_tools=None, on_visual=None,
                 usage: dict | None = None, marks: dict | None = None, gender: str | None = None) -> dict:
    """Stream one answer. on_text(delta) for every piece of spoken text; on_tool_start(round) the moment the
    model begins a data call (the caller plays a filler then, ~1 s before the call is complete);
    on_tools([names]) when the calls run; on_visual(visual) for a table / KPI block built from what a tool
    returned. Returns {stop, tools}. Cancelling the task stops the model mid-stream."""
    api = cc.client()
    if api is None:
        raise RuntimeError("The assistant is not configured on this server (CC_ANTHROPIC_API_KEY).")
    usage = usage if usage is not None else {}
    marks = marks if marks is not None else {}
    cc.repair_history(conv["messages"])
    note = voice_note(gender)
    cc.push_user(conv, [{"type": "text", "text": user_text}, {"type": "text", "text": cc.context_note(ctx)}]
                 + ([{"type": "text", "text": note}] if note else []))
    tools_used: list = []
    stop = None
    for rnd in range(MAX_ROUNDS + 1):
        async with api.beta.messages.stream(
            model=MODEL(),
            max_tokens=4000,
            system=_system(),
            tools=cc.DATA_TOOLS,
            messages=conv["messages"],
            output_config={"effort": EFFORT()},
            cache_control={"type": "ephemeral"},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        ) as stream:
            started = False
            async for ev in stream:
                if ev.type == "text" and ev.text:
                    marks.setdefault("llm_first", time.monotonic())
                    await on_text(ev.text)
                elif (ev.type == "content_block_start" and not started and on_tool_start
                      and getattr(getattr(ev, "content_block", None), "type", None) == "tool_use"):
                    started = True
                    marks.setdefault("tool_start", time.monotonic())
                    await on_tool_start(rnd)
            resp = await stream.get_final_message()
        for k, src in (("input", "input_tokens"), ("output", "output_tokens"), ("cacheRead", "cache_read_input_tokens"),
                       ("cacheWrite", "cache_creation_input_tokens")):
            usage[k] = usage.get(k, 0) + (getattr(resp.usage, src, 0) or 0)
        stop = resp.stop_reason
        content = [cc.block_dict(b) for b in (resp.content or [])]
        conv["messages"].append({"role": "assistant", "content": content})
        if stop == "refusal":
            await on_text(" Sorry, I can't help with that one. Ask me about sale, margin, stock or plans.")
            break
        calls = [b for b in content if get(b, "type") == "tool_use"]
        if stop != "tool_use" or not calls:
            break
        if rnd == MAX_ROUNDS:
            break   # its tool_use blocks are closed by repair_history
        names = [get(c, "name") for c in calls]
        tools_used.extend(names)
        if on_tools:
            await on_tools(names)

        async def run(call):
            name, inp, cid = get(call, "name"), get(call, "input"), get(call, "id")
            try:
                out = await cc.run_data_tool(name, inp, ctx)
                if on_visual:
                    vis = cc.visual_of(name, inp, out)
                    if vis:
                        await on_visual(vis)
                text = cc.js.dumps(out)
                if len(text) > 60000:
                    text = text[:60000] + "... (truncated)"
                return {"type": "tool_result", "tool_use_id": cid, "content": text}
            except Exception as e:  # noqa: BLE001
                return {"type": "tool_result", "tool_use_id": cid, "is_error": True, "content": cc._err_msg(e)}

        results = await asyncio.gather(*[run(c) for c in calls])
        conv["messages"].append({"role": "user", "content": list(results)})
    cc.repair_history(conv["messages"])
    return {"stop": stop, "tools": tools_used}


async def build_ctx(question: str, asof=None) -> dict:
    """The answer context a voice turn runs in: the Command Center defaults (no page, no filters), spoken.
    asof: the data date fetched once at call start (one Snowflake round trip less per turn)."""
    from ..jscompat import UNDEF
    ctx = {"asof": asof or await cc.latest_asof(None), "win": UNDEF, "cmp": UNDEF, "cohort": UNDEF, "filters": {},
           "page": None, "pagePath": None, "via": "voice"}
    try:
        ctx["voice_stores"] = await cc.voice_store_hint(question)
    except Exception:  # noqa: BLE001
        ctx["voice_stores"] = ""
    return ctx
