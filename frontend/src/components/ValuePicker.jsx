/* ValuePicker — a tick-list of one DIMENSION'S own values.
 *
 * Shared by the MIS report page (its ART TYPE filter) and the condition editor (components/
 * MisConditions), which is why it is a component of its own rather than a helper inside
 * either of them. See the block comment below for what it does and does not do.
 */
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Loader2, Search, ChevronDown } from 'lucide-react';
import toast from 'react-hot-toast';
import { MAX_IN_VALUES } from '../lib/misConds';

/* -- A TICK-LIST OF ONE DIMENSION'S OWN VALUES ------------------------------------------------
   ColumnMenu has had one since it was written. This is the same list where there is no column
   header to hang it off: the report page's ART TYPE filter - a column the report need not print -
   and a condition row in the builder, where "is any of" was a comma-separated box you had to
   already know the vocabulary to fill in.

   FETCHED ON FIRST OPEN, NOT ON MOUNT. /values is a grouped query of its own and most visits to a
   toolbar never touch this one. `cacheKey` is what the answer depends on - the report and the date
   range - so changing either drops the list rather than leaving a stale one on screen.

   NOT narrowed by what is already ticked, for the reason ColumnMenu gives: a list that hid the
   values you had just unticked would leave no way to tick them back on.

   TICKS ARE NOT APPLIED AS THEY ARE MADE. On the report page every change of a condition re-runs
   the query, so ticking six article types one at a time would fire six runs. Apply is the same
   footer ColumnMenu uses, for the same reason. */
export default function ValuePicker({ value, onChange, load, cacheKey, placeholder = 'pick values…',
                       width = 168, title }) {
  const [open, setOpen] = useState(false);
  const [vals, setVals] = useState(null);        // null = never fetched for this cacheKey
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(value || []);
  const ref = useRef(null);
  /* The loader closes over the page's dates, so it is a NEW function on every render. Held in a
     ref rather than named in the effect's deps, where it would re-fetch the whole list on every
     keystroke in the search box. */
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => { setVals(null); setErr(''); }, [cacheKey]);
  useEffect(() => {
    const away = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);
  useEffect(() => {
    if (!open || vals !== null) return;
    let alive = true;
    setErr('');
    Promise.resolve().then(() => loadRef.current())
      .then(v => { if (alive) setVals(v || []); })
      .catch(e => { if (alive) { setVals([]); setErr(e?.message || 'could not load values'); } });
    return () => { alive = false; };
  }, [open, vals]);

  // A blank has no value to tick - the same rule ColumnMenu states, where "Is blank" is how one is
  // asked for. Here there is no operator to switch to, so it is said and left at that.
  const listed = useMemo(() => (vals || []).map(String).filter(v => v.trim() !== ''), [vals]);
  const blanks = (vals || []).length - listed.length;
  const shown = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return ql ? listed.filter(v => v.toLowerCase().includes(ql)) : listed;
  }, [listed, q]);

  const openMenu = () => { setSel(value || []); setQ(''); setOpen(true); };
  const toggle = (v) => setSel(sel.includes(v) ? sel.filter(x => x !== v) : [...sel, v]);
  const apply = () => {
    if (sel.length > MAX_IN_VALUES) {
      toast.error(`${sel.length} values picked. The engine takes at most ${MAX_IN_VALUES} — `
                + 'tick fewer, or narrow the report another way.', { duration: 9000 });
      return;
    }
    // Everything ticked is not a filter. Nothing ticked is not one either - both mean "all", and
    // sending either would only make the request noisier and the filtered chip a lie.
    onChange(vals && listed.length && sel.length === listed.length ? [] : sel);
    setOpen(false);
  };

  return (
    <div className="relative" ref={ref} style={{ width }}>
      <button type="button" onClick={() => (open ? setOpen(false) : openMenu())} title={title}
        className={`flex w-full items-center justify-between gap-2 text-xs border rounded-lg px-2 py-2 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 ${
          value.length ? 'border-sky-500 text-sky-700 dark:text-sky-300'
                       : 'border-gray-300 dark:border-gray-600'}`}>
        <span className={`truncate ${value.length ? '' : 'text-gray-400'}`}>
          {!value.length ? placeholder
                         : value.length === 1 ? value[0] : `${value.length} picked`}
        </span>
        <ChevronDown size={12} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 w-full min-w-[210px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-1.5 space-y-1.5">
          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-md px-1.5">
            <Search size={11} className="text-gray-400 shrink-0" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search values…" autoFocus
              className="flex-1 min-w-0 text-xs py-1 bg-transparent focus:outline-none" />
          </div>
          <div className="flex items-center justify-between text-[10px] text-gray-500 px-0.5">
            <div className="flex gap-2">
              <button type="button" onClick={() => setSel([...new Set([...sel, ...shown])])}
                className="hover:text-sky-600">select all{q ? ' shown' : ''}</button>
              <button type="button" onClick={() => setSel([])} className="hover:text-sky-600">none</button>
            </div>
            <span>{sel.length ? `${sel.length} picked` : 'all'}</span>
          </div>
          <div className="max-h-52 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-md p-1">
            {vals === null && (
              <p className="text-[11px] text-gray-400 px-1 py-1">
                <Loader2 size={11} className="inline animate-spin mr-1" />loading values…
              </p>
            )}
            {err && <p className="text-[11px] text-rose-600 px-1 py-1">{err}</p>}
            {vals !== null && !err && !shown.length && (
              <p className="text-[11px] text-gray-400 px-1 py-1">
                {listed.length ? 'nothing matches that search' : 'no values in this date range'}
              </p>
            )}
            {shown.map(v => (
              <button key={v} type="button" onClick={() => toggle(v)}
                className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                <span className={`w-3 h-3 shrink-0 rounded border ${sel.includes(v) ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
                <span className="truncate" title={v}>{v}</span>
              </button>
            ))}
          </div>
          {blanks > 0 && (
            <p className="text-[10px] text-gray-400 px-0.5">
              {blanks} blank{blanks > 1 ? 's' : ''} — a blank has no value to tick.
            </p>
          )}
          <div className="flex items-center gap-1.5 border-t border-gray-100 dark:border-gray-700 pt-1.5">
            <button type="button" onClick={apply}
              className="flex-1 rounded-md bg-sky-600 px-2 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-700">
              Apply
            </button>
            <button type="button" onClick={() => { onChange([]); setOpen(false); }}
              disabled={!value.length}
              className="rounded-md border border-gray-300 dark:border-gray-600 px-2 py-1.5 text-[11px] font-semibold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40">
              Clear
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
