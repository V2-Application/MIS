import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Search, X } from 'lucide-react';
import { cssRect, viewH, viewW } from '../../../lib/uiZoom';

/* Excel-style column filter: a searchable tick-list of the column's values (with counts when the
   server gives them), and for number columns a condition (>, >=, <, <=, =, between).

   props
     anchor      the header button (positions the popover under it)
     title       column label
     load(q)     async -> [{ value, count? }] (masters: server values; report tables: from the rows)
     selected    values currently ticked ([] = no value filter)
     numeric     true -> show the condition row
     cond        { op, a, b } current condition
     onApply({ values, cond })   onClose() */
const OPS = [['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['eq', '='], ['between', 'between']];

export default function FilterPopover({ anchor, title, load, selected = [], numeric = false, cond, onApply, onClose }) {
  const box = useRef(null);
  const [q, setQ] = useState('');
  const [vals, setVals] = useState(null);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState(() => new Set(selected));
  const [c, setC] = useState(cond || { op: 'gt', a: '', b: '' });

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setErr('');
      Promise.resolve(load(q)).then(v => { if (live) setVals(v || []); }).catch(e => { if (live) { setVals([]); setErr(e?.response?.data?.error || e.message); } });
    }, q ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [q, load]);

  useEffect(() => {
    const off = (e) => { if (box.current && !box.current.contains(e.target) && !anchor?.contains(e.target)) onClose(); };
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', off);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('keydown', esc); };
  }, [anchor, onClose]);

  const pos = useMemo(() => {
    const r = (anchor ? cssRect(anchor) : undefined);
    if (!r) return { top: 80, left: 80 };
    const w = 280;
    return { top: Math.min(r.bottom + 4, viewH() - 380), left: Math.max(8, Math.min(r.left - 120, viewW() - w - 8)) };
  }, [anchor]);

  const shown = (vals || []).slice(0, 500);
  const toggle = (v) => setPick(p => { const n = new Set(p); n.has(v) ? n.delete(v) : n.add(v); return n; });
  const allOn = shown.length > 0 && shown.every(x => pick.has(String(x.value)));

  return createPortal(
    <div ref={box} className="v2pulse-root fixed z-[1000] w-[280px] rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-2xl p-2 text-xs"
      style={{ top: pos.top, left: pos.left }}>
      <div className="flex items-center justify-between mb-1.5">
        <span className="font-semibold truncate">{title}</span>
        <button type="button" onClick={onClose} className="p-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-700"><X size={12} /></button>
      </div>
      {numeric && (
        <div className="flex items-center gap-1 mb-2">
          <select value={c.op} onChange={e => setC({ ...c, op: e.target.value })}
            className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1 py-1">
            {OPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <input value={c.a} onChange={e => setC({ ...c, a: e.target.value })} inputMode="decimal" placeholder="value"
            className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1" />
          {c.op === 'between' && (
            <input value={c.b} onChange={e => setC({ ...c, b: e.target.value })} inputMode="decimal" placeholder="and"
              className="w-20 rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1" />
          )}
        </div>
      )}
      <div className="flex items-center gap-1 px-1.5 border border-gray-200 dark:border-gray-700 rounded-t-lg">
        <Search size={11} className="text-gray-400" />
        <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search values"
          className="w-full py-1 bg-transparent focus:outline-none" />
      </div>
      <div className="max-h-60 overflow-y-auto border border-t-0 border-gray-200 dark:border-gray-700 rounded-b-lg p-1">
        {vals === null && <p className="flex items-center gap-1 text-gray-400 p-1"><Loader2 size={11} className="animate-spin" /> loading values…</p>}
        {err && <p className="text-rose-600 p-1">{err}</p>}
        {vals !== null && shown.length > 0 && (
          <button type="button" onClick={() => setPick(allOn ? new Set() : new Set(shown.map(x => String(x.value))))}
            className="flex w-full items-center gap-2 px-1.5 py-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700 font-semibold">
            <span className={`w-3 h-3 rounded border ${allOn ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
            (Select all shown)
          </button>
        )}
        {shown.map(x => {
          const v = String(x.value);
          return (
            <button key={v} type="button" onClick={() => toggle(v)}
              className="flex w-full items-center gap-2 px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 rounded border ${pick.has(v) ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate flex-1">{v === '' ? '(Blanks)' : v}</span>
              {x.count != null && <span className="text-gray-400 tabular-nums">{Number(x.count).toLocaleString('en-IN')}</span>}
            </button>
          );
        })}
        {vals !== null && !shown.length && !err && <p className="text-gray-400 p-1">no values</p>}
        {(vals || []).length > shown.length && <p className="text-[10px] text-gray-400 p-1">{(vals.length - shown.length).toLocaleString('en-IN')} more - type to narrow</p>}
      </div>
      <div className="flex justify-between mt-2">
        <button type="button" onClick={() => onApply({ values: [], cond: null })} className="text-rose-600 hover:underline">Clear</button>
        <button type="button"
          onClick={() => onApply({ values: [...pick], cond: numeric && c.a !== '' ? c : null })}
          className="rounded-lg bg-indigo-600 text-white px-3 py-1 font-semibold hover:bg-indigo-700">Apply</button>
      </div>
    </div>,
    document.body,
  );
}
