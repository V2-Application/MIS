import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Play, Save, Users, Lock, CalendarRange, Filter, Database,
         Rows3, BarChart3, TrendingUp, Ruler } from 'lucide-react';
import toast from 'react-hot-toast';
import { expandSpace, SPACE_NOTE, spaceGroups, isSpace, SP_ALL, SP_ROW } from '../lib/daySpace';
import { copyText } from '../lib/clipboard';
import { getSfDayTrendParams, getSfDayTrendResult, getSfDayTrendValues, listSfDayTrendReports,
         saveSfDayTrendReport, deleteSfDayTrendReport } from '../services/api';
import MisConditions from '../components/MisConditions';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { condsToDef, condsFromDef, IN_OP } from '../lib/misConds';
import { dayTrendMeasConds } from '../lib/dayTrendConds';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { PickList, V2rPlantPicker } from './SfMisReports';
import SfMisDayTrend, { FilterPanel } from './SfMisDayTrend';
import SfDayRxlSummary, { RXL_SLUG, RXL_TITLE } from './SfDayRxlSummary';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — DAY WISE TREND REPORTS. The Inventory Reports card list and builder
   (SfInvReports.jsx), the UI the users already know, over the Day Wise Sale & Stock Trend. A
   report is a definition - Group by (in pick order), stock tags, sale measures, V2R plants, the
   stock-total mode, store-only, saved filters and a window of the last N days - stored in
   BRONZE.MIS_DAY_TREND_REPORT_DEF by ml-engine sf_day_trend_report.py. Opening one is the Day Wise
   Trend page locked to it; every run goes through that page's own engine, so the two cannot
   disagree. */

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => iso(new Date(Date.parse(d) + n * 864e5));
// The 1st of the month n months before / after 'YYYY-MM-DD'.
const monthStart = (d, n = 0) => {
  const [y, m] = String(d).split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}-01`;
};
// A report's window, as the card and the summary say it.
const windowText = (def) => (def?.period === 'month'
  ? `last ${def.months || 3} month(s)` : `last ${def?.days || 30} day(s)`);
const nFmt = (n) => (n === null || n === undefined || n === ''
  ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
const STOCK_TOTAL = { add: 'each tag + TOTAL', only: 'TOTAL only', off: 'each tag, no total' };

const blank = (meta) => ({
  name: '', slug: '', description: '', isShared: false, showInSidebar: true,
  definition: {
    group_by: meta?.defaultDims || ['ST_CD', 'VAR_ART'],
    stock_tags: meta?.defaultStockTags || ['0001', '0006'],
    measures: meta?.defaultMeasures || ['SALE_Q', 'SALE_V', 'GM_V'],
    filters: {}, v2r_plants: [], store_only: false, stock_total: 'add',
    days: meta?.defaultDays || 30,
    period: 'day', months: meta?.defaultMonths || 3,
  },
});

export function SfDayTrendReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const [meta, setMeta] = useState(null);
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');   // the list's search box - view state, never saved

  const reload = useCallback(() => listSfDayTrendReports(me)
    .then(({ data }) => setReports(data.reports || []))
    .catch(e => toast.error(e.response?.data?.detail || e.message)), [me]);

  useEffect(() => {
    setLoading(true);
    Promise.all([getSfDayTrendParams(), listSfDayTrendReports(me)])
      .then(([p, l]) => { setMeta(p.data); setReports(l.data.reports || []); })
      .catch(e => toast.error(e.response?.data?.detail || e.message))
      .finally(() => setLoading(false));
  }, [me]);

  const d = editing?.definition;
  const setDef = (k, v) => setEditing(e => ({ ...e, definition: { ...e.definition, [k]: v } }));
  const setFilter = (c, v) => setEditing(e => {
    const f = { ...(e.definition.filters || {}) };
    if (v.length) f[c] = v; else delete f[c];
    return { ...e, definition: { ...e.definition, filters: f } };
  });
  const measLabel = (m) => meta?.measureLabels?.[m] || m;
  const DEF_FIX = meta?.defaultAvgFixture ?? 22;   // the SPACE AVG FIXTURE default
  const dimGroups = useMemo(() => {
    const g = {};
    (meta?.dims || []).forEach(x => { g[x.label] = x.cols; });
    return g;
  }, [meta]);
  const allDims = useMemo(() => Object.values(dimGroups).flat(), [dimGroups]);
  const articleDims = useMemo(() => new Set(meta?.articleDims || []), [meta]);

  // The builder's window: the report's last N days ending on the latest loaded stock day - what
  // the value lists and the preview read, and what an opened report starts on.
  // Month mode: the latest loaded day's month (to date) and the N-1 months before it.
  const range = useMemo(() => {
    if (!meta?.latest || !d) return { period: 'day', from: '', to: '' };
    if (d.period === 'month') {
      const n = Math.max(1, Math.min(Number(d.months) || 3, (meta.maxMonths || 18) + 1));
      return { period: 'month', from: monthStart(meta.latest, -(n - 1)), to: meta.latest };
    }
    // "Last N days" = To - N, as Excel subtracts dates: 30 reads 31 days (user ask 2026-10-29).
    const n = Math.max(1, Math.min(Number(d.days) || 30, (meta.maxDays || 31) - 1));
    return { period: 'day', from: addDays(meta.latest, -n), to: meta.latest };
  }, [meta, d]);
  const isMonth = d?.period === 'month';
  // VERTICAL layout (26-Dec-2026): one row per date instead of one block of columns per date.
  const isVert = !isMonth && d?.layout === 'vertical';
  const vertMeas = meta?.verticalMeasures || [];
  const monthMeas = meta?.monthMeasures || ['SALE_Q', 'SALE_V', 'GM_V', 'DISCOUNT_V'];
  // The measures a definition actually carries: a month report keeps the plain sale ones only.
  const allMeas = expandSpace(d?.measures);
  const defMeas = isMonth ? allMeas.filter(m => monthMeas.includes(m) || SP_ROW.includes(m)) : isVert ? allMeas.filter(m => vertMeas.includes(m)) : allMeas;
  // The SPACE columns are their own section, one pick each - not in the day-wise Sale list.
  const saleMeas = defMeas.filter(m => !isSpace(m));
  const spaceMeas = defMeas.filter(isSpace);
  // SALE_OFFER - this report's own Sale list (the unselected ones hidden for this report only).
  const saleOffer = Array.isArray(d?.sale_offer) && d.sale_offer.length ? d.sale_offer : null;
  const saleOptions = (isMonth ? monthMeas : (meta?.measures || []))
    .filter(m => !isSpace(m) && (!isVert || vertMeas.includes(m)) && (!saleOffer || saleOffer.includes(m) || saleMeas.includes(m)));
  const setSpaceMeas = (v) => setDef('measures', [...allMeas.filter(m => !isSpace(m)), ...SP_ALL.filter(k => v.includes(k))]);

  const openEditor = (r) => {
    setPreview(null);
    const e = JSON.parse(JSON.stringify(r));
    e.filterCols = Object.keys(e.definition.filters || {});
    // The conditions panel edits one flat list; split back into dim_filters / col_filters on the
    // way out (outDef), the Inventory Reports way.
    e.condRows = condsFromDef({ dim_filters: e.definition.dim_filters, col_filters: e.definition.col_filters });
    setEditing(e);
  };
  // The definition as saved / previewed: condition rows split the MIS way, a dimension "is any of"
  // kept as a condition (the FILTERS bar owns `filters`).
  const outDef = () => {
    const { filters: f2, col_filters, dim_filters: df } = condsToDef(editing.condRows || [], allDims);
    return { ...d, layout: isVert ? 'vertical' : null, measures: defMeas, col_filters,
             dim_filters: [...df, ...Object.entries(f2).map(([col, vals]) => ({ col, op: IN_OP, vals }))] };
  };
  const duplicate = (r) => openEditor({ ...r, reportId: undefined, name: `${r.name} (copy)`, slug: '',
                                        isShared: false });

  const runPreview = async () => {
    setPreviewing(true);
    const od = outDef();
    try {
      const { data } = await getSfDayTrendResult({
        dim_conds: od.dim_filters.length ? od.dim_filters : null,
        meas_conds: od.col_filters.length ? od.col_filters : null,
        layout: isVert ? 'vertical' : null,
        period: range.period, from_date: range.from, to_date: range.to, group_by: d.group_by,
        stock_tags: d.stock_tags.length ? d.stock_tags : null,
        measures: defMeas.length ? defMeas : null,
        filters: Object.keys(d.filters || {}).length ? d.filters : null,
        v2r_plants: d.v2r_plants?.length ? d.v2r_plants : null,
        store_only: !!d.store_only, stock_total: d.stock_total || 'add', page: 1, limit: 50,
        avg_fixture: spaceMeas.length && d.avg_fixture !== '' ? (d.avg_fixture ?? null) : null,
      });
      setPreview(data);
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 12000 });
    } finally { setPreviewing(false); }
  };

  const save = async () => {
    if (!editing.name.trim()) return toast.error('Enter a report name');
    setBusy(true);
    try {
      const { data } = await saveSfDayTrendReport({ report_id: editing.reportId, name: editing.name, slug: editing.slug || null,
                                   description: editing.description, definition: outDef(), is_shared: !!editing.isShared,
                                   show_in_sidebar: editing.showInSidebar !== false, user: me });
      // The view is best-effort: the report is saved either way, so a failed view is a warning.
      if (data?.viewError) toast.error(`Saved, but the Snowflake view was not published: ${data.viewError}`, { duration: 12000 });
      else toast.success(data?.view ? `Saved · ${data.view}` : 'Saved');
      setEditing(null); setPreview(null);
      reload();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 10000 });
    } finally { setBusy(false); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete the day wise trend report "${r.name}"?`)) return;
    try {
      await deleteSfDayTrendReport(r.reportId, me);
      toast.success('Deleted');
      reload();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  const canManage = pageCan('manage');

  if (loading && !meta) return (
    <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>
  );

  /* ── card list ───────────────────────────────────────────────────────────── */
  if (!editing) {
    const q = query.trim().toLowerCase();
    const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
    const rxlHit = !q || `${RXL_TITLE} ${RXL_SLUG} rxl td mtd sales summary`.toLowerCase().includes(q);
    return (
      <div className="p-4 md:p-6 space-y-5">
        <ReportListHeader icon={CalendarRange} title="Day Wise Trend Reports"
          description={'Saved views of the Day Wise Sale & Stock Trend: the group by, stock tags, sale measures, filters '
            + 'and how many days or months back. Every open reads the last N loaded days (or months), so a saved report always follows the data.'}
          onNew={() => openEditor(blank(meta))}
          canNew={canManage} newTitle={canManage ? 'Start a new day wise trend report' : pageDenyTitle('manage')}
          query={query} onQuery={setQuery} count={reports.length} />

        {!reports.length && <ReportListEmpty>No day wise trend reports yet. <b>New report</b> starts one.</ReportListEmpty>}
        {reports.length > 0 && !shown.length && !rxlHit && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {/* Built-in (14-Dec-2026): the user's workbook DAY-WISE-RXL-TD-MTD-SALES-SUMMARY, in its own
              layout - one row per store per day, TD + MTD (ml-engine sf_day_rxl.py). Not a saved
              definition, so it has no edit / delete; it always shows unless the search hides it. */}
          {rxlHit && (
            <ReportCard report={{ name: RXL_TITLE, slug: RXL_SLUG, isShared: true, createdBy: 'built-in',
                                  description: 'Store x day, TD + MTD: LYSP, INC BGT, sale, GM, PSF, STR, fill rate, growth and achievement % - the DAY-WISE-RXL-TD-MTD-SALES-SUMMARY workbook.' }}
              href={`/sf-mis-day-trend-reports/${RXL_SLUG}`} icon={CalendarRange}
              chips={{ title: 'Rows', items: ['ST_CD', 'DATE'] }}
              facts={[['Window', 'report date\'s month (TD + MTD)'], ['Stock tags', '0001, 0006'],
                      ['Values', 'lakhs'], ['Layout', 'the Excel workbook']]}
              mine={false} canManage={false} denyTitle="Built-in report - it cannot be duplicated"
              onOpen={() => nav(`/sf-mis-day-trend-reports/${RXL_SLUG}`)}
              extraActions={(
                <button type="button" onClick={() => nav(`/sf-mis-day-trend-reports/${RXL_SLUG}?edit=1`)}
                  disabled={!pageCan('edit')} title={pageCan('edit') ? 'Edit - columns and fixed filters' : pageDenyTitle('edit')}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800 disabled:opacity-40">
                  <Pencil size={11} />
                </button>
              )}
              view="V2RETAIL.SILVER.VW_DT_DAY_WISE_RXL_SUMMARY"
              viewTitle="Published as V2RETAIL.SILVER.VW_DT_DAY_WISE_RXL_SUMMARY - the month of the latest loaded sale day. Click to copy" />
          )}
          {shown.map(r => {
            const def = r.definition || {};
            const nf = Object.keys(def.filters || {}).length;
            const nc = (def.dim_filters || []).length + (def.col_filters || []).length;
            return (
              <ReportCard key={r.reportId} report={r} href={`/sf-mis-day-trend-reports/${r.slug}`} icon={CalendarRange}
                chips={{ title: 'Group by', items: def.group_by || [] }}
                facts={[['Window', `${windowText(def)}${def.layout === 'vertical' ? ' · one row per date' : ''}`],
                        ['Stock tags', (def.stock_tags || []).join(', ') || 'none'],
                        ['Sale measures', (def.measures || []).length || 'none'],
                        ['Filters · Conditions', `${nf || 'none'} · ${nc || 'none'}`]]}
                mine={isMine(r.createdBy)} canManage={canManage}
                onOpen={() => nav(`/sf-mis-day-trend-reports/${r.slug}`)}
                onEdit={() => openEditor(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)}
                view={r.viewName}
                viewTitle={r.viewName && (def.layout === 'vertical'
                  ? `Published as ${r.viewName} — one row per date, up to the latest loaded day. Click to copy`
                  : def.period === 'month'
                  ? `Published as ${r.viewName} — M0 = the latest loaded day's month (to date), M1 the month before. Click to copy`
                  : `Published as ${r.viewName} — D0 = the latest loaded day, D1 the day before. Click to copy`)} />
            );
          })}
        </div>
      </div>
    );
  }

  /* ── builder ─────────────────────────────────────────────────────────────── */
  /* The MIS Reports frame (components/ReportBuilder.jsx): a section rail, the active section's
     pickers at full width, and the selection summary. Same pickers, same definition keys. */
  const deep = d.group_by.some(c => articleDims.has(c));
  const nFilters = Object.keys(d.filters || {}).length;
  const WIDE = 'sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';
  const maxDays = (meta?.maxDays || 31) - 1;   // last N days = To - N, so N + 1 day blocks
  const maxMonths = (meta?.maxMonths || 18) + 1;
  const sections = [
    { id: 'rows', label: 'Rows', icon: Rows3, count: d.group_by.length,
      hint: 'The grain of a row, in the order you pick it.',
      body: <PickList title="Group by" groups={dimGroups} value={d.group_by}
              onChange={v => setDef('group_by', v)} height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'stock', label: 'Stock', icon: Database, count: d.stock_tags.length + (d.v2r_plants || []).length,
      hint: "Two columns per tag, Q and V, inside every day's block.",
      body: (
        <div className="space-y-4">
          <PickList title="Stock tags" groups={{ '': meta?.stockTags || [] }} value={d.stock_tags}
            onChange={v => setDef('stock_tags', v)} height="max-h-[24rem]" cols={WIDE} />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl border border-gray-200 dark:border-gray-700 px-4 py-3 text-xs">
            <span className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">V2R plants</span>
              <V2rPlantPicker plants={meta?.v2rPlants || []} value={d.v2r_plants || []} onChange={v => setDef('v2r_plants', v)} />
            </span>
            {d.stock_tags.length > 1 && (
              <label className="flex items-center gap-1.5">
                <span className="text-gray-500">Stock columns</span>
                <select value={d.stock_total || 'add'} onChange={e => setDef('stock_total', e.target.value)}
                  className="border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1 bg-white dark:bg-gray-800">
                  {Object.entries(STOCK_TOTAL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            )}
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={!!d.store_only} onChange={e => setDef('store_only', e.target.checked)} />
              <span>ET stock: stores only <span className="text-gray-400">(columns only)</span></span>
            </label>
          </div>
        </div>) },
    { id: 'sale', label: 'Sale', icon: BarChart3, count: saleMeas.length,
      hint: isMonth
        ? "The month's own sale, summed over its days. The PSF / STR / AVG measures are day-window KPIs - Day reports only."
        : "The day's own sale, never a window. SALE-PSF / GP-PSF / STK-PSF and STR go in each day's block and get TD / L7D / L30D / MTD columns; AVG-* are those four windows only.",
      body: <PickList title="Sale measures" groups={{ '': saleOptions }} value={saleMeas}
              footer={(
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {saleOffer ? (<>
                    <span className="text-gray-500">This report lists only its {saleOptions.length} measure(s) - the other reports keep the full list.</span>
                    <button type="button" onClick={() => setDef('sale_offer', null)}
                      className="px-2 py-1 rounded-lg border border-gray-300 dark:border-gray-600 font-semibold text-cyan-700 dark:text-cyan-300 hover:bg-gray-50 dark:hover:bg-gray-700">Show all measures</button>
                  </>) : (
                    <button type="button" disabled={!saleMeas.length} onClick={() => setDef('sale_offer', saleMeas)}
                      className="px-2 py-1 rounded-lg border border-gray-300 dark:border-gray-600 font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40">
                      Hide unselected (this report only)</button>
                  )}
                  <span className="text-gray-400">Saved with the report.</span>
                </div>)}
              labelOf={measLabel}
              onChange={v => setDef('measures', [...(isMonth ? allMeas.filter(x => !monthMeas.includes(x) && !isSpace(x)) : []), ...v, ...allMeas.filter(isSpace)])}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'space', label: 'Space', icon: Ruler, count: spaceMeas.length,
      hint: 'Pick each column on its own: AVG FIXTURE / AVG DENSITY / PER PC AREA once per row after the Group by columns, and five day-wise columns at the start of every day block.',
      body: <PickList title="Space columns" groups={isVert ? Object.fromEntries(Object.entries(spaceGroups(false)).map(([g, ks]) => [g, ks.filter(k => vertMeas.includes(k))]).filter(([, ks]) => ks.length)) : spaceGroups(isMonth)} value={spaceMeas} onChange={setSpaceMeas}
              labelOf={measLabel} height="max-h-[30rem]" cols={WIDE} note={SPACE_NOTE}
              footer={(
                <div className="space-y-2 text-xs">
                  {spaceMeas.length > 0 && (
                    <label className="flex items-center gap-2">
                      <span className="font-semibold text-gray-600 dark:text-gray-300">AVG FIXTURE</span>
                      <input type="number" min="0" step="any" value={d.avg_fixture ?? DEF_FIX}
                        onChange={e => setDef('avg_fixture', e.target.value === '' ? '' : Number(e.target.value))}
                        className="w-20 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1 bg-white dark:bg-gray-800" />
                      <span className="text-gray-400">{(d.group_by || []).includes('ST_CD')
                        ? 'ST_CD is in Group by: each store uses its own AVG_AREA_PER_FIX (store master); this number only where that is 0'
                        : `default ${DEF_FIX}`}</span>
                    </label>
                  )}
                  <p className="text-gray-500">{SPACE_NOTE}</p>
                </div>)} /> },
    { id: 'days', label: 'Window', icon: CalendarRange, count: 0,
      hint: 'Day or Month output, and how far back - always ending on the latest loaded day.',
      body: (
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-gray-600 dark:text-gray-300">Output by</span>
            <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs font-semibold">
              {[['month', 'Month'], ['day', 'Day']].map(([g, l]) => (
                <button key={g} type="button" onClick={() => setDef('period', g)}
                  className={`px-3 py-2 ${(d.period || 'day') === g ? 'bg-cyan-600 text-white' : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{l}</button>
              ))}
            </div>
          </div>
          {isMonth ? (
            <label className="flex flex-wrap items-center gap-2">
              <span className="text-gray-600 dark:text-gray-300">Last</span>
              <input type="number" min={1} max={maxMonths} value={d.months || 3}
                onChange={e => setDef('months', Math.max(1, Math.min(Number(e.target.value) || 1, maxMonths)))}
                className="w-20 h-9 border border-gray-300 dark:border-gray-600 rounded-lg px-3 bg-white dark:bg-gray-800" />
              <span className="text-gray-600 dark:text-gray-300">months (1 – {maxMonths}, the running month to date)</span>
              <span className="text-xs text-gray-400">currently {range.from.slice(0, 7)} → {range.to.slice(0, 7)}</span>
            </label>
          ) : (
            <label className="flex flex-wrap items-center gap-2">
              <span className="text-gray-600 dark:text-gray-300">Last</span>
              <input type="number" min={1} max={maxDays} value={d.days}
                onChange={e => setDef('days', Math.max(1, Math.min(Number(e.target.value) || 1, maxDays)))}
                className="w-20 h-9 border border-gray-300 dark:border-gray-600 rounded-lg px-3 bg-white dark:bg-gray-800" />
              <span className="text-gray-600 dark:text-gray-300">days (1 – {maxDays})</span>
              <span className="text-xs text-gray-400">currently {range.from} → {range.to}</span>
            </label>
          )}
          {!isMonth && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-gray-600 dark:text-gray-300">Layout</span>
              <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs font-semibold">
                {[[null, 'Days side by side'], ['vertical', 'Vertical (one row per date)']].map(([g, l]) => (
                  <button key={l} type="button" onClick={() => setDef('layout', g)}
                    className={`px-3 py-2 ${isVert === (g === 'vertical') ? 'bg-cyan-600 text-white' : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>{l}</button>
                ))}
              </div>
              {isVert && <span className="text-xs text-gray-500">Adds a DATE column. Dates with no stock and no sale are left out, and the TD / L7D / L30D / MTD columns are not available.</span>}
            </div>
          )}
          {isMonth && (
            <p className="text-xs text-gray-500">
              One block per calendar month: sale is the month's total, stock the month's daily
              readings added up. Before Apr-2026 SAP kept only the month-end reading, so those months
              hold one day of stock.
            </p>
          )}
        </div>) },
  ];
  const drop = (k) => (o) => setDef(k, (d[k] || []).filter(x => x !== o));
  const summary = [
    { key: 'group_by', sec: 'rows', title: 'Group by', items: d.group_by, remove: drop('group_by') },
    { key: 'stock_tags', sec: 'stock', title: 'Stock tags', items: d.stock_tags, remove: drop('stock_tags') },
    { key: 'v2r_plants', sec: 'stock', title: 'V2R plants', items: d.v2r_plants || [], remove: drop('v2r_plants') },
    { key: 'measures', sec: 'sale', title: 'Sale', items: saleMeas, labelOf: measLabel, remove: drop('measures') },
    ...(spaceMeas.length ? [{ key: 'space', sec: 'space', title: 'Space', items: spaceMeas, labelOf: measLabel,
      remove: (o) => setSpaceMeas(spaceMeas.filter(x => x !== o)) }] : []),
  ];
  const closeEditor = () => { setEditing(null); setPreview(null); };
  return (
    <div className="p-4 md:p-6 space-y-4">
      <BuilderHeader listLabel="Day Wise Trend Reports" onBack={closeEditor}
        crumb={editing.reportId ? 'Edit report' : 'New report'} icon={TrendingUp}
        title={editing.name || (editing.reportId ? 'Edit report' : 'New report')}
        subtitle={`Pick what each row is, the stock tags and the sale measures - ${isVert ? 'one row per date' : `one block of columns per ${isMonth ? 'month' : 'day'}`}.`} />
      <BuilderIdentity value={editing} onChange={setEditing}
        namePlaceholder="e.g. Store × Maj-Cat 30-day trend" slugPlaceholder="store-majcat-trend" />
      <BuilderFrame sections={sections} summary={summary} />

      {/* ── FILTERS ── a value list per dimension, saved with the report. */}
      <BuilderCard title="Filters" icon={Filter}
        aside={(
          <select value="" onChange={e => { const c = e.target.value; if (c) setEditing(x => ({ ...x, filterCols: [...(x.filterCols || []), c] })); }}
            className="text-[11px] px-2 py-1 rounded-full border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800">
            <option value="">+ add a filter</option>
            {allDims.filter(c => !(editing.filterCols || []).includes(c)).map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        )}>
        {!nFilters && !(editing.filterCols || []).length && (
          <p className={`text-[11px] ${deep ? 'text-amber-600' : 'text-gray-400'}`}>
            {deep
              ? 'none — this grain is one row per article, so an unfiltered open is refused; the reader then adds a filter on the page (or a dump splits by store).'
              : 'none — the report returns every row. A filter narrows it for everyone who opens it.'}
          </p>
        )}
        {(editing.filterCols || []).length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {editing.filterCols.map(c => (
              <FilterPanel key={c} dim={c} range={range} filters={d.filters || {}}
                value={d.filters?.[c] || []} onChange={v => setFilter(c, v)}
                onRemove={() => { setFilter(c, []); setEditing(e => ({ ...e, filterCols: e.filterCols.filter(x => x !== c) })); }} />
            ))}
          </div>
        )}
      </BuilderCard>

      {/* ── CONDITIONS ── the MIS Reports panel: any dimension (grouped or not), or one number per
          row - a sale measure's window total, or a stock tag on the last day. */}
      <MisConditions
        rows={editing.condRows || []}
        onChange={rows => setEditing(e => ({ ...e, condRows: rows }))}
        groupedDims={d.group_by}
        offBy={Object.entries(dimGroups).map(([g, cs]) => [g, cs.filter(c => !d.group_by.includes(c))]).filter(([, cs]) => cs.length)}
        measures={isVert ? [] : dayTrendMeasConds(d.stock_tags, defMeas)}
        loadValues={(col) => getSfDayTrendValues({ dim: col, period: range.period, from_date: range.from, to_date: range.to,
                                                   filters: d.filters || {} }).then(r => r.data.values || [])}
        valuesKey={`${range.period}|${range.from}|${range.to}`}
        note="kept with the report — applied on every open, export and scheduled dump"
        emptyText="No conditions — the report returns every row. A condition may name any dimension (grouped or not), a sale measure's total over the window (SALE-Q greater than 0), or a stock tag on the last day (0001-STK-Q greater than 0)." />

      <BuilderFooter isShared={editing.isShared} onShared={v => setEditing({ ...editing, isShared: v })}
        showInSidebar={editing.showInSidebar} onSidebar={v => setEditing({ ...editing, showInSidebar: v })}
        onCancel={closeEditor} onSave={save} saving={busy} existing={!!editing.reportId}
        saveTitle="Save the report">
        <button onClick={runPreview}
          disabled={previewing || !canManage || !d.group_by.length || !d.stock_tags.length || !defMeas.length}
          title={canManage ? `Run on ${range.from} → ${range.to}, first 50 rows` : pageDenyTitle('manage')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          {previewing ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Preview
        </button>
      </BuilderFooter>

      {preview && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs text-gray-500">
            Preview · {range.from} → {range.to} · {preview.rows.length} of {nFmt(preview.total)} row(s)
          </div>
          <div className="overflow-auto" style={{ maxHeight: '50vh' }}>
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 dark:bg-gray-900">
                <tr>{preview.columns.map((c, j) => (
                  <th key={c} className={`px-2 py-2 whitespace-nowrap font-semibold border-b border-gray-200 dark:border-gray-700 ${j < preview.dims.length ? 'text-left' : 'text-right'}`}>{c}</th>
                ))}</tr>
              </thead>
              <tbody>
                {preview.rows.map((row, i) => (
                  <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                    {row.map((v, j) => (
                      <td key={j} className={`px-2 py-1 whitespace-nowrap ${j < preview.dims.length ? '' : 'text-right tabular-nums'}`}>
                        {v === '' || v === null ? (j < preview.dims.length ? '—' : '·') : (j < preview.dims.length || Number.isNaN(Number(v)) ? v : nFmt(v))}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

/* A saved report, opened: the Day Wise Trend page locked to its definition. */
export function SfDayTrendReportView() {
  const { slug } = useParams();
  if (slug === RXL_SLUG) return <SfDayRxlSummary />;
  return <SavedDayTrendReportView slug={slug} />;
}

function SavedDayTrendReportView({ slug }) {
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfDayTrendReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(e.response?.data?.detail || e.message); setRep(null); });
  }, [slug, me]);
  const key = useMemo(() => (rep ? `${rep.reportId}:${rep.updatedAt}` : ''), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No day wise trend report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-mis-day-trend-reports" className="text-sky-600 hover:underline">Back to Day Wise Trend Reports</Link>
    </div>
  );
  return <SfMisDayTrend key={key} report={rep} />;
}
