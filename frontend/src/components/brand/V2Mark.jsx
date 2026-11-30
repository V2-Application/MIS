/* The V2 Retail brand mark - the red shopping bag with "V2" (v2retail.com), as inline SVG so it
   stays sharp at any size and needs no extra request. Same drawing as public/favicon.svg.
   Props: size (px height, default 32), title (accessible name; pass '' when a visible label sits
   next to it), className. */
import React from 'react';

export const V2_RED = '#E31E25';

export default function V2Mark({ size = 32, title = 'V2 Retail', className = '' }) {
  const w = Math.round((size * 100) / 104);
  return (
    <svg viewBox="0 0 100 104" width={w} height={size} className={className}
         role={title ? 'img' : undefined} aria-label={title || undefined} aria-hidden={title ? undefined : true}>
      {title ? <title>{title}</title> : null}
      <path fill={V2_RED} d="M26.5 29.3V23.5a23.5 23.5 0 0 1 47 0v5.8h-9v-5.8a14.5 14.5 0 0 0-29 0v5.8z" />
      <rect fill={V2_RED} x="0" y="29.3" width="100" height="74.7" />
      <g fill="none" stroke="#FFFFFF" strokeWidth="8.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20.6 49 33.4 91.6 46.2 49" />
        <path d="M57.8 57.4c1.6-5.8 6-9.4 11.1-9.4 6 0 10.6 4.8 10.6 10.7 0 4.2-2.4 8-6 9.8l-10.7 5.4c-3.3 1.7-4.9 4.9-4.9 8.1v7.6h21.6" />
      </g>
    </svg>
  );
}
