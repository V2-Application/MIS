# Ask Voice Call

A hands-free, phone-call style conversation with the Ask assistant, in the mobile app (`/m`) and the
desktop Ask panel. Started 07-Dec-2026, delivered in phases:

| Phase | What | Status |
|---|---|---|
| 1 | Call screen, mic capture (AudioWorklet, PCM16 16 kHz), playback queue, local barge-in | done |
| 2 | Voice gateway (WebSocket), ticket sign-in, streaming speech-to-text, live captions | done |
| 3 | Claude (streaming, same tools and data access as text chat) + text-to-speech | done |
| 4 | Fillers while a query runs, tables into the chat, transcript titled "Voice call · mm:ss" | done |
| 5 | Hardening, test checklist, cost report | next |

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
| `ml-engine/app/api/voice/metrics.py` | `logs/voice.log`: timings and usage, never words or audio |
| `ml-engine/tests/test_voice_gateway.py` | sign-in, origin, message checks, flood check, turn flow, barge-in |

## Settings (`ml-engine/.env`)

| Setting | Default | Meaning |
|---|---|---|
| `VOICE_CALL_ENABLED` | `0` | `1` shows the call button and opens the gateway |
| `VOICE_MAX_CALL_MINUTES` | `15` | a call ends by itself after this (1-60) |
| `VOICE_IDLE_SECONDS` | `60` | no speech this long: "Are you still there?", then the call ends 15 s later |
| `VOICE_ENDPOINT_MS` | `600` | silence that ends the caller's turn |
| `VOICE_CALLS_PER_HOUR` | `20` | calls one user may start per hour |
| `VOICE_STT_PROVIDER` | `sarvam` | `sarvam` or `deepgram` |
| `SARVAM_API_KEY` | | already used by the Ask mic |
| `DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`, `DEEPGRAM_LANGUAGE` | | only with `VOICE_STT_PROVIDER=deepgram` |
| `VOICE_COST_STT_PER_MIN`, `VOICE_COST_LLM_IN_PER_MTOK`, `VOICE_COST_LLM_OUT_PER_MTOK`, `VOICE_COST_TTS_PER_KCHAR` | | optional rupee rates; with them each call's line in `voice.log` carries `cost_inr` |

| `VOICE_MODEL` | `claude-sonnet-5-5` | the model for spoken answers (text chat keeps `CC_CHAT_MODEL`) |
| `VOICE_EFFORT` | `low` | `low`, `medium` or `high`: lower answers sooner |
| `CC_ANTHROPIC_API_KEY` | | already used by the text Ask |
| `VOICE_TTS_PROVIDER` | `sarvam` | `sarvam` or `elevenlabs` |
| `VOICE_TTS_SPEAKER` | `shubh` | Sarvam bulbul:v3 voice |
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
| `start` | `lang` (`hi-IN` \| `en-IN` \| `auto`), `conv_id`? | Begin the call. Audio is refused before it. |
| `mute` / `unmute` | | While muted, no audio is sent on to speech-to-text. |
| `interrupt` | | The caller talked over the assistant (barge-in). |
| `ping` | | Sent every 20 s. Answered with `pong`. |
| `end` | | Hang up. |

### Server to page

Binary messages are the assistant's voice: PCM16 little-endian mono, always whole samples, at the rate
the last `audio_format` gave. Text messages are JSON:

| `type` | Fields | Meaning |
|---|---|---|
| `ready` | `callId`, `maxSeconds`, `idleSeconds`, `stt` | Speech-to-text is connected. Audio may flow. |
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
  from the page, is not taken as a question.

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
