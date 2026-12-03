import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Play, Users, Lock, PackageOpen } from 'lucide-react';
import toast from 'react-hot-toast';
import { listSfVarPoPendReports, saveSfVarPoPendReport, deleteSfVarPoPendReport } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import SfVarPoPend from './SfVarPoPend';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — VARIANT ARTICLE PO PENDING REPORTS. Saved reports over the PO Pending tab, on
   their own definitions (BRONZE.MIS_VAR_PO_PEND_REPORT_DEF, ml-engine sf_var_po_pend_report.py) -
   a separate tab, sharing nothing with the PO Variant Reports.

   THE BUILDER IS THE PO PENDING PAGE ITSELF, with the column picker and a save panel: the columns
   kept, filters, conditions, search, sort and the To date are the report. */

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

const WINDOW_TEXT = (w) => {
  if (!w || w.mode === 'all') return 'current month';
  if (w.mode === 'fixed') return `as at ${w.to || '…'}`;
  const n = w.to_off;
  return `as at ${n === null || n === undefined || n === 0 ? 'today' : `${n > 0 ? '+' : ''}${n}d`}`;
};
// The CM+k delivery-month blocks a report keeps; absent = all twelve.
const MONTHS_TEXT = (m) => (!Array.isArray(m) ? 'CM + 12 months'
  : !m.length ? 'CM only' : `CM + ${m.map(k => `CM+${k}`).join(', ')}`);

export function SfVarPoPendReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const canManage = pageCan('manage');
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');

  const reload = useCallback(() => listSfVarPoPendReports(me)
    .then(({ data }) => setReports(data.reports || []))
    .catch(e => toast.error(e.response?.data?.detail || e.message)), [me]);

  useEffect(() => { setLoading(true); reload().finally(() => setLoading(false)); }, [reload]);

  // A fresh key per editor session, so the PO page mounts on the definition being edited.
  const open = (r) => setEditing({ ...JSON.parse(JSON.stringify(r)), _k: Date.now() });
  const duplicate = (r) => open({ ...r, reportId: undefined, name: `${r.name} (copy)`, slug: '',
                                  isShared: false });

  const save = async (d) => {
    setBusy(true);
    try {
      await saveSfVarPoPendReport({
        report_id: d.reportId || null, name: d.name, slug: d.slug || null,
        description: d.description || '', definition: d.definition,
        is_shared: !!d.isShared, show_in_sidebar: d.showInSidebar !== false, user: me,
      });
      toast.success('Report saved');
      setEditing(null);
      reload();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 12000 });
    } finally { setBusy(false); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete the PO pending report "${r.name}"?`)) return;
    try {
      await deleteSfVarPoPendReport(r.reportId, me);
      toast.success('Deleted');
      reload();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  if (editing) return (
    <SfVarPoPend key={editing._k} draft={editing} saving={busy}
      onSave={save} onCancel={() => setEditing(null)} />
  );

  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={PackageOpen} title="Variant Article PO Pending Reports"
        description={'Saved views of the PO Pending sheet: the columns kept (all six = one row per PO line; fewer rolls the '
          + 'numbers up), the delivery-month blocks, filters and conditions. Every open reads BRONZE.ST_VAR_PO as last '
          + 'loaded; a report saved without a To date is always the current month.'}
        onNew={() => open({ name: '', slug: '', description: '', isShared: false, showInSidebar: true, definition: null })}
        canNew={canManage} newTitle={canManage ? 'Start a new PO pending report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />

      {loading && <p className="text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</p>}
      {!loading && !reports.length && <ReportListEmpty>No PO pending reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {!loading && reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          const nf = Object.keys(def.filters || {}).length;
          const nc = (def.conditions || []).length;
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-mis-var-po-pend-reports/${r.slug}`} icon={PackageOpen}
              chips={{ title: 'Columns', items: def.group_by || [] }}
              facts={[['To date', WINDOW_TEXT(def.window)], ['Months', MONTHS_TEXT(def.months)],
                      ['Filters', nf || 'none'], ['Conditions', nc || 'none'],
                      ...(def.search ? [['Search', `“${def.search}”`]] : [])]}
              mine={isMine(r.createdBy)} canManage={canManage} denyTitle={pageDenyTitle('manage')}
              view={r.viewName}
              viewTitle={r.viewName && `Published as ${r.viewName} — dates as at its last publish (rewritten daily). Click to copy`}
              onOpen={() => nav(`/sf-mis-var-po-pend-reports/${r.slug}`)}
              onEdit={() => open(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)} />
          );
        })}
      </div>
    </div>
  );
}

/* A saved report, opened: the PO Variant Article page started on its definition. */
export function SfVarPoPendReportView() {
  const { slug } = useParams();
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfVarPoPendReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(e.response?.data?.detail || e.message); setRep(null); });
  }, [slug, me]);
  const key = useMemo(() => (rep ? `${rep.reportId}:${rep.updatedAt}` : ''), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No PO pending report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-mis-var-po-pend-reports" className="text-sky-600 hover:underline">Back to PO Pending Reports</Link>
    </div>
  );
  return <SfVarPoPend key={key} report={rep} />;
}
