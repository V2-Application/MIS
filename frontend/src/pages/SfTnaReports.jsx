import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Play, Users, Lock, ClipboardList } from 'lucide-react';
import toast from 'react-hot-toast';
import { listSfTnaReports, saveSfTnaReport, deleteSfTnaReport } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import SfTnaReport from './SfTnaReport';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — TNA REPORTS. The MIS Reports card list, the UI the users already know, over the
   TNA Report page. A report is a definition - grain, measures, stages, stage columns, filters,
   conditions, search, sort and a date window - stored in BRONZE.MIS_TNA_REPORT_DEF by ml-engine
   sf_tna_report.py.

   THE BUILDER IS THE TNA PAGE ITSELF, with a save panel at the bottom: whatever the page shows when
   Save is pressed is the report. Opening one is the same page started on the definition, and every
   run goes through that page's own engine, so the two cannot disagree. The Dump Scheduler's TNA
   kind can name a report too, and reads it at fire time. */

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

const WINDOW_TEXT = (w) => {
  if (!w || w.mode === 'all') return 'all dates';
  if (w.mode === 'fixed') return `${w.from || '…'} → ${w.to || '…'}`;
  const d = (n) => (n === null || n === undefined ? '…' : n === 0 ? 'today' : `${n > 0 ? '+' : ''}${n}d`);
  return `rolling ${d(w.from_off)} → ${d(w.to_off)}`;
};

export function SfTnaReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const canManage = pageCan('manage');
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');

  const reload = useCallback(() => listSfTnaReports(me)
    .then(({ data }) => setReports(data.reports || []))
    .catch(e => toast.error(e.response?.data?.detail || e.message)), [me]);

  useEffect(() => { setLoading(true); reload().finally(() => setLoading(false)); }, [reload]);

  // A fresh key per editor session, so the TNA page mounts on the definition being edited.
  const open = (r) => setEditing({ ...JSON.parse(JSON.stringify(r)), _k: Date.now() });
  const duplicate = (r) => open({ ...r, reportId: undefined, name: `${r.name} (copy)`, slug: '',
                                  isShared: false });

  const save = async (d) => {
    setBusy(true);
    try {
      await saveSfTnaReport({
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
    if (!window.confirm(`Delete the TNA report "${r.name}"?`)) return;
    try {
      await deleteSfTnaReport(r.reportId, me);
      toast.success('Deleted');
      reload();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  if (editing) return (
    <SfTnaReport key={editing._k} draft={editing} saving={busy}
      onSave={save} onCancel={() => setEditing(null)} />
  );

  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={ClipboardList} title="TNA Reports"
        description={'Saved views of the TNA Report: build it on the TNA page (group by, measures, stages, filters, '
          + 'conditions and dates) and save it. Every open reads the latest SRM extract, and a rolling date window moves '
          + "with today. The Dump Scheduler's TNA kind can write any of these to a folder."}
        onNew={() => open({ name: '', slug: '', description: '', isShared: false, showInSidebar: true, definition: null })}
        canNew={canManage} newTitle={canManage ? 'Start a new TNA report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />

      {loading && <p className="text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</p>}
      {!loading && !reports.length && <ReportListEmpty>No TNA reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {!loading && reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          const nf = Object.keys(def.filters || {}).length;
          const nc = (def.conditions || []).length;
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-mis-tna-reports/${r.slug}`} icon={ClipboardList}
              chips={{ title: 'Group by', items: def.group_by || [] }}
              facts={[['Measures', (def.measures || []).length || 'none'], ['Stages', (def.stages || []).length || 'none'],
                      ['Dates', `${def.date_basis || 'DELIVERY_DATE'} · ${WINDOW_TEXT(def.window)}`],
                      ['Filters', nf || 'none'], ['Conditions', nc || 'none'],
                      ...(def.search ? [['Search', `“${def.search}”`]] : [])]}
              mine={isMine(r.createdBy)} canManage={canManage} denyTitle={pageDenyTitle('manage')}
              onOpen={() => nav(`/sf-mis-tna-reports/${r.slug}`)}
              onEdit={() => open(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)} />
          );
        })}
      </div>
    </div>
  );
}

/* A saved report, opened: the TNA Report page started on its definition. */
export function SfTnaReportView() {
  const { slug } = useParams();
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfTnaReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(e.response?.data?.detail || e.message); setRep(null); });
  }, [slug, me]);
  const key = useMemo(() => (rep ? `${rep.reportId}:${rep.updatedAt}` : ''), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No TNA report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-mis-tna-reports" className="text-sky-600 hover:underline">Back to TNA Reports</Link>
    </div>
  );
  return <SfTnaReport key={key} report={rep} />;
}
