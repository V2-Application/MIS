import React from 'react';

/* Cartoon backdrop for the Home hero: a sun by day or a moon and stars by
 * night, drifting clouds, a little bar chart that grows and wiggles, a rising
 * trend line and twinkling sparkles. Purely decorative (pointer-events: none);
 * animation lives in index.css (.scn-*). */
export default function HeroScenery({ night = false }) {
  return (
    <svg className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid slice" viewBox="0 0 1000 80" aria-hidden>
      {night ? (
        <g>
          {[[380, 12], [420, 30], [460, 8], [700, 14], [760, 34], [820, 10], [930, 24], [250, 20]].map(([x, y], i) => (
            <circle key={i} className="scn-star" style={{ animationDelay: `${i * 0.45}s` }} cx={x} cy={y} r="1.2" fill="#fff" />
          ))}
          <g className="scn-moon" transform="translate(520 22)">
            <circle r="13" fill="#fef9c3" />
            <circle cx="6" cy="-4" r="11.5" fill="#6d28d9" opacity=".9" />
          </g>
        </g>
      ) : (
        <g transform="translate(520 20)">
          <g className="scn-sun-rays" stroke="rgba(253,224,71,.6)" strokeWidth="2" strokeLinecap="round">
            {Array.from({ length: 10 }, (_, i) => {
              const a = (i / 10) * Math.PI * 2;
              return <line key={i} x1={Math.cos(a) * 16} y1={Math.sin(a) * 16} x2={Math.cos(a) * 21} y2={Math.sin(a) * 21} />;
            })}
          </g>
          <circle className="scn-sun" r="11" fill="#fde047" opacity=".85" />
        </g>
      )}

      {/* clouds */}
      <g className="scn-cloud c1" fill="rgba(255,255,255,.16)">
        <ellipse cx="0" cy="22" rx="22" ry="8" /><ellipse cx="14" cy="16" rx="13" ry="9" /><ellipse cx="-12" cy="18" rx="10" ry="7" />
      </g>
      <g className="scn-cloud c2" fill="rgba(255,255,255,.11)">
        <ellipse cx="0" cy="58" rx="28" ry="9" /><ellipse cx="16" cy="50" rx="15" ry="10" /><ellipse cx="-14" cy="53" rx="12" ry="8" />
      </g>
      <g className="scn-cloud c3" fill="rgba(255,255,255,.09)">
        <ellipse cx="0" cy="36" rx="18" ry="6" /><ellipse cx="10" cy="31" rx="10" ry="7" />
      </g>

      {/* growing bar chart */}
      <g transform="translate(600 78)" fill="rgba(255,255,255,.14)">
        {[18, 30, 24, 42, 36, 54].map((h, i) => (
          <rect key={i} className="scn-bar" style={{ animationDelay: `${i * 120}ms` }}
                x={i * 16} y={-h} width="10" height={h} rx="2" />
        ))}
      </g>
      <polyline className="scn-line" points="595,62 615,52 631,57 647,40 663,45 679,28 695,22"
                fill="none" stroke="rgba(253,224,71,.55)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle className="scn-dot" cx="695" cy="22" r="3" fill="#fde047" />

      {/* sparkles */}
      {[[120, 14], [300, 64], [470, 12], [760, 60], [880, 18], [960, 50]].map(([x, y], i) => (
        <path key={i} className="scn-spark" style={{ animationDelay: `${i * 0.7}s`, transformOrigin: `${x}px ${y}px` }}
              d={`M${x} ${y - 4} L${x + 1} ${y - 1} L${x + 4} ${y} L${x + 1} ${y + 1} L${x} ${y + 4} L${x - 1} ${y + 1} L${x - 4} ${y} L${x - 1} ${y - 1} Z`}
              fill="rgba(255,255,255,.75)" />
      ))}
    </svg>
  );
}
