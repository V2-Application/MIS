import React from 'react';
import { Link } from 'react-router-dom';
import { Star, Compass, History } from 'lucide-react';
import PinStar from '../PinStar';

/* Home: the user's pinned pages as a horizontal "shortlist" strip (gold star, numbered in pin
 * order) and recently opened pages as a clean list with time-ago. Both lists arrive already
 * filtered to pages the user can open (Welcome.jsx), so nothing here can leak a page. */

const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan';

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/** Section heading: Jost caps title + an editorial italic aside. */
export function SectionHead({ id, icon: Icon, title, aside, meta }) {
  return (
    <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h2 id={id} className="hud-title flex items-center gap-2 text-[0.8rem] tracking-[0.22em]">
        {Icon && <Icon size={14} aria-hidden="true" className="text-neon-cyan" />}{title}
      </h2>
      {aside && <span className="fx-editorial text-sm text-content-secondary">{aside}</span>}
      {meta != null && <span className="ml-auto font-hud text-[11px] font-medium uppercase tracking-[0.18em] text-content-muted">{meta}</span>}
    </div>
  );
}

export function Favourites({ pages, onPinned }) {
  return (
    <section className="hm-rise min-w-0" style={{ '--d': '160ms' }} aria-labelledby="hm-shortlist">
      <SectionHead id="hm-shortlist" icon={Star} title="Your shortlist" aside="pinned pages"
        meta={pages.length ? `${pages.length} pinned` : null} />
      {pages.length === 0 ? (
        <p className="hm-empty">
          Nothing shortlisted yet. Hover any page and tap <Star size={12} aria-label="the star" className="inline align-[-2px] text-amber-400" /> to keep it here.
        </p>
      ) : (
        <ol className="hm-strip">
          {pages.map((p, i) => {
            const Icon = p.icon || Compass;
            return (
              <li key={p.to} className="hm-fav group/row">
                <Link to={p.to} className={`flex min-w-0 flex-1 items-center gap-3 rounded-sm ${FOCUS}`}>
                  <span className="hm-fav-no" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
                  <span className="sr-only">Favourite {i + 1}: </span>
                  <span className="min-w-0 leading-tight">
                    <span className="flex items-center gap-1.5 truncate text-[13px] font-semibold text-content">
                      <Icon size={13} aria-hidden="true" className="shrink-0 text-content-muted" />
                      <span className="truncate">{p.label}</span>
                    </span>
                    <span className="mt-0.5 block truncate font-hud text-[10px] font-medium uppercase tracking-[0.16em] text-content-muted">{p.trail[p.trail.length - 1] || 'V2 MIS'}</span>
                  </span>
                </Link>
                <PinStar path={p.to} size={13} onPinned={onPinned} />
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export function RecentlyViewed({ pages, onPinned }) {
  return (
    <section className="hm-panel hm-rise p-4" style={{ '--d': '260ms' }} aria-labelledby="hm-recent">
      <SectionHead id="hm-recent" icon={History} title="Recently viewed" meta={pages.length ? `${pages.length}` : null} />
      {pages.length === 0 ? (
        <p className="text-[13px] leading-relaxed text-content-muted">Pages you open will line up here, newest first.</p>
      ) : (
        <ol className="divide-y divide-line">
          {pages.map(p => (
            <li key={p.to} className="group/row flex items-center gap-2 py-1.5">
              <Link to={p.to} className={`flex min-w-0 flex-1 items-baseline gap-3 rounded-sm px-1 py-0.5 transition-colors hover:bg-raised ${FOCUS}`}>
                <span className="min-w-0 flex-1 leading-tight">
                  <span className="block truncate text-[13px] font-semibold text-content">{p.label}</span>
                  <span className="block truncate text-[11px] text-content-muted">{p.trail[p.trail.length - 1] || 'V2 MIS'}</span>
                </span>
                <span className="hm-num shrink-0 font-hud text-[10px] font-medium uppercase tracking-[0.14em] text-content-secondary">{timeAgo(p.at)}</span>
              </Link>
              <PinStar path={p.to} size={12} onPinned={onPinned} className="focus-visible:opacity-100" />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
