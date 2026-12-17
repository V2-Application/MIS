/* Report Snapshots - "Add reports": pick reports the Report Builders already have (their Snowflake views) or a
 * master, and register them in one go. Nothing is rewritten: each source is copied as it is (VIEW_MODE
 * EXISTING). Each picked report can copy only some of its columns ("Columns" on its row; default all).
 * Writing your own SQL is still possible through "Custom SQL", for reports no builder has.
 * Backend: GET /report-snapshots/sources, POST /report-snapshots/reports/register. */
import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Plus, Search, X, Code2, AlertTriangle, Columns3 } from 'lucide-react';
import toast from 'react-hot-toast';
import { rsSources, rsRegister, rsColumns } from '../../services/reportSnapshotApi';
import ColumnPicker, { colCount } from './ColumnPicker';
import { apiError } from '../../lib/apiError';

const inp = 'px-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800';
const lbl = 'block text-[10px] font-semibold uppercase tracking-wide text-gray-500 mb-0.5';
const keyOf = (it) => `${it.schema}.${it.object}`;

export default function SourcePicker({ onClose, onDone, onCustom }) {
  const [cat, setCat] = useState(null);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState({});
  const [picked, setPicked] = useState(new Set());
  const [mode, setMode] = useState('DAILY_SNAPSHOT');
  const [keep, setKeep] = useState(30);
  const [group, setGroup] = useState('DAILY');
  const [active, setActive] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState([]);
  const [colSel, setColSel] = useState({});     // key -> [names] | null (all)
  const [colData, setColData] = useState({});   // key -> {columns | error | loading}
  const [colOpen, setColOpen] = useState(null); // the row whose column list is open

  async function openCols(it) {
    const k = keyOf(it);
    if (colOpen === k) { setColOpen(null); return; }
    setColOpen(k);
    if (colData[k]?.columns) return;
    setColData(d => ({ ...d, [k]: { loading: true } }));
    try {
      const { data } = await rsColumns({ database: it.database, schema: it.schema, object: it.object });
      setColData(d => ({ ...d, [k]: { columns: data.columns } }));
    } catch (e) { setColData(d => ({ ...d, [k]: { error: apiError(e, 'Columns') } })); }
  }

  useEffect(() => {
    rsSources().then(r => { setCat(r.data); setOpen(Object.fromEntries(r.data.groups.map(g => [g.key, true]))); })
      .catch(e => { toast.error(apiError(e, 'Report list')); setCat({ groups: [] }); });
  }, []);

  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (cat?.groups || []).map(g => ({
      ...g, items: g.items.filter(it => !s || [it.name, it.description, it.object, g.label].some(x => String(x || '').toLowerCase().includes(s))),
    })).filter(g => !s || g.items.length);
  }, [cat, q]);
  const byKey = useMemo(() => Object.fromEntries((cat?.groups || []).flatMap(g => g.items.map(it => [keyOf(it), { ...it, group: g.label }]))), [cat]);
  const chosen = [...picked].map(k => byKey[k]).filter(Boolean);
  const heavyChosen = chosen.filter(it => it.heavy).length;
  const usable = (it) => it.exists && !it.registeredAs;

  function flip(it) {
    const n = new Set(picked); const k = keyOf(it);
    if (n.has(k)) { n.delete(k); if (colOpen === k) setColOpen(null); } else n.add(k);
    setPicked(n);
  }
  function flipGroup(g, on) {
    const n = new Set(picked);
    g.items.filter(usable).forEach(it => (on ? n.add(keyOf(it)) : n.delete(keyOf(it))));
    setPicked(n);
  }

  async function register() {
    const empty = chosen.filter(it => Array.isArray(colSel[keyOf(it)]) && !colSel[keyOf(it)].length);
    if (empty.length) { toast.error(`Pick at least one column for ${empty.map(it => it.name).join(', ')}`); return; }
    setSaving(true); setFailed([]);
    try {
      const items = chosen.map(it => ({ name: it.name, schema: it.schema, object: it.object, database: it.database,
        category: it.group, description: it.description || `${it.group}: ${it.label}`, target: it.target,
        columns: colSel[keyOf(it)] || null }));
      const { data } = await rsRegister(items, { LOAD_MODE: mode, RETENTION_DAYS: mode === 'DAILY_SNAPSHOT' ? Number(keep) || 0 : 0,
        SCHEDULE_GROUP: group, IS_ACTIVE: active });
      if (data.created.length) toast.success(`Registered ${data.created.length} report(s)`);
      if (data.failed.length) { setFailed(data.failed); toast.error(`${data.failed.length} could not be registered - see the list`); }
      else onDone();
    } catch (e) { toast.error(apiError(e, 'Register')); } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-[1100px] h-full flex flex-col bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-200 dark:border-slate-700">
          <h2 className="text-[13px] font-bold uppercase tracking-wide">Add reports</h2>
          <span className="text-[11px] text-gray-500">copy reports the Report Builders already have - nothing to write</span>
          <button onClick={onCustom} className="ml-auto inline-flex items-center gap-1 text-[11px] text-gray-600 hover:underline" title="For a report no builder has: write its SELECT yourself">
            <Code2 className="w-3.5 h-3.5" />Custom SQL (advanced)</button>
          <button onClick={onClose} title="Close" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
        </div>

        <div className="px-4 py-2 flex items-center gap-2 border-b border-gray-100 dark:border-slate-800">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1.5 text-gray-400" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search reports, views…" className={`${inp} pl-7 w-72`} />
          </div>
          <span className="text-[11px] text-gray-500">{picked.size} picked</span>
          {cat?.note && <span className="ml-auto text-[10px] text-gray-400">{cat.note}</span>}
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-2 space-y-2">
          {!cat && <div className="p-6 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></div>}
          {groups.map(g => {
            const free = g.items.filter(usable);
            const allOn = free.length > 0 && free.every(it => picked.has(keyOf(it)));
            return (
              <div key={g.key} className="border border-gray-200 dark:border-slate-700 rounded">
                <div className="flex items-center gap-2 px-2 py-1 bg-gray-50 dark:bg-slate-800">
                  <button onClick={() => setOpen(o => ({ ...o, [g.key]: !o[g.key] }))} className="inline-flex items-center gap-1 text-[12px] font-semibold">
                    {open[g.key] ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}{g.label}</button>
                  <span className="text-[10px] text-gray-500">{g.items.length} report(s){g.items.length !== free.length ? ` · ${g.items.length - free.length} already added` : ''}</span>
                  {g.error && <span className="text-[10px] text-red-600">{g.error}</span>}
                  {free.length > 0 && <label className="ml-auto inline-flex items-center gap-1 text-[10px] text-gray-600">
                    <input type="checkbox" checked={allOn} onChange={e => flipGroup(g, e.target.checked)} />all</label>}
                </div>
                {open[g.key] && g.items.map(it => {
                  const k = keyOf(it); const can = usable(it); const cd = colData[k];
                  return (
                    <React.Fragment key={k}>
                    <label className={`flex items-start gap-2 px-2 py-1 border-t border-gray-100 dark:border-slate-800 text-[11px] ${can ? 'cursor-pointer hover:bg-sky-50/50 dark:hover:bg-slate-800' : 'opacity-60'}`}>
                      <input type="checkbox" className="mt-0.5" disabled={!can} checked={picked.has(k)} onChange={() => flip(it)} />
                      <span className="min-w-0 flex-1">
                        <span className="font-semibold">{it.name}</span>
                        {it.shared === false && <span className="ml-1 text-[10px] text-gray-400">private</span>}
                        {it.heavy && <span className="ml-1 px-1 rounded bg-amber-100 text-amber-800 text-[9px] font-semibold" title="Re-reads the day-wise sale / stock facts (or every article): each daily copy costs warehouse time">heavy</span>}
                        {it.description && <span className="block text-[10px] text-gray-500 truncate">{it.description}</span>}
                      </span>
                      {picked.has(k) && (
                        <button type="button" onClick={e => { e.preventDefault(); e.stopPropagation(); openCols(it); }}
                                title="Pick the columns copied into the table"
                                className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-semibold ${colSel[k] ? 'border-sky-600 text-sky-700 bg-sky-50' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
                          <Columns3 className="w-3 h-3" />{colCount(colSel[k] || null, cd?.columns?.length)}</button>
                      )}
                      <span className="font-mono text-[10px] text-gray-600 text-right">{it.schema}.{it.object}
                        <span className="block text-gray-400">→ REPORTING.{it.target}</span></span>
                      <span className="w-40 text-right text-[10px]">
                        {it.registeredAs ? <span className="text-emerald-700">added as {it.registeredAs}</span>
                          : !it.exists ? <span className="text-red-600">view missing in Snowflake</span>
                          : it.objectType === 'BASE TABLE' ? <span className="text-gray-500">table{it.rows != null ? ` · ${Number(it.rows).toLocaleString('en-IN')} rows` : ''}</span>
                          : <span className="text-gray-500">view</span>}
                      </span>
                    </label>
                    {colOpen === k && picked.has(k) && (
                      <div className="px-8 py-2 border-t border-sky-100 bg-sky-50/40 dark:bg-slate-800/60">
                        {cd?.loading && <Loader2 className="w-4 h-4 animate-spin" />}
                        {cd?.error && <div className="text-[11px] text-red-700">{cd.error}</div>}
                        {cd?.columns && <ColumnPicker columns={cd.columns} value={colSel[k] ?? null} onChange={v => setColSel(s => ({ ...s, [k]: v }))} />}
                      </div>
                    )}
                    </React.Fragment>
                  );
                })}
              </div>
            );
          })}
        </div>

        {failed.length > 0 && (
          <div className="mx-4 mb-2 p-2 rounded bg-red-50 text-[11px] text-red-800 max-h-32 overflow-y-auto">
            {failed.map(f => <div key={f.name}><b>{f.name}</b>: {f.error}</div>)}
          </div>
        )}

        <div className="px-4 py-2 border-t border-gray-200 dark:border-slate-700 flex flex-wrap items-end gap-3">
          <div><span className={lbl}>Load mode</span>
            <select value={mode} onChange={e => setMode(e.target.value)} className={inp}>
              <option value="DAILY_SNAPSHOT">Daily snapshot - one copy per day</option>
              <option value="FULL_REFRESH">Full refresh - latest copy only</option>
            </select></div>
          {mode === 'DAILY_SNAPSHOT' && <div><span className={lbl}>Keep days</span>
            <input type="number" min={0} max={3650} value={keep} onChange={e => setKeep(e.target.value)} className={`${inp} w-20`} /></div>}
          <div><span className={lbl}>Schedule group</span>
            <input value={group} onChange={e => setGroup(e.target.value.toUpperCase())} className={`${inp} w-28`} /></div>
          <label className="inline-flex items-center gap-1 text-[11px] pb-1"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />
            switch on now (runs in the daily batch)</label>
          {heavyChosen > 0 && <span className="inline-flex items-center gap-1 text-[10px] text-amber-800 pb-1"><AlertTriangle className="w-3.5 h-3.5" />{heavyChosen} heavy report(s): each daily copy costs warehouse time</span>}
          <button onClick={register} disabled={!picked.size || saving}
                  className="ml-auto inline-flex items-center gap-1 px-3 py-1.5 text-[12px] font-semibold rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}Add {picked.size || ''} report(s)</button>
        </div>
      </div>
    </div>
  );
}
