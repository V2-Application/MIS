# Ask Voice Call

A hands-free, phone-call style conversation with the Ask assistant, in the mobile app (`/m`) and the
desktop Ask panel. Started 07-Dec-2026, delivered in phases:

| Phase | What | Status |
|---|---|---|
| 1 | Call screen, mic capture (AudioWorklet, PCM16 16 kHz), playback queue, local barge-in | done |
| 2 | Voice gateway (WebSocket), ticket sign-in, streaming speech-to-text, live captions | done |
| 3 | Claude (streaming, same tools and data access as text chat) + text-to-speech | done |
| 4 | Fillers while a query runs, tables into the chat, transcript titled "Voice call · mm:ss" | done |
| 5 | Hardening, test checklist, cost report | done |

## Pieces

| Where | What |
|---|---|
| `frontend/src/components/voice/VoiceCallOverlay.jsx` | `VoiceCallButton` (header) and the full-screen call |
| `frontend/src/components/voice/useVoiceCall.js` | mic, socket, states, reconnect, timers |
| `frontend/src/components/voice/turnDetector.js` | local voice detection (barge-in) |
| `frontend/src/components/voice/audioPlayer.js` | gap-free playback queue, instant flush |
| `frontend/public/voice/pcm-capture-worklet.js` | mic to PCM16 16 kHz, 20 ms frames |
| `frontend/src/components/voice/callTranscript.js` | `useCallTranscript`: writes the call's turns into the page's chat thread |
| `ml-engine/app/api/voice/gateway.py` | `POST /ticket`, `WS /ws` at `/api/saleplan/ceo/voice` |
| `ml-engine/app/api/voice/stt_*.py` | `ISttProvider`: Sarvam (default), Deepgram |
| `ml-engine/app/api/voice/voice_llm.py` | one spoken answer: Claude streamed, the chat's data tools, voice rules, prompt-cache pre-warm |
| `ml-engine/app/api/voice/chunker.py` | model text to speakable sentences, cut as they complete |
| `ml-engine/app/api/voice/tts_*.py` | `ITtsProvider` + `TtsPool` (a connected stream kept ready): Sarvam bulbul:v3 (default), ElevenLabs |
| `ml-engine/app/api/voice/metrics.py` | `logs/voice.log`: timings, usage and cost, never words or audio |
| `ml-engine/app/api/voice/report.py` | `python -m app.api.voice.report [--days N] [--user U]`: calls, speed, problems, cost |
| `ml-engine/tests/test_voice_gateway.py` | sign-in, origin, message checks, flood check, turn flow, barge-in |

## Settings (`ml-engine/.env`)

| Setting | Default | Meaning |
|---|---|---|
| `VOICE_CALL_ENABLED` | `0` | `1` shows the call button and opens the gateway |
| `VOICE_MAX_CALL_MINUTES` | `15` | a call ends by itself after this (1-60) |
| `VOICE_IDLE_SECONDS` | `60` | no speech this long: "Are you still there?", then the call ends 15 s later |
| `VOICE_ENDPOINT_MS` | `600` | silence that ends the caller's turn |
| `VOICE_STABLE_END_MS` | `1400` | in noise: the turn also ends when the words heard have not changed this long (800-5000) |
| `VOICE_CALLS_PER_HOUR` | `20` | calls one user may start per hour |
| `VOICE_STT_PROVIDER` | `sarvam` | `sarvam` or `deepgram` |
| `SARVAM_API_KEY` | | already used by the Ask mic |
| `DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE` | | only with `VOICE_STT_PROVIDER=deepgram` |
| `VOICE_MAX_CALLS` | `10` | live calls on the server at once; more are refused with "too many calls" |
| `VOICE_ANSWER_TIMEOUT_S` | `45` | one spoken answer gives up after this and says sorry |
| `VOICE_LLM_USD_IN_PER_MTOK`, `_OUT_`, `_CACHE_READ_`, `_CACHE_WRITE_` | 2, 10, 0.10, 2.50 | the model's prices (Sonnet 5.5 list) for `llm_usd` |
| `VOICE_COST_STT_PER_MIN`, `VOICE_COST_TTS_PER_KCHAR`, `VOICE_USD_INR` | | Sarvam's rupee rates from your plan, and the dollar rate: with all three each call also carries `stt_inr`, `tts_inr`, `cost_inr` |

| `VOICE_MODEL` | `claude-sonnet-5-5` | the model for spoken answers (text chat keeps `CC_CHAT_MODEL`) |
| `VOICE_EFFORT` | `low` | `low`, `medium` or `high`: lower answers sooner |
| `CC_ANTHROPIC_API_KEY` | | already used by the text Ask |
| `VOICE_TTS_PROVIDER` | `sarvam` | `sarvam`, `gemini` or `elevenlabs` |
| `VOICE_TTS_SPEAKER` | `shubh` | Sarvam bulbul:v3 voice when the caller has not picked one |
| `VOICE_TTS_VOICES` | `shubh:m:Shubh,aditya:m:Aditya,rahul:m:Rahul,priya:f:Priya,ritu:f:Ritu,neha:f:Neha` | the voices offered on the call screen (`id:m\|f:Name`, up to 12; Sarvam has 37). Only these ids are accepted from the page. |
| `VOICE_TTS_PACE` | `1.05` | Sarvam speaking speed (0.6-1.6) |
| `VOICE_TTS_RATE` | `24000` | Sarvam sample rate: 8000, 16000, 22050 or 24000 |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL` | | only with `VOICE_TTS_PROVIDER=elevenlabs` (not yet tried against the live service) |

A call needs all three keys (speech-to-text, voice, assistant). Without one, the ticket is refused with
a message naming the missing key.

## Sign-in

1. The page calls `POST /api/saleplan/ceo/voice/ticket` with its normal Bearer token. Permission
   `sfwg_mis_ceo:run` is required, the same as asking a question.
2. The answer is `{ticket, path, ttl: 30, maxSeconds, idleSeconds}`. The ticket is single-use, lasts 30 s,
   and is tied to the caller's address. Only its SHA-256 is kept on the server.
3. The page opens `wss://<site><path>?t=<ticket>`. The access token never appears in a URL.

The socket also refuses an `Origin` that is not our own (the same rule as CORS). It allows one live call
per user: a newer call replaces the older one.

## Messages

### Page to server

Binary messages carry the caller's audio: PCM16 little-endian, 16 kHz, mono, 40 ms per message.
Each must have an even length of at most 8 KB. In total the page may not send more than 1.25 times the
call's running time plus 5 s of audio. A backlog after a stall is fine; a flood is not.

Text messages are JSON of at most 2 KB, and the first one must be `start`:

| `type` | Fields | Meaning |
|---|---|---|
| `start` | `lang` (`hi-IN` \| `en-IN` \| `auto`), `conv_id`?, `voice`? | Begin the call. Audio is refused before it. `voice`: an id from `ready.voices` (unknown ids get the default). |
| `mute` / `unmute` | | While muted, no audio is sent on to speech-to-text. |
| `interrupt` | | The caller talked over the assistant (barge-in). |
| `voice` | `voice` | The caller picked another voice: used from the next line on; when nothing is playing the new voice says a short hello (a `filler` caption, kept out of the thread). |
| `ping` | | Sent every 20 s. Answered with `pong`. |
| `end` | | Hang up. |

### Server to page

Binary messages are the assistant's voice: PCM16 little-endian mono, always whole samples, at the rate
the last `audio_format` gave. Text messages are JSON:

| `type` | Fields | Meaning |
|---|---|---|
| `ready` | `callId`, `maxSeconds`, `idleSeconds`, `stt`, `voices`, `voice` | Speech-to-text is connected. Audio may flow. `voices`: `[{id, gender, name}]` to choose from (empty: no choice). |
| `voice` | `voice` | The voice now in use, after the caller's pick. |
| `state` | `state`: `listening` \| `thinking` \| `speaking` | Call state. |
| `vad` | `speech: true`, `utt` | The caller started speaking. |
| `caption` | `who` (`user` \| `ai`), `text`, `final`, `utt`, `filler`? | Live caption. Interim ones are replaced by the next. The assistant's grows sentence by sentence; one ending in "…" was cut off by the caller. `filler: true` is the "one moment" line, which is not part of the answer. |
| `caption_clear` | `who`, `utt` | The interim caption was noise. Remove it. |
| `conv` | `conv_id`, `lost` | The chat conversation this call appends to (a new one when the page sent none, or `lost` when the one it sent had expired). A reconnect sends it back in `start`. |
| `audio_format` | `rate`, `encoding: "pcm16"` | Sent before each reply's voice. |
| `visual` | `visual` | A table or KPI block built from data the assistant fetched. The desktop panel shows it under the answer in the chat. |
| `idle_warning` | `seconds` | "Are you still there?" The call ends after `seconds`. |
| `error` | `code`, `message`, `fatal` | A provider problem. Fatal means the call ends. |
| `ended` | `reason`, `seconds` | The call is over: `hangup`, `max-duration`, `idle`, `replaced`, `stt-lost`, `protocol`. |
| `pong` | | |

### Close codes

| Code | Meaning | The page |
|---|---|---|
| 1000 | Normal end | Shows "Call ended". |
| 4401 | Ticket refused | Shows "sign-in could not be confirmed". |
| 4403 | Origin refused | Same as 4401. |
| 4409 | Replaced by a newer call | Shows "continued on another screen". |
| 4400 / 4413 / 4429 | Bad message / frame too large / too much audio | Shows "Call failed". |
| 4408 | Time limit or idle | Ends with the reason. |
| 4503 | Switched off, or speech service unavailable | Shows "Call failed" with the reason. |
| 1006 / 1001 / 1011 / other | The connection dropped | Reconnects once with a new ticket, then ends. |

## In the chat thread

Each finished turn goes into the page's chat thread while the call runs, under a "Voice call" line. The
line becomes "Voice call · mm:ss" when the call ends. Questions get the mic mark. On desktop, answers show
the tables the assistant fetched. The page takes the call's conversation id, so a question typed after the
call continues the same conversation, and the assistant remembers what was said. The server stores
the conversation as the text chat does (`save_conv` after every answer).

## Fillers

When Claude starts a data call and has said nothing yet, the call says a short line straight away ("Ek second,
dekh raha hoon." / "One moment, let me check."). If the data has not come back 5 s after the call went out, it
says one more ("Bas thoda sa aur, data aa raha hai."). Claude is told not to announce lookups itself.

## Measured (07-Dec-2026, Sarvam saaras:v4 realtime, this laptop)

- From the end of speech to the final transcript: 600 ms of endpoint silence, then about 250 ms.
- Hinglish came back as Hinglish: "Kal Patna ki stores ki total sale kitni thi?"
- Barge-in in the browser: 183 ms from the caller's first sound to silence (local detector).

Phase 3, the full turn with warm caches (from the final transcript; add about 850 ms for the end of speech):

| Question | First words from Claude | First audio sent | Tools |
|---|---|---|---|
| Greeting / no data | 780 ms | 984 ms | none |
| "Kal company ki total sale kitni thi?" | 3.7 s | 4.1 s | 1 (`get_yesterday`) |
| A question with two lookups | 4.3-5.6 s | 4.7-6.0 s | 2 |

- Phase 4, one 10-question call (4 min, mixed Hinglish and English, follow-ups, one barge-in), from the end of
  the caller's speech: the filler or answer starts in 2.4-5.6 s (median 3.4 s). Every question was answered and
  every follow-up kept its context ("usmein", "sirf Bihar ka", "stock kitna pada hai" answered for Bihar).
  Barge-in closed the reply 63 ms after `interrupt`.
- Loading the `anthropic` package took 39.7 s on this laptop. ceo_chat loaded it on first use, on the event loop,
  so every request (and a starting call's speech stream) froze. It is now loaded on a background thread 20 s after
  startup (`CC_SDK_PRELOAD=0` turns that off).
- Questions that need data are over the 1.2 s target: one data round trip adds about 2.5-3 s. Phase 4 adds a
  short filler line ("ek second, dekh raha hoon") the moment Claude asks for data.
- The first answer of a call would wait for a cold prompt cache (about 12 s). The call therefore warms the
  cache while the caller says hello (`max_tokens: 0`), along with the data date and the store list.
- A cold Snowflake connection (about 5-10 s) also delays the first answer, but only on a server that has just
  restarted.
- Server barge-in: the reply is cancelled and its caption closed 108 ms after `interrupt`. What had been
  said goes into the next turn as a note, so the assistant knows where it was cut off.
- Echo guard: a transcript that arrives while the assistant's voice is still playing, with no barge-in
  from the page, is dropped only when it is under 2 words or at least half its words are the assistant's
  own (the speaker leaking into the mic); anything else is taken as the caller talking over the answer.

## Background noise (08-Dec-2026)

A call on 08-Dec in a noisy place took 12.4 s to end a 15-word question (the speech-to-text never heard
silence) and dropped a 3-word interruption as echo. Now:
- Browser: `getUserMedia` asks for echo cancellation, noise suppression and `voiceIsolation` (Chrome and
  Safari use it where the device has it).
- Page: `noiseGate.js` turns the background down about 14 dB between words and lets speech through at full
  level (160 ms look-ahead so word starts are kept, 500 ms hangover so word ends are kept). Its noise floor,
  shared with `turnDetector.js`, settles on a new background within a second or two, so a fan or a shop
  floor no longer counts as the caller talking over the answer.
- Server: the turn also ends when the words heard have not changed for `VOICE_STABLE_END_MS` (1.4 s),
  even if the service is still waiting for silence; the later final for that speech adds only new words.

## Protections (Phase 5)

| Risk | What happens |
|---|---|
| Too many calls at once | Beyond `VOICE_MAX_CALLS` the ticket is refused (503), and a socket that slipped in closes with 4503. |
| One user opening many calls | One live call per user, and `VOICE_CALLS_PER_HOUR`; the daily question limit of the text chat counts voice questions too. |
| An answer that hangs (slow data, provider stall) | Cut off after `VOICE_ANSWER_TIMEOUT_S`; the caller hears "Sorry, I couldn't get that answer just now". |
| The speech-to-text stream drops | Reconnected once, without telling the caller; a second drop ends the call ("stt-lost"). |
| The voice service fails | The answer still comes as a caption and goes into the chat; the call screen says the voice is not available. |
| A very long "question" | Cut at 800 characters before it reaches the model. |
| Flooding the socket | Frame size, message size, JSON shape and audio rate are checked (see Messages); a breach closes the call. |
| Words or audio in logs | `voice.log` holds timings, counts and costs only. The words live only in the user's own chat conversation. |
| Who may call | Permission `sfwg_mis_ceo:run`, a single-use 30 s ticket tied to the caller's address, our own Origin only. The data tools are the text chat's, with the same access. |

## Cost

Every call's `call_end` line in `voice.log` carries the token counts (fresh input, output, cache reads, cache
writes; the call-start warm-up included), the speech-to-text seconds and the characters spoken, plus
`llm_usd`. `python -m app.api.voice.report` adds them up:

```text
Voice calls, last 7 day(s)
  calls 22 by 2 people, 21.5 min, 35 questions
  answers: {'ok': 30, 'interrupted': 2}  (needed data: 70%)
  speed: transcript 171 ms after the end of speech (+600 ms silence); first audio p50 2875 ms, p90 6140 ms after the transcript
  cost: model $0.0777 ...; Sarvam speech-to-text Rs ? (VOICE_COST_STT_PER_MIN), voice Rs ? (VOICE_COST_TTS_PER_KCHAR)
```

Measured 07-Dec on a real 4-question, 73 s call: tokens fresh in 99, out 714, cache read 101,601, cache
write 19,802, so `llm_usd` 0.067, about $0.017 per question. Cache writes are three quarters of it: each answer adds
the data it fetched to the cached conversation, and a call starting more than 5 minutes after the last one
writes the instructions and tools again (about 14k tokens, $0.036). Sarvam's share depends on your plan rates
(29.8 s of speech-to-text and 630 characters spoken on that call).

## Turn it on in production (PowerShell, on the server)

```powershell
cd <MIS_APPLICATION>\ml-engine
notepad .env     # add: VOICE_CALL_ENABLED=1  (SARVAM_API_KEY and CC_ANTHROPIC_API_KEY are already there)
.\..\restart-mis.ps1
# check: the phone icon appears in Ask (/m and the desktop panel) after a page reload
venv\Scripts\python -m app.api.voice.report --days 1
```

Switching it off again is `VOICE_CALL_ENABLED=0` and a restart; the text chat is not affected either way.

## Test checklist

Automated (`venv\Scripts\python -m unittest tests.test_voice_gateway -v`, no network): tickets single-use /
expiry / address; refusals 4401, 4403, 4503, 4400, 4413, 4429; turn flow with voice; filler before data; barge-in
during the answer and during the filler; server full; answer time limit; voice lost (answer still shown);
speech-to-text reconnect; cost arithmetic; flood check after a stall.

By hand, on a phone (Android Chrome and iPhone Safari, installed PWA and browser) and on the desktop panel:

| # | Do | Expect |
|---|---|---|
| 1 | Tap the phone icon, allow the mic | "Connecting", then "Listening" within ~2 s; the timer runs |
| 2 | Deny the mic | A clear message how to allow it; no call starts |
| 3 | Ask "Kal ki sale kitni thi?" | Your words as a live caption; a "one moment" line within ~2-3 s; the answer in Hinglish with crore / lakh |
| 4 | Ask 8-10 questions in a row, with follow-ups ("usmein", "sirf Bihar ka", "aur stock?") | Each answered in context; nothing dropped |
| 5 | Ask in English | Answer in English |
| 6 | Talk over an answer | It stops at once and listens |
| 7 | Mute, speak, unmute | Nothing is heard while muted |
| 8 | Speaker off / on (phone) | Sound moves between earpiece-level and loud |
| 9 | Hide captions / show captions | The panel toggles; the call goes on |
| 10 | Stay silent 60 s | "Are you still there?", then the call ends |
| 11 | Lock the phone or switch apps for a moment, come back | The call is still on (or ends cleanly, with a message) |
| 12 | Turn Wi-Fi off and on mid-call | "Reconnecting...", then the call goes on (once) |
| 13 | Start a call on a second device with the same login | The first one ends: "continued on another screen" |
| 14 | End the call | The chat shows "Voice call · mm:ss" with each question and answer (tables on desktop) |
| 15 | Type a follow-up after the call | It continues the call's conversation |
| 16 | Bluetooth headset | Mic and voice both go through it |
| 17 | Next day: `python -m app.api.voice.report --days 1` | The calls, speeds and cost are listed; no words |

## Try it locally (PowerShell)

```powershell
# test engine on a spare port with calls switched on (leaves the running app on :3101 alone)
cd E:\AKASH\MIS_APPLICATION\ml-engine
$env:VOICE_CALL_ENABLED = '1'; $env:DUMP_SCHEDULER_ENABLED = '0'
venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 3199 --no-proxy-headers

# second window: the dev frontend pointed at it
cd E:\AKASH\MIS_APPLICATION\frontend
$env:VITE_BACKEND_URL = 'http://localhost:3199'; npx vite --port 5181

# tests
cd E:\AKASH\MIS_APPLICATION\ml-engine
venv\Scripts\python -m unittest tests.test_voice_gateway -v
```

Open http://localhost:5181/m and tap the phone icon. Mic access needs https, or http on localhost.

## Voices (08-Dec-2026)

The call screen has a voice chip in the top bar: three female (Priya, Ritu, Neha) and three male (Shubh,
Aditya, Rahul) Sarvam voices by default. A change applies from the next line.

The voice is the user's, not the device's: every pick is saved per user in `V2RETAIL.BRONZE.MIS_ASK_PREF`
(USER_NAME, PREF, VALUE, UPDATED_AT - PREF `voice` or `model`; made on first use by `app/api/voice/prefs.py`;
the morning's `MIS_VOICE_PREF` is no longer read) and is that user's voice on their
next call on any device. The page also sends its own last pick with `start`. The saved voice is read once per
user and then kept in memory; when it is not in memory yet (after a restart) the call starts at once with the
page's pick and the saved one is swapped in a moment later (a `voice` message), so a cold Snowflake never
delays a call. A pick made on the call beats the saved one. Hindi verbs follow the speaker, so each question carries a
one-line note of the voice's gender (feminine "karti hoon, sakti hoon" or masculine forms), and the "one
moment" lines have both forms. The note goes with the question, not the system prompt, so both voices share
one prompt cache. Who may call: Role Management, Command Center, RUN (`sfwg_mis_ceo:run`); the call
button is hidden without it.

## Ask settings (08-Dec-2026)

Settings sheet (mobile `/m`) and the settings button of the desktop Ask panel: **AI model** for typed
questions - Standard (Claude Sonnet 5.5, about half the cost) or Advanced (Claude Opus 5.5) - and
**Assistant voice** (the voices above). `GET /api/saleplan/ceo/chat/prefs` returns the user's choices and
the options; `PUT` with `{model?, voice?}` changes them (ids not offered are refused with 400).
`CC_CHAT_MODELS` (comma-separated ids) narrows the models offered; `CC_CHAT_MODEL` stays the default for
users who never chose. Voice calls always use `VOICE_MODEL` (Sonnet 5.5) for speed. Switching model in the
middle of a conversation is safe: the API ignores earlier thinking the new model cannot read.

## Sarvam out of credit: the phone's own voice (08-Dec-2026)

Speech-to-text (the Ask mic and the call's hearing) and the call's voice all use one Sarvam account. When it
runs out of credit, Sarvam refuses everything at once (402 "Credits exhausted" / "quota_exceeded" /
"insufficient_quota_error"). The first such error sets one server-wide flag (`ml-engine/app/api/voice/credit.py`)
for `VOICE_CREDIT_RETRY_S` (default 900 s); after that Sarvam is tried again, so a recharge needs no restart.

| Where | While Sarvam is out of credit |
|---|---|
| Ask mic (mobile /m, desktop Ask panel) | `/ask/stt/status` says `down: "credit"`; the mic uses the phone's / browser's own recogniser and the screen says "Sarvam voice credit is used up ...". A question that hit the error asks the user to say it again. |
| Voice Call | The call switches to **browser voice** instead of ending: the phone's speech recognition hears the caller (sent as `{"type":"heard"}`), the server still answers with Claude, and the phone's voice reads it (`{"type":"speak"}`, a sentence at a time). The screen shows a banner. Like a call, it listens all the time - also while the answer is read - and the caller can talk over the answer to stop it (two or more words the phone did not just say, or one of ruko / stop / bas). The phone's own voice heard back by the recogniser is ignored (echo check in `browserVoice.js`). Reading time is sent as `{"type":"speaking"}` so a long answer does not count as silence. |
| Voice Call on a browser without speech recognition (e.g. Firefox) | The call ends with "Voice calls are paused: the Sarvam voice service has run out of credit ...". |

Protocol: `start` carries `browser_ok` (the page can hear and speak by itself) and, on a reconnect of a call
already in this mode, `browser: true`. The server sends `fallback {why, ears, mouth, message}` (or `fallback` in
`ready` when it already knew). The log has `stt_out_of_credit`, `browser_voice` and `refused why=credit`.

## Gemini voice and Ask mic (09-Dec-2026)

`GEMINI_API_KEY` in `ml-engine/.env` adds Google Gemini in two places; Claude still writes every answer.

- **Voice Call voice** - `VOICE_TTS_PROVIDER=gemini` (`voice/tts_gemini.py`). Each sentence is one streamed request to
  the Interactions API (`/v1beta/interactions`, `audio/l16` 24 kHz); up to `VOICE_GEMINI_PARALLEL` sentences are
  fetched at once and played in order. Voices: `VOICE_GEMINI_VOICES` (default Kore, Aoede, Leda, Charon, Orus, Puck),
  default `VOICE_GEMINI_SPEAKER`. A style note (`VOICE_GEMINI_STYLE`) asks for an Indian accent and Hindi read as
  Hindi; if the service refuses it once (400), plain text is sent from then on.
- **Sarvam out of credit with the Gemini voice**: only the *ears* move to the phone (`fallback` with `ears: true,
  mouth: false`); the answers keep coming as the call's audio. The page's echo check uses the AI's captions
  (`createServerMouth` in `browserVoice.js`). If Gemini then fails too, a second `fallback` with `mouth: true` moves the
  voice to the phone. A Gemini error never sets Sarvam's credit flag.
- **Live listening** in a call stays Sarvam's realtime stream (Gemini has no streaming speech-to-text), or the phone's
  recogniser when Sarvam is out of credit.
- **Ask mic** (`ask_stt.py` + `voice/gemini_stt.py`): `ASK_STT_PROVIDER` = `sarvam` (default) or `gemini` is tried
  first, the other one is the fallback (also when Sarvam is out of credit); the phone's recogniser only when neither
  works. Model `GEMINI_STT_MODEL` (default `gemini-3.5-flash-lite`). `logs/ask_stt.log` lines carry `engine=`.
- **Measured live 09-Dec-2026** (this laptop): first audio of a new sentence ~2.6 s warm / ~3.9 s cold (flash and
  flash-lite alike; Sarvam ~0.3 s). The stream often runs slower than speech (1-3 s holes), so each sentence plays
  only when complete (`VOICE_GEMINI_BUFFER=sentence`, 3 fetched at once): no holes inside sentences. Short lines
  (<=120 chars: fillers, hellos) are kept as audio and play at once the next time; the connection is warmed when a
  call opens. Ask mic: ~3.6-4 s per question, Hinglish written correctly. A prompt that allowed an empty reply
  for silence got NO answer 1 time in 3 - it now says `[no speech]`, and an empty answer is asked again once.
- Prices (Dec-2026 list): flash-lite TTS about $0.0015 per 10 s of speech (doubles from 1-Jan-2027); a 10 s Ask
  question to flash-lite is ~320 audio tokens.
- Tests: `venv\Scripts\python -m unittest tests.test_gemini_voice` (mocked service) and the Gemini cases in
  `tests.test_voice_gateway`.

### Gemini ears for the call (09-Dec-2026, after the first iPhone test)

First iPhone call with Sarvam out of credit: the phone's own recogniser heard the question, the server sent the
Gemini voice, but Safari played nothing - while its recogniser listens, iOS holds the audio session and the call's
Web Audio output stays silent. Now the call listens through Gemini instead (`stt_gemini.py`): the page keeps its
normal microphone capture, the server finds the end of each turn (loudness against the room's noise floor, then
`VOICE_ENDPOINT_MS` of quiet) and sends the turn to the same Gemini transcription the Ask mic uses.

- `VOICE_STT_PROVIDER=gemini` - always. With `sarvam` (default) Gemini ears take over when Sarvam is out of credit,
  at the start or mid-call, if `GEMINI_API_KEY` is set. `VOICE_GEMINI_EARS=0` goes back to the phone's recogniser.
- No live captions of the caller's words: they appear once the turn is transcribed (about 3 s after they stop).
- Live test (real Claude + Snowflake + Gemini ears and voice, spoken audio in): all 3 questions heard correctly in
  3.2-3.8 s, no fallback to the phone.
