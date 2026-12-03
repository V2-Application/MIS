import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import { X, Plus, Trash2, Pencil, Save } from 'lucide-react';
import { pageCan } from '../../services/permGate';
import { getHomeEvents, createHomeEvent, updateHomeEvent, deleteHomeEvent, getAdminRoleNames } from '../../services/api';
import { apiError } from '../../lib/apiError';
import { EVENT_KINDS } from './eventKinds';

/* Admin editor for the Home "Today" bar events (sale events, plan freezes,
 * deadlines, holidays). Opened from the ✎ chip on the bar; only shown to
 * admin:manage, and the server checks the same permission. */

const blank = { title: '', kind: 'sale', startDate: '', endDate: '', roles: [] };

// Role Management → Home: add = home:manage, edit = home:edit, delete = home:delete.
const HOME = { module: 'home' };

export default function EventsManager({ onClose, onChanged }) {
  const [rows, setRows] = useState([]);
  const [roleNames, setRoleNames] = useState([]);
  const [form, setForm] = useState(blank);
  const [editId, setEditId] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = () => getHomeEvents(true).then(r => setRows(r.data?.events || [])).catch(e => toast.error(apiError(e)));
  useEffect(() => { load(); getAdminRoleNames().then(setRoleNames); }, []);
  useEffect(() => {
    const k = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const toggleRole = r => set('roles', form.roles.includes(r) ? form.roles.filter(x => x !== r) : [...form.roles, r]);

  const save = async () => {
    if (!form.title.trim() || !form.startDate) { toast.error('Title and start date are required'); return; }
    setBusy(true);
    try {
      const body = { ...form, endDate: form.endDate || null };
      if (editId) await updateHomeEvent(editId, body); else await createHomeEvent(body);
      toast.success(editId ? 'Event updated' : 'Event added');
      setForm(blank); setEditId(null);
      await load(); onChanged?.();
    } catch (e) { toast.error(apiError(e)); }
    setBusy(false);
  };
  const edit = r => {
    setEditId(r.id);
    setForm({ title: r.title, kind: r.kind, startDate: r.startDate, endDate: r.endDate || '',
              roles: String(r.roles || '').split(',').filter(Boolean) });
  };
  const remove = async r => {
    try { await deleteHomeEvent(r.id); toast.success('Event deleted'); await load(); onChanged?.(); }
    catch (e) { toast.error(apiError(e)); }
  };

  const n = new Date();
  const today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  const inp = 'h-7 px-2 rounded-md border border-gray-300 bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-300';

  return createPortal(
    <div className="app-overlay fixed inset-0 z-[80] flex items-start justify-center pt-[8vh] bg-black/40 cmdk-fade" onMouseDown={onClose}>
      <div className="cmdk-pop w-[min(720px,94vw)] max-h-[84vh] flex flex-col rounded-xl bg-white shadow-2xl border border-gray-200 overflow-hidden"
           onMouseDown={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-2.5 border-b border-gray-200">
          <div className="flex-1">
            <div className="font-bold text-gray-800">Home events</div>
            <div className="text-gray-500">Countdown chips on everyone’s Home page — sale events, plan freezes, deadlines, holidays.</div>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-gray-100 text-gray-500"><X size={16} /></button>
        </div>

        {/* form */}
        <div className="px-4 py-3 border-b border-gray-200 bg-gray-50 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${inp} flex-1 min-w-[200px]`} placeholder="Title, e.g. EOSS, Plan freeze, Budget submission"
                   value={form.title} maxLength={120} onChange={e => set('title', e.target.value)} />
            <select className={inp} value={form.kind} onChange={e => set('kind', e.target.value)}>
              {Object.entries(EVENT_KINDS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-gray-600">
            <label className="flex items-center gap-1">From <input type="date" className={inp} value={form.startDate} onChange={e => set('startDate', e.target.value)} /></label>
            <label className="flex items-center gap-1">To <input type="date" className={inp} value={form.endDate} min={form.startDate || undefined} onChange={e => set('endDate', e.target.value)} /></label>
            <span className="text-gray-400">(leave “To” empty for a one-day event or deadline)</span>
          </div>
          {roleNames.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-gray-600 mr-1">Show to:</span>
              <button type="button" onClick={() => set('roles', [])}
                className={`px-2 h-6 rounded-full border ${!form.roles.length ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-300'}`}>Everyone</button>
              {roleNames.map(r => (
                <button key={r} type="button" onClick={() => toggleRole(r)}
                  className={`px-2 h-6 rounded-full border ${form.roles.includes(r) ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-gray-600 border-gray-300'}`}>{r}</button>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2">
            {editId && <button onClick={() => { setEditId(null); setForm(blank); }} className="px-3 h-7 rounded-md border border-gray-300 text-gray-600 hover:bg-white">Cancel edit</button>}
            <button onClick={save} disabled={busy || !pageCan(editId ? 'edit' : 'manage', HOME)}
              className="inline-flex items-center gap-1 px-3 h-7 rounded-md bg-indigo-600 text-white font-semibold hover:bg-indigo-700 disabled:opacity-50">
              {editId ? <><Save size={12} /> Save</> : <><Plus size={12} /> Add event</>}
            </button>
          </div>
        </div>

        {/* list */}
        <div className="flex-1 overflow-auto">
          {!rows.length && <div className="p-6 text-center text-gray-400">No events yet — add the first one above.</div>}
          {rows.map(r => {
            const K = EVENT_KINDS[r.kind] || EVENT_KINDS.info;
            const past = (r.endDate || r.startDate) < today;
            return (
              <div key={r.id} className={`flex items-center gap-2 px-4 py-1.5 border-b border-gray-100 ${past ? 'opacity-50' : ''}`}>
                <K.icon size={13} className={K.color} />
                <span className="font-semibold text-gray-800 flex-1 truncate">{r.title}</span>
                <span className="text-gray-500 tabular-nums">{r.startDate}{r.endDate && r.endDate !== r.startDate ? ` → ${r.endDate}` : ''}</span>
                <span className="text-gray-400 w-40 truncate text-right" title={r.roles || 'Everyone'}>{r.roles || 'Everyone'}</span>
                <button onClick={() => edit(r)} disabled={!pageCan('edit', HOME)} title="Edit" className="p-1 rounded hover:bg-gray-100 text-gray-500"><Pencil size={12} /></button>
                <button onClick={() => remove(r)} disabled={!pageCan('delete', HOME)} title="Delete" className="p-1 rounded hover:bg-red-50 text-red-500"><Trash2 size={12} /></button>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
