/* Fit-to-screen scale for desktop.
 *
 * Owner, 14-Dec-2026: the app at 75% browser zoom on a laptop (1920x1200 at Windows 150% = 1272 CSS px
 * wide) is the look to keep. So on a desktop narrower than FIT_W the whole page is scaled with CSS
 * `zoom` until it lays out as if the screen were FIT_W wide (never below MIN_Z). Big monitors
 * (>= FIT_W), tablets and phones (touch, or < MIN_W) stay at 100%.
 *
 * Three things a CSS zoom on <html> changes, all handled here or at build time:
 *  1. Media queries still see the real width. postcss.config.js lowers every min-width breakpoint
 *     between MIN_W and FIT_W to what it is after scaling, for fine-pointer screens only.
 *  2. vh / vw shrink with the page. postcss.config.js and vite.config.js divide them by --uiz.
 *  3. getBoundingClientRect, clientX/Y and window.innerWidth/Height are in screen px, while style
 *     top/left/width are in page px. Code that turns one into the other goes through cssRect(),
 *     viewW(), viewH() or toCss() below.
 * The numbers MUST match postcss.config.js (FIT_W, MIN_W, MIN_Z). */
export const FIT_W = 1700;
export const MIN_W = 1024;
export const MIN_Z = 0.75;

let z = 1;

function wanted() {
  if (typeof window === 'undefined') return 1;
  const w = window.innerWidth;
  const fine = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
  if (!fine || w < MIN_W || w >= FIT_W) return 1;
  return Math.max(MIN_Z, w / FIT_W);
}

function apply() {
  const next = wanted();
  if (next === z && document.documentElement.style.zoom) return;
  z = next;
  const html = document.documentElement;
  html.style.zoom = z === 1 ? '' : String(z);
  html.style.setProperty('--uiz', String(z));
}

/** Call once before the first render. */
export function initUiZoom() {
  if (typeof window === 'undefined') return;
  apply();
  let t;
  window.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(apply, 120); });
}

/** Current page scale (1 = none). */
export const uiz = () => z;
/** Screen px (rects, clientX, innerWidth) -> page px (style values). */
export const toCss = (v) => v / z;
/** Viewport size in page px. */
export const viewW = () => window.innerWidth / z;
export const viewH = () => window.innerHeight / z;
/** getBoundingClientRect() in page px. */
export function cssRect(el) {
  const r = el.getBoundingClientRect();
  if (z === 1) return r;
  return { top: r.top / z, bottom: r.bottom / z, left: r.left / z, right: r.right / z,
           width: r.width / z, height: r.height / z, x: r.x / z, y: r.y / z };
}
