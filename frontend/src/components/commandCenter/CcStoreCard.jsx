import React from 'react';
import { Store, Trophy } from 'lucide-react';
import { inr, inrSmall, pct, signedPct, count, prettyDate } from '../../lib/commandCenterFormat';

/* Store Card: who the store is (store master) and where it ranks among its region's stores. */

function Fact({ k, v }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{k}</div>
      <div className="truncate text-[13px] font-medium text-slate-800 dark:text-slate-100" title={String(v ?? '')}>{v ?? '—'}</div>
    </div>
  );
}

function Rank({ label, r, value }) {
  if (!r || !r.rank) return null;
  const top = r.rank <= Math.ceil(r.of / 4);
  const bottom = r.rank > r.of - Math.ceil(r.of / 4);
  return (
    <div className="rounded-lg bg-slate-50 dark:bg-slate-800 px-3 py-2">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
      <div className="flex items-baseline gap-1.5">
        <span className="text-[17px] font-semibold text-slate-900 dark:text-white">#{r.rank}</span>
        <span className="text-[12px] text-slate-500">of {r.of}</span>
        {(top || bottom) && (
          <span className={`ml-auto rounded px-1.5 text-[10.5px] font-semibold ${top
            ? 'bg-[#0ca30c]/10 text-[#006300] dark:text-[#0ca30c]' : 'bg-[#d03b3b]/10 text-[#b42318] dark:text-[#f2795f]'}`}>
            {top ? 'Top quarter' : 'Bottom quarter'}
          </span>
        )}
      </div>
      <div className="text-[12px] text-slate-600 dark:text-slate-300">{value}</div>
    </div>
  );
}

function CcStoreCard({ data }) {
  if (!data) return <div className="h-[132px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 animate-pulse" />;
  const s = data.store;
  const m = data.metrics || {};
  const region = String(data.region || '').split('|').reverse().join(' · ');
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-blue-600/10 text-blue-700 dark:text-blue-300"><Store size={20} /></div>
        <div className="min-w-0">
          <div className="text-[17px] font-semibold text-slate-900 dark:text-white">{s.name} <span className="text-[13px] font-normal text-slate-500">({s.code})</span></div>
          <div className="text-[12px] text-slate-500">{region} · {s.state} · {s.oldNew || '—'} store · {s.status}</div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
        <Fact k="Opened" v={s.opened ? `${prettyDate(s.opened)} (${count(s.ageMonths)} mo)` : null} />
        <Fact k="Carpet area" v={s.carpetSqft ? `${count(s.carpetSqft)} sq ft` : null} />
        <Fact k="Fixtures" v={count(s.fixtures)} />
        <Fact k="RDC · part" v={`${s.rdc || '—'} · ${s.part || '—'}`} />
        <Fact k="Area · retail zone" v={`${s.area || '—'} · ${s.zoneRetail || '—'}`} />
        <Fact k="Excess-days limit" v={s.excessDays ? `${count(s.excessDays)} days` : null} />
        <Fact k="Stock" v={inr(m.stkV)} />
        <Fact k="Excess stock" v={inr(m.excessV)} />
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-slate-500">
        <Trophy size={13} aria-hidden="true" /> Rank among the {data.ranks?.growth?.of || ''} stores of its region
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Rank label="Growth" r={data.ranks?.growth} value={signedPct(m.growth)} />
        <Rank label="Sale / sq ft / month" r={data.ranks?.psf} value={inrSmall(m.psf)} />
        <Rank label="GM %" r={data.ranks?.gmPct} value={pct(m.gmPct)} />
        <Rank label="Stock cover (lower is better)" r={data.ranks?.cover} value={m.cover === null || m.cover === undefined ? '—' : `${count(m.cover)} days`} />
      </div>
    </div>
  );
}

export default CcStoreCard;
