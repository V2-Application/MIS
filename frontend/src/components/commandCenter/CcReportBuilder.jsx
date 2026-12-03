import React, { useEffect, useState } from 'react';
import { FileBarChart2, Trash2, X } from 'lucide-react';
import ConfigActionBar from '../ConfigActionBar';
import { pageCan } from '../../services/permGate';
import {
  CC_COMPARES, CC_COHORTS, CC_GEO_LEVELS, CC_REPORT_FIELDS, CC_ROW_LEVELS, CC_WINDOWS,
} from '../../config/commandCenterRegistry';

/* "My Report" builder: rows (a level), columns (KPIs), period, compare, stores, scope, sort.
   Pick what you want and Save - the report becomes a tab on the page and a sheet in the board pack.
   Nothing saves until Save (bottom bar). */

const DEFAULT_FIELDS = ['saleV', 'growth', 'lflGrowth', 'planAch', 'gmPct', 'cover'];
const SNAP_MERCH = ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];
const ONLY = Object.fromEntries(CC_REPORT_FIELDS.flatMap((g) => g.items.map((i) => [i.f, i.only])));

function CcReportBuilder({ open, editing, current, scopeLabel, onSave, onDelete, onClose }) {
  const blank = () => (editing ? {
    name: editing.name, shared: editing.shared, ...editing.def,
  } : {
    name: '', shared: false, level: 'REG', fields: DEFAULT_FIELDS, followFilters: true,
    win: current.win || 'MTD', cmp: current.cmp || 'LYSP', cohort: current.cohort || 'ALL',
    sortBy: 'saleV', descending: true, topN: 0, scope: current.filters || {},
  });
  const [f, setF] = useState(blank);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);
  useEffect(() => { if (open) { setF(blank()); setErr(null); } }, [open, editing]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) return null;

  const dirty = JSON.stringify(f) !== JSON.stringify(blank());
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const toggle = (fld) => set('fields', f.fields.includes(fld) ? f.fields.filter((x) => x !== fld) : [...f.fields, fld]);
  const geoRows = CC_GEO_LEVELS.includes(f.level);
  // Styles, variants and attributes come from the store x variant table: plan, excess and space KPIs are set at
  // category level and do not exist there; the article KPIs exist only there.
  const deepRows = !CC_GEO_LEVELS.includes(f.level) && !SNAP_MERCH.includes(f.level);
  const offered = (fld) => ({
    snap: !deepRows, deep: deepRows, geo: geoRows, po: ['SEG', 'DIV'].includes(f.level),
  })[ONLY[fld]] ?? true;
  const save = async () => {
    if (!f.name.trim()) { setErr('Name the report.'); return; }
    if (!f.fields.filter(offered).length) { setErr('Tick at least one KPI.'); return; }
    setSaving(true); setErr(null);
    try {
      await onSave({
        id: editing?.id, name: f.name.trim(), shared: f.shared,
        def: { level: f.level, fields: f.fields.filter(offered), scope: f.followFilters ? (current.filters || {}) : f.scope, followFilters: f.followFilters,
          win: f.win, cmp: f.cmp, cohort: f.cohort, sortBy: f.sortBy, descending: f.descending, topN: Number(f.topN) || 0 },
      });
    } catch (e) {
      setErr(e?.response?.data?.error || e?.response?.data?.detail || e.message);
    } finally { setSaving(false); }
  };

  const sel = 'mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[13px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100';
  const lbl = 'text-[12px] font-medium text-slate-600 dark:text-slate-300';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3" role="dialog" aria-modal="true" aria-label="Report builder">
      <button type="button" className="absolute inset-0 bg-slate-900/50" onClick={onClose} aria-label="Close" />
      <div className="relative flex max-h-[92vh] w-full max-w-[720px] flex-col rounded-2xl bg-white shadow-2xl dark:bg-slate-900">
        <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
          <FileBarChart2 size={18} className="text-blue-600" />
          <h2 className="flex-1 text-[16px] font-semibold text-slate-900 dark:text-white">{editing ? 'Edit report' : 'New report'}</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid gap-3 sm:grid-cols-[1fr_auto]">
            <label className={lbl}>Report name
              <input className={sel} value={f.name} onChange={(e) => set('name', e.target.value)} maxLength={80} placeholder="e.g. Bottom 10 East stores" />
            </label>
            <label className="flex items-end gap-2 pb-2 text-[12.5px] text-slate-700 dark:text-slate-200">
              <input type="checkbox" checked={f.shared} onChange={(e) => set('shared', e.target.checked)} /> Share with leadership
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-4">
            <label className={lbl}>Rows are
              <select className={sel} value={f.level} onChange={(e) => set('level', e.target.value)}>
                {CC_ROW_LEVELS.map((g) => <optgroup key={g.group} label={g.group}>{g.items.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</optgroup>)}
              </select>
            </label>
            <label className={lbl}>Period
              <select className={sel} value={f.win} onChange={(e) => set('win', e.target.value)}>{CC_WINDOWS.map((w) => <option key={w.key} value={w.key}>{w.label}</option>)}</select>
            </label>
            <label className={lbl}>Compare with
              <select className={sel} value={f.cmp} onChange={(e) => set('cmp', e.target.value)}>{CC_COMPARES.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select>
            </label>
            <label className={lbl}>Stores
              <select className={sel} value={f.cohort} onChange={(e) => set('cohort', e.target.value)}>{CC_COHORTS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}</select>
            </label>
          </div>

          <fieldset>
            <legend className={lbl}>Columns</legend>
            <div className="mt-1 grid gap-3 sm:grid-cols-4">
              {/* Every heading always shows; a column that does not exist for the chosen rows is greyed out. */}
              {CC_REPORT_FIELDS.map((g) => (
                <div key={g.group}>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">{g.group}</div>
                  {!g.items.some((i) => offered(i.f)) && g.note && (
                    <div className="mb-1 text-[11px] italic text-slate-400">Available when {g.note}</div>
                  )}
                  {g.items.map((i) => {
                    const ok = offered(i.f);
                    return (
                      <label key={i.f} title={ok ? undefined : 'Not available for these rows'}
                        className={`flex items-center gap-1.5 py-0.5 text-[12.5px] ${ok ? 'text-slate-700 dark:text-slate-200' : 'cursor-not-allowed text-slate-300 dark:text-slate-600'}`}>
                        <input type="checkbox" disabled={!ok} checked={ok && f.fields.includes(i.f)} onChange={() => toggle(i.f)} /> {i.label}
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-3">
            <label className={lbl}>Sort by
              <select className={sel} value={f.sortBy} onChange={(e) => set('sortBy', e.target.value)}>
                {CC_REPORT_FIELDS.flatMap((g) => g.items).filter((i) => offered(i.f)).map((i) => <option key={i.f} value={i.f}>{i.label}</option>)}
              </select>
            </label>
            <label className={lbl}>Order
              <select className={sel} value={f.descending ? 'd' : 'a'} onChange={(e) => set('descending', e.target.value === 'd')}>
                <option value="d">Highest first</option><option value="a">Lowest first</option>
              </select>
            </label>
            <label className={lbl}>Show
              <select className={sel} value={f.topN} onChange={(e) => set('topN', Number(e.target.value))}>
                {[[0, 'All rows'], [5, 'Top 5'], [10, 'Top 10'], [20, 'Top 20'], [50, 'Top 50']].map(([n, l]) => <option key={n} value={n}>{l}</option>)}
              </select>
            </label>
          </div>

          <fieldset className="rounded-lg bg-slate-50 p-3 text-[12.5px] text-slate-700 dark:bg-slate-800 dark:text-slate-200">
            <legend className="sr-only">Scope</legend>
            <label className="flex items-center gap-2"><input type="radio" checked={f.followFilters} onChange={() => set('followFilters', true)} /> Follow the dashboard's filters when opened</label>
            <label className="mt-1 flex items-center gap-2"><input type="radio" checked={!f.followFilters} onChange={() => setF((x) => ({ ...x, followFilters: false, scope: current.filters || {} }))} /> Always use this selection: <b>{scopeLabel}</b></label>
          </fieldset>
          {err && <div className="text-[12.5px] text-[#b42318]">{err}</div>}
        </div>
        <div className="flex items-center gap-2 border-t border-slate-100 px-5 py-3 dark:border-slate-800">
          {editing && onDelete && pageCan('delete') && (
            <button type="button" onClick={() => onDelete(editing)} className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#b42318] hover:underline">
              <Trash2 size={13} /> Delete report
            </button>
          )}
          <div className="ml-auto"><ConfigActionBar action={editing ? 'edit' : 'manage'} dirty={dirty} saving={saving} onSave={save} onReset={() => setF(blank())} /></div>
        </div>
      </div>
    </div>
  );
}

export default CcReportBuilder;
