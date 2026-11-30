import React, { useEffect, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Info, Minus } from 'lucide-react';
import { LineChart, Line, ResponsiveContainer, Tooltip, YAxis } from 'recharts';
import {
  inr, inrSmall, pct, signedPct, signed, count, qty, tileValue, tileDelta, tone, prettyMonth, prettyDate,
} from '../../lib/commandCenterFormat';
import { CC_KPI_HELP } from '../../config/commandCenterRegistry';

/* One hero tile: label · compact value (counts up on load) · signed delta vs a NAMED compare,
   coloured by direction x whether up is good (the server decides "good") · context lines ·
   the biggest driver one level down · a 13-point sparkline, grey with the current period in the
   accent. Status colour sits on the delta only, always with an arrow and text - never alone. */

const TONE = {
  good: 'text-[#006300] dark:text-[#0ca30c] bg-[#0ca30c]/10',
  bad: 'text-[#b42318] dark:text-[#f2795f] bg-[#d03b3b]/10',
  neutral: 'text-slate-600 dark:text-slate-300 bg-slate-500/10',
};

function useCountUp(target, ms = 650) {
  const [v, setV] = useState(target);
  const from = useRef(null);
  useEffect(() => {
    if (target === null || target === undefined || Number.isNaN(Number(target))) { setV(target); return undefined; }
    const start = from.current === null ? 0 : from.current;
    from.current = target;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setV(target); return undefined; }
    let raf;
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - (1 - k) ** 3;
      setV(start + (target - start) * e);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function sparkFmt(tile, v) {
  if (v === null || v === undefined) return '—';
  if (tile.key === 'net_sale' || tile.key === 'cover') return inr(v);
  if (tile.key === 'psf') return inrSmall(v);
  return pct(v);
}

function SparkTip({ active, payload, tile }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const daily = tile.key === 'cover';
  return (
    <div className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2 py-1 text-[11px] shadow">
      <div className="text-slate-500 dark:text-slate-400">{daily ? prettyDate(p.p, { year: false }) : prettyMonth(p.p)}</div>
      <div className="font-semibold text-slate-800 dark:text-slate-100">{sparkFmt(tile, p.v)}</div>
    </div>
  );
}

function Sparkline({ tile }) {
  const data = tile.spark || [];
  if (!data.length) return <div className="h-10" />;
  const last = data.length - 1;
  return (
    <div className="h-10 -mx-1" aria-label={tile.sparkLabel}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 4, right: 6, bottom: 2, left: 6 }}>
          <YAxis hide domain={['dataMin', 'dataMax']} />
          <Tooltip content={<SparkTip tile={tile} />} cursor={{ stroke: '#898781', strokeWidth: 1 }} />
          <Line type="monotone" dataKey="v" stroke="#9ca3af" strokeWidth={2} connectNulls={false} isAnimationActive={false}
                dot={(p) => (p.index === last && p.value !== null
                  ? <circle key="last" cx={p.cx} cy={p.cy} r={4} fill="#2563eb" stroke="white" strokeWidth={2} />
                  : <g key={p.index} />)}
                activeDot={{ r: 4, fill: '#2563eb', stroke: 'white', strokeWidth: 2 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function subLines(t) {
  const s = t.sub || {};
  switch (t.key) {
    case 'net_sale':
      return [`${count(s.stores)} stores traded · ${qty(s.qty)}`];
    case 'lfl_growth':
      return [`${count(s.lflStores)} LFL stores · headline ${signedPct(s.headline)}`,
        s.newShare !== null && s.newShare !== undefined ? `New stores = ${pct(s.newShare, 0)} of sale` : null];
    case 'plan_ach':
      return [s.gap !== null && s.gap !== undefined ? `Gap to plan ${inr(s.gap)} · plan ${inr(t.cmpValue)}` : null];
    case 'gm_pct':
      return [`GM ${inr(s.gmV)}`, t.cmpValue !== null && t.cmpValue !== undefined ? `Compare ${pct(t.cmpValue)}` : null];
    case 'disc_pct':
      return [`Discount ${inr(s.discV)}`, t.cmpValue !== null && t.cmpValue !== undefined ? `Compare ${pct(t.cmpValue)}` : null];
    case 'psf':
      return [s.basis === 'LFL' && s.basisValue
        ? `LFL ${inrSmall(s.basisValue)} vs ${inrSmall(t.cmpValue)} last year`
        : `${count((s.areaSqft || 0) / 1e5, 1)} L sq ft · ${inr(s.perFixture)} / fixture`,
      s.basis === 'LFL' ? `${count((s.areaSqft || 0) / 1e5, 1)} L sq ft carpet` : null];
    case 'cover':
      return [`Store stock ${inr(s.stkV)} · ${qty(s.stkQ)}`, `Sell-through ${pct(s.sellThru)}`];
    case 'open_po':
      return [`Overdue ${inr(s.overdueV)} (${pct(s.overdueShare, 0)}) · ${pct(s.dcShare, 0)} at DCs`,
        s.companyWide ? 'Company-wide - PO is placed at the DCs' : `Due this month ${inr(s.dueCmV)}`];
    default:
      return [];
  }
}

function driverLine(t) {
  const d = t.driver;
  if (!d) return null;
  if (d.drag || d.lift) {
    const x = (t.good === false ? d.drag : d.lift) || d.drag || d.lift;
    const word = x.deltaV < 0 ? 'Biggest drag' : 'Led by';
    return `${word}: ${x.label} ${inr(x.deltaV)}${x.growth !== null && x.growth !== undefined ? ` (${signedPct(x.growth)})` : ''}`;
  }
  switch (t.key) {
    case 'plan_ach': return `Furthest behind: ${d.label} at ${pct(d.value, 0)}`;
    case 'gm_pct': return `Weakest margin move: ${d.label} ${signed(d.value, ' bps')}`;
    case 'disc_pct': return `Most discounting: ${d.label} ${signed(d.value, ' bps')}`;
    case 'psf': return `Lowest productivity: ${d.label} ${inrSmall(d.value)}`;
    case 'cover': return `Heaviest stock: ${d.label} ${count(d.value)} days`;
    default: return null;
  }
}

function CcKpiTile({ tile, hero = false, onWhy }) {
  const animated = useCountUp(typeof tile.value === 'number' ? tile.value : null);
  const shown = tileValue({ ...tile, value: typeof tile.value === 'number' ? animated : tile.value });
  const delta = tileDelta(tile);
  const tn = tone(tile.good);
  const Arrow = tile.delta === null || tile.delta === undefined || tile.delta === 0
    ? Minus : tile.delta > 0 ? ArrowUpRight : ArrowDownRight;
  const lines = subLines(tile).filter(Boolean);
  const drv = driverLine(tile);

  return (
    <div role={onWhy ? 'button' : undefined} tabIndex={onWhy ? 0 : undefined}
         onClick={onWhy} onKeyDown={(e) => { if (onWhy && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onWhy(); } }}
         aria-label={onWhy ? `${tile.label} - why did it move?` : undefined}
         className={`group relative flex flex-col rounded-xl border bg-white dark:bg-slate-900 p-4 shadow-sm transition
                     hover:shadow-md hover:-translate-y-0.5 border-slate-200 dark:border-slate-700
                     ${onWhy ? 'cursor-pointer hover:border-blue-300 dark:hover:border-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-400' : ''}
                     ${hero ? 'ring-1 ring-blue-500/20' : ''}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="text-[13px] font-medium text-slate-600 dark:text-slate-300">{tile.label}</div>
        <span className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-help"
              title={CC_KPI_HELP[tile.key] || ''} aria-label={`About ${tile.label}`}>
          <Info size={14} />
        </span>
      </div>

      <div className={`mt-1 font-semibold text-slate-900 dark:text-white leading-tight ${hero ? 'text-[34px]' : 'text-[28px]'}`}>
        {shown}
      </div>

      <div className="mt-1 min-h-[24px] flex flex-wrap items-center gap-x-2 gap-y-1">
        {tile.na ? (
          <span className="text-[12px] text-amber-700 dark:text-amber-400">{tile.na}</span>
        ) : tile.key === 'lfl_growth' && typeof tile.value === 'number' ? (
          <>
            <span className={`inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[12px] font-semibold ${TONE[tn]}`}>
              {tile.value >= 0 ? <ArrowUpRight size={13} aria-hidden="true" /> : <ArrowDownRight size={13} aria-hidden="true" />}
              {tile.value >= 0 ? 'Above last year' : 'Below last year'}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">{tile.cmpLabel}</span>
          </>
        ) : delta ? (
          <>
            <span className={`inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[12px] font-semibold ${TONE[tn]}`}>
              <Arrow size={13} aria-hidden="true" />{delta}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">{tile.cmpLabel}</span>
          </>
        ) : (
          <span className="text-[11px] text-slate-500 dark:text-slate-400">{tile.cmpNote || tile.cmpLabel}</span>
        )}
      </div>

      <div className="mt-2 space-y-0.5 text-[12px] text-slate-600 dark:text-slate-400">
        {lines.map((l) => <div key={l} className="truncate" title={l}>{l}</div>)}
      </div>

      <div className="mt-auto pt-2">
        <Sparkline tile={tile} />
        <div className="flex items-center gap-2">
          <div className="min-h-[16px] min-w-0 flex-1 text-[11px] text-slate-500 dark:text-slate-400 truncate" title={drv || tile.sparkLabel || ''}>
            {drv || tile.sparkLabel || ''}
          </div>
          {onWhy && (
            <span className="shrink-0 text-[11px] font-semibold text-blue-600 dark:text-blue-400 opacity-70 group-hover:opacity-100">
              Why? →
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function CcKpiTileSkeleton() {
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-sm animate-pulse">
      <div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-700" />
      <div className="mt-3 h-8 w-36 rounded bg-slate-200 dark:bg-slate-700" />
      <div className="mt-3 h-4 w-28 rounded bg-slate-100 dark:bg-slate-800" />
      <div className="mt-3 h-3 w-40 rounded bg-slate-100 dark:bg-slate-800" />
      <div className="mt-6 h-10 w-full rounded bg-slate-100 dark:bg-slate-800" />
    </div>
  );
}

export { CcKpiTile, CcKpiTileSkeleton };
export default CcKpiTile;
