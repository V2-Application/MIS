import React from 'react';

/* A small donut for Home (14-Dec-2026): segments in order around the ring, a 2px surface gap between
 * them, the headline in the middle. Colour is never the only signal - every caller prints a labelled
 * legend beside it. Segments use the theme's status tokens (rgb(var(--c-*))). */

const R = 42;
const C = 2 * Math.PI * R;

export default function Ring({ segments, size = 96, stroke = 10, children, label }) {
  const total = segments.reduce((a, s) => a + (s.value || 0), 0);
  const gap = segments.filter(s => s.value > 0).length > 1 ? 2.2 : 0;
  let at = 0;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} role="img" aria-label={label}>
      <svg viewBox="0 0 100 100" width={size} height={size} className="-rotate-90">
        <circle cx="50" cy="50" r={R} fill="none" stroke="rgb(var(--c-border))" strokeWidth={stroke} opacity="0.55" />
        {total > 0 && segments.map(s => {
          if (!s.value) return null;
          const len = (s.value / total) * C;
          const dash = Math.max(0.6, len - gap);
          const el = (
            <circle key={s.key} cx="50" cy="50" r={R} fill="none" stroke={s.color} strokeWidth={stroke}
                    strokeDasharray={`${dash} ${C - dash}`} strokeDashoffset={-at} strokeLinecap="butt">
              <title>{`${s.label}: ${s.value}`}</title>
            </circle>
          );
          at += len;
          return el;
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center leading-none">{children}</div>
    </div>
  );
}

export const TOK = {
  good: 'rgb(var(--c-success))',
  warn: 'rgb(var(--c-warning))',
  bad: 'rgb(var(--c-danger))',
  run: '#2563EB',                       // blue: in progress (brand red would read as failed)
  idle: 'rgb(var(--c-text-muted) / 0.45)',
};
