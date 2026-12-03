/* Snowflake MIS — Sale Trend and Stock Trend.
 *
 * ONE component, two exports. The two pages differ only in which fact they read, which measures
 * that fact carries and whether the stock basis picker is shown; everything else — the bucket, the
 * layout, the grouping, the header filters, the export — is identical, and two files would only be
 * two places to fix the next thing.
 *
 * WHAT THIS IS, BESIDE THE REPORT BUILDER
 * ---------------------------------------
 * A saved MIS report answers "what does this grouping look like AS AT a date": nine named windows
 * anchored on the To date. This answers "how did it MOVE across the range": the range chopped into
 * buckets that do not overlap, so the buckets add back up to the range and can be read as a line.
 *
 * PIVOT AND UNPIVOT ARE THE SAME NUMBERS
 * --------------------------------------
 *   Pivot     one row per grouping, a column per (bucket x measure), plus a Total.
 *   Unpivot   one row per (grouping, bucket), a column per measure — the long shape a chart or a
 *             PivotTable wants to be fed.
 *
 * Both come from one server-side aggregate, and the PIVOT IS DONE IN SNOWFLAKE. Pivoting in the
 * browser means pulling rows x buckets of long data first and reshaping it here, which is the
 * shape that put the D-Weekly custom pivot at ~90s before it moved server-side.
 *
 * STOCK DOES NOT SUM ACROSS DAYS, which is why the Stock Trend has a basis picker and the Sale
 * Trend does not. See the sf_mis_trend module docstring for what each basis means.
 */
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Loader2, Download, LineChart, Boxes, Filter, Settings2,
         ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import MisRangeHealth from '../components/MisRangeHealth';
import MisConditions from '../components/MisConditions';
import { PickList } from './SfMisReports';
import ColumnMenu from '../components/ColumnMenu';
import { splitConds, condLabel, dimCondsOnly } from '../lib/misConds';
import { getSfMisTrendCatalogue, runSfMisTrend, sfMisTrendValues,
         exportSfMisTrend } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

const PAGE_SIZE = 200;
const iso = (d) => d.toISOString().slice(0, 10);
// Yesterday in IST. The facts are loaded a day behind, so today is always empty and defaulting to
// it would open every trend on a blank grid.
const IST_YDAY = () => iso(new Date(Date.now() + 5.5 * 3600e3 - 864e5));
const IST_DAYS_AGO = (n) => iso(new Date(Date.now() + 5.5 * 3600e3 - (n + 1) * 864e5));

const MEAS_LABEL = {
  SALE_V: 'Sale V', SALE_Q: 'Sale Q', GM_V: 'GM V', DISCOUNT_V: 'Disc V',
  STOCK_V: 'Stk V', STOCK_Q: 'Stk Q',
};
const BUCKET_LABEL = { day: 'Day', week: 'Week (Mon)', month: 'Month', quarter: 'Quarter', year: 'Year' };
/* The two honest ways to read a stock position over a bucket. Spelled out in the picker rather
   than left to a tooltip, because picking the wrong one is not an error anybody would notice —
   both give a plausible-looking number. */
const BASIS_LABEL = {
  close: 'Period close — last reported day',
  avg: 'Average of reported days',
};

/* A metric column, in either layout.
     pivot   P_<period>__<measure>  and  TOTAL__<measure>
     long    the measure names themselves
   The long case needs the run's own measure list, which is why this takes it. */
const isMetricCol = (c, measures) =>
  (c.startsWith('P_') && c.includes('__')) || c.startsWith('TOTAL__') || measures.includes(c);

function headLabel(c, totalAgg, snapDays) {
  if (c === 'PERIOD') return 'Period';
  if (c.startsWith('TOTAL__')) {
    const m = c.slice(7);
    // A stock trend on the average basis totals by AVERAGING the buckets, so the header must not
    // say "Total" — it is the one word a reader would sum other columns against.
    return `${totalAgg === 'AVG' ? 'Avg' : 'Total'} · ${MEAS_LABEL[m] || m}`;
  }
  if (c.startsWith('P_') && c.includes('__')) {
    const i = c.indexOf('__');
    const p = c.slice(2, i), m = c.slice(i + 2);
    // SAP source: a day read straight off a snapshot is marked; every other day was rebuilt.
    return `${p}${snapDays?.has(p) ? ' ◆' : ''} · ${MEAS_LABEL[m] || m}`;
  }
  return MEAS_LABEL[c] || c;
}

function fmtCell(c, v, measures, scaled) {
  if (v === null || v === undefined || v === '') return '–';
  if (!isMetricCol(c, measures)) return String(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (!scaled) return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  // Quantities in thousands, values in lakhs — the same divisor pair the report grid uses, so a
  // K/L reading carries between the two pages.
  return (n / (/_Q$/.test(c) ? 1000 : 100000)).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

const currentKey = (kind, what) => `misTrend.${kind}.${what}`;
const loadPref = (kind, what, dflt) => {
  try {
    const raw = localStorage.getItem(currentKey(kind, what));
    return raw === null ? dflt : JSON.parse(raw);
  } catch { return dflt; }
};
const savePref = (kind, what, v) => {
  try { localStorage.setItem(currentKey(kind, what), JSON.stringify(v)); } catch { /* private window */ }
};

/* ══════════════════════════════════════════════════════════════════════════════════════════ */
function TrendPage({ kind }) {
  const isStock = kind === 'stock';
  const [cat, setCat] = useState(null);
  // A month back by default: long enough for a weekly trend to have a shape, short enough that
  // the first query on an unfamiliar page is not the slowest one somebody ever runs.
  const [from, setFrom] = useState(() => loadPref(kind, 'from', IST_DAYS_AGO(30)));
  const [to, setTo] = useState(() => loadPref(kind, 'to', IST_YDAY()));
  const [bucket, setBucket] = useState(() => loadPref(kind, 'bucket', 'week'));
  const [layout, setLayout] = useState(() => loadPref(kind, 'layout', 'pivot'));
  const [basis, setBasis] = useState(() => loadPref(kind, 'basis', 'close'));
  const [dims, setDims] = useState(() => loadPref(kind, 'dims', isStock ? ['ST_CD'] : ['ST_CD']));
  const [meas, setMeas] = useState(() => loadPref(kind, 'meas', isStock ? ['STOCK_V', 'STOCK_Q'] : ['SALE_V', 'SALE_Q']));
  const [tags, setTags] = useState(() => loadPref(kind, 'tags', isStock ? ['0001'] : []));
  const [openCfg, setOpenCfg] = useState(() => loadPref(kind, 'openCfg', true));

  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sortCol, setSortCol] = useState('');
  const [sortDir, setSortDir] = useState('desc');
  const [conds, setConds] = useState({});
  /* THE CONDITIONS PANEL — the report builder's, on a page that re-runs by itself.
     Two copies on purpose: `condRows` is what is being TYPED and `condApplied` is what the grid
     was built from. The run fires on the request body, so feeding it the draft would launch a
     query on every keystroke of a typed value; Apply is what commits one. The APPLIED list is
     what is remembered, so a reload comes back showing the grid it is actually looking at. */
  const [condApplied, setCondApplied] = useState(() => loadPref(kind, 'conds', []));
  const [condRows, setCondRows] = useState(condApplied);
  const [scaled, setScaled] = useState(false);
  const [expBusy, setExpBusy] = useState(false);
  const abort = useRef(null);

  useEffect(() => savePref(kind, 'from', from), [kind, from]);
  useEffect(() => savePref(kind, 'to', to), [kind, to]);
  useEffect(() => savePref(kind, 'bucket', bucket), [kind, bucket]);
  useEffect(() => savePref(kind, 'layout', layout), [kind, layout]);
  useEffect(() => savePref(kind, 'basis', basis), [kind, basis]);
  useEffect(() => savePref(kind, 'dims', dims), [kind, dims]);
  useEffect(() => savePref(kind, 'meas', meas), [kind, meas]);
  useEffect(() => savePref(kind, 'tags', tags), [kind, tags]);
  useEffect(() => savePref(kind, 'openCfg', openCfg), [kind, openCfg]);
  useEffect(() => savePref(kind, 'conds', condApplied), [kind, condApplied]);

  useEffect(() => {
    getSfMisTrendCatalogue()
      .then(({ data }) => setCat(data))
      .catch(e => toast.error(`Could not load the picker lists: ${e.response?.data?.error || e.message}`));
  }, []);

  /* KPI — the storage tag — is a stock DIMENSION as well as a filter, so a stock trend can be
     broken out BY location instead of only narrowed to a set of them. It is on the fact and
     meaningless on the sale side, so it is added to the group here rather than to the shared
     catalogue the server sends. */
  const dimGroups = useMemo(() => {
    if (!cat) return {};
    const g = { ...cat.dims };
    if (isStock) g.Fact = [cat.stockDim, ...g.Fact];
    return g;
  }, [cat, isStock]);
  /* No source picker: the engine ("auto") reads ET_STOCK_DATA + MATDOC directly whenever every
     picked tag is a storage location SAP holds, and the loaded day-wise fact only when a tag exists
     nowhere else (LQ_, PRD, PTL, HUB ...). The page works the same rule out only to label itself. */
  const isSap = useMemo(() => {
    if (!isStock || !tags.length || !cat?.sapTags) return false;
    const sap = new Set(cat.sapTags);
    return tags.every(t => sap.has(t));
  }, [isStock, tags, cat]);
  const measGroups = useMemo(
    () => ({ Measures: (isStock ? cat?.stockMeasures : cat?.saleMeasures) || [] }), [cat, isStock]);

  // Every dimension this kind can filter on, flat — what tells a condition row whether the name it
  // holds is a dimension at all. Same list the server validates against, so the panel cannot offer
  // a column the engine would drop on the floor.
  const allDims = useMemo(() => Object.values(dimGroups).flat(), [dimGroups]);
  /* The dimensions NOT in the grouping, kept in the catalogue's own sections. These are the whole
     point of the panel: a condition on one narrows the trend without adding a column to it. */
  const condOffBy = useMemo(
    () => Object.entries(dimGroups)
      .map(([g, cs]) => [g, (cs || []).filter(c => !dims.includes(c))])
      .filter(([, cs]) => cs.length),
    [dimGroups, dims]);

  /* The header conditions, split into the two things the engine takes.
     splitConds sends every "is any of" to `filters`, which the engine applies in the INNER scan —
     and the inner scan only knows DIMENSIONS. A tick-list on PERIOD or on a bucket column names
     something that does not exist until after the aggregation, so those are re-routed to
     `col_filters`, where they are applied to the finished column. Without this a tick on Period
     was silently dropped and the header went on claiming a filter nothing was applying. */
  const { filters, colFilters } = useMemo(() => {
    const { filters: raw, colFilters: cf } = splitConds(conds);
    const dimSet = new Set(dims);
    const inner = {}, outer = [...cf];
    Object.entries(raw).forEach(([k, v]) => {
      if (dimSet.has(k)) inner[k] = v;
      else outer.push({ col: k, op: 'in', vals: v });
    });
    return { filters: inner, colFilters: outer };
  }, [conds, dims]);
  /* THE CONDITIONS PANEL, as the engine takes it.

     Every row here names a DIMENSION — the panel offers no measures on this page, because a
     trend's measure columns are renamed by the bucket and the layout (P_2026-08-03__SALE_V) and
     are filtered from the grid header, which knows what this run actually produced.

     So all of them travel as `dim_filters`: applied INSIDE the scan, against the raw column, which
     is what lets a condition name a dimension the trend does not group by — "only the north
     cluster", "MRP above 999" — without adding a column that would split every row. The `filters`
     map is left to the header tick-lists, so the two can never overwrite each other. */
  const dimFilters = useMemo(
    () => dimCondsOnly(condApplied, allDims), [condApplied, allDims]);
  const filtered = Object.keys(conds).length + dimFilters.length;
  const measList = res?.definition?.measures || meas;

  const body = useMemo(() => ({
    kind, from_date: from, to_date: to, bucket, layout,
    group_by: dims, measures: meas,
    ...(isStock ? { stock_tags: tags, stock_basis: basis } : {}),
    filters: Object.keys(filters).length ? filters : undefined,
    col_filters: colFilters.length ? colFilters : undefined,
    dim_filters: dimFilters.length ? dimFilters : undefined,
  }), [kind, from, to, bucket, layout, dims, meas, isStock, tags, basis, filters, colFilters,
       dimFilters]);

  const setCond = (col, cond) => {
    setConds(m => {
      const next = { ...m };
      if (cond) next[col] = cond; else delete next[col];
      return next;
    });
    setPage(1);
  };

  /* The distinct values of one column, for the header tick-list.

     PERIOD is answered from the run itself: the bucket labels are generated from the range, so the
     complete list is already on screen and asking the warehouse for it would be a query whose
     answer we printed the column headers from. Everything else is a dimension and costs a probe,
     cached per column AND per range because that is exactly what the answer depends on. */
  const valCache = useRef(new Map());
  const loadValues = useCallback(async (col) => {
    if (col === 'PERIOD') return res?.periods || [];
    const key = `${kind}|${isSap}|${col}|${from}|${to}`;
    if (valCache.current.has(key)) return valCache.current.get(key);
    try {
      const { data } = await sfMisTrendValues({ kind, column: col, from_date: from, to_date: to,
                                                ...(isStock ? { stock_tags: tags } : {}) });
      const vals = data.values || [];
      valCache.current.set(key, vals);
      return vals;
    } catch (e) {
      throw new Error(e.response?.data?.detail || e.response?.data?.error || e.message);
    }
  }, [kind, from, to, isStock, tags, isSap, res]);

  /* `refresh` is the SAP source's Refresh button: the engine stores each SAP read for 30 minutes so
     header filters, sorting, paging and export reshape it instead of re-reading SAP; this forces a
     fresh read of the same definition. */
  const run = useCallback(async (p, refresh = false) => {
    /* Nothing to ask for. The in-flight query is still cancelled first: un-ticking the last
       measure must not leave a request running that lands later and repaints the grid with the
       shape you just took apart. */
    if (!meas.length || (isStock && !tags.length)) {
      abort.current?.abort();
      abort.current = null;
      setRes(null); setBusy(false);
      return;
    }
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await runSfMisTrend({ ...body, page: p, limit: PAGE_SIZE,
                                             sort_col: sortCol || undefined, sort_dir: sortDir,
                                             ...(refresh ? { refresh: true } : {}) },
                                           ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') {
        if (abort.current === ac) setRes(null);
        toast.error(e.response?.data?.detail || e.response?.data?.error || e.message,
                    { duration: 9000 });
      }
    } finally {
      /* ONLY THE CURRENT RUN MAY TOUCH `busy`. Two runs always start under StrictMode and the
         second aborts the first; the first's rejection lands later, and without this guard its
         finally would clear `busy` while the second query was still in flight — which renders as
         "Nothing run yet" over a running query. */
      if (abort.current === ac) setBusy(false);
    }
  }, [body, sortCol, sortDir, isStock, tags, meas]);

  useEffect(() => { run(page); /* eslint-disable-next-line */ }, [body, page, sortCol, sortDir]);
  // Changing the shape changes which columns exist, so page 3 and a sort on a column that has
  // gone are both meaningless.
  useEffect(() => { setPage(1); }, [bucket, layout, dims, meas, tags, basis, from, to]);
  useEffect(() => { valCache.current.clear(); }, [from, to]);

  /* Drop conditions whose column has gone.

     Changing the bucket or the layout renames every period column, and un-picking a dimension
     removes it entirely — so a condition left behind would either be quietly ignored (an outer
     one, dropped when the engine validates it against the run's real columns) or quietly APPLIED
     with nothing on screen saying so (an inner one, which is still a perfectly valid scope). The
     second is the dangerous one: a grid short by a filter nobody can see. Pruned rather than
     cleared wholesale so a filter on a dimension you kept survives a change of bucket.

     Rebuilt only when something actually goes, or this hands React a new object every render and
     `conds` feeds the run's dependencies. */
  useEffect(() => {
    setConds(c => {
      const keep = Object.fromEntries(Object.entries(c).filter(([col]) =>
        (col === 'PERIOD' || col.startsWith('P_') || col.startsWith('TOTAL__'))
          ? false                        // period columns are renamed by bucket / layout
          : (measList.includes(col) || dims.includes(col))));
      return Object.keys(keep).length === Object.keys(c).length ? c : keep;
    });
  // measList is derived from the run; only the SHAPE inputs should trigger a prune.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bucket, layout, dims]);

  const onSort = (c, dir) => {
    if (dir) { setSortCol(c); setSortDir(dir); }
    else if (sortCol === c) setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    else { setSortCol(c); setSortDir('desc'); }
    setPage(1);
  };

  const doExport = async () => {
    setExpBusy(true);
    const t = toast.loading('Building the file…');
    try {
      const { data } = await exportSfMisTrend(body);
      const url = URL.createObjectURL(data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${kind}_trend_${bucket}_${layout}_${from}_to_${to}.csv`;
      document.body.appendChild(a); a.click(); a.remove();
      // Revoked late: Chrome reads the blob asynchronously and revoking straight away can leave
      // the downloaded file empty.
      setTimeout(() => URL.revokeObjectURL(url), 20000);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      // A blob response carries the error as a blob, so it has to be read back out as text.
      let msg = e.message;
      try { msg = JSON.parse(await e.response?.data?.text())?.detail || msg; } catch { /* not JSON */ }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExpBusy(false); }
  };

  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const Icon = isStock ? Boxes : LineChart;
  const title = isStock ? 'Stock Trend' : 'Sale Trend';

  return (
    <div className="p-4 md:p-6 space-y-4">
      {/* Every bucket is a SUM over days of a day-wise fact, so a day loaded for one store
          contributes that one store and the trend prints it in the same typeface as a whole one.
          The check belongs where the wrong number is READ. */}
      {/* The load check is about the LOADED fact; the SAP source reads no loaded day, so it gets
          its own line instead — how many days were read off a snapshot and how many rebuilt. */}
      {isSap ? <SapSourceNote sap={res?.definition?.stock_source === 'sap' ? res.sap : null}
                              cache={res?.cache} busy={busy} onRefresh={() => run(page, true)} />
             : <MisRangeHealth from={from} to={to} />}
      {/* Says WHICH tag kept the run off SAP — otherwise an old range just reads blank again. */}
      {isStock && !isSap && cat?.sapTags && tags.length > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-4 py-2.5 text-sm text-amber-900 dark:text-amber-200">
          Reading the loaded day-wise table, not ET_STOCK_DATA, because{' '}
          <b>{tags.filter(t => !cat.sapTags.includes(t)).join(', ')}</b> is not a storage location in SAP.
          Untick it to read SAP directly for any date.
        </div>
      )}

      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <Icon className="text-sky-600" size={24} /> {title}
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            {isStock
              ? 'Stock position across the range, bucket by bucket. A position is not a flow — pick the basis below.'
              : 'Sale, GM and discount across the range, bucket by bucket. Buckets do not overlap, so they add back up to the range.'}
            {res && <>
              {' · '}<b>{res.periods.length}</b> {BUCKET_LABEL[bucket].toLowerCase()} bucket{res.periods.length > 1 ? 's' : ''}
              {' · '}{res.total.toLocaleString('en-IN')} rows
              {filtered > 0 && <span className="text-sky-600 dark:text-sky-400">
                {' · '}filtered on {filtered} column{filtered > 1 ? 's' : ''}</span>}
            </>}
          </p>
        </div>
      </div>

      {/* ── the run bar ──────────────────────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-3 border border-gray-200 dark:border-gray-700 rounded-xl p-3">
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">From date</span>
          <input type="date" value={from} onChange={e => setFrom(e.target.value)}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">To date</span>
          <input type="date" value={to} onChange={e => setTo(e.target.value)}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">Bucket</span>
          <select value={bucket} onChange={e => setBucket(e.target.value)}
            title="How the range is chopped up. The buckets do not overlap, so a coarser bucket is the same data with fewer columns — never a different number."
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
            {(cat?.buckets || ['day', 'week', 'month', 'quarter', 'year']).map(b =>
              <option key={b} value={b}>{BUCKET_LABEL[b] || b}</option>)}
          </select>
        </label>

        {/* Pivot / Unpivot. A segmented pair rather than a dropdown: it is the switch this page
            exists for and it should read off the toolbar without opening anything. */}
        <div className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">Layout</span>
          <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden">
            {[['pivot', 'Pivot', 'One row per grouping, a column per bucket — the shape you read across.'],
              ['long', 'Unpivot', 'One row per grouping per bucket — the long shape a chart or a PivotTable is fed.']]
              .map(([v, lbl, tip]) => (
                <button key={v} type="button" onClick={() => setLayout(v)} title={tip}
                  className={`px-3 py-1.5 text-xs font-semibold ${layout === v
                    ? 'bg-sky-600 text-white'
                    : 'bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
                  {lbl}
                </button>
              ))}
          </div>
        </div>

        {isStock && (
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wide text-gray-500">Stock basis</span>
            <select value={basis} onChange={e => setBasis(e.target.value)}
              title={'Stock is a POSITION, so a bucket cannot be the sum of its days — that would be stock-days.\n\n'
                   + 'Period close: the position on the last day EACH STORE reported inside the bucket, per storage tag.\n'
                   + 'Average: the daily total averaged over the days that reported. A day with no row is absent, not zero.'}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
              {(cat?.stockBases || ['close', 'avg']).map(b =>
                <option key={b} value={b}>{BASIS_LABEL[b] || b}</option>)}
            </select>
          </label>
        )}

        <label className="flex items-center gap-1.5 text-xs cursor-pointer pb-1.5">
          <input type="checkbox" checked={scaled} onChange={e => setScaled(e.target.checked)} /> K / L
        </label>

        <div className="ml-auto flex items-end gap-2">
          <button onClick={() => setOpenCfg(v => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            {openCfg ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Settings2 size={13} /> Group by &amp; measures
          </button>
          <button onClick={doExport} disabled={expBusy || busy || !res || !pageCan('export')}
            title={!pageCan('export') ? pageDenyTitle('export')
              : (filtered
                ? 'Exports the rows the grid is showing — the header filters travel with it.'
                : 'Downloads every row of this trend, in the layout on screen.')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold disabled:opacity-50 ${
              filtered
                ? 'border-violet-400 dark:border-violet-500 text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-900/25 hover:bg-violet-100 dark:hover:bg-violet-900/40'
                : 'border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
            {expBusy ? <Loader2 size={13} className="animate-spin" />
                     : filtered ? <Filter size={13} /> : <Download size={13} />}
            Export CSV{filtered ? ' · filtered' : ''}
          </button>
        </div>
      </div>

      {/* ── what to group by, and what to measure ────────────────────────────────────────── */}
      {openCfg && (
        <div className={`grid gap-3 ${isStock ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
          {/* Taller than the other two on purpose: Group by is three sections and around 160
              names deep — Fact, then the store master, then the product master — and at the
              default height the two master sections were below the fold on a list nobody scrolls
              because the first section looks like the whole of it. */}
          <PickList title="Group by" groups={dimGroups} value={dims} onChange={setDims}
            height="max-h-96" />
          <PickList title="Measures" groups={measGroups} value={meas} onChange={setMeas} />
          {isStock && (
            <PickList title="Stock locations (KPI)"
              groups={{ Tags: cat?.stockTags || [] }}
              value={tags} onChange={setTags} />
          )}
        </div>
      )}

      {/* ── CONDITIONS ───────────────────────────────────────────────────────────────────────
          The report builder's panel, on this page — same operators, same words, same engine
          fields. What it adds over the grid header: a condition may name ANY dimension in the
          catalogue, whether or not the trend groups by it. The header can only filter a column
          that is on screen, so narrowing a store × week trend to one cluster used to mean adding
          CLUSTER to the grouping and splitting every row to get a column you only wanted to
          filter on.

          APPLY, not as-you-type: this page re-runs whenever the request changes, and a typed
          value would fire a query per keystroke.

          `loadValues` is the same /values probe the column headers use, so an "is any of" row is
          ticked from the column's real vocabulary over THIS range rather than typed from memory. */}
      <MisConditions
        rows={condRows} onChange={setCondRows}
        groupedDims={dims} offBy={condOffBy}
        loadValues={loadValues} valuesKey={`${kind}|${from}|${to}`}
        note="applied inside the scan — on every run and export"
        emptyText={'No conditions — the trend covers every row in the range. A condition may name '
                 + 'any dimension in the catalogue, grouped or not; measure and period columns are '
                 + 'filtered from the grid header below.'}
        onApply={() => { setCondApplied(condRows); setPage(1); }}
        dirty={JSON.stringify(condRows) !== JSON.stringify(condApplied)}
        onClear={() => { setCondRows([]); setCondApplied([]); setPage(1); }} />
      {condApplied.some(c => c.col && !allDims.includes(c.col)) && (
        /* A condition whose column is not a dimension of THIS kind — the KPI row left behind by a
           visit to the stock trend, read back on the sale one. The engine drops it, so the panel
           says so rather than letting the grid quietly claim a filter nothing is applying. */
        <p className="text-[11px] text-amber-700 dark:text-amber-300">
          {condApplied.filter(c => c.col && !allDims.includes(c.col)).map(c => c.col).join(', ')}
          {' '}is not a dimension of this trend, so that condition is not being applied. Remove it
          or pick another column.
        </p>
      )}
      {isStock && tags.length > 1 && !dims.includes('KPI') && (
        /* The three tag families OVERLAP: LQ_* and LQL_* each regroup the whole of LQUA, and both
           are a subset of the plain LGORT locations. Ticking across families and letting them sum
           into one number is the one mistake this page can make silently. */
        <p className="text-[11px] text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-3 py-2">
          {tags.length} stock locations are summed into each cell. The <b>LQ_</b>, <b>LQL_</b> and plain
          numeric families OVERLAP — each regroups the same warehouse stock — so mixing them
          double-counts. Add <b>KPI</b> to Group by to see them apart.
        </p>
      )}
      {isStock && !tags.length && (
        <p className="text-[11px] text-rose-700 dark:text-rose-300">Pick at least one stock location.</p>
      )}
      {!meas.length && (
        <p className="text-[11px] text-rose-700 dark:text-rose-300">Pick at least one measure.</p>
      )}

      {/* ── the grid ─────────────────────────────────────────────────────────────────────── */}
      <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
        <TrendGrid res={res} busy={busy} isSap={isSap} scaled={scaled} measures={measList}
          conds={conds} onCond={setCond} loadValues={loadValues}
          sortCol={sortCol} sortDir={sortDir} onSort={onSort} filtered={filtered} />
      </div>

      {res && res.total > PAGE_SIZE && (
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span>
            page {page} of {totalPages.toLocaleString('en-IN')}
            {' · '}{res.total.toLocaleString('en-IN')} rows
          </span>
          <div className="flex gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1.5 font-semibold disabled:opacity-40">Prev</button>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1.5 font-semibold disabled:opacity-40">Next</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* The grid. Same header menu as the report page — one sort click on the label, the full Excel-style
   condition menu behind the caret — so the two pages behave identically for the same gesture. */
/* The SAP source's answer to MisRangeHealth: not "is this range loaded" — nothing is loaded — but
   which days were read straight off an ET_STOCK_DATA snapshot and which were rebuilt from MATDOC,
   and the days after the last snapshot that nothing can rebuild. */
function SapSourceNote({ sap, cache, busy, onRefresh }) {
  if (!sap) {
    return (
      <div className="rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/20 px-4 py-2.5 text-sm text-sky-900 dark:text-sky-200">
        {busy ? 'Reading stock from SAP (ET_STOCK_DATA + MATDOC)…'
              : 'Stock read from SAP: ET_STOCK_DATA where a snapshot exists, every other day rebuilt from MATDOC.'}
      </div>
    );
  }
  const none = sap.noAnchorDays?.length || 0;
  return (
    <div className="rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/20 px-4 py-2.5 text-sm text-sky-900 dark:text-sky-200 space-y-1">
      <p>
        <b>{sap.snapshot}</b> of {sap.days} day{sap.days > 1 ? 's' : ''} read straight from an
        ET_STOCK_DATA snapshot (marked ◆), <b>{sap.rebuilt}</b> rebuilt from MATDOC — walked back
        from the next snapshot{sap.anchor ? ` (last anchor ${sap.anchor})` : ''}.
        {none > 0 && <> <b>{none}</b> day{none > 1 ? 's' : ''} after the last snapshot cannot be
          rebuilt and stay blank.</>}
      </p>
      {cache && (
        <p className="flex flex-wrap items-center gap-2">
          <span>
            Read from SAP at <b>{new Date(cache.readAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</b>.
            Header filters, sorting, pages, Pivot / Unpivot and export use this read; changing dates,
            grouping, locations or conditions reads SAP again. Kept {cache.expiresInMin} minutes.
          </span>
          <button type="button" onClick={onRefresh} disabled={busy || !pageCan('sync')}
            title={pageCan('sync') ? undefined : pageDenyTitle('sync')}
            className="inline-flex items-center gap-1 rounded-lg border border-sky-300 dark:border-sky-700 bg-white dark:bg-gray-800 px-2.5 py-1 text-xs font-semibold hover:bg-sky-100 dark:hover:bg-sky-900/40 disabled:opacity-50">
            <RefreshCw size={12} /> Refresh from SAP
          </button>
        </p>
      )}
      <p className="text-xs text-sky-800/80 dark:text-sky-300/80">
        Rebuilt quantity ties to SAP (30-Nov-2025 test: 318 of 328 stores exact on 0001, all within
        0.1%). Rebuilt value is quantity × the article's rate on the next snapshot — SAP keeps no
        daily price history here — and came within 0.05% on 0001 / 0002 / 0006.
      </p>
    </div>
  );
}

function TrendGrid({ res, busy, isSap, scaled, measures, conds, onCond, loadValues, sortCol, sortDir, onSort, filtered }) {
  if (busy) return <div className="p-8 text-center text-sm text-gray-400"><Loader2 size={16} className="inline animate-spin mr-2" />
    {isSap ? 'loading… (a new definition reads SAP: about a minute for a few months; filters, sorting and pages take seconds)' : 'running…'}</div>;
  if (!res) return <div className="p-8 text-center text-sm text-gray-400">Nothing run yet.</div>;
  const snapDays = res.sap ? new Set(res.sap.snapshotDays || []) : null;
  if (!res.rows?.length) {
    return (
      <div className="p-8 text-center text-sm text-gray-400">
        {filtered ? 'No rows match the column filters. Clear one above to widen it.'
                  : 'No rows for this range.'}
      </div>
    );
  }
  return (
    <div className="overflow-auto max-h-[62vh]">
      <table className="min-w-full text-xs">
        <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800 z-10">
          <tr>
            {res.columns.map(c => {
              const metric = isMetricCol(c, measures);
              // A dimension can be ticked from a value list; a measure cannot exist as one, so its
              // menu offers the numeric operators. That is the same split the report page makes.
              const cond = conds ? conds[c] : null;
              const isTotal = c.startsWith('TOTAL__');
              return (
                <th key={c} title={c}
                  className={`group px-2 py-1.5 font-semibold whitespace-nowrap border-b border-gray-200 dark:border-gray-700 ${
                    metric ? 'text-right' : 'text-left'} ${
                    isTotal ? 'bg-sky-50 dark:bg-sky-900/25' : ''} ${
                    cond ? 'bg-sky-100 dark:bg-sky-900/40' : ''}`}>
                  <div className={`flex items-center gap-1 ${metric ? 'justify-end' : ''}`}>
                    <button type="button" onClick={() => onSort(c)} className="hover:text-sky-600">
                      {headLabel(c, res.totalAgg, snapDays)}{sortCol === c ? (sortDir === 'desc' ? ' ▼' : ' ▲') : ''}
                    </button>
                    <ColumnMenu col={c} meas={metric} sortCol={sortCol} sortDir={sortDir}
                      onSort={onSort} cond={cond} onCond={onCond} loadValues={loadValues} />
                  </div>
                  {cond && (
                    <p className="text-[9px] font-normal text-sky-700 dark:text-sky-300 truncate max-w-[170px]"
                      title={condLabel(cond)}>{condLabel(cond)}</p>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {res.rows.map((r, i) => (
            <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-900 dark:even:bg-gray-800/40">
              {r.map((v, j) => {
                const c = res.columns[j];
                const blank = v === null || v === undefined || v === '';
                return (
                  <td key={j}
                    className={`px-2 py-1 whitespace-nowrap ${isMetricCol(c, measures) ? 'text-right tabular-nums' : ''} ${
                      c.startsWith('TOTAL__') ? 'font-semibold bg-sky-50/60 dark:bg-sky-900/20' : ''} ${
                      blank ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                    {fmtCell(c, v, measures, scaled)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SfMisSaleTrend() { return <TrendPage kind="sale" />; }
export function SfMisStockTrend() { return <TrendPage kind="stock" />; }
