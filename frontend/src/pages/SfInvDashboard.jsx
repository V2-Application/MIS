import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, LayoutDashboard, Search, X, Table2, BarChart3, ChevronDown, Hammer, Lightbulb,
         AlertTriangle, PackageX, TrendingUp, Warehouse, Info, HeartPulse, PieChart as PieIcon, Store,
         Layers, Zap, CheckCircle2, ArrowDownCircle, ArchiveX, Ruler } from 'lucide-react';
import toast from 'react-hot-toast';
import { Link } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, LineChart, Line,
         ScatterChart, Scatter, ZAxis, ReferenceLine, Cell, PieChart, Pie, RadialBarChart, RadialBar,
         PolarAngleAxis, AreaChart, Area, Treemap } from 'recharts';
import { getSfInvDashParams, getSfInvDashData, buildSfInvDash } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — INVENTORY ANALYTICS DASHBOARD. Stock (the Vertical Inventory (Article) slice) next
   to VBRP sale, per plant x OPTION (generic article + colour), stored per as-of date by ml-engine
   sf_inv_dash.py (BRONZE.MIS_INV_DASH_OPT).

   Laid out in tabs so each screen answers one question in plain words:
     Overview      the headline numbers, gauges and donuts - how much, where, how healthy, what sells
     Stock health  how long the shelf lasts, by cover bucket and division
     Mix           stock share vs sale share - division, segment, price band, zone
     Stores        cover vs sale per store, and the league table
     Size & colour the size curve, colour mix, colour x size grid and - per store and size - who is
                   short and who has too much (read from the store x option x SIZE table)
     Categories    a treemap of major categories coloured by health, and the table
     Act now       the option lists: out of stock with DC stock, dead on shelf, excess
   Clicking a division, zone, store or category anywhere filters the whole page on it. */

const CARD = 'bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700';
const FILTERS = [['ZONE', 'Zone'], ['STATE', 'State'], ['ST_TYP', 'Plant type'], ['ST_CD', 'Store'],
                 ['SEG', 'Segment'], ['DIV', 'Division'], ['SUB_DIV', 'Sub-division'], ['MJ', 'Major category'],
                 ['CLR_FAM', 'Colour'], ['CLR', 'Shade'], ['SZ', 'Size']];
const SERIES = {
  light: ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'],
  dark: ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767'],
};
// The four plain-language health groups (status colours, always shown with an icon + label).
const GROUPS = [
  { k: 'RUN', label: 'Running out', color: '#eda100', icon: ArrowDownCircle, desc: 'Less than 15 days of stock left at the current sale rate — replenish', b: ['C15'] },
  { k: 'OK', label: 'Healthy', color: '#12a36f', icon: CheckCircle2, desc: '15 to 60 days of stock — the right amount', b: ['C30', 'C60'] },
  { k: 'HIGH', label: 'Too much', color: '#3f7fd0', icon: Layers, desc: 'Selling, but more than 60 days of stock — slow down buying / transfer', b: ['C90', 'C180', 'C999'] },
  { k: 'NOT', label: 'Not selling', color: '#d23b3a', icon: ArchiveX, desc: 'No sale at that store in the last 30 days (slow) or 90 days (dead) — markdown / move', b: ['SLOW', 'DEAD'] },
];
// The detailed buckets inside them.
const BUCKETS = [
  ['C15', '< 15 days', '#eda100'], ['C30', '15–30 days', '#34c38f'], ['C60', '30–60 days', '#0f9f6e'],
  ['C90', '60–90 days', '#8fb8ec'], ['C180', '90–180 days', '#4a86d4'], ['C999', '> 180 days', '#1f4f9a'],
  ['SLOW', 'Slow · no sale 30 d', '#f08a89'], ['DEAD', 'Dead · no sale 90 d', '#c0302f'],
];
const BK = Object.fromEntries(BUCKETS.map(b => [b[0], b]));
const PB = { P0: '< 200', P200: '200–400', P400: '400–700', P700: '700–1,000', P1000: '1,000–1,500', P1500: '1,500+', PNA: 'no MAP' };
const PB_ORDER = ['P0', 'P200', 'P400', 'P700', 'P1000', 'P1500', 'PNA'];
const WHERE = [['SV', 'Store shelf'], ['TR_V', 'In transit'], ['PIPE_V', 'Pipeline (PTL / PRD)'], ['DC_V', 'DC'], ['HUB_V', 'Hub']];
const TABS = [['overview', 'Overview', LayoutDashboard], ['health', 'Stock health', HeartPulse], ['mix', 'Mix', PieIcon],
              ['size', 'Size & colour', Ruler], ['stores', 'Stores', Store], ['cats', 'Categories', Layers], ['act', 'Act now', Zap]];

// Colour families (ml-engine _FAMILIES) drawn in their own colour, so the colour charts read at a glance.
const FAM_COLORS = { BLACK: '#1f2328', WHITE: '#f4f4f2', GREY: '#9aa1ab', BLUE: '#2f64c8', RED: '#c62828', PINK: '#e76fa3',
  PURPLE: '#7e57c2', GREEN: '#2e8b3e', YELLOW: '#eec13a', ORANGE: '#f07c1b', BROWN: '#8a5a3b', BEIGE: '#d8c19b',
  MULTI: '#a78bfa', OTHER: '#94a3b8', '(blank)': '#cbd5e1' };
const famColor = (f) => FAM_COLORS[f] || '#94a3b8';
const FAM_WORDS = [['MULTI', ['ASSORT', 'MULTI', 'MIX', 'PRINT', 'CHECK', 'STRIPE']],
  ['BEIGE', ['OFF WHITE', 'OFFWHITE', 'CREAM', 'BEIGE', 'IVORY', 'FAWN', 'SAND', 'STONE', 'NUDE', 'SKIN', 'ECRU', 'ALMND', 'ALMOND']],
  ['BLACK', ['BLACK', 'BLK', 'ONYX']], ['WHITE', ['WHITE']],
  ['GREY', ['GREY', 'GRAY', 'GRY', 'CHARCOAL', 'CHRCOL', 'ASH', 'SILVER', 'SMOKE', 'ANTHRA', 'ANTRA', 'SLATE']],
  ['BLUE', ['BLUE', 'NAVY', 'DENIM', 'INDIGO', 'TEAL', 'TURQ', 'AQUA', 'CYAN', 'FIROZI', 'SKY']],
  ['RED', ['RED', 'MAROON', 'WINE', 'RUST', 'BURGUNDY', 'CHERRY', 'CORAL']], ['PINK', ['PINK', 'ROSE', 'PEACH', 'MAGENTA', 'FUCHSIA', 'ONION', 'RANI']],
  ['PURPLE', ['PURPLE', 'VIOLET', 'LAVENDER', 'LILAC', 'MAUVE', 'PLUM']],
  ['GREEN', ['GREEN', 'GRN', 'OLIVE', 'MINT', 'LIME', 'PISTA', 'PASTA', 'MEHNDI', 'SAGE', 'BOTTLE']],
  ['YELLOW', ['YELLOW', 'MUSTARD', 'LEMON', 'GOLD']], ['ORANGE', ['ORANGE', 'SAFFRON', 'TANGERINE']],
  ['BROWN', ['BROWN', 'BRW', 'BRN', 'KHAKI', 'KHAKHI', 'TAN', 'COFFEE', 'CHOCO', 'CACAO', 'CAMEL', 'MOCHA', 'COPPER']]];
const famOfShade = (c) => { const u = String(c || '').toUpperCase(); return (FAM_WORDS.find(([, w]) => w.some(x => u.includes(x))) || ['OTHER'])[0]; };
const Swatch = ({ fam }) => (
  <span className="inline-block w-2.5 h-2.5 rounded-full shrink-0 border border-gray-300 dark:border-gray-600" style={{ background: famColor(fam) }} />
);
// Size order: numbers ascending (28, 30 ... / 2-3Y by the first number), then letter sizes XXS..5XL, then the rest.
const LETTER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL', '4XL', '5XL', '6XL'];
const sizeKey = (sz) => {
  const u = String(sz || '').toUpperCase().trim();
  const li = LETTER.indexOf(u);
  if (li >= 0) return 10000 + li;
  const n = parseFloat(u);
  if (!Number.isNaN(n)) return n;
  return 20000;
};

// Indian short form.
const short = (n, dp = 1) => {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const v = Number(n), a = Math.abs(v);
  if (a >= 1e7) return `${(v / 1e7).toLocaleString('en-IN', { maximumFractionDigits: dp })} Cr`;
  if (a >= 1e5) return `${(v / 1e5).toLocaleString('en-IN', { maximumFractionDigits: dp })} L`;
  if (a >= 1e3) return `${(v / 1e3).toLocaleString('en-IN', { maximumFractionDigits: dp })} K`;
  return v.toLocaleString('en-IN', { maximumFractionDigits: 0 });
};
const rs = (n) => (n === null || n === undefined ? '—' : `₹ ${short(n)}`);
const full = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
const pctv = (a, b) => (b ? (a / b) * 100 : null);
const pct = (v, dp = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(dp)}%`);
const days = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v)} d`);
// Derived per-row measures - the same formulas the tiles use, for any slice (total, division, store, MJ).
const derive = (r) => {
  const rate = (r.ST30_Q || 0) / 30;
  return {
    cover: rate > 0 ? r.SQ / rate : null,
    st: pctv(r.ST30_Q, (r.ST30_Q || 0) + (r.SQ || 0)),
    oos: pctv(r.OOS_N, r.SELL_N),
    deadPct: pctv((r.DEAD_V || 0) + (r.SLOW_V || 0), r.SV),
    exPct: pctv(r.EXV, r.SV),
    gm: pctv(r.S90_GM, r.S90_V),
  };
};
// One health group per slice, for colouring a treemap tile / a table cell.
const healthOf = (r, target) => {
  if (r.deadPct !== null && r.deadPct >= 50) return GROUPS[3];
  if (r.cover === null) return r.SV > 0 ? GROUPS[3] : null;
  if (r.cover < 15) return GROUPS[0];
  if (r.cover > target) return GROUPS[2];
  return GROUPS[1];
};

function useDark() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const o = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => o.disconnect();
  }, []);
  return dark;
}

function MultiSelect({ label, options, names, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  const lbl = (o) => (names?.[o] ? `${o} · ${names[o]}` : o);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (t ? options.filter(o => lbl(o).toLowerCase().includes(t)) : options).slice(0, 300);
  }, [options, q, names]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (o) => onChange(value.includes(o) ? value.filter(x => x !== o) : [...value, o]);
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(v => !v)}
        className={`inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg border ${value.length
          ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-700'
          : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
        {label}{value.length > 0 && <span className="rounded-full bg-indigo-500 text-white px-1.5 text-[10px] font-semibold">{value.length}</span>}
        <ChevronDown size={11} />
      </button>
      {open && (
        <div className="absolute z-30 mt-1 w-72 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-lg">
          <div className="flex items-center gap-1 px-2 border-b border-gray-100 dark:border-gray-700">
            <Search size={12} className="text-gray-400" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={`${options.length} values`}
              className="w-full text-xs py-2 bg-transparent focus:outline-none" />
            {value.length > 0 && <button onClick={() => onChange([])} className="text-[10px] text-rose-600 whitespace-nowrap">clear</button>}
          </div>
          <div className="max-h-64 overflow-y-auto p-1">
            {shown.map(o => (
              <button key={o} onClick={() => toggle(o)}
                className="flex w-full items-center gap-2 text-xs px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
                <span className="truncate">{lbl(o)}</span>
              </button>
            ))}
            {!shown.length && <p className="text-[11px] text-gray-400 px-2 py-1">no match</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ label, value, sub, tone, hint, icon: Icon, accent }) {
  const toneCls = { bad: 'text-rose-600 dark:text-rose-400', warn: 'text-amber-600 dark:text-amber-400',
                    good: 'text-emerald-600 dark:text-emerald-400' }[tone] || 'text-gray-900 dark:text-gray-100';
  return (
    <div className={`${CARD} px-3 py-2.5 relative overflow-hidden`} title={hint}>
      {accent && <span className="absolute left-0 top-0 bottom-0 w-1" style={{ background: accent }} />}
      <p className="text-[10px] uppercase tracking-wide text-gray-500 flex items-center gap-1">
        {Icon && <Icon size={11} className="text-gray-400" />}{label}{hint && <Info size={9} className="text-gray-300" />}
      </p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${toneCls}`}>{value}</p>
      {sub && <p className="text-[10px] text-gray-400 mt-0.5 truncate">{sub}</p>}
    </div>
  );
}

function Panel({ title, note, children, table, right, className = '' }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <div className={`${CARD} p-3 min-w-0 ${className}`}>
      <div className="flex items-start gap-2 mb-2">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-gray-800 dark:text-gray-100">{title}</h2>
          {note && <p className="text-[11px] text-gray-500 dark:text-gray-400">{note}</p>}
        </div>
        <div className="ml-auto flex items-center gap-1 shrink-0">
          {right}
          {table && (
            <button onClick={() => setAsTable(v => !v)} title={asTable ? 'Show chart' : 'Show the numbers as a table'}
              className="p-1 rounded border border-gray-200 dark:border-gray-600 text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700">
              {asTable ? <BarChart3 size={13} /> : <Table2 size={13} />}
            </button>
          )}
        </div>
      </div>
      {asTable && table ? table : children}
    </div>
  );
}

/* Semicircle gauge: value on a 0..max scale, the arc coloured by the zone it falls in. zones =
   [[upTo, colour, word]] in ascending order. */
function Gauge({ title, value, max, display, zones, sub, hint, ink }) {
  const v = value === null || value === undefined || !Number.isFinite(value) ? null : value;
  const z = v === null ? null : zones.find(([upTo]) => v <= upTo) || zones[zones.length - 1];
  return (
    <div className={`${CARD} px-3 pt-2 pb-2.5 flex flex-col items-center`} title={hint}>
      <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300 self-start flex items-center gap-1">{title}{hint && <Info size={10} className="text-gray-300" />}</p>
      <div className="relative w-full" style={{ height: 96 }}>
        <ResponsiveContainer width="100%" height={130}>
          <RadialBarChart data={[{ v: v === null ? 0 : Math.min(v, max) }]} startAngle={180} endAngle={0}
            innerRadius="72%" outerRadius="100%" cy="75%" barSize={14}>
            <PolarAngleAxis type="number" domain={[0, max]} tick={false} />
            <RadialBar dataKey="v" cornerRadius={7} background={{ fill: ink.track }} fill={z ? z[1] : ink.track} isAnimationActive={false} />
          </RadialBarChart>
        </ResponsiveContainer>
        <div className="absolute inset-x-0 bottom-0 flex flex-col items-center">
          <span className="text-xl font-bold tabular-nums text-gray-900 dark:text-gray-100">{display}</span>
          {z && <span className="text-[10px] font-semibold" style={{ color: z[1] }}>{z[2]}</span>}
        </div>
      </div>
      {sub && <p className="text-[10px] text-gray-400 mt-1 text-center">{sub}</p>}
    </div>
  );
}

/* Donut with the total in the middle and a legend (value + share) beside it. data = [{name, value, color}] */
function Donut({ data, center, centerSub, ink, onClick, height = 190, fmt = rs }) {
  const tot = data.reduce((s, d) => s + Math.max(0, d.value || 0), 0);
  const shown = data.filter(d => d.value > 0);
  return (
    <div className="flex flex-col sm:flex-row items-center gap-3">
      <div className="relative shrink-0" style={{ width: height, height }}>
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={shown} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="98%" paddingAngle={1.5}
              stroke={ink.ring} strokeWidth={2} isAnimationActive={false} onClick={onClick ? (d) => onClick(d.payload || d) : undefined}
              cursor={onClick ? 'pointer' : undefined}>
              {shown.map(d => <Cell key={d.name} fill={d.color} />)}
            </Pie>
            <Tooltip contentStyle={{ background: ink.tip, border: `1px solid ${ink.grid}`, borderRadius: 8, fontSize: 11, color: ink.text }}
              formatter={(v, n) => [`${fmt(v)} · ${pct(pctv(v, tot))}`, n]} />
          </PieChart>
        </ResponsiveContainer>
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span className="text-base font-bold text-gray-900 dark:text-gray-100 tabular-nums">{center}</span>
          {centerSub && <span className="text-[10px] text-gray-400">{centerSub}</span>}
        </div>
      </div>
      <ul className="flex-1 min-w-0 space-y-1 w-full">
        {data.map(d => (
          <li key={d.name} onClick={onClick ? () => onClick(d) : undefined}
            className={`flex items-center gap-2 text-[11px] ${onClick ? 'cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/40 rounded px-1' : 'px-1'}`}>
            <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: d.color }} />
            <span className="truncate text-gray-600 dark:text-gray-300">{d.name}</span>
            <span className="ml-auto tabular-nums font-semibold text-gray-800 dark:text-gray-100">{fmt(d.value)}</span>
            <span className="w-11 text-right tabular-nums text-gray-400">{pct(pctv(d.value, tot), 0)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Sortable table; cols = [{k, h, v: row => value (sort key), f: row => display, num, cls: row => class}]
function SortTable({ rows, cols, initial, onRow, rowTitle, maxH = 'max-h-[28rem]', limit = 200 }) {
  const [sort, setSort] = useState(initial || { k: cols[0].k, dir: -1 });
  const sorted = useMemo(() => {
    const c = cols.find(x => x.k === sort.k) || cols[0];
    const val = c.v || (r => r[c.k]);
    return [...rows].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      return (x > y ? 1 : x < y ? -1 : 0) * sort.dir;
    }).slice(0, limit);
  }, [rows, cols, sort, limit]);
  return (
    <div className={`${maxH} overflow-auto`}>
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-gray-50 dark:bg-gray-900 z-10">
          <tr>{cols.map(c => (
            <th key={c.k} onClick={() => setSort(s => ({ k: c.k, dir: s.k === c.k ? -s.dir : (c.num ? -1 : 1) }))} title={c.t}
              className={`px-2 py-1.5 font-semibold text-gray-600 dark:text-gray-300 cursor-pointer select-none whitespace-nowrap ${c.num ? 'text-right' : 'text-left'}`}>
              {c.h}{sort.k === c.k ? (sort.dir < 0 ? ' ↓' : ' ↑') : ''}
            </th>
          ))}</tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
          {sorted.map((r, i) => (
            <tr key={i} onClick={onRow ? () => onRow(r) : undefined} title={rowTitle}
              className={`hover:bg-gray-50 dark:hover:bg-gray-700/40 ${onRow ? 'cursor-pointer' : ''}`}>
              {cols.map(c => (
                <td key={c.k} className={`px-2 py-1 whitespace-nowrap ${c.num ? 'text-right tabular-nums' : ''} ${c.cls ? c.cls(r) : 'text-gray-700 dark:text-gray-200'}`}>
                  {c.f ? c.f(r) : (r[c.k] ?? '—')}
                </td>
              ))}
            </tr>
          ))}
          {!sorted.length && <tr><td colSpan={cols.length} className="px-2 py-6 text-center text-gray-400">nothing here</td></tr>}
        </tbody>
      </table>
      {rows.length > limit && <p className="text-[10px] text-gray-400 px-2 py-1">showing {limit} of {rows.length} — sort or filter to narrow</p>}
    </div>
  );
}

// A health badge: icon + word, never colour alone.
const HealthBadge = ({ g }) => (g ? (
  <span className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
    style={{ background: `${g.color}22`, color: g.color }}><g.icon size={10} />{g.label}</span>
) : <span className="text-gray-400">—</span>);

const coverCls = (c, target) => (c === null ? 'text-gray-400'
  : c < 15 ? 'text-amber-600 dark:text-amber-400 font-semibold'
  : c > target * 2 ? 'text-rose-600 dark:text-rose-400 font-semibold'
  : c > target ? 'text-blue-600 dark:text-blue-400' : 'text-emerald-700 dark:text-emerald-400');
const badCls = (v, warn, bad) => (v === null ? 'text-gray-400' : v >= bad ? 'text-rose-600 dark:text-rose-400 font-semibold'
  : v >= warn ? 'text-amber-600 dark:text-amber-400' : 'text-gray-700 dark:text-gray-200');

// Treemap tile: name + value when the tile is big enough to hold them.
function TreeTile(props) {
  const { x, y, width, height, name, fill, value, onPick } = props;
  if (width <= 0 || height <= 0) return null;
  return (
    <g onClick={() => onPick && name && onPick(name)} style={{ cursor: onPick ? 'pointer' : 'default' }}>
      <rect x={x} y={y} width={width} height={height} fill={fill} stroke="#ffffff" strokeWidth={2} rx={3} />
      {width > 60 && height > 28 && (
        <>
          <text x={x + 5} y={y + 14} fill="#fff" fontSize={10} fontWeight={600}>{String(name).slice(0, Math.floor(width / 6.2))}</text>
          <text x={x + 5} y={y + 26} fill="#ffffffcc" fontSize={9}>{rs(value)}</text>
        </>
      )}
    </g>
  );
}

export default function SfInvDashboard() {
  const dark = useDark();
  const pal = dark ? SERIES.dark : SERIES.light;
  const ink = dark ? { axis: '#9ca3af', grid: '#374151', text: '#e5e7eb', tip: '#1f2937', ring: '#1f2937', track: '#374151' }
                   : { axis: '#6b7280', grid: '#eef0f2', text: '#111827', tip: '#ffffff', ring: '#ffffff', track: '#eef0f2' };

  const [asOf, setAsOf] = useState('');
  const [meta, setMeta] = useState(null);
  const [sel, setSel] = useState({});
  const [searchLive, setSearchLive] = useState('');
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState(60);
  const [merch, setMerch] = useState(true);
  const [grain, setGrain] = useState('option');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [building, setBuilding] = useState(false);
  const [tab, setTabState] = useState(() => { try { return localStorage.getItem('sfInvDash.tab') || 'overview'; } catch { return 'overview'; } });
  const setTab = (k) => { setTabState(k); try { localStorage.setItem('sfInvDash.tab', k); } catch { /* not kept */ } };
  const [actTab, setActTab] = useState('OOS');
  const [storeQ, setStoreQ] = useState('');
  const [mjQ, setMjQ] = useState('');
  const abort = useRef(null);

  const loadMeta = useCallback((d) => {
    getSfInvDashParams(d)
      .then(({ data: m }) => { setMeta(m); if (!d) setAsOf(m.asOf); })
      .catch(e => toast.error(e.response?.data?.detail || e.message, { duration: 10000 }));
  }, []);
  useEffect(() => { loadMeta(''); }, [loadMeta]);
  useEffect(() => { const t = setTimeout(() => setSearch(searchLive), 500); return () => clearTimeout(t); }, [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(sel)) if (v?.length) f[k] = v;
    return f;
  }, [sel]);

  const load = useCallback(async () => {
    if (!meta) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data: d } = await getSfInvDashData({ as_of: meta.asOf, col_filters: colFilters, search: search || null,
                                                   target_days: target, merch_only: merch, grain }, ac.signal);
      if (abort.current === ac) setData(d);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message, { duration: 10000 });
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [meta, colFilters, search, target, merch, grain]);
  useEffect(() => { load(); }, [load]);

  const pickDate = (d) => { if (d && d !== meta?.asOf) { setAsOf(d); setData(null); setMeta(null); loadMeta(d); } };
  const setF = (col, vals) => setSel(s => ({ ...s, [col]: vals }));
  const toggleF = (col, v) => setSel(s => {
    const cur = s[col] || [];
    return { ...s, [col]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] };
  });
  const nFilters = Object.values(colFilters).reduce((n, v) => n + v.length, 0);
  const doBuild = async () => {
    setBuilding(true);
    const t = toast.loading(`Rebuilding ${meta?.asOf} from stock + sale… (~1 min)`);
    try {
      await buildSfInvDash({ as_of: meta?.asOf });
      toast.success('Rebuilt', { id: t });
      loadMeta(meta?.asOf);
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { id: t, duration: 10000 });
    } finally { setBuilding(false); }
  };

  // ── derived views ──────────────────────────────────────────────────────────────────────────
  const t = data?.total;
  const td = useMemo(() => (t ? derive(t) : {}), [t]);
  const netCover = t && t.S30_Q > 0 ? t.CL_Q / (t.S30_Q / 30) : null;
  const turn = t && t.CL_V > 0 ? ((t.S90_V - t.S90_GM) * 365 / 90) / t.CL_V : null;
  const gmroi = t && t.CL_V > 0 ? (t.S90_GM * 365 / 90) / t.CL_V : null;
  const abc = data?.abc || {};
  const abcTot = useMemo(() => Object.values(abc).reduce((s, v) => ({ n: s.n + v.n, S: s.S + v.S90_V, C: s.C + v.CL_V }), { n: 0, S: 0, C: 0 }), [abc]);

  const whereData = useMemo(() => (t ? WHERE.map(([k, l], i) => ({ name: l, value: Math.max(0, t[k] || 0), color: pal[i] })) : []), [t, pal]);
  const whereTot = whereData.reduce((s, d) => s + d.value, 0);

  const bkt = useMemo(() => {
    const m = Object.fromEntries((data?.bkt || []).map(r => [r.BKT, r]));
    return BUCKETS.map(([k, l, c]) => ({ k, l, c, SV: m[k]?.SV || 0, SQ: m[k]?.SQ || 0, LIVE_N: m[k]?.LIVE_N || 0 }));
  }, [data]);
  const bktTot = bkt.reduce((s, r) => s + r.SV, 0);
  const groups = useMemo(() => GROUPS.map(g => {
    const rows = bkt.filter(r => g.b.includes(r.k));
    return { ...g, name: g.label, color: g.color, value: rows.reduce((s, r) => s + r.SV, 0), n: rows.reduce((s, r) => s + r.LIVE_N, 0) };
  }), [bkt]);

  const segData = useMemo(() => (data?.seg || []).filter(r => r.SV > 0 || r.S30_V > 0).sort((a, b) => b.SV - a.SV), [data]);
  const segColor = (s) => pal[['APP', 'GM', 'MKT', 'NT'].indexOf(s) >= 0 ? ['APP', 'GM', 'MKT', 'NT'].indexOf(s) : 4];

  const divs = useMemo(() => {
    const tot = data?.total || {};
    return (data?.div || []).filter(r => r.SV > 0 || r.S30_V > 0).map(r => ({
      ...r, ...derive(r), stockShare: pctv(r.SV, tot.SV), saleShare: pctv(r.S30_V, tot.S30_V),
    })).sort((a, b) => b.SV - a.SV);
  }, [data]);
  const divHealth = useMemo(() => {
    const m = {};
    for (const r of data?.div_bkt || []) (m[r.DIV] ||= { DIV: r.DIV })[r.BKT] = r.SV;
    return divs.map(d => {
      const row = m[d.DIV] || { DIV: d.DIV };
      const tot = BUCKETS.reduce((s, [k]) => s + (row[k] || 0), 0) || 1;
      const g = Object.fromEntries(GROUPS.map(x => [x.k, (x.b.reduce((s, k) => s + (row[k] || 0), 0) / tot) * 100]));
      const gAbs = Object.fromEntries(GROUPS.map(x => [x.k, x.b.reduce((s, k) => s + (row[k] || 0), 0)]));
      return { DIV: d.DIV, ...g, _abs: gAbs };
    });
  }, [data, divs]);
  const divColor = (i) => pal[i % pal.length];

  const pbRows = useMemo(() => {
    const tot = data?.total || {};
    const m = Object.fromEntries((data?.pb || []).map(r => [r.PB, r]));
    return PB_ORDER.filter(k => m[k] && (m[k].SV || m[k].S30_V)).map(k => ({
      PB: PB[k], stockShare: pctv(m[k].SV, tot.SV), saleShare: pctv(m[k].S30_V, tot.S30_V), ...m[k], ...derive(m[k]),
    }));
  }, [data]);

  const zones = useMemo(() => (data?.zone || []).map(r => r.ZONE).sort(), [data]);
  const zoneColor = (z) => pal[Math.max(0, zones.indexOf(z)) % pal.length];
  const zoneRows = useMemo(() => (data?.zone || []).map(r => ({ ...r, ...derive(r) })), [data]);
  const stores = useMemo(() => (data?.store || []).map(r => ({ ...r, ...derive(r), saleDay: r.S30_V / 30 }))
    .map(r => ({ ...r, health: healthOf(r, target) })), [data, target]);
  const storeDots = useMemo(() => stores.filter(r => r.cover !== null && r.saleDay > 0 && r.SV > 0)
    .map(r => ({ ...r, x: Math.min(r.cover, 400), y: r.saleDay, z: r.SV })), [stores]);
  const storesShown = useMemo(() => {
    const q = storeQ.trim().toLowerCase();
    return q ? stores.filter(r => `${r.ST_CD} ${r.ST_NM} ${r.ZONE}`.toLowerCase().includes(q)) : stores;
  }, [stores, storeQ]);
  const storeHealthCount = useMemo(() => GROUPS.map(g => ({ name: g.label, color: g.color, value: stores.filter(s => s.health === g).length })), [stores]);
  const mjAll = useMemo(() => {
    const tot = data?.total || {};
    return (data?.mj || []).filter(r => r.SV > 0 || r.S30_V > 0 || r.WH_V > 0)
      .map(r => ({ ...r, ...derive(r), stockShare: pctv(r.SV, tot.SV), saleShare: pctv(r.S30_V, tot.S30_V) }))
      .map(r => ({ ...r, idx: r.saleShare ? r.stockShare / r.saleShare : null, health: healthOf(r, target) }));
  }, [data, target]);
  const mjs = useMemo(() => {
    const q = mjQ.trim().toLowerCase();
    return q ? mjAll.filter(r => r.MJ.toLowerCase().includes(q)) : mjAll;
  }, [mjAll, mjQ]);
  const tree = useMemo(() => [...mjAll].filter(r => r.SV > 0).sort((a, b) => b.SV - a.SV).slice(0, 60)
    .map(r => ({ name: r.MJ, size: r.SV, fill: r.health?.color || '#9ca3af', r })), [mjAll]);
  const weekly = useMemo(() => (data?.weekly || []).map(w => ({ ...w, gm: pctv(w.S_GM, w.S_V) })), [data]);
  const weekAvg = weekly.length ? weekly.reduce((s, w) => s + w.S_V, 0) / weekly.length : 0;

  const insights = useMemo(() => {
    if (!t || !t.SV) return [];
    const out = [];
    const g = Object.fromEntries(groups.map(x => [x.k, x]));
    out.push({ icon: CheckCircle2, tone: 'good', text: `${pct(pctv(g.OK?.value, bktTot), 0)} of store shelf value is healthy (15–60 days of stock). ${pct(pctv(g.HIGH?.value, bktTot), 0)} is more than needed and ${pct(pctv(g.RUN?.value, bktTot), 0)} is about to run out.` });
    out.push({ icon: PackageX, tone: 'bad', text: `${rs(g.NOT?.value)} (${pct(pctv(g.NOT?.value, bktTot), 0)} of shelf) sits on options that have not sold at that store in 30 days — ${rs(t.DEAD_V)} of it nothing in 90 days.` });
    const oosDc = (data?.actions?.OOS || []).filter(r => r.WH_Q > 0).length;
    out.push({ icon: AlertTriangle, tone: 'warn', text: `${pct(td.oos, 0)} of the options a store sells are out of stock there right now — about ${rs(t.LOST_V)} of sale a day at risk. ${oosDc} of the top ${(data?.actions?.OOS || []).length} have DC / hub stock ready to send (see Act now).` });
    if (abc.A && abcTot.C) {
      out.push({ icon: TrendingUp, tone: 'info', text: `The best ${pct(pctv(abc.A.n, abcTot.n), 0)} of options bring 80% of sale but hold only ${pct(pctv(abc.A.CL_V, abcTot.C), 0)} of stock; options with little or no sale hold ${pct(pctv((abc.C?.CL_V || 0) + (abc.N?.CL_V || 0), abcTot.C), 0)}.` });
    }
    const big = divs.filter(d => d.cover !== null && d.SV > t.SV * 0.02);
    const over = [...big].sort((a, b) => b.cover - a.cover)[0];
    const under = [...big].sort((a, b) => a.cover - b.cover)[0];
    if (over && under && over !== under) {
      out.push({ icon: Warehouse, tone: 'info', text: `${over.DIV} has the most stock for its sale (${days(over.cover)} of cover); ${under.DIV} the least (${days(under.cover)}). Target is ${target} days.` });
    }
    return out;
  }, [t, td, abc, abcTot, divs, data, target, groups, bktTot]);

  const axis = { tick: { fontSize: 10, fill: ink.axis }, axisLine: false, tickLine: false };
  const tipStyle = { background: ink.tip, border: `1px solid ${ink.grid}`, borderRadius: 8, fontSize: 11, color: ink.text };
  const cursor = { fill: dark ? '#ffffff10' : '#00000008' };
  const b = data?.build || meta?.build;

  const storeCols = [
    { k: 'ST_CD', h: 'Store', f: r => <span><span className="font-semibold">{r.ST_CD}</span> <span className="text-gray-400">{r.ST_NM}</span></span>, v: r => r.ST_CD },
    { k: 'ZONE', h: 'Zone' },
    { k: 'health', h: 'Status', v: r => GROUPS.indexOf(r.health), f: r => <HealthBadge g={r.health} /> },
    { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) },
    { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
    { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target), t: 'Shelf qty ÷ 30-day daily sale qty' },
    { k: 'st', h: 'Sell-thru', num: 1, f: r => pct(r.st), t: '30-day sale ÷ (sale + shelf), qty' },
    { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos), cls: r => badCls(r.oos, 10, 20), t: 'Selling options with no shelf stock' },
    { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0), cls: r => badCls(r.deadPct, 30, 50), t: 'Shelf value with no sale in 30 days' },
    { k: 'EXV', h: 'Excess ₹', num: 1, f: r => short(r.EXV), t: `Shelf beyond ${target} days of cover` },
    { k: 'gm', h: 'GM%', num: 1, f: r => pct(r.gm) },
    { k: 'NEG_V', h: 'Negative ₹', num: 1, f: r => short(r.NEG_V), cls: r => (r.NEG_V < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-400') },
  ];
  const mjCols = [
    { k: 'MJ', h: 'Major category', f: r => <span className="font-semibold">{r.MJ}</span> },
    { k: 'health', h: 'Status', v: r => GROUPS.indexOf(r.health), f: r => <HealthBadge g={r.health} /> },
    { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) },
    { k: 'WH_V', h: 'DC+Hub ₹', num: 1, f: r => short(r.WH_V) },
    { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
    { k: 'idx', h: 'Stock ÷ sale share', num: 1, f: r => (r.idx === null ? '—' : r.idx.toFixed(2)), cls: r => badCls(r.idx, 1.3, 2),
      t: 'Share of shelf ÷ share of sale. Above 1 = holds more stock than it sells' },
    { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) },
    { k: 'st', h: 'Sell-thru', num: 1, f: r => pct(r.st) },
    { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos), cls: r => badCls(r.oos, 10, 20) },
    { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0), cls: r => badCls(r.deadPct, 30, 50) },
    { k: 'EXV', h: 'Excess ₹', num: 1, f: r => short(r.EXV) },
    { k: 'gm', h: 'GM%', num: 1, f: r => pct(r.gm) },
  ];
  const optCell = { k: 'GEN_ART', h: 'Option', v: r => r.GEN_ART, f: r => (
    <span className="block max-w-[260px] truncate" title={`${r.GEN_ART} ${r.CLR} ${r.DSC || ''}`}>
      <span className="font-semibold">{r.GEN_ART}</span> <span className="text-gray-500">{r.CLR}</span>
      <span className="block text-[10px] text-gray-400 truncate">{r.DSC || r.VENDOR || ''}</span>
    </span>) };
  const actCols = {
    OOS: [optCell, { k: 'MJ', h: 'Category' },
      { k: 'OOS_N', h: 'Stores out of stock', num: 1, f: r => `${full(r.OOS_N)} of ${full(r.SELL_N)}`, t: 'Stores out of stock / stores that sold it in 30 days' },
      { k: 'LOST_V', h: 'Sale at risk / day', num: 1, f: r => rs(r.LOST_V) },
      { k: 'S30_Q', h: 'Sold 30d', num: 1, f: r => full(r.S30_Q) },
      { k: 'WH_Q', h: 'DC + hub qty', num: 1, f: r => full(r.WH_Q), cls: r => (r.WH_Q > 0 ? 'text-emerald-700 dark:text-emerald-400 font-semibold' : 'text-rose-600 dark:text-rose-400') },
      { k: 'TR_Q', h: 'In transit', num: 1, f: r => full(r.TR_Q) }],
    DEAD: [optCell, { k: 'MJ', h: 'Category' },
      { k: 'DEAD_V', h: 'Dead shelf ₹', num: 1, f: r => rs(r.DEAD_V) },
      { k: 'DEAD_Q', h: 'Dead qty', num: 1, f: r => full(r.DEAD_Q) },
      { k: 'DEAD_ST', h: 'Stores', num: 1, f: r => full(r.DEAD_ST), t: 'Stores where it has not sold in 90 days' },
      { k: 'S30_Q', h: 'Sold 30d elsewhere', num: 1, f: r => full(r.S30_Q), t: 'Sale at other stores - a transfer candidate if > 0' },
      { k: 'LAST_SALE', h: 'Last sale', f: r => r.LAST_SALE || '> 90 d' },
      { k: 'MRP', h: 'MRP', num: 1, f: r => full(r.MRP) }],
    EXCESS: [optCell, { k: 'MJ', h: 'Category' },
      { k: 'EXV', h: 'Excess ₹', num: 1, f: r => rs(r.EXV) },
      { k: 'EXQ', h: 'Excess qty', num: 1, f: r => full(r.EXQ) },
      { k: 'SQ', h: 'Shelf qty', num: 1, f: r => full(r.SQ) },
      { k: 'S30_Q', h: 'Sold 30d', num: 1, f: r => full(r.S30_Q) },
      { k: 'cov', h: 'Days of stock', num: 1, v: r => (r.S30_Q > 0 ? r.SQ * 30 / r.S30_Q : null), f: r => days(r.S30_Q > 0 ? r.SQ * 30 / r.S30_Q : null) }],
  };
  const actions = data?.actions || {};

  // ── tab bodies ─────────────────────────────────────────────────────────────────────────────
  const overview = t && (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <Tile icon={Layers} accent={pal[0]} label="Total stock" value={rs(t.CL_V)} sub={`${short(t.CL_Q)} pcs · ${t.CL_V >= t.OP_V ? '▲' : '▼'} ${rs(Math.abs(t.CL_V - t.OP_V))} vs opening`} hint="Every plant and location, net, at MAP (cost)" />
        <Tile icon={Store} accent={pal[0]} label="In stores" value={rs(t.SV)} sub={`${pct(pctv(t.SV, t.CL_V), 0)} of total · ${short(t.SQ)} pcs`} hint="Store shelf: store plants, ET_STOCK_DATA, SLOC other than 0099" />
        <Tile icon={Warehouse} accent={pal[3]} label="In DC + hub" value={rs(t.WH_V)} sub={`DC ${rs(t.DC_V)} · hub ${rs(t.HUB_V)}`} />
        <Tile icon={TrendingUp} accent={pal[2]} label="Sale · last 30 days" value={rs(t.S30_V)} sub={`${rs(t.S30_V / 30)} a day · GM ${pct(td.gm)}`} hint="VBRP FP net billed value" />
        <Tile icon={RefreshCw} accent={pal[6]} label="Stock turn" value={turn === null ? '—' : `${turn.toFixed(1)}× a year`} sub={`GMROI ${gmroi === null ? '—' : gmroi.toFixed(2)}`}
          hint="Turn = 90-day cost of sale, annualised, ÷ stock at cost. GMROI = annualised 90-day GM ÷ stock at cost" />
        <Tile icon={AlertTriangle} accent="#d23b3a" label="Negative stock" value={rs(t.NEG_V)} tone="bad" sub={`${short(t.NEG_Q)} pcs below zero`} />
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Gauge ink={ink} title="Days of stock in stores" value={td.cover} max={target * 3} display={days(td.cover)}
          zones={[[15, '#eda100', 'Running low'], [target, '#12a36f', 'On target'], [target * 2, '#3f7fd0', 'Above target'], [Infinity, '#d23b3a', 'Far above target']]}
          sub={`target ${target} d · whole network ${days(netCover)}`} hint="How many days the store shelf lasts at the last 30 days' sale rate" />
        <Gauge ink={ink} title="Sell-through · 30 days" value={td.st} max={50} display={pct(td.st)}
          zones={[[10, '#d23b3a', 'Slow'], [20, '#eda100', 'Fair'], [Infinity, '#12a36f', 'Good']]}
          sub="of (sold + on shelf) was sold" hint="30-day sale qty ÷ (sale qty + shelf qty)" />
        <Gauge ink={ink} title="Out of stock" value={td.oos} max={40} display={pct(td.oos)}
          zones={[[8, '#12a36f', 'Low'], [15, '#eda100', 'Watch'], [Infinity, '#d23b3a', 'High']]}
          sub={`${rs(t.LOST_V)} of sale a day at risk`} hint="Share of the options a store sold in 30 days that it has no shelf stock of now" />
        <Gauge ink={ink} title="Stock not selling" value={td.deadPct} max={100} display={pct(td.deadPct, 0)}
          zones={[[20, '#12a36f', 'Low'], [35, '#eda100', 'Watch'], [Infinity, '#d23b3a', 'High']]}
          sub={`${rs((t.DEAD_V || 0) + (t.SLOW_V || 0))} of shelf`} hint="Shelf value on options with no sale at that store in 30 days" />
      </div>

      {insights.length > 0 && (
        <div className={`${CARD} p-3`}>
          <p className="text-xs font-bold text-gray-700 dark:text-gray-200 flex items-center gap-1.5 mb-2"><Lightbulb size={14} className="text-amber-500" /> In plain words</p>
          <ul className="grid md:grid-cols-2 gap-x-6 gap-y-1.5">
            {insights.map((x, i) => (
              <li key={i} className="flex gap-2 text-xs text-gray-600 dark:text-gray-300">
                <x.icon size={14} className={`shrink-0 mt-0.5 ${x.tone === 'bad' ? 'text-rose-500' : x.tone === 'warn' ? 'text-amber-500' : x.tone === 'good' ? 'text-emerald-500' : 'text-indigo-500'}`} />
                <span>{x.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
        <Panel title="Where is the stock?" note="total stock by location">
          <Donut ink={ink} data={whereData} center={rs(whereTot)} centerSub="total" />
        </Panel>
        <Panel title="Is the store stock healthy?" note="store shelf by how long it will last at the current sale rate" right={
          <button onClick={() => setTab('health')} className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline">details →</button>}>
          <Donut ink={ink} data={groups} center={pct(pctv(groups[1].value, bktTot), 0)} centerSub="healthy" />
          <div className="mt-2 space-y-0.5">
            {GROUPS.map(g => <p key={g.k} className="text-[10px] text-gray-400 flex gap-1"><g.icon size={10} style={{ color: g.color }} className="shrink-0 mt-0.5" /><b style={{ color: g.color }}>{g.label}:</b> {g.desc}</p>)}
          </div>
        </Panel>
        <Panel title="What sells vs what we hold" note="segment share of store stock (left) and of 30-day sale (right)">
          <div className="grid grid-cols-2 gap-2">
            {[['SV', 'Stock'], ['S30_V', 'Sale']].map(([k, l]) => {
              const d = segData.map(r => ({ name: r.SEG, value: Math.max(0, r[k]), color: segColor(r.SEG) }));
              const tot = d.reduce((s, x) => s + x.value, 0);
              return (
                <div key={k} className="flex flex-col items-center">
                  <div className="relative" style={{ width: 130, height: 130 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie data={d} dataKey="value" nameKey="name" innerRadius="58%" outerRadius="98%" paddingAngle={1.5} stroke={ink.ring} strokeWidth={2}
                          isAnimationActive={false} cursor="pointer" onClick={(x) => toggleF('SEG', x.name)}>
                          {d.map(x => <Cell key={x.name} fill={x.color} />)}
                        </Pie>
                        <Tooltip contentStyle={tipStyle} formatter={(v, n) => [`${rs(v)} · ${pct(pctv(v, tot))}`, n]} />
                      </PieChart>
                    </ResponsiveContainer>
                    <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                      <span className="text-[11px] font-bold text-gray-800 dark:text-gray-100">{l}</span>
                      <span className="text-[10px] text-gray-400">{rs(tot)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <ul className="mt-2 space-y-0.5">
            {segData.map(r => (
              <li key={r.SEG} className="flex items-center gap-2 text-[11px] cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/40 rounded px-1" onClick={() => toggleF('SEG', r.SEG)}>
                <span className="w-2.5 h-2.5 rounded-sm" style={{ background: segColor(r.SEG) }} />
                <span className="text-gray-600 dark:text-gray-300">{r.SEG}</span>
                <span className="ml-auto tabular-nums text-gray-500">stock <b className="text-gray-800 dark:text-gray-100">{pct(pctv(r.SV, t.SV), 0)}</b></span>
                <span className="w-24 text-right tabular-nums text-gray-500">sale <b className="text-gray-800 dark:text-gray-100">{pct(pctv(r.S30_V, t.S30_V), 0)}</b></span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Panel className="xl:col-span-2" title="Weekly sale — last 13 weeks" note="net billed value per 7-day week ending on the as-of date · dashed line = 13-week average"
          table={<SortTable rows={weekly} initial={{ k: 'wk', dir: 1 }} cols={[
            { k: 'wk', h: 'Week ending', v: r => -r.wk, f: r => r.wkEnd }, { k: 'S_V', h: 'Sale ₹', num: 1, f: r => full(r.S_V) },
            { k: 'S_Q', h: 'Qty', num: 1, f: r => full(r.S_Q) }, { k: 'gm', h: 'GM%', num: 1, f: r => pct(r.gm) }]} />}>
          <ResponsiveContainer width="100%" height={230}>
            <AreaChart data={weekly} margin={{ left: 0, right: 12, top: 8, bottom: 4 }}>
              <defs>
                <linearGradient id="invSaleFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={pal[0]} stopOpacity={0.35} />
                  <stop offset="100%" stopColor={pal[0]} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke={ink.grid} />
              <XAxis dataKey="wkEnd" {...axis} tickFormatter={v => v.slice(5)} />
              <YAxis {...axis} tickFormatter={v => short(v, 0)} width={55} />
              <Tooltip contentStyle={tipStyle} formatter={(v, n, p) => [`${rs(v)} · ${short(p.payload.S_Q)} pcs · GM ${pct(p.payload.gm)}`, 'Sale']}
                labelFormatter={l => `Week ending ${l}`} />
              <ReferenceLine y={weekAvg} stroke={ink.axis} strokeDasharray="4 3" />
              <Area type="monotone" dataKey="S_V" stroke={pal[0]} strokeWidth={2} fill="url(#invSaleFill)" dot={{ r: 3, fill: pal[0], stroke: ink.ring, strokeWidth: 1.5 }} activeDot={{ r: 5 }} />
            </AreaChart>
          </ResponsiveContainer>
        </Panel>
        <Panel title="Best sellers vs stock (ABC)" note="options ranked by 90-day sale — A: the ones that make 80% of sale">
          <div className="grid grid-cols-2 gap-1">
            {[['S90_V', 'Share of sale'], ['CL_V', 'Share of stock']].map(([k, l]) => {
              const d = ['A', 'B', 'C', 'N'].filter(c => abc[c]).map((c, i) => ({ name: c === 'N' ? 'No sale' : `Class ${c}`, value: Math.max(0, abc[c][k]), color: pal[i] }));
              const tot = d.reduce((s, x) => s + x.value, 0);
              return (
                <div key={k} className="flex flex-col items-center">
                  <div style={{ width: 120, height: 120 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie data={d} dataKey="value" nameKey="name" outerRadius="98%" stroke={ink.ring} strokeWidth={2} isAnimationActive={false}
                          label={({ percent }) => (percent > 0.08 ? `${Math.round(percent * 100)}%` : '')} labelLine={false}>
                          {d.map(x => <Cell key={x.name} fill={x.color} />)}
                        </Pie>
                        <Tooltip contentStyle={tipStyle} formatter={(v, n) => [`${rs(v)} · ${pct(pctv(v, tot))}`, n]} />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300">{l}</p>
                </div>
              );
            })}
          </div>
          <ul className="mt-2 space-y-0.5">
            {['A', 'B', 'C', 'N'].filter(c => abc[c]).map((c, i) => (
              <li key={c} className="flex items-center gap-2 text-[11px] px-1">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ background: pal[i] }} />
                <span className="text-gray-600 dark:text-gray-300">{c === 'N' ? 'No sale' : `Class ${c}`}</span>
                <span className="text-gray-400">{full(abc[c].n)} options</span>
                <span className="ml-auto tabular-nums">sale <b>{pct(pctv(abc[c].S90_V, abcTot.S), 0)}</b> · stock <b>{pct(pctv(abc[c].CL_V, abcTot.C), 0)}</b></span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );

  const health = t && (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <Panel title="Store shelf by days of stock" note="each store × option with stock, by how many days its own 30-day sale would take to clear it"
        table={<SortTable rows={bkt} initial={{ k: 'k', dir: 1 }} cols={[
          { k: 'k', h: 'Bucket', v: r => BUCKETS.findIndex(x => x[0] === r.k), f: r => <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: r.c }} />{r.l}</span> },
          { k: 'SV', h: 'Shelf ₹', num: 1, f: r => full(r.SV) }, { k: 'sh', h: 'Share', num: 1, v: r => r.SV, f: r => pct(pctv(r.SV, bktTot)) },
          { k: 'SQ', h: 'Qty', num: 1, f: r => full(r.SQ) }, { k: 'LIVE_N', h: 'Store × options', num: 1, f: r => full(r.LIVE_N) }]} />}>
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={bkt} margin={{ left: 0, right: 8, top: 16, bottom: 4 }}>
            <CartesianGrid vertical={false} stroke={ink.grid} />
            <XAxis dataKey="l" {...axis} interval={0} tick={{ fontSize: 9, fill: ink.axis }} height={36}
              tickFormatter={v => v.replace(' · ', '\n')} />
            <YAxis {...axis} tickFormatter={v => short(v, 0)} width={55} />
            <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n, p) => [`${rs(v)} · ${pct(pctv(v, bktTot))} · ${full(p.payload.LIVE_N)} store × options`, 'Shelf']} />
            <Bar dataKey="SV" radius={[4, 4, 0, 0]} maxBarSize={42}
              label={{ position: 'top', fontSize: 10, fill: ink.axis, formatter: v => pct(pctv(v, bktTot), 0) }}>
              {bkt.map(r => <Cell key={r.k} fill={r.c} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-2">
          {groups.map(g => (
            <div key={g.k} className="rounded-lg px-2 py-1.5" style={{ background: `${g.color}14` }}>
              <p className="text-[11px] font-semibold flex items-center gap-1" style={{ color: g.color }}><g.icon size={12} />{g.label}</p>
              <p className="text-sm font-bold tabular-nums text-gray-800 dark:text-gray-100">{rs(g.value)}</p>
              <p className="text-[10px] text-gray-500">{pct(pctv(g.value, bktTot), 0)} · {full(g.n)} store × options</p>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="Health by division" note="share of each division's shelf in each group · click a bar to filter">
        <ResponsiveContainer width="100%" height={Math.max(220, divHealth.length * 26 + 40)}>
          <BarChart data={divHealth} layout="vertical" margin={{ left: 0, right: 8, top: 0, bottom: 0 }} barCategoryGap={4}>
            <XAxis type="number" domain={[0, 100]} {...axis} tickFormatter={v => `${v}%`} />
            <YAxis type="category" dataKey="DIV" width={80} {...axis} interval={0} />
            <Tooltip contentStyle={tipStyle} cursor={cursor}
              formatter={(v, n, p) => { const g = GROUPS.find(x => x.label === n); return [`${pct(v, 0)} · ${rs(p.payload._abs[g?.k])}`, n]; }} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            {GROUPS.map(g => (
              <Bar key={g.k} dataKey={g.k} name={g.label} stackId="h" fill={g.color} stroke={ink.ring} strokeWidth={1} cursor="pointer"
                onClick={(d) => toggleF('DIV', d.DIV)} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Days of stock by division" note={`store shelf ÷ daily sale · dashed line = target ${target} days · click to filter`}>
        <ResponsiveContainer width="100%" height={Math.max(200, divs.length * 24 + 40)}>
          <BarChart data={divs.filter(d => d.cover !== null)} layout="vertical" margin={{ left: 0, right: 40, top: 0, bottom: 0 }} barCategoryGap={3}>
            <CartesianGrid horizontal={false} stroke={ink.grid} />
            <XAxis type="number" {...axis} />
            <YAxis type="category" dataKey="DIV" width={80} {...axis} interval={0} />
            <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v) => [days(v), 'Days of stock']} />
            <ReferenceLine x={target} stroke={ink.axis} strokeDasharray="4 3" label={{ value: 'target', fontSize: 9, fill: ink.axis, position: 'top' }} />
            <Bar dataKey="cover" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('DIV', d.DIV)}
              label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => days(v) }}>
              {divs.filter(d => d.cover !== null).map(d => <Cell key={d.DIV} fill={(healthOf(d, target) || GROUPS[1]).color} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Where stock is, by division" note="store shelf of each division — the biggest slices hold the most money">
        <Donut ink={ink} height={200} data={divs.slice(0, 7).map((d, i) => ({ name: d.DIV, value: d.SV, color: divColor(i) }))
          .concat(divs.length > 7 ? [{ name: `Other (${divs.length - 7})`, value: divs.slice(7).reduce((s, d) => s + d.SV, 0), color: '#9ca3af' }] : [])}
          center={rs(t.SV)} centerSub="store shelf" onClick={(d) => !String(d.name).startsWith('Other') && toggleF('DIV', d.name)} />
      </Panel>
    </div>
  );

  const mix = t && (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <Panel title="Stock share vs sale share — by division" note="a division whose blue bar is much longer than its orange one holds more stock than it sells · click to filter"
        table={<SortTable rows={divs} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('DIV', r.DIV)} cols={[
          { k: 'DIV', h: 'Division' }, { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) }, { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
          { k: 'stockShare', h: 'Stock %', num: 1, f: r => pct(r.stockShare) }, { k: 'saleShare', h: 'Sale %', num: 1, f: r => pct(r.saleShare) },
          { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) }, { k: 'st', h: 'Sell-thru', num: 1, f: r => pct(r.st) },
          { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos) }, { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0) }, { k: 'gm', h: 'GM%', num: 1, f: r => pct(r.gm) }]} />}>
        <ResponsiveContainer width="100%" height={Math.max(200, divs.length * 30 + 40)}>
          <BarChart data={divs} layout="vertical" margin={{ left: 0, right: 12, top: 0, bottom: 0 }} barGap={1} barCategoryGap={6}>
            <CartesianGrid horizontal={false} stroke={ink.grid} />
            <XAxis type="number" {...axis} tickFormatter={v => `${v}%`} />
            <YAxis type="category" dataKey="DIV" width={80} {...axis} interval={0} />
            <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n) => [pct(v), n]} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="stockShare" name="Share of stock" fill={pal[0]} radius={[0, 4, 4, 0]} maxBarSize={11} cursor="pointer" onClick={d => toggleF('DIV', d.DIV)} />
            <Bar dataKey="saleShare" name="Share of sale" fill={pal[1]} radius={[0, 4, 4, 0]} maxBarSize={11} cursor="pointer" onClick={d => toggleF('DIV', d.DIV)} />
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Price bands — stock vs sale" note="bands on MAP (cost per piece): which price points we hold vs which ones sell"
        table={<SortTable rows={pbRows} initial={{ k: 'SV', dir: -1 }} cols={[
          { k: 'PB', h: 'MAP band ₹' }, { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) }, { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
          { k: 'stockShare', h: 'Stock %', num: 1, f: r => pct(r.stockShare) }, { k: 'saleShare', h: 'Sale %', num: 1, f: r => pct(r.saleShare) },
          { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover) }, { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0) }]} />}>
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={pbRows} margin={{ left: 0, right: 12, top: 16, bottom: 4 }} barGap={2}>
            <CartesianGrid vertical={false} stroke={ink.grid} />
            <XAxis dataKey="PB" {...axis} />
            <YAxis {...axis} tickFormatter={v => `${v}%`} width={40} />
            <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n) => [pct(v), n]}
              labelFormatter={l => { const r = pbRows.find(x => x.PB === l); return r ? `₹ ${l} · ${days(r.cover)} of stock` : l; }} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="stockShare" name="Share of stock" fill={pal[0]} radius={[4, 4, 0, 0]} maxBarSize={24} />
            <Bar dataKey="saleShare" name="Share of sale" fill={pal[1]} radius={[4, 4, 0, 0]} maxBarSize={24} />
          </BarChart>
        </ResponsiveContainer>
      </Panel>

      <Panel title="Zones — stock and sale" note="click a slice or row to filter on that zone">
        <div className="grid sm:grid-cols-2 gap-3">
          <div>
            <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300 mb-1">Store shelf</p>
            <Donut ink={ink} height={150} data={zoneRows.map(r => ({ name: r.ZONE, value: r.SV, color: zoneColor(r.ZONE) }))}
              center={rs(t.SV)} onClick={d => toggleF('ZONE', d.name)} />
          </div>
          <div>
            <p className="text-[11px] font-semibold text-gray-600 dark:text-gray-300 mb-1">Sale · 30 days</p>
            <Donut ink={ink} height={150} data={zoneRows.map(r => ({ name: r.ZONE, value: r.S30_V, color: zoneColor(r.ZONE) }))}
              center={rs(t.S30_V)} onClick={d => toggleF('ZONE', d.name)} />
          </div>
        </div>
        <div className="mt-3">
          <SortTable rows={zoneRows} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('ZONE', r.ZONE)} maxH="max-h-64" cols={[
            { k: 'ZONE', h: 'Zone', f: r => <span className="inline-flex items-center gap-1.5 font-semibold"><span className="w-2.5 h-2.5 rounded-full" style={{ background: zoneColor(r.ZONE) }} />{r.ZONE}</span> },
            { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) }, { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
            { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) },
            { k: 'st', h: 'Sell-thru', num: 1, f: r => pct(r.st) }, { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos), cls: r => badCls(r.oos, 10, 20) },
            { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0), cls: r => badCls(r.deadPct, 30, 50) }]} />
        </div>
      </Panel>

      <Panel title="Plant type — where the value sits" note="total stock by plant type">
        <Donut ink={ink} data={(data.st_typ || []).map((r, i) => ({ name: r.ST_TYP, value: Math.max(0, r.CL_V), color: pal[i] }))}
          center={rs(t.CL_V)} centerSub="total" onClick={d => toggleF('ST_TYP', d.name)} />
        <p className="text-[10px] text-gray-400 mt-3">
          DC + hub stock alone would cover {days(t.S30_Q > 0 ? ((t.DC_Q || 0) + (t.HUB_Q || 0)) / (t.S30_Q / 30) : null)} of network sale;
          stock in transit + PTL / PRD pipeline another {days(t.S30_Q > 0 ? ((t.TR_Q || 0) + (t.PIPE_Q || 0)) / (t.S30_Q / 30) : null)}.
        </p>
      </Panel>
    </div>
  );

  const storesTab = t && (
    <div className="space-y-4">
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Panel title="How many stores are in each state?" note="each store's status from its shelf cover and unsold share">
          <Donut ink={ink} data={storeHealthCount} center={full(stores.filter(s => s.health).length)} centerSub="stores" fmt={full} />
        </Panel>
        <Panel className="xl:col-span-2" title="Stores — days of stock vs sale per day"
          note={`each dot is a store (bigger dot = more shelf value); right of the dashed line = more than ${target} days of stock · click a dot to filter`}>
          <ResponsiveContainer width="100%" height={280}>
            <ScatterChart margin={{ left: 0, right: 16, top: 8, bottom: 8 }}>
              <CartesianGrid stroke={ink.grid} />
              <XAxis type="number" dataKey="x" name="Days of stock" {...axis} unit=" d" domain={[0, 'auto']} />
              <YAxis type="number" dataKey="y" name="Sale / day" {...axis} tickFormatter={v => short(v, 0)} width={55} />
              <ZAxis type="number" dataKey="z" range={[30, 260]} />
              <ReferenceLine x={target} stroke={ink.axis} strokeDasharray="4 3" />
              <Tooltip contentStyle={tipStyle} cursor={{ strokeDasharray: '3 3' }} content={({ payload }) => {
                const r = payload?.[0]?.payload; if (!r) return null;
                return (
                  <div style={tipStyle} className="px-2 py-1.5 shadow">
                    <p className="font-semibold">{r.ST_CD} {r.ST_NM}</p>
                    <p>{r.ZONE} · {days(r.cover)} of stock · sale {rs(r.saleDay)}/day</p>
                    <p>shelf {rs(r.SV)} · out of stock {pct(r.oos)} · not selling {pct(r.deadPct, 0)}</p>
                  </div>
                );
              }} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              {zones.map(z => (
                <Scatter key={z} name={z} data={storeDots.filter(r => r.ZONE === z)} fill={zoneColor(z)} fillOpacity={0.75}
                  stroke={ink.ring} strokeWidth={1} cursor="pointer" onClick={(p) => toggleF('ST_CD', p.ST_CD)} />
              ))}
            </ScatterChart>
          </ResponsiveContainer>
        </Panel>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Most stock for their sale" note="top 12 stores by days of stock">
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={[...stores].filter(s => s.cover !== null && s.SV > 0).sort((a, b) => b.cover - a.cover).slice(0, 12).map(s => ({ ...s, L: `${s.ST_CD} ${s.ST_NM || ''}` }))}
              layout="vertical" margin={{ left: 0, right: 40, top: 0, bottom: 0 }} barCategoryGap={3}>
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="L" width={140} {...axis} interval={0} />
              <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v) => [days(v), 'Days of stock']} />
              <Bar dataKey="cover" fill="#3f7fd0" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('ST_CD', d.ST_CD)}
                label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => days(v) }} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
        <Panel title="Most out of stock" note="top 12 stores by share of selling options with no shelf stock">
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={[...stores].filter(s => s.oos !== null && s.SELL_N >= 50).sort((a, b) => b.oos - a.oos).slice(0, 12).map(s => ({ ...s, L: `${s.ST_CD} ${s.ST_NM || ''}` }))}
              layout="vertical" margin={{ left: 0, right: 40, top: 0, bottom: 0 }} barCategoryGap={3}>
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="L" width={140} {...axis} interval={0} />
              <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v) => [pct(v), 'Out of stock']} />
              <Bar dataKey="oos" fill="#eda100" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('ST_CD', d.ST_CD)}
                label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => pct(v, 0) }} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>
      <Panel title={`All stores — ${stores.length} plants`} note="click a store to filter the page on it · sort by any column"
        right={<div className="flex items-center gap-1 border border-gray-200 dark:border-gray-600 rounded px-1.5">
          <Search size={11} className="text-gray-400" />
          <input value={storeQ} onChange={e => setStoreQ(e.target.value)} placeholder="find store" className="text-[11px] py-1 w-28 bg-transparent focus:outline-none" />
        </div>}>
        <SortTable rows={storesShown} cols={storeCols} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('ST_CD', r.ST_CD)} rowTitle="click to filter on this store" />
      </Panel>
    </div>
  );

  const catsTab = t && (
    <div className="space-y-4">
      <Panel title="Category map" note="the 60 major categories with the most store shelf — tile size = shelf value, colour = status · click a tile to filter"
        right={<div className="flex flex-wrap gap-2">{GROUPS.map(g => (
          <span key={g.k} className="inline-flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: g.color }} />{g.label}</span>
        ))}</div>}>
        <ResponsiveContainer width="100%" height={420}>
          <Treemap data={tree} dataKey="size" nameKey="name" isAnimationActive={false} aspectRatio={1.6}
            content={<TreeTile onPick={(n) => toggleF('MJ', n)} />}>
            <Tooltip contentStyle={tipStyle} content={({ payload }) => {
              const r = payload?.[0]?.payload?.r; if (!r) return null;
              return (
                <div style={tipStyle} className="px-2 py-1.5 shadow">
                  <p className="font-semibold">{r.MJ}</p>
                  <p>shelf {rs(r.SV)} · sale 30d {rs(r.S30_V)}</p>
                  <p>{days(r.cover)} of stock · not selling {pct(r.deadPct, 0)} · out of stock {pct(r.oos)}</p>
                </div>
              );
            }} />
          </Treemap>
        </ResponsiveContainer>
      </Panel>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Holding more than they sell" note="stock share ÷ sale share, categories with at least 0.3% of shelf">
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={mjAll.filter(r => r.idx !== null && r.stockShare >= 0.3).sort((a, b) => b.idx - a.idx).slice(0, 12)}
              layout="vertical" margin={{ left: 0, right: 40, top: 0, bottom: 0 }} barCategoryGap={3}>
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="MJ" width={140} {...axis} interval={0} />
              <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n, p) => [`${v.toFixed(2)}× · stock ${pct(p.payload.stockShare)} vs sale ${pct(p.payload.saleShare)}`, 'Stock ÷ sale share']} />
              <ReferenceLine x={1} stroke={ink.axis} strokeDasharray="4 3" />
              <Bar dataKey="idx" fill="#3f7fd0" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('MJ', d.MJ)}
                label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => `${v.toFixed(1)}×` }} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
        <Panel title="Selling faster than stocked" note="lowest days of stock, categories with at least 0.3% of sale — replenish first">
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={mjAll.filter(r => r.cover !== null && r.saleShare >= 0.3).sort((a, b) => a.cover - b.cover).slice(0, 12)}
              layout="vertical" margin={{ left: 0, right: 40, top: 0, bottom: 0 }} barCategoryGap={3}>
              <XAxis type="number" hide />
              <YAxis type="category" dataKey="MJ" width={140} {...axis} interval={0} />
              <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n, p) => [`${days(v)} · out of stock ${pct(p.payload.oos)}`, 'Days of stock']} />
              <Bar dataKey="cover" fill="#eda100" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('MJ', d.MJ)}
                label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => days(v) }} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>
      <Panel title={`All major categories — ${mjs.length}`} note="click a category to filter · sort by any column"
        right={<div className="flex items-center gap-1 border border-gray-200 dark:border-gray-600 rounded px-1.5">
          <Search size={11} className="text-gray-400" />
          <input value={mjQ} onChange={e => setMjQ(e.target.value)} placeholder="find category" className="text-[11px] py-1 w-28 bg-transparent focus:outline-none" />
        </div>}>
        <SortTable rows={mjs} cols={mjCols} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('MJ', r.MJ)} rowTitle="click to filter on this category" />
      </Panel>
    </div>
  );

  const ACT = [
    ['OOS', 'Out of stock at stores', AlertTriangle, '#eda100', 'LOST_V', rs(t?.LOST_V) + '/day',
     'These options sold at stores in the last 30 days but those stores have none on the shelf now. Ranked by the sale a day they are missing. A green DC + hub qty means stock is available to send.'],
    ['DEAD', 'Dead on shelf', ArchiveX, '#d23b3a', 'DEAD_V', rs(t?.DEAD_V),
     'Shelf stock at stores where the option has not sold in 90 days, ranked by value. "Sold 30d elsewhere" above 0 means other stores sell it — transfer it there; otherwise mark it down.'],
    ['EXCESS', `More than ${target} days`, Layers, '#3f7fd0', 'EXV', rs(t?.EXV),
     `Options that sell, but whose shelf stock is beyond ${target} days of their own sale, ranked by the value above the target — hold back replenishment.`],
  ];
  const actTabBody = t && (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {ACT.map(([k, l, Icon, c, , total]) => (
          <button key={k} onClick={() => setActTab(k)}
            className={`${CARD} text-left px-3 py-3 transition ${actTab === k ? 'ring-2' : 'hover:bg-gray-50 dark:hover:bg-gray-700/40'}`}
            style={actTab === k ? { '--tw-ring-color': c } : undefined}>
            <p className="text-xs font-semibold flex items-center gap-1.5" style={{ color: c }}><Icon size={14} />{l}</p>
            <p className="text-lg font-bold text-gray-900 dark:text-gray-100 tabular-nums mt-0.5">{total}</p>
            <p className="text-[10px] text-gray-400">{(actions[k] || []).length} top options listed</p>
          </button>
        ))}
      </div>
      {ACT.filter(a => a[0] === actTab).map(([k, l, Icon, c, sortKey, , desc]) => (
        <Panel key={k} title={<span className="inline-flex items-center gap-1.5" style={{ color: c }}><Icon size={15} />{l}</span>} note={desc}>
          <SortTable rows={actions[k] || []} cols={actCols[k]} limit={50} initial={{ k: sortKey, dir: -1 }} />
        </Panel>
      ))}
    </div>
  );

  // ── size & colour ──────────────────────────────────────────────────────────────────────────
  const mjPicked = (sel.MJ || []).length > 0;
  const topMjChips = useMemo(() => [...(data?.mj || [])].sort((a, b) => b.SV - a.SV).slice(0, 10).map(r => r.MJ), [data]);
  const famRows = useMemo(() => {
    const tot = data?.total || {};
    return (data?.clrFam || []).filter(r => r.SV > 0 || r.S30_V > 0).map(r => ({
      ...r, ...derive(r), stockShare: pctv(r.SV, tot.SV), saleShare: pctv(r.S30_V, tot.S30_V),
    })).sort((a, b) => b.SV - a.SV);
  }, [data]);
  const sizeRows = useMemo(() => {
    const rows = (data?.size || []).filter(r => r.SQ > 0 || r.ST30_Q > 0);
    const tq = rows.reduce((s, r) => s + r.SQ, 0), sq = rows.reduce((s, r) => s + r.ST30_Q, 0);
    return rows.map(r => ({ ...r, ...derive(r), stockShare: pctv(r.SQ, tq), saleShare: pctv(r.ST30_Q, sq) }))
      .sort((a, b) => sizeKey(a.SZ) - sizeKey(b.SZ) || String(a.SZ).localeCompare(String(b.SZ)));
  }, [data]);
  const gridSizes = useMemo(() => [...sizeRows].sort((a, b) => b.ST30_Q - a.ST30_Q).slice(0, 14)
    .sort((a, b) => sizeKey(a.SZ) - sizeKey(b.SZ) || String(a.SZ).localeCompare(String(b.SZ))).map(r => r.SZ), [sizeRows]);
  const famGrid = useMemo(() => {
    const m = {};
    for (const r of data?.famSize || []) (m[r.CLR_FAM] ||= {})[r.SZ] = { ...r, ...derive(r) };
    return famRows.slice(0, 12).map(f => ({ fam: f.CLR_FAM, cells: m[f.CLR_FAM] || {} }));
  }, [data, famRows]);
  const shades = useMemo(() => (data?.clr || []).filter(r => r.SV > 0).map(r => ({ ...r, ...derive(r) }))
    .sort((a, b) => b.SV - a.SV).slice(0, 15), [data]);
  const finder = data?.storeFinder || { stores: [], cells: [] };
  const [finderView, setFinderView] = useState('short');
  const finderStores = useMemo(() => (finder.stores || []).map(r => ({ ...r, cover: r.SQ30 > 0 ? r.SQ * 30 / r.SQ30 : null })), [finder]);
  const finderTop = useMemo(() => [...finderStores]
    .filter(r => (finderView === 'short' ? r.SHORT_N > 0 : r.EXCESS_N > 0))
    .sort((a, b) => (finderView === 'short' ? (b.LOST_V - a.LOST_V) || (b.SHORT_N - a.SHORT_N) : b.EXV - a.EXV)).slice(0, 30), [finderStores, finderView]);
  const finderSizes = useMemo(() => [...new Set((finder.cells || []).map(c => c.SZ))]
    .sort((a, b) => sizeKey(a) - sizeKey(b) || String(a).localeCompare(String(b))), [finder]);
  const cellMap = useMemo(() => {
    const m = {};
    for (const c of finder.cells || []) m[`${c.ST_CD}|${c.SZ}`] = c;
    return m;
  }, [finder]);
  const nShort = finderStores.filter(r => r.SHORT_N > 0).length;
  const nExcess = finderStores.filter(r => r.EXCESS_N > 0).length;
  const lostSum = finderStores.reduce((s, r) => s + r.LOST_V, 0);
  const exSum = finderStores.reduce((s, r) => s + r.EXV, 0);
  const selLabel = [(sel.MJ || []).join(', '), (sel.CLR_FAM || []).join(', '), (sel.CLR || []).join(', '), (sel.SZ || []).length ? `size ${(sel.SZ || []).join(', ')}` : '']
    .filter(Boolean).join(' · ') || 'everything in the filters';
  const cellStyle = (c) => {
    if (!c) return { bg: 'transparent', fg: ink.axis, txt: '' };
    if (c.OOS_N) return { bg: '#d23b3a', fg: '#fff', txt: '0' };
    if (c.SHORT_N) return { bg: '#eda100', fg: '#fff', txt: full(c.SQ) };
    if (c.EXCESS_N) return { bg: c.SQ30 > 0 ? '#3f7fd0' : '#1f4f9a', fg: '#fff', txt: full(c.SQ) };
    return { bg: '#12a36f', fg: '#fff', txt: full(c.SQ) };
  };
  const gridCell = (c) => {
    if (!c || (!c.SQ && !c.ST30_Q)) return null;
    const g = c.SQ <= 0 && c.ST30_Q > 0 ? GROUPS[0] : healthOf(c, target);
    return g;
  };

  const sizeTab = t && (
    <div className="space-y-4">
      {!mjPicked && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/40 px-3 py-2.5">
          <p className="text-xs text-amber-800 dark:text-amber-300 flex items-center gap-1.5"><Info size={13} />
            Sizes only compare within one kind of product — pick a major category first (and a colour if you like), e.g. M_JEANS + BLACK.</p>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {topMjChips.map(m => (
              <button key={m} onClick={() => toggleF('MJ', m)}
                className="text-[11px] px-2 py-0.5 rounded-full border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900">{m}</button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Panel title="Colours — what we hold vs what sells" note="store shelf by colour family · click a colour to filter"
          table={<SortTable rows={famRows} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('CLR_FAM', r.CLR_FAM)} cols={[
            { k: 'CLR_FAM', h: 'Colour', f: r => <span className="inline-flex items-center gap-1.5"><Swatch fam={r.CLR_FAM} />{r.CLR_FAM}</span> },
            { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) }, { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
            { k: 'stockShare', h: 'Stock %', num: 1, f: r => pct(r.stockShare) }, { k: 'saleShare', h: 'Sale %', num: 1, f: r => pct(r.saleShare) },
            { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) },
            { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos) }, { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0) }]} />}>
          <div className="grid sm:grid-cols-2 gap-3 items-start">
            <Donut ink={ink} height={170} data={famRows.map(r => ({ name: r.CLR_FAM, value: r.SV, color: famColor(r.CLR_FAM) }))}
              center={rs(t.SV)} centerSub="store shelf" onClick={d => toggleF('CLR_FAM', d.name)} />
            <div className="space-y-1">
              <p className="text-[10px] text-gray-400 flex gap-3"><span className="w-20" /><span>■ stock share</span><span className="text-gray-300">▬ sale share</span></p>
              {famRows.slice(0, 12).map(r => {
                const mx = Math.max(...famRows.map(x => Math.max(x.stockShare || 0, x.saleShare || 0)), 1);
                return (
                  <button key={r.CLR_FAM} onClick={() => toggleF('CLR_FAM', r.CLR_FAM)} className="flex items-center gap-2 w-full text-left group"
                    title={`${r.CLR_FAM}: stock ${pct(r.stockShare)} · sale ${pct(r.saleShare)} · ${days(r.cover)} of stock`}>
                    <span className="w-20 text-[10px] text-gray-600 dark:text-gray-300 truncate inline-flex items-center gap-1"><Swatch fam={r.CLR_FAM} />{r.CLR_FAM}</span>
                    <span className="flex-1 relative h-3.5">
                      <span className="absolute left-0 top-0 h-2 rounded-sm" style={{ width: `${(r.stockShare / mx) * 100}%`, background: famColor(r.CLR_FAM), outline: r.CLR_FAM === 'WHITE' ? '1px solid #cbd5e1' : 'none' }} />
                      <span className="absolute left-0 bottom-0 h-1 rounded-sm bg-gray-400" style={{ width: `${(r.saleShare / mx) * 100}%` }} />
                    </span>
                    <span className="w-12 text-right text-[10px] tabular-nums text-gray-500">{days(r.cover)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </Panel>

        <Panel title="Size curve — stock vs sale" note={`share of shelf pieces vs share of 30-day pieces sold, per size — ${selLabel} · click a size to filter`}
          table={<SortTable rows={sizeRows} initial={{ k: 'SZ', dir: 1 }} onRow={r => toggleF('SZ', r.SZ)} cols={[
            { k: 'SZ', h: 'Size', v: r => sizeKey(r.SZ) }, { k: 'SQ', h: 'Shelf pcs', num: 1, f: r => full(r.SQ) }, { k: 'ST30_Q', h: 'Sold 30d pcs', num: 1, f: r => full(r.ST30_Q) },
            { k: 'stockShare', h: 'Stock %', num: 1, f: r => pct(r.stockShare) }, { k: 'saleShare', h: 'Sale %', num: 1, f: r => pct(r.saleShare) },
            { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) },
            { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos) }, { k: 'WH_Q', h: 'DC + hub pcs', num: 1, f: r => full(r.WH_Q) }]} />}>
          {sizeRows.length > 40 ? (
            <p className="text-xs text-gray-400 py-10 text-center">{sizeRows.length} sizes across different products — pick a major category to see its size curve.</p>
          ) : (
            <>
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={sizeRows} margin={{ left: 0, right: 12, top: 8, bottom: 4 }} barGap={2}>
                  <CartesianGrid vertical={false} stroke={ink.grid} />
                  <XAxis dataKey="SZ" {...axis} interval={0} />
                  <YAxis {...axis} tickFormatter={v => `${v}%`} width={40} />
                  <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n) => [pct(v), n]}
                    labelFormatter={l => { const r = sizeRows.find(x => x.SZ === l); return r ? `Size ${l} · ${full(r.SQ)} on shelf · ${full(r.ST30_Q)} sold · ${days(r.cover)} of stock` : l; }} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="stockShare" name="Share of stock" fill={pal[0]} radius={[4, 4, 0, 0]} maxBarSize={22} cursor="pointer" onClick={d => toggleF('SZ', d.SZ)} />
                  <Bar dataKey="saleShare" name="Share of sale" fill={pal[1]} radius={[4, 4, 0, 0]} maxBarSize={22} cursor="pointer" onClick={d => toggleF('SZ', d.SZ)} />
                </BarChart>
              </ResponsiveContainer>
              <div className="flex flex-wrap gap-1 mt-1">
                {sizeRows.map(r => {
                  const g = r.SQ <= 0 && r.ST30_Q > 0 ? GROUPS[0] : healthOf(r, target);
                  return (
                    <span key={r.SZ} className="text-[10px] rounded px-1.5 py-0.5 tabular-nums" title={g?.desc}
                      style={{ background: `${(g || GROUPS[1]).color}22`, color: (g || GROUPS[1]).color }}>
                      {r.SZ}: <b>{days(r.cover)}</b>
                    </span>
                  );
                })}
              </div>
              <p className="text-[10px] text-gray-400 mt-1">Orange bar taller than blue = the size sells more than we stock (short); blue taller = over-stocked.</p>
            </>
          )}
        </Panel>
      </div>

      <Panel title="Colour × size — days of stock" note={`each cell is a colour family in one size, coloured by status; number = days its shelf lasts · ${selLabel}`}
        right={<div className="flex flex-wrap gap-2">{GROUPS.map(g => (
          <span key={g.k} className="inline-flex items-center gap-1 text-[10px] text-gray-500"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: g.color }} />{g.label}</span>
        ))}</div>}>
        {gridSizes.length === 0 || gridSizes.length > 14 && !mjPicked ? (
          <p className="text-xs text-gray-400 py-6 text-center">Pick a major category to see its colours by size.</p>
        ) : (
          <div className="overflow-auto">
            <table className="text-[11px] border-separate" style={{ borderSpacing: 3 }}>
              <thead><tr><th />{gridSizes.map(sz => <th key={sz} className="px-1 font-semibold text-gray-600 dark:text-gray-300 min-w-[52px]">{sz}</th>)}</tr></thead>
              <tbody>
                {famGrid.map(row => (
                  <tr key={row.fam}>
                    <td className="pr-2 whitespace-nowrap text-gray-600 dark:text-gray-300">
                      <button onClick={() => toggleF('CLR_FAM', row.fam)} className="inline-flex items-center gap-1 hover:underline"><Swatch fam={row.fam} />{row.fam}</button>
                    </td>
                    {gridSizes.map(sz => {
                      const c = row.cells[sz];
                      const g = gridCell(c);
                      return (
                        <td key={sz} className="text-center rounded tabular-nums cursor-default" style={{ background: g ? g.color : (dark ? '#1f2937' : '#f3f4f6'), color: g ? '#fff' : ink.axis, height: 26 }}
                          title={c ? `${row.fam} · size ${sz}\nshelf ${full(c.SQ)} pcs · sold 30d ${full(c.ST30_Q)} · ${days(c.cover)} of stock${g ? ` · ${g.label}` : ''}` : 'none'}>
                          {c && (c.SQ > 0 || c.ST30_Q > 0) ? (c.SQ <= 0 ? '0' : c.cover === null ? '∞' : Math.round(c.cover)) : ''}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-[10px] text-gray-400 mt-1">0 = sold in 30 days but nothing on the shelf · ∞ = on the shelf but no sale in 30 days.</p>
          </div>
        )}
      </Panel>

      <Panel title={`Which stores are short, which have too much — ${selLabel}`}
        note={`per store and size: SHORT = sold in 30 days and under 15 days of shelf (red = none at all); EXCESS = more than ${target} days of shelf, or shelf with no sale`}
        right={<div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden">
          {[['short', `Short · ${nShort} stores`], ['excess', `Too much · ${nExcess} stores`]].map(([k, l]) => (
            <button key={k} onClick={() => setFinderView(k)}
              className={`text-[11px] px-2.5 py-1.5 ${finderView === k ? (k === 'short' ? 'bg-amber-500 text-white' : 'bg-blue-600 text-white') : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{l}</button>
          ))}
        </div>}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mb-3">
          <Tile icon={ArrowDownCircle} accent="#eda100" label="Stores short in a size" value={full(nShort)} sub={`of ${full(finderStores.length)} stores stocking / selling it`} />
          <Tile icon={AlertTriangle} accent="#d23b3a" label="Sale at risk / day" value={rs(lostSum)} sub="sizes that sold but have no shelf stock" />
          <Tile icon={Layers} accent="#3f7fd0" label="Stores with too much" value={full(nExcess)} sub={`beyond ${target} days in at least one size`} />
          <Tile icon={ArchiveX} accent="#1f4f9a" label="Excess value" value={rs(exSum)} sub={`shelf above ${target} days of sale`} />
        </div>
        {!mjPicked && <p className="text-[11px] text-amber-600 dark:text-amber-400 mb-2">Tip: this is most useful for one category (and colour) — pick them above.</p>}
        <div className="overflow-auto max-h-[34rem]">
          <table className="text-[11px] border-separate w-full" style={{ borderSpacing: 2 }}>
            <thead className="sticky top-0 bg-white dark:bg-gray-800 z-10">
              <tr>
                <th className="text-left px-1 font-semibold text-gray-600 dark:text-gray-300">Store</th>
                <th className="text-right px-1 font-semibold text-gray-600 dark:text-gray-300" title="Shelf pieces">Shelf</th>
                <th className="text-right px-1 font-semibold text-gray-600 dark:text-gray-300" title="Pieces sold in 30 days">Sold 30d</th>
                <th className="text-right px-1 font-semibold text-gray-600 dark:text-gray-300">{finderView === 'short' ? 'At risk / day' : 'Excess ₹'}</th>
                {finderSizes.map(sz => <th key={sz} className="px-1 font-semibold text-gray-600 dark:text-gray-300 min-w-[40px]">{sz}</th>)}
              </tr>
            </thead>
            <tbody>
              {finderTop.map(r => (
                <tr key={r.ST_CD} className="hover:bg-gray-50 dark:hover:bg-gray-700/40">
                  <td className="px-1 whitespace-nowrap">
                    <button onClick={() => toggleF('ST_CD', r.ST_CD)} className="hover:underline text-left" title="filter on this store">
                      <b>{r.ST_CD}</b> <span className="text-gray-400">{r.ST_NM}</span>
                    </button>
                  </td>
                  <td className="px-1 text-right tabular-nums">{full(r.SQ)}</td>
                  <td className="px-1 text-right tabular-nums">{full(r.SQ30)}</td>
                  <td className="px-1 text-right tabular-nums font-semibold">{finderView === 'short' ? rs(r.LOST_V) : rs(r.EXV)}</td>
                  {finderSizes.map(sz => {
                    const c = cellMap[`${r.ST_CD}|${sz}`];
                    const st = cellStyle(c);
                    return (
                      <td key={sz} className="text-center rounded tabular-nums" style={{ background: c ? st.bg : (dark ? '#1f2937' : '#f3f4f6'), color: st.fg, height: 22 }}
                        title={c ? `${r.ST_CD} · size ${sz}: shelf ${full(c.SQ)} · sold 30d ${full(c.SQ30)}${c.OOS_N ? ' · OUT OF STOCK' : c.SHORT_N ? ' · short' : c.EXCESS_N ? ` · excess ${full(c.EXQ)} pcs` : ' · ok'}` : 'not stocked, not sold'}>
                        {c ? st.txt : ''}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!finderTop.length && <tr><td colSpan={4 + finderSizes.length} className="text-center text-gray-400 py-6">no store {finderView === 'short' ? 'is short' : 'has excess'} under these filters</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-3 mt-2 text-[10px] text-gray-500">
          {[['#d23b3a', 'Out of stock (sold, none on shelf)'], ['#eda100', 'Short (< 15 days)'], ['#12a36f', 'OK'], ['#3f7fd0', `Too much (> ${target} days)`], ['#1f4f9a', 'On shelf, no sale']].map(([c, l]) => (
            <span key={l} className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: c }} />{l}</span>
          ))}
          <span>· number in a cell = shelf pieces · top 30 stores shown, the most {finderView === 'short' ? 'sale at risk' : 'excess value'} first</span>
        </div>
      </Panel>

      <Panel title="Top shades" note="the 15 colour shades with the most store shelf — click to filter"
        table={<SortTable rows={shades} initial={{ k: 'SV', dir: -1 }} onRow={r => toggleF('CLR', r.CLR)} cols={[
          { k: 'CLR', h: 'Shade' }, { k: 'SV', h: 'Shelf ₹', num: 1, f: r => short(r.SV) }, { k: 'S30_V', h: 'Sale 30d ₹', num: 1, f: r => short(r.S30_V) },
          { k: 'cover', h: 'Days of stock', num: 1, f: r => days(r.cover), cls: r => coverCls(r.cover, target) },
          { k: 'oos', h: 'Out of stock', num: 1, f: r => pct(r.oos) }, { k: 'deadPct', h: 'Not selling', num: 1, f: r => pct(r.deadPct, 0) }]} />}>
        <ResponsiveContainer width="100%" height={Math.max(200, shades.length * 22 + 20)}>
          <BarChart data={shades} layout="vertical" margin={{ left: 0, right: 50, top: 0, bottom: 0 }} barCategoryGap={3}>
            <XAxis type="number" hide />
            <YAxis type="category" dataKey="CLR" width={140} {...axis} interval={0} />
            <Tooltip contentStyle={tipStyle} cursor={cursor} formatter={(v, n, p) => [`${rs(v)} · ${days(p.payload.cover)} of stock · sale ${rs(p.payload.S30_V)}`, 'Shelf']} />
            <Bar dataKey="SV" radius={[0, 4, 4, 0]} maxBarSize={16} cursor="pointer" onClick={d => toggleF('CLR', d.CLR)}
              label={{ position: 'right', fontSize: 10, fill: ink.axis, formatter: v => short(v) }}>
              {shades.map(r => <Cell key={r.CLR} fill={famColor(r.CLR_FAM || famOfShade(r.CLR))} stroke={dark ? '#4b5563' : '#d1d5db'} strokeWidth={1} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </Panel>
    </div>
  );

  const bodies = { overview, health, mix, size: sizeTab, stores: storesTab, cats: catsTab, act: actTabBody };

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <LayoutDashboard className="text-indigo-500" size={26} /> Inventory Dashboard
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-5xl">
          How much stock we hold, where it is, how long it will last and what to do about it — stock from{' '}
          <Link to="/sf-mis-vert-inventory-article" className="text-indigo-600 dark:text-indigo-400 hover:underline">Vertical Inventory (Article)</Link>{' '}
          compared with the last 30 / 90 days of sale, per store and option (article + colour). Stock is valued at cost (MAP), sale at billed value.
        </p>
      </div>

      {/* ── controls ── */}
      <div className={`${CARD} p-3 space-y-2 sticky top-0 z-20`}>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">As of</label>
          <input type="date" value={asOf} max={meta?.latestEtDate || undefined} onChange={e => pickDate(e.target.value)} disabled={building}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          {FILTERS.map(([c, l]) => (
            <MultiSelect key={c} label={l} names={c === 'ST_CD' ? meta?.storeNames : null}
              options={c === 'SZ' ? [...(meta?.options?.SZ || [])].sort((a, b) => sizeKey(a) - sizeKey(b) || String(a).localeCompare(String(b))) : (meta?.options?.[c] || [])}
              value={sel[c] || []} onChange={v => setF(c, v)} />
          ))}
          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={12} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)} placeholder="store, category or article…"
              className="text-xs py-1.5 w-40 bg-transparent focus:outline-none" />
            {searchLive && <button onClick={() => setSearchLive('')} className="text-gray-400"><X size={11} /></button>}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <label className="text-[11px] text-gray-500" title="Shelf beyond this many days of stock counts as excess">Target days</label>
            <select value={target} onChange={e => setTarget(Number(e.target.value))}
              className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1.5 bg-white dark:bg-gray-800">
              {[30, 45, 60, 90, 120].map(v => <option key={v} value={v}>{v} days</option>)}
            </select>
            <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
              title="Judge days of stock, out of stock and not-selling per option (article + colour, all sizes together) or per size. Filtering on a size always uses sizes.">
              {[['option', 'Per option'], ['size', 'Per size']].map(([k, l]) => (
                <button key={k} onClick={() => setGrain(k)}
                  className={`text-[11px] px-2 py-1.5 ${(grain === k || (k === 'size' && (sel.SZ || []).length)) && !(k === 'option' && (sel.SZ || []).length)
                    ? 'bg-indigo-500 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{l}</button>
              ))}
            </div>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-600 dark:text-gray-300 cursor-pointer"
              title="Leave out SEG NT - hard tags, packing, carry bags, fixed assets (AC units) - which is never sold and would swamp every figure">
              <input type="checkbox" checked={merch} onChange={e => setMerch(e.target.checked)} className="accent-indigo-500" /> Merchandise only
            </label>
            <button onClick={doBuild} disabled={!meta || building || !pageCan('sync')}
              title={pageCan('sync') ? 'Re-read stock and sale for this date (~1 min)' : pageDenyTitle('sync')}
              className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50">
              {building ? <Loader2 size={12} className="animate-spin" /> : <Hammer size={12} />} Rebuild
            </button>
            <button onClick={load} disabled={!meta || busy}
              className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50">
              {busy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Refresh
            </button>
          </div>
        </div>
        {nFilters > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-wide text-gray-400">Showing only</span>
            {Object.entries(colFilters).flatMap(([c, vals]) => vals.map(v => (
              <button key={`${c}:${v}`} onClick={() => toggleF(c, v)}
                className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-500 text-white hover:bg-indigo-600">
                {FILTERS.find(f => f[0] === c)?.[1]}: {c === 'ST_CD' && meta?.storeNames?.[v] ? `${v} ${meta.storeNames[v]}` : v} <X size={10} />
              </button>
            )))}
            <button onClick={() => setSel({})} className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline">clear all</button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1 border-t border-gray-100 dark:border-gray-700 pt-2">
          {TABS.map(([k, l, Icon]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg transition ${tab === k
                ? 'bg-indigo-500 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'}`}>
              <Icon size={13} />{l}
              {k === 'act' && t?.OOS_N > 0 && <span className={`rounded-full px-1.5 text-[10px] ${tab === k ? 'bg-white/25' : 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300'}`}>!</span>}
            </button>
          ))}
          {b && <span className="ml-auto text-[10px] text-gray-400">stock as of {b.asOf} · sale through {b.saleTo || '—'} · built {b.builtAt}</span>}
        </div>
      </div>

      {!data ? (
        <div className={`${CARD} p-10 flex items-center justify-center gap-2 text-sm text-gray-500`}>
          <Loader2 size={16} className="animate-spin" />
          {meta ? 'Comparing stock with sale…' : 'Opening the latest date — a date opened for the first time is built from stock and sale (~1–2 min)…'}
        </div>
      ) : (
        <div className={busy ? 'opacity-60 transition-opacity' : ''}>{bodies[tab] || overview}</div>
      )}
    </div>
  );
}
