import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, RefreshCw, Download, Search, ArrowUp, ArrowDown, X, PackageOpen,
         AlertTriangle, FileSpreadsheet, Filter, Plus, SlidersHorizontal, Save, Rows3, Tag, Truck,
         Store, Package, CalendarRange, Play } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfVarPoPendParams, getSfVarPoPendResult, getSfVarPoPendValues,
         exportSfVarPoPend } from '../services/api';
import { PickList } from './SfMisReports';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportToolbar, RowsByChips, fullCls, fmtUnit, isValueCol } from '../components/ReportToolbar';
import TreeGrid, { arrayTreeLevel } from '../components/TreeGrid';

/* Snowflake MIS — VARIANT ARTICLE PO PENDING.

   The user's PO-PENDING sheet (PR-PO-FORMAT-NEW.xlsb) and only its columns:

       STORE_NM │ STORE CODE │ PO NUMBER │ PO DOCUMENT DATE │ PO DELIVERY DATE │ VAR-ARTICLE
         ││ CM-TOTAL-PO-RAISED-QTY │ CM-TOTAL-PO-RAISED-VAL │ CM-DEL-PEND-PO-QTY │ CM-DEL-PEND-PO-VAL
         ││ CM+1-… … CM+15-… (the same four per delivery month) ││ TOTAL-…

   ITS OWN TAB (ml-engine sf_var_po_pend.py) over BRONZE.ST_VAR_PO, which the PO Variant Article tab
   loads. A row is a PO line still pending (EKPO-MENGE − EKET-WEMNG > 0), raised by the To date, due
   by the end of CM+15. Calendar months (23-Nov-2026): OVERDUE = due before the 1st of the To date's
   month, CM = that whole month from the 1st. One block of four numbers
   per EKET delivery month; `months` picks which of CM+1..CM+15 are shown (null = all fifteen), and a
   line due in an unpicked month is left out of the rows. Every article PO type; STO and service
   POs are not in the table. */

const PAGE_SIZE = 200;
const DRAW_CAP = 300;
const nFmt = (n) => (n === null || n === undefined || n === ''
  ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};
const OPS = ['>', '>=', '<', '<=', '=', '!='];
const todayIso = () => new Date().toLocaleDateString('en-CA');
const dayDiff = (d) => Math.round((Date.parse(d) - Date.parse(todayIso())) / 864e5);
const stamp = (s) => String(s || '').replace('T', ' ').slice(0, 16);
const MAX_MONTHS = 15;
const ALL_MONTHS = Array.from({ length: MAX_MONTHS }, (_x, i) => i + 1);
// The server's default To date: yesterday - the nightly snapshot has no PO raised today yet.
const yesterdayIso = () => new Date(Date.now() - 864e5).toLocaleDateString('en-CA');
// 'Nov-26' for the k-th month after the To date's month (blank To = yesterday, as the server).
const monthLabel = (to, k) => {
  const d = new Date(`${(to || yesterdayIso()).slice(0, 7)}-01T00:00:00`);
  d.setMonth(d.getMonth() + k);
  return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }).replace(' ', '-');
};
// The block a measure column belongs to: CM, CM+k or TOTAL.
const blockOf = (c) => { const m = /^(OVERDUE|CM(?:\+\d+)?)-/.exec(c); return m ? m[1] : 'TOTAL'; };
const WINDOW_LABELS = {
  all: 'Today — CM is always the current month',
  relative: 'Rolling — the To date as days from today',
  fixed: 'Fixed — exactly this To date',
};

/* One filter dimension's values among the sheet's own lines, the OTHER filters applied. */
function FilterPanel({ dim, scope, filters, value, onChange, onRemove }) {
  const [opts, setOpts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [q, setQ] = useState('');
  const abort = useRef(null);

  useEffect(() => {
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    getSfVarPoPendValues({ dim, ...scope, filters }, ac.signal)
      .then(({ data }) => { if (abort.current === ac) { setOpts(data.values || []); setTruncated(!!data.truncated); } })
      .catch(e => { if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message); })
      .finally(() => { if (abort.current === ac) setBusy(false); });
    return () => ac.abort();
  }, [dim, scope, filters]);

  const matched = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? opts.filter(o => String(o).toLowerCase().includes(t)) : opts;
  }, [opts, q]);
  const shown = useMemo(() => matched.slice(0, DRAW_CAP), [matched]);
  const picked = useMemo(() => new Set(value), [value]);
  const allPicked = matched.length > 0 && matched.every(o => picked.has(o));
  const pickAll = () => onChange([...value, ...matched.filter(o => !picked.has(o))]);

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300 truncate">{dim}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          {busy && <Loader2 size={11} className="animate-spin text-gray-400" />}
          <span className="text-[10px] text-gray-500 tabular-nums">{value.length} picked</span>
          <button onClick={onRemove} title={`Remove the ${dim} filter`}
            className="rounded p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600"><X size={11} /></button>
        </span>
      </div>
      <div className="flex items-center gap-1 px-1.5 border-b border-gray-100 dark:border-gray-700">
        <Search size={11} className="text-gray-400 shrink-0" />
        <input value={q} onChange={e => setQ(e.target.value)}
          placeholder={`${opts.length}${truncated ? '+' : ''} values`}
          className="flex-1 min-w-0 text-[11px] py-1 bg-transparent focus:outline-none" />
        <button type="button" onClick={pickAll} disabled={allPicked || !matched.length}
          className="shrink-0 text-[10px] font-semibold text-sky-600 dark:text-sky-400 hover:underline disabled:opacity-35 disabled:no-underline disabled:cursor-default">
          {q.trim() ? `All ${matched.length}` : 'All'}
        </button>
        <span className="shrink-0 text-[10px] text-gray-300 dark:text-gray-600">|</span>
        <button type="button" onClick={() => onChange([])} disabled={!value.length}
          className="shrink-0 pr-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-35 disabled:no-underline disabled:cursor-default">
          Clear
        </button>
      </div>
      <div className="max-h-32 overflow-y-auto p-1 space-y-0.5">
        {shown.map(v => (
          <button key={v} type="button"
            onClick={() => onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v])}
            className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
            <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(v) ? 'bg-cyan-500 border-cyan-500' : 'border-gray-300 dark:border-gray-500'}`} />
            <span className="truncate">{v}</span>
          </button>
        ))}
        {!busy && !shown.length && <p className="text-[11px] text-gray-400 px-1.5 py-1">no values</p>}
        {matched.length > shown.length && (
          <p className="text-[10px] text-gray-400 px-1.5 py-1">{matched.length - shown.length} more match — All takes them too</p>
        )}
        {truncated && (
          <p className="text-[10px] text-amber-600 px-1.5 py-1">list capped — type to narrow, or filter something above this first</p>
        )}
      </div>
    </div>
  );
}

/* `report` a saved report, opened; `draft` the report being built (save panel at the bottom);
   neither: the plain page, the full sheet. The same contract as SfVarPo. */
export default function SfVarPoPend({ report = null, draft = null, onSave = null, onCancel = null,
                                      saving = false }) {
  const seed = draft?.definition || report?.definition || null;
  const seedTo = useMemo(() => {
    if (report?.request) return report.request.to_date || '';
    const w = seed?.window || {};
    if (w.mode === 'relative' && w.to_off !== null && w.to_off !== undefined)
      return new Date(Date.parse(todayIso()) + w.to_off * 864e5).toISOString().slice(0, 10);
    if (w.mode === 'fixed') return w.to || '';
    return '';
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the seed is read once, on mount
  const [meta, setMeta] = useState(null);
  const [dims, setDims] = useState(seed?.group_by || []);
  const [to, setTo] = useState(seedTo);
  const [filterDims, setFilterDims] = useState(Object.keys(seed?.filters || {}));
  const [filters, setFilters] = useState(seed?.filters || {});
  const [conds, setConds] = useState((seed?.conditions || [])
    .map(c => ({ field: c.field, op: c.op, value: String(c.value) })));
  // CM+k blocks shown; null = all fifteen (also what a report saved before the blocks gets).
  const [months, setMonths] = useState(Array.isArray(seed?.months) ? seed.months : null);
  const [search, setSearch] = useState(seed?.search || '');
  const [searchLive, setSearchLive] = useState(seed?.search || '');
  const [showAddFilter, setShowAddFilter] = useState(false);
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: seed?.sort_col || '', dir: seed?.sort_dir || 'asc' });
  const [exporting, setExporting] = useState(false);
  const [ready, setReady] = useState(!!seed);
  const [info, setInfo] = useState(() => ({
    name: draft?.name || '', slug: draft?.slug || '', description: draft?.description || '',
    isShared: !!draft?.isShared, showInSidebar: draft?.showInSidebar !== false,
    windowMode: draft?.definition?.window?.mode || 'all',
  }));
  const abort = useRef(null);
  const addRef = useRef(null);
  // The shared report toolbar (components/ReportToolbar.jsx): filters panel, value unit, hidden
  // columns and full screen are this visit's view only - never written into the saved definition.
  const [showFilters, setShowFilters] = useState(!!(seed && (Object.keys(seed.filters || {}).length || (seed.conditions || []).length)));
  const [unit, setUnit] = useState('R');
  const [hiddenCols, setHiddenCols] = useState([]);
  const [full, setFull] = useState(false);
  const gridRef = useRef(null);
  const [mode, setMode] = useState('detail');   // Tree / Detail (the toolbar's switch)

  const loadMeta = useCallback((refresh) => getSfVarPoPendParams(refresh)
    .then(({ data }) => {
      setMeta(data);
      if (!seed) setDims(d => (d.length ? d : data.dims || []));
      setReady(true);
    })
    .catch(e => toast.error(e.response?.data?.detail || e.message)),
  []); // eslint-disable-line react-hooks/exhaustive-deps -- the seed is fixed for the mount
  useEffect(() => { loadMeta(false); }, [loadMeta]);

  useEffect(() => {
    const h = e => { if (addRef.current && !addRef.current.contains(e.target)) setShowAddFilter(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  const activeFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(filters)) if (v?.length) f[k] = v;
    return f;
  }, [filters]);
  const filterKey = useMemo(() => JSON.stringify(activeFilters), [activeFilters]);
  const scope = useMemo(() => ({ to_date: to || null, months }), [to, months]);
  const pickedMonths = months || ALL_MONTHS;
  const toggleMonth = (k) => setMonths(
    pickedMonths.includes(k) ? pickedMonths.filter(x => x !== k) : [...pickedMonths, k].sort((a, b) => a - b));
  const activeConds = useMemo(
    () => conds.filter(c => c.field && c.value !== '' && c.value !== null && c.value !== undefined),
    [conds]);
  const condKey = useMemo(() => JSON.stringify(activeConds), [activeConds]);

  useEffect(() => { setPage(1); }, [dims, filterKey, condKey, scope, search]);

  const body = useMemo(() => ({
    group_by: dims,
    filters: Object.keys(activeFilters).length ? activeFilters : null,
    conditions: activeConds.length ? activeConds : null,
    to_date: to || null, months, search: search || null,
  }), [dims, activeFilters, activeConds, to, months, search]);

  const load = useCallback(async () => {
    if (mode === 'tree') return;   // the tree fetches its own levels
    if (!ready || !dims.length) { setRes(null); return; }
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true); setErr('');
    try {
      const { data } = await getSfVarPoPendResult(
        { ...body, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir }, ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') { setErr(String(e.response?.data?.detail || e.message)); setRes(null); }
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [body, dims, page, sort, ready, mode]);
  useEffect(() => { load(); }, [load]);

  /* Tree: one level = this engine's own result grouped down to that level, filtered to the opened row's
     ancestors (shared TreeGrid, as MIS Reports). */
  const treeFetch = async (depth, anc) => {
    const gb = dims.slice(0, depth + 1);
    const f = { ...(body.filters || {}) };
    Object.entries(anc).forEach(([k, v]) => { f[k] = [v]; });
    const { data } = await getSfVarPoPendResult({ ...body, group_by: gb, filters: Object.keys(f).length ? f : null,
      page: 1, limit: 2000, sort_col: null, sort_dir: 'asc' });
    const nc = new Set(data.numCols || meta?.measures || []);
    return arrayTreeLevel(data, gb, { keep: c => nc.has(c) && shown(c) });
  };

  const doExport = async (fmt) => {
    setExporting(true);
    const t = toast.loading(fmt === 'csv' ? 'Building CSV…' : 'Building Excel…');
    try {
      const { data } = await exportSfVarPoPend(body, fmt);
      save(data, `${report ? report.slug.toUpperCase() : 'PO_PENDING'}_${res?.toDate || todayIso()}.${fmt}`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).detail || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const resDims = res?.dims || dims;
  const resCols = res?.columns || [];
  const numCols = useMemo(() => new Set(res?.numCols || meta?.measures || []), [res, meta]);
  const totals = res?.totals || {};
  const shown = (c) => !hiddenCols.includes(c);
  const valFmt = (c, v) => (isValueCol(c) ? fmtUnit(v, unit) : nFmt(v));
  // Consecutive measure columns of one block, for the band row above the headers (hidden ones left out).
  const blockSpans = useMemo(() => {
    const out = [];
    resCols.slice(resDims.length).filter(c => !hiddenCols.includes(c)).forEach(c => {
      const b = blockOf(c);
      if (out.length && out[out.length - 1].block === b) out[out.length - 1].span += 1;
      else out.push({ block: b, span: 1 });
    });
    return out;
  }, [resCols, resDims, hiddenCols]);
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  // The grain: the sheet's six kept in the SHEET's order, then the master / PO extras in pick order -
  // the same rule the engine applies.
  const sheetDims = meta?.dims || [];
  const keepDims = (v) => setDims([...sheetDims.filter(d => v.includes(d)),
                                   ...v.filter(d => !sheetDims.includes(d))]);
  // One picker PANEL per family, side by side: the sheet's six, then the variant / PO / vendor
  // attributes, the store master and the product master. Each panel edits only its own columns;
  // the others keep their place in the grain.
  const colPanels = useMemo(() => {
    const ex = {};
    (meta?.extraGroups || []).forEach(x => { ex[x.label] = x.cols; });
    return [
      { title: 'PO-PENDING sheet', cols: meta?.dims || [],
        note: 'All six = one row per PO line. Untick some to roll the four numbers up.' },
      { title: 'Variant', cols: ex.Variant || [], note: 'The variant labels, from the product master.' },
      { title: 'PO / Vendor', cols: [...(ex.PO || []), ...(ex.Vendor || [])],
        note: "The PO's own attributes (EKKO / EKPO) and its vendor." },
      { title: 'Store master', cols: ex['Store master'] || [],
        note: "SLV_MIS_STORE_MASTER on the PO's site (EKPO-WERKS)." },
      { title: 'Product master', cols: ex['Product master'] || [],
        note: 'VW_PRODUCT_MASTER on the variant article (EKPO-MATNR).' },
    ].filter(x => x.cols.length);
  }, [meta]);
  const setPanel = (cols, v) => keepDims([...dims.filter(d => !cols.includes(d)), ...v]);
  const [showCols, setShowCols] = useState(!!draft);
  const filterGroups = useMemo(() => {
    const g = {};
    (meta?.filterGroups || []).forEach(x => { g[x.label] = x.cols; });
    return g;
  }, [meta]);
  const fullSheet = meta && dims.length === sheetDims.length && sheetDims.every(d => dims.includes(d));

  const doSave = () => {
    if (!info.name.trim()) { toast.error('Give the report a name'); return; }
    const mode = to ? (info.windowMode === 'all' ? 'relative' : info.windowMode) : 'all';
    const window = mode === 'relative' ? { mode, to_off: dayDiff(to) }
      : mode === 'fixed' ? { mode, to } : { mode: 'all' };
    onSave?.({
      ...draft, name: info.name.trim(), slug: info.slug.trim(), description: info.description,
      isShared: info.isShared, showInSidebar: info.showInSidebar,
      definition: {
        group_by: dims, filters: activeFilters, conditions: activeConds, months,
        search: searchLive.trim() || null, window, sort_col: sort.col || null, sort_dir: sort.dir,
      },
    });
  };

  const inputCls = 'text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800';
  const cm = res ? `${res.cmFrom.slice(0, 7)}` : '';

  const searchUi = (
    <>
      <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
        <Search size={13} className="text-gray-400 shrink-0" />
        <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
          placeholder="Variant, description, PO, vendor…"
          className="text-xs py-2 w-56 bg-transparent focus:outline-none" />
        {searchLive && <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>}
      </div>
    </>
  );
  const actionsUi = (
    <>
      <button onClick={() => { loadMeta(true); load(); }} disabled={busy || !dims.length}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
        {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
      </button>
      <button onClick={() => doExport('xlsx')} disabled={exporting || !res || !pageCan('export')}
        title={!pageCan('export') ? pageDenyTitle('export') : 'The whole selection, the sheet\'s headers.'}
        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
        {exporting ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />} Excel
      </button>
      <button onClick={() => doExport('csv')} disabled={exporting || !res || !pageCan('export')}
        title={!pageCan('export') ? pageDenyTitle('export') : undefined}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
        <Download size={13} /> CSV
      </button>
    </>
  );
  const monthsUi = (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mr-1">Months</span>
        <span title="Always shown: lines due before the 1st of the To date's month and still open."
          className="text-[11px] px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-900/40 text-rose-800 dark:text-rose-300 font-semibold">
          OVERDUE
        </span>
        <span title="Always shown: lines due in the To date's month, from the 1st to month end."
          className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 font-semibold">
          CM · {monthLabel(to, 0)}
        </span>
        {ALL_MONTHS.map(k => {
          const on = pickedMonths.includes(k);
          return (
            <button key={k} type="button" onClick={() => toggleMonth(k)}
              className={`text-[11px] px-2 py-0.5 rounded-full border ${on
                ? 'bg-sky-600 border-sky-600 text-white'
                : 'border-gray-300 dark:border-gray-600 text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
              CM+{k} · {monthLabel(to, k)}
            </button>
          );
        })}
        <button type="button" onClick={() => setMonths(null)} disabled={!months}
          className="text-[10px] font-semibold text-sky-600 dark:text-sky-400 hover:underline disabled:opacity-35 disabled:no-underline ml-1">
          All {MAX_MONTHS}
        </button>
        <span className="text-[10px] text-gray-300 dark:text-gray-600">|</span>
        <button type="button" onClick={() => setMonths([])} disabled={months?.length === 0}
          className="text-[10px] font-semibold text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-35 disabled:no-underline">
          CM only
        </button>
      </div>
    </>
  );
  const filtersUi = (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 inline-flex items-center gap-1">
          <Filter size={12} /> Filters
        </span>
        <div className="relative" ref={addRef}>
          <button onClick={() => setShowAddFilter(v => !v)}
            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-dashed border-gray-400 dark:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700">
            <Plus size={12} /> add a filter
          </button>
          {showAddFilter && (
            <div className="absolute z-50 left-0 top-full mt-1.5 w-72 bg-white dark:bg-gray-800 rounded-xl shadow-2xl">
              <PickList title="Filter on" groups={filterGroups} value={filterDims}
                onChange={(v) => setFilterDims(v)} height="max-h-64"
                note="Pick the dimensions to filter on; each gets its own value list below." />
            </div>
          )}
        </div>
        {Object.entries(activeFilters).map(([k, v]) => (
          <span key={k} className="inline-flex items-center gap-1 rounded-full bg-cyan-50 dark:bg-cyan-900/30 border border-cyan-200 dark:border-cyan-800 pl-2 pr-1 py-0.5 text-[11px]">
            <b className="font-semibold">{k}</b>
            <span className="text-gray-500">{v.length === 1 ? v[0] : `${v.length} values`}</span>
            <button onClick={() => setFilters(f => ({ ...f, [k]: [] }))}
              className="rounded-full p-0.5 hover:bg-cyan-200 dark:hover:bg-cyan-800"><X size={10} /></button>
          </span>
        ))}
        {!filterDims.length && (
          <span className="text-[11px] text-gray-400">none — try PO_TYPE, ST_CD, SM_ST_TYP, SEG, MAJ_CAT or VENDOR_NAME</span>
        )}
      </div>
      {filterDims.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {filterDims.map(d => (
            <FilterPanel key={d} dim={d} scope={scope} filters={activeFilters} value={filters[d] || []}
              onChange={(v) => setFilters(f => ({ ...f, [d]: v }))}
              onRemove={() => {
                setFilterDims(x => x.filter(y => y !== d));
                setFilters(f => { const n = { ...f }; delete n[d]; return n; });
              }} />
          ))}
        </div>
      )}
    </>
  );
  const condsUi = (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 inline-flex items-center gap-1">
          <SlidersHorizontal size={12} /> Conditions
        </span>
        {conds.map((c, i) => (
          <span key={i} className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-1.5 py-1 text-[11px]">
            <select value={c.field}
              onChange={e => setConds(x => x.map((y, j) => (j === i ? { ...y, field: e.target.value } : y)))}
              className="text-[11px] bg-transparent focus:outline-none max-w-[13rem]">
              <option value="">field…</option>
              {[...numCols].map(f => <option key={f} value={f}>{f}</option>)}
            </select>
            <select value={c.op}
              onChange={e => setConds(x => x.map((y, j) => (j === i ? { ...y, op: e.target.value } : y)))}
              className="text-[11px] bg-transparent focus:outline-none">
              {OPS.map(o => <option key={o} value={o}>{o}</option>)}
            </select>
            <input type="number" value={c.value} placeholder="0"
              onChange={e => setConds(x => x.map((y, j) => (j === i ? { ...y, value: e.target.value } : y)))}
              className="w-20 text-[11px] bg-transparent focus:outline-none tabular-nums" />
            <button onClick={() => setConds(x => x.filter((_y, j) => j !== i))}
              className="rounded p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600"><X size={10} /></button>
          </span>
        ))}
        <button onClick={() => setConds(x => [...x, { field: '', op: '>', value: '' }])}
          className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-dashed border-gray-400 dark:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700">
          <Plus size={12} /> add a condition
        </button>
        {!conds.length && <span className="text-[11px] text-gray-400">none — e.g. TOTAL-DEL-PEND-PO-VAL &gt; 100000, tested after the grouping</span>}
      </div>
    </>
  );
  const gridUi = (
    <>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
              : res ? <>showing {res.rows.length} of {nFmt(res.total)}</>
                : dims.length ? '' : 'keep at least one column'}
          </span>
          <span className="flex items-center gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div ref={gridRef} className="overflow-auto" style={{ maxHeight: full ? 'calc(100vh - 260px)' : '62vh' }}>
          {mode === 'tree' ? (
            <TreeGrid levels={dims.map(c => ({ key: c, label: c }))} resetKey={JSON.stringify(body)}
              fmt={(c, v) => (v === '' || v == null ? '' : valFmt(c, v))} fetchLevel={treeFetch} />
          ) : (<>
          <table className="min-w-full text-xs border-separate" style={{ borderSpacing: 0 }}>
            <thead className="sticky top-0 z-10">
              {/* THE BLOCK BAND - which delivery month each group of four numbers is. */}
              {res && (
                <tr>
                  {resDims.length > 0 && (
                    <th colSpan={resDims.length}
                      className="px-2 py-1 bg-gray-100 dark:bg-gray-900 border-b border-r border-gray-200 dark:border-gray-700" />
                  )}
                  {blockSpans.map(({ block, span }, i) => (
                    <th key={block} colSpan={span}
                      className={`px-2 py-1 border-b border-r border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${i % 2 ? 'bg-amber-100/70 dark:bg-amber-900/40' : 'bg-orange-100/70 dark:bg-orange-900/40'}`}>
                      {block === 'TOTAL' ? 'TOTAL · all blocks shown'
                        : block === 'OVERDUE' ? `OVERDUE · due before ${res.toDate.slice(0, 8)}01`
                        : block === 'CM' ? `CM · ${monthLabel(res.toDate, 0)} (from ${res.toDate.slice(0, 8)}01)`
                          : `${block} · ${monthLabel(res.toDate, Number(block.slice(3)))}`}
                    </th>
                  ))}
                </tr>
              )}
              <tr>
                {resCols.map((c, j) => {
                  if (j >= resDims.length && !shown(c)) return null;
                  const num = numCols.has(c);
                  return (
                    <th key={c} onClick={() => toggleSort(c)}
                      className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 font-semibold cursor-pointer whitespace-nowrap ${num ? 'text-right bg-amber-50 dark:bg-amber-900/30' : 'text-left bg-gray-100 dark:bg-gray-900 border-r'}`}>
                      <span className="inline-flex items-center gap-1">
                        {c}{sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                      </span>
                    </th>
                  );
                })}
              </tr>
              {/* THE TOTALS STRIP - the whole selection, not this page. */}
              {res && !!Object.keys(totals).length && (
                <tr>
                  {resCols.map((c, i) => ((i >= resDims.length && !shown(c)) ? null : (
                    <th key={c} className={`px-2 py-1 bg-sky-50 dark:bg-sky-900/30 border-b border-gray-200 dark:border-gray-700 font-semibold tabular-nums whitespace-nowrap ${numCols.has(c) ? 'text-right' : 'text-left border-r'}`}>
                      {numCols.has(c) ? valFmt(c, totals[c]) : i === 0 ? `TOTAL · ${nFmt(res.total)} rows` : ''}
                    </th>
                  )))}
                </tr>
              )}
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                  {r.map((v, j) => {
                    const col = resCols[j];
                    const isDim = j < resDims.length;
                    if (!isDim && !shown(col)) return null;
                    const num = numCols.has(col);
                    const blank = v === '' || v === null;
                    return (
                      <td key={j}
                        className={`px-2 py-1 whitespace-nowrap ${isDim ? 'border-r border-gray-200 dark:border-gray-700' : 'text-right'} ${num ? 'tabular-nums' : ''} ${blank ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                        {isDim ? (blank ? '—' : v) : blank ? '·' : num ? valFmt(col, v) : v}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={resCols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  No pending PO line matches this scope.
                </td></tr>
              )}
            </tbody>
          </table>
          </>)}
        </div>
      </div>
    </>
  );

  /* THE BUILDER (draft) - the MIS Reports frame (components/ReportBuilder.jsx): name card, a
     section rail (one per column family, then the months) with the active section's picker at full
     width and the selection summary, then filters, conditions, the live preview and the save bar at
     the bottom. The same state and the same doSave as the plain page - only the frame differs. */
  if (draft) {
    const ICONS = { 'PO-PENDING sheet': Rows3, Variant: Tag, 'PO / Vendor': Truck,
                    'Store master': Store, 'Product master': Package };
    const secOf = (x) => x.title.toLowerCase().replace(/[^a-z]+/g, '-');
    const sections = [
      ...colPanels.map(x => ({
        id: secOf(x), label: x.title === 'PO-PENDING sheet' ? 'Sheet columns' : x.title,
        icon: ICONS[x.title] || Rows3, count: dims.filter(d => x.cols.includes(d)).length, hint: x.note,
        body: <PickList title={x.title} groups={{ '': x.cols }}
                value={dims.filter(d => x.cols.includes(d))} onChange={(v) => setPanel(x.cols, v)}
                height="max-h-[30rem]" cols="sm:grid-cols-2 xl:grid-cols-3" /> })),
      { id: 'months', label: 'Months', icon: CalendarRange, count: pickedMonths.length + 1,
        hint: 'OVERDUE (due before the 1st of the To date\'s month) and CM (that whole month) are always shown; pick the later delivery months to keep.',
        body: (
          <div className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">To date <span className="font-normal text-gray-400">· CM = its month</span></span>
                <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls} title="Blank = today." />
              </label>
              {to && (
                <button onClick={() => setTo('')}
                  className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
                  Today
                </button>
              )}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">Saved as</span>
                <select value={to ? info.windowMode : 'all'} disabled={!to}
                  onChange={e => setInfo(i => ({ ...i, windowMode: e.target.value }))}
                  className={`${inputCls} disabled:opacity-60`}>
                  {(to ? ['relative', 'fixed'] : ['all']).map(m => <option key={m} value={m}>{WINDOW_LABELS[m]}</option>)}
                </select>
              </label>
            </div>
            {monthsUi}
          </div>) },
    ];
    const summary = [
      ...colPanels.map(x => ({ key: x.title, sec: secOf(x), title: x.title,
        items: dims.filter(d => x.cols.includes(d)), remove: (o) => keepDims(dims.filter(d => d !== o)) })),
      { key: 'months', sec: 'months', title: 'Months', items: ['OVERDUE', 'CM', ...pickedMonths.map(k => `CM+${k}`)] },
      { key: 'filters', title: 'Filters', items: Object.keys(activeFilters),
        labelOf: (k) => `${k}: ${activeFilters[k].length}`, remove: (k) => setFilters(f => ({ ...f, [k]: [] })) },
    ];
    return (
      <div className="p-4 md:p-6 space-y-4">
        <BuilderHeader listLabel="PO Pending Reports" onBack={onCancel}
          crumb={draft.reportId ? 'Edit report' : 'New report'} icon={PackageOpen}
          title={info.name || (draft.reportId ? 'Edit report' : 'New PO pending report')}
          subtitle="One row per PO line still pending, due by the end of CM+15; the Months pick which delivery months count in TOTAL. Keep all six sheet columns for line grain; fewer rolls the numbers up." />
        <BuilderIdentity value={info} onChange={setInfo}
          namePlaceholder="e.g. DH24 PO pending this month" slugPlaceholder="dh24-po-pending" />
        <BuilderFrame sections={sections} summary={summary} />

        {/* No card title - the Filters / Conditions rows carry their own label. */}
        <BuilderCard>
          <div className="space-y-3">{filtersUi}</div>
        </BuilderCard>
        <BuilderCard>{condsUi}</BuilderCard>

        <BuilderCard title="Preview" icon={Play}
          aside={(
            <>
              {searchUi}
              <span className="text-xs text-gray-500">
                {res ? <><span className="font-semibold">{nFmt(res.total)}</span> rows · CM = {cm}</> : ''}
              </span>
              {actionsUi}
            </>
          )}>
          <div className="space-y-3">
            {err && (
              <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" /><span>{err}</span>
              </p>
            )}
            {gridUi}
          </div>
        </BuilderCard>

        <BuilderFooter isShared={info.isShared} onShared={v => setInfo(i => ({ ...i, isShared: v }))}
          showInSidebar={info.showInSidebar} onSidebar={v => setInfo(i => ({ ...i, showInSidebar: v }))}
          onCancel={onCancel} onSave={doSave} saving={saving} saveDisabled={!dims.length} existing={!!draft.reportId} />
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      {(report || draft) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {onCancel
            ? <button onClick={onCancel} className="text-sky-600 hover:underline">← PO Pending Reports</button>
            : <Link to="/sf-mis-var-po-pend-reports" className="text-sky-600 hover:underline">← PO Pending Reports</Link>}
          {report && (
            <span className="text-[11px] text-gray-500 bg-gray-100 dark:bg-gray-800 rounded-lg px-2 py-1">
              saved report — changes here are for this view only; Edit it from PO Pending Reports to keep them
            </span>
          )}
        </div>
      )}
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <PackageOpen className="text-amber-500" size={26} />
          {report ? report.name
            : draft ? (draft.reportId ? `Edit — ${draft.name}` : 'New PO pending report')
              : 'Snowflake MIS — Variant Article PO Pending'}
        </h1>
        {report?.description && <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{report.description}</p>}
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-5xl">
          One row per <span className="font-semibold">PO line still pending</span> (EKPO-MENGE − EKET-WEMNG &gt; 0),
          raised by the To date and <span className="font-semibold">due by the end of CM+15</span> (EKET-EINDT).
          Pending qty / value by delivery month: <span className="font-semibold">OVERDUE</span> (due before the
          1st of the To date&apos;s month), CM (the To date&apos;s whole month, from the 1st) and the months picked of CM+1 … CM+15, then TOTAL over them. TOTAL-PO-RAISED is EKPO-MENGE / NETWR of the lines; DEL-PEND is
          MENGE − WEMNG and that × NETPR / PEINH. Every article PO type. Data is{' '}
          <span className="font-mono text-[12px]">{meta?.table || 'GOLD.VW_PO_PENDING_DAILY_SNAP'}</span>, last
          night&apos;s snapshot, refreshed by Snowflake (no load needed) — the same source as the{' '}
          <Link to="/sf-mis-var-po" className="text-sky-600 hover:underline">PO Variant Article</Link> tab.
        </p>
      </div>

      {meta && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="rounded-lg bg-gray-100 dark:bg-gray-800 px-2 py-1">
            <span className="text-gray-500">Open PO lines</span> <span className="font-semibold tabular-nums">{nFmt(meta.openLines)}</span>
          </span>
          <span className="rounded-lg bg-gray-100 dark:bg-gray-800 px-2 py-1">
            <span className="text-gray-500">POs up to</span> <span className="font-semibold">{meta.poTo || '—'}</span>
          </span>
          {meta.loadedAt && (
            <span title="WEMNG is read at the load, so pending is as at this stamp."
              className="rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 px-2 py-1">
              pending as at {stamp(meta.loadedAt)}
            </span>
          )}
          {res && (
            <span className="rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300 px-2 py-1">
              CM = <b>{cm}</b> · due by {res.dueBy || res.cmTo}, raised by {res.toDate}
            </span>
          )}
        </div>
      )}

      <div className={`space-y-4 ${fullCls(full)}`}>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.varPoPend.${report?.slug || 'page'}`,
            builtin: meta ? [
              { name: 'PO line level', dims: sheetDims, months: null, hiddenCols: [], unit: 'R' },
              { name: 'Store level', dims: sheetDims.filter(d => d === 'STORE_NM' || d === 'STORE CODE'), months: null, hiddenCols: [], unit: 'R' },
            ] : [],
            snapshot: () => ({ dims, months, filters, filterDims, conds, hiddenCols, unit }),
            onApply: (p) => {
              if (p.dims?.length) keepDims(p.dims);
              if (p.months !== undefined) setMonths(p.months);
              if (p.filters) { setFilters(p.filters); setFilterDims(p.filterDims || Object.keys(p.filters)); }
              if (p.conds) setConds(p.conds);
              setHiddenCols(p.hiddenCols || []); setUnit(p.unit || 'R');
            },
          }}
          mode={mode} onMode={setMode} treeAvailable={dims.length > 0}
          jumpRef={gridRef}
          filterCount={Object.keys(activeFilters).length + activeConds.length}
          filtersOpen={showFilters} onFilters={() => setShowFilters(v => !v)}
          onClearFilters={() => { setFilters({}); setFilterDims([]); setConds([]); }}
          unit={unit} onUnit={setUnit}
          columns={resCols.slice(resDims.length).map(c => ({ id: c, label: c }))}
          hiddenCols={hiddenCols} onHiddenCols={setHiddenCols}
          onExcel={pageCan('export') ? () => doExport('xlsx') : undefined} exporting={exporting}
          excelTitle="The whole selection, the sheet's headers."
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={{ levels: colPanels.flatMap(x => x.cols).map(c => ({ key: c, label: c })), value: dims, onChange: keepDims, label: 'Drill path', grain: meta ? sheetDims : undefined, filters, onFilters: (nf) => { setFilters(nf); setFilterDims(fd => [...new Set([...fd, ...Object.keys(nf)])]); }, loadValues: (k, sc) => getSfVarPoPendValues({ dim: k, ...scope, filters: sc }).then(r => r.data.values || []) }}
        />
        
      </div>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">To date (CM = its month)</span>
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls}
              title="Blank = today." />
          </label>
          {to && (
            <button onClick={() => setTo('')}
              className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
              Today
            </button>
          )}
          {searchUi}
          <span className="text-xs text-gray-500">
            {res ? <><span className="font-semibold">{nFmt(res.total)}</span> rows</> : ''}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => setShowCols(v => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
              <SlidersHorizontal size={13} /> Group by
            </button>
            {actionsUi}
          </div>
        </div>

        {showCols && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {colPanels.map(x => (
              <PickList key={x.title} title={x.title} groups={{ '': x.cols }}
                value={dims.filter(d => x.cols.includes(d))} onChange={(v) => setPanel(x.cols, v)}
                height="max-h-56" note={x.note} />
            ))}
          </div>
        )}
        {!draft && meta && !fullSheet && (
          <p className="text-[11px] text-gray-500">Rolled up to {dims.join(' × ')}.</p>
        )}

        {monthsUi}

        {showFilters && filtersUi}

        {showFilters && condsUi}

        {err && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" /><span>{err}</span>
          </p>
        )}
      </div>

      {gridUi}
      </div>
    </div>
  );
}
