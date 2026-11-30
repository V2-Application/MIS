/* Command Center formatting - Indian units, signed deltas, tone by KPI direction.
   Plain .js on purpose: a .jsx must export components only (HMR boundary rule). */

const nf = (d) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d });

export function inr(v, { digits = 1 } = {}) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  const a = Math.abs(n);
  const s = n < 0 ? '−' : '';
  if (a >= 1e7) return `${s}₹${nf(digits).format(a / 1e7)} Cr`;
  if (a >= 1e5) return `${s}₹${nf(digits).format(a / 1e5)} L`;
  return `${s}₹${nf(0).format(a)}`;
}

export const inrSmall = (v) => (v === null || v === undefined ? '—' : `₹${nf(0).format(Number(v))}`);

export const count = (v, d = 0) => (v === null || v === undefined ? '—' : nf(d).format(Number(v)));

export function qty(v) {
  if (v === null || v === undefined) return '—';
  const a = Math.abs(Number(v));
  if (a >= 1e7) return `${nf(2).format(a / 1e7)} Cr pcs`;
  if (a >= 1e5) return `${nf(1).format(a / 1e5)} L pcs`;
  return `${nf(0).format(a)} pcs`;
}

export const pct = (v, d = 1) => (v === null || v === undefined ? '—' : `${nf(d).format(Number(v) * 100)}%`);

export function signedPct(v, d = 1) {
  if (v === null || v === undefined) return '—';
  const n = Number(v) * 100;
  return `${n > 0 ? '+' : n < 0 ? '−' : '±'}${nf(d).format(Math.abs(n))}%`;
}

export function signed(v, unit, d = 0) {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : n < 0 ? '−' : '±'}${nf(d).format(Math.abs(n))}${unit}`;
}

/** The tile's headline value, by its unit. */
export function tileValue(t) {
  if (t.value === null || t.value === undefined) return '—';
  switch (t.unit) {
    case 'inr': return inr(t.value);
    case 'inr_small': return inrSmall(t.value);
    case 'pct': return t.key === 'lfl_growth' ? signedPct(t.value) : pct(t.value);
    case 'days': return `${count(t.value)} days`;
    default: return count(t.value);
  }
}

/** The tile's delta badge text, by its delta unit. */
export function tileDelta(t) {
  if (t.delta === null || t.delta === undefined) return null;
  switch (t.deltaUnit) {
    case 'pct': return signedPct(t.delta);
    case 'pp': return signed(t.delta * 100, ' pts', 1);
    case 'bps': return signed(t.delta, ' bps');
    case 'days': return signed(t.delta, ' days', 1);
    default: return String(t.delta);
  }
}

/** 'good' | 'bad' | 'neutral' - the server already applied the KPI's direction. */
export const tone = (good) => (good === true ? 'good' : good === false ? 'bad' : 'neutral');

export function prettyDate(iso, { year = true } = {}) {
  if (!iso) return '—';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', ...(year ? { year: 'numeric' } : {}) });
}

export function prettyMonth(iso) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
}

export function prettyTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/* Action Tracker KPIs: how to print each tracked metric, and whether a move is an improvement. */
const METRIC_KIND = {
  excessV: ['inr', -1], nosaleV: ['inr', -1], overduePoV: ['inr', -1], stockGapV: ['inr', 1], demandGapV: ['inr', 1],
  deltaV: ['inr', 1], saleV: ['inr', 1], lflGrowth: ['spct', 1], growth: ['spct', 1], planAch: ['pct', 1],
  gmPct: ['pct', 1], discPct: ['pct', -1], cover: ['days', -1], psf: ['psf', 1],
};

export const METRIC_LABEL = {
  excessV: 'Excess stock', nosaleV: 'No-sale stock', overduePoV: 'Overdue PO', stockGapV: 'Plan gap (stock)',
  demandGapV: 'Plan gap (demand)', deltaV: 'Sale change', saleV: 'Net sale', lflGrowth: 'LFL growth',
  growth: 'Growth', planAch: 'Sale vs plan', gmPct: 'GM %', discPct: 'Discount %', cover: 'Stock cover', psf: 'Sale / sq ft',
};

export function metricFmt(metric, v) {
  if (v === null || v === undefined) return '—';
  const [kind] = METRIC_KIND[metric] || ['num'];
  if (kind === 'inr') return inr(v);
  if (kind === 'spct') return signedPct(v);
  if (kind === 'pct') return pct(v);
  if (kind === 'days') return `${count(v)} days`;
  if (kind === 'psf') return inrSmall(v);
  return count(v, 2);
}

/** true = better than at creation, false = worse, null = unchanged / unknown. */
export function metricBetter(metric, base, now) {
  if (base === null || base === undefined || now === null || now === undefined) return null;
  const dir = (METRIC_KIND[metric] || [null, 1])[1];
  const d = (now - base) * dir;
  if (Math.abs(now - base) <= Math.abs(base) * 1e-6) return null;
  return d > 0;
}

/** Format a report cell by the field's kind (see CC_REPORT_FIELDS). */
export function fieldFmt(kind, v) {
  if (v === null || v === undefined) return '—';
  switch (kind) {
    case 'inr': return inr(v);
    case 'spct': return signedPct(v);
    case 'pct': return pct(v);
    case 'bps': return signed(v, ' bps');
    case 'days': return `${count(v)} d`;
    case 'psf': return inrSmall(v);
    case 'num': return Number(v).toFixed(2);
    default: return count(v);
  }
}

/** Hand a downloaded Blob to the browser as a file. */
export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
