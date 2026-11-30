import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarDays, Hourglass, CheckCircle2, AlertTriangle, Loader2, UploadCloud, Database, CalendarPlus } from 'lucide-react';
import { useJobs } from '../../contexts/useJobs';
import { useAuth } from '../../contexts/useAuth';
import { getDashboardStats, getHomeFreshness, getHomeEvents } from '../../services/api';
import { EVENT_KINDS } from './eventKinds';
import EventsManager from './EventsManager';

/* "Today" strip under the Home hero — one compact line, most useful first:
 *   calendar  (ISO week · month · fiscal year)
 *   data freshness — is yesterday's sale / stock in? (MIS Monitor verdicts)
 *   event countdowns — sale events, plan freezes, deadlines (admin-kept, per role)
 *   month-end countdown (amber in the last 3 days)
 *   live background jobs with progress, or "no jobs running"
 *   jobs that failed in the last 24 h (red)
 *   last data upload
 * Jobs come from JobsContext — the same feed as the header bell, so nothing new
 * is polled for them. Freshness re-checks every 10 min (server caches 5). */

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y0) / 86400000 + 1) / 7);
}
function ago(ts) {
  const m = Math.floor((Date.now() - new Date(ts).getTime()) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}
const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Whole days from today to a YYYY-MM-DD (negative = past). */
const daysTo = ymd => Math.round((new Date(`${ymd}T00:00:00`) - new Date(`${ymdLocal(new Date())}T00:00:00`)) / 86400000);
const short = ymd => (ymd ? new Date(`${ymd}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—');
const inDays = n => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n}d`);

const TONES = {
  gray:  'bg-white border-gray-200 text-gray-600',
  amber: 'bg-amber-50 border-amber-200 text-amber-700',
  red:   'bg-red-50 border-red-200 text-red-700',
  green: 'bg-emerald-50 border-emerald-200 text-emerald-700',
  blue:  'bg-indigo-50 border-indigo-200 text-indigo-700',
  pink:  'bg-pink-50 border-pink-200 text-pink-700',
};
const DOT = { green: 'bg-emerald-500', amber: 'bg-amber-500', red: 'bg-red-500' };
const WORST = { green: 0, amber: 1, red: 2 };

const Chip = ({ tone = 'gray', to, onClick, children, title, style }) => {
  const live = to || onClick;
  const cls = `today-chip home-rise shrink-0 inline-flex items-center gap-1.5 h-6 px-2 rounded-full border ${TONES[tone]} ${live ? 'hover:shadow-sm hover:-translate-y-px transition cursor-pointer' : ''}`;
  if (to) return <Link to={to} title={title} style={style} className={cls}>{children}</Link>;
  if (onClick) return <button type="button" onClick={onClick} title={title} style={style} className={cls}>{children}</button>;
  return <span title={title} style={style} className={cls}>{children}</span>;
};

function EventChip({ e, style }) {
  const K = EVENT_KINDS[e.kind] || EVENT_KINDS.info;
  const start = daysTo(e.startDate);
  const end = daysTo(e.endDate || e.startDate);
  const running = start <= 0 && end >= 0;
  const oneDay = !e.endDate || e.endDate === e.startDate;
  let when, tone = K.tone, urgent = false;
  if (!running) when = <>{inDays(start)}</>;
  else if (oneDay) { when = <b>today</b>; urgent = true; }
  else when = <>on now · ends {inDays(end)}</>;
  if (e.kind === 'deadline' && start <= 2) { tone = start <= 0 ? 'red' : 'amber'; urgent = true; }
  if (running && e.kind !== 'deadline') tone = e.kind === 'sale' ? 'pink' : 'green';
  const span = oneDay ? short(e.startDate) : `${short(e.startDate)} – ${short(e.endDate)}`;
  return (
    <Chip style={style} tone={tone} title={`${K.label}: ${e.title} · ${span}${e.roles ? `\nFor: ${e.roles}` : ''}`}>
      <K.icon size={11} className={`${tone === 'gray' ? K.color : ''} ${urgent ? 'today-shake' : ''}`} />
      <b className="max-w-[140px] truncate">{e.title}</b> {when}
    </Chip>
  );
}

const MAX_EVENTS = 3;

export default function TodayBar() {
  const { jobs } = useJobs();
  const { hasPermission } = useAuth();
  const [lastUpload, setLastUpload] = useState(null);
  const [fresh, setFresh] = useState(null);
  const [events, setEvents] = useState([]);
  const [canEdit, setCanEdit] = useState(false);
  const [editing, setEditing] = useState(false);

  const loadEvents = useCallback(() => {
    getHomeEvents()
      .then(r => { setEvents(r.data?.events || []); setCanEdit(!!r.data?.canEdit); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    getDashboardStats()
      .then(r => { const u = r.data?.recent_uploads?.[0]; if (u?.UPLOADED_AT) setLastUpload(u); })
      .catch(() => {});
    loadEvents();
    const loadFresh = () => getHomeFreshness()
      .then(r => setFresh(r.data?.kinds?.length ? r.data : null))
      .catch(() => {});
    loadFresh();
    const t = setInterval(loadFresh, 10 * 60 * 1000);
    return () => clearInterval(t);
  }, [loadEvents]);

  const now = new Date();
  const wk = isoWeek(now);
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fy = `FY ${String(fyStart).slice(2)}-${String(fyStart + 1).slice(2)}`;
  const monthName = now.toLocaleDateString('en-IN', { month: 'short' });
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const left = lastDay - now.getDate();

  const running = (jobs || []).filter(j => ['running', 'queued', 'starting'].includes(j.status));
  const failed = (jobs || []).filter(j => j.status === 'error' && Date.now() - new Date(j.updatedAt || j.createdAt || 0) < 86400000);
  const jobsLink = undefined;   // the System > Jobs page was removed

  const worst = fresh ? fresh.kinds.reduce((w, k) => (WORST[k.level] > WORST[w] ? k.level : w), 'green') : 'green';

  let d = 0;
  const delay = () => ({ '--d': `${(d++) * 60 + 120}ms` });

  return (
    <div className="flex items-center gap-1.5 overflow-hidden shrink-0">
      <Chip style={delay()} title="ISO week · month · fiscal year">
        <CalendarDays size={11} className="text-indigo-500" /> <b>Wk {wk}</b> · {monthName} · {fy}
      </Chip>

      {fresh && (
        <Chip style={delay()} tone={worst === 'green' ? 'gray' : worst}
              to={hasPermission('sfwg_mis_monitor:view') ? '/sf-mis-monitor' : undefined}
              title={fresh.kinds.map(k => `${k.kind === 'sale' ? 'Sale' : 'Stock'}: loaded up to ${short(k.upTo)} — ${k.note}${
                k.lastLoadedAt ? ` (last load ${ago(k.lastLoadedAt)})` : ''}`).join('\n')}>
          <Database size={11} className={worst === 'red' ? 'today-shake' : 'text-sky-500'} />
          {fresh.kinds.map(k => (
            <span key={k.kind} className="inline-flex items-center gap-1">
              <span className={`w-1.5 h-1.5 rounded-full ${DOT[k.level]} ${k.level !== 'green' ? 'animate-pulse' : ''}`} />
              {k.kind === 'sale' ? 'Sale' : 'Stock'} <b>{short(k.upTo)}</b>
            </span>
          ))}
        </Chip>
      )}

      {events.slice(0, MAX_EVENTS).map(e => <EventChip key={e.id} e={e} style={delay()} />)}
      {events.length > MAX_EVENTS && (
        <Chip style={delay()} title={events.slice(MAX_EVENTS).map(e => `${e.title} · ${short(e.startDate)}`).join('\n')}>
          +{events.length - MAX_EVENTS} events
        </Chip>
      )}
      {canEdit && (
        <Chip style={delay()} tone="blue" onClick={() => setEditing(true)} title="Add or edit Home events (administrators)">
          <CalendarPlus size={11} />{events.length ? '' : ' Add event'}
        </Chip>
      )}

      <Chip style={delay()} tone={left <= 3 ? 'amber' : 'gray'} title="Days until month end">
        <Hourglass size={11} className={left <= 3 ? 'today-shake' : ''} />
        {left === 0 ? <b>Month ends today</b> : <>Month-end in <b>{left}</b> day{left > 1 ? 's' : ''}</>}
      </Chip>

      {running.length === 0 ? (
        <Chip style={delay()} tone="green" to={jobsLink}><CheckCircle2 size={11} /> No jobs running</Chip>
      ) : running.slice(0, 3).map(j => {
        const pct = j.total ? Math.min(100, Math.round((j.saved || 0) / j.total * 100)) : null;
        return (
          <Chip key={`${j.kind}:${j.id}`} style={delay()} tone="blue" to={jobsLink} title={j.phase || j.status}>
            <Loader2 size={11} className="animate-spin" />
            <b>{j.label}</b> #{j.id}
            {pct != null && (
              <span className="inline-block w-12 h-1.5 rounded-full bg-indigo-100 overflow-hidden">
                <span className="today-bar block h-full rounded-full bg-indigo-500" style={{ width: `${pct}%` }} />
              </span>
            )}
            {pct != null ? `${pct}%` : (j.phase || j.status)}
          </Chip>
        );
      })}
      {running.length > 3 && <Chip style={delay()} tone="blue" to={jobsLink}>+{running.length - 3} more</Chip>}

      {failed.length > 0 && (
        <Chip style={delay()} tone="red" to={jobsLink} title={failed.map(j => `${j.label} #${j.id}: ${j.message || 'error'}`).join('\n')}>
          <AlertTriangle size={11} className="today-shake" /> <b>{failed.length}</b> job{failed.length > 1 ? 's' : ''} failed today
        </Chip>
      )}

      {lastUpload && (
        <Chip style={delay()}
              title={`${lastUpload.UPLOAD_TYPE} · ${lastUpload.FILE_NAME || ''}`}>
          <UploadCloud size={11} className="text-sky-500" /> Last upload <b>{ago(lastUpload.UPLOADED_AT)}</b>
        </Chip>
      )}

      {editing && <EventsManager onClose={() => setEditing(false)} onChanged={loadEvents} />}
    </div>
  );
}
