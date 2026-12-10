/* /install (10-Dec-2026): the link shared on WhatsApp. Public - no sign-in - so anyone can install V2 Ask
   (the PWA, public/manifest.webmanifest, start_url /m) before they log in.
   - Android: an "Install V2 Ask" button when the browser offers it (beforeinstallprompt, caught early in
     main.jsx as window.__v2InstallEvt), otherwise Chrome's menu steps.
   - iPhone / iPad: Apple allows no install button for any website, so Share > Add to Home Screen, step by step.
   - Opened inside WhatsApp / Instagram / Facebook's own browser: installing is not offered there, so the page
     says so first and (Android) offers "Open in Chrome".
   - The 1:30 tutorial video plays on the page. "Open V2 Ask" goes to /m, which asks for the login. */
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Check, Chrome, Download, ExternalLink, MoreVertical, PlayCircle, PlusSquare, Share, Smartphone,
} from 'lucide-react';
// Phone type, as on /m. The .ma-root class only exempts this page from the app-wide 8pt rule (index.css);
// the font is set inline because importing mobileAsk.css here split it into a shared chunk named
// "mobileAsk-*.css", which production did not serve (10-Dec-2026, /m and /install broke).
const PHONE_TYPE = {
  fontFamily: "'Inter Variable', Inter, ui-sans-serif, -apple-system, 'Segoe UI', Roboto, sans-serif",
  fontSize: 15, lineHeight: 1.45, WebkitTextSizeAdjust: '100%', WebkitTapHighlightColor: 'transparent',
};

const UA = typeof navigator !== 'undefined' ? navigator.userAgent : '';
const IS_IOS = /iphone|ipad|ipod/i.test(UA) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_ANDROID = /android/i.test(UA);
// In-app browsers: install is never offered inside them. Android WebViews carry "; wv)".
const IN_APP = /WhatsApp|FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat|; wv\)/i.test(UA);
const IOS_NOT_SAFARI = IS_IOS && /CriOS|FxiOS|EdgiOS/.test(UA);
const isStandalone = () => typeof window !== 'undefined'
  && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true);

function Step({ n, children }) {
  return (
    <li className="flex gap-3">
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-brand text-[13px] font-semibold text-white">{n}</span>
      <span className="pt-0.5 text-[15px] leading-relaxed text-content">{children}</span>
    </li>
  );
}

export default function InstallApp() {
  const [platform, setPlatform] = useState(IS_IOS ? 'ios' : 'android');
  const [evt, setEvt] = useState(() => (typeof window !== 'undefined' ? window.__v2InstallEvt || null : null));
  const [done, setDone] = useState(isStandalone);
  const [video, setVideo] = useState(false);

  useEffect(() => {
    document.title = 'Install V2 Ask';
    const prevFs = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = '16px';   // rem base back to 16px, as on /m
    const got = (e) => { e.preventDefault(); window.__v2InstallEvt = e; setEvt(e); };
    const installed = () => { window.__v2InstallEvt = null; setEvt(null); setDone(true); };
    window.addEventListener('beforeinstallprompt', got);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('beforeinstallprompt', got); window.removeEventListener('appinstalled', installed);
      document.documentElement.style.fontSize = prevFs;
    };
  }, []);

  const install = async () => {
    if (!evt) return;
    evt.prompt();
    const choice = await evt.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') setDone(true);
    window.__v2InstallEvt = null;
    setEvt(null);
  };

  // Android in-app browser: hand the same page to Chrome.
  const chromeIntent = typeof window !== 'undefined'
    ? `intent://${window.location.host}/install#Intent;scheme=https;package=com.android.chrome;end` : '#';

  return (
    <div className="ma-root min-h-[100dvh] bg-base text-content" style={PHONE_TYPE}>
      <div className="mx-auto flex max-w-[520px] flex-col px-5 pb-10 pt-[max(24px,env(safe-area-inset-top))]">
        <header className="flex items-center gap-3">
          <img src="/pwa/icon-192.png" alt="" className="h-14 w-14 rounded-2xl shadow-md" />
          <div>
            <h1 className="font-display text-[24px] font-semibold leading-tight">V2 Ask</h1>
            <p className="text-[14px] text-content-secondary">V2 Retail ka MIS assistant - aapke phone par</p>
          </div>
        </header>
        <p className="mt-4 text-[15px] leading-relaxed text-content-secondary">
          Sale, stock, stores aur plan - bol kar ya likh kar poochhiye. Phone par app ki tarah install kariye,
          Play Store ki zaroorat nahi.
        </p>

        {done ? (
          <div className="mt-6 rounded-2xl border border-success/40 bg-success/10 p-4">
            <div className="flex items-center gap-2 font-semibold text-success"><Check size={18} /> V2 Ask install ho gaya</div>
            <p className="mt-1 text-[14px] text-content-secondary">Home screen par V2 Ask icon se kholiye.</p>
          </div>
        ) : (
          <>
            {IN_APP && (
              <div className="mt-6 rounded-2xl border border-warning/50 bg-warning/10 p-4" role="alert">
                <div className="font-semibold">Pehle browser mein kholiye</div>
                <p className="mt-1 text-[14px] leading-relaxed text-content-secondary">
                  {IS_IOS
                    ? <>WhatsApp ke andar install nahi hota. Neeche ya upar <b>Safari</b> / <b>Open in browser</b> dabaiye, phir yeh steps kariye.</>
                    : <>WhatsApp ke andar install nahi hota. Upar <MoreVertical size={14} className="inline" aria-label="menu" /> dabakar <b>Open in Chrome</b> chuniye - ya neeche ka button dabaiye.</>}
                </p>
                {IS_ANDROID && (
                  <a href={chromeIntent} className="mt-3 inline-flex items-center gap-2 rounded-full bg-brand px-4 py-2 text-[14px] font-semibold text-white">
                    <ExternalLink size={16} /> Open in Chrome
                  </a>
                )}
              </div>
            )}

            {!IN_APP && platform === 'android' && evt && (
              <button type="button" onClick={install}
                      className="mt-6 flex h-14 items-center justify-center gap-2 rounded-2xl bg-brand text-[17px] font-semibold text-white shadow-glow-1 active:opacity-90">
                <Download size={20} /> Install V2 Ask
              </button>
            )}

            <div className="mt-6 flex rounded-full border border-line bg-card p-1 text-[14px]" role="tablist" aria-label="Phone">
              {[['android', 'Android'], ['ios', 'iPhone']].map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={platform === k} onClick={() => setPlatform(k)}
                        className={`flex-1 rounded-full py-2 font-medium ${platform === k ? 'bg-brand text-white' : 'text-content-secondary'}`}>
                  {label}
                </button>
              ))}
            </div>

            <section className="mt-4 rounded-2xl border border-line bg-card p-4">
              {platform === 'android' ? (
                <ol className="flex flex-col gap-3">
                  <Step n={1}>Yeh link <b>Chrome</b> mein kholiye <Chrome size={15} className="inline text-content-muted" aria-hidden="true" /></Step>
                  {evt
                    ? <Step n={2}>Upar <b>Install V2 Ask</b> dabaiye, phir <b>Install</b></Step>
                    : <Step n={2}>Upar <MoreVertical size={15} className="inline" aria-label="menu" /> menu dabaiye, <b>Install app</b> ya <b>Add to Home screen</b> chuniye</Step>}
                  <Step n={3}>Home screen par <b>V2 Ask</b> icon aa jaayega - wahan se kholiye</Step>
                </ol>
              ) : (
                <ol className="flex flex-col gap-3">
                  <Step n={1}>Yeh link <b>Safari</b> mein kholiye{IOS_NOT_SAFARI ? ' (ya isi browser mein aage badhiye)' : ''}</Step>
                  <Step n={2}><Share size={15} className="inline text-[#0a84ff]" aria-label="Share" /> <b>Share</b> dabaiye - {IOS_NOT_SAFARI ? 'address bar mein' : 'neeche beech mein'}</Step>
                  <Step n={3}>Neeche scroll karke <PlusSquare size={15} className="inline" aria-hidden="true" /> <b>Add to Home Screen</b> chuniye</Step>
                  <Step n={4}>Upar <b>Add</b> dabaiye - home screen par <b>V2 Ask</b> icon aa jaayega</Step>
                </ol>
              )}
            </section>
          </>
        )}

        <section className="mt-6">
          {video ? (
            // The narration is captioned inside the video itself.
            <video className="aspect-video w-full rounded-2xl bg-black shadow-lg" src="/tutorials/v2-ask-mobile.mp4"
                   poster="/tutorials/v2-ask-mobile.jpg" controls autoPlay playsInline preload="auto" />
          ) : (
            <button type="button" onClick={() => setVideo(true)} className="relative block w-full overflow-hidden rounded-2xl shadow-lg"
                    aria-label="Play the V2 Ask tutorial video, 1 minute 30 seconds">
              <img src="/tutorials/v2-ask-mobile.jpg" alt="" className="aspect-video w-full object-cover" />
              <span className="absolute inset-0 grid place-items-center bg-black/35">
                <span className="flex items-center gap-2 rounded-full bg-white/95 px-4 py-2 text-[14px] font-semibold text-content">
                  <PlayCircle size={20} className="text-brand" /> Tutorial dekhiye · 1:30
                </span>
              </span>
            </button>
          )}
        </section>

        <Link to="/m" className="mt-6 flex h-12 items-center justify-center gap-2 rounded-2xl border border-line bg-card text-[16px] font-semibold text-content active:bg-raised">
          <Smartphone size={18} /> Open V2 Ask
        </Link>
        <p className="mt-3 text-center text-[13px] text-content-muted">
          Apne V2 MIS username se login kariye. Username nahi hai? Apne MIS administrator se poochhiye.
        </p>
      </div>
    </div>
  );
}
