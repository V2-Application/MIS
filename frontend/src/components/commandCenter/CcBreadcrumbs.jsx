import React from 'react';
import { ChevronRight, MapPin, Shirt, X } from 'lucide-react';

/* Two breadcrumb trails - geography and merchandise - each crumb a click back to that level. */

function Trail({ icon: Icon, items, onGo }) {
  return (
    <nav className="flex min-w-0 flex-wrap items-center gap-1 text-[13px]" aria-label="Breadcrumb">
      <Icon size={14} className="mr-1 shrink-0 text-slate-400" aria-hidden="true" />
      {items.map((c, i) => {
        const lastOne = i === items.length - 1;
        return (
          <React.Fragment key={`${c.label}-${i}`}>
            {i > 0 && <ChevronRight size={13} className="text-slate-300 dark:text-slate-600" aria-hidden="true" />}
            {lastOne ? (
              <span className="font-semibold text-slate-900 dark:text-white" aria-current="page"
                    title={c.level || undefined}>{c.label}</span>
            ) : (
              <button type="button" onClick={() => onGo(c.patch)} title={c.level ? `Back to ${c.level.toLowerCase()}` : undefined}
                      className="rounded px-1 text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950">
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
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-6">
      <Trail icon={MapPin} items={trails.geo} onGo={onGo} />
      <Trail icon={Shirt} items={trails.merch} onGo={onGo} />
      {!!trails.attrs?.length && (
        <div className="flex flex-wrap items-center gap-1">
          {trails.attrs.map((a) => (
            <button key={a.key} type="button" onClick={() => onGo(a.patch)} title="Remove this filter"
                    className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[12px] text-blue-800 hover:bg-blue-100 dark:bg-blue-950 dark:text-blue-200">
              {a.label}<X size={11} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default CcBreadcrumbs;
