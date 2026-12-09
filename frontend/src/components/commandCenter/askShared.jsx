import React, { useEffect, useRef, useState } from 'react';
import { Database } from 'lucide-react';
import { toHinglish } from '../../lib/hinglish';

/* Shared by the two Ask surfaces - the desktop panel (CcAskPanel) and the mobile app (pages/MobileAsk):
   the answer renderer, the "data used" disclosure, the workbook sheet chips, the suggested questions
   and the voice input. One implementation, so a fix to either reaches both. */

// English and Hinglish both work - the assistant answers in the style it is asked in.
export const SUGGESTED = [
  'Why is like-for-like down this month?',
  'Kal ki sale kitni thi aur LYSP se kaisi rahi?',
  'Top 10 stores by sale growth in EAST',
  'Kaunse division plan se peeche hain - stock ki wajah se ya demand ki?',
  'Excess stock kahan pada hai, aur kitna?',
  // Live MIS data (PO, TNA, SCM, allocation, loads...) - answered with a guarded read-only query.
  'Kitna PO pending hai aur kitna overdue? Top 10 vendors',
  'TNA mein kaunse stage par sabse zyada PO atke hain?',
  'Sale aur stock data kis date tak load hua hai?',
];

function inline(text, keyBase) {
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((p, i) => {
    if (/^\*\*[^*]+\*\*$/.test(p)) return <b key={`${keyBase}-${i}`}>{p.slice(2, -2)}</b>;
    if (/^`[^`]+`$/.test(p)) return <code key={`${keyBase}-${i}`} className="rounded-sm border border-neon-cyan/25 bg-neon-cyan/5 px-1 font-mono text-[12px] text-gold-ink">{p.slice(1, -1)}</code>;
    return <React.Fragment key={`${keyBase}-${i}`}>{p}</React.Fragment>;
  });
}

/* A small markdown subset: headings, bullets, numbered lists, tables, bold, inline code. */
export function Markdown({ text, className = 'text-[13px] leading-relaxed' }) {
  const lines = String(text || '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (/^\s*\|.*\|\s*$/.test(ln)) {
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i += 1; }
      const cells = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r))
        .map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
      out.push(
        <div key={`t${i}`} className="my-1.5 overflow-x-auto">
          <table className="hud-grid !w-auto text-[12px] tabular-nums">
            <tbody>
              {cells.map((r, ri) => (
                <tr key={ri} className={ri === 0 ? 'font-hud font-semibold uppercase tracking-[0.06em] text-content-secondary [&>td]:!border-b-neon-cyan/35' : ''}>
                  {r.map((c, ci) => <td key={ci} className={`!px-2 !py-0.5 ${ci ? 'text-right' : ''}`}>{inline(c, `${ri}-${ci}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*[-*•]\s+/.test(ln) || /^\s*\d+[.)]\s+/.test(ln)) {
      const items = [];
      const ordered = /^\s*\d+[.)]\s+/.test(ln);
      while (i < lines.length && (/^\s*[-*•]\s+/.test(lines[i]) || /^\s*\d+[.)]\s+/.test(lines[i]))) {
        items.push(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, '')); i += 1;
      }
      const L = ordered ? 'ol' : 'ul';
      out.push(<L key={`l${i}`} className={`my-1 space-y-0.5 pl-5 ${ordered ? 'list-decimal' : 'list-disc'}`}>{items.map((t, k) => <li key={k}>{inline(t, `li${i}-${k}`)}</li>)}</L>);
      continue;
    }
    if (/^#{1,4}\s+/.test(ln)) {
      out.push(<div key={`h${i}`} className="mt-2 font-hud text-[14px] font-semibold tracking-[0.04em] text-content">{inline(ln.replace(/^#+\s+/, ''), `h${i}`)}</div>);
    } else if (ln.trim()) {
      out.push(<p key={`p${i}`} className="my-1">{inline(ln, `p${i}`)}</p>);
    }
    i += 1;
  }
  return <div className={className}>{out}</div>;
}

export function SheetChips({ sheets }) {
  if (!sheets?.length) return null;
  const cls = (s) => (s === 'Filled' ? 'border-success/30 bg-success/10 text-success'
    : s === 'Failed' ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warning/30 bg-warning/10 text-warning');
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {sheets.map((s) => <span key={s.sheet} className={`rounded-full border px-2 py-0.5 font-hud text-[11.5px] font-semibold ${cls(s.status)}`}>{s.sheet}: {s.status}</span>)}
    </div>
  );
}

/* The live queries behind one answer - which tables, how many rows, and the exact SQL (collapsed). */
export function DataUsed({ queries }) {
  if (!queries?.length) return null;
  return (
    <details className="mt-2 rounded-md border border-line bg-card/70 px-2 py-1 text-[11.5px] dark:border-line-strong/60 dark:bg-base/50">
      <summary className="cursor-pointer select-none font-hud text-[12px] font-semibold uppercase tracking-[0.08em] text-content-secondary hover:text-accent">
        <Database size={12} className="mr-1 inline text-gold-ink" aria-hidden="true" />
        Data used · {queries.length} live {queries.length === 1 ? 'query' : 'queries'}
      </summary>
      <div className="mt-1 space-y-2 pb-1">
        {queries.map((q, i) => (
          <div key={i}>
            <div className="text-content-body">{q.purpose || 'Query'}</div>
            <div className={q.error ? 'text-danger' : 'text-content-muted'}>
              {q.error ? `Failed: ${q.error}` : `${(q.tables || []).map((t) => t.split('.').slice(1).join('.')).join(', ')} · ${Number(q.rows || 0).toLocaleString('en-IN')} rows · ${((q.ms || 0) / 1000).toFixed(1)} s`}
            </div>
            <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-sm border border-line bg-subtle p-1.5 text-[11px] text-content-body dark:border-line-strong/50">{q.sql}</pre>
          </div>
        ))}
      </div>
    </details>
  );
}

const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

/* Which mic the Ask screens use (owner, 09-Dec-2026):
   - Android and desktop (Windows / Linux): the device's own recogniser - words appear at once, no server wait.
   - Apple (iPhone, iPad, Mac): the server - Sarvam, then Gemini; the device's own recogniser only if both fail.
   A browser with no recogniser of its own (e.g. Firefox) uses the server too. */
const IS_APPLE = typeof navigator !== 'undefined' && (/iPhone|iPad|iPod|Macintosh|Mac OS X/.test(navigator.userAgent || '')
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
export const DEVICE_MIC_FIRST = !!SpeechRec && !IS_APPLE;

// Chrome's speech recognition sends the audio to Google's speech service and reports failures
// only through onerror codes. Every code becomes a sentence here - a mic that just goes quiet
// (what this did before 30-Oct-2026) gives the user nothing to act on.
/* Sarvam out of credit (08-Dec-2026): the server says so (ask_stt status "down": "credit", or a 402 on a
   question); the screens then use the phone's own recogniser for the rest of the visit and say why. */
export const STT_CREDIT_MSG = "Sarvam voice credit is used up - the mic is using your phone's own speech recognition for now.";

const VOICE_ERR = {
  'not-allowed': 'Microphone permission is blocked - allow the microphone for this site in the browser settings.',
  'service-not-allowed': 'The browser blocked speech recognition on this site - allow the microphone in site settings.',
  'audio-capture': 'No microphone found - check that one is connected and selected.',
  'no-speech': 'Did not hear anything - check the right microphone is selected and speak right after tapping the mic.',
  network: 'The speech service could not be reached. Chrome sends voice to Google\'s speech servers - your network may block them. Type the question instead, or ask IT to allow it.',
  'language-not-supported': 'This voice language is not available in this browser - switch English / Hinglish and try again.',
};

/* Voice input. Hinglish (recognised with hi-IN, shown in Roman via toHinglish) is the default: it hears
   Hinglish speech well, while en-IN turns it into nonsense English. No Devanagari is ever shown.

   SECOND-USE FIX (30-Oct-2026): every session has an id, a new one aborts and detaches the old one first,
   stale events are ignored, and a stop that Chrome never acknowledges is force-reset after 1.5 s.
   REPEATED PERMISSION PROMPT FIX (30-Oct-2026): the first mic click opens the microphone ONCE
   (getUserMedia) and holds it until releaseMic(): an active capture keeps a one-time grant alive, so
   later sessions start instantly with no prompt. Released on unmount.

   NOTE: continuous and keepStream:false are OPT-IN and UNPROVEN on real phones - turned on for /m on
   03-Dec-2026 they stopped voice working there, so /m runs with both off. Test on a real iPhone and
   Android before turning them on anywhere.

   VOICE CHAT (03-Dec-2026, mobile Ask - "bol kuch raha, likh kuch aur raha"):
   - continuous: true keeps listening through pauses until finish() / cancel(); a recogniser that ends on
     its own (Android stops after a short silence) is restarted with what was heard kept, so a sentence is
     no longer cut at the first pause.
   - Android Chrome repeats the whole text so far inside each new result; assemble() drops the repeats
     (they showed up as doubled words).
   - keepStream: false releases the getUserMedia capture right after the permission check: on Android a
     held capture competes with the recogniser for the microphone and garbles what it hears.
   - cancel() throws away what was heard and puts the box back as it was; relang() switches the
     language mid-sentence; onSpeech() fires on every result (the caller's silence timer). */
const assemble = (results) => {
  let fin = '';
  let interim = '';
  for (const r of Array.from(results || [])) {
    const t = (r?.[0]?.transcript || '').trim();
    if (!t) continue;
    if (!r.isFinal) { interim = interim ? `${interim} ${t}` : t; continue; }
    const a = fin.toLowerCase(); const l = t.toLowerCase();
    if (a && l.startsWith(a)) fin = t;            // Android: the whole text again, plus the new words
    else if (a && a.endsWith(l)) { /* a repeat */ }
    else fin = fin ? `${fin} ${t}` : t;
  }
  if (interim && fin && interim.toLowerCase().startsWith(fin.toLowerCase())) interim = interim.slice(fin.length).trim();
  return [fin, interim].filter(Boolean).join(' ');
};
const join = (...parts) => parts.map((p) => (p || '').trim()).filter(Boolean).join(' ');

export function useAskVoice({ text, setText, onDone, onSpeech, continuous = false, keepStream = true, maxMs = 60000 }) {
  // onDone(finalText): optional - called once when a session ends having heard something.
  const onDoneRef = useRef(onDone);
  const onSpeechRef = useRef(onSpeech);
  useEffect(() => { onDoneRef.current = onDone; onSpeechRef.current = onSpeech; }, [onDone, onSpeech]);
  const [listening, setListening] = useState(false);
  // ready: the microphone is really recording. iPhone takes ~0.5 s after the tap; words said before that are
  // lost ("H B five" arrived as "bi five", 03-Dec-2026) - the screen says "wait" until it is true.
  const [ready, setReady] = useState(false);
  const [lang, setLangState] = useState(() => {
    try { return window.localStorage.getItem('cc-voice-lang') || 'hi-IN'; } catch { return 'hi-IN'; }
  });
  const langRef = useRef(lang);
  const setLang = (v) => {
    langRef.current = v;
    setLangState(v);
    try { window.localStorage.setItem('cc-voice-lang', v); } catch { /* storage blocked - keep in memory */ }
  };
  const [voiceMsg, setVoiceMsg] = useState(null);   // { kind: 'info' | 'error', text } - what the mic is doing
  const recRef = useRef(null);
  const recId = useRef(0);
  const sessRef = useRef(null);   // { id, before, kept, seg, heard, finishing, done, startedAt }
  const textRef = useRef('');
  useEffect(() => { textRef.current = text; }, [text]);
  const micStreamRef = useRef(null);
  const voiceOk = !!SpeechRec && typeof window !== 'undefined' && window.isSecureContext;

  const killRec = () => {
    const old = recRef.current;
    recRef.current = null;
    if (old) {
      old.onstart = null; old.onaudiostart = null; old.onresult = null; old.onerror = null; old.onend = null;
      try { old.abort(); } catch { /* already ended */ }
    }
  };
  const releaseMic = () => {
    recId.current += 1;
    sessRef.current = null;
    killRec();
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    setListening(false);
  };
  // Ends the current session (sending, closing) so the next mic tap always starts clean.
  const stopVoice = () => { recId.current += 1; sessRef.current = null; killRec(); setListening(false); setVoiceMsg(null); };
  useEffect(() => () => {
    recId.current += 1;
    try { recRef.current?.abort(); } catch { /* gone */ }
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  const micError = (e) => {
    setVoiceMsg({ kind: 'error', text: e?.name === 'NotAllowedError'
      ? 'Microphone permission was refused - allow the microphone for this site, then reload.'
      : `Could not open the microphone: ${e?.message || e}` });
    return false;
  };
  const ensureMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia) return true;
    if (!keepStream) {
      try {
        const p = await navigator.permissions?.query({ name: 'microphone' });
        if (p?.state === 'granted') return true;
      } catch { /* query not supported - ask below */ }
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());   // only the permission; the recogniser opens the mic itself
        return true;
      } catch (e) { return micError(e); }
    }
    const live = micStreamRef.current && micStreamRef.current.getAudioTracks().some((t) => t.readyState === 'live');
    if (live) return true;
    try {
      micStreamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      return true;
    } catch (e) { return micError(e); }
  };

  // The session is over: hand over what was heard (once).
  const complete = (id) => {
    const s = sessRef.current;
    if (!s || s.id !== id || s.done) return;
    s.done = true;
    killRec();
    setListening(false);
    const heard = toHinglish(join(s.kept, s.seg));
    if (!heard) { setText(s.before); setVoiceMsg({ kind: 'error', text: VOICE_ERR['no-speech'] }); return; }
    const full = join(s.before, heard);
    setText(full);
    if (onDoneRef.current) { setVoiceMsg(null); onDoneRef.current(full); return; }
    setVoiceMsg({ kind: 'info', text: 'Got it - check the text, then send.' });
  };

  // One recogniser run inside a session; continuous sessions chain several.
  const run = (id) => {
    const s = sessRef.current;
    if (!s || s.id !== id) return false;
    const rec = new SpeechRec();
    rec.lang = langRef.current;
    rec.interimResults = true;
    rec.continuous = continuous;
    rec.maxAlternatives = 1;
    let failed = false;
    const live = () => recId.current === id && recRef.current === rec;
    setReady(false);
    const isReady = () => { if (live()) setReady(true); };
    rec.onaudiostart = isReady;   // audio capture has begun - the earliest safe moment to speak
    rec.onstart = () => {
      if (!('onaudiostart' in rec)) isReady();
      setTimeout(isReady, 1200);   // a phone that never reports audiostart
      if (live() && !s.heard) setVoiceMsg({ kind: 'info', text: langRef.current === 'hi-IN' ? 'Sun rahe hain… Hinglish mein boliye' : 'Listening… speak in English' });
    };
    rec.onresult = (ev) => {
      if (!live()) return;
      setReady(true);
      s.seg = assemble(ev.results);
      const heard = join(s.kept, s.seg);
      s.heard = s.heard || !!heard;
      setText(join(s.before, toHinglish(heard)));
      onSpeechRef.current?.();
    };
    rec.onerror = (ev) => {
      if (!live()) return;
      // In a continuous session a quiet spell is not an error - onend starts the next run.
      if (continuous && !s.finishing && ev.error === 'no-speech') return;
      if (ev.error === 'aborted') return;
      failed = true;
      s.done = true;
      setListening(false);
      // The code goes on the end so a user can report exactly what the browser said.
      setVoiceMsg({ kind: 'error', text: VOICE_ERR[ev.error] ? `${VOICE_ERR[ev.error]} (${ev.error})` : `Voice input failed (${ev.error}). Type the question instead.` });
    };
    rec.onend = () => {
      if (!live()) return;
      recRef.current = null;
      if (failed) return;
      const age = Date.now() - s.startedAt;
      // Keep listening: nothing heard yet gets 8 s, a sentence in progress up to maxMs.
      if (continuous && !s.finishing && age < maxMs && (s.heard || age < 8000)) {
        s.kept = join(s.kept, s.seg); s.seg = '';
        if (run(id)) return;
      }
      complete(id);
    };
    recRef.current = rec;
    try { rec.start(); return true; } catch (e) {
      recRef.current = null;
      setListening(false);
      setVoiceMsg({ kind: 'error', text: `Could not start voice input: ${e.message}` });
      return false;
    }
  };

  // Graceful stop: the recogniser delivers what it heard, then the session completes.
  const finish = () => {
    const s = sessRef.current;
    if (!s || s.done) return;
    s.finishing = true;
    const id = s.id;
    if (recRef.current) { try { recRef.current.stop(); } catch { /* already ended */ } } else complete(id);
    setTimeout(() => complete(id), 1500);   // Chrome sometimes never sends onend
  };
  // Throw away this session's words: the box goes back to what it held before the mic.
  const cancel = () => {
    const s = sessRef.current;
    recId.current += 1;
    sessRef.current = null;
    killRec();
    setListening(false);
    setVoiceMsg(null);
    if (s) setText(s.before);
  };
  // Switch language mid-session: keep the words so far, carry on listening in the new language.
  const relang = (v) => {
    setLang(v);
    const s = sessRef.current;
    if (!s || s.done || !recRef.current) return;
    s.kept = join(s.kept, s.seg); s.seg = '';
    killRec();
    run(s.id);
  };
  const toggleMic = async () => {
    if (!voiceOk) return;
    if (listening) { finish(); return; }
    await start();
  };
  // Returns { started, waitedMs } - waitedMs is how long the microphone permission took (a prompt shown).
  // fresh: ignore what the box holds (the caller just cleared it, and the ref may not have caught up).
  const start = async ({ fresh = false } = {}) => {
    if (!voiceOk) return { started: false, waitedMs: 0 };
    killRec();
    sessRef.current = null;
    const t0 = Date.now();
    setVoiceMsg({ kind: 'info', text: 'Opening the microphone…' });
    if (!(await ensureMic())) return { started: false, waitedMs: Date.now() - t0 };
    const waitedMs = Date.now() - t0;
    const id = ++recId.current;
    sessRef.current = { id, before: fresh ? '' : (textRef.current || ''), kept: '', seg: '', heard: false, finishing: false, done: false, startedAt: Date.now() };
    setListening(true);
    setVoiceMsg({ kind: 'info', text: 'Starting the microphone…' });
    if (!run(id)) { sessRef.current = null; return { started: false, waitedMs }; }
    if (continuous) setTimeout(() => { if (sessRef.current?.id === id) finish(); }, maxMs);
    return { started: true, waitedMs };
  };

  return { voiceOk, listening, ready, lang, setLang, relang, voiceMsg, setVoiceMsg, toggleMic, start, finish, cancel, stopVoice, releaseMic };
}

/* Voice input through Sarvam (04-Dec-2026, mobile Ask first). The phone RECORDS the question and the server
   writes it down (ml-engine app/api/ask_stt.py, saaras:v4, Roman-script Hinglish). Same interface as
   useAskVoice, so a screen can swap one for the other; the browser recogniser stays the fallback.
   - No live words while speaking: the text arrives ~1-2 s after the question ends.
   - Hands-free end: a level meter (Web Audio) calls onSpeech() while there is voice, so the caller's
     silence timer works as before. Nothing heard in 8 s ends the session without sending anything.
   - The microphone is opened per question and released straight after - an open capture keeps iPhone
     audio in record mode, which silenced the read-aloud answer (04-Dec-2026).
   - Sarvam's sync API takes 30 s; recording stops itself at maxMs (28 s) and sends what it has.
   - lang / setLang can come from outside (the screen's language switch); it is sent as a hint.
   - autoStopMs: the hook ends the question itself after that much quiet (desktop panel, which has no
     silence timer of its own); 0 leaves it to the caller's onSpeech timer (mobile). */
const RecorderOk = typeof window !== 'undefined' && 'MediaRecorder' in window && !!navigator.mediaDevices?.getUserMedia;
const isIOSDevice = typeof navigator !== 'undefined'
  && (/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const pickMime = () => ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
  .find((t) => { try { return window.MediaRecorder.isTypeSupported?.(t); } catch { return false; } }) || '';

export function useSarvamVoice({ text, setText, onDone, onSpeech, onFail, transcribe, lang: langIn, setLang: setLangIn, maxMs = 28000, autoStopMs = 0 }) {
  const cb = useRef({});
  useEffect(() => { cb.current = { onDone, onSpeech, onFail, transcribe }; }, [onDone, onSpeech, onFail, transcribe]);
  const textRef = useRef('');
  useEffect(() => { textRef.current = text; }, [text]);
  const [ownLang, setOwnLang] = useState(() => { try { return window.localStorage.getItem('cc-voice-lang') || 'hi-IN'; } catch { return 'hi-IN'; } });
  const lang = langIn || ownLang;
  const setLang = setLangIn || ((v) => { setOwnLang(v); try { window.localStorage.setItem('cc-voice-lang', v); } catch { /* memory only */ } });
  const langRef = useRef(lang);
  useEffect(() => { langRef.current = lang; }, [lang]);
  const [listening, setListening] = useState(false);
  const [ready, setReady] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceMsg, setVoiceMsg] = useState(null);
  const [lastDiag, setLastDiag] = useState(null);   // the last recording: seconds, size, level, what came back
  // { rec, stream, chunks, ctx, meter, timers, before, heard, meterOk, finishing, done, cancelled, abort }
  const sess = useRef(null);
  const voiceOk = RecorderOk && typeof window !== 'undefined' && window.isSecureContext;

  const teardown = (s) => {
    clearInterval(s.meter); clearTimeout(s.quietT); clearTimeout(s.capT); clearTimeout(s.readyT);
    try { s.ctx?.close(); } catch { /* closed */ }
    s.stream?.getTracks().forEach((t) => t.stop());
    if (s.meterStream && s.meterStream !== s.stream) s.meterStream.getTracks().forEach((t) => t.stop());
  };
  const kill = (s) => {
    if (!s) return;
    s.cancelled = true;
    s.abort?.abort();
    try { if (s.rec && s.rec.state !== 'inactive') s.rec.stop(); } catch { /* stopped */ }
    teardown(s);
  };
  useEffect(() => () => kill(sess.current), []);   // eslint-disable-line react-hooks/exhaustive-deps

  // Throw away this question: the box goes back to what it held before the mic.
  const cancel = () => {
    const s = sess.current; sess.current = null;
    kill(s);
    setListening(false); setReady(false); setTranscribing(false); setVoiceMsg(null);
    if (s) setText(s.before);
  };
  // End the session quietly (sending, clearing, speaking an answer).
  const stopVoice = () => {
    const s = sess.current; sess.current = null;
    kill(s);
    setListening(false); setReady(false); setTranscribing(false); setVoiceMsg(null);
  };
  const releaseMic = stopVoice;   // nothing is held between questions
  const relang = (v) => setLang(v);   // the hint is read when the recording is sent

  const upload = async (s) => {
    if (s.done) return;
    s.done = true;
    teardown(s);
    if (s.cancelled || sess.current !== s) return;
    if (s.meterOk && !s.heard) {
      sess.current = null; setText(s.before);
      setVoiceMsg({ kind: 'error', text: VOICE_ERR['no-speech'] });
      return;
    }
    const blob = new Blob(s.chunks, { type: s.rec?.mimeType || s.chunks[0]?.type || 'audio/webm' });
    const diag = { sec: Math.round((Date.now() - s.startedAt) / 100) / 10, kb: Math.round(blob.size / 102.4) / 10, mime: blob.type,
                   peak: Math.round((s.peak || 0) * 1000) / 1000, ios: isIOSDevice };
    setTranscribing(true);
    setVoiceMsg({ kind: 'info', text: 'Likh rahe hain… · Writing down your question' });
    s.abort = new AbortController();
    try {
      const r = await cb.current.transcribe(blob, langRef.current, { signal: s.abort.signal, diag });
      setLastDiag({ ...diag, heard: r?.text || '', at: new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) });
      if (sess.current !== s) return;
      sess.current = null;
      const heard = toHinglish(String(r?.text || '').trim());
      if (!heard) { setText(s.before); setVoiceMsg({ kind: 'error', text: VOICE_ERR['no-speech'] }); return; }
      const full = join(s.before, heard);
      setText(full);
      setVoiceMsg(null);
      if (cb.current.onDone) cb.current.onDone(full);
      else setVoiceMsg({ kind: 'info', text: 'Got it - check the text, then send.' });
    } catch (e) {
      if (sess.current !== s || e?.code === 'ERR_CANCELED' || e?.name === 'CanceledError') return;
      sess.current = null;
      setText(s.before);
      const why = e?.response?.data?.error || e?.message || 'no answer';
      const credit = e?.response?.status === 402 || e?.response?.data?.code === 'credit';
      setVoiceMsg(credit
        ? { kind: 'error', text: `${STT_CREDIT_MSG} Please ask that question again.` }
        : { kind: 'error', text: `Could not write down the question: ${why}` });
      cb.current.onFail?.(credit ? 'credit' : why, e?.response?.status);
    } finally {
      setTranscribing(false);
    }
  };

  // Graceful stop: the recorder hands over the audio, then it is sent.
  const finish = () => {
    const s = sess.current;
    if (!s || s.finishing) return;
    s.finishing = true;
    setListening(false); setReady(false);
    clearInterval(s.meter);
    try { if (s.rec.state !== 'inactive') s.rec.stop(); else upload(s); } catch { upload(s); }
    setTimeout(() => upload(s), 2000);   // a recorder that never reports onstop
  };

  // Returns { started, waitedMs } like useAskVoice.start - waitedMs is how long the mic permission took.
  const start = async ({ fresh = false } = {}) => {
    if (!voiceOk) return { started: false, waitedMs: 0 };
    stopVoice();
    const t0 = Date.now();
    setVoiceMsg({ kind: 'info', text: 'Opening the microphone…' });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(isIOSDevice ? { audio: true }
        : { audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (e) {
      setVoiceMsg({ kind: 'error', text: e?.name === 'NotAllowedError'
        ? 'Microphone permission was refused - allow the microphone for this site, then reload.'
        : `Could not open the microphone: ${e?.message || e}` });
      return { started: false, waitedMs: Date.now() - t0 };
    }
    const waitedMs = Date.now() - t0;
    let rec;
    try {
      const mime = pickMime();
      rec = new window.MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      setVoiceMsg({ kind: 'error', text: `This phone cannot record here: ${e?.message || e}` });
      cb.current.onFail?.('recorder', 0);
      return { started: false, waitedMs };
    }
    const s = { rec, stream, chunks: [], before: fresh ? '' : (textRef.current || ''), heard: false, meterOk: false, finishing: false, done: false, cancelled: false, startedAt: Date.now(), peak: 0 };
    sess.current = s;
    rec.ondataavailable = (ev) => { if (ev.data?.size) s.chunks.push(ev.data); };
    rec.onstop = () => upload(s);
    const isReady = () => {
      if (sess.current !== s || s.finishing) return;
      setReady(true);
      setVoiceMsg({ kind: 'info', text: langRef.current === 'hi-IN' ? 'Sun rahe hain… Hinglish mein boliye' : 'Listening… speak in English' });
    };
    rec.onstart = isReady;
    s.readyT = setTimeout(isReady, isIOSDevice ? 1200 : 700);   // a phone that never reports onstart
    // Level meter: voice above the room's own noise floor counts as speech.
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      ctx.resume?.();
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      s.meterStream = isIOSDevice && stream.clone ? stream.clone() : stream;
      ctx.createMediaStreamSource(s.meterStream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      let floor = 1;
      s.ctx = ctx;
      s.meter = setInterval(() => {
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (let k = 0; k < buf.length; k += 1) { const d = (buf[k] - 128) / 128; sum += d * d; }
        const rms = Math.sqrt(sum / buf.length);
        if (rms > 0) s.meterOk = true;
        floor = Math.min(floor * 1.01, Math.max(rms, 0.001));   // drifts up slowly, drops at once
        if (rms > s.peak) s.peak = rms;
        // iPhone (04-Dec-2026): its mic level is far lower than Android's - a fixed 0.02 bar took only the first
        // word as speech, so hands-free ended 2 s later ("hii", "di"). Voice = well above the room's own floor.
        if (rms > Math.max(0.006, floor * 2.5)) { s.heard = true; s.lastVoice = Date.now(); cb.current.onSpeech?.(); }
        else if (autoStopMs && s.heard && Date.now() - s.lastVoice > autoStopMs) finish();
      }, 100);
    } catch { /* no meter: the user ends with ✓ or by letting go */ }
    s.quietT = setTimeout(() => {
      if (sess.current === s && !s.heard && s.meterOk) { cancel(); setVoiceMsg({ kind: 'error', text: VOICE_ERR['no-speech'] }); }
    }, 8000);
    s.capT = setTimeout(() => { if (sess.current === s) finish(); }, maxMs);
    try { rec.start(); } catch (e) {
      sess.current = null; teardown(s);
      setVoiceMsg({ kind: 'error', text: `Could not start recording: ${e?.message || e}` });
      return { started: false, waitedMs };
    }
    setListening(true); setReady(false);
    return { started: true, waitedMs };
  };

  const toggleMic = async () => {
    if (!voiceOk || transcribing) return;
    if (listening) { finish(); return; }
    await start();
  };

  return { voiceOk, listening, ready, transcribing, live: false, toggleMic, lastDiag, lang, setLang, relang, voiceMsg, setVoiceMsg, start, finish, cancel, stopVoice, releaseMic };
}
