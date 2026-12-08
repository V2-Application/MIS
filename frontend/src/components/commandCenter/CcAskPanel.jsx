import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, Download, FileSpreadsheet, Maximize2, Mic, MicOff, Minimize2, Paperclip, Phone, RotateCcw, Send, Settings2, Sparkles, X,
} from 'lucide-react';
import { VoiceCallButton } from '../voice/VoiceCallOverlay';
import AskPrefs from './AskPrefs';
import { useCallTranscript } from '../voice/callTranscript';
import {
  getCcChatStatus, askCc, askCcWithWorkbook, downloadCcChatFile, resetCcChat, getAskSttStatus, transcribeAsk,
} from '../../services/commandCenterApi';
import { DataUsed, Markdown, SheetChips, STT_CREDIT_MSG, SUGGESTED, useAskVoice, useSarvamVoice } from './askShared';
import CcAnswerDashboard from './CcAnswerDashboard';
import NeonButton from '../hud/NeonButton';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { pageCan } from '../../services/permGate';

// Role Management → Command Center: run = ask / new conversation / answer file, upload = attach .xlsx.
const CC = { module: 'sfwg_mis_ceo' };

/* "Ask" - the Command Center assistant. Text, voice (the browser's own speech recognition turns
   speech into the question; Chrome allows the mic only on HTTPS or localhost) and an uploaded
   .xlsx template that comes back filled in its own layout, every sheet validated. Answers come
   only from the dashboard's own data, so "Open this view" shows the same numbers on screen. */

function CcAskPanel({ context, onApplyView, title = 'Ask Command Center', subtitle = 'Type, speak, or attach an Excel template · stored (D-1) and live MIS data', suggestions = SUGGESTED }) {
  const [open, setOpen] = useState(false);
  const { motionOK } = useMotionPrefs();
  const [full, setFull] = useState(false);   // full-screen chat: centred reading column, wide tables
  const [prefsOpen, setPrefsOpen] = useState(false);   // settings popover: answer mode + voice (AskPrefs)
  // Answer mode: 'quick' = short text answer, few data calls, no dashboard (fast); 'full' = answer + dashboard.
  const [mode, setModeState] = useState(() => { try { return localStorage.getItem('cc-ask-mode') || 'quick'; } catch { return 'quick'; } });
  const setMode = (m) => { setModeState(m); try { localStorage.setItem('cc-ask-mode', m); } catch { /* per-viewer nicety */ } };
  const [status, setStatus] = useState(null);
  const [convId, setConvId] = useState(null);
  const [msgs, setMsgs] = useState([]);
  const onCallEvent = useCallTranscript({ setMsgs, setConvId, rich: true });
  const [text, setText] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  // Speech to text (04-Dec-2026, as on mobile /m): Sarvam when the server has it - records, then writes the
  // question into the box (ends itself after 2 s of quiet); the browser recogniser when it does not, or after
  // Sarvam fails once in this visit.
  const browserVoice = useAskVoice({ text, setText });
  const [sttReady, setSttReady] = useState(false);
  const [sttDown, setSttDown] = useState(null);
  useEffect(() => {
    if (open && !sttReady && !sttDown) {
      getAskSttStatus().then((r) => {
        setSttReady(!!r?.configured);
        if (r?.down === 'credit') setSttDown('credit');   // Sarvam out of credit: the browser's recogniser
      }).catch(() => {});
    }
  }, [open, sttReady, sttDown]);
  const onSttFail = useCallback((why) => setSttDown(why || 'failed'), []);
  const sarvamVoice = useSarvamVoice({
    text, setText, onFail: onSttFail, transcribe: transcribeAsk, lang: browserVoice.lang, setLang: browserVoice.setLang, autoStopMs: 2000,
  });
  const sarvamOn = sttReady && !sttDown && sarvamVoice.voiceOk;
  const creditNote = useRef(false);
  useEffect(() => {
    if (sttDown !== 'credit' || creditNote.current) return;
    creditNote.current = true;
    if (!sarvamVoice.voiceMsg) sarvamVoice.setVoiceMsg({ kind: 'info', text: STT_CREDIT_MSG });
  }, [sttDown, sarvamVoice]);
  const mic = sarvamOn ? sarvamVoice : browserVoice;
  const { voiceOk, listening, lang, setLang, toggleMic, stopVoice, releaseMic } = mic;
  const transcribing = sarvamOn && sarvamVoice.transcribing;
  const voiceMsg = mic.voiceMsg || (sttDown ? sarvamVoice.voiceMsg : null);
  const setVoiceMsg = (v) => { mic.setVoiceMsg(v); if (!v) sarvamVoice.setVoiceMsg(null); };
  const endRef = useRef(null);
  const fileRef = useRef(null);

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
    stopVoice();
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
          {pageCan('run', CC) && (status?.voiceCall || import.meta.env.DEV) && (
            <VoiceCallButton className={iconBtn} size={16} maxMinutes={status?.voiceMaxMinutes} title={title} lang={lang} convId={convId}
                             disabled={!pageCan('run', CC)} onOpen={() => { releaseMic(); setVoiceMsg(null); }} onCallEvent={onCallEvent} />
          )}
          <button type="button" onClick={() => setPrefsOpen((o) => !o)} title="Settings - answer mode, voice" aria-label="Settings"
                  aria-expanded={prefsOpen} className={iconBtn}><Settings2 size={16} /></button>
          <button type="button" onClick={reset} disabled={!pageCan('run', CC)} title="New conversation" className={iconBtn}><RotateCcw size={16} /></button>
          {prefsOpen && (
            <div className="absolute right-3 top-full z-20 mt-2 w-[340px] max-w-[calc(100%-1.5rem)] rounded-xl border border-line bg-card p-4 shadow-glow-3" role="dialog" aria-label="Ask settings">
              <AskPrefs compact />
              <button type="button" onClick={() => setPrefsOpen(false)} className="mt-3 w-full rounded-lg border border-line py-1.5 text-[12px] text-content-secondary hover:bg-raised">Done</button>
            </div>
          )}
          <button type="button" onClick={() => setFull((f) => !f)} title={full ? 'Exit full screen (Esc)' : 'Full screen'}
                  aria-label={full ? 'Exit full screen' : 'Full screen'} className={iconBtn}>
            {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <button type="button" onClick={() => { releaseMic(); setVoiceMsg(null); setOpen(false); setFull(false); }} title="Close" className={iconBtn}><X size={18} /></button>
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
                <button key={s} type="button" onClick={() => send(s)} disabled={busy || !pageCan('run', CC)}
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
              ) : m.role === 'call' ? (
                <div className="flex items-center gap-2 py-0.5 text-[11.5px] text-content-muted" role="separator">
                  <span className="h-px flex-1 bg-line" />
                  <Phone size={12} aria-hidden="true" /><span className="font-semibold text-content-secondary">{m.text}</span>{m.at && <span>· {m.at}</span>}
                  <span className="h-px flex-1 bg-line" />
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
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy || !pageCan('upload', CC)}
                    title={pageCan('upload', CC) ? 'Attach an Excel template (.xlsx)' : 'You do not have permission to attach files here (sfwg_mis_ceo:upload).'}
                    className={toolBtn}><Paperclip size={18} /></button>
            <div className="flex flex-col items-center">
              <button type="button" onClick={toggleMic} disabled={!voiceOk || busy || transcribing}
                      title={voiceOk ? (listening ? 'Stop listening' : transcribing ? 'Writing down your question…' : 'Speak your question') : 'Voice needs Chrome on an HTTPS address (or localhost)'}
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
            <NeonButton onClick={() => send()} disabled={busy || (!text.trim() && !file) || !pageCan('run', CC)}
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
