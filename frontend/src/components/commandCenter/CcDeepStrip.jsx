import React from 'react';
import { Layers } from 'lucide-react';
import { count, inr, pct, signed, signedPct } from '../../lib/commandCenterFormat';
import Skeleton from '../hud/Skeleton';

/* KPI strip for a scope below what the category snapshot carries - a style, a variant, an attribute
   slice, or a store x sub-division / category. Same numbers the breakdown below totals to, plus the
   article-level retail measures (sell-through, rate of sale, breadth, age). Plan is set at category,
   so it is never shown here. */

const GOOD = 'text-success';
const BAD = 'text-danger';

function Cell({ label, value, sub, tone }) {
  return (
    <div className="min-w-0 rounded-md border border-line/80 bg-subtle/60 px-3 py-2">
      <div className="hud-label truncate !text-[10.5px]">{label}</div>
      <div className="hud-num truncate font-hud text-[19px] font-semibold text-content">{value}</div>
      {sub && <div className={`hud-num truncate text-[11.5px] ${tone || 'text-content-muted'}`}>{sub}</div>}
    </div>
  );
}

function CcDeepStrip({ data, loading, scopeLabel }) {
  const t = data?.total;
  if (loading && !t) {
    return (
      <div role="status" aria-busy="true" className="hud-panel grid grid-cols-2 gap-2 p-3 sm:grid-cols-4">
        <span className="sr-only">Loading…</span>
        {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} h={48} rounded="md" />)}
      </div>
    );
  }
  if (!t) return null;
  const g = t.isNew ? 'New - no sale last year' : t.growth === null ? '—' : `${signedPct(t.growth)} ${data.cmpLabel}`;
  return (
    <section className="hud-panel p-3" aria-label="Article-level KPIs">
      <div className="mb-2 flex flex-wrap items-center gap-1.5 font-hud text-[11.5px] font-semibold uppercase tracking-[0.1em] text-content-secondary">
        <Layers size={13} className="text-gold-ink" aria-hidden="true" /> {scopeLabel} · {data.win} · article-level view
        {data.note && <span className="font-sans font-normal normal-case tracking-normal text-warning">· {data.note}</span>}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Cell label="Net sale" value={inr(t.saleV)} sub={g} tone={t.growth === null ? undefined : t.growth >= 0 ? GOOD : BAD} />
        <Cell label="Units sold" value={count(t.saleQ)} sub={t.lflGrowth === null ? undefined : `LFL ${signedPct(t.lflGrowth)}`}
              tone={t.lflGrowth === null ? undefined : t.lflGrowth >= 0 ? GOOD : BAD} />
        <Cell label="GM %" value={pct(t.gmPct)} sub={t.gmBps === null ? undefined : signed(t.gmBps, ' bps')} tone={t.gmBps >= 0 ? GOOD : BAD} />
        <Cell label="Discount %" value={pct(t.discPct)} sub={t.discBps === null ? undefined : signed(t.discBps, ' bps')} tone={t.discBps <= 0 ? GOOD : BAD} />
        <Cell label="Sell-through" value={pct(t.sellThru)} sub="sold ÷ (sold + stock)" />
        <Cell label="Rate of sale" value={t.ros === null ? '—' : `${t.ros.toFixed(2)}`} sub="units / store / day" />
        <Cell label="Store stock" value={inr(t.stkV)} sub={t.cover === null ? `${count(t.stkQ)} pcs` : `${count(t.cover)} days cover`} />
        <Cell label="Breadth" value={`${count(t.storesSelling)} / ${count(t.storesStocked)}`}
              sub={`stores selling / stocked${t.ageDays !== null ? ` · ${count(t.ageDays)} d since first GRC` : ''}`} />
      </div>
    </section>
  );
}

export default CcDeepStrip;
