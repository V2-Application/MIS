import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, Database, Download, FileSpreadsheet, Loader2, Maximize2, Mic, MicOff, Minimize2, Paperclip, RotateCcw, Send, Sparkles, X,
} from 'lucide-react';
import {
  getCcChatStatus, askCc, askCcWithWorkbook, downloadCcChatFile, resetCcChat,
} from '../../services/commandCenterApi';
import { toHinglish } from '../../lib/hinglish';
import CcAnswerDashboard from './CcAnswerDashboard';
import NeonButton from '../hud/NeonButton';
import { useMotionPrefs } from '../../lib/motionPrefs';

/* "Ask" - the Command Center assistant. Text, voice (the browser's own speech recognition turns
   speech into the question; Chrome allows the mic only on HTTPS or localhost) and an uploaded
   .xlsx template that comes back filled in its own layout, every sheet validated. Answers come
   only from the dashboard's own data, so "Open this view" shows the same numbers on screen. */

// English and Hinglish both work - the assistant answers in the style it is asked in.
const SUGGESTED = [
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

const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

function inline(text, keyBase) {
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((p, i) => {
    if (/^\*\*[^*]+\*\*$/.test(p)) return <b key={`${keyBase}-${i}`}>{p.slice(2, -2)}</b>;
    if (/^`[^`]+`$/.test(p)) return <code key={`${keyBase}-${i}`} className="rounded-sm border border-neon-cyan/25 bg-neon-cyan/5 px-1 font-mono text-[12px] text-gold-ink">{p.slice(1, -1)}</code>;
    return <React.Fragment key={`${keyBase}-${i}`}>{p}</React.Fragment>;
  });
}

/* A small markdown subset: headings, bullets, numbered lists, tables, bold, inline code. */
function Markdown({ text }) {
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
  return <div className="text-[13px] leading-relaxed">{out}</div>;
}

function SheetChips({ sheets }) {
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
function DataUsed({ queries }) {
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

function CcAskPanel({ context, onApplyView, title = 'Ask Command Center', subtitle = 'Type, speak, or attach an Excel template · stored (D-1) and live MIS data', suggestions = SUGGESTED }) {
  const [open, setOpen] = useState(false);
  const { motionOK } = useMotionPrefs();
  const [full, setFull] = useState(false);   // full-screen chat: centred reading column, wide tables
  // Answer mode: 'quick' = short text answer, few data calls, no dashboard (fast); 'full' = answer + dashboard.
  const [mode, setModeState] = useState(() => { try { return localStorage.getItem('cc-ask-mode') || 'quick'; } catch { return 'quick'; } });
  const setMode = (m) => { setModeState(m); try { localStorage.setItem('cc-ask-mode', m); } catch { /* per-viewer nicety */ } };
  const [status, setStatus] = useState(null);
  const [convId, setConvId] = useState(null);
  const [msgs, setMsgs] = useState([]);
  const [text, setText] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  // Voice language. Hinglish (recognised with hi-IN, shown in Roman via toHinglish) is the default: it
  // hears Hinglish speech well, while en-IN turns it into nonsense English. No Devanagari is ever shown. The choice is a
  // per-browser convenience, remembered in localStorage (wrapped - storage can be blocked).
  const [lang, setLangState] = useState(() => {
    try { return window.localStorage.getItem('cc-voice-lang') || 'hi-IN'; } catch { return 'hi-IN'; }
  });
  const setLang = (v) => {
    setLangState(v);
    try { window.localStorage.setItem('cc-voice-lang', v); } catch { /* storage blocked - keep in memory */ }
  };
  const [voiceMsg, setVoiceMsg] = useState(null);   // { kind: 'info' | 'error', text } - what the mic is doing
  const recRef = useRef(null);
  const recId = useRef(0);            // id of the current voice session; events from older ones are ignored
  const textRef = useRef('');         // latest typed text, read when a voice session starts (no stale closure)
  useEffect(() => { textRef.current = text; }, [text]);
  const micStreamRef = useRef(null);  // the microphone held open while the chat is open (see ensureMic)
  const releaseMic = () => {
    recId.current += 1;
    try { recRef.current?.abort(); } catch { /* gone */ }
    recRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
  };
  useEffect(() => releaseMic, []);  // unmount: release the mic
  const endRef = useRef(null);
  const fileRef = useRef(null);
  const voiceOk = !!SpeechRec && typeof window !== 'undefined' && window.isSecureContext;

  useEffect(() => {
    if (open && !status) getCcChatStatus().then(setStatus).catch(() => setStatus({ configured: false }));
  }, [open, status]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [msgs, busy]);
  useEffect(() => {
    if (!open || !full) return undefined;
    const k = (e) => { if (e.key === 'Escape') setFull(false); };   // Esc leaves full screen first
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open, full]);

  const send = async (q) => {
    const message = (q ?? text).trim();
    if ((!message && !file) || busy) return;
    const f = file;
    setMsgs((m) => [...m, { role: 'user', text: message || 'Fill this workbook', file: f?.name }]);
    // Sending ends any voice session, so the next mic click always starts clean.
    recId.current += 1; killRec(); setListening(false); setVoiceMsg(null);
    setText(''); setFile(null); setBusy(true);
    try {
      const r = f ? await askCcWithWorkbook(f, message, convId, context) : await askCc({ conv_id: convId, message, context, mode });
      setConvId(r.conv_id);
      // The server could not find the earlier conversation (expired after 3 h) - say so, rather
      // than let a follow-up look answered in context when it was not.
      const lost = r.new_conversation ? [{ role: 'note', text: 'The earlier conversation had expired, so this question started a new one - the assistant does not remember the questions above.' }] : [];
      setMsgs((m) => [...m, ...lost, { role: 'assistant', text: r.answer, view: r.view, file: r.file, asOf: r.asOf, visuals: r.visuals || [], queries: r.queries || [], question: message }]);
    } catch (e) {
      const d = e?.response?.data;
      if (d?.conv_id) setConvId(d.conv_id);
      setMsgs((m) => [...m, { role: 'error', text: d?.error || e.message || 'The assistant could not answer.' }]);
      // Behind Cloudflare a 502/504 arrives with its message stripped - ask the server to diagnose itself.
      getCcChatStatus(true).then((s) => { if (s?.checks) setMsgs((m) => [...m, { role: 'diag', diag: s }]); }).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  // Chrome's speech recognition sends the audio to Google's speech service and reports failures
  // only through onerror codes. Every code becomes a sentence here - a mic that just goes quiet
  // (what this did before 30-Oct-2026) gives the user nothing to act on.
  const VOICE_ERR = {
    'not-allowed': 'Microphone permission is blocked - click the mic icon in the address bar and allow it.',
    'service-not-allowed': 'The browser blocked speech recognition on this site - allow the microphone in site settings.',
    'audio-capture': 'No microphone found - check that one is connected and selected in Windows sound settings.',
    'no-speech': 'Did not hear anything - check the right microphone is selected (Chrome: Settings > Privacy > Site settings > Microphone) and speak right after clicking.',
    network: 'The speech service could not be reached. Chrome sends voice to Google\'s speech servers - your network may block them. Type the question instead, or ask IT to allow it.',
    'language-not-supported': 'This voice language is not available in this browser - switch EN / हि and try again.',
  };
  // SECOND-USE FIX (30-Oct-2026): the first voice question worked and the next did nothing. The old
  // recognition session was never killed - Chrome kept it half-alive, its late onend/onerror then
  // switched off the NEW session, or `listening` stayed stuck true so the next click only "stopped" a
  // dead session. Now every session has an id, a new one aborts and detaches the old one first, stale
  // events are ignored, and a stop that Chrome never acknowledges is force-reset after 1.5 s.
  const killRec = () => {
    const old = recRef.current;
    recRef.current = null;
    if (old) {
      old.onstart = null; old.onresult = null; old.onerror = null; old.onend = null;
      try { old.abort(); } catch { /* already ended */ }
    }
  };
  // REPEATED PERMISSION PROMPT FIX (30-Oct-2026): with a one-time ("Allow this time") grant Chrome asked
  // again on every voice session, and by the time the user clicked Allow the short listening window had
  // closed - so the 2nd question wrote nothing. The first mic click now opens the microphone ONCE
  // (getUserMedia) and holds it while the chat is open: an active capture keeps the grant alive, so later
  // sessions start instantly with no prompt. Released when the chat closes or the page unmounts.
  const ensureMic = async () => {
    const live = micStreamRef.current && micStreamRef.current.getAudioTracks().some((t) => t.readyState === 'live');
    if (live || !navigator.mediaDevices?.getUserMedia) return true;
    try {
      micStreamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      return true;
    } catch (e) {
      setVoiceMsg({ kind: 'error', text: e?.name === 'NotAllowedError'
        ? 'Microphone permission was refused - click the icon left of the address, set Microphone to "Allow", then reload.'
        : `Could not open the microphone: ${e?.message || e}` });
      return false;
    }
  };
  const toggleMic = async () => {
    if (!voiceOk) return;
    if (listening) {
      const id = recId.current;
      try { recRef.current?.stop(); } catch { /* already ended */ }
      setTimeout(() => { if (recId.current === id) { killRec(); setListening(false); } }, 1500);
      return;
    }
    killRec();
    setVoiceMsg({ kind: 'info', text: 'Opening the microphone…' });
    if (!(await ensureMic())) return;
    const id = ++recId.current;
    const rec = new SpeechRec();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    const before = textRef.current ? `${textRef.current.trim()} ` : '';
    let heard = false;
    let failed = false;
    const live = () => recId.current === id;
    rec.onstart = () => {
      if (live()) setVoiceMsg({ kind: 'info', text: lang === 'hi-IN' ? 'Sun rahe hain… Hinglish mein boliye' : 'Listening… speak in English' });
    };
    rec.onresult = (ev) => {
      if (!live()) return;
      const said = Array.from(ev.results).map((r) => r[0].transcript).join('');
      heard = heard || !!said.trim();
      setText(before + toHinglish(said));   // Hinglish mode hears in hi-IN; the screen shows Roman Hinglish only
      setVoiceMsg({ kind: 'info', text: 'Listening… (click the mic to stop)' });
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
      setVoiceMsg(heard ? { kind: 'info', text: 'Got it - check the text, then press Enter to send.' }
        : { kind: 'error', text: VOICE_ERR['no-speech'] });
    };
    recRef.current = rec;
    setListening(true);
    setVoiceMsg({ kind: 'info', text: 'Starting the microphone…' });
    try { rec.start(); } catch (e) {
      setListening(false);
      setVoiceMsg({ kind: 'error', text: `Could not start voice input: ${e.message}` });
    }
  };

  const download = async (f) => {
    const blob = await downloadCcChatFile(f.id);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const reset = () => { if (convId) resetCcChat(convId).catch(() => {}); setConvId(null); setMsgs([]); };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}
              className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full border border-white/20 px-5 py-3 font-hud text-[14px] font-medium uppercase tracking-[0.16em] text-white shadow-glow-2 bg-[#E31E25] transition-[background-color,box-shadow,transform] duration-base ease-premium hover:bg-[#C4161D] hover:shadow-glow-3 hover:-translate-y-px focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-offset-2 focus-visible:ring-offset-base">
        <Sparkles size={18} aria-hidden="true" /> {title === 'Ask Command Center' ? 'Ask' : title}
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full bg-neon-cyan ${motionOK ? 'hud-pulse' : ''}`} />
      </button>
    );
  }

  const iconBtn = 'rounded-full p-1.5 text-content-secondary hover:bg-raised hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50';
  const toolBtn = 'rounded-full p-2 text-content-secondary hover:bg-raised hover:text-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50';
  return (
    <div className={full
      ? 'fixed inset-0 z-50 flex items-center justify-center bg-[rgb(22_18_16/0.42)] backdrop-blur-[3px] dark:bg-black/60 sm:p-6'
      : 'fixed inset-0 z-50 flex items-end justify-end sm:inset-auto sm:bottom-5 sm:right-5'} role="dialog" aria-label={title}>
      <div className={`flex h-full w-full flex-col border border-line bg-card text-content-body shadow-glow-3 sm:rounded-xl ${motionOK ? 'animate-pop-in' : ''} ${full
        ? 'sm:max-w-[1400px]' : 'sm:h-[640px] sm:w-[460px]'}`}>
        <div className="fx-silk relative flex items-center gap-2 border-b border-line px-4 py-3 sm:rounded-t-xl">
          <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-[#E31E25] sm:rounded-t-xl" />
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-line bg-card text-brand shadow-glow-1">
            <Sparkles size={17} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-display text-[12.5px] font-semibold uppercase tracking-[0.2em] text-content">
              {title}
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full bg-success ${motionOK ? 'hud-pulse' : ''}`} />
            </div>
            <div className="text-[11px] text-content-muted">{subtitle}</div>
          </div>
          <button type="button" onClick={reset} title="New conversation" className={iconBtn}><RotateCcw size={16} /></button>
          <button type="button" onClick={() => setFull((f) => !f)} title={full ? 'Exit full screen (Esc)' : 'Full screen'}
                  aria-label={full ? 'Exit full screen' : 'Full screen'} className={iconBtn}>
            {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <button type="button" onClick={() => { releaseMic(); setListening(false); setVoiceMsg(null); setOpen(false); setFull(false); }} title="Close" className={iconBtn}><X size={18} /></button>
        </div>

        <div className={`flex-1 space-y-3 overflow-y-auto py-3 ${full ? 'px-[max(1rem,calc((100%_-_56rem)/2))] text-[14px]' : 'px-4'}`}>
          {status && !status.configured && (
            <div className="rounded-md border border-warning/40 border-l-[3px] border-l-warning bg-warning/10 p-3 text-[12px] text-content">
              The assistant is not switched on yet - the administrator adds the AI service key on the server.
            </div>
          )}
          {!msgs.length && (
            <div className="space-y-2">
              <div className="text-[13px] text-content-secondary">Ask anything in the MIS data - sale, stock, PO, TNA, SCM, inventory, allocation, plans, masters - in English, Hinglish or Hindi. Try:</div>
              {suggestions.map((s) => (
                <button key={s} type="button" onClick={() => send(s)} disabled={busy}
                        className="group flex w-full items-center gap-2 rounded-full border border-line bg-card px-4 py-2 text-left text-[13px] text-content-body transition-[border-color,background-color,box-shadow] duration-fast hover:border-line-strong hover:bg-raised hover:shadow-glow-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 dark:border-line-strong/60 dark:bg-base/40">
                  <span aria-hidden="true" className="font-hud text-[12px] font-semibold text-brand opacity-70 group-hover:opacity-100">&gt;</span>
                  {s}
                </button>
              ))}
              <div className="pt-1 text-[12px] text-content-muted">
                Or attach your own Excel (.xlsx) layout - any number of sheets - and say what to fill. It comes back in the same format with a validation sheet.
              </div>
            </div>
          )}
          {msgs.map((m, i) => (
            <div key={i} className={m.role === 'user' ? 'flex justify-end' : ''}>
              {m.role === 'user' ? (
                <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-transparent px-3.5 py-2 text-[13px] text-white shadow-glow-1 bg-[#E31E25]">
                  {m.file && <div className="mb-1 flex items-center gap-1 text-[11px] text-white"><FileSpreadsheet size={12} /> {m.file}</div>}
                  {m.text}
                </div>
              ) : m.role === 'diag' ? (
                <div className="rounded-md border border-line bg-card/70 px-3 py-2 text-[12px] dark:border-line-strong/60 dark:bg-base/50">
                  <div className="mb-1 font-hud text-[12.5px] font-semibold uppercase tracking-[0.08em] text-content">Connection check · server {m.diag.host}</div>
                  {m.diag.checks.map((c) => (
                    <div key={c.step} className="py-0.5">
                      <span className={c.ok ? 'text-success' : 'text-danger'}>{c.ok ? '✓' : '✗'}</span>{' '}
                      <span className="text-content-body">{c.step}</span>
                      {c.detail && <div className="ml-4 text-content-muted">{c.detail}</div>}
                      {c.fix && <div className="ml-4 font-medium text-warning">Fix: {c.fix}</div>}
                    </div>
                  ))}
                  {m.diag.ok && <div className="mt-1 text-content-muted">All checks pass now - try the question again.</div>}
                </div>
              ) : m.role === 'note' ? (
                <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-content">{m.text}</div>
              ) : m.role === 'error' ? (
                <div className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">{m.text}</div>
              ) : (
                <div className="relative max-w-[95%] rounded-2xl rounded-bl-sm border border-line bg-subtle px-3.5 py-2.5 text-content-body shadow-glow-1 dark:bg-base/60">
                  <span aria-hidden="true" className="absolute inset-y-3 left-0 w-[2px] rounded-full bg-neon-cyan/80" />
                  <CcAnswerDashboard visuals={m.visuals} question={m.question} asOf={m.asOf}>
                    <Markdown text={m.text} />
                  </CcAnswerDashboard>
                  <DataUsed queries={m.queries} />
                  {m.file && (
                    <div className="mt-2 rounded-md border border-line bg-card/70 p-2 dark:border-line-strong/60 dark:bg-base/50">
                      <button type="button" onClick={() => download(m.file)}
                              className="inline-flex items-center gap-1.5 rounded-md border border-success/40 bg-success/15 px-2.5 py-1 font-hud text-[12.5px] font-semibold text-success hover:bg-success/25 hover:shadow-glow-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-success/60">
                        <Download size={13} /> {m.file.name}
                      </button>
                      <SheetChips sheets={m.file.sheets} />
                    </div>
                  )}
                  {m.view && onApplyView && (
                    <button type="button" onClick={() => onApplyView(m.view)}
                            className="mt-2 inline-flex items-center gap-1 font-hud text-[12.5px] font-medium uppercase tracking-[0.12em] text-brand underline-offset-4 hover:underline">
                      Open this view on the dashboard <ArrowUpRight size={13} />
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
          {busy && (
            <div role="status" className="flex items-center gap-2 font-hud text-[13px] font-semibold uppercase tracking-[0.08em] text-content-secondary">
              <span aria-hidden="true" className="inline-flex items-center gap-1 rounded-full border border-neon-cyan/30 bg-neon-cyan/10 px-2 py-1.5">
                {[0, 1, 2].map((d) => (
                  <span key={d} className={`h-1.5 w-1.5 rounded-full bg-neon-cyan ${motionOK ? 'hud-pulse' : ''}`}
                        style={motionOK ? { animationDelay: `${d * 0.2}s` } : undefined} />
                ))}
              </span>
              Looking at the numbers…
            </div>
          )}
          <div ref={endRef} />
        </div>

        <div className={`border-t border-line bg-subtle/60 py-3 ${full ? 'px-[max(0.75rem,calc((100%_-_56rem)/2))]' : 'px-3'}`}>
          {voiceMsg && (
            <div role="status" className={`mb-2 flex items-start gap-1.5 rounded-md border px-2 py-1 text-[12px] ${voiceMsg.kind === 'error'
              ? 'border-danger/30 bg-danger/10 text-danger' : 'border-neon-cyan/30 bg-neon-cyan/10 text-gold-ink'}`}>
              <Mic size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="flex-1">{voiceMsg.text}</span>
              {!listening && <button type="button" onClick={() => setVoiceMsg(null)} aria-label="Dismiss"><X size={12} /></button>}
            </div>
          )}
          {file && (
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-sm border border-line bg-subtle px-2 py-1 text-[12px] text-content-body dark:border-line-strong/60">
              <FileSpreadsheet size={13} className="text-success" /> {file.name}
              <button type="button" onClick={() => setFile(null)} aria-label="Remove file" className="text-content-muted hover:text-danger"><X size={12} /></button>
            </div>
          )}
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[11.5px]">
            <span className="hud-label !text-[10.5px]">Answer</span>
            <div className="inline-flex rounded-full border border-line bg-card p-0.5 dark:border-line-strong/60" role="radiogroup" aria-label="Answer type">
              {[['quick', 'Quick · text only'], ['full', 'Detailed · with dashboard']].map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} onClick={() => setMode(k)} disabled={busy}
                        className={`rounded-full px-3 py-1 font-hud text-[12px] font-medium tracking-[0.06em] ${mode === k ? 'text-white shadow-glow-1 bg-[#E31E25]' : 'text-content-secondary hover:text-content'}`}>
                  {l}
                </button>
              ))}
            </div>
            <span className="text-content-muted">{mode === 'quick' ? 'faster, short answer' : 'full analysis, charts, PNG / PDF / Excel - takes longer'}</span>
          </div>
          <div className="flex items-end gap-1.5">
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden"
                   onChange={(e) => { setFile(e.target.files?.[0] || null); e.target.value = ''; }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} title="Attach an Excel template (.xlsx)"
                    className={toolBtn}><Paperclip size={18} /></button>
            <div className="flex flex-col items-center">
              <button type="button" onClick={toggleMic} disabled={!voiceOk || busy}
                      title={voiceOk ? (listening ? 'Stop listening' : 'Speak your question') : 'Voice needs Chrome on an HTTPS address (or localhost)'}
                      className={`rounded-full p-2 ${listening ? `bg-[#C4161D] text-white shadow-glow-1 ${motionOK ? 'hud-pulse' : ''}` : 'text-content-secondary hover:bg-raised hover:text-brand'} focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 disabled:opacity-40`}>
                {listening ? <MicOff size={18} /> : <Mic size={18} />}
              </button>
              <button type="button" onClick={() => setLang(lang === 'en-IN' ? 'hi-IN' : 'en-IN')} disabled={!voiceOk || listening}
                      title={lang === 'hi-IN' ? 'Voice: Hinglish - click for English' : 'Voice: English - click for Hinglish'}
                      className="mt-0.5 rounded-full border border-neon-cyan/35 bg-neon-cyan/10 px-1.5 font-hud text-[11px] font-semibold text-gold-ink hover:bg-neon-cyan/20 disabled:opacity-40">
                {lang === 'hi-IN' ? 'Hinglish' : 'English'}
              </button>
            </div>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
                      placeholder={file ? 'What should go into the workbook? (optional)' : 'Ask about sale, stock, PO, TNA, SCM, plan…'}
                      className="min-h-[44px] flex-1 resize-none rounded-xl border border-line bg-card px-3.5 py-2 text-[13px] text-content placeholder:text-content-muted transition-[border-color,box-shadow] duration-fast focus:border-brand/60 focus:outline-none focus:ring-2 focus:ring-brand/15 dark:border-line-strong/70 dark:bg-base/60" />
            <NeonButton onClick={() => send()} disabled={busy || (!text.trim() && !file)}
                        className="!h-11 !px-3" aria-label="Send">
              <Send size={17} />
            </NeonButton>
          </div>
        </div>
      </div>
    </div>
  );
}

export default CcAskPanel;
