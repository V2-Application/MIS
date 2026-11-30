import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Minus, Store, Trophy } from 'lucide-react';
import HudCard from '../../hud/HudCard';
import Tabs from '../../hud/Tabs';
import Badge, { RankBadge } from '../../hud/Badge';
import Skeleton from '../../hud/Skeleton';
import EmptyState from '../../hud/EmptyState';
import ErrorState from '../../hud/ErrorState';
import { getCcRows } from '../../../services/commandCenterApi';
import { count, inr, signedPct } from '../../../lib/commandCenterFormat';

/* Command Center - Top / Bottom stores leaderboard (Phase 4, UI only).

   Props: { asOf, win, cmp, cohort, filters, onPickStore(row) }
   Reads GET /ceo/rows?level=STORE inside the page's filters and ranks the returned rows - Top or
   Bottom 10 by the API's `growth` or `saleV`. The bar is each row's value relative to the largest
   in the list (presentation only; no new business number is derived). */

const VIEWS = [
  { id: 'top', label: 'Top' },
  { id: 'bottom', label: 'Bottom' },
];
const SORTS = [
  { id: 'growth', label: 'Growth' },
  { id: 'saleV', label: 'Sale' },
];
const N = 10;

const has = (v) => v !== null && v !== undefined && !Number.isNaN(Number(v));
function errStatus(e) { return e?.response?.status; }
function errText(e) {
  const d = e?.response?.data;
  return (d && (d.error || d.detail || d.message)) || e?.message || '';
}

function GrowthChip({ g }) {
  if (!has(g)) return <Badge size="sm" tone="neutral">n/a</Badge>;
  const flat = Math.abs(g) < 0.005;
  const Arrow = flat ? Minus : g > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <Badge size="sm" tone={flat ? 'neutral' : g > 0 ? 'success' : 'danger'} className="hud-num">
      <Arrow size={11} aria-hidden="true" />{signedPct(g)}
    </Badge>
  );
}

function BottomRank({ n }) {
  return (
    <span role="img" aria-label={`Bottom rank ${n}`}
      className="inline-flex h-[22px] min-w-[22px] items-center justify-center rounded-full border border-danger/40 bg-card px-1 font-hud text-[11px] font-semibold text-danger hud-num">
      {n}
    </span>
  );
}

function MissionLeaderboard({ asOf, win, cmp, cohort, filters, onPickStore }) {
  const [view, setView] = useState('top');
  const [sortBy, setSortBy] = useState('growth');
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [nonce, setNonce] = useState(0);
  const fKey = JSON.stringify(filters || {});

  useEffect(() => {
    let live = true;
    setState((s) => ({ loading: true, data: s.data, error: null }));
    getCcRows({ asof: asOf, level: 'STORE', win, cmp, cohort, ...JSON.parse(fKey) })
      .then((d) => { if (live) setState({ loading: false, data: d, error: null }); })
      .catch((e) => { if (live) setState({ loading: false, data: null, error: e }); });
    return () => { live = false; };
  }, [asOf, win, cmp, cohort, fKey, nonce]);

  const list = useMemo(() => {
    const rows = (state.data?.rows || []).filter((r) => has(r[sortBy]));
    const dir = view === 'top' ? -1 : 1;
    rows.sort((a, b) => (Number(a[sortBy]) - Number(b[sortBy])) * dir);
    return rows.slice(0, N);
  }, [state.data, view, sortBy]);
  const maxAbs = Math.max(1e-9, ...list.map((r) => Math.abs(Number(r[sortBy]))));
  const total = state.data?.rows?.length || 0;
  const sortLabel = SORTS.find((s) => s.id === sortBy)?.label;

  let body;
  if (state.loading && !state.data) {
    body = (
      <div role="status" aria-busy="true" className="space-y-1.5">
        <span className="sr-only">Loading leaderboard…</span>
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex items-center gap-2.5 px-2 py-1.5">
            <Skeleton w={22} h={22} rounded="sm" />
            <div className="flex-1 space-y-1"><Skeleton w={`${55 + ((i * 13) % 30)}%`} h={10} /><Skeleton h={3} /></div>
            <Skeleton w={52} h={18} rounded="sm" />
          </div>
        ))}
      </div>
    );
  } else if (state.error) {
    body = errStatus(state.error) === 400 ? (
      <EmptyState compact icon={Store} title="Not available at this scope"
        message={errText(state.error) || 'Store rows cannot be listed inside the current filter.'} />
    ) : (
      <ErrorState compact title="Leaderboard unavailable" message="The store rows could not be loaded."
        error={errText(state.error)} onRetry={() => setNonce((n) => n + 1)} />
    );
  } else if (!list.length) {
    body = <EmptyState compact title="No stores to rank" message={`No store has a ${sortLabel.toLowerCase()} value for this selection.`} />;
  } else {
    body = (
      <ol className={`space-y-0.5 ${state.loading ? 'opacity-60' : ''}`} aria-busy={state.loading || undefined}
        aria-label={`${view === 'top' ? 'Top' : 'Bottom'} ${list.length} stores by ${sortLabel.toLowerCase()}`}>
        {list.map((r, i) => {
          const v = Number(r[sortBy]);
          const w = `${Math.max(2, (Math.abs(v) / maxAbs) * 100)}%`;
          const neg = v < 0;
          const barCls = view === 'bottom' || neg ? 'bg-brand/70' : i < 3 ? 'bg-neon-cyan' : 'bg-content/35';
          return (
            <li key={r.key}>
              <button
                type="button"
                onClick={() => onPickStore?.(r)}
                aria-label={`${view === 'top' ? 'Rank' : 'Bottom rank'} ${i + 1}: ${r.label}, net sale ${inr(r.saleV)}, growth ${has(r.growth) ? signedPct(r.growth) : 'not available'}. Open store.`}
                className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-lg px-2 py-1.5 text-left transition-colors duration-fast hover:bg-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50"
              >
                <span className="row-span-2 flex w-7 justify-center">
                  {view === 'top' ? <RankBadge rank={i + 1} size="sm" /> : <BottomRank n={i + 1} />}
                </span>
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-[12.5px] font-semibold text-content" title={r.label}>{r.label}</span>
                  <span className="ml-auto shrink-0 text-[11.5px] text-content-secondary hud-num">{inr(r.saleV)}</span>
                </span>
                <span className="row-span-2 self-center"><GrowthChip g={r.growth} /></span>
                <span aria-hidden="true" className="mt-1 block h-[2px] overflow-hidden rounded-full bg-line/70">
                  <span className={`block h-full rounded-full ${barCls}`} style={{ width: w }} />
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    );
  }

  return (
    <HudCard
      title="Top / Bottom stores"
      subtitle={state.data?.cmpLabel ? `By ${sortLabel.toLowerCase()} · ${state.data.cmpLabel} · ${count(total)} stores` : 'Stores ranked'}
      icon={Trophy}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <Tabs variant="pill" label="Leaderboard end" tabs={VIEWS} value={view} onChange={setView} />
        <div className="inline-flex rounded-full border border-line bg-subtle p-0.5" role="group" aria-label="Rank by">
          {SORTS.map((s) => (
            <button key={s.id} type="button" aria-pressed={sortBy === s.id} onClick={() => setSortBy(s.id)}
              className={`rounded-full px-2.5 py-1 font-hud text-[11.5px] font-medium uppercase tracking-[0.12em] transition-colors duration-fast focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 ${sortBy === s.id
                ? 'bg-card text-content shadow-glow-1' : 'text-content-muted hover:text-content-body'}`}>
              {s.label}
            </button>
          ))}
        </div>
      </div>
      {body}
    </HudCard>
  );
}

export default MissionLeaderboard;
