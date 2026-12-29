/* MorphGarment - the V2 bag that keeps turning into what V2 sells (sign-in redesign, 29-Dec-2026).

   One white silhouette morphs bag -> tee -> dress -> dungarees -> kurta -> jeans -> hoodie -> sneaker;
   its seams then "stitch" themselves in and the category word morphs with it. Each outline starts at
   the top centre and runs clockwise, so evenly spaced points on two outlines pair up and can simply be
   interpolated. At rest the exact path is drawn. Decorative only (aria-hidden); without motion
   (`play` false) it stays the V2 bag. */
import { useEffect, useId, useRef, useState } from 'react';

const HOLD_MS = 2600;
const MORPH_MS = 950;
const POINTS = 240;

/* seams: strokes in the panel colour. hole: an area filled with the panel colour. */
const SHAPES = [
  { word: 'Everyone',
    d: 'M200 60 C236.3 60 265.8 89.5 265.8 125.8 L265.8 142 L340 142 L340 351 L60 351 L60 142 L134.2 142 L134.2 125.8 C134.2 89.5 163.7 60 200 60 Z',
    hole: 'M240.6 143 V125.8 A40.6 40.6 0 0 0 159.4 125.8 V143 Z',
    seams: ['M117.7 197.2 153.5 316.5 189.4 197.2',
      'M221.8 220.700c4.5-16.2 16.8-26.3 31.1-26.3 16.8 0 29.7 13.4 29.7 30 0 11.8-6.7 22.4-16.8 27.400l-30 15.100c-9.2 4.8-13.7 13.7-13.7 22.700v21.300h60.5'] },
  { word: 'Men',
    d: 'M200 92 C225 92 245 82 252 62 L290 72 L372 130 L334 196 L300 176 L300 388 L100 388 L100 176 L66 196 L28 130 L110 72 L148 62 C155 82 175 92 200 92 Z',
    seams: ['M136 66 C148 100 175 110 200 110 C225 110 252 100 264 66', 'M100 370 H300', 'M320 188 L357 119', 'M80 188 L43 119'] },
  { word: 'Women',
    d: 'M200 104 C222 104 236 84 240 48 L262 48 C262 90 274 110 290 124 C284 160 262 180 258 206 C280 270 318 330 334 392 C290 412 110 412 66 392 C82 330 120 270 142 206 C138 180 116 160 110 124 C126 110 138 90 138 48 L160 48 C164 84 178 104 200 104 Z',
    seams: ['M142 206 C170 214 230 214 258 206', 'M180 214 C170 280 156 340 146 404', 'M220 214 C230 280 244 340 254 404'] },
  { word: 'Kids',
    d: 'M200 130 L246 130 L246 60 L272 60 L276 170 C296 190 306 220 308 250 L322 372 L220 372 L204 296 L196 296 L180 372 L78 372 L92 250 C94 220 104 190 124 170 L128 60 L154 60 L154 130 Z',
    seams: ['M164 158 H236 V198 C236 216 164 216 164 198 Z', 'M94 240 H306', 'M81 352 H184', 'M216 352 H319'] },
  { word: 'Ethnic',
    d: 'M200 84 C214 84 226 74 230 56 L272 70 L340 104 L372 268 L326 278 L300 170 L306 410 L94 410 L100 170 L74 278 L28 268 L60 104 L128 70 L170 56 C174 74 186 84 200 84 Z',
    seams: ['M184 82 V196 H216 V82', 'M95 392 H305', 'M322 260 L368 250', 'M78 260 L32 250', 'M118 392 V316', 'M282 392 V316'] },
  { word: 'Denim',
    d: 'M200 44 L286 44 L296 110 L316 404 L224 404 L204 176 L196 176 L176 404 L84 404 L104 110 L114 44 Z',
    seams: ['M111 68 H289', 'M200 68 V152 C216 146 222 130 222 68', 'M146 68 C144 98 128 112 105 114', 'M254 68 C256 98 272 112 295 114', 'M86 386 H177', 'M223 386 H314'] },
  { word: 'Winterwear',
    d: 'M200 40 C244 40 262 70 262 104 L304 122 C330 150 350 240 358 350 L308 358 L292 226 L294 386 L106 386 L108 226 L92 358 L42 350 C50 240 70 150 96 122 L138 104 C138 70 156 40 200 40 Z',
    seams: ['M200 142 C170 132 160 104 164 84 C176 66 224 66 236 84 C240 104 230 132 200 142 Z', 'M200 142 V386', 'M136 350 L152 284 H248 L264 350', 'M106 368 H294'] },
  { word: 'Footwear',
    d: 'M200 168 L226 214 C262 244 318 246 350 268 C372 284 374 310 370 330 L34 330 C26 330 28 300 32 280 C36 240 30 200 36 160 C60 150 84 156 100 176 C130 186 160 180 176 150 Z',
    seams: ['M30 300 H372', 'M180 212 L210 192', 'M200 234 L228 212', 'M226 252 L248 230', 'M36 232 C70 232 86 258 86 300'] },
];

const NS = 'http://www.w3.org/2000/svg';
const cache = new Map();
function points(i) {
  if (!cache.has(i)) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', SHAPES[i].d);
    const len = p.getTotalLength();
    cache.set(i, Array.from({ length: POINTS }, (_, k) => {
      const q = p.getPointAtLength((len * k) / POINTS);
      return [q.x, q.y];
    }));
  }
  return cache.get(i);
}
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);
const lerpPath = (a, b, t) => {
  let d = '';
  for (let k = 0; k < POINTS; k++) {
    d += `${k ? 'L' : 'M'}${(a[k][0] + (b[k][0] - a[k][0]) * t).toFixed(1)} ${(a[k][1] + (b[k][1] - a[k][1]) * t).toFixed(1)}`;
  }
  return `${d}Z`;
};

export default function MorphGarment({ play, showWord = true }) {
  const goo = `si-goo-${useId().replace(/:/g, '')}`;
  const svgRef = useRef(null);
  const bodyRef = useRef(null);
  const [{ at, from, morphing }, setStep] = useState({ at: 0, from: null, morphing: false });

  useEffect(() => {
    if (!play) {
      bodyRef.current?.setAttribute('d', SHAPES[0].d);
      setStep({ at: 0, from: null, morphing: false });
      return undefined;
    }
    let cur = 0, raf = 0, timer = 0;
    const next = () => {
      // The desktop and mobile panels are both in the DOM: the hidden one rests, as does a hidden tab.
      if (document.hidden || !svgRef.current?.getClientRects().length) { timer = setTimeout(next, HOLD_MS); return; }
      const to = (cur + 1) % SHAPES.length;
      const a = points(cur), b = points(to);
      setStep({ at: to, from: cur, morphing: true });
      let t0 = 0;
      const frame = (now) => {
        t0 = t0 || now;
        const t = Math.min(1, (now - t0) / MORPH_MS);
        bodyRef.current?.setAttribute('d', t < 1 ? lerpPath(a, b, ease(t)) : SHAPES[to].d);
        if (t < 1) { raf = requestAnimationFrame(frame); return; }
        cur = to;
        setStep({ at: to, from: null, morphing: false });
        timer = setTimeout(next, HOLD_MS);
      };
      raf = requestAnimationFrame(frame);
    };
    timer = setTimeout(next, HOLD_MS);
    return () => { clearTimeout(timer); cancelAnimationFrame(raf); };
  }, [play]);

  const shape = SHAPES[at];
  return (
    <div className="si-stage" aria-hidden="true">
      <svg ref={svgRef} className="si-garment si-in-zoom" viewBox="20 36 360 380" focusable="false">
        <path ref={bodyRef} className="si-garment-body" d={SHAPES[0].d} />
        {!morphing && (
          <g key={at}>
            {shape.hole && <path className="si-garment-hole" d={shape.hole} />}
            {shape.seams.map((d) => (
              <path key={d} className={shape.hole ? 'si-seam si-seam-mark' : 'si-seam'} pathLength="1" d={d} />
            ))}
          </g>
        )}
      </svg>
      {showWord && (
        <p className="si-word si-in-fade" style={morphing ? { filter: `url(#${goo})` } : undefined}>
          {from !== null && <span key={`o${from}`} className="si-word-out">{SHAPES[from].word}</span>}
          <span key={`i${at}`} className={morphing ? 'si-word-in' : undefined}>{shape.word}</span>
          <svg width="0" height="0" className="absolute" focusable="false">
            <filter id={goo}>
              <feColorMatrix type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -8" />
            </filter>
          </svg>
        </p>
      )}
    </div>
  );
}
