import React, { useEffect, useRef, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import ConfigActionBar from '../ConfigActionBar';
import GlassModal from '../hud/GlassModal';
import { METRIC_LABEL, metricFmt } from '../../lib/commandCenterFormat';

/* Turn an insight into a tracked action. Nothing saves until Save (bottom bar, house rule); the KPI
   it is measured on is frozen by the server at Save time so the tracker can show before -> now.
   Command HUD skin (Phase 4): GlassModal (focus trap, Escape, focus return) around the same form. */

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
  const firstRef = useRef(null);   // initial focus: the Action field
  useEffect(() => { setF(blank()); setErr(null); }, [insight]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!insight) return null;
  const dirty = JSON.stringify(f) !== JSON.stringify(blank());
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

  const save = async () => {
    if (!f.title.trim()) { setErr('Give the action a title.'); return; }
    setSaving(true); setErr(null);
    try { await onSave(f); } catch (e) { setErr(e?.response?.data?.error || e?.response?.data?.detail || e.message); } finally { setSaving(false); }
  };

  const field = 'mt-1 w-full rounded-md border border-line bg-card/80 px-2.5 py-1.5 text-[13px] text-content transition-[border-color,box-shadow] duration-fast '
    + 'focus:border-brand/60 focus:outline-none focus:ring-2 focus:ring-brand/15 dark:border-line-strong/70 dark:bg-base/60';
  const lbl = 'font-hud text-[11.5px] font-semibold uppercase tracking-[0.1em] text-content-secondary';
  return (
    <GlassModal
      open
      onClose={onClose}
      size="md"
      initialFocusRef={firstRef}
      title={<span className="inline-flex items-center gap-2"><ClipboardCheck size={16} className="text-gold-ink" aria-hidden="true" />Assign an action</span>}
      description={`${insight.title} · ${scopeLabel}`}
      footer={(
        <div className="w-full">
          <ConfigActionBar dirty={dirty} saving={saving} onSave={save} onReset={() => setF(blank())} />
        </div>
      )}
    >
      <div className="grid gap-3">
        <label className={lbl}>Action
          <input ref={firstRef} className={field} value={f.title} onChange={set('title')} maxLength={300} />
        </label>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={lbl}>Owner team
            <select className={field} value={f.ownerRole} onChange={set('ownerRole')}>
              {(roles || []).map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          <label className={lbl}>Person (optional)
            <input className={field} value={f.ownerName} onChange={set('ownerName')} maxLength={120} placeholder="Name" />
          </label>
          <label className={lbl}>Due date
            <input type="date" className={field} value={f.due} onChange={set('due')} />
          </label>
          <label className={lbl}>Priority
            <select className={field} value={f.priority} onChange={set('priority')}>
              {['High', 'Medium', 'Low'].map((p) => <option key={p}>{p}</option>)}
            </select>
          </label>
        </div>
        <label className={lbl}>Note / instructions
          <textarea className={field} rows={3} value={f.note} onChange={set('note')} maxLength={2000} />
        </label>
        {insight.metric && (
          <div className="rounded-md border border-neon-cyan/25 border-l-[3px] border-l-neon-cyan bg-neon-cyan/5 px-3 py-2 text-[12px] text-content-body">
            Tracked on <b>{METRIC_LABEL[insight.metric] || insight.metric}</b> ({insight.metricWin}{insight.metricCmp ? ` vs ${insight.metricCmp}` : ''}) -
            today {metricFmt(insight.metric, insight.value)}. The tracker shows how it moves from here.
          </div>
        )}
        {err && <div role="alert" className="text-[12px] text-danger">{err}</div>}
      </div>
    </GlassModal>
  );
}

export default CcAssignModal;
