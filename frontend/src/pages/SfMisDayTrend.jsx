import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, RefreshCw, Download, CalendarRange, Search, ArrowUp, ArrowDown, X,
         AlertTriangle, FileSpreadsheet, Filter, Plus, Lock } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfDayTrendParams, getSfDayTrendResult, getSfDayTrendValues,
         exportSfDayTrend } from '../services/api';
import { PickList, V2rPlantPicker } from './SfMisReports';
import { expandSpace, SPACE_NOTE, spaceGroups, isSpace, SP_ALL, SP_ROW } from '../lib/daySpace';
import { pageCan, pageDenyTitle } from '../services/permGate';
import MisConditions from '../components/MisConditions';
import { dimCondsOnly, condsToDef, condLabel } from '../lib/misConds';
import { dayTrendMeasConds } from '../lib/dayTrendConds';
import { ReportToolbar, RowsByChips, fullCls, fmtUnit, isValueCol } from '../components/ReportToolbar';
import TreeGrid, { arrayTreeLevel } from '../components/TreeGrid';

/* Snowflake MIS — DAY WISE SALE & STOCK TREND.

   The LAST-30-DAYS SALE-STOCK-TREND workbook, served from the day-wise facts: one row per grain
   tuple, and one block of columns per DAY —

       ST_CD │ VAR_ART ││ 0001-STK-Q 0001-STK-V 0006-STK-Q 0006-STK-V SALE-Q SALE-V GM-V │ …

   newest day first, so a sheet taken here lines up with the workbook column for column. That is
   the DEFAULT; the grain, the stock tags and the measures are all picked, exactly as they are in
   the MIS report builder — the panels below are literally its PickList, imported, so the two pages
   cannot drift about how a pick behaves (drag to sweep, shift-click a range, search, All / Clear).

   WHAT DOES NOT MOVE IS THE SECOND AXIS. A report in the builder is dimensions × sale WINDOWS,
   which are overlapping lookbacks on one date. Here it is dimensions × DAYS, side by side, and the
   columns therefore add up across the sheet.

   WHY BLANK STOCK IS NOT ZERO STOCK. Each day column is what that day actually REPORTED — there is
   no carry-forward, unlike the Variant Article grid, which shows one date and would otherwise read
   empty for a store that did not report. Thirty columns side by side is the opposite case: a
   carried-forward figure draws a flat line that looks like stock and is really a missing file. The
   coverage strip says how many stores reported each day, so a thin column is visible before anyone
   reads a number off it. */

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

// '2026-09-16' → '16-Sep-26', the spelling the workbook's date band uses. Built from the parts
// rather than toLocaleDateString, which follows the browser's locale and would print the month in
// another language on the same data.
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A Month-mode period is 'YYYY-MM' and prints as 'Oct-26'.
const fmtDay = (d) => {
  const [y, m, dd] = String(d).split('-');
  if (dd === undefined) return `${MON[Number(m) - 1]}-${String(y).slice(2)}`;
  return `${dd}-${MON[Number(m) - 1]}-${String(y).slice(2)}`;
};
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => iso(new Date(Date.parse(d) + n * 864e5));
// 'YYYY-MM' arithmetic for Month mode, in whole months.
const addMonths = (ym, n) => {
  const [y, m] = String(ym).split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
const monthEnd = (ym) => {
  const [y, m] = String(ym).split('-').map(Number);
  return iso(new Date(Date.UTC(y, m, 0)));
};
const monthsBetween = (a, b) => {
  const [ya, ma] = String(a).split('-').map(Number);
  const [yb, mb] = String(b).split('-').map(Number);
  return (yb * 12 + mb) - (ya * 12 + ma);
};

/* One dimension's VALUE filter. The values are fetched per dimension and NARROWED BY THE OTHER
   FILTERS already set — pick a division and this asks for that division's categories (373) rather
   than all 2,901 — which is what makes the panels usable in sequence. Its own filter is excluded
   from that narrowing, so widening a choice already made does not need clearing it first. */
export function FilterPanel({ dim, range, filters, value, onChange, onRemove }) {
  const [opts, setOpts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [q, setQ] = useState('');
  const abort = useRef(null);

  useEffect(() => {
    if (!range.from || !range.to) return undefined;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    getSfDayTrendValues({ dim, period: range.period || 'day', from_date: range.from, to_date: range.to, filters }, ac.signal)
      .then(({ data }) => { if (abort.current === ac) { setOpts(data.values || []); setTruncated(!!data.truncated); } })
      .catch(e => { if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message); })
      .finally(() => { if (abort.current === ac) setBusy(false); });
    return () => ac.abort();
    // `filters` is stringified by the caller into a stable key, so this re-runs when another
    // panel's picks change and not on every render.
  }, [dim, range.period, range.from, range.to, filters]);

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

/* `report` = a saved Day Wise Trend Report (SfDayTrendReports.jsx), opened. Its grain, stock
   tags, sale measures, V2R plants, stock-total mode and store-only switch are LOCKED to the
   definition, its saved filters always apply (shown as locked chips), and the window opens on its
   last N loaded days. Dates, extra filters, search, sort and paging stay live. */
export default function SfMisDayTrend({ report = null }) {
  const rdef = report?.definition || null;
  const [meta, setMeta] = useState(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  /* OUTPUT BY - DAY (the page as it always was) or MONTH, the reader's choice. Month mode has its
     own From / To month ('YYYY-MM'), one block of columns per calendar month: sale is the month's
     total, stock the month's daily readings added up, the running month month-to-date. */
  const [period, setPeriod] = useState('day');
  /* LAYOUT - 'trend' (the page as it was) or 'mrst': the MRST_MAJ_GEN_ART-CLR-PSF workbook's own
     columns at store x variant article (sf_day_trend_mrst.py) - TD / 7-DAYS / 30-DAYS / MTD
     summary, then one block per day oldest first. Day range only; grain and measures are fixed. */
  const [layout, setLayout] = useState('trend');
  const [fromM, setFromM] = useState('');
  const [toM, setToM] = useState('');
  const [dims, setDims] = useState([]);
  const [tags, setTags] = useState([]);
  const [meas, setMeas] = useState([]);
  // Which V2R plants count toward the V2R_* stock columns. Empty = every plant, as before this
  // existed; the picker's own "DCs" button fills the trading DCs. See DC_ONLY_PRED / v2r_plant_pred
  // in sf_var_combined - it narrows the COLUMNS, never the rows.
  const [v2rPlants, setV2rPlants] = useState([]);
  /* "ET stock: stores only" - the same switch the MIS report builder carries, and the same
     meaning: the ET LGORT tags (0001 ... PSA1) count plants typed STORE and nothing else, so a
     sheet whose ROWS span the estate can still have shop-floor stock that means the shop floor.
     Columns only - no row is dropped - and the LQUA / PRD / PTL / HUBPRD families are untouched,
     because that stock lives at DCs and hubs by nature. */
  const [storeOnly, setStoreOnly] = useState(false);
  /* THE COMBINED STOCK COLUMN. Pick 0001 and 0006 and TOTAL-STK-Q / -V is the two added up, per
     day - the one number most readers of this sheet want. 'add' keeps the per-tag columns beside
     it, 'only' drops them, 'off' is the sheet without a total at all. It appears only when more
     than one tag is picked; one tag IS its own total. */
  const [stockTotal, setStockTotal] = useState('add');
  // The SPACE band's AVG-FIXTURE (AVG-DENSITY comes off the CO density master), default 22.
  const [avgFix, setAvgFix] = useState(null);
  const [filterDims, setFilterDims] = useState([]);       // which dimensions have a panel
  const [filters, setFilters] = useState({});             // {DIM: [values]}
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');
  /* CONDITIONS - the MIS Reports panel, run-time. Edited as rows, sent only on Apply (the grid
     re-runs on every change, and a half-typed "contains" must not fire a query per keystroke). */
  const [condRows, setCondRows] = useState([]);
  const [condApplied, setCondApplied] = useState([]);
  const [showAddFilter, setShowAddFilter] = useState(false);
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);
  const addRef = useRef(null);
  // The shared report toolbar (components/ReportToolbar.jsx): filters panel, value unit, hidden
  // columns and full screen are this visit's view only - never written into a saved report.
  // A saved report with its own filters / conditions opens with the panel shown, so its locked
  // chips are not hidden behind a button.
  const [showFilters, setShowFilters] = useState(() => !!(rdef && (Object.keys(rdef.filters || {}).length
    || (rdef.dim_filters || []).length || (rdef.col_filters || []).length)));
  const [unit, setUnit] = useState('R');
  const [hiddenCols, setHiddenCols] = useState([]);   // measure names: '0001-STK-Q', 'SALE-V', 'SALE-V TD' ...
  const [full, setFull] = useState(false);
  const gridRef = useRef(null);
  const [mode, setMode] = useState('detail');   // Tree / Detail (the toolbar's switch)

  useEffect(() => {
    getSfDayTrendParams()
      .then(({ data }) => {
        setMeta(data);
        // Month mode's defaults: the latest loaded day's month and the months before it.
        const latestM = String(data.latest || iso(new Date())).slice(0, 7);
        const nM = rdef?.period === 'month'
          ? Math.max(1, Math.min(Number(rdef.months) || data.defaultMonths || 3, (data.maxMonths || 18) + 1))
          : (data.defaultMonths || 3);
        setToM(t => t || latestM);
        setFromM(f => f || addMonths(latestM, -(nM - 1)));
        if (rdef) {
          setPeriod(rdef.period === 'month' ? 'month' : 'day');
          // The report's window: its last N days, ending on the latest loaded stock day.
          const n = Math.max(1, Math.min(Number(rdef.days) || data.defaultDays || 30, (data.maxDays || 31) - 1));
          setTo(t => t || data.latest || '');
          setFrom(f => f || (data.latest ? addDays(data.latest, -n) : ''));   // last N days = To - N, as Excel subtracts (user ask 2026-10-29)
          setDims(rdef.group_by || []);
          setTags(rdef.stock_tags || []);
          setMeas(expandSpace(rdef.measures));
          setV2rPlants(rdef.v2r_plants || []);
          setStoreOnly(!!rdef.store_only);
          setStockTotal(rdef.stock_total || 'add');
          setAvgFix(rdef.avg_fixture ?? null);
          return;
        }
        setFrom(f => f || data.defaultFrom || '');
        setTo(t => t || data.defaultTo || '');
        setDims(d => (d.length ? d : data.defaultDims || []));
        setTags(t => (t.length ? t : data.defaultStockTags || []));
        setMeas(m => (m.length ? m : data.defaultMeasures || []));
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, [rdef]);

  useEffect(() => {
    const h = e => { if (addRef.current && !addRef.current.contains(e.target)) setShowAddFilter(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  // A saved report's own filters: always applied, never editable on the opened page.
  const savedFilters = useMemo(() => rdef?.filters || {}, [rdef]);
  const activeFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(filters)) if (v?.length && !savedFilters[k]) f[k] = v;
    return f;
  }, [filters, savedFilters]);
  // What is actually sent: the saved filters AND the run-time ones (disjoint dimensions - a saved
  // dimension is not offered for a run-time panel).
  const effFilters = useMemo(() => ({ ...activeFilters, ...savedFilters }), [activeFilters, savedFilters]);
  // A stable key so the value panels re-fetch when ANOTHER panel's picks change, and not on every
  // render — the object identity alone would fire the effect endlessly.
  const filterKey = useMemo(() => JSON.stringify(activeFilters), [activeFilters]);

  const allDimList = useMemo(() => (meta?.dims || []).flatMap(g => g.cols || []), [meta]);
  // A saved report's conditions always apply; the run-time ones are ANDed after them.
  const dimConds = useMemo(() => [...(rdef?.dim_filters || []), ...dimCondsOnly(condApplied, allDimList)],
    [rdef, condApplied, allDimList]);
  const measConds = useMemo(() => [...(rdef?.col_filters || []),
                                   ...condsToDef(condApplied, allDimList).col_filters],
  [rdef, condApplied, allDimList]);
  const condKey = JSON.stringify([dimConds, measConds]);

  const isMonth = period === 'month';
  const isMrst = layout === 'mrst' && !isMonth;
  // A saved report in the vertical layout: one row per grain x DATE (ml-engine sf_day_trend_vertical.py).
  const isVert = rdef?.layout === 'vertical';
  // The range every request carries: the picked dates, or in Month mode the 1st of the From month
  // to the end of the To month (the engine caps it at today, so the running month is MTD).
  const rng = useMemo(() => (isMonth
    ? { period: 'month', from: fromM ? `${fromM}-01` : '', to: toM ? monthEnd(toM) : '' }
    : { period: 'day', from, to }), [isMonth, fromM, toM, from, to]);
  // A month block carries the plain sale measures only (the PSF / STR / AVG ones are day-window
  // KPIs), so the picker offers those and the request sends only those.
  const monthMeas = useMemo(() => meta?.monthMeasures || ['SALE_Q', 'SALE_V', 'GM_V', 'DISCOUNT_V'], [meta]);
  // The SPACE columns are their own pick list (one pick each), not sale measures. A month block
  // keeps only the per-row ones.
  const sendMeas = useMemo(() => (isMonth ? meas.filter(m => monthMeas.includes(m) || SP_ROW.includes(m)) : meas),
    [isMonth, meas, monthMeas]);
  const spaceMeas = sendMeas.filter(isSpace);
  const spaceOn = spaceMeas.length > 0;
  const minMonth = useMemo(() => addMonths(String(meta?.latest || iso(new Date())).slice(0, 7),
    -(meta?.maxMonths || 18)), [meta]);
  const maxMonth = useMemo(() => iso(new Date()).slice(0, 7), []);

  useEffect(() => { setPage(1); }, [rng, from, to, dims, tags, meas, filterKey, v2rPlants, storeOnly, stockTotal, avgFix, search, condKey, layout]);
  // A sort / condition column of one layout means nothing in the other.
  useEffect(() => { setSort({ col: '', dir: 'asc' }); setCondRows([]); setCondApplied([]); }, [layout]);

  const body = useMemo(() => ({
    period: rng.period, from_date: rng.from, to_date: rng.to,
    layout: isVert ? 'vertical' : isMrst ? 'mrst' : null,
    group_by: dims.length ? dims : null,
    stock_tags: tags.length ? tags : null,
    measures: sendMeas.length ? sendMeas : null,
    filters: Object.keys(effFilters).length ? effFilters : null,
    v2r_plants: v2rPlants.length ? v2rPlants : null,
    // A plain boolean, never null: store_only is `bool = False` on the engine, so an unticked
    // box sent as null failed the whole request with 422 "Input should be a valid boolean".
    store_only: !!storeOnly,
    stock_total: stockTotal,
    avg_fixture: spaceOn && avgFix !== '' ? avgFix : null,
    search: search || null,
    dim_conds: dimConds.length ? dimConds : null,
    meas_conds: measConds.length ? measConds : null,
  }), [rng, isVert, isMrst, dims, tags, sendMeas, effFilters, v2rPlants, storeOnly, stockTotal, avgFix, spaceOn, search, dimConds, measConds]);

  const load = useCallback(async () => {
    if (mode === 'tree') return;   // the tree fetches its own levels
    if (!rng.from || !rng.to || (!isMrst && !dims.length)) { setRes(null); return; }
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true); setErr('');
    try {
      const { data } = await getSfDayTrendResult(
        { ...body, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir },
        ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') {
        // The server's refusals here are the useful ones — they name the grain, the row count and
        // what to narrow — so they are shown ON the page rather than only in a toast that fades.
        const msg = e.response?.data?.detail || e.message;
        setErr(String(msg)); setRes(null);
      }
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [body, rng, isMrst, dims, page, sort, mode]);
  useEffect(() => { load(); }, [load]);

  /* Tree: one level = this engine's own result grouped down to that level, filtered to the opened row's
     ancestors (shared TreeGrid, as MIS Reports). */
  const treeFetch = async (depth, anc) => {
    const gb = dims.slice(0, depth + 1);
    const f = { ...(body.filters || {}) };
    Object.entries(anc).forEach(([k, v]) => { f[k] = [v]; });
    const { data } = await getSfDayTrendResult({ ...body, group_by: gb, filters: Object.keys(f).length ? f : null,
      page: 1, limit: 2000, sort_col: null, sort_dir: 'asc' });
    return arrayTreeLevel(data, gb, { keep: c => shown(c) });
  };

  const doExport = async (fmt) => {
    setExporting(true);
    const t = toast.loading(fmt === 'csv' ? 'Building CSV…' : 'Building Excel…');
    try {
      const { data } = await exportSfDayTrend(body, fmt);
      save(data, `${report ? report.slug.toUpperCase().replace(/-/g, '_') : isMrst ? 'MRST_ST_ART_PSF' : isMonth ? 'MONTH_WISE_SALE_STOCK_TREND' : 'DAY_WISE_SALE_STOCK_TREND'}_${isMonth ? fromM : from}_to_${isMonth ? toM : to}.${fmt}`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).detail || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const dayCols = res?.dayCols || meta?.dayCols || [];
  // The distinct families behind the picked tags, straight from the engine - see tag_family in
  // sf_var_combined. One family means the total is a real addition.
  const mixedFamilies = useMemo(
    () => [...new Set(Object.values(res?.tagFamilies || {}))], [res]);
  const resCols = res?.columns || [];
  // The combined stock columns, by name: '<day> TOTAL-STK-Q' / '-V'. Named rather than positional
  // because the block's width changes with the mode and the number of tags picked.
  const totalTag = res?.stockTotalCol || 'TOTAL';
  const isTotalCol = (c) => !!c && (c.endsWith(`${totalTag}-STK-Q`) || c.endsWith(`${totalTag}-STK-V`));
  const resDims = res?.dims || dims;
  // The MRST result carries its own header bands (metric over TD / 7-DAYS / 30-DAYS / MTD, then
  // the days oldest first, then PER-AVG-GM-V) and text STR cells ('K' = stock, no sale).
  // The vertical result comes in the same banded shape.
  const mrstRes = res?.layout === 'mrst' || res?.layout === 'vertical' ? res : null;
  const resDays = res?.days || [];
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  const span = useMemo(() => {
    if (isMonth) return fromM && toM ? Math.max(0, monthsBetween(fromM, toM) + 1) : 0;
    if (!from || !to) return 0;
    return Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  }, [isMonth, fromM, toM, from, to]);
  const days = useMemo(() => {
    const out = [];
    for (let i = 0; i < span; i++) out.push(isMonth ? addMonths(toM, -i) : addDays(to, -i));
    return out;
  }, [isMonth, toM, to, span]);
  const stockCover = useMemo(() => {
    const m = {};
    if (isMonth) (meta?.monthCoverage || []).forEach(d => { m[d.month] = d.stores; });
    else (meta?.stockDays || []).forEach(d => { m[d.day] = d.stores; });
    return m;
  }, [meta, isMonth]);
  // Month mode: how many days of stock each month summed - ONE before Apr-2026 (month-end only).
  const monthDays = useMemo(() => Object.fromEntries((meta?.monthCoverage || []).map(d => [d.month, d.days])), [meta]);
  const coverMax = useMemo(
    () => Math.max(1, ...Object.values(stockCover)), [stockCover]);
  const dimGroups = useMemo(() => {
    const g = {};
    (meta?.dims || []).forEach(x => { g[x.label] = x.cols; });
    return g;
  }, [meta]);
  // The run-time "add a condition" picker never offers a dimension the report already filters.
  const addGroups = useMemo(() => Object.fromEntries(Object.entries(dimGroups)
    .map(([g, cs]) => [g, cs.filter(c => !savedFilters[c])]).filter(([, cs]) => cs.length)),
  [dimGroups, savedFilters]);
  const blockWidth = dayCols.length || 7;
  // The window columns (TD / L7D / L30D / MTD), one band per window between the grain and the
  // first day block.
  const summCols = res?.summaryCols || [];
  const summBands = res?.summaryBands || [];
  // A SPACE summary band is named after its measure ('TTL-AREA'), its columns 'TTL-AREA 7-DAYS':
  // the header row shows the window. Every other band's columns show the measure ('SALE-PSF L7D').
  const summHead = (c) => {
    const b = summBands.find(x => x.cols.includes(c));
    return b && c.startsWith(`${b.label} `) ? c.slice(b.label.length + 1) : c.slice(0, c.lastIndexOf(' '));
  };
  // Hidden columns are picked by MEASURE, not per day: hiding SALE-V hides it in every day block.
  // A day column is '<day> <measure>'; a summary column is hidden by its own full name.
  const daySet = useMemo(() => new Set(resDays), [resDays]);
  const measOf = (c) => {
    const i = String(c).indexOf(' ');
    return i > 0 && daySet.has(c.slice(0, i)) ? c.slice(i + 1) : c;
  };
  const shown = (c) => !hiddenCols.includes(measOf(c));
  const valFmt = (c, v) => (typeof v === 'string' && v.trim() !== '' && Number.isNaN(Number(v)) ? v
    : isValueCol(measOf(c)) ? fmtUnit(v, unit) : nFmt(v));
  const shownDayCols = dayCols.filter(c => !hiddenCols.includes(c));
  const toolbarCols = useMemo(() => [...summCols, ...dayCols].map(c => ({ id: c, label: c })), [summCols, dayCols]);

  return (
    <div className="p-6 space-y-4">
      {report ? (
        <div>
          <Link to="/sf-mis-day-trend-reports" className="text-sm text-gray-500 hover:text-sky-600">← Day Wise Trend Reports</Link>
          <h1 className="mt-1 flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
            <CalendarRange className="text-cyan-500" size={26} />
            {report.name}
          </h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
            {report.description || 'A saved Day Wise Trend report.'}{' '}
            <span className="text-gray-400">Grain, stock tags and measures are fixed by the report
            (Edit it on the reports page); dates, extra filters and search are yours.</span>
          </p>
        </div>
      ) : (
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <CalendarRange className="text-cyan-500" size={26} />
          Snowflake MIS — Day Wise Sale &amp; Stock Trend
        </h1>
        {isMrst ? (
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          <span className="font-semibold">MRST PSF</span> — the <span className="font-mono text-[12px]">MRST_MAJ_GEN_ART-CLR-PSF</span> workbook,
          column for column, one row per <span className="font-semibold">store × variant article</span>, as of
          the <span className="font-semibold">To date</span>. Store / product info, then every KPI for TD, 7-DAYS,
          30-DAYS and MTD, then one block per day (oldest first). Stock = the picked tags added up (0001 + 0006 by
          default); AREA = (SALE-Q + STK-Q) × PER PC-AREA, PER PC-AREA = the store's AVG AREA PER FIX ÷ the
          MAJ_CAT's DENSITY 7FT. Summary Q in thousands, V in lakhs, as the workbook. STR shows K when there is
          stock but no sale.
        </p>
        ) : isMonth ? (
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          <span className="font-semibold">Month</span> output: one block of columns per calendar
          month, newest first. Sale is the month's total; stock is <span className="font-semibold">the
          month's daily readings added up</span> (a 30-day month = 30 readings summed), the running
          month to date. Before Apr-2026 SAP kept only the month-end reading, so those months hold
          one day — the coverage strip says how many days each month summed.
        </p>
        ) : (
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          One row per <span className="font-semibold">grain</span> you pick, and one block of
          columns per <span className="font-semibold">day</span> — stock tags first, then that
          day's sale. Newest day first, so the default (store × variant, 0001 and 0006 stock, sale
          and GM) lines up with <span className="font-mono text-[12px]">LAST-30-DAYS SALE-STOCK-TREND</span> column
          for column. Stock is <span className="font-semibold">what that day reported</span>: blank
          means no file from that store that day, not that it held nothing.
        </p>
        )}
      </div>
      )}

      <div className={`space-y-4 ${fullCls(full)}`}>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.dayTrend.${report?.slug || 'page'}`,
            builtin: meta ? [
              { name: 'Day wise (default)', period: 'day', layout: 'trend', dims: rdef ? (rdef.group_by || []) : (meta.defaultDims || []), hiddenCols: [], unit: 'R' },
              { name: 'Month wise', period: 'month', layout: 'trend', dims: rdef ? (rdef.group_by || []) : (meta.defaultDims || []), hiddenCols: [], unit: 'R' },
            ] : [],
            snapshot: () => ({ period, layout, dims, tags, meas, filters, filterDims, conds: condApplied, hiddenCols, unit }),
            onApply: (p) => {
              // A saved report's grain, tags, measures and period are locked to its definition.
              if (!report) {
                if (p.dims?.length) setDims(p.dims);
                if (p.tags?.length) setTags(p.tags);
                if (p.meas?.length) setMeas(p.meas);
                if (p.period) setPeriod(p.period);
              }
              if (p.layout) setLayout(p.layout);
              if (p.filters) { setFilters(p.filters); setFilterDims(p.filterDims || Object.keys(p.filters)); }
              if (p.conds) { setCondRows(p.conds); setCondApplied(p.conds); }
              setHiddenCols(p.hiddenCols || []); setUnit(p.unit || 'R');
            },
          }}
          mode={mode} onMode={setMode} treeAvailable={!isMrst && !isVert && dims.length > 0}
          jumpRef={gridRef}
          filterCount={Object.keys(activeFilters).length + condApplied.length}
          filtersOpen={showFilters} onFilters={() => setShowFilters(v => !v)}
          onClearFilters={() => { setFilters({}); setFilterDims([]); setCondRows([]); setCondApplied([]); }}
          unit={unit} onUnit={setUnit}
          columns={mrstRes ? undefined : toolbarCols}
          hiddenCols={hiddenCols} onHiddenCols={setHiddenCols}
          onExcel={pageCan('export') ? () => (res ? doExport('xlsx') : toast('Nothing to export yet')) : undefined}
          exporting={exporting}
          excelTitle={isVert ? 'The whole selection, one row per date.' : "The whole selection, in the workbook's own layout: each date merged above its block, measure names below."}
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={!!report || isMrst ? undefined : { levels: Object.values(dimGroups).flat().map(c => ({ key: c, label: c })), value: dims, onChange: setDims, label: 'Drill path', grain: meta?.defaultDims, filters, onFilters: (nf) => { setFilters(nf); setFilterDims(fd => [...new Set([...fd, ...Object.keys(nf)])]); }, loadValues: (k, sc) => getSfDayTrendValues({ dim: k, period: rng.period || 'day', from_date: rng.from, to_date: rng.to, filters: sc }).then(r => r.data.values || []) }}
        />
        {(!!report || isMrst) && (
          <div className="border-t border-gray-100 dark:border-gray-700 pt-2">
            <RowsByChips levels={Object.values(dimGroups).flat().map(c => ({ key: c, label: c }))}
            value={dims} onChange={setDims} disabled={!!report || isMrst}
            right={report ? 'Fixed by the report' : isMonth ? 'Month wise' : 'Day wise'} />
          </div>
        )}
      </div>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">Output by</span>
            {report ? (
              <span className="inline-flex items-center gap-1 text-xs px-2.5 py-2 rounded-lg border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300">
                <Lock size={10} className="text-gray-400" /> {isMonth ? 'Month' : isVert ? 'Day · one row per date' : 'Day'}
              </span>
            ) : (
              <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs font-semibold">
                {/* MRST PSF ('mrst') removed from the switch on user request 2026-11-16; the layout's
                    code stays below and in sf_day_trend_mrst.py, unreachable from the page. */}
                {[['month', 'Month'], ['day', 'Day']].map(([g, l]) => {
                  const on = g === 'mrst' ? isMrst : g === 'day' ? (period === 'day' && !isMrst) : isMonth;
                  return (
                    <button key={g} onClick={() => { setPeriod(g === 'month' ? 'month' : 'day'); setLayout(g === 'mrst' ? 'mrst' : 'trend'); }}
                      title={g === 'mrst' ? 'The MRST_MAJ_GEN_ART-CLR-PSF workbook layout: store × variant article, TD / 7-DAYS / 30-DAYS / MTD summary, then one block per day' : undefined}
                      className={`px-3 py-2 ${on ? 'bg-cyan-600 text-white' : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{l}</button>
                  );
                })}
              </div>
            )}
          </div>
          {isMonth ? (<>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">From month</span>
            <input type="month" value={fromM} min={minMonth} max={toM || maxMonth} onChange={e => setFromM(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">To month</span>
            <input type="month" value={toM} min={fromM || minMonth} max={maxMonth} onChange={e => setToM(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          <button onClick={() => { const n = rdef?.period === 'month' ? (rdef.months || 3) : (meta?.defaultMonths || 3); setToM(maxMonth); setFromM(addMonths(maxMonth, -(n - 1))); }}
            className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
            Last {rdef?.period === 'month' ? (rdef.months || 3) : (meta?.defaultMonths || 3)} months
          </button>
          <button onClick={() => { setToM(maxMonth); setFromM(minMonth); }}
            className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
            All {(meta?.maxMonths || 18) + 1} months
          </button>
          </>) : (<>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">From date</span>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">To date</span>
            <input type="date" value={to} onChange={e => setTo(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
          </label>
          <button onClick={() => { if (meta?.latest) { setTo(meta.latest); setFrom(addDays(meta.latest, -Math.min(rdef?.days || meta.defaultDays, (meta.maxDays || 31) - 1))); } }}
            className="text-xs px-2.5 py-2 rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700">
            Last {rdef?.days || meta?.defaultDays || 30} days
          </button>
          </>)}

          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder="article no. or description…"
              className="text-xs py-2 w-52 bg-transparent focus:outline-none" />
            {searchLive && (
              <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>
            )}
          </div>

          <span className="text-xs text-gray-500">
            {span > 0 && <>{span} {isMonth ? 'month' : 'day'}{span === 1 ? '' : 's'} · {mrstRes ? mrstRes.columns.length : resDims.length + summCols.length + span * blockWidth} columns</>}
            {res ? <> · <span className="font-semibold">{nFmt(res.total)}</span> rows</> : ''}
          </span>

          <div className="ml-auto flex items-center gap-2">
            <button onClick={load} disabled={busy || (!isMrst && !dims.length)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
              {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
            </button>
            <button onClick={() => doExport('xlsx')} disabled={exporting || !res || !pageCan('export')}
              title={!pageCan('export') ? pageDenyTitle('export') : isVert ? 'The whole selection, one row per date.' : "The whole selection, in the workbook's own layout: each date merged above its block, measure names below."}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />} Excel
            </button>
            <button title={!pageCan('export') ? pageDenyTitle('export') : undefined} onClick={() => doExport('csv')} disabled={exporting || !res || !pageCan('export')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
              <Download size={13} /> CSV
            </button>
          </div>
        </div>

        {/* THE SAME PANELS THE REPORT BUILDER USES — its PickList, imported, so a pick behaves
            identically on both pages (drag to sweep, shift-click a range, search, All / Clear). */}
        {report ? (
          <div className="grid gap-2 sm:grid-cols-3 text-xs">
            {[['Group by', dims], ['Stock tags', tags],
              ['Sale measures', meas.map(m => meta?.measureLabels?.[m] || m)]].map(([t, v]) => (
              <div key={t} className="rounded-lg border border-gray-200 dark:border-gray-700 px-2.5 py-2">
                <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                  <Lock size={10} /> {t}
                </div>
                <div className="mt-1 text-gray-700 dark:text-gray-200">{v.length ? v.join(' × ') : '—'}</div>
              </div>
            ))}
          </div>
        ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {isMrst ? (
            <div className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2 text-xs">
              <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                <Lock size={10} /> Grain · fixed by the layout
              </div>
              <div className="mt-1 font-semibold text-gray-700 dark:text-gray-200">ST_CD × VAR_ART</div>
              <div className="mt-1 text-gray-500">
                Carried: ST_NM, SEG, DIV, SUB_DIV, MAJ_CAT, MC_CODE, SSN, GEN_ART_NUMBER, GEN_ART_DESC, MRP,
                NEW_COLOR_CODE, SIZE_1, ST_OP_DT, WORKING_DAYS, AVG_FIXTURE, AVG_DENSITY, PER_PC_AREA.
                Not carried: L-STAT, IROD DENST (no master holds them). Needs at least one filter.
              </div>
            </div>
          ) : (
          <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims}
            height="max-h-56"
            note="The grain of a row. Fact dimensions are stamped on both facts and cost nothing; store and product ones join their master 1:1." />
          )}
          <PickList title="Stock tags" groups={{ '': meta?.stockTags || [] }} value={tags}
            onChange={setTags} height="max-h-56"
            note="Two columns per tag, Q and V, inside every day's block. The same catalogue the Variant Article grid offers — composites, rule tags and the MSA / GRT picks included." />
          {!isMrst && <PickList title="Sale measures" groups={{ '': (isMonth ? monthMeas : (meta?.measures || [])).filter(m => !isSpace(m)) }}
            value={sendMeas.filter(m => !isSpace(m))}
            onChange={v => setMeas(m => [...(isMonth ? m.filter(x => !monthMeas.includes(x) && !isSpace(x)) : []), ...v, ...m.filter(isSpace)])}
            height="max-h-56"
            labelOf={(o) => meta?.measureLabels?.[o] || o}
            note={isMonth ? "The month's own sale, summed over its days (the running month to date). The PSF / STR / AVG measures are day-window KPIs and are offered in Day mode only." : "The day's own sale, never a window — so these columns add up across the sheet. SALE-PSF / GP-PSF / STK-PSF sit in each day's block: sale, GM or stock value per sq ft of area (the picked tags' qty × the space plan's PPA; blank where the store × MAJ_CAT has no plan). STR, per day: stock value ÷ cost of sale (SALE-V − GM-V). Each of these also gets TD / L7D / L30D / MTD columns ending on the To date (the average of its daily values above 0, as the trend procedure does). AVG-* are those four windows only: sale and GM per day of the window, stock and AVG-AREA per day they were above 0. GND-* / FLR-* are current snapshots in one GND band (not per day): the latest gondola entry per store × category, and the fixtures / area of each division's space-plan floors (each store × floor once). FINAL-AREA (L30D) is AVG-AREA capped to the floor: MIN(Σ AVG-AREA of the whole store + FLR, floor area) × row AVG-AREA ÷ that Σ — picking it adds AVG-AREA; it needs one store and one FLR per row."} />}
          {!isMrst && <PickList title="Space columns" groups={spaceGroups(isMonth)} value={spaceMeas}
            onChange={v => setMeas(m => [...m.filter(x => !isSpace(x)), ...SP_ALL.filter(k => v.includes(k))])}
            height="max-h-56" labelOf={(o) => meta?.measureLabels?.[o] || o} note={SPACE_NOTE} />}
        </div>
        )}

        {/* WHICH V2R PLANTS COUNT — the same control the report builder carries, imported rather
            than copied. V2R is a warehouse NUMBER: 4 DCs and 23 hubs, and the hubs hold two thirds
            of the stock, so a V2R_* column means "the DC stock" only once this is set. It narrows
            the COLUMNS; every row, every other tag and all the sale are untouched. */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">
            V2R plants
          </span>
          {report ? (
            <span className="text-xs text-gray-600 dark:text-gray-300 inline-flex items-center gap-1">
              <Lock size={10} className="text-gray-400" />
              {v2rPlants.length ? v2rPlants.join(', ') : 'all plants'}
              {tags.length > 1 && <> · stock columns: {{ add: 'each tag + TOTAL', only: 'TOTAL only', off: 'each tag, no total' }[stockTotal]}</>}
              {storeOnly && <> · ET stock: stores only</>}
            </span>
          ) : (<>
          <V2rPlantPicker plants={meta?.v2rPlants || []} value={v2rPlants} onChange={setV2rPlants} />
          {tags.length > 1 && !isMrst && (
            <label className="flex items-center gap-1.5 text-xs">
              <span className="text-gray-500">Stock columns</span>
              <select value={stockTotal} onChange={e => setStockTotal(e.target.value)}
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                <option value="add">each tag + their TOTAL</option>
                <option value="only">TOTAL only</option>
                <option value="off">each tag, no total</option>
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 text-xs cursor-pointer"
            title={[
              'ET stock tags (0001 … PSA1, 48 of them) count plants whose ST_TYP is STORE and '
                + 'nothing else.',
              'Rows are NOT removed — the DCs, hubs and offices keep their rows, their sale '
                + 'and every other column.',
              'The LQUA (LQ_*, LQL_*, LQB_*, SDC_*, V2R_*), PRD, PTL and HUBPRD tags are NOT '
                + 'affected: that stock lives at DCs and hubs by nature, so restricting it to '
                + 'STORE would blank it rather than move it.',
            ].join('\n\n')}>
            <input type="checkbox" checked={storeOnly} onChange={e => setStoreOnly(e.target.checked)} />
            <span>ET stock: stores only{' '}
              <span className="text-gray-400">(columns only — no rows are dropped)</span>
            </span>
          </label>
          {/* SPACE - the AVG FIXTURE number, when any SPACE column is picked (list above). */}
          {!isMrst && spaceOn && (
            <label className="flex items-center gap-2 text-xs" title={SPACE_NOTE}>
              <span>AVG FIXTURE</span>
              <input type="number" min="0" step="any" value={avgFix ?? (meta?.defaultAvgFixture ?? 22)}
                onChange={e => setAvgFix(e.target.value === '' ? '' : Number(e.target.value))}
                className="w-16 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-0.5 bg-white dark:bg-gray-800" />
              {dims.includes('ST_CD') && <span className="text-gray-400">store-wise from store master; this number where it is 0</span>}
            </label>
          )}
          </>)}
          {!!v2rPlants.length && (
            <span className="text-[11px] text-gray-400">
              applies to the V2R_* stock columns only — no rows are dropped
            </span>
          )}
        </div>

        {/* THE TOTAL IS AN ADDITION, SO THE PICK HAS TO BE ADDABLE. The day-wise fact carries the
            same stock several times over, regrouped - the ET locations, LQUA by type, the same
            LQUA by location, and again by warehouse x type - so two tags from ONE family are
            disjoint and add up, while two from DIFFERENT families count the same garment twice.
            The engine reports each picked tag's family and this says so rather than letting a
            double-counted total print looking authoritative. */}
        {stockTotal !== 'off' && mixedFamilies.length > 1 && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>
              The picked tags come from <span className="font-semibold">{mixedFamilies.length} different
              families</span> ({mixedFamilies.join(', ')}). Those regroup the same stock, so
              TOTAL counts some of it twice — tags from one family (0001 + 0006, say) are the
              ones that add up.
            </span>
          </p>
        )}

        {/* FILTERS — a value condition per dimension, ANDed across dimensions and ORed within one,
            the same contract the builder's dimension filters carry. Opened from the toolbar's Filters. */}
        {showFilters && (<>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 inline-flex items-center gap-1">
            <Filter size={12} /> Filters
          </span>
          <div className="relative" ref={addRef}>
            <button onClick={() => setShowAddFilter(v => !v)}
              className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-dashed border-gray-400 dark:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700">
              <Plus size={12} /> add a condition
            </button>
            {/* PickList draws no background of its own - inline it sits on the card behind it -
                so a floating copy needs one, or the grid shows straight through the popover. */}
            {showAddFilter && (
              <div className="absolute z-50 left-0 top-full mt-1.5 w-72 bg-white dark:bg-gray-800 rounded-xl shadow-2xl">
                <PickList title="Filter on" groups={addGroups} value={filterDims}
                  onChange={(v) => setFilterDims(v)} height="max-h-64"
                  note="Pick the dimensions to filter on; each gets its own value list below." />
              </div>
            )}
          </div>
          {Object.entries(savedFilters).map(([k, v]) => (
            <span key={`saved-${k}`} title={`Saved with the report: ${v.join(', ')}`}
              className="inline-flex items-center gap-1 rounded-full bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 px-2 py-0.5 text-[11px]">
              <Lock size={9} className="text-gray-400" />
              <b className="font-semibold">{k}</b>
              <span className="text-gray-500">{v.length === 1 ? v[0] : `${v.length} values`}</span>
            </span>
          ))}
          {Object.entries(activeFilters).map(([k, v]) => (
            <span key={k} className="inline-flex items-center gap-1 rounded-full bg-cyan-50 dark:bg-cyan-900/30 border border-cyan-200 dark:border-cyan-800 pl-2 pr-1 py-0.5 text-[11px]">
              <b className="font-semibold">{k}</b>
              <span className="text-gray-500">{v.length === 1 ? v[0] : `${v.length} values`}</span>
              <button onClick={() => setFilters(f => ({ ...f, [k]: [] }))}
                className="rounded-full p-0.5 hover:bg-cyan-200 dark:hover:bg-cyan-800"><X size={10} /></button>
            </span>
          ))}
          {!filterDims.length && !Object.keys(savedFilters).length && (
            <span className="text-[11px] text-gray-400">
              none — an article-deep grain needs at least one, and every grain is capped at {nFmt(meta?.maxRows || 400000)} rows
            </span>
          )}
        </div>

        {filterDims.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {filterDims.map(d => (
              <FilterPanel key={d} dim={d} range={rng} filters={effFilters}
                value={filters[d] || []}
                onChange={(v) => setFilters(f => ({ ...f, [d]: v }))}
                onRemove={() => {
                  setFilterDims(x => x.filter(y => y !== d));
                  setFilters(f => { const n = { ...f }; delete n[d]; return n; });
                }} />
            ))}
          </div>
        )}

        {/* CONDITIONS - any dimension (grouped or not), or one number per row: a sale measure's
            total over the window, or a stock tag's reading on the last day. */}
        {!!(rdef?.dim_filters?.length || rdef?.col_filters?.length) && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-gray-500 inline-flex items-center gap-1"><Lock size={10} /> Report conditions</span>
            {[...(rdef.dim_filters || []), ...(rdef.col_filters || [])].map((c, i) => (
              <span key={i} className="rounded-full bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 px-2 py-0.5">
                <b className="font-semibold">{c.col}</b> {condLabel(c)}
              </span>
            ))}
          </div>
        )}
        <MisConditions
          rows={condRows} onChange={setCondRows}
          groupedDims={isMrst ? (mrstRes?.keyCols || []) : dims}
          offBy={Object.entries(dimGroups).map(([g, cs]) => [g, cs.filter(c => !dims.includes(c))]).filter(([, cs]) => cs.length)}
          measures={isVert ? [] : isMrst ? (mrstRes?.condCols || []) : dayTrendMeasConds(tags, sendMeas)}
          loadValues={(col) => getSfDayTrendValues({ dim: col, period: rng.period, from_date: rng.from, to_date: rng.to, filters: effFilters })
            .then(r => r.data.values || [])}
          valuesKey={`${rng.period}|${rng.from}|${rng.to}|${filterKey}`}
          onApply={() => setCondApplied(condRows)}
          dirty={JSON.stringify(condRows) !== JSON.stringify(condApplied)}
          onClear={() => { setCondRows([]); setCondApplied([]); }}
          note={report ? 'for this view only — ANDed with the report\'s own' : 'applied on every run and export'}
          emptyText="No conditions. A condition may name any dimension (grouped or not), a sale measure's total over the window (SALE-Q greater than 0), or a stock tag on the last day (0001-STK-Q greater than 0)." />
        </>)}

        {err && (
          <p className="flex items-start gap-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-2.5 py-2">
            <AlertTriangle size={13} className="shrink-0 mt-0.5" />
            <span>{err}</span>
          </p>
        )}

        {/* COVERAGE, per day, above the numbers rather than in a footnote. A blank stock column can
            mean the store held nothing or that no file arrived, and only this tells them apart. */}
        {span > 0 && meta && (
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[10px] uppercase tracking-wide text-gray-500 mr-1">Stock coverage</span>
            {days.map(d => {
              const n = stockCover[d] || 0;
              const cls = n === 0 ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                : n < coverMax * 0.9 ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                  : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300';
              return (
                <span key={d} className={`text-[10px] rounded px-1.5 py-0.5 ${cls}`}
                  title={isMonth ? `${fmtDay(d)} — ${monthDays[d] || 0} day(s) of stock summed, ${n} store(s)` : `${fmtDay(d)} — ${n} store(s) reported stock`}>
                  {isMonth ? <>{fmtDay(d)} · {monthDays[d] || 0}d · {n}</> : <>{fmtDay(d).slice(0, 6)} · {n}</>}
                </span>
              );
            })}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
              : res ? `showing ${res.rows.length} of ${nFmt(res.total)}`
                : (dims.length || isMrst) ? '' : 'pick at least one Group by dimension'}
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
          {mrstRes ? (
            <MrstTable res={mrstRes} sort={sort} toggleSort={toggleSort} busy={busy} />
          ) : (
          <table className="min-w-full text-xs border-separate" style={{ borderSpacing: 0 }}>
            {/* TWO HEADER ROWS, the workbook's own: the date spanning its block, the measure names
                beneath. The grain columns span both rows so they read as one. */}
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
                {summBands.filter(b => b.cols.some(shown)).map((b, i) => (
                  <th key={b.label} colSpan={b.cols.filter(shown).length} title={b.span}
                    className={`px-2 py-1 border-b border-r border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${i % 2 ? 'bg-violet-100/70 dark:bg-violet-900/50' : 'bg-violet-50 dark:bg-violet-900/30'}`}>
                    {b.label}
                    {b.span && <span className="ml-1 font-normal text-[10px] text-gray-500">· {b.span}</span>}
                  </th>
                ))}
                {shownDayCols.length > 0 && resDays.map((d, i) => (
                  <th key={d} colSpan={shownDayCols.length}
                    className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${i % 2 ? 'bg-sky-100/70 dark:bg-sky-900/50' : 'bg-sky-50 dark:bg-sky-900/30'}`}>
                    {fmtDay(d)}
                    {stockCover[d] === 0 && (
                      <span className="ml-1 font-normal text-[10px] text-rose-600 dark:text-rose-300">· {isMonth ? 'no stock loaded' : 'no stock file'}</span>
                    )}
                  </th>
                ))}
              </tr>
              <tr>
                {summCols.filter(shown).map(c => (
                  <th key={c} onClick={() => toggleSort(c)}
                    title={c.startsWith('FINAL-AREA')
                      ? 'FINAL AREA = MIN(Σ L30D AVG-AREA of the whole store + FLR floor set, that floor set\'s area) '
                        + '× this row\'s AVG-AREA ÷ that Σ — i.e. AVG-AREA, scaled down by the same factor for every '
                        + 'row on a floor that is over-full, so the floor adds back to its real area. The Σ is the '
                        + 'WHOLE floor (every category on it), whatever the filters. Blank when the row spans several '
                        + 'stores or floor sets, or its division has no space-plan floor; 0 when the floor has no demand.'
                      : c.endsWith(' NOW')
                      ? (c.startsWith('FLR-')
                        ? 'Fixtures / area (sq ft) of the space-plan floors of each store × division on this row — '
                          + 'each store × floor counted once (SLV_SP_STORE_FLOOR). A current snapshot, not per day.'
                        : 'Gondolas from each store × category’s latest entry in RETAIL_HUB.GONDOLA_ACTUALS, '
                          + 'summed over the store × categories on this row. A current snapshot, not per day.')
                      : c.endsWith(' TD') ? 'The To date\'s own value'
                      : c.startsWith('AVG-SALE') || c.startsWith('AVG-GM') ? 'Average per day of the window'
                        : 'Average over the days it was above 0'}
                    className="px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-right font-semibold cursor-pointer whitespace-nowrap bg-violet-50/60 dark:bg-violet-900/20">
                    <span className="inline-flex items-center gap-1">
                      {summHead(c)}{sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
                {resDays.map(d => shownDayCols.map(c => {
                  const full = `${d} ${c}`;
                  return (
                    <th key={full} onClick={() => toggleSort(full)}
                      title={isTotalCol(full)
                        ? `${fmtDay(d)} · the picked stock tags added up`
                        : `${fmtDay(d)} · ${c}`}
                      className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-right font-semibold cursor-pointer whitespace-nowrap ${isTotalCol(full) ? 'bg-amber-50 dark:bg-amber-900/30' : 'bg-gray-50 dark:bg-gray-900'}`}>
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
                    // The combined stock cells are tinted so the total reads as a total and not as
                    // one more storage location - the columns sit inside the day block, not in a
                    // band of their own, because that is where they are read.
                    const isTotal = isTotalCol(resCols[j]);
                    if (j >= resDims.length && !shown(resCols[j])) return null;
                    return (
                      <td key={j}
                        className={`px-2 py-1 whitespace-nowrap ${j < resDims.length ? 'border-r border-gray-200 dark:border-gray-700' : 'text-right tabular-nums'} ${isTotal ? 'bg-amber-50/60 dark:bg-amber-900/20 font-semibold' : ''} ${v === '' || v === null ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                        {j < resDims.length ? (v === '' || v === null ? '—' : v)
                          : (v === '' || v === null ? '·' : valFmt(resCols[j], v))}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={(res?.columns || []).length || 1} className="px-3 py-6 text-center text-gray-400">
                  Nothing sold or held at this grain over these {isMonth ? 'months' : 'days'}.
                </td></tr>
              )}
            </tbody>
          </table>
          )}
          </>)}
        </div>
      </div>
      </div>
    </div>
  );
}

/* THE MRST PSF TABLE - the workbook's two header rows as the engine sends them: each band (a KPI
   over TD / 7-DAYS / 30-DAYS / MTD, a day over its ten measures, PER-AVG-GM-V) spans its columns,
   the head names sit beneath; the store / article columns span both rows. Up to 4 decimals - a
   summary Q is in thousands and a V in lakhs, so one article reads 0.00xx. STR is text ('K'). */
const mFmt = (v) => {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-IN', { maximumFractionDigits: 4 }) : String(v);
};

function MrstTable({ res, sort, toggleSort, busy }) {
  const keys = res.keyCols || [];
  const arrow = (c) => sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />);
  return (
    <table className="min-w-full text-xs border-separate" style={{ borderSpacing: 0 }}>
      <thead className="sticky top-0 z-10">
        <tr>
          {keys.map(c => (
            <th key={c} rowSpan={2} onClick={() => toggleSort(c)}
              className="px-2 py-1 bg-gray-100 dark:bg-gray-900 border-b border-r border-gray-200 dark:border-gray-700 text-left font-semibold cursor-pointer whitespace-nowrap">
              <span className="inline-flex items-center gap-1">{c}{arrow(c)}</span>
            </th>
          ))}
          {res.bands.map((b, i) => (
            <th key={b.label + i} colSpan={b.cols.length}
              className={`px-2 py-1 border-b border-r border-gray-200 dark:border-gray-700 text-center font-semibold whitespace-nowrap ${b.day
                ? (i % 2 ? 'bg-sky-100/70 dark:bg-sky-900/50' : 'bg-sky-50 dark:bg-sky-900/30')
                : (i % 2 ? 'bg-violet-100/70 dark:bg-violet-900/50' : 'bg-violet-50 dark:bg-violet-900/30')}`}>
              {b.label}{b.day === res.asOf && <span className="ml-1 font-normal text-[10px] text-gray-500">· TD</span>}
            </th>
          ))}
        </tr>
        <tr>
          {res.bands.flatMap(b => b.cols.map((c, j) => (
            <th key={c} onClick={() => toggleSort(c)} title={c}
              className={`px-2 py-1 border-b border-gray-200 dark:border-gray-700 text-right font-semibold cursor-pointer whitespace-nowrap ${b.day ? 'bg-gray-50 dark:bg-gray-900' : 'bg-violet-50/60 dark:bg-violet-900/20'}`}>
              <span className="inline-flex items-center gap-1">{b.heads[j]}{arrow(c)}</span>
            </th>
          )))}
        </tr>
      </thead>
      <tbody>
        {res.rows.map((r, i) => (
          <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
            {r.map((v, j) => {
              const blank = v === '' || v === null;
              return (
                <td key={j}
                  className={`px-2 py-1 whitespace-nowrap ${j < keys.length ? 'border-r border-gray-200 dark:border-gray-700' : 'text-right tabular-nums'} ${blank ? 'text-gray-300 dark:text-gray-600' : ''} ${v === 'K' ? 'font-semibold text-amber-600 dark:text-amber-400' : ''}`}>
                  {j < keys.length ? (blank ? '—' : v) : (blank ? '·' : mFmt(v))}
                </td>
              );
            })}
          </tr>
        ))}
        {!busy && !res.rows.length && (
          <tr><td colSpan={res.columns.length || 1} className="px-3 py-6 text-center text-gray-400">
            Nothing sold or held at this grain over these days.
          </td></tr>
        )}
      </tbody>
    </table>
  );
}
