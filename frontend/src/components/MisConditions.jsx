/* The MIS condition editor — the report builder's CONDITIONS panel, as one component.
 *
 * WHY IT IS SHARED
 * ----------------
 * Two pages write conditions now: the report builder (where they are SAVED with the report and
 * travel to every run, export and scheduled dump) and the two trend pages (where they scope the
 * run in front of you). The controls, the operator vocabulary and every warning below are the
 * same on both, and a second copy of them would be a second place to fix the next thing.
 *
 * WHAT A CONDITION MAY NAME
 * -------------------------
 * ANY dimension in the catalogue, grouped or not. A dimension condition is applied INSIDE the
 * scan, against the raw column, so it needs no column in the output: "CLUSTER equals NORTH"
 * narrows a grid grouped on store and category without adding a CLUSTER column that would split
 * every row. Only a MEASURE condition has to name something the run actually produces — which is
 * why `measures` is a prop: the trend pages pass none, because a trend's measure columns are
 * renamed by the bucket and the layout and are filtered from the grid header instead.
 *
 * The caller owns the rows and the wiring. This renders them and says what they will do.
 */
import React from 'react';
import { Plus, Trash2, Filter, RotateCcw } from 'lucide-react';
import { IN_OP, LIKE_OPS, IS_LIST, MEAS_OPS, ALL_OPS } from '../lib/misConds';
import ValuePicker from './ValuePicker';

export default function MisConditions({
  rows, onChange,
  /* The dimensions this run PRINTS — the first optgroup, and the ones a condition can name
     without a "filter only" note beside it. */
  groupedDims = [],
  /* Every other dimension, kept in the catalogue's own groups: [[ 'Store master', [...] ], ...].
     Around 160 names, and somebody hunting for CLUSTER thinks "store attribute", not "option 47". */
  offBy = [],
  /* [{ id, label }] — the run's own measure columns, or [] to offer none. */
  measures = [],
  note = 'applied on every run and export',
  emptyText = 'No conditions — every row is returned. A condition may name any column in the catalogue, grouped or not.',
  /* Optional Apply / Clear, for a page that runs as you type and must not. */
  onApply, dirty = false, onClear,
  /* Optional: (col) => Promise<values>, the vocabulary behind an "is any of" row. Given
     one, a DIMENSION row gets a tick-list beside its typed box; without one it keeps the
     comma-separated box alone, which is what a page with no /values endpoint wants.
     `valuesKey` is what the answer depends on - the date range - so changing it drops a
     cached list rather than leaving a stale one to be ticked. */
  loadValues, valuesKey,
}) {
  const off = offBy.flatMap(([, cs]) => cs);
  const isDim = (c) => groupedDims.includes(c) || off.includes(c);
  const measIds = measures.map(m => m.id);
  const set = (next) => onChange(next);
  const live = (rows || []).filter(r => r.col).length;

  /* NO overflow-hidden on the panel. The value tick-list is an absolutely-positioned menu that
     hangs BELOW its row, and on the last row it reaches outside these bounds — clipped, it
     rendered as a search box with nothing under it. The header rounds its own top corners
     instead, which is all the clip was doing here. */
  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl">
      <div className="px-3 py-2 rounded-t-xl bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex flex-wrap items-center gap-2 justify-between">
        <span className="text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300">
          Conditions
          {live > 0 && <span className="ml-1.5 text-sky-600 dark:text-sky-400">· {live}</span>}
          <span className="ml-2 font-normal normal-case text-gray-400">{note}</span>
        </span>
        <div className="flex items-center gap-3">
          {onClear && live > 0 && (
            <button type="button" onClick={onClear}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-gray-500 hover:text-rose-600">
              <RotateCcw size={12} /> Clear all
            </button>
          )}
          <button type="button" onClick={() => set([...(rows || []), { col: '', op: 'gte', v1: '', v2: '' }])}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline">
            <Plus size={12} /> Add condition
          </button>
          {/* A page that re-runs on every change would fire a query on each keystroke of a typed
              value, so the run is committed HERE instead — and the button says whether what is on
              screen is what the grid was built from. */}
          {onApply && (
            <button type="button" onClick={onApply} disabled={!dirty}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold ${
                dirty ? 'bg-sky-600 text-white hover:bg-sky-700'
                      : 'border border-gray-300 dark:border-gray-600 text-gray-400'}`}>
              <Filter size={12} /> {dirty ? 'Apply' : 'Applied'}
            </button>
          )}
        </div>
      </div>

      <div className="p-3 space-y-2">
        {!(rows || []).length && <p className="text-xs text-gray-400">{emptyText}</p>}

        {(rows || []).map((c, i) => {
          const dim = isDim(c.col);
          // A dimension the run does not print. The condition still applies — it is matched inside
          // the scan — but the column will not be in the result, which is worth saying where it is
          // typed rather than leaving someone to hunt for a column that never comes.
          const isOff = off.includes(c.col);
          const ops = dim || !measIds.length ? ALL_OPS : MEAS_OPS;
          const needs2 = c.op === 'between';
          const needs0 = c.op === 'blank' || c.op === 'nonblank';
          const isIn = IS_LIST(c.op);
          const isPat = LIKE_OPS.some(([o]) => o === c.op);
          const put = (patch) => set(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select value={c.col}
                onChange={e => {
                  const col = e.target.value;
                  // Switching between a dimension and a measure changes which operators are legal,
                  // so reset to that family's first one rather than leaving an operator the engine
                  // would drop on the floor at run time.
                  const nowDim = isDim(col);
                  const stillOk = (nowDim ? ALL_OPS : MEAS_OPS).some(([o]) => o === c.op);
                  put({ col, op: stillOk ? c.op : (nowDim ? IN_OP : 'gte') });
                }}
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800 min-w-[190px]">
                <option value="">— pick a column —</option>
                {groupedDims.length > 0 && (
                  <optgroup label="Group-by columns (filters rows before totalling)">
                    {groupedDims.map(o => <option key={o} value={o}>{o}</option>)}
                  </optgroup>
                )}
                {/* EVERY OTHER DIMENSION. Not on the grid, still filterable: the condition is
                    applied inside the scan, so "CLUSTER equals NORTH" narrows a grid grouped on
                    store and category without adding a CLUSTER column and splitting it. */}
                {offBy.map(([g, cs]) => (
                  <optgroup key={g} label={`${g} — filter only, not a column here`}>
                    {cs.map(o => <option key={o} value={o}>{o}</option>)}
                  </optgroup>
                ))}
                {measIds.length > 0 && (
                  <optgroup label="Measures (filters the totals themselves)">
                    {measures.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </optgroup>
                )}
              </select>

              <select value={c.op} onChange={e => put({ op: e.target.value })}
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                {ops.map(([o, l]) => <option key={o} value={o}>{l}</option>)}
              </select>

              {/* DT is the one date column, and typing a date by hand into a plain box is how you
                  end up with 01-09-2026 in a field the engine reads as YYYY-MM-DD. A date input
                  makes the format the browser's problem, not the reader's. */}
              {!needs0 && (
                <input type={c.col === 'DT' && !isIn ? 'date' : 'text'}
                  value={c.v1 ?? ''} onChange={e => put({ v1: e.target.value })}
                  placeholder={isIn ? 'value, value, value' : isPat ? 'HB%  ·  %KURTA%'
                             : needs2 ? 'from' : 'value'}
                  className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800 w-44" />
              )}
              {needs2 && (
                <input type={c.col === 'DT' ? 'date' : 'text'}
                  value={c.v2 ?? ''} onChange={e => put({ v2: e.target.value })}
                  placeholder="to"
                  className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800 w-40" />
              )}
              {/* THE VOCABULARY, not a box you must already know the answer to fill in.
                  Ticks are written into the SAME comma-separated field, so the caller's
                  reader and writer are untouched and a typed list and a ticked one are the
                  same condition. Dimensions only - the distinct values of a TOTAL are not a
                  list anybody wants, and /values would reject the column anyway. */}
              {isIn && dim && loadValues && (
                <ValuePicker
                  value={String(c.v1 ?? '').split(',').map(v => v.trim()).filter(Boolean)}
                  onChange={vals => put({ v1: vals.join(', ') })}
                  load={() => loadValues(c.col)}
                  cacheKey={`${c.col}|${valuesKey}`}
                  placeholder="pick values…" width={132}
                  title={`The values ${c.col} actually has over the dates this page is showing.\n`
                       + 'Ticking writes them into the box beside it, so you can still type\n'
                       + 'your own - and either way it is the same condition.'} />
              )}
              {isIn && <span className="text-[11px] text-gray-400">separate with commas</span>}
              {isOff && (
                <span className="text-[11px] text-gray-400">
                  filters only — <b className="font-mono font-normal">{c.col}</b> is not a column here
                </span>
              )}
              {isPat && (
                <span className="text-[11px] text-gray-400">
                  <code>%</code> any run of characters, <code>_</code> one character; case is
                  ignored. For a literal one write <code>!%</code> or <code>!_</code>.
                </span>
              )}

              <button type="button" onClick={() => set(rows.filter((_, j) => j !== i))}
                title="Remove this condition"
                className="text-rose-600 dark:text-rose-400 hover:text-rose-700">
                <Trash2 size={13} />
              </button>
            </div>
          );
        })}

        {(rows || []).some(c => !c.col) && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400">
            A row with no column is ignored.
          </p>
        )}
        {/* Several "Equals" rows on ONE column are the normal way people write "these seven
            stores", so the engine ORs them into an IN list rather than ANDing them into an empty
            result. Saying so here is the difference between a filter you can trust and one you
            have to test. */}
        {(() => {
          const stacked = [...new Set((rows || []).filter(c => c.col && c.op === 'eq')
            .map(c => c.col).filter((v, _, a) => a.indexOf(v) !== a.lastIndexOf(v)))];
          return stacked.length ? (
            <p className="text-[11px] text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-900/25 rounded px-2 py-1.5">
              <b>{stacked.join(', ')}</b>: several <b>Equals</b> rows on one column are read as
              <b> any of</b> those values, not all of them at once. <b>Is any of</b> with a
              comma-separated list says the same thing in one row, and filters the rows before
              they are totalled.
            </p>
          ) : null;
        })()}
        {/* A DT condition holds FIXED dates, but the date range does not — the scheduler resolves
            "yesterday" afresh on every firing. Saving both means the window moves and the condition
            does not, and one day they stop overlapping and the report goes empty on its own. */}
        {(rows || []).some(c => c.col === 'DT' && c.op !== IN_OP) && (
          <p className="text-[11px] text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/25 rounded px-2 py-1.5">
            <b>A condition on DATE holds fixed dates.</b> The report's own window is the
            <b> From / To</b> above, and a schedule re-resolves that on every run — so a fixed
            DATE condition will not move with it, and the report will return nothing once the two
            stop overlapping. Use From / To for the range; use a DATE condition only to carve a
            fixed slice out of it.
          </p>
        )}
      </div>
    </div>
  );
}
