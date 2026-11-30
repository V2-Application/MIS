import React from 'react';
import { Layers } from 'lucide-react';
import { count, inr, pct, signed, signedPct } from '../../lib/commandCenterFormat';

/* KPI strip for a scope below what the category snapshot carries - a style, a variant, an attribute
   slice, or a store x sub-division / category. Same numbers the breakdown below totals to, plus the
   article-level retail measures (sell-through, rate of sale, breadth, age). Plan is set at category,
   so it is never shown here. */

const GOOD = 'text-[#006300] dark:text-[#0ca30c]';
const BAD = 'text-[#b42318] dark:text-[#f2795f]';

function Cell({ label, value, sub, tone }) {
  return (
    <div className="min-w-0 rounded-lg bg-slate-50 px-3 py-2 dark:bg-slate-800">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
      <div className="truncate text-[18px] font-semibold text-slate-900 dark:text-white">{value}</div>
      {sub && <div className={`truncate text-[11.5px] ${tone || 'text-slate-500 dark:text-slate-400'}`}>{sub}</div>}
    </div>
  );
}

function CcDeepStrip({ data, loading, scopeLabel }) {
  const t = data?.total;
  if (loading && !t) return <div className="h-[104px] animate-pulse rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900" />;
  if (!t) return null;
  const g = t.isNew ? 'New - no sale last year' : t.growth === null ? '—' : `${signedPct(t.growth)} ${data.cmpLabel}`;
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm dark:border-slate-700 dark:bg-slate-900" aria-label="Article-level KPIs">
      <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
        <Layers size={13} aria-hidden="true" /> {scopeLabel} · {data.win} · article-level view
        {data.note && <span className="normal-case tracking-normal text-amber-700 dark:text-amber-300">· {data.note}</span>}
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
