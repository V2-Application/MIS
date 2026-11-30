import React from 'react';

/* Festival decorations for the Home hero (see lib/festivals.js). Decorative
 * SVG only; animation in index.css (.fx-*). Same 1000×80 canvas as HeroScenery. */

const R = (n, f) => Array.from({ length: n }, (_, i) => f(i));

function Firework({ x, y, color, delay, size = 18 }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <g className="fx-firework" style={{ animationDelay: `${delay}s` }}>
        {R(12, i => {
          const a = (i / 12) * Math.PI * 2;
          return <line key={i} x1={Math.cos(a) * size * 0.35} y1={Math.sin(a) * size * 0.35}
                       x2={Math.cos(a) * size} y2={Math.sin(a) * size}
                       stroke={color} strokeWidth="1.6" strokeLinecap="round" />;
        })}
        <circle r="1.6" fill="#fff" />
      </g>
    </g>
  );
}

function Diya({ x, i }) {
  return (
    <g transform={`translate(${x} 74)`}>
      <ellipse className="fx-glow" style={{ animationDelay: `${i * 0.3}s` }} cx="0" cy="-8" rx="9" ry="9" fill="rgba(253,186,116,.35)" />
      <path className="fx-flame" style={{ animationDelay: `${i * 0.17}s` }} d="M0 -15 C3 -10 3 -7 0 -5 C-3 -7 -3 -10 0 -15 Z" fill="#fde047" />
      <path d="M-9 -5 Q0 4 9 -5 Z" fill="#c2410c" />
      <path d="M-9 -5 Q0 -2 9 -5" stroke="#fdba74" strokeWidth="1" fill="none" />
    </g>
  );
}

function Snow() {
  return R(22, i => (
    <circle key={i} className="fx-snow" cx={(i * 47) % 1000} cy="-4" r={1 + (i % 3) * 0.6} fill="#fff"
            style={{ animationDuration: `${5 + (i % 5)}s`, animationDelay: `${-(i * 0.6)}s`, opacity: 0.85 }} />
  ));
}

export default function FestivalLayer({ fest }) {
  if (!fest) return null;
  const k = fest.key;
  return (
    <svg className="absolute inset-0 w-full h-full" preserveAspectRatio="xMidYMid slice" viewBox="0 0 1000 80" aria-hidden>
      {k === 'diwali' && (
        <>
          {R(9, i => <Diya key={i} x={330 + i * 72} i={i} />)}
          <Firework x={360} y={22} color="#fde047" delay={0} />
          <Firework x={720} y={16} color="#f472b6" delay={1.1} />
          <Firework x={880} y={30} color="#34d399" delay={2.2} size={14} />
          <Firework x={560} y={12} color="#fb923c" delay={3.0} size={12} />
          {/* toran (marigold string) along the top */}
          <path d="M0 2 Q125 14 250 2 T500 2 T750 2 T1000 2" stroke="#f59e0b" strokeWidth="2.4" fill="none" strokeDasharray="1 5" strokeLinecap="round" />
        </>
      )}

      {k === 'holi' && R(10, i => (
        <circle key={i} className="fx-splash" cx={300 + ((i * 97) % 680)} cy={10 + ((i * 29) % 60)} r={10 + (i % 4) * 5}
                fill={['#f472b6', '#34d399', '#fde047', '#38bdf8', '#a78bfa', '#fb923c'][i % 6]}
                style={{ animationDelay: `${i * 0.55}s` }} />
      ))}

      {(k === 'christmas' || k === 'newyear') && <Snow />}
      {k === 'christmas' && (
        <g transform="translate(880 76)">
          <path d="M0 -50 L14 -26 H7 L18 -10 H-18 L-7 -26 H-14 Z" fill="rgba(16,185,129,.8)" />
          <rect x="-3" y="-10" width="6" height="8" fill="#92400e" />
          <path className="fx-twinkle" d="M0 -56 l2 4 4 .5 -3 3 .8 4 -3.8-2 -3.8 2 .8-4 -3-3 4-.5z" fill="#fde047" />
          {[[-6, -22, '#f472b6'], [6, -16, '#fde047'], [-10, -14, '#38bdf8'], [3, -34, '#f472b6']].map(([x, y, c], i) => (
            <circle key={i} className="fx-twinkle" style={{ animationDelay: `${i * 0.4}s` }} cx={x} cy={y} r="1.8" fill={c} />
          ))}
        </g>
      )}
      {k === 'newyear' && (
        <>
          <Firework x={380} y={20} color="#fde047" delay={0} />
          <Firework x={640} y={14} color="#38bdf8" delay={0.9} />
          <Firework x={860} y={26} color="#f472b6" delay={1.8} />
          <Firework x={520} y={30} color="#34d399" delay={2.6} size={13} />
        </>
      )}

      {(k === 'republic' || k === 'independence') && (
        <>
          {/* waving tricolour ribbons */}
          {[['#ff9933', 64], ['#ffffff', 70], ['#138808', 76]].map(([c, y], i) => (
            <path key={i} className="fx-ribbon" style={{ animationDelay: `${i * 0.15}s` }}
                  d={`M-100 ${y} Q0 ${y - 5} 100 ${y} T300 ${y} T500 ${y} T700 ${y} T900 ${y} T1100 ${y}`}
                  stroke={c} strokeWidth="4" fill="none" opacity=".75" />
          ))}
          <g transform="translate(430 26)">
            <g className="fx-chakra">
              <circle r="12" fill="none" stroke="#1e3a8a" strokeWidth="1.6" />
              {R(24, i => {
                const a = (i / 24) * Math.PI * 2;
                return <line key={i} x1="0" y1="0" x2={Math.cos(a) * 12} y2={Math.sin(a) * 12} stroke="#1e3a8a" strokeWidth=".6" />;
              })}
              <circle r="2" fill="#1e3a8a" />
            </g>
          </g>
          {/* kites */}
          {[[700, 18, '#ff9933'], [820, 28, '#138808']].map(([x, y, c], i) => (
            <g key={i} transform={`translate(${x} ${y})`}>
              <g className="fx-kite" style={{ animationDelay: `${i * 0.8}s` }}>
                <path d="M0 -8 L7 0 L0 8 L-7 0 Z" fill={c} />
                <path d="M0 8 Q4 16 -2 24" stroke="#fff" strokeWidth=".6" fill="none" />
              </g>
            </g>
          ))}
        </>
      )}
    </svg>
  );
}
