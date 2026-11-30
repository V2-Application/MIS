/* KpiTile - headline metric tile (V2 Retail: white card, large tabular number, delta chip).

   Props:
   - label (node), value (number), icon (lucide component or element)
   - format: fn(n) => string, or preset 'number' (default) | 'currency-inr' | 'percent'
             | 'compact' (3.4 L, 1.24 Cr) | 'compact-inr' (₹1.24 Cr); decimals (for presets)
   - delta (number, % change) → arrow + success/danger tone; invertDelta when down is good
   - deltaLabel (node, e.g. "vs LY")
   - sparkline (number[]), ring ({ value, max }) → ProgressRing on the right
   - tone: 'brand' (default) | 'cyan' | 'violet' | 'success' | 'warning' | 'danger'
   - loading (bool): skeleton blocks of the same size (no layout shift)
   - onClick: renders the tile as a <button> with a focus ring; className. */
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import HudCard, { renderIcon } from './HudCard';
import ProgressRing from './ProgressRing';
import Sparkline from './Sparkline';
import useCountUp from './useCountUp';

const nf = (d) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d });

export function compactIN(n, decimals) {
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (a >= 1e7) return `${sign}${nf(decimals ?? 2).format(a / 1e7)} Cr`;
  if (a >= 1e5) return `${sign}${nf(decimals ?? 1).format(a / 1e5)} L`;
  if (a >= 1e3) return `${sign}${nf(decimals ?? 1).format(a / 1e3)} K`;
  return `${sign}${nf(decimals ?? 0).format(a)}`;
}

export function formatKpi(n, format = 'number', decimals) {
  if (typeof format === 'function') return format(n);
  if (!Number.isFinite(n)) return '–';
  switch (format) {
    case 'currency-inr':
      return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: decimals ?? 0, minimumFractionDigits: decimals ?? 0 }).format(n);
    case 'percent': return `${nf(decimals ?? 1).format(n)}%`;
    case 'compact': return compactIN(n, decimals);
    case 'compact-inr': { const s = compactIN(n, decimals); return s.startsWith('-') ? `-₹${s.slice(1)}` : `₹${s}`; }
    default: return nf(decimals ?? 0).format(n);
  }
}

const ICON_TONE = {
  brand: 'bg-brand/10 text-brand', cyan: 'bg-neon-cyan/10 text-gold-ink', violet: 'bg-neon-violet/10 text-neon-violet',
  success: 'bg-success/10 text-success', warning: 'bg-warning/10 text-warning', danger: 'bg-danger/10 text-danger',
};

function Delta({ delta, invert, label }) {
  const flat = !delta;
  const good = flat ? null : (delta > 0) !== !!invert;
  const Icon = flat ? Minus : delta > 0 ? ArrowUpRight : ArrowDownRight;
  const cls = flat ? 'bg-subtle text-content-muted' : good ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger';
  const word = flat ? 'No change' : delta > 0 ? 'Up' : 'Down';
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <span className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-px font-hud font-semibold hud-num ${cls}`}>
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="sr-only">{word} </span>
        {nf(1).format(Math.abs(delta))}%
      </span>
      {label && <span className="text-content-muted">{label}</span>}
    </span>
  );
}

export default function KpiTile({
  label, value, format = 'number', decimals, delta, invertDelta = false, deltaLabel,
  sparkline, ring, icon, tone = 'brand', loading = false, onClick, className = '',
}) {
  const shownValue = useCountUp(loading ? 0 : value, { duration: 900 });
  const clickable = typeof onClick === 'function';
  const hasDelta = delta != null && Number.isFinite(Number(delta));

  return (
    <HudCard
      as={clickable ? 'button' : 'div'}
      type={clickable ? 'button' : undefined}
      onClick={clickable ? onClick : undefined}
      aria-busy={loading || undefined}
      padding="md"
      className={`group block w-full text-left transition-shadow duration-base hover:shadow-glow-1 ${clickable ? 'cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-base' : ''} ${className}`}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {icon && (
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${ICON_TONE[tone] || ICON_TONE.brand}`}>
                {renderIcon(icon, 'h-3.5 w-3.5')}
              </span>
            )}
            <span className="hud-label truncate">{label}</span>
          </div>
          {loading ? (
            <div aria-hidden="true">
              <div className="hud-skeleton mt-2 h-8 w-32" />
              <div className="hud-skeleton mt-2 h-4 w-20" />
            </div>
          ) : (
            <>
              <div className="mt-1 h-10 truncate font-hud text-[2rem] font-medium leading-10 tracking-tight text-content hud-num">
                {formatKpi(shownValue, format, decimals)}
              </div>
              <div className="h-5">{hasDelta && <Delta delta={Number(delta)} invert={invertDelta} label={deltaLabel} />}</div>
            </>
          )}
        </div>
        {ring && (loading
          ? <div className="hud-skeleton h-14 w-14 shrink-0 rounded-full" aria-hidden="true" />
          : <ProgressRing value={ring.value} max={ring.max ?? 100} size={56} stroke={5} tone={ring.tone || 'auto'} ariaLabel={typeof label === 'string' ? `${label} progress` : 'Progress'} />)}
      </div>
      {sparkline && sparkline.length > 1 && (
        <div className="mt-2 h-7">
          {loading
            ? <div className="hud-skeleton h-7 w-full" aria-hidden="true" />
            : <Sparkline data={sparkline} width={240} height={28} tone={tone} fluid className="h-7 w-full" />}
        </div>
      )}
    </HudCard>
  );
}
