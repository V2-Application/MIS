/* Report Snapshots (/report-snapshots, report_snap:*) - 09-Dec-2026.
 *
 * A dynamic report is a Snowflake VIEW (live logic); its static report is a TABLE holding a daily frozen
 * copy of the view's output. This page registers each pair, keeps the view's SQL versioned, runs the
 * copy (Run Now here, daily through the Dump Scheduler kind `report_snapshot`) and shows every run.
 * Backend: ml-engine app/api/report_snapshots.py + app/report_snapshot/. Guide: docs/REPORT_SNAPSHOTS.md.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Plus, Play, RefreshCw, Loader2, Eye, History, Pencil, Trash2, Square, Search, Download,
  CheckCircle2, XCircle, Clock, MinusCircle, X, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';
import { rsList, rsDashboard, rsHistory, rsHistoryXlsx, rsBatch, rsRun, rsStop, rsSetActive, rsDelete,
  rsPreview } from '../services/reportSnapshotApi';
import { apiError } from '../lib/apiError';
import { saveBlob } from '../lib/commandCenterFormat';
import { pageCan, pageDenyTitle } from '../services/permGate';
import ReportForm from '../components/reportSnapshots/ReportForm';
import SourcePicker from '../components/reportSnapshots/SourcePicker';

const ts = (v) => (v ? String(v).replace('T', ' ').slice(0, 19) : '');
const num = (v) => (v == null ? '' : Number(v).toLocaleString('en-IN'));
const secs = (v) => (v == null ? '' : v >= 60 ? `${Math.floor(v / 60)}m ${Math.round(v % 60)}s` : `${Number(v).toFixed(1)}s`);
const th = 'px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 whitespace-nowrap';
const td = 'px-2 py-1 text-[11px] text-gray-800 dark:text-slate-200 align-top';
const btn = 'inline-flex items-center gap-1 px-2.5 py-1 text-[12px] font-semibold rounded border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-800 dark:text-slate-200 disabled:opacity-40';

function StatusPill({ s }) {
  const map = {
    SUCCESS: ['bg-emerald-100 text-emerald-800', CheckCircle2], FAILED: ['bg-red-100 text-red-800', XCircle],
    SKIPPED: ['bg-gray-100 text-gray-600', MinusCircle], RUNNING: ['bg-sky-100 text-sky-800', Loader2],
    PENDING: ['bg-amber-50 text-amber-700', Clock], PARTIAL: ['bg-amber-100 text-amber-800', AlertTriangle],
    CANCELLED: ['bg-gray-100 text-gray-600', Square],
  };
  if (!s) return <span className="text-[11px] text-gray-400">never run</span>;
  const [cls, Icon] = map[s] || ['bg-gray-100 text-gray-600', Clock];
  return <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${cls}`}>
    <Icon className={`w-3 h-3 ${s === 'RUNNING' ? 'animate-spin' : ''}`} />{s}</span>;
}

function Stat({ label, value, tone, sub }) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">{label}</div>
      <div className={`text-xl font-bold ${tone}`}>{value}</div>
      {sub && <div className="text-[10px] text-gray-500 truncate">{sub}</div>}
    </div>
  );
}

function DataGrid({ data }) {
  if (!data) return <div className="p-4 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></div>;
  if (data.error) return <div className="p-3 text-[11px] text-red-700 bg-red-50 rounded">{data.error}</div>;
  return (
    <div className="overflow-auto max-h-[60vh] border border-gray-200 dark:border-slate-700 rounded">
      <table className="min-w-full">
        <thead className="sticky top-0 bg-gray-50 dark:bg-slate-800"><tr>{data.columns.map(c => <th key={c} className={th}>{c}</th>)}</tr></thead>
        <tbody>
          {data.rows.map((r, i) => (
            <tr key={i} className="border-t border-gray-100 dark:border-slate-800">
              {r.map((v, j) => <td key={j} className={`${td} whitespace-nowrap ${typeof v === 'number' ? 'text-right' : ''}`}>{v == null ? '' : String(v)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {!data.rows.length && <div className="p-3 text-[11px] text-gray-500">no rows</div>}
    </div>
  );
}

function PreviewModal({ report, onClose }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    rsPreview(report.REPORT_ID).then(r => setData(r.data))
      .catch(e => setData({ dynamic: { error: apiError(e, 'Preview') }, static: { error: apiError(e, 'Preview') } }));
  }, [report.REPORT_ID]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-[1600px] max-h-[92vh] overflow-y-auto rounded-lg bg-white dark:bg-slate-900 shadow-2xl p-4 space-y-2">
        <div className="flex items-center gap-2">
          <Eye className="w-4 h-4 text-sky-600" />
          <h2 className="text-[14px] font-bold">Preview · {report.REPORT_NAME}</h2>
          <span className="text-[11px] text-gray-500">top 100 rows</span>
          <button onClick={onClose} className="ml-auto p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <div>
            <div className="text-[11px] font-semibold mb-1">Dynamic (live): {report.VIEW_MODE === 'MANAGED' ? 'stored SQL' : `${report.VIEW_SCHEMA}.${report.VIEW_NAME}`}</div>
            <DataGrid data={data?.dynamic} />
          </div>
          <div>
            <div className="text-[11px] font-semibold mb-1">Static: {report.TARGET_SCHEMA}.{report.TARGET_TABLE}{data?.static?.snapshotDate ? ` · snapshot ${data.static.snapshotDate}` : ''}</div>
            <DataGrid data={data?.static} />
          </div>
        </div>
      </div>
    </div>
  );
}

function LiveBatch({ live, onStop }) {
  if (!live) return null;
  const reps = Object.values(live.reports || {});
  const pct = live.total ? Math.round((live.finished / live.total) * 100) : 100;
  return (
    <div className="rounded-lg border border-sky-300 bg-sky-50 dark:bg-sky-950/40 dark:border-sky-800 px-3 py-2 space-y-1">
      <div className="flex items-center gap-2 text-[12px]">
        <StatusPill s={live.status} />
        <span className="font-semibold">Batch {live.batchId}</span>
        <span className="text-gray-600 dark:text-slate-300">{live.runType} by {live.triggeredBy} · snapshot {live.snapshotDate} · {live.finished}/{live.total}</span>
        {live.status === 'RUNNING' && (
          <button onClick={onStop} disabled={!pageCan('run') || live.cancel} title={pageCan('run') ? 'Stop starting new reports (running loads finish)' : pageDenyTitle('run')} className={`${btn} ml-auto`}>
            <Square className="w-3 h-3" />{live.cancel ? 'Stopping…' : 'Stop'}
          </button>
        )}
      </div>
      <div className="h-1.5 rounded bg-sky-100 dark:bg-slate-800 overflow-hidden"><div className="h-full bg-sky-600 transition-all" style={{ width: `${pct}%` }} /></div>
      <div className="flex flex-wrap gap-1">
        {reps.map(r => (
          <span key={r.name} title={r.error || r.step || ''} className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700">
            <StatusPill s={r.status} />{r.name}{r.step ? ` · ${r.step}` : ''}{r.rows != null ? ` · ${num(r.rows)} rows` : ''}
          </span>
        ))}
      </div>
      {live.summary && <div className="text-[11px] text-gray-700 dark:text-slate-300">{live.summary}</div>}
    </div>
  );
}

function HistoryTab({ reports, initialReport }) {
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() + 5.5 * 3600e3 - 7 * 864e5).toISOString().slice(0, 10);
  const [f, setF] = useState({ from: weekAgo, to: today, reportId: initialReport || '', status: '', step: 'REPORT' });
  const [rows, setRows] = useState(null);
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const params = useMemo(() => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '')), [f]);

  const load = useCallback(() => {
    setRows(null);
    rsHistory(params).then(r => setRows(r.data.rows)).catch(e => { setRows([]); toast.error(apiError(e, 'Run history')); });
  }, [params]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (initialReport) setF(x => ({ ...x, reportId: initialReport })); }, [initialReport]);

  const exportXlsx = async () => {
    setBusy(true);
    try {
      const r = await rsHistoryXlsx(params);
      saveBlob(r.data, `report_snapshot_runs_${f.from}_${f.to}.xlsx`);
    } catch (e) { toast.error(apiError(e, 'Export')); } finally { setBusy(false); }
  };
  const sel = 'px-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-slate-100';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[10px] font-semibold uppercase text-gray-500">From<input type="date" className={`block ${sel}`} value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></label>
        <label className="text-[10px] font-semibold uppercase text-gray-500">To<input type="date" className={`block ${sel}`} value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></label>
        <label className="text-[10px] font-semibold uppercase text-gray-500">Report
          <select className={`block ${sel}`} value={f.reportId} onChange={e => setF({ ...f, reportId: e.target.value })}>
            <option value="">All</option>{reports.map(r => <option key={r.REPORT_ID} value={r.REPORT_ID}>{r.REPORT_NAME}</option>)}
          </select></label>
        <label className="text-[10px] font-semibold uppercase text-gray-500">Status
          <select className={`block ${sel}`} value={f.status} onChange={e => setF({ ...f, status: e.target.value })}>
            {['', 'SUCCESS', 'FAILED', 'SKIPPED', 'RUNNING'].map(s => <option key={s} value={s}>{s || 'All'}</option>)}
          </select></label>
        <label className="text-[10px] font-semibold uppercase text-gray-500">Step
          <select className={`block ${sel}`} value={f.step} onChange={e => setF({ ...f, step: e.target.value })}>
            {[['REPORT', 'Report result'], ['', 'Every step'], ['VIEW_RECREATE', 'View recreate'], ['VALIDATE', 'Validate'], ['LOAD', 'Load'], ['PURGE', 'Purge']]
              .map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select></label>
        <button onClick={load} className={btn}><RefreshCw className="w-3.5 h-3.5" />Refresh</button>
        <button onClick={exportXlsx} disabled={busy || !pageCan('export')} title={pageCan('export') ? 'Excel, up to 5,000 rows' : pageDenyTitle('export')} className={btn}>
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}Excel
        </button>
        <span className="text-[11px] text-gray-500 ml-auto">{rows ? `${rows.length} row(s)` : ''}</span>
      </div>
      <div className="overflow-auto border border-gray-200 dark:border-slate-700 rounded max-h-[65vh]">
        <table className="min-w-full">
          <thead className="sticky top-0 bg-gray-50 dark:bg-slate-800"><tr>
            {['Start', 'Batch', 'Report', 'Type', 'By', 'Step', 'Status', 'Snapshot', 'Ver', 'Duration', 'Inserted', 'Deleted', 'Query id', 'Error'].map(h => <th key={h} className={th}>{h}</th>)}
          </tr></thead>
          <tbody>
            {!rows && <tr><td colSpan={14} className="p-4 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></td></tr>}
            {rows?.map(r => (
              <tr key={r.LOG_ID} className="border-t border-gray-100 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800/50 cursor-pointer" onClick={() => setDetail(r)}>
                <td className={`${td} whitespace-nowrap`}>{ts(r.START_TIME)}</td><td className={td}>{r.BATCH_ID}</td>
                <td className={`${td} font-semibold`}>{r.REPORT_NAME}</td><td className={td}>{r.RUN_TYPE}</td><td className={td}>{r.TRIGGERED_BY}</td>
                <td className={td}>{r.STEP}</td><td className={td}><StatusPill s={r.STATUS} /></td><td className={td}>{r.SNAPSHOT_DATE}</td>
                <td className={td}>{r.DDL_VERSION ? `v${r.DDL_VERSION}` : ''}</td><td className={`${td} text-right`}>{secs(r.DURATION_SEC)}</td>
                <td className={`${td} text-right`}>{num(r.ROWS_INSERTED)}</td><td className={`${td} text-right`}>{num(r.ROWS_DELETED)}</td>
                <td className={`${td} font-mono text-[10px]`}>{r.SNOWFLAKE_QUERY_ID}</td>
                <td className={`${td} max-w-[360px] truncate text-red-700`}>{r.ERROR_MESSAGE}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows && !rows.length && <div className="p-4 text-center text-[11px] text-gray-500">No runs match these filters.</div>}
      </div>
      {detail && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/20" onMouseDown={e => e.target === e.currentTarget && setDetail(null)}>
          <div className="w-full max-w-[560px] h-full overflow-y-auto bg-white dark:bg-slate-900 shadow-2xl p-4 space-y-2">
            <div className="flex items-center gap-2"><h3 className="text-[14px] font-bold">{detail.REPORT_NAME} · {detail.STEP}</h3><StatusPill s={detail.STATUS} />
              <button onClick={() => setDetail(null)} className="ml-auto p-1 rounded hover:bg-gray-100"><X className="w-4 h-4" /></button></div>
            <table className="w-full text-[11px]"><tbody>
              {Object.entries(detail).filter(([k]) => k !== 'ERROR_MESSAGE').map(([k, v]) => (
                <tr key={k} className="border-t border-gray-100 dark:border-slate-800"><td className="py-0.5 pr-3 font-semibold text-gray-500">{k}</td><td className="break-all">{v == null ? '' : String(v)}</td></tr>
              ))}
            </tbody></table>
            {detail.ERROR_MESSAGE && <pre className="whitespace-pre-wrap text-[11px] bg-red-50 text-red-800 rounded p-2">{detail.ERROR_MESSAGE}</pre>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function ReportSnapshots() {
  const [tab, setTab] = useState('reports');
  const [reports, setReports] = useState(null);
  const [dash, setDash] = useState(null);
  const [live, setLive] = useState(null);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(new Set());
  const [editing, setEditing] = useState(null);       // null | 'new' | REPORT_ID
  const [previewing, setPreviewing] = useState(null);
  const [adding, setAdding] = useState(false);          // the Add reports picker
  const [historyFor, setHistoryFor] = useState('');
  const [busy, setBusy] = useState('');
  const liveId = useRef(null);

  const load = useCallback(async () => {
    try {
      const [l, d] = await Promise.all([rsList(), rsDashboard()]);
      setReports(l.data.reports); setDash(d.data);
      const lv = l.data.live || d.data.live;
      if (lv) { setLive(lv); liveId.current = lv.batchId; }
    } catch (e) { setReports(r => r || []); toast.error(apiError(e, 'Report Snapshots')); }
  }, []);
  useEffect(() => { load(); }, [load]);

  // Live status: poll the running batch every 3 s; on finish, reload the grid and dashboard once.
  useEffect(() => {
    if (!live || live.status !== 'RUNNING') return undefined;
    const t = setInterval(async () => {
      try {
        const { data } = await rsBatch(live.batchId);
        if (data.live) {
          setLive(data.live);
          if (data.live.status !== 'RUNNING') {
            load();
            const s = data.live.status;
            (s === 'SUCCESS' ? toast.success : toast.error)(`Batch ${data.live.batchId} ${s}: ${data.live.summary || ''}`.slice(0, 220));
          }
        }
      } catch { /* the next tick retries */ }
    }, 3000);
    return () => clearInterval(t);
  }, [live, load]);

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (reports || []).filter(r => !s || [r.REPORT_NAME, r.CATEGORY, r.VIEW_NAME, r.TARGET_TABLE].some(x => String(x || '').toLowerCase().includes(s)));
  }, [reports, q]);
  const nameOf = useMemo(() => Object.fromEntries((reports || []).map(r => [r.REPORT_ID, r.REPORT_NAME])), [reports]);
  const running = live?.status === 'RUNNING';

  async function run(ids) {
    setBusy('run');
    try {
      const { data } = await rsRun(ids);
      setLive(data.live); liveId.current = data.batchId;
      toast.success(`Batch ${data.batchId} started (${data.live?.total ?? '?'} report(s))`);
      setPicked(new Set());
    } catch (e) { toast.error(apiError(e, 'Run')); } finally { setBusy(''); }
  }
  async function stop() {
    try { await rsStop(live.batchId); setLive({ ...live, cancel: true }); toast('Stopping - running loads will finish'); }
    catch (e) { toast.error(apiError(e, 'Stop')); }
  }
  async function toggle(r) {
    try { await rsSetActive(r.REPORT_ID, !r.IS_ACTIVE); load(); } catch (e) { toast.error(apiError(e, 'Activate')); }
  }
  async function remove(r) {
    if (busy !== `del-${r.REPORT_ID}`) { setBusy(`del-${r.REPORT_ID}`); toast(`Click delete again to remove ${r.REPORT_NAME} (the view and table stay in Snowflake)`, { icon: '⚠️' }); setTimeout(() => setBusy(b => (b === `del-${r.REPORT_ID}` ? '' : b)), 4000); return; }
    setBusy('');
    try { await rsDelete(r.REPORT_ID); toast.success(`Removed ${r.REPORT_NAME}`); load(); } catch (e) { toast.error(apiError(e, 'Delete')); }
  }

  const canRun = pageCan('run');
  return (
    <div className="p-4 sm:p-6 max-w-[1600px] mx-auto space-y-3">
      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2 text-gray-900 dark:text-slate-100"><Camera className="w-6 h-6 text-red-600" />Report Snapshots</h1>
        <p className="text-[12px] text-gray-600 dark:text-slate-400 mt-1 max-w-5xl">
          Copies the reports you already have - the Report Builders' views and the masters (the dynamic reports) - once a day into
          <b> tables</b> in V2RETAIL.REPORTING (the static reports). <b>Add reports</b> picks them; nothing is rewritten. The daily batch runs from
          the Dump Scheduler (kind <i>Report Snapshots</i>); Run Now runs it here. If a report's columns change in its builder, its copy stops with the
          difference listed until you choose <i>Start a new table</i> - a table is never changed silently.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
        <Stat label="Loaded today" value={dash?.success ?? '–'} tone="text-emerald-700" />
        <Stat label="Failed today" value={dash?.failed ?? '–'} tone="text-red-700" />
        <Stat label="Skipped today" value={dash?.skipped ?? '–'} tone="text-gray-600" />
        <Stat label="Pending today" value={dash?.pending ?? '–'} tone="text-amber-700" sub="active, not run yet" />
        <div className="col-span-2 rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">Slowest today</div>
          {(dash?.slowest || []).length ? dash.slowest.map(s => (
            <div key={`${s.REPORT_ID}-${s.START_TIME}`} className="flex gap-2 text-[11px]"><span className="truncate">{s.REPORT_NAME}</span><span className="ml-auto font-semibold">{secs(s.DURATION_SEC)}</span></div>
          )) : <div className="text-[11px] text-gray-400">no runs yet today</div>}
        </div>
      </div>

      <LiveBatch live={live} onStop={stop} />

      <div className="flex items-center gap-1 border-b border-gray-200 dark:border-slate-700">
        {[['reports', 'Reports'], ['history', 'Run history']].map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 text-[12px] font-semibold border-b-2 ${tab === k ? 'border-red-600 text-red-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}>{l}</button>
        ))}
      </div>

      {tab === 'history' ? <HistoryTab reports={reports || []} initialReport={historyFor} /> : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2 top-1.5 text-gray-400" />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search reports…" className="pl-7 pr-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 w-64" />
            </div>
            <span className="text-[11px] text-gray-500">{reports ? `${shown.length} report(s)` : ''}</span>
            <div className="ml-auto flex items-center gap-2">
              <button onClick={load} className={btn}><RefreshCw className="w-3.5 h-3.5" />Refresh</button>
              <button onClick={() => run([...picked])} disabled={!canRun || running || !picked.size || busy === 'run'} title={canRun ? '' : pageDenyTitle('run')} className={btn}>
                <Play className="w-3.5 h-3.5" />Run selected ({picked.size})</button>
              <button onClick={() => run(null)} disabled={!canRun || running || busy === 'run'} title={canRun ? 'Every ACTIVE report, in run order' : pageDenyTitle('run')} className={btn}>
                {busy === 'run' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}Run all active</button>
              <button onClick={() => setAdding(true)} disabled={!pageCan('manage')} title={pageCan('manage') ? '' : pageDenyTitle('manage')}
                      className="inline-flex items-center gap-1 px-3 py-1 text-[12px] font-semibold rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
                <Plus className="w-3.5 h-3.5" />Add reports</button>
            </div>
          </div>

          <div className="overflow-auto border border-gray-200 dark:border-slate-700 rounded">
            <table className="min-w-full">
              <thead className="bg-gray-50 dark:bg-slate-800"><tr>
                <th className={th}><input type="checkbox" checked={shown.length > 0 && shown.every(r => picked.has(r.REPORT_ID))}
                  onChange={e => setPicked(e.target.checked ? new Set(shown.map(r => r.REPORT_ID)) : new Set())} /></th>
                {['Report', 'Dynamic (view) → static (table)', 'Mode', 'Group · order', 'Last run', 'Rows', 'Active', ''].map(h => <th key={h} className={th}>{h}</th>)}
              </tr></thead>
              <tbody>
                {!reports && <tr><td colSpan={9} className="p-6 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></td></tr>}
                {shown.map(r => (
                  <tr key={r.REPORT_ID} className={`border-t border-gray-100 dark:border-slate-800 ${r.IS_ACTIVE ? '' : 'opacity-60'}`}>
                    <td className={td}><input type="checkbox" checked={picked.has(r.REPORT_ID)} onChange={e => {
                      const n = new Set(picked); if (e.target.checked) n.add(r.REPORT_ID); else n.delete(r.REPORT_ID); setPicked(n);
                    }} /></td>
                    <td className={td}><div className="font-semibold">{r.REPORT_NAME}</div>
                      <div className="text-[10px] text-gray-500 max-w-[240px] truncate" title={r.DESCRIPTION || ''}>{[r.CATEGORY, r.DESCRIPTION].filter(Boolean).join(' · ')}</div></td>
                    <td className={`${td} font-mono text-[10px]`}><div>{r.VIEW_SCHEMA}.{r.VIEW_NAME}
                      <span className="font-sans text-gray-500"> · {r.VIEW_MODE === 'MANAGED' ? `custom SQL v${r.DDL_VERSION}` : 'copied as is'}</span></div>
                      <div className="text-gray-600">→ {r.TARGET_SCHEMA}.{r.TARGET_TABLE}</div></td>
                    <td className={`${td} whitespace-nowrap`}>{r.LOAD_MODE.replace('_', ' ').toLowerCase()}{r.RETENTION_DAYS ? <div className="text-[10px] text-gray-500">keep {r.RETENTION_DAYS}d</div> : null}</td>
                    <td className={`${td} whitespace-nowrap`}>{r.SCHEDULE_GROUP} · {r.RUN_ORDER}
                      {r.DEPENDS_ON_REPORT_ID ? <div className="text-[10px] text-gray-500">after {nameOf[r.DEPENDS_ON_REPORT_ID] || `#${r.DEPENDS_ON_REPORT_ID}`}</div> : null}</td>
                    <td className={`${td} whitespace-nowrap`}><StatusPill s={r.LAST_STATUS} /><div className="text-[10px] text-gray-500">{ts(r.LAST_START)}{r.LAST_DURATION_SEC != null ? ` · ${secs(r.LAST_DURATION_SEC)}` : ''}</div>
                      {r.LAST_ERROR && <div className="text-[10px] text-red-700 max-w-[220px] truncate" title={r.LAST_ERROR}>{r.LAST_ERROR}</div>}</td>
                    <td className={`${td} text-right`}>{num(r.LAST_ROWS)}</td>
                    <td className={td}>
                      <button onClick={() => toggle(r)} disabled={!pageCan('edit')} title={pageCan('edit') ? (r.IS_ACTIVE ? 'Active - click to pause' : 'Paused - click to activate') : pageDenyTitle('edit')}
                              className={`relative inline-block w-8 h-4 rounded-full transition ${r.IS_ACTIVE ? 'bg-emerald-500' : 'bg-gray-300'} disabled:opacity-40`}>
                        <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${r.IS_ACTIVE ? 'left-4' : 'left-0.5'}`} />
                      </button>
                    </td>
                    <td className={`${td} whitespace-nowrap`}>
                      <button onClick={() => setEditing(r.REPORT_ID)} title="Edit" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><Pencil className="w-3.5 h-3.5" /></button>
                      <button onClick={() => run([r.REPORT_ID])} disabled={!canRun || running} title={canRun ? 'Run now' : pageDenyTitle('run')} className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-40"><Play className="w-3.5 h-3.5 text-emerald-700" /></button>
                      <button onClick={() => setPreviewing(r)} title="Preview: dynamic vs static" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><Eye className="w-3.5 h-3.5 text-sky-700" /></button>
                      <button onClick={() => { setHistoryFor(String(r.REPORT_ID)); setTab('history'); }} title="Run history" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><History className="w-3.5 h-3.5" /></button>
                      <button onClick={() => remove(r)} disabled={!pageCan('delete')} title={pageCan('delete') ? 'Remove from the registry' : pageDenyTitle('delete')}
                              className={`p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-40 ${busy === `del-${r.REPORT_ID}` ? 'bg-red-100' : ''}`}><Trash2 className="w-3.5 h-3.5 text-red-600" /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {reports && !shown.length && <div className="p-6 text-center text-[12px] text-gray-500">No reports registered yet - click Add reports.</div>}
          </div>
        </>
      )}

      {editing != null && (
        <ReportForm reportId={editing === 'new' ? null : editing} reports={reports || []}
                    onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
      )}
      {adding && (
        <SourcePicker onClose={() => setAdding(false)} onDone={() => { setAdding(false); load(); }}
                      onCustom={() => { setAdding(false); setEditing('new'); }} />
      )}
      {previewing && <PreviewModal report={previewing} onClose={() => setPreviewing(null)} />}
    </div>
  );
}
