/* Timing and run-state helpers shared by the Dump Scheduler and Report Snapshots pages: cron <-> the
 * Frequency form, "did it run for its slot", and how dates, durations and statuses are written.
 * Moved out of pages/DumpScheduler.jsx on 16-Dec-2026, unchanged. */
import React from 'react';
import { CheckCircle, XCircle, Loader2, SkipForward, Clock } from 'lucide-react';

export const DEFAULT_TZ = 'Asia/Kolkata';
export const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const STATUS_COLOR = {
  DONE:    'bg-green-100 text-green-700 border-green-200',
  FAILED:  'bg-red-100 text-red-700 border-red-200',
  RUNNING: 'bg-yellow-100 text-yellow-700 border-yellow-200',
  SKIPPED: 'bg-gray-100 text-gray-600 border-gray-200',
  // Waiting on the DUMP_MAX_CONCURRENCY slot — nothing is happening yet. Deliberately a PALER amber
  // with a DASHED border so it can't be mistaken for the solid yellow RUNNING pill at a glance
  // (amber-100 and yellow-100 are near-identical in Tailwind, so fill alone wouldn't separate them).
  QUEUED:  'bg-amber-50 text-amber-800 border-amber-300 border-dashed',
};

export const STATUS_ICON = {
  DONE:    <CheckCircle size={13} />,
  FAILED:  <XCircle size={13} />,
  RUNNING: <Loader2 size={13} className="animate-spin" />,
  SKIPPED: <SkipForward size={13} />,
  QUEUED:  <Clock size={13} />,          // static on purpose — a spinner would imply work in flight
};

export const isBusy   = (st) => st === 'RUNNING' || st === 'QUEUED';

export function fmt(dt) {
  if (!dt) return '—';
  return new Date(dt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' });
}

// Just the clock time — the activity feed groups by day, so repeating the date on all 30 rows
// (which is what a Started column does) is the same string printed thirty times.
export function timeOnly(dt) {
  if (!dt) return '—';
  return new Date(dt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}
// "Today" / "Yesterday" / "Fri, 03 Sep" — the feed's day headers, and the only place the DATE of a
// run is written.
export function dayLabel(dt) {
  const d = new Date(dt);
  if (isNaN(d)) return 'Unknown';
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' });
}
// Coarse relative time for the schedules table: "2 h ago" / "in 16 h". A cron list is read as
// "when did this last go, when does it go next", and 06/09/26, 5:45 am makes you do that
// subtraction in your head on every row. The exact stamp stays on the tooltip.
export function relTime(dt) {
  if (!dt) return '—';
  const t = new Date(dt).getTime();
  if (isNaN(t)) return '—';
  const diff = t - Date.now();
  const ahead = diff > 0;
  const m = Math.round(Math.abs(diff) / 60000);
  const say = m < 1 ? 'just now'
    : m < 60 ? `${m} min`
    : m < 60 * 36 ? `${Math.round(m / 60)} h`
    : `${Math.round(m / 1440)} d`;
  if (say === 'just now') return say;
  return ahead ? `in ${say}` : `${say} ago`;
}
// "today 07:15" / "yesterday 17:31" / "4 d ago" — the last-run line. For a daily job the useful
// question is "did it go TODAY", which "2 h ago" makes you work out against the clock.
export function whenLabel(dt) {
  if (!dt) return '—';
  const d = new Date(dt);
  if (isNaN(d)) return '—';
  const day = dayLabel(d);
  if (day === 'Today' || day === 'Yesterday') return `${day.toLowerCase()} ${timeOnly(d)}`;
  return relTime(dt);
}
export const isToday = (dt) => !!dt && dayLabel(dt) === 'Today';

// ── Did the job run for its slot? ─────────────────────────────────────────────
// PREV_RUN (from the server, same cron engine as NEXT_RUN) is the last time the job SHOULD have
// fired. A run at or after it — scheduled or Run now — means it is current; none means it missed
// that slot, however green its last pill is: a DONE from four days ago on a daily job is the case
// this exists for. Busy, paused and run-once jobs are left as they are, and a job created after
// its slot has not missed anything. GRACE covers a slot that has just passed and whose dump has
// not started yet (dumps run one at a time).
export const SLOT_SKEW_MS = 5 * 60000;
export const SLOT_GRACE_MS = 15 * 60000;
export function slotState(s) {
  if (!s || !s.ENABLED || s.RUN_ONCE || !s.PREV_RUN || isBusy(s.LAST_STATUS)) return null;
  const slot = new Date(s.PREV_RUN).getTime();
  if (isNaN(slot)) return null;
  const next = s.NEXT_RUN ? new Date(s.NEXT_RUN).getTime() : NaN;
  const dueToday = !isToday(s.LAST_RUN_AT) && !isNaN(next) && isToday(s.NEXT_RUN);
  const made = s.CREATED_AT ? new Date(s.CREATED_AT).getTime() : NaN;
  // Made after its last slot: that slot was not missed, but today's can still be ahead (30-Dec-2026: 27
  // snapshots made the afternoon before kept yesterday's DONE all morning).
  if (!isNaN(made) && made > slot) return dueToday ? { kind: 'later', slot: next } : null;
  const last = s.LAST_RUN_AT ? new Date(s.LAST_RUN_AT).getTime() : NaN;
  if (!isNaN(last) && last >= slot - SLOT_SKEW_MS) {
    // Ran for its last slot, but that was before today and today's run is still ahead: the page is
    // read as "how is TODAY going", so yesterday's FAILED / DONE is not today's state.
    if (dueToday) return { kind: 'later', slot: next };
    return { kind: 'ran', slot };
  }
  // Time changed after the slot had passed (29-Dec-2026: 35 jobs moved at 08:28, 12 that had finished at
  // their old time turned to NOT RUN): nothing could fire at the new time today, so today's run stands.
  const edited = s.UPDATED_AT ? new Date(s.UPDATED_AT).getTime() : NaN;
  if (!isNaN(edited) && edited > slot && isToday(slot) && isToday(s.LAST_RUN_AT)) return { kind: 'ran', slot };
  if (Date.now() - slot < SLOT_GRACE_MS) return { kind: 'due', slot };
  return { kind: 'missed', slot };
}

export function fmtDur(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/* A run's two times, kept apart: when it joined the queue (and how long it waited), and when it really
 * started (and how long it ran, to its end). `queued` is missing for a run made by hand or by an older backend. */
export function RunTimes({ st, queued, start, end, ranMs, extra }) {
  const t = (d) => (d ? new Date(d).getTime() : NaN);
  const wait = (st === 'QUEUED' ? Date.now() : t(start)) - t(queued);
  const ran = st === 'RUNNING' ? Date.now() - t(start) : ranMs;
  const line = 'block text-[10px] text-gray-400 mt-0.5';
  return (
    <>
      {queued && (
        <span className={line} title={`Joined the queue ${fmt(queued)}`}>queued {whenLabel(queued)}
          {wait >= 0 && <span className="text-amber-700"> · {st === 'QUEUED' ? 'waiting' : 'waited'} {fmtDur(wait)}</span>}</span>
      )}
      <span className={line} title={start && st !== 'QUEUED' ? `Started running ${fmt(start)}` : undefined}>
        {st === 'QUEUED' || !start ? 'not started yet' : (
          <>started {whenLabel(start)}
            {ran != null && ran >= 0 && <span className="text-gray-500"> · {st === 'RUNNING' ? 'running' : 'ran'} {fmtDur(ran)}</span>}{extra}</>
        )}</span>
      {end && start && !isBusy(st) && <span className={line} title={`Ended ${fmt(end)}`}>ended {whenLabel(end)}</span>}
    </>
  );
}

// DB datetime -> the 'YYYY-MM-DDTHH:mm' value a datetime-local input expects (local wall clock).
export function toLocalInput(dt) {
  if (!dt) return '';
  const d = new Date(dt);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || lo));
export const hm = (t) => (t || '09:00').split(':').map(x => parseInt(x, 10) || 0);   // [h, m]

// Compile builder state → { cronExpr, startAt, endAt, runOnce, timeoutMin }.
// (Task-Scheduler-style: One time / interval / recurring + validity window + timeout.)
export function buildTrigger(f) {
  const timeoutMin = f.timeoutMin ? clamp(f.timeoutMin, 1, 100000) : null;
  let startAt = f.startDate || null;
  let endAt   = f.endDate || null;
  let runOnce = false;
  let cronExpr = '';

  if (f.freq === 'once') {
    runOnce = true;
    const d = f.onceAt ? new Date(f.onceAt) : null;
    if (d && !isNaN(d)) {
      cronExpr = `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`;
      startAt = f.onceAt;
      endAt = new Date(d.getTime() + 60000).toISOString();  // caps preview to one occurrence
    }
  } else if (f.freq === 'minutes') {
    cronExpr = `*/${clamp(f.everyN, 1, 59)} * * * *`;
  } else if (f.freq === 'hourly') {
    const n = clamp(f.everyN, 1, 23), mi = clamp(f.minute, 0, 59);
    cronExpr = n === 1 ? `${mi} * * * *` : `${mi} */${n} * * *`;
  } else if (f.freq === 'daily') {
    const [h, m] = hm(f.time); cronExpr = `${m} ${h} * * *`;
  } else if (f.freq === 'weekly') {
    const [h, m] = hm(f.time);
    cronExpr = `${m} ${h} * * ${(f.days?.length ? [...f.days].sort((a, b) => a - b) : [1]).join(',')}`;
  } else if (f.freq === 'monthly') {
    const [h, m] = hm(f.time); cronExpr = `${m} ${h} ${clamp(f.dom, 1, 31)} * *`;
  } else if (f.freq === 'advanced') {
    cronExpr = (f.rawCron || '').trim();
  }
  return { cronExpr, startAt, endAt, runOnce, timeoutMin };
}

// Best-effort human summary of a cron expression (falls back to raw).
export function describeCron(expr, runOnce) {
  if (!expr) return '—';
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, ho, dom, , dow] = p;
  const at = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (runOnce) return `Once at ${at(ho, mi)}`;
  const everyMin = /^\*\/(\d+)$/.exec(mi);
  if (everyMin && ho === '*' && dom === '*' && dow === '*') return `Every ${everyMin[1]} min`;
  const everyHr = /^\*\/(\d+)$/.exec(ho);
  if (everyHr && dom === '*' && dow === '*') return `Every ${everyHr[1]} h at :${String(mi).padStart(2, '0')}`;
  if (ho === '*' && dom === '*' && dow === '*') return mi === '*' ? 'Every minute' : `Hourly at :${String(mi).padStart(2, '0')}`;
  if (dom === '*' && dow === '*' && /^\d+$/.test(ho)) return `Daily at ${at(ho, mi)}`;
  if (dom === '*' && dow !== '*' && /^\d+$/.test(ho)) {
    const days = dow.split(',').map(d => DOW[+d] ?? d).join(', ');
    return `Weekly (${days}) at ${at(ho, mi)}`;
  }
  if (dow === '*' && /^\d+$/.test(dom) && /^\d+$/.test(ho)) return `Monthly on day ${dom} at ${at(ho, mi)}`;
  return expr;
}

// Inverse of buildTrigger for the common shapes → pre-fills the friendly Frequency/time on edit.
// Anything non-standard falls back to Advanced with the exact cron (lossless).
export function parseCronToForm(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return { freq: 'advanced', rawCron: expr };
  const [mi, ho, dom, mon, dow] = parts;
  const pad = n => String(n).padStart(2, '0');
  const tm = (h, m) => `${pad(+h)}:${pad(+m)}`;
  let m;
  if ((m = /^\*\/(\d+)$/.exec(mi)) && ho === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'minutes', everyN: +m[1] };
  if (/^\d+$/.test(mi) && (m = /^\*\/(\d+)$/.exec(ho)) && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'hourly', everyN: +m[1], minute: +mi };
  if (/^\d+$/.test(mi) && ho === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'hourly', everyN: 1, minute: +mi };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'daily', time: tm(ho, mi) };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*' && dow !== '*')
    return { freq: 'weekly', time: tm(ho, mi), days: dow.split(',').map(Number).filter(n => !isNaN(n)) };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && /^\d+$/.test(dom) && mon === '*' && dow === '*')
    return { freq: 'monthly', time: tm(ho, mi), dom: +dom };
  return { freq: 'advanced', rawCron: expr };
}
