import React from 'react';
import { ChevronRight, MapPin, Shirt, X } from 'lucide-react';
import Badge from '../hud/Badge';

/* Two breadcrumb trails - geography and merchandise - each crumb a click back to that level. */

function Trail({ icon: Icon, items, onGo }) {
  return (
    <nav className="flex min-w-0 flex-wrap items-center gap-1 text-[12.5px]" aria-label="Breadcrumb">
      <Icon size={14} className="mr-1 shrink-0 text-gold-ink" aria-hidden="true" />
      {items.map((c, i) => {
        const lastOne = i === items.length - 1;
        return (
          <React.Fragment key={`${c.label}-${i}`}>
            {i > 0 && <ChevronRight size={13} className="text-content-muted/60" aria-hidden="true" />}
            {lastOne ? (
              <span className="font-hud font-semibold uppercase tracking-[0.06em] text-content" aria-current="page"
                    title={c.level || undefined}>{c.label}</span>
            ) : (
              <button type="button" onClick={() => onGo(c.patch)} title={c.level ? `Back to ${c.level.toLowerCase()}` : undefined}
                      className="rounded-sm px-1 text-brand hover:bg-brand/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                {c.label}
              </button>
            )}
          </React.Fragment>
        );
      })}
    </nav>
  );
}

function CcBreadcrumbs({ trails, onGo }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-6 sm:gap-y-1">
      <Trail icon={MapPin} items={trails.geo} onGo={onGo} />
      <Trail icon={Shirt} items={trails.merch} onGo={onGo} />
      {!!trails.attrs?.length && (
        <div className="flex flex-wrap items-center gap-1">
          {trails.attrs.map((a) => (
            <button key={a.key} type="button" onClick={() => onGo(a.patch)} title="Remove this filter"
                    className="rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
              <Badge tone="violet" className="cursor-pointer normal-case tracking-normal hover:opacity-90">
                {a.label}<X size={11} aria-hidden="true" />
              </Badge>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default CcBreadcrumbs;
