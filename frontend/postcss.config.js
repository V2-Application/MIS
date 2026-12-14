/* fitToScreen: build-time half of src/lib/uiZoom.js (keep FIT_W / MIN_W / MIN_Z in step).
 * On a fine-pointer desktop between MIN_W and FIT_W wide the page is CSS-zoomed by
 * z = max(MIN_Z, width / FIT_W), so it lays out as if the screen were width / z wide.
 *  - A breakpoint (min-width: W) with MIN_W < W <= FIT_W is then met from max(MIN_W, W * MIN_Z)
 *    real px: the query gains that lower threshold for fine pointers.
 *  - vh / vw (and dvh, svh, lvh) shrink with the zoom: divide them by --uiz (1 when not zoomed). */
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const FIT_W = 1700, MIN_W = 1024, MIN_Z = 0.75;

const fitToScreen = () => ({
  postcssPlugin: 'fit-to-screen',
  OnceExit(root) {
    root.walkAtRules('media', (rule) => {
      const m = /^\s*\(\s*min-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)\s*$/.exec(rule.params);
      if (!m) return;
      const w = parseFloat(m[1]);
      if (w <= MIN_W || w > FIT_W) return;
      const lower = Math.max(MIN_W, Math.ceil(w * MIN_Z));
      rule.params = `(min-width: ${w}px), (min-width: ${lower}px) and (hover: hover) and (pointer: fine)`;
    });
    root.walkDecls((decl) => {
      if (!/\d(?:d|s|l)?v[hw]\b/.test(decl.value) || decl.value.includes('--uiz')) return;
      decl.value = decl.value.replace(/(-?\d*\.?\d+)((?:d|s|l)?v[hw])\b/g, 'calc($1$2 / var(--uiz, 1))');
    });
  },
});
fitToScreen.postcss = true;

export default {
  plugins: [tailwindcss(), autoprefixer(), fitToScreen()],
};
