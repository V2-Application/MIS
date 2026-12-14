import React, { useEffect, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Info, Minus } from 'lucide-react';
import { LineChart, Line, ResponsiveContainer, Tooltip, YAxis } from 'recharts';
import {
  inr, inrSmall, pct, signedPct, signed, count, qty, tileValue, tileDelta, tone, prettyMonth, prettyDate,
} from '../../lib/commandCenterFormat';
import { CC_KPI_HELP } from '../../config/commandCenterRegistry';
import { useMotionPrefs } from '../../lib/motionPrefs';
import useCountUp from '../hud/useCountUp';
import ProgressRing from '../hud/ProgressRing';
import Skeleton from '../hud/Skeleton';

/* One hero tile: label · compact value (counts up on load) · signed delta vs a NAMED compare,
   coloured by direction x whether up is good (the server decides "good") · context lines ·
   the biggest driver one level down · a 13-point sparkline, grey with the current period in the
   accent. Status colour sits on the delta only, always with an arrow and text - never alone.
   V2 Retail look: a clean white card on a hairline, a large tabular Jost value, a red / emerald
   delta pill, a thin charcoal sparkline with the current period dotted in V2 red, and a red / gold
   ring for the achievement-type tiles (it only draws the tile's own value - nothing new computed). */

const TONE = {
  good: 'text-success bg-success/10 border-success/30',
  bad: 'text-danger bg-danger/10 border-danger/30',
  neutral: 'text-content-secondary bg-subtle border-line',
};
const RING_TONE = { good: 'success', bad: 'brand', neutral: 'gold' };
// Tiles whose value is a 0-1 share where a ring reads naturally (plan achievement, GM %).
const RING_KEYS = new Set(['plan_ach', 'gm_pct']);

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
    <div className="rounded-md border border-line bg-card px-2.5 py-1.5 text-[11px] shadow-glow-2">
      <div className="hud-label !text-[10px]">{daily ? prettyDate(p.p, { year: false }) : prettyMonth(p.p)}</div>
      <div className="font-hud text-[13px] font-semibold tabular-nums text-content">{sparkFmt(tile, p.v)}</div>
    </div>
  );
}

// SVG attributes cannot read CSS variables, so the line paints in currentColor (set by the
// wrapper's text colour) and the dots carry the theme colour through a style.
const DOT_STYLE = { fill: 'rgb(var(--c-brand))', stroke: 'rgb(var(--c-bg-card))' };

function Sparkline({ tile }) {
  const data = tile.spark || [];
  if (!data.length) return <div className="h-10" />;
  const last = data.length - 1;
  return (
    <div className="relative h-10 -mx-1 text-content/55" aria-label={tile.sparkLabel}>
      <span aria-hidden="true" className="pointer-events-none absolute inset-x-1 bottom-0.5 h-px bg-line" />
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 4, right: 6, bottom: 2, left: 6 }}>
          <YAxis hide domain={['dataMin', 'dataMax']} />
          <Tooltip content={<SparkTip tile={tile} />} cursor={{ stroke: 'currentColor', strokeWidth: 1, strokeDasharray: '2 2' }} />
          <Line type="monotone" dataKey="v" stroke="currentColor" strokeWidth={1.25} connectNulls={false} isAnimationActive={false}
                dot={(p) => (p.index === last && p.value !== null
                  ? <circle key="last" cx={p.cx} cy={p.cy} r={3.5} strokeWidth={2} style={DOT_STYLE} />
                  : <g key={p.index} />)}
                activeDot={(p) => <circle key="active" cx={p.cx} cy={p.cy} r={4} strokeWidth={2} style={DOT_STYLE} />} />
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
  const { motionOK } = useMotionPrefs();
  // Count up from 0 on first paint (only when motion is allowed), then from the last shown value.
  // useCountUp lands on EXACTLY tile.value, so the settled text is tileValue(tile), unchanged.
  const [armed, setArmed] = useState(false);
  useEffect(() => { setArmed(true); }, []);
  const countable = typeof tile.value === 'number' && Number.isFinite(tile.value);
  const animated = useCountUp(countable ? (motionOK && !armed ? 0 : tile.value) : 0, { duration: 650 });
  const shown = tileValue({ ...tile, value: countable ? animated : tile.value });
  const finalText = tileValue(tile);
  const delta = tileDelta(tile);
  const tn = tone(tile.good);
  const Arrow = tile.delta === null || tile.delta === undefined || tile.delta === 0
    ? Minus : tile.delta > 0 ? ArrowUpRight : ArrowDownRight;
  const lines = subLines(tile).filter(Boolean);
  const drv = driverLine(tile);
  const ring = countable && !tile.na && RING_KEYS.has(tile.key);

  return (
    <div role={onWhy ? 'button' : undefined} tabIndex={onWhy ? 0 : undefined}
         onClick={onWhy} onKeyDown={(e) => { if (onWhy && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onWhy(); } }}
         aria-label={onWhy ? `${tile.label} - why did it move?` : undefined}
         className={`hud-panel group flex flex-col rounded-xl p-4 text-content-body
                     transition-[box-shadow,border-color,transform] duration-base ease-premium hover:!shadow-glow-2
                     ${motionOK ? 'hover:-translate-y-0.5' : ''}
                     ${onWhy ? 'cursor-pointer hover:!border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50' : ''}
                     ${hero ? '!shadow-glow-1' : ''}`}>
      {hero && <span aria-hidden="true" className="pointer-events-none absolute left-4 top-0 h-[2px] w-10 bg-[#E31E25]" />}
      <div className="flex items-start justify-between gap-2">
        <div className="hud-label min-w-0 leading-5">{tile.label}</div>
        <span className="text-content-muted transition-colors hover:text-brand cursor-help"
              title={CC_KPI_HELP[tile.key] || ''} aria-label={`About ${tile.label}`}>
          <Info size={14} />
        </span>
      </div>

      <div className="mt-1 flex items-center justify-between gap-3">
        <div className={`hm-big min-w-0 font-hud font-medium tabular-nums leading-tight tracking-tight text-content ${hero ? 'text-[36px]' : 'text-[30px]'}`}>
          <span className="sr-only">{finalText}</span>
          <span aria-hidden="true">{shown}</span>
        </div>
        {ring && (
          <span aria-hidden="true" className="shrink-0">
            <ProgressRing value={tile.value} max={1} size={44} stroke={4} tone={RING_TONE[tn]} label={null} />
          </span>
        )}
      </div>

      <div className="mt-1 min-h-[24px] flex flex-wrap items-center gap-x-2 gap-y-1">
        {tile.na ? (
          <span className="text-[12px] text-warning">{tile.na}</span>
        ) : tile.key === 'lfl_growth' && typeof tile.value === 'number' ? (
          <>
            <span className={`inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 font-hud text-[12.5px] font-semibold tracking-wide ${TONE[tn]}`}>
              {tile.value >= 0 ? <ArrowUpRight size={13} aria-hidden="true" /> : <ArrowDownRight size={13} aria-hidden="true" />}
              {tile.value >= 0 ? 'Above last year' : 'Below last year'}
            </span>
            <span className="text-[11px] text-content-muted">{tile.cmpLabel}</span>
          </>
        ) : delta ? (
          <>
            <span className={`inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 font-hud text-[12.5px] font-semibold tabular-nums tracking-wide ${TONE[tn]}`}>
              <Arrow size={13} aria-hidden="true" />{delta}
            </span>
            <span className="text-[11px] text-content-muted">{tile.cmpLabel}</span>
          </>
        ) : (
          <span className="text-[11px] text-content-muted">{tile.cmpNote || tile.cmpLabel}</span>
        )}
      </div>

      <div className="mt-2 space-y-0.5 text-[12px] text-content-secondary">
        {lines.map((l) => <div key={l} className="truncate" title={l}>{l}</div>)}
      </div>

      <div className="mt-auto pt-2">
        <Sparkline tile={tile} />
        <div className="flex items-center gap-2">
          <div className="min-h-[16px] min-w-0 flex-1 text-[11px] text-content-muted truncate" title={drv || tile.sparkLabel || ''}>
            {drv || tile.sparkLabel || ''}
          </div>
          {onWhy && (
            <span className="shrink-0 font-hud text-[11.5px] font-medium uppercase tracking-[0.16em] text-brand opacity-80 group-hover:opacity-100 group-focus-visible:opacity-100">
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
    <div className="hud-panel rounded-xl p-4" aria-hidden="true">
      <Skeleton w={96} h={10} />
      <Skeleton w={144} h={30} rounded="md" className="mt-3" />
      <Skeleton w={112} h={16} className="mt-3" />
      <Skeleton w={160} h={10} className="mt-3" />
      <Skeleton h={40} rounded="md" className="mt-6" />
    </div>
  );
}

export { CcKpiTile, CcKpiTileSkeleton };
export default CcKpiTile;
