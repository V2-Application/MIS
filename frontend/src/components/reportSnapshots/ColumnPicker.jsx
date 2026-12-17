/* Report Snapshots: pick the columns a report copies into its static table.
 * value null = every column (the table follows the view: a new view column stops the copy until accepted);
 * value [names] = only those, in the view's order (a column the view adds later is ignored).
 * `locked` names (INCREMENTAL keys) cannot be unticked. `table` = the columns the static table has now.
 *
 * Columns are shown in groups, each under a heading with its own select-all box:
 *   "Period"  = the first word of the name (D0 ... D30, TD, L7D, L30D, MTD); names without a space go to
 *               "Main columns" (MAJ_CAT, SEG, DIV ...)
 *   "Measure" = the rest of the name (SALE-Q, GM-V ...), to take one measure across every day at once. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, ChevronDown, ChevronRight } from 'lucide-react';

const inp = 'px-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800';
const MAIN = 'Main columns';

export function colCount(value, total) {
  if (!value) return total != null ? `all ${total} columns` : 'all columns';
  return total != null ? `${value.length} of ${total} columns` : `${value.length} columns`;
}

function split(name) {
  const i = name.indexOf(' ');
  return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [null, name];
}

function groupColumns(columns, by) {
  const groups = new Map();
  for (const c of columns) {
    const [pre, rest] = split(c.name);
    let key, label;
    if (by === 'measure') { key = pre ? rest : MAIN; label = pre || c.name; }
    else { key = pre || MAIN; label = pre ? rest : c.name; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...c, label });
  }
  // Main columns first, then the groups in the order the view lists them.
  return [...groups.entries()].sort((a, b) => (a[0] === MAIN ? -1 : b[0] === MAIN ? 1 : 0))
    .map(([key, cols]) => ({ key, cols }));
}

function TriBox({ state, onChange, disabled, label }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === 'some'; }, [state]);
  return <input ref={ref} type="checkbox" aria-label={label} checked={state === 'all'} disabled={disabled} onChange={e => onChange(e.target.checked)} />;
}

export default function ColumnPicker({ columns, value, onChange, locked = [], table = null, disabled = false, emptyText = 'no column picked - pick at least one', showHint = true }) {
  const [q, setQ] = useState('');
  const [by, setBy] = useState('period');
  const [open, setOpen] = useState({});
  const names = useMemo(() => (columns || []).map(c => c.name), [columns]);
  const on = useMemo(() => new Set(value || names), [value, names]);
  const lock = useMemo(() => new Set(locked), [locked]);
  const hasPrefixes = useMemo(() => names.some(n => n.includes(' ')), [names]);
  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    return groupColumns((columns || []).filter(c => !s || c.name.toLowerCase().includes(s)), hasPrefixes ? by : 'period');
  }, [columns, q, by, hasPrefixes]);
  const missing = (value || []).filter(n => !names.includes(n));
  const tableSet = table ? new Set(table) : null;
  const many = groups.length > 6 && !q.trim();
  const isOpen = (k) => (open[k] ?? !many);

  // Every column ticked is stored as null ("all"), so the table keeps following the view.
  const emit = (set) => {
    const list = names.filter(n => set.has(n) || lock.has(n));
    onChange(list.length === names.length ? null : list);
  };
  const setMany = (list, v) => { const s = new Set(on); list.forEach(n => (v ? s.add(n) : s.delete(n))); emit(s); };
  const stateOf = (list) => {
    const n = list.filter(x => on.has(x) || lock.has(x)).length;
    return n === 0 ? 'none' : n === list.length ? 'all' : 'some';
  };
  const shownNames = groups.flatMap(g => g.cols.map(c => c.name));

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold">
          <TriBox state={stateOf(shownNames)} disabled={disabled || !shownNames.length} onChange={v => setMany(shownNames, v)} label="Select all" />
          Select all{q ? ' shown' : ''}
        </label>
        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-2 top-1.5 text-gray-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search columns…" className={`${inp} pl-7 w-56`} />
        </div>
        {hasPrefixes && (
          <span className="inline-flex items-center gap-1 text-[11px] text-gray-600">group by
            {[['period', 'period (D0, D1, TD…)'], ['measure', 'measure (SALE-Q, GM-V…)']].map(([k, l]) => (
              <button key={k} type="button" onClick={() => { setBy(k); setOpen({}); }}
                      className={`px-1.5 py-0.5 rounded border ${by === k ? 'border-sky-600 bg-sky-50 text-sky-700 font-semibold' : 'border-gray-300 hover:bg-gray-50'}`}>{l}</button>
            ))}
          </span>
        )}
        {many && (
          <span className="inline-flex gap-1">
            <button type="button" onClick={() => setOpen(Object.fromEntries(groups.map(g => [g.key, true])))} className="px-1.5 py-0.5 text-[11px] rounded border border-gray-300 hover:bg-gray-50">Expand all</button>
            <button type="button" onClick={() => setOpen(Object.fromEntries(groups.map(g => [g.key, false])))} className="px-1.5 py-0.5 text-[11px] rounded border border-gray-300 hover:bg-gray-50">Collapse all</button>
          </span>
        )}
        <span className={`text-[11px] font-semibold ${on.size ? 'text-gray-700' : 'text-red-600'}`}>
          {on.size ? colCount(value, names.length) : emptyText}</span>
        {showHint && <span className="text-[10px] text-gray-400">{value === null ? 'columns the view adds later are copied too (the table is rebuilt)' : 'columns the view adds later are not copied'}</span>}
      </div>
      {missing.length > 0 && <div className="text-[11px] text-red-700">No longer in the source (untick to save): {missing.join(', ')}
        <button type="button" onClick={() => onChange((value || []).filter(n => names.includes(n)))} className="ml-2 underline">remove them</button></div>}

      <div className="max-h-[26rem] overflow-y-auto rounded border border-gray-200 dark:border-slate-700 divide-y divide-gray-100 dark:divide-slate-800">
        {groups.map(g => {
          const list = g.cols.map(c => c.name);
          const st = stateOf(list);
          const picked = list.filter(n => on.has(n) || lock.has(n)).length;
          return (
            <div key={g.key}>
              <div className="sticky top-0 z-[1] flex items-center gap-2 px-2 py-1 bg-gray-50 dark:bg-slate-800">
                <TriBox state={st} disabled={disabled} onChange={v => setMany(list, v)} label={`Select all ${g.key}`} />
                <button type="button" onClick={() => setOpen(o => ({ ...o, [g.key]: !isOpen(g.key) }))}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-gray-800 dark:text-slate-100">
                  {isOpen(g.key) ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}{g.key}</button>
                <span className={`text-[10px] ${st === 'none' ? 'text-gray-400' : st === 'all' ? 'text-emerald-700' : 'text-amber-700'}`}>{picked} of {list.length}</span>
              </div>
              {isOpen(g.key) && (
                <div className="px-2 py-1 grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-x-3 gap-y-0.5">
                  {g.cols.map(c => {
                    const isLocked = lock.has(c.name);
                    const tick = on.has(c.name) || isLocked;
                    const extra = tableSet && !tableSet.has(c.name) && tick;
                    return (
                      <label key={c.name} title={isLocked ? 'Key column of the incremental load - always copied' : `${c.name} (${c.family || c.type})`}
                             className={`flex items-center gap-1.5 text-[11px] min-w-0 ${disabled || isLocked ? '' : 'cursor-pointer'}`}>
                        <input type="checkbox" checked={tick} disabled={disabled || isLocked} onChange={() => setMany([c.name], !on.has(c.name))} />
                        <span className={`font-mono truncate ${tick ? 'text-gray-800 dark:text-slate-100' : 'text-gray-400'}`}>{c.label}</span>
                        {extra && <span className="text-[9px] text-amber-700 shrink-0" title="Not in the current static table">new</span>}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {!groups.length && <div className="text-[11px] text-gray-400 p-2">No column matches.</div>}
      </div>
    </div>
  );
}
