import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Mic, MicOff, Phone, PhoneOff, Subtitles, Volume1, Volume2, X } from 'lucide-react';
import { createCallAudio, useVoiceCall } from './useVoiceCall';
import './voiceCall.css';

/* ── Voice Call (07-Dec-2026) ────────────────────────────────────────────────────────────
   A hands-free call with the Ask assistant, like the voice modes of ChatGPT / Claude.
   <VoiceCallButton> sits in the chat header (mobile /m and the desktop Ask panel); it opens the full-screen
   call (<VoiceCallOverlay>, a portal on <body>).
   The orb follows the live audio: the caller's voice in cyan, the assistant's in indigo; it breathes
   while connecting and swirls while thinking. Captions (both sides), a call timer, and Mute / Speaker /
   Captions / End buttons. Phones get a stacked layout, wide screens a two-column one (orb | captions).
   Phase 2: what you say is captioned live by the server's speech-to-text; the replies are placeholders
   until Phase 3 adds the assistant's voice (marked "Preview" in the top bar). */

const LABEL = {
  idle: '', connecting: 'Connecting…', listening: 'Listening', thinking: 'Thinking…', speaking: 'Speaking',
  ended: 'Call ended', error: 'Call failed',
};
const CAPTIONS_KEY = 'vc-captions';

const mmss = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function useTicker(on) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return undefined;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** The orb: CSS variables written straight from requestAnimationFrame - no React render per frame. */
function Orb({ state, userLevel, aiLevel }) {
  const el = useRef(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    let raf = 0;
    let u = 0;
    let a = 0;
    const tick = () => {
      // Speech RMS sits around 0.02-0.2: a square root opens the quiet end so the orb moves with normal talk.
      const ut = Math.min(1, Math.sqrt(userLevel.current || 0) * 2.4);
      const at = Math.min(1, Math.sqrt(aiLevel() || 0) * 2.4);
      u += (ut - u) * (ut > u ? 0.45 : 0.12);
      a += (at - a) * (at > a ? 0.45 : 0.12);
      const s = stateRef.current;
      const lvl = s === 'speaking' ? a : s === 'listening' ? u : 0;
      if (el.current) {
        el.current.style.setProperty('--lvl', lvl.toFixed(3));
        el.current.style.setProperty('--u', u.toFixed(3));
        el.current.style.setProperty('--a', a.toFixed(3));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [userLevel, aiLevel]);
  return (
    <div ref={el} className={`vc-orb vc-orb--${state}`} aria-hidden="true">
      <span className="vc-orb-halo vc-orb-halo--2" />
      <span className="vc-orb-halo" />
      <span className="vc-orb-core" />
    </div>
  );
}

export function VoiceCallOverlay({ ctx, onClose, maxMinutes, lang, convId, title = 'Ask Command Center', onEvent }) {
  const [showCaptions, setShowCaptions] = useState(() => { try { return localStorage.getItem(CAPTIONS_KEY) !== '0'; } catch { return true; } });
  const [summary, setSummary] = useState(null);
  const call = useVoiceCall({
    maxMinutes, lang, convId, onEvent,
    onEnded: ({ durationMs, reason }) => setSummary({ durationMs, reason }),
  });
  const { state, error, notice, warning, muted, speaker, captions, startedAt, reconnecting, needsTap, start, end, toggleMute, toggleSpeaker, unlockAudio, userLevel, aiLevel } = call;
  const live = !['idle', 'ended', 'error'].includes(state);
  const now = useTicker(live && !!startedAt);
  const capEnd = useRef(null);
  const endBtn = useRef(null);

  useEffect(() => { start(ctx); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { capEnd.current?.scrollIntoView({ block: 'end' }); }, [captions, showCaptions]);
  useEffect(() => { endBtn.current?.focus(); }, []);
  // A finished call closes itself after a moment; a failed one waits for the user to read why.
  useEffect(() => {
    if (state !== 'ended') return undefined;
    const id = setTimeout(onClose, notice ? 3200 : 1400);
    return () => clearTimeout(id);
  }, [state, notice, onClose]);
  useEffect(() => {
    const k = (e) => { if (e.key === 'Escape') { if (live) end('hangup'); else onClose(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [live, end, onClose]);
  // Keep the page behind still while the call is up.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  const toggleCaptions = () => setShowCaptions((v) => {
    try { localStorage.setItem(CAPTIONS_KEY, v ? '0' : '1'); } catch { /* fine */ }
    return !v;
  });

  const shownState = reconnecting ? 'Reconnecting…' : muted && state === 'listening' ? 'Muted' : LABEL[state];
  const timer = state === 'ended' && summary ? mmss(summary.durationMs) : startedAt ? mmss(now - startedAt) : '00:00';

  return createPortal(
    <div className={`vc-root vc-state-${state}`} role="dialog" aria-modal="true" aria-label={`Voice call - ${title}`}
         onPointerDown={needsTap ? unlockAudio : undefined}>
      <div className="vc-shell">
        <header className="vc-top">
          <div className="vc-title">
            <span className="vc-name">{title}</span>
            <span className="vc-sub">
              <span className="vc-test">Preview</span>
              <span className="vc-timer" aria-label="Call time">{timer}</span>
            </span>
          </div>
          {!live && (
            <button type="button" className="vc-icon" onClick={onClose} aria-label="Close"><X size={22} /></button>
          )}
        </header>

        <div className="vc-stage">
          <div className="vc-orb-wrap">
            <Orb state={state} userLevel={userLevel} aiLevel={aiLevel} />
            <div className="vc-state" role="status" aria-live="polite">{shownState}</div>
            {state === 'error' && <p className="vc-error">{error}</p>}
            {state === 'ended' && notice && <p className="vc-note">{notice}</p>}
            {live && warning && <p className="vc-note" role="status">{warning}</p>}
            {live && needsTap && (
              <button type="button" className="vc-tap" onClick={unlockAudio}>Tap to turn on sound</button>
            )}
            {state === 'listening' && !captions.length && (
              <p className="vc-hint">Go ahead - ask about sale, stock, stores or plans. Hindi, English or Hinglish.</p>
            )}
          </div>

          {showCaptions && (live || captions.length > 0) && (
            <section className="vc-captions" aria-label="Captions" aria-live="polite">
              {captions.map((c) => (
                <p key={c.id} className={`vc-cap vc-cap--${c.who} ${c.final ? '' : 'vc-cap--interim'}`}>
                  <span className="vc-cap-who">{c.who === 'user' ? 'You' : 'Ask'}</span>
                  {c.text}
                </p>
              ))}
              <span ref={capEnd} />
            </section>
          )}
        </div>

        <footer className="vc-controls">
          {live ? (
            <>
              <button type="button" className={`vc-btn ${muted ? 'vc-btn--on' : ''}`} onClick={toggleMute} disabled={state === 'connecting'}
                      aria-pressed={muted} aria-label={muted ? 'Unmute' : 'Mute'}>
                {muted ? <MicOff size={24} /> : <Mic size={24} />}<span>{muted ? 'Unmute' : 'Mute'}</span>
              </button>
              <button type="button" className={`vc-btn ${speaker ? '' : 'vc-btn--on'}`} onClick={toggleSpeaker}
                      aria-pressed={speaker} aria-label={speaker ? 'Speaker on - switch to quiet' : 'Quiet - switch speaker on'}>
                {speaker ? <Volume2 size={24} /> : <Volume1 size={24} />}<span>{speaker ? 'Speaker' : 'Quiet'}</span>
              </button>
              <button type="button" className={`vc-btn ${showCaptions ? 'vc-btn--on' : ''}`} onClick={toggleCaptions}
                      aria-pressed={showCaptions} aria-label="Captions">
                <Subtitles size={24} /><span>Captions</span>
              </button>
              <button type="button" ref={endBtn} className="vc-btn vc-btn--end" onClick={() => end('hangup')} aria-label="End call">
                <PhoneOff size={26} /><span>End</span>
              </button>
            </>
          ) : state === 'error' ? (
            <>
              <button type="button" className="vc-btn vc-btn--call" onClick={() => start(createCallAudio())} aria-label="Try again">
                <Phone size={24} /><span>Try again</span>
              </button>
              <button type="button" ref={endBtn} className="vc-btn" onClick={onClose} aria-label="Close"><X size={24} /><span>Close</span></button>
            </>
          ) : null}
        </footer>
      </div>
    </div>,
    document.body,
  );
}

/** Header button that opens a call. The AudioContext is made inside this tap (iOS rule).
 *  onOpen: the page stops its own mic / read-aloud first - one owner of the audio at a time.
 *  onCallEvent: the call's turns for the page's chat thread (see useVoiceCall onEvent; useCallTranscript). */
export function VoiceCallButton({ className = '', size = 21, maxMinutes, lang, convId, title, disabled, onOpen, onCallEvent }) {
  const [ctx, setCtx] = useState(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => { setOpen(false); setCtx(null); }, []);
  return (
    <>
      <button type="button" className={className} disabled={disabled} aria-label="Start voice call" title="Voice call"
              onClick={() => { setCtx(createCallAudio()); onOpen?.(); setOpen(true); }}>
        <Phone size={size} strokeWidth={1.75} />
      </button>
      {open && <VoiceCallOverlay ctx={ctx} onClose={close} maxMinutes={maxMinutes} lang={lang} convId={convId} title={title} onEvent={onCallEvent} />}
    </>
  );
}
