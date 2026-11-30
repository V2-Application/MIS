import React, { useState } from 'react';
import {
  ArrowDownRight, ArrowUpRight, CheckCircle2, ClipboardList, Clock, FileSpreadsheet, Minus, Play, Search, XCircle,
} from 'lucide-react';
import { METRIC_LABEL, metricBetter, metricFmt, prettyDate } from '../../lib/commandCenterFormat';

/* The Action Tracker: every action with owner, due date, status and its KPI then -> now. Moving an
   action (Start / Done / Drop / Add note) is an explicit click - nothing changes on its own. */

const STATUS = {
  OPEN: 'bg-slate-500/10 text-slate-700 dark:text-slate-300',
  IN_PROGRESS: 'bg-blue-500/10 text-blue-700 dark:text-blue-300',
  DONE: 'bg-[#0ca30c]/10 text-[#006300] dark:text-[#0ca30c]',
  DROPPED: 'bg-slate-500/10 text-slate-400 line-through',
};
const WORD = { OPEN: 'Open', IN_PROGRESS: 'In progress', DONE: 'Done', DROPPED: 'Dropped' };

function Row({ a, canManage, onUpdate, onDrill }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const better = metricBetter(a.metric, a.baseValue, a.nowValue);
  const Trend = better === null ? Minus : better ? ArrowUpRight : ArrowDownRight;
  const open = a.status === 'OPEN' || a.status === 'IN_PROGRESS';
  const go = async (patch) => { setBusy(true); try { await onUpdate(a.id, patch); setNote(''); } finally { setBusy(false); } };
  const lastNote = (a.notes || '').split('\n').filter(Boolean).pop();
  return (
    <tr className="border-t border-slate-100 align-top dark:border-slate-800">
      <td className="px-3 py-2">
        <div className="font-medium text-slate-900 dark:text-white">{a.title}</div>
        <div className="text-[11.5px] text-slate-500">
          {a.scopeLabel || 'Company'}{a.priority ? ` · ${a.priority}` : ''} · raised {prettyDate(a.createdAt, { year: false })} by {a.createdBy}
        </div>
        {lastNote && <div className="mt-0.5 max-w-[420px] truncate text-[11.5px] text-slate-500" title={a.notes}>{lastNote}</div>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <div className="text-slate-800 dark:text-slate-100">{a.ownerRole}</div>
        {a.ownerName && <div className="text-[11.5px] text-slate-500">{a.ownerName}</div>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        <span className={a.overdue ? 'font-semibold text-[#b42318] dark:text-[#f2795f]' : 'text-slate-700 dark:text-slate-200'}>
          {a.overdue && <Clock size={12} className="mr-1 inline" aria-hidden="true" />}{prettyDate(a.due, { year: false })}
        </span>
        {a.overdue && <div className="text-[11px] text-[#b42318] dark:text-[#f2795f]">Overdue</div>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap"><span className={`rounded px-1.5 py-0.5 text-[11.5px] font-semibold ${STATUS[a.status]}`}>{WORD[a.status]}</span></td>
      <td className="px-3 py-2 whitespace-nowrap tabular-nums">
        {a.metric ? (
          <>
            <div className="text-[11px] text-slate-500">{METRIC_LABEL[a.metric] || a.metric}</div>
            <div className="text-slate-800 dark:text-slate-100">
              {metricFmt(a.metric, a.baseValue)} → <b>{metricFmt(a.metric, a.nowValue)}</b>
              <Trend size={13} className={`ml-1 inline ${better === null ? 'text-slate-400' : better ? 'text-[#0ca30c]' : 'text-[#d03b3b]'}`}
                     aria-label={better === null ? 'unchanged' : better ? 'improved' : 'worse'} />
            </div>
          </>
        ) : <span className="text-slate-400">—</span>}
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {a.scope && Object.values(a.scope).some(Boolean) && (
            <button type="button" onClick={() => onDrill(a.scope)} title="Open its scope on the dashboard" className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"><Search size={14} /></button>
          )}
          {canManage && open && (
            <>
              {a.status === 'OPEN' && <button type="button" disabled={busy} onClick={() => go({ status: 'IN_PROGRESS' })} className="inline-flex items-center gap-0.5 rounded px-1.5 py-1 text-[11.5px] font-semibold text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950"><Play size={12} />Start</button>}
              <button type="button" disabled={busy} onClick={() => go({ status: 'DONE', note: note || undefined })} className="inline-flex items-center gap-0.5 rounded px-1.5 py-1 text-[11.5px] font-semibold text-[#006300] hover:bg-[#0ca30c]/10 dark:text-[#0ca30c]"><CheckCircle2 size={12} />Done</button>
              <button type="button" disabled={busy} onClick={() => go({ status: 'DROPPED', note: note || undefined })} className="inline-flex items-center gap-0.5 rounded px-1.5 py-1 text-[11.5px] font-semibold text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"><XCircle size={12} />Drop</button>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" maxLength={2000}
                     className="w-36 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11.5px] dark:border-slate-700 dark:bg-slate-900" />
              <button type="button" disabled={busy || !note.trim()} onClick={() => go({ note })} className="rounded px-1.5 py-1 text-[11.5px] font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800">Save note</button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

function CcActionTracker({ data, status, onStatus, canManage, onUpdate, onDrill, loading, canExport, onExport, exporting }) {
  const rows = data?.actions || [];
  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-slate-900" aria-label="Action Tracker">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2.5 dark:border-slate-800">
        <ClipboardList size={16} className="text-blue-600" aria-hidden="true" />
        <h2 className="text-[14px] font-semibold text-slate-800 dark:text-slate-100">Action Tracker</h2>
        {data && (
          <span className="text-[12px] text-slate-500">
            {data.counts.open} open{data.counts.overdue ? <> · <b className="text-[#b42318] dark:text-[#f2795f]">{data.counts.overdue} overdue</b></> : ''}
          </span>
        )}
        {canExport && onExport && !!rows.length && (
          <button type="button" onClick={onExport} disabled={exporting}
                  className="ml-auto inline-flex items-center gap-1 rounded bg-[#0ca30c]/90 px-2 py-1 text-[12px] font-semibold text-white hover:bg-[#0ca30c] disabled:opacity-50">
            <FileSpreadsheet size={13} /> Excel
          </button>
        )}
        <div className={`${canExport && onExport && rows.length ? '' : 'ml-auto '}inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800`} role="tablist">
          {[['open', 'Open'], ['all', 'All']].map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={status === k} onClick={() => onStatus(k)}
                    className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${status === k ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-600 dark:text-white' : 'text-slate-600 dark:text-slate-300'}`}>{l}</button>
          ))}
        </div>
      </div>
      {!rows.length ? (
        <div className="px-4 py-6 text-[13px] text-slate-500">
          {loading ? 'Loading…' : 'No actions yet. Use Assign on an insight to start one - it is tracked here against its KPI.'}
        </div>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 bg-slate-50 text-left text-slate-500 dark:bg-slate-800 dark:text-slate-300">
              <tr>
                <th className="px-3 py-2 font-medium">Action</th><th className="px-3 py-2 font-medium">Owner</th>
                <th className="px-3 py-2 font-medium">Due</th><th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">KPI then → now</th><th className="px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>{rows.map((a) => <Row key={a.id} a={a} canManage={canManage} onUpdate={onUpdate} onDrill={onDrill} />)}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default CcActionTracker;
