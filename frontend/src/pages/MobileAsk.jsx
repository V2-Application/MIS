import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowUp, Check, ChevronRight, Languages, LogOut, MessageSquarePlus, Mic, Moon, MoreVertical, Phone, PlayCircle, PlusSquare, RefreshCw, Share, Smartphone, Square, Sun, Volume2, VolumeX, WifiOff, X,
} from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { pageCan } from '../services/permGate';
import { useTheme } from '../contexts/useTheme';
import { useMotionPrefs } from '../lib/motionPrefs';
import V2Mark from '../components/brand/V2Mark';
import { DEVICE_MIC_FIRST, Markdown, STT_CREDIT_MSG, useAskVoice, useSarvamVoice } from '../components/commandCenter/askShared';
import { VoiceCallButton } from '../components/voice/VoiceCallOverlay';
import AskPrefs from '../components/commandCenter/AskPrefs';
import { useCallTranscript } from '../components/voice/callTranscript';
import { askCc, getAskSttStatus, getCcChatStatus, getCcPulse, resetCcChat, transcribeAsk } from '../services/commandCenterApi';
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

/* Reading an answer aloud (03-Dec-2026, "like Claude voice"): the phone's own voice (speechSynthesis - free,
   on-device). Only the opening of the answer is read - the direct answer, not the tables - with the MIS
   short forms said in full ("Rs 11.37 L" -> "11.37 lakh rupees", "LYSP" -> "last year same period"). */
const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
const SPEAK_KEY = 'ma-speak-answers';
function forSpeech(md) {
  const lines = String(md || '').split('\n')
    .filter((l) => !/^\s*\|/.test(l) && !/^\s*[-*_]{3,}\s*$/.test(l))   // no tables or rules
    .map((l) => l.replace(/^\s*#+\s*/, '').replace(/^\s*[-*•]\s+/, '').replace(/^\s*\d+\.\s+/, ''))
    .map((l) => l.trim()).filter(Boolean)
    .map((l) => (/[.!?:]$/.test(l.replace(/[*_`]+$/, '')) ? l : `${l}.`));   // each point its own sentence
  let t = lines.join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
  t = t.replace(/Rs\.?\s?([\d.,]+)\s?Cr\b/gi, '$1 crore rupees').replace(/Rs\.?\s?([\d.,]+)\s?L\b/g, '$1 lakh rupees')
    .replace(/Rs\.?\s?([\d.,]+)\s?K\b/g, '$1 thousand rupees').replace(/Rs\.?\s?/g, 'rupees ')
    .replace(/([\d.]+)\s?Cr\b/g, '$1 crore').replace(/([\d.]+)\s?L\b/g, '$1 lakh')
    .replace(/[−–]\s?(?=\d)/g, 'minus ').replace(/\+(?=\d)/g, 'plus ').replace(/%/g, ' percent')
    .replace(/\bLYSP\b/g, 'last year same period').replace(/\bLFL\b/g, 'like for like').replace(/\bMTD\b/g, 'month to date')
    .replace(/\bYTD\b/g, 'year to date').replace(/\bGM\b/g, 'G M').replace(/\bD-1\b/g, '').replace(/\bbps\b/g, 'basis points')
    .replace(/\b0?(\d{1,2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/g, '$1 $2')   // 02-Dec -> 2 Dec
    .replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  // The direct answer: whole sentences up to ~320 characters.
  const out = [];
  // Sentence ends are a stop followed by a space - "11.37" stays one number.
  for (const sentence of t.split(/(?<=[.!?])\s+/)) {
    if (out.length && (out.join(' ') + sentence).length > 320) break;
    out.push(sentence.trim());
  }
  return out.join(' ');
}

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
           className="ma-sheet absolute inset-x-0 bottom-0 max-h-[90dvh] overflow-y-auto overscroll-contain rounded-t-2xl border-t border-line bg-card pb-[max(1rem,env(safe-area-inset-bottom))] text-content-body shadow-glow-3 outline-none">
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

/* Sarvam key check (10-Dec-2026, ask_stt /status?check=1): one short label for the header, the full sentence on hover. */
const SARVAM_STATE = {
  ok: 'Sarvam voice working',
  bad_key: 'Sarvam key refused (invalid API key)',
  credit: 'Sarvam out of credit',
  missing: 'Sarvam key not set on the server',
  busy: 'Sarvam busy right now',
  error: 'Sarvam not reachable',
};
function sarvamBadgeFor(h) {
  if (!h) return null;
  const ok = h.state === 'ok' || h.state === 'busy';
  const using = ok ? 'Sarvam' : h.gemini ? 'Gemini' : 'device voice';
  let title = `${SARVAM_STATE[h.state] || h.state}. Voice input uses ${using}.`;
  if (h.restart) {
    title += h.fileState === 'ok'
      ? ' A new key in .env works - restart ml-engine to use it.'
      : ` The new key in .env does not work either (${SARVAM_STATE[h.fileState] || h.fileState}).`;
  }
  const label = ok ? (h.restart && h.fileState === 'ok' ? 'Sarvam ✓ (restart for new key)' : 'Sarvam ✓')
    : h.state === 'bad_key' ? `Sarvam key invalid · using ${using}`
      : h.state === 'credit' ? `Sarvam no credit · using ${using}`
        : h.state === 'missing' ? `Sarvam not set · using ${using}`
          : `Sarvam down · using ${using}`;
  return { ok, label: h.restart && !ok && h.fileState === 'ok' ? `${label} · restart for new key` : label, title };
}

/* The tutorial video, played inside the page: dark backdrop, close with X, Escape or a tap outside. */
function TutorialPlayer({ onClose }) {
  const vid = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); vid.current?.pause(); };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center bg-black/85 p-3 pt-[max(12px,env(safe-area-inset-top))]"
         role="dialog" aria-modal="true" aria-label="V2 Ask tutorial video" onClick={onClose}>
      <div className="w-full max-w-[960px]" onClick={(e) => e.stopPropagation()}>
        <div className="mb-2 flex items-center justify-between text-white">
          <div className="text-[15px] font-semibold">V2 Ask · Tutorial <span className="font-normal text-white/60">· 1:30</span></div>
          <button type="button" onClick={onClose} aria-label="Close tutorial"
                  className="grid h-10 w-10 place-items-center rounded-full bg-white/10 active:bg-white/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60">
            <X size={20} />
          </button>
        </div>
        {/* The narration is captioned inside the video itself. */}
        <video ref={vid} className="aspect-video w-full rounded-xl bg-black shadow-2xl" src="/tutorials/v2-ask-mobile.mp4"
               poster="/tutorials/v2-ask-mobile.jpg" controls autoPlay playsInline preload="auto" />
        <p className="mt-2 text-center text-[12px] text-white/60">Turn the phone sideways or tap full screen for a bigger view.</p>
      </div>
    </div>
  );
}

export default function MobileAsk() {
  const { user, logout } = useAuth();
  // Voice Call needs Command Center RUN (Role Management), as the server's /voice/ticket does.
  const canCall = pageCan('run', { module: 'sfwg_mis_ceo' });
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
  // Tutorial video (10-Dec-2026): public/tutorials/v2-ask-mobile.mp4 plays inside the page, from the welcome
  // screen or the menu. The service worker leaves /tutorials/ alone, so the 7 MB video is never cached.
  const [tutorial, setTutorial] = useState(false);
  const [installEvt, setInstallEvt] = useState(() => (typeof window !== 'undefined' ? window.__v2InstallEvt || null : null));
  // "Add to home screen" card. Android/desktop Chrome fire beforeinstallprompt (we keep it and show our
  // own Install button - preventDefault stops Chrome's mini-banner, so this card MUST be visible);
  // iPhone/iPad never prompt, so they get the Share > Add to Home Screen steps. Plain http (a LAN IP)
  // cannot install at all - say so. Hidden once installed, or for 7 days after "Not now".
  const [installHidden, setInstallHidden] = useState(() => {
    try { return isStandalone() || Number(localStorage.getItem(INSTALL_HIDE_KEY) || 0) > Date.now(); } catch { return isStandalone(); }
  });
  const hideInstall = () => { setInstallHidden(true); try { localStorage.setItem(INSTALL_HIDE_KEY, String(Date.now() + 7 * 864e5)); } catch { /* fine */ } };
  // ── Updates (03-Dec-2026) ── The installed app has no browser reload button. The page is fetched
  // network-first on every open (sw.js), but a phone keeps the app alive in the background for days.
  // So: the app compares its own build (the hashed /assets/index-*.js it was loaded with) with the one
  // the server has now - on open and whenever it comes back to the foreground, at most once a minute -
  // and offers "Update"; and the menu has "Reload app" for anyone who wants to force it.
  const [newVersion, setNewVersion] = useState(false);
  const [reloading, setReloading] = useState(false);
  useEffect(() => {
    const mine = document.querySelector('script[type="module"][src*="/assets/index-"]')?.getAttribute('src');
    if (!mine) return undefined;   // dev server: no hashed build to compare
    let last = 0;
    const check = async () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 60000 || !navigator.onLine) return;
      last = Date.now();
      try {
        // Own address + no-store: sw.js lets it through to the server (an older sw.js caches /m).
        const html = await (await fetch('/m?version-check=1', { cache: 'no-store', credentials: 'same-origin' })).text();
        const live = html.match(/\/assets\/index-[\w-]+\.js/)?.[0];
        if (live && !mine.endsWith(live)) setNewVersion(true);
      } catch { /* offline - try next time */ }
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    return () => { document.removeEventListener('visibilitychange', check); window.removeEventListener('focus', check); };
  }, []);
  // Hard refresh: newest service worker, drop the app's cached files, load again from the server.
  // Sign-in and the saved conversation are kept (cookie / localStorage, not these caches).
  const hardRefresh = async () => {
    setReloading(true);
    buzz(10);
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      await reg?.update();
      const keys = (await window.caches?.keys()) || [];
      await Promise.all(keys.filter((k) => k.startsWith('ask-')).map((k) => window.caches.delete(k)));
    } catch { /* reload anyway */ }
    window.location.reload();
  };
  const builtAt = (() => {
    const d = new Date(import.meta.env.VITE_BUILT_AT || '');
    return Number.isNaN(d.getTime()) ? null
      : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  })();

  const installKind = installHidden ? null
    : (typeof window !== 'undefined' && !window.isSecureContext) ? 'insecure'
      : installEvt ? 'prompt' : isIos() ? 'ios' : null;

  const scroller = useRef(null);
  const taRef = useRef(null);
  const abortRef = useRef(null);
  const lastAnswerRef = useRef(null);
  const sendRef = useRef(null);
  const firstName = (user?.full_name || user?.username || '').split(/\s+/)[0];

  // Voice sends by itself, like Claude's voice mode (user, 03-Dec-2026). Misheard words are handled by the
  // assistant: the question goes with via: 'voice', which tells it to read the text by sound (ceo_chat.py).
  const silenceRef = useRef(null);
  const handsFree = useRef(false);
  const [hfUi, setHfUi] = useState(false);   // mirrors handsFree for the hint text
  const setHF = (v) => { handsFree.current = v; setHfUi(v); };
  const onDone = useCallback((heard) => { clearTimeout(silenceRef.current); buzz(10); sendRef.current?.(heard, { voice: true }); }, []);
  // Hands-free (tapped) listening ends by itself after a pause; held listening ends when let go.
  const finishRef = useRef(null);
  const onSpeech = useCallback(() => {
    clearTimeout(silenceRef.current);
    if (handsFree.current) silenceRef.current = setTimeout(() => finishRef.current?.(), 2200);
  }, []);
  // Speech to text (04-Dec-2026): Sarvam when the server has it (records, then writes it down - store codes and
  // Hinglish heard far better); the browser's own recogniser when it does not, or after Sarvam fails once.
  const browserVoice = useAskVoice({ text, setText, onDone, onSpeech });
  const [sttReady, setSttReady] = useState(false);
  const [sttDown, setSttDown] = useState(null);   // why Sarvam was dropped for this visit
  const [sarvamHealth, setSarvamHealth] = useState(null);   // 10-Dec-2026: Sarvam key check, shown in the header
  useEffect(() => {
    // Every device asks (check=1) so the header can say whether the Sarvam key works; the mic choice below
    // still ignores it on Android / desktop, which use the device's own recogniser.
    getAskSttStatus(true).then((r) => {
      setSarvamHealth(r?.sarvam ? { ...r.sarvam, gemini: !!r.gemini } : null);
      if (DEVICE_MIC_FIRST) return;
      setSttReady(!!r?.configured);
      if (r?.down === 'credit') setSttDown('credit');   // Sarvam out of credit: the phone's recogniser, and say so
    }).catch(() => setSttReady(false));
  }, []);
  const sarvamBadge = sarvamBadgeFor(sarvamHealth);
  const onSttFail = useCallback((why) => setSttDown(why || 'failed'), []);
  const sarvamVoice = useSarvamVoice({
    text, setText, onDone, onSpeech, onFail: onSttFail, transcribe: transcribeAsk, lang: browserVoice.lang, setLang: browserVoice.setLang,
  });
  const sarvamOn = !DEVICE_MIC_FIRST && sttReady && !sttDown && sarvamVoice.voiceOk;
  const mic = sarvamOn ? sarvamVoice : browserVoice;
  const creditNote = useRef(false);
  useEffect(() => {
    if (sttDown !== 'credit' || creditNote.current) return;
    creditNote.current = true;
    if (!sarvamVoice.voiceMsg) sarvamVoice.setVoiceMsg({ kind: 'info', text: STT_CREDIT_MSG });
  }, [sttDown, sarvamVoice]);
  const {
    voiceOk, listening, ready, lang, setLang, relang, start, finish, cancel, stopVoice, releaseMic,
  } = mic;
  const transcribing = sarvamOn && sarvamVoice.transcribing;
  const liveWords = !sarvamOn;
  // After a Sarvam failure its message stays on screen (the browser recogniser takes the next question).
  const voiceMsg = mic.voiceMsg || (sttDown ? sarvamVoice.voiceMsg : null);
  const setVoiceMsg = (v) => { mic.setVoiceMsg(v); if (!v) sarvamVoice.setVoiceMsg(null); };
  // continuous / keepStream stay OFF (03-Dec-2026): turning them on stopped voice working on real phones -
  // restarting the recogniser outside a tap is refused on iPhone Safari and some Android builds. This is the
  // recogniser set-up that worked; it ends by itself after a pause, which is what hands-free wants anyway.
  finishRef.current = finish;
  // A short buzz the moment the mic is really recording (Android; iPhone has no web vibration).
  useEffect(() => { if (ready) buzz(30); }, [ready]);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!listening) { setElapsed(0); return undefined; }
    const t0 = Date.now();
    const iv = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => clearInterval(iv);
  }, [listening]);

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

  // ── Answers read aloud ──
  const [speakOn, setSpeakOnState] = useState(() => { try { return localStorage.getItem(SPEAK_KEY) !== '0'; } catch { return true; } });
  const setSpeakOn = (v) => { setSpeakOnState(v); try { localStorage.setItem(SPEAK_KEY, v ? '1' : '0'); } catch { /* fine */ } };
  const [speaking, setSpeaking] = useState(false);
  const speakTok = useRef(0);   // the latest speak() - an older watchdog leaves it alone
  const [speakingIdx, setSpeakingIdx] = useState(-1);   // which answer is being read (its 🔊 shows Stop)
  const stopSpeaking = () => { speakTok.current += 1; if (canSpeak) window.speechSynthesis.cancel(); setSpeaking(false); setSpeakingIdx(-1); };
  // iPhone only lets a page speak after it has spoken during a tap: a silent word on the mic press unlocks it.
  const unlockSpeech = () => {
    if (!canSpeak) return;
    try { const u = new window.SpeechSynthesisUtterance(' '); u.volume = 0; window.speechSynthesis.speak(u); } catch { /* fine */ }
  };
  // Silent phone (03-Dec-2026): iPhone mutes web speech in silent mode and can refuse speech that was not
  // started by a tap - so every answer has its own 🔊 (a tap always works), and a refusal is shown, not hidden.
  // Stops after a few minutes (08-Dec-2026): the "Natural / Online / Google" voices are network voices -
  // Chrome cuts one off after ~15 s of speech and, after a while, can leave the engine stuck "speaking" with
  // no sound until a reload; Chrome can also drop an utterance it holds no reference to, so its end never
  // comes. So: the answer is read a sentence at a time (short pieces), each piece is held in a ref, a piece
  // that does not start (4 s) or does not finish (its length + 10 s) is cancelled and said again with the
  // device's own offline voice - used for the rest of the session - and a stuck engine is reported.
  const uttRef = useRef(null);
  const offlineOnly = useRef(false);
  const speak = (md, idx = -1) => {
    const said = forSpeech(md);
    if (!canSpeak || !said) return;
    // No sound on iPhone (04-Dec-2026): the mic capture held open between questions (useAskVoice keepStream)
    // keeps iOS audio in record mode - web speech is then muted / sent to the earpiece while the orange mic
    // dot stays lit. Close the mic before speaking; the next mic tap opens it again.
    releaseMic();
    const synth = window.speechSynthesis;
    synth.cancel();
    synth.resume();   // Chrome / iOS can be left paused after a cancel
    const want = lang === 'hi-IN' ? ['hi-IN', 'en-IN'] : ['en-IN', 'hi-IN'];
    const online = (x) => /natural|online|google|enhanced|premium/i.test(x.name || '') || x.localService === false;
    const pickVoice = (offline) => {
      const voices = synth.getVoices();
      const of = (l) => voices.filter((x) => x.lang?.replace('_', '-') === l);
      // Best voice for the language: a natural / online one first (much clearer) unless it has failed here.
      return want.map((l) => (offline ? of(l).find((x) => !online(x)) || of(l)[0] : of(l).find(online) || of(l)[0])).find(Boolean);
    };
    // Sentences, then pieces of at most ~180 characters (a long sentence is split at a comma or space).
    const pieces = said.split(/(?<=[.!?।])\s+/).flatMap((t) => {
      const out = [];
      let rest = t.trim();
      while (rest.length > 180) {
        const comma = rest.lastIndexOf(', ', 180);
        const cut = comma > 60 ? comma + 1 : rest.lastIndexOf(' ', 180);
        out.push(rest.slice(0, cut > 60 ? cut : 180)); rest = rest.slice(cut > 60 ? cut : 180).replace(/^[,\s]+/, '');
      }
      if (rest) out.push(rest);
      return out;
    }).filter((t) => /[\p{L}\p{N}]/u.test(t));   // Hindi (Devanagari) too
    const token = ++speakTok.current;
    const done = () => { if (token === speakTok.current) { uttRef.current = null; setSpeaking(false); setSpeakingIdx(-1); } };
    const fail = (text) => { synth.cancel(); done(); setVoiceMsg({ kind: 'error', text }); };
    let i = 0;
    const sayPiece = (retry) => {
      if (token !== speakTok.current) return;
      if (i >= pieces.length) { done(); return; }
      const text = pieces[i];
      const v = pickVoice(offlineOnly.current);
      const u = new window.SpeechSynthesisUtterance(text);
      if (v) u.voice = v;
      u.lang = v?.lang || want[0];
      u.rate = 1;
      uttRef.current = u;   // held: an utterance Chrome can collect never ends
      let started = false;
      let over = false;
      const timers = [];
      const finish = () => { over = true; timers.forEach(clearTimeout); };
      const tryAgainOffline = (why) => {
        finish();
        synth.cancel();
        if (!retry && v && online(v)) { offlineOnly.current = true; setTimeout(() => sayPiece(true), 120); return; }
        fail(why);
      };
      u.onstart = () => { started = true; };
      u.onend = () => { if (over) return; finish(); i += 1; sayPiece(false); };
      u.onerror = (e) => {
        if (over || token !== speakTok.current) return;
        if (e?.error === 'interrupted' || e?.error === 'canceled') { finish(); return; }
        tryAgainOffline(`The phone did not play the answer (${e?.error || 'error'}). Tap 🔊 on the answer to hear it.`);
      };
      // Not started in 4 s (silent mode, a refused or stuck voice) - or started but never finished.
      timers.push(setTimeout(() => {
        if (!over && !started && token === speakTok.current) tryAgainOffline('The phone did not start reading. Turn off silent mode, then tap 🔊 on the answer.');
      }, 4000));
      timers.push(setTimeout(() => {
        if (!over && token === speakTok.current) tryAgainOffline('Reading stopped half-way. Tap 🔊 on the answer to hear it again.');
      }, 10000 + text.length * 120));
      synth.speak(u);
    };
    setSpeaking(true); setSpeakingIdx(idx);
    sayPiece(false);
  };
  useEffect(() => () => { if (canSpeak) window.speechSynthesis.cancel(); }, []);

  const send = async (q, { voice = false } = {}) => {
    const message = (q ?? text).trim();
    if (!message || busy || !online) return;
    buzz(10);
    stopVoice();
    stopSpeaking();
    taRef.current?.blur();
    setMsgs((m) => [...m, { role: 'user', text: message, at: timeNow(), voice }]);
    setText(''); setBusySince(Date.now());
    const ctl = new AbortController();
    abortRef.current = ctl;
    try {
      const r = await askCc({ conv_id: convId, message, context, mode: 'quick', ...(voice ? { via: 'voice' } : {}) }, { signal: ctl.signal });
      setConvId(r.conv_id);
      const lost = r.new_conversation ? [{ role: 'note', text: 'The earlier conversation had expired, so this started a new one.' }] : [];
      setMsgs((m) => [...m, ...lost, { role: 'assistant', text: r.answer, at: timeNow() }]);
      buzz(12);
      if (voice && speakOn) speak(r.answer, msgs.length + 1 + lost.length);   // asked by voice: answer by voice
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

  // ── Voice ──
  // TAP the mic: hands-free - it listens through short pauses and stops by itself ~2 s after you stop
  //   speaking (or tap ✓). HOLD the mic: it listens while held; let go to finish, SLIDE LEFT to cancel.
  // Either way, when listening ends what was heard is sent (onDone above), like Claude's voice mode.
  // Cancel (✕) throws the words away at any time.
  const holding = useRef(false);
  const pressedAt = useRef(0);
  const startX = useRef(0);
  const [cancelArmed, setCancelArmed] = useState(false);
  const pressStart = async (x = 0) => {
    if (!voiceOk || busy || transcribing) return;
    if (listening) { buzz(8); clearTimeout(silenceRef.current); finish(); return; }   // ✓ while hands-free
    if (holding.current) return;
    holding.current = true;
    setHF(false);
    pressedAt.current = Date.now();
    startX.current = x;
    setCancelArmed(false);
    stopSpeaking();
    unlockSpeech();
    buzz(15);
    setText('');
    const r = await start({ fresh: true });
    if (!r.started) { holding.current = false; return; }
    // Let go while the microphone was opening (or the permission prompt was up): carry on hands-free.
    // Nothing heard in 8 s ends the session (useAskVoice).
    if (!holding.current) setHF(true);
  };
  const pressMove = (x) => {
    if (!holding.current || handsFree.current) return;
    const armed = startX.current - x > 70;
    if (armed !== cancelArmed) { buzz(armed ? 20 : 5); setCancelArmed(armed); }
  };
  const doCancel = () => {
    clearTimeout(silenceRef.current);
    holding.current = false; setHF(false);
    setCancelArmed(false);
    buzz(20);
    cancel();
  };
  const pressEnd = () => {
    if (!holding.current) return;
    holding.current = false;
    if (cancelArmed) { doCancel(); return; }
    if (Date.now() - pressedAt.current < 350) {   // a tap: keep listening, hands-free
      setHF(true);
      return;
    }
    buzz(8);
    finish();
  };
  const clearText = () => { setText(''); stopVoice(); taRef.current?.focus(); };

  const newChat = () => {
    if (busy) stop();
    if (convId) resetCcChat(convId).catch(() => {});
    setConvId(null); setMsgs([]); setText(''); stopVoice(); stopSpeaking();
    buzz();
  };
  const openTutorial = () => { stopSpeaking(); releaseMic(); setTutorial(true); };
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
  const onCallEvent = useCallTranscript({ setMsgs, setConvId });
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
            <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-content-muted">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${!online ? 'bg-warning' : status?.configured === false ? 'bg-danger' : 'bg-success'}`} />
              <span className="truncate">{!online ? 'Offline' : asOf ? `Data as of ${fmtDate(asOf)} · D-1` : 'Connecting…'}</span>
              {sarvamBadge && (
                <span title={sarvamBadge.title} className={`shrink-0 truncate ${sarvamBadge.ok ? 'text-success' : 'text-warning'}`}>
                  · {sarvamBadge.label}
                </span>
              )}
            </div>
          </div>
          {/* Voice Call (07-Dec-2026): VOICE_CALL_ENABLED=1 on the server; always on the dev server. */}
          {canCall && (status?.voiceCall || import.meta.env.DEV) && (
            <VoiceCallButton className={`${iconBtn} disabled:opacity-35`} disabled={!online} maxMinutes={status?.voiceMaxMinutes}
                             lang={lang} convId={convId} onOpen={() => { stopSpeaking(); releaseMic(); }}
                             onCallEvent={onCallEvent} />
          )}
          <button type="button" onClick={newChat} disabled={!msgs.length && !text} className={`${iconBtn} disabled:opacity-35`} aria-label="New conversation" title="New conversation">
            <MessageSquarePlus size={21} strokeWidth={1.75} />
          </button>
          <button type="button" onClick={() => setSheet(true)} className={iconBtn} aria-label="Settings" title="Settings">
            <MoreVertical size={21} strokeWidth={1.75} />
          </button>
        </div>
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] bg-brand" />
      </header>

      {newVersion && (
        <div role="status" className="ma-fade flex shrink-0 items-center gap-2 border-b border-brand/20 bg-brand-soft px-4 py-2 text-[13.5px] text-content">
          <RefreshCw size={15} className="shrink-0 text-brand" aria-hidden="true" />
          <span className="flex-1">A new version of the app is ready.</span>
          <button type="button" onClick={hardRefresh} disabled={reloading}
                  className="min-h-[34px] rounded-full bg-brand px-3.5 text-[13px] font-semibold text-white disabled:opacity-60">
            {reloading ? 'Updating…' : 'Update'}
          </button>
        </div>
      )}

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
                <span><b className="text-content">Tap the mic</b> below and speak - or hold it while you talk</span>
                <span>It asks as soon as you finish, and reads the answer back. Or just type.</span>
                <span aria-hidden="true" className="mt-2 text-[18px] text-brand">↓</span>
              </div>
              <button type="button" onClick={() => openTutorial()}
                      className="mt-6 inline-flex items-center gap-2 rounded-full border border-line bg-card px-4 py-2 text-[14px] font-medium text-content shadow-sm active:bg-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                <PlayCircle size={18} className="text-brand" /> Watch the tutorial <span className="text-content-muted">· 1:30</span>
              </button>
            </section>
          )}

          {msgs.map((m, i) => (
            <div key={i} ref={i === lastAssistant ? lastAnswerRef : undefined} className="scroll-mt-3">
              {m.role === 'user' ? (
                <div className="ma-in flex flex-col items-end">
                  <div className="max-w-[86%] whitespace-pre-wrap break-words rounded-[20px] rounded-br-md bg-brand px-4 py-2.5 text-[15px] leading-snug text-white shadow-glow-1">{m.text}</div>
                  {m.at && <div className="mt-1 flex items-center gap-1 pr-1 text-[11px] text-content-muted">{m.voice && <Mic size={11} aria-label="Spoken" />}{m.at}</div>}
                </div>
              ) : m.role === 'assistant' ? (
                <article className="ma-in min-w-0">
                  <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-content-muted">
                    <V2Mark size={16} title="" />
                    <span className="font-hud font-semibold uppercase tracking-[0.14em] text-content-secondary">Command Center</span>
                    {m.at && <span>· {m.at}</span>}
                    {canSpeak && (
                      <button type="button" onClick={() => { buzz(); if (speakingIdx === i) stopSpeaking(); else speak(m.text, i); }}
                              aria-label={speakingIdx === i ? 'Stop reading' : 'Read this answer aloud'}
                              className={`-my-2 ml-auto grid h-9 w-9 place-items-center rounded-full active:bg-raised ${speakingIdx === i ? 'text-brand' : 'text-content-muted'}`}>
                        {speakingIdx === i ? <Square size={13} fill="currentColor" /> : <Volume2 size={17} />}
                      </button>
                    )}
                  </div>
                  <div className="ma-answer min-w-0 rounded-2xl border border-line bg-card px-3.5 py-3 shadow-glow-1">
                    <Markdown text={m.text} className="text-[15px] leading-[1.6] text-content-body" />
                  </div>
                </article>
              ) : m.role === 'call' ? (
                <div className="flex items-center gap-2 py-1 text-[12px] text-content-muted" role="separator">
                  <span className="h-px flex-1 bg-line" />
                  <Phone size={12} aria-hidden="true" /><span className="font-semibold text-content-secondary">{m.text}</span>{m.at && <span>· {m.at}</span>}
                  <span className="h-px flex-1 bg-line" />
                </div>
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
          {listening ? (
            /* While listening: what it is doing, how long, the language (switchable mid-sentence) and how to stop. */
            <div role="status" aria-live="polite"
                 className={`mb-2 rounded-2xl px-3 py-2 transition-colors duration-fast ${cancelArmed ? 'bg-danger/10 text-danger' : 'bg-brand-soft text-content'}`}>
              <div className="flex items-center gap-2 text-[13.5px]">
                {cancelArmed
                  ? <X size={15} className="shrink-0" aria-hidden="true" />
                  : ready ? <span aria-hidden="true" className="ma-wave shrink-0"><i /><i /><i /><i /></span>
                    : <Mic size={15} className="shrink-0 animate-pulse text-content-muted" aria-hidden="true" />}
                <span className="font-semibold">{cancelArmed ? 'Let go to cancel' : ready ? 'Ab boliye · Speak now' : 'Ruko… · Wait'}</span>
                <span className="tabular-nums text-content-muted">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>
                <span className="flex-1" />
                <div role="radiogroup" aria-label="Voice language" className="flex rounded-full border border-line bg-card p-0.5 text-[12px]">
                  {[['hi-IN', 'Hinglish'], ['en-IN', 'English']].map(([k, l]) => (
                    <button key={k} type="button" role="radio" aria-checked={lang === k}
                            onClick={() => { if (lang !== k) { buzz(); relang(k); } }}
                            className={`min-h-[30px] rounded-full px-2.5 font-medium ${lang === k ? 'bg-brand text-white' : 'text-content-secondary'}`}>{l}</button>
                  ))}
                </div>
              </div>
              <div className="mt-1 text-[12px] text-content-muted">
                {cancelArmed ? 'Your words will be thrown away.'
                  : hfUi ? 'Speak - it stops by itself when you pause. Tap ✓ when done, ✕ to cancel.'
                    : 'Let go when done · slide ← to cancel'}
              </div>
            </div>
          ) : speaking ? (
            <div role="status" className="mb-2 flex items-center gap-2 rounded-xl bg-brand-soft px-3 py-2 text-[13.5px] text-content">
              <span aria-hidden="true" className="ma-wave shrink-0"><i /><i /><i /><i /></span>
              <span className="min-w-0 flex-1 leading-tight">
                Reading the answer aloud…
                <span className="block text-[11.5px] text-content-muted">No sound? Turn off silent mode and raise the volume.</span>
              </span>
              <button type="button" onClick={stopSpeaking}
                      className="-my-1 flex min-h-[34px] items-center gap-1 rounded-full border border-line bg-card px-3 text-[12.5px] font-medium text-content">
                <Square size={11} fill="currentColor" aria-hidden="true" /> Stop
              </button>
            </div>
          ) : voiceMsg && (
            <div role="status" className={`mb-2 flex items-center gap-2 rounded-xl px-3 py-2 text-[13.5px] ${voiceMsg.kind === 'error' ? 'bg-danger/10 text-danger' : 'bg-brand-soft text-content'}`}>
              <Mic size={15} className="shrink-0" aria-hidden="true" />
              <span className="flex-1">{voiceMsg.text}</span>
              <button type="button" onClick={() => setVoiceMsg(null)} aria-label="Dismiss" className="-m-1 p-1"><X size={14} /></button>
            </div>
          )}

          <div className={`flex items-end gap-1.5 rounded-[26px] border bg-card py-1 pr-1 transition-[border-color,box-shadow] duration-fast ${listening ? 'pl-1' : 'pl-4'} ${listening
            ? (cancelArmed ? 'border-danger' : 'border-brand shadow-glow-violet')
            : 'border-line-strong focus-within:border-brand/60 focus-within:ring-2 focus-within:ring-brand/15'}`}>
            {listening && (
              <button type="button" onClick={doCancel} aria-label="Cancel - throw these words away"
                      className={`grid h-12 w-12 shrink-0 place-items-center rounded-full transition-colors duration-fast ${cancelArmed ? 'bg-danger text-white' : 'bg-subtle text-content-secondary active:bg-raised'}`}>
                <X size={20} strokeWidth={2.25} />
              </button>
            )}
            <textarea ref={taRef} value={text} onChange={(e) => setText(e.target.value)} rows={1} readOnly={listening}
                      enterKeyHint="send" autoComplete="off" autoCorrect="on" spellCheck
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
                      aria-label="Your question"
                      placeholder={listening ? (!ready ? 'Ruko, mic khul raha hai…' : liveWords ? 'Ab boliye…' : 'Ab boliye… words appear when you finish')
                        : transcribing ? 'Likh rahe hain…' : 'Type your question…'}
                      className={`max-h-[132px] min-h-[46px] flex-1 resize-none bg-transparent py-3 text-[16px] leading-[22px] text-content placeholder:text-content-muted focus:outline-none ${cancelArmed ? 'line-through opacity-50' : ''}`} />
            {hasText && (
              <button type="button" onClick={clearText} aria-label="Clear"
                      className="grid h-12 w-9 shrink-0 place-items-center text-content-muted active:text-content">
                <X size={18} />
              </button>
            )}
            {hasText ? (
              <button type="button" onClick={() => send()} disabled={busy || !online} aria-label="Send"
                      className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-brand text-white shadow-glow-1 transition-transform duration-fast active:scale-95 disabled:opacity-40">
                <ArrowUp size={22} strokeWidth={2.25} />
              </button>
            ) : (
              <button type="button" disabled={!voiceOk || busy || !online}
                      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); pressStart(e.clientX); }}
                      onPointerMove={(e) => pressMove(e.clientX)}
                      onPointerUp={pressEnd} onPointerCancel={pressEnd} onContextMenu={(e) => e.preventDefault()}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && listening) { e.preventDefault(); doCancel(); return; }
                        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); pressStart(); }
                      }}
                      onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); pressEnd(); } }}
                      aria-label={listening ? (hfUi ? 'Done speaking' : 'Listening - let go when done') : 'Speak - tap, or hold while you talk'}
                      aria-pressed={listening}
                      title={voiceOk ? 'Tap to speak, or hold while you talk' : 'Voice needs Chrome or Safari on the HTTPS address'}
                      className={`ma-ptt grid h-12 w-12 shrink-0 place-items-center rounded-full transition-transform duration-fast disabled:opacity-40 ${listening
                        ? `bg-brand text-white ${hfUi ? '' : 'scale-110'} ${motionOK && !cancelArmed ? 'ma-ring' : ''}` : 'bg-brand text-white shadow-glow-1'}`}>
                {listening && hfUi ? <Check size={22} strokeWidth={2.5} /> : <Mic size={22} strokeWidth={2} />}
              </button>
            )}
          </div>
          <div className="mt-1.5 text-center text-[11.5px] text-content-muted">
            {!voiceOk ? 'Type your question - voice needs the HTTPS address'
              : listening ? '✕ cancels · it asks as soon as you finish'
                : 'Tap the mic to speak, or hold it · or type'}
          </div>
        </div>
      </footer>

      {tutorial && <TutorialPlayer onClose={() => setTutorial(false)} />}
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
            {/* Which recogniser is in use, and what the last recording held - for a voice problem report. */}
            <div className="mt-1.5 text-[11.5px] leading-snug text-content-muted">
              Voice: {sarvamOn ? 'server (Sarvam, then Gemini)' : `phone's own${sttDown ? ` (Sarvam off: ${sttDown})` : ''}`}
              {sarvamOn && sarvamVoice.lastDiag && (
                <span className="block">Last {sarvamVoice.lastDiag.at}: {sarvamVoice.lastDiag.sec} s · {sarvamVoice.lastDiag.kb} KB · {sarvamVoice.lastDiag.mime || '?'} · level {sarvamVoice.lastDiag.peak} · “{sarvamVoice.lastDiag.heard}”</span>
              )}
            </div>
          </div>
          <AskPrefs />
          <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {canSpeak && (
              <button type="button" role="switch" aria-checked={speakOn} onClick={() => { buzz(); if (speakOn) stopSpeaking(); setSpeakOn(!speakOn); }} className={`${row} text-content`}>
                {speakOn ? <Volume2 size={18} className="text-content-secondary" /> : <VolumeX size={18} className="text-content-secondary" />}
                <span className="flex-1">
                  <span className="block">Read answers aloud</span>
                  <span className="block text-[12px] text-content-muted">When you ask by voice</span>
                </span>
                <span aria-hidden="true" className={`relative h-6 w-10 rounded-full transition-colors ${speakOn ? 'bg-brand' : 'bg-line-strong'}`}>
                  <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-[left] ${speakOn ? 'left-[18px]' : 'left-0.5'}`} />
                </span>
              </button>
            )}
            <button type="button" onClick={() => { setSheet(false); openTutorial(); }} className={`${row} text-content`}>
              <PlayCircle size={18} className="text-content-secondary" />
              <span className="flex-1">
                <span className="block">Tutorial video</span>
                <span className="block text-[12px] text-content-muted">How to use V2 Ask · 1:30, Hinglish</span>
              </span>
              <ChevronRight size={16} className="text-content-muted" />
            </button>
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
            <button type="button" onClick={hardRefresh} disabled={reloading} className={`${row} text-content`}>
              <RefreshCw size={18} className={`text-content-secondary ${reloading && motionOK ? 'animate-spin' : ''}`} />
              <span className="flex-1">
                <span className="block">{reloading ? 'Reloading…' : 'Reload app'}</span>
                <span className="block text-[12px] text-content-muted">
                  {newVersion ? 'A new version is ready' : 'Get the latest version'}{builtAt ? ` · this one: ${builtAt}` : ''}
                </span>
              </span>
              {newVersion && <span className="h-2 w-2 rounded-full bg-brand" aria-hidden="true" />}
            </button>
            <button type="button" onClick={signOut} className={`${row} text-danger`}>
              <LogOut size={18} /><span className="flex-1">Sign out</span>
            </button>
          </div>
        </div>
      </Sheet>
    </div>
  );
}
