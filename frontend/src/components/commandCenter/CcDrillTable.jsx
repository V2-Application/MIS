import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, FileSpreadsheet, Info, Loader2, MapPin, Search, Shirt } from 'lucide-react';
import { inr, inrSmall, pct, signedPct, signed, count } from '../../lib/commandCenterFormat';
import { LEVEL_LABEL, SLICES } from '../../lib/commandCenterDrill';
import { RankBadge } from '../hud/Badge';

/* The node's children, one level down, by geography or by merchandise - or sliced by a product
   attribute. Every row drills. Category and above come from the fast snapshot; styles, variants,
   attribute slices and store x sub-division and below come from the store x variant table (Phase D):
   then the table shows the article measures (sell-through, rate of sale, breadth, age), sorts and
   searches on the SERVER (only the top 100 are loaded), and pages with "Load more".
   Signed cells carry their sign in the text; colour only reinforces it. */

const GOOD = 'text-[#006300] dark:text-[#0ca30c]';
const BAD = 'text-[#b42318] dark:text-[#f2795f]';
const tone = (v, upGood = true) => (v === null || v === undefined || v === 0 ? '' : (v > 0) === upGood ? GOOD : BAD);
const growthFmt = (r) => (r.isNew ? 'New' : signedPct(r.growth));

const COLS = [
  { key: 'saleV', label: 'Net sale', fmt: (r) => inr(r.saleV) },
  { key: 'share', label: 'Share', fmt: (r) => pct(r.share, 0) },
  { key: 'growth', label: 'Growth', fmt: growthFmt, cls: (r) => (r.isNew ? 'text-blue-700 dark:text-blue-300' : tone(r.growth)) },
  { key: 'lflGrowth', label: 'LFL', fmt: (r) => signedPct(r.lflGrowth), cls: (r) => tone(r.lflGrowth), hint: 'Like-for-like growth vs last year' },
  { key: 'planAch', label: 'vs Plan', fmt: (r) => pct(r.planAch, 0), cls: (r) => (r.planAch === null ? '' : r.planAch >= 1 ? GOOD : BAD), snapOnly: true },
  { key: 'saleQ', label: 'Units', fmt: (r) => count(r.saleQ), deepOnly: true },
  { key: 'gmPct', label: 'GM %', fmt: (r) => pct(r.gmPct) },
  { key: 'gmBps', label: 'GM Δ', fmt: (r) => signed(r.gmBps, ' bps'), cls: (r) => tone(r.gmBps) },
  { key: 'discBps', label: 'Disc Δ', fmt: (r) => signed(r.discBps, ' bps'), cls: (r) => tone(r.discBps, false) },
  { key: 'psf', label: '₹/sq ft/mo', fmt: (r) => inrSmall(r.psf), geoOnly: true, snapOnly: true },
  { key: 'sellThru', label: 'Sell-thru', fmt: (r) => pct(r.sellThru, 0), deepOnly: true, hint: 'Units sold ÷ (sold + stock)' },
  { key: 'ros', label: 'ROS', fmt: (r) => (r.ros === null || r.ros === undefined ? '—' : r.ros.toFixed(2)), deepOnly: true, hint: 'Rate of sale: units per selling store per day' },
  { key: 'storesSelling', label: 'Stores', fmt: (r) => `${count(r.storesSelling)}/${count(r.storesStocked)}`, deepOnly: true, hint: 'Stores selling / stores holding stock' },
  { key: 'cover', label: 'Cover', fmt: (r) => (r.cover === null || r.cover === undefined ? '—' : `${count(r.cover)} d`) },
  { key: 'stkV', label: 'Stock', fmt: (r) => inr(r.stkV), deepOnly: true },
  { key: 'ageDays', label: 'Age', fmt: (r) => (r.ageDays === null || r.ageDays === undefined ? '—' : `${count(r.ageDays)} d`), deepOnly: true, hint: 'Days since first goods receipt' },
  { key: 'excessV', label: 'Excess stock', fmt: (r) => inr(r.excessV), snapOnly: true, hint: 'Stock above the store’s own excess-days limit' },
];

/* Presentation helpers (V2 Retail skin). A V2-red / emerald background tint on the growth / GM-change cells by
   sign and magnitude - the cell text and its colour are untouched. background-image layers over
   the grid's zebra / hover colour, so both still show. */
const tint = (rgbVar, a) => `linear-gradient(rgb(var(${rgbVar}) / ${a.toFixed(3)}), rgb(var(${rgbVar}) / ${a.toFixed(3)}))`;
function heatStyle(key, r) {
  let v; let full;
  if (key === 'growth' && !r.isNew) { v = r.growth; full = 0.3; }
  else if (key === 'gmBps') { v = r.gmBps; full = 300; }
  else return undefined;
  if (v === null || v === undefined || v === 0 || Number.isNaN(Number(v))) return undefined;
  const a = 0.05 + Math.min(1, Math.abs(v) / full) * 0.17;
  return { backgroundImage: tint(v > 0 ? '--c-success' : '--c-brand', a) };
}

/* A cell that runs the one-off .hud-flash highlight when its printed value changes (not on first
   paint). Remounting the <td> via its key restarts the CSS animation. The tone class sits on an inner
   span so the grid skin's td colour cannot override it. */
function FlashCell({ text, tone: toneCls, className, style }) {
  const [st, setSt] = useState({ text, n: 0 });
  if (st.text !== text) setSt({ text, n: st.n + 1 });
  return <td key={st.n} className={`${className} ${st.n ? 'hud-flash' : ''}`} style={style}><span className={toneCls}>{text}</span></td>;
}

function CcDrillTable({
  data, by, onBy, onDrill, loading, canExport, onExport, exporting,
  slice, onSlice, onServerSort, serverSort, onSearch, onMore,
}) {
  const deep = !!data?.deep;
  const [sort, setSort] = useState({ key: 'saleV', dir: -1 });
  const [q, setQ] = useState('');
  useEffect(() => { setQ(''); }, [data?.childLevel]);
  const rows = useMemo(() => {
    const r = [...(data?.rows || [])];
    if (deep) return r;                                     // server-sorted
    r.sort((a, b) => {
      const x = a[sort.key]; const y = b[sort.key];
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      return (x > y ? 1 : x < y ? -1 : 0) * sort.dir;
    });
    return r;
  }, [data, sort, deep]);
  const cols = COLS.filter((c) => (!c.geoOnly || (by === 'geo' && data?.node?.merchLevel === 'ALL'))
    && (deep ? !c.snapOnly : !c.deepOnly));
  const level = data?.childLevel;
  const activeSort = deep ? { key: serverSort?.key || 'saleV', dir: serverSort?.desc === 0 ? 1 : -1 } : sort;
  const clickSort = (key) => {
    if (deep) onServerSort && onServerSort(key, activeSort.key === key && activeSort.dir < 0 ? 0 : 1);
    else setSort((s) => ({ key, dir: s.key === key ? -s.dir : -1 }));
  };

  const medals = activeSort.key === 'saleV' && activeSort.dir < 0;   // top-3 medals only on the sale ranking

  return (
    <div className="hud-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="hud-title inline">{level ? `By ${LEVEL_LABEL[level]?.toLowerCase() || level}` : 'Breakdown'}</h2>
          <span className="ml-2 text-[12px] font-normal text-content-muted">
            {data?.cmpLabel}{deep && data?.rowCount !== undefined ? ` · ${count(rows.length)} of ${count(data.rowCount)}` : ''} · click a row to drill in
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {deep && onSearch && (
            <form onSubmit={(e) => { e.preventDefault(); onSearch(q.trim()); }} className="relative" role="search">
              <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-content-muted" aria-hidden="true" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name / code" aria-label="Search name or code"
                     className="w-44 rounded-md border border-line bg-card py-1 pl-7 pr-2 text-[12px] text-content placeholder:text-content-muted focus:border-brand/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50" />
            </form>
          )}
          {onSlice && (
            <label className="hud-label flex items-center gap-1 !text-[11px]">
              Slice by
              <select value={slice || ''} onChange={(e) => onSlice(e.target.value || null)}
                      className="rounded-md border border-line bg-card px-1.5 py-1 font-sans text-[12px] font-normal normal-case tracking-normal text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                <option value="">—</option>
                {SLICES.map(([lv]) => <option key={lv} value={lv}>{LEVEL_LABEL[lv]}</option>)}
              </select>
            </label>
          )}
          {canExport && onExport && !!rows.length && (
            <button type="button" onClick={onExport} disabled={exporting}
                    className="inline-flex items-center gap-1 rounded-md border border-success/50 bg-success/10 px-2 py-1 font-hud text-[12px] font-semibold uppercase tracking-[0.08em] text-success hover:bg-success/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-success/50 disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet size={13} aria-hidden="true" />} Excel
            </button>
          )}
          <div className="inline-flex rounded-full border border-line bg-subtle p-0.5" role="tablist" aria-label="Break down by">
            {[['geo', 'Geography', MapPin], ['merch', 'Merchandise', Shirt]].map(([k, l, Icon]) => (
              <button key={k} type="button" role="tab" aria-selected={by === k && !slice} onClick={() => onBy(k)}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-hud text-[12px] font-medium uppercase tracking-[0.12em] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 ${by === k && !slice
                        ? 'bg-card text-content shadow-glow-1' : 'text-content-muted hover:text-content-body'}`}>
                <Icon size={12} aria-hidden="true" className={by === k && !slice ? 'text-brand' : ''} />{l}
              </button>
            ))}
          </div>
        </div>
      </div>

      {data?.reason && !rows.length ? (
        <div className="flex items-center gap-2 px-4 py-6 text-[13px] text-content-muted"><Info size={15} aria-hidden="true" /> {data.reason}</div>
      ) : (
        <div className="max-h-[520px] overflow-auto">
          <table className="hud-grid">
            <thead>
              <tr>
                <th className="sticky left-0 !z-[3]">{level ? LEVEL_LABEL[level] || level : ''}</th>
                {cols.map((c) => (
                  <th key={c.key} className="num whitespace-nowrap" title={c.hint}
                      aria-sort={activeSort.key === c.key ? (activeSort.dir < 0 ? 'descending' : 'ascending') : undefined}>
                    <button type="button" className={`inline-flex items-center gap-0.5 rounded-sm uppercase tracking-[0.08em] hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 ${activeSort.key === c.key ? 'text-brand' : ''}`}
                            onClick={() => clickSort(c.key)}>
                      {c.label}
                      {activeSort.key === c.key && (activeSort.dir < 0 ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />)}
                    </button>
                  </th>
                ))}
                <th className="w-6"><span className="sr-only">Drill</span></th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {loading && !rows.length && Array.from({ length: 5 }, (_, i) => (
                <tr key={i}><td colSpan={cols.length + 2}><div className="hud-skeleton h-4" aria-hidden="true" /></td></tr>
              ))}
              {!loading && !rows.length && (
                <tr><td colSpan={cols.length + 2} className="py-6 text-center text-[13px] !text-content-muted">Nothing sold or in stock for this selection.</td></tr>
              )}
              {rows.map((r, idx) => {
                const can = !!r.drill;
                return (
                  <tr key={`${r.key}`} onClick={() => can && onDrill(r.drill, r.label)} tabIndex={can ? 0 : -1}
                      onKeyDown={(e) => { if (can && e.key === 'Enter') onDrill(r.drill, r.label); }}
                      className={`group ${can
                        ? 'cursor-pointer focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand' : ''}`}>
                    <td className={`sticky left-0 z-[1] max-w-[320px] truncate whitespace-nowrap font-medium !text-content ${idx % 2 ? '!bg-subtle' : '!bg-card'} group-hover:!bg-raised`} title={r.label}>
                      {medals && idx < 3 && <RankBadge rank={idx + 1} size="sm" className="-my-1 mr-1.5 inline-block align-middle" />}
                      {r.label}
                    </td>
                    {cols.map((c) => (
                      <FlashCell key={c.key} text={c.fmt(r)} tone={c.cls ? c.cls(r) : undefined} className="num whitespace-nowrap" style={heatStyle(c.key, r)} />
                    ))}
                    <td className="pr-2 !text-content-muted">{can && <ChevronRight size={14} aria-hidden="true" />}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {deep && onMore && data?.rowCount > rows.length && (
            <div className="border-t border-line px-4 py-2 text-center">
              <button type="button" onClick={onMore} disabled={loading} className="font-hud text-[12.5px] font-semibold uppercase tracking-[0.08em] text-brand hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 disabled:opacity-50">
                {loading ? 'Loading…' : `Load ${Math.min(100, data.rowCount - rows.length)} more (${count(data.rowCount - rows.length)} left)`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default CcDrillTable;
