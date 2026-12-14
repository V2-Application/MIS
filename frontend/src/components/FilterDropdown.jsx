/* ── FilterDropdown ──────────────────────────────────────────────────────────
   The Excel-style column header menu: Sort A→Z / Z→A, a search box, and a
   checkbox list of the column's distinct values with (Select All).

   Extracted here rather than copied a fifth time. Four pages carry a private,
   byte-identical copy of this component — MonthPlanSaved, WeekPlanSaved,
   DayWisePlan and DWeeklySaved — and each one drifts on its own. Those four are
   deliberately LEFT ALONE (swapping them is a behaviour change on four working
   grids for no user-visible gain); the point of this file is that the next page
   imports instead of pasting.

   Contract, unchanged from those copies:
     col            column key the menu belongs to, passed back to the callbacks
     rect           DOMRect of the header cell — the menu is positioned under it
     fetchValues    () => Promise<value[]>, the column's distinct values
     activeSelected currently applied values ([] means "no filter", i.e. all)
     onSort         (col, 'asc'|'desc')
     onApply        (col, string[]) — [] clears the filter
     onClose        ()

   Two behaviours worth knowing before you change them:
     * An empty activeSelected ticks EVERY box on open. "No filter" and "all
       values ticked" are the same state to the user, and showing an empty list
       for an unfiltered column reads as a bug.
     * OK sends [] when everything is selected, not the full value list. That
       keeps "all" out of the query string — a 666-store IN-list that filters
       nothing is a slow way to ask for no filter.
   ------------------------------------------------------------------------- */
import React, { useState, useEffect, useMemo } from 'react';
import { viewW } from '../lib/uiZoom';
import { createPortal } from 'react-dom';
import { ChevronUp, ChevronDown } from 'lucide-react';

export default function FilterDropdown({
  col, rect, fetchValues, activeSelected, onSort, onApply, onClose,
}) {
  const [values,   setValues]   = useState([]);
  const [loading,  setLoading]  = useState(true);
  const [search,   setSearch]   = useState('');
  const [selected, setSelected] = useState(new Set(activeSelected || []));

  useEffect(() => {
    fetchValues()
      .then(vals => {
        setValues(vals);
        if (!activeSelected?.length) setSelected(new Set(vals.map(String)));
        setLoading(false);
      })
      .catch(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filtered = useMemo(() =>
    values.filter(v => !search || String(v).toLowerCase().includes(search.toLowerCase())),
    [values, search]
  );
  const allChecked = filtered.length > 0 && filtered.every(v => selected.has(String(v)));

  const toggleVal = v => setSelected(s => {
    const n = new Set(s);
    const sv = String(v);
    n.has(sv) ? n.delete(sv) : n.add(sv);
    return n;
  });
  // Select-All acts on the SEARCH RESULT, not the whole list, so "type FW_, tick
  // all" is one gesture. Values outside the search keep their state.
  const toggleAll = () => {
    if (allChecked) setSelected(s => { const n = new Set(s); filtered.forEach(v => n.delete(String(v))); return n; });
    else            setSelected(s => { const n = new Set(s); filtered.forEach(v => n.add(String(v)));    return n; });
  };
  const handleOK = () => {
    const sel = [...selected];
    onApply(col, sel.length >= values.length ? [] : sel);
    onClose();
  };

  const left = Math.min(rect.left, viewW() - 230);
  const top  = rect.bottom + 2;

  return createPortal(
    <>
      <div style={{ position:'fixed', inset:0, zIndex:9990 }} onClick={onClose}/>
      <div style={{ position:'fixed', top, left, width:220, zIndex:9991 }}
        className="app-overlay bg-white border border-gray-200 rounded-lg shadow-2xl overflow-hidden text-xs"
        onClick={e => e.stopPropagation()}>
        {/* Sort */}
        <div className="flex gap-1 p-1.5 border-b border-gray-100">
          <button onClick={() => { onSort(col, 'asc'); onClose(); }}
            className="flex-1 flex items-center gap-1 px-2 py-1.5 rounded hover:bg-gray-50 text-gray-600">
            <ChevronUp size={11}/>Sort A→Z
          </button>
          <button onClick={() => { onSort(col, 'desc'); onClose(); }}
            className="flex-1 flex items-center gap-1 px-2 py-1.5 rounded hover:bg-gray-50 text-gray-600">
            <ChevronDown size={11}/>Sort Z→A
          </button>
        </div>
        {/* Search */}
        <div className="px-2 py-1.5 border-b border-gray-100">
          <input autoFocus value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search..." onKeyDown={e => e.key === 'Escape' && onClose()}
            className="w-full px-2 py-1 border border-gray-200 rounded text-xs focus:outline-none focus:ring-1 focus:ring-blue-400"/>
        </div>
        {/* Values */}
        <div className="max-h-52 overflow-y-auto">
          {loading ? (
            <div className="text-center py-6 text-gray-400">Loading…</div>
          ) : values.length === 0 ? (
            <div className="text-center py-6 text-gray-400">No values</div>
          ) : (<>
            <label className="flex items-center gap-2 px-3 py-1.5 hover:bg-gray-50 cursor-pointer font-medium border-b border-gray-50">
              <input type="checkbox" checked={allChecked} onChange={toggleAll} className="accent-blue-600"/>
              (Select All)
            </label>
            {filtered.map(v => (
              <label key={String(v)} className="flex items-center gap-2 px-3 py-1.5 hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={selected.has(String(v))} onChange={() => toggleVal(v)} className="accent-blue-600"/>
                <span className="truncate max-w-[160px]">{v}</span>
              </label>
            ))}
          </>)}
        </div>
        {/* Footer */}
        <div className="flex items-center gap-1 p-2 border-t border-gray-100">
          <button onClick={handleOK}
            className="flex-1 px-2 py-1 bg-blue-600 text-white rounded text-xs font-medium hover:bg-blue-700">OK</button>
          <button onClick={() => { onApply(col, []); onClose(); }}
            className="px-2 py-1 border border-gray-200 rounded text-xs text-gray-500 hover:bg-gray-50">Clear</button>
          <button onClick={onClose}
            className="px-2 py-1 border border-gray-200 rounded text-xs text-gray-500 hover:bg-gray-50">✕</button>
        </div>
      </div>
    </>,
    document.body
  );
}
