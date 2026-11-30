import React from 'react';

/* Command HUD skeleton placeholders (.hud-skeleton shimmer; the shimmer stops on its own
 * under Performance mode / reduced motion). Bars are aria-hidden; each composite
 * placeholder is one role=status region with a single visually-hidden "Loading…". */

const RADIUS = { none: 'rounded-none', sm: 'rounded-sm', md: 'rounded-md', lg: 'rounded-lg', full: 'rounded-full' };
const dim = v => (typeof v === 'number' ? `${v}px` : v);

/**
 * A single shimmering bar.
 * @param {object} props
 * @param {number|string} [props.w='100%'] Width (number = px, or any CSS length).
 * @param {number|string} [props.h=12]     Height (number = px, or any CSS length).
 * @param {'none'|'sm'|'md'|'lg'|'full'|boolean} [props.rounded='sm'] Corner radius (true = full).
 * @param {string} [props.className]
 * @param {object} [props.style]
 */
export default function Skeleton({ w = '100%', h = 12, rounded = 'sm', className = '', style }) {
  const r = rounded === true ? 'full' : rounded === false ? 'none' : rounded;
  return (
    <span aria-hidden="true"
          className={`hud-skeleton block ${RADIUS[r] || RADIUS.sm} ${className}`}
          style={{ width: dim(w), height: dim(h), ...style }} />
  );
}

/** Wrapper that announces loading once to screen readers. */
function Busy({ as: Tag = 'div', className = '', label = 'Loading…', children }) {
  return (
    <Tag role="status" aria-busy="true" aria-live="polite" className={className}>
      <span className="sr-only">{label}</span>
      {children}
    </Tag>
  );
}

/**
 * Paragraph placeholder.
 * @param {object} props
 * @param {number} [props.lines=3]        Number of lines; the last one is shorter.
 * @param {number|string} [props.lineHeight=10]
 * @param {string} [props.className]
 * @param {string} [props.label='Loading…'] Screen-reader text.
 */
export function SkeletonText({ lines = 3, lineHeight = 10, className = '', label }) {
  const n = Math.max(1, lines);
  return (
    <Busy className={`space-y-2 ${className}`} label={label}>
      {Array.from({ length: n }, (_, i) => (
        <Skeleton key={i} h={lineHeight} w={i === n - 1 && n > 1 ? '60%' : '100%'} />
      ))}
    </Busy>
  );
}

/**
 * Panel placeholder: title bar, text lines, footer chips.
 * @param {object} props
 * @param {number} [props.lines=3]
 * @param {string} [props.className]
 * @param {string} [props.label='Loading…']
 */
export function SkeletonCard({ lines = 3, className = '', label }) {
  return (
    <Busy className={`hud-panel p-4 ${className}`} label={label}>
      <div className="flex items-center gap-3">
        <Skeleton w={28} h={28} rounded="md" />
        <div className="flex-1 space-y-1.5">
          <Skeleton w="45%" h={11} />
          <Skeleton w="28%" h={8} />
        </div>
      </div>
      <div className="mt-4 space-y-2">
        {Array.from({ length: Math.max(1, lines) }, (_, i) => (
          <Skeleton key={i} h={9} w={i === lines - 1 && lines > 1 ? '65%' : '100%'} />
        ))}
      </div>
      <div className="mt-4 flex gap-2">
        <Skeleton w={64} h={20} rounded="md" />
        <Skeleton w={48} h={20} rounded="md" />
      </div>
    </Busy>
  );
}

/**
 * Report-grid placeholder.
 * @param {object} props
 * @param {number}  [props.rows=8]
 * @param {number}  [props.cols=6]
 * @param {boolean} [props.header=true] Show a header row.
 * @param {string}  [props.className]
 * @param {string}  [props.label='Loading…']
 */
export function SkeletonTable({ rows = 8, cols = 6, header = true, className = '', label }) {
  const c = Math.max(1, cols);
  const gridStyle = { gridTemplateColumns: `minmax(0,1.6fr) repeat(${c - 1}, minmax(0,1fr))` };
  return (
    <Busy className={`overflow-hidden rounded-lg border border-line bg-card ${className}`} label={label}>
      {header && (
        <div className="grid gap-3 border-b border-neon-cyan/40 bg-subtle px-3 py-2.5" style={gridStyle}>
          {Array.from({ length: c }, (_, i) => <Skeleton key={i} h={9} w={i === 0 ? '55%' : '70%'} />)}
        </div>
      )}
      {Array.from({ length: Math.max(1, rows) }, (_, r) => (
        <div key={r} className={`grid gap-3 border-b border-line/70 px-3 py-2 last:border-b-0 ${r % 2 ? 'bg-subtle/45' : ''}`}
             style={gridStyle}>
          {Array.from({ length: c }, (_, i) => (
            <Skeleton key={i} h={9} w={i === 0 ? `${60 + ((r * 13) % 35)}%` : `${45 + ((r * 7 + i * 11) % 45)}%`}
                      className={i === 0 ? '' : 'ml-auto'} />
          ))}
        </div>
      ))}
    </Busy>
  );
}

/**
 * KPI tile placeholder(s).
 * @param {object} props
 * @param {number} [props.count=1] Number of tiles; >1 renders a responsive grid.
 * @param {string} [props.className]
 * @param {string} [props.label='Loading…']
 */
export function SkeletonKpi({ count = 1, className = '', label }) {
  const tiles = Array.from({ length: Math.max(1, count) }, (_, i) => (
    <div key={i} className="hud-panel p-4">
      <Skeleton w="50%" h={8} />
      <Skeleton w="70%" h={22} className="mt-3" rounded="md" />
      <div className="mt-3 flex items-center gap-2">
        <Skeleton w={36} h={14} rounded="md" />
        <Skeleton w="35%" h={8} />
      </div>
    </div>
  ));
  return (
    <Busy className={count > 1 ? `grid grid-cols-2 gap-3 md:grid-cols-4 ${className}` : className} label={label}>
      {tiles}
    </Busy>
  );
}
