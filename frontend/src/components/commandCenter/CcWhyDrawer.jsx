import React, { useEffect, useRef, useState } from 'react';
import { Lightbulb, Loader2, Maximize2, Minimize2, X } from 'lucide-react';
import { getCcWhy } from '../../services/commandCenterApi';
import { inr, inrSmall, pct, signedPct, signed, count, qty } from '../../lib/commandCenterFormat';
import { LEVEL_LABEL } from '../../lib/commandCenterDrill';
import { useMotionPrefs } from '../../lib/motionPrefs';

/* "Why?" - the decomposition behind a tile, opened from the tile. Every list item drills.
   Bars are diverging from a centre line: losses left, gains right, the sign also in the text.
   Command HUD skin (Phase 4): glass side drawer with corner brackets, HUD grids for the rows. */

const TITLES = {
  net_sale: 'Why net sale moved', lfl_growth: 'Why like-for-like moved', plan_ach: 'Why we are off plan',
  gm_pct: 'Why margin moved', disc_pct: 'Where discounting changed', psf: 'Where floor productivity is weak',
  cover: 'Why stock is heavy', open_po: 'What the open PO book holds',
};

const GOOD_TXT = 'text-success';
const BAD_TXT = 'text-danger';
// hud-grid pads cells 10px; these lists sit two-up in a 560px drawer, so they run tighter.
const CELL = '!px-1.5 !py-1';

function Bars({ items, value, fmt, onPick, invert = false, note }) {
  const max = Math.max(1e-9, ...items.map((i) => Math.abs(value(i) || 0)));
  if (!items.length) return <div className="text-[12px] text-content-muted">{note || 'Nothing material at this level.'}</div>;
  return (
    <table className="hud-grid table-fixed">
      <colgroup><col className="w-[42%]" /><col /><col className="w-[6.5rem]" /></colgroup>
      <thead>
        <tr><th className={CELL}>Name</th><th className={`${CELL} text-center`}>− / +</th><th className={`${CELL} num`}>Value</th></tr>
      </thead>
      <tbody>
        {items.map((i) => {
          const v = value(i) || 0;
          const w = `${(Math.abs(v) / max) * 50}%`;
          const good = invert ? v < 0 : v > 0;
          // Only a row that HAS a drill looks and acts clickable - a dead link reads as a broken page.
          const can = !!(onPick && i.drill);
          return (
            <tr key={`${i.key}-${i.label}`} onClick={can ? () => onPick(i.drill) : undefined}
                className={can ? 'group cursor-pointer' : ''}>
              <td className={CELL}>
                {can ? (
                  <button type="button" onClick={(e) => { e.stopPropagation(); onPick(i.drill); }}
                          title={`Drill into ${i.label}`}
                          className="block w-full truncate rounded-sm text-left text-[12.5px] text-gold-ink group-hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                    {i.label}
                  </button>
                ) : (
                  <span className="block truncate text-[12.5px] text-content-body" title={i.label}>{i.label}</span>
                )}
              </td>
              <td className={CELL}>
                <span className="relative block h-3">
                  <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
                  <span className={`absolute inset-y-0.5 rounded-[2px] ${good ? 'bg-success/70' : 'bg-danger/70'} dark:[box-shadow:0_0_6px_currentColor] ${good ? GOOD_TXT : BAD_TXT}`}
                        style={v < 0 ? { right: '50%', width: w } : { left: '50%', width: w }} />
                </span>
              </td>
              <td className={`${CELL} num font-hud text-[13px] font-semibold ${good ? GOOD_TXT : BAD_TXT}`}>
                {fmt(i)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Section({ title, children, sub }) {
  return (
    <section className="pt-3">
      <hr className="hud-divider mb-3" />
      <h3 className="flex items-center gap-2 font-hud text-[12.5px] font-semibold uppercase tracking-[0.12em] text-content">
        <span aria-hidden="true" className="h-3 w-0.5 rounded-full bg-neon-cyan" />{title}
      </h3>
      {sub && <div className="mt-0.5 text-[11px] text-content-muted">{sub}</div>}
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Stat({ label, value, cls = '' }) {
  return (
    <div className="rounded-md border border-line bg-subtle/70 px-3 py-2 dark:border-line-strong/60">
      <div className="hud-label !text-[10.5px]">{label}</div>
      <div className={`font-hud text-[18px] font-semibold tabular-nums text-content ${cls}`}>{value}</div>
    </div>
  );
}

const signCls = (v, upGood = true) => (v === null || v === undefined ? '' : (v >= 0) === upGood
  ? GOOD_TXT : BAD_TXT);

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
        <div className="hud-label mb-1 !text-[10.5px]">Biggest drags</div>
        <Bars items={c?.drags || []} value={(i) => i.deltaV} fmt={(i) => inr(i.deltaV)} onPick={onPick} note={`No ${lvl(level).toLowerCase() || 'child'} lost ground.`} />
      </div>
      <div>
        <div className="hud-label mb-1 !text-[10.5px]">Biggest lifts</div>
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
          <Section title={`By ${lvl(w.geoLevel).toLowerCase() || 'geography'}`}>{w.geoReason ? <div className="text-[12px] text-content-muted">{w.geoReason}</div> : contrib(w.geo, w.geoLevel)}</Section>
          <Section title={`By ${lvl(w.merchLevel).toLowerCase() || 'merchandise'}`}>{w.merchReason ? <div className="text-[12px] text-content-muted">{w.merchReason}</div> : contrib(w.merch, w.merchLevel)}</Section>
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
            <div className="mt-2 text-[12px] text-content-muted">Discount moved {signed(w.discBps, ' bps')} over the same period.</div>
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
          <table className="hud-grid table-fixed">
            <colgroup><col /><col className="w-[3.5rem]" /><col className="w-[6.5rem]" /></colgroup>
            <thead>
              <tr><th className={CELL}>Name</th><th className={`${CELL} text-center`}>Quartile</th><th className={`${CELL} num`}>₹ / sq ft</th></tr>
            </thead>
            <tbody>
              {(w.geo || []).map((r) => (
                <tr key={r.key} onClick={() => onPick(r.drill)} className="group cursor-pointer">
                  <td className={CELL}>
                    <button type="button" onClick={(e) => { e.stopPropagation(); onPick(r.drill); }}
                            className="block w-full truncate rounded-sm text-left text-[12.5px] text-content-body group-hover:text-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                      {r.label}
                    </button>
                  </td>
                  <td className={`${CELL} text-center`}>
                    <span className={`inline-block rounded-full border px-1.5 font-hud text-[11px] font-semibold ${r.quartile === 1 ? 'border-danger/30 bg-danger/10 text-danger' : 'border-line bg-subtle text-content-secondary'}`}>Q{r.quartile}</span>
                  </td>
                  <td className={`${CELL} num font-hud text-[13px] font-semibold text-content`}>{inrSmall(r.psf)}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
              <Stat label={`Excess (${pct(w.excessShare, 0)} of stock)`} value={inr(w.excessV)} cls={BAD_TXT} />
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
            <table className="hud-grid table-fixed">
              <colgroup><col className="w-[8rem]" /><col /><col className="w-[6.5rem]" /></colgroup>
              <thead>
                <tr><th className={CELL}>Delivery</th><th className={CELL}>Share of book</th><th className={`${CELL} num`}>Value</th></tr>
              </thead>
              <tbody>
                {(w.buckets || []).map((b) => (
                  <tr key={b.label}>
                    <td className={`${CELL} text-[12.5px] text-content-body`}>{b.label}</td>
                    <td className={CELL}>
                      <span className="block h-2.5 rounded-full bg-brand/10">
                        <span className={`block h-2.5 rounded-full ${b.label === 'Overdue' ? 'bg-danger/70' : 'bg-brand'}`}
                              style={{ width: `${w.openV ? (b.v / w.openV) * 100 : 0}%` }} />
                      </span>
                    </td>
                    <td className={`${CELL} num font-hud text-[13px] font-semibold text-content`}>{inr(b.v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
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
  const { motionOK } = useMotionPrefs();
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

  // Focus: move into the drawer when it opens, hand it back to whatever opened it (the tile) on close.
  const closeRef = useRef(null);
  useEffect(() => {
    if (!tile) return undefined;
    const prev = document.activeElement;
    const raf = requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(raf);
      if (prev && typeof prev.focus === 'function' && document.contains(prev)) prev.focus({ preventScroll: true });
    };
  }, [tile]);

  if (!tile) return null;
  const step = w ? nextStep(tile, w) : null;
  const pick = (drill) => { setFull(false); onDrill(drill); onClose(); };
  const close = () => { setFull(false); onClose(); };
  const iconBtn = 'rounded-full p-1.5 text-content-muted hover:bg-raised hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50';
  return (
    <div className={`fixed inset-0 z-50 flex ${full ? 'justify-center sm:p-6' : 'justify-end'}`} role="dialog" aria-modal="true" aria-label={TITLES[tile]}>
      <button type="button" className="absolute inset-0 bg-[rgb(22_18_16/0.42)] backdrop-blur-[3px] dark:bg-black/60" onClick={close} aria-label="Close" />
      <div className={`relative flex h-full w-full flex-col rounded-none border border-line bg-card shadow-glow-3 text-content-body ${motionOK ? 'animate-pop-in' : ''} ${full ? 'sm:max-w-[1200px] sm:rounded-xl' : 'max-w-[560px] !border-y-0 !border-r-0'}`}>
        <div className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
          <div className="min-w-0">
            <div className="hud-label text-gold-ink">{label}</div>
            <h2 className="mt-0.5 font-display text-[15px] font-semibold uppercase tracking-[0.1em] text-content">{TITLES[tile]}</h2>
            <div className="mt-0.5 text-[12px] text-content-muted">{scope}{w ? ` · ${w.cmpLabel}` : ''}</div>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setFull((f) => !f)} title={full ? 'Exit full screen (Esc)' : 'Full screen'}
                    aria-label={full ? 'Exit full screen' : 'Full screen'}
                    className={iconBtn}>
              {full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
            </button>
            <button ref={closeRef} type="button" onClick={close} className={iconBtn} aria-label="Close"><X size={18} /></button>
          </div>
        </div>
        <hr className="hud-divider mx-5" />
        <div className={`flex-1 space-y-3 overflow-y-auto py-4 ${full ? 'px-[max(1.25rem,calc((100%_-_64rem)/2))]' : 'px-5'}`}>
          {!w && !err && (
            <div className="flex items-center gap-2 font-hud text-[13px] font-semibold uppercase tracking-[0.08em] text-content-secondary">
              <Loader2 size={15} className={motionOK ? 'hud-spin text-gold-ink' : 'text-gold-ink'} /> Working out why…
            </div>
          )}
          {err && <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px] text-warning">{err}</div>}
          {w && step && (
            <div className="flex gap-2 rounded-md border border-warning/40 border-l-[3px] border-l-warning bg-warning/10 p-3 text-[13px] text-content">
              <Lightbulb size={16} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" /><span><b>Suggested next step.</b> {step}</span>
            </div>
          )}
          {w && <Body t={tile} w={w} onPick={pick} />}
          {w && <div className="pt-2 text-[11px] text-content-muted">Click any name to drill into it.</div>}
        </div>
      </div>
    </div>
  );
}

export default CcWhyDrawer;
