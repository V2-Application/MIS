/* The Auto Sale New result grid, shared by the Saved and Live pages: a totals
   strip, the server-side DataTable with Excel-style filters, and CSV export.
   `fetchPage(params)` and `fetchDistinct(col, search)` say where the rows come
   from (one run's month, or the approved month); `reloadKey` changes whenever
   that source does, which resets paging, sort and filters. */
import React, { useEffect, useMemo, useState } from 'react';
import { Download, RefreshCw, Maximize2, X, FileSpreadsheet } from 'lucide-react';
import toast from 'react-hot-toast';
import DataTable from './DataTable';
import { ajayColAlgo } from './ajayColAlgo';
import { pageCan, pageDenyTitle } from '../services/permGate';

const PAGE_SIZE = 100;
const NUM = new Set(['ASP', 'DISP_FIX', 'DISP_QTY', 'BGT_Q', 'BGT_V', 'BGT_PD', 'MTD_Q', 'MTD_V', 'L7_REV_PD',
  'L30_REV_PD', 'MTD_REV_PD', 'REF_LW', 'REF_BGT', 'REF_ALGO', 'REF_STR', 'AUTO_PD', 'AUTO_Q', 'AUTO_V', 'RXL_L',
  'STORE_AUTO_L', 'FINAL_V', 'FINAL_Q', 'L7_Q', 'L7_V', 'L7_GM_V', 'MTD_GM_V', 'L30_Q', 'L30_V', 'L30_GM_V',
  'APF', 'FINAL_DENSITY', 'STK_0001_Q', 'INT_FIX', 'AREA', 'MTD_AREA', 'L30_AREA',
  ...['L7', 'MTD', 'L30'].flatMap(b => [`${b}_AVG_V_PD`, `${b}_AVG_Q_PD`, `${b}_SALE_PSF`, `${b}_AUTO_FIX`, `${b}_ST_PSF`]),
  // AUTO SALE sheet columns (db-scripts/460)
  'BGT_SALE_V', 'BGT_SALE_Q', 'BGT_SALE_V_PD', 'BGT_SALE_Q_PD', 'LW_VS_REM', 'LW_GR_SALE_Q', 'BGT_FACTOR',
  'BGT_SALES_Q', 'AUTO_SALE_Q_PD', 'ALGO_SALES_Q', 'REM_BGT_SALE_Q', 'REM_BGT_SALE_Q_CAP', 'REM_BGT_SALE_V', 'UPC_REM_BGT_Q', 'UPC_REM_BGT_V',
  'FINAL_REM_AVG_Q', 'FINAL_REM_AVG_V', 'FINAL_MONTH_AVG_Q', 'FINAL_MONTH_AVG_V',
  // REM BGT SALE (Auto Sale Plan (Ajay), template BK..BN, 19-Nov-2026)
  'REM_BGT_V_TTL', 'REM_BGT_Q_TTL', 'REM_BGT_V_PD', 'REM_BGT_Q_PD',
  // sheet CL..CR (db-scripts/462)
  'TTL_REM_SALE_Q', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_Q', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL', 'SALE_V_RXL_CAP', 'SALE_Q_RXL_CAP',
  // Sub-Grid auto vs budget gap (05-Nov-2026, autoSaleGrid.js GAP_VIRT)
  'GAP_Q', 'GAP_V',
  // the Transfer In columns (Book1322.xlsx, 24-Oct-2026)
  'BGT_DISP_CL', 'CM1_DAYS', 'CM2_DAYS', 'COVER_SALE_QTY', 'MBQ', 'OP_STOCK', 'NT_ACT_QTY', 'NET_BGT_CF', 'CM_SALE',
  'CM1_SALE', 'CM2_SALE', 'TRF_IN_QTY', 'DC_MBQ', 'BGT_CL_STOCK', 'BGT_NT_ACT', 'NET_CL_STOCK', 'EXCESS', 'SHORT']);
const TRF_GROUP = new Set(['BGT_DISP_CL', 'CM1_DAYS', 'CM2_DAYS', 'COVER_SALE_QTY', 'MBQ', 'OP_STOCK', 'NT_ACT_QTY', 'NET_BGT_CF', 'CM_SALE',
  'CM1_SALE', 'CM2_SALE', 'TRF_IN_QTY', 'DC_MBQ', 'BGT_CL_STOCK', 'BGT_NT_ACT', 'NET_CL_STOCK', 'EXCESS', 'SHORT']);
// AUTO SALE sheet value columns, stored in lakhs (db-scripts/464)
export const LAKH_COLS = new Set(['REM_BGT_V_TTL', 'REM_BGT_V_PD', 'BGT_SALE_V', 'BGT_SALE_V_PD', 'AUTO_SALE_V_PD', 'REM_BGT_SALE_V', 'UPC_REM_BGT_V', 'FINAL_REM_AVG_V',
  'FINAL_MONTH_AVG_V', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL', 'SALE_V_RXL_CAP', 'GAP_V']);
/* The Columns picker groups (19-Oct-2026): tick a group to show / hide all of it, open it to
   pick single columns. Same blocks as the review template / the Info page. */
const ID_COLS = new Set(['MONTH_YEAR', 'MONTH_NO', 'ST_CD', 'ST_NM', 'OP_DATE', 'MTD_DAYS', 'L7_DAYS', 'REM_DAYS',
  'MNTH_DAYS', 'STAT', 'REV_STS', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN']);
const FIX_COLS = new Set(['ASP', 'APF', 'FINAL_DENSITY', 'STK_0001_Q', 'INT_FIX']);
const BGT_COLS = new Set(['BGT_SALE_V', 'BGT_SALE_Q', 'BGT_SALE_V_PD', 'BGT_SALE_Q_PD', 'BGT_FACTOR', 'BGT_SALES_Q',
  'REM_BGT_V_TTL', 'REM_BGT_Q_TTL', 'REM_BGT_V_PD', 'REM_BGT_Q_PD',
  'BGT_GR_PCT', 'FINAL_GR_PCT']);
const AUTO_COLS = new Set(['AUTO_SALE_Q_PD', 'AUTO_SALE_V_PD', 'LW_VS_REM', 'LW_GR_SALE_Q', 'ALGO_SALES_Q']);
const TTL_COLS = new Set(['TTL_REM_SALE_Q', 'TTL_REM_SALE_V', 'TTL_MONTH_SALE_Q', 'TTL_MONTH_SALE_V', 'BTM_UP_RXL',
  'SALE_V_RXL_CAP', 'SALE_Q_RXL_CAP']);
/* Sub-Grid: RXL-closed plan (SALE_*_RXL_CAP) - budget (BGT_SALE_*); + above budget, - short */
const GAP_COLS = new Set(['GAP_Q', 'GAP_Q_PCT', 'GAP_V', 'GAP_V_PCT']);
const gapTone = v => (Number(v) < 0 ? 'text-red-600 dark:text-red-400' : Number(v) > 0 ? 'text-emerald-600 dark:text-emerald-400' : '');
export const asnGroup = h => (TRF_GROUP.has(h) ? 'Transfer In'
  : GAP_COLS.has(h) ? 'Gap · auto vs budget'
  : ID_COLS.has(h) ? 'Store · category · days'
  : FIX_COLS.has(h) ? 'Fixture base'
    : h === 'AREA' || h.startsWith('L7_') ? 'Reference L-7'
      : h.startsWith('MTD_') ? 'Reference MTD'
        : h === 'RXL_L' || h.startsWith('L30_') ? 'Reference L-30'
          : /^REF_/.test(h) ? 'Reference picks'
            : BGT_COLS.has(h) ? 'Budget'
              : AUTO_COLS.has(h) ? 'Auto sale · LW GR · algo'
                : /^(REM_|UPC_|FINAL_)/.test(h) || h === 'NEW_REF' ? 'REM · FINAL'
                  : TTL_COLS.has(h) ? 'Totals · RXL close' : 'Other');
const fmt = (v, dp = 0) => (v == null || Number.isNaN(v) ? '—'
  : Number(v).toLocaleString('en-IN', { maximumFractionDigits: dp, minimumFractionDigits: dp }));

/* serverExport(params) (optional): the page streams the CSV from the server instead of building it here -
   params = { search, filters, sort, dir, cols }. Auto Sale Saved / Live pass it (24-Oct-2026). */
/* initialFilters / onFiltersReport (03-Nov-2026, AsnLevelViews): the header filters the grid opens
   with on each reloadKey, and a report of every change — so a level view can drill into Detail with
   its path as filters, and the trees can honour the filters set here. */
export default function AsnGrid({ fetchPage, fetchDistinct, reloadKey, pageId, fileName, emptyText = 'No rows.', groupOf = asnGroup, groupHeader = false, serverExport = null,
  initialFilters = null, onFiltersReport = null, tiles = null, showTiles = true, onlyCols = null, className = '' }) {
  /* showTiles / onlyCols (10-Nov-2026, Pipeline Saved): no Σ tile strip; onlyCols = the Compact view —
     just those columns, in that order (one the run does not have is skipped) */
  /* tiles (04-Nov-2026, Pipeline Purchase): [[label, column, decimals], ...] read from totals, else the Σ
     subtotals — in place of the Auto Sale tiles */
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [totals, setTotals] = useState(null);
  const [subtotals, setSubtotals] = useState(null);   // Σ row under the headers, when the route sends one
  const [page, setPage] = useState(1);
  const [headers, setHeaders] = useState([]);
  const [labels, setLabels] = useState(null);
  const [engineOld, setEngineOld] = useState(null);   // header names the route sends (Auto Sale Plan (Ajay): the template's row 3)
  /* numbers the server keeps empty on purpose: BP under the floor, and the base-month-only chain
     (REM / CAP / FINAL / TTL) on a projection row (db-scripts/493) - shown as NA, not 0 */
  const [naCols, setNaCols] = useState(() => new Set(['BGT_GR_PCT']));
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(null);
  const [colFilters, setColFilters] = useState({});
  const [visibleCols, setVisibleCols] = useState([]);
  const [fullscreen, setFullscreen] = useState(false);

  const params = (pg, o = {}) => {
    const s = o.search ?? search; const so = o.sort ?? sort; const cf = o.colFilters ?? colFilters;
    const p = { page: pg, limit: PAGE_SIZE };
    if (s && s.trim()) p.search = s.trim();
    if (so) { p.sort = so.key; p.dir = so.dir; }
    if (Object.keys(cf || {}).length) p.filters = JSON.stringify(cf);
    return p;
  };

  const load = async (pg = 1, o = {}) => {
    setLoading(true);
    try {
      const r = await fetchPage(params(pg, o));
      setRows(r.data.data || []);
      setTotal(r.data.total || 0);
      setTotals(r.data.totals || null);
      setSubtotals(r.data.subtotals || null);
      setPage(pg);
      if (r.data.columns?.length) setHeaders(r.data.columns);
      if (r.data.labels) setLabels(r.data.labels);
      if (r.data.engineOld) setEngineOld(r.data.engineOld);
      if (Array.isArray(r.data.naCols)) setNaCols(new Set(r.data.naCols));
    } catch (e) {
      setRows([]); setTotal(0); setTotals(null); setSubtotals(null);
      toast.error(e?.response?.data?.error || e.message || 'Could not load.');
    } finally { setLoading(false); }
  };

  useEffect(() => {
    const f = initialFilters || {};
    setSearch(''); setSort(null); setColFilters(f);
    load(1, { search: '', sort: null, colFilters: f });
  }, [reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const shownHeaders = useMemo(() => (onlyCols ? onlyCols.filter(c => headers.includes(c)) : headers), [headers, onlyCols]);
  /* Auto Sale Plan (Ajay) sends new engine names + engineOld (new -> old): formatting and groups go by the old name */
  const columns = useMemo(() => shownHeaders.map((key, i) => { const h = engineOld?.[key] || key; return ({
    key, label: `${labels?.[key] || key}${LAKH_COLS.has(h) ? ' (L)' : ''}`, sticky: i === 0, group: groupOf ? groupOf(h) : undefined,
    algo: engineOld ? ajayColAlgo(h) : undefined,   // Ajay: base / next month algo on header hover
    render: (v) => {
      if (GAP_COLS.has(h) && v != null) {
        const n = Number(v);
        const t = /PCT$/.test(h) ? `${n > 0 ? '+' : ''}${n.toFixed(1)}%`
          : h === 'GAP_V' ? `${n > 0 ? '+' : ''}${n.toLocaleString('en-IN', { maximumFractionDigits: 4 })}`
            : `${n > 0 ? '+' : ''}${fmt(n, Math.abs(n) < 100 ? 2 : 0)}`;
        return <span className={`font-medium ${gapTone(n)}`}>{t}</span>;
      }
      // numbers never show blank: an empty value is 0 (the server sends 0 too)
      if (v == null && naCols.has(h)) return 'NA';   // BP under the floor / base-month-only column on a later month
      if (v == null) return (LAKH_COLS.has(h) || NUM.has(h) || /_(PCT|DAYS|PD|FACTOR|REM)$/.test(h)) ? '0' : '—';
      if (LAKH_COLS.has(h)) return Number(v).toLocaleString('en-IN', { maximumFractionDigits: 4 });
      if (/GAP(_[QV])?_PCT$/.test(h)) return `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(1)}%`;   // MIS Disp vs Sale: already x100, signed
      if (h === 'GR_PCT' || h.endsWith('_GR_PCT') || h.endsWith('_GM_PCT') || h.endsWith('_ACH_PCT')) return `${(Number(v) * 100).toFixed(1)}%`;
      if (NUM.has(h)) { const n = Number(v); return fmt(n, Math.abs(n) < 100 ? 2 : 0); }
      return String(v);
    },
  }); }), [shownHeaders, naCols, groupOf, labels, engineOld]);

  /* fmt 'xlsx' (04-Nov-2026): Export Excel — the server streams the same filtered rows as .xlsx */
  const exportCsv = async (fmt = 'csv') => {
    if (!total) return;
    setExporting(fmt);
    if (serverExport) {
      try {
        const p = { cols: (visibleCols.length ? visibleCols.map(c => c.key) : shownHeaders).join(','), ...(fmt === 'xlsx' ? { fmt } : {}) };
        if (search && search.trim()) p.search = search.trim();
        if (sort) { p.sort = sort.key; p.dir = sort.dir; }
        if (Object.keys(colFilters || {}).length) p.filters = JSON.stringify(colFilters);
        const d = await serverExport(p);
        toast.success(`Export — ${Number(d?.rows || 0).toLocaleString('en-IN')} rows saved.`);
      } catch (e) { toast.error(e?.response?.data?.error || e.message || 'Export failed'); } finally { setExporting(false); }
      return;
    }
    try {
      const p = { ...params(1), all: true }; delete p.page; delete p.limit;
      const r = await fetchPage(p);
      const all = r.data.data || [];
      const hdrs = visibleCols.length ? visibleCols.map(c => c.key) : (onlyCols ? shownHeaders : (r.data.columns || headers));
      const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const csv = [hdrs.map(h => esc(labels?.[h] || h)).join(','), ...all.map(row => hdrs.map(h => esc(row[h] == null && naCols.has(h) ? 'NA' : row[h])).join(','))].join('\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = document.createElement('a'); a.href = url; a.download = fileName; a.style.display = 'none';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch { toast.error('Export failed'); } finally { setExporting(false); }
  };

  return (
    <div className={`${fullscreen
      ? 'fixed inset-0 z-50 bg-slate-50 dark:bg-gray-900 p-3 flex flex-col gap-1.5'
      : 'flex flex-col flex-1 min-h-[520px] gap-1.5'} ${className}`}>
      {showTiles && tiles && (totals || subtotals) && (
        <div className="shrink-0 grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 gap-1.5">
          {tiles.map(([k, key, dp]) => {
            const v = (totals || subtotals)[key];
            return (
              <div key={k} className="rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1">
                <div className="text-[9.5px] uppercase tracking-wide text-slate-400">{k}</div>
                <div className="text-xs font-semibold text-slate-800 dark:text-gray-100">{v == null ? '—' : fmt(v, dp)}</div>
              </div>
            );
          })}
        </div>
      )}
      {showTiles && !tiles && totals && (
        <div className={`shrink-0 grid grid-cols-2 sm:grid-cols-5 ${'GAP_V' in totals ? 'lg:grid-cols-12' : 'lg:grid-cols-10'} gap-1.5`}>
          {[['BGT SALE Q', totals.BGT_SALE_Q, 0], ['BGT SALE V (L)', totals.BGT_SALE_V, 2],
            ['MTD Q', totals.MTD_Q, 0], ['MTD V (L)', totals.MTD_V / 1e5, 1],
            ['FINAL MONTH AVG Q / day', totals.FINAL_MONTH_AVG_Q, 0],
            ['FINAL MONTH AVG V / day (L)', totals.FINAL_MONTH_AVG_V, 2],
            ['TTL MONTH SALE Q', totals.TTL_MONTH_SALE_Q, 0],
            ['TTL MONTH SALE V (L)', totals.TTL_MONTH_SALE_V, 1],
            ['SALE Q RXL CAP', totals.SALE_Q_RXL_CAP, 0],
            ['SALE V RXL CAP (L)', totals.SALE_V_RXL_CAP, 1],
            /* Sub-Grid only (the route sends GAP_*): plan vs budget */
            ...('GAP_V' in totals ? [
              ['GAP Q vs BGT', totals.GAP_Q, 0, totals.GAP_Q_PCT],
              ['GAP V vs BGT (L)', totals.GAP_V, 1, totals.GAP_V_PCT]] : [])]
            .map(([k, v, dp, pct]) => (
              <div key={k} className="rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-2 py-1">
                <div className="text-[9.5px] uppercase tracking-wide text-slate-400">{k}</div>
                <div className={`text-xs font-semibold ${pct === undefined ? 'text-slate-800 dark:text-gray-100' : gapTone(v)}`}>
                  {v == null ? '—' : `${pct !== undefined && Number(v) > 0 ? '+' : ''}${fmt(v, dp)}`}
                  {pct != null && <span className="ml-1 font-normal">({Number(pct) > 0 ? '+' : ''}{Number(pct).toFixed(1)}%)</span>}
                </div>
              </div>
            ))}
        </div>
      )}
      <div className="flex items-center justify-end gap-1.5 shrink-0">
        <span className="text-[11px] text-slate-400">{total ? `${total.toLocaleString()} rows` : ''}</span>
        <button title={!pageCan('export') ? pageDenyTitle('export') : undefined} onClick={() => exportCsv('csv')}
          disabled={!total || !!exporting || loading || !pageCan('export')}
          className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-lg border border-green-300 text-green-700 hover:bg-green-50 disabled:opacity-40 transition">
          {exporting === 'csv' ? <RefreshCw size={12} className="animate-spin" /> : <Download size={12} />}
          {exporting === 'csv' ? 'Exporting…' : 'Export CSV'}
        </button>
        {serverExport && (
          <button onClick={() => exportCsv('xlsx')} disabled={!total || !!exporting || loading || !pageCan('export')}
            title={!pageCan('export') ? pageDenyTitle('export') : 'The filtered rows and visible columns as .xlsx (a new sheet every 10 lakh rows)'}
            className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-lg border border-emerald-400 text-emerald-800 bg-emerald-50/50 hover:bg-emerald-50 disabled:opacity-40 transition">
            {exporting === 'xlsx' ? <RefreshCw size={12} className="animate-spin" /> : <FileSpreadsheet size={12} />}
            {exporting === 'xlsx' ? 'Exporting…' : 'Export Excel'}
          </button>
        )}
        <button onClick={() => setFullscreen(v => !v)}
          className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50 transition">
          {fullscreen ? <X size={12} /> : <Maximize2 size={12} />} {fullscreen ? 'Exit' : 'Full Screen'}
        </button>
        <button onClick={() => load(page)} className="p-1 rounded border border-slate-200 hover:bg-slate-50 transition" title="Refresh">
          <RefreshCw size={11} className={loading ? 'animate-spin text-blue-500' : 'text-slate-400'} />
        </button>
      </div>
      <DataTable
        fill serverSide groupHeader={groupHeader} headerTotals={subtotals}
        columns={columns} data={rows} total={total} page={page} limit={PAGE_SIZE}
        onPageChange={pg => load(pg)} loading={loading} pageId={pageId} emptyText={emptyText}
        sort={sort} onSortChange={(n) => { setSort(n); load(1, { sort: n }); }}
        colFilters={colFilters} onFiltersChange={(n) => { setColFilters(n); onFiltersReport?.(n); load(1, { colFilters: n }); }}
        onSearch={(s) => { setSearch(s); load(1, { search: s }); }}
        onVisibleColumnsChange={setVisibleCols}
        fetchColumnValues={(c, s) => fetchDistinct(c, s).then(r => r.data)}
      />
    </div>
  );
}
