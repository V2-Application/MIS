import React, { useEffect, useRef, useState } from 'react';

/* A small cartoon "planner bot" for the Home hero.
 *
 *  - pupils follow the mouse anywhere on the page
 *  - blinks on its own, antenna light pulses, chest chart bounces
 *  - hover → waves;  click → hops, says a tip, throws a little confetti
 *  - 5 quick clicks → party (big confetti)
 *  - `mood` from the search box: 'typing' looks at it, 'found' grins, 'none' frowns
 *  - 30 s with no input → falls asleep (Zzz); any movement wakes it
 *
 * Pure SVG + CSS (see .bot-* in index.css); the prefers-reduced-motion block
 * there turns every animation off. */

const TIPS = [
  'Press / to jump to any page!',
  '“+N more” opens a module’s full list.',
  'Your recent pages are right below me.',
  'Plans don’t forecast themselves… let’s go!',
  'Every role sees only their own modules.',
  'Click a card title to open its first page.',
  'Psst… click me 5 times quickly 🎉',
];
const SLEEP_AFTER = 30000;

const MOUTHS = {
  idle:   <path d="M23 27.4 Q27 30.4 31 27.4" stroke="#a5f3fc" strokeWidth="1.5" fill="none" strokeLinecap="round" />,
  typing: <ellipse cx="27" cy="28.2" rx="1.6" ry="1.3" fill="#a5f3fc" />,
  found:  <path d="M22.5 26.6 Q27 32.4 31.5 26.6 Z" fill="#a5f3fc" />,
  none:   <path d="M23.5 29.4 Q27 26.8 30.5 29.4" stroke="#a5f3fc" strokeWidth="1.5" fill="none" strokeLinecap="round" />,
  sleep:  <path d="M25 28.2 h4" stroke="#a5f3fc" strokeWidth="1.4" strokeLinecap="round" />,
};

export default function PlannerBot({ greeting, hello, mood = 'idle', onBurst, announce }) {
  const ref = useRef(null);
  const [eye, setEye] = useState({ x: 0, y: 0 });
  const [say, setSay] = useState(null);
  const [hop, setHop] = useState(false);
  const [asleep, setAsleep] = useState(false);
  const tipIdx = useRef(0);
  const sayTimer = useRef(null);
  const sleepTimer = useRef(null);
  const asleepRef = useRef(false);
  const clicks = useRef([]);

  function speak(text, ms = 3200) {
    setSay(text);
    clearTimeout(sayTimer.current);
    sayTimer.current = setTimeout(() => setSay(null), ms);
  }

  // Pupils track the cursor; any activity resets the sleep timer (and wakes it).
  useEffect(() => {
    let raf = 0;
    const arm = () => {
      clearTimeout(sleepTimer.current);
      sleepTimer.current = setTimeout(() => { asleepRef.current = true; setAsleep(true); setSay(null); }, SLEEP_AFTER);
    };
    const wake = () => {
      if (asleepRef.current) { asleepRef.current = false; setAsleep(false); speak('Oh! I’m awake 😅', 2200); }
      arm();
    };
    const onMove = e => {
      wake();
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const r = ref.current?.getBoundingClientRect();
        if (!r) return;
        const dx = e.clientX - (r.left + r.width / 2);
        const dy = e.clientY - (r.top + r.height * 0.42);
        const d = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, d / 220);
        setEye({ x: (dx / d) * 2.6 * k, y: (dy / d) * 2.2 * k });
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('keydown', wake);
    arm();
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('keydown', wake);
      cancelAnimationFrame(raf); clearTimeout(sleepTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Say hello once on arrival.
  useEffect(() => {
    const t = setTimeout(() => speak(hello || `${greeting}! 👋`), 900);
    return () => { clearTimeout(t); clearTimeout(sayTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Outside news (e.g. a background job finished) — { key, text }.
  useEffect(() => {
    if (!announce) return;
    asleepRef.current = false; setAsleep(false);
    setHop(false); requestAnimationFrame(() => setHop(true));
    speak(announce.text, 4500);
  }, [announce?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // React to search results.
  useEffect(() => {
    if (mood === 'none') speak('Hmm… nothing matches 🤔', 1800);
  }, [mood]);

  const onClick = e => {
    setHop(false);
    requestAnimationFrame(() => setHop(true));
    const now = Date.now();
    clicks.current = [...clicks.current.filter(t => now - t < 1600), now];
    const r = e.currentTarget.getBoundingClientRect();
    if (clicks.current.length >= 5) {
      clicks.current = [];
      speak('🎉 Party time! 🎉', 2600);
      onBurst?.(r.left + r.width / 2, r.top + r.height / 2, 140, 13);
    } else {
      speak(TIPS[tipIdx.current++ % TIPS.length]);
      onBurst?.(r.left + r.width / 2, r.top + 8, 18, 6);
    }
  };

  const face = asleep ? 'sleep' : mood;
  // While typing it looks at the search box (to its right).
  const ex = mood === 'typing' || mood === 'found' ? 2.4 : eye.x;
  const ey = mood === 'typing' || mood === 'found' ? 0.4 : eye.y;

  return (
    <div className="relative shrink-0 select-none" style={{ width: 54, height: 58 }}>
      {say && (
        <div key={say} className="bot-bubble absolute left-2 top-full mt-1 z-50 whitespace-nowrap bg-white text-gray-800 rounded-xl rounded-tl-sm px-2.5 py-1 shadow-lg font-semibold">
          {say}
        </div>
      )}
      {asleep && (
        <div className="absolute -top-1 right-0 pointer-events-none font-bold text-white">
          <span className="bot-z z1">z</span><span className="bot-z z2">z</span><span className="bot-z z3">Z</span>
        </div>
      )}
      <button type="button" ref={ref} onClick={onClick} onAnimationEnd={e => { if (e.target === e.currentTarget) setHop(false); }}
        title="Hi! Click me for a tip"
        className={`bot group block w-full h-full cursor-pointer focus:outline-none ${hop ? 'bot-hop' : ''} ${asleep ? 'bot-asleep' : ''}`}>
        <svg viewBox="0 0 54 58" width="54" height="58" aria-hidden>
          <ellipse className="bot-shadow" cx="27" cy="55" rx="14" ry="2.6" fill="rgba(0,0,0,.18)" />
          <g className="bot-body">
            <line x1="27" y1="9" x2="27" y2="3.5" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
            <circle className="bot-antenna" cx="27" cy="3" r="2.4" fill="#fde047" />
            <rect x="5" y="17" width="4" height="9" rx="2" fill="#c7d2fe" />
            <rect x="45" y="17" width="4" height="9" rx="2" fill="#c7d2fe" />
            <rect x="8" y="9" width="38" height="27" rx="10" fill="#fff" />
            <rect x="12" y="13" width="30" height="18" rx="7" fill="#1e1b4b" />
            {asleep ? (
              <g stroke="#a5f3fc" strokeWidth="1.5" fill="none" strokeLinecap="round">
                <path d="M17 22 Q20.5 24.5 24 22" /><path d="M30 22 Q33.5 24.5 37 22" />
              </g>
            ) : (
              <g>
                <circle cx="20.5" cy="21.5" r="4.3" fill="#a5f3fc" />
                <circle cx="33.5" cy="21.5" r="4.3" fill="#a5f3fc" />
                <circle cx={20.5 + ex} cy={21.5 + ey} r={mood === 'found' ? 2.4 : 2} fill="#0f172a" />
                <circle cx={33.5 + ex} cy={21.5 + ey} r={mood === 'found' ? 2.4 : 2} fill="#0f172a" />
                <circle cx={21.3 + ex} cy={20.6 + ey} r=".7" fill="#fff" />
                <circle cx={34.3 + ex} cy={20.6 + ey} r=".7" fill="#fff" />
                <rect className="bot-lid" x="15.5" y="16.8" width="10" height="9.4" rx="4" fill="#1e1b4b" />
                <rect className="bot-lid" x="28.5" y="16.8" width="10" height="9.4" rx="4" fill="#1e1b4b" />
                {mood === 'none' && (
                  <g stroke="#a5f3fc" strokeWidth="1.2" strokeLinecap="round">
                    <path d="M16.5 15.6 L23 17" /><path d="M37.5 15.6 L31 17" />
                  </g>
                )}
              </g>
            )}
            {MOUTHS[face] || MOUTHS.idle}
            <circle cx="15.5" cy="28" r="1.6" fill="#f472b6" opacity={mood === 'found' ? 1 : 0.7} />
            <circle cx="38.5" cy="28" r="1.6" fill="#f472b6" opacity={mood === 'found' ? 1 : 0.7} />
            <rect x="15" y="37" width="24" height="13" rx="5" fill="#fff" />
            <rect className="bot-bar b1" x="20" y="41" width="3" height="6" rx="1" fill="#818cf8" />
            <rect className="bot-bar b2" x="25.5" y="41" width="3" height="6" rx="1" fill="#34d399" />
            <rect className="bot-bar b3" x="31" y="41" width="3" height="6" rx="1" fill="#fbbf24" />
            <rect x="9" y="38" width="6" height="3.6" rx="1.8" fill="#e0e7ff" />
            <g className={`bot-arm ${mood === 'found' ? 'bot-cheer' : ''}`}>
              <rect x="39" y="38" width="6" height="3.6" rx="1.8" fill="#e0e7ff" />
              <circle cx="46" cy="39.8" r="2.3" fill="#fff" />
            </g>
          </g>
        </svg>
      </button>
    </div>
  );
}
