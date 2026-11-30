import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, Database, Download, FileSpreadsheet, Loader2, Maximize2, Mic, MicOff, Minimize2, Paperclip, RotateCcw, Send, Sparkles, X,
} from 'lucide-react';
import {
  getCcChatStatus, askCc, askCcWithWorkbook, downloadCcChatFile, resetCcChat,
} from '../../services/commandCenterApi';
import { toHinglish } from '../../lib/hinglish';
import CcAnswerDashboard from './CcAnswerDashboard';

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
    if (/^`[^`]+`$/.test(p)) return <code key={`${keyBase}-${i}`} className="rounded bg-slate-100 dark:bg-slate-800 px-1 text-[12px]">{p.slice(1, -1)}</code>;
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
          <table className="text-[12px] tabular-nums">
            <tbody>
              {cells.map((r, ri) => (
                <tr key={ri} className={ri === 0 ? 'font-semibold text-slate-600 dark:text-slate-300' : 'border-t border-slate-100 dark:border-slate-700'}>
                  {r.map((c, ci) => <td key={ci} className={`px-2 py-0.5 ${ci ? 'text-right' : ''}`}>{inline(c, `${ri}-${ci}`)}</td>)}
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
      out.push(<div key={`h${i}`} className="mt-2 font-semibold text-slate-900 dark:text-white">{inline(ln.replace(/^#+\s+/, ''), `h${i}`)}</div>);
    } else if (ln.trim()) {
      out.push(<p key={`p${i}`} className="my-1">{inline(ln, `p${i}`)}</p>);
    }
    i += 1;
  }
  return <div className="text-[13px] leading-relaxed">{out}</div>;
}

function SheetChips({ sheets }) {
  if (!sheets?.length) return null;
  const cls = (s) => (s === 'Filled' ? 'bg-[#0ca30c]/10 text-[#006300] dark:text-[#0ca30c]'
    : s === 'Failed' ? 'bg-[#d03b3b]/10 text-[#b42318] dark:text-[#f2795f]' : 'bg-amber-500/10 text-amber-700 dark:text-amber-300');
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {sheets.map((s) => <span key={s.sheet} className={`rounded px-1.5 py-0.5 text-[11px] ${cls(s.status)}`}>{s.sheet}: {s.status}</span>)}
    </div>
  );
}

/* The live queries behind one answer - which tables, how many rows, and the exact SQL (collapsed). */
function DataUsed({ queries }) {
  if (!queries?.length) return null;
  return (
    <details className="mt-2 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11.5px] dark:border-slate-700 dark:bg-slate-900">
      <summary className="cursor-pointer select-none font-semibold text-slate-600 dark:text-slate-300">
        <Database size={12} className="mr-1 inline" aria-hidden="true" />
        Data used · {queries.length} live {queries.length === 1 ? 'query' : 'queries'}
      </summary>
      <div className="mt-1 space-y-2 pb-1">
        {queries.map((q, i) => (
          <div key={i}>
            <div className="text-slate-700 dark:text-slate-200">{q.purpose || 'Query'}</div>
            <div className={q.error ? 'text-[#b42318] dark:text-[#f2795f]' : 'text-slate-500'}>
              {q.error ? `Failed: ${q.error}` : `${(q.tables || []).map((t) => t.split('.').slice(1).join('.')).join(', ')} · ${Number(q.rows || 0).toLocaleString('en-IN')} rows · ${((q.ms || 0) / 1000).toFixed(1)} s`}
            </div>
            <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-1.5 text-[11px] text-slate-700 dark:bg-slate-800 dark:text-slate-200">{q.sql}</pre>
          </div>
        ))}
      </div>
    </details>
  );
}

function CcAskPanel({ context, onApplyView, title = 'Ask Command Center', subtitle = 'Type, speak, or attach an Excel template · stored (D-1) and live MIS data', suggestions = SUGGESTED }) {
  const [open, setOpen] = useState(false);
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
              className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-2 rounded-full bg-gradient-to-r from-[#10264f] to-blue-600 px-4 py-3 text-[14px] font-semibold text-white shadow-xl hover:shadow-2xl hover:brightness-110">
        <Sparkles size={18} aria-hidden="true" /> {title === 'Ask Command Center' ? 'Ask' : title}
      </button>
    );
  }

  return (
    <div className={full
      ? 'fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 sm:p-6'
      : 'fixed inset-0 z-50 flex items-end justify-end sm:inset-auto sm:bottom-5 sm:right-5'} role="dialog" aria-label={title}>
      <div className={`flex h-full w-full flex-col bg-white shadow-2xl dark:bg-slate-900 sm:rounded-2xl sm:border sm:border-slate-200 sm:dark:border-slate-700 ${full
        ? 'sm:max-w-[1400px]' : 'sm:h-[640px] sm:w-[460px]'}`}>
        <div className="flex items-center gap-2 rounded-t-2xl bg-gradient-to-r from-[#0b1b3a] to-[#10264f] px-4 py-3 text-white">
          <Sparkles size={18} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold">{title}</div>
            <div className="text-[11px] text-blue-100/80">{subtitle}</div>
          </div>
          <button type="button" onClick={reset} title="New conversation" className="rounded p-1 hover:bg-white/10"><RotateCcw size={16} /></button>
          <button type="button" onClick={() => setFull((f) => !f)} title={full ? 'Exit full screen (Esc)' : 'Full screen'}
                  aria-label={full ? 'Exit full screen' : 'Full screen'} className="rounded p-1 hover:bg-white/10">
            {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <button type="button" onClick={() => { releaseMic(); setListening(false); setVoiceMsg(null); setOpen(false); setFull(false); }} title="Close" className="rounded p-1 hover:bg-white/10"><X size={18} /></button>
        </div>

        <div className={`flex-1 space-y-3 overflow-y-auto py-3 ${full ? 'px-[max(1rem,calc((100%_-_56rem)/2))] text-[14px]' : 'px-4'}`}>
          {status && !status.configured && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[12px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              The assistant is not switched on yet - the administrator adds the AI service key on the server.
            </div>
          )}
          {!msgs.length && (
            <div className="space-y-2">
              <div className="text-[13px] text-slate-600 dark:text-slate-300">Ask anything in the MIS data - sale, stock, PO, TNA, SCM, inventory, allocation, plans, masters - in English, Hinglish or Hindi. Try:</div>
              {suggestions.map((s) => (
                <button key={s} type="button" onClick={() => send(s)} disabled={busy}
                        className="block w-full rounded-lg border border-slate-200 px-3 py-2 text-left text-[13px] text-slate-700 hover:border-blue-300 hover:bg-blue-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-blue-950/40">
                  {s}
                </button>
              ))}
              <div className="pt-1 text-[12px] text-slate-500">
                Or attach your own Excel (.xlsx) layout - any number of sheets - and say what to fill. It comes back in the same format with a validation sheet.
              </div>
            </div>
          )}
          {msgs.map((m, i) => (
            <div key={i} className={m.role === 'user' ? 'flex justify-end' : ''}>
              {m.role === 'user' ? (
                <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-blue-600 px-3 py-2 text-[13px] text-white">
                  {m.file && <div className="mb-1 flex items-center gap-1 text-[11px] text-blue-100"><FileSpreadsheet size={12} /> {m.file}</div>}
                  {m.text}
                </div>
              ) : m.role === 'diag' ? (
                <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-[12px] dark:border-slate-700 dark:bg-slate-900">
                  <div className="mb-1 font-semibold text-slate-700 dark:text-slate-200">Connection check · server {m.diag.host}</div>
                  {m.diag.checks.map((c) => (
                    <div key={c.step} className="py-0.5">
                      <span className={c.ok ? 'text-[#006300] dark:text-[#0ca30c]' : 'text-[#b42318] dark:text-[#f2795f]'}>{c.ok ? '✓' : '✗'}</span>{' '}
                      <span className="text-slate-700 dark:text-slate-200">{c.step}</span>
                      {c.detail && <div className="ml-4 text-slate-500">{c.detail}</div>}
                      {c.fix && <div className="ml-4 font-medium text-amber-700 dark:text-amber-300">Fix: {c.fix}</div>}
                    </div>
                  ))}
                  {m.diag.ok && <div className="mt-1 text-slate-500">All checks pass now - try the question again.</div>}
                </div>
              ) : m.role === 'note' ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">{m.text}</div>
              ) : m.role === 'error' ? (
                <div className="rounded-lg bg-[#d03b3b]/10 px-3 py-2 text-[13px] text-[#b42318] dark:text-[#f2795f]">{m.text}</div>
              ) : (
                <div className="max-w-[95%] rounded-2xl rounded-bl-sm bg-slate-50 px-3 py-2 text-slate-800 dark:bg-slate-800 dark:text-slate-100">
                  <CcAnswerDashboard visuals={m.visuals} question={m.question} asOf={m.asOf}>
                    <Markdown text={m.text} />
                  </CcAnswerDashboard>
                  <DataUsed queries={m.queries} />
                  {m.file && (
                    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-2 dark:border-slate-700 dark:bg-slate-900">
                      <button type="button" onClick={() => download(m.file)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-[#0ca30c]/90 px-2.5 py-1 text-[12px] font-semibold text-white hover:bg-[#0ca30c]">
                        <Download size={13} /> {m.file.name}
                      </button>
                      <SheetChips sheets={m.file.sheets} />
                    </div>
                  )}
                  {m.view && onApplyView && (
                    <button type="button" onClick={() => onApplyView(m.view)}
                            className="mt-2 inline-flex items-center gap-1 text-[12px] font-semibold text-blue-600 hover:underline dark:text-blue-400">
                      Open this view on the dashboard <ArrowUpRight size={13} />
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
          {busy && (
            <div className="flex items-center gap-2 text-[13px] text-slate-500">
              <Loader2 size={15} className="animate-spin" /> Looking at the numbers…
            </div>
          )}
          <div ref={endRef} />
        </div>

        <div className={`border-t border-slate-200 py-3 dark:border-slate-700 ${full ? 'px-[max(0.75rem,calc((100%_-_56rem)/2))]' : 'px-3'}`}>
          {voiceMsg && (
            <div role="status" className={`mb-2 flex items-start gap-1.5 rounded-md px-2 py-1 text-[12px] ${voiceMsg.kind === 'error'
              ? 'bg-[#d03b3b]/10 text-[#b42318] dark:text-[#f2795f]' : 'bg-blue-500/10 text-blue-700 dark:text-blue-300'}`}>
              <Mic size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="flex-1">{voiceMsg.text}</span>
              {!listening && <button type="button" onClick={() => setVoiceMsg(null)} aria-label="Dismiss"><X size={12} /></button>}
            </div>
          )}
          {file && (
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 text-[12px] text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              <FileSpreadsheet size={13} /> {file.name}
              <button type="button" onClick={() => setFile(null)} aria-label="Remove file"><X size={12} /></button>
            </div>
          )}
          <div className="mb-2 flex items-center gap-2 text-[11.5px]">
            <span className="font-semibold uppercase tracking-wide text-slate-400">Answer</span>
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800" role="radiogroup" aria-label="Answer type">
              {[['quick', 'Quick · text only'], ['full', 'Detailed · with dashboard']].map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} onClick={() => setMode(k)} disabled={busy}
                        className={`rounded-md px-2.5 py-1 font-medium ${mode === k ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-600 dark:text-white' : 'text-slate-600 dark:text-slate-300'}`}>
                  {l}
                </button>
              ))}
            </div>
            <span className="text-slate-400">{mode === 'quick' ? 'faster, short answer' : 'full analysis, charts, PNG / PDF / Excel - takes longer'}</span>
          </div>
          <div className="flex items-end gap-1.5">
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden"
                   onChange={(e) => { setFile(e.target.files?.[0] || null); e.target.value = ''; }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} title="Attach an Excel template (.xlsx)"
                    className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"><Paperclip size={18} /></button>
            <div className="flex flex-col items-center">
              <button type="button" onClick={toggleMic} disabled={!voiceOk || busy}
                      title={voiceOk ? (listening ? 'Stop listening' : 'Speak your question') : 'Voice needs Chrome on an HTTPS address (or localhost)'}
                      className={`rounded-lg p-2 ${listening ? 'bg-[#d03b3b] text-white animate-pulse' : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'} disabled:opacity-40`}>
                {listening ? <MicOff size={18} /> : <Mic size={18} />}
              </button>
              <button type="button" onClick={() => setLang(lang === 'en-IN' ? 'hi-IN' : 'en-IN')} disabled={!voiceOk || listening}
                      title={lang === 'hi-IN' ? 'Voice: Hinglish - click for English' : 'Voice: English - click for Hinglish'}
                      className="mt-0.5 rounded-full bg-blue-500/10 px-1.5 text-[10.5px] font-semibold text-blue-700 hover:bg-blue-500/20 disabled:opacity-40 dark:text-blue-300">
                {lang === 'hi-IN' ? 'Hinglish' : 'English'}
              </button>
            </div>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
                      placeholder={file ? 'What should go into the workbook? (optional)' : 'Ask about sale, stock, PO, TNA, SCM, plan…'}
                      className="min-h-[44px] flex-1 resize-none rounded-lg border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-800 focus:border-blue-400 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
            <button type="button" onClick={() => send()} disabled={busy || (!text.trim() && !file)}
                    className="rounded-lg bg-blue-600 p-2.5 text-white hover:bg-blue-500 disabled:opacity-40" aria-label="Send">
              <Send size={17} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default CcAskPanel;
