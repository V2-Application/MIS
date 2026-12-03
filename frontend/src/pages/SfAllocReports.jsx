import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { Loader2, Truck, Rows3, Sigma, Filter, SlidersHorizontal, Play, Download, Pencil,
         ChevronLeft, ChevronRight, Plus, Trash2, ArrowUp, ArrowDown } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfAllocReportParams, getSfAllocReportResult, getSfAllocReportValues, exportSfAllocReport,
         listSfAllocReports, saveSfAllocReport, deleteSfAllocReport } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import { BuilderHeader, BuilderIdentity, BuilderFrame, BuilderCard, BuilderFooter } from '../components/ReportBuilder';
import { PickList } from './SfMisReports';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — ALLOCATION REPORTS. Saved reports over the ARS allocation extract
   (BRONZE.ARS_ST_GEN_CLR, ml-engine sf_alloc_report.py), built like the other Report Builders:
   a card list, a builder (rows · measures · filters · conditions) and the report itself.

   ALWAYS THE LATEST RUN: no session is ever saved. Every open, export, dump and the published
   SILVER view (VW_ALC_<SLUG>) reads the newest SESSION_ID at the moment it runs.

   Rows may be the run's own columns, the MIS store master (SM_*, on the store) or the product
   master (PM_*, on the gen article). Pooled measures (the store × maj-cat / segment / MVGR / fit
   blocks and the DC / MSA pool) are counted ONCE per key inside each row - never once per gen ×
   colour row - exactly as the Allocation page subtotals them. */

const currentUser = () => {
  try { return currentUsername(); } catch { return 'unknown'; }
};
const errMsg = (e) => e?.response?.data?.detail || e?.response?.data?.error || e?.message || String(e);
const nFmt = (v) => (v === null || v === undefined || v === '' ? '–'
  : Number.isFinite(Number(v)) ? Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : String(v));
const RULE_TAG = { sum: 'Σ', avg: 'x̄', dedup: '¹', count: '#' };
const OPS = ['>', '>=', '<', '<=', '=', '!='];
const emptyDef = (p) => ({ group_by: p?.defaultDims || ['ST_CD', 'MAJ_CAT'],
  measures: p?.defaultMeasures || ['ROWS', 'ALLOC_Q_MACHINE'], filters: {}, conditions: [], search: '' });
const toGroups = (arr) => Object.fromEntries((arr || []).map(g => [g.label, g.cols]));

function useParamsOnce() {
  const [p, setP] = useState(null);
  useEffect(() => {
    getSfAllocReportParams().then(({ data }) => setP(data)).catch(e => { toast.error(errMsg(e)); setP({}); });
  }, []);
  return p;
}

/* ── the report grid: paging, header sort, totals, export ──────────────────────────────── */
function ReportGrid({ req, rules = {}, name }) {
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: req?.sort_col || '', dir: req?.sort_dir || 'asc' });
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [exp, setExp] = useState('');
  const key = JSON.stringify(req);
  useEffect(() => { setPage(1); }, [key]);
  useEffect(() => {
    if (!req) return undefined;
    const ac = new AbortController();
    setBusy(true); setErr('');
    getSfAllocReportResult({ ...req, page, limit: 200, sort_col: sort.col || null, sort_dir: sort.dir }, ac.signal)
      .then(({ data }) => setRes(data))
      .catch(e => { if (e?.name !== 'CanceledError') setErr(errMsg(e)); })
      .finally(() => setBusy(false));
    return () => ac.abort();
  }, [key, page, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  const doExport = async (fmt) => {
    setExp(fmt);
    const t = toast.loading(`Building ${fmt.toUpperCase()}…`);
    try {
      const { data, headers } = await exportSfAllocReport({ ...req, sort_col: sort.col || null, sort_dir: sort.dir }, fmt);
      const cd = headers?.['content-disposition'] || '';
      const fn = /filename="?([^";]+)"?/i.exec(cd)?.[1] || `ALLOCATION_REPORT.${fmt}`;
      const url = URL.createObjectURL(data);
      const a = document.createElement('a'); a.href = url; a.download = fn; a.click();
      URL.revokeObjectURL(url);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let m = errMsg(e);
      if (e?.response?.data instanceof Blob) { try { m = JSON.parse(await e.response.data.text()).detail || m; } catch { /* keep */ } }
      toast.error(m, { id: t, duration: 12000 });
    } finally { setExp(''); }
  };

  if (!req) return null;
  const dims = res?.dims || [];
  const meas = new Set(res?.measures || []);
  const pages = res ? Math.max(1, Math.ceil(res.total / (res.limit || 200))) : 1;
  const ruleOf = res?.rules || rules;
  const clickSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'desc' ? 'asc' : 'desc' }));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
        {busy && <Loader2 size={13} className="animate-spin" />}
        {res && <span>{nFmt(res.total)} row(s) · ARS session <span className="font-mono">{res.session}</span> (latest)</span>}
        <div className="ml-auto flex gap-2">
          {['xlsx', 'csv'].map(f => (
            <button key={f} type="button" disabled={!!exp || !res?.total || !pageCan('export')} onClick={() => doExport(f)}
              title={pageCan('export') ? undefined : pageDenyTitle('export')}
              className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
              {exp === f ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} {f.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
      {err && <p className="rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs text-rose-700">{err}</p>}
      {res && (
        <div className="overflow-auto max-h-[65vh] rounded-xl border border-gray-200 dark:border-gray-700">
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-800">
              <tr>
                {res.columns.map(c => (
                  <th key={c} onClick={() => clickSort(c)} title={meas.has(c) ? `${c} — ${ruleOf[c] || ''}` : c}
                    className={`cursor-pointer whitespace-nowrap border-b border-gray-200 dark:border-gray-700 px-2 py-1.5 font-semibold text-gray-700 dark:text-gray-200 ${meas.has(c) ? 'text-right' : 'text-left'}`}>
                    {c}{meas.has(c) && <span className="ml-1 text-[9px] text-gray-400">{RULE_TAG[ruleOf[c]] || ''}</span>}
                    {sort.col === c && (sort.dir === 'desc' ? <ArrowDown size={10} className="inline ml-0.5" /> : <ArrowUp size={10} className="inline ml-0.5" />)}
                  </th>
                ))}
              </tr>
              {dims.length > 0 && res.totals && Object.keys(res.totals).length > 0 && (
                <tr className="bg-sky-50 dark:bg-sky-950/40">
                  {res.columns.map((c, i) => (
                    <td key={c} className={`whitespace-nowrap border-b border-gray-200 dark:border-gray-700 px-2 py-1 font-semibold ${meas.has(c) ? 'text-right tabular-nums' : ''}`}>
                      {meas.has(c) ? nFmt(res.totals[c]) : i === 0 ? 'TOTAL' : ''}
                    </td>
                  ))}
                </tr>
              )}
            </thead>
            <tbody>
              {res.rows.map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-900 dark:even:bg-gray-800/40">
                  {r.map((v, j) => (
                    <td key={j} className={`whitespace-nowrap px-2 py-1 ${meas.has(res.columns[j]) ? 'text-right tabular-nums' : ''}`}>
                      {meas.has(res.columns[j]) ? nFmt(v) : (v ?? '–')}
                    </td>
                  ))}
                </tr>
              ))}
              {!res.rows.length && <tr><td colSpan={res.columns.length} className="p-4 text-center text-gray-400">No rows.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {res && pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <button type="button" disabled={page <= 1} onClick={() => setPage(p => p - 1)} className="rounded border px-1.5 py-0.5 disabled:opacity-40"><ChevronLeft size={12} /></button>
          <span>Page {page} / {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(p => p + 1)} className="rounded border px-1.5 py-0.5 disabled:opacity-40"><ChevronRight size={12} /></button>
        </div>
      )}
      <p className="text-[10px] text-gray-400">Σ summed · x̄ averaged · ¹ pooled figure counted once per key in each row · # count. Click a header to sort.</p>
    </div>
  );
}

/* ── one filter: its values among the latest run, narrowed by the OTHER filters ──────────── */
function FilterValues({ dim, filters, value, onChange, onRemove }) {
  const [vals, setVals] = useState(null);
  const others = useMemo(() => JSON.stringify(Object.fromEntries(Object.entries(filters || {})
    .filter(([k, v]) => k !== dim && (v || []).length))), [filters, dim]);
  useEffect(() => {
    const ac = new AbortController();
    setVals(null);
    getSfAllocReportValues({ dim, filters: JSON.parse(others) }, ac.signal)
      .then(({ data }) => setVals(data.values || []))
      .catch(() => setVals([]));
    return () => ac.abort();
  }, [dim, others]);
  const opts = [...new Set([...(value || []), ...(vals || [])])];
  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 p-2">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs font-semibold">{dim} {value.length ? <span className="text-sky-600">· {value.length}</span> : <span className="text-gray-400">· all</span>}</span>
        <button type="button" onClick={onRemove} className="text-gray-400 hover:text-rose-600" title="Remove this filter"><Trash2 size={12} /></button>
      </div>
      {vals === null ? <p className="text-[11px] text-gray-400"><Loader2 size={11} className="inline animate-spin mr-1" />loading values…</p>
        : <PickList title={dim} groups={{ '': opts }} value={value} onChange={onChange} labelOf={(o) => o}
            height="max-h-48" cap={300} />}
    </div>
  );
}

/* ── the builder ─────────────────────────────────────────────────────────────────────────── */
function AllocBuilder({ draft, params, saving, onSave, onCancel }) {
  const [ident, setIdent] = useState({ name: draft.name || '', slug: draft.slug || '', description: draft.description || '' });
  const [isShared, setShared] = useState(!!draft.isShared);
  const [sidebar, setSidebar] = useState(draft.showInSidebar !== false);
  const [d, setD] = useState(() => ({ ...emptyDef(params), ...(draft.definition || {}),
    filters: { ...((draft.definition || {}).filters || {}) },
    conditions: [...((draft.definition || {}).conditions || [])] }));
  const [addDim, setAddDim] = useState('');
  const [preview, setPreview] = useState(null);
  const set = (k, v) => setD(x => ({ ...x, [k]: v }));
  const dimGroups = useMemo(() => toGroups(params?.dimGroups), [params]);
  const measGroups = useMemo(() => toGroups(params?.measureGroups), [params]);
  const allDims = useMemo(() => Object.values(dimGroups).flat(), [dimGroups]);
  const rules = params?.rules || {};
  const measLabel = (m) => `${m} ${RULE_TAG[rules[m]] || ''}`;
  const fdims = Object.keys(d.filters);
  const req = () => ({ group_by: d.group_by, measures: d.measures, filters: d.filters,
                       conditions: d.conditions.filter(c => c.field && c.value !== ''), search: d.search || null });

  const sections = [
    { id: 'rows', label: 'Rows', icon: Rows3, count: d.group_by.length,
      hint: 'What one row of the report is, in pick order. None = one grand-total row. SM_* come off the MIS store master, PM_* off the product master at the gen article.',
      body: <PickList title="Group by" groups={dimGroups} value={d.group_by} onChange={v => set('group_by', v)}
              labelOf={(o) => o} height="max-h-[30rem]" cols="sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" /> },
    { id: 'meas', label: 'Measures', icon: Sigma, count: d.measures.length,
      hint: 'Σ summed, x̄ averaged, ¹ a pooled figure (block / DC total) counted once per key inside each row, # a count.',
      body: <PickList title="Measures" groups={measGroups} value={d.measures} onChange={v => set('measures', v)}
              labelOf={measLabel} height="max-h-[30rem]" cols="sm:grid-cols-2 xl:grid-cols-3" /> },
    { id: 'filters', label: 'Filters', icon: Filter, count: fdims.length,
      hint: 'Narrow the run on any column - the run’s own, store master or product master. Each list shows the values in the latest run that the other filters leave.',
      body: (
        <div className="space-y-3">
          <div className="flex gap-2">
            <select value={addDim} onChange={e => setAddDim(e.target.value)}
              className="h-9 flex-1 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 text-sm">
              <option value="">Add a filter on…</option>
              {(params?.dimGroups || []).map(g => (
                <optgroup key={g.label} label={g.label}>
                  {g.cols.filter(c => !fdims.includes(c)).map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
              ))}
            </select>
            <button type="button" disabled={!addDim} onClick={() => { set('filters', { ...d.filters, [addDim]: [] }); setAddDim(''); }}
              className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 text-xs font-semibold text-white disabled:opacity-50"><Plus size={13} /> Add</button>
          </div>
          {!fdims.length && <p className="text-xs text-gray-400">No filters — the report reads the whole latest run.</p>}
          <div className="grid gap-3 md:grid-cols-2">
            {fdims.map(k => (
              <FilterValues key={k} dim={k} filters={d.filters} value={d.filters[k] || []}
                onChange={v => set('filters', { ...d.filters, [k]: v })}
                onRemove={() => { const n = { ...d.filters }; delete n[k]; set('filters', n); }} />
            ))}
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-gray-700 dark:text-gray-300">Search (store, gen article, description, colour, category)</span>
            <input value={d.search || ''} onChange={e => set('search', e.target.value)}
              className="h-9 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 text-sm" />
          </label>
        </div>) },
    { id: 'conds', label: 'Conditions', icon: SlidersHorizontal, count: d.conditions.length,
      hint: 'Keep only the report rows whose measure passes, e.g. ALLOC_Q_MACHINE > 0.',
      body: (
        <div className="space-y-2">
          {d.conditions.map((c, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select value={c.field} onChange={e => set('conditions', d.conditions.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))}
                className="h-8 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 text-xs">
                <option value="">measure…</option>
                {d.measures.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
              <select value={c.op} onChange={e => set('conditions', d.conditions.map((x, j) => (j === i ? { ...x, op: e.target.value } : x)))}
                className="h-8 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 text-xs">
                {OPS.map(o => <option key={o} value={o}>{o}</option>)}
              </select>
              <input type="number" value={c.value} onChange={e => set('conditions', d.conditions.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
                className="h-8 w-32 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 text-xs" />
              <button type="button" onClick={() => set('conditions', d.conditions.filter((_x, j) => j !== i))}
                className="text-gray-400 hover:text-rose-600"><Trash2 size={13} /></button>
            </div>
          ))}
          <button type="button" onClick={() => set('conditions', [...d.conditions, { field: d.measures[0] || '', op: '>', value: '' }])}
            className="inline-flex items-center gap-1 text-xs font-semibold text-sky-600 hover:underline"><Plus size={12} /> Add condition</button>
        </div>) },
  ];
  const drop = (k) => (o) => set(k, d[k].filter(x => x !== o));
  const summary = [
    { key: 'gb', sec: 'rows', title: 'Rows', items: d.group_by, remove: drop('group_by') },
    { key: 'ms', sec: 'meas', title: 'Measures', items: d.measures, labelOf: measLabel, remove: drop('measures') },
    { key: 'fl', sec: 'filters', title: 'Filters', items: fdims.map(k => `${k}${d.filters[k]?.length ? ` (${d.filters[k].length})` : ''}`) },
    { key: 'cd', sec: 'conds', title: 'Conditions', items: d.conditions.filter(c => c.field).map(c => `${c.field} ${c.op} ${c.value}`) },
  ];
  const save = () => {
    if (!ident.name.trim()) { toast.error('Report name is required'); return; }
    if (!d.measures.length) { toast.error('Pick at least one measure'); return; }
    const filters = Object.fromEntries(Object.entries(d.filters).filter(([, v]) => (v || []).length));
    onSave({ ...draft, ...ident, isShared, showInSidebar: sidebar, definition: { ...req(), filters } });
  };

  return (
    <div className="p-4 md:p-6 space-y-5">
      <BuilderHeader listLabel="Allocation Reports" onBack={onCancel} crumb={draft.reportId ? 'Edit report' : 'New report'}
        title={draft.reportId ? ident.name || 'Edit report' : 'New report'} icon={Truck}
        subtitle={`Pick what each row is, then the measures. Always the latest ARS run${params?.latest?.session ? ` (now ${params.latest.session})` : ''}.`} />
      <BuilderIdentity value={ident} onChange={setIdent} namePlaceholder="e.g. Zone × Division allocation" slugPlaceholder="zone-div-allocation" />
      {!params ? <p className="text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</p>
        : <BuilderFrame sections={sections} summary={summary} />}
      <BuilderFooter isShared={isShared} onShared={setShared} showInSidebar={sidebar} onSidebar={setSidebar}
        onCancel={onCancel} onSave={save} saving={saving} existing={!!draft.reportId}>
        <button type="button" onClick={() => setPreview(req())} disabled={!d.measures.length || !pageCan('manage')}
          title={pageCan('manage') ? undefined : pageDenyTitle('manage')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          <Play size={13} /> Preview
        </button>
      </BuilderFooter>
      <BuilderCard title="Preview" icon={Play}>
        {preview ? <ReportGrid req={preview} rules={rules} name={ident.name} />
          : <p className="py-6 text-center text-xs text-gray-400">Nothing run yet.</p>}
      </BuilderCard>
    </div>
  );
}

/* ── the card list ───────────────────────────────────────────────────────────────────────── */
export function SfAllocReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const canManage = pageCan('manage');
  const params = useParamsOnce();
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const loc = useLocation();

  const reload = useCallback(() => listSfAllocReports(me)
    .then(({ data }) => setReports(data.reports || []))
    .catch(e => toast.error(errMsg(e))), [me]);
  useEffect(() => { setLoading(true); reload().finally(() => setLoading(false)); }, [reload]);

  const open = (r) => setEditing({ ...JSON.parse(JSON.stringify(r)), _k: Date.now() });
  const duplicate = (r) => open({ ...r, reportId: undefined, name: `${r.name} (copy)`, slug: '', isShared: false });
  const save = async (d) => {
    setBusy(true);
    try {
      const { data } = await saveSfAllocReport({
        report_id: d.reportId || null, name: d.name, slug: d.slug || null, description: d.description || '',
        definition: d.definition, is_shared: !!d.isShared, show_in_sidebar: d.showInSidebar !== false, user: me,
      });
      toast.success(data?.view ? `Report saved · published as ${data.view}` : 'Report saved');
      if (data?.viewError) toast.error(`Saved, but the SILVER view could not be published: ${data.viewError}`, { duration: 10000 });
      setEditing(null);
      reload();
    } catch (e) { toast.error(errMsg(e), { duration: 12000 }); } finally { setBusy(false); }
  };
  // Edit from an opened report: the view hands the slug over in the route state.
  const editSlug = loc.state?.edit;
  useEffect(() => {
    if (!editSlug || loading) return;
    const r = reports.find(x => x.slug === editSlug);
    if (r) open(r);
    nav('.', { replace: true, state: null });
  }, [editSlug, loading]); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = async (r) => {
    if (!window.confirm(`Delete the allocation report "${r.name}"?`)) return;
    try { await deleteSfAllocReport(r.reportId, me); toast.success('Deleted'); reload(); } catch (e) { toast.error(errMsg(e)); }
  };

  if (editing) return <AllocBuilder key={editing._k} draft={editing} params={params} saving={busy}
                        onSave={save} onCancel={() => setEditing(null)} />;

  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={Truck} title="Allocation Reports"
        description={'Saved reports over the ARS allocation run (BRONZE.ARS_ST_GEN_CLR): rows by the run’s own columns, '
          + 'the MIS store master or the product master; measures summed, averaged or — for the roll-up blocks and DC '
          + `totals — counted once per key. Always the latest run${params?.latest?.session ? ` (now ${params.latest.session})` : ''}.`}
        onNew={() => open({ name: '', slug: '', description: '', isShared: false, showInSidebar: true, definition: null })}
        canNew={canManage} newTitle={canManage ? 'Start a new allocation report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />
      {loading && <p className="text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</p>}
      {!loading && !reports.length && <ReportListEmpty>No allocation reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {!loading && reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-alloc-reports/${r.slug}`} icon={Truck}
              chips={{ title: `Group by · ${(def.group_by || []).length}`, items: def.group_by || [] }}
              facts={[['Measures', (def.measures || []).length], ['Filters', Object.keys(def.filters || {}).length || 'none'],
                      ['Conditions', (def.conditions || []).length || 'none'], ['Run', 'latest ARS session']]}
              mine={isMine(r.createdBy)} canManage={canManage}
              view={r.viewName} viewTitle={r.viewName && `Published as ${r.viewName} — reads the latest ARS session on every query. Click to copy`}
              onOpen={() => nav(`/sf-alloc-reports/${r.slug}`)}
              onEdit={() => open(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)} />
          );
        })}
      </div>
    </div>
  );
}

/* ── a saved report, opened ──────────────────────────────────────────────────────────────── */
export function SfAllocReportView() {
  const { slug } = useParams();
  const nav = useNavigate();
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfAllocReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(errMsg(e)); setRep(null); });
  }, [slug, me]);
  const req = useMemo(() => (rep ? rep.request : null), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No allocation report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-alloc-reports" className="text-sky-600 hover:underline">Back to Allocation Reports</Link>
    </div>
  );
  const def = rep.definition || {};
  const nf = Object.entries(def.filters || {});
  return (
    <div className="p-4 md:p-6 space-y-4">
      <BuilderHeader listLabel="Allocation Reports" onBack={() => nav('/sf-alloc-reports')} crumb={rep.name}
        title={rep.name} icon={Truck} subtitle={rep.description || `Latest ARS run · published as ${rep.viewName}`}>
        {isMine(rep.createdBy) && pageCan('edit') && (
          <button type="button" onClick={() => nav('/sf-alloc-reports', { state: { edit: rep.slug } })}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800"
            title="Edit it from the Allocation Reports list">
            <Pencil size={12} /> Edit
          </button>
        )}
      </BuilderHeader>
      {(nf.length > 0 || (def.conditions || []).length > 0) && (
        <p className="text-xs text-gray-500">
          {nf.map(([k, v]) => `${k}: ${v.slice(0, 5).join(', ')}${v.length > 5 ? ` +${v.length - 5}` : ''}`).join(' · ')}
          {(def.conditions || []).length ? ` · ${(def.conditions || []).map(c => `${c.field} ${c.op} ${c.value}`).join(' · ')}` : ''}
        </p>
      )}
      <BuilderCard>
        <ReportGrid req={req} name={rep.name} />
      </BuilderCard>
    </div>
  );
}
