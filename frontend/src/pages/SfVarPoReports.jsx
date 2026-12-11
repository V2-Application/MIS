import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Play, Users, Lock, ShoppingCart } from 'lucide-react';
import toast from 'react-hot-toast';
import { listSfVarPoReports, saveSfVarPoReport, deleteSfVarPoReport } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import SfVarPo from './SfVarPo';
import { currentUsername, isMine } from '../services/api';

/* Snowflake MIS — PO VARIANT REPORTS. The saved-report card list over the PO Variant Article page,
   on its own definitions (BRONZE.MIS_VAR_PO_REPORT_DEF, ml-engine sf_var_po_report.py) - PO is its
   own tab and shares nothing with the other report lists.

   THE BUILDER IS THE PO PAGE ITSELF, with a save panel at the bottom: whatever the page shows when
   Save is pressed - grain, windows, measures, open book, filters, conditions, search, sort and the
   date window - is the report. Opening one is the same page started on it, so the two cannot
   disagree. */

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

const WINDOW_TEXT = (w) => {
  if (!w || w.mode === 'all') return 'anchored on today';
  if (w.mode === 'fixed') return `${w.from || '…'} → ${w.to || '…'}`;
  const d = (n) => (n === null || n === undefined ? '…' : n === 0 ? 'today' : `${n > 0 ? '+' : ''}${n}d`);
  return `rolling ${d(w.from_off)} → ${d(w.to_off)}`;
};

export function SfVarPoReportManager() {
  const nav = useNavigate();
  const me = currentUser();
  const canManage = pageCan('manage');
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');

  const reload = useCallback(() => listSfVarPoReports(me)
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
      await saveSfVarPoReport({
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
    if (!window.confirm(`Delete the PO report "${r.name}"?`)) return;
    try {
      await deleteSfVarPoReport(r.reportId, me);
      toast.success('Deleted');
      reload();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  if (editing) return (
    <SfVarPo key={editing._k} draft={editing} saving={busy}
      onSave={save} onCancel={() => setEditing(null)} />
  );

  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={ShoppingCart} title="PO Variant Reports"
        description={'Saved views of the PO Variant Article page: group by, delivery months or windows (TD / LW / MTD / YTD / '
          + 'RANGE on the PO date), measures, the open book, plan columns (INT-PR / AUTO-PR / OTB), filters and conditions. '
          + 'Every open reads the nightly GOLD PO / GRC snapshot; a report saved without dates anchors on the day it is opened.'}
        onNew={() => open({ name: '', slug: '', description: '', isShared: false, showInSidebar: true, definition: null })}
        canNew={canManage} newTitle={canManage ? 'Start a new PO variant report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />

      {loading && <p className="text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</p>}
      {!loading && !reports.length && <ReportListEmpty>No PO variant reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {!loading && reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          const nf = Object.keys(def.filters || {}).length;
          const nc = (def.conditions || []).length;
          const n = def.months || 12;
          const monthsLay = def.layout === 'MONTHS' || def.layout === 'MONTHS_V';
          const layout = monthsLay
            ? `Delivery months${def.layout === 'MONTHS_V' ? ' (vertical)' : ''} · CM${n > 1 ? ` … CM+${n - 1}` : ''} + GRC`
            : `Windows · ${(def.windows || []).join(' / ') || 'none'}`;
          const measures = monthsLay ? null
            : `${(def.measures || []).length} window · ${(def.open_measures || []).length} open-book`;
          // Plan columns (INT-PR / AUTO-PR / OTB) - MONTHS only; a report saved before them is Off.
          const PLAN_LBL = { MAJ: 'MAJ CAT', SZ: 'Size', SEG: 'Segment', VND: 'Vendor', YRN: 'Fabric MVGR (Yarn)',
                             FIT: 'Fit', CLR: 'Colour', GAC: 'Gen-Art × Colour' };
          const plan = monthsLay
            ? (PLAN_LBL[def.plan_level] ? `${PLAN_LBL[def.plan_level]} · INT-PR / AUTO-PR / OTB` : 'Off') : null;
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-mis-var-po-reports/${r.slug}`} icon={ShoppingCart}
              chips={{ title: 'Group by', items: def.group_by || [] }}
              facts={[['Layout', layout], ...(measures ? [['Measures', measures]] : []),
                      ...(plan ? [['Plan', plan]] : []),
                      ['Dates', WINDOW_TEXT(def.window)],
                      ['Filters', nf || 'none'], ['Conditions', nc || 'none'],
                      ...(def.search ? [['Search', `“${def.search}”`]] : [])]}
              mine={isMine(r.createdBy)} canManage={canManage}
              view={r.viewName}
              viewTitle={r.viewName && `Published as ${r.viewName} — dates as at its last publish (rewritten daily). Click to copy`}
              onOpen={() => nav(`/sf-mis-var-po-reports/${r.slug}`)}
              onEdit={() => open(r)} onDuplicate={() => duplicate(r)} onDelete={() => remove(r)} />
          );
        })}
      </div>
    </div>
  );
}

/* A saved report, opened: the PO Variant Article page started on its definition. */
export function SfVarPoReportView() {
  const { slug } = useParams();
  const me = currentUser();
  const [rep, setRep] = useState(undefined);
  useEffect(() => {
    setRep(undefined);
    listSfVarPoReports(me)
      .then(({ data }) => setRep((data.reports || []).find(r => r.slug === slug) || null))
      .catch(e => { toast.error(e.response?.data?.detail || e.message); setRep(null); });
  }, [slug, me]);
  const key = useMemo(() => (rep ? `${rep.reportId}:${rep.updatedAt}` : ''), [rep]);
  if (rep === undefined) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  if (!rep) return (
    <div className="p-6 text-sm text-gray-500">
      No PO variant report <span className="font-mono">{slug}</span> that you can see.{' '}
      <Link to="/sf-mis-var-po-reports" className="text-sky-600 hover:underline">Back to PO Variant Reports</Link>
    </div>
  );
  return <SfVarPo key={key} report={rep} />;
}
