import React, { memo, useCallback, useEffect, useMemo, useRef } from 'react';

/* HudTable — the Command HUD data-grid skin (Excel-density, V2Pulse style).

   columns : [{ key, label, align: 'left'|'right'|'center', width, format(value,row), frozen }]
   rows, rowKey (field name or fn(row, i)), density 'compact'|'comfortable', zebra, stickyHeader,
   maxHeight, onRowClick(row, i), emptyText, loading, caption (screen-reader only),
   totals ({ [colKey]: value } — rendered as a sticky footer row, formatted like the column).

   Motion: the ONLY animation is .hud-flash on a cell whose value changed since the last rows
   commit (hud.css turns it off in Performance mode and for reduced motion). Changes are found
   in one pass per new `rows` array; rows whose object identity is unchanged are skipped, and
   rows are memoised, so 1,000 rows stay cheap. Pass stable `columns` (module const / useMemo)
   to keep the row memo effective. */

const EMPTY = Object.freeze(new Set());
const ROW_TINT_HOVER = 'hover:[--hud-row-hover:linear-gradient(rgb(var(--c-brand)/0.09),rgb(var(--c-brand)/0.09))]';
const ZEBRA_TINT = 'linear-gradient(rgb(var(--c-bg-subtle) / 0.45), rgb(var(--c-bg-subtle) / 0.45))';
// .hud-grid zebra-stripes even rows; switch it off (hover kept) when zebra=false.
const NO_ZEBRA = '[&_tbody_tr:nth-child(even):not(:hover)_td]:!bg-transparent';

const getKey = (rowKey, row, i) =>
  typeof rowKey === 'function' ? rowKey(row, i) : rowKey != null ? row?.[rowKey] ?? i : i;

const isNumeric = v => typeof v === 'number' && Number.isFinite(v);

function renderValue(col, value, row) {
  if (col.format) return col.format(value, row);
  if (value == null || value === '') return '';
  if (isNumeric(value)) return value.toLocaleString();
  return String(value);
}

function alignClass(col, value) {
  const a = col.align || (isNumeric(value) ? 'right' : 'left');
  return a === 'right' ? 'num text-right' : a === 'center' ? 'text-center' : 'text-left';
}

/* Per-column layout: sticky offsets for frozen columns, computed once per `columns`. */
function useLayout(columns) {
  return useMemo(() => {
    let left = 0;
    const frozenIdx = columns.reduce((last, c, i) => (c.frozen ? i : last), -1);
    return columns.map((c, i) => {
      const w = typeof c.width === 'number' ? c.width : c.width ? parseInt(c.width, 10) || 120 : (c.frozen ? 120 : undefined);
      const out = { width: c.width ?? (c.frozen ? w : undefined), frozen: !!c.frozen, left: c.frozen ? left : undefined, edge: i === frozenIdx };
      if (c.frozen) left += w;
      return out;
    });
  }, [columns]);
}

function frozenStyle(l) {
  if (!l.frozen) return l.width != null ? { width: l.width, minWidth: l.width } : undefined;
  return {
    position: 'sticky', left: l.left, zIndex: 1,
    width: l.width, minWidth: l.width, maxWidth: l.width,
    // Opaque card under the row tint, so scrolled cells never show through.
    backgroundColor: 'rgb(var(--c-bg-card))',
    backgroundImage: 'var(--hud-row-hover, var(--hud-row-zebra, none))',
    boxShadow: l.edge ? 'inset -1px 0 0 rgb(var(--c-border-strong)), 4px 0 6px -4px rgb(22 22 22 / 0.12)' : undefined,
  };
}

const Row = memo(function Row({ row, index, columns, layout, flashCols, flashGen, clickable, onActivate, padY, zebra }) {
  const onClick = clickable ? () => onActivate(row, index) : undefined;
  const onKeyDown = clickable
    ? e => { if (e.key === 'Enter') { e.preventDefault(); onActivate(row, index); } }
    : undefined;
  const style = zebra && index % 2 === 1 ? { '--hud-row-zebra': ZEBRA_TINT } : undefined;
  return (
    <tr
      style={style}
      tabIndex={clickable ? 0 : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={`${ROW_TINT_HOVER} ${clickable
        ? 'cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand'
        : ''}`}
    >
      {columns.map((col, ci) => {
        const value = row[col.key];
        const flash = flashCols.has(col.key);
        return (
          <td
            // A new key when flashing remounts the cell, so back-to-back changes flash again.
            key={flash ? `${col.key}:f${flashGen}` : col.key}
            style={frozenStyle(layout[ci])}
            className={`${alignClass(col, value)} ${padY} whitespace-nowrap${flash ? ' hud-flash' : ''}`}
          >
            {renderValue(col, value, row)}
          </td>
        );
      })}
    </tr>
  );
});

function HeaderRow({ columns, layout, stickyHeader, padY }) {
  return (
    <tr>
      {columns.map((col, ci) => {
        const l = layout[ci];
        const fs = frozenStyle(l);
        const style = fs ? { ...fs, backgroundColor: 'rgb(var(--c-bg-subtle))', backgroundImage: 'none' } : {};
        // Frozen header cells sit above both the sticky header and frozen body cells.
        style.zIndex = l.frozen ? 3 : 2;
        if (!stickyHeader && !l.frozen) style.position = 'static';
        if (!stickyHeader && l.frozen) style.top = 'auto';
        const a = col.align || 'left';
        return (
          <th
            key={col.key}
            scope='col'
            style={style}
            className={`${a === 'right' ? 'num text-right' : a === 'center' ? '!text-center' : ''} ${padY} whitespace-nowrap`}
          >
            {col.label ?? col.key}
          </th>
        );
      })}
    </tr>
  );
}

export default function HudTable({
  columns = [],
  rows = [],
  rowKey = 'id',
  density = 'compact',
  zebra = true,
  stickyHeader = true,
  maxHeight,
  onRowClick,
  emptyText = 'No data.',
  loading = false,
  caption,
  totals,
  className = '',
}) {
  const layout = useLayout(columns);
  const padY = density === 'comfortable' ? '!py-2' : '';

  // Stable activation handler so memoised rows don't re-render when the parent passes a new fn.
  const clickRef = useRef(onRowClick);
  useEffect(() => { clickRef.current = onRowClick; });
  const onActivate = useCallback((row, i) => clickRef.current?.(row, i), []);
  const clickable = typeof onRowClick === 'function';

  // ── Change detection for .hud-flash ───────────────────────────────────────────────
  // prevRef holds rowKey -> row object from the last committed `rows`. It is only written
  // in an effect, so render stays pure (StrictMode double render sees the same baseline).
  const prevRef = useRef(null);
  const genRef = useRef(0);
  const flash = useMemo(() => {
    const prev = prevRef.current;
    const map = new Map();
    if (!prev) return { map, gen: 0 };
    rows.forEach((row, i) => {
      const k = getKey(rowKey, row, i);
      const old = prev.get(k);
      if (!old || old === row) return;
      let set = null;
      for (const col of columns) {
        if (!Object.is(old[col.key], row[col.key])) (set ||= new Set()).add(col.key);
      }
      if (set) map.set(k, set);
    });
    if (map.size) genRef.current += 1;
    return { map, gen: genRef.current };
  }, [rows, columns, rowKey]);

  useEffect(() => {
    const m = new Map();
    rows.forEach((row, i) => m.set(getKey(rowKey, row, i), row));
    prevRef.current = m;
  }, [rows, rowKey]);

  const wrapStyle = maxHeight != null ? { maxHeight } : undefined;
  const tableCls = `hud-grid ${zebra ? '' : NO_ZEBRA}`;
  const hasTotals = totals && typeof totals === 'object';

  return (
    <div
      className={`relative overflow-auto rounded-lg border border-line bg-card ${className}`}
      style={wrapStyle}
      aria-busy={loading || undefined}
    >
      <table className={tableCls}>
        {caption && <caption className='sr-only'>{caption}</caption>}
        <thead>
          <HeaderRow columns={columns} layout={layout} stickyHeader={stickyHeader} padY={padY} />
        </thead>
        <tbody>
          {loading ? (
            Array.from({ length: 8 }, (_, r) => (
              <tr key={`sk${r}`} aria-hidden='true'>
                {columns.map((col, ci) => (
                  <td key={col.key} style={frozenStyle(layout[ci])} className={padY}>
                    <div className='hud-skeleton h-3' style={{ width: `${55 + ((r * 7 + ci * 13) % 40)}%` }} />
                  </td>
                ))}
              </tr>
            ))
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan={Math.max(columns.length, 1)} className='!py-6 text-center text-content-muted'>{emptyText}</td>
            </tr>
          ) : (
            rows.map((row, i) => {
              const k = getKey(rowKey, row, i);
              const fc = flash.map.get(k);
              return (
                <Row
                  key={k}
                  row={row}
                  index={i}
                  columns={columns}
                  layout={layout}
                  flashCols={fc || EMPTY}
                  flashGen={fc ? flash.gen : 0}
                  clickable={clickable}
                  onActivate={onActivate}
                  padY={padY}
                  zebra={zebra}
                />
              );
            })
          )}
        </tbody>
        {hasTotals && !loading && (
          <tfoot>
            <tr>
              {columns.map((col, ci) => {
                const fs = frozenStyle(layout[ci]);
                const value = totals[col.key];
                const content = value == null ? (ci === 0 ? 'Total' : '') : renderValue(col, value, totals);
                return (
                  <td
                    key={col.key}
                    style={{ ...(fs || {}), position: 'sticky', bottom: 0, zIndex: layout[ci].frozen ? 3 : 2,
                             backgroundColor: 'rgb(var(--c-bg-subtle))', backgroundImage: 'none' }}
                    className={`${alignClass(col, value)} border-t border-content/25 px-[10px] ${density === 'comfortable' ? 'py-2' : 'py-[5px]'}
                                whitespace-nowrap font-hud text-[12px] font-bold tabular-nums text-content`}
                  >
                    {content}
                  </td>
                );
              })}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
