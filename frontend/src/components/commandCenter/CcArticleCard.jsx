import React from 'react';
import { Shirt } from 'lucide-react';
import { count, inr, inrSmall, pct, prettyDate, signedPct } from '../../lib/commandCenterFormat';

/* Article Card: who the variant is (product master), how it sells and sits in stock, the best and the
   weakest stores, stock with no sale, and its style's colour and size curves - each store drillable. */

function Fact({ k, v }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{k}</div>
      <div className="truncate text-[13px] font-medium text-slate-800 dark:text-slate-100" title={String(v ?? '')}>{v ?? '—'}</div>
    </div>
  );
}

function StoreList({ title, rows, onDrill, show }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{title}</div>
      {!rows?.length ? <div className="text-[12px] text-slate-400">None</div> : rows.map((r) => (
        <button key={r.key} type="button" onClick={() => onDrill(r.drill)}
                className="flex w-full items-baseline justify-between gap-2 rounded px-1 py-0.5 text-left text-[12.5px] hover:bg-slate-50 dark:hover:bg-slate-800">
          <span className="truncate text-blue-700 dark:text-blue-300" title={r.label}>{r.label}</span>
          <span className="shrink-0 tabular-nums text-slate-700 dark:text-slate-200">{show(r)}</span>
        </button>
      ))}
    </div>
  );
}

function Curve({ title, rows }) {
  const max = Math.max(1, ...(rows || []).map((r) => r.saleQ || 0));
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{title}</div>
      {(rows || []).slice(0, 12).map((r) => (
        <div key={r.key} className="grid grid-cols-[minmax(0,6rem)_1fr_auto] items-center gap-2 py-0.5 text-[12px]">
          <span className="truncate text-slate-700 dark:text-slate-200" title={r.label}>{r.label}</span>
          <span className="h-2.5 rounded bg-slate-100 dark:bg-slate-800"><span className="block h-2.5 rounded bg-blue-600" style={{ width: `${((r.saleQ || 0) / max) * 100}%` }} /></span>
          <span className="tabular-nums text-slate-600 dark:text-slate-300">{count(r.saleQ)} · ST {pct(r.sellThru, 0)}</span>
        </div>
      ))}
    </div>
  );
}

function CcArticleCard({ data, loading, onDrill }) {
  if (loading && !data) return <div className="h-[160px] animate-pulse rounded-xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900" />;
  if (!data) return null;
  const a = data.article;
  const t = data.total || {};
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900" aria-label="Article card">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-blue-600/10 text-blue-700 dark:text-blue-300"><Shirt size={20} /></div>
        <div className="min-w-0">
          <div className="text-[17px] font-semibold text-slate-900 dark:text-white">{a.description || 'No description in the product master'} <span className="text-[13px] font-normal text-slate-500">({a.number})</span></div>
          <div className="text-[12px] text-slate-500">Style {a.genDescription || '—'} ({a.genArticle}) · {a.color} · {a.size}</div>
        </div>
        <div className="ml-auto text-right">
          <div className="text-[20px] font-semibold text-slate-900 dark:text-white">{inr(t.saleV)}</div>
          <div className="text-[12px] text-slate-500">{count(t.saleQ)} units · {t.isNew ? 'new this year' : `${signedPct(t.growth)} ${data.cmpLabel}`}</div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
        <Fact k="MRP" v={a.mrp ? inrSmall(a.mrp) : null} />
        <Fact k="Vendor" v={a.vendor} />
        <Fact k="Fabric · fit" v={`${a.fabric || '—'} · ${a.fit || '—'}`} />
        <Fact k="Season" v={a.season} />
        <Fact k="Created" v={a.created ? prettyDate(a.created) : null} />
        <Fact k="Sell-through" v={pct(t.sellThru)} />
        <Fact k="Rate of sale" v={t.ros === null || t.ros === undefined ? '—' : `${t.ros.toFixed(2)} / store / day`} />
        <Fact k="Stock · cover" v={`${count(t.stkQ)} pcs · ${t.cover === null || t.cover === undefined ? '—' : `${count(t.cover)} d`}`} />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-4">
        <StoreList title="Best stores" rows={data.bestStores} onDrill={onDrill} show={(r) => `${count(r.saleQ)} u · ${inr(r.saleV)}`} />
        <StoreList title="Weakest sell-through (has stock)" rows={data.worstStores} onDrill={onDrill} show={(r) => `ST ${pct(r.sellThru, 0)} · ${count(r.stkQ)} pcs`} />
        <Curve title="Style by colour (units)" rows={data.styleByColor} />
        <Curve title="Style by size (units)" rows={data.styleBySize} />
      </div>
      {!!data.stockNoSale?.length && (
        <div className="mt-3 text-[12px] text-amber-800 dark:text-amber-300">
          Stock but no sale in this period at {data.stockNoSale.length}{data.stockNoSale.length === 20 ? '+' : ''} store(s):{' '}
          {data.stockNoSale.slice(0, 8).map((r) => r.label).join(', ')}{data.stockNoSale.length > 8 ? ' …' : ''}
        </div>
      )}
    </section>
  );
}

export default CcArticleCard;
