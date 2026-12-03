import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowUp, ArrowUpRight, BarChart3, Boxes, Check, ChevronRight, Copy, Download, FileSpreadsheet, Languages, LogOut,
  MessageSquarePlus, Mic, Monitor, MoreVertical, Paperclip, Share2, Smartphone, Square, Store, TrendingUp, Truck,
  WifiOff, X, Zap, Database, Sun, Moon,
} from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { useTheme } from '../contexts/useTheme';
import { useMotionPrefs } from '../lib/motionPrefs';
import { copyText } from '../lib/clipboard';
import V2Mark from '../components/brand/V2Mark';
import CcAnswerDashboard from '../components/commandCenter/CcAnswerDashboard';
import { DataUsed, Markdown, SheetChips, useAskVoice } from '../components/commandCenter/askShared';
import {
  askCc, askCcWithWorkbook, downloadCcChatFile, getCcChatStatus, getCcPulse, resetCcChat,
} from '../services/commandCenterApi';
import './mobileAsk.css';

/* ── ASK · the mobile app (/m) ────────────────────────────────────────────────────────────
   The Command Center assistant on its own, built for a phone and installable as a PWA
   (public/manifest.webmanifest starts here). Not the desktop panel squeezed: a full-height
   messenger layout - answers read top-down, the composer sits under the thumb, the round button
   is the MIC while the box is empty and SEND once there is text.
   Same server, same answers, same permission (sfwg_mis_ceo:view) as the Ask panel on the
   Command Center page; the renderer and voice input are shared (components/commandCenter/askShared).
   The conversation is remembered on this device under the pm: prefix, so it survives the
   phone killing the app and is wiped at logout with the rest of the page memory. */

const GROUPS = [
  { icon: TrendingUp, label: 'Sale pulse', qs: ['Kal ki sale kitni thi aur LYSP se kaisi rahi?', 'Why is like-for-like down this month?'] },
  { icon: Store, label: 'Stores', qs: ['Top 10 stores by sale growth in EAST', 'Kaunse stores plan se sabse zyada peeche hain?'] },
  { icon: Boxes, label: 'Stock', qs: ['Excess stock kahan pada hai, aur kitna?', 'Kaunse division plan se peeche hain - stock ki wajah se ya demand ki?'] },
  { icon: Truck, label: 'Supply', qs: ['Kitna PO pending hai aur kitna overdue? Top 10 vendors', 'TNA mein kaunse stage par sabse zyada PO atke hain?'] },
  { icon: Database, label: 'Data health', qs: ['Sale aur stock data kis date tak load hua hai?'] },
];

const KEEP = 24;   // messages remembered on the device; older ones scroll off
const fmtDate = (d) => {
  if (!d) return null;
  const t = new Date(`${d}T00:00:00`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
};
const timeNow = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const isIos = () => typeof navigator !== 'undefined' && /iphone|ipad|ipod/i.test(navigator.userAgent);
const standalone = () => typeof window !== 'undefined'
  && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* no haptics */ } };

/* The view an answer points at, as a Command Center URL (same param names the page reads). */
function viewUrl(v) {
  if (!v) return null;
  const q = new URLSearchParams();
  Object.entries(v).forEach(([k, val]) => {
    if (val === null || val === undefined || val === '') return;
    if (k === 'win') { if (val !== 'MTD') q.set('win', val); return; }
    if (k === 'cmp') { if (val !== 'LYSP') q.set('cmp', val); return; }
    if (k === 'cohort') { if (val !== 'ALL') q.set('coh', val); return; }
    if (typeof val === 'string' || typeof val === 'number') q.set(k, val);
  });
  const s = q.toString();
  return `/sf-mis-command-center${s ? `?${s}` : ''}`;
}

/* ── Remembered conversation ─────────────────────────────────────────────────────────── */
function useStoredChat(who) {
  const key = `pm:${who}:mobile-ask`;
  const [state] = useState(() => {
    try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && Array.isArray(v.msgs) ? v : null; } catch { return null; }
  });
  const save = useCallback((convId, msgs) => {
    try {
      // diag cards are a moment's troubleshooting, not history
      const keep = msgs.filter((m) => m.role !== 'diag').slice(-KEEP);
      if (!keep.length) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ convId, msgs: keep }));
    } catch { /* storage full or blocked: the chat just isn't remembered */ }
  }, [key]);
  return { saved: state, save };
}

/* ── Bottom sheet (settings) ─────────────────────────────────────────────────────────── */
function Sheet({ open, onClose, children, label }) {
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
    <div className="fixed inset-0 z-[80]" role="dialog" aria-modal="true" aria-label={label}>
      <button type="button" aria-label="Close" onClick={onClose} className="ma-fade absolute inset-0 h-full w-full cursor-default bg-black/45" />
      <div ref={panel} tabIndex={-1}
           className="ma-sheet absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-2xl border-t border-line bg-card pb-[max(1rem,env(safe-area-inset-bottom))] text-content-body shadow-glow-3 outline-none">
        <div className="sticky top-0 z-10 flex justify-center bg-card pb-1 pt-2.5"><span className="h-1 w-10 rounded-full bg-line-strong" aria-hidden="true" /></div>
        {children}
      </div>
    </div>
  );
}

function Segmented({ value, onChange, options, label, disabled }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid auto-cols-fr grid-flow-col gap-1 rounded-xl border border-line bg-subtle p-1">
      {options.map(([k, l, Icon]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} disabled={disabled} onClick={() => { buzz(); onChange(k); }}
                className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2 text-[13.5px] font-medium transition-colors duration-fast ${value === k
                  ? 'bg-card text-content shadow-glow-1 ring-1 ring-line' : 'text-content-secondary'}`}>
          {Icon && <Icon size={15} aria-hidden="true" className={value === k ? 'text-brand' : ''} />}{l}
        </button>
      ))}
    </div>
  );
}

/* ── One answer ──────────────────────────────────────────────────────────────────────── */
function AnswerCard({ m, onDownload }) {
  const [copied, setCopied] = useState(false);
  const canShare = typeof navigator !== 'undefined' && !!navigator.share;
  const copy = async () => {
    try { await copyText(m.text); setCopied(true); buzz(); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard blocked */ }
  };
  const share = () => navigator.share({ title: m.question ? `Ask: ${m.question}` : 'V2 Command Center', text: `${m.question ? `Q: ${m.question}\n\n` : ''}${m.text}` }).catch(() => {});
  const url = viewUrl(m.view);
  const act = 'inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium text-content-secondary active:bg-raised';
  return (
    <article className="ma-in min-w-0">
      <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-content-muted">
        <V2Mark size={16} title="" />
        <span className="font-hud font-semibold uppercase tracking-[0.14em] text-content-secondary">Command Center</span>
        {m.at && <span>· {m.at}</span>}
      </div>
      <div className="ma-answer min-w-0 rounded-2xl border border-line bg-card px-3.5 py-3 shadow-glow-1">
        <CcAnswerDashboard visuals={m.visuals} question={null} asOf={m.asOf} compact>
          <Markdown text={m.text} className="text-[15px] leading-[1.6] text-content-body" />
        </CcAnswerDashboard>
        <DataUsed queries={m.queries} />
        {m.file && (
          <div className="mt-2 rounded-xl border border-line bg-subtle p-2">
            <button type="button" onClick={() => onDownload(m.file)}
                    className="inline-flex min-h-[40px] max-w-full items-center gap-2 rounded-lg border border-success/40 bg-success/10 px-3 text-[13px] font-semibold text-success">
              <Download size={15} className="shrink-0" /> <span className="truncate">{m.file.name}</span>
            </button>
            <SheetChips sheets={m.file.sheets} />
          </div>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-0.5 pl-1">
        <button type="button" onClick={copy} className={act} aria-label="Copy answer">
          {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy'}
        </button>
        {canShare && <button type="button" onClick={share} className={act} aria-label="Share answer"><Share2 size={14} /> Share</button>}
        {url && <Link to={url} className={`${act} text-brand`}>Open on dashboard <ArrowUpRight size={14} /></Link>}
      </div>
    </article>
  );
}

/* ── Thinking indicator, with how long it has been ───────────────────────────────────── */
function Thinking({ since, onStop, motionOK }) {
  const [s, setS] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setS(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => clearInterval(id);
  }, [since]);
  const hint = s < 8 ? 'Looking at the numbers…' : s < 25 ? 'Running the queries…' : s < 60 ? 'Still working - detailed answers take a minute' : 'Big question - this one is taking a while';
  return (
    <div role="status" className="ma-in flex items-center gap-3 rounded-2xl border border-line bg-card px-3.5 py-3 shadow-glow-1">
      <span aria-hidden="true" className="inline-flex gap-1">
        {[0, 1, 2].map((d) => <span key={d} className={`h-2 w-2 rounded-full bg-brand ${motionOK ? 'hud-pulse' : ''}`} style={motionOK ? { animationDelay: `${d * 0.18}s` } : undefined} />)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium text-content">{hint}</div>
        <div className="text-[12px] tabular-nums text-content-muted">{s}s</div>
      </div>
      <button type="button" onClick={onStop} className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-line px-3 text-[12.5px] font-medium text-content-secondary active:bg-raised">
        <Square size={12} className="fill-current" /> Stop
      </button>
    </div>
  );
}

/* ── The page ────────────────────────────────────────────────────────────────────────── */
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
  const [file, setFile] = useState(null);
  const [busySince, setBusySince] = useState(null);
  const busy = !!busySince;
  const [mode, setModeState] = useState(() => { try { return localStorage.getItem('cc-ask-mode') || 'quick'; } catch { return 'quick'; } });
  const setMode = (m) => { setModeState(m); try { localStorage.setItem('cc-ask-mode', m); } catch { /* per-viewer nicety */ } };
  const [status, setStatus] = useState(null);
  const [asOf, setAsOf] = useState(null);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [sheet, setSheet] = useState(false);
  const [installEvt, setInstallEvt] = useState(null);
  const [iosHint, setIosHint] = useState(() => { try { return isIos() && !standalone() && !localStorage.getItem('ma-ios-hint'); } catch { return false; } });

  const { voiceOk, listening, lang, setLang, voiceMsg, setVoiceMsg, toggleMic, stopVoice, releaseMic } = useAskVoice({ text, setText });

  const scroller = useRef(null);
  const taRef = useRef(null);
  const fileRef = useRef(null);
  const abortRef = useRef(null);
  const lastAnswerRef = useRef(null);
  const firstName = (user?.full_name || user?.username || '').split(/\s+/)[0];

  // Remember the conversation on this device.
  useEffect(() => { save(convId, msgs); }, [convId, msgs, save]);

  useEffect(() => {
    getCcChatStatus().then(setStatus).catch(() => setStatus({ configured: false }));
    getCcPulse({}).then((p) => setAsOf(p?.latest || null)).catch(() => {});
  }, []);

  useEffect(() => {
    const on = () => setOnline(true); const off = () => setOnline(false);
    const inst = (e) => { e.preventDefault(); setInstallEvt(e); };
    const installed = () => setInstallEvt(null);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    window.addEventListener('beforeinstallprompt', inst); window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('online', on); window.removeEventListener('offline', off);
      window.removeEventListener('beforeinstallprompt', inst); window.removeEventListener('appinstalled', installed);
    };
  }, []);

  // This screen owns the whole viewport: lock the body so iOS doesn't rubber-band the shell behind it.
  // Also put the rem base back to 16px: the desktop app runs at 13px (index.css), which would shrink
  // every rem-sized tap target here below the 44px a thumb needs.
  useEffect(() => {
    const prev = document.body.style.overflow;
    const prevFs = document.documentElement.style.fontSize;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.fontSize = '16px';
    return () => { document.body.style.overflow = prev; document.documentElement.style.fontSize = prevFs; };
  }, []);

  // Keyboard. Android (viewport meta interactive-widget=resizes-content) shrinks the layout itself;
  // iOS Safari only shrinks the VISUAL viewport and leaves a fixed layout under the keyboard. So the
  // screen takes its height and offset from visualViewport, keeping the composer above the keys.
  const [vv, setVv] = useState(null);
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return undefined;
    const upd = () => setVv({ h: v.height, top: v.offsetTop });
    upd();
    v.addEventListener('resize', upd); v.addEventListener('scroll', upd);
    return () => { v.removeEventListener('resize', upd); v.removeEventListener('scroll', upd); };
  }, []);

  // Auto-grow the composer up to ~5 lines.
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  }, [text]);

  // Scrolling: a new question scrolls to the bottom (so "thinking" shows); a new ANSWER scrolls to its
  // own top, so a long answer is read from its first line rather than landing at its end.
  // The empty state stays at its top (the greeting); a restored conversation opens at its end, instantly.
  const lastRole = msgs[msgs.length - 1]?.role;
  const mounted = useRef(false);
  useEffect(() => {
    const el = scroller.current;
    const first = !mounted.current;
    mounted.current = true;
    if (!el || (!msgs.length && !busy)) return;
    const behavior = motionOK && !first ? 'smooth' : 'auto';
    if (lastRole === 'assistant' && lastAnswerRef.current && !first) {
      lastAnswerRef.current.scrollIntoView({ behavior, block: 'start' });
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior });
    }
  }, [msgs.length, busy, lastRole, motionOK]);

  const context = useMemo(() => ({ asof: asOf, win: 'MTD', cmp: 'LYSP', cohort: 'ALL', filters: {} }), [asOf]);

  const send = async (q) => {
    const message = (q ?? text).trim();
    if ((!message && !file) || busy || !online) return;
    const f = file;
    buzz(10);
    stopVoice();
    taRef.current?.blur();   // drop the keyboard so the answer has the screen
    setMsgs((m) => [...m, { role: 'user', text: message || 'Fill this workbook', file: f?.name, at: timeNow() }]);
    setText(''); setFile(null); setBusySince(Date.now());
    const ctl = new AbortController();
    abortRef.current = ctl;
    try {
      const r = f
        ? await askCcWithWorkbook(f, message, convId, context, { signal: ctl.signal })
        : await askCc({ conv_id: convId, message, context, mode }, { signal: ctl.signal });
      setConvId(r.conv_id);
      const lost = r.new_conversation ? [{ role: 'note', text: 'The earlier conversation had expired, so this question started a new one - the assistant does not remember the questions above.' }] : [];
      setMsgs((m) => [...m, ...lost, { role: 'assistant', text: r.answer, view: r.view, file: r.file, asOf: r.asOf, visuals: r.visuals || [], queries: r.queries || [], question: message, at: timeNow() }]);
      buzz(12);
    } catch (e) {
      if (e?.code === 'ERR_CANCELED' || e?.name === 'CanceledError') {
        setMsgs((m) => [...m, { role: 'note', text: 'Stopped waiting for this answer.' }]);
      } else {
        const d = e?.response?.data;
        if (d?.conv_id) setConvId(d.conv_id);
        setMsgs((m) => [...m, { role: 'error', text: d?.error || e.message || 'The assistant could not answer.' }]);
        getCcChatStatus(true).then((s) => { if (s?.checks) setMsgs((m) => [...m, { role: 'diag', diag: s }]); }).catch(() => {});
      }
    } finally {
      abortRef.current = null;
      setBusySince(null);
    }
  };
  const stop = () => abortRef.current?.abort();

  const newChat = () => {
    if (busy) stop();
    if (convId) resetCcChat(convId).catch(() => {});
    setConvId(null); setMsgs([]); setText(''); setFile(null); stopVoice();
    buzz();
  };

  const download = async (f) => {
    const blob = await downloadCcChatFile(f.id);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const signOut = async () => { releaseMic(); setSheet(false); await logout(); navigate('/login', { replace: true }); };
  const install = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); setInstallEvt(null); };
  const dismissIos = () => { setIosHint(false); try { localStorage.setItem('ma-ios-hint', '1'); } catch { /* fine */ } };

  const hasText = !!text.trim() || !!file;
  const lastAssistant = msgs.map((m) => m.role).lastIndexOf('assistant');
  const iconBtn = 'grid h-11 w-11 shrink-0 place-items-center rounded-full text-content-secondary active:bg-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50';

  return (
    <div className="ma-root fixed inset-x-0 top-0 flex flex-col bg-base text-content-body"
         style={vv ? { height: vv.h, transform: `translateY(${vv.top}px)` } : { bottom: 0 }}>
      {/* ── Top bar ── */}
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
          <button type="button" onClick={() => setSheet(true)} className={iconBtn} aria-label="Settings and more" title="More">
            <MoreVertical size={21} strokeWidth={1.75} />
          </button>
        </div>
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] bg-brand" />
      </header>

      {!online && (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-[13px] text-content">
          <WifiOff size={15} className="shrink-0 text-warning" /> You are offline. Your conversation is saved - questions can be sent once you reconnect.
        </div>
      )}

      {/* ── Conversation ── */}
      <main ref={scroller} className="ma-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" role="log" aria-live="polite" aria-label="Conversation">
        <div className="mx-auto w-full max-w-[720px] space-y-4 px-4 pb-6 pt-4">
          {status && !status.configured && (
            <div className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-[13px] text-content">
              The assistant is not switched on yet - the administrator adds the AI service key on the server.
            </div>
          )}

          {!msgs.length && (
            <section className="ma-in space-y-5 pt-2" aria-label="Get started">
              <div>
                <div className="font-serif text-[28px] leading-tight text-content">{firstName ? `Namaste, ${firstName}` : 'Namaste'}</div>
                <p className="mt-1.5 text-[15px] leading-relaxed text-content-secondary">
                  Ask about sale, stock, stores, PO or plans - type, or tap the mic and speak in English or Hinglish.
                </p>
              </div>

              {(installEvt || iosHint) && (
                <div className="flex items-start gap-3 rounded-2xl border border-line bg-card p-3 shadow-glow-1">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand-soft text-brand"><Smartphone size={19} /></span>
                  <div className="min-w-0 flex-1 text-[13.5px]">
                    <div className="font-semibold text-content">Add Ask to your home screen</div>
                    <div className="text-content-muted">
                      {installEvt ? 'Opens full-screen, like an app.' : 'Tap Share, then “Add to Home Screen”.'}
                    </div>
                    {installEvt && (
                      <button type="button" onClick={install} className="mt-2 inline-flex min-h-[36px] items-center rounded-full bg-brand px-4 text-[13px] font-semibold text-white active:bg-brand-hover">Install</button>
                    )}
                  </div>
                  {!installEvt && <button type="button" onClick={dismissIos} aria-label="Dismiss" className="grid h-9 w-9 place-items-center rounded-full text-content-muted"><X size={16} /></button>}
                </div>
              )}

              {GROUPS.map((g) => (
                <div key={g.label}>
                  <div className="mb-2 flex items-center gap-2 font-hud text-[11.5px] font-semibold uppercase tracking-[0.16em] text-content-muted">
                    <g.icon size={14} className="text-gold-ink" aria-hidden="true" /> {g.label}
                  </div>
                  <div className="space-y-2">
                    {g.qs.map((s) => (
                      <button key={s} type="button" onClick={() => send(s)} disabled={busy || !online}
                              className="flex min-h-[48px] w-full items-center gap-3 rounded-2xl border border-line bg-card px-4 py-2.5 text-left text-[14.5px] leading-snug text-content-body shadow-glow-1 transition-transform duration-fast active:scale-[0.985] active:bg-raised disabled:opacity-50">
                        <span className="min-w-0 flex-1">{s}</span>
                        <ChevronRight size={17} className="shrink-0 text-content-muted" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              ))}

              <p className="flex items-start gap-2 pb-2 text-[12.5px] leading-relaxed text-content-muted">
                <FileSpreadsheet size={15} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
                Attach your own Excel (.xlsx) layout with the clip and say what to fill - it comes back in the same format.
              </p>
            </section>
          )}

          {msgs.map((m, i) => (
            <div key={i} ref={i === lastAssistant ? lastAnswerRef : undefined} className="scroll-mt-3">
              {m.role === 'user' ? (
                <div className="ma-in flex flex-col items-end">
                  <div className="max-w-[86%] whitespace-pre-wrap break-words rounded-[20px] rounded-br-md bg-brand px-4 py-2.5 text-[15px] leading-snug text-white shadow-glow-1">
                    {m.file && <div className="mb-1 flex items-center gap-1 text-[12px] text-white/90"><FileSpreadsheet size={13} /> {m.file}</div>}
                    {m.text}
                  </div>
                  {m.at && <div className="mt-1 pr-1 text-[11px] text-content-muted">{m.at}</div>}
                </div>
              ) : m.role === 'assistant' ? (
                <AnswerCard m={m} onDownload={download} />
              ) : m.role === 'diag' ? (
                <div className="rounded-xl border border-line bg-card px-3 py-2 text-[12.5px]">
                  <div className="mb-1 font-semibold text-content">Connection check · server {m.diag.host}</div>
                  {m.diag.checks.map((c) => (
                    <div key={c.step} className="py-0.5">
                      <span className={c.ok ? 'text-success' : 'text-danger'}>{c.ok ? '✓' : '✗'}</span> {c.step}
                      {c.detail && <div className="ml-4 text-content-muted">{c.detail}</div>}
                      {c.fix && <div className="ml-4 font-medium text-warning">Fix: {c.fix}</div>}
                    </div>
                  ))}
                  {m.diag.ok && <div className="mt-1 text-content-muted">All checks pass now - try the question again.</div>}
                </div>
              ) : (
                <div className={`rounded-xl border px-3 py-2 text-[13.5px] ${m.role === 'error' ? 'border-danger/30 bg-danger/10 text-danger' : 'border-warning/40 bg-warning/10 text-content'}`}>{m.text}</div>
              )}
            </div>
          ))}

          {busy && <Thinking since={busySince} onStop={stop} motionOK={motionOK} />}
        </div>
      </main>

      {/* ── Composer ── */}
      <footer className="relative z-20 shrink-0 border-t border-line bg-card/95 px-3 pb-[max(0.6rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur">
        <div className="mx-auto w-full max-w-[720px]">
          {voiceMsg && (
            <div role="status" className={`mb-2 flex items-start gap-2 rounded-xl px-3 py-2 text-[13px] ${voiceMsg.kind === 'error'
              ? 'bg-danger/10 text-danger' : 'bg-brand-soft text-content'}`}>
              {listening
                ? <span aria-hidden="true" className="ma-wave mt-0.5 shrink-0"><i /><i /><i /><i /></span>
                : <Mic size={15} className="mt-0.5 shrink-0" aria-hidden="true" />}
              <span className="flex-1">{voiceMsg.text}</span>
              {!listening && <button type="button" onClick={() => setVoiceMsg(null)} aria-label="Dismiss" className="-m-1 p-1"><X size={14} /></button>}
            </div>
          )}
          {file && (
            <div className="mb-2 inline-flex max-w-full items-center gap-2 rounded-full border border-line bg-subtle py-1 pl-3 pr-1 text-[13px]">
              <FileSpreadsheet size={15} className="shrink-0 text-success" /> <span className="truncate">{file.name}</span>
              <button type="button" onClick={() => setFile(null)} aria-label="Remove file" className="grid h-7 w-7 place-items-center rounded-full text-content-muted active:bg-raised"><X size={14} /></button>
            </div>
          )}

          <div className="mb-2 flex items-center justify-between gap-2">
            <div role="radiogroup" aria-label="Answer type" className="inline-flex rounded-full border border-line bg-subtle p-0.5">
              {[['quick', 'Quick', Zap], ['full', 'Detailed', BarChart3]].map(([k, l, Icon]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} onClick={() => { buzz(); setMode(k); }} disabled={busy}
                        className={`inline-flex h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium ${mode === k ? 'bg-card text-content shadow-glow-1' : 'text-content-muted'}`}>
                  <Icon size={13} className={mode === k ? 'text-brand' : ''} aria-hidden="true" /> {l}
                </button>
              ))}
            </div>
            <span className="truncate text-[11.5px] text-content-muted">{mode === 'quick' ? 'Short answer, fastest' : 'Charts & tables, slower'}</span>
          </div>

          <div className={`flex items-end gap-1 rounded-[26px] border bg-card p-1 transition-[border-color,box-shadow] duration-fast ${listening ? 'border-brand shadow-glow-violet' : 'border-line-strong focus-within:border-brand/60 focus-within:ring-2 focus-within:ring-brand/15'}`}>
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden"
                   onChange={(e) => { setFile(e.target.files?.[0] || null); e.target.value = ''; }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy} className={`${iconBtn} disabled:opacity-40`} aria-label="Attach an Excel template">
              <Paperclip size={20} strokeWidth={1.75} />
            </button>
            <textarea ref={taRef} value={text} onChange={(e) => setText(e.target.value)} rows={1}
                      enterKeyHint="send" autoComplete="off" autoCorrect="on" spellCheck
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
                      aria-label="Your question"
                      placeholder={listening ? 'Listening…' : file ? 'What should go into the workbook?' : 'Ask about sale, stock, PO…'}
                      className="max-h-[132px] min-h-[44px] flex-1 resize-none bg-transparent px-1 py-[11px] text-[16px] leading-[22px] text-content placeholder:text-content-muted focus:outline-none" />
            {hasText && !listening ? (
              <button type="button" onClick={() => send()} disabled={busy || !online} aria-label="Send"
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-brand text-white shadow-glow-1 transition-transform duration-fast active:scale-95 disabled:opacity-40">
                <ArrowUp size={21} strokeWidth={2.25} />
              </button>
            ) : (
              <button type="button" onClick={() => { buzz(); toggleMic(); }} disabled={!voiceOk || busy}
                      aria-label={listening ? 'Stop listening' : 'Speak your question'} aria-pressed={listening}
                      title={voiceOk ? undefined : 'Voice needs Chrome or Safari on an HTTPS address'}
                      className={`grid h-11 w-11 shrink-0 place-items-center rounded-full transition-transform duration-fast active:scale-95 disabled:opacity-40 ${listening
                        ? `bg-brand text-white ${motionOK ? 'ma-ring' : ''}` : 'bg-brand-soft text-brand'}`}>
                {listening ? <Square size={16} className="fill-current" /> : <Mic size={21} strokeWidth={1.9} />}
              </button>
            )}
          </div>
        </div>
      </footer>

      {/* ── More ── */}
      <Sheet open={sheet} onClose={() => setSheet(false)} label="Settings">
        <div className="space-y-5 px-5 pb-2 pt-2">
          <div className="flex items-center gap-3">
            <span className="grid h-11 w-11 place-items-center rounded-full bg-brand-soft font-display text-[16px] font-semibold text-brand">
              {(firstName || '?').slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold text-content">{user?.full_name || user?.username}</div>
              <div className="text-[12.5px] text-content-muted">{asOf ? `Command Center data as of ${fmtDate(asOf)}` : 'V2 MIS'}</div>
            </div>
          </div>

          <div>
            <div className="mb-2 text-[12.5px] font-semibold text-content-secondary">Answer style</div>
            <Segmented label="Answer style" value={mode} onChange={setMode} disabled={busy}
                       options={[['quick', 'Quick', Zap], ['full', 'Detailed', BarChart3]]} />
            <p className="mt-1.5 text-[12px] text-content-muted">Detailed adds charts and tables you can save as PNG, PDF or Excel.</p>
          </div>

          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold text-content-secondary"><Languages size={14} /> Voice language</div>
            <Segmented label="Voice language" value={lang} onChange={setLang} disabled={listening || !voiceOk}
                       options={[['hi-IN', 'Hinglish'], ['en-IN', 'English']]} />
            {!voiceOk && <p className="mt-1.5 text-[12px] text-content-muted">Voice input needs Chrome or Safari on the HTTPS address.</p>}
          </div>

          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {[
              { icon: theme === 'dark' ? Sun : Moon, label: theme === 'dark' ? 'Day theme' : 'Evening theme', onClick: toggleTheme },
              installEvt && { icon: Smartphone, label: 'Install app', onClick: install },
              { icon: Monitor, label: 'Open full Command Center', onClick: () => navigate('/sf-mis-command-center') },
              { icon: LogOut, label: 'Sign out', onClick: signOut, danger: true },
            ].filter(Boolean).map((it) => (
              <button key={it.label} type="button" onClick={it.onClick}
                      className={`flex min-h-[52px] w-full items-center gap-3 bg-card px-4 text-left text-[15px] active:bg-raised ${it.danger ? 'text-danger' : 'text-content'}`}>
                <it.icon size={18} strokeWidth={1.75} className={it.danger ? '' : 'text-content-secondary'} />
                <span className="flex-1">{it.label}</span>
                {!it.danger && <ChevronRight size={16} className="text-content-muted" />}
              </button>
            ))}
          </div>
          <p className="text-center text-[11.5px] text-content-muted">Answers come only from V2 MIS data · stored (D-1) and live</p>
        </div>
      </Sheet>
    </div>
  );
}
