import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, Loader2, ArrowRight, TrendingUp, TrendingDown, Hourglass } from 'lucide-react';
import { getHomeOps } from '../../services/api';
import Ring, { TOK } from './Ring';
import { FOCUS } from './CollectionCard';

/* HOME › OPERATIONS TODAY (14-Dec-2026) — the Dump Scheduler for the whole company, today (IST):
 * every enabled MIS job due today counted by what happened (done / failed / running / missed /
 * still to come), queued apart from running (30-Dec-2026: times count from the real start), the failures with their error, what is running now and what runs next.
 * Run time: each job's run today against its usual time (median of its DONE runs, last 14 days):
 * "slower" = 1.5x or more AND 5+ min over; "faster" = half or less AND 5+ min under (a dump that
 * suddenly takes seconds usually wrote far less data - worth a look). Running jobs past their usual
 * time count as slower too. Run time excludes the wait for a free slot ("waited 8m · ran 1m"):
 * a batch started together queues, which is shown on its own under Queued, not as slowness.
 * Data: GET /home/ops (ml-engine/app/api/home.py, cached 60 s). Re-read every 2 minutes. */

const time = iso => (iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '–');

const COUNTS = [
  ['done', 'Done', TOK.good],
  ['running', 'Running', TOK.run],
  ['queued', 'Queued', '#F59E0B'],
  ['failed', 'Failed', TOK.bad],
  ['missed', 'Missed', TOK.warn],
  ['upcoming', 'Still to run', TOK.idle],
];

const mins = ms => {
  if (ms == null) return '–';
  const m = ms / 60000;
  return m < 1 ? `${Math.round(ms / 1000)}s` : m < 60 ? `${m.toFixed(m < 10 ? 1 : 0)}m` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`;
};
const ratio = (a, b) => (b ? `${(a / b).toFixed(a / b >= 10 ? 0 : 1)}×` : '');

/** One job's run time against its usual: a bar for today, a tick for the usual. */
function TimeRow({ r, max, wait = false }) {
  const today = wait ? r.waitMs : (r.durMs ?? r.elapsedMs);
  const tone = wait ? 'bg-content-muted/60' : r.pace === 'slow' ? 'bg-danger' : r.pace === 'fast' ? 'bg-warning' : 'bg-brand/60';
  return (
    <li className="py-[3px]" title={wait ? `${r.name}: waited ${mins(r.waitMs)} for a free slot, then ran ${mins(r.durMs)} (usual ${mins(r.usualMs)})`
      : `${r.name}: ran ${mins(today)} today${r.elapsedMs != null ? ' so far' : ''} · usual ${mins(r.usualMs)}${r.usualMs ? ` (${ratio(today, r.usualMs)})` : ''}${r.waitMs ? ` · also waited ${mins(r.waitMs)} in the queue` : ''}`}>
      <div className="flex items-baseline gap-2 text-[12.5px]">
        <span className="min-w-0 flex-1 truncate text-content">{r.name}</span>
        <span className="shrink-0 tabular-nums font-semibold text-content">{mins(today)}</span>
        <span className="w-[86px] shrink-0 text-right tabular-nums text-[11px] text-content-muted">
          {wait ? <>then ran {mins(r.durMs)}</> : r.usualMs ? <>usual {mins(r.usualMs)}</> : 'new job'}
        </span>
      </div>
      <div className="relative mt-0.5 h-1.5 rounded-full bg-line/60">
        <span className={`absolute left-0 top-0 h-full rounded-full ${tone}`} style={{ width: `${Math.max(2, Math.min(100, (today / max) * 100))}%` }} />
        {r.usualMs && !wait ? <span className="absolute top-[-2px] h-[10px] w-[2px] bg-content" style={{ left: `${Math.min(100, (r.usualMs / max) * 100)}%` }} aria-hidden="true" /> : null}
      </div>
    </li>
  );
}

function RunTime({ rt, running, bare = false }) {
  const [tab, setTab] = useState('slow');
  const slowRun = (running || []).filter(r => r.pace === 'slow');
  const lists = {
    slow: [...slowRun, ...(rt.slow || [])],
    fast: rt.fast || [],
    longest: rt.longest || [],
    queued: rt.queued || [],
  };
  const rows = lists[tab];
  const wait = tab === 'queued';
  const max = Math.max(1, ...rows.map(r => (wait ? r.waitMs : Math.max(r.durMs ?? r.elapsedMs ?? 0, r.usualMs || 0))));
  const TABS = [['slow', `Slower ${lists.slow.length}`, TrendingUp], ['fast', `Faster ${lists.fast.length}`, TrendingDown],
    ['queued', `Queued ${rt.queuedCount ?? lists.queued.length}`, Hourglass], ['longest', 'Longest', null]];
  return (
    <div className={bare ? '' : 'rounded-md border border-line p-2'}>
      {!bare && <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-content-muted">Run time vs usual</p>}
      <div className="mb-1 mt-1 flex flex-wrap items-center gap-1">
        {TABS.map(([k, label, Icon]) => (
          <button key={k} type="button" onClick={() => setTab(k)} aria-pressed={tab === k}
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] ${tab === k ? 'bg-raised font-semibold text-content' : 'text-content-muted hover:text-content'} ${FOCUS}`}>
            {Icon && <Icon size={11} aria-hidden="true" className={k === 'slow' && lists.slow.length ? 'text-danger' : k === 'fast' && lists.fast.length ? 'text-warning' : ''} />}{label}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="py-1 text-[12px] text-content-muted">
          {tab === 'slow' ? 'No job ran much slower than usual today.' : tab === 'fast' ? 'No job ran much faster than usual today.'
            : wait ? 'No job waited 5 minutes or more for a free slot today.' : 'No finished runs yet today.'}
        </p>
      ) : <ul>{rows.map(r => <TimeRow key={`${r.id}-${r.at}`} r={r} max={max} wait={wait} />)}</ul>}
      <p className="mt-1 text-[10.5px] text-content-muted">
        {tab === 'fast' ? 'Much faster often means much less data — open the file before trusting it. ' : ''}
        {wait ? 'Waiting for a free slot: jobs started together queue behind each other. Spread their start times to cut it. ' : ''}
        Usual = median of the last {rt.rule?.historyRuns ?? 7} good runs · flagged at {rt.rule?.slow ?? 1.5}× / {rt.rule?.fast ?? 0.5}× and {rt.rule?.minGapMin ?? 5}+ min · {mins(rt.totalMs)} of run time today
      </p>
    </div>
  );
}

function List({ title, tone, rows, render }) {
  if (!rows?.length) return null;
  return (
    <div>
      <p className={`mb-0.5 text-[10.5px] font-semibold uppercase tracking-[0.14em] ${tone}`}>{title}</p>
      <ul className="flex flex-col">
        {rows.map(r => (
          <li key={`${r.id}-${r.at || ''}`} className="flex items-baseline gap-2 py-[2px] text-[12.5px]">{render(r)}</li>
        ))}
      </ul>
    </div>
  );
}

/** Today's Dump Scheduler, read once for both Home panels (Operations + Run time), every 2 min. */
export function useHomeOps() {
  const [d, setD] = useState(null);
  const [state, setState] = useState('loading');
  useEffect(() => {
    let live = true;
    const load = () => getHomeOps()
      .then(r => { if (live) { setD(r.data); setState(r.data?.unavailable ? 'error' : 'ok'); } })
      .catch(() => { if (live) setState('error'); });
    load();
    const t = setInterval(load, 2 * 60 * 1000);
    return () => { live = false; clearInterval(t); };
  }, []);
  return { d, state };
}

/** Run time vs usual as its own Home panel (left column, under Data health). */
export function RunTimePanel({ ops }) {
  const { d, state } = ops;
  return (
    <section aria-labelledby="hm-runtime" className="hm-panel flex min-w-0 flex-col gap-2 p-3">
      <div className="flex items-center gap-2">
        <h2 id="hm-runtime" className="hud-title flex items-center gap-2 text-[0.75rem] tracking-[0.22em]">
          <Hourglass size={13} aria-hidden="true" className="text-neon-cyan" />Run time vs usual
        </h2>
        <span className="text-xs text-content-muted">today's Dump Scheduler runs against each job's usual time</span>
      </div>
      {state === 'loading' && <p className="text-xs text-content-muted">Reading today's runs…</p>}
      {state === 'error' && <p className="text-xs text-content-muted">Run times are unavailable right now.</p>}
      {state === 'ok' && d.runtime && <RunTime rt={d.runtime} running={d.running} bare />}
    </section>
  );
}

const RUNNING_ROWS = 5;

export default function OpsToday({ ops }) {
  const { d, state } = ops;
  const t = d?.tally || {};
  const bad = (t.failed || 0) + (t.missed || 0);
  return (
    <section aria-labelledby="hm-ops" className="hm-panel flex min-w-0 flex-col gap-3 p-3">
      <div className="flex items-center gap-2">
        <h2 id="hm-ops" className="hud-title flex items-center gap-2 text-[0.75rem] tracking-[0.22em]">
          <CalendarClock size={13} aria-hidden="true" className="text-neon-cyan" />Operations today
        </h2>
        {state === 'ok' && <span className={`hm-led ${bad ? 'is-red' : t.running || t.queued ? 'is-amber' : 'is-green'}`} aria-hidden="true" />}
        <Link to="/sf-dump-scheduler" className={`ml-auto inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline ${FOCUS}`}>
          Dump Scheduler <ArrowRight size={12} aria-hidden="true" />
        </Link>
      </div>

      {state === 'loading' && <p className="flex items-center gap-2 text-xs text-content-muted"><Loader2 size={13} className="animate-spin" aria-hidden="true" />Reading today's jobs…</p>}
      {state === 'error' && <p className="text-xs text-content-muted">Today's job status is unavailable right now.</p>}

      {state === 'ok' && (
        <>
          <div className="flex items-center gap-4 rounded-lg border border-line bg-gradient-to-br from-brand/[0.06] to-transparent px-3 py-3">
            <Ring size={104} stroke={11} label={`${t.done || 0} of ${d.jobs} jobs done today`}
                  segments={COUNTS.map(([k, label, color]) => ({ key: k, value: t[k] || 0, color, label }))}>
              <span className="hm-num hm-big text-content">{t.done || 0}</span>
              <span className="mt-0.5 text-[10px] text-content-muted">done today</span>
            </Ring>
            <ul className="min-w-0 flex-1 text-[12px] leading-[22px]">
              {COUNTS.map(([k, label, color]) => (
                <li key={k} className="flex items-center gap-2">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: color }} aria-hidden="true" />
                  <span className="text-content-secondary">{label}</span>
                  <b className={`ml-auto tabular-nums ${(k === 'failed' || k === 'missed') && t[k] ? 'text-danger' : 'text-content'}`}>{t[k] || 0}</b>
                </li>
              ))}
            </ul>
          </div>
          <p className="text-[11px] text-content-muted">
            {d.jobs} scheduled jobs{t.paused ? ` · ${t.paused} paused` : ''}{t.skipped ? ` · ${t.skipped} skipped` : ''} · updated {time(d.checkedAt)}
          </p>
          {!bad && !t.running && !t.queued && t.done > 0 && (
            <p className="text-[12.5px] text-success">Every job due so far today has run.</p>
          )}
          <List title="Failed" tone="text-danger" rows={d.failed} render={r => (<>
            <span className="w-11 shrink-0 tabular-nums text-content-muted">{time(r.at)}</span>
            <span className="min-w-0 flex-1"><span className="font-medium text-content">{r.name}</span>
              {r.error && <span className="block truncate text-[11px] text-content-secondary" title={r.error}>{r.error}</span>}</span>
          </>)} />
          <List title="Missed (due, never started)" tone="text-danger" rows={d.missed} render={r => (
            <span className="font-medium text-content">{r.name}</span>
          )} />
          <List title={`Running now${d.running.length > RUNNING_ROWS ? ` · ${d.running.length}` : ''}`} tone="text-[#2563EB]" rows={d.running.slice(0, RUNNING_ROWS)} render={r => (<>
            <span className="w-11 shrink-0 tabular-nums text-content-muted">{time(r.at)}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-content"
                  title={r.queuedAt ? `Queued ${time(r.queuedAt)}, waited ${mins(r.waitMs)}, started ${time(r.at)}` : undefined}>{r.name}</span>
            <span className={`shrink-0 tabular-nums text-[11px] ${r.pace === 'slow' ? 'font-semibold text-danger' : 'text-content-muted'}`}>
              {mins(r.elapsedMs)}{r.usualMs ? ` / usual ${mins(r.usualMs)}` : ''}
            </span>
          </>)} />
          <List title={`Queued · ${(d.waiting || []).length} waiting for a free slot`} tone="text-warning" rows={(d.waiting || []).slice(0, RUNNING_ROWS)} render={r => (<>
            <span className="w-11 shrink-0 tabular-nums text-content-muted">{time(r.at)}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-content">{r.name}</span>
            <span className="shrink-0 tabular-nums text-[11px] text-content-muted">waiting {mins(r.waitMs)}{r.usualMs ? ` · usually runs ${mins(r.usualMs)}` : ''}</span>
          </>)} />
          {d.upcoming?.length > 0 && (
            <div>
              <p className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-content-muted">Next up</p>
              <ol className="relative ml-[5px] border-l border-line">
                {d.upcoming.map(r => (
                  <li key={`${r.id}-${r.at}`} className="relative flex items-baseline gap-2 py-[3px] pl-3 text-[12.5px]">
                    <span className="absolute -left-[4.5px] top-[9px] h-2 w-2 rounded-full border-2 border-card bg-brand" aria-hidden="true" />
                    <span className="w-10 shrink-0 tabular-nums font-semibold text-content">{time(r.at)}</span>
                    <span className="min-w-0 flex-1 truncate text-content-secondary">{r.name}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
    </section>
  );
}
