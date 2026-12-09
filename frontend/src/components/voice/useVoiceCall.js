/* useVoiceCall - one hands-free voice call with the Ask assistant (07-Dec-2026).

   Owns the mic, the audio graph, the connection to the ml-engine voice gateway, the call state and its
   timers. The call screen (VoiceCallOverlay.jsx) renders it. Contract: docs/VOICE_CALL.md.

     states: idle -> connecting -> listening <-> thinking -> speaking -> listening ... -> ended | error

   Flow: mic (AudioWorklet, PCM16 16 kHz) -> 40 ms binary frames over wss://<this site>/api/saleplan/ceo/voice/ws
   -> the server streams them to speech-to-text and sends back captions and state; replies arrive as
   events (Phase 2: text placeholders; Phase 3: the AI's voice as PCM16 frames for the playback queue).
   Sign-in: a single-use ticket from POST /saleplan/ceo/voice/ticket (Bearer), never the token in the URL.

   - Network drop: one automatic reconnect with a fresh ticket (mic stays open), then the call ends.
   - Barge-in: the local detector hears the caller over the AI -> playback stops at once, the server is
     told ("interrupt").
   - iPhone: the AudioContext is made and resumed inside the tap (createCallAudio(), the launcher's onClick)
     and resumed whenever the page returns to the foreground. In a Safari tab (not the home-screen app)
     the microphone prompt suspends that context, and resume() outside a tap never settles - the call sat
     with no mic and no voice (08-Dec). Now: resume is tried for 1.2 s, then a fresh context is made (with
     the mic open iOS lets it play), and if that is still silent the call screen asks for one tap
     (needsTap / unlockAudio).
     In the iPhone home-screen app the context is always made afresh once the mic is open.
   - Everything is released at the end: mic tracks (the mic dot goes), nodes, context, socket, wake lock. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getVoiceTicket } from '../../services/commandCenterApi';
import { toHinglish } from '../../lib/hinglish';
import { createPlayer } from './audioPlayer';
import { createTurnDetector } from './turnDetector';
import { createNoiseGate } from './noiseGate';
import { browserVoiceOk, createBrowserEars, createBrowserMouth, createServerMouth } from './browserVoice';

const WORKLET_URL = '/voice/pcm-capture-worklet.js';
const MAX_CAPTIONS = 8;
const FRAMES_PER_SEND = 2;       // 2 x 20 ms
const PING_MS = 20000;           // keeps proxies (Cloudflare ~100 s) from closing a quiet socket
const OPEN_TIMEOUT_MS = 10000;
const VOICE_KEY = 'vc-voice';    // the caller's voice pick (a server voice id), kept on this device
/** Settings changed the voice: this device starts its next call with it too (the server's copy wins anyway). */
export const rememberVoice = (id) => { try { localStorage.setItem(VOICE_KEY, id); } catch { /* fine */ } };
const savedVoice = () => { try { return localStorage.getItem(VOICE_KEY) || null; } catch { return null; } };

/** Call from the click / tap handler itself (iOS): a running AudioContext, or null when there is none. */
/** ctx.resume(), but give up after ms (iOS can leave it pending forever); true when running. */
function resumeWithin(ctx, ms) {
  if (ctx.state === 'running') return Promise.resolve(true);
  return Promise.race([
    ctx.resume().catch(() => {}),
    new Promise((res) => { setTimeout(res, ms); }),
  ]).then(() => ctx.state === 'running');
}

export function createCallAudio() {
  const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (!AC) return null;
  try {
    const ctx = new AC({ latencyHint: 'interactive' });
    ctx.resume().catch(() => {});
    return ctx;
  } catch { return null; }
}

const ERRORS = {
  insecure: 'Voice calls need the secure https:// address of V2 MIS.',
  unsupported: 'This browser cannot make voice calls. Update it, or use Chrome / Safari.',
  denied: 'Microphone access is blocked. Allow the microphone for this site in the browser settings, then try again.',
  nomic: 'No microphone was found on this device.',
  busy: 'The microphone is being used by another app. Close it and try again.',
  failed: 'The call could not start. Please try again.',
  network: 'The connection dropped and could not be restored. Check the network and call again.',
  signin: 'Your sign-in could not be confirmed for the call. Reload the app and try again.',
};
const ENDED = {
  'max-duration': 'The call reached its time limit.',
  idle: 'The call ended after a long silence.',
  replaced: 'This call continued on another screen.',
  'mic-lost': 'The microphone was taken by another app.',
  'stt-lost': 'The speech service stopped answering.',
  'service-credit': 'Voice calls are paused: the Sarvam voice service has run out of credit, and this browser cannot listen by itself. Please tell the administrator.',
  network: 'The connection dropped.',
};
const hasDevanagari = (s) => /[ऀ-ॿ]/.test(s);

/* onEvent (optional) tells the page what to put in its chat thread, as it happens:
     {type:'conv', convId, lost}            the conversation the call writes to
     {type:'turn', who:'user'|'ai', text, visuals?}   a finished turn (the AI's carries the tables it fetched)
     {type:'end', durationMs}               the call is over */
export function useVoiceCall({ maxMinutes = 15, lang = 'hi-IN', convId = null, onEnded, onEvent } = {}) {
  const [state, setState] = useState('idle');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [muted, setMuted] = useState(false);
  const [speaker, setSpeaker] = useState(true);
  const [captions, setCaptions] = useState([]);
  const [startedAt, setStartedAt] = useState(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [warning, setWarning] = useState(null);   // a problem the call carries on through (no voice: text only)
  const [needsTap, setNeedsTap] = useState(false); // iOS: the audio is paused until the caller taps once
  const [voices, setVoices] = useState([]);        // [{id, gender, name}] the server offers ('ready')
  const [voice, setVoice] = useState(savedVoice);  // the id in use

  const r = useRef({});            // audio graph, socket and timers of the live call
  const stateRef = useRef('idle');
  const mutedRef = useRef(false);
  const userLevel = useRef(0);
  const opts = useRef({});
  opts.current = { lang, convId, maxMinutes, onEnded, onEvent };
  const emit = (ev) => { try { opts.current.onEvent?.(ev); } catch { /* the page's problem, not the call's */ } };

  const go = (s) => { stateRef.current = s; setState(s); };
  const caption = useCallback((who, text, final = true) => {
    setCaptions((c) => {
      const last = c[c.length - 1];
      const next = last && !last.final && last.who === who ? c.slice(0, -1) : c.slice();
      next.push({ id: `${Date.now()}-${Math.random()}`, who, text, final });
      return next.slice(-MAX_CAPTIONS);
    });
  }, []);
  const dropInterim = (who) => setCaptions((c) => (c.length && !c[c.length - 1].final && c[c.length - 1].who === who ? c.slice(0, -1) : c));

  const closeSocket = (x) => {
    clearInterval(x.ping);
    clearTimeout(x.openTimer);
    const ws = x.ws;
    x.ws = null;
    if (ws) {
      ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null;
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end' }));
        ws.close(1000, 'call ended');
      } catch { /* fine */ }
    }
  };

  /** Release everything. Idempotent. */
  const teardown = useCallback(() => {
    const x = r.current;
    r.current = {};
    clearTimeout(x.maxTimer);
    closeSocket(x);
    if (x.onVis) document.removeEventListener('visibilitychange', x.onVis);
    try { x.player?.destroy(); } catch { /* fine */ }
    try { x.ears?.destroy(); x.mouth?.destroy(); } catch { /* fine */ }
    try { if (x.node) { x.node.port.onmessage = null; x.node.disconnect(); } } catch { /* fine */ }
    try { x.src?.disconnect(); x.sink?.disconnect(); } catch { /* fine */ }
    x.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    try { x.wake?.release(); } catch { /* fine */ }
    if (x.ctx) x.ctx.onstatechange = null;
    if (x.ctx && x.ctx.state !== 'closed') x.ctx.close().catch(() => {});
    userLevel.current = 0;
    setNeedsTap(false);
  }, []);

  const end = useCallback((reason = 'hangup') => {
    if (['ended', 'idle', 'error'].includes(stateRef.current)) return;
    const began = r.current.began;
    teardown();
    setReconnecting(false);
    if (ENDED[reason]) setNotice(ENDED[reason]);
    go('ended');
    opts.current.onEnded?.({ reason, durationMs: began ? Date.now() - began : 0 });
    if (began) emit({ type: 'end', durationMs: Date.now() - began });
  }, [teardown]);

  const fail = useCallback((kind, message) => {
    const began = r.current.began;
    teardown();
    if (began) emit({ type: 'end', durationMs: Date.now() - began });
    setReconnecting(false);
    setError(message || ERRORS[kind] || ERRORS.failed);
    go('error');
  }, [teardown]);

  const wakeLock = async () => {
    try {
      if (navigator.wakeLock && document.visibilityState === 'visible') {
        const lock = await navigator.wakeLock.request('screen');
        if (r.current.ctx) r.current.wake = lock; else lock.release();
      }
    } catch { /* not supported / refused: the call still works */ }
  };

  // ── Server events ──
  /* Sarvam out of credit (08-Dec-2026): the server says "fallback" - the phone hears and speaks from here on
     (browserVoice.js); the server still answers. The call's own microphone capture stops, so the phone's
     recogniser gets the mic (both at once fail on some phones). */
  /* 09-Dec-2026: with the Gemini voice only the ears move to the phone (fb.mouth === false) - the answers keep
     coming as audio from the server; a later "fallback" with mouth true moves the voice too. */
  const goBrowser = (x, fb) => {
    if (!browserVoiceOk()) return;
    const phoneMouth = fb?.mouth !== false;
    if (x.browser && (!phoneMouth || x.mouth?.kind === 'phone')) return;
    setWarning(String(fb?.message || "Sarvam voice credit is used up - this call uses your phone's own voice for now.").slice(0, 200));
    const l = opts.current.lang;
    const tell = (m) => { if (x.ws?.readyState === WebSocket.OPEN) x.ws.send(JSON.stringify(m)); };
    if (phoneMouth) {
      x.player?.flush();
      x.mouth?.destroy();
      // Like a call (user, 08-Dec-2026): listening never stops while the answer is read. The phone's own voice
      // comes back into the recogniser, so while it speaks (and just after) only words it did not say count.
      x.mouth = createBrowserMouth({
        lang: l,
        onStart: () => { if (r.current !== x) return; go('speaking'); tell({ type: 'speaking', on: true }); },
        onIdle: () => { if (r.current !== x) return; tell({ type: 'speaking', on: false }); if (stateRef.current === 'speaking') go('listening'); },
      });
      x.mouth.setGender(x.voices?.find((v) => v.id === x.voiceId)?.gender);
      // iPhone: the phone's voice plays only after a tap has started speech once - ask for that one tap.
      if (/iPhone|iPad|iPod/.test(navigator.userAgent)) setNeedsTap(true);
    } else if (!x.mouth) {
      x.mouth = createServerMouth(() => x.player);   // the server's voice, through the call's player
    }
    if (x.browser) return;   // the ears were already on the phone
    x.browser = true;
    try { if (x.node) { x.node.port.onmessage = null; x.node.disconnect(); } } catch { /* fine */ }
    x.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    x.stream = null;
    x.vad = null;
    userLevel.current = 0;
    const isCaller = (t) => !x.mouth.recent || x.mouth.novel(t) >= 2;
    const bargeIn = () => {
      // The caller talks over the answer: stop the phone's voice, drop the rest of that answer, listen.
      if (!x.mouth.busy) return;
      x.dropSpeak = true;
      x.mouth.stop();
      tell({ type: 'interrupt' });
      go('listening');
    };
    x.ears = createBrowserEars({
      lang: l,
      onInterim: (t) => {
        if (r.current !== x) return;
        if (!t || !isCaller(t)) { userLevel.current = 0; dropInterim('user'); return; }   // silence or its own voice
        bargeIn();
        userLevel.current = 0.35;
        caption('user', t, false);
      },
      onFinal: (t) => {
        userLevel.current = 0;
        if (r.current !== x || x.ws?.readyState !== WebSocket.OPEN) return;
        if (!isCaller(t)) { dropInterim('user'); return; }   // the phone heard itself
        bargeIn();
        x.dropSpeak = false;   // the answer to this question is wanted
        tell({ type: 'heard', text: t.slice(0, 800) });
        go('thinking');
      },
      onBlocked: () => { if (r.current === x) setNeedsTap(true); },
      onBroken: () => { if (r.current === x) end('service-credit'); },
    });
    if (!mutedRef.current) x.ears.listen();
  };

  const onServer = (m) => {
    const x = r.current;
    switch (m?.type) {
      case 'ready':
        x.ready = true;
        x.reconnects = x.reconnects || 0;
        setReconnecting(false);
        if (!x.began) { x.began = Date.now(); setStartedAt(x.began); }
        if (stateRef.current === 'connecting') go('listening');
        if (mutedRef.current) x.ws?.send(JSON.stringify({ type: 'mute' }));
        if (Array.isArray(m.voices)) { setVoices(m.voices); x.voices = m.voices; }
        if (m.voice) { setVoice(m.voice); x.voiceId = m.voice; }
        if (m.fallback) goBrowser(x, m.fallback);
        break;
      case 'voice':
        if (m.voice) {
          setVoice(m.voice);
          x.voiceId = m.voice;
          x.mouth?.setGender(x.voices?.find((v) => v.id === m.voice)?.gender);
        }
        break;
      case 'fallback': goBrowser(x, m); break;
      case 'speak': if (!x.dropSpeak) x.mouth?.say(String(m.text || '').slice(0, 2000)); break;   // not the interrupted answer's rest
      case 'state':
        if (['listening', 'thinking', 'speaking'].includes(m.state)) {
          // "speaking" belongs to the playback queue (it starts when audio really plays).
          if (m.state === 'speaking' && !x.player?.isPlaying()) break;
          if (m.state === 'listening' && (x.player?.isPlaying() || x.mouth?.busy)) break;
          go(m.state);
          x.vad?.setBargeMode(m.state !== 'listening');
        }
        break;
      case 'caption': {
        const raw = String(m.text || '');
        const who = m.who === 'ai' ? 'ai' : 'user';
        const text = hasDevanagari(raw) ? toHinglish(raw) : raw;
        caption(who, text, !!m.final);
        if (who === 'ai') x.mouth?.heard?.(text);   // server voice + phone ears: its words are not the caller's
        if (m.final && text.trim() && !m.filler) {
          emit({ type: 'turn', who, text, ...(who === 'ai' ? { visuals: x.visuals || [] } : {}) });
          if (who === 'ai') x.visuals = [];
        }
        break;
      }
      case 'caption_clear': dropInterim(m.who === 'ai' ? 'ai' : 'user'); break;
      case 'reply': caption('ai', String(m.text || ''), m.final !== false); x.mouth?.heard?.(String(m.text || '')); break;
      case 'idle_warning': caption('ai', 'Are you still there?', true); break;
      case 'error':
        if (m.fatal) x.fatalMsg = String(m.message || '');
        else if (m.code === 'tts' && m.message) setWarning(String(m.message).slice(0, 200));
        break;
      case 'ended': x.endedReason = m.reason; break;
      case 'audio_format': {
        // The rate the server's voice comes at (Sarvam 24 kHz by default); binary frames follow.
        const rate = Number(m.rate);
        if (rate >= 8000 && rate <= 48000) x.ttsRate = rate;
        break;
      }
      case 'conv':
        // The conversation this call writes to (a new one when the page had none): a reconnect resumes it.
        if (m.conv_id) {
          x.convId = String(m.conv_id);
          emit({ type: 'conv', convId: x.convId, lost: !!m.lost });
        }
        break;
      case 'visual':
        // A table / KPI block from a data answer: goes into the chat thread with the answer it belongs to.
        if (m.visual && (x.visuals = x.visuals || []).length < 20) x.visuals.push(m.visual);
        break;
      default: break;   // pong and anything newer than this page
    }
  };

  const onSocketClose = (code) => {
    const x = r.current;
    if (!x.ctx) return;   // already torn down
    clearInterval(x.ping);
    x.ws = null;
    x.ready = false;
    if (code === 4409) { end('replaced'); return; }
    if (code === 4503) { fail('failed', x.fatalMsg || 'Voice calls are not available on this server right now.'); return; }
    if (code === 4401 || code === 4403) { fail('signin'); return; }
    if (code === 4408 || (code === 1000 && x.endedReason)) { end(x.endedReason || 'max-duration'); return; }
    if (code >= 4400 && code < 4500) { fail('failed'); return; }
    if (x.endedReason === 'stt-lost' || x.endedReason === 'service-credit') { end(x.endedReason); return; }   // a reconnect cannot help
    // Dropped (1006 / 1001 / 1011, Wi-Fi to mobile data, phone locked): one reconnect, then give up.
    if ((x.reconnects || 0) >= 1 || !x.began) { if (x.began) end('network'); else fail('network'); return; }
    x.reconnects = (x.reconnects || 0) + 1;
    setReconnecting(true);
    x.player?.flush();
    go('connecting');
    // eslint-disable-next-line no-use-before-define
    setTimeout(() => { if (r.current === x) connect().catch(() => { if (r.current === x) end('network'); }); }, 600);
  };

  const connect = async () => {
    const x = r.current;
    let t;
    try {
      t = await getVoiceTicket();
    } catch (e) {
      const status = e?.response?.status;
      const msg = e?.response?.data?.error;
      if (r.current !== x) return;
      if (status === 401 || status === 403) throw Object.assign(new Error('signin'), { kind: 'signin' });
      throw Object.assign(new Error(msg || 'failed'), { kind: status ? 'server' : 'network', message: msg });
    }
    if (r.current !== x) return;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${window.location.host}${t.path}?t=${encodeURIComponent(t.ticket)}`);
    ws.binaryType = 'arraybuffer';
    x.ws = ws;
    x.ready = false;
    x.endedReason = null;
    x.fatalMsg = null;
    x.openTimer = setTimeout(() => { if (x.ws === ws && !x.ready) { try { ws.close(); } catch { /* fine */ } } }, OPEN_TIMEOUT_MS);
    ws.onopen = () => {
      const { lang: l } = opts.current;
      const c = x.convId || opts.current.convId;
      const v = savedVoice();
      ws.send(JSON.stringify({
        type: 'start', lang: l, ...(c ? { conv_id: String(c) } : {}), ...(v ? { voice: v } : {}),
        browser_ok: browserVoiceOk(),          // can hear and speak by itself if Sarvam is out of credit
        ...(x.browser ? { browser: true } : {}),   // a reconnect of a call already on the phone's voice
      }));
      x.ping = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}'); }, PING_MS);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') {
        // The AI's voice: PCM16 at the rate the last audio_format announced.
        if (x.player) x.player.enqueue(ev.data, x.ttsRate || 16000);
        return;
      }
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m?.type === 'ready') clearTimeout(x.openTimer);
      onServer(m);
    };
    ws.onclose = (ev) => { if (x.ws === ws || !x.ws) onSocketClose(ev.code); };
  };

  /** ctx: from createCallAudio() in the tap handler. */
  const start = useCallback(async (tapCtx) => {
    let ctx = tapCtx;
    if (!['idle', 'ended', 'error'].includes(stateRef.current)) return;
    setError(null); setNotice(null); setCaptions([]); setMuted(false); mutedRef.current = false; setStartedAt(null); setReconnecting(false);
    go('connecting');
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { ctx?.close?.().catch(() => {}); fail('insecure'); return; }
    if (!ctx || !ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') { ctx?.close?.().catch(() => {}); fail('unsupported'); return; }
    r.current = { ctx };
    const x = r.current;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // voiceIsolation: the stronger, voice-only filter where the browser / OS has one (newer Chrome and
        // Edge, Safari 18); elsewhere it is ignored and the standard noise suppression applies.
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, voiceIsolation: true, channelCount: 1 },
      });
    } catch (e) {
      const n = e?.name;
      fail(n === 'NotAllowedError' || n === 'SecurityError' ? 'denied' : n === 'NotFoundError' || n === 'OverconstrainedError' ? 'nomic'
        : n === 'NotReadableError' || n === 'AbortError' ? 'busy' : 'failed');
      return;
    }
    if (r.current !== x) { stream.getTracks().forEach((t) => t.stop()); return; }   // ended while asking
    x.stream = stream;
    try {
      // iPhone home-screen app (08-Dec: failed there, worked in Chrome on the same phone): it asks for the mic
      // on every launch, and the prompt plus the switch to call audio leave the tap's context paused or at
      // the wrong rate. With the mic open iOS lets a new context play, so there it is always made afresh.
      const iosApp = navigator.standalone === true
        || (/iPhone|iPad|iPod/.test(navigator.userAgent) && window.matchMedia?.('(display-mode: standalone)').matches);
      if (iosApp || !(await resumeWithin(ctx, 1200))) {
        // The context made in the tap is paused (mic prompt) or stale. With the mic open, a new one may play.
        const fresh = createCallAudio();
        if (fresh?.audioWorklet && ((await resumeWithin(fresh, 1200)) || ctx.state !== 'running')) {
          ctx.close().catch(() => {});
          ctx = fresh;
          x.ctx = fresh;
        } else {
          fresh?.close?.().catch(() => {});   // the tap's context is running: keep it
        }
      }
      if (r.current !== x) return;
      await ctx.audioWorklet.addModule(WORKLET_URL);
      if (r.current !== x) return;
      // Still paused (or paused later by a phone call / Siri): one tap on the call screen starts it.
      ctx.onstatechange = () => {
        if (r.current !== x) return;
        const paused = ctx.state === 'suspended' || ctx.state === 'interrupted';
        setNeedsTap(paused);
        if (paused && document.visibilityState === 'visible') resumeWithin(ctx, 1200).then((ok) => { if (ok && r.current === x) setNeedsTap(false); });
      };
      setNeedsTap(ctx.state !== 'running');
      const src = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      // The worklet writes no output; a muted sink keeps it in the rendered graph on every browser.
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(node); node.connect(sink); sink.connect(ctx.destination);

      const player = createPlayer(ctx, {
        onStart: () => { go('speaking'); x.vad?.setBargeMode(true); },
        onIdle: () => { if (stateRef.current === 'speaking') { go('listening'); x.vad?.setBargeMode(false); } },
      });
      const vad = createTurnDetector({
        onSpeechStart: () => {
          // Barge-in: the caller talks over the AI - silence it now, tell the server, listen.
          if (stateRef.current === 'speaking' || stateRef.current === 'thinking') {
            player.flush();
            vad.setBargeMode(false);
            if (x.ws?.readyState === WebSocket.OPEN) x.ws.send('{"type":"interrupt"}');
            go('listening');
          }
        },
      });

      let pending = [];
      const gate = createNoiseGate();   // background down between words, so the turn's end is heard
      node.port.onmessage = (e) => {
        const { pcm, level } = e.data || {};
        userLevel.current = level || 0;
        if (!pcm) return;
        vad.push(level || 0, pcm);
        if (mutedRef.current || !x.ready || x.ws?.readyState !== WebSocket.OPEN) { pending = []; gate.reset(); return; }
        pending.push(...gate.push(level || 0, pcm.slice(0)));
        if (pending.length >= FRAMES_PER_SEND) {
          const out = new Uint8Array(pending.reduce((a, p) => a + p.byteLength, 0));
          let o = 0;
          for (const p of pending) { out.set(new Uint8Array(p), o); o += p.byteLength; }
          pending = [];
          x.ws.send(out.buffer);
        }
      };
      Object.assign(x, { src, node, sink, player, vad });

      // Mic taken away (iOS phone call, another app, unplugged headset): end the call cleanly.
      stream.getAudioTracks().forEach((t) => { t.onended = () => end('mic-lost'); });
      // Back in the foreground: iOS suspends the context while hidden.
      x.onVis = () => {
        if (document.visibilityState !== 'visible' || r.current !== x) return;
        if (x.ctx.state !== 'running') x.ctx.resume().catch(() => {});
        if (!x.wake || x.wake.released) wakeLock();
      };
      document.addEventListener('visibilitychange', x.onVis);
      wakeLock();

      const minutes = Number(opts.current.maxMinutes) > 0 ? Number(opts.current.maxMinutes) : 15;
      x.maxTimer = setTimeout(() => end('max-duration'), minutes * 60000 + 5000);   // the server ends it first
      await connect();   // 'ready' from the server moves the call to Listening
    } catch (e) {
      if (r.current !== x) return;
      fail(e?.kind === 'signin' ? 'signin' : e?.kind === 'network' ? 'network' : 'failed', e?.message && e.kind === 'server' ? e.message : undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fail, end, caption]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    const x = r.current;
    x.node?.port.postMessage({ muted: next });
    x.stream?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    if (x.ws?.readyState === WebSocket.OPEN) x.ws.send(JSON.stringify({ type: next ? 'mute' : 'unmute' }));
    if (next) { userLevel.current = 0; x.vad?.reset(); dropInterim('user'); }
    if (x.ears) { if (next) x.ears.pause(); else x.ears.listen(); }
  }, []);

  // Speaker: full volume, or quiet for a private place. A web page cannot pick earpiece vs loudspeaker
  // on a phone; the phone decides (loudspeaker on Android, iPhone routes it itself).
  const toggleSpeaker = useCallback(() => {
    setSpeaker((s) => { r.current.player?.setVolume(s ? 0.35 : 1); return !s; });
  }, []);

  /** The caller picks a voice: kept on this device, used from the server's next line on. */
  const chooseVoice = useCallback((id) => {
    try { localStorage.setItem(VOICE_KEY, id); } catch { /* fine */ }
    setVoice(id);
    const ws = r.current.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice', voice: id }));
  }, []);

  /** From a tap on the call screen: start audio that iOS paused. */
  const unlockAudio = useCallback(() => {
    const x = r.current;
    if (x.browser) {   // the tap starts the phone's voice (iOS) and, if it was refused, its listening
      x.mouth?.unlock();
      if (!mutedRef.current) x.ears?.listen(true);
      setNeedsTap(false);
    }
    const c = r.current.ctx;
    if (!c || c.state === 'running' || c.state === 'closed') return;
    c.resume().then(() => { if (r.current.ctx === c) setNeedsTap(c.state !== 'running'); }).catch(() => {});
  }, []);

  const aiLevel = useCallback(() => r.current.player?.level() || 0, []);

  useEffect(() => () => { if (r.current.ctx) teardown(); }, [teardown]);

  return {
    state, error, notice, warning, muted, speaker, captions, startedAt, reconnecting, needsTap, voices, voice,
    start, end, toggleMute, toggleSpeaker, unlockAudio, chooseVoice,
    userLevel, aiLevel,
  };
}
