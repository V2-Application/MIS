/* Custom Report Builder (/custom-reports, custom_report:*) - 17-Dec-2026.
 *
 * Build a report from catalogue datasets joined on their key columns, in a 7-step wizard, without writing
 * SQL; validate it (errors block, warnings need a reason); publish it as a view in V2RETAIL.REPORTING
 * (optionally copied daily by Report Snapshots); watch its health here.
 * Backend: ml-engine app/api/custom_reports.py + app/custom_report/. Design: docs/CUSTOM_REPORT_BUILDER.md.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Wand2, Plus, RefreshCw, Loader2, Pencil, Trash2, Search, CheckCircle2, XCircle, FileEdit, History, RotateCcw } from 'lucide-react';
import toast from 'react-hot-toast';
import { crList, crDelete, crGet, crRestore } from '../services/customReportApi';
import { apiError } from '../lib/apiError';
import { pageCan, pageDenyTitle } from '../services/permGate';
import Wizard from '../components/customReports/Wizard';
import { CatalogTab, KeyMapTab } from '../components/customReports/CatalogAdmin';
import { btn, primary } from '../components/customReports/ui';

const ts = (v) => (v ? String(v).replace('T', ' ').slice(0, 16) : '');
const th = 'px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 whitespace-nowrap';
const td = 'px-3 py-2 text-[11px] align-top';

function Health({ h }) {
  if (!h) return null;
  const map = { OK: ['bg-emerald-100 text-emerald-800', CheckCircle2, 'healthy'], FAIL: ['bg-red-100 text-red-800', XCircle, 'needs attention'],
    DRAFT: ['bg-gray-100 text-gray-600', FileEdit, 'draft'] };
  const [cls, Icon, word] = map[h.state] || map.DRAFT;
  return (
    <div>
      <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${cls}`}><Icon className="w-3 h-3" />{word}</span>
      {h.notes?.map(n => <div key={n} className="text-[10px] text-red-700 mt-0.5 max-w-[22rem]">{n}</div>)}
      {h.table && <div className="text-[10px] text-gray-500 mt-0.5">table {h.table.name}: {h.table.status ? `${h.table.status.toLowerCase()} ${ts(h.table.at)}${h.table.rows != null ? ` · ${Number(h.table.rows).toLocaleString('en-IN')} rows` : ''}` : 'not run yet'}
        {h.table.active === false && ' · paused'}</div>}
    </div>
  );
}

function Versions({ id, onRestored }) {
  const [data, setData] = useState(null);
  useEffect(() => { crGet(id).then(r => setData(r.data)).catch(e => toast.error(apiError(e, 'Versions'))); }, [id]);
  async function restore(v) {
    try { await crRestore(id, v); toast.success(`Version ${v} is the draft now - validate and publish it to make it live`); onRestored(); }
    catch (e) { toast.error(apiError(e, 'Restore')); }
  }
  if (!data) return <Loader2 className="w-4 h-4 animate-spin" />;
  return (
    <div className="grid md:grid-cols-2 gap-3">
      <div>
        <div className="text-[11px] font-bold mb-1">Published versions</div>
        {!data.versions.length && <div className="text-[11px] text-gray-400">none yet</div>}
        {data.versions.map(v => {
          const acks = JSON.parse(v.ACK_JSON || '[]');
          return (
            <div key={v.VERSION_NO} className="text-[11px] border-t border-gray-100 py-1 flex gap-2">
              <b>v{v.VERSION_NO}</b><span>{ts(v.PUBLISHED_ON)} · {v.PUBLISHED_BY}</span>
              <span className="text-gray-500 truncate">{v.CHANGE_NOTE}</span>
              {acks.length > 0 && <span className="text-amber-700" title={acks.map(a => `${a.code}: ${a.reason}`).join('\n')}>{acks.length} warning(s) accepted</span>}
              <button onClick={() => restore(v.VERSION_NO)} disabled={!pageCan('manage')} className="ml-auto text-sky-700 inline-flex items-center gap-0.5"><RotateCcw className="w-3 h-3" />to draft</button>
            </div>
          );
        })}
      </div>
      <div>
        <div className="text-[11px] font-bold mb-1">Audit</div>
        {data.audit.map(a => <div key={a.AUDIT_ID} className="text-[11px] border-t border-gray-100 py-0.5"><b>{a.ACTION}</b> · {a.ACTED_BY} · {ts(a.ACTED_ON)}</div>)}
      </div>
    </div>
  );
}

function Stat({ label, value, tone, ready }) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`text-lg font-bold ${tone}`}>{ready ? value : '–'}</div>
    </div>
  );
}

export default function CustomReportBuilder() {
  const [tab, setTab] = useState('reports');
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState('');
  const [wizard, setWizard] = useState(null);       // 'new' | report id
  const [open, setOpen] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const load = () => crList().then(r => setRows(r.data.reports)).catch(e => { toast.error(apiError(e, 'Custom reports')); setRows([]); });
  useEffect(() => { load(); }, []);

  const shown = useMemo(() => (rows || []).filter(r => !q || `${r.REPORT_NAME} ${r.CATEGORY || ''} ${r.VIEW_NAME || ''}`.toLowerCase().includes(q.toLowerCase())), [rows, q]);
  const counts = useMemo(() => {
    const c = { total: 0, published: 0, draft: 0, fail: 0 };
    (rows || []).forEach(r => { c.total++; if (r.STATUS === 'PUBLISHED') c.published++; else c.draft++; if (r.HEALTH?.state === 'FAIL') c.fail++; });
    return c;
  }, [rows]);

  async function remove(r) {
    if (confirmDel !== r.REPORT_ID) {
      setConfirmDel(r.REPORT_ID);
      toast(`Click delete again to remove ${r.REPORT_NAME} (its view${r.SNAPSHOT_REPORT_ID ? ' and table' : ''} stay in Snowflake)`, { icon: '⚠️' });
      setTimeout(() => setConfirmDel(c => (c === r.REPORT_ID ? null : c)), 4000);
      return;
    }
    setConfirmDel(null);
    try { const { data } = await crDelete(r.REPORT_ID); toast.success(`Removed ${r.REPORT_NAME}${data.note ? ` - ${data.note}` : ''}`); load(); }
    catch (e) { toast.error(apiError(e, 'Delete')); }
  }

  return (
    <div className="p-4 sm:p-6 max-w-[1600px] mx-auto space-y-3">
      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2 text-gray-900 dark:text-slate-100"><Wand2 className="w-6 h-6 text-red-600" />Custom Report Builder</h1>
        <p className="text-[12px] text-gray-600 dark:text-slate-400 mt-1 max-w-5xl">
          Build a report from the <b>catalogue datasets</b>, joined on their <b>key columns</b>, in seven steps - no SQL. Every report is
          <b> validated</b> before it is published (wrong keys, repeating rows, low match, missing filters on large data); it is published as a
          <b> view</b> in V2RETAIL.REPORTING and, if chosen, copied into a <b>daily table</b> by Report Snapshots. Each publish is a version with its accepted warnings.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <Stat label="Reports" value={counts.total} tone="text-gray-800" ready={!!rows} />
        <Stat label="Published" value={counts.published} tone="text-emerald-700" ready={!!rows} />
        <Stat label="Drafts" value={counts.draft} tone="text-gray-600" ready={!!rows} />
        <Stat label="Need attention" value={counts.fail} tone="text-red-700" ready={!!rows} />
      </div>

      <div className="flex items-center gap-1 border-b border-gray-200 dark:border-slate-700">
        {[['reports', 'Reports'], ['catalog', 'Catalogue'], ['keys', 'Key map']].map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 text-[12px] font-semibold border-b-2 ${tab === k ? 'border-red-600 text-red-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}>{l}</button>
        ))}
      </div>

      {tab === 'catalog' && <CatalogTab />}
      {tab === 'keys' && <KeyMapTab />}
      {tab === 'reports' && (
        <>
          <div className="flex items-center gap-2">
            <div className="relative"><Search className="w-3.5 h-3.5 absolute left-2 top-1.5 text-gray-400" />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search reports…" className="pl-7 pr-2 py-1 text-[12px] rounded border border-gray-300 w-64" /></div>
            <div className="ml-auto flex gap-2">
              <button onClick={load} className={btn}><RefreshCw className="w-3.5 h-3.5" />Refresh</button>
              <button onClick={() => setWizard('new')} disabled={!pageCan('manage')} title={pageCan('manage') ? '' : pageDenyTitle('manage')} className={primary}><Plus className="w-3.5 h-3.5" />New report</button>
            </div>
          </div>
          <div className="bg-white dark:bg-slate-900 rounded-xl border border-gray-200 dark:border-slate-700 shadow-sm overflow-auto">
            <table className="w-full">
              <thead className="bg-gray-50 dark:bg-slate-800"><tr>{['Report', 'Published as', 'Health', 'Last change', 'Actions'].map(h => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody>
                {!rows && <tr><td colSpan={5} className="p-6 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></td></tr>}
                {rows && !shown.length && <tr><td colSpan={5} className="p-8 text-center text-[11px] text-gray-400">No custom reports yet. Click New report (an admin fills the Catalogue first).</td></tr>}
                {shown.map(r => (
                  <React.Fragment key={r.REPORT_ID}>
                    <tr className="border-t border-gray-100 dark:border-slate-800 hover:bg-gray-50">
                      <td className={td}><div className="font-semibold text-[12px]">{r.REPORT_NAME}</div>
                        <div className="text-[10px] text-gray-500">{r.CATEGORY}{r.DESCRIPTION ? ` · ${r.DESCRIPTION}` : ''}</div></td>
                      <td className={td}>{r.STATUS === 'PUBLISHED'
                        ? <><div className="font-mono text-[10px]">REPORTING.{r.VIEW_NAME}</div><div className="text-[10px] text-gray-500">v{r.PUBLISHED_VERSION} · {r.OUTPUT_TYPE === 'TABLE' ? 'view + daily table' : 'view'} · {ts(r.PUBLISHED_ON)}</div></>
                        : <span className="text-[10px] text-gray-400">not published</span>}</td>
                      <td className={td}><Health h={r.HEALTH} /></td>
                      <td className={td}>{ts(r.UPDATED_ON)}<div className="text-[10px] text-gray-500">{r.UPDATED_BY}</div></td>
                      <td className={`${td} whitespace-nowrap`}>
                        <button onClick={() => setWizard(r.REPORT_ID)} className="p-1 rounded text-gray-600 hover:bg-gray-100" title="Open in the wizard"><Pencil className="w-3.5 h-3.5" /></button>
                        <button onClick={() => setOpen(open === r.REPORT_ID ? null : r.REPORT_ID)} className="p-1 rounded text-gray-600 hover:bg-gray-100" title="Versions and audit"><History className="w-3.5 h-3.5" /></button>
                        <button onClick={() => remove(r)} disabled={!pageCan('delete')} title={pageCan('delete') ? 'Remove (view and table stay)' : pageDenyTitle('delete')}
                                className={`p-1 rounded text-red-600 hover:bg-red-50 disabled:opacity-40 ${confirmDel === r.REPORT_ID ? 'bg-red-100' : ''}`}><Trash2 className="w-3.5 h-3.5" /></button>
                      </td>
                    </tr>
                    {open === r.REPORT_ID && <tr className="bg-gray-50/60"><td colSpan={5} className="px-4 py-3"><Versions id={r.REPORT_ID} onRestored={load} /></td></tr>}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {wizard && <Wizard reportId={wizard === 'new' ? null : wizard} onClose={() => { setWizard(null); load(); }} onSaved={() => {}} />}
    </div>
  );
}
