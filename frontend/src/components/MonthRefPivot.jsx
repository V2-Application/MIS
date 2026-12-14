import React, { useState, useEffect, useRef } from 'react';
import { X, ChevronLeft, ChevronRight, ChevronDown, ArrowUp, ArrowDown, Loader2, Filter, Search, GripVertical } from 'lucide-react';
import MultiSearchSelect from './MultiSearchSelect';
import { cssRect, viewW } from '../lib/uiZoom';

/* Month Ref Data — PIVOT (AKASH mirror only).

   Rows are the picked dimensions, columns are one block per month in scope
   (planning-service /month-ref-data/pivot), each holding the picked values,
   then a Total block. Pivoted server-side and paged; this file only picks
   the shape and draws it. */

// Month dims are the columns of a pivot, so they are not offered as rows.
export const PIVOT_ROW_OPTIONS = [
  { value: 'ST_CD',   label: 'Store'        },
  { value: 'ST_NM',   label: 'Store Name'   },
  { value: 'SEG',     label: 'Segment'      },
  { value: 'DIV',     label: 'Division'     },
  { value: 'SUB_DIV', label: 'Sub Division' },
  { value: 'MAJ_CAT', label: 'Category'     },
];
// Variant Ref Data adds the season and the article levels below Category.
export const VARIANT_PIVOT_ROW_OPTIONS = [
  ...PIVOT_ROW_OPTIONS,
  { value: 'SSN',            label: 'Season'          },
  { value: 'ARTICLE_NUMBER', label: 'Variant Article' },
  { value: 'ART_DESC',       label: 'Description'     },
  { value: 'NEW_SIZE_DESC',     label: 'Size' },
  { value: 'NEW_COLOR_CODE',    label: 'Color Code' },
  { value: 'MRP',               label: 'MRP' },
  { value: 'REG_SEG',           label: 'Range Seg' },
  { value: 'MERGE_VENDOR_CODE', label: 'Vendor Code' },
  { value: 'MERGE_VENDOR_NAME', label: 'Vendor Name' },
  { value: 'M_FAB_MAIN_MVGR_1', label: 'Fab MVGR 1' },
  { value: 'M_FAB_MAIN_MVGR_2', label: 'Fab MVGR 2' },
  { value: 'M_WEAVE_01',        label: 'Weave 1' },
  { value: 'M_WEAVE_02',        label: 'Weave 2' },
];
const ROW_LABEL = Object.fromEntries(VARIANT_PIVOT_ROW_OPTIONS.map(o => [o.value, o.label]));

export const PIVOT_MEASURE_GROUPS = [
  { label: 'Actual', cols: [
    { key: 'ACT_SALE_Q', label: 'Act Qty' }, { key: 'ACT_SALE_V', label: 'Act Val' },
    { key: 'ACT_GM_VAL', label: 'Act GM' }, { key: 'ACT_AVG_STK_Q', label: 'Act Stk Q' },
    { key: 'ACT_AVG_STK_V', label: 'Act Stk V' } ] },
  { label: 'LYSP', cols: [
    { key: 'LYSP_SALE_Q', label: 'LYSP Qty' }, { key: 'LYSP_SALE_V', label: 'LYSP Val' },
    { key: 'LYSP_GM_VAL', label: 'LYSP GM' }, { key: 'LYSP_AVG_STK_Q', label: 'LYSP Stk Q' },
    { key: 'LYSP_AVG_STK_V', label: 'LYSP Stk V' } ] },
  { label: 'LYSM', cols: [
    { key: 'LYSM_SALE_Q', label: 'LYSM Qty' }, { key: 'LYSM_SALE_V', label: 'LYSM Val' },
    { key: 'LYSM_GM_VAL', label: 'LYSM GM' }, { key: 'LYSM_AVG_STK_Q', label: 'LYSM Stk Q' },
    { key: 'LYSM_AVG_STK_V', label: 'LYSM Stk V' } ] },
];
const MEASURE_LABEL = Object.fromEntries(PIVOT_MEASURE_GROUPS.flatMap(g => g.cols.map(c => [c.key, c.label])));
// Keep the picked values in the order the groups list them, whatever order they were ticked.
const MEASURE_ORDER = PIVOT_MEASURE_GROUPS.flatMap(g => g.cols.map(c => c.key));

const fmtCell = (v, digits = 0) => (v === null || v === undefined || v === '')
  ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: digits });

/* ── The picker ──────────────────────────────────────────────────────────── */
export function PivotPicker({ initial, onApply, onClose, rowOptions = PIVOT_ROW_OPTIONS }) {
  const [rows, setRows] = useState(initial?.rows || ['SEG']);
  const [measures, setMeasures] = useState(initial?.measures || ['ACT_SALE_V']);
  const toggle = k => setMeasures(m => (m.includes(k) ? m.filter(x => x !== k) : [...m, k]));
  const ok = rows.length > 0 && measures.length > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
          <span className="text-sm font-semibold text-gray-800">Pivot — months across the top</span>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-600 rounded hover:bg-gray-100">
            <X size={16} />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex flex-col gap-4">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Rows <span className="font-normal text-gray-400">— the order picked is the order of the columns</span>
            </label>
            <MultiSearchSelect value={rows} onChange={setRows} options={rowOptions}
              placeholder="Pick row columns" emptyLabel="None" />
            {rows.length > 0 && (
              <p className="mt-1 text-[11px] text-gray-500">{rows.map(k => ROW_LABEL[k] || k).join(' › ')}</p>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-gray-600">Values <span className="font-normal text-gray-400">— shown under every month</span></label>
              <button onClick={() => setMeasures([])} className="text-[10px] text-blue-700 hover:underline">Clear</button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {PIVOT_MEASURE_GROUPS.map(g => (
                <div key={g.label} className="border border-gray-200 rounded-lg p-2">
                  <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide mb-1">{g.label}</div>
                  {g.cols.map(c => (
                    <label key={c.key} className="flex items-center gap-2 py-0.5 text-xs text-gray-700 cursor-pointer">
                      <input type="checkbox" checked={measures.includes(c.key)} onChange={() => toggle(c.key)} />
                      {c.label}
                    </label>
                  ))}
                </div>
              ))}
            </div>
            <p className="mt-2 text-[10px] text-gray-400 leading-relaxed">
              Months come from the Fiscal Year / Month filter. Sale values in Total are sums; stock in Total is
              the average over the months that carry stock.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-200">
          <button onClick={onClose}
            className="px-3 py-1.5 border border-gray-300 text-gray-600 text-xs font-medium rounded-lg hover:bg-gray-50">
            Cancel
          </button>
          <button disabled={!ok}
            onClick={() => onApply({ rows, measures: MEASURE_ORDER.filter(k => measures.includes(k)) })}
            className="px-4 py-1.5 bg-blue-700 text-white text-xs font-medium rounded-lg hover:bg-blue-800 disabled:opacity-50">
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Excel-style value filter for one row column ────────────────────────────
   Fixed-positioned under its header so the grid's scroll box cannot clip it.
   Values come from `load()` (the page's distinct-values call, already narrowed
   by every OTHER filter); Apply hands back the ticked list, Clear removes it. */
function FilterPopover({ anchor, label, selected, load, onApply, onClose, narrowedBy = [] }) {
  const [values, setValues] = useState(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(() => new Set(selected || []));
  const box = useRef(null);
  useEffect(() => {
    let dead = false;
    load().then(v => { if (!dead) setValues((v || []).map(x => (x == null ? '' : String(x)))); })
      .catch(() => { if (!dead) setErr('Could not load values'); });
    return () => { dead = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onDown = e => { if (box.current && !box.current.contains(e.target)) onClose(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);
  const r = cssRect(anchor);
  const shown = (values || []).filter(v => v.toLowerCase().includes(q.toLowerCase()));
  const allShown = shown.length > 0 && shown.every(v => picked.has(v));
  const flipAll = () => setPicked(prev => {
    const s = new Set(prev);
    shown.forEach(v => (allShown ? s.delete(v) : s.add(v)));
    return s;
  });
  return (
    <div ref={box} style={{ position: 'fixed', top: r.bottom + 4, left: Math.min(r.left, viewW() - 260), width: 250, zIndex: 60 }}
      className="bg-white border border-gray-200 rounded-lg shadow-xl p-2 flex flex-col gap-2 text-xs font-normal normal-case">
      <div className="font-semibold text-gray-700">Filter: {label}</div>
      {narrowedBy.length > 0 && (
        <div className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-1">
          Only values inside the other filters ({narrowedBy.join(', ')}) — clear them to see all.
        </div>
      )}
      <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search…"
        className="w-full border border-gray-300 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500" />
      {err ? <div className="text-red-600">{err}</div> : !values ? (
        <div className="flex items-center gap-1.5 text-gray-400 py-2"><Loader2 size={12} className="animate-spin" /> Loading…</div>
      ) : (
        <>
          <label className="flex items-center gap-2 text-gray-600 border-b border-gray-100 pb-1 cursor-pointer">
            <input type="checkbox" checked={allShown} onChange={flipAll} /> {q ? 'All shown' : 'Select all'} ({shown.length})
          </label>
          <div className="max-h-56 overflow-y-auto flex flex-col">
            {shown.slice(0, 1000).map(v => (
              <label key={v} className="flex items-center gap-2 py-0.5 text-gray-700 cursor-pointer">
                <input type="checkbox" checked={picked.has(v)}
                  onChange={() => setPicked(prev => { const s = new Set(prev); if (s.has(v)) s.delete(v); else s.add(v); return s; })} />
                <span className="truncate" title={v}>{v === '' ? '(blank)' : v}</span>
              </label>
            ))}
          </div>
        </>
      )}
      <div className="flex items-center justify-end gap-2 border-t border-gray-100 pt-2">
        <button onClick={() => onApply([])} className="px-2 py-1 border border-gray-300 rounded text-gray-600 hover:bg-gray-50">Clear</button>
        <button onClick={() => onApply([...picked])} disabled={!values}
          className="px-3 py-1 bg-blue-700 text-white rounded hover:bg-blue-800 disabled:opacity-50">Apply</button>
      </div>
    </div>
  );
}

/* ── The grid: two header rows (month, value), sticky row columns ─────────── */
/* `labelOf` names a row column or a value (defaults to Month Ref's lists);
   `digits` is the decimals shown in a cell. */
export function PivotGrid({ result, loading, error, page, limit, sort, onSort, onPage,
  labelOf = k => ROW_LABEL[k] || MEASURE_LABEL[k] || k, digits = 0,
  /* Optional row-column filters: `filters` is { COL: [values] }, `getDistinct(col,
     otherFilters)` lists a column's values; both absent = no filter buttons. */
  filters = null, onFiltersChange = null, getDistinct = null }) {
  const [openFilter, setOpenFilter] = useState(null);   // { col, anchor }
  if (error) {
    return <div className="flex-1 flex items-center justify-center text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-4">{error}</div>;
  }
  if (!result) {
    return <div className="flex-1 flex items-center justify-center text-xs text-gray-400 gap-2"><Loader2 size={14} className="animate-spin" /> Building pivot…</div>;
  }
  const { dims, measures, months, data, total, totals = null } = result;
  const periods = [...months, { key: 'TOTAL', label: 'Total' }];
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const sortIcon = k => (sort?.key === k ? (sort.dir === 'desc' ? <ArrowDown size={10} /> : <ArrowUp size={10} />) : null);
  const nextSort = k => onSort(sort?.key === k && sort.dir === 'desc' ? { key: k, dir: 'asc' } : { key: k, dir: 'desc' });
  const leftOf = i => i * 130;   // sticky offset of row column i

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white rounded-lg border border-gray-200 shadow-sm">
      <div className="flex-1 min-h-0 overflow-auto relative">
        {loading && (
          <div className="absolute inset-0 z-30 bg-white/60 flex items-center justify-center">
            <Loader2 size={18} className="animate-spin text-blue-600" />
          </div>
        )}
        <table className="text-xs border-separate border-spacing-0 min-w-full">
          <thead className="sticky top-0 z-20">
            <tr>
              {dims.map((k, i) => (
                <th key={k} rowSpan={2} onClick={() => nextSort(k)} style={{ left: leftOf(i), width: 130, minWidth: 130, maxWidth: 130 }}
                  className="sticky z-30 bg-gray-100 border-b border-r border-gray-200 px-2 py-1.5 text-left font-semibold text-gray-700 cursor-pointer">
                  <span className="inline-flex items-center gap-1 w-full">
                    <span className="truncate">{labelOf(k)}</span>{sortIcon(k)}
                    {getDistinct && onFiltersChange && (
                      <button type="button" title={filters?.[k]?.length ? `Filtered: ${filters[k].length} value(s)` : 'Filter'}
                        onClick={e => { e.stopPropagation(); setOpenFilter({ col: k, anchor: e.currentTarget }); }}
                        className={`ml-auto p-0.5 rounded ${filters?.[k]?.length ? 'text-white bg-blue-600' : 'text-gray-400 hover:text-blue-600 hover:bg-blue-50'}`}>
                        <Filter size={10} />
                      </button>
                    )}
                  </span>
                </th>
              ))}
              {periods.map(p => (
                <th key={p.key} colSpan={measures.length}
                  className={`border-b border-r border-gray-200 px-2 py-1 text-center font-semibold text-white ${p.key === 'TOTAL' ? 'bg-amber-600' : 'bg-blue-700'}`}>
                  {p.label}
                </th>
              ))}
            </tr>
            <tr>
              {periods.flatMap(p => measures.map(m => {
                const k = `${p.key}__${m}`;
                return (
                  <th key={k} onClick={() => nextSort(k)}
                    className="bg-blue-50 border-b border-r border-gray-200 px-2 py-1 text-right font-medium text-gray-700 whitespace-nowrap cursor-pointer">
                    <span className="inline-flex items-center gap-1">{labelOf(m)}{sortIcon(k)}</span>
                  </th>
                );
              }))}
            </tr>
            {/* Σ row: the whole filtered result (every page), when the server sends it */}
            {totals && (
              <tr>
                <th colSpan={dims.length} style={{ left: 0, minWidth: dims.length * 130 }}
                  className="sticky z-30 bg-indigo-50 border-b border-r border-indigo-200 px-2 py-1 text-left font-bold text-indigo-900 whitespace-nowrap">
                  Σ Total{filters && Object.keys(filters).length ? ' (filtered)' : ''} · {total.toLocaleString('en-IN')} rows
                </th>
                {periods.flatMap(p => measures.map(m => {
                  const k = `${p.key}__${m}`;
                  return (
                    <th key={k} className={`border-b border-r border-indigo-200 px-2 py-1 text-right tabular-nums font-bold whitespace-nowrap ${
                      p.key === 'TOTAL' ? 'bg-amber-100 text-amber-900' : 'bg-indigo-50 text-indigo-900'}`}>
                      {fmtCell(totals[k], digits)}
                    </th>
                  );
                }))}
              </tr>
            )}
          </thead>
          <tbody>
            {data.length === 0 && (
              <tr><td colSpan={dims.length + periods.length * measures.length} className="px-3 py-6 text-center text-gray-400">No rows in scope.</td></tr>
            )}
            {data.map((row, ri) => (
              <tr key={ri} className={ri % 2 ? 'bg-gray-50/60' : 'bg-white'}>
                {dims.map((k, i) => (
                  <td key={k} style={{ left: leftOf(i), width: 130, minWidth: 130, maxWidth: 130 }}
                    className={`sticky z-10 border-b border-r border-gray-100 px-2 py-1 truncate text-gray-800 ${ri % 2 ? 'bg-gray-50' : 'bg-white'}`}
                    title={row[k] ?? ''}>
                    {row[k] ?? '—'}
                  </td>
                ))}
                {periods.flatMap(p => measures.map(m => {
                  const k = `${p.key}__${m}`;
                  return (
                    <td key={k} className={`border-b border-r border-gray-100 px-2 py-1 text-right tabular-nums whitespace-nowrap ${p.key === 'TOTAL' ? 'font-semibold bg-amber-50/60' : 'text-gray-700'}`}>
                      {fmtCell(row[k], digits)}
                    </td>
                  );
                }))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {openFilter && (
        <FilterPopover
          key={openFilter.col}
          anchor={openFilter.anchor}
          label={labelOf(openFilter.col)}
          selected={filters?.[openFilter.col]}
          narrowedBy={Object.keys(filters || {}).filter(k => k !== openFilter.col).map(labelOf)}
          load={() => {
            const other = { ...(filters || {}) }; delete other[openFilter.col];
            return getDistinct(openFilter.col, other);
          }}
          onApply={vals => {
            const next = { ...(filters || {}) };
            if (vals.length) next[openFilter.col] = vals; else delete next[openFilter.col];
            setOpenFilter(null); onFiltersChange(next);
          }}
          onClose={() => setOpenFilter(null)} />
      )}
      <div className="shrink-0 flex items-center justify-between px-3 py-2 border-t border-gray-100 text-xs text-gray-500">
        <span>
          {total.toLocaleString('en-IN')} rows · {months.length} months
          {filters && Object.keys(filters).length > 0 && onFiltersChange && (
            <button onClick={() => onFiltersChange({})} className="ml-2 text-blue-700 hover:underline">
              clear {Object.keys(filters).length} filter{Object.keys(filters).length > 1 ? 's' : ''}
            </button>
          )}
        </span>
        <div className="flex items-center gap-2">
          <span>Page {page} of {totalPages}</span>
          <button onClick={() => onPage(page - 1)} disabled={page <= 1 || loading}
            className="p-1 border border-gray-200 rounded disabled:opacity-40 hover:bg-gray-50"><ChevronLeft size={13} /></button>
          <button onClick={() => onPage(page + 1)} disabled={page >= totalPages || loading}
            className="p-1 border border-gray-200 rounded disabled:opacity-40 hover:bg-gray-50"><ChevronRight size={13} /></button>
        </div>
      </div>
    </div>
  );
}

/** `keys` put in the order of `order` (a list of keys); unknown keys go last, as they were.
 *  For pivot setups remembered from before row columns followed the list's order. */
export const inOptionOrder = (keys, order) => {
  const pos = k => { const i = order.indexOf(k); return i < 0 ? order.length : i; };
  return [...(keys || [])].sort((a, b) => pos(a) - pos(b));
};

/* ── Search + pick in click order ────────────────────────────────────────────
   Left: the options, searchable (every word must match, any order) and
   grouped by `o.group` when given. Right: what is picked, numbered in the
   order it was picked — that order is the column order; drag or ↑/↓ moves it.
   Enter in the search box picks the first unpicked match. */
export function OrderedPicker({ options, value, onChange, placeholder = 'Search…', height = 'h-72' }) {
  const [q, setQ] = useState('');
  const [shut, setShut] = useState({});               // collapsed groups
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const label = Object.fromEntries(options.map(o => [o.value, o.label]));
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hit = o => words.every(w => `${o.label} ${o.value} ${o.group || ''}`.toLowerCase().includes(w));
  const shown = options.filter(hit);
  const groups = [];
  shown.forEach(o => {
    const g = o.group || '';
    const last = groups[groups.length - 1];
    if (last && last.name === g) last.items.push(o); else groups.push({ name: g, items: [o] });
  });
  const flip = v => onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v]);
  const addAll = items => onChange([...value, ...items.map(o => o.value).filter(v => !value.includes(v))]);
  const move = (i, j) => {
    if (j < 0 || j >= value.length || i === j) return;
    const a = [...value]; const [x] = a.splice(i, 1); a.splice(j, 0, x); onChange(a);
  };

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
      {/* available */}
      <div className="border border-gray-200 rounded-lg flex flex-col min-w-0">
        <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-gray-100">
          <Search size={13} className="text-gray-400 shrink-0" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={placeholder}
            onKeyDown={e => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const first = shown.find(o => !value.includes(o.value));
              if (first) onChange([...value, first.value]);
            }}
            className="flex-1 min-w-0 text-xs outline-none bg-transparent" />
          {q && <button onClick={() => setQ('')} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>}
        </div>
        <div className={`${height} overflow-y-auto py-1`}>
          {!shown.length && <p className="px-3 py-4 text-[11px] text-gray-400 text-center">No match for “{q}”</p>}
          {groups.map(g => {
            const open = words.length > 0 || !shut[g.name];
            const nPicked = g.items.filter(o => value.includes(o.value)).length;
            return (
              <div key={g.name || '_'}>
                {g.name && (
                  <div className="flex items-center justify-between px-2 py-1 bg-gray-50 sticky top-0 z-[1]">
                    <button onClick={() => setShut(s => ({ ...s, [g.name]: !s[g.name] }))}
                      className="flex items-center gap-1 text-[11px] font-semibold text-gray-600">
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      {g.name}
                      <span className="font-normal text-gray-400">({nPicked ? `${nPicked}/` : ''}{g.items.length})</span>
                    </button>
                    {nPicked < g.items.length && (
                      <button onClick={() => addAll(g.items)} className="text-[10px] text-blue-700 hover:underline">+ all</button>
                    )}
                  </div>
                )}
                {open && g.items.map(o => {
                  const n = value.indexOf(o.value);
                  return (
                    <label key={o.value}
                      className={`flex items-center gap-2 px-3 py-1 text-xs cursor-pointer hover:bg-blue-50 ${n >= 0 ? 'text-blue-800' : 'text-gray-700'}`}>
                      <input type="checkbox" checked={n >= 0} onChange={() => flip(o.value)} className="accent-blue-700" />
                      <span className="truncate flex-1" title={o.label}>{o.label}</span>
                      {n >= 0 && <span className="rounded bg-blue-700 px-1.5 text-[10px] font-bold text-white">{n + 1}</span>}
                    </label>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {/* picked, in column order */}
      <div className="border border-gray-200 rounded-lg flex flex-col min-w-0">
        <div className="flex items-center justify-between px-2 py-1.5 border-b border-gray-100">
          <span className="text-[11px] font-semibold text-gray-600">
            Selected <span className="font-normal text-gray-400">— column order ({value.length})</span>
          </span>
          {value.length > 0 && <button onClick={() => onChange([])} className="text-[10px] text-blue-700 hover:underline">Clear all</button>}
        </div>
        <div className={`${height} overflow-y-auto py-1`}>
          {!value.length && <p className="px-3 py-4 text-[11px] text-gray-400 text-center">Tick items on the left — they line up here in the order you pick them.</p>}
          {value.map((v, i) => (
            <div key={v} draggable
              onDragStart={() => setDrag(i)}
              onDragOver={e => { e.preventDefault(); if (over !== i) setOver(i); }}
              onDrop={e => { e.preventDefault(); if (drag != null) move(drag, i); setDrag(null); setOver(null); }}
              onDragEnd={() => { setDrag(null); setOver(null); }}
              className={`group flex items-center gap-1.5 px-2 py-1 text-xs text-gray-700 hover:bg-gray-50
                ${over === i && drag !== i ? 'border-t-2 border-blue-500' : 'border-t-2 border-transparent'} ${drag === i ? 'opacity-40' : ''}`}>
              <GripVertical size={12} className="text-gray-300 cursor-grab shrink-0" />
              <span className="w-5 text-right text-[10px] font-bold text-blue-700 shrink-0">{i + 1}</span>
              <span className="truncate flex-1" title={label[v] || v}>{label[v] || v}</span>
              <button onClick={() => move(i, i - 1)} disabled={i === 0} title="Move up"
                className="p-0.5 text-gray-400 hover:text-gray-700 disabled:opacity-20"><ArrowUp size={11} /></button>
              <button onClick={() => move(i, i + 1)} disabled={i === value.length - 1} title="Move down"
                className="p-0.5 text-gray-400 hover:text-gray-700 disabled:opacity-20"><ArrowDown size={11} /></button>
              <button onClick={() => onChange(value.filter(x => x !== v))} title="Remove"
                className="p-0.5 text-gray-400 hover:text-red-600"><X size={11} /></button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ── A general picker: rows, values and (optionally) months ──────────────────
   For pages whose row / value vocabulary comes from the server. Options are
   [{ value, label, group? }]; `monthOptions` absent hides the month section.
   pickOrder 'list' (default): rows / values follow the list's order.
   pickOrder 'click': searchable two-pane pickers, columns follow the order
   they were picked and can be reordered (Month Plan Saved / Live, 29-Oct-2026). */
export function PivotSetup({ title = 'Pivot — months across the top', rowOptions, measureOptions,
  monthOptions = null, monthsWord = 'Months', initial, onApply, onClose, extra = null, pickOrder = 'list' }) {
  const byClick = pickOrder === 'click';
  const inOrder = (opts, picked) => opts.map(o => o.value).filter(v => picked.includes(v));
  // keeps the given order, drops what is no longer offered
  const known = (opts, picked) => (picked || []).filter(v => opts.some(o => o.value === v));
  const fix = byClick ? known : inOrder;
  // Row columns follow the dropdown's order, not the order they were clicked
  // (operator, 16-Oct-2026), the same as values and months already do.
  const [rows, setRowsRaw] = useState(() => fix(rowOptions, initial?.rows || []));
  const setRows = v => setRowsRaw(fix(rowOptions, v || []));
  // Values (the columns across the top) follow the list's order too, not the
  // order they were ticked (operator, 19-Oct-2026).
  const [measures, setMeasuresRaw] = useState(() => fix(measureOptions, initial?.measures || []));
  const setMeasures = v => setMeasuresRaw(fix(measureOptions, v || []));
  const [months, setMonths] = useState(initial?.months || (monthOptions || []).map(o => o.value));
  const rowLabel = Object.fromEntries(rowOptions.map(o => [o.value, o.label]));
  const measureLabel = Object.fromEntries(measureOptions.map(o => [o.value, o.label]));
  const flip = (list, set, v) => set(list.includes(v) ? list.filter(x => x !== v) : [...list, v]);
  const ok = rows.length > 0 && measures.length > 0 && (!monthOptions || months.length > 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className={`relative bg-white rounded-xl shadow-2xl w-full ${byClick ? 'max-w-4xl max-h-[92vh]' : 'max-w-2xl max-h-[85vh]'} flex flex-col`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
          <span className="text-sm font-semibold text-gray-800">{title}</span>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-600 rounded hover:bg-gray-100"><X size={16} /></button>
        </div>
        <div className="p-4 overflow-y-auto flex flex-col gap-4">
          {byClick ? (
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">
                Rows — hierarchy <span className="font-normal text-gray-400">(columns follow the order you pick them)</span>
              </label>
              <OrderedPicker options={rowOptions} value={rows} onChange={setRows}
                placeholder={`Search ${rowOptions.length} row columns…`} height="h-36" />
            </div>
          ) : (
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Rows — hierarchy <span className="font-normal text-gray-400">(columns follow the list's order)</span>
            </label>
            <MultiSearchSelect value={rows} onChange={setRows} options={rowOptions} placeholder="Pick row columns" emptyLabel="None" />
            {rows.length > 0 && <p className="mt-1 text-[11px] text-gray-500">{rows.map(k => rowLabel[k] || k).join(' › ')}</p>}
          </div>
          )}

          {/* optional page-specific control (Day Wise Plan Live: date vertical / horizontal) */}
          {extra}

          {monthOptions && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs font-medium text-gray-600">{monthsWord} <span className="font-normal text-gray-400">— one column block each</span></label>
                <button onClick={() => setMonths(months.length === monthOptions.length ? [] : monthOptions.map(o => o.value))}
                  className="text-[10px] text-blue-700 hover:underline">
                  {months.length === monthOptions.length ? 'Clear' : 'All'}
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {monthOptions.map(o => (
                  <button key={o.value} onClick={() => flip(months, setMonths, o.value)}
                    className={`px-2 py-0.5 rounded-full text-[11px] border transition ${months.includes(o.value)
                      ? 'bg-blue-100 border-blue-400 text-blue-700' : 'bg-white border-gray-200 text-gray-400 hover:border-gray-400'}`}>
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {byClick ? (
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">
                Values <span className="font-normal text-gray-400">— shown under every month, in the order you pick them</span>
              </label>
              <OrderedPicker options={measureOptions} value={measures} onChange={setMeasures}
                placeholder={`Search ${measureOptions.length} values… (e.g. "b2 act qty")`} />
            </div>
          ) : (
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-gray-600">Values <span className="font-normal text-gray-400">— shown under every month</span></label>
              <button onClick={() => setMeasures([])} className="text-[10px] text-blue-700 hover:underline">Clear</button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-0.5 border border-gray-200 rounded-lg p-2">
              {measureOptions.map(o => {
                const n = measures.indexOf(o.value);
                return (
                  <label key={o.value} className="flex items-center gap-2 py-0.5 text-xs text-gray-700 cursor-pointer">
                    <input type="checkbox" checked={n >= 0} onChange={() => flip(measures, setMeasures, o.value)} />
                    <span className="truncate" title={o.label}>{o.label}</span>
                  </label>
                );
              })}
            </div>
            {measures.length > 0 && <p className="mt-1 text-[11px] text-gray-500">{measures.map(k => measureLabel[k] || k).join(' › ')}</p>}
          </div>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-gray-200">
          <button onClick={onClose} className="px-3 py-1.5 border border-gray-300 text-gray-600 text-xs font-medium rounded-lg hover:bg-gray-50">Cancel</button>
          <button disabled={!ok}
            onClick={() => onApply({
              rows, measures,
              ...(monthOptions ? { months: inOrder(monthOptions, months) } : {}),
            })}
            className="px-4 py-1.5 bg-blue-700 text-white text-xs font-medium rounded-lg hover:bg-blue-800 disabled:opacity-50">
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}
