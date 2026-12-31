import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, RefreshCw, Download, Search, ArrowUp, ArrowDown, X, ShoppingCart,
         AlertTriangle, FileSpreadsheet, Filter, Plus, SlidersHorizontal, Save,
         Rows3, Columns3, CalendarRange, Play } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfVarPoParams, getSfVarPoResult, getSfVarPoValues, exportSfVarPo } from '../services/api';
import { PickList } from './SfMisReports';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportToolbar, RowsByChips, fullCls, fmtUnit, isValueCol } from '../components/ReportToolbar';
import TreeGrid, { arrayTreeLevel } from '../components/TreeGrid';

/* Snowflake MIS — PO VARIANT ARTICLE.

   BRONZE.ST_VAR_PO (db-scripts/515), one row per PO line from EKKO / EKPO / EKET, read at the
   variant-article grain — ST_CD × ARTICLE_NUMBER and its master labels:

       ST_CD │ ARTICLE_NUMBER │ … ││ TD: PO-Q PO-V PEND-Q PEND-V │ LW │ MTD │ YTD ││ OPEN BOOK

   ITS OWN TAB, MIXED INTO NOTHING — the Variant Article page and the MIS builder keep their own PO
   source untouched. Built like the TNA Report page (same PickList panels, filters and conditions),
   with WINDOWS on the second axis instead of stages.

   TWO KINDS OF COLUMN. A WINDOW is the lines RAISED in it (PO date = EKKO.BEDAT, anchored on the
   To date): what was ordered, and how much of that is still to come. The OPEN BOOK is every line
   raised by the To date that is still pending, whatever its PO date — a position, not a flow.

   PENDING IS AS AT THE LOAD. EKET.WEMNG is what has arrived so far, so every PEND / GR figure is as
   at the table's load stamp, not as at the To date. "Load from proc" re-reads a PO-date range.

   GRC (db-scripts/517) is a second flow - BRONZE.ST_VAR_PO_GRC, one row per goods-receipt line
   (EKBE, signed) - so its window columns range on the GRC DATE, not the PO date. The same Load
   re-reads the receipts POSTED in the range. */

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
const WINDOW_LABELS = {
  all: 'Today — To = today, From = its fiscal-year start',
  relative: 'Rolling — the same days relative to today',
  fixed: 'Fixed — exactly these two dates',
};
// The band text above a block. OPEN is the open book, not a window.
const bandOf = (w) => (w === 'OPEN' ? 'OPEN BOOK' : w === 'GRC' ? 'GRC (current month)' : w);

/* One dimension's value filter — the TNA page's panel, narrowed the same way: fetched with the
   OTHER filters applied and its own left out, so a pick can be widened without clearing it. */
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
    getSfVarPoValues({ dim, ...scope, filters }, ac.signal)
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
   neither: the plain page on the engine's defaults. The same contract as SfTnaReport. */
export default function SfVarPo({ report = null, draft = null, onSave = null, onCancel = null,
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
  const [wins, setWins] = useState(seed?.windows || []);
  const [meas, setMeas] = useState(seed?.measures || []);
  const [openMeas, setOpenMeas] = useState(seed?.open_measures || []);
  // MONTHS = the delivery-month sheet (CM … CM+11 + GRC TD/MTD); WINDOWS = the TD/LW/MTD/YTD grid.
  // A definition saved before the sheet existed has no layout and is a WINDOWS one.
  const [layout, setLayout] = useState(seed ? (seed.layout || 'WINDOWS') : 'MONTHS');
  // MONTHS_V = the same delivery-month sheet turned: a row per group x month (BAND / DEL_MONTH).
  const isMonths = layout === 'MONTHS' || layout === 'MONTHS_V';
  const [months, setMonths] = useState(seed?.months || 12);
  // Vertical only: 'MMM-YY' = one month column (DEC-26) instead of BAND + DEL_MONTH. Saved with the report.
  const [monthLabel, setMonthLabel] = useState(seed?.month_label || null);
  const monthLabelOut = layout === 'MONTHS_V' ? monthLabel : null;
  // Plan columns beside each delivery band (MONTHS only): OFF or the plan level the plan is keyed on.
  // A fresh page opens on MAJ CAT; a saved report without the key predates them and stays OFF.
  const [planLevel, setPlanLevel] = useState(seed ? (seed.plan_level || 'OFF') : 'MAJ');
  const [from, setFrom] = useState(seedDates.from);
  const [to, setTo] = useState(seedDates.to);
  const [filterDims, setFilterDims] = useState(Object.keys(seed?.filters || {}));
  const [filters, setFilters] = useState(seed?.filters || {});
  const [conds, setConds] = useState((seed?.conditions || [])
    .map(c => ({ field: c.field, op: c.op, value: String(c.value) })));
  const [search, setSearch] = useState(seed?.search || '');
  const [searchLive, setSearchLive] = useState(seed?.search || '');
  const [showAddFilter, setShowAddFilter] = useState(false);
  const [showPick, setShowPick] = useState(!!draft);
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

  const loadMeta = useCallback((refresh) => getSfVarPoParams(refresh)
    .then(({ data }) => {
      setMeta(data);
      if (!seed) {
        setDims(d => (d.length ? d : data.defaultDims || []));
        setWins(w => (w.length ? w : data.defaultWindows || []));
        setMeas(m => (m.length ? m : data.defaultMeasures || []));
        setOpenMeas(m => (m.length ? m : data.defaultOpenMeasures || []));
        setLayout(data.defaultLayout || 'MONTHS');
      }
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
  const scope = useMemo(() => ({ from_date: from || null, to_date: to || null }), [from, to]);
  const activeConds = useMemo(
    () => conds.filter(c => c.field && c.value !== '' && c.value !== null && c.value !== undefined),
    [conds]);
  const condKey = useMemo(() => JSON.stringify(activeConds), [activeConds]);

  useEffect(() => { setPage(1); }, [layout, months, monthLabelOut, planLevel, dims, wins, meas, openMeas, filterKey, condKey, scope, search]);

  const body = useMemo(() => ({
    layout, months, month_label: monthLabelOut, plan_level: isMonths ? planLevel : null,
    group_by: dims, windows: wins, measures: meas, open_measures: openMeas,
    filters: Object.keys(activeFilters).length ? activeFilters : null,
    conditions: activeConds.length ? activeConds : null,
    from_date: from || null, to_date: to || null, search: search || null,
  }), [layout, months, monthLabelOut, planLevel, dims, wins, meas, openMeas, activeFilters, activeConds, from, to, search]);

  const load = useCallback(async () => {
    if (mode === 'tree' && layout !== 'MONTHS_V') return;   // the tree fetches its own levels (none when vertical)
    if (!ready || !dims.length) { setRes(null); return; }
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true); setErr('');
    try {
      const { data } = await getSfVarPoResult(
        { ...body, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir }, ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') { setErr(String(e.response?.data?.detail || e.message)); setRes(null); }
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [body, dims, page, sort, ready, mode, layout]);
  useEffect(() => { load(); }, [load]);

  /* Tree: one level = this engine's own result grouped down to that level, filtered to the opened row's
     ancestors (shared TreeGrid, as MIS Reports). */
  const treeFetch = async (depth, anc) => {
    const gb = dims.slice(0, depth + 1);
    const f = { ...(body.filters || {}) };
    Object.entries(anc).forEach(([k, v]) => { f[k] = [v]; });
    const { data } = await getSfVarPoResult({ ...body, group_by: gb, filters: Object.keys(f).length ? f : null,
      page: 1, limit: 2000, sort_col: null, sort_dir: 'asc' });
    const nc = new Set(data.numCols || []);
    return arrayTreeLevel(data, gb, { keep: c => nc.has(c) && shown(c) });
  };

  const doExport = async (fmt) => {
    setExporting(true);
    const t = toast.loading(fmt === 'csv' ? 'Building CSV…' : 'Building Excel…');
    try {
      const { data } = await exportSfVarPo(body, fmt);
      save(data, `${report ? report.slug.toUpperCase() : 'PO_VARIANT'}_${res?.toDate || todayIso()}.${fmt}`);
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
  const blocks = res?.blocks || {};
  const blockKeys = Object.keys(blocks).filter(k => (blocks[k] || []).length);
  // MONTHS blocks already hold the full column names; WINDOWS blocks hold '<window> ' + label.
  const fullOf = (w, lab) => (res?.layout && res.layout !== 'WINDOWS' ? lab : `${w} ${lab}`);
  const resCols = res?.columns || [];
  const numCols = useMemo(() => new Set(res?.numCols || []), [res]);
  const totals = res?.totals || {};
  const shown = (c) => !hiddenCols.includes(c);
  const valFmt = (c, v) => (isValueCol(c) ? fmtUnit(v, unit) : nFmt(v));
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  const dimGroups = useMemo(() => {
    const g = {};
    (meta?.dims || []).forEach(x => { g[x.label] = x.cols; });
    return g;
  }, [meta]);
  const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const level = meta && sameList(dims, meta.defaultDims || []) ? 'store'
    : meta && sameList(dims, meta.articleDims || []) ? 'article' : 'custom';
  const dateRanged = !!(from || to);
  const fmtRange = (w) => {
    const r = res?.ranges?.[w];
    if (w === 'OPEN') return `raised by ${res?.toDate || ''}, still pending`;
    if (res?.layout === 'MONTHS' && w !== 'GRC' && r) return `delivery ${r[0].slice(0, 7)}`;
    if (!r) return '';
    return r[0] === r[1] ? r[0] : `${r[0]} → ${r[1]}`;
  };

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
        layout, months, month_label: monthLabelOut, plan_level: isMonths ? planLevel : 'OFF',
        group_by: dims, windows: wins, measures: meas, open_measures: openMeas,
        filters: activeFilters, conditions: activeConds, search: searchLive.trim() || null, window,
        sort_col: sort.col || null, sort_dir: sort.dir,
      },
    });
  };

  const inputCls = 'text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800';
  const segBtn = (on) => `px-3 py-1.5 text-xs font-semibold ${on ? 'bg-sky-500 text-white' : 'text-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700'}`;

  const PLAN_NOTE = 'INT-PR-Q = approved Purchase Plan (Monthly) LIVE, AUTO-PR-Q = Auto PR (newest DONE run) - '
    + 'the month\'s gross buy, company-wide, in units. CM-OTB-Q = INT-PR - DEL-PEND - MAX(GRC-MTD, 0); '
    + 'CM-AUTO-OTB-Q = AUTO-PR - DEL-PEND - MAX(AUTO-GRC-Q, 0); CM+k-OTB-Q = MIN(previous OTB, 0) + plan - DEL-PEND '
    + '(only an excess carries forward). Pending / GRC inside OTB are at the plan key, company-wide. '
    + 'AUTO-GRC-Q / -V, OTB-MAP, OTB-VAL, OPT-CNT, AUTO-OTB-VAL, AUTO-OPT-CNT, DC-SHORT-QTY / -VAL and DC-SH-OPT-CNT are 0 placeholders for now. Plan repeats on every row of its key - the TOTAL row sums the distinct keys.';
  const planUi = (
    <label className="flex items-center gap-1 text-xs text-gray-500" title={PLAN_NOTE}>
      plan
      <select value={planLevel} onChange={e => setPlanLevel(e.target.value)}
        className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1.5 bg-white dark:bg-gray-800">
        {(meta?.planLevels || [{ key: 'OFF', label: 'Off' }, { key: 'MAJ', label: 'MAJ CAT' }]).map(l => (
          <option key={l.key} value={l.key}>{l.key === 'OFF' ? 'Off' : `${l.label}${l.pp === false ? ' (Auto PR only)' : ''}`}</option>
        ))}
      </select>
    </label>
  );
  // Band-prefixed (CM+2-OTB-Q) on the horizontal sheet, bare (OTB-Q) on the vertical one.
  const isPlanCol = (c) => /(^|-)(INT|AUTO)-PR-Q$|(^|-)(AUTO-)?(OTB-(Q|MAP|VAL)|OPT-CNT)$|(^|-)DC-(SHORT-(QTY|VAL)|SH-OPT-CNT)$|^AUTO-GRC-[QV]$/.test(String(c));
  const isOtbCol = (c) => /(^|-)OTB-Q$/.test(String(c));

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
        title={!pageCan('export') ? pageDenyTitle('export') : 'The whole selection, each window merged above its block.'}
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
          <span className="text-[11px] text-gray-400">none — try PO_TYPE (ZMNB / ZMNT), SEG, SM_ST_TYP, VENDOR_NAME or MOVEMENT</span>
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
        {!conds.length && <span className="text-[11px] text-gray-400">none — e.g. OPEN OVERDUE-Q &gt; 0, tested after the grouping</span>}
      </div>
    </>
  );
  const gridUi = (
    <>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
              : res ? <>showing {res.rows.length} of {nFmt(res.total)}{res.lineGrain ? ' · one row per PO line' : ''}</>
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
        <div ref={gridRef} className="overflow-auto" style={{ maxHeight: full ? 'calc(100vh - 260px)' : '62vh' }}>
          {mode === 'tree' && layout !== 'MONTHS_V' ? (
            <TreeGrid levels={dims.map(c => ({ key: c, label: c }))} resetKey={JSON.stringify(body)}
              fmt={(c, v) => (v === '' || v == null ? '' : valFmt(c, v))} fetchLevel={treeFetch} />
          ) : (<>
          <table className="min-w-full text-xs border-separate" style={{ borderSpacing: 0 }}>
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
                {blockKeys.filter(w => blocks[w].some(lab => shown(fullOf(w, lab)))).map((w, i) => (
                  <th key={w} colSpan={blocks[w].filter(lab => shown(fullOf(w, lab))).length} title={fmtRange(w)}
                    className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${w === 'OPEN' ? 'bg-amber-100/70 dark:bg-amber-900/40' : i % 2 ? 'bg-violet-100/70 dark:bg-violet-900/50' : 'bg-violet-50 dark:bg-violet-900/30'}`}>
                    {bandOf(w)} <span className="font-normal text-[10px] opacity-70">{fmtRange(w)}</span>
                  </th>
                ))}
              </tr>
              <tr>
                {blockKeys.map(w => blocks[w].filter(lab => shown(fullOf(w, lab))).map(lab => {
                  const full = fullOf(w, lab);
                  return (
                    <th key={full} onClick={() => toggleSort(full)} title={isPlanCol(full) ? PLAN_NOTE : undefined}
                      className={`px-2 py-1 ${isPlanCol(full) ? 'bg-emerald-50 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200' : 'bg-gray-50 dark:bg-gray-900'} border-b border-gray-200 dark:border-gray-700 font-semibold cursor-pointer whitespace-nowrap text-right`}>
                      <span className="inline-flex items-center gap-1">
                        {lab}{sort.col === full && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                      </span>
                    </th>
                  );
                }))}
              </tr>
              {/* THE TOTALS STRIP - the whole scope, not this page. Distinct PO counts are the real
                  number of POs (ungrouped), unless a condition is set, when it is the rows' sum. */}
              {res && !!Object.keys(totals).length && (
                <tr>
                  {resDims.map((c, i) => (
                    <th key={c} className="px-2 py-1 bg-sky-50 dark:bg-sky-900/30 border-b border-r border-gray-200 dark:border-gray-700 text-left font-semibold whitespace-nowrap">
                      {i === 0 ? `TOTAL · ${nFmt(res.total)} rows` : ''}
                    </th>
                  ))}
                  {blockKeys.map(w => blocks[w].filter(lab => shown(fullOf(w, lab))).map(lab => {
                    const full = fullOf(w, lab);
                    return (
                      <th key={full} title={isPlanCol(full) ? 'Sum over the distinct plan keys in scope - not the column sum, the rows repeat the plan' : undefined}
                        className="px-2 py-1 bg-sky-50 dark:bg-sky-900/30 border-b border-gray-200 dark:border-gray-700 text-right font-semibold tabular-nums whitespace-nowrap">
                        {numCols.has(full) ? valFmt(full, totals[full]) : ''}
                      </th>
                    );
                  }))}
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
                    const plan = !isDim && isPlanCol(col);
                    const neg = plan && isOtbCol(col) && !blank && Number(v) < 0;
                    return (
                      <td key={j}
                        className={`px-2 py-1 whitespace-nowrap ${isDim ? 'border-r border-gray-200 dark:border-gray-700' : 'text-right'} ${num ? 'tabular-nums' : ''} ${plan ? 'bg-emerald-50/40 dark:bg-emerald-900/10' : ''} ${neg ? 'text-rose-600 dark:text-rose-400' : ''} ${blank ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                        {isDim ? (blank ? '—' : v) : blank ? '·' : num ? valFmt(col, v) : v}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={resCols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  No PO line matches this scope{stats.rows ? '' : ' — nothing is loaded yet; use Load from proc'}.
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
    const colCount = layout === 'WINDOWS' ? wins.length + meas.length + openMeas.length : 0;
    const dropFrom = (set) => (o) => set(x => x.filter(y => y !== o));
    const sections = [
      { id: 'rows', label: 'Rows', icon: Rows3, count: dims.length,
        hint: 'The grain of a row, in pick order. ST_CD × the variant is the default; ST_CD is the RECEIVING plant, mostly a DC. '
              + 'GRC_* / MOVEMENT split the receipts (PO rows fall in a blank bucket there). SM_* / PM_* are the store and product masters.',
        body: (
          <div className="space-y-3">
            {meta && (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-gray-500">Start from</span>
                <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
                  title="Store = one row per variant per receiving site. Article = the variant across every site.">
                  <button onClick={() => setDims(meta.defaultDims || [])} className={segBtn(level === 'store')}>Store</button>
                  <button onClick={() => setDims(meta.articleDims || [])} className={segBtn(level === 'article')}>Article</button>
                  {level === 'custom' && <span className={segBtn(true)}>Custom</span>}
                </div>
              </div>
            )}
            <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims}
              height="max-h-[30rem]" cols={WIDE} />
          </div>) },
      { id: 'cols', label: 'Columns', icon: Columns3, count: colCount,
        hint: layout === 'MONTHS_V'
          ? 'Delivery months, vertical: one row per group × delivery month (CM … CM+11), the month\'s columns once. GRC is the current month\'s, on the CM row only.'
          : layout === 'MONTHS'
          ? 'Delivery months: one band per delivery month by EKET-EINDT, the To date\'s month first, plus GRC for the current month.'
          : 'Windows on the PO date, each crossed with every window measure, plus the open book.',
        body: (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
                title="Delivery months = CM … CM+11 by delivery date (PO raised TD / MTD on the PO date, pending, total) + GRC TD / MTD. Windows = TD / LW / MTD / YTD on the PO date + the open book.">
                <button onClick={() => setLayout('MONTHS')} className={segBtn(layout === 'MONTHS')}>Delivery months</button>
                <button onClick={() => setLayout('MONTHS_V')} className={segBtn(layout === 'MONTHS_V')}
                  title="The same delivery-month sheet turned: one row per group x month (BAND / DEL_MONTH), the month's columns once.">Months · vertical</button>
                <button onClick={() => setLayout('WINDOWS')} className={segBtn(layout === 'WINDOWS')}>Windows</button>
              </div>
              {isMonths && (
                <label className="flex items-center gap-1.5 text-xs text-gray-500" title="How many delivery months, the current month first.">
                  months
                  <select value={months} onChange={e => setMonths(Number(e.target.value))} className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1.5 bg-white dark:bg-gray-800">
                    {Array.from({ length: meta?.maxDelMonths || 12 }, (_x, i) => i + 1).map(n => (
                      <option key={n} value={n}>{n === 1 ? 'CM' : `CM … CM+${n - 1}`}</option>
                    ))}
                  </select>
                </label>
              )}
              {layout === 'MONTHS_V' && (
                <label className="flex items-center gap-1.5 text-xs text-gray-500" title="On: one month column, DEC-26 / JAN-27. Off: BAND (CM, CM+1) and DEL_MONTH (2026-12).">
                  <input type="checkbox" checked={monthLabel === 'MMM-YY'} onChange={e => setMonthLabel(e.target.checked ? 'MMM-YY' : null)} />
                  month as DEC-26
                </label>
              )}
              {isMonths && planUi}
            </div>
            {layout === 'WINDOWS' ? (
              <div className="grid gap-4 lg:grid-cols-3">
                <PickList title="Windows" groups={{ '': meta?.windows || [] }} value={wins} onChange={setWins}
                  height="max-h-[24rem]" labelOf={(o) => `${o} — ${meta?.windowNotes?.[o] || ''}`}
                  note="On the PO date, anchored on the To date. RANGE uses the From too." />
                <PickList title="Window measures" groups={{ '': meta?.measures || [] }} value={meas}
                  onChange={setMeas} height="max-h-[24rem]" labelOf={(o) => meta?.measureLabels?.[o] || o}
                  note="PO measures: the lines RAISED in the window (PO date). GRC measures: the receipts POSTED in it (GRC date), net of reversals. POS / GRC-DOCS = distinct documents." />
                <PickList title="Open book" groups={{ '': meta?.openMeasures || [] }} value={openMeas}
                  onChange={setOpenMeas} height="max-h-[24rem]" labelOf={(o) => meta?.openLabels?.[o] || o}
                  note="Still pending, raised by the To date, any PO date. Overdue = delivery date before the To date." />
              </div>
            ) : (
              <div className="text-xs text-gray-600 dark:text-gray-300 rounded-xl bg-gray-50 dark:bg-gray-800/60 p-4 space-y-1.5">
                <p><b>Delivery months.</b> Each band is a <b>delivery</b> month (EKET-EINDT): CM is the To date's month, then CM+1 … CM+11.</p>
                <p><b>TD / MTD-PO-RAISED</b>: lines raised (PO date, EKKO-BEDAT) on the To date / from the 1st of its month, delivering in that month. <b>DEL-PEND-PO</b>: still pending (MENGE − WEMNG, as at the load). <b>TOTAL-PO-RAISED</b>: every line raised by the To date, any PO date, delivering in that month.</p>
                <p><b>GRC</b>: receipts posted (EKBE-BUDAT) on the To date / this month, net of reversals — current month only. Lines due before the current month are in no band; the Windows layout's open book shows them as overdue.</p>
                <p><b>Plan</b> (pick a level): <b>INT-PR-Q</b> = approved Purchase Plan (Monthly) LIVE, <b>AUTO-PR-Q</b> = Auto PR, newest DONE run — the month's gross buy, company-wide, in units, at the start of each band. <b>CM-OTB-Q</b> = INT-PR − DEL-PEND − MAX(GRC-MTD, 0); <b>CM-AUTO-OTB-Q</b> = AUTO-PR − DEL-PEND − MAX(AUTO-GRC-Q, 0); <b>CM+k-OTB-Q</b> = MIN(previous OTB, 0) + plan − DEL-PEND — only an excess carries forward. Negative = ordered past the plan. Pending and GRC inside OTB are taken at the plan key (MAJ CAT, or MAJ CAT × the level), company-wide. <b>AUTO-GRC-Q / -V, OTB-MAP, OTB-VAL, OPT-CNT, AUTO-OTB-VAL, AUTO-OPT-CNT, DC-SHORT-QTY / -VAL, DC-SH-OPT-CNT</b> are 0 placeholders for now. <b>Months · vertical</b> shows the same numbers a row per group × delivery month. Plan repeats on every row of its key — the TOTAL row sums the distinct keys. Gen-Art × Colour (Auto PR only) carries the whole category's budget on each key.</p>
              </div>
            )}
          </div>) },
      { id: 'dates', label: 'Dates', icon: CalendarRange, count: dateRanged ? 1 : 0,
        hint: 'Every window is anchored on the To date. Leave both blank and the report always opens on today.',
        body: (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-gray-700 dark:text-gray-300">From <span className="font-normal text-gray-400">· RANGE only</span></span>
              <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={inputCls}
                title="Only the RANGE window uses this. Blank = the To date's fiscal-year start." />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs font-medium text-gray-700 dark:text-gray-300">To date</span>
              <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls}
                title="Every window is anchored here. Blank = today." />
            </label>
            {dateRanged && (
              <button onClick={() => { setFrom(''); setTo(''); }}
                className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
                Today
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
          </div>) },
    ];
    const summary = [
      { key: 'dims', sec: 'rows', title: 'Group by', items: dims, remove: dropFrom(setDims) },
      ...(layout === 'WINDOWS' ? [
        { key: 'wins', sec: 'cols', title: 'Windows', items: wins, remove: dropFrom(setWins) },
        { key: 'meas', sec: 'cols', title: 'Window measures', items: meas, labelOf: (o) => meta?.measureLabels?.[o] || o, remove: dropFrom(setMeas) },
        { key: 'open', sec: 'cols', title: 'Open book', items: openMeas, labelOf: (o) => meta?.openLabels?.[o] || o, remove: dropFrom(setOpenMeas) },
      ] : [
        { key: 'months', sec: 'cols', title: layout === 'MONTHS_V' ? 'Delivery months · vertical' : 'Delivery months', items: [months === 1 ? 'CM' : `CM … CM+${months - 1}`] },
        { key: 'plan', sec: 'cols', title: 'Plan level', items: [planLevel === 'OFF' ? 'Off'
          : ((meta?.planLevels || []).find(l => l.key === planLevel)?.label || planLevel)] },
      ]),
      { key: 'dates', sec: 'dates', title: 'Dates', items: [dateRanged ? `${from || 'FY start'} → ${to || 'today'}` : 'Today'] },
      { key: 'filters', title: 'Filters', items: Object.keys(activeFilters),
        labelOf: (k) => `${k}: ${activeFilters[k].length}`, remove: (k) => setFilters(f => ({ ...f, [k]: [] })) },
    ];
    return (
      <div className="p-4 md:p-6 space-y-4">
        <BuilderHeader listLabel="PO Variant Reports" onBack={onCancel}
          crumb={draft.reportId ? 'Edit report' : 'New report'} icon={ShoppingCart}
          title={info.name || (draft.reportId ? 'Edit report' : 'New PO variant report')}
          subtitle="Purchase orders at the variant article level, from BRONZE.ST_VAR_PO - pick the grain, the columns and the dates." />
        <BuilderIdentity value={info} onChange={setInfo}
          namePlaceholder="e.g. DC × MAJ_CAT open PO" slugPlaceholder="dc-majcat-open-po" />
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
                {res ? <><span className="font-semibold">{nFmt(res.total)}</span> rows · anchored on {res.toDate}</> : ''}
              </span>
              {actionsUi}
            </>
          )}>
          <div className="space-y-3">
            {res && !!blockKeys.length && (
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="font-semibold uppercase tracking-wide text-gray-500">Windows</span>
                {blockKeys.map(w => (
                  <span key={w} className={`rounded-lg px-2 py-1 ${w === 'OPEN' ? 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-violet-50 text-violet-800 dark:bg-violet-900/30 dark:text-violet-300'}`}>
                    <b>{bandOf(w)}</b> <span className="opacity-80">{fmtRange(w)}</span>
                  </span>
                ))}
              </div>
            )}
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
            ? <button onClick={onCancel} className="text-sky-600 hover:underline">← PO Variant Reports</button>
            : <Link to="/sf-mis-var-po-reports" className="text-sky-600 hover:underline">← PO Variant Reports</Link>}
          {report && (
            <span className="text-[11px] text-gray-500 bg-gray-100 dark:bg-gray-800 rounded-lg px-2 py-1">
              saved report — changes here are for this view only; Edit it from PO Variant Reports to keep them
            </span>
          )}
        </div>
      )}
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <ShoppingCart className="text-violet-500" size={26} />
          {report ? report.name
            : draft ? (draft.reportId ? `Edit — ${draft.name}` : 'New PO variant report')
              : 'Snowflake MIS — PO Variant Article'}
        </h1>
        {report?.description && <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{report.description}</p>}
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-5xl">
          Purchase orders at the <span className="font-semibold">variant article</span> level, from{' '}
          <span className="font-mono text-[12px]">{meta?.table || 'GOLD.VW_PO_PENDING_DAILY_SNAP'}</span> — the{' '}
          <span className="font-semibold">open</span> PO lines (pending &gt; 0) as of last night&apos;s snapshot
          ({meta?.poTask || 'TASK_PO_PENDING_DAILY_SNAP, 02:15 IST'}). A <span className="font-semibold">window</span>{' '}
          — TD, LW (the 7 days ending on the To date), MTD, YTD — is the open lines{' '}
          <span className="font-semibold">raised</span> in it (PO date): PO-Q / PO-V is what was ordered on them,
          PEND-Q / PEND-V what is still to come. Fully received or closed lines are not in the snapshot, so
          PO-RAISED figures cover open lines only. The <span className="font-semibold">open book</span> is every
          open line raised by the To date; overdue is the part whose delivery date is before the To date.{' '}
          <span className="font-semibold">GRC</span> columns
          (<span className="font-mono text-[12px]">{meta?.grcTable || 'GOLD.VW_GRC_DAILY_SNAP'}</span>,{' '}
          {meta?.grcTask || 'TASK_GRC_DAILY_SNAP, 04:00 IST'}; reversals and returns negative) are windowed on
          the <span className="font-semibold">GRC date</span>: what was received in the window against any PO.
        </p>
      </div>

      {meta && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {[['PO lines', nFmt(stats.rows)], ['POs', nFmt(stats.pos)], ['Variants', nFmt(stats.articles)],
            ['Sites', nFmt(stats.sites)], ['Vendors', nFmt(stats.vendors)],
            ['PO dates', `${stats.poFrom || '—'} → ${stats.poTo || '—'}`],
            ['Open lines', nFmt(stats.openLines)], ['Pending qty', nFmt(stats.pendQty)],
            ['Pending value', nFmt(stats.pendValue)],
            ['GRC lines', nFmt(stats.grcRows)], ['GRC docs', nFmt(stats.grcDocs)],
            ['GRC dates', `${stats.grcFrom || '—'} → ${stats.grcTo || '—'}`],
            ['GRC qty', nFmt(stats.grcQty)], ['GRC value', nFmt(stats.grcValue)]].map(([k, v]) => (
              <span key={k} className="rounded-lg bg-gray-100 dark:bg-gray-800 px-2 py-1">
                <span className="text-gray-500">{k}</span>{' '}<span className="font-semibold tabular-nums">{v}</span>
              </span>
            ))}
          {stats.loadedAt && (
            <span title="Pending is as at the snapshot, so every PEND / GR figure is as at this stamp - not as at the To date."
              className="rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 px-2 py-1">
              pending as at {stamp(stats.loadedAt)}
              {stats.loadedFrom && stats.loadedFrom !== stats.loadedAt ? ` (oldest month ${stamp(stats.loadedFrom)})` : ''}
            </span>
          )}
        </div>
      )}

      <div className={`space-y-4 ${fullCls(full)}`}>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.varPo.${report?.slug || 'page'}`,
            builtin: meta ? [
              { name: 'Store level', dims: meta.defaultDims || [], layout, months, hiddenCols: [], unit: 'R' },
              { name: 'Article level', dims: meta.articleDims || [], layout, months, hiddenCols: [], unit: 'R' },
            ] : [],
            snapshot: () => ({ dims, layout, months, filters, filterDims, conds, hiddenCols, unit }),
            onApply: (p) => {
              if (p.dims?.length) setDims(p.dims);
              if (p.layout) setLayout(p.layout);
              if (p.months) setMonths(p.months);
              if (p.filters) { setFilters(p.filters); setFilterDims(p.filterDims || Object.keys(p.filters)); }
              if (p.conds) setConds(p.conds);
              setHiddenCols(p.hiddenCols || []); setUnit(p.unit || 'R');
            },
          }}
          mode={layout === 'MONTHS_V' ? 'detail' : mode} onMode={setMode} treeAvailable={dims.length > 0 && layout !== 'MONTHS_V'}
          jumpRef={gridRef}
          filterCount={Object.keys(activeFilters).length + activeConds.length}
          filtersOpen={showFilters} onFilters={() => setShowFilters(v => !v)}
          onClearFilters={() => { setFilters({}); setFilterDims([]); setConds([]); }}
          unit={unit} onUnit={setUnit}
          columns={resCols.slice(resDims.length).map(c => ({ id: c, label: c }))}
          hiddenCols={hiddenCols} onHiddenCols={setHiddenCols}
          onExcel={pageCan('export') ? () => doExport('xlsx') : undefined} exporting={exporting}
          excelTitle="The whole selection, each window merged above its block."
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={{ levels: Object.values(dimGroups).flat().map(c => ({ key: c, label: c })), value: dims, onChange: setDims, label: 'Drill path', grain: meta?.defaultDims, filters, onFilters: (nf) => { setFilters(nf); setFilterDims(fd => [...new Set([...fd, ...Object.keys(nf)])]); }, loadValues: (k, sc) => getSfVarPoValues({ dim: k, ...scope, filters: sc }).then(r => r.data.values || []) }}
        />
        
      </div>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">From (RANGE)</span>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={inputCls}
              title="Only the RANGE window uses this. Blank = the To date's fiscal-year start." />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">To date</span>
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls}
              title="Every window is anchored here. Blank = today." />
          </label>
          {dateRanged && (
            <button onClick={() => { setFrom(''); setTo(''); }}
              className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
              Today
            </button>
          )}
          {searchUi}
          {meta && (
            <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
              title="Store = one row per variant per receiving site. Article = the variant across every site.">
              <button onClick={() => setDims(meta.defaultDims || [])} className={segBtn(level === 'store')}>Store</button>
              <button onClick={() => setDims(meta.articleDims || [])} className={segBtn(level === 'article')}>Article</button>
              {level === 'custom' && <span className={segBtn(true)}>Custom</span>}
            </div>
          )}
          <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
            title="Delivery months = CM … CM+11 by delivery date (PO raised TD / MTD on the PO date, pending, total) + GRC TD / MTD. Windows = TD / LW / MTD / YTD on the PO date + the open book.">
            <button onClick={() => setLayout('MONTHS')} className={segBtn(layout === 'MONTHS')}>Delivery months</button>
                <button onClick={() => setLayout('MONTHS_V')} className={segBtn(layout === 'MONTHS_V')}
                  title="The same delivery-month sheet turned: one row per group x month (BAND / DEL_MONTH), the month's columns once.">Months · vertical</button>
            <button onClick={() => setLayout('WINDOWS')} className={segBtn(layout === 'WINDOWS')}>Windows</button>
          </div>
          {isMonths && (
            <label className="flex items-center gap-1 text-xs text-gray-500" title="How many delivery months, the current month first.">
              months
              <select value={months} onChange={e => setMonths(Number(e.target.value))} className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1.5 bg-white dark:bg-gray-800">
                {Array.from({ length: meta?.maxDelMonths || 12 }, (_x, i) => i + 1).map(n => (
                  <option key={n} value={n}>{n === 1 ? 'CM' : `CM … CM+${n - 1}`}</option>
                ))}
              </select>
            </label>
          )}
          {layout === 'MONTHS_V' && (
            <label className="flex items-center gap-1.5 text-xs text-gray-500" title="On: one month column, DEC-26 / JAN-27. Off: BAND (CM, CM+1) and DEL_MONTH (2026-12).">
              <input type="checkbox" checked={monthLabel === 'MMM-YY'} onChange={e => setMonthLabel(e.target.checked ? 'MMM-YY' : null)} />
              month as DEC-26
            </label>
          )}
          {isMonths && planUi}
          <span className="text-xs text-gray-500">
            {res ? <><span className="font-semibold">{nFmt(res.total)}</span> rows · anchored on {res.toDate}</> : ''}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => setShowPick(v => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
              <SlidersHorizontal size={13} /> Measures
            </button>
            {actionsUi}
          </div>
        </div>

        {/* The window chips with the dates each one resolved to - read off the last result, so they
            are the dates the grid was actually built on. */}
        {res && !!blockKeys.length && (
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="font-semibold uppercase tracking-wide text-gray-500">Windows</span>
            {blockKeys.map(w => (
              <span key={w} className={`rounded-lg px-2 py-1 ${w === 'OPEN' ? 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-violet-50 text-violet-800 dark:bg-violet-900/30 dark:text-violet-300'}`}>
                <b>{bandOf(w)}</b> <span className="opacity-80">{fmtRange(w)}</span>
              </span>
            ))}
          </div>
        )}

        {showPick && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims} height="max-h-56"
              note={'The grain of a row, in pick order. ST_CD × the variant is the default; ST_CD is the '
                    + 'RECEIVING plant, mostly a DC. GRC_* / MOVEMENT split the receipts (PO rows fall in a blank '
                    + 'bucket there). SM_* / PM_* are the store and product masters.'} />
            {layout === 'WINDOWS' && <>
            <PickList title="Windows" groups={{ '': meta?.windows || [] }} value={wins} onChange={setWins}
              height="max-h-56" labelOf={(o) => `${o} — ${meta?.windowNotes?.[o] || ''}`}
              note="On the PO date, anchored on the To date. RANGE uses the From too." />
            <PickList title="Window measures" groups={{ '': meta?.measures || [] }} value={meas}
              onChange={setMeas} height="max-h-56" labelOf={(o) => meta?.measureLabels?.[o] || o}
              note="PO measures: the lines RAISED in the window (PO date). GRC measures: the receipts POSTED in it (GRC date), net of reversals. POS / GRC-DOCS = distinct documents." />
            <PickList title="Open book" groups={{ '': meta?.openMeasures || [] }} value={openMeas}
              onChange={setOpenMeas} height="max-h-56" labelOf={(o) => meta?.openLabels?.[o] || o}
              note="Still pending, raised by the To date, any PO date. Overdue = delivery date before the To date." />
            </>}
            {isMonths && (
              <div className="lg:col-span-3 text-[11px] text-gray-600 dark:text-gray-300 rounded-lg bg-gray-50 dark:bg-gray-900 p-3 space-y-1">
                <p><b>Delivery months.</b> Each band is a <b>delivery</b> month (EKET-EINDT): CM is the To date's month, then CM+1 … CM+11.</p>
                <p><b>TD / MTD-PO-RAISED</b>: lines raised (PO date, EKKO-BEDAT) on the To date / from the 1st of its month, delivering in that month. <b>DEL-PEND-PO</b>: still pending (MENGE − WEMNG, as at the load). <b>TOTAL-PO-RAISED</b>: every line raised by the To date, any PO date, delivering in that month.</p>
                <p><b>GRC</b>: receipts posted (EKBE-BUDAT) on the To date / this month, net of reversals — current month only. Lines due before the current month are in no band; the Windows layout's open book shows them as overdue.</p>
                <p><b>Plan</b> (pick a level): <b>INT-PR-Q</b> = approved Purchase Plan (Monthly) LIVE, <b>AUTO-PR-Q</b> = Auto PR, newest DONE run — the month's gross buy, company-wide, in units, at the start of each band. <b>CM-OTB-Q</b> = INT-PR − DEL-PEND − MAX(GRC-MTD, 0); <b>CM-AUTO-OTB-Q</b> = AUTO-PR − DEL-PEND − MAX(AUTO-GRC-Q, 0); <b>CM+k-OTB-Q</b> = MIN(previous OTB, 0) + plan − DEL-PEND — only an excess carries forward. Negative = ordered past the plan. Pending and GRC inside OTB are taken at the plan key (MAJ CAT, or MAJ CAT × the level), company-wide. <b>AUTO-GRC-Q / -V, OTB-MAP, OTB-VAL, OPT-CNT, AUTO-OTB-VAL, AUTO-OPT-CNT, DC-SHORT-QTY / -VAL, DC-SH-OPT-CNT</b> are 0 placeholders for now. <b>Months · vertical</b> shows the same numbers a row per group × delivery month. Plan repeats on every row of its key — the TOTAL row sums the distinct keys. Gen-Art × Colour (Auto PR only) carries the whole category's budget on each key.</p>
              </div>
            )}
          </div>
        )}

        {showFilters && filtersUi}

        {showFilters && condsUi}

        {err && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" /><span>{err}</span>
          </p>
        )}
      </div>

      {/* Load from proc retired 2026-11-05: the source views are refreshed by Snowflake tasks. */}

      {gridUi}
      </div>
    </div>
  );
}
