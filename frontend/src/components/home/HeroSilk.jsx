import React from 'react';

/* Backdrop for the Home campaign banner: the --grad-silk ground, three soft pools of light that
 * drift slowly (only under .hm-motion, see storefloor.css), and a few thin "silk fold" curves on
 * the right like the drape of a fabric shot. Pure CSS + inline SVG, no images. Decorative only
 * (aria-hidden, pointer-events none); the still frame is the same picture without the drift. */
export default function HeroSilk() {
  return (
    <div className="hm-silk" aria-hidden="true">
      <span className="hm-light is-a" />
      <span className="hm-light is-b" />
      <span className="hm-light is-c" />
      <svg className="hm-drape" viewBox="0 0 600 320" preserveAspectRatio="xMaxYMid slice">
        <defs>
          <linearGradient id="hm-fold" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="rgb(var(--c-cyan))" stopOpacity="0" />
            <stop offset="0.45" stopColor="rgb(var(--c-cyan))" stopOpacity="0.55" />
            <stop offset="1" stopColor="rgb(var(--c-violet))" stopOpacity="0.15" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3, 4, 5].map(i => (
          <path key={i} fill="none" stroke="url(#hm-fold)" strokeWidth={i % 2 ? 0.8 : 1.4}
            d={`M ${120 + i * 38} 330 C ${220 + i * 30} ${220 - i * 12}, ${300 + i * 22} ${150 + i * 10}, ${640} ${20 + i * 34}`} />
        ))}
      </svg>
      <span className="hm-silk-veil" />
    </div>
  );
}
