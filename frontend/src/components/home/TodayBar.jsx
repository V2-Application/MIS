import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarDays, CalendarPlus } from 'lucide-react';
import { getHomeEvents } from '../../services/api';
import { EVENT_KINDS } from './eventKinds';
import EventsManager from './EventsManager';
import ProgressRing from '../hud/ProgressRing';

/* "Today at a glance" row on Home — minimal stat cards, most useful first:
 *   calendar  (ISO week · month · fiscal year)
 *   event countdowns — sale events, plan freezes, deadlines (admin-kept, per role)
 *   month-end countdown (amber in the last 3 days)
 * Data freshness moved to Home's Data health panel on 14-Dec-2026. */

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y0) / 86400000 + 1) / 7);
}
const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Whole days from today to a YYYY-MM-DD (negative = past). */
const daysTo = ymd => Math.round((new Date(`${ymd}T00:00:00`) - new Date(`${ymdLocal(new Date())}T00:00:00`)) / 86400000);
const short = ymd => (ymd ? new Date(`${ymd}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—');
const inDays = n => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n}d`);

/* Tones: only real status (green / amber / red) gets colour — a thin top rule on the card
 * (storefloor.css .hm-stat.is-*); gray / blue / pink stay neutral. */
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
  const [events, setEvents] = useState([]);
  const [canEdit, setCanEdit] = useState(false);
  const [editing, setEditing] = useState(false);

  const loadEvents = useCallback(() => {
    getHomeEvents()
      .then(r => { setEvents(r.data?.events || []); setCanEdit(!!r.data?.canEdit); })
      .catch(() => {});
  }, []);

  useEffect(() => { loadEvents(); }, [loadEvents]);

  const now = new Date();
  const wk = isoWeek(now);
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fy = `FY ${String(fyStart).slice(2)}-${String(fyStart + 1).slice(2)}`;
  const monthName = now.toLocaleDateString('en-IN', { month: 'short' });
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const left = lastDay - now.getDate();


  let d = 0;
  const delay = () => ({ '--d': `${(d++) * 60 + 120}ms` });

  return (
    <div className="flex flex-wrap items-stretch gap-2.5">
      <Pod style={delay()} tone="blue" title="ISO week · month · fiscal year">
        <CalendarDays size={17} strokeWidth={1.6} aria-hidden="true" className="text-neon-cyan" />
        <KV k={`${monthName} · ${fy}`}><span className="hm-num">WK {wk}</span></KV>
      </Pod>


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

      {editing && <EventsManager onClose={() => setEditing(false)} onChanged={loadEvents} />}
    </div>
  );
}
