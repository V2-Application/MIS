/* Sparkline - tiny SVG trend line (V2 Retail: thin red / charcoal hairline).

   Props:
   - data: number[] (non-finite values are skipped; fewer than 2 points renders an empty box)
   - width (default 96), height (default 28), strokeWidth (default 1.75)
   - tone: 'brand' (default, V2 red) | 'charcoal' | 'cyan'/'gold' | 'violet' | 'success' | 'warning' | 'danger'
   - area (bool, default true): faint wash under the line
   - fluid (bool): stretch to the CSS width/height of className (stroke stays crisp)
   - label (string): accessible description; without it the SVG is aria-hidden
   - className.
   Draws in with stroke-dashoffset only when motion is allowed. */
import { useEffect, useId, useMemo, useState } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { TONE_VAR } from './ProgressRing';

export default function Sparkline({
  data = [], width = 96, height = 28, strokeWidth = 1.5, tone = 'brand', area = true, fluid = false, label, className = '',
}) {
  const gid = useId().replace(/:/g, '');
  const { motionOK } = useMotionPrefs();
  const [drawn, setDrawn] = useState(!motionOK);
  useEffect(() => {
    if (!motionOK) { setDrawn(true); return undefined; }
    // two frames: let the empty state paint first so the CSS transition has a start point
    let raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => setDrawn(true)); });
    return () => cancelAnimationFrame(raf);
  }, [motionOK]);

  const { line, fill } = useMemo(() => {
    const pts = (data || []).map(Number).filter(Number.isFinite);
    if (pts.length < 2) return { line: '', fill: '' };
    const min = Math.min(...pts); const max = Math.max(...pts);
    const span = max - min || 1;
    const pad = strokeWidth;
    const xy = pts.map((v, i) => [
      pad + (i / (pts.length - 1)) * (width - pad * 2),
      pad + (1 - (v - min) / span) * (height - pad * 2),
    ]);
    const l = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    const f = `${l}L${xy[xy.length - 1][0].toFixed(1)},${height}L${xy[0][0].toFixed(1)},${height}Z`;
    return { line: l, fill: f };
  }, [data, width, height, strokeWidth]);

  const color = `rgb(var(${TONE_VAR[tone] || TONE_VAR.brand}))`;
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true };

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio={fluid ? 'none' : undefined} className={`block overflow-visible ${className}`} {...a11y}>
      {label && <title>{label}</title>}
      {line && (
        <>
          {area && (
            <>
              <defs>
                <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" style={{ stopColor: color, stopOpacity: 0.14 }} />
                  <stop offset="1" style={{ stopColor: color, stopOpacity: 0 }} />
                </linearGradient>
              </defs>
              <path d={fill} fill={`url(#${gid})`}
                className={motionOK ? 'transition-opacity duration-slow' : ''} style={{ opacity: drawn ? 1 : 0 }} />
            </>
          )}
          <path
            d={line} fill="none" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"
            vectorEffect={fluid ? 'non-scaling-stroke' : undefined}
            pathLength={1} strokeDasharray={1} strokeDashoffset={drawn ? 0 : 1}
            className={motionOK ? 'transition-[stroke-dashoffset] duration-[900ms] ease-out-expo' : ''}
            style={{ stroke: color }}
          />
        </>
      )}
    </svg>
  );
}
