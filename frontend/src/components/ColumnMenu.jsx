/* THE COLUMN HEADER MENU — sort and filter, the way a spreadsheet does it.
   ---------------------------------------------------------------------------
   Lifted out of the MIS report page unchanged, because three grids now hang one off every header:
   the MIS report view, the Trend pages and the ARS Allocation report. One copy, because a filter
   menu that behaves differently on two grids is a filter menu people stop trusting on both.

   The CALLER owns the vocabulary and the plumbing. This component knows nothing about the report
   it is filtering: `ops` says which operators the column can take (text or numeric — pass your own
   list to override), `loadValues` fetches the tick-list on demand, and `onCond` receives one
   {op, vals|v1|v2} condition, or null to clear it. ONE CONDITION PER COLUMN, like Excel: stacking
   two on a column is state nobody can read off a header, and every combination it would buy is
   reachable by choosing another operator.

   The menu is a createPortal at fixed viewport coordinates, not a popover inside the <th>: every
   one of those grids scrolls in its own overflow container, which would clip it the moment the
   menu is taller than the rows on screen. Any scroll outside the menu closes it, because a fixed
   menu does not travel with the header it hangs off. */
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Search, ChevronDown, Filter, ArrowUp, ArrowDown } from 'lucide-react';
import toast from 'react-hot-toast';
import { IN_OP, IS_LIST, LIKE_OPS, TXT_OPS, NUM_OPS, MAX_IN_VALUES } from '../lib/misConds';
import { cssRect, viewH, viewW } from '../lib/uiZoom';

export default function ColumnMenu({ col, label, meas, sortCol, sortDir, onSort, cond, onCond,
                                    loadValues, ops: opsIn }) {
  const ops = opsIn || (meas ? NUM_OPS : TXT_OPS);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [op, setOp] = useState(ops[0][0]);
  const [v1, setV1] = useState('');
  const [v2, setV2] = useState('');
  const [sel, setSel] = useState([]);
  const [vals, setVals] = useState(null);          // null = not fetched yet
  const [valErr, setValErr] = useState('');
  const [q, setQ] = useState('');
  const btn = useRef(null);
  const box = useRef(null);

  /* Positioned in VIEWPORT coordinates and rendered into a portal, because the grid scrolls inside
     its own overflow container: a popover living in the <th> would be clipped by it as soon as the
     menu is taller than the rows on screen.

     AND KEPT ON THE SCREEN. Hanging it off the header alone works while the grid sits near the top
     of the page; on a report with a summary strip above it the header can be two thirds of the way
     down, and a 400px menu opening BELOW it put Apply under the fold with no way to reach it. The
     top is clamped so the whole menu fits, and re-measured once it has rendered (and again when the
     operator changes its height), because the estimate before the first open is only an estimate. */
  const place = useCallback(() => {
    const r = (btn.current ? cssRect(btn.current) : undefined);
    if (!r) return;
    const W = 268;
    const H = box.current?.offsetHeight || 420;
    const top = Math.min(Math.round(r.bottom + 4), viewH() - H - 8);
    setPos({ top: Math.max(8, top),
             left: Math.round(Math.min(Math.max(8, r.right - W), viewW() - W - 8)) });
  }, []);

  // Once the box exists its real height is known, so the clamp above stops being a guess. `op` is
  // in the deps because switching to a value list makes the menu three times taller.
  useEffect(() => { if (open) place(); }, [open, op, vals, place]);

  const openMenu = () => {
    place();
    setOp(cond?.op || ops[0][0]);
    setV1(cond?.v1 ?? ''); setV2(cond?.v2 ?? '');
    setSel(IS_LIST(cond?.op) ? cond.vals : []);
    setQ(''); setValErr('');
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const away = (e) => {
      if (box.current?.contains(e.target) || btn.current?.contains(e.target)) return;
      setOpen(false);
    };
    const key = (e) => { if (e.key === 'Escape') setOpen(false); };
    // A fixed menu does not travel with the header it hangs off, so any scroll closes it rather
    // than leaving it floating over the wrong column.
    const scrolled = (e) => {
      if (box.current?.contains(e.target)) return;      // the value list, not the page
      setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', scrolled);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', scrolled);
    };
  }, [open]);

  /* The value list is fetched only when someone actually opens "is any of": the probe is a grouped
     query of its own, and most visits to this menu are a sort or a number condition.
     It is deliberately NOT narrowed by the filters already applied — a list that hid the values
     you had just unticked would leave no way to tick them back on. */
  useEffect(() => {
    if (!open || meas || !IS_LIST(op) || vals !== null) return;
    let alive = true;
    loadValues(col)
      .then(v => { if (alive) setVals(v); })
      .catch(e => { if (alive) { setVals([]); setValErr(e?.message || 'could not load values'); } });
    return () => { alive = false; };
  }, [open, meas, op, vals, col, loadValues]);

  // A blank has no value to tick, so it is reached through "is blank" instead of the list.
  const listed = useMemo(() => (vals || []).filter(v => String(v).trim() !== ''), [vals]);
  const blanks = (vals || []).length - listed.length;
  const shown = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return ql ? listed.filter(v => String(v).toLowerCase().includes(ql)) : listed;
  }, [listed, q]);

  const apply = () => {
    if (IS_LIST(op)) {
      // Nothing ticked is not a filter. Everything ticked is not one either - but only for ANY OF:
      // the same tick under NONE OF excludes the column's whole vocabulary, which is a real, if
      // bleak, thing to ask for, and quietly turning it into "no filter" would be a lie.
      if (!sel.length || (op === IN_OP && vals && sel.length === listed.length)) {
        onCond(col, null); setOpen(false); return;
      }
      if (sel.length > MAX_IN_VALUES) {
        toast.error(`${sel.length} values picked. The engine takes at most ${MAX_IN_VALUES} — `
                  + 'untick some, or use Contains / Does not contain instead.', { duration: 9000 });
        return;
      }
      onCond(col, { op, vals: sel });
    } else if (op === 'blank' || op === 'nonblank') {
      onCond(col, { op });
    } else if (op === 'between') {
      if (String(v1).trim() === '' || String(v2).trim() === '') {
        toast.error('Between needs both numbers'); return;
      }
      onCond(col, { op, v1: String(v1).trim(), v2: String(v2).trim() });
    } else if (String(v1).trim() === '') {
      toast.error('Type a value to filter on'); return;
    } else {
      onCond(col, { op, v1: String(v1).trim() });
    }
    setOpen(false);
  };

  const clear = () => { onCond(col, null); setOpen(false); };
  const fieldCls = 'w-full text-xs border border-gray-300 dark:border-gray-600 rounded-md '
                 + 'px-2 py-1 bg-white dark:bg-gray-900';
  const sortBtn = (dir, Icon, label) => (
    <button type="button" onClick={() => { onSort(col, dir); setOpen(false); }}
      className={`flex-1 inline-flex items-center justify-center gap-1 rounded-md border px-2 py-1.5 text-[11px] font-semibold ${
        sortCol === col && sortDir === dir
          ? 'border-sky-500 bg-sky-50 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300'
          : 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-700'}`}>
      <Icon size={11} /> {label}
    </button>
  );

  return (
    <>
      <button ref={btn} type="button" onClick={() => (open ? setOpen(false) : openMenu())}
        title={`Sort / filter ${col}`}
        className={`shrink-0 rounded p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600 ${cond
          ? 'text-sky-600 dark:text-sky-400'
          : 'text-gray-400 opacity-40 group-hover:opacity-100 focus:opacity-100'}`}>
        {cond ? <Filter size={11} /> : <ChevronDown size={11} />}
      </button>
      {open && createPortal(
        <div ref={box} style={{ top: pos.top, left: pos.left, width: 268, zIndex: 1000,
                                maxHeight: 'calc(100vh - 16px)' }}
          className="fixed overflow-y-auto rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-2xl p-2 space-y-2 text-left">
          {label && label !== col && (
            <p className="text-xs font-semibold text-gray-700 dark:text-gray-200 truncate" title={label}>
              {label}
            </p>
          )}
          <p className="text-[10px] font-mono uppercase tracking-wide text-gray-400 truncate" title={col}>
            {col}
          </p>

          <div className="flex gap-1.5">
            {sortBtn('asc', ArrowUp, meas ? 'Smallest' : 'A → Z')}
            {sortBtn('desc', ArrowDown, meas ? 'Largest' : 'Z → A')}
          </div>

          <div className="border-t border-gray-100 dark:border-gray-700 pt-2 space-y-1.5">
            <select value={op} onChange={e => setOp(e.target.value)} className={fieldCls}>
              {ops.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>

            {IS_LIST(op) && (
              <>
                <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-md px-1.5">
                  <Search size={11} className="text-gray-400 shrink-0" />
                  <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search values…"
                    className="flex-1 min-w-0 text-xs py-1 bg-transparent focus:outline-none" />
                </div>
                <div className="flex items-center justify-between text-[10px] text-gray-500">
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setSel(shown.map(String))}
                      className="hover:text-sky-600">select all{q ? ' shown' : ''}</button>
                    <button type="button" onClick={() => setSel([])}
                      className="hover:text-sky-600">none</button>
                  </div>
                  <span>{sel.length ? `${sel.length} picked` : 'all'}</span>
                </div>
                <div className="max-h-52 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-md p-1">
                  {vals === null && (
                    <p className="text-[11px] text-gray-400 px-1 py-1">
                      <Loader2 size={11} className="inline animate-spin mr-1" />loading values…
                    </p>
                  )}
                  {valErr && <p className="text-[11px] text-rose-600 px-1 py-1">{valErr}</p>}
                  {vals !== null && !valErr && !shown.length && (
                    <p className="text-[11px] text-gray-400 px-1 py-1">
                      {listed.length ? 'nothing matches that search'
                                     : 'no values in this date range'}
                    </p>
                  )}
                  {shown.map(v => {
                    const sv = String(v);
                    const on = sel.includes(sv);
                    return (
                      <button key={sv} type="button"
                        onClick={() => setSel(on ? sel.filter(x => x !== sv) : [...sel, sv])}
                        className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                        <span className={`w-3 h-3 shrink-0 rounded border ${on ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
                        <span className="truncate" title={sv}>{sv}</span>
                      </button>
                    );
                  })}
                </div>
                {blanks > 0 && (
                  <p className="text-[10px] text-gray-400">
                    Blanks have no value to tick — use <b>Is blank</b> above.
                  </p>
                )}
              </>
            )}

            {!IS_LIST(op) && op !== 'blank' && op !== 'nonblank' && (
              <div className="flex items-center gap-1.5">
                <input value={v1} onChange={e => setV1(e.target.value)} autoFocus
                  type={meas && !LIKE_OPS.some(([o]) => o === op) ? 'number' : 'text'}
                  placeholder={LIKE_OPS.some(([o]) => o === op) ? 'HB%  ·  %KURTA%'
                             : meas ? '0' : 'text…'}
                  onKeyDown={e => { if (e.key === 'Enter') apply(); }}
                  className={fieldCls} />
                {op === 'between' && (
                  <>
                    <span className="text-[11px] text-gray-400 shrink-0">and</span>
                    <input value={v2} onChange={e => setV2(e.target.value)} type="number"
                      placeholder="0" onKeyDown={e => { if (e.key === 'Enter') apply(); }}
                      className={fieldCls} />
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 border-t border-gray-100 dark:border-gray-700 pt-2">
            <button type="button" onClick={apply}
              className="flex-1 rounded-md bg-sky-600 px-2 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-700">
              Apply
            </button>
            <button type="button" onClick={clear} disabled={!cond}
              className="rounded-md border border-gray-300 dark:border-gray-600 px-2 py-1.5 text-[11px] font-semibold hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40">
              Clear
            </button>
          </div>
        </div>, document.body)}
    </>
  );
}

