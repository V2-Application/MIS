import React, { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Filter } from 'lucide-react';

/* The module's Excel-style grid (presentational). Frozen header row and frozen first column(s),
   sort arrows, a filter button per column, an optional TOTAL row at the top or bottom, three
   densities. Sorting / filtering / totals are worked out by the caller - client-side for report
   tables (ClientTable), server-side for masters (MasterPage) - so both read the same.

   columns: [{ key, label, align: 'left'|'right', render(value, row, rowIndex), title }]
   rows:    arrays or objects; getCell(row, col, i) reads one cell (default row[col.key] / row[i])

   Styles: the app's own Tailwind classes, the same ones its other grids use; the only module CSS is
   scoped under .v2pulse-root (v2pulse.css). */
const DENSITY = { S: 'py-0.5', M: 'py-1', L: 'py-2' };

export default function PulseGrid({
  columns, rows, getCell, frozen = 1, density = 'M', sort, onSort, filtered = {}, onFilterClick,
  totals, totalsTop = false, totalsLabel = 'Total', empty = 'No rows', loading = false, maxHeight, onRowClick,
}) {
  const headRef = useRef(null);
  const [lefts, setLefts] = useState([]);
  const read = getCell || ((row, col, i) => (Array.isArray(row) ? row[i] : row[col.key]));

  // Left offsets of the frozen columns, measured from the header cells.
  useLayoutEffect(() => {
    const ths = headRef.current ? [...headRef.current.querySelectorAll('th')] : [];
    const out = [];
    let x = 0;
    for (let i = 0; i < Math.min(frozen, ths.length); i++) { out.push(x); x += ths[i].offsetWidth; }
    setLefts(prev => (prev.length === out.length && prev.every((v, i) => v === out[i]) ? prev : out));
  });

  const pad = DENSITY[density] || DENSITY.M;
  const stick = (i, extra = '') => (i < frozen
    ? { style: { position: 'sticky', left: lefts[i] ?? 0, zIndex: extra === 'head' ? 30 : 10 }, cls: 'v2p-frozen' }
    : { style: undefined, cls: '' });

  const totalRow = totals && (
    <tr className="v2p-total font-semibold">
      {columns.map((c, i) => {
        const s = stick(i);
        return (
          <td key={c.key} style={s.style}
            className={`${s.cls} px-2 ${pad} whitespace-nowrap border-t border-b border-gray-300 dark:border-gray-600 bg-amber-50 dark:bg-amber-900/30 ${c.align === 'right' ? 'text-right' : ''}`}>
            {i === 0 && totals[c.key] == null ? totalsLabel : (totals[c.key] == null ? '' : (c.renderTotal || c.render || (v => v))(totals[c.key], null, -1))}
          </td>
        );
      })}
    </tr>
  );

  return (
    <div className={`v2p-grid relative overflow-auto border border-gray-200 dark:border-gray-700 rounded-lg ${maxHeight === 'fill' ? 'h-full' : ''}`}
      style={maxHeight && maxHeight !== 'fill' ? { maxHeight } : undefined}>
      <table className="min-w-full text-xs border-collapse">
        <thead ref={headRef} className="sticky top-0 z-20">
          <tr>
            {columns.map((c, i) => {
              const s = stick(i, 'head');
              const active = sort?.key === c.key;
              return (
                <th key={c.key} style={s.style} title={c.title || c.label}
                  className={`${s.cls} group px-2 ${pad} font-semibold whitespace-nowrap select-none bg-gray-50 dark:bg-gray-900 border-b border-gray-300 dark:border-gray-600 ${c.align === 'right' ? 'text-right' : 'text-left'}`}>
                  <span className={`inline-flex items-center gap-1 ${c.align === 'right' ? 'flex-row-reverse' : ''}`}>
                    <button type="button" disabled={!onSort} onClick={() => onSort?.(c.key)}
                      className="inline-flex items-center gap-0.5 hover:text-indigo-600 disabled:cursor-default">
                      {c.label}
                      {active && (sort.dir === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
                    </button>
                    {onFilterClick && c.filterable !== false && (
                      <button type="button" onClick={(e) => onFilterClick(c, e.currentTarget)} title="Filter"
                        className={`p-0.5 rounded hover:bg-gray-200 dark:hover:bg-gray-700 ${filtered[c.key] ? 'text-indigo-600' : 'text-gray-400 opacity-60 group-hover:opacity-100'}`}>
                        <Filter size={10} />
                      </button>
                    )}
                  </span>
                </th>
              );
            })}
          </tr>
          {totals && totalsTop && totalRow}
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri} onClick={onRowClick ? () => onRowClick(r, ri) : undefined}
              className={`border-b border-gray-100 dark:border-gray-800 hover:bg-indigo-50/60 dark:hover:bg-gray-800/60 ${onRowClick ? 'cursor-pointer' : ''}`}>
              {columns.map((c, ci) => {
                const v = read(r, c, ci);
                const s = stick(ci);
                return (
                  <td key={c.key} style={s.style}
                    className={`${s.cls} px-2 ${pad} whitespace-nowrap bg-white dark:bg-gray-950 ${c.align === 'right' ? 'text-right tabular-nums' : ''} ${v === null || v === '' || v === undefined ? 'text-gray-400' : ''}`}>
                    {c.render ? c.render(v, r, ri) : (v ?? '')}
                  </td>
                );
              })}
            </tr>
          ))}
          {!rows.length && (
            <tr><td colSpan={columns.length || 1} className="px-3 py-6 text-center text-gray-400">{loading ? 'Loading…' : empty}</td></tr>
          )}
        </tbody>
        {totals && !totalsTop && rows.length > 0 && <tfoot className="sticky bottom-0 z-20">{totalRow}</tfoot>}
      </table>
    </div>
  );
}
