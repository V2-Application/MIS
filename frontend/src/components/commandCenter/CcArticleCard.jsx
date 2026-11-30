import React from 'react';
import { Shirt } from 'lucide-react';
import { count, inr, inrSmall, pct, prettyDate, signedPct } from '../../lib/commandCenterFormat';
import Skeleton from '../hud/Skeleton';

/* Article Card: who the variant is (product master), how it sells and sits in stock, the best and the
   weakest stores, stock with no sale, and its style's colour and size curves - each store drillable.
   Command HUD skin (Phase 4): a "unit dossier" panel - number + name in the HUD face, stat chips. */

function Fact({ k, v }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-subtle/60 px-2.5 py-1.5 dark:border-line-strong/60">
      <div className="hud-label truncate !text-[10px]">{k}</div>
      <div className="truncate font-hud text-[14px] font-semibold tabular-nums text-content" title={String(v ?? '')}>{v ?? '—'}</div>
    </div>
  );
}

function ListTitle({ children }) {
  return (
    <div className="mb-1 flex items-center gap-1.5 font-hud text-[11.5px] font-semibold uppercase tracking-[0.1em] text-content-secondary">
      <span aria-hidden="true" className="h-3 w-0.5 rounded-full bg-neon-cyan" />{children}
    </div>
  );
}

function StoreList({ title, rows, onDrill, show }) {
  return (
    <div className="min-w-0">
      <ListTitle>{title}</ListTitle>
      {!rows?.length ? <div className="text-[12px] text-content-muted">None</div> : rows.map((r) => (
        <button key={r.key} type="button" onClick={() => onDrill(r.drill)}
                className="flex w-full items-baseline justify-between gap-2 rounded-sm border-b border-line/60 px-1 py-1 text-left text-[12.5px] last:border-b-0 hover:bg-brand/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
          <span className="truncate text-gold-ink" title={r.label}>{r.label}</span>
          <span className="shrink-0 font-hud text-[13px] font-semibold tabular-nums text-content">{show(r)}</span>
        </button>
      ))}
    </div>
  );
}

function Curve({ title, rows }) {
  const max = Math.max(1, ...(rows || []).map((r) => r.saleQ || 0));
  return (
    <div className="min-w-0">
      <ListTitle>{title}</ListTitle>
      {(rows || []).slice(0, 12).map((r) => (
        <div key={r.key} className="grid grid-cols-[minmax(0,6rem)_1fr_auto] items-center gap-2 py-0.5 text-[12px]">
          <span className="truncate text-content-body" title={r.label}>{r.label}</span>
          <span className="h-2 rounded-full bg-brand/10"><span className="block h-2 rounded-full bg-brand" style={{ width: `${((r.saleQ || 0) / max) * 100}%` }} /></span>
          <span className="font-hud text-[12.5px] font-semibold tabular-nums text-content-secondary">{count(r.saleQ)} · ST {pct(r.sellThru, 0)}</span>
        </div>
      ))}
    </div>
  );
}

function CcArticleCard({ data, loading, onDrill }) {
  if (loading && !data) return <Skeleton h={160} rounded="lg" className="border border-line" />;
  if (!data) return null;
  const a = data.article;
  const t = data.total || {};
  return (
    <section className="hud-panel rounded-xl p-4 text-content-body" aria-label="Article card">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-brand-soft text-brand"><Shirt size={20} /></div>
        <div className="min-w-0">
          <div className="font-hud text-[19px] font-semibold leading-tight text-content">
            {a.description || 'No description in the product master'} <span className="ml-0.5 rounded-full border border-neon-cyan/40 bg-neon-cyan/5 px-2 align-middle text-[12px] font-semibold tracking-[0.08em] text-gold-ink">({a.number})</span>
          </div>
          <div className="text-[12px] text-content-muted">Style {a.genDescription || '—'} ({a.genArticle}) · {a.color} · {a.size}</div>
        </div>
        <div className="ml-auto rounded-md border border-line bg-subtle/60 px-3 py-1.5 text-right dark:border-line-strong/60">
          <div className="font-hud text-[22px] font-semibold leading-tight tabular-nums text-content">{inr(t.saleV)}</div>
          <div className="text-[12px] text-content-muted">{count(t.saleQ)} units · {t.isNew ? 'new this year' : `${signedPct(t.growth)} ${data.cmpLabel}`}</div>
        </div>
      </div>
      <hr className="hud-divider my-3" />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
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
        <div className="mt-3 rounded-md border border-warning/35 border-l-[3px] border-l-warning bg-warning/10 px-3 py-2 text-[12px] text-content">
          Stock but no sale in this period at {data.stockNoSale.length}{data.stockNoSale.length === 20 ? '+' : ''} store(s):{' '}
          {data.stockNoSale.slice(0, 8).map((r) => r.label).join(', ')}{data.stockNoSale.length > 8 ? ' …' : ''}
        </div>
      )}
    </section>
  );
}

export default CcArticleCard;
