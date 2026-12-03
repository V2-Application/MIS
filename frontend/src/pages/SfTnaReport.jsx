import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, RefreshCw, Download, Search, ArrowUp, ArrowDown, X, ClipboardList,
         AlertTriangle, FileSpreadsheet, Filter, Plus, SlidersHorizontal, Save, Rows3, BarChart3,
         ListOrdered, CalendarRange, Play } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfTnaParams, getSfTnaResult, getSfTnaValues, exportSfTna } from '../services/api';
import { PickList } from './SfMisReports';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportToolbar, RowsByChips, fullCls, fmtUnit, isValueCol } from '../components/ReportToolbar';
import TreeGrid, { arrayTreeLevel } from '../components/TreeGrid';

/* Snowflake MIS — TNA REPORT.

   V2RETAIL.BRONZE.SRM_TNA_REPORT, the SRM portal's Time-and-Action extract: one row per PENDING
   PO LINE, and one block of columns per production STAGE —

       PO_NUMBER │ ARTICLE_NUMBER │ STORE_CODE ││ CUTTING BUD  CUTTING ACT  CUTTING STATUS │ …

   THE SAME PAGE AS DAY WISE TREND WITH A DIFFERENT SECOND AXIS. There the blocks are DAYS; here
   they are STAGES, in the order the goods move through them. The grain, the measures and the
   blocks are all picked, the panels are literally that page's PickList imported, and the filters
   carry the same contract — ANDed across dimensions, ORed within one.

   WHAT THE DEFAULT GRAIN BUYS. PO × article × store is the line itself, so every aggregate
   collapses to the row's own value and the default sheet is the extract unchanged. Group by
   anything above it and the SAME columns become the aggregate their header names: BUD is the
   earliest budgeted, ACT the last actual, STATUS the group's status or MIXED, DELAY the average
   days late. Nothing is averaged silently.

   CONDITIONS ARE NOT FILTERS, and they are separate on purpose. A filter picks values of a
   dimension and runs before the grouping; a condition tests a NUMBER after it — "vendors whose
   average cutting delay is over 7 days" is one row per vendor and cannot be expressed as a
   tick-list. */

const PAGE_SIZE = 200;
// How many filter values a panel DRAWS at once. The fetch itself is capped far higher
// server-side; this is only about not building rows nobody scrolls to - "All" still takes
// every value the search matched, drawn or not.
const DRAW_CAP = 300;
const nFmt = (n) => (n === null || n === undefined || n === ''
  ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

// The stage columns that hold a NUMBER. BUD / ACT / STATUS are text (a date or a word) and are
// left-aligned; these three are counted or averaged and read as figures.
const NUM_STAGE_COLS = new Set(['DELAY', 'DONE', 'PEND']);
const OPS = ['>', '>=', '<', '<=', '=', '!='];

/* SAVED TNA REPORTS (SfTnaReports.jsx) open THIS page rather than a copy of it. A report's date
   window is kept as what the reader meant - see ml-engine sf_tna_report.py - so the two dates picked
   here are turned into day offsets from today when "rolling" is chosen. Local date, which is IST
   for every user of this portal and is what ml-engine resolves the offsets in. */
const todayIso = () => new Date().toLocaleDateString('en-CA');
const dayDiff = (d) => Math.round((Date.parse(d) - Date.parse(todayIso())) / 864e5);
const WINDOW_LABELS = {
  all: 'All dates — the whole extract',
  relative: 'Rolling — the same days relative to today',
  fixed: 'Fixed — exactly these two dates',
};

/* One dimension's VALUE filter — the same panel the Day Wise Trend carries, and narrowed the same
   way: the values are fetched per dimension WITH the other filters applied and its own excluded,
   so picking a division leaves that division's categories in the category list, and widening a
   choice already made does not need clearing it first. */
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
    getSfTnaValues({ dim, ...scope, filters }, ac.signal)
      .then(({ data }) => { if (abort.current === ac) { setOpts(data.values || []); setTruncated(!!data.truncated); } })
      .catch(e => { if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message); })
      .finally(() => { if (abort.current === ac) setBusy(false); });
    return () => ac.abort();
    // `filters` and `scope` are stringified by the caller into stable keys, so this re-runs when
    // another panel's picks or the date range change, and not on every render.
  }, [dim, scope, filters]);

  /* THE MATCHES AND THE ROWS ACTUALLY DRAWN ARE TWO LISTS, not one. "All" means every match -
     picking 982 colours is one click rather than four visits to the list - while the draw stays
     capped, so a 2,000-value dimension does not build 2,000 rows nobody scrolls to. */
  const matched = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? opts.filter(o => String(o).toLowerCase().includes(t)) : opts;
  }, [opts, q]);
  const shown = useMemo(() => matched.slice(0, DRAW_CAP), [matched]);

  /* All / Clear, the same rule the PickList panels above this follow, so the two kinds of picker
     on one page cannot disagree about what the words mean.

     ALL ADDS THE SEARCH MATCHES and keeps what is already picked - with a search active that is
     the only reading that makes sense, and it is also what lets a wide dimension be built up in
     passes. Existing picks are kept as they are, including any the OTHER filters have since
     narrowed off this list: rebuilding the array from `opts` would silently drop them.

     CLEAR empties the whole condition, search or no search. A clear that left hidden picks behind
     is how a sheet goes out scoped to something the reader cannot see. */
  const picked = useMemo(() => new Set(value), [value]);
  const allPicked = matched.length > 0 && matched.every(o => picked.has(o));
  const pickAll = () => onChange([...value, ...matched.filter(o => !picked.has(o))]);

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300 truncate">
          {dim}
        </span>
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
        {/* Beside the search box rather than in the header - the panel is ~190px wide, and this is
            also what makes "All obeys the search" discoverable instead of surprising. */}
        <button type="button" onClick={pickAll} disabled={allPicked || !matched.length}
          title={q.trim()
            ? `Pick the ${matched.length} value(s) matching "${q.trim()}", keeping what is already picked`
            : `Pick all ${opts.length} value(s)${truncated ? ' loaded here - the list is capped, so type to reach the rest' : ''}`}
          className="shrink-0 text-[10px] font-semibold text-sky-600 dark:text-sky-400 hover:underline disabled:opacity-35 disabled:no-underline disabled:cursor-default">
          {q.trim() ? `All ${matched.length}` : 'All'}
        </button>
        <span className="shrink-0 text-[10px] text-gray-300 dark:text-gray-600">|</span>
        <button type="button" onClick={() => onChange([])} disabled={!value.length}
          title={q.trim() ? `Clear all ${value.length} picked, including any hidden by the search`
                          : 'Clear everything picked here'}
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
          <p className="text-[10px] text-gray-400 px-1.5 py-1">
            {matched.length - shown.length} more match — All takes them too
          </p>
        )}
        {truncated && (
          <p className="text-[10px] text-amber-600 px-1.5 py-1">
            list capped — type to narrow, or filter something above this first
          </p>
        )}
      </div>
    </div>
  );
}

/* `report`  a saved report, opened: the page starts on its definition (dates resolved by ml-engine).
   `draft`   the report being built or edited: the page starts on its definition and carries a save
             panel at the bottom; `onSave(draft)` gets the name / sharing fields back with the
             definition read off the page as it stands.
   Neither: the plain TNA Report page, starting on the engine's defaults. */
export default function SfTnaReport({ report = null, draft = null, onSave = null, onCancel = null,
                                      saving = false }) {
  const seed = draft?.definition || report?.definition || null;
  const seedDates = useMemo(() => {
    if (report?.request) return { from: report.request.from_date || '', to: report.request.to_date || '' };
    const w = seed?.window || {};
    const at = (n) => (n === null || n === undefined ? ''
      : new Date(Date.parse(todayIso()) + n * 864e5).toISOString().slice(0, 10));
    if (w.mode === 'relative') return { from: at(w.from_off), to: at(w.to_off) };
    if (w.mode === 'fixed') return { from: w.from || '', to: w.to || '' };
    return { from: '', to: '' };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the seed is read once, on mount
  const [meta, setMeta] = useState(null);
  const [dims, setDims] = useState(seed?.group_by || []);
  const [meas, setMeas] = useState(seed?.measures || []);
  const [stages, setStages] = useState(seed?.stages || []);
  const [stageCols, setStageCols] = useState(seed?.stage_cols || []);
  const [basis, setBasis] = useState(seed?.date_basis || '');
  const [from, setFrom] = useState(seedDates.from);
  const [to, setTo] = useState(seedDates.to);
  const [filterDims, setFilterDims] = useState(Object.keys(seed?.filters || {}));  // which dimensions have a panel
  const [filters, setFilters] = useState(seed?.filters || {});                     // {DIM: [values]}
  const [conds, setConds] = useState((seed?.conditions || [])                      // [{field, op, value}]
    .map(c => ({ field: c.field, op: c.op, value: String(c.value) })));
  const [search, setSearch] = useState(seed?.search || '');
  const [searchLive, setSearchLive] = useState(seed?.search || '');
  const [showAddFilter, setShowAddFilter] = useState(false);
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: seed?.sort_col || '', dir: seed?.sort_dir || 'asc' });
  const [exporting, setExporting] = useState(false);
  // The save panel's own fields - only used with `draft`.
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

  useEffect(() => {
    getSfTnaParams()
      .then(({ data }) => {
        setMeta(data);
        // A saved definition is taken as it is - an empty stage list there is a choice, not a gap
        // for the defaults to fill.
        if (seed) { setBasis(b => b || data.defaultDateBasis || 'DELIVERY_DATE'); return; }
        setDims(d => (d.length ? d : data.defaultDims || []));
        setMeas(m => (m.length ? m : data.defaultMeasures || []));
        setStages(s => (s.length ? s : data.defaultStages || []));
        setStageCols(c => (c.length ? c : data.defaultStageCols || []));
        setBasis(b => b || data.defaultDateBasis || 'DELIVERY_DATE');
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, on mount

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
  // Stable keys so the value panels re-fetch when ANOTHER panel's picks or the range change, and
  // not on every render — the object identity alone would fire the effect endlessly.
  const filterKey = useMemo(() => JSON.stringify(activeFilters), [activeFilters]);
  // The date scope a value panel is fetched under, as ONE memoized object: the panels take it as a
  // dependency, and a fresh object literal per render would re-fetch every list on every keystroke.
  const scope = useMemo(
    () => ({ date_basis: basis, from_date: from || null, to_date: to || null }),
    [basis, from, to]);
  // Only the conditions that are actually filled in. A half-typed row must not narrow the grid.
  const activeConds = useMemo(
    () => conds.filter(c => c.field && c.value !== '' && c.value !== null && c.value !== undefined),
    [conds]);
  const condKey = useMemo(() => JSON.stringify(activeConds), [activeConds]);

  useEffect(() => { setPage(1); },
    [dims, meas, stages, stageCols, filterKey, condKey, scope, search]);

  const body = useMemo(() => ({
    group_by: dims, measures: meas, stages, stage_cols: stageCols,
    filters: Object.keys(activeFilters).length ? activeFilters : null,
    conditions: activeConds.length ? activeConds : null,
    date_basis: basis, from_date: from || null, to_date: to || null,
    search: search || null,
  }), [dims, meas, stages, stageCols, activeFilters, activeConds, basis, from, to, search]);

  const load = useCallback(async () => {
    if (mode === 'tree') return;   // the tree fetches its own levels
    if (!dims.length) { setRes(null); return; }
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true); setErr('');
    try {
      const { data } = await getSfTnaResult(
        { ...body, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir },
        ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') {
        // The server's refusals here name the grain and what to narrow, so they are shown ON the
        // page rather than only in a toast that fades.
        setErr(String(e.response?.data?.detail || e.message)); setRes(null);
      }
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [body, dims, page, sort, mode]);
  useEffect(() => { load(); }, [load]);

  /* Tree: one level = this engine's own result grouped down to that level, filtered to the opened row's
     ancestors (shared TreeGrid, as MIS Reports). */
  const treeFetch = async (depth, anc) => {
    const gb = dims.slice(0, depth + 1);
    const f = { ...(body.filters || {}) };
    Object.entries(anc).forEach(([k, v]) => { f[k] = [v]; });
    const { data } = await getSfTnaResult({ ...body, group_by: gb, filters: Object.keys(f).length ? f : null,
      page: 1, limit: 2000, sort_col: null, sort_dir: 'asc' });
    const ms = new Set(data.measures || []);
    return arrayTreeLevel(data, gb, { keep: c => shown(c) && (ms.has(c) || NUM_STAGE_COLS.has(String(c).split(' ').pop())) });
  };

  const doExport = async (fmt) => {
    setExporting(true);
    const t = toast.loading(fmt === 'csv' ? 'Building CSV…' : 'Building Excel…');
    try {
      const { data } = await exportSfTna(body, fmt);
      save(data, `${report ? report.slug.toUpperCase() : 'TNA_REPORT'}.${fmt}`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).detail || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const stats = meta?.stats || {};
  const resDims = res?.dims || dims;
  const resMeas = res?.measures || [];
  const resStages = res?.stages || [];
  const blocks = res?.blocks || {};
  const stageLabels = res?.stageLabels || meta?.stageLabels || {};
  const resCols = res?.columns || [];
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  const dimGroups = useMemo(() => {
    const g = {};
    (meta?.dims || []).forEach(x => { g[x.label] = x.cols; });
    return g;
  }, [meta]);
  // The stage picker says how many lines each stage has ever stamped, so a stage this extract does
  // not use is visible as empty BEFORE it is ticked and read as a wall of blanks.
  const stageLabelOf = useCallback((s) => {
    const n = meta?.stageUse?.[s];
    const nm = meta?.stageLabels?.[s] || s;
    return n === 0 ? `${nm} · unused` : nm;
  }, [meta]);
  // Which conditions a field list offers: every measure, plus the numeric column of every stage
  // currently picked. Dates and statuses are not here — those are the panels above.
  const condFields = useMemo(() => {
    const out = (meta?.measures || []).map(m => ({ v: m, label: meta?.measureLabels?.[m] || m }));
    for (const s of stages) {
      for (const c of stageCols) {
        if (NUM_STAGE_COLS.has(c)) out.push({ v: `${s} ${c}`, label: `${stageLabels[s] || s} · ${c}` });
      }
    }
    return out;
  }, [meta, stages, stageCols, stageLabels]);
  /* Whether this report leans on the STORE master at all — in the grain or in a filter. It decides
     one warning, and only that: a TNA line's STORE_CODE is the plant that will RECEIVE the goods,
     and most of them are DCs, so a sheet grouped by zone or state is mostly one bucket. Said before
     the numbers are read rather than left to be discovered from them. */
  const usesStoreMaster = useMemo(() => {
    const sm = new Set(meta?.storeDims || []);
    return dims.some(d => sm.has(d)) || Object.keys(activeFilters).some(d => sm.has(d));
  }, [meta, dims, activeFilters]);
  const plantMix = meta?.plantMix || [];
  const dcLines = plantMix.filter(p => p.type !== 'STORE').reduce((n, p) => n + p.lines, 0);
  const isNumCol = useCallback((c) => {
    if (resMeas.includes(c)) return true;
    const tail = String(c).split(' ').pop();
    return NUM_STAGE_COLS.has(tail);
  }, [resMeas]);
  const dateRanged = !!(from || to);
  const shown = (c) => !hiddenCols.includes(c);
  const valFmt = (c, v) => (isValueCol(c) ? fmtUnit(v, unit) : nFmt(v));
  // Built-in presets: the engine's default line grain, and a vendor roll-up when the meta has one.
  const builtinPresets = useMemo(() => {
    if (!meta) return [];
    const base = { meas: meta.defaultMeasures || [], stages: meta.defaultStages || [],
                   stageCols: meta.defaultStageCols || [], hiddenCols: [], unit: 'R' };
    const allDims = (meta.dims || []).flatMap(x => x.cols);
    const vendor = allDims.find(c => /VENDOR.*(NAME|NM)/i.test(c)) || allDims.find(c => /VENDOR/i.test(c));
    return [
      { name: 'PO line level', dims: meta.defaultDims || [], ...base },
      ...(vendor ? [{ name: 'Vendor level', dims: [vendor], ...base }] : []),
    ];
  }, [meta]);

  // The page as it stands, as a report definition - what the save panel sends.
  const doSave = () => {
    if (!info.name.trim()) { toast.error('Give the report a name'); return; }
    const mode = dateRanged ? (info.windowMode === 'all' ? 'relative' : info.windowMode) : 'all';
    const window = mode === 'relative'
      ? { mode, from_off: from ? dayDiff(from) : null, to_off: to ? dayDiff(to) : null }
      : mode === 'fixed' ? { mode, from: from || null, to: to || null } : { mode: 'all' };
    onSave?.({
      ...draft, name: info.name.trim(), slug: info.slug.trim(), description: info.description,
      isShared: info.isShared, showInSidebar: info.showInSidebar,
      definition: {
        group_by: dims, measures: meas, stages, stage_cols: stageCols, filters: activeFilters,
        conditions: activeConds, search: searchLive.trim() || null, date_basis: basis, window,
        sort_col: sort.col || null, sort_dir: sort.dir,
      },
    });
  };

  const searchUi = (
    <>
      <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
        <Search size={13} className="text-gray-400 shrink-0" />
        <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
          placeholder="PO, article, description, vendor…"
          className="text-xs py-2 w-56 bg-transparent focus:outline-none" />
        {searchLive && (
          <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>
        )}
      </div>
    </>
  );
  const actionsUi = (
    <>
      <button onClick={load} disabled={busy || !dims.length}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
        {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
      </button>
      <button onClick={() => doExport('xlsx')} disabled={exporting || !res || !pageCan('export')}
        title={!pageCan('export') ? pageDenyTitle('export') : "The whole selection, with each stage merged above its block and the column names below."}
        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
        {exporting ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />} Excel
      </button>
      <button title={!pageCan('export') ? pageDenyTitle('export') : undefined} onClick={() => doExport('csv')} disabled={exporting || !res || !pageCan('export')}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
        <Download size={13} /> CSV
      </button>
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
            <Plus size={12} /> add a condition
          </button>
          {/* PickList draws no background of its own — inline it sits on the card behind it —
              so a floating copy needs one, or the grid shows straight through the popover. */}
          {showAddFilter && (
            <div className="absolute z-50 left-0 top-full mt-1.5 w-72 bg-white dark:bg-gray-800 rounded-xl shadow-2xl">
              <PickList title="Filter on" groups={dimGroups} value={filterDims}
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
          <span className="text-[11px] text-gray-400">
            none — the whole extract is {nFmt(stats.rows)} lines, so this page opens on all of it
          </span>
        )}
      </div>

      {filterDims.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {filterDims.map(d => (
            <FilterPanel key={d} dim={d} scope={scope} filters={activeFilters}
              value={filters[d] || []}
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
              {condFields.map(f => <option key={f.v} value={f.v}>{f.label}</option>)}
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
        {!conds.length && (
          <span className="text-[11px] text-gray-400">
            none — a condition tests a measure or a stage's DELAY / DONE / PEND, after the grouping
          </span>
        )}
      </div>
    </>
  );
  const gridUi = (
    <>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
              : res ? <>showing {res.rows.length} of {nFmt(res.total)}
                {res.lineGrain ? ' · one row per PO line' : ' · grouped'}</>
                : dims.length ? '' : 'pick at least one Group by dimension'}
          </span>
          <span className="flex items-center gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div ref={gridRef} className="overflow-auto" style={{ maxHeight: full ? 'calc(100vh - 260px)' : '60vh' }}>
          {mode === 'tree' ? (
            <TreeGrid levels={dims.map(c => ({ key: c, label: c }))} resetKey={JSON.stringify(body)}
              fmt={(c, v) => (v === '' || v == null ? '' : valFmt(c, v))} fetchLevel={treeFetch} />
          ) : (<>
          <table className="min-w-full text-xs border-separate" style={{ borderSpacing: 0 }}>
            {/* TWO HEADER ROWS: the stage banded over its block, the column names beneath. The
                grain and the measures span both rows, so they read as one. */}
            <thead className="sticky top-0 z-10">
              <tr>
                {resDims.map(c => (
                  <th key={c} rowSpan={2} onClick={() => toggleSort(c)}
                    className="px-2 py-1 bg-gray-100 dark:bg-gray-900 border-b border-r border-gray-200 dark:border-gray-700 text-left font-semibold cursor-pointer whitespace-nowrap">
                    <span className="inline-flex items-center gap-1">
                      {c}{sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
                {resMeas.filter(shown).map(c => (
                  <th key={c} rowSpan={2} onClick={() => toggleSort(c)}
                    className="px-2 py-1 bg-gray-100 dark:bg-gray-900 border-b border-r border-gray-200 dark:border-gray-700 text-right font-semibold cursor-pointer whitespace-nowrap">
                    <span className="inline-flex items-center gap-1">
                      {c}{sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
                {resStages.map((s, i) => (
                  (blocks[s] || []).some(c => shown(`${s} ${c}`)) ? (
                    <th key={s} colSpan={(blocks[s] || []).filter(c => shown(`${s} ${c}`)).length}
                      className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${i % 2 ? 'bg-sky-100/70 dark:bg-sky-900/50' : 'bg-sky-50 dark:bg-sky-900/30'}`}>
                      {stageLabels[s] || s}
                      {meta?.stageUse?.[s] === 0 && (
                        <span className="ml-1 font-normal text-[10px] text-rose-600 dark:text-rose-300">· never stamped</span>
                      )}
                    </th>
                  ) : null
                ))}
              </tr>
              <tr>
                {resStages.map(s => (blocks[s] || []).filter(c => shown(`${s} ${c}`)).map(c => {
                  const full = `${s} ${c}`;
                  return (
                    <th key={full} onClick={() => toggleSort(full)}
                      title={`${stageLabels[s] || s} · ${meta?.stageColNotes?.[c] || c}`}
                      className={`px-2 py-1 bg-gray-50 dark:bg-gray-900 border-b border-gray-200 dark:border-gray-700 font-semibold cursor-pointer whitespace-nowrap ${NUM_STAGE_COLS.has(c) ? 'text-right' : 'text-left'}`}>
                      <span className="inline-flex items-center gap-1">
                        {c}{sort.col === full && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                      </span>
                    </th>
                  );
                }))}
              </tr>
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                  {r.map((v, j) => {
                    const col = resCols[j];
                    const isDim = j < resDims.length;
                    if (!isDim && !shown(col)) return null;
                    const num = !isDim && isNumCol(col);
                    // MIXED is not a status the source ever holds — it is this page saying the
                    // group disagrees — so it is tinted rather than read as a stage state.
                    const mixed = v === 'MIXED';
                    return (
                      <td key={j}
                        className={`px-2 py-1 whitespace-nowrap ${isDim ? 'border-r border-gray-200 dark:border-gray-700' : ''} ${num ? 'text-right tabular-nums' : ''} ${mixed ? 'text-amber-700 dark:text-amber-300 font-semibold' : ''} ${v === '' || v === null ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                        {isDim ? (v === '' || v === null ? '—' : v)
                          : num ? (v === '' || v === null ? '·' : valFmt(col, v))
                            : (v === '' || v === null ? '·' : v)}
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
     section rail with the active section's pickers at full width and the selection summary, then
     filters, conditions, the live preview and the save bar at the bottom. The same state and the
     same doSave as the plain page - only the frame differs. */
  if (draft) {
    const WIDE = 'sm:grid-cols-2 xl:grid-cols-3';
    const inputCls = 'h-9 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 bg-white dark:bg-gray-800';
    const dropFrom = (set) => (o) => set(x => x.filter(y => y !== o));
    const measLabel = (o) => meta?.measureLabels?.[o] || o;
    const sections = [
      { id: 'rows', label: 'Rows', icon: Rows3, count: dims.length,
        hint: 'The grain of a row. PO × article × store is the line itself - every column is then its own value. SM_* and PM_* are the '
              + 'store and product masters, joined on STORE_CODE and ARTICLE_NUMBER; the unprefixed hierarchy is SRM’s own stamp on the PO.',
        body: (
          <div className="space-y-3">
            <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims} height="max-h-[30rem]" cols={WIDE} />
            {usesStoreMaster && !!dcLines && (
              <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  A PO's <span className="font-mono">STORE_CODE</span> is the plant that will <b>receive</b> it, not a shop —{' '}
                  {plantMix.filter(p => p.type !== 'STORE').map(p => `${nFmt(p.lines)} ${p.type}`).join(', ')} of {nFmt(stats.rows)} lines.
                  Add <span className="font-mono">SM_ST_TYP</span> to see which is which.
                </span>
              </p>
            )}
          </div>) },
      { id: 'meas', label: 'Measures', icon: BarChart3, count: meas.length,
        hint: 'Sums are sums; anything averaged or maxed says so in its column name.',
        body: <PickList title="Measures" groups={{ '': meta?.measures || [] }} value={meas} onChange={setMeas}
                labelOf={measLabel} height="max-h-[30rem]" cols={WIDE} /> },
      { id: 'stages', label: 'Stages', icon: ListOrdered, count: stages.length + stageCols.length,
        hint: 'One block of columns per stage, in the order the goods move through them; the stage columns are what every block holds.',
        body: (
          <div className="grid gap-4 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <PickList title="Stages" groups={{ '': meta?.stages || [] }} value={stages} onChange={setStages}
              labelOf={stageLabelOf} height="max-h-[28rem]" cols="sm:grid-cols-2" />
            <PickList title="Stage columns" groups={{ '': meta?.stageCols || [] }} value={stageCols} onChange={setStageCols}
              labelOf={(o) => `${o} — ${meta?.stageColNotes?.[o] || ''}`} height="max-h-[28rem]"
              note="The five stages with no budgeted date carry no BUD and no DELAY." />
          </div>) },
      { id: 'dates', label: 'Dates', icon: CalendarRange, count: dateRanged ? 1 : 0,
        hint: 'Which of the PO’s dates the range applies to, and the range. Leave both blank for the whole extract.',
        body: (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">Date basis</span>
                <select value={basis} onChange={e => setBasis(e.target.value)} className={inputCls}>
                  {(meta?.dateBases || []).map(b => <option key={b} value={b}>{b}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">From</span>
                <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={inputCls} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">To</span>
                <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls} />
              </label>
              {dateRanged && (
                <button onClick={() => { setFrom(''); setTo(''); }}
                  className="h-9 text-xs px-3 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
                  All dates
                </button>
              )}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-300">Saved as</span>
                <select value={dateRanged ? info.windowMode : 'all'} disabled={!dateRanged}
                  onChange={e => setInfo(i => ({ ...i, windowMode: e.target.value }))}
                  className={`${inputCls} disabled:opacity-60`}>
                  {(dateRanged ? ['relative', 'fixed'] : ['all']).map(m => <option key={m} value={m}>{WINDOW_LABELS[m]}</option>)}
                </select>
              </label>
            </div>
            {dateRanged && (basis === 'DELIVERY_DATE' || basis === 'CRNT_SAP_DEL_DT') && !!stats.noDeliveryDate && (
              <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  <b>{nFmt(stats.noDeliveryDate)}</b> lines have no {basis} in the extract. A range on it leaves every one of them
                  out — range on DOC_DT or BUDGETED_DATE, or clear the dates, to keep them.
                </span>
              </p>
            )}
          </div>) },
    ];
    const summary = [
      { key: 'dims', sec: 'rows', title: 'Group by', items: dims, remove: dropFrom(setDims) },
      { key: 'meas', sec: 'meas', title: 'Measures', items: meas, labelOf: measLabel, remove: dropFrom(setMeas) },
      { key: 'stages', sec: 'stages', title: 'Stages', items: stages, labelOf: stageLabelOf, remove: dropFrom(setStages) },
      { key: 'stageCols', sec: 'stages', title: 'Stage columns', items: stageCols, remove: dropFrom(setStageCols) },
      { key: 'dates', sec: 'dates', title: 'Dates', items: [dateRanged ? `${basis} ${from || '…'} → ${to || '…'}` : 'All dates'] },
      { key: 'filters', title: 'Filters', items: Object.keys(activeFilters),
        labelOf: (k) => `${k}: ${activeFilters[k].length}`, remove: (k) => setFilters(f => ({ ...f, [k]: [] })) },
    ];
    return (
      <div className="p-4 md:p-6 space-y-4">
        <BuilderHeader listLabel="TNA Reports" onBack={onCancel}
          crumb={draft.reportId ? 'Edit report' : 'New report'} icon={ClipboardList}
          title={info.name || (draft.reportId ? 'Edit report' : 'New TNA report')}
          subtitle="The SRM Time-and-Action extract: one row per pending PO line, one block of columns per stage." />
        <BuilderIdentity value={info} onChange={setInfo}
          namePlaceholder="e.g. Vendor × cutting delay" slugPlaceholder="vendor-cutting-delay" />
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
                {resCols.length ? `${resCols.length} columns` : ''}
                {res ? <> · <span className="font-semibold">{nFmt(res.total)}</span> rows</> : ''}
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
            ? <button onClick={onCancel} className="text-sky-600 hover:underline">← TNA Reports</button>
            : <Link to="/sf-mis-tna-reports" className="text-sky-600 hover:underline">← TNA Reports</Link>}
          {report && (
            <span className="text-[11px] text-gray-500 bg-gray-100 dark:bg-gray-800 rounded-lg px-2 py-1">
              saved report — changes here are for this view only; Edit it from TNA Reports to keep them
            </span>
          )}
        </div>
      )}
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <ClipboardList className="text-cyan-500" size={26} />
          {report ? report.name
            : draft ? (draft.reportId ? `Edit — ${draft.name}` : 'New TNA report')
              : 'Snowflake MIS — TNA Report'}
        </h1>
        {report?.description && (
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{report.description}</p>
        )}
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          The SRM portal's Time-and-Action extract
          (<span className="font-mono text-[12px]">{meta?.table || 'BRONZE.SRM_TNA_REPORT'}</span>):
          one row per <span className="font-semibold">pending PO line</span>, and one block of
          columns per <span className="font-semibold">stage</span>, in the order the goods move
          through them. At the default grain (PO × article × store) every column is the line's own
          value; group by a vendor or a category and the same columns become the aggregate their
          header names.
        </p>
      </div>

      {/* WHAT IS LOADED, above the controls. This is a SNAPSHOT replaced wholesale each load, so
          every number below is "as at" that stamp — the one failure mode a reader cannot see from
          the grid itself. */}
      {meta && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {[['Lines', nFmt(stats.rows)], ['POs', nFmt(stats.pos)], ['Articles', nFmt(stats.articles)],
            ['Vendors', nFmt(stats.vendors)], ['Pending qty', nFmt(stats.pendQty)],
            ['Pending value', nFmt(stats.pendValue)], ['Overdue lines', nFmt(stats.overdueLines)],
            ['Stale lines', nFmt(stats.staleLines)]].map(([k, v]) => (
              <span key={k} className="rounded-lg bg-gray-100 dark:bg-gray-800 px-2 py-1">
                <span className="text-gray-500">{k}</span>{' '}
                <span className="font-semibold tabular-nums">{v}</span>
              </span>
            ))}
          {stats.loadedAt && (
            <span className="rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 px-2 py-1">
              loaded {String(stats.loadedAt).replace('T', ' ').slice(0, 16)}
            </span>
          )}
        </div>
      )}

      <div className={`space-y-4 ${fullCls(full)}`}>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.tna.${report?.slug || 'page'}`,
            builtin: builtinPresets,
            snapshot: () => ({ dims, meas, stages, stageCols, filters, filterDims, conds, hiddenCols, unit }),
            onApply: (p) => {
              if (p.dims?.length) setDims(p.dims);
              if (p.meas) setMeas(p.meas);
              if (p.stages) setStages(p.stages);
              if (p.stageCols) setStageCols(p.stageCols);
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
          excelTitle="The whole selection, with each stage merged above its block and the column names below."
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={{ levels: Object.values(dimGroups).flat().map(c => ({ key: c, label: c })), value: dims, onChange: setDims, label: 'Drill path', grain: meta?.defaultDims, filters, onFilters: (nf) => { setFilters(nf); setFilterDims(fd => [...new Set([...fd, ...Object.keys(nf)])]); }, loadValues: (k, sc) => getSfTnaValues({ dim: k, ...scope, filters: sc }).then(r => r.data.values || []) }}
        />
        
      </div>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">Date basis</span>
            <select value={basis} onChange={e => setBasis(e.target.value)}
              title="Which of the PO's dates the range below applies to. Nothing else changes."
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
              {(meta?.dateBases || []).map(b => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">From</span>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">To</span>
            <input type="date" value={to} onChange={e => setTo(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          {dateRanged && (
            <button onClick={() => { setFrom(''); setTo(''); }}
              className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
              All dates
            </button>
          )}

          {searchUi}

          <span className="text-xs text-gray-500">
            {resCols.length ? `${resCols.length} columns` : ''}
            {res ? <> · <span className="font-semibold">{nFmt(res.total)}</span> rows</> : ''}
          </span>

          <div className="ml-auto flex items-center gap-2">
            {actionsUi}
          </div>
        </div>

        {/* A RANGE ON A DATE THAT IS OFTEN BLANK DROPS THE BLANKS, and 11,978 of the extract's
            30,940 lines have no delivery date at all — so the page says it rather than letting a
            filter read as missing data. */}
        {dateRanged && (basis === 'DELIVERY_DATE' || basis === 'CRNT_SAP_DEL_DT') && !!stats.noDeliveryDate && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>
              <span className="font-semibold">{nFmt(stats.noDeliveryDate)}</span> lines have no{' '}
              {basis} in the extract. A range on it leaves every one of them out — range on
              DOC_DT or BUDGETED_DATE, or clear the dates, to keep them.
            </span>
          </p>
        )}

        {/* THE SAME PANELS THE DAY WISE TREND USES — its PickList, imported, so a pick behaves
            identically on both pages (drag to sweep, shift-click a range, search, All / Clear). */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims}
            height="max-h-56"
            note={'The grain of a row. PO × article × store is the line itself — every column is then '
                  + 'its own value. SM_* and PM_* are the store and product masters, joined on '
                  + 'STORE_CODE and ARTICLE_NUMBER; the unprefixed hierarchy is SRM’s own stamp on '
                  + 'the PO, and the two do disagree.'} />
          <PickList title="Measures" groups={{ '': meta?.measures || [] }} value={meas}
            onChange={setMeas} height="max-h-56"
            labelOf={(o) => meta?.measureLabels?.[o] || o}
            note="Sums are sums; anything averaged or maxed says so in its column name." />
          <PickList title="Stages" groups={{ '': meta?.stages || [] }} value={stages}
            onChange={setStages} height="max-h-56" labelOf={stageLabelOf}
            note="One block of columns each, in the order the goods move through them." />
          <PickList title="Stage columns" groups={{ '': meta?.stageCols || [] }} value={stageCols}
            onChange={setStageCols} height="max-h-56"
            labelOf={(o) => `${o} — ${meta?.stageColNotes?.[o] || ''}`}
            note="What every stage block holds. The five stages with no budgeted date carry no BUD and no DELAY." />
        </div>

        {/* A STORE_CODE HERE IS A RECEIVING PLANT, and the store master is what makes that visible.
            Shown only when a store-master column is actually in play, with the mix counted by the
            engine rather than a figure written into this file. */}
        {usesStoreMaster && !!dcLines && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>
              A PO's <span className="font-mono">STORE_CODE</span> is the plant that will{' '}
              <span className="font-semibold">receive</span> it, not a shop —{' '}
              {plantMix.filter(p => p.type !== 'STORE').map(p => `${nFmt(p.lines)} ${p.type}`).join(', ')}{' '}
              of {nFmt(stats.rows)} lines. Grouping by SM_ZONE or SM_STATE puts those in one{' '}
              <span className="font-mono">NA</span> bucket, correctly. Add{' '}
              <span className="font-mono">SM_ST_TYP</span> to see which is which.
            </span>
          </p>
        )}

        {/* FILTERS — a value condition per dimension, ANDed across dimensions and ORed within one,
            the same contract every other MIS page's dimension filters carry. */}
        {showFilters && filtersUi}

        {/* NUMBER CONDITIONS, applied AFTER the grouping — which is what makes them a different
            control from the filters above. "Vendors whose average cutting delay is over 7 days" is
            one row per vendor and has no tick-list to be picked from. */}
        {showFilters && condsUi}

        {err && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>{err}</span>
          </p>
        )}
      </div>

      {gridUi}
      </div>
    </div>
  );
}
