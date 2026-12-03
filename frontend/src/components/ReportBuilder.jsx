import React, { useState } from 'react';
import { ChevronRight, X, Loader2, Save } from 'lucide-react';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* THE REPORT BUILDER FRAME - the MIS Reports builder's layout, shared by every saved-report builder
   (MIS, Inventory, Day Wise Trend, PO Variant, PO Pending) so they all read the same:

     BuilderHeader    breadcrumb back to the list, icon tile, title, one-line subtitle
     BuilderIdentity  the name / URL / description card
     BuilderFrame     section rail | the active section's pickers at full width | selection summary
     BuilderCard      a plain card for what sits below (filters, conditions, preview)
     BuilderFooter    the share / sidebar switches and Save, at the bottom of the builder

   Frame only - every page keeps its own state and definition keys. A section is
   { id, label, icon, count, hint, body }; a summary group is
   { key, sec, title, items, labelOf, remove } (remove omitted = chips with no x). */

const CARD = 'rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-sm';
const INPUT = 'h-9 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 bg-white dark:bg-gray-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-sky-500/30 focus:border-sky-500';

export function BuilderHeader({ listLabel, onBack, crumb, title, subtitle, icon: Icon, children }) {
  return (
    <div className="space-y-3">
      <nav className="flex items-center gap-1.5 text-xs text-gray-500">
        <button type="button" onClick={onBack} className="hover:text-sky-600">{listLabel}</button>
        <ChevronRight size={12} className="text-gray-300" />
        <span className="text-gray-700 dark:text-gray-300">{crumb}</span>
      </nav>
      <div className="flex items-center gap-3">
        {Icon && <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-sky-600 text-white shadow-sm"><Icon size={18} /></span>}
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold tracking-tight text-gray-900 dark:text-gray-100 truncate">{title}</h1>
          {subtitle && <p className="text-xs text-gray-500">{subtitle}</p>}
        </div>
        {children}
      </div>
    </div>
  );
}

export function BuilderIdentity({ value, onChange, namePlaceholder, slugPlaceholder }) {
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value });
  return (
    <section className={`${CARD} p-5`}>
      <div className="grid gap-4 md:grid-cols-3">
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-gray-700 dark:text-gray-300">Report name <span className="text-rose-500">*</span></span>
          <input value={value.name || ''} onChange={set('name')} placeholder={namePlaceholder} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-gray-700 dark:text-gray-300">URL <span className="font-normal text-gray-400">· optional, from the name if blank</span></span>
          <input value={value.slug || ''} onChange={set('slug')} placeholder={slugPlaceholder} className={`${INPUT} font-mono`} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-gray-700 dark:text-gray-300">Description</span>
          <input value={value.description || ''} onChange={set('description')} placeholder="What this report answers" className={INPUT} />
        </label>
      </div>
    </section>
  );
}

/* One section at a time, so a report with forty picks reads as a few short questions instead of a
   row of crowded boxes. `secId` / `onSec` are optional - pass them when the page must switch the
   section itself; otherwise the frame keeps it (view state only, never saved). */
export function BuilderFrame({ sections, summary = [], secId: secIdIn, onSec, emptyText }) {
  // null = the first section, read every render - a page whose sections arrive with its catalogue
  // must not stay locked on whichever one existed at mount.
  const [secOwn, setSecOwn] = useState(null);
  const secId = secIdIn ?? secOwn;
  const setSec = onSec || setSecOwn;
  const sec = sections.find(s => s.id === secId) || sections[0];
  const pickedTotal = summary.reduce((n, g) => n + g.items.length, 0);
  if (!sec) return null;
  return (
    <div className="grid gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[13rem_minmax(0,1fr)_18rem] items-start">
      <nav aria-label="Report sections"
        className={`lg:sticky lg:top-4 ${CARD} p-2 flex lg:flex-col gap-1 overflow-x-auto`}>
        <p className="hidden lg:block px-2.5 pt-1.5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-gray-400">Build</p>
        {sections.map(s => {
          const on = s.id === sec.id;
          const Icon = s.icon;
          return (
            <button key={s.id} type="button" onClick={() => setSec(s.id)}
              className={`group flex items-center gap-2.5 shrink-0 rounded-xl px-2.5 py-2 text-left text-[13px] transition-colors ${
                on ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:ring-sky-800'
                   : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900 dark:text-gray-300 dark:hover:bg-gray-800'}`}>
              {Icon && <Icon size={15} className={on ? 'text-sky-600 dark:text-sky-400' : 'text-gray-400 group-hover:text-gray-500'} />}
              <span className="flex-1 font-medium whitespace-nowrap">{s.label}</span>
              {s.count > 0 && (
                <span className={`min-w-[1.25rem] rounded-full px-1.5 text-center text-[10px] font-semibold tabular-nums leading-5 ${
                  on ? 'bg-sky-600 text-white' : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'}`}>{s.count}</span>
              )}
            </button>
          );
        })}
      </nav>

      <section className={`min-w-0 ${CARD}`}>
        <header className="flex items-start gap-3 border-b border-gray-100 dark:border-gray-800 px-5 py-4">
          {sec.icon && (
            <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-sky-50 text-sky-600 dark:bg-sky-950/50 dark:text-sky-400">
              <sec.icon size={16} />
            </span>
          )}
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{sec.label}</h2>
            {sec.hint && <p className="mt-0.5 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{sec.hint}</p>}
          </div>
        </header>
        <div className="p-5">{sec.body}</div>
      </section>

      <aside className={`hidden xl:block xl:sticky xl:top-4 ${CARD}`}>
        <header className="flex items-center justify-between border-b border-gray-100 dark:border-gray-800 px-4 py-3">
          <span className="text-xs font-semibold text-gray-900 dark:text-gray-100">Selection</span>
          <span className="text-[11px] tabular-nums text-gray-500">{pickedTotal} picked</span>
        </header>
        <div className="max-h-[34rem] overflow-y-auto px-4 py-3 space-y-3">
          {!pickedTotal && <p className="text-xs text-gray-400">{emptyText || 'Nothing picked yet — choose a section on the left.'}</p>}
          {summary.filter(g => g.items.length).map(g => {
            const labelOf = g.labelOf || ((o) => o);
            return (
              <div key={g.key}>
                <button type="button" onClick={() => g.sec && setSec(g.sec)}
                  className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400 hover:text-sky-600">
                  {g.title} · {g.items.length}
                </button>
                <div className="flex flex-wrap gap-1">
                  {g.items.map(o => (
                    <span key={o} title={labelOf(o)}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-gray-200 bg-gray-50 py-0.5 pl-2 pr-1 text-[11px] text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">
                      <span className={`truncate ${g.remove ? '' : 'pr-1'}`}>{labelOf(o)}</span>
                      {g.remove && (
                        <button type="button" aria-label={`Remove ${labelOf(o)}`} onClick={() => g.remove(o)}
                          className="rounded p-0.5 text-gray-400 hover:bg-gray-200 hover:text-rose-600 dark:hover:bg-gray-700">
                          <X size={10} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
}

export function BuilderCard({ title, icon: Icon, aside, children, className = '' }) {
  return (
    <section className={`${CARD} ${className}`}>
      {title && (
        <header className="flex flex-wrap items-center gap-2 border-b border-gray-100 dark:border-gray-800 px-5 py-3">
          {Icon && <Icon size={14} className="text-gray-400" />}
          <span className="text-xs font-semibold text-gray-900 dark:text-gray-100">{title}</span>
          {aside && <div className="ml-auto flex flex-wrap items-center gap-2">{aside}</div>}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

/* The bottom bar: page-specific controls on the left (units, date mode, preview), then the two
   switches every report has, then Cancel / Save on the right.
   RBAC: saving a NEW report is the page's `manage`, saving changes to an EXISTING one its `edit`
   (Role Management, per page). `existing` says which; left out, either switch lets Save through and
   the server - which knows from the report id - makes the call. */
export function BuilderFooter({ children, isShared, onShared, showInSidebar, onSidebar,
                               onCancel, onSave, saving, saveDisabled, saveTitle, saveLabel = 'Save report', existing }) {
  const need = existing === undefined ? null : (existing ? 'edit' : 'manage');
  const allowed = need ? pageCan(need) : (pageCan('manage') || pageCan('edit'));
  const deny = allowed ? null : pageDenyTitle(need || 'manage');
  return (
    <div className={`${CARD} flex flex-wrap items-center gap-x-5 gap-y-3 px-5 py-3`}>
      {children}
      <label className="flex items-center gap-2 text-xs cursor-pointer">
        <input type="checkbox" checked={!!isShared} disabled={!allowed} onChange={e => onShared(e.target.checked)} />
        <span>Share with everyone <span className="text-gray-400">(otherwise only you see it)</span></span>
      </label>
      <label className="flex items-center gap-2 text-xs cursor-pointer">
        <input type="checkbox" checked={showInSidebar !== false} disabled={!allowed} onChange={e => onSidebar(e.target.checked)} />
        <span>Show in sidebar</span>
      </label>
      <div className="ml-auto flex items-center gap-2">
        {onCancel && (
          <button type="button" onClick={onCancel}
            className="rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            Cancel
          </button>
        )}
        <button type="button" onClick={onSave} disabled={saving || saveDisabled || !allowed} title={deny || saveTitle}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} {saveLabel}
        </button>
      </div>
    </div>
  );
}
