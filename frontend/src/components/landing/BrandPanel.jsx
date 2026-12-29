/* BrandPanel - the V2-red side of the sign-in page (redesigned 29-Dec-2026): the shape-shifting
   garment (MorphGarment) over a very large "Value & Variety". All motion lives in signin.css /
   MorphGarment and stops under Performance mode / reduced motion. `compact` is the mobile header. */
import MorphGarment from './MorphGarment';

function Headline() {
  return (
    <h2 className="si-headline">
      <span className="si-line"><span className="si-in-word" style={{ '--i': 0 }}>Value &amp;</span></span>
      <span className="si-line"><span className="si-in-word" style={{ '--i': 1 }}>Variety</span></span>
    </h2>
  );
}

export default function BrandPanel({ compact = false, play = true }) {
  if (compact) {
    return (
      <header className="si-brand si-brand-compact">
        <div><p className="si-company">V2 Retail MIS</p><Headline /></div>
        <MorphGarment play={play} showWord={false} />
      </header>
    );
  }
  return (
    <section className="si-brand si-brand-full" aria-label="V2 Retail">
      <p className="si-company">V2 Retail MIS</p>
      <MorphGarment play={play} />
      <div className="si-foot">
        <Headline />
        <p className="si-tagline si-in-fade">Merchandise intelligence for every store, every season.</p>
      </div>
    </section>
  );
}
