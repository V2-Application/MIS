import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Users, Lock, Play, Copy, Pencil, Trash2, Search, X, EyeOff, Database } from 'lucide-react';
import toast from 'react-hot-toast';
import { copyText } from '../lib/clipboard';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* THE SAVED-REPORT LIST - header, search and cards, shared by the report managers so they read like
   the builders (components/ReportBuilder.jsx). A card is a summary, not the definition: the first
   few columns as chips with "+N more" (all of them in the tooltip), then a short facts grid. */

const CARD = 'rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-sm';

export function ReportListHeader({ icon: Icon, title, description, onNew, canNew, newTitle,
                                  query, onQuery, count }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-4">
        {Icon && <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-sky-600 text-white shadow-sm"><Icon size={20} /></span>}
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold tracking-tight text-gray-900 dark:text-gray-100">{title}</h1>
          {description && <p className="mt-1 max-w-3xl text-xs leading-relaxed text-gray-500 dark:text-gray-400">{description}</p>}
        </div>
        <button type="button" onClick={onNew} disabled={!canNew} title={newTitle}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-sky-700 disabled:opacity-50">
          <Plus size={15} /> New report
        </button>
      </div>
      {count > 0 && onQuery && (
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-full max-w-sm items-center gap-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 shadow-sm focus-within:border-sky-500 focus-within:ring-2 focus-within:ring-sky-500/30">
            <Search size={14} className="shrink-0 text-gray-400" />
            <input value={query} onChange={e => onQuery(e.target.value)} placeholder="Search reports…"
              className="w-full bg-transparent text-sm focus:outline-none" />
            {query && <button type="button" onClick={() => onQuery('')} className="text-gray-400 hover:text-gray-600"><X size={13} /></button>}
          </div>
          <span className="text-xs tabular-nums text-gray-500">{count} report{count === 1 ? '' : 's'}</span>
        </div>
      )}
    </div>
  );
}

export function ReportListEmpty({ children }) {
  return (
    <div className="rounded-2xl border border-dashed border-gray-300 dark:border-gray-700 p-10 text-center text-sm text-gray-500">
      {children}
    </div>
  );
}

const CHIP_MAX = 6;

/* `chips` the columns to show as chips ({ title, items }); `facts` [label, value] pairs.
   Optional: `onSelect` + `selected` / `selIndex` = the multi-report workbook tick box and its sheet
   number; `view` = the published Snowflake view, click to copy (`viewTitle` its tooltip). */
/* Gates (Role Management, per page): Duplicate = manage, Edit = edit, Delete = delete. Each defaults to
   the current page's own switch, so a manager that passes nothing is still gated. */
export function ReportCard({ report: r, href, icon: Icon, chips, facts = [], mine, canManage = pageCan('manage'),
                            canEdit = pageCan('edit'), canDelete = pageCan('delete'), denyTitle,
                            onOpen, onEdit, onDuplicate, onDelete, onSelect, selected = false, selIndex = -1,
                            view, viewTitle, extraActions }) {
  const [more, setMore] = useState(false);
  const items = chips?.items || [];
  const shown = more ? items : items.slice(0, CHIP_MAX);
  const desc = r.description && r.description.trim() !== r.name.trim() ? r.description : '';
  const btn = 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800 disabled:opacity-40';
  return (
    <div className={`${CARD} flex flex-col transition-shadow hover:shadow-md ${selected
      ? '!border-sky-400 ring-1 ring-sky-300 dark:!border-sky-700 dark:ring-sky-800' : ''}`}>
      <div className="flex items-start gap-3 px-4 pt-4">
        {onSelect && (
          <label className="mt-2 flex shrink-0 cursor-pointer items-center gap-1" title="Include in the multi-report workbook">
            <input type="checkbox" checked={selected} onChange={onSelect} className="accent-sky-600" />
            {selected && selIndex >= 0 && (
              <span title="Sheet number in the workbook"
                className="rounded bg-sky-600 px-1.5 text-[10px] font-bold text-white">{selIndex + 1}</span>
            )}
          </label>
        )}
        {Icon && (
          <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-sky-50 text-sky-600 dark:bg-sky-950/50 dark:text-sky-400">
            <Icon size={15} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <Link to={href} className="block truncate text-sm font-semibold text-gray-900 hover:text-sky-600 dark:text-gray-100" title={r.name}>
            {r.name}
          </Link>
          {desc
            ? <p className="mt-0.5 line-clamp-2 text-xs text-gray-500">{desc}</p>
            : <p className="mt-0.5 font-mono text-[11px] text-gray-400 truncate">/{r.slug}</p>}
        </div>
        <span title={r.isShared ? 'Shared with everyone' : 'Only you can see this'}
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${r.isShared
            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
            : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'}`}>
          {r.isShared ? <Users size={10} /> : <Lock size={10} />}{r.isShared ? 'Shared' : 'Private'}
        </span>
      </div>

      <div className="flex-1 space-y-3 px-4 py-3">
        {chips && (
          <div>
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              {chips.title} · {items.length}
            </p>
            <div className="flex flex-wrap gap-1" title={items.join(' × ')}>
              {shown.map(c => (
                <span key={c} className="max-w-[11rem] truncate rounded-md border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-[11px] text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">{c}</span>
              ))}
              {items.length > CHIP_MAX && (
                <button type="button" onClick={() => setMore(v => !v)}
                  className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:hover:bg-sky-950/50">
                  {more ? 'show less' : `+${items.length - CHIP_MAX} more`}
                </button>
              )}
            </div>
          </div>
        )}
        {facts.length > 0 && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
            {facts.map(([k, v]) => (
              <div key={k} className="min-w-0">
                <dt className="text-gray-400">{k}</dt>
                <dd className="truncate font-medium text-gray-700 dark:text-gray-200" title={String(v)}>{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {view && (
          <button type="button" title={viewTitle || `Published as ${view} — click to copy`}
            onClick={() => copyText(view)
              .then(ok => (ok ? toast.success('View name copied') : toast.error('Could not copy')))
              .catch(() => toast.error('Could not copy'))}
            className="group flex w-full items-center gap-1.5 rounded-md bg-gray-50 px-2 py-1 text-left font-mono text-[10px] text-gray-500 hover:text-sky-600 dark:bg-gray-800/60 dark:text-gray-400">
            <Database size={10} className="shrink-0" />
            <span className="truncate">{view}</span>
            <Copy size={10} className="ml-auto shrink-0 opacity-0 group-hover:opacity-100" />
          </button>
        )}
      </div>

      <div className="flex items-center gap-1 border-t border-gray-100 dark:border-gray-800 px-3 py-2">
        <span className="mr-auto inline-flex min-w-0 items-center gap-1 truncate text-[10px] text-gray-400">
          by {r.createdBy || 'unknown'}
          {r.showInSidebar === false && <><span>·</span><EyeOff size={10} /> not in sidebar</>}
        </span>
        <button type="button" onClick={onOpen}
          className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-700">
          <Play size={11} /> Open
        </button>
        {extraActions}
        <button type="button" onClick={onDuplicate} disabled={!canManage} title={canManage ? 'Duplicate' : (denyTitle || pageDenyTitle('manage'))} className={btn}>
          <Copy size={11} />
        </button>
        {mine && (
          <>
            <button type="button" onClick={onEdit} disabled={!canEdit} title={canEdit ? 'Edit' : (denyTitle || pageDenyTitle('edit'))} className={btn}>
              <Pencil size={11} />
            </button>
            <button type="button" onClick={onDelete} disabled={!canDelete} title={canDelete ? 'Delete' : (denyTitle || pageDenyTitle('delete'))}
              className={`${btn} text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-900/30`}>
              <Trash2 size={11} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}
