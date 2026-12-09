import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Columns3, Download, Link2,
         Loader2, Save, Search, SlidersHorizontal, Star, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { v2p, saveBlob, errText } from '../services/v2pulseApi';
import PulseGrid from '../components/PulseGrid';
import FilterPopover from '../components/FilterPopover';
import { fmtCell, fmtDate } from '../utils/format';

/* A V2Pulse master: one curated V2RETAIL.PULSE view as an Excel-style grid, laid out like V2Pulse -
   header (Favourite / Copy link / Download Excel), Data / Columns / About tabs, filter chips by
   column group, a search box, Filter / density / Columns, the paged grid and the pager.

   Everything is server-side (search, filters, sort, paging, value lists, export), exactly the
   queries V2Pulse runs, so the counts match. Saved views keep search + filters + sort + columns. */
const SIZES = [25, 50, 100, 250, 500];
const OPLABEL = { eq: '=', ne: '≠', contains: 'contains', starts: 'starts with', gt: '>', gte: '≥', lt: '<', lte: '≤', in: 'is', empty: 'is empty', notempty: 'is not empty' };

function FilterBuilder({ columns, filters, onChange }) {
  const [col, setCol] = useState(columns.find(c => c.filterable !== false)?.name || '');
  const [op, setOp] = useState('contains');
  const [val, setVal] = useState('');
  const c = columns.find(x => x.name === col);
  const ops = c?.type === 'number' ? ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty']
    : (c?.type === 'date' || c?.type === 'datetime') ? ['eq', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty']
    : ['contains', 'starts', 'eq', 'ne', 'empty', 'notempty'];
  const add = () => {
    if (!col) return;
    if (!['empty', 'notempty'].includes(op) && val.trim() === '') return toast.error('Give a value');
    onChange([...filters.filter(f => !(f.col === col && f.op === op)), { col, op, value: ['empty', 'notempty'].includes(op) ? null : val.trim() }]);
    setVal('');
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <select value={col} onChange={e => { setCol(e.target.value); setOp('contains'); }} className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1 max-w-[200px]">
        {columns.filter(x => x.filterable !== false).map(x => <option key={x.name} value={x.name}>{x.label || x.name}</option>)}
      </select>
      <select value={ops.includes(op) ? op : ops[0]} onChange={e => setOp(e.target.value)} className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1">
        {ops.map(o => <option key={o} value={o}>{OPLABEL[o]}</option>)}
      </select>
      {!['empty', 'notempty'].includes(ops.includes(op) ? op : ops[0]) && (
        <input value={val} onChange={e => setVal(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()}
          type={c?.type === 'date' ? 'date' : 'text'} placeholder="value"
          className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1 w-40" />
      )}
      <button type="button" onClick={() => { if (!ops.includes(op)) setOp(ops[0]); add(); }} className="rounded-lg bg-indigo-600 text-white px-2.5 py-1 font-semibold hover:bg-indigo-700">Add</button>
    </div>
  );
}

export default function MasterPage() {
  const { code } = useParams();
  const [m, setM] = useState(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState('data');
  const [q, setQ] = useState('');
  const [qLive, setQLive] = useState('');
  const [filters, setFilters] = useState([]);
  const [sort, setSort] = useState(null);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(100);
  const [density, setDensity] = useState('M');
  const [hidden, setHidden] = useState(new Set());
  const [data, setData] = useState({ data: [], total: 0, pages: 1 });
  const [loading, setLoading] = useState(false);
  const [showFilter, setShowFilter] = useState(false);
  const [showCols, setShowCols] = useState(false);
  const [pop, setPop] = useState(null);
  const [views, setViews] = useState([]);
  const [showViews, setShowViews] = useState(false);
  const [fav, setFav] = useState(false);
  const [exporting, setExporting] = useState(false);
  const colsRef = useRef(null);

  useEffect(() => {
    let live = true;
    setM(null); setErr(''); setFilters([]); setSort(null); setPage(1); setQ(''); setQLive('');
    v2p.master(code).then(x => {
      if (!live) return;
      setM(x);
      setHidden(new Set(x.columns.filter(c => c.hidden).map(c => c.name)));
    }).catch(e => live && setErr(errText(e, 'Master not found')));
    v2p.masterViews(code).then(v => live && setViews(v)).catch(() => {});
    v2p.favorites().then(f => live && setFav(f.some(x => x.kind === 'master' && x.ref === code))).catch(() => {});
    return () => { live = false; };
  }, [code]);

  useEffect(() => { const t = setTimeout(() => { setQLive(q); setPage(1); }, 350); return () => clearTimeout(t); }, [q]);

  const params = useMemo(() => ({
    q: qLive, filters: filters.length ? JSON.stringify(filters) : '', sort: sort?.key || '', dir: sort?.dir || 'asc', page, size,
  }), [qLive, filters, sort, page, size]);

  useEffect(() => {
    if (!m) return undefined;
    const ctl = new AbortController();
    setLoading(true);
    v2p.masterRows(code, params, ctl.signal)
      .then(r => { setData(r); setLoading(false); })
      .catch(e => { if (!ctl.signal.aborted) { setLoading(false); toast.error(errText(e)); } });
    return () => ctl.abort();
  }, [m, code, params]);

  const visibleCols = useMemo(() => (m?.columns || []).filter(c => !hidden.has(c.name)), [m, hidden]);
  const columns = visibleCols.map(c => ({
    key: c.name, label: c.label || c.name, align: c.type === 'number' ? 'right' : 'left',
    filterable: c.filterable !== false, render: (v) => fmtCell(v, c.type),
  }));
  const groups = useMemo(() => {
    const g = new Map();
    for (const c of m?.columns || []) if (c.group && c.filterable !== false) { if (!g.has(c.group)) g.set(c.group, []); g.get(c.group).push(c); }
    return [...g.entries()];
  }, [m]);

  const valueFilter = (name) => filters.find(f => f.col === name && f.op === 'in');
  const setValueFilter = (name, values) => {
    setFilters(fs => [...fs.filter(f => !(f.col === name && f.op === 'in')), ...(values.length ? [{ col: name, op: 'in', value: values }] : [])]);
    setPage(1);
  };
  const loadValues = useCallback((q2) => {
    if (!pop) return [];
    const others = filters.filter(f => f.col !== pop.col.key);
    return v2p.masterValues(code, { column: pop.col.key, q: q2, filters: others.length ? JSON.stringify(others) : '' })
      .then(v => v.map(x => ({ value: x.value === '(Blanks)' ? '(Blanks)' : x.value, count: x.count })));
  }, [pop, code, filters]);

  const onSort = (k) => { setSort(s => (s?.key === k ? (s.dir === 'asc' ? { key: k, dir: 'desc' } : null) : { key: k, dir: 'asc' })); setPage(1); };

  const doExport = async () => {
    setExporting(true);
    try {
      const r = await v2p.masterExport(code, { ...params, page: undefined, size: undefined, columns: visibleCols.map(c => c.name).join(',') });
      saveBlob(r.data, `${code}.xlsx`);
    } catch (e) { toast.error(errText(e, 'Export failed')); } finally { setExporting(false); }
  };
  const toggleFav = async () => {
    try { if (fav) await v2p.removeFavorite('master', code); else await v2p.addFavorite('master', code, m.name); setFav(!fav); }
    catch (e) { toast.error(errText(e)); }
  };
  const saveView = async () => {
    const name = window.prompt('Name this view');   // eslint-disable-line no-alert
    if (!name) return;
    try {
      await v2p.saveView(code, name, { q, filters, sort, size, hidden: [...hidden] });
      setViews(await v2p.masterViews(code)); toast.success('View saved');
    } catch (e) { toast.error(errText(e)); }
  };
  const applyView = (v) => {
    const s = v.state || {};
    setQ(s.q || ''); setQLive(s.q || ''); setFilters(s.filters || []); setSort(s.sort || null);
    setSize(SIZES.includes(s.size) ? s.size : 100); if (s.hidden) setHidden(new Set(s.hidden)); setPage(1); setShowViews(false);
  };

  if (err) return <div className="v2pulse-root p-4"><p className="text-sm text-rose-600">{err}</p><Link to="/v2pulse/masters" className="text-xs text-indigo-600 hover:underline">Back to the masters</Link></div>;
  if (!m) return <div className="v2pulse-root p-6 flex items-center gap-2 text-sm text-gray-500"><Loader2 size={14} className="animate-spin" /> Loading master…</div>;

  const btn = 'inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800';
  return (
    <div className="v2pulse-root flex flex-col gap-2 min-h-0 flex-1">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] text-gray-500"><Link to="/v2pulse/masters" className="hover:underline">V2Pulse › Masters</Link></p>
          <h1 className="text-lg font-semibold truncate">{m.name}</h1>
          {m.description && <p className="text-xs text-gray-500 line-clamp-1" title={m.description}>{m.description}</p>}
          <p className="text-[11px] text-gray-500 mt-0.5 flex flex-wrap gap-x-3">
            <span>Code <span className="font-mono">{m.code}</span></span>
            <span>Rows <span className="font-semibold">{Number(data.total || m.row_count || 0).toLocaleString('en-IN')}</span></span>
            <span>Columns <span className="font-semibold">{m.columns.length}</span></span>
            <span>Layer {m.layer === 'central' ? 'Central' : 'Department'}</span>
            {m.owner_dept && <span>Owner {m.owner_dept}</span>}
            {m.steward_name && <span>Steward {m.steward_name}</span>}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button type="button" onClick={toggleFav} className={btn}><Star size={13} className={fav ? 'fill-amber-400 text-amber-400' : ''} /> Favourite</button>
          <button type="button" onClick={() => { navigator.clipboard?.writeText(window.location.href); toast.success('Link copied'); }} className={btn}><Link2 size={13} /> Copy link</button>
          <button type="button" onClick={doExport} disabled={exporting}
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 text-white px-3 py-1.5 text-xs font-semibold hover:bg-indigo-700 disabled:opacity-60">
            {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} Download Excel
          </button>
        </div>
      </div>

      <div className="flex gap-1 border-b border-gray-200 dark:border-gray-700">
        {[['data', 'Data'], ['columns', `Columns (${m.columns.length})`], ['about', 'About']].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)}
            className={`px-3 py-1.5 text-sm border-b-2 -mb-px ${tab === k ? 'border-indigo-600 text-indigo-600 font-semibold' : 'border-transparent text-gray-600 dark:text-gray-400 hover:text-indigo-600'}`}>{l}</button>
        ))}
      </div>

      {tab === 'columns' && (
        <div className="overflow-auto border border-gray-200 dark:border-gray-700 rounded-lg">
          <table className="min-w-full text-xs">
            <thead className="bg-gray-50 dark:bg-gray-900"><tr>{['Column', 'Label', 'Type', 'Key', 'Searchable', 'Filterable', 'Shown'].map(h => <th key={h} className="px-2 py-1 text-left">{h}</th>)}</tr></thead>
            <tbody>{m.columns.map(c => (
              <tr key={c.name} className="border-t border-gray-100 dark:border-gray-800">
                <td className="px-2 py-1 font-mono">{c.name}</td><td className="px-2 py-1">{c.label}</td><td className="px-2 py-1">{c.type}</td>
                <td className="px-2 py-1">{c.key ? 'Yes' : ''}</td><td className="px-2 py-1">{c.searchable ? 'Yes' : ''}</td>
                <td className="px-2 py-1">{c.filterable !== false ? 'Yes' : ''}</td><td className="px-2 py-1">{c.hidden ? 'Hidden' : 'Yes'}</td>
              </tr>))}</tbody>
          </table>
        </div>
      )}

      {tab === 'about' && (
        <div className="text-sm space-y-2 max-w-3xl">
          <p>{m.description || 'No description.'}</p>
          {m.refresh_note && <p className="text-xs text-gray-500">Refresh: {m.refresh_note}</p>}
          {m.profiled_at && <p className="text-xs text-gray-500">Row count checked {fmtDate(m.profiled_at)}</p>}
          {m.tags?.length > 0 && <p className="flex flex-wrap gap-1">{m.tags.map(t => <span key={t} className="rounded-full bg-gray-100 dark:bg-gray-800 px-2 py-0.5 text-[11px]">{t}</span>)}</p>}
        </div>
      )}

      {tab === 'data' && (
        <>
          {groups.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-2 py-1.5">
              {groups.map(([g, cs]) => {
                const n = cs.filter(c => filters.some(f => f.col === c.name)).length;
                return (
                  <button key={g} type="button" onClick={(e) => setPop({ col: { key: cs[0].name, label: cs[0].label || cs[0].name }, anchor: e.currentTarget, group: cs })}
                    className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 px-2 py-0.5 text-[11px] uppercase hover:bg-gray-50 dark:hover:bg-gray-800">
                    {g}: <span className="font-semibold">{n ? `${n} set` : 'ALL'}</span> <ChevronDown size={10} />
                  </button>
                );
              })}
              {filters.length > 0 && <button type="button" onClick={() => { setFilters([]); setPage(1); }} className="text-[11px] text-indigo-600 hover:underline">Clear</button>}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2 py-1.5 flex-1 min-w-[220px] max-w-md">
              <Search size={13} className="text-gray-400" />
              <input value={q} onChange={e => setQ(e.target.value)} className="w-full bg-transparent text-xs focus:outline-none"
                placeholder={`Search ${m.columns.filter(c => c.searchable).slice(0, 3).map(c => (c.label || c.name).toLowerCase()).join(', ') || 'this master'}…`} />
              {q && <button type="button" onClick={() => setQ('')}><X size={12} className="text-gray-400" /></button>}
            </div>
            <button type="button" onClick={() => setShowFilter(v => !v)} className={btn}>
              <SlidersHorizontal size={13} /> Filter {filters.length > 0 && <span className="rounded-full bg-indigo-500 text-white px-1.5 text-[10px]">{filters.length}</span>}
            </button>
            <div className="relative">
              <button type="button" onClick={() => setShowViews(v => !v)} className={btn}><Save size={13} /> Views {views.length ? `(${views.length})` : ''}</button>
              {showViews && (
                <div className="absolute z-40 left-0 top-full mt-1 w-64 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl p-1 text-xs">
                  <button type="button" onClick={saveView} className="w-full text-left px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 text-indigo-600 font-semibold">+ Save current view</button>
                  {views.map(v => (
                    <div key={v.id} className="flex items-center gap-1 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700">
                      <button type="button" onClick={() => applyView(v)} className="flex-1 text-left truncate">{v.name}</button>
                      <button type="button" onClick={async () => { await v2p.deleteView(code, v.id); setViews(await v2p.masterViews(code)); }} title="Delete"><Trash2 size={11} className="text-gray-400 hover:text-rose-600" /></button>
                    </div>
                  ))}
                  {!views.length && <p className="px-2 py-1 text-gray-400">No saved views yet</p>}
                </div>
              )}
            </div>
            <div className="ml-auto inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
              {['S', 'M', 'L'].map(d => <button key={d} type="button" onClick={() => setDensity(d)} className={`px-2 py-1.5 ${density === d ? 'bg-indigo-600 text-white' : 'hover:bg-gray-50 dark:hover:bg-gray-800'}`}>{d}</button>)}
            </div>
            <div className="relative" ref={colsRef}>
              <button type="button" onClick={() => setShowCols(v => !v)} className={btn}><Columns3 size={13} /> Columns <span className="text-gray-500">{visibleCols.length}</span></button>
              {showCols && (
                <div className="absolute z-40 right-0 top-full mt-1 w-64 max-h-80 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl p-1 text-xs">
                  <div className="flex gap-2 px-1.5 pb-1 border-b border-gray-100 dark:border-gray-700 mb-1">
                    <button type="button" onClick={() => setHidden(new Set())} className="text-indigo-600 hover:underline">show all</button>
                    <button type="button" onClick={() => setHidden(new Set(m.columns.filter(c => c.hidden).map(c => c.name)))} className="text-indigo-600 hover:underline">default</button>
                  </div>
                  {m.columns.map(c => (
                    <label key={c.name} className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer">
                      <input type="checkbox" checked={!hidden.has(c.name)} onChange={() => setHidden(h => { const n = new Set(h); n.has(c.name) ? n.delete(c.name) : n.add(c.name); return n; })} />
                      <span className="truncate">{c.label || c.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>

          {showFilter && (
            <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-2 space-y-1.5">
              <FilterBuilder columns={m.columns} filters={filters} onChange={(f) => { setFilters(f); setPage(1); }} />
              {filters.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {filters.map((f, i) => {
                    const c = m.columns.find(x => x.name === f.col);
                    return (
                      <span key={i} className="inline-flex items-center gap-1 rounded-full bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 text-[11px]">
                        {c?.label || f.col} {OPLABEL[f.op]} {Array.isArray(f.value) ? f.value.slice(0, 3).join(', ') + (f.value.length > 3 ? ` +${f.value.length - 3}` : '') : (f.value ?? '')}
                        <button type="button" onClick={() => { setFilters(filters.filter((_, j) => j !== i)); setPage(1); }}><X size={10} /></button>
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="flex-1 min-h-[300px] flex flex-col">
            <PulseGrid columns={columns} rows={data.data || []} frozen={1} density={density} sort={sort} onSort={onSort}
              filtered={Object.fromEntries(filters.map(f => [f.col, true]))} loading={loading}
              onFilterClick={(col, anchor) => setPop({ col, anchor })} maxHeight="calc(100vh - 330px)" />
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600 dark:text-gray-400">
            <span>{loading ? <span className="inline-flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> Loading…</span>
              : `${Number(data.total || 0).toLocaleString('en-IN')} rows`}</span>
            <span className="ml-auto">Rows per page</span>
            <select value={size} onChange={e => { setSize(Number(e.target.value)); setPage(1); }} className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1 py-0.5">
              {SIZES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <button type="button" disabled={page <= 1} onClick={() => setPage(1)} className="p-1 disabled:opacity-30"><ChevronsLeft size={13} /></button>
            <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="p-1 disabled:opacity-30"><ChevronLeft size={13} /></button>
            <span>Page {page} of {data.pages || 1}</span>
            <button type="button" disabled={page >= (data.pages || 1)} onClick={() => setPage(p => p + 1)} className="p-1 disabled:opacity-30"><ChevronRight size={13} /></button>
            <button type="button" disabled={page >= (data.pages || 1)} onClick={() => setPage(data.pages || 1)} className="p-1 disabled:opacity-30"><ChevronsRight size={13} /></button>
          </div>
        </>
      )}

      {pop && (
        <FilterPopover anchor={pop.anchor} title={pop.group ? `${pop.col.label}` : pop.col.label} load={loadValues}
          selected={valueFilter(pop.col.key)?.value || []}
          onApply={({ values }) => { setValueFilter(pop.col.key, values); setPop(null); }}
          onClose={() => setPop(null)} />
      )}
    </div>
  );
}
