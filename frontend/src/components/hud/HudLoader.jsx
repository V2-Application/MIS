import React, { useEffect, useId, useState } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';

/* V2 Retail loader: the red shopping bag, drawn as an outline that slowly fills with V2 red
 * (a soft silk shimmer runs across it), over a Jost caps label with an animated ellipsis.
 * With motion off (Performance mode / reduced motion) it renders the filled bag, static,
 * with the label and a fixed "…" so the state still reads. */

const SIZES = {
  sm: { bag: 24, text: 'text-[10px]', gap: 'gap-2', pad: 'px-3 py-2' },
  md: { bag: 44, text: 'text-[11px]', gap: 'gap-3', pad: 'px-6 py-5' },
  lg: { bag: 68, text: 'text-[13px]', gap: 'gap-4', pad: 'px-8 py-7' },
};

const BAG_BODY = 'M0 29.3h100V104H0z';
const BAG_HANDLE = 'M26.5 29.3V23.5a23.5 23.5 0 0 1 47 0v5.8h-9v-5.8a14.5 14.5 0 0 0-29 0v5.8z';

function Bag({ size, animate, uid }) {
  const w = Math.round((size * 100) / 104);
  const clip = `v2-bag-clip-${uid}`;
  return (
    <svg viewBox="0 0 100 104" width={w} height={size} aria-hidden="true" className="block shrink-0 overflow-visible">
      <defs>
        <clipPath id={clip}><path d={BAG_BODY} /></clipPath>
      </defs>
      {/* handle + outline */}
      <path d={BAG_HANDLE} fill="#E31E25" />
      <path d={BAG_BODY} fill="rgb(var(--c-brand-soft))" stroke="#E31E25" strokeWidth="3" />
      {/* red fill rising inside the bag */}
      <g clipPath={`url(#${clip})`}>
        <rect x="0" y="29.3" width="100" height="74.7" fill="#E31E25"
              className={animate ? 'v2-bag-fill' : ''} style={{ transformBox: 'fill-box' }} />
      </g>
      {/* the "V2" monogram */}
      <g fill="none" stroke="#FFFFFF" strokeWidth="8.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20.6 49 33.4 91.6 46.2 49" />
        <path d="M57.8 57.4c1.6-5.8 6-9.4 11.1-9.4 6 0 10.6 4.8 10.6 10.7 0 4.2-2.4 8-6 9.8l-10.7 5.4c-3.3 1.7-4.9 4.9-4.9 8.1v7.6h21.6" />
      </g>
    </svg>
  );
}

function Ellipsis({ animate }) {
  const [n, setN] = useState(3);
  useEffect(() => {
    if (!animate) { setN(3); return undefined; }
    setN(0);
    const t = setInterval(() => setN(x => (x + 1) % 4), 420);
    return () => clearInterval(t);
  }, [animate]);
  // Fixed width so the label does not jitter while dots cycle.
  return (
    <span aria-hidden="true" className="inline-block w-[1.6em] text-left">{'.'.repeat(n)}</span>
  );
}

/**
 * @param {object} props
 * @param {string} [props.label='Loading data'] Text shown and announced.
 * @param {'sm'|'md'|'lg'} [props.size='md']
 * @param {boolean} [props.fullscreen=false] Fixed over the whole viewport with a soft ivory veil.
 * @param {boolean} [props.overlay=false]    Absolutely centred over the nearest positioned parent with a soft veil.
 * @param {string}  [props.className]
 */
export default function HudLoader({ label = 'Loading data', size = 'md', fullscreen = false, overlay = false, className = '' }) {
  const { motionOK } = useMotionPrefs();
  const uid = useId().replace(/:/g, '');
  const s = SIZES[size] || SIZES.md;
  const row = size === 'sm';
  const framed = fullscreen || overlay;

  const core = (
    <div className={`relative overflow-hidden ${motionOK ? 'hud-scanbar' : ''} ${framed ? 'rounded-xl border border-line bg-card shadow-glow-2' : ''} ${s.pad} flex ${row ? 'flex-row' : 'flex-col'} items-center ${s.gap}`}>
      <Bag size={s.bag} animate={motionOK} uid={uid} />
      <span className={`font-hud font-medium uppercase tracking-[0.22em] text-content-secondary ${s.text}`}>
        {label}<Ellipsis animate={motionOK} />
      </span>
    </div>
  );

  if (framed) {
    return (
      <div role="status" aria-live="polite" aria-busy="true"
           className={`app-overlay ${fullscreen ? 'fixed' : 'absolute'} inset-0 flex items-center justify-center bg-base/70 backdrop-blur-[2px] ${className}`}
           style={{ zIndex: fullscreen ? 'var(--z-overlay)' : 'var(--z-raised)' }}>
        {core}
      </div>
    );
  }
  return (
    <div role="status" aria-live="polite" aria-busy="true" className={`inline-flex ${className}`}>
      {core}
    </div>
  );
}
