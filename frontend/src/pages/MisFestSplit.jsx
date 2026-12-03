/* ============================================================================
   MisFestSplit — /mis/fest-split  (MIS › Plans › Day Wise Festival Split)
   ----------------------------------------------------------------------------
   The V2Pulse report PLN_FEST_SPLIT ("DAY WISE FESTIVAL SPLIT · ST-MJ", Report
   library › MERCH › FESTIVAL PLAN) in the same layout: Presets, Tree / Detail,
   Jump to, Filters, Values ₹ / Lakh / Cr, Columns, Excel, a drill path of levels,
   TOTAL + SUBTOTAL rows, 200 rows a page.

   Data: routes/akash/festSplit.js reads V2RETAIL.PULSE.PLN_FEST_SPLIT as is (the
   stored copy V2Pulse refreshes within 30 min of a DFS plan / festival change)
   and rolls it up in Snowflake to the levels on screen.
   ========================================================================== */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarRange, Star, ChevronDown, ChevronRight, Filter, X, Plus, Download, Columns3, Maximize2, Minimize2,
  Loader2, Search, ChevronLeft, RefreshCw, Save,
} from 'lucide-react';
import toast from 'react-hot-toast';
import InfoNote from '../components/InfoNote';
import MultiSearchSelect from '../components/MultiSearchSelect';
import { festSplitApi as A } from '../services/akashApi';
import { pageCan } from '../services/permGate';
import { ReportToolbar } from '../components/ReportToolbar';

const PAGE = 200;
const FILTER_KEYS = ['MONTH', 'FY', 'ZONE', 'REG', 'STATE', 'RDC', 'ST', 'ST_TYP', 'OLD_NEW', 'SEG', 'DIV', 'SUB_DIV',
  'MAJ_CAT', 'SSN', 'SSN_PERIOD', 'STATUS', 'FESTIVAL'];
const LEVEL_NAME = {
  MONTH: 'Month', FY: 'FY', ZONE: 'Zone', REG: 'Region', STATE: 'State', CLUSTER: 'Cluster', RDC: 'RDC', ST: 'Store',
  ST_TYP: 'Store type', OLD_NEW: 'Old / new', SEG: 'Segment', DIV: 'Division', SUB_DIV: 'Sub-division',
  MAJ_CAT: 'Maj-cat', SSN: 'Season', SSN_PERIOD: 'SSN period', STATUS: 'Status', FESTIVAL: 'Festival',
};
// Detail = the Pulse screen (store x season x month x status x festival); Tree = its drill path.
const BUILTIN = [
  { name: 'Rows by Store (as V2Pulse)', mode: 'detail', detail: ['ST', 'SSN', 'MONTH', 'STATUS', 'FESTIVAL'],
    tree: ['MONTH', 'ST', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'STATUS', 'FESTIVAL'] },
  { name: 'Rows by Month (drill to maj-cat)', mode: 'tree', detail: ['MONTH', 'ST', 'MAJ_CAT', 'STATUS', 'FESTIVAL'],
    tree: ['MONTH', 'ST', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'STATUS', 'FESTIVAL'] },
  { name: 'ST-MJ detail', mode: 'detail', detail: ['MONTH', 'ST', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'STATUS', 'FESTIVAL', 'SSN', 'SSN_PERIOD'],
    tree: ['MONTH', 'ST', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'STATUS'] },
  { name: 'Festival one-liner (Festival › Zone › Region)', mode: 'tree', detail: ['FESTIVAL', 'ZONE', 'REG', 'STATUS'],
    tree: ['FESTIVAL', 'ZONE', 'REG', 'ST', 'STATUS'] },
  { name: 'Zone › Region › Store', mode: 'tree', detail: ['ZONE', 'REG', 'ST', 'MONTH', 'STATUS'],
    tree: ['MONTH', 'ZONE', 'REG', 'ST', 'STATUS'] },
];
const UNITS = { R: { label: '₹', div: 1, dp: 0 }, L: { label: 'Lakh', div: 1e5, dp: 2 }, C: { label: 'Cr', div: 1e7, dp: 2 } };
const LS_KEY = 'mis.festSplit.presets';


function fmtNum(v, fmt, unit) {
  if (v == null || Number.isNaN(v)) return '';
  if (fmt === 'p') return `${v.toFixed(1)}%`;
  if (fmt === 'v') { const u = UNITS[unit]; return (v / u.div).toLocaleString('en-IN', { minimumFractionDigits: u.dp, maximumFractionDigits: u.dp }); }
  return Math.round(v).toLocaleString('en-IN');
}
const dimText = (row, k) => (row[`${k}__NM`] ?? row[k] ?? '');

const btn = 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs font-medium border-slate-200 dark:border-slate-700 '
  + 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800';

export default function MisFestSplit() {
  const [meta, setMeta] = useState(null);
  const [metaErr, setMetaErr] = useState('');
  const [mode, setMode] = useState('detail');
  const [detailDims, setDetailDims] = useState(BUILTIN[0].detail);
  const [treeDims, setTreeDims] = useState(BUILTIN[0].tree);
  const [filters, setFilters] = useState({});
  const [showFilters, setShowFilters] = useState(false);
  const [unit, setUnit] = useState('L');
  const [cols, setCols] = useState(null);           // measure ids shown
  const [full, setFull] = useState(false);
  // V2Pulse's outline buttons over the grid: 1 = TOTAL + SUBTOTAL rows only, 2 = every row.
  const [outline, setOutline] = useState(2);
  const gridRef = useRef(null);

  // detail
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [sort, setSort] = useState({ id: '', dir: 'ASC' });
  const [res, setRes] = useState(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  // tree: key -> {rows, loading}; expanded set
  const [tree, setTree] = useState({});
  const [expanded, setExpanded] = useState(() => new Set());
  const [treeTotal, setTreeTotal] = useState(null);
  const reqId = useRef(0);

  const loadMeta = useCallback(async () => {
    setMetaErr('');
    try {
      const { data } = await A.meta();
      setMeta(data);
      setCols(c => c || data.measures.filter(m => !m.extra).map(m => m.id));
    } catch (e) { setMetaErr(e?.response?.data?.error || e.message); }
  }, []);
  useEffect(() => { loadMeta(); }, [loadMeta]);

  const measures = useMemo(() => (meta ? meta.measures.filter(m => (cols || []).includes(m.id)) : []), [meta, cols]);
  const dimLabel = useMemo(() => Object.fromEntries((meta?.dims || []).map(d => [d.key, d.label])), [meta]);
  const activeFilters = Object.entries(filters).filter(([, v]) => v && v.length);
  const filtersJson = JSON.stringify(Object.fromEntries(activeFilters));
  const dims = mode === 'detail' ? detailDims : treeDims;
  const setDims = mode === 'detail' ? setDetailDims : setTreeDims;

  /* ── Detail: one page of the roll-up ── */
  useEffect(() => {
    if (!meta || mode !== 'detail') return;
    const id = ++reqId.current;
    setLoading(true);
    A.rows({ dims: detailDims.join(','), filters: filtersJson, page, limit: PAGE, sort: sort.id, dir: sort.dir, subtotal: 1 })
      .then(({ data }) => { if (id === reqId.current) setRes(data); })
      .catch(e => { if (id === reqId.current) toast.error(e?.response?.data?.error || e.message); })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  }, [meta, mode, detailDims, filtersJson, page, sort]);
  useEffect(() => { setPage(1); }, [detailDims, filtersJson, sort]);
  useEffect(() => { setPageInput(String(page)); }, [page]);

  /* ── Tree: children of a node, loaded when opened ── */
  const loadChildren = useCallback(async (path) => {
    const depth = path.length;
    const key = JSON.stringify(path);
    setTree(t => ({ ...t, [key]: { rows: t[key]?.rows || [], loading: true } }));
    const f = { ...JSON.parse(filtersJson) };
    path.forEach((v, i) => { f[treeDims[i]] = [v ?? '']; });
    try {
      const { data } = await A.rows({ dims: treeDims.slice(0, depth + 1).join(','), filters: JSON.stringify(f), limit: 2000 });
      setTree(t => ({ ...t, [key]: { rows: data.data, loading: false, more: data.count > data.data.length } }));
      if (depth === 0) setTreeTotal(data.total);
    } catch (e) {
      toast.error(e?.response?.data?.error || e.message);
      setTree(t => ({ ...t, [key]: { rows: [], loading: false } }));
    }
  }, [filtersJson, treeDims]);
  useEffect(() => {
    if (!meta || mode !== 'tree') return;
    setTree({}); setExpanded(new Set()); setTreeTotal(null);
    loadChildren([]);
  }, [meta, mode, treeDims, filtersJson, loadChildren]);

  const toggle = (path) => {
    const key = JSON.stringify(path);
    setExpanded(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
    if (!tree[key]) loadChildren(path);
  };

  /* ── presets (the shared toolbar keeps them per browser and adds its view / formats) ── */
  const applyPreset = (p) => {
    if (p.mode) setMode(p.mode);
    if (p.detail) setDetailDims(p.detail);
    if (p.tree) setTreeDims(p.tree);
    if (p.filters) setFilters(p.filters);
    if (p.cols) setCols(p.cols);
    if (p.unit) setUnit(p.unit);
  };

  const drillTo = (k, v) => { setFilters(f => ({ ...f, [k]: [v ?? ''] })); toast(`Filtered ${LEVEL_NAME[k]} = ${v ?? '(blank)'}`); };

  const doExport = async () => {
    setExporting(true);
    try {
      const { data } = await A.export({ dims: (mode === 'detail' ? detailDims : treeDims).join(','), filters: filtersJson, measures: (cols || []).join(',') });
      const url = URL.createObjectURL(data);
      const a = document.createElement('a'); a.href = url; a.download = 'DAY_WISE_FESTIVAL_SPLIT.xlsx'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { toast.error(e?.response?.data?.error || e.message); } finally { setExporting(false); }
  };

  /* ── rendering helpers ── */
  const tint = id => (/^(BGT_|SSN_SALE_)/.test(id) ? 'bg-sky-50/70 dark:bg-sky-500/[0.06]' : '');
  const numCells = (row, cls = '') => measures.map(m => (
    <td key={m.id} className={`px-2 py-1.5 text-right tabular-nums whitespace-nowrap border border-slate-300/70 dark:border-slate-700 ${cls || tint(m.id)}
      ${m.fmt === 'p' && row[m.id] < 0 ? 'text-rose-600 dark:text-rose-400' : ''}`}>{fmtNum(row[m.id], m.fmt, unit)}</td>
  ));
  const th = 'px-2 py-2 text-[11px] font-bold uppercase leading-tight text-slate-800 dark:text-slate-100 border border-slate-400/80 dark:border-slate-600 '
    + 'bg-[#dcefff] dark:bg-sky-900/40 sticky top-0 z-10';
  const sortBy = id => setSort(s => ({ id, dir: s.id === id && s.dir === 'ASC' ? 'DESC' : 'ASC' }));
  const sortMark = id => (sort.id === id ? (sort.dir === 'ASC' ? ' ▲' : ' ▼') : '');
  const pages = res ? Math.max(1, Math.ceil(res.count / PAGE)) : 1;

  // detail rows with a SUBTOTAL row before each first-level group
  const detailBody = useMemo(() => {
    if (!res) return [];
    const subOf = Object.fromEntries((res.subtotals || []).map(s => [s[detailDims[0]] ?? '', s]));
    const out = []; let prev;
    res.data.forEach((r, i) => {
      const g = r[detailDims[0]] ?? '';
      if (res.subtotals && g !== prev && subOf[g]) out.push({ sub: true, key: `s${i}`, row: subOf[g], label: dimText(subOf[g], detailDims[0]) });
      prev = g; out.push({ key: `r${i}`, row: r, n: i + 1 });
    });
    return out;
  }, [res, detailDims]);

  const treeRows = [];
  const walk = (path) => {
    const node = tree[JSON.stringify(path)];
    if (!node) return;
    const depth = path.length; const k = treeDims[depth];
    node.rows.forEach((r) => {
      const p = [...path, r[k]];
      const key = JSON.stringify(p);
      const leaf = depth === treeDims.length - 1;
      treeRows.push({ key, row: r, depth, k, path: p, leaf, open: expanded.has(key), loading: tree[key]?.loading });
      if (!leaf && expanded.has(key)) walk(p);
    });
    if (node.loading && !node.rows.length) treeRows.push({ key: `${JSON.stringify(path)}-ld`, loadingRow: true, depth });
    if (node.more) treeRows.push({ key: `${JSON.stringify(path)}-more`, moreRow: true, depth });
  };
  if (mode === 'tree') walk([]);

  const loadedAt = meta?.loaded ? new Date(meta.loaded).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <div className={`flex flex-col gap-3 min-h-0 ${full ? 'fixed inset-0 z-50 p-3 bg-slate-50 dark:bg-slate-950 h-screen' : ''}`}>
      {/* heading */}
      {!full && (
        <div className='shrink-0'>
          <div className='text-xs text-sky-700 dark:text-sky-400'>MIS › Plans › FESTIVAL PLAN</div>
          <div className='flex items-start gap-3 mt-1'>
            <div className='h-11 w-11 shrink-0 rounded-xl grid place-items-center bg-sky-100 dark:bg-sky-500/15 text-sky-700 dark:text-sky-300'>
              <CalendarRange className='h-5 w-5' />
            </div>
            <div className='min-w-0'>
              <h1 className='text-xl font-bold tracking-tight text-slate-900 dark:text-white'>DAY WISE FESTIVAL SPLIT · ST-MJ</h1>
              <div className='text-xs text-slate-500 dark:text-slate-400'>
                PLN_FEST_SPLIT · Department MERCH · {meta ? <>source <code>{meta.source}</code> · loaded {loadedAt} · {meta.rows.toLocaleString('en-IN')} rows</> : 'loading…'}
              </div>
            </div>
          </div>
        </div>
      )}

      <div className='flex-1 min-h-0 flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden'>
        <div className='h-2 shrink-0 bg-slate-900 dark:bg-slate-700' />
        <div className='px-3 pt-2 shrink-0'>
          <InfoNote label='About this report' tone='sky' storageKey='mis.festSplit.note'>
            <span className='text-slate-600 dark:text-slate-400'>
              The approved DFS day-wise sale plan (BGT STR SALE = WITH STR FINAL Q / V) of each store x maj-cat x month, split into its
              <strong> FESTIVAL</strong> and <strong>NON-FESTIVAL</strong> days (store festival calendar). <strong>DAY</strong> = days of that status in the
              month (the most of any store when rolled up). <strong>AVG BGT SALE</strong> = this month's plan per day. <strong>SSN SALE</strong> = the season's
              plan for the same status; <strong>SSN AVG</strong> = the season's plan per day. <strong>D GROWTH %</strong> = month plan per day / SSN AVG − 1,
              blank where the season plan is 0. Totals add the rows. Same numbers as V2Pulse PLN_FEST_SPLIT — read as is from
              PULSE.PLN_FEST_SPLIT, which V2Pulse refreshes within 30 minutes of a DFS plan or festival-calendar change.
              Double-click a level cell to filter to it.
            </span>
          </InfoNote>
        </div>

        {/* toolbar - the shared V2Pulse-style report toolbar (components/ReportToolbar.jsx) */}
        <div className='shrink-0 px-3 py-2 border-b border-slate-200 dark:border-slate-800'>
          <ReportToolbar
            presets={{
              storageKey: LS_KEY, builtin: BUILTIN,
              snapshot: () => ({ mode, detail: detailDims, tree: treeDims, filters, cols, unit }),
              onApply: applyPreset, current: BUILTIN[0].name,
            }}
            mode={mode} onMode={setMode} treeAvailable
            jumpRef={gridRef}
            filterCount={activeFilters.length} filtersOpen={showFilters} onFilters={() => setShowFilters(s => !s)}
            onSlicer={() => setShowFilters(true)}
            onClearFilters={() => setFilters({})}
            unit={unit} onUnit={setUnit}
            columns={(meta?.measures || []).map(m => ({ id: m.id, label: m.label }))}
            hiddenCols={(meta?.measures || []).map(m => m.id).filter(id => !(cols || []).includes(id))}
            onHiddenCols={hid => setCols((meta?.measures || []).map(m => m.id).filter(id => !hid.includes(id)))}
            rowsBy={{ levels: Object.keys(LEVEL_NAME).map(k => ({ key: k, label: LEVEL_NAME[k], head: dimLabel[k] })), value: dims, onChange: setDims,
              label: mode === 'tree' ? 'Drill path' : 'Rows by',
              grain: mode === 'detail' ? ['MONTH', 'ST', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'SSN_PERIOD', 'STATUS', 'FESTIVAL'] : undefined,
              filters, onFilters: setFilters, loadValues: (k) => meta?.values?.[k] || [] }}
            onExcel={meta && pageCan('export') ? doExport : undefined} exporting={exporting}
            excelTitle='Download every row of this layout as Excel'
            full={full} onFull={() => setFull(f => !f)}
          />
        </div>

        {/* filters */}
        {showFilters && meta && (
          <div className='shrink-0 px-3 py-2 grid gap-2 grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/60'>
            {FILTER_KEYS.map(k => (
              <div key={k}>
                <div className='text-[10px] uppercase font-semibold text-slate-500 mb-0.5'>{LEVEL_NAME[k]}</div>
                <MultiSearchSelect value={filters[k] || []} onChange={v => setFilters(f => ({ ...f, [k]: v }))}
                  options={meta.values[k] || []} placeholder='All' />
              </div>
            ))}
          </div>
        )}

        {/* grid */}
        <div ref={gridRef} className={`flex-1 overflow-auto relative ${full ? 'min-h-0' : 'min-h-[65vh]'}`}>
          {meta && mode === 'detail' && (
            <div className='flex items-center gap-1 px-1 pt-1 text-[10px]'>
              {[1, 2].map(n => (
                <button key={n} type='button' onClick={() => setOutline(n)} data-rt-keep
                  title={n === 1 ? 'Totals and subtotals only' : 'Every row'}
                  className={`h-5 w-5 rounded border ${outline === n ? 'border-sky-500 bg-sky-50 dark:bg-sky-500/20 font-bold' : 'border-slate-300 dark:border-slate-600'}`}>{n}</button>
              ))}
            </div>
          )}
          {metaErr && (
            <div className='m-4 p-3 rounded-lg border border-rose-200 bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 text-sm flex items-center gap-3'>
              {metaErr} <button type='button' onClick={loadMeta} className={btn}><RefreshCw className='h-3.5 w-3.5' /> Retry</button>
            </div>
          )}
          {(loading || (mode === 'tree' && tree['[]']?.loading)) && (
            <div className='absolute top-2 right-3 z-20 inline-flex items-center gap-1.5 text-xs text-slate-500 bg-white/90 dark:bg-slate-900/90 px-2 py-1 rounded'>
              <Loader2 className='h-3.5 w-3.5 animate-spin' /> loading…
            </div>
          )}
          {meta && (
            <table className='border-collapse text-xs text-slate-800 dark:text-slate-200'>
              <thead>
                <tr>
                  {mode === 'detail' && <th className={`${th} w-10 text-center`}>#</th>}
                  {mode === 'detail'
                    ? detailDims.map(k => (
                      <th key={k} className={`${th} text-left cursor-pointer min-w-[70px]`} onClick={() => sortBy(k)}>{dimLabel[k]}{sortMark(k)}</th>))
                    : <th className={`${th} text-left min-w-[260px]`}>{treeDims.map(k => LEVEL_NAME[k]).join(' › ')}</th>}
                  {measures.map(m => (
                    <th key={m.id} className={`${th} text-center max-w-[100px] ${mode === 'detail' ? 'cursor-pointer' : ''}`}
                      onClick={() => mode === 'detail' && sortBy(m.id)}>{m.label}{mode === 'detail' ? sortMark(m.id) : ''}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {/* TOTAL */}
                {(mode === 'detail' ? res?.total : treeTotal) && (
                  <tr className='font-bold bg-amber-100/80 dark:bg-amber-500/15'>
                    {mode === 'detail' && <td className='border border-slate-300/70 dark:border-slate-700' />}
                    <td colSpan={mode === 'detail' ? detailDims.length : 1} className='px-2 py-1.5 border border-slate-300/70 dark:border-slate-700'>TOTAL</td>
                    {numCells(mode === 'detail' ? res.total : treeTotal, 'bg-amber-100/80 dark:bg-amber-500/15')}
                  </tr>
                )}
                {mode === 'detail' && detailBody.filter(b => b.sub || outline > 1).map(b => (b.sub ? (
                  <tr key={b.key} className='font-semibold bg-amber-50 dark:bg-amber-500/[0.08]'>
                    <td className='border border-slate-300/70 dark:border-slate-700' />
                    <td colSpan={detailDims.length} className='px-2 py-1.5 border border-slate-300/70 dark:border-slate-700'>SUBTOTAL · {b.label || '(blank)'}</td>
                    {numCells(b.row, 'bg-amber-50 dark:bg-amber-500/[0.08]')}
                  </tr>
                ) : (
                  <tr key={b.key} className='hover:bg-yellow-50 dark:hover:bg-slate-800/60'>
                    <td className='px-1.5 py-1.5 text-center text-slate-400 border border-slate-300/70 dark:border-slate-700 tabular-nums'>{(page - 1) * PAGE + b.n}</td>
                    {detailDims.map(k => (
                      <td key={k} title={DIMS_TITLE(b.row, k)} onDoubleClick={() => drillTo(k, b.row[k])}
                        className={`px-2 py-1.5 whitespace-nowrap border border-slate-300/70 dark:border-slate-700 cursor-pointer
                          ${k === 'FESTIVAL' ? 'max-w-[180px] truncate' : 'max-w-[160px] truncate'}`}>{dimText(b.row, k)}</td>
                    ))}
                    {numCells(b.row)}
                  </tr>
                )))}
                {mode === 'tree' && treeRows.map(t => {
                  if (t.loadingRow || t.moreRow) {
                    return (
                      <tr key={t.key}><td colSpan={1 + measures.length} className='px-2 py-1 text-slate-400 italic border border-slate-200 dark:border-slate-800' style={{ paddingLeft: 12 + t.depth * 18 }}>
                        {t.loadingRow ? 'loading…' : 'first 2,000 shown - filter to see the rest'}
                      </td></tr>
                    );
                  }
                  return (
                    <tr key={t.key} className={`hover:bg-yellow-50 dark:hover:bg-slate-800/60 ${t.depth === 0 ? 'font-semibold' : ''}`}>
                      <td className='py-1.5 pr-2 whitespace-nowrap border border-slate-300/70 dark:border-slate-700' style={{ paddingLeft: 6 + t.depth * 18 }}
                        title={DIMS_TITLE(t.row, t.k)}>
                        {t.leaf ? <span className='inline-block w-4' /> : (
                          <button type='button' onClick={() => toggle(t.path)} className='inline-grid place-items-center w-4 h-4 mr-1 rounded border border-slate-300 dark:border-slate-600 text-[10px] leading-none'>
                            {t.loading ? <Loader2 className='h-2.5 w-2.5 animate-spin' /> : (t.open ? '−' : '+')}
                          </button>
                        )}
                        <span className='text-[10px] text-slate-400 mr-1'>{LEVEL_NAME[t.k]}</span>
                        {dimText(t.row, t.k) || '(blank)'}
                      </td>
                      {numCells(t.row)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* footer */}
        <div className='shrink-0 px-3 py-2 flex flex-wrap items-center gap-2 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500'>
          {mode === 'detail' && res ? (
            <>
              <span>
                {res.count ? `${((page - 1) * PAGE + 1).toLocaleString('en-IN')}–${Math.min(page * PAGE, res.count).toLocaleString('en-IN')}` : '0'} of {res.count.toLocaleString('en-IN')}
                {' '}{detailDims.map(k => LEVEL_NAME[k].toLowerCase()).join(' › ')} rows · {detailDims.length + measures.length} columns · last query {res.ms} ms · double-click a cell to drill down
              </span>
              <div className='ml-auto flex items-center gap-1'>
                <button type='button' className={btn} disabled={page <= 1} onClick={() => setPage(1)}>« First</button>
                <button type='button' className={btn} disabled={page <= 1} onClick={() => setPage(p => p - 1)}>‹ Prev</button>
                <span className='px-1'>Page</span>
                <input value={pageInput} onChange={e => setPageInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') { const n = Math.min(pages, Math.max(1, parseInt(pageInput, 10) || 1)); setPage(n); } }}
                  className='h-8 w-14 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs' />
                <span className='px-1'>of {pages}</span>
                <button type='button' className={btn} disabled={page >= pages} onClick={() => setPage(p => p + 1)}>Next ›</button>
                <button type='button' className={btn} disabled={page >= pages} onClick={() => setPage(pages)}>Last »</button>
              </div>
            </>
          ) : mode === 'tree' ? (
            <span>Tree · {treeDims.map(k => LEVEL_NAME[k].toLowerCase()).join(' › ')} · click + to open a level · {measures.length} columns</span>
          ) : <span>…</span>}
        </div>
      </div>
    </div>
  );
}

function DIMS_TITLE(row, k) {
  const nm = row[`${k}__NM`];
  return nm ? `${row[k] ?? ''} · ${nm}` : String(row[k] ?? '');
}
