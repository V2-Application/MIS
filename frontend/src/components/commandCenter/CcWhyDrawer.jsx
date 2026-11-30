import React, { useEffect, useState } from 'react';
import { Lightbulb, Loader2, Maximize2, Minimize2, X } from 'lucide-react';
import { getCcWhy } from '../../services/commandCenterApi';
import { inr, inrSmall, pct, signedPct, signed, count, qty } from '../../lib/commandCenterFormat';
import { LEVEL_LABEL } from '../../lib/commandCenterDrill';

/* "Why?" - the decomposition behind a tile, opened from the tile. Every list item drills.
   Bars are diverging from a centre line: losses left, gains right, the sign also in the text. */

const TITLES = {
  net_sale: 'Why net sale moved', lfl_growth: 'Why like-for-like moved', plan_ach: 'Why we are off plan',
  gm_pct: 'Why margin moved', disc_pct: 'Where discounting changed', psf: 'Where floor productivity is weak',
  cover: 'Why stock is heavy', open_po: 'What the open PO book holds',
};

function Bars({ items, value, fmt, onPick, invert = false, note }) {
  const max = Math.max(1e-9, ...items.map((i) => Math.abs(value(i) || 0)));
  if (!items.length) return <div className="text-[12px] text-slate-400">{note || 'Nothing material at this level.'}</div>;
  return (
    <div className="space-y-1">
      {items.map((i) => {
        const v = value(i) || 0;
        const w = `${(Math.abs(v) / max) * 50}%`;
        const good = invert ? v < 0 : v > 0;
        // Only a row that HAS a drill looks and acts clickable - a dead link reads as a broken page.
        const can = !!(onPick && i.drill);
        return (
          <button key={`${i.key}-${i.label}`} type="button" onClick={() => can && onPick(i.drill)} disabled={!can}
                  title={can ? `Drill into ${i.label}` : undefined}
                  className={`group grid w-full grid-cols-[minmax(0,9rem)_1fr_6.5rem] items-center gap-2 rounded px-1 py-0.5 text-left ${can
                    ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800' : 'cursor-default'}`}>
            <span className={`truncate text-[12.5px] ${can ? 'text-blue-700 group-hover:underline dark:text-blue-300' : 'text-slate-700 dark:text-slate-200'}`} title={i.label}>{i.label}</span>
            <span className="relative h-3">
              <span className="absolute inset-y-0 left-1/2 w-px bg-slate-300 dark:bg-slate-600" />
              <span className={`absolute inset-y-0 rounded-sm ${good ? 'bg-[#0ca30c]/70' : 'bg-[#d03b3b]/70'}`}
                    style={v < 0 ? { right: '50%', width: w } : { left: '50%', width: w }} />
            </span>
            <span className={`text-right text-[12px] font-semibold tabular-nums ${good ? 'text-[#006300] dark:text-[#0ca30c]' : 'text-[#b42318] dark:text-[#f2795f]'}`}>
              {fmt(i)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Section({ title, children, sub }) {
  return (
    <section className="border-t border-slate-100 dark:border-slate-800 pt-3">
      <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{title}</h3>
      {sub && <div className="mt-0.5 text-[11px] text-slate-400">{sub}</div>}
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Stat({ label, value, cls = '' }) {
  return (
    <div className="rounded-lg bg-slate-50 dark:bg-slate-800 px-3 py-2">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`text-[16px] font-semibold text-slate-900 dark:text-white ${cls}`}>{value}</div>
    </div>
  );
}

const signCls = (v, upGood = true) => (v === null || v === undefined ? '' : (v >= 0) === upGood
  ? 'text-[#006300] dark:text-[#0ca30c]' : 'text-[#b42318] dark:text-[#f2795f]');

function nextStep(t, w) {
  const top = (l) => (l && l[0] ? l[0].label : null);
  switch (t) {
    case 'net_sale':
      if (w.split && w.split.lflDeltaV < 0) {
        return `Growth is coming from new stores; same-store sale is down ${inr(w.split.lflDeltaV)}. Start with ${top(w.geo?.drags) || 'the weakest region'} and ${top(w.merch?.drags) || 'the weakest division'}.`;
      }
      return w.volPrice && w.volPrice.priceV < 0 ? 'Sale is held up by volume while prices fell - check discount depth.' : null;
    case 'lfl_growth':
      return top(w.geo?.drags) ? `Same-store loss concentrates in ${top(w.geo.drags)} / ${top(w.merch?.drags) || '-'}; review range, availability and pricing there first.` : null;
    case 'plan_ach': {
      const g = w.gapByCause || {};
      if (g['Short of stock'] === null || g['Short of stock'] === undefined) return null;
      return g['Short of stock'] < g['Short of demand']
        ? `Most of the gap (${inr(g['Short of stock'])}) is in store-categories under ${w.stockShortDays} days of cover - replenish and chase overdue PO for ${top(w.merch) || 'those divisions'}.`
        : `The stock was there - ${inr(g['Short of demand'])} of the gap is demand. Review price, display and promotion in ${top(w.geo) || 'the weakest stores'}.`;
    }
    case 'gm_pct':
      if (w.rateBps === null || w.rateBps === undefined) return null;
      return Math.abs(w.rateBps) >= Math.abs(w.mixBps)
        ? `Margins fell inside categories (rate ${signed(w.rateBps, ' bps')}) - check discounting and buying cost in ${top(w.worstRate) || 'the worst categories'}.`
        : `Sale shifted toward lower-margin lines (mix ${signed(w.mixBps, ' bps')}) - led by ${top(w.worstMix) || '-'}.`;
    case 'cover':
      return w.excessV ? `${inr(w.excessV)} (${pct(w.excessShare, 0)} of store stock) is above the stores' own limit - plan transfers or markdown, starting with ${top(w.merch) || 'the heaviest division'}.` : null;
    case 'open_po':
      return w.buckets && w.buckets[0].v ? `${inr(w.buckets[0].v)} is past its delivery date - escalate with buying for ${w.divs?.[0]?.label || 'the top division'}.` : null;
    default:
      return null;
  }
}

function Body({ t, w, onPick }) {
  const lvl = (l) => (l ? LEVEL_LABEL[l] : '');
  const contrib = (c, level) => (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <div className="mb-1 text-[11px] text-slate-500">Biggest drags</div>
        <Bars items={c?.drags || []} value={(i) => i.deltaV} fmt={(i) => inr(i.deltaV)} onPick={onPick} note={`No ${lvl(level).toLowerCase() || 'child'} lost ground.`} />
      </div>
      <div>
        <div className="mb-1 text-[11px] text-slate-500">Biggest lifts</div>
        <Bars items={c?.lifts || []} value={(i) => i.deltaV} fmt={(i) => inr(i.deltaV)} onPick={onPick} note="No gains at this level." />
      </div>
    </div>
  );
  switch (t) {
    case 'net_sale': {
      const vp = w.volPrice || {};
      return (
        <>
          {w.split && (
            <Section title="New stores vs same stores">
              <div className="grid grid-cols-2 gap-2">
                <Stat label={`Same stores (${count(w.split.lflStores)})`} value={inr(w.split.lflDeltaV)} cls={signCls(w.split.lflDeltaV)} />
                <Stat label={`New / non-LFL (${count(w.split.newStores)})`} value={inr(w.split.newDeltaV)} cls={signCls(w.split.newDeltaV)} />
              </div>
            </Section>
          )}
          <Section title="Volume vs price" sub={`Pieces ${qty(vp.qtyThen)} → ${qty(vp.qtyNow)} · average price ${inrSmall(vp.aspThen)} → ${inrSmall(vp.aspNow)}`}>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="More / fewer pieces" value={inr(vp.volumeV)} cls={signCls(vp.volumeV)} />
              <Stat label="Higher / lower price" value={inr(vp.priceV)} cls={signCls(vp.priceV)} />
            </div>
          </Section>
          <Section title={`By ${lvl(w.geoLevel).toLowerCase() || 'geography'}`}>{w.geoReason ? <div className="text-[12px] text-slate-400">{w.geoReason}</div> : contrib(w.geo, w.geoLevel)}</Section>
          <Section title={`By ${lvl(w.merchLevel).toLowerCase() || 'merchandise'}`}>{w.merchReason ? <div className="text-[12px] text-slate-400">{w.merchReason}</div> : contrib(w.merch, w.merchLevel)}</Section>
        </>
      );
    }
    case 'lfl_growth':
      return (
        <>
          <Section title="Like-for-like vs headline">
            <div className="grid grid-cols-3 gap-2">
              <Stat label="LFL growth" value={signedPct(w.lflGrowth)} cls={signCls(w.lflGrowth)} />
              <Stat label="Headline" value={signedPct(w.headline)} />
              <Stat label="LFL stores" value={count(w.lflStores)} />
            </div>
          </Section>
          <Section title={`LFL change by ${lvl(w.geoLevel).toLowerCase()}`}>{contrib(w.geo, w.geoLevel)}</Section>
          <Section title={`LFL change by ${lvl(w.merchLevel).toLowerCase()}`}>{contrib(w.merch, w.merchLevel)}</Section>
        </>
      );
    case 'plan_ach': {
      const g = w.gapByCause || {};
      const list = (rows) => <Bars items={rows || []} value={(i) => i.gapV} fmt={(i) => inr(i.gapV)} onPick={onPick} />;
      return (
        <>
          <Section title="Gap to plan, by cause" sub={`Short of stock = store-categories with under ${w.stockShortDays} days of cover`}>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Short of stock" value={inr(g['Short of stock'])} cls={signCls(g['Short of stock'])} />
              <Stat label="Short of demand" value={inr(g['Short of demand'])} cls={signCls(g['Short of demand'])} />
            </div>
          </Section>
          <Section title={`Furthest behind - ${lvl(w.geoLevel).toLowerCase()}`}>{list(w.geo)}</Section>
          <Section title={`Furthest behind - ${lvl(w.merchLevel).toLowerCase()}`}>{list(w.merch)}</Section>
        </>
      );
    }
    case 'gm_pct':
      return (
        <>
          <Section title="Margin change, split" sub="Rate = margins moved inside each line · Mix = sale moved between lines. Rate + mix = total.">
            <div className="grid grid-cols-3 gap-2">
              <Stat label="Rate" value={signed(w.rateBps, ' bps')} cls={signCls(w.rateBps)} />
              <Stat label="Mix" value={signed(w.mixBps, ' bps')} cls={signCls(w.mixBps)} />
              <Stat label="Total" value={signed(w.totalBps, ' bps')} cls={signCls(w.totalBps)} />
            </div>
            <div className="mt-2 text-[12px] text-slate-500">Discount moved {signed(w.discBps, ' bps')} over the same period.</div>
          </Section>
          <Section title="Weakest margin rate"><Bars items={w.worstRate || []} value={(i) => i.rateBps} fmt={(i) => signed(i.rateBps, ' bps')} onPick={onPick} /></Section>
          <Section title="Mix moving against margin"><Bars items={w.worstMix || []} value={(i) => i.mixBps} fmt={(i) => signed(i.mixBps, ' bps')} onPick={onPick} /></Section>
        </>
      );
    case 'disc_pct':
      return (
        <>
          <Section title={`Discount change by ${lvl(w.geoLevel).toLowerCase()}`}><Bars items={w.geo || []} value={(i) => i.discBps} fmt={(i) => signed(i.discBps, ' bps')} onPick={onPick} invert /></Section>
          <Section title={`Discount change by ${lvl(w.merchLevel).toLowerCase()}`}><Bars items={w.merch || []} value={(i) => i.discBps} fmt={(i) => signed(i.discBps, ' bps')} onPick={onPick} invert /></Section>
        </>
      );
    case 'psf':
      return (
        <Section title={`Sale / sq ft / month by ${lvl(w.geoLevel).toLowerCase()}`} sub={w.note || `Median ${inrSmall(w.median)} · Q1 = weakest quarter`}>
          <div className="space-y-1">
            {(w.geo || []).map((r) => (
              <button key={r.key} type="button" onClick={() => onPick(r.drill)}
                      className="grid w-full grid-cols-[minmax(0,1fr)_3rem_6rem] items-center gap-2 rounded px-1 py-0.5 text-left text-[12.5px] hover:bg-slate-50 dark:hover:bg-slate-800">
                <span className="truncate text-slate-700 dark:text-slate-200">{r.label}</span>
                <span className={`rounded px-1 text-center text-[11px] font-semibold ${r.quartile === 1 ? 'bg-[#d03b3b]/10 text-[#b42318] dark:text-[#f2795f]' : 'bg-slate-500/10 text-slate-600 dark:text-slate-300'}`}>Q{r.quartile}</span>
                <span className="text-right tabular-nums text-slate-800 dark:text-slate-100">{inrSmall(r.psf)}</span>
              </button>
            ))}
          </div>
        </Section>
      );
    case 'cover':
      return (
        <>
          <Section title="Stock vs sale rate, last 7 days">
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Stock pieces" value={signedPct(w.stockChg)} cls={signCls(w.stockChg, false)} />
              <Stat label="30-day sale rate" value={signedPct(w.saleRateChg)} cls={signCls(w.saleRateChg)} />
            </div>
          </Section>
          <Section title="Stock health" sub="Excess = above each store's own excess-days limit, per store x category">
            <div className="grid grid-cols-2 gap-2">
              <Stat label={`Excess (${pct(w.excessShare, 0)} of stock)`} value={inr(w.excessV)} cls="text-[#b42318] dark:text-[#f2795f]" />
              <Stat label="No sale in 30 days" value={inr(w.nosaleV)} />
            </div>
          </Section>
          <Section title={`Excess by ${lvl(w.merchLevel).toLowerCase()}`}><Bars items={w.merch || []} value={(i) => -i.excessV} fmt={(i) => inr(i.excessV)} onPick={onPick} /></Section>
          <Section title={`Excess by ${lvl(w.geoLevel).toLowerCase()}`}><Bars items={w.geo || []} value={(i) => -i.excessV} fmt={(i) => inr(i.excessV)} onPick={onPick} /></Section>
        </>
      );
    case 'open_po':
      return (
        <>
          <Section title="Open PO by delivery date" sub={`Open book ${inr(w.openV)}`}>
            <div className="space-y-1.5">
              {(w.buckets || []).map((b) => (
                <div key={b.label} className="grid grid-cols-[8rem_1fr_6rem] items-center gap-2 text-[12.5px]">
                  <span className="text-slate-700 dark:text-slate-200">{b.label}</span>
                  <span className="h-3 rounded-sm bg-blue-100 dark:bg-blue-950">
                    <span className={`block h-3 rounded-sm ${b.label === 'Overdue' ? 'bg-[#d03b3b]/70' : 'bg-blue-600'}`}
                          style={{ width: `${w.openV ? (b.v / w.openV) * 100 : 0}%` }} />
                  </span>
                  <span className="text-right tabular-nums font-semibold text-slate-800 dark:text-slate-100">{inr(b.v)}</span>
                </div>
              ))}
            </div>
          </Section>
          <Section title="Most overdue divisions">
            <Bars items={(w.divs || []).map((d) => ({ ...d, key: d.label }))} value={(i) => -i.overdueV} fmt={(i) => inr(i.overdueV)} onPick={onPick} />
          </Section>
        </>
      );
    default:
      return null;
  }
}

function CcWhyDrawer({ tile, label, params, scope, onClose, onDrill }) {
  const [w, setW] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    if (!tile) return undefined;
    let live = true;
    setW(null); setErr(null);
    getCcWhy({ ...params, tile })
      .then((d) => { if (live) setW(d); })
      .catch((e) => { if (live) setErr(e?.response?.data?.error || e.message); });
    return () => { live = false; };
  }, [tile, JSON.stringify(params)]); // eslint-disable-line react-hooks/exhaustive-deps

  const [full, setFull] = useState(false);   // full screen: wide, centred reading column
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { if (full) setFull(false); else onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, full]);

  if (!tile) return null;
  const step = w ? nextStep(tile, w) : null;
  const pick = (drill) => { setFull(false); onDrill(drill); onClose(); };
  const close = () => { setFull(false); onClose(); };
  return (
    <div className={`fixed inset-0 z-50 flex ${full ? 'justify-center sm:p-6' : 'justify-end'}`} role="dialog" aria-modal="true" aria-label={TITLES[tile]}>
      <button type="button" className="absolute inset-0 bg-slate-900/40" onClick={close} aria-label="Close" />
      <div className={`relative flex h-full w-full flex-col bg-white shadow-2xl dark:bg-slate-900 ${full ? 'sm:max-w-[1200px] sm:rounded-2xl' : 'max-w-[560px]'}`}>
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-700 px-5 py-4">
          <div>
            <div className="text-[12px] font-semibold uppercase tracking-wide text-blue-600 dark:text-blue-400">{label}</div>
            <h2 className="text-[18px] font-semibold text-slate-900 dark:text-white">{TITLES[tile]}</h2>
            <div className="text-[12px] text-slate-500">{scope}{w ? ` · ${w.cmpLabel}` : ''}</div>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setFull((f) => !f)} title={full ? 'Exit full screen (Esc)' : 'Full screen'}
                    aria-label={full ? 'Exit full screen' : 'Full screen'}
                    className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800">
              {full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
            </button>
            <button type="button" onClick={close} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800" aria-label="Close"><X size={18} /></button>
          </div>
        </div>
        <div className={`flex-1 space-y-3 overflow-y-auto py-4 ${full ? 'px-[max(1.25rem,calc((100%_-_64rem)/2))]' : 'px-5'}`}>
          {!w && !err && <div className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 size={15} className="animate-spin" /> Working out why…</div>}
          {err && <div className="text-[13px] text-amber-700">{err}</div>}
          {w && step && (
            <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-[13px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              <Lightbulb size={16} className="mt-0.5 shrink-0" aria-hidden="true" /><span><b>Suggested next step.</b> {step}</span>
            </div>
          )}
          {w && <Body t={tile} w={w} onPick={pick} />}
          {w && <div className="pt-2 text-[11px] text-slate-400">Click any name to drill into it.</div>}
        </div>
      </div>
    </div>
  );
}

export default CcWhyDrawer;
