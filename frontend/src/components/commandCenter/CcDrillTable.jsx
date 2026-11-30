import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, FileSpreadsheet, Info, Loader2, MapPin, Search, Shirt } from 'lucide-react';
import { inr, inrSmall, pct, signedPct, signed, count } from '../../lib/commandCenterFormat';
import { LEVEL_LABEL, SLICES } from '../../lib/commandCenterDrill';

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

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 px-4 py-2.5">
        <div className="text-[14px] font-semibold text-slate-800 dark:text-slate-100">
          {level ? `By ${LEVEL_LABEL[level]?.toLowerCase() || level}` : 'Breakdown'}
          <span className="ml-2 text-[12px] font-normal text-slate-500">
            {data?.cmpLabel}{deep && data?.rowCount !== undefined ? ` · ${count(rows.length)} of ${count(data.rowCount)}` : ''} · click a row to drill in
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {deep && onSearch && (
            <form onSubmit={(e) => { e.preventDefault(); onSearch(q.trim()); }} className="relative">
              <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name / code"
                     className="w-44 rounded-lg border border-slate-200 bg-white py-1 pl-7 pr-2 text-[12px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
            </form>
          )}
          {onSlice && (
            <label className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Slice by
              <select value={slice || ''} onChange={(e) => onSlice(e.target.value || null)}
                      className="rounded-lg border border-slate-200 bg-white px-1.5 py-1 text-[12px] font-normal normal-case text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
                <option value="">—</option>
                {SLICES.map(([lv]) => <option key={lv} value={lv}>{LEVEL_LABEL[lv]}</option>)}
              </select>
            </label>
          )}
          {canExport && onExport && !!rows.length && (
            <button type="button" onClick={onExport} disabled={exporting}
                    className="inline-flex items-center gap-1 rounded bg-[#0ca30c]/90 px-2 py-1 text-[12px] font-semibold text-white hover:bg-[#0ca30c] disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />} Excel
            </button>
          )}
          <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5" role="tablist">
            {[['geo', 'Geography', MapPin], ['merch', 'Merchandise', Shirt]].map(([k, l, Icon]) => (
              <button key={k} type="button" role="tab" aria-selected={by === k && !slice} onClick={() => onBy(k)}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium ${by === k && !slice
                        ? 'bg-white dark:bg-slate-600 text-slate-900 dark:text-white shadow-sm' : 'text-slate-600 dark:text-slate-300'}`}>
                <Icon size={12} aria-hidden="true" />{l}
              </button>
            ))}
          </div>
        </div>
      </div>

      {data?.reason && !rows.length ? (
        <div className="flex items-center gap-2 px-4 py-6 text-[13px] text-slate-500"><Info size={15} /> {data.reason}</div>
      ) : (
        <div className="max-h-[520px] overflow-auto">
          <table className="w-full text-[12.5px]">
            <thead className="sticky top-0 z-[1] bg-slate-50 dark:bg-slate-800 text-slate-500 dark:text-slate-300">
              <tr>
                <th className="sticky left-0 z-[2] bg-slate-50 px-3 py-2 text-left font-medium dark:bg-slate-800">{level ? LEVEL_LABEL[level] || level : ''}</th>
                {cols.map((c) => (
                  <th key={c.key} className="px-3 py-2 text-right font-medium whitespace-nowrap" title={c.hint}>
                    <button type="button" className="inline-flex items-center gap-0.5 hover:text-slate-900 dark:hover:text-white"
                            onClick={() => clickSort(c.key)}>
                      {c.label}
                      {activeSort.key === c.key && (activeSort.dir < 0 ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
                    </button>
                  </th>
                ))}
                <th className="w-6" />
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {loading && !rows.length && Array.from({ length: 5 }, (_, i) => (
                <tr key={i}><td colSpan={cols.length + 2} className="px-3 py-2"><div className="h-4 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" /></td></tr>
              ))}
              {!loading && !rows.length && (
                <tr><td colSpan={cols.length + 2} className="px-3 py-6 text-center text-[13px] text-slate-500">Nothing sold or in stock for this selection.</td></tr>
              )}
              {rows.map((r) => {
                const can = !!r.drill;
                return (
                  <tr key={`${r.key}`} onClick={() => can && onDrill(r.drill, r.label)} tabIndex={can ? 0 : -1}
                      onKeyDown={(e) => { if (can && e.key === 'Enter') onDrill(r.drill, r.label); }}
                      className={`border-t border-slate-100 dark:border-slate-800 text-slate-700 dark:text-slate-200 ${can
                        ? 'cursor-pointer hover:bg-blue-50/60 dark:hover:bg-blue-950/40 focus:outline-none focus:bg-blue-50 dark:focus:bg-blue-950' : ''}`}>
                    <td className="sticky left-0 z-[1] bg-white px-3 py-1.5 font-medium text-slate-900 dark:bg-slate-900 dark:text-white whitespace-nowrap max-w-[320px] truncate" title={r.label}>{r.label}</td>
                    {cols.map((c) => (
                      <td key={c.key} className={`px-3 py-1.5 text-right whitespace-nowrap ${c.cls ? c.cls(r) : ''}`}>{c.fmt(r)}</td>
                    ))}
                    <td className="pr-2 text-slate-300">{can && <ChevronRight size={14} />}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {deep && onMore && data?.rowCount > rows.length && (
            <div className="border-t border-slate-100 px-4 py-2 text-center dark:border-slate-800">
              <button type="button" onClick={onMore} disabled={loading} className="text-[12.5px] font-semibold text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-400">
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
