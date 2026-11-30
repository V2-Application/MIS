import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarDays, CheckCircle2, AlertTriangle, Loader2, UploadCloud, Database, CalendarPlus } from 'lucide-react';
import { useJobs } from '../../contexts/useJobs';
import { useAuth } from '../../contexts/useAuth';
import { getDashboardStats, getHomeFreshness, getHomeEvents } from '../../services/api';
import { EVENT_KINDS } from './eventKinds';
import EventsManager from './EventsManager';
import ProgressRing from '../hud/ProgressRing';

/* "Today at a glance" row on Home — minimal stat cards, most useful first:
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

/* Tones: only real status (green / amber / red) gets colour — a thin top rule on the card
 * (storefloor.css .hm-stat.is-*); gray / blue / pink stay neutral. */
const WORST = { green: 0, amber: 1, red: 2 };
const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan';

/** One stat card: a Link, a button or a plain readout; `tone` marks real status only. */
const Pod = ({ tone = 'gray', to, onClick, children, title, style, label, fit = false }) => {
  const cls = `hm-stat hm-rise is-${tone} ${fit ? 'is-fit' : ''} ${to || onClick ? FOCUS : ''}`;
  if (to) return <Link to={to} title={title} aria-label={label} style={style} className={cls}>{children}</Link>;
  if (onClick) return <button type="button" onClick={onClick} title={title} aria-label={label} style={style} className={cls}>{children}</button>;
  return <div title={title} style={style} className={cls}>{children}</div>;
};
const KV = ({ k, children }) => (
  <span className="min-w-0">
    <span className="hm-stat-k">{k}</span>
    <span className="hm-stat-v">{children}</span>
  </span>
);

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
    <Pod style={style} tone={tone} title={`${K.label}: ${e.title} · ${span}${e.roles ? `\nFor: ${e.roles}` : ''}`}>
      <K.icon size={17} strokeWidth={1.6} aria-hidden="true" className={`${K.color} ${urgent ? 'today-shake' : ''}`} />
      <KV k={K.label}>
        <span className="inline-block max-w-[160px] truncate align-bottom">{e.title}</span>{' '}
        <span className="font-semibold text-content-secondary">{when}</span>
      </KV>
    </Pod>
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
  const LEVEL_TEXT = { green: 'on time', amber: 'late', red: 'missing' };

  return (
    <div className="flex flex-wrap items-stretch gap-2.5">
      <Pod style={delay()} tone="blue" title="ISO week · month · fiscal year">
        <CalendarDays size={17} strokeWidth={1.6} aria-hidden="true" className="text-neon-cyan" />
        <KV k={`${monthName} · ${fy}`}><span className="hm-num">WK {wk}</span></KV>
      </Pod>

      {fresh && (
        <Pod style={delay()} tone={worst}
              to={hasPermission('sfwg_mis_monitor:view') ? '/sf-mis-monitor' : undefined}
              title={fresh.kinds.map(k => `${k.kind === 'sale' ? 'Sale' : 'Stock'}: loaded up to ${short(k.upTo)} — ${k.note}${
                k.lastLoadedAt ? ` (last load ${ago(k.lastLoadedAt)})` : ''}`).join('\n')}>
          <Database size={16} aria-hidden="true" strokeWidth={1.6} className={worst === 'red' ? 'text-danger today-shake' : 'text-neon-cyan'} />
          <KV k="Data feed">
            <span className="inline-flex flex-wrap items-center gap-x-3">
              {fresh.kinds.map(k => (
                <span key={k.kind} className="inline-flex items-center gap-1.5">
                  <span className={`hm-led is-${k.level}`} aria-hidden="true" />
                  {k.kind === 'sale' ? 'Sale' : 'Stock'} {short(k.upTo)}
                  <span className="sr-only"> ({LEVEL_TEXT[k.level] || k.level})</span>
                </span>
              ))}
            </span>
          </KV>
        </Pod>
      )}

      <Pod style={delay()} tone={left <= 3 ? 'amber' : 'gray'} title="Days until month end">
        <ProgressRing value={now.getDate()} max={lastDay} size={32} stroke={3} tone={left <= 3 ? 'warning' : 'cyan'}
          label={left} ariaLabel={`${left} day${left === 1 ? '' : 's'} to month end`} />
        <KV k="Month-end">
          {left === 0 ? <b className="today-shake inline-block">Ends today</b> : <>{left} day{left > 1 ? 's' : ''} to go</>}
        </KV>
      </Pod>

      {events.slice(0, MAX_EVENTS).map(e => <EventChip key={e.id} e={e} style={delay()} />)}
      {events.length > MAX_EVENTS && (
        <Pod style={delay()} title={events.slice(MAX_EVENTS).map(e => `${e.title} · ${short(e.startDate)}`).join('\n')}>
          <KV k="Events">+{events.length - MAX_EVENTS} more</KV>
        </Pod>
      )}
      {canEdit && (
        <Pod style={delay()} tone="blue" fit={!!events.length} onClick={() => setEditing(true)} title="Add or edit Home events (administrators)"
             label="Add or edit Home events">
          <CalendarPlus size={17} strokeWidth={1.6} aria-hidden="true" className="text-brand" />
          {events.length ? null : <KV k="Events">Add event</KV>}
        </Pod>
      )}

      {running.length === 0 ? (
        <Pod style={delay()} tone="green" to={jobsLink}>
          <CheckCircle2 size={17} strokeWidth={1.6} aria-hidden="true" className="text-success" />
          <KV k="Background jobs">No jobs running</KV>
        </Pod>
      ) : running.slice(0, 3).map(j => {
        const pct = j.total ? Math.min(100, Math.round((j.saved || 0) / j.total * 100)) : null;
        return (
          <Pod key={`${j.kind}:${j.id}`} style={delay()} tone="blue" to={jobsLink} title={j.phase || j.status}>
            <Loader2 size={17} strokeWidth={1.6} aria-hidden="true" className="animate-spin text-neon-cyan" />
            <KV k={`${j.label} #${j.id}`}>
              <span className="inline-flex items-center gap-2">
                {pct != null && (
                  <span className="hm-meter" aria-hidden="true"><span className="today-bar" style={{ width: `${pct}%` }} /></span>
                )}
                {pct != null ? `${pct}%` : (j.phase || j.status)}
              </span>
            </KV>
          </Pod>
        );
      })}
      {running.length > 3 && <Pod style={delay()} tone="blue" to={jobsLink}><KV k="Jobs">+{running.length - 3} more</KV></Pod>}

      {failed.length > 0 && (
        <Pod style={delay()} tone="red" to={jobsLink} title={failed.map(j => `${j.label} #${j.id}: ${j.message || 'error'}`).join('\n')}>
          <AlertTriangle size={17} strokeWidth={1.6} aria-hidden="true" className="text-danger today-shake" />
          <KV k="Failed today">{failed.length} job{failed.length > 1 ? 's' : ''}</KV>
        </Pod>
      )}

      {lastUpload && (
        <Pod style={delay()} title={`${lastUpload.UPLOAD_TYPE} · ${lastUpload.FILE_NAME || ''}`}>
          <UploadCloud size={17} strokeWidth={1.6} aria-hidden="true" className="text-neon-cyan" />
          <KV k="Last upload">{ago(lastUpload.UPLOADED_AT)}</KV>
        </Pod>
      )}

      {editing && <EventsManager onClose={() => setEditing(false)} onChanged={loadEvents} />}
    </div>
  );
}
