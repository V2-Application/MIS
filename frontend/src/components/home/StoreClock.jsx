import React, { useEffect, useState } from 'react';

/* Slim clock for the Home banner: the date as a Jost caps line, HH:MM in a light display face
 * with the seconds small in gold. Ticks once a second in its own state, so the rest of Home does
 * not re-render with it. */
const pad = n => String(n).padStart(2, '0');

export default function StoreClock({ className = '' }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  const date = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return (
    <div className={className}>
      <p className="font-hud text-[11px] font-medium uppercase tracking-[0.24em] text-content-secondary">{date}</p>
      <time dateTime={now.toISOString()} className="hm-clock mt-1 block text-4xl leading-none md:text-5xl">
        {pad(now.getHours())}<span className="hm-colon" aria-hidden="true">:</span>
        <span className="sr-only">:</span>{pad(now.getMinutes())}
        <span className="hm-sec ml-1.5 text-base md:text-lg">{pad(now.getSeconds())}</span>
      </time>
    </div>
  );
}
