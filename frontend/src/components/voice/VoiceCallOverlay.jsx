import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioLines, Check, Mic, MicOff, Phone, PhoneOff, Subtitles, Volume1, Volume2, X } from 'lucide-react';
import { createCallAudio, useVoiceCall } from './useVoiceCall';
import { AuthContext } from '../../contexts/useAuth';
import './voiceCall.css';

/* ── Voice Call (07-Dec-2026) ────────────────────────────────────────────────────────────
   A hands-free call with the Ask assistant - "V2 Ask", V2 Retail's own voice assistant (08-Dec look).
   <VoiceCallButton> sits in the chat header (mobile /m and the desktop Ask panel); it opens the full-screen
   call (<VoiceCallOverlay>, a portal on <body>).
   The look (08-Dec-2026, "V2 Retail Siri"): a glow runs round the edge of the screen and the V2 bag - a
   rounded square with its handle, filled with fluid colour blobs - sits above the buttons; both follow the
   live audio in V2 colours only: red / pink / rose while the caller talks, red / coral / amber while V2 Ask
   answers, the colours swirling inside the bag while it thinks. What the caller says
   is shown in large type, the answer in a frosted card; older lines fade. Mute / Speaker / Captions / End.
   Phones: stacked (words, orb, buttons); wide screens: orb left, words right. */

const LABEL = {
  idle: '', connecting: 'Connecting…', listening: 'Listening…', thinking: 'Thinking…', speaking: 'V2 Ask',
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
// The V2 Retail logo (public/favicon.svg): the bag's handle and the white V and 2.
const BAG_HANDLE = 'M26.5 29.3V23.5a23.5 23.5 0 0 1 47 0v5.8h-9v-5.8a14.5 14.5 0 0 0-29 0v5.8z';
const V2_V = 'M20.6 49 33.4 91.6 46.2 49';
const V2_2 = 'M57.8 57.4c1.6-5.8 6-9.4 11.1-9.4 6 0 10.6 4.8 10.6 10.7 0 4.2-2.4 8-6 9.8l-10.7 5.4c-3.3 1.7-4.9 4.9-4.9 8.1v7.6h21.6';

function Orb({ state, userLevel, aiLevel }) {
  const el = useRef(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    let raf = 0;
    const host = el.current?.closest('.vc-root') || el.current;   // the edge glow reads the same levels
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
      if (host) {
        host.style.setProperty('--lvl', lvl.toFixed(3));
        host.style.setProperty('--u', u.toFixed(3));
        host.style.setProperty('--a', a.toFixed(3));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [userLevel, aiLevel]);
  return (
    // The orb is the V2 Retail logo itself (08-Dec-2026): the logo's handle and bag, in its proportions, solid V2
    // red, with the white V2 in the middle - the colours move as light inside the bag, behind the letters.
    <div ref={el} className={`vc-orb vc-orb--${state}`} aria-hidden="true">
      <span className="vc-orb-halo" />
      <svg className="vc-orb-handle" viewBox="0 0 100 104"><path d={BAG_HANDLE} /></svg>
      <span className="vc-orb-ball">
        <i className="vc-blob vc-blob--1" />
        <i className="vc-blob vc-blob--2" />
        <i className="vc-blob vc-blob--3" />
        <i className="vc-blob vc-blob--4" />
        <i className="vc-orb-gloss" />
        <svg className="vc-orb-v2" viewBox="0 29.3 100 74.7">
          <path d={V2_V} /><path d={V2_2} />
        </svg>
      </span>
    </div>
  );
}

/** V2 Retail's bag, small, for the call's top bar. */
function V2Mark() {
  return (
    <svg className="vc-mark" viewBox="0 0 100 104" aria-hidden="true">
      <path fill="#E31E25" d={BAG_HANDLE} />
      <rect fill="#E31E25" x="0" y="29.3" width="100" height="74.7" rx="6" />
      <g fill="none" stroke="#fff" strokeWidth="8.6" strokeLinecap="round" strokeLinejoin="round">
        <path d={V2_V} />
        <path d={V2_2} />
      </g>
    </svg>
  );
}

function firstNameOf(user) {
  const n = String(user?.full_name || user?.username || '').trim().split(/\s+/)[0];
  return n && n.length <= 20 && !/[\d@._]/.test(n) ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : '';
}

export function VoiceCallOverlay({ ctx, onClose, maxMinutes, lang, convId, title = 'V2 Ask', onEvent }) {
  const firstName = firstNameOf(useContext(AuthContext)?.user);   // no provider: no name, no crash
  const [showCaptions, setShowCaptions] = useState(() => { try { return localStorage.getItem(CAPTIONS_KEY) !== '0'; } catch { return true; } });
  const [summary, setSummary] = useState(null);
  const call = useVoiceCall({
    maxMinutes, lang, convId, onEvent,
    onEnded: ({ durationMs, reason }) => setSummary({ durationMs, reason }),
  });
  const { state, error, notice, warning, muted, speaker, captions, startedAt, reconnecting, needsTap, voices, voice,
    start, end, toggleMute, toggleSpeaker, unlockAudio, chooseVoice, userLevel, aiLevel } = call;
  const [picking, setPicking] = useState(false);
  const current = voices.find((v) => v.id === voice);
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
      <span className="vc-edge" aria-hidden="true" />
      <span className="vc-edge vc-edge--bloom" aria-hidden="true" />
      <div className="vc-shell">
        <header className="vc-top">
          <div className="vc-brand">
            <V2Mark />
            <span className="vc-name">V2 Ask</span>
          </div>
          {live && voices.length > 1 && (
            <button type="button" className="vc-voice" onClick={() => setPicking((p) => !p)} aria-expanded={picking}
                    aria-label={`Voice: ${current?.name || 'default'}. Change voice`}>
              <AudioLines size={15} /><span>{current?.name || 'Voice'}</span>
            </button>
          )}
          <span className="vc-timer" aria-label="Call time">{timer}</span>
          {!live ? (
            <button type="button" className="vc-icon" onClick={onClose} aria-label="Close"><X size={20} /></button>
          ) : <span className="vc-icon-space" />}
        </header>

        {picking && live && (
          <div className="vc-voices" role="dialog" aria-label="Choose a voice">
            {[['female', 'Female voices'], ['male', 'Male voices']].map(([g, label]) => {
              const list = voices.filter((v) => v.gender === g);
              return list.length ? (
                <div key={g} className="vc-voices-group">
                  <div className="vc-voices-label">{label}</div>
                  <div className="vc-voices-row">
                    {list.map((v) => (
                      <button key={v.id} type="button" className={`vc-chip ${v.id === voice ? 'vc-chip--on' : ''}`}
                              aria-pressed={v.id === voice} onClick={() => { chooseVoice(v.id); setPicking(false); }}>
                        {v.id === voice && <Check size={14} />}{v.name}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null;
            })}
            <p className="vc-voices-note">Kept on this device. The new voice says hello, then answers in it.</p>
          </div>
        )}

        <div className="vc-stage">
          <section className="vc-talk" aria-label="Captions" aria-live="polite">
            {state === 'error' && <p className="vc-error">{error}</p>}
            {state === 'ended' && notice && <p className="vc-note">{notice}</p>}
            {live && warning && <p className="vc-note" role="status">{warning}</p>}
            {live && needsTap && (
              <button type="button" className="vc-tap" onClick={unlockAudio}>Tap to turn on sound</button>
            )}
            {showCaptions && captions.length > 0 ? (
              <div className="vc-captions">
                {captions.map((c) => (
                  <p key={c.id} className={`vc-cap vc-cap--${c.who} ${c.final ? '' : 'vc-cap--interim'}`}>{c.text}</p>
                ))}
                <span ref={capEnd} />
              </div>
            ) : live && state !== 'connecting' && !captions.length ? (
              <p className="vc-greet">
                <span>Namaste{firstName ? `, ${firstName}` : ''}.</span>
                <span className="vc-greet-sub">Sale, stock, stores ya plan - kuch bhi poochiye.</span>
              </p>
            ) : null}
          </section>

          <div className="vc-orb-wrap">
            <Orb state={state} userLevel={userLevel} aiLevel={aiLevel} />
            <div className="vc-state" role="status" aria-live="polite">{shownState}</div>
          </div>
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
