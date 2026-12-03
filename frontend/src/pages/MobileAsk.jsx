import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowUp, ChevronRight, Languages, LogOut, MessageSquarePlus, Mic, Moon, MoreVertical, PlusSquare, Share, Smartphone, Square, Sun, WifiOff, X,
} from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { useTheme } from '../contexts/useTheme';
import { useMotionPrefs } from '../lib/motionPrefs';
import V2Mark from '../components/brand/V2Mark';
import { Markdown, useAskVoice } from '../components/commandCenter/askShared';
import { askCc, getCcChatStatus, getCcPulse, resetCcChat } from '../services/commandCenterApi';
import './mobileAsk.css';

/* ── ASK · the mobile app (/m) ────────────────────────────────────────────────────────────
   ONE feature, by design (user, 03-Dec-2026): ask the Command Center - HOLD the mic and speak
   (push to talk: release sends), or type and send. Nothing else: no dashboards, attachments,
   answer styles or links into the desktop app. Installable as a PWA (public/manifest.webmanifest).
   Same server, permission (sfwg_mis_ceo:view) and answers as the Ask panel on the Command Center
   page; the answer renderer and voice input are shared (components/commandCenter/askShared).
   The conversation is remembered on this device under the pm: prefix (wiped at logout). */

const KEEP = 24;   // messages remembered on the device
const fmtDate = (d) => {
  if (!d) return null;
  const t = new Date(`${d}T00:00:00`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
};
const timeNow = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const isIos = () => typeof navigator !== 'undefined'
  && (/iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const isStandalone = () => typeof window !== 'undefined'
  && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);
const INSTALL_HIDE_KEY = 'ma-install-hidden-until';
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no haptics */ } };

function useStoredChat(who) {
  const key = `pm:${who}:mobile-ask`;
  const [state] = useState(() => {
    try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && Array.isArray(v.msgs) ? v : null; } catch { return null; }
  });
  const save = useCallback((convId, msgs) => {
    try {
      const keep = msgs.slice(-KEEP).map(({ role, text, at }) => ({ role, text, at }));
      if (!keep.length) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ convId, msgs: keep }));
    } catch { /* storage full or blocked: the chat just isn't remembered */ }
  }, [key]);
  return { saved: state, save };
}

function Sheet({ open, onClose, children }) {
  const panel = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const k = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    panel.current?.focus();
    return () => window.removeEventListener('keydown', k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[80]" role="dialog" aria-modal="true" aria-label="Settings">
      <button type="button" aria-label="Close" onClick={onClose} className="ma-fade absolute inset-0 h-full w-full cursor-default bg-black/45" />
      <div ref={panel} tabIndex={-1}
           className="ma-sheet absolute inset-x-0 bottom-0 rounded-t-2xl border-t border-line bg-card pb-[max(1rem,env(safe-area-inset-bottom))] text-content-body shadow-glow-3 outline-none">
        <div className="flex justify-center pb-1 pt-2.5"><span className="h-1 w-10 rounded-full bg-line-strong" aria-hidden="true" /></div>
        {children}
      </div>
    </div>
  );
}

function Thinking({ since, onStop, motionOK }) {
  const [s, setS] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setS(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => clearInterval(id);
  }, [since]);
  return (
    <div role="status" className="ma-in flex items-center gap-3 rounded-2xl border border-line bg-card px-3.5 py-3 shadow-glow-1">
      <span aria-hidden="true" className="inline-flex gap-1">
        {[0, 1, 2].map((d) => <span key={d} className={`h-2 w-2 rounded-full bg-brand ${motionOK ? 'hud-pulse' : ''}`} style={motionOK ? { animationDelay: `${d * 0.18}s` } : undefined} />)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium text-content">{s < 8 ? 'Looking at the numbers…' : s < 30 ? 'Running the queries…' : 'Still working - nearly there'}</div>
        <div className="text-[12px] tabular-nums text-content-muted">{s}s</div>
      </div>
      <button type="button" onClick={onStop} className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-line px-3 text-[12.5px] font-medium text-content-secondary active:bg-raised">
        <Square size={12} className="fill-current" /> Stop
      </button>
    </div>
  );
}

export default function MobileAsk() {
  const { user, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { motionOK } = useMotionPrefs();
  const navigate = useNavigate();
  const who = user?.username || user?.id || 'anon';
  const { saved, save } = useStoredChat(who);

  const [convId, setConvId] = useState(saved?.convId || null);
  const [msgs, setMsgs] = useState(saved?.msgs || []);
  const [text, setText] = useState('');
  const [busySince, setBusySince] = useState(null);
  const busy = !!busySince;
  const [status, setStatus] = useState(null);
  const [asOf, setAsOf] = useState(null);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [sheet, setSheet] = useState(false);
  const [installEvt, setInstallEvt] = useState(null);
  // "Add to home screen" card. Android/desktop Chrome fire beforeinstallprompt (we keep it and show our
  // own Install button - preventDefault stops Chrome's mini-banner, so this card MUST be visible);
  // iPhone/iPad never prompt, so they get the Share > Add to Home Screen steps. Plain http (a LAN IP)
  // cannot install at all - say so. Hidden once installed, or for 7 days after "Not now".
  const [installHidden, setInstallHidden] = useState(() => {
    try { return isStandalone() || Number(localStorage.getItem(INSTALL_HIDE_KEY) || 0) > Date.now(); } catch { return isStandalone(); }
  });
  const hideInstall = () => { setInstallHidden(true); try { localStorage.setItem(INSTALL_HIDE_KEY, String(Date.now() + 7 * 864e5)); } catch { /* fine */ } };
  const installKind = installHidden ? null
    : (typeof window !== 'undefined' && !window.isSecureContext) ? 'insecure'
      : installEvt ? 'prompt' : isIos() ? 'ios' : null;

  const scroller = useRef(null);
  const taRef = useRef(null);
  const abortRef = useRef(null);
  const lastAnswerRef = useRef(null);
  const sendRef = useRef(null);
  const firstName = (user?.full_name || user?.username || '').split(/\s+/)[0];

  // Push to talk: what was heard is sent the moment the user lets go.
  const onDone = useCallback((heard) => sendRef.current?.(heard), []);
  const { voiceOk, listening, lang, setLang, voiceMsg, setVoiceMsg, start, finish, stopVoice, releaseMic } = useAskVoice({ text, setText, onDone });

  useEffect(() => { save(convId, msgs); }, [convId, msgs, save]);

  useEffect(() => {
    getCcChatStatus().then(setStatus).catch(() => setStatus({ configured: false }));
    getCcPulse({}).then((p) => setAsOf(p?.latest || null)).catch(() => {});
  }, []);

  useEffect(() => {
    const on = () => setOnline(true); const off = () => setOnline(false);
    const inst = (e) => { e.preventDefault(); setInstallEvt(e); };
    const installed = () => { setInstallEvt(null); setInstallHidden(true); };
    window.addEventListener('online', on); window.addEventListener('offline', off);
    window.addEventListener('beforeinstallprompt', inst); window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('online', on); window.removeEventListener('offline', off);
      window.removeEventListener('beforeinstallprompt', inst); window.removeEventListener('appinstalled', installed);
    };
  }, []);

  // The screen owns the viewport; rem base back to 16px (the desktop app runs at 13px, index.css).
  useEffect(() => {
    const prev = document.body.style.overflow;
    const prevFs = document.documentElement.style.fontSize;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.fontSize = '16px';
    return () => { document.body.style.overflow = prev; document.documentElement.style.fontSize = prevFs; };
  }, []);

  // Keyboard: iOS only shrinks the VISUAL viewport, so size the screen from it (composer stays above the keys).
  const [vv, setVv] = useState(null);
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return undefined;
    const upd = () => setVv({ h: v.height, top: v.offsetTop });
    upd();
    v.addEventListener('resize', upd); v.addEventListener('scroll', upd);
    return () => { v.removeEventListener('resize', upd); v.removeEventListener('scroll', upd); };
  }, []);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  }, [text]);

  // A new question scrolls to the bottom; a new answer to its own first line; a restored chat opens at its end.
  const lastRole = msgs[msgs.length - 1]?.role;
  const mounted = useRef(false);
  useEffect(() => {
    const el = scroller.current;
    const first = !mounted.current;
    mounted.current = true;
    if (!el || (!msgs.length && !busy)) return;
    const behavior = motionOK && !first ? 'smooth' : 'auto';
    if (lastRole === 'assistant' && lastAnswerRef.current && !first) lastAnswerRef.current.scrollIntoView({ behavior, block: 'start' });
    else el.scrollTo({ top: el.scrollHeight, behavior });
  }, [msgs.length, busy, lastRole, motionOK]);

  const context = useMemo(() => ({ asof: asOf, win: 'MTD', cmp: 'LYSP', cohort: 'ALL', filters: {} }), [asOf]);

  const send = async (q) => {
    const message = (q ?? text).trim();
    if (!message || busy || !online) return;
    buzz(10);
    stopVoice();
    taRef.current?.blur();
    setMsgs((m) => [...m, { role: 'user', text: message, at: timeNow() }]);
    setText(''); setBusySince(Date.now());
    const ctl = new AbortController();
    abortRef.current = ctl;
    try {
      const r = await askCc({ conv_id: convId, message, context, mode: 'quick' }, { signal: ctl.signal });
      setConvId(r.conv_id);
      const lost = r.new_conversation ? [{ role: 'note', text: 'The earlier conversation had expired, so this started a new one.' }] : [];
      setMsgs((m) => [...m, ...lost, { role: 'assistant', text: r.answer, at: timeNow() }]);
      buzz(12);
    } catch (e) {
      if (e?.code === 'ERR_CANCELED' || e?.name === 'CanceledError') {
        setMsgs((m) => [...m, { role: 'note', text: 'Stopped waiting for this answer.' }]);
      } else {
        const d = e?.response?.data;
        if (d?.conv_id) setConvId(d.conv_id);
        setMsgs((m) => [...m, { role: 'error', text: d?.error || e.message || 'The assistant could not answer.' }]);
      }
    } finally {
      abortRef.current = null;
      setBusySince(null);
    }
  };
  sendRef.current = send;
  const stop = () => abortRef.current?.abort();

  // ── Push to talk ──
  // Press and hold: listen. Let go: stop, and what was heard is sent (onDone above). A quick tap only
  // shows how to use it. The first press may show the browser's microphone prompt - if it was let go
  // while that was open, nothing is recorded and the user is told the mic is ready.
  const holding = useRef(false);
  const pressedAt = useRef(0);
  const pressStart = async () => {
    if (!voiceOk || busy || holding.current) return;
    holding.current = true;
    pressedAt.current = Date.now();
    buzz(15);
    setText('');
    const r = await start();
    if (!r.started) { holding.current = false; return; }
    if (!holding.current) {   // let go before the microphone opened
      stopVoice();
      setVoiceMsg(r.waitedMs > 600
        ? { kind: 'info', text: 'Microphone ready - now hold the mic while you speak.' }
        : { kind: 'info', text: 'Hold the mic while you speak, then let go to send.' });
    }
  };
  const pressEnd = () => {
    if (!holding.current) return;
    holding.current = false;
    if (Date.now() - pressedAt.current < 350) {
      stopVoice();
      setVoiceMsg({ kind: 'info', text: 'Hold the mic while you speak, then let go to send.' });
      return;
    }
    buzz(8);
    finish();
  };

  const newChat = () => {
    if (busy) stop();
    if (convId) resetCcChat(convId).catch(() => {});
    setConvId(null); setMsgs([]); setText(''); stopVoice();
    buzz();
  };
  const signOut = async () => { releaseMic(); setSheet(false); await logout(); navigate('/login', { replace: true }); };
  const install = async () => {
    if (!installEvt) return;
    installEvt.prompt();
    const choice = await installEvt.userChoice.catch(() => null);
    setInstallEvt(null); setSheet(false);
    if (choice?.outcome === 'accepted') setInstallHidden(true);
  };

  const hasText = !!text.trim() && !listening;
  const lastAssistant = msgs.map((m) => m.role).lastIndexOf('assistant');
  const iconBtn = 'grid h-11 w-11 shrink-0 place-items-center rounded-full text-content-secondary active:bg-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50';
  const row = 'flex min-h-[52px] w-full items-center gap-3 bg-card px-4 text-left text-[15px] active:bg-raised';

  return (
    <div className="ma-root fixed inset-x-0 top-0 flex flex-col bg-base text-content-body"
         style={vv ? { height: vv.h, transform: `translateY(${vv.top}px)` } : { bottom: 0 }}>
      <header className="relative z-20 shrink-0 border-b border-line bg-card/95 pt-[env(safe-area-inset-top)] backdrop-blur">
        <div className="flex h-14 items-center gap-2 pl-4 pr-1">
          <V2Mark size={28} title="V2 Retail" className="shrink-0" />
          <div className="min-w-0 flex-1 leading-tight">
            <h1 className="font-display text-[16px] font-semibold tracking-[0.02em] text-content">Ask Command Center</h1>
            <div className="flex items-center gap-1.5 text-[12px] text-content-muted">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${!online ? 'bg-warning' : status?.configured === false ? 'bg-danger' : 'bg-success'}`} />
              {!online ? 'Offline' : asOf ? `Data as of ${fmtDate(asOf)} · D-1` : 'Connecting…'}
            </div>
          </div>
          <button type="button" onClick={newChat} disabled={!msgs.length && !text} className={`${iconBtn} disabled:opacity-35`} aria-label="New conversation" title="New conversation">
            <MessageSquarePlus size={21} strokeWidth={1.75} />
          </button>
          <button type="button" onClick={() => setSheet(true)} className={iconBtn} aria-label="Settings" title="Settings">
            <MoreVertical size={21} strokeWidth={1.75} />
          </button>
        </div>
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] bg-brand" />
      </header>

      {!online && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-[13px] text-content">
          <WifiOff size={15} className="shrink-0 text-warning" /> You are offline - you can ask again once you reconnect.
        </div>
      )}

      <main ref={scroller} className="ma-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" role="log" aria-live="polite" aria-label="Conversation">
        <div className={`mx-auto w-full max-w-[720px] px-4 pb-6 pt-4 ${msgs.length ? 'space-y-4' : 'flex min-h-full flex-col'}`}>
          {installKind && (
            <div className="ma-in mb-4 flex items-start gap-3 rounded-2xl border border-line bg-card p-3 shadow-glow-1" role="region" aria-label="Add to home screen">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand"><Smartphone size={19} /></span>
              <div className="min-w-0 flex-1 text-[13.5px] leading-snug">
                <div className="font-semibold text-content">Add Ask to your home screen</div>
                {installKind === 'prompt' && <div className="mt-0.5 text-content-muted">Opens full screen, like an app.</div>}
                {installKind === 'ios' && (
                  <div className="mt-1 space-y-1 text-content-secondary">
                    <div className="flex items-center gap-1.5">1. Tap <Share size={15} className="text-[#0a84ff]" aria-label="Share" /> Share {/Safari/.test(navigator.userAgent) && !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent) ? 'at the bottom' : 'in the address bar'}</div>
                    <div className="flex items-center gap-1.5">2. Choose <PlusSquare size={15} aria-hidden="true" /> <b className="font-semibold text-content">Add to Home Screen</b></div>
                  </div>
                )}
                {installKind === 'insecure' && (
                  <div className="mt-0.5 text-content-muted">This page is open on a plain http address, so the phone cannot install it (and voice is off). Open the secure https:// address of V2 MIS instead.</div>
                )}
                <div className="mt-2 flex items-center gap-2">
                  {installKind === 'prompt' && (
                    <button type="button" onClick={install} className="inline-flex min-h-[36px] items-center rounded-full bg-brand px-4 text-[13px] font-semibold text-white active:bg-brand-hover">Install</button>
                  )}
                  <button type="button" onClick={hideInstall} className="inline-flex min-h-[36px] items-center rounded-full px-3 text-[13px] font-medium text-content-secondary active:bg-raised">Not now</button>
                </div>
              </div>
            </div>
          )}

          {status && !status.configured && (
            <div className="mb-4 rounded-xl border border-warning/40 bg-warning/10 p-3 text-[13px] text-content">
              The assistant is not switched on yet - the administrator adds the AI service key on the server.
            </div>
          )}

          {!msgs.length && (
            <section className="ma-in flex flex-1 flex-col items-center justify-center px-2 text-center" aria-label="How to ask">
              <div className="font-serif text-[28px] leading-tight text-content">{firstName ? `Namaste, ${firstName}` : 'Namaste'}</div>
              <p className="mt-2 max-w-[300px] text-[15px] leading-relaxed text-content-secondary">
                What would you like to know about sale, stock, stores or plans?
              </p>
              {/* Plain text, not a button-like icon: the only mic to press is the one in the composer below. */}
              <div className="mt-8 flex flex-col items-center gap-1 text-[13.5px] text-content-muted">
                <span><b className="text-content">Hold the mic</b> below and speak - let go to send</span>
                <span>or type your question</span>
                <span aria-hidden="true" className="mt-2 text-[18px] text-brand">↓</span>
              </div>
            </section>
          )}

          {msgs.map((m, i) => (
            <div key={i} ref={i === lastAssistant ? lastAnswerRef : undefined} className="scroll-mt-3">
              {m.role === 'user' ? (
                <div className="ma-in flex flex-col items-end">
                  <div className="max-w-[86%] whitespace-pre-wrap break-words rounded-[20px] rounded-br-md bg-brand px-4 py-2.5 text-[15px] leading-snug text-white shadow-glow-1">{m.text}</div>
                  {m.at && <div className="mt-1 pr-1 text-[11px] text-content-muted">{m.at}</div>}
                </div>
              ) : m.role === 'assistant' ? (
                <article className="ma-in min-w-0">
                  <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-content-muted">
                    <V2Mark size={16} title="" />
                    <span className="font-hud font-semibold uppercase tracking-[0.14em] text-content-secondary">Command Center</span>
                    {m.at && <span>· {m.at}</span>}
                  </div>
                  <div className="ma-answer min-w-0 rounded-2xl border border-line bg-card px-3.5 py-3 shadow-glow-1">
                    <Markdown text={m.text} className="text-[15px] leading-[1.6] text-content-body" />
                  </div>
                </article>
              ) : (
                <div className={`rounded-xl border px-3 py-2 text-[13.5px] ${m.role === 'error' ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warning/40 bg-warning/10 text-content'}`}>{m.text}</div>
              )}
            </div>
          ))}

          {busy && <Thinking since={busySince} onStop={stop} motionOK={motionOK} />}
        </div>
      </main>

      <footer className="relative z-20 shrink-0 border-t border-line bg-card/95 px-3 pb-[max(0.6rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur">
        <div className="mx-auto w-full max-w-[720px]">
          {(voiceMsg || listening) && (
            <div role="status" className={`mb-2 flex items-center gap-2 rounded-xl px-3 py-2 text-[13.5px] ${voiceMsg?.kind === 'error' ? 'bg-danger/10 text-danger' : 'bg-brand-soft text-content'}`}>
              {listening
                ? <span aria-hidden="true" className="ma-wave shrink-0"><i /><i /><i /><i /></span>
                : <Mic size={15} className="shrink-0" aria-hidden="true" />}
              <span className="flex-1">{listening ? 'Listening… let go to send' : voiceMsg.text}</span>
              {!listening && <button type="button" onClick={() => setVoiceMsg(null)} aria-label="Dismiss" className="-m-1 p-1"><X size={14} /></button>}
            </div>
          )}

          <div className={`flex items-end gap-1.5 rounded-[26px] border bg-card py-1 pl-4 pr-1 transition-[border-color,box-shadow] duration-fast ${listening ? 'border-brand shadow-glow-violet' : 'border-line-strong focus-within:border-brand/60 focus-within:ring-2 focus-within:ring-brand/15'}`}>
            <textarea ref={taRef} value={text} onChange={(e) => setText(e.target.value)} rows={1} readOnly={listening}
                      enterKeyHint="send" autoComplete="off" autoCorrect="on" spellCheck
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
                      aria-label="Your question"
                      placeholder={listening ? 'Listening…' : 'Type your question…'}
                      className="max-h-[132px] min-h-[46px] flex-1 resize-none bg-transparent py-3 text-[16px] leading-[22px] text-content placeholder:text-content-muted focus:outline-none" />
            {hasText ? (
              <button type="button" onClick={() => send()} disabled={busy || !online} aria-label="Send"
                      className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-brand text-white shadow-glow-1 transition-transform duration-fast active:scale-95 disabled:opacity-40">
                <ArrowUp size={22} strokeWidth={2.25} />
              </button>
            ) : (
              <button type="button" disabled={!voiceOk || busy || !online}
                      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); pressStart(); }}
                      onPointerUp={pressEnd} onPointerCancel={pressEnd} onContextMenu={(e) => e.preventDefault()}
                      onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); pressStart(); } }}
                      onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); pressEnd(); } }}
                      aria-label="Hold to talk" aria-pressed={listening}
                      title={voiceOk ? 'Hold to talk' : 'Voice needs Chrome or Safari on the HTTPS address'}
                      className={`ma-ptt grid h-12 w-12 shrink-0 place-items-center rounded-full transition-transform duration-fast disabled:opacity-40 ${listening
                        ? `scale-110 bg-brand text-white ${motionOK ? 'ma-ring' : ''}` : 'bg-brand text-white shadow-glow-1'}`}>
                <Mic size={22} strokeWidth={2} />
              </button>
            )}
          </div>
          <div className="mt-1.5 text-center text-[11.5px] text-content-muted">
            {voiceOk ? 'Hold the mic to talk · or type' : 'Type your question - voice needs the HTTPS address'}
          </div>
        </div>
      </footer>

      <Sheet open={sheet} onClose={() => setSheet(false)}>
        <div className="space-y-5 px-5 pb-2 pt-2">
          <div className="flex items-center gap-3">
            <span className="grid h-11 w-11 place-items-center rounded-full bg-brand-soft font-display text-[16px] font-semibold text-brand">
              {(firstName || '?').slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0 truncate text-[15px] font-semibold text-content">{user?.full_name || user?.username}</div>
          </div>
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold text-content-secondary"><Languages size={14} /> Voice language</div>
            <div role="radiogroup" aria-label="Voice language" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-subtle p-1">
              {[['hi-IN', 'Hinglish'], ['en-IN', 'English']].map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={lang === k} disabled={listening} onClick={() => { buzz(); setLang(k); }}
                        className={`min-h-[40px] rounded-lg text-[13.5px] font-medium ${lang === k ? 'bg-card text-content shadow-glow-1 ring-1 ring-line' : 'text-content-secondary'}`}>{l}</button>
              ))}
            </div>
          </div>
          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            <button type="button" onClick={toggleTheme} className={`${row} text-content`}>
              {theme === 'dark' ? <Sun size={18} className="text-content-secondary" /> : <Moon size={18} className="text-content-secondary" />}
              <span className="flex-1">{theme === 'dark' ? 'Day theme' : 'Evening theme'}</span>
              <ChevronRight size={16} className="text-content-muted" />
            </button>
            {installEvt && (
              <button type="button" onClick={install} className={`${row} text-content`}>
                <Smartphone size={18} className="text-content-secondary" /><span className="flex-1">Install app</span>
                <ChevronRight size={16} className="text-content-muted" />
              </button>
            )}
            <button type="button" onClick={signOut} className={`${row} text-danger`}>
              <LogOut size={18} /><span className="flex-1">Sign out</span>
            </button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}
