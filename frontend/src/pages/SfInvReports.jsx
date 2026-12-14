import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Play, Save, Users, Lock, Rows3, Filter, X, Database,
         Download, FileSpreadsheet, BarChart3, LayoutGrid, CalendarRange, Warehouse } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfInvReportCatalogue, listSfInvReports, saveSfInvReport, deleteSfInvReport,
         runSfInvReport, startInvBook, misDumpStatus, downloadMisBook } from '../services/api';
import MisBookSheets from '../components/MisBookSheets';
import { sheetRow, sheetsProblem } from '../lib/misBook';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { copyText } from '../lib/clipboard';
import { PickList } from './SfMisReports';

import MisConditions from '../components/MisConditions';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { condsToDef, condsFromDef, IN_OP } from '../lib/misConds';
import SfVertInvArt from './SfVertInvArt';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — INVENTORY REPORTS. The MIS -> Reports card list and builder (SfMisReports.jsx),
   the UI the users already know, over the Vertical Inventory (Article) slice instead of the day-wise
   sale / stock facts. A report is a definition - Group by (in pick order), measures, saved filters,
   units - stored in BRONZE.MIS_INV_REPORT_DEF by ml-engine sf_inv_report.py; opening one is the
   Vertical Inventory (Article) page locked to it, and the Dump Scheduler's "Inventory Report" kind
   writes it to a folder on a cron. */

const DIM_LABEL = { ST_CD: 'Plant', ART: 'ARTICLE' };
const PM = 'PM:';
// Store / product-master columns read by name - the Group-by panel's group heading says which master.
const dimLabel = (d) => DIM_LABEL[d] || (d.startsWith(PM) || d.startsWith('SM:') ? d.slice(3) : d);
const same = (v) => v;
// Filters picked on their own builder tab (Scope / SLOC), so the "+ add a filter" bar leaves them out.
const OWN_TAB_FILTERS = ['ART_TYPE', 'SLOC'];

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

const blank = () => ({
  name: '', slug: '', description: '', isShared: false, showInSidebar: true,
  definition: { group_by: ['ST_CD', 'MJ'], measures: ['OP_Q', 'IN_Q', 'OUT_Q', 'CL_Q', 'NEG_Q'],
                filters: {}, units: 'kl' },
});

/* PLAN month tokens (sf_vert_inv_art.PLAN_REL): PM / CM / CM1..CM11, relative to the as-of date the
   report reads, so a saved report rolls forward by itself. Shown with the month they name today. */
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const planMonthLabel = (t, asOf) => {
  const rel = t === 'PM' ? 'CM-1' : t === 'CM' ? 'CM' : /^CM\d+$/.test(t) ? `CM+${t.slice(2)}` : t;
  const base = asOf ? new Date(`${asOf}T00:00:00`) : new Date();
  const k = t === 'PM' ? -1 : /^CM\d*$/.test(t) ? Number(t.slice(2) || 0) : null;
  if (k === null) return rel;
  const m = base.getFullYear() * 12 + base.getMonth() + k;
  return `${rel} · ${MON[m % 12]}-${String(Math.floor(m / 12)).slice(2)}`;
};

const fmtNum = (c, v, units) => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  // A father / child report's share of the father: a percentage, never scaled by K · Lakh.
  if (c.endsWith('_PCT')) return `${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  if (c === 'MAP') return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const kl = units === 'kl';
  const x = kl ? n / (c.endsWith('_Q') ? 1000 : 100000) : n;
  return x.toLocaleString('en-IN', { minimumFractionDigits: kl ? 3 : 0, maximumFractionDigits: kl ? 3 : 0 });
};

export function SfInvReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const [cat, setCat] = useState(null);
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');   // the list's search box - view state, never saved
  /* MULTI-REPORT WORKBOOK - the MIS Reports page's, over inventory reports. One row per ticked card,
     { slug, sheet, format }, row order = tab order. ONE as-of day for every tab (blank = the latest
     ET reading, pinned by the first sheet so the book cannot straddle two loads) and one units
     choice ('' = each report keeps its own). */
  const [bookSheets, setBookSheets] = useState([]);
  const picked = bookSheets.map(r => r.slug);
  const [book, setBook] = useState({ asOf: '', units: '', name: '' });
  const [bookBusy, setBookBusy] = useState(false);

  const togglePick = (r) => setBookSheets(p => (p.some(x => x.slug === r.slug)
    ? p.filter(x => x.slug !== r.slug) : [...p, sheetRow(r)]));

  /* A server job, polled, then collected once: several inventory reports over the whole estate run
     longer than any proxy holds a request open. */
  const exportBook = async () => {
    if (!picked.length) return;
    const bad = sheetsProblem(bookSheets);
    if (bad) { toast.error(bad); return; }
    setBookBusy(true);
    const t = toast.loading(`Starting a workbook of ${picked.length} report(s)…`);
    try {
      const { data } = await startInvBook({ sheets: bookSheets, as_of: book.asOf || null,
                                            units: book.units, book_name: book.name.trim() });
      const jobId = data.jobId;
      for (let i = 0; i < 1200; i++) {
        await new Promise(r => setTimeout(r, 3000));
        let j;
        try { ({ data: j } = await misDumpStatus(jobId)); } catch { continue; }
        if (j.status === 'done') {
          toast.loading('Downloading…', { id: t });
          const resp = await downloadMisBook(jobId);
          const cd = resp.headers?.['content-disposition'] || '';
          const fname = (/filename="([^"]+)"/.exec(cd) || [])[1] || 'INV_REPORTS.xlsx';
          const url = URL.createObjectURL(resp.data);
          const a = document.createElement('a');
          a.href = url; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 20000);
          toast.success(`${j.sheets ?? picked.length} sheet(s), ${(j.rows ?? 0).toLocaleString('en-IN')} row(s)`,
                        { id: t, duration: 8000 });
          if (j.errors?.length) {
            toast(j.errors.slice(0, 4).join('\n'), { icon: '\u26a0\ufe0f', duration: 15000 });
          }
          return;
        }
        if (j.status === 'failed') {
          toast.error(j.error || 'Workbook failed', { id: t, duration: 12000 });
          return;
        }
        toast.loading(j.status === 'queued'
          ? 'Queued behind another dump…'
          : `Sheet ${Math.min((j.done || 0) + 1, j.total || picked.length)} of ${j.total || picked.length}`
            + `${j.current ? ` — ${j.current}` : ''}`, { id: t });
      }
      toast('Still building after an hour — try fewer reports.', { id: t, duration: 10000 });
    } catch (e) {
      let msg = e.response?.data?.error || e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* keep */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setBookBusy(false); }
  };

  const reload = useCallback(() => listSfInvReports(me)
    .then(({ data }) => setReports(data.reports || []))
    .catch(e => toast.error(e.response?.data?.detail || e.message)), [me]);

  useEffect(() => {
    setLoading(true);
    Promise.all([getSfInvReportCatalogue(), listSfInvReports(me)])
      .then(([c, l]) => { setCat(c.data); setReports(l.data.reports || []); })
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
  const labels = cat?.labels || {};
  const measLabel = (m) => labels[m] || m;

  /* The editor keeps two things the definition does not hold as such: the CONDITION ROWS the
     MIS panel edits (one flat list; split into dim_filters / col_filters on the way out) and which
     columns the FILTERS bar shows (an added column with nothing ticked yet is still on screen). */
  const openEditor = (r) => {
    setPreview(null);
    const e = JSON.parse(JSON.stringify(r));
    e.condRows = condsFromDef({ dim_filters: e.definition.dim_filters, col_filters: e.definition.col_filters });
    e.filterCols = Object.keys(e.definition.filters || {}).filter(c => !OWN_TAB_FILTERS.includes(c));
    setEditing(e);
  };
  const allDims = useMemo(() => Object.values(cat?.dims || {}).flat(), [cat]);
  // The definition as it will be saved / previewed: the condition rows split the MIS way, with a
  // dimension "is any of" row kept as a condition (the FILTERS bar owns `filters`).
  const outDef = () => {
    const { filters: f2, col_filters, dim_filters: df } = condsToDef(editing.condRows || [], allDims);
    return { ...d, col_filters,
             dim_filters: [...df, ...Object.entries(f2).map(([col, vals]) => ({ col, op: IN_OP, vals }))] };
  };
  const duplicate = (r) => openEditor({ ...r, reportId: undefined, name: `${r.name} (copy)`, slug: '',
                                        isShared: false });

  const runPreview = async () => {
    setPreviewing(true);
    try {
      const { data } = await runSfInvReport({ definition: outDef(), limit: 50 });
      setPreview(data);
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 10000 });
    } finally { setPreviewing(false); }
  };

  const save = async () => {
    if (!editing.name.trim()) return toast.error('Enter a report name');
    setBusy(true);
    try {
      const { data: saved } = await saveSfInvReport({ report_id: editing.reportId, name: editing.name, slug: editing.slug || null,
                              description: editing.description, definition: outDef(), is_shared: !!editing.isShared,
                              show_in_sidebar: editing.showInSidebar !== false, user: me });
      if (saved?.viewSync && !saved.viewSync.ok) {
        toast(`Saved, but the Snowflake view ${saved.viewSync.view} could not be published: ${saved.viewSync.error}`,
              { icon: '⚠️', duration: 12000 });
      } else {
        toast.success(saved?.viewSync?.view ? `Saved — published as ${saved.viewSync.view}` : 'Saved');
      }
      setEditing(null); setPreview(null);
      reload();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 10000 });
    } finally { setBusy(false); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete the inventory report "${r.name}"?`)) return;
    try {
      await deleteSfInvReport(r.reportId, me);
      toast.success('Deleted');
      reload();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  const canManage = pageCan('manage');

  if (loading && !cat) return (
    <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />
      loading — the first open of a date builds it (~60 s)…</div>
  );

  /* ── card list ───────────────────────────────────────────────────────────── */
  if (!editing) {
  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={Rows3} title="Inventory Reports"
        description={'Choose what to group by and which measures to show over the Vertical Inventory (Article) stock - '
          + 'opening, IN / OUT, closing and negative stock by plant, article and storage location. Every run reads the '
          + 'stock of the chosen as-of date, so a saved report always follows the data.'}
        onNew={() => openEditor(blank())}
        canNew={canManage} newTitle={canManage ? 'Start a new inventory report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />

      {!reports.length && <ReportListEmpty>No inventory reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

      {reports.length > 0 && (
        <div className={`sticky top-0 z-20 rounded-2xl border shadow-sm px-4 py-2.5 flex flex-wrap items-end gap-3 text-xs ${picked.length
          ? 'border-sky-300 bg-sky-50 dark:border-sky-800 dark:bg-sky-950/60'
          : 'border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900'}`}>
          <div className="flex items-center gap-2 self-center">
            <FileSpreadsheet size={15} className="text-sky-600" />
            <span className="font-semibold">
              {picked.length ? `${picked.length} report(s) → one workbook, a sheet each` : 'Tick reports to export them into one workbook'}
            </span>
            <button type="button"
              onClick={() => setBookSheets(p => [...p, ...reports.filter(r => !p.some(x => x.slug === r.slug)).map(r => sheetRow(r))])}
              className="text-sky-600 hover:underline">All</button>
            {picked.length > 0 && (
              <button type="button" onClick={() => setBookSheets([])} className="text-gray-500 hover:underline">Clear</button>
            )}
          </div>
          {picked.length > 0 && (<>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">As of (blank = latest)</span>
              <input type="date" value={book.asOf}
                onChange={e => setBook(b => ({ ...b, asOf: e.target.value }))}
                className="border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">Units</span>
              <select value={book.units} onChange={e => setBook(b => ({ ...b, units: e.target.value }))}
                className="border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900">
                <option value="">Each report's own</option>
                <option value="kl">K · Lakh</option>
                <option value="raw">pcs / Rs</option>
              </select>
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">Workbook name</span>
              <input value={book.name} placeholder="INV_REPORTS"
                onChange={e => setBook(b => ({ ...b, name: e.target.value }))}
                className="w-40 border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900" />
            </label>
            <button type="button" onClick={exportBook} disabled={bookBusy || !pageCan('export')}
              title={pageCan('export') ? undefined : pageDenyTitle('export')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
              {bookBusy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
              Export workbook
            </button>
            <div className="basis-full">
              <MisBookSheets kind="inv" rows={bookSheets} onChange={setBookSheets} reports={reports} compact />
            </div>
            <span className="basis-full text-[10px] text-gray-500">
              Tabs are written top to bottom — ▲▼ reorders, and the number on each card follows. Every
              tab reads the same as-of day. Format uses that report's own uploaded template. Each report
              is exported whole, as saved. To put this on a timer, use Dump Scheduler → Inventory Report
              and pick several reports.
            </span>
          </>)}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          const nf = Object.keys(def.filters || {}).length;
          const nc = (def.dim_filters || []).length + (def.col_filters || []).length;
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-mis-inv-reports/${r.slug}`} icon={Rows3}
              chips={{ title: 'Group by', items: (def.group_by || []).map(dimLabel) }}
              facts={[['Measures', (def.measures || []).map(measLabel).join(', ') || 'none'],
                      ['Grid', (def.grid || []).map(dimLabel).join(', ') || 'none'],
                      ['Plan', (def.plan_measures || []).length
                        ? `${def.plan_measures.join(', ')} · ${(def.plan_months || []).join(', ')}` : 'none'],
                      ['Filters · Conditions', `${nf || 'none'} · ${nc || 'none'}`],
                      ['Units', def.units === 'raw' ? 'pcs / Rs' : 'K · Lakh']]}
              mine={isMine(r.createdBy)} canManage={canManage}
              onOpen={() => nav(`/sf-mis-inv-reports/${r.slug}`)}
              onEdit={() => openEditor(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)}
              onSelect={() => togglePick(r)} selected={picked.includes(r.slug)} selIndex={picked.indexOf(r.slug)}
              view={r.view} viewTitle={r.view && `Published as ${r.view} (latest built as-of date) — click to copy`} />
          );
        })}
      </div>
    </div>
  );
  }

  /* ── builder ─────────────────────────────────────────────────────────────── */
  /* The MIS Reports frame (components/ReportBuilder.jsx): a section rail, the active section's
     picker at full width, and the selection summary. Same pickers, same definition keys. */
  const nFilters = Object.values(d.filters || {}).reduce((n, v) => n + v.length, 0);
  const WIDE = 'sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';
  const gridGroups = Object.fromEntries(Object.entries(cat.dims || {})
    .map(([g, cs]) => [g, cs.filter(c => !d.group_by.includes(c))]).filter(([, cs]) => cs.length));
  const gridSel = (d.grid || []).filter(c => !d.group_by.includes(c));
  const artSel = d.filters?.ART_TYPE || [];
  const planSel = d.plan_measures || [];
  const gridMvgr = gridSel.includes(cat.planSubDim);
  const planHint = gridSel.length
    ? 'Optional. The fabric-MVGR plan (VW_MTF_SALE_DISP_MVGR) shown in the M_FAB_MAIN_MVGR_1 block of the grid. Each month adds a column per KPI.'
    : 'Optional. The Transfer-In plan (VW_MTF_SALE_DISP_MAJ_CAT, store × MAJ_CAT) beside the stock - on the main SLOC row (0001) of each store × MAJ_CAT, or a row of its own where there is no stock. Each month adds a column per KPI.';
  const planWarn = !planSel.length ? ''
    : !(d.plan_months || []).length ? 'Pick at least one month.'
    : gridSel.length && !gridMvgr ? 'A grid report needs M_FAB_MAIN_MVGR_1 as a grid column for plan KPIs.' : '';
  const artOpts = cat.options?.ART_TYPE || [];
  // SLOC list is read from the as-of day's stock (catalogue options), so a new SLOC shows on its own.
  const slocSel = d.filters?.SLOC || [];
  const slocOpts = cat.options?.SLOC || [];
  const sections = [
    { id: 'rows', label: 'Rows', icon: Rows3, count: d.group_by.length,
      hint: 'What one row of the report is. Columns appear in the order you pick them; stock is summed over everything not picked.',
      body: <PickList title="Group by" groups={cat.dims} value={d.group_by} labelOf={dimLabel}
              onChange={v => setDef('group_by', v)} height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'measures', label: 'Measures', icon: BarChart3, count: d.measures.length,
      hint: 'The stock movement columns - opening, in, out, closing and negative closing, in quantity and value.',
      body: <PickList title="Measures" groups={{ '': cat.measures }} value={d.measures} labelOf={measLabel}
              onChange={v => setDef('measures', v)} height="max-h-[30rem]" cols="sm:grid-cols-2" /> },
    /* FATHER / CHILD: Group by is the father (e.g. Plant x MJ); each grid column adds a block of
       child rows under every father - "HA10 M_JEANS CLR WHT", "HA10 M_JEANS M_FIT LOOSE_FIT" -
       with a TOTAL row per father and a share % per measure. */
    { id: 'grid', label: 'Grid (child rows)', icon: LayoutGrid, count: gridSel.length,
      hint: 'Optional. Each column picked here becomes a block of rows under every Group-by row, with a TOTAL row and a share %.',
      body: <PickList title="Grid (child rows)" groups={gridGroups} value={gridSel} labelOf={dimLabel}
              onChange={v => setDef('grid', v)} height="max-h-[30rem]" cols={WIDE} /> },
    /* PLAN KPIs: the Transfer-In monthly plan beside the stock. Store x MAJ_CAT from
       VW_MTF_SALE_DISP_MAJ_CAT; a grid report shows it in its M_FAB_MAIN_MVGR_1 block, from
       VW_MTF_SALE_DISP_MVGR. Each picked month adds one column per KPI. */
    { id: 'plan', label: 'Plan (Sale / Disp)', icon: CalendarRange, count: planSel.length,
      hint: planHint,
      body: (
        <div className="grid gap-4 lg:grid-cols-2">
          <PickList title="Plan KPIs" value={planSel}
            groups={{ 'From the plan': (cat.planMeasures || []).filter(m => !(cat.planDerived || []).includes(m)),
                      'Vs CL-STK-Q (per month)': cat.planDerived || [] }}
            labelOf={m => cat.planLabels?.[m] || m} onChange={v => setDef('plan_measures', v)}
            height="max-h-[30rem]" cols="sm:grid-cols-2" />
          <PickList title="Months" groups={{ '': cat.planMonths || [] }} value={d.plan_months || []}
            labelOf={t => planMonthLabel(t, cat.asOf)} onChange={v => setDef('plan_months', v)}
            height="max-h-[30rem]" cols="sm:grid-cols-2"
            footer={planWarn && <p className="text-[11px] text-amber-600">{planWarn}</p>} />
        </div>
      ) },
    /* ART TYPE, as on MIS -> Reports: a saved filter on the article type. Picks nothing = every
       article type, and no column either way (tick ART_TYPE under Group by for a column). */
    { id: 'scope', label: 'Scope', icon: Filter, count: artSel.length,
      hint: 'Narrow the report to some article types. Adds no column; nothing picked means every type.',
      body: <PickList title="Art type" groups={{ '': artOpts }} value={artSel}
              labelOf={same} onChange={v => setFilter('ART_TYPE', v)} height="max-h-[30rem]" cols={WIDE}
              footer={(
                <p className="text-[11px] text-gray-500">
                  {!artOpts.length ? 'no article types loaded'
                    : artSel.length ? `Narrowed to ${artSel.length} of ${artOpts.length} article types.`
                    : `All ${artOpts.length} article types.`}
                </p>
              )} /> },
    /* SLOC: a saved filter on the storage location, same as Art type. The list is whatever SLOCs
       the as-of day holds (0001, 0099, ...), so nothing here is hard-coded. Picks nothing = every SLOC. */
    { id: 'sloc', label: 'SLOC', icon: Warehouse, count: slocSel.length,
      hint: 'Narrow the report to some storage locations. Adds no column (tick SLOC under Group by for one); nothing picked means every SLOC.',
      body: <PickList title="SLOC" groups={{ '': slocOpts }} value={slocSel}
              labelOf={same} onChange={v => setFilter('SLOC', v)} height="max-h-[30rem]" cols={WIDE}
              footer={(
                <p className="text-[11px] text-gray-500">
                  {!slocOpts.length ? 'no storage locations loaded for this as-of day'
                    : slocSel.length ? `Narrowed to ${slocSel.length} of ${slocOpts.length} storage locations.`
                    : `All ${slocOpts.length} storage locations.`}
                </p>
              )} /> },
  ];
  const drop = (k) => (o) => setDef(k, (d[k] || []).filter(x => x !== o));
  const summary = [
    { key: 'group_by', sec: 'rows', title: 'Group by', items: d.group_by, labelOf: dimLabel, remove: drop('group_by') },
    { key: 'measures', sec: 'measures', title: 'Measures', items: d.measures, labelOf: measLabel, remove: drop('measures') },
    { key: 'grid', sec: 'grid', title: 'Grid', items: gridSel, labelOf: dimLabel, remove: drop('grid') },
    { key: 'plan_measures', sec: 'plan', title: 'Plan KPIs', items: planSel, labelOf: m => cat.planLabels?.[m] || m, remove: drop('plan_measures') },
    { key: 'plan_months', sec: 'plan', title: 'Plan months', items: d.plan_months || [], labelOf: t => planMonthLabel(t, cat.asOf), remove: drop('plan_months') },
    { key: 'art_type', sec: 'scope', title: 'Art type', items: artSel, remove: (o) => setFilter('ART_TYPE', artSel.filter(x => x !== o)) },
    { key: 'sloc', sec: 'sloc', title: 'SLOC', items: slocSel, remove: (o) => setFilter('SLOC', slocSel.filter(x => x !== o)) },
  ];
  const closeEditor = () => { setEditing(null); setPreview(null); };
  return (
    <div className="p-4 md:p-6 space-y-4">
      <BuilderHeader listLabel="Inventory Reports" onBack={closeEditor}
        crumb={editing.reportId ? 'Edit report' : 'New report'} icon={Database}
        title={editing.name || (editing.reportId ? 'Edit report' : 'New report')}
        subtitle="Pick what each row is, then the stock measures. Every open re-reads the Vertical Inventory (Article) slice." />
      <BuilderIdentity value={editing} onChange={setEditing}
        namePlaceholder="e.g. Store × Maj-Cat closing stock" slugPlaceholder="store-majcat-stock" />
      <BuilderFrame sections={sections} summary={summary} />

      {/* ── FILTERS ── a value list per column, saved with the report (the MIS "+ add a filter"). */}
      <BuilderCard title="Filters" icon={Filter}
        aside={(
          <select value="" onChange={e => { const c = e.target.value; if (c) setEditing(x => ({ ...x, filterCols: [...(x.filterCols || []), c] })); }}
            className="text-[11px] px-2 py-1 rounded-full border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800">
            <option value="">+ add a filter</option>
            {(cat.filterCols || []).filter(c => !OWN_TAB_FILTERS.includes(c) && !(editing.filterCols || []).includes(c)).map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        )}>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {(editing.filterCols || []).map(c => (
              <span key={c} className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300">
                {c}{(d.filters?.[c] || []).length ? `: ${(d.filters[c]).length}` : ''}
                <button onClick={() => { setFilter(c, []); setEditing(e => ({ ...e, filterCols: e.filterCols.filter(x => x !== c) })); }}
                  title={`Remove the ${c} filter`}><X size={10} /></button>
              </span>
            ))}
            {!nFilters && <span className="text-[11px] text-gray-400">none — the report returns every row. A filter narrows it for everyone who opens, exports or schedules it.</span>}
          </div>
          {(editing.filterCols || []).length > 0 && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 2xl:grid-cols-5">
              {editing.filterCols.map(c => (
                <PickList key={c} title={c} groups={{ '': cat.options?.[c] || [] }} value={d.filters?.[c] || []}
                  labelOf={same} cap={400} onChange={v => setFilter(c, v)} height="max-h-40" />
              ))}
            </div>
          )}
        </div>
      </BuilderCard>

      {/* ── CONDITIONS ── the MIS Reports panel itself: any dimension (grouped or not) or a measure's total. */}
      <MisConditions
        rows={editing.condRows || []}
        onChange={rows => setEditing(e => ({ ...e, condRows: rows }))}
        groupedDims={d.group_by}
        offBy={Object.entries(cat.dims || {}).map(([g, cs]) => [g, cs.filter(c => !d.group_by.includes(c))]).filter(([, cs]) => cs.length)}
        measures={(cat.measures || []).map(m => ({ id: m, label: measLabel(m) }))}
        note="kept with the report — applied on every open, export and scheduled dump"
        emptyText="No conditions — the report returns every row. A condition may name any column (grouped or not), or a measure's total such as CL-STK-Q greater than 0." />

      <BuilderFooter isShared={editing.isShared} onShared={v => setEditing({ ...editing, isShared: v })}
        showInSidebar={editing.showInSidebar} onSidebar={v => setEditing({ ...editing, showInSidebar: v })}
        onCancel={closeEditor} onSave={save} saving={busy} existing={!!editing.reportId}
        saveTitle="Save the report">
        <label className="flex items-center gap-2 text-xs">
          <span className="text-gray-500">Units</span>
          <select value={d.units || 'kl'} onChange={e => setDef('units', e.target.value)}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1 bg-white dark:bg-gray-800">
            <option value="kl">K · Lakh (thousand pcs / Rs lakh)</option>
            <option value="raw">Raw (pcs / Rs)</option>
          </select>
        </label>
        <button onClick={runPreview} disabled={previewing || !canManage || !d.group_by.length || !d.measures.length}
          title={canManage ? `Run on the latest date (${cat.asOf}), first 50 rows` : pageDenyTitle('manage')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          {previewing ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Preview
        </button>
      </BuilderFooter>

      {preview && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs text-gray-500">
            Preview · as of {preview.asOf} · {preview.rows.length} of {preview.total.toLocaleString('en-IN')} row(s)
          </div>
          <div className="overflow-auto" style={{ maxHeight: '50vh' }}>
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 dark:bg-gray-900">
                <tr>{preview.columns.map(c => (
                  <th key={c} className={`px-2 py-2 whitespace-nowrap font-semibold border-b border-gray-200 dark:border-gray-700 ${c in preview.totals || c === 'MAP' || c.endsWith('_PCT') ? 'text-right' : 'text-left'}`}>
                    {preview.labels?.[c] || labels[c] || (c.startsWith(PM) ? c.slice(PM.length) : c)}
                  </th>))}</tr>
                {/* No TOTAL row (user ask 2026-09-28). */}
              </thead>
              <tbody>
                {preview.rows.map((row, i) => (
                  <tr key={i} className={preview.grid && row[preview.columns.indexOf('GRID_COL')] === 'TOTAL'
                    ? 'bg-amber-50 dark:bg-amber-900/20 font-semibold'
                    : 'odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50'}>
                    {row.map((v, j) => {
                      const c = preview.columns[j];
                      const num = c in preview.totals || c === 'MAP' || c.endsWith('_PCT');
                      return <td key={j} className={`px-2 py-1 whitespace-nowrap ${num ? 'text-right tabular-nums' : ''}`}>
                        {num ? fmtNum(c, v, d.units) : (v === '' || v === null ? '—' : v)}</td>;
                    })}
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

/* A saved report, opened: the Vertical Inventory (Article) page locked to its definition. */
export function SfInvReportView() {
  const { slug } = useParams();
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfInvReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(e.response?.data?.detail || e.message); setRep(null); });
  }, [slug, me]);
  const key = useMemo(() => (rep ? `${rep.reportId}:${rep.updatedAt}` : ''), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No inventory report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-mis-inv-reports" className="text-sky-600 hover:underline">Back to Inventory Reports</Link>
    </div>
  );
  return <SfVertInvArt key={key} report={rep} />;
}
