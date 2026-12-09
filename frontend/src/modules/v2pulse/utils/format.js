/* Number and date formatting - the same rules as V2Pulse's report canvas, so a figure reads the
   same in both apps:
     full     12,34,567 (Indian grouping), 2 decimals for fractions, ₹ for 'inr', 45.6% for 'pct'
     compact  1.23 Cr / 4.56 L / 7.8 K (KPI cards and chart labels)
     dates    09-Dec-2026, a month grain as Dec-2026, a week day as Mon */

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const nf = (dec) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const NF0 = nf(0), NF1 = nf(1), NF2 = nf(2);
const fixed = (n, dec) => (dec === 0 ? NF0 : dec === 1 ? NF1 : NF2).format(n);

export const isNum = (v) => v !== null && v !== undefined && v !== '' && !Number.isNaN(Number(v)) && typeof v !== 'boolean';

/** A measure value in full. */
export function fmtNum(v, format) {
  if (v === null || v === undefined || v === '') return '—';
  if (format === 'text' || format === 'link') return String(v);
  if (format === 'date') return fmtDate(v);
  const n = Number(v);
  if (Number.isNaN(n)) return String(v);
  if (format === 'pct' || format === 'percent') return `${(n * 100).toFixed(1)}%`;
  const s = fixed(n, Number.isInteger(n) ? 0 : 2);
  return (format === 'inr' || format === 'currency') ? `₹${s}` : s;
}

/** A measure value in short form (KPI cards, chart axes). */
export function fmtCompact(v, format) {
  if (v === null || v === undefined || v === '') return '—';
  if (format === 'text' || format === 'link' || format === 'date') return fmtNum(v, format);
  const n = Number(v);
  if (Number.isNaN(n)) return String(v);
  if (format === 'pct' || format === 'percent') return `${(n * 100).toFixed(Math.abs(n) < 0.1 ? 1 : 0)}%`;
  const a = Math.abs(n);
  const trim = (s) => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
  const s = a >= 1e7 ? `${trim((n / 1e7).toFixed(a >= 1e9 ? 0 : 2))} Cr`
    : a >= 1e5 ? `${trim((n / 1e5).toFixed(2))} L`
    : a >= 1e3 ? `${trim((n / 1e3).toFixed(1))} K`
    : fixed(n, Number.isInteger(n) ? 0 : 1);
  return (format === 'inr' || format === 'currency') ? `₹${s}` : s;
}

/** A date (ISO text) for a given time grain. */
export function fmtDate(v, grain) {
  if (v === null || v === undefined || v === '') return '(blank)';
  if (grain === 'dow') return DOW[Number(v)] || String(v);
  const s = String(v).slice(0, 10);
  const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  if (!y || !m) return String(v);
  if (grain === 'month') return `${MON[m - 1]}-${y}`;
  if (grain === 'year') return String(y);
  if (grain === 'quarter') return `Q${Math.floor((m - 1) / 3) + 1}-${y}`;
  if (grain === 'fy') return `FY${String(m >= 4 ? y + 1 : y).slice(2)}`;
  if (grain === 'fq') { const fm = (m + 8) % 12; return `FQ${Math.floor(fm / 3) + 1}-FY${String(m >= 4 ? y + 1 : y).slice(2)}`; }
  return `${String(d).padStart(2, '0')}-${MON[m - 1]}-${y}`;
}

/** A dimension cell. */
export function fmtDim(v, col) {
  if (v === null || v === undefined || v === '') return '(blank)';
  if (col?.grain || col?.type === 'date') return fmtDate(v, col.grain);
  return String(v);
}

/** A master cell by column type. */
export function fmtCell(v, type) {
  if (v === null || v === undefined || v === '') return '';
  if (type === 'number') return isNum(v) ? fixed(Number(v), Number.isInteger(Number(v)) ? 0 : 2) : String(v);
  if (type === 'date') return fmtDate(v);
  if (type === 'datetime') {
    const s = String(v);
    return `${fmtDate(s)} ${s.slice(11, 16)}`.trim();
  }
  if (type === 'bool') return v === true || v === 'true' ? 'Yes' : v === false || v === 'false' ? 'No' : String(v);
  return String(v);
}

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Date-range presets of V2Pulse's range slicers -> [from, to] (yyyy-mm-dd). */
export const RANGE_PRESETS = [
  { key: 'today', label: 'Today' }, { key: 'yesterday', label: 'Yesterday' }, { key: 'last7', label: 'Last 7 days' },
  { key: 'mtd', label: 'This month' }, { key: 'last_month', label: 'Last month' }, { key: 'fytd', label: 'This FY (Apr-)' },
];

export function presetRange(key, now = new Date()) {
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const add = (n) => new Date(t.getFullYear(), t.getMonth(), t.getDate() + n);
  switch (key) {
    case 'today': return [ymd(t), ymd(t)];
    case 'yesterday': return [ymd(add(-1)), ymd(add(-1))];
    case 'last7': return [ymd(add(-7)), ymd(add(-1))];
    case 'mtd': return [ymd(new Date(t.getFullYear(), t.getMonth(), 1)), ymd(t)];
    case 'last_month': return [ymd(new Date(t.getFullYear(), t.getMonth() - 1, 1)), ymd(new Date(t.getFullYear(), t.getMonth(), 0))];
    case 'fytd': {
      const fy = t.getMonth() >= 3 ? t.getFullYear() : t.getFullYear() - 1;
      return [ymd(new Date(fy, 3, 1)), ymd(t)];
    }
    default: return null;
  }
}
