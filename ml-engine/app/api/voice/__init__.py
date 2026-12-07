"""Ask Voice Call (07-Dec-2026): a hands-free, phone-call style conversation with the Ask assistant.

    gateway.py      POST /ticket, WebSocket /ws          mounted at /api/saleplan/ceo/voice
    config.py       every VOICE_* setting in one place
    tickets.py      single-use 30 s tickets: the WebSocket's sign-in
    stt_base.py     ISttProvider - the speech-to-text interface
    stt_sarvam.py   Sarvam saaras:v4 realtime (default; Hinglish in Roman script)
    stt_deepgram.py Deepgram nova-3 live (alternative, VOICE_STT_PROVIDER=deepgram)
    metrics.py      per-turn timings and per-call usage in logs/voice.log - never audio, never transcripts

The message contract is in docs/VOICE_CALL.md.
"""
