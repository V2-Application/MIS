import React, { useState } from 'react';
import {
  ArrowDownRight, ArrowUpRight, CheckCircle2, ClipboardList, Clock, FileSpreadsheet, Minus, Play, Search, XCircle,
} from 'lucide-react';
import Badge from '../hud/Badge';
import { METRIC_LABEL, metricBetter, metricFmt, prettyDate } from '../../lib/commandCenterFormat';

/* The Action Tracker: every action with owner, due date, status and its KPI then -> now. Moving an
   action (Start / Done / Drop / Add note) is an explicit click - nothing changes on its own.
   Phase 4 skin: a HUD "mission log" - one entry per action, status as a Badge; columns line up on
   wide screens and stack on narrow ones. */

const STATUS = { OPEN: 'neutral', IN_PROGRESS: 'cyan', DONE: 'success', DROPPED: 'neutral' };
const WORD = { OPEN: 'Open', IN_PROGRESS: 'In progress', DONE: 'Done', DROPPED: 'Dropped' };
const GRID = 'md:grid md:grid-cols-[minmax(0,2.4fr)_minmax(0,1fr)_7rem_7rem_minmax(0,1.5fr)_minmax(0,2fr)] md:gap-x-3';
const BTN = 'inline-flex items-center gap-0.5 rounded-sm px-1.5 py-1 font-hud text-[11.5px] font-semibold uppercase tracking-[0.06em] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 disabled:opacity-40';

function Cell({ label, className = '', children }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <div className="hud-label !text-[10px] md:sr-only">{label}</div>
      {children}
    </div>
  );
}

function Row({ a, canManage, onUpdate, onDrill }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const better = metricBetter(a.metric, a.baseValue, a.nowValue);
  const Trend = better === null ? Minus : better ? ArrowUpRight : ArrowDownRight;
  const open = a.status === 'OPEN' || a.status === 'IN_PROGRESS';
  const go = async (patch) => { setBusy(true); try { await onUpdate(a.id, patch); setNote(''); } finally { setBusy(false); } };
  const lastNote = (a.notes || '').split('\n').filter(Boolean).pop();
  return (
    <li className={`relative grid grid-cols-2 gap-x-3 gap-y-2 border-b border-line/70 px-4 py-2.5 text-[12.5px] transition-colors duration-fast last:border-b-0 hover:bg-brand/[0.05] ${GRID} md:items-start`}>
      <span aria-hidden="true" className={`absolute inset-y-2 left-1.5 w-[2px] rounded-full ${a.overdue ? 'bg-danger' : a.status === 'IN_PROGRESS' ? 'bg-neon-cyan' : a.status === 'DONE' ? 'bg-success' : 'bg-line-strong'}`} />
      <Cell label="Action" className="col-span-2 md:col-span-1">
        <div className={`font-medium text-content ${a.status === 'DROPPED' ? 'line-through opacity-70' : ''}`}>{a.title}</div>
        <div className="text-[11.5px] text-content-muted">
          {a.scopeLabel || 'Company'}{a.priority ? ` · ${a.priority}` : ''} · raised {prettyDate(a.createdAt, { year: false })} by {a.createdBy}
        </div>
        {lastNote && <div className="mt-0.5 max-w-[420px] truncate font-mono text-[11px] text-content-muted" title={a.notes}>&gt; {lastNote}</div>}
      </Cell>
      <Cell label="Owner" className="whitespace-nowrap">
        <div className="text-content-body">{a.ownerRole}</div>
        {a.ownerName && <div className="text-[11.5px] text-content-muted">{a.ownerName}</div>}
      </Cell>
      <Cell label="Due" className="whitespace-nowrap">
        <span className={`hud-num ${a.overdue ? 'font-semibold text-danger' : 'text-content-body'}`}>
          {a.overdue && <Clock size={12} className="mr-1 inline" aria-hidden="true" />}{prettyDate(a.due, { year: false })}
        </span>
        {a.overdue && <div className="mt-0.5"><Badge size="sm" tone="danger">Overdue</Badge></div>}
      </Cell>
      <Cell label="Status" className="whitespace-nowrap">
        <Badge size="sm" tone={STATUS[a.status] || 'neutral'} dot={a.status === 'IN_PROGRESS'}
               className={a.status === 'DROPPED' ? 'line-through opacity-70' : ''}>{WORD[a.status]}</Badge>
      </Cell>
      <Cell label="KPI then → now" className="whitespace-nowrap tabular-nums">
        {a.metric ? (
          <>
            <div className="text-[11px] text-content-muted">{METRIC_LABEL[a.metric] || a.metric}</div>
            <div className="text-content-body">
              {metricFmt(a.metric, a.baseValue)} → <b className="text-content">{metricFmt(a.metric, a.nowValue)}</b>
              <Trend size={13} className={`ml-1 inline ${better === null ? 'text-content-muted' : better ? 'text-success' : 'text-danger'}`}
                     aria-label={better === null ? 'unchanged' : better ? 'improved' : 'worse'} />
            </div>
          </>
        ) : <span className="text-content-muted">—</span>}
      </Cell>
      <div className="col-span-2 min-w-0 md:col-span-1">
        <div className="flex flex-wrap items-center gap-1">
          {a.scope && Object.values(a.scope).some(Boolean) && (
            <button type="button" onClick={() => onDrill(a.scope)} title="Open its scope on the dashboard" aria-label="Open its scope on the dashboard"
                    className="rounded-sm p-1 text-content-muted hover:bg-raised hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50"><Search size={14} aria-hidden="true" /></button>
          )}
          {canManage && open && (
            <>
              {a.status === 'OPEN' && <button type="button" disabled={busy} onClick={() => go({ status: 'IN_PROGRESS' })} className={`${BTN} text-gold-ink hover:bg-raised`}><Play size={12} aria-hidden="true" />Start</button>}
              <button type="button" disabled={busy} onClick={() => go({ status: 'DONE', note: note || undefined })} className={`${BTN} text-success hover:bg-success/10`}><CheckCircle2 size={12} aria-hidden="true" />Done</button>
              <button type="button" disabled={busy} onClick={() => go({ status: 'DROPPED', note: note || undefined })} className={`${BTN} text-content-muted hover:bg-raised`}><XCircle size={12} aria-hidden="true" />Drop</button>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note…" maxLength={2000} aria-label={`Note for ${a.title}`}
                     className="w-36 rounded-full border border-line bg-card px-2 py-0.5 text-[11.5px] text-content placeholder:text-content-muted focus:border-brand/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50" />
              <button type="button" disabled={busy || !note.trim()} onClick={() => go({ note })} className={`${BTN} text-content-secondary hover:bg-raised`}>Save note</button>
            </>
          )}
        </div>
      </div>
    </li>
  );
}

function CcActionTracker({ data, status, onStatus, canManage, onUpdate, onDrill, loading, canExport, onExport, exporting }) {
  const rows = data?.actions || [];
  return (
    <section className="hud-panel" aria-label="Action Tracker">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <span className="flex h-7 w-7 items-center justify-center rounded-md bg-brand/10 text-brand" aria-hidden="true">
          <ClipboardList size={15} />
        </span>
        <h2 className="hud-title">Action Tracker <span className="sr-only">- mission log</span></h2>
        <span className="hud-label hidden !text-[10px] sm:inline">Mission log</span>
        {data && (
          <span className="text-[12px] text-content-muted">
            {data.counts.open} open{data.counts.overdue ? <> · <b className="text-danger">{data.counts.overdue} overdue</b></> : ''}
          </span>
        )}
        {canExport && onExport && !!rows.length && (
          <button type="button" onClick={onExport} disabled={exporting}
                  className="ml-auto inline-flex items-center gap-1 rounded-md border border-success/50 bg-success/10 px-2 py-1 font-hud text-[12px] font-semibold uppercase tracking-[0.08em] text-success hover:bg-success/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-success/50 disabled:opacity-50">
            <FileSpreadsheet size={13} aria-hidden="true" /> Excel
          </button>
        )}
        <div className={`${canExport && onExport && rows.length ? '' : 'ml-auto '}inline-flex rounded-md border border-line bg-subtle p-0.5`} role="tablist" aria-label="Show actions">
          {[['open', 'Open'], ['all', 'All']].map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={status === k} onClick={() => onStatus(k)}
                    className={`rounded px-2.5 py-1 font-hud text-[12px] font-semibold uppercase tracking-[0.06em] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 ${status === k ? 'bg-card text-content shadow-glow-1' : 'text-content-muted hover:text-content-body'}`}>{l}</button>
          ))}
        </div>
      </div>
      {!rows.length ? (
        <div className="px-4 py-6 text-[13px] text-content-muted">
          {loading ? <span className="inline-flex items-center gap-2"><span className="hud-skeleton inline-block h-3 w-24" aria-hidden="true" />Loading…</span>
            : 'No actions yet. Use Assign on an insight to start one - it is tracked here against its KPI.'}
        </div>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <div className={`sticky top-0 z-[1] hidden border-b border-neon-cyan/35 bg-subtle px-4 py-1.5 ${GRID}`} aria-hidden="true">
            {['Action', 'Owner', 'Due', 'Status', 'KPI then → now', ''].map((h, k) => (
              <span key={k} className="hud-label !text-[10.5px]">{h}</span>
            ))}
          </div>
          <ol className="hud-num" aria-label="Actions">
            {rows.map((a) => <Row key={a.id} a={a} canManage={canManage} onUpdate={onUpdate} onDrill={onDrill} />)}
          </ol>
        </div>
      )}
    </section>
  );
}

export default CcActionTracker;
