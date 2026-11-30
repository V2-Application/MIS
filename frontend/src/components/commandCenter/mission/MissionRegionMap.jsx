import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Map as MapIcon, MapPinOff, Minus } from 'lucide-react';
import HudCard from '../../hud/HudCard';
import Tabs from '../../hud/Tabs';
import Tooltip from '../../hud/Tooltip';
import Skeleton from '../../hud/Skeleton';
import EmptyState from '../../hud/EmptyState';
import ErrorState from '../../hud/ErrorState';
import { getCcRows } from '../../../services/commandCenterApi';
import { count, inr, pct, signedPct } from '../../../lib/commandCenterFormat';

/* Command Center - territory heat map (Phase 4, UI only).

   Props: { asOf, win, cmp, cohort, filters, onPick(row) }
   Reads GET /ceo/rows at one geography level (Zone / Region / State) inside the page's current
   filters. One tile per row: tile SIZE buckets by the row's sale relative to the largest row,
   tile COLOUR is a diverging scale on the API's `growth` (red below zero, slate near zero, cyan
   above). Colour never travels alone - every tile prints the signed % and an arrow.
   Nothing here computes a business number; it only ranks / sizes / colours returned fields. */

const LEVELS = [
  { id: 'ZONE', label: 'Zone' },
  { id: 'REG', label: 'Region' },
  { id: 'STATE', label: 'State' },
];
const MAX_TILES = 60;
const SCALE = 0.25;            // |growth| at which the colour saturates (25%)
const NEUTRAL_BAND = 0.005;    // within ±0.5% reads as flat

/** Tile background for a growth fraction: alpha ramps with magnitude, hue by sign - V2 red tints
 *  below zero, a sand (gold-tinted ivory) tile when flat, emerald tints above zero. --heat-k
 *  (hud.css) tones the tints down in Evening so the ivory type keeps its contrast. */
function heat(g) {
  if (g === null || g === undefined || Number.isNaN(Number(g))) {
    return { background: 'repeating-linear-gradient(135deg, rgb(var(--c-border) / 0.35) 0 6px, transparent 6px 12px)' };
  }
  const n = Number(g);
  if (Math.abs(n) < NEUTRAL_BAND) return { backgroundColor: 'rgb(var(--c-cyan) / 0.12)' };
  const t = Math.min(1, Math.abs(n) / SCALE);
  const a = (0.12 + t * 0.48).toFixed(3);
  return { backgroundColor: `rgb(var(${n < 0 ? '--c-brand' : '--c-success'}) / calc(${a} * var(--heat-k, 1)))` };
}

/** Size bucket from the row's sale vs the biggest row in view. */
function sizeCls(ratio) {
  if (ratio >= 0.6) return 'col-span-2 row-span-2';
  if (ratio >= 0.3) return 'col-span-2';
  return '';
}

function errStatus(e) { return e?.response?.status; }
function errText(e) {
  const d = e?.response?.data;
  return (d && (d.error || d.detail || d.message)) || e?.message || '';
}

function Tile({ r, ratio, onPick }) {
  const g = r.growth;
  const has = g !== null && g !== undefined;
  const Arrow = !has || Math.abs(g) < NEUTRAL_BAND ? Minus : g > 0 ? ArrowUpRight : ArrowDownRight;
  const big = ratio >= 0.6;
  const tip = (
    <div className="space-y-0.5">
      <div className="font-semibold text-content">{r.label}</div>
      <div className="grid grid-cols-[auto_auto] gap-x-3 hud-num">
        <span className="text-content-muted">Net sale</span><span className="text-right">{inr(r.saleV)}</span>
        <span className="text-content-muted">Growth</span><span className="text-right">{has ? signedPct(g) : '—'}</span>
        {r.share !== null && r.share !== undefined && (<><span className="text-content-muted">Share</span><span className="text-right">{pct(r.share)}</span></>)}
        {r.gmPct !== null && r.gmPct !== undefined && (<><span className="text-content-muted">GM %</span><span className="text-right">{pct(r.gmPct)}</span></>)}
        {r.sellThru !== null && r.sellThru !== undefined && (<><span className="text-content-muted">Sell-thru</span><span className="text-right">{pct(r.sellThru, 0)}</span></>)}
        {r.cover !== null && r.cover !== undefined && (<><span className="text-content-muted">Cover</span><span className="text-right">{count(r.cover)} d</span></>)}
      </div>
    </div>
  );
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        onClick={() => onPick?.(r)}
        aria-label={`${r.label}: net sale ${inr(r.saleV)}, growth ${has ? signedPct(g) : 'not available'}. Open.`}
        className={`group relative flex min-w-0 flex-col justify-between overflow-hidden rounded-lg border border-line/70 p-2 text-left transition-[border-color,box-shadow] duration-fast hover:border-content/40 hover:shadow-glow-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-offset-1 focus-visible:ring-offset-card ${sizeCls(ratio)}`}
        style={heat(g)}
      >
        <span className={`block truncate font-hud font-semibold leading-tight text-content ${big ? 'text-[15px]' : 'text-[12.5px]'}`}>{r.label}</span>
        <span className="mt-1 flex items-end justify-between gap-1">
          <span className={`hud-num truncate text-content-body ${big ? 'text-[14px]' : 'text-[11.5px]'}`}>{inr(r.saleV)}</span>
          <span className={`inline-flex shrink-0 items-center gap-0.5 rounded-full bg-card/85 px-1.5 font-hud font-semibold leading-5 text-content hud-num ${big ? 'text-[13px]' : 'text-[11px]'}`}>
            <Arrow size={big ? 13 : 11} aria-hidden="true" />
            {has ? signedPct(g) : 'n/a'}
          </span>
        </span>
      </button>
    </Tooltip>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-content-muted" aria-label="Colour scale: growth">
      <span className="hud-label !text-[10px]">Growth</span>
      <span className="inline-flex items-center gap-1.5">
        <span className="hud-num">≤ −25%</span>
        <span aria-hidden="true" className="h-2 w-28 rounded-full border border-line/70"
          style={{ background: 'linear-gradient(90deg, rgb(var(--c-brand) / 0.6), rgb(var(--c-brand) / 0.12) 45%, rgb(var(--c-cyan) / 0.12) 50%, rgb(var(--c-success) / 0.12) 55%, rgb(var(--c-success) / 0.6))' }} />
        <span className="hud-num">≥ +25%</span>
      </span>
      <span className="inline-flex items-center gap-1">
        <span aria-hidden="true" className="h-2.5 w-4 rounded-sm border border-line/70" style={heat(null)} /> no compare
      </span>
      <span>Tile size = net sale</span>
    </div>
  );
}

function MissionRegionMap({ asOf, win, cmp, cohort, filters, onPick }) {
  const [level, setLevel] = useState('REG');
  const [state, setState] = useState({ loading: true, data: null, error: null });
  const [nonce, setNonce] = useState(0);
  const fKey = JSON.stringify(filters || {});

  useEffect(() => {
    let live = true;
    setState((s) => ({ loading: true, data: s.data, error: null }));
    getCcRows({ asof: asOf, level, win, cmp, cohort, ...JSON.parse(fKey) })
      .then((d) => { if (live) setState({ loading: false, data: d, error: null }); })
      .catch((e) => { if (live) setState({ loading: false, data: null, error: e }); });
    return () => { live = false; };
  }, [asOf, level, win, cmp, cohort, fKey, nonce]);

  const rows = useMemo(() => {
    const r = [...(state.data?.rows || [])];
    r.sort((a, b) => (b.saleV || 0) - (a.saleV || 0));   // presentation order: biggest first
    return r;
  }, [state.data]);
  const shown = rows.slice(0, MAX_TILES);
  const rest = rows.length - shown.length;
  const maxSale = Math.max(1, ...shown.map((r) => Math.abs(r.saleV || 0)));
  const levelLabel = LEVELS.find((l) => l.id === level)?.label || level;

  let body;
  if (state.loading && !state.data) {
    body = (
      <div role="status" aria-busy="true" className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] auto-rows-[72px] gap-1.5 [grid-auto-flow:dense]">
        <span className="sr-only">Loading heat map…</span>
        {Array.from({ length: 12 }, (_, i) => (
          <Skeleton key={i} h="100%" rounded="md" className={i === 0 ? 'col-span-2 row-span-2' : i < 3 ? 'col-span-2' : ''} />
        ))}
      </div>
    );
  } else if (state.error) {
    body = errStatus(state.error) === 400 ? (
      <EmptyState compact icon={MapPinOff} title="Not available at this scope"
        message={errText(state.error) || `${levelLabel} tiles cannot be listed inside the current filter.`} />
    ) : (
      <ErrorState compact title="Heat map unavailable" message="The territory rows could not be loaded."
        error={errText(state.error)} onRetry={() => setNonce((n) => n + 1)} />
    );
  } else if (!shown.length) {
    body = <EmptyState compact title="No territories" message="Nothing sold or in stock for this selection." />;
  } else {
    body = (
      <>
        <div className={`grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] auto-rows-[72px] gap-1.5 [grid-auto-flow:dense] ${state.loading ? 'opacity-60' : ''}`}
          aria-busy={state.loading || undefined}>
          {shown.map((r) => (
            <Tile key={r.key} r={r} ratio={Math.abs(r.saleV || 0) / maxSale} onPick={onPick} />
          ))}
        </div>
        {rest > 0 && (
          <p className="mt-2 text-[11.5px] text-content-muted">
            +{count(rest)} smaller {levelLabel.toLowerCase()}{rest === 1 ? '' : 's'} not shown (top {MAX_TILES} by net sale).
          </p>
        )}
      </>
    );
  }

  return (
    <HudCard
      title="Territory heat map"
      subtitle={state.data?.cmpLabel ? `Growth ${state.data.cmpLabel} · ${count(rows.length)} ${levelLabel.toLowerCase()}${rows.length === 1 ? '' : 's'}` : `${levelLabel} view`}
      icon={MapIcon}
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <Tabs variant="pill" label="Heat map level" tabs={LEVELS} value={level} onChange={setLevel} />
        <Legend />
      </div>
      {body}
    </HudCard>
  );
}

export default MissionRegionMap;
