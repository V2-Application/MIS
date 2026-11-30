import React from 'react';
import { Store, Trophy } from 'lucide-react';
import { inr, inrSmall, pct, signedPct, count, prettyDate } from '../../lib/commandCenterFormat';
import { RankBadge } from '../hud/Badge';
import Skeleton from '../hud/Skeleton';

/* Store Card: who the store is (store master) and where it ranks among its region's stores.
   Command HUD skin (Phase 4): a "unit dossier" panel - code + name in the HUD face, facts as stat
   chips, a medal beside any top-3 rank (the rank itself comes from the data, unchanged). */

function Fact({ k, v }) {
  return (
    <div className="min-w-0 rounded-md border border-line bg-subtle/60 px-2.5 py-1.5 dark:border-line-strong/60">
      <div className="hud-label truncate !text-[10px]">{k}</div>
      <div className="truncate font-hud text-[14px] font-semibold tabular-nums text-content" title={String(v ?? '')}>{v ?? '—'}</div>
    </div>
  );
}

function Rank({ label, r, value }) {
  if (!r || !r.rank) return null;
  const top = r.rank <= Math.ceil(r.of / 4);
  const bottom = r.rank > r.of - Math.ceil(r.of / 4);
  return (
    <div className={`relative overflow-hidden rounded-md border bg-subtle/60 px-3 py-2 ${top ? 'border-success/35' : bottom ? 'border-danger/35' : 'border-line dark:border-line-strong/60'}`}>
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${top ? 'bg-success' : bottom ? 'bg-danger' : 'bg-neon-cyan/60'}`} />
      <div className="hud-label !text-[10px]">{label}</div>
      <div className="flex items-center gap-1.5">
        {r.rank <= 3 && <span aria-hidden="true" className="inline-flex"><RankBadge rank={r.rank} size="sm" /></span>}
        <span className="font-hud text-[20px] font-semibold tabular-nums text-content">#{r.rank}</span>
        <span className="text-[12px] text-content-muted">of {r.of}</span>
        {(top || bottom) && (
          <span className={`ml-auto rounded-full border px-2 font-hud text-[10.5px] font-semibold uppercase tracking-[0.06em] ${top
            ? 'border-success/30 bg-success/10 text-success' : 'border-danger/30 bg-danger/10 text-danger'}`}>
            {top ? 'Top quarter' : 'Bottom quarter'}
          </span>
        )}
      </div>
      <div className="font-hud text-[13px] font-semibold tabular-nums text-content-secondary">{value}</div>
    </div>
  );
}

function CcStoreCard({ data }) {
  if (!data) return <Skeleton h={132} rounded="lg" className="border border-line" />;
  const s = data.store;
  const m = data.metrics || {};
  const region = String(data.region || '').split('|').reverse().join(' · ');
  return (
    <div className="hud-panel rounded-xl p-4 text-content-body">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-brand-soft text-brand"><Store size={20} /></div>
        <div className="min-w-0">
          <div className="font-hud text-[19px] font-semibold leading-tight text-content">
            {s.name} <span className="ml-0.5 rounded-full border border-neon-cyan/40 bg-neon-cyan/5 px-2 align-middle text-[12px] font-semibold tracking-[0.08em] text-gold-ink">({s.code})</span>
          </div>
          <div className="text-[12px] text-content-muted">{region} · {s.state} · {s.oldNew || '—'} store · {s.status}</div>
        </div>
      </div>
      <hr className="hud-divider my-3" />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        <Fact k="Opened" v={s.opened ? `${prettyDate(s.opened)} (${count(s.ageMonths)} mo)` : null} />
        <Fact k="Carpet area" v={s.carpetSqft ? `${count(s.carpetSqft)} sq ft` : null} />
        <Fact k="Fixtures" v={count(s.fixtures)} />
        <Fact k="RDC · part" v={`${s.rdc || '—'} · ${s.part || '—'}`} />
        <Fact k="Area · retail zone" v={`${s.area || '—'} · ${s.zoneRetail || '—'}`} />
        <Fact k="Excess-days limit" v={s.excessDays ? `${count(s.excessDays)} days` : null} />
        <Fact k="Stock" v={inr(m.stkV)} />
        <Fact k="Excess stock" v={inr(m.excessV)} />
      </div>
      <div className="hud-label mt-3 flex items-center gap-1.5">
        <Trophy size={13} aria-hidden="true" className="text-gold-ink" /> Rank among the {data.ranks?.growth?.of || ''} stores of its region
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
