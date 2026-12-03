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

// Chrome's speech recognition sends the audio to Google's speech service and reports failures
// only through onerror codes. Every code becomes a sentence here - a mic that just goes quiet
// (what this did before 30-Oct-2026) gives the user nothing to act on.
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
   later sessions start instantly with no prompt. Released on unmount. */
export function useAskVoice({ text, setText, onDone }) {
  // onDone(finalText): optional - called once when a session ends having heard something (push-to-talk sends it).
  const onDoneRef = useRef(onDone);
  useEffect(() => { onDoneRef.current = onDone; }, [onDone]);
  const [listening, setListening] = useState(false);
  const [lang, setLangState] = useState(() => {
    try { return window.localStorage.getItem('cc-voice-lang') || 'hi-IN'; } catch { return 'hi-IN'; }
  });
  const setLang = (v) => {
    setLangState(v);
    try { window.localStorage.setItem('cc-voice-lang', v); } catch { /* storage blocked - keep in memory */ }
  };
  const [voiceMsg, setVoiceMsg] = useState(null);   // { kind: 'info' | 'error', text } - what the mic is doing
  const recRef = useRef(null);
  const recId = useRef(0);
  const textRef = useRef('');
  useEffect(() => { textRef.current = text; }, [text]);
  const micStreamRef = useRef(null);
  const voiceOk = !!SpeechRec && typeof window !== 'undefined' && window.isSecureContext;

  const killRec = () => {
    const old = recRef.current;
    recRef.current = null;
    if (old) {
      old.onstart = null; old.onresult = null; old.onerror = null; old.onend = null;
      try { old.abort(); } catch { /* already ended */ }
    }
  };
  const releaseMic = () => {
    recId.current += 1;
    killRec();
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    setListening(false);
  };
  // Ends the current session (sending, closing) so the next mic tap always starts clean.
  const stopVoice = () => { recId.current += 1; killRec(); setListening(false); setVoiceMsg(null); };
  useEffect(() => () => {
    recId.current += 1;
    try { recRef.current?.abort(); } catch { /* gone */ }
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  const ensureMic = async () => {
    const live = micStreamRef.current && micStreamRef.current.getAudioTracks().some((t) => t.readyState === 'live');
    if (live || !navigator.mediaDevices?.getUserMedia) return true;
    try {
      micStreamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      return true;
    } catch (e) {
      setVoiceMsg({ kind: 'error', text: e?.name === 'NotAllowedError'
        ? 'Microphone permission was refused - allow the microphone for this site, then reload.'
        : `Could not open the microphone: ${e?.message || e}` });
      return false;
    }
  };

  // Graceful stop: the recogniser delivers what it heard, then ends.
  const finish = () => {
    const id = recId.current;
    try { recRef.current?.stop(); } catch { /* already ended */ }
    setTimeout(() => { if (recId.current === id) { killRec(); setListening(false); } }, 1500);
  };
  const toggleMic = async () => {
    if (!voiceOk) return;
    if (listening) { finish(); return; }
    await start();
  };
  // Returns { started, waitedMs } - waitedMs is how long the microphone permission took (a prompt shown).
  const start = async () => {
    if (!voiceOk) return { started: false, waitedMs: 0 };
    killRec();
    const t0 = Date.now();
    setVoiceMsg({ kind: 'info', text: 'Opening the microphone…' });
    if (!(await ensureMic())) return { started: false, waitedMs: Date.now() - t0 };
    const waitedMs = Date.now() - t0;
    const id = ++recId.current;
    const rec = new SpeechRec();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    const before = textRef.current ? `${textRef.current.trim()} ` : '';
    let heard = false;
    let failed = false;
    let said = '';
    const live = () => recId.current === id;
    rec.onstart = () => {
      if (live()) setVoiceMsg({ kind: 'info', text: lang === 'hi-IN' ? 'Sun rahe hain… Hinglish mein boliye' : 'Listening… speak in English' });
    };
    rec.onresult = (ev) => {
      if (!live()) return;
      said = before + toHinglish(Array.from(ev.results).map((r) => r[0].transcript).join(''));
      heard = heard || !!said.trim();
      setText(said);
      setVoiceMsg({ kind: 'info', text: 'Listening… (tap the mic to stop)' });
    };
    rec.onerror = (ev) => {
      if (!live()) return;
      failed = true;
      setListening(false);
      if (ev.error === 'aborted') { setVoiceMsg(null); return; }
      setVoiceMsg({ kind: 'error', text: VOICE_ERR[ev.error] || `Voice input failed (${ev.error}). Type the question instead.` });
    };
    rec.onend = () => {
      if (!live()) return;
      recRef.current = null;
      setListening(false);
      if (failed) return;
      if (heard && onDoneRef.current) { setVoiceMsg(null); onDoneRef.current(said.trim()); return; }
      setVoiceMsg(heard ? { kind: 'info', text: 'Got it - check the text, then send.' }
        : { kind: 'error', text: VOICE_ERR['no-speech'] });
    };
    recRef.current = rec;
    setListening(true);
    setVoiceMsg({ kind: 'info', text: 'Starting the microphone…' });
    try { rec.start(); } catch (e) {
      setListening(false);
      setVoiceMsg({ kind: 'error', text: `Could not start voice input: ${e.message}` });
      return { started: false, waitedMs };
    }
    return { started: true, waitedMs };
  };

  return { voiceOk, listening, lang, setLang, voiceMsg, setVoiceMsg, toggleMic, start, finish, stopVoice, releaseMic };
}
