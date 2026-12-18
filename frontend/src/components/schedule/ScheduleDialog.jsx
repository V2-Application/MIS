/* One job's schedule, in the Dump Scheduler dialog's layout. Shared by Report Snapshots and Variant Art Export;
 * each passes its own Details (what it makes, and where) and saves through its own endpoint. */
import React, { useEffect, useMemo, useState } from 'react';
import { CalendarClock, Clock, Loader2, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { previewDumpSchedule } from '../../services/api';
import { apiError } from '../../lib/apiError';
import { buildTrigger, parseCronToForm, describeCron, toLocalInput, fmt, DOW, DEFAULT_TZ } from '../../lib/dumpSchedule';
import OwnerShare, { sharingFromRow, sharingBody, sharingProblem, useSharingOptions } from './OwnerShare';

export const lbl = 'block text-[11px] font-medium text-gray-600 mb-1';
export const inp = 'w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-blue-500';
const small = 'border border-gray-300 rounded px-2 py-1 text-sm';
// No "Every N min": a run rewrites the whole table, so minutes apart would only burn warehouse credits.
const FREQS = ['once', 'hourly', 'daily', 'weekly', 'monthly', 'advanced'];
const WAITS = [0, 30, 60, 120, 180, 240];

export function Section({ n, title, hint }) {
  return (
    <div className="flex items-center gap-2 border-b border-gray-200 pb-1.5 pt-2 first:pt-0">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[10px] font-bold text-white">{n}</span>
      <span className="text-[13px] font-semibold text-gray-800">{title}</span>
      {hint && <span className="text-[11px] text-gray-400 truncate">{hint}</span>}
    </div>
  );
}

const initial = (s, wait) => ({
  freq: 'daily', time: '07:30', minute: 0, everyN: 1, days: [1], dom: 1, rawCron: '', onceAt: '',
  ...(s ? (s.RUN_ONCE ? { freq: 'once', onceAt: toLocalInput(s.START_AT) } : parseCronToForm(s.CRON_EXPR)) : {}),
  startDate: s && !s.RUN_ONCE ? toLocalInput(s.START_AT) : '', endDate: s && !s.RUN_ONCE ? toLocalInput(s.END_AT) : '',
  timeoutMin: s?.TIMEOUT_MIN || '', enabled: s ? s.ENABLED : true, waitMinutes: s ? s.WAIT_MINUTES : wait,
  ...sharingFromRow(s),
});

/* onSave({cronExpr, startAt, endAt, runOnce, timeoutMin, enabled, waitMinutes}) and onRemove() return a promise; a
   rejection is shown here and the dialog stays open. onSave may return false when the Details are not complete.
   extra: more numbered sections between Settings and Schedule (extraCount of them, numbered from 3).
   sharing: show Owner + Who can see this, as the Dump Scheduler does, and send them with the save. */
export default function ScheduleDialog({ name, schedule, canEdit, denyTitle, details, detailsHint, defaultWait = 120, onTimeout, onSave, onRemove, onClose,
                                         extra = null, extraCount = 0, sharing = false }) {
  const [form, setForm] = useState(() => initial(schedule, defaultWait));
  const share = useSharingOptions(sharing);
  // A new schedule is the caller's own until an administrator picks someone else.
  useEffect(() => {
    if (sharing && share.ready && !schedule) setForm(f => (f.owner ? f : { ...f, owner: share.myName }));
  }, [sharing, share.ready, share.myName, schedule]);
  const [next, setNext] = useState([]);
  const [busy, setBusy] = useState('');
  const [sure, setSure] = useState(false);
  const set = (p) => setForm(f => ({ ...f, ...p }));
  const trig = useMemo(() => buildTrigger(form), [form]);
  const isOnce = form.freq === 'once';
  const waits = [...new Set([...WAITS, form.waitMinutes])].sort((a, b) => a - b);

  useEffect(() => {
    if (!trig.cronExpr) { setNext([]); return undefined; }
    let on = true;
    const t = setTimeout(() => {
      previewDumpSchedule({ cronExpr: trig.cronExpr, timezone: DEFAULT_TZ, startAt: trig.startAt, endAt: trig.endAt })
        .then(r => on && setNext(r.data.next || [])).catch(() => on && setNext([]));
    }, 300);
    return () => { on = false; clearTimeout(t); };
  }, [trig.cronExpr, trig.startAt, trig.endAt]);

  async function save() {
    if (!trig.cronExpr) { toast.error(isOnce ? 'Pick a date & time' : 'Set a schedule'); return; }
    if (form.freq === 'weekly' && !form.days.length) { toast.error('Pick at least one day'); return; }
    const shareBad = sharing ? sharingProblem(form, share.can.anyOwner) : '';
    if (shareBad) { toast.error(shareBad); return; }
    setBusy('save');
    try {
      const body = { ...trig, enabled: form.enabled, waitMinutes: form.waitMinutes, ...(sharing ? sharingBody(form, share.can.anyOwner) : {}) };
      if (await onSave(body) === false) { setBusy(''); return; }
      toast.success(`${name}: ${form.enabled ? describeCron(trig.cronExpr, trig.runOnce) : 'saved, paused'}`);
      onClose();
    } catch (e) { toast.error(apiError(e, 'Save')); setBusy(''); }
  }
  async function remove() {
    if (!sure) { setSure(true); return; }
    setBusy('remove');
    try {
      await onRemove();
      toast.success(`${name}: schedule removed. It runs only with Run now.`);
      onClose();
    } catch (e) { toast.error(apiError(e, 'Remove')); setBusy(''); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div role="dialog" aria-modal="true" aria-label={`Schedule of ${name}`} className="w-full max-w-2xl bg-white rounded-xl shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="bg-gradient-to-r from-blue-700 to-blue-500 px-4 py-3 rounded-t-xl flex items-center justify-between sticky top-0">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2"><CalendarClock size={15} /> {schedule ? 'Edit Schedule' : 'New Schedule'} · {name}</h2>
          <button onClick={onClose} aria-label="Close" className="text-white/80 hover:text-white"><X size={16} /></button>
        </div>

        <fieldset disabled={!canEdit || !!busy} className="p-4 space-y-3">
          <Section n={1} title="Details" hint={detailsHint} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {details}
            <label><span className={lbl}>Run on server</span>
              <input value="MIS" disabled title="Runs on the live MIS server" className={`${inp} bg-gray-100 text-gray-500 cursor-not-allowed`} /></label>
          </div>

          <Section n={2} title="Settings" hint="what to do when the morning loads are late" />
          <label className="block"><span className={lbl}>If yesterday&apos;s sale / stock is not loaded yet</span>
            <select value={form.waitMinutes} onChange={e => set({ waitMinutes: Number(e.target.value) })} className={inp}>
              {waits.map(w => <option key={w} value={w}>{w ? `Wait up to ${w % 60 ? `${w} min` : `${w / 60} h`}, then ${onTimeout}` : 'Do not check, run at the set time'}</option>)}
            </select></label>

          {extra}

          <Section n={3 + extraCount} title="Schedule" hint="when it runs (India time)" />
          <div><span className={lbl}>Frequency</span>
            <div className="flex flex-wrap gap-1.5">
              {FREQS.map(fr => (
                <button key={fr} type="button" aria-pressed={form.freq === fr} onClick={() => set({ freq: fr, ...(fr === 'advanced' && !form.rawCron ? { rawCron: trig.cronExpr } : {}) })}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border capitalize transition-colors
                    ${form.freq === fr ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>{fr}</button>
              ))}
            </div></div>

          <div className="bg-gray-50 rounded-lg p-3 space-y-2">
            {isOnce && (
              <label className="flex items-center gap-2 text-xs text-gray-600"><Clock size={13} /> Run once at
                <input type="datetime-local" value={form.onceAt} onChange={e => set({ onceAt: e.target.value })} className={small} /></label>
            )}
            {form.freq === 'minutes' && <p className="text-xs text-gray-600">Every {form.everyN} minutes (set in the Dump Scheduler). Pick a frequency above to change it.</p>}
            {form.freq === 'hourly' && (
              <label className="flex items-center gap-2 flex-wrap text-xs text-gray-600">Every
                <input type="number" min={1} max={23} value={form.everyN} onChange={e => set({ everyN: e.target.value })} className={`w-16 ${small}`} />
                hour(s), at minute
                <input type="number" min={0} max={59} value={form.minute} onChange={e => set({ minute: e.target.value })} className={`w-16 ${small}`} /></label>
            )}
            {['daily', 'weekly', 'monthly'].includes(form.freq) && (
              <label className="flex items-center gap-2 text-xs text-gray-600"><Clock size={13} /> At time
                <input type="time" value={form.time} onChange={e => set({ time: e.target.value })} className={small} /></label>
            )}
            {form.freq === 'weekly' && (
              <div className="flex flex-wrap gap-1">{DOW.map((d, i) => (
                <button key={d} type="button" aria-pressed={form.days.includes(i)}
                  onClick={() => set({ days: form.days.includes(i) ? form.days.filter(x => x !== i) : [...form.days, i] })}
                  className={`px-2 py-1 rounded text-xs font-medium border transition-colors ${form.days.includes(i) ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300'}`}>{d}</button>
              ))}</div>
            )}
            {form.freq === 'monthly' && (
              <label className="flex items-center gap-2 text-xs text-gray-600">On day
                <input type="number" min={1} max={31} value={form.dom} onChange={e => set({ dom: e.target.value })} className={`w-20 ${small}`} /> of the month</label>
            )}
            {form.freq === 'advanced' && (
              <label className="block text-xs text-gray-600">Cron expression (min hour dom month dow)
                <input value={form.rawCron} onChange={e => set({ rawCron: e.target.value })} placeholder="30 7 * * *" className={`mt-1 w-full font-mono ${small}`} /></label>
            )}
            <div className="text-[11px] text-gray-500 pt-1 border-t border-gray-200">Cron: <span className="font-mono text-gray-700">{trig.cronExpr || '—'}</span></div>
          </div>

          <details className="bg-gray-50 rounded-lg p-3">
            <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none">Advanced settings</summary>
            <div className="mt-2 space-y-2">
              {!isOnce && [['startDate', "Start (don't run before)"], ['endDate', 'Expire (auto-disable)']].map(([k, l]) => (
                <label key={k} className="flex items-center gap-2 text-xs text-gray-600"><span className="w-40">{l}</span>
                  <input type="datetime-local" value={form[k]} onChange={e => set({ [k]: e.target.value })} className={small} />
                  {form[k] && <button type="button" aria-label="Clear" onClick={() => set({ [k]: '' })} className="text-gray-400 hover:text-red-500"><X size={12} /></button>}</label>
              ))}
              <label className="flex items-center gap-2 text-xs text-gray-600"><span className="w-40">Give up after no progress for</span>
                <input type="number" min={1} value={form.timeoutMin} onChange={e => set({ timeoutMin: e.target.value })} placeholder="60" className={`w-20 ${small}`} /> minutes</label>
            </div>
          </details>

          <div><span className={lbl}>Next 5 runs</span>
            {next.length ? <ul className="text-xs text-gray-600 space-y-0.5">{next.map(t => <li key={t} className="font-mono">{fmt(t)}</li>)}</ul>
              : <div className="text-xs text-gray-400">Set a valid schedule to preview…</div>}</div>

          <label className="flex items-center gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={form.enabled} onChange={e => set({ enabled: e.target.checked })} /> Enabled (start running on the schedule)</label>

          {sharing && (
            <OwnerShare form={form} setForm={setForm} canManage={canEdit && form.myAccess !== 'view'} canAnyOwner={share.can.anyOwner}
              userOptions={share.users} myName={share.myName} roleOptions={share.roles.length ? share.roles : share.myRoles}
              myRoles={share.myRoles} shareAvailable={share.can.share !== false} />
          )}
        </fieldset>

        <div className="px-4 py-3 border-t border-gray-100 flex justify-end gap-2 sticky bottom-0 bg-white">
          {schedule && onRemove && (
            <button onClick={remove} disabled={!canEdit || !!busy} className="mr-auto px-3 py-1.5 rounded-lg text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 flex items-center gap-1.5">
              {busy === 'remove' ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}{sure ? 'Click again to remove' : 'Remove schedule'}</button>
          )}
          <button onClick={onClose} className="px-3 py-1.5 rounded-lg text-sm font-medium border border-gray-300 text-gray-600 hover:bg-gray-50">Cancel</button>
          <button onClick={save} disabled={!canEdit || !!busy} title={canEdit ? undefined : denyTitle}
            className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 flex items-center gap-2">
            {busy === 'save' ? <><Loader2 size={15} className="animate-spin" /> Saving…</> : 'Save Schedule'}</button>
        </div>
      </div>
    </div>
  );
}
