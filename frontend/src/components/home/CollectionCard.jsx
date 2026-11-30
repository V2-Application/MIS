import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Compass } from 'lucide-react';
import PinStar from '../PinStar';

/* One module "department" on Home, styled like a category tile on a fashion site: an abstract
 * fabric swatch on top (CSS-only pattern, a different weave per tile — storefloor.css .hm-fab-*),
 * the module icon in a round chip, its name, how many pages the user can open inside it, the
 * first few of them (each with its ☆ pin), "+N more" for the full list and "Explore →".
 * The swatch, the title and "Explore" all open the module's first page; "+N more" opens the
 * full list. Lift + swatch zoom on hover run only under .hm-motion. */

export const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan focus-visible:ring-offset-1 focus-visible:ring-offset-card';
const SHOW = 4;
const FABRICS = 8;

/** One page link with its ☆ pin toggle. */
export function PageRow({ p, eyebrow, onPinned, className = '' }) {
  return (
    <li className={`group/row flex items-center gap-1 rounded-sm transition-colors hover:bg-raised ${className}`}>
      <Link to={p.to} className={`flex min-w-0 flex-1 items-center gap-2 rounded-sm px-1.5 py-1 text-[13px] text-content-body transition-colors hover:text-brand ${FOCUS}`}>
        <span aria-hidden="true" className="h-px w-2.5 shrink-0 bg-neon-cyan/70" />
        <span className="truncate">
          {p.label}
          {p.trail.length > (eyebrow ? 2 : 1) && <span className="text-content-muted"> · {p.trail[p.trail.length - 1]}</span>}
        </span>
      </Link>
      <PinStar path={p.to} size={12} onPinned={onPinned} className="mr-1 focus-visible:opacity-100" />
    </li>
  );
}

export default function CollectionCard({ w, idx, onMore, onPinned, onLaunch }) {
  const Icon = w.icon || Compass;
  const shown = w.pages.slice(0, SHOW);
  const extra = w.pages.length - shown.length;
  const first = w.pages[0].to;
  return (
    <li className="hm-card hm-rise" style={{ '--d': `${220 + Math.min(idx, 12) * 50}ms` }}>
      {/* The swatch repeats the title link for pointer users only (keyboard users get the title). */}
      <Link to={first} onClick={onLaunch} tabIndex={-1} aria-hidden="true" className="hm-card-media">
        <span className={`hm-fab hm-fab-${idx % FABRICS}`} />
        <span className="hm-card-no">{String(idx + 1).padStart(2, '0')}</span>
      </Link>

      <div className="relative flex flex-1 flex-col px-4 pb-3">
        <div className="-mt-6 flex items-end justify-between gap-2">
          <span className="hm-chip" aria-hidden="true"><Icon size={19} /></span>
          <span className="font-hud text-[11px] font-medium uppercase tracking-[0.18em] text-content-muted">
            <span className="hm-num font-semibold text-content">{w.pages.length}</span> page{w.pages.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="mt-2.5 min-w-0">
          {w.eyebrow && <p className="fx-editorial truncate text-[13px] text-content-secondary">{w.eyebrow}</p>}
          <h3 className="leading-tight">
            <Link to={first} onClick={onLaunch}
              className={`block truncate rounded-sm font-display text-[15px] font-medium uppercase tracking-[0.16em] text-content transition-colors hover:text-brand ${FOCUS}`}>
              {w.label}
            </Link>
          </h3>
        </div>

        <ul className="mt-2 flex-1 border-t border-line pt-1.5" aria-label={`Pages in ${w.label}`}>
          {shown.map(p => <PageRow key={p.to} p={p} eyebrow={w.eyebrow} onPinned={onPinned} />)}
        </ul>

        <div className="mt-2 flex items-center justify-between gap-2">
          {extra > 0 ? (
            <button type="button" onClick={() => onMore(w)}
              className={`rounded-sm font-hud text-[11px] font-medium uppercase tracking-[0.16em] text-content-secondary transition-colors hover:text-content ${FOCUS}`}>
              +{extra} more
            </button>
          ) : <span />}
          <Link to={first} onClick={onLaunch} aria-label={`Explore ${w.label}`}
            className={`hm-explore rounded-sm font-hud text-[11px] font-semibold uppercase tracking-[0.2em] text-brand ${FOCUS}`}>
            Explore <ArrowRight size={13} aria-hidden="true" />
          </Link>
        </div>
      </div>
    </li>
  );
}
