/* Report Snapshots - the list, laid out like the Dump Scheduler: status chips, then one row per report with
 * its own schedule, last run and actions; the history icon opens that report's runs under the row. */
import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarClock, Eye, History, Loader2, Play, Power, Settings, Trash2 } from 'lucide-react';
import { rsHistory } from '../../services/reportSnapshotApi';
import { pageCan, pageDenyTitle } from '../../services/permGate';
import { apiError } from '../../lib/apiError';
import { STATUS_COLOR, STATUS_ICON, isBusy, slotState, describeCron, relTime, whenLabel, dayLabel, timeOnly, isToday, fmt, fmtDur, RunTimes } from '../../lib/dumpSchedule';

const num = (v) => (v == null ? '' : Number(v).toLocaleString('en-IN'));
const ms = (v) => (v ? new Date(v).getTime() : 0);
// A run whose server stopped is stored as FAILED with an error starting 'Interrupted' (engine.close_interrupted).
const interrupted = (st, err) => st === 'FAILED' && String(err || '').startsWith('Interrupted');
const TO_DUMP = { SUCCESS: 'DONE' };            // the run log says SUCCESS where the scheduler says DONE

/** One state per report, in the Dump Scheduler's terms. The schedule's own row wins when it is the later
 *  news: a run that failed waiting for data, or is still waiting, never reached the report's run log. */
function merge(r, s) {
  const own = { st: r.LAST_STATUS ? (TO_DUMP[r.LAST_STATUS] || r.LAST_STATUS) : null, at: r.LAST_START, end: r.LAST_END, err: r.LAST_ERROR,
                dur: r.LAST_DURATION_SEC == null ? null : r.LAST_DURATION_SEC * 1000 };
  const viaSched = s?.LAST_RUN_AT && s.LAST_STATUS !== 'DONE' && ms(s.LAST_RUN_AT) > ms(r.LAST_END || r.LAST_START);
  const last = viaSched ? { st: s.LAST_STATUS, at: s.LAST_START_AT || s.LAST_RUN_AT, end: s.LAST_END_AT, err: s.LAST_ERROR, dur: s.LAST_RAN_MS ?? s.LAST_DURATION_MS } : own;
  // The queue time belongs to the schedule's run: shown only when that is the run on screen, not a Run now.
  const q = ms(s?.LAST_QUEUED_AT), at = ms(last.at);
  if (q && (viaSched || (at >= q && (isBusy(s.LAST_STATUS) || at <= ms(s.LAST_RUN_AT))))) last.queued = s.LAST_QUEUED_AT;
  const on = s ? s.ENABLED : !!r.IS_ACTIVE;
  const slot = s ? slotState({ ...s, CREATED_AT: s.UPDATED_AT || s.CREATED_AT, LAST_STATUS: last.st, LAST_RUN_AT: last.at }) : null;
  const notRun = !!slot && slot.kind !== 'ran';
  // As of TODAY only: a run that finished on an earlier day is not Done, it is Not run (yet) today.
  const oldDone = last.st === 'DONE' && !isToday(last.at);
  const state = isBusy(last.st) ? (last.st === 'QUEUED' ? 'queued' : 'busy') : !on ? 'paused' : !s ? 'unset' : notRun || oldDone ? 'missed'
    : last.st === 'FAILED' ? 'failed' : last.st === 'DONE' ? 'done' : 'waiting';
  return { r, s, last, on, slot: notRun ? slot : null, state };
}

const Pill = ({ st, children }) => (
  <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${STATUS_COLOR[st] || 'bg-amber-50 text-amber-800 border-amber-300'}`}>
    {STATUS_ICON[st] || <AlertTriangle size={13} />}{children || st}</span>
);

function LastRun({ x }) {
  const { last, slot, state } = x;
  if (slot || state === 'missed') {
    const ahead = slot && slot.slot > Date.now();
    return (
      <>
        <Pill>NOT RUN</Pill>
        {slot && <span className={`block text-[10px] mt-0.5 ${ahead ? 'text-slate-500' : 'text-amber-700'}`}>due {isToday(slot.slot) ? 'today' : dayLabel(slot.slot).toLowerCase()} {timeOnly(slot.slot)}</span>}
        <span className="block text-[10px] text-gray-400">{last.at ? `last ${String(last.st || '').toLowerCase()} ${whenLabel(last.at)}` : 'never run'}</span>
      </>
    );
  }
  if (!last.st) return <span className="text-gray-400 text-xs">never run</span>;
  return (
    <>
      {interrupted(last.st, last.err) ? <Pill>INTERRUPTED</Pill> : <Pill st={last.st} />}
      <RunTimes st={last.st} queued={last.queued} start={last.at} end={last.end} ranMs={last.dur}
        extra={last.st === 'DONE' && x.r.LAST_ROWS != null && <span className="text-gray-500"> · {num(x.r.LAST_ROWS)} rows</span>} />
      {last.st === 'FAILED' && last.err && <span className="block text-[10px] text-red-600 max-w-[18rem] truncate" title={last.err}>{last.err}</span>}
    </>
  );
}

function Runs({ id, stamp }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    const from = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    rsHistory({ reportId: id, step: 'REPORT', from, limit: 30 }).then(r => setRows(r.data.rows)).catch(e => { setErr(apiError(e, 'Run history')); setRows([]); });
  }, [id, stamp]);
  if (!rows) return <Loader2 size={14} className="animate-spin" />;
  return (
    <>
      <div className="text-xs font-semibold text-gray-600 mb-2">Run history · last 30 days</div>
      {err && <div className="text-xs text-red-600">{err}</div>}
      {!err && !rows.length && <div className="text-xs text-gray-400">No runs yet.</div>}
      {rows.length > 0 && (
        <table className="w-full text-xs">
          <thead><tr className="text-gray-400">{['Batch', 'User', 'Trigger', 'Status', 'Started', 'Completed', 'Duration', 'Rows', 'Error'].map(h => <th key={h} className="px-2 py-1 text-left font-medium">{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-gray-100">{rows.map(r => (
            <tr key={r.LOG_ID} className="text-gray-500 whitespace-nowrap">
              <td className="px-2 py-1 font-mono text-gray-400">{r.BATCH_ID}</td><td className="px-2 py-1">{r.TRIGGERED_BY}</td><td className="px-2 py-1">{r.RUN_TYPE}</td>
              <td className="px-2 py-1">{interrupted(r.STATUS, r.ERROR_MESSAGE) ? <Pill>INTERRUPTED</Pill> : <Pill st={TO_DUMP[r.STATUS] || r.STATUS} />}</td>
              <td className="px-2 py-1">{fmt(r.START_TIME)}</td><td className="px-2 py-1">{fmt(r.END_TIME)}</td>
              <td className="px-2 py-1">{fmtDur(r.DURATION_SEC == null ? null : r.DURATION_SEC * 1000)}</td><td className="px-2 py-1 font-mono">{num(r.ROWS_INSERTED)}</td>
              <td className="px-2 py-1 text-red-500 max-w-xs truncate" title={r.ERROR_MESSAGE || ''}>{r.ERROR_MESSAGE}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </>
  );
}

const CHIPS = [
  ['all', 'All', 'bg-gray-800 text-white border-gray-800', 'bg-white text-gray-600 border-gray-200'],
  ['done', 'Done', 'bg-green-600 text-white border-green-600', 'bg-white text-green-700 border-green-300'],
  ['busy', 'Running', 'bg-blue-600 text-white border-blue-600', 'bg-white text-blue-700 border-blue-200'],
  ['queued', 'Queued', 'bg-amber-600 text-white border-amber-600', 'bg-white text-amber-700 border-amber-300'],
  ['failed', 'Failing', 'bg-red-600 text-white border-red-600', 'bg-white text-red-600 border-red-200'],
  ['missed', 'Not run', 'bg-amber-600 text-white border-amber-600', 'bg-white text-amber-700 border-amber-300'],
  ['unset', 'No schedule', 'bg-slate-600 text-white border-slate-600', 'bg-white text-slate-600 border-slate-300'],
  ['paused', 'Paused', 'bg-gray-600 text-white border-gray-600', 'bg-white text-gray-500 border-gray-200'],
];
const icon = 'p-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:hover:bg-transparent';

export default function ReportTable({ reports, loaded, schedules, runHost, canSchedule, picked, setPicked, running, confirmDelete,
                                      onSchedule, onRun, onToggle, onEdit, onPreview, onDelete }) {
  const [filter, setFilter] = useState('all');
  const [open, setOpen] = useState(null);
  const all = useMemo(() => reports.map(r => merge(r, schedules[r.REPORT_ID])), [reports, schedules]);
  const counts = useMemo(() => all.reduce((n, x) => ({ ...n, [x.state]: (n[x.state] || 0) + 1 }), { all: all.length }), [all]);
  const shownFilter = counts[filter] ? filter : 'all';
  const rows = shownFilter === 'all' ? all : all.filter(x => x.state === shownFilter);
  const ids = rows.map(x => x.r.REPORT_ID);
  const pick = (list, on) => { const n = new Set(picked); list.forEach(i => (on ? n.add(i) : n.delete(i))); setPicked(n); };
  const may = (a, t) => (pageCan(a) ? t : pageDenyTitle(a));

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {CHIPS.filter(([k]) => k === 'all' || counts[k]).map(([k, l, on, off]) => (
          <button key={k} onClick={() => setFilter(shownFilter === k ? 'all' : k)} aria-pressed={shownFilter === k}
            className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors ${shownFilter === k ? on : `${off} hover:bg-gray-50`}`}>{l} <span className="tabular-nums opacity-70">{counts[k] || 0}</span></button>
        ))}
      </div>
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-auto">
        <table className="w-full text-sm">
          <thead><tr className="bg-gray-50 text-xs text-gray-500 uppercase tracking-wide">
            <th className="px-3 py-2.5 text-left border-b border-gray-200"><input type="checkbox" aria-label="Select all" checked={ids.length > 0 && ids.every(i => picked.has(i))} onChange={e => pick(ids, e.target.checked)} /></th>
            {['Report', 'Copied to', 'Schedule', 'Last run', 'Actions'].map(h => <th key={h} className="px-3 py-2.5 text-left font-semibold whitespace-nowrap border-b border-gray-200">{h}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-gray-100">
            {!loaded && <tr><td colSpan={6} className="px-3 py-6 text-center"><Loader2 size={16} className="animate-spin inline" /></td></tr>}
            {loaded && !rows.length && <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-400 text-xs">No reports here. Click Add reports to register one.</td></tr>}
            {rows.map((x) => {
              const { r, s } = x;
              const id = r.REPORT_ID;
              return (
                <React.Fragment key={id}>
                  <tr className={`hover:bg-gray-50 ${x.on ? '' : 'opacity-55'} ${picked.has(id) ? 'bg-blue-50/50' : ''}`}>
                    <td className="px-3 py-2.5 align-top"><input type="checkbox" aria-label={`Select ${r.REPORT_NAME}`} checked={picked.has(id)} onChange={e => pick([id], e.target.checked)} /></td>
                    <td className="px-3 py-2.5 align-top max-w-[22rem]">
                      <div className="font-medium text-gray-800 truncate" title={r.DESCRIPTION || r.REPORT_NAME}>{r.REPORT_NAME}</div>
                      <div className="mt-1 text-[11px] text-gray-500"><span className="px-1.5 py-px rounded bg-gray-100 text-[10px] font-medium">{r.CATEGORY || 'Report'}</span> {r.VIEW_SCHEMA}.{r.VIEW_NAME}</div>
                    </td>
                    <td className="px-3 py-2.5 align-top text-[11px] text-gray-600 whitespace-nowrap">{r.TARGET_SCHEMA}.{r.TARGET_TABLE}
                      <span className="block text-[10px] text-gray-400">{r.LOAD_MODE.replace('_', ' ').toLowerCase()}{r.RETENTION_DAYS ? ` · keep ${r.RETENTION_DAYS}d` : ''}{(() => { try { const c = JSON.parse(r.SELECTED_COLUMNS || 'null'); return Array.isArray(c) ? ` · ${c.length} columns` : ' · all columns'; } catch { return ''; } })()}</span></td>
                    <td className="px-3 py-2.5 align-top text-xs whitespace-nowrap">
                      {s ? (
                        <>
                          <span title={s.CRON_EXPR} className="text-gray-600 border-b border-dotted border-gray-300">{describeCron(s.CRON_EXPR, s.RUN_ONCE)}</span>
                          <span className="block text-[10px] text-gray-400" title={s.ENABLED ? fmt(s.NEXT_RUN) : undefined}>{s.ENABLED ? (s.NEXT_RUN ? `next ${relTime(s.NEXT_RUN)}` : 'no next run') : 'paused'} · {s.RUN_HOST === runHost ? 'MIS' : (s.RUN_HOST || 'any server')}</span>
                          {s.END_AT && !s.RUN_ONCE && <span className="block text-[10px] text-amber-600">expires {fmt(s.END_AT)}</span>}
                          {s.DUMP && <span className="block text-[10px] text-blue-600" title={s.DUMP.base}>+ dump {s.DUMP.format === 'template' ? 'template' : 'raw'}{Object.keys(s.DUMP.filters || {}).length ? ', filtered' : ', full data'}</span>}
                        </>
                      ) : (
                        <button onClick={() => onSchedule(r)} disabled={!canSchedule} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-gray-300 text-gray-700 font-medium hover:bg-gray-50 disabled:opacity-40"><CalendarClock size={13} />Set time</button>
                      )}
                    </td>
                    <td className="px-3 py-2.5 align-top whitespace-nowrap"><LastRun x={x} /></td>
                    <td className="px-3 py-2.5 align-top">
                      <div className="flex items-center gap-1">
                        <button onClick={() => setOpen(open === id ? null : id)} title="Run history" aria-expanded={open === id} className={`${icon} ${open === id ? 'text-blue-600 bg-blue-50' : 'text-gray-500 hover:bg-blue-50'}`}><History size={14} /></button>
                        <button onClick={() => onRun([id])} disabled={!pageCan('run') || running || isBusy(x.last.st)} title={may('run', 'Run now')} className={`${icon} text-green-600 hover:bg-green-50`}><Play size={14} /></button>
                        <button onClick={() => onToggle(r, !x.on)} disabled={!pageCan('edit')} title={may('edit', x.on ? 'Pause' : 'Switch on')} className={`${icon} ${x.on ? 'text-blue-600 hover:bg-blue-50' : 'text-gray-400 hover:bg-gray-100'}`}><Power size={14} /></button>
                        <button onClick={() => onSchedule(r)} title="Schedule" className={`${icon} text-gray-500 hover:bg-gray-100`}><CalendarClock size={14} /></button>
                        <button onClick={() => onPreview(r)} title="Preview the copied table" className={`${icon} text-sky-700 hover:bg-gray-100`}><Eye size={14} /></button>
                        <button onClick={() => onEdit(id)} title="Report settings (source, table, mode)" className={`${icon} text-gray-500 hover:bg-gray-100`}><Settings size={14} /></button>
                        <button onClick={() => onDelete(r)} disabled={!pageCan('delete')} title={may('delete', 'Remove the report and its schedule (the table stays)')} className={`${icon} text-red-500 hover:bg-red-50 ${confirmDelete === id ? 'bg-red-100' : ''}`}><Trash2 size={14} /></button>
                      </div>
                    </td>
                  </tr>
                  {open === id && <tr className="bg-gray-50/60"><td colSpan={6} className="px-4 py-3"><Runs id={id} stamp={r.LAST_START} /></td></tr>}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
