import React, { useEffect, useState } from 'react';
import { ClipboardCheck, X } from 'lucide-react';
import ConfigActionBar from '../ConfigActionBar';
import { METRIC_LABEL, metricFmt } from '../../lib/commandCenterFormat';

/* Turn an insight into a tracked action. Nothing saves until Save (bottom bar, house rule); the KPI
   it is measured on is frozen by the server at Save time so the tracker can show before -> now. */

const plusDays = (n) => {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000 + n * 86400000);
  return d.toISOString().slice(0, 10);
};

function CcAssignModal({ insight, roles, scopeLabel, onSave, onClose }) {
  const blank = () => ({
    title: insight?.action?.title || insight?.title || '',
    ownerRole: insight?.action?.owner || roles?.[0] || 'Merchandising',
    ownerName: '', due: plusDays(7), priority: insight?.severity === 'critical' ? 'High' : 'Medium',
    note: insight?.action?.playbook || '',
  });
  const [f, setF] = useState(blank);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { setF(blank()); setErr(null); }, [insight]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!insight) return null;
  const dirty = JSON.stringify(f) !== JSON.stringify(blank());
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async () => {
    if (!f.title.trim()) { setErr('Give the action a title.'); return; }
    setSaving(true); setErr(null);
    try { await onSave(f); } catch (e) { setErr(e?.response?.data?.error || e?.response?.data?.detail || e.message); } finally { setSaving(false); }
  };

  const field = 'mt-1 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[13px] text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3" role="dialog" aria-modal="true" aria-label="Assign action">
      <button type="button" className="absolute inset-0 bg-slate-900/50" onClick={onClose} aria-label="Close" />
      <div className="relative w-full max-w-[520px] rounded-2xl bg-white p-5 shadow-2xl dark:bg-slate-900">
        <div className="flex items-start gap-2">
          <ClipboardCheck size={18} className="mt-0.5 text-blue-600" />
          <div className="min-w-0 flex-1">
            <h2 className="text-[16px] font-semibold text-slate-900 dark:text-white">Assign an action</h2>
            <div className="text-[12px] text-slate-500">{insight.title} · {scopeLabel}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="mt-4 grid gap-3">
          <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Action
            <input className={field} value={f.title} onChange={set('title')} maxLength={300} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Owner team
              <select className={field} value={f.ownerRole} onChange={set('ownerRole')}>
                {(roles || []).map((r) => <option key={r}>{r}</option>)}
              </select>
            </label>
            <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Person (optional)
              <input className={field} value={f.ownerName} onChange={set('ownerName')} maxLength={120} placeholder="Name" />
            </label>
            <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Due date
              <input type="date" className={field} value={f.due} onChange={set('due')} />
            </label>
            <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Priority
              <select className={field} value={f.priority} onChange={set('priority')}>
                {['High', 'Medium', 'Low'].map((p) => <option key={p}>{p}</option>)}
              </select>
            </label>
          </div>
          <label className="text-[12px] font-medium text-slate-600 dark:text-slate-300">Note / instructions
            <textarea className={field} rows={3} value={f.note} onChange={set('note')} maxLength={2000} />
          </label>
          {insight.metric && (
            <div className="rounded-lg bg-slate-50 px-3 py-2 text-[12px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              Tracked on <b>{METRIC_LABEL[insight.metric] || insight.metric}</b> ({insight.metricWin}{insight.metricCmp ? ` vs ${insight.metricCmp}` : ''}) -
              today {metricFmt(insight.metric, insight.value)}. The tracker shows how it moves from here.
            </div>
          )}
          {err && <div className="text-[12px] text-[#b42318]">{err}</div>}
        </div>
        <div className="mt-4 border-t border-slate-100 pt-3 dark:border-slate-800">
          <ConfigActionBar dirty={dirty} saving={saving} onSave={save} onReset={() => setF(blank())} />
        </div>
      </div>
    </div>
  );
}

export default CcAssignModal;
