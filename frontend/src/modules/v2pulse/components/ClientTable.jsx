import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Columns3, Download, Loader2 } from 'lucide-react';
import PulseGrid from './PulseGrid';
import FilterPopover from './FilterPopover';
import { fmtDim, fmtNum, isNum } from '../utils/format';

/* A report table visual, as V2Pulse draws it: the query's rows, sortable and filterable per column
   in the browser, a TOTAL row that adds up the sum / count measures over the rows shown (a ratio or
   distinct count has no meaningful sum, so it stays blank - the same rule as V2Pulse), frozen first
   column, a column picker and an Excel download of the whole table.

   props: res {columns, rows, truncated}, measures (dataset measures by key), opts (the visual's
   totals / totalsTop / hiddenCols / absSort / sort), onExport() */
const TOTAL_AGGS = new Set(['sum', 'count']);

function passCond(v, c) {
  if (!c) return true;
  const n = Number(v), a = Number(c.a), b = Number(c.b);
  if (!isNum(v)) return false;
  switch (c.op) {
    case 'gt': return n > a; case 'gte': return n >= a; case 'lt': return n < a; case 'lte': return n <= a;
    case 'eq': return n === a; case 'between': return n >= Math.min(a, b) && n <= Math.max(a, b);
    default: return true;
  }
}

export default function ClientTable({ res, measures, opts = {}, density = 'M', onExport, exporting, maxHeight }) {
  const cols = res?.columns || [];
  const [hidden, setHidden] = useState(() => new Set(opts.hiddenCols || []));
  const [sort, setSort] = useState(() => (opts.absSort ? { key: opts.absSort, dir: 'desc', abs: true } : null));
  const [fil, setFil] = useState({});           // key -> { values: [...], cond }
  const [pop, setPop] = useState(null);         // { col, anchor }
  const [showCols, setShowCols] = useState(false);
  const colBtn = useRef(null);

  const idx = useMemo(() => Object.fromEntries(cols.map((c, i) => [c.key, i])), [cols]);
  const shownCols = cols.filter(c => !hidden.has(c.key));

  const rows = useMemo(() => {
    let out = res?.rows || [];
    const active = Object.entries(fil).filter(([, f]) => (f.values?.length || f.cond));
    if (active.length) {
      out = out.filter(r => active.every(([k, f]) => {
        const v = r[idx[k]];
        const c = cols[idx[k]];
        const txt = v === null || v === undefined || v === '' ? '' : (c.kind === 'dim' ? fmtDim(v, c) : String(v));
        return (!f.values?.length || f.values.includes(txt)) && passCond(v, f.cond);
      }));
    }
    if (sort && idx[sort.key] !== undefined) {
      const i = idx[sort.key], d = sort.dir === 'desc' ? -1 : 1;
      const val = (r) => { const v = r[i]; return sort.abs && isNum(v) ? Math.abs(Number(v)) : v; };
      out = [...out].sort((a, b) => {
        const x = val(a), y = val(b);
        if (x === y) return 0;
        if (x === null || x === undefined) return 1;
        if (y === null || y === undefined) return -1;
        return (isNum(x) && isNum(y) ? Number(x) - Number(y) : String(x).localeCompare(String(y))) * d;
      });
    }
    return out;
  }, [res, fil, sort, idx, cols]);

  const totals = useMemo(() => {
    if (opts.totals === false || rows.length < 2) return null;
    const t = {};
    let any = false;
    for (const c of cols) {
      if (c.kind === 'measure' && TOTAL_AGGS.has(measures[c.key]?.agg)) {
        t[c.key] = rows.reduce((s, r) => s + (Number(r[idx[c.key]]) || 0), 0);
        any = true;
      }
    }
    return any ? t : null;
  }, [rows, cols, measures, idx, opts.totals]);

  const columns = shownCols.map(c => ({
    key: c.key, label: c.label, align: c.kind === 'measure' ? 'right' : 'left',
    render: c.kind === 'measure' ? (v) => fmtNum(v, c.format) : (v) => fmtDim(v, c),
  }));

  const onSort = (k) => setSort(s => (s?.key === k ? (s.dir === 'asc' ? { key: k, dir: 'desc' } : null) : { key: k, dir: 'asc' }));
  const loadValues = useCallback((q) => {
    if (!pop) return [];
    const c = cols[idx[pop.col.key]];
    const counts = new Map();
    for (const r of res?.rows || []) {
      const v = r[idx[c.key]];
      const txt = v === null || v === undefined || v === '' ? '' : (c.kind === 'dim' ? fmtDim(v, c) : String(v));
      counts.set(txt, (counts.get(txt) || 0) + 1);
    }
    const s = q.trim().toLowerCase();
    return [...counts.entries()].filter(([v]) => !s || v.toLowerCase().includes(s))
      .sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count }));
  }, [pop, cols, idx, res]);

  return (
    <div className="flex flex-col min-h-0 h-full">
      <div className="flex items-center justify-end gap-1 mb-1">
        <span className="mr-auto text-[11px] text-gray-500">
          {rows.length.toLocaleString('en-IN')}{rows.length !== (res?.rows || []).length ? ` of ${(res?.rows || []).length.toLocaleString('en-IN')}` : ''} rows
          {res?.truncated && <span className="text-amber-600"> · first {(res.rows || []).length.toLocaleString('en-IN')} only - narrow with the filters</span>}
        </span>
        <div className="relative">
          <button ref={colBtn} type="button" onClick={() => setShowCols(v => !v)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] hover:bg-gray-100 dark:hover:bg-gray-800">
            <Columns3 size={12} /> Columns
          </button>
          {showCols && (
            <div className="absolute right-0 top-full mt-1 z-40 w-56 max-h-72 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl p-1 text-xs">
              {cols.map(c => (
                <label key={c.key} className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer">
                  <input type="checkbox" checked={!hidden.has(c.key)}
                    onChange={() => setHidden(h => { const n = new Set(h); n.has(c.key) ? n.delete(c.key) : n.add(c.key); return n; })} />
                  <span className="truncate">{c.label}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        {onExport && (
          <button type="button" onClick={onExport} disabled={exporting} title="Download Excel"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-50">
            {exporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
          </button>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-hidden">
        <PulseGrid columns={columns} rows={rows} getCell={(r, c) => r[idx[c.key]]} frozen={1} density={density}
          sort={sort} onSort={onSort} totals={totals} totalsTop={!!opts.totalsTop}
          filtered={Object.fromEntries(Object.entries(fil).map(([k, f]) => [k, !!(f.values?.length || f.cond)]))}
          onFilterClick={(col, anchor) => setPop({ col, anchor })} maxHeight={maxHeight} />
      </div>
      {pop && (
        <FilterPopover anchor={pop.anchor} title={pop.col.label} load={loadValues}
          numeric={cols[idx[pop.col.key]]?.kind === 'measure'} selected={fil[pop.col.key]?.values || []}
          cond={fil[pop.col.key]?.cond}
          onApply={(f) => { setFil(x => ({ ...x, [pop.col.key]: f })); setPop(null); }}
          onClose={() => setPop(null)} />
      )}
    </div>
  );
}
