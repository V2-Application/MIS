/* BrandPanel - the lookbook side of the sign-in page (fashion landing, 30-Nov-2026).

   A silk backdrop (--grad-silk) with slow drifting light and soft fabric folds (CSS + inline
   SVG, no images), the V2 bag mark, the "Value & Variety" editorial headline and a category
   ticker. Decorative except for the headline text; all motion lives in signin.css and stops
   under Performance mode / reduced motion. `compact` is the short mobile header. */
import { useId } from 'react';
import V2Mark from '../brand/V2Mark';

const CATEGORIES = ['Men', 'Women', 'Kids', 'Ethnic', 'Denim', 'Winterwear', 'Footwear', 'Accessories'];

function Silk() {
  // Unique gradient id: the desktop and mobile panels can both be in the DOM (one hidden).
  const sheen = `si-sheen-${useId().replace(/:/g, '')}`;
  return (
    <div className="si-silk" aria-hidden="true">
      <span className="si-blob si-blob-a" />
      <span className="si-blob si-blob-b" />
      <span className="si-blob si-blob-c" />
      <svg className="si-folds" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice" focusable="false">
        <defs>
          <linearGradient id={sheen} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--si-sheen)', stopOpacity: 0 }} />
            <stop offset="0.5" style={{ stopColor: 'var(--si-sheen)', stopOpacity: 0.55 }} />
            <stop offset="1" style={{ stopColor: 'var(--si-sheen)', stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        <path className="si-fold si-fold-1" fill={`url(#${sheen})`}
          d="M-100 560 C 180 420 360 700 640 560 S 1080 380 1320 520 L 1320 640 C 1080 520 900 760 640 660 S 160 560 -100 700 Z" />
        <path className="si-fold si-fold-2" fill={`url(#${sheen})`}
          d="M-100 220 C 220 120 420 360 700 250 S 1100 90 1320 200 L 1320 270 C 1100 170 920 400 700 330 S 200 220 -100 320 Z" />
        <path className="si-fold si-fold-3" fill="none" style={{ stroke: 'var(--si-thread)' }} strokeWidth="1"
          d="M-100 420 C 220 330 420 560 720 430 S 1100 300 1320 380" />
      </svg>
      <span className="si-grain" />
    </div>
  );
}

function Ticker() {
  const row = CATEGORIES.map(c => (
    <span key={c} className="inline-flex items-center gap-6 pr-6">
      {c}<span className="text-brand/80">·</span>
    </span>
  ));
  return (
    <div className="si-ticker si-in-fade" aria-hidden="true">
      <div className="si-ticker-track">
        <div className="si-ticker-row">{row}</div>
        <div className="si-ticker-row">{row}</div>
      </div>
    </div>
  );
}

function Headline({ compact }) {
  return (
    <h2 className={`font-hud font-medium uppercase leading-[0.95] text-content ${compact ? 'text-[2.6rem]' : 'text-[clamp(3.4rem,6.2vw,6rem)]'}`}
        style={{ letterSpacing: '0.04em' }}>
      <span className="si-line"><span className="si-in-word" style={{ '--i': 0 }}>Value</span></span>{' '}
      <span className="si-line"><span className="si-in-word font-light text-content-secondary" style={{ '--i': 1 }}>&amp;</span></span>
      <br />
      <span className="si-line pb-[0.12em]">
        <span className="si-in-word fx-editorial text-brand" style={{ '--i': 2, fontSize: '1.08em' }}>Variety</span>
      </span>
    </h2>
  );
}

export default function BrandPanel({ compact = false }) {
  if (compact) {
    return (
      <header className="si-brand relative overflow-hidden px-6 pb-0 pt-7">
        <Silk />
        <div className="relative">
          <div className="flex items-center gap-3">
            <V2Mark size={40} title="V2 Retail" className="si-in-mark" />
            <p className="font-hud text-[11px] font-semibold uppercase tracking-[0.32em] text-content-secondary">
              V2 MIS
            </p>
          </div>
          <div className="mt-6"><Headline compact /></div>
          <p className="si-in-fade mt-3 font-serif text-[15px] italic text-content-secondary" style={{ textWrap: 'balance' }}>
            Merchandise intelligence for every store, every season.
          </p>
        </div>
        <div className="relative -mx-6 mt-6"><Ticker /></div>
      </header>
    );
  }

  return (
    <section className="si-brand relative flex h-full min-h-screen flex-col overflow-hidden" aria-label="V2 Retail">
      <Silk />

      <div className="relative flex items-center justify-between px-12 pt-10 xl:px-16">
        <p className="font-hud text-[11px] font-semibold uppercase tracking-[0.38em] text-content-secondary">
          V2 Retail Ltd.
        </p>
        <p className="font-hud text-[11px] font-medium uppercase tracking-[0.38em] text-content-muted">
          MIS · Lookbook
        </p>
      </div>

      <div className="relative flex flex-1 flex-col justify-center px-12 xl:px-16">
        <V2Mark size={112} title="V2 Retail" className="si-in-mark si-mark-shadow" />
        <p className="si-in-fade mt-10 flex items-center gap-4 font-hud text-[12px] font-semibold uppercase tracking-[0.4em] text-content-secondary">
          <span className="h-px w-10 bg-brand" aria-hidden="true" />
          V2 MIS · Internal Edition
        </p>
        <div className="mt-5"><Headline /></div>
        <p className="si-in-fade mt-6 max-w-xl font-serif text-xl italic leading-snug text-content-body">
          Merchandise intelligence for every store, every season.
        </p>
        <p className="si-in-fade mt-3 max-w-md text-sm text-content-muted" style={{ textWrap: 'balance' }}>
          Making every common person stylish &amp; confident – one well-stocked rack at a time.
        </p>
      </div>

      <div className="relative pb-8"><Ticker /></div>
    </section>
  );
}
