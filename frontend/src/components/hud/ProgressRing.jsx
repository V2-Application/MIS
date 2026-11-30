/* ProgressRing - SVG progress ring (V2 Retail look: thin red / gold / emerald arcs).

   Props:
   - value (number), max (default 100)
   - size (px, default 64), stroke (px, default 6)
   - tone: 'brand' (default, V2 red) | 'cyan' (gold) | 'gold' | 'violet' (blush) | 'charcoal'
           | 'success' | 'warning' | 'danger' | 'auto' (red < 50%, gold < 80%, emerald ≥ 80%)
   - label (node): centre text; default is the rounded percentage. Pass null to hide.
   - sublabel (node): small text under the label
   - ariaLabel (string): accessible name; className.
   Fills from 0 on mount via a CSS transition (instant when motion is off). No glow. */
import { useEffect, useState } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';

export const TONE_VAR = {
  brand: '--c-brand', cyan: '--c-cyan', gold: '--c-cyan', violet: '--c-violet', charcoal: '--c-text-primary',
  success: '--c-success', warning: '--c-warning', danger: '--c-danger',
};

export function autoTone(pct) {
  return pct < 50 ? 'brand' : pct < 80 ? 'gold' : 'success';
}

export default function ProgressRing({
  value = 0, max = 100, size = 64, stroke = 6, tone = 'brand',
  label, sublabel, ariaLabel, className = '',
}) {
  const { motionOK } = useMotionPrefs();
  const [shown, setShown] = useState(!motionOK);
  useEffect(() => {
    if (!motionOK) { setShown(true); return undefined; }
    // two frames: let the empty state paint first so the CSS transition has a start point
    let raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => setShown(true)); });
    return () => cancelAnimationFrame(raf);
  }, [motionOK]);

  const safeMax = max > 0 ? max : 100;
  const v = Number.isFinite(Number(value)) ? Number(value) : 0;
  const pct = Math.max(0, Math.min(100, (v / safeMax) * 100));
  const t = tone === 'auto' ? autoTone(pct) : (TONE_VAR[tone] ? tone : 'brand');
  const color = `rgb(var(${TONE_VAR[t]}))`;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const offset = shown ? c * (1 - pct / 100) : c;
  const text = label === undefined ? `${Math.round(pct)}%` : label;

  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(v * 100) / 100}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-label={ariaLabel}
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke}
          style={{ stroke: 'rgb(var(--c-border) / 0.9)' }} />
        <circle
          cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={offset}
          className={motionOK ? 'transition-[stroke-dashoffset] duration-[900ms] ease-out-expo' : ''}
          style={{ stroke: color }}
        />
      </svg>
      {(text != null || sublabel) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center leading-none">
          {text != null && (
            <span className="font-hud font-semibold text-content hud-num" style={{ fontSize: Math.max(10, size * 0.24) }}>{text}</span>
          )}
          {sublabel && <span className="mt-0.5 font-hud text-[9px] uppercase tracking-[0.14em] text-content-muted">{sublabel}</span>}
        </div>
      )}
    </div>
  );
}
